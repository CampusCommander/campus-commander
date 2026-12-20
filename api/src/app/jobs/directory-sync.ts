import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import * as z from 'zod';
import {
  ENTITY_FRESHNESS_HOURS,
  ENTITY_INFLIGHT_SECONDS,
  accessOrgUnitSchema,
  orgUnitHierarchySchema,
  type SessionResponse,
} from '@campus/application-contracts';

export type OrgUnitHierarchy = z.infer<typeof orgUnitHierarchySchema>;
export type AccessOrgUnit = z.infer<typeof accessOrgUnitSchema>;
import type { CacheService } from '../cache/cache.service';
import { logSwallowedError } from '../error-log';
import type { JobStart } from './job-start';

/**
 * The tree half of the directory sync family (slice 7c1 Rulings 4 to 6): one Redis claim per type
 * and customer, the start through `JobStart.start`, and the bounded wait for the latest execution
 * row. It reads no Google value and holds no credential.
 */

export const DIRECTORY_SYNC_TYPE = 'orgUnitSync';
export const USER_SCHEMA_SYNC_TYPE = 'userSchemaSync';
export type DirectorySyncType =
  | typeof DIRECTORY_SYNC_TYPE
  | typeof USER_SCHEMA_SYNC_TYPE;
/** The whole-collection job data key of each directory sync type (design 5.3). */
const directorySyncDataKeys: Record<DirectorySyncType, string> = {
  orgUnitSync: 'orgUnits',
  userSchemaSync: 'categories',
};
export const DIRECTORY_SYNC_DEADLINE_MILLISECONDS = 30_000;
export const DIRECTORY_SYNC_FIRST_READ_MILLISECONDS = 250;
export const DIRECTORY_SYNC_POLL_MILLISECONDS = 1_500;
/** The freshness window of the OrgUnit hierarchy cache (Ruling 4, `ENTITY_FRESHNESS_HOURS`). */
export const ORG_UNIT_FRESHNESS_MILLISECONDS =
  ENTITY_FRESHNESS_HOURS.device * 3_600_000;

const terminalExecutionStatuses = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

const EXPIRED: unique symbol = Symbol('expired');
type Expired = typeof EXPIRED;
type Observe = <T>(run: () => Promise<T>) => Promise<T | Expired>;

/** The hierarchy failure codes of `cc.org_unit_hierarchy.failure` (039:27-29). */
const hierarchyFailureCodes = [
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'network-failure',
  'scope-mismatch',
  'permission-denied',
  'quota',
  'provider-unavailable',
  'invalid-response',
  'wrong-customer',
  'request-failed',
] as const;
const failedExecutionStatuses = [
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
] as const;

const hierarchyFailureSchema = z.enum(hierarchyFailureCodes);

/** The claim key of one type and customer (Ruling 6, 120 seconds). */
export function directorySyncClaimKey(
  type: string,
  customerId: string,
): string {
  return `cc:entity-inflight:${type}:${customerId}`;
}

/** The claim placeholder prefix; its suffix names the claim instance. */
const CLAIM_PLACEHOLDER = 'starting:';

/** Bounded attempts to record a claim-instance binding before the placeholder stays (R5). */
const INSTANCE_BINDING_ATTEMPTS = 3;

/** The claim value that blocked a reservation: a job ID or the claim instance placeholder. */
type ClaimIdentity =
  | { readonly kind: 'job'; readonly jobId: string }
  | { readonly kind: 'instance'; readonly instance: string };

/** Parse one claim key value into the identity that a joiner keeps across later starts. */
function parseClaimValue(value: string | null): ClaimIdentity | null {
  if (value === null) return null;
  if (z.uuid().safeParse(value).success) return { kind: 'job', jobId: value };
  if (value.startsWith(CLAIM_PLACEHOLDER)) {
    const instance = value.slice(CLAIM_PLACEHOLDER.length);
    if (z.uuid().safeParse(instance).success)
      return { kind: 'instance', instance };
  }
  return null;
}

