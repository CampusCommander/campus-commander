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

export interface DirectorySyncDependencies {
  readonly database: DirectorySyncDatabase;
  readonly cache: Pick<CacheService, 'reserve' | 'release' | 'replace' | 'get'>;
  readonly jobStart: Pick<JobStart, 'start'>;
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
    FROM cc.org_units u WHERE u.customer_id=$1) AS units
  FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1`;

const ORG_UNIT_FAILURE_SQL = `SELECT
  CASE WHEN e.failure=ANY($2::text[]) THEN e.failure ELSE 'request-failed' END AS failure
  FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
  WHERE j.customer_id=$1 AND j.type='orgUnitSync' AND e.status=ANY($3::text[])
  ORDER BY e.finished_at DESC,e.number DESC LIMIT 1`;

/** Read the cached hierarchy and units of one customer (Ruling 8). */
export async function readOrgUnitTreeCache(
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
  private readonly cache: Pick<
    CacheService,
    'reserve' | 'release' | 'replace' | 'get'
  >;
  private readonly jobStart: Pick<JobStart, 'start'>;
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
      type: DIRECTORY_SYNC_TYPE,
      options: {},
      data: { orgUnits: [] },
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId,
    });
    return answer.jobId;
  }

  /**
   * Start one job in the background for a stale read (Rulings 4 and 6). A start failure or a
   * refused start logs and frees the claim; the call never throws.
   */
  async startStale(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<void> {
    const key = directorySyncClaimKey(DIRECTORY_SYNC_TYPE, customerId);
    const token = `starting:${randomUUID()}`;
    let reserved: unknown;
    try {
      reserved = await this.cache.reserve(key, token, ENTITY_INFLIGHT_SECONDS);
    } catch (error) {
      logSwallowedError('DirectorySync', error, correlationId);
      return;
    }
    if (!reserved) return;
    try {
      const jobId = await this.startJob(session, customerId, correlationId);
      try {
        await this.cache.replace(key, token, jobId);
      } catch (error) {
        logSwallowedError('DirectorySync', error, correlationId);
      }
    } catch (error) {
      try {
        await this.cache.release(key, token);
      } catch (releaseError) {
        logSwallowedError('DirectorySync', releaseError, correlationId);
      }
      logSwallowedError('DirectorySync', error, correlationId);
    }
  }

  /**
   * Start one job or join the claimed one, then wait for its latest execution to end (Rulings 5
   * and 6). A start failure frees the claim and answers the refusal of the start.
   */
  async refresh(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    deadlineMilliseconds: number = DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
  ): Promise<DirectorySyncOutcome> {
    const deadline = this.now() + deadlineMilliseconds;
    const key = directorySyncClaimKey(DIRECTORY_SYNC_TYPE, customerId);
    let jobId: string | null = null;
    for (;;) {
      const token = `starting:${randomUUID()}`;
      const reserved = await this.cache.reserve(
        key,
        token,
        ENTITY_INFLIGHT_SECONDS,
      );
      if (reserved) {
        try {
          jobId = await this.startJob(session, customerId, correlationId);
        } catch (error) {
          await this.cache
            .release(key, token)
            .catch((releaseError) =>
              logSwallowedError('DirectorySync', releaseError, correlationId),
            );
          throw error;
        }
        await this.cache.replace(key, token, jobId).catch((error) => {
          logSwallowedError('DirectorySync', error, correlationId);
        });
        break;
      }
      const claimed = await this.claimed(key, deadline);
      if (claimed === 'expired') {
        return timeoutOutcome(null);
      }
      if (claimed !== null) {
        jobId = claimed;
        break;
      }
      // The claim is free again: a failed start released it. Reserve and start our own job.
    }
    if (jobId === null) return timeoutOutcome(null);
    const outcome = await this.waitFor(jobId, deadline);
    // The claim ends with the terminal execution. The key TTL still bounds a crashed refresh,
    // and a timeout keeps the claim because the job is still in flight (Ruling 6).
    if (!outcome.timedOut) {
      try {
        await this.cache.release(key, jobId);
      } catch (error) {
        logSwallowedError('DirectorySync', error, correlationId);
      }
    }
    return outcome;
  }

  /** The claimed job ID, or null when the claim is free again, or `expired` at the deadline. */
  private async claimed(
    key: string,
    deadline: number,
  ): Promise<string | null | 'expired'> {
    let delay = DIRECTORY_SYNC_FIRST_READ_MILLISECONDS;
    for (;;) {
      const remaining = deadline - this.now();
      if (remaining <= 0) return 'expired';
      await this.sleep(Math.min(delay, remaining));
      const value = await this.cache.get(key);
      if (value === null) return null;
      if (z.uuid().safeParse(value).success) return value;
      delay = DIRECTORY_SYNC_POLL_MILLISECONDS;
    }
  }

  /** Wait for the latest execution row of the job, reading after 250 ms then every 1.5 s. */
  private async waitFor(
    jobId: string,
    deadline: number,
  ): Promise<DirectorySyncOutcome> {
    let delay = DIRECTORY_SYNC_FIRST_READ_MILLISECONDS;
    for (;;) {
      const remaining = deadline - this.now();
      if (remaining <= 0) return timeoutOutcome(jobId);
      await this.sleep(Math.min(delay, remaining));
      const execution = await this.latestExecution(jobId);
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