/**
 * The job ID of one claim instance (review round 2, R5). The owner writes it before it replaces
 * the placeholder in the claim key, and the key survives a later Refresh, so a joiner that kept
 * the original instance still resolves its job after the claim is released and replaced.
 */
export function directorySyncInstanceKey(
  type: string,
  customerId: string,
  instance: string,
): string {
  return `cc:entity-inflight-instance:${type}:${customerId}:${instance}`;
}

/** The fallback owner record for restricted cache doubles without the atomic script. */
function directorySyncOwnerKey(type: string, customerId: string): string {
  return `cc:entity-inflight-owner:${type}:${customerId}`;
}

/** True when a hierarchy answer exists and its read time is older than 24 hours. */
export function orgUnitCacheState(
  hierarchy: OrgUnitHierarchy | null,
  now: number,
): 'empty' | 'fresh' | 'stale' {
  if (hierarchy?.refreshedAt == null) return 'empty';
  const readAt = Date.parse(hierarchy.refreshedAt);
  if (!Number.isFinite(readAt)) return 'stale';
  return now - readAt < ORG_UNIT_FRESHNESS_MILLISECONDS ? 'fresh' : 'stale';
}

export interface DirectorySyncDatabase {
  readonly connection: {
    query(
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Record<string, unknown>[] }>;
  };
}

type DirectorySyncCache = Pick<
  CacheService,
  'reserve' | 'release' | 'replace' | 'get'
> & {
  reserveOrOwner?: (
    key: string,
    owner: string,
    seconds: number,
  ) => Promise<{ reserved: boolean; owner: string | null }>;
};

export interface DirectorySyncDependencies {
  readonly database: DirectorySyncDatabase;
  readonly cache: DirectorySyncCache;
  readonly jobStart: Pick<JobStart, 'start'>;
  /** The sync type of this helper. The default is the 7c1 tree type. */
  readonly type?: DirectorySyncType;
  /** The clock of the wait and of the claim, for a fake clock in tests. */
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/** The terminal execution answer of one bounded wait. A timeout answers `timedOut` true. */
export interface DirectorySyncOutcome {
  readonly status: string;
  readonly failure: string | null;
  readonly timedOut: boolean;
  readonly jobId: string | null;
}

/** The cached hierarchy and units of one customer, with the derived failure of a failed job. */
export interface OrgUnitTreeCache {
  readonly hierarchy: OrgUnitHierarchy | null;
  readonly units: {
    readonly orgUnitId: string;
    readonly orgUnitPath: string;
    readonly name: string;
    readonly parentOrgUnitId: string | null;
  }[];
}

const orgUnitTreeRowSchema = z.object({
  hierarchy: orgUnitHierarchySchema,
  units: z.array(accessOrgUnitSchema),
});

/**
 * The stored hierarchy with its failure derived from the latest terminal `orgUnitSync` execution
 * that failed after `refreshed_at` (Ruling 8). A code outside the hierarchy code set answers
 * `request-failed`. Without a hierarchy row, a failed execution answers the same zero row that
 * `cc.record_org_unit_failure` stored.
 */
const ORG_UNIT_TREE_SQL = `SELECT
  jsonb_build_object('revision',h.revision,'refreshedAt',h.refreshed_at,
    'unitCount',h.unit_count,'failure',(
      SELECT CASE WHEN e.failure=ANY($2::text[]) THEN e.failure ELSE 'request-failed' END
      FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
      WHERE j.customer_id=$1 AND j.type='orgUnitSync'
        AND e.status=ANY($3::text[])
        AND (h.refreshed_at IS NULL OR e.finished_at>h.refreshed_at)
      ORDER BY e.finished_at DESC,e.number DESC LIMIT 1)) AS hierarchy,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'orgUnitId',u.org_unit_id,'orgUnitPath',u.org_unit_path,'name',u.name,
      'parentOrgUnitId',u.parent_org_unit_id) ORDER BY u.org_unit_path),'[]'::jsonb)
    FROM cc.org_units u WHERE u.customer_id=$1 AND u.removed_at IS NULL) AS units
  FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1`;

const ORG_UNIT_FAILURE_SQL = `SELECT
  CASE WHEN e.failure=ANY($2::text[]) THEN e.failure ELSE 'request-failed' END AS failure
  FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
  WHERE j.customer_id=$1 AND j.type='orgUnitSync' AND e.status=ANY($3::text[])
  ORDER BY e.finished_at DESC,e.number DESC LIMIT 1`;

/** Read the cached hierarchy and units of one customer (Ruling 8). */
export async function readOrgUnitCache(
  database: DirectorySyncDatabase,
  customerId: string,
): Promise<OrgUnitTreeCache> {
  const row = (
    await database.connection.query(ORG_UNIT_TREE_SQL, [
      customerId,
      [...hierarchyFailureCodes],
      [...failedExecutionStatuses],
    ])
  ).rows[0];
  if (row !== undefined) {
    const parsed = orgUnitTreeRowSchema.parse(row);
    return { hierarchy: parsed.hierarchy, units: parsed.units };
  }
  const failed = (
    await database.connection.query(ORG_UNIT_FAILURE_SQL, [
      customerId,
      [...hierarchyFailureCodes],
      [...failedExecutionStatuses],
    ])
  ).rows[0];
  if (failed === undefined) return { hierarchy: null, units: [] };
  return {
    hierarchy: orgUnitHierarchySchema.parse({
      revision: 0,
      refreshedAt: null,
      unitCount: 0,
      failure: hierarchyFailureSchema.parse(failed['failure']),
    }),
    units: [],
  };
}

/** Map one execution failure code to the hierarchy code set (Ruling 8). */
export function hierarchyFailureCode(failure: string | null): string {
  return hierarchyFailureSchema.safeParse(failure).success
    ? (failure as string)
    : 'request-failed';
}

/**
 * The claim, start, and bounded wait of Scope item 7. A Refresh and a stale read share the one
 * claim of the type and customer. The claim value holds the job ID; while a start is in flight it
 * holds `starting:<uuid>`, so a second reader waits for the job ID or the freed claim.
 */
export class DirectorySync {
  private readonly database: DirectorySyncDatabase;
  private readonly cache: DirectorySyncCache;
  private readonly jobStart: Pick<JobStart, 'start'>;
  private readonly type: DirectorySyncType;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(
    dependencies: DirectorySyncDependencies,
    options: {
      now?: () => number;
      sleep?: (milliseconds: number) => Promise<void>;
    } = {},
  ) {
    this.database = dependencies.database;
    this.cache = dependencies.cache;
    this.jobStart = dependencies.jobStart;
    this.type = dependencies.type ?? DIRECTORY_SYNC_TYPE;
    this.now = options.now ?? dependencies.now ?? (() => Date.now());
    this.sleep =
      options.sleep ??
      dependencies.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  private async startJob(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<string> {
    const answer = await this.jobStart.start({
      session,
      customerId,
      type: this.type,
      options: {},
      data: { [directorySyncDataKeys[this.type]]: [] },
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId,
    });
    return answer.jobId;
  }

  /** Release only the token this invocation wrote. A replacement owner is never touched. */
  private async releaseClaim(
    key: string,
    token: string,
    correlationId: string,
  ): Promise<void> {
    try {
      await this.cache.release(key, token);
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
    }
  }

  /**
   * Reserve the claim atomically and keep the owner that blocked the reservation (review round 2,
   * R5). The atomic script returns the current claim value in the same operation. A restricted
   * cache double without that script reads the fallback owner record that its owner published.
   */
  private async acquireClaim(
    key: string,
    token: string,
    ownerKey: string,
  ): Promise<{ reserved: boolean; owner: string | null }> {
    const reserveOrOwner = this.cache.reserveOrOwner;
    if (reserveOrOwner !== undefined)
      return reserveOrOwner.call(
        this.cache,
        key,
        token,
        ENTITY_INFLIGHT_SECONDS,
      );
    const reserved = await this.cache.reserve(
      key,
      token,
      ENTITY_INFLIGHT_SECONDS,
    );
    if (reserved) return { reserved: true, owner: null };
    const owner = await this.cache.get(ownerKey);
    return { reserved: false, owner: typeof owner === 'string' ? owner : null };
  }

  /** Keep the fallback owner record current for cache doubles without the atomic script. */
  private async setOwnerIdentity(
    ownerKey: string,
    expected: string | null,
    value: string,
    correlationId: string,
  ): Promise<void> {
    try {
      if (expected === null) {
        if (await this.cache.reserve(ownerKey, value, ENTITY_INFLIGHT_SECONDS))
          return;
        const current = await this.cache.get(ownerKey);
        if (current === value) return;
        if (typeof current === 'string')
          await this.cache.replace(ownerKey, current, value);
        else if (current === null)
          await this.cache.reserve(ownerKey, value, ENTITY_INFLIGHT_SECONDS);
        return;
      }
      await this.cache.replace(ownerKey, expected, value);
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
    }
  }

  /**
   * Write the accepted job under its claim instance key once. True when the key holds the job ID.
   */
  private async recordInstanceOnce(
    customerId: string,
    token: string,
    jobId: string,
  ): Promise<boolean> {
    if (!token.startsWith(CLAIM_PLACEHOLDER)) return true;
    const instance = token.slice(CLAIM_PLACEHOLDER.length);
    const key = directorySyncInstanceKey(this.type, customerId, instance);
    if (await this.cache.reserve(key, jobId, ENTITY_INFLIGHT_SECONDS))
      return true;
    const current = await this.cache.get(key);
    if (current === jobId) return true;
    if (typeof current === 'string')
      return Boolean(await this.cache.replace(key, current, jobId));
    return false;
  }

  /**
   * Bind the started job to its claim instance before the placeholder becomes the job ID. The
   * instance key survives the release and later starts, so an older joiner keeps this identity
   * (review round 2, R5). A refused write retries a bounded number of times; a failure keeps the
   * claim-instance identity in place so a joiner never reads missing evidence as a failed start
   * (review round 3, R5).
   */
  private async recordInstance(
    customerId: string,
    token: string,
    jobId: string,
    correlationId: string,
  ): Promise<boolean> {
    if (!token.startsWith(CLAIM_PLACEHOLDER)) return true;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < INSTANCE_BINDING_ATTEMPTS; attempt += 1) {
      try {
        if (await this.recordInstanceOnce(customerId, token, jobId))
          return true;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError !== null)
      logSwallowedError('DirectorySync', lastError, correlationId);
    return false;
  }

  /**
   * Record the accepted job under the instance key and replace the claim placeholder. The
   * placeholder stays when the binding is not durable, so a joiner keeps waiting for this
   * instance instead of resolving a missing binding to a failed start (review round 3, R5).
   */
  private async publishStartedClaim(
    key: string,
    customerId: string,
    token: string,
    jobId: string,
    correlationId: string,
  ): Promise<{ claimValue: string; bindingPending: boolean }> {
    const bound = await this.recordInstance(
      customerId,
      token,
      jobId,
      correlationId,
    );
    if (!bound) return { claimValue: token, bindingPending: true };
    try {
      const replaced = await this.cache.replace(key, token, jobId);
      return { claimValue: replaced ? jobId : token, bindingPending: false };
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
      return { claimValue: token, bindingPending: false };
    }
  }

  /** Release the claim this Refresh owned or joined. */
  private async finishClaim(
    key: string,
    expected: string,
    correlationId: string,
  ): Promise<void> {
    await this.releaseClaim(key, expected, correlationId);
  }

  /**
   * Retry the pending instance binding before terminal release. A durable binding replaces the
   * placeholder and releases only this owner's token. When the binding stays unavailable, the
   * placeholder stays until its TTL so joiners wait a bounded time and start no second job
   * (review round 3, R5).
   */
  private async finishPendingClaim(
    key: string,
    customerId: string,
    token: string,
    jobId: string,
    correlationId: string,
  ): Promise<void> {
    const bound = await this.recordInstance(
      customerId,
      token,
      jobId,
      correlationId,
    );
    if (!bound) return;
    let expected = token;
    try {
      if (await this.cache.replace(key, token, jobId)) expected = jobId;
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
    }
    await this.releaseClaim(key, expected, correlationId);
  }

  /**
   * Start one job in the background for a stale read and answer its job ID (Rulings 4 and 6).
   * A start failure or a refused start logs and frees the claim; the call never throws. When
   * another start holds the claim, the answer is its job ID once the claim carries one.
   */
  async startStale(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<string | null> {
    const key = directorySyncClaimKey(this.type, customerId);
    const token = `${CLAIM_PLACEHOLDER}${randomUUID()}`;
    let reserved: unknown;
    try {
      reserved = await this.cache.reserve(key, token, ENTITY_INFLIGHT_SECONDS);
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
      return null;
    }
    if (!reserved)
      return await this.claimedStartJobId(key, customerId, correlationId);
    try {
      const jobId = await this.startJob(session, customerId, correlationId);
      await this.publishStartedClaim(
        key,
        customerId,
        token,
        jobId,
        correlationId,
      );
      return jobId;
    } catch (error) {
      await this.releaseClaim(key, token, correlationId);
      logSwallowedError('DirectorySync', error, correlationId);
      return null;
    }
  }

  /** The job ID that a held claim already publishes, or null while its start has none. */
  private async claimedStartJobId(
    key: string,
    customerId: string,
    correlationId: string,
  ): Promise<string | null> {
    try {
      const value = await this.cache.get(key);
      if (typeof value !== 'string') return null;
      const claim = parseClaimValue(value);
      if (claim?.kind === 'job') return claim.jobId;
      if (claim?.kind !== 'instance') return null;
      const instance = await this.cache.get(
        directorySyncInstanceKey(this.type, customerId, claim.instance),
      );
      return typeof instance === 'string' &&
        z.uuid().safeParse(instance).success
        ? instance
        : null;
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
      return null;
    }
  }

  /**
   * Start one job or join the claimed one, then wait for its latest execution to end (Rulings 5
   * and 6). A start failure frees the claim and answers the refusal of the start. The response
   * deadline bounds the answer, not the accepted background work: an accepted start keeps its
   * claim after the response answers a timeout (review rounds 1 and 2, R6).
   */
  async refresh(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    deadlineMilliseconds: number = DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
  ): Promise<DirectorySyncOutcome> {
    const deadline = this.now() + deadlineMilliseconds;
    const key = directorySyncClaimKey(this.type, customerId);
    const progress: { jobId: string | null } = { jobId: null };
    // When the response timer wins, the background flow must see an expired deadline even if
    // the wall clock reads a fraction of a millisecond before the stored instant.
    const expired = { value: false };
    const flow = this.refreshFlow(
      session,
      customerId,
      correlationId,
      key,
      deadline,
      progress,
      expired,
    );
    const duration = Math.max(0, deadline - this.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const winner = await Promise.race([
        flow,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), duration);
        }),
      ]);
      if (winner === 'timeout') {
        expired.value = true;
        void flow.catch((error) =>
          logSwallowedError('DirectorySync', error, correlationId),
        );
        return timeoutOutcome(progress.jobId);
      }
      return winner;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** The claim reservation, start or join, and bounded wait of one Refresh. */
  private async refreshFlow(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    key: string,
    deadline: number,
    progress: { jobId: string | null },
    expired: { value: boolean },
  ): Promise<DirectorySyncOutcome> {
    const pastDeadline = () => expired.value || this.now() >= deadline;
    // A read that starts inside the budget and answers after it expires the answer; the real
    // timer also bounds every outstanding operation. No earlier duration predicts the next read
    // (review round 2, R6a).
    const observe: Observe = async (run) => {
      if (pastDeadline()) return EXPIRED;
      const value = await run();
      if (pastDeadline()) return EXPIRED;
      return value;
    };
    // A reservation writes state. When it lands after the deadline, its caller must still release
    // this invocation's token because no job was accepted yet (review round 2, R6b).
    const reserveObserve: Observe = async (run) => {
      if (pastDeadline()) return EXPIRED;
      return run();
    };
    const ownerKey = directorySyncOwnerKey(this.type, customerId);
    const atomicCapture = this.cache.reserveOrOwner !== undefined;
    let jobId: string | null = null;
    let claimValue: string | null = null;
    let unboundToken: string | null = null;
    for (;;) {
      const token = `${CLAIM_PLACEHOLDER}${randomUUID()}`;
      const acquired = await reserveObserve(() =>
        this.acquireClaim(key, token, ownerKey),
      );
      if (acquired === EXPIRED) return timeoutOutcome(progress.jobId);
      if (acquired.reserved) {
        if (pastDeadline()) {
          await this.releaseClaim(key, token, correlationId);
          return timeoutOutcome(progress.jobId);
        }
        if (!atomicCapture)
          await this.setOwnerIdentity(ownerKey, null, token, correlationId);
        let started: string;
        try {
          started = await this.startJob(session, customerId, correlationId);
        } catch (error) {
          await this.releaseClaim(key, token, correlationId);
          throw error;
        }
        jobId = started;
        progress.jobId = started;
        if (!atomicCapture)
          await this.setOwnerIdentity(ownerKey, token, started, correlationId);
        const published = await this.publishStartedClaim(
          key,
          customerId,
          token,
          started,
          correlationId,
        );
        claimValue = published.claimValue;
        unboundToken = published.bindingPending ? token : null;
        // An accepted start keeps its claim even when the response deadline has passed.
        if (pastDeadline()) return timeoutOutcome(jobId);
        break;
      }
      if (pastDeadline()) return timeoutOutcome(progress.jobId);
      const claimed = await this.claimed(
        key,
        acquired.owner,
        customerId,
        deadline,
        observe,
      );
      if (claimed === EXPIRED) return timeoutOutcome(progress.jobId);
      if (claimed !== null) {
        jobId = claimed;
        progress.jobId = claimed;
        claimValue = claimed;
        break;
      }
      // The claim is free again: a failed start released it. Reserve and start our own job.
    }
    if (jobId === null) return timeoutOutcome(null);
    const outcome = await this.waitFor(jobId, deadline, observe);
    // The claim ends with the terminal execution. The key TTL still bounds a crashed refresh,
    // and a timeout keeps the claim because the job is still in flight (Ruling 6).
    if (!outcome.timedOut) {
      if (unboundToken !== null && jobId !== null)
        await this.finishPendingClaim(
          key,
          customerId,
          unboundToken,
          jobId,
          correlationId,
        );
      else await this.finishClaim(key, claimValue ?? jobId, correlationId);
    }
    return outcome;
  }

  /**
   * The claimed job ID, or null when the claim is free again, or `expired` at the deadline. The
   * identity that blocked our reservation stays authoritative when a later Refresh has already
   * replaced the claim and its evidence (review round 2, R5). The first claim read still runs to
   * observe the current placeholder state.
   */
  private async claimed(
    key: string,
    owner: string | null,
    customerId: string,
    deadline: number,
    observe: Observe,
  ): Promise<string | null | Expired> {
    const first = await observe(() => this.cache.get(key));
    if (first === EXPIRED) return EXPIRED;
    const captured = parseClaimValue(owner);
    if (captured?.kind === 'job') return captured.jobId;
    let instance = captured?.kind === 'instance' ? captured.instance : null;
    if (instance === null && typeof first === 'string') {
      const current = parseClaimValue(first);
      if (current?.kind === 'instance') instance = current.instance;
    }
    if (instance !== null)
      return await this.resolveInstance(
        key,
        customerId,
        instance,
        first,
        deadline,
        observe,
      );
    let delay = DIRECTORY_SYNC_FIRST_READ_MILLISECONDS;
    let value: unknown = first;
    for (;;) {
      if (value === null) return null;
      if (typeof value === 'string') {
        const current = parseClaimValue(value);
        if (current?.kind === 'job') return current.jobId;
        if (current?.kind === 'instance')
          return await this.resolveInstance(
            key,
            customerId,
            current.instance,
            value,
            deadline,
            observe,
          );
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) return EXPIRED;
      await this.sleep(Math.min(delay, remaining));
      if (this.now() >= deadline) return EXPIRED;
      const next = await observe(() => this.cache.get(key));
      if (next === EXPIRED) return EXPIRED;
      value = next;
      delay = DIRECTORY_SYNC_POLL_MILLISECONDS;
    }
  }

  /**
   * Resolve one captured claim instance to its job ID from the instance key. Until the owner
   * starts or fails its job, the claim key keeps this instance's placeholder. Any other value in
   * the claim key means this instance ended without a job (its start failed or its reservation
   * expired), so this caller reserves and starts its own job.
   */
  private async resolveInstance(
    key: string,
    customerId: string,
    instance: string,
    firstClaimValue: unknown,
    deadline: number,
    observe: Observe,
  ): Promise<string | null | Expired> {
    let delay = DIRECTORY_SYNC_FIRST_READ_MILLISECONDS;
    let claimValue = firstClaimValue;
    for (;;) {
      const instanceKey = directorySyncInstanceKey(
        this.type,
        customerId,
        instance,
      );
      const stored = await observe(() => this.cache.get(instanceKey));
      if (stored === EXPIRED) return EXPIRED;
      if (typeof stored === 'string' && z.uuid().safeParse(stored).success)
        return stored;
      if (claimValue !== `${CLAIM_PLACEHOLDER}${instance}`) return null;
      const remaining = deadline - this.now();
      if (remaining <= 0) return EXPIRED;
      await this.sleep(Math.min(delay, remaining));
      if (this.now() >= deadline) return EXPIRED;
      const next = await observe(() => this.cache.get(key));
      if (next === EXPIRED) return EXPIRED;
      claimValue = next;
      delay = DIRECTORY_SYNC_POLL_MILLISECONDS;
    }
  }

  /** Wait for the latest execution row of the job, reading after 250 ms then every 1.5 s. */
  private async waitFor(
    jobId: string,
    deadline: number,
    observe: Observe,
  ): Promise<DirectorySyncOutcome> {
    let delay = DIRECTORY_SYNC_FIRST_READ_MILLISECONDS;
    for (;;) {
      const remaining = deadline - this.now();
      if (remaining <= 0) return timeoutOutcome(jobId);
      await this.sleep(Math.min(delay, remaining));
      if (this.now() >= deadline) return timeoutOutcome(jobId);
      const execution = await observe(() => this.latestExecution(jobId));
      if (execution === EXPIRED) return timeoutOutcome(jobId);
      if (execution !== null && terminalExecutionStatuses.has(execution.status))
        return {
          status: execution.status,
          failure: execution.failure,
          timedOut: false,
          jobId,
        };
      delay = DIRECTORY_SYNC_POLL_MILLISECONDS;
    }
  }

  private async latestExecution(
    jobId: string,
  ): Promise<{ status: string; failure: string | null } | null> {
    const rows = (
      await this.database.connection.query(
        `SELECT e.status,e.failure FROM cc.job_executions e
          WHERE e.job_id=$1 ORDER BY e.number DESC LIMIT 1`,
        [jobId],
      )
    ).rows;
    const row = rows[0];
    if (row === undefined) return null;
    if (typeof row['status'] !== 'string')
      throw new ServiceUnavailableException({
        reason: 'access-store-unavailable',
      });
    const failure = typeof row['failure'] === 'string' ? row['failure'] : null;
    return { status: row['status'], failure };
  }
}

function timeoutOutcome(jobId: string | null): DirectorySyncOutcome {
  return {
    status: 'timeout',
    failure: 'network-failure',
    timedOut: true,
    jobId,
  };
}
