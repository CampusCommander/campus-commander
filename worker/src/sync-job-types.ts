import {
  ENTITY_INFLIGHT_SECONDS,
  deviceSyncFailureSchema,
  entityEventSchema,
  entityEventsChannel,
  entityKey,
  entitySyncJobSchema,
  inflightKey,
  queryGenerationKey,
  type BatteryObservation,
  type DeviceObservation,
  type EntityEvent,
  type EntitySyncJob,
  type EntityType,
  type UserObservation,
} from '@campus/application-contracts';
import {
  BATCH_DEFAULTS,
  CredentialError,
  GoogleConnectionError,
  type BatchFailure,
  type CredentialCipher,
  type DelegatedCredential,
  type DeviceState,
  type QuotaWaitOptions,
  type UserReads,
} from '@campus/google-connection';
import {
  batchResultsPath,
  batchResultsRoundPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import { recordSeconds, type EntityCache } from './entity-cache';
import { readQuotaWait, type DeviceSyncDatabase } from './device-sync';
import { DeviceSyncError } from './device-sync';
import { warnSwallowedError } from './error-log';
import type {
  JobCacheStep,
  JobExternalStep,
  JobFailedBatchContext,
  JobFinishedContext,
  JobItem,
  JobItemValue,
  JobListPage,
  JobListReadContext,
  JobListStep,
  JobListSummaryContext,
  JobSingleStep,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
} from './job-types';
import { finishedFailure, JobListFailure } from './job-types';

/**
 * The sync-by-ID job types of design 7.2 (`deviceSync` and `userSync`, design 2.4 answer 7).
 *
 * Decision E: `fetchFromApi` reads Google only, and `updateEntityCache` writes the EntityCache and
 * Redis only. Both run on the slice 5 flows with no flow change. Every item travels in the batch
 * files, and no table holds an entity ID of a job (owner rules, design section 1).
 */

/** The entity read of one refresh round (`worker/src/entity-reader.ts`). */
export interface EntityReader {
  deviceBatch(
    credential: DelegatedCredential,
    customerId: string,
    ids: readonly string[],
    signal: AbortSignal,
    onRound?: () => Promise<void>,
  ): Promise<{ devices: DeviceObservation[]; missing: string[] }>;
  batteryBatch(
    credential: DelegatedCredential,
    customerId: string,
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<BatteryObservation[]>;
  userBatch(
    credential: DelegatedCredential,
    customerId: string,
    ids: readonly string[],
    signal: AbortSignal,
    onRound?: () => Promise<void>,
  ): Promise<{ users: UserObservation[]; missing: string[] }>;
  /** One device page from its token (design 7.2 `listFromApi`, ruling 4). */
  devicePage(
    credential: DelegatedCredential,
    customerId: string,
    pageToken: string | undefined,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): Promise<{ devices: DeviceObservation[]; next: string | undefined }>;
  /** One battery page from its token. The battery pages follow the device pages. */
  batteryPage(
    credential: DelegatedCredential,
    customerId: string,
    pageToken: string | undefined,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): Promise<{ batteries: BatteryObservation[]; next: string | undefined }>;
  /** One user page from its token. */
  userPage(
    credential: DelegatedCredential,
    customerId: string,
    pageToken: string | undefined,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): Promise<{ users: UserObservation[]; next: string | undefined }>;
}

export interface SyncJobDependencies {
  readonly database: DeviceSyncDatabase;
  readonly cipher: Pick<CredentialCipher, 'open'>;
  readonly reader: EntityReader;
  readonly cache: EntityCache;
  /** The clock of the observation stamp. A test pins it; the worker reads Postgres. */
  readonly now?: () => Date;
  readonly backoff?: (attempt: number) => number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

/** What a step needs when it reads Google through a reader of its own. */
export type SyncStepDependencies = Omit<SyncJobDependencies, 'reader'>;

/** The four sync types of the production frame: the sync by ID and the two full syncs. */
export function createSyncJobTypes(
  dependencies: SyncJobDependencies,
): readonly JobTypeDefinition[] {
  return [
    {
      type: 'deviceSync',
      dataKey: 'devices',
      itemActions: null,
      steps: ['fetchFromApi', 'updateEntityCache'],
      resultStep: 'updateEntityCache',
      handlers: {
        fetchFromApi: deviceFetch(dependencies),
        updateEntityCache: deviceCache(dependencies),
      },
      finished: finishedHook(dependencies, 'device'),
    },
    {
      type: 'userSync',
      dataKey: 'users',
      itemActions: null,
      steps: ['fetchFromApi', 'updateEntityCache'],
      resultStep: 'updateEntityCache',
      handlers: {
        fetchFromApi: userFetch(dependencies),
        updateEntityCache: userCache(dependencies),
      },
      finished: finishedHook(dependencies, 'user'),
    },
    deviceFullSync(dependencies),
    userFullSync(dependencies),
  ];
}

/**
 * The full device sync ("Sync All Devices", design 2.4 answer 7, design 7.2 row `deviceFullSync`).
 *
 * The listing reads one Google page per round file, `split` plans one cache batch per non-empty
 * device page, `aggregateDataset` names the absent entities, and `updateEntityCacheAggregate`
 * applies the removals, the batteries, and the cache state row. The observation kind `list` keeps
 * the removal fence of 023: a page stamps its own read time, and a removal passes the listing start
 * as its observation time, so a sync by ID that observed a device later keeps it.
 */
function deviceFullSync(dependencies: SyncJobDependencies): JobTypeDefinition {
  return {
    type: 'deviceFullSync',
    itemActions: null,
    // The listing pages are the batch source, so the jobConfig holds no item list (ruling 4).
    steps: ['updateEntityCache'],
    head: ['listFromApi'],
    tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
    resultStep: 'updateEntityCache',
    // The aggregate names removals. Only the cache write after it reports applied outcomes (R7).
    appliedStep: 'updateEntityCacheAggregate',
    handlers: {
      listFromApi: deviceListing(dependencies),
      updateEntityCache: deviceCache(dependencies, 'list'),
      aggregateDataset: aggregateStep(dependencies, 'device'),
      updateEntityCacheAggregate: aggregateCache(dependencies, 'device'),
    },
    plan: (context) => listingPlan(context.store, context),
    // A batch whose cache write never landed recovers its entities from the listing page (R8).
    failedBatchItems: listingPageItems,
    failureCode: listingFailureCode,
    finished: fullSyncFinished(dependencies, 'device'),
  };
}

/** The full user sync (design 7.2 row `userFullSync`). It reads no battery page and no tree. */
function userFullSync(dependencies: SyncJobDependencies): JobTypeDefinition {
  return {
    type: 'userFullSync',
    itemActions: null,
    // The listing pages are the batch source, so the jobConfig holds no item list (ruling 4).
    steps: ['updateEntityCache'],
    head: ['listFromApi'],
    tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
    resultStep: 'updateEntityCache',
    // The aggregate names removals. Only the cache write after it reports applied outcomes (R7).
    appliedStep: 'updateEntityCacheAggregate',
    handlers: {
      listFromApi: userListing(dependencies),
      updateEntityCache: userCache(dependencies, 'list'),
      aggregateDataset: aggregateStep(dependencies, 'user'),
      updateEntityCacheAggregate: aggregateCache(dependencies, 'user'),
    },
    plan: (context) => listingPlan(context.store, context),
    // A batch whose cache write never landed recovers its entities from the listing page (R8).
    failedBatchItems: listingPageItems,
    failureCode: listingFailureCode,
    finished: fullSyncFinished(dependencies, 'user'),
  };
}

/* --------------------------------------------------------------------------------------------- */
/* The Google read step                                                                           */
/* --------------------------------------------------------------------------------------------- */

/** The credential read of one round (`cc.job_google_credential`, eng-lead ruling 7). */
interface JobCredential {
  readonly generation: number;
  readonly credentialId: string;
  readonly envelope: unknown;
}

/** One item failure of a whole round: a Google answer or a credential refusal, never a crash. */
class SyncRoundFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'SyncRoundFailure';
    this.code = code;
  }
}

/** A fault of a file or of an answer of this module. The frame answers 503 (guard G3). */
class SyncStepInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncStepInputError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one entity ID of an item and its value (design 5.3). */
function entryOf(item: JobItem): [id: string, value: JobItemValue] {
  const keys = Object.keys(item);
  const key = keys[0];
  if (keys.length !== 1 || key === undefined)
    throw new SyncStepInputError('The job item holds exactly one entity ID.');
  const value = item[key];
  return [key, value === undefined ? {} : value];
}

function idsOf(items: readonly JobItem[]): string[] {
  return items.map((item) => entryOf(item)[0]);
}

/**
 * Review round 1, R3: the failure entries of a cache batch that a cancel request stopped before
 * it applied. The items keep their IDs so the summary counts them, and no changed field claims an
 * unapplied write.
 */
function cancelledEntries(
  entries: readonly [id: string, value: JobItemValue][],
): JobStepArrays {
  return {
    success: [],
    failure: entries.map(([id]) => ({ [id]: { error: 'cancelled' } })),
  };
}

function failureArrays(ids: readonly string[], code: string): JobStepArrays {
  return {
    success: [],
    failure: ids.map((id) => ({ [id]: { error: code } })),
  };
}

const defaultBackoff = (attempt: number) =>
  Math.min(60_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 500);

async function defaultSleep(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) throw new DeviceSyncError('worker-stopping');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(new DeviceSyncError('worker-stopping'));
    };
    signal.addEventListener('abort', abort, { once: true });
    timer.unref();
  });
}

/** Postgres stamps freshness before the Google read, as the released runner did. */
async function observationStamp(
  dependencies: SyncStepDependencies,
): Promise<string> {
  if (dependencies.now) return dependencies.now().toISOString();
  const answer = (
    await dependencies.database.query('SELECT clock_timestamp() AS result', [])
  ).rows[0]?.['result'];
  const stamp =
    answer instanceof Date || typeof answer === 'string'
      ? new Date(answer)
      : new Date(Number.NaN);
  if (Number.isNaN(stamp.getTime()))
    throw new DeviceSyncError('store-unavailable');
  return stamp.toISOString();
}

async function extendClaim(
  dependencies: SyncStepDependencies,
  customerId: string,
  type: EntityType,
  ids: readonly string[],
): Promise<void> {
  await dependencies.cache
    .extendMembers(inflightKey(type, customerId), ids, ENTITY_INFLIGHT_SECONDS)
    .catch((failure: unknown) => warnSwallowedError('SyncJob', failure));
}

/**
 * Free the in-flight claim of the IDs whose outcome this step recorded, so the next stale read
 * dispatches them again. A cache fault keeps the claim until it expires.
 */
async function releaseClaims(
  dependencies: SyncStepDependencies,
  customerId: string,
  type: EntityType,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await dependencies.cache
    .removeMembers(inflightKey(type, customerId), [...ids])
    .catch((failure: unknown) => warnSwallowedError('SyncJob', failure));
}

/**
 * Open the Google credential of the job generation. A changed generation or a disconnected
 * connection fails each item of the round with `connection-changed` (eng-lead ruling 7).
 */
async function openCredential(
  dependencies: SyncStepDependencies,
  context: JobStepContext,
): Promise<DelegatedCredential> {
  let answer: unknown;
  try {
    answer = (
      await dependencies.database.query(
        'SELECT cc.job_google_credential($1,$2) AS result',
        [context.customerId, context.jobId],
      )
    ).rows[0]?.['result'];
  } catch (error) {
    const detail = isRecord(error) ? error['detail'] : undefined;
    if (
      detail === 'credential-changed' ||
      detail === 'connection-disconnected' ||
      detail === 'restore-revalidation-required'
    )
      throw new SyncRoundFailure('connection-changed');
    throw error;
  }
  if (
    !isRecord(answer) ||
    typeof answer['generation'] !== 'number' ||
    typeof answer['credentialId'] !== 'string'
  )
    throw new DeviceSyncError('store-unavailable');
  const credential: JobCredential = {
    generation: answer['generation'],
    credentialId: answer['credentialId'],
    envelope: answer['envelope'],
  };
  return dependencies.cipher.open(credential.envelope, {
    recordId: credential.credentialId,
    customerId: context.customerId,
    generation: credential.generation,
  });
}

/**
 * Run one Google read. A Google answer or a credential refusal is an item failure with today's
 * code; every other fault is an infrastructure fault and reaches the frame (guard G3).
 */
async function readRound<T>(
  dependencies: SyncStepDependencies,
  context: JobStepContext,
  type: EntityType,
  ids: readonly string[],
  read: () => Promise<T>,
): Promise<{ value: T } | { failure: string }> {
  const backoff = dependencies.backoff ?? defaultBackoff;
  const sleep = dependencies.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return { value: await read() };
    } catch (error) {
      if (error instanceof SyncRoundFailure) return { failure: error.code };
      if (error instanceof CredentialError)
        return { failure: 'key-unavailable' };
      if (error instanceof GoogleConnectionError) {
        if (
          error.code === 'quota' &&
          attempt < BATCH_DEFAULTS.maxQuotaRetries
        ) {
          await extendClaim(dependencies, context.customerId, type, ids);
          await sleep(backoff(attempt), context.signal);
          continue;
        }
        return { failure: error.code };
      }
      throw error;
    }
  }
}

/**
 * The telemetry read retries its own quota answer, as the released runner did. An exhausted budget
 * is a round failure, never a Directory retry: the outer read must not start a second telemetry
 * budget (review round 1, R5).
 */
async function batteriesWithRetry(
  dependencies: SyncJobDependencies,
  credential: DelegatedCredential,
  context: JobStepContext,
  ids: readonly string[],
): Promise<BatteryObservation[]> {
  const backoff = dependencies.backoff ?? defaultBackoff;
  const sleep = dependencies.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await dependencies.reader.batteryBatch(
        credential,
        context.customerId,
        ids,
        context.signal,
      );
    } catch (error) {
      if (!(error instanceof GoogleConnectionError) || error.code !== 'quota')
        throw error;
      if (attempt >= BATCH_DEFAULTS.maxQuotaRetries)
        throw new SyncRoundFailure('quota');
      await extendClaim(dependencies, context.customerId, 'device', ids);
      await sleep(backoff(attempt), context.signal);
    }
  }
}

/** The device read: the Directory batch, then the telemetry batch of the present IDs. */
export function deviceFetch(
  dependencies: SyncJobDependencies,
): JobExternalStep {
  return {
    rounds: (items) => [items],
    async sendRound(group, context) {
      const ids = idsOf(group);
      const stamp = await observationStamp(dependencies);
      const read = await readRound(
        dependencies,
        context,
        'device',
        ids,
        async () => {
          const credential = await openCredential(dependencies, context);
          const devices = await dependencies.reader.deviceBatch(
            credential,
            context.customerId,
            ids,
            context.signal,
            () => extendClaim(dependencies, context.customerId, 'device', ids),
          );
          const present = devices.devices.map((device) => device.deviceId);
          let batteries: BatteryObservation[] | null = null;
          if (present.length > 0)
            try {
              batteries = await batteriesWithRetry(
                dependencies,
                credential,
                context,
                present,
              );
            } catch (error) {
              // A telemetry failure keeps the stored battery fields. The Directory data still lands.
              if (
                context.signal.aborted ||
                !(error instanceof GoogleConnectionError) ||
                error.code === 'quota'
              )
                throw error;
            }
          return { devices, batteries };
        },
      );
      if ('failure' in read) {
        await releaseClaims(dependencies, context.customerId, 'device', ids);
        return failureArrays(ids, read.failure);
      }
      const batteryById = new Map(
        (read.value.batteries ?? []).map((entry) => [entry.deviceId, entry]),
      );
      const success: JobItem[] = read.value.devices.devices.map((device) => {
        const battery = batteryById.get(device.deviceId);
        return {
          [device.deviceId]: {
            ...device,
            ...(battery
              ? { battery: battery.battery, reports: battery.reports }
              : {}),
            observedAt: stamp,
          },
        };
      });
      // A 404 is the observed state of a sync. The frame passes success entries to `apply`, so the
      // removal travels as a success entry (eng-lead ruling 4, guard G6).
      for (const id of read.value.devices.missing)
        success.push({ [id]: { removed: true, observedAt: stamp } });
      return { success, failure: [] };
    },
  };
}

/** The per-device state reader of the import validation refresh. */
export interface DeviceStatesReader {
  deviceStates(
    credential: DelegatedCredential,
    customerId: string,
    deviceIds: readonly string[],
    signal: AbortSignal,
  ): Promise<DeviceState[]>;
}

/** Map one failed part of a read of states to the error code of its item failure. */
function stateFailureCode(failure: BatchFailure): string {
  if (failure.kind === 'invalid-response') return 'invalid-response';
  if (failure.kind === 'aborted' || failure.status === 0)
    return 'network-failure';
  if (failure.kind === 'quota' || failure.status === 429) return 'quota';
  const reason = failure.reason ?? '';
  if (reason === 'unauthorized_client') return 'delegation-not-authorized';
  if (
    ['invalid_grant', 'invalid_client', 'deleted_client'].includes(reason) ||
    failure.status === 401
  )
    return 'credential-rejected';
  if (reason === 'accessNotConfigured') return 'api-not-enabled';
  if (
    ['domainPolicy', 'access_denied', 'admin_policy_enforced'].includes(reason)
  )
    return 'policy-restricted';
  if (reason === 'invalid_scope') return 'scope-mismatch';
  if (
    ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(
      reason,
    )
  )
    return 'quota';
  if (failure.status === 403) return 'permission-denied';
  if (failure.status >= 500) return 'provider-unavailable';
  return 'request-failed';
}

/**
 * What Google answered for one entity of a refresh: its state, null for an entity that Google does
 * not hold, or the code of its fault.
 */
type EntityAnswer =
  | { readonly state: DeviceObservation | UserObservation | null }
  | { readonly error: string };

/**
 * The read of an import validation job (review ruling R6). `read` keeps each found observation, each
 * missing entity, and each read failure separate. A whole round failure still fails every item with
 * the mapped code.
 */
function statesFetch(
  dependencies: SyncStepDependencies,
  type: EntityType,
  read: (
    credential: DelegatedCredential,
    ids: readonly string[],
    context: JobStepContext,
  ) => Promise<readonly (readonly [id: string, answer: EntityAnswer])[]>,
): JobExternalStep {
  return {
    rounds: (items) => [items],
    async sendRound(group, context) {
      const ids = idsOf(group);
      const stamp = await observationStamp(dependencies);
      const answers = await readRound(
        dependencies,
        context,
        type,
        ids,
        async () =>
          await read(await openCredential(dependencies, context), ids, context),
      );
      if ('failure' in answers) {
        await releaseClaims(dependencies, context.customerId, type, ids);
        return failureArrays(ids, answers.failure);
      }
      const success: JobItem[] = [];
      const failure: JobItem[] = [];
      for (const [id, answer] of answers.value)
        if ('error' in answer) failure.push({ [id]: { error: answer.error } });
        else
          success.push({
            [id]:
              answer.state === null
                ? { removed: true, observedAt: stamp }
                : { ...answer.state, observedAt: stamp },
          });
      await releaseClaims(
        dependencies,
        context.customerId,
        type,
        idsOf(failure),
      );
      return { success, failure };
    },
  };
}

/** The device read of the import validation job: one `deviceStates` call. */
export function deviceStatesFetch(
  dependencies: SyncStepDependencies,
  reader: DeviceStatesReader,
): JobExternalStep {
  return statesFetch(
    dependencies,
    'device',
    async (credential, ids, { customerId, signal }) =>
      (await reader.deviceStates(credential, customerId, ids, signal)).map(
        (state) => [
          state.deviceId,
          state.status === 'failed'
            ? { error: stateFailureCode(state.failure) }
            : { state: state.status === 'found' ? state.device : null },
        ],
      ),
  );
}

/** The read of each user state in the refresh of a user import. */
export interface UserStatesReader {
  userStates(
    credential: DelegatedCredential,
    userIds: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserObservation>>;
}

/**
 * The longest user read of one batch. Users that never get an answer can hold their requests in
 * turns for hours, and the job flow ends a step call after one hour. The whole batch then fails. At
 * this limit the read ends, and only the users without an answer fail.
 */
const USER_STATES_LIMIT_MS = 30 * 60_000;

/**
 * The user read of the import validation job: one `userStates` call. Each asked user gets one entry,
 * so a user that the read leaves out fails too.
 */
export function userStatesFetch(
  dependencies: SyncStepDependencies,
  reader: UserStatesReader,
): JobExternalStep {
  return statesFetch(
    dependencies,
    'user',
    async (credential, ids, { signal }) => {
      const { values, missing, failed } = await reader.userStates(
        credential,
        ids,
        AbortSignal.any([signal, AbortSignal.timeout(USER_STATES_LIMIT_MS)]),
      );
      const removed = new Set(missing);
      return ids.map((id) => {
        const state = values.get(id) ?? (removed.has(id) ? null : undefined);
        if (state !== undefined) return [id, { state }];
        const fault = failed.get(id);
        return [
          id,
          { error: fault ? stateFailureCode(fault) : 'invalid-response' },
        ];
      });
    },
  );
}

/** The user read: one Directory batch. */
function userFetch(dependencies: SyncJobDependencies): JobExternalStep {
  return {
    rounds: (items) => [items],
    async sendRound(group, context) {
      const ids = idsOf(group);
      const stamp = await observationStamp(dependencies);
      const read = await readRound(
        dependencies,
        context,
        'user',
        ids,
        async () => {
          const credential = await openCredential(dependencies, context);
          return await dependencies.reader.userBatch(
            credential,
            context.customerId,
            ids,
            context.signal,
            () => extendClaim(dependencies, context.customerId, 'user', ids),
          );
        },
      );
      if ('failure' in read) {
        await releaseClaims(dependencies, context.customerId, 'user', ids);
        return failureArrays(ids, read.failure);
      }
      const success: JobItem[] = read.value.users.map((user) => ({
        [user.userId]: { ...user, observedAt: stamp },
      }));
      for (const id of read.value.missing)
        success.push({ [id]: { removed: true, observedAt: stamp } });
      return { success, failure: [] };
    },
  };
}

/* --------------------------------------------------------------------------------------------- */
/* The EntityCache write step                                                                     */
/* --------------------------------------------------------------------------------------------- */

/** The compared fields of a device record (design 12 Q15). */
const deviceFields = [
  'deviceId',
  'serialNumber',
  'model',
  'assetTag',
  'orgUnitPath',
  'lastContact',
  'annotatedLocation',
  'annotatedUser',
  'notes',
  'autoUpdateThrough',
  'status',
  'battery',
  'lastEntitySync',
] as const;

/** The compared fields of a user record (design 12 Q15). */
const userFields = [
  'userId',
  'primaryEmail',
  'orgUnitPath',
  'givenName',
  'familyName',
  'fullName',
  'suspended',
  'suspensionReason',
  'archived',
  'lastLoginTime',
  'creationTime',
  'twoStepEnrolled',
  'isAdmin',
  'isDelegatedAdmin',
  'department',
  'title',
  'aliases',
  'customSchemas',
  'lastEntitySync',
] as const;

/** The upsert keys of a device observation, the columns of `cc.upsert_devices`. */
const deviceObservationFields = [
  'deviceId',
  'serialNumber',
  'model',
  'assetTag',
  'orgUnitPath',
  'lastContact',
  'autoUpdateThrough',
  'annotatedLocation',
  'annotatedUser',
  'notes',
  'status',
] as const;

/** The upsert keys of a user observation, the columns of `cc.upsert_users`. */
const userObservationFields = [
  'userId',
  'primaryEmail',
  'orgUnitPath',
  'givenName',
  'familyName',
  'fullName',
  'suspended',
  'suspensionReason',
  'archived',
  'lastLoginTime',
  'creationTime',
  'twoStepEnrolled',
  'isAdmin',
  'isDelegatedAdmin',
  'department',
  'title',
  'aliases',
  'customSchemas',
] as const;

interface StoredRecord {
  readonly version: number;
  readonly record: Record<string, unknown>;
}

function observedAtOf(value: JobItemValue | undefined): string {
  const stamp = value?.['observedAt'];
  if (typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)))
    return stamp;
  throw new SyncStepInputError(
    'The sync result entry holds no observation time.',
  );
}

/** The changed fields of the record after the write, and no unchanged field (guard G6). */
function changedFields(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  fields: readonly string[],
): JobItemValue {
  const changed: Record<string, unknown> = {};
  if (!after) return changed;
  for (const field of fields)
    if (JSON.stringify(before?.[field]) !== JSON.stringify(after[field]))
      changed[field] = after[field];
  return changed;
}

function observationOf(
  value: JobItemValue,
  fields: readonly string[],
): Record<string, unknown> {
  const observation: Record<string, unknown> = {};
  for (const field of fields)
    if (value[field] !== undefined) observation[field] = value[field];
  return observation;
}

function recordsById(value: unknown): Map<string, StoredRecord> {
  const records = new Map<string, StoredRecord>();
  if (!Array.isArray(value))
    throw new SyncStepInputError('The stored records read answered no list.');
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !isRecord(entry['record']) ||
      typeof entry['version'] !== 'number'
    )
      throw new SyncStepInputError(
        'The stored record read answered no record.',
      );
    const record = entry['record'];
    const id = record['deviceId'] ?? record['userId'];
    if (typeof id !== 'string')
      throw new SyncStepInputError('The stored record names no entity ID.');
    records.set(id, { version: entry['version'], record });
  }
  return records;
}

function removedList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string'))
    throw new SyncStepInputError('The removal answer is invalid.');
  return value as string[];
}

async function store(
  dependencies: SyncStepDependencies,
  sql: string,
  values: unknown[],
): Promise<unknown> {
  return (await dependencies.database.query(sql, values)).rows[0]?.['result'];
}

/** Write the Redis records and evict the accepted removals (design 6.2 step 2b). */
async function writeCache(
  dependencies: SyncStepDependencies,
  type: EntityType,
  context: JobStepContext,
  after: Map<string, StoredRecord>,
  removed: ReadonlySet<string>,
): Promise<void> {
  const entries = [...after.entries()].map(([id, entry]) => ({
    key: entityKey(type, context.customerId, id),
    value: JSON.stringify(entry),
    seconds: recordSeconds(String(entry.record['lastEntitySync'])),
  }));
  if (entries.length > 0) await dependencies.cache.setRecords(entries);
  if (removed.size > 0)
    await dependencies.cache.remove(
      [...removed].map((id) => entityKey(type, context.customerId, id)),
    );
}

/**
 * Publish `entity-batch` after the writes (eng-lead ruling 6, guard G12). The event names the
 * applied IDs only, so a cancelled batch names no ID (guard G10). Publication is best effort: a
 * pub/sub fault after an applied write changes no answer (review round 1, R6).
 */
async function publishBatch(
  dependencies: SyncStepDependencies,
  type: EntityType,
  context: JobStepContext,
  ids: readonly string[],
  removed: readonly string[],
): Promise<void> {
  if (ids.length === 0 && removed.length === 0) return;
  const event: EntityEvent = {
    type: 'entity-batch',
    jobId: context.jobId,
    entityType: type,
    batch: context.batch,
    batchCount:
      context.batchCount >= 1
        ? context.batchCount
        : Math.max(1, context.batch + 1),
    ids: [...ids],
    removedIds: [...removed],
  };
  try {
    await dependencies.cache.publish(
      entityEventsChannel(context.customerId),
      JSON.stringify(event),
    );
  } catch (failure) {
    warnSwallowedError('SyncJob', failure);
  }
}

/**
 * The device cache write: the upsert, the batteries, the removals, Redis, and the event.
 *
 * The observation kind is `read` for a sync by ID and `list` for a full sync page. A full sync page
 * holds no 404: its removals come from `aggregateDataset`, so it releases no in-flight claim and
 * publishes no `entity-batch` event (the `full-sync` event covers the run).
 */
export function deviceCache(
  dependencies: SyncJobDependencies,
  observation: 'read' | 'list' = 'read',
): JobCacheStep {
  return {
    input: observation === 'list' ? 'listFromApi' : 'fetchFromApi',
    inputPath:
      observation === 'list'
        ? (context) => listingPagePath(context)
        : undefined,
    async apply(success, context) {
      const entries = success.map(entryOf);
      // Review round 1, R3. A cancel request that arrived before this batch applied refuses the
      // unapplied work: no EntityCache row, no Redis record, and no entity-batch event (guard
      // G10). The fetched items record `cancelled`, so the batch ends cancelled. Earlier batches
      // keep their applied result files and changed fields.
      if (context.cancelRequested === true) return cancelledEntries(entries);
      if (observation === 'read')
        await releaseClaims(
          dependencies,
          context.customerId,
          'device',
          entries.map(([id]) => id),
        );
      if (entries.length === 0) return { success: [], failure: [] };
      const present = entries.filter(([, value]) => value['removed'] !== true);
      const removedIds = entries
        .filter(([, value]) => value['removed'] === true)
        .map(([id]) => id);
      const observedAt = observedAtOf(entries[0]?.[1]);
      const presentIds = present.map(([id]) => id);
      const before =
        presentIds.length > 0
          ? recordsById(
              await store(
                dependencies,
                'SELECT cc.read_device_records($1,$2) AS result',
                [context.customerId, JSON.stringify(presentIds)],
              ),
            )
          : new Map<string, StoredRecord>();
      if (present.length > 0) {
        const observations = present.map(([, value]) =>
          observationOf(value, deviceObservationFields),
        );
        await store(
          dependencies,
          'SELECT cc.upsert_devices($1,$2,$3,$4) AS result',
          [
            context.customerId,
            JSON.stringify(observations),
            observedAt,
            observation,
          ],
        );
        const batteries = present
          .filter(
            ([, value]) =>
              value['battery'] !== undefined && value['reports'] !== undefined,
          )
          .map(([id, value]) => ({
            deviceId: id,
            battery: value['battery'],
            reports: value['reports'],
          }));
        if (batteries.length > 0)
          await store(
            dependencies,
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [context.customerId, JSON.stringify(batteries)],
          );
      }
      // The store answers the removals this observation holds. A 404 older than a newer presence
      // removes nothing (guard G5: the stamp is the read time, never the job creation time).
      const removed = new Set(
        removedIds.length > 0
          ? removedList(
              await store(
                dependencies,
                'SELECT cc.soft_delete_devices($1,$2,$3) AS result',
                [context.customerId, JSON.stringify(removedIds), observedAt],
              ),
            )
          : [],
      );
      const allIds = [...presentIds, ...removedIds];
      const after =
        allIds.length > 0
          ? recordsById(
              await store(
                dependencies,
                'SELECT cc.read_device_records($1,$2) AS result',
                [context.customerId, JSON.stringify(allIds)],
              ),
            )
          : new Map<string, StoredRecord>();
      const applied: JobItem[] = present.map(([id]) => ({
        [id]: changedFields(
          before.get(id)?.record,
          after.get(id)?.record,
          deviceFields,
        ),
      }));
      for (const id of removedIds)
        applied.push({ [id]: removed.has(id) ? { removed: true } : {} });
      await writeCache(dependencies, 'device', context, after, removed);
      if (observation === 'read')
        await publishBatch(dependencies, 'device', context, presentIds, [
          ...removed,
        ]);
      return { success: applied, failure: [] };
    },
  };
}

/** The user cache write: the upsert, the removals, Redis, and the event. */
export function userCache(
  dependencies: SyncStepDependencies,
  observation: 'read' | 'list' = 'read',
): JobCacheStep {
  return {
    input: observation === 'list' ? 'listFromApi' : 'fetchFromApi',
    inputPath:
      observation === 'list'
        ? (context) => listingPagePath(context)
        : undefined,
    async apply(success, context) {
      const entries = success.map(entryOf);
      // Review round 1, R3: the same pre-upsert cancellation boundary as the device cache.
      if (context.cancelRequested === true) return cancelledEntries(entries);
      if (observation === 'read')
        await releaseClaims(
          dependencies,
          context.customerId,
          'user',
          entries.map(([id]) => id),
        );
      if (entries.length === 0) return { success: [], failure: [] };
      const present = entries.filter(([, value]) => value['removed'] !== true);
      const removedIds = entries
        .filter(([, value]) => value['removed'] === true)
        .map(([id]) => id);
      const observedAt = observedAtOf(entries[0]?.[1]);
      const presentIds = present.map(([id]) => id);
      const before =
        presentIds.length > 0
          ? recordsById(
              await store(
                dependencies,
                'SELECT cc.read_user_records($1,$2) AS result',
                [context.customerId, JSON.stringify(presentIds)],
              ),
            )
          : new Map<string, StoredRecord>();
      if (present.length > 0) {
        const observations = present.map(([, value]) =>
          observationOf(value, userObservationFields),
        );
        await store(
          dependencies,
          'SELECT cc.upsert_users($1,$2,$3) AS result',
          [context.customerId, JSON.stringify(observations), observedAt],
        );
      }
      const removed = new Set(
        removedIds.length > 0
          ? removedList(
              await store(
                dependencies,
                'SELECT cc.soft_delete_users($1,$2,$3) AS result',
                [context.customerId, JSON.stringify(removedIds), observedAt],
              ),
            )
          : [],
      );
      const allIds = [...presentIds, ...removedIds];
      const after =
        allIds.length > 0
          ? recordsById(
              await store(
                dependencies,
                'SELECT cc.read_user_records($1,$2) AS result',
                [context.customerId, JSON.stringify(allIds)],
              ),
            )
          : new Map<string, StoredRecord>();
      const applied: JobItem[] = present.map(([id]) => ({
        [id]: changedFields(
          before.get(id)?.record,
          after.get(id)?.record,
          userFields,
        ),
      }));
      for (const id of removedIds)
        applied.push({ [id]: removed.has(id) ? { removed: true } : {} });
      await writeCache(dependencies, 'user', context, after, removed);
      if (observation === 'read')
        await publishBatch(dependencies, 'user', context, presentIds, [
          ...removed,
        ]);
      return { success: applied, failure: [] };
    },
  };
}

/* --------------------------------------------------------------------------------------------- */
/* The finish event                                                                               */
/* --------------------------------------------------------------------------------------------- */

/**
 * `job-finished` after `finalize` records the summary (eng-lead ruling 6). Its failure is null for
 * `completed`, the one Google code when every failure entry holds one code, and `request-failed`
 * otherwise. The finalize step records the same code on the execution row (review round 2, R7).
 */
function finishedHook(
  dependencies: SyncJobDependencies,
  type: EntityType,
): (context: JobFinishedContext) => Promise<void> {
  return async (context) => {
    const failure = finishedFailure(context.status, context.failure);
    const job: EntitySyncJob = entitySyncJobSchema.parse({
      jobId: context.jobId,
      customerId: context.customerId,
      entityType: type,
      batchCount: Math.max(1, context.batchCount),
      completedBatches: context.completedBatches,
      failedBatches: context.failedBatches,
      failure,
      createdAt: context.createdAt,
      finishedAt: context.finishedAt,
    });
    await dependencies.cache.publish(
      entityEventsChannel(context.customerId),
      JSON.stringify({ type: 'job-finished', job }),
    );
  };
}

/* --------------------------------------------------------------------------------------------- */
/* The full sync types: the listing, the aggregate, and the cache state row                      */
/* --------------------------------------------------------------------------------------------- */

/** The one listing step of a full sync (design 7.2). The flow names no step of a type. */
const listingStep = 'listFromApi';

/** The cached-ID page size of the removal aggregate and of the Redis refresh. */
const cachePageSize = 1_000;

/** The largest listing page or summary file. A page holds at most 300 devices or 500 users. */
const maximumListingFileBytes = 4 * 1024 * 1024;

/** The summary that the final file of the listing holds, under the customer ID key. */
interface ListingSummary {
  readonly observedAt: string;
  /** The device pages, or every user page. */
  readonly devicePages: number;
  /** The battery pages that follow the device pages. */
  readonly batteryPages: number;
  /** The round number of each non-empty data page, in page order. */
  readonly pageRounds: readonly number[];
  /** The entry count of each non-empty data page, in page order. */
  readonly pageSizes: readonly number[];
  readonly telemetryFailure?: string;
}

type ListingAnswer =
  | { readonly kind: 'failed'; readonly code: string }
  | { readonly kind: 'ok'; readonly summary: ListingSummary };

/** The cursor of one listing page: the part, the listing start, and a battery fault. */
interface ListingCursor {
  readonly phase: 'device' | 'battery';
  readonly observedAt: string;
  readonly telemetryFailure?: string;
}

function requireStore(context: JobStepContext): JobFileStore {
  if (!context.store)
    throw new SyncStepInputError('The job file store is unavailable.');
  return context.store;
}

function listingPath(jobId: string, executionId: string): string {
  return batchResultsPath(jobId, executionId, listingStep, 0);
}

function listingRoundPath(
  jobId: string,
  executionId: string,
  round: number,
): string {
  return batchResultsRoundPath(jobId, executionId, listingStep, 0, round);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The summary entry of the listing final file, or the failure code of a partial listing. */
async function readListingSummary(
  store: JobFileStore,
  jobId: string,
  executionId: string,
): Promise<ListingAnswer> {
  const path = listingPath(jobId, executionId);
  if (!(await store.exists(path)))
    throw new SyncStepInputError('The listing wrote no final file.');
  const file = await store.readJson(path, maximumListingFileBytes);
  if (!isJsonObject(file) || !Array.isArray(file['success']))
    throw new SyncStepInputError('The listing final file is invalid.');
  const failure = Array.isArray(file['failure']) ? file['failure'] : [];
  const code = failure.map((entry) => failureCodeOf(entry)).find(Boolean);
  if (code !== undefined) return { kind: 'failed', code };
  const entry = (file['success'] as unknown[])
    .filter(isJsonObject)
    .map((item) => Object.values(item)[0])
    .find(
      (value): value is Record<string, unknown> =>
        isJsonObject(value) &&
        typeof value['observedAt'] === 'string' &&
        typeof value['devicePages'] === 'number',
    );
  if (!entry)
    throw new SyncStepInputError('The listing final file holds no summary.');
  const pageRounds = entry['pageRounds'];
  const pageSizes = entry['pageSizes'];
  if (
    !Array.isArray(pageRounds) ||
    !Array.isArray(pageSizes) ||
    pageRounds.length !== pageSizes.length ||
    pageRounds.some((round) => typeof round !== 'number') ||
    pageSizes.some((size) => typeof size !== 'number')
  )
    throw new SyncStepInputError('The listing final file holds no page plan.');
  return {
    kind: 'ok',
    summary: {
      observedAt: entry['observedAt'] as string,
      devicePages: entry['devicePages'] as number,
      batteryPages: Number(entry['batteryPages'] ?? 0),
      pageRounds: pageRounds as number[],
      pageSizes: pageSizes as number[],
      ...(typeof entry['telemetryFailure'] === 'string'
        ? { telemetryFailure: entry['telemetryFailure'] }
        : {}),
    },
  };
}

function failureCodeOf(entry: unknown): string | undefined {
  if (!isJsonObject(entry)) return undefined;
  const value = Object.values(entry)[0];
  if (!isJsonObject(value)) return undefined;
  const code = value['error'];
  return typeof code === 'string' ? code : undefined;
}

/** One written round file of the listing. */
async function readListingRound(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  round: number,
): Promise<{
  success: JobItem[];
  cursor: Readonly<Record<string, unknown>> | undefined;
}> {
  const file = await store.readJson(
    listingRoundPath(jobId, executionId, round),
    maximumListingFileBytes,
  );
  if (!isJsonObject(file) || !Array.isArray(file['success']))
    throw new SyncStepInputError('The listing round file is invalid.');
  const success: JobItem[] = [];
  for (const entry of file['success']) {
    if (!isJsonObject(entry))
      throw new SyncStepInputError('The listing round file holds no item.');
    success.push(entry as JobItem);
  }
  const cursor = isJsonObject(file['cursor']) ? file['cursor'] : undefined;
  return { success, cursor };
}

async function listingCursor(
  dependencies: SyncJobDependencies,
  cursor: Readonly<Record<string, unknown>> | undefined,
): Promise<ListingCursor> {
  if (cursor === undefined)
    return {
      phase: 'device',
      observedAt: await observationStamp(dependencies),
    };
  const observedAt = cursor['observedAt'];
  if (typeof observedAt !== 'string')
    throw new SyncStepInputError('The listing cursor holds no start time.');
  return {
    phase: cursor['phase'] === 'battery' ? 'battery' : 'device',
    observedAt,
    ...(typeof cursor['telemetryFailure'] === 'string'
      ? { telemetryFailure: cursor['telemetryFailure'] }
      : {}),
  };
}

/** Map a Google or credential fault of one page to the listing fault of ruling 4. */
function listingFailure(error: unknown): never {
  if (error instanceof SyncRoundFailure) throw new JobListFailure(error.code);
  if (error instanceof CredentialError)
    throw new JobListFailure('key-unavailable');
  if (error instanceof GoogleConnectionError)
    throw new JobListFailure(error.code);
  throw error;
}

/**
 * The device listing: the device pages, then the battery pages (design 7.2, ruling 4). One page is
 * one round file with its next token, so a repeated call reads no written page again (guard G5).
 * A battery fault keeps the stored battery fields and records `telemetryFailure` (guard G11).
 */
function deviceListing(dependencies: SyncJobDependencies): JobListStep {
  return {
    async read(context: JobListReadContext): Promise<JobListPage> {
      const cursor = await listingCursor(dependencies, context.cursor);
      const quota = await readQuotaWait(
        dependencies.database,
        context.customerId,
      );
      const credential = await openCredential(dependencies, context).catch(
        listingFailure,
      );
      if (cursor.phase === 'device') {
        const page = await dependencies.reader
          .devicePage(
            credential,
            context.customerId,
            context.token ?? undefined,
            context.signal,
            quota,
          )
          .catch(listingFailure);
        const next = page.next ?? null;
        return {
          success: page.devices.map((device) => ({
            [device.deviceId]: { ...device, observedAt: cursor.observedAt },
          })),
          next,
          // The last device page hands the next part a null token (ruling 4).
          cursor:
            next === null
              ? { phase: 'battery', observedAt: cursor.observedAt }
              : { phase: 'device', observedAt: cursor.observedAt },
          ...(next === null ? { continues: true } : {}),
        };
      }
      try {
        const page = await dependencies.reader.batteryPage(
          credential,
          context.customerId,
          context.token ?? undefined,
          context.signal,
          quota,
        );
        return {
          success: page.batteries.map((battery) => ({
            [battery.deviceId]: {
              battery: battery.battery,
              reports: battery.reports,
            },
          })),
          next: page.next ?? null,
          cursor: { phase: 'battery', observedAt: cursor.observedAt },
        };
      } catch (error) {
        if (!(error instanceof GoogleConnectionError)) throw error;
        // The device data still lands, and the state row records the telemetry code (G11).
        return {
          success: [],
          next: null,
          cursor: {
            phase: 'battery',
            observedAt: cursor.observedAt,
            telemetryFailure: error.code,
          },
        };
      }
    },
    async summary(context: JobListSummaryContext): Promise<JobStepArrays> {
      const pages = context.pages;
      const continued = pages.findIndex((page) => page.continues);
      const devicePages = continued === -1 ? pages.length : continued + 1;
      // The battery pages follow the device pages, so the last of them names the battery outcome
      // (guard G11). The device data still lands.
      const battery = pages.slice(devicePages).at(-1)?.cursor;
      const telemetryFailure =
        typeof battery?.['telemetryFailure'] === 'string'
          ? battery['telemetryFailure']
          : undefined;
      return {
        success: [
          {
            [context.customerId]: listingSummaryOf(
              pages.slice(0, devicePages),
              pages.length - devicePages,
              telemetryFailure,
            ),
          },
        ],
        failure: [],
      };
    },
  };
}

/** The user listing: one Directory part (design 7.2 row `userFullSync`). */
function userListing(dependencies: SyncJobDependencies): JobListStep {
  return {
    async read(context: JobListReadContext): Promise<JobListPage> {
      const cursor = await listingCursor(dependencies, context.cursor);
      const quota = await readQuotaWait(
        dependencies.database,
        context.customerId,
      );
      const credential = await openCredential(dependencies, context).catch(
        listingFailure,
      );
      const page = await dependencies.reader
        .userPage(
          credential,
          context.customerId,
          context.token ?? undefined,
          context.signal,
          quota,
        )
        .catch(listingFailure);
      return {
        success: page.users.map((user) => ({
          [user.userId]: { ...user, observedAt: cursor.observedAt },
        })),
        next: page.next ?? null,
        cursor: { phase: 'device', observedAt: cursor.observedAt },
      };
    },
    async summary(context: JobListSummaryContext): Promise<JobStepArrays> {
      return {
        success: [
          {
            [context.customerId]: listingSummaryOf(context.pages, 0),
          },
        ],
        failure: [],
      };
    },
  };
}

/**
 * The summary entry: the listing start, the page counts, and the pages that hold an entity. The
 * plan batches one cache step per non-empty data page, and each batch reads its page round file
 * (ruling 4).
 */
function listingSummaryOf(
  pages: readonly {
    readonly round: number;
    readonly success: readonly JobItem[];
    readonly cursor: Readonly<Record<string, unknown>> | undefined;
  }[],
  batteryPages: number,
  telemetryFailure?: string,
): JobItemValue {
  const observedAt = pages[0]?.cursor?.['observedAt'];
  if (typeof observedAt !== 'string')
    throw new SyncStepInputError('The listing pages hold no start time.');
  const pageRounds: number[] = [];
  const pageSizes: number[] = [];
  for (const page of pages)
    if (page.success.length > 0) {
      pageRounds.push(page.round);
      pageSizes.push(page.success.length);
    }
  return {
    observedAt,
    devicePages: pages.length,
    batteryPages,
    pageRounds,
    pageSizes,
    ...(typeof telemetryFailure === 'string' ? { telemetryFailure } : {}),
  };
}

/**
 * The batch plan of a full sync: one batch per non-empty data page, and no batch file. A listing
 * that ended failed or cancelled plans no batch (guard G1).
 */
async function listingPlan(
  store: JobFileStore,
  context: {
    readonly jobId: string;
    readonly executionId: string;
  },
): Promise<{ counts: readonly number[]; groups: null }> {
  const answer = await readListingSummary(
    store,
    context.jobId,
    context.executionId,
  );
  if (answer.kind === 'failed') return { counts: [], groups: null };
  return { counts: answer.summary.pageSizes, groups: null };
}

/** The round file of one batch: the page that the plan named for it. */
async function listingPagePath(context: JobStepContext): Promise<string> {
  const store = requireStore(context);
  const answer = await readListingSummary(
    store,
    context.jobId,
    context.executionId,
  );
  if (answer.kind !== 'ok')
    throw new SyncStepInputError('The listing ended without a page plan.');
  const round = answer.summary.pageRounds[context.batch];
  if (round === undefined)
    throw new SyncStepInputError('The listing holds no page for this batch.');
  return listingRoundPath(context.jobId, context.executionId, round);
}

/**
 * The entity items of one result batch that wrote no cache file (review round 1, R8). The plan of
 * the listing names the round file of each batch, and that page holds the entities the batch
 * would have applied, so an interrupted batch reports them and never an empty fallback.
 */
async function listingPageItems(
  context: JobFailedBatchContext,
): Promise<readonly JobItem[]> {
  const answer = await readListingSummary(
    context.store,
    context.jobId,
    context.executionId,
  );
  if (answer.kind !== 'ok') return [];
  const round = answer.summary.pageRounds[context.batch];
  if (round === undefined) return [];
  const page = await readListingRound(
    context.store,
    context.jobId,
    context.executionId,
    round,
  );
  return page.success;
}

/**
 * `aggregateDataset`: the IDs that the listing does not hold, from the cached entities observed
 * before the listing start (ruling 4, guard G2). It calls no Google method and writes no
 * EntityCache row (guard G3).
 */
function aggregateStep(
  dependencies: SyncJobDependencies,
  type: EntityType,
): JobSingleStep {
  return {
    async run(context) {
      const store = requireStore(context);
      const answer = await readListingSummary(
        store,
        context.jobId,
        context.executionId,
      );
      if (answer.kind !== 'ok')
        throw new SyncStepInputError('The listing ended without a summary.');
      const listed = new Set<string>();
      for (let round = 1; round <= answer.summary.devicePages; round += 1) {
        const page = await readListingRound(
          store,
          context.jobId,
          context.executionId,
          round,
        );
        for (const entry of page.success) listed.add(entityIdOf(entry));
      }
      const removals: JobItem[] = [];
      let after: string | null = null;
      for (;;) {
        const ids = stringIds(
          await storeCall(
            dependencies,
            'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
            [
              context.customerId,
              type,
              answer.summary.observedAt,
              after,
              cachePageSize,
            ],
          ),
        );
        if (ids.length === 0) break;
        for (const id of ids)
          if (!listed.has(id)) removals.push({ [id]: { removed: true } });
        after = ids[ids.length - 1] as string;
      }
      return { success: removals, failure: [] };
    },
  };
}

/**
 * `updateEntityCacheAggregate`: the soft delete of the absent entities at the listing start, the
 * batteries, and the cache state row (rulings 4, 8, and 11). Then the Redis records and the query
 * generation. A removal passes the listing start, so a later observation keeps its entity (G2).
 *
 * Review round 3, R11: every applied slice writes its evidence beside the final file, so a fault
 * after the SQL commit keeps the confirmed removals and the battery before-records. A retry
 * continues from that evidence, and the errors branch composes the applied outcomes from it.
 */
function aggregateCache(
  dependencies: SyncJobDependencies,
  type: EntityType,
): JobCacheStep {
  return {
    input: 'aggregateDataset',
    async apply(success, context) {
      const entries = success.map(entryOf);
      const store = requireStore(context);
      const answer = await readListingSummary(
        store,
        context.jobId,
        context.executionId,
      );
      if (answer.kind !== 'ok')
        throw new SyncStepInputError('The listing ended without a summary.');
      const summary = answer.summary;
      const size = context.batchSize ?? 100;
      const removalSlices = nonEmptySlices(
        entries.map(([id]) => id),
        size,
      );
      const batterySlices =
        type === 'device'
          ? await batteryPlan(
              store,
              context.jobId,
              context.executionId,
              summary,
              size,
            )
          : [];
      const evidence: AggregateEvidence = {
        ...(await readAggregateEvidence(
          store,
          context.jobId,
          context.executionId,
          context.step,
          removalSlices.length,
          batterySlices.length,
        )),
        applied: await readAppliedSlices(dependencies, context),
      };
      // Review round 1, R2: a cancel request read before this step stops every unapplied write.
      // The pages keep the results they already wrote, and no complete-inventory freshness is
      // published for work that never applied. The evidence of an earlier attempt stays a
      // confirmed outcome (review round 3, R11).
      if (context.cancelRequested === true) {
        const applied = await evidenceOutcomes(
          entries,
          removalSlices,
          batterySlices,
          evidence,
        );
        return {
          success: applied ?? [],
          failure: [{ [context.customerId]: { error: 'cancelled' } }],
        };
      }
      // Review round 5, R11. A slice whose boundary check answered `stale` writes its narrowed
      // intent in the tail block. The counter names the next free round of this execution.
      let staleCount = evidence.staleCount;
      const staleBase = staleEvidenceRound(
        removalSlices.length,
        batterySlices.length,
      );
      const writeStale = async (value: Record<string, unknown>) => {
        await writeAggregateEvidence(
          store,
          context.jobId,
          context.executionId,
          context.step,
          staleBase + staleCount,
          value,
        );
        staleCount += 1;
      };
      const removed = await applyRemovals(
        dependencies,
        type,
        store,
        context,
        removalSlices,
        summary,
        evidence,
        writeStale,
      );
      const batteries =
        type === 'device'
          ? await applyBatterySlices(
              dependencies,
              store,
              context,
              batterySlices,
              removalSlices.length,
              evidence,
              writeStale,
            )
          : [];
      await storeCall(
        dependencies,
        'SELECT cc.record_full_sync($1,$2,$3,$4) AS result',
        [
          context.customerId,
          context.jobId,
          summary.observedAt,
          type === 'device' ? (summary.telemetryFailure ?? null) : null,
        ],
      );
      await refreshCache(dependencies, type, context, removed);
      return {
        success: [
          ...composeRemovals(entries, removed),
          // Review round 1, R9: the battery changed fields travel with the entity they changed, so
          // the final results name them once and never invent a value.
          ...batteries,
        ],
        failure: [],
      };
    },
    /**
     * The errors branch reads the applied evidence of a step whose final file never landed
     * (review round 3, R11). No evidence answers undefined, so the frame keeps its missing-file
     * refusal.
     */
    async recoverApplied(context) {
      const inputPath = batchResultsPath(
        context.jobId,
        context.executionId,
        'aggregateDataset',
        0,
      );
      if (!(await context.store.exists(inputPath))) return undefined;
      const input = await context.store.readJson(
        inputPath,
        maximumListingFileBytes,
      );
      if (
        !isRecord(input) ||
        !Array.isArray(input['success']) ||
        !Array.isArray(input['failure'])
      )
        return undefined;
      const entries = (input['success'] as JobItem[]).map(entryOf);
      const size = context.batchSize;
      const removalSlices = nonEmptySlices(
        entries.map(([id]) => id),
        size,
      );
      let batterySlices: BatterySlice[] = [];
      if (type === 'device') {
        const answer = await readListingSummary(
          context.store,
          context.jobId,
          context.executionId,
        );
        if (answer.kind !== 'ok') return undefined;
        batterySlices = await batteryPlan(
          context.store,
          context.jobId,
          context.executionId,
          answer.summary,
          size,
        );
      }
      const evidence: AggregateEvidence = {
        ...(await readAggregateEvidence(
          context.store,
          context.jobId,
          context.executionId,
          context.step,
          removalSlices.length,
          batterySlices.length,
        )),
        applied: await readAppliedSlices(dependencies, {
          customerId: context.customerId,
          executionId: context.executionId,
          step: context.step,
        }),
      };
      const applied = await evidenceOutcomes(
        entries,
        removalSlices,
        batterySlices,
        evidence,
      );
      return applied === undefined
        ? undefined
        : { success: applied, failure: [] };
    },
  };
}

/** One battery write of the aggregate: the device, its page values, and the batch slice. */
interface BatteryEntry {
  readonly deviceId: string;
  readonly battery: unknown;
  readonly reports: unknown;
}

type BatterySlice = readonly BatteryEntry[];

/** The evidence files of one removal slice: the narrowed intent and the confirmed result. */
interface RemovalEvidence {
  readonly intent: readonly string[] | undefined;
  readonly refused: readonly string[] | undefined;
  readonly attempt: number;
  readonly result: readonly string[] | undefined;
}

/**
 * The evidence files of one battery slice: the boundary before-records and the page `values`, and
 * the confirmed `result` entries (review round 5, R11).
 */
interface BatteryEvidence {
  readonly before: readonly BatteryBefore[] | undefined;
  readonly values: readonly BatteryEntry[] | undefined;
  readonly attempt: number;
  readonly result: readonly JobItem[] | undefined;
}

/**
 * The per-slice evidence of the aggregate step (review rounds 3 to 5, R11). The files keep the
 * per-item evidence. `applied` is the SQL ledger of the slices whose write committed: it names
 * counts only, because the per-item detail stays in the files (review round 5, R12). The ledger
 * row commits with the write, so a later observation cannot change what this execution applied.
 */
interface AggregateEvidence {
  readonly removals: ReadonlyMap<number, RemovalEvidence>;
  readonly batteries: ReadonlyMap<number, BatteryEvidence>;
  readonly applied: ReadonlyMap<string, Record<string, unknown>>;
  /** The stale-attempt files that a previous attempt left in the tail block. */
  readonly staleCount: number;
}

/**
 * The evidence files sit in the step folder beside the final file, one round per slice. Round 1
 * holds the applied outcome of the frame, so the evidence starts at round 2. A removal slice writes
 * its intent before the SQL and its confirmed result after it. A battery slice writes its boundary
 * before-records before the upsert and its confirmed result after it. Every file is write-once, as
 * design 5.1 requires. A slice whose boundary check answered `stale` writes its narrowed intent in
 * the tail block after all the primary evidence, one round per retry.
 */
const firstAggregateEvidenceRound = 2;
/**
 * The boundary-check answers of one slice that one invocation accepts before it answers a
 * retryable failure. Review round 6, R13: the refusal is per invocation. The durable evidence
 * keeps the refreshed before-record or the narrowed intent of the refused answer, so the next
 * invocation starts from that evidence and can finish once the boundary settles.
 */
const maximumAggregateAttempts = 8;

function removalIntentRound(slice: number): number {
  return firstAggregateEvidenceRound + slice * 2;
}

function removalResultRound(slice: number): number {
  return firstAggregateEvidenceRound + slice * 2 + 1;
}

function batteryEvidenceRound(slice: number, removalSlices: number): number {
  return firstAggregateEvidenceRound + removalSlices * 2 + slice;
}

function batteryResultRound(
  slice: number,
  removalSlices: number,
  batterySlices: number,
): number {
  return (
    firstAggregateEvidenceRound + removalSlices * 2 + batterySlices + slice
  );
}

/** The first round of the stale-attempt block, after every primary evidence round. */
function staleEvidenceRound(
  removalSlices: number,
  batterySlices: number,
): number {
  return firstAggregateEvidenceRound + removalSlices * 2 + batterySlices * 2;
}

function nonEmptySlices<T>(items: readonly T[], size: number): T[][] {
  return slices(items, size).filter((slice) => slice.length > 0);
}

/** Write one evidence file of the aggregate step. The store refuses a second write. */
async function writeAggregateEvidence(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  step: JobStepName,
  round: number,
  value: unknown,
): Promise<void> {
  await store.writeJson(
    batchResultsRoundPath(jobId, executionId, step, 0, round),
    value,
    maximumListingFileBytes,
  );
}

/** The evidence files that a previous attempt of the aggregate step left behind. */
async function readAggregateEvidence(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  step: JobStepName,
  removalSlices: number,
  batterySlices: number,
): Promise<Omit<AggregateEvidence, 'applied'>> {
  const removals = new Map<number, RemovalEvidence>();
  for (let slice = 0; slice < removalSlices; slice += 1) {
    const intent = await readAggregateEvidenceFile(
      store,
      jobId,
      executionId,
      step,
      removalIntentRound(slice),
      'removals',
      slice,
    );
    const result = await readAggregateEvidenceFile(
      store,
      jobId,
      executionId,
      step,
      removalResultRound(slice),
      'removal-result',
      slice,
    );
    removals.set(slice, {
      intent:
        intent === undefined
          ? undefined
          : aggregateEvidenceIds(intent['ids'], 'removals'),
      refused:
        intent === undefined
          ? undefined
          : aggregateEvidenceIds(intent['refused'] ?? [], 'removals'),
      attempt: intent === undefined ? 0 : aggregateAttemptOf(intent),
      result:
        result === undefined
          ? undefined
          : aggregateEvidenceIds(result['removed'], 'removal-result'),
    });
  }
  const batteries = new Map<number, BatteryEvidence>();
  for (let slice = 0; slice < batterySlices; slice += 1) {
    const intent = await readAggregateEvidenceFile(
      store,
      jobId,
      executionId,
      step,
      batteryEvidenceRound(slice, removalSlices),
      'batteries',
      slice,
    );
    const result = await readAggregateEvidenceFile(
      store,
      jobId,
      executionId,
      step,
      batteryResultRound(slice, removalSlices, batterySlices),
      'battery-result',
      slice,
    );
    batteries.set(slice, {
      before:
        intent === undefined
          ? undefined
          : aggregateBatteryBefore(intent['before']),
      values:
        intent === undefined
          ? undefined
          : aggregateBatteryEntries(intent['values']),
      attempt: intent === undefined ? 0 : aggregateAttemptOf(intent),
      result:
        result === undefined ? undefined : aggregateJobItems(result['changed']),
    });
  }
  // The stale-attempt tail block holds the narrowed intent of a slice whose boundary check moved.
  // The last attempt of a slice wins; the counter names the next free round.
  const base = staleEvidenceRound(removalSlices, batterySlices);
  let staleCount = 0;
  for (;;) {
    const path = batchResultsRoundPath(
      jobId,
      executionId,
      step,
      0,
      base + staleCount,
    );
    if (!(await store.exists(path))) break;
    const value = await store.readJson(path, maximumListingFileBytes);
    if (
      !isRecord(value) ||
      (value['kind'] !== 'removals' && value['kind'] !== 'batteries') ||
      typeof value['slice'] !== 'number' ||
      !Number.isInteger(value['slice'])
    )
      throw new SyncStepInputError('The aggregate evidence is invalid.');
    const slice = value['slice'] as number;
    const attempt = aggregateAttemptOf(value);
    if (value['kind'] === 'removals') {
      const held = removals.get(slice);
      if (held === undefined)
        throw new SyncStepInputError('The aggregate evidence is invalid.');
      if (attempt > held.attempt)
        removals.set(slice, {
          intent: aggregateEvidenceIds(value['ids'], 'removals'),
          refused: aggregateEvidenceIds(value['refused'] ?? [], 'removals'),
          attempt,
          result: held.result,
        });
    } else {
      const held = batteries.get(slice);
      if (held === undefined)
        throw new SyncStepInputError('The aggregate evidence is invalid.');
      if (attempt > held.attempt)
        batteries.set(slice, {
          before: aggregateBatteryBefore(value['before']),
          values: aggregateBatteryEntries(value['values']),
          attempt,
          result: held.result,
        });
    }
    staleCount += 1;
  }
  return { removals, batteries, staleCount };
}

function aggregateAttemptOf(value: Record<string, unknown>): number {
  const attempt = value['attempt'];
  // Review round 6, R13. The attempt orders the evidence of this execution across invocations, so
  // it keeps growing after a bounded refusal. The cap belongs to one invocation (see
  // `maximumAggregateAttempts`), never to the durable evidence of the execution.
  if (
    typeof attempt !== 'number' ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0
  )
    throw new SyncStepInputError('The aggregate evidence attempt is invalid.');
  return attempt;
}

/** The applied ledger of this step, keyed by `removal:<slice>` and `battery:<slice>`. */
async function readAppliedSlices(
  dependencies: SyncJobDependencies,
  context: Pick<JobStepContext, 'customerId' | 'executionId' | 'step'>,
): Promise<ReadonlyMap<string, Record<string, unknown>>> {
  const answer = await storeCall(
    dependencies,
    'SELECT cc.read_job_execution_slices($1,$2,$3) AS result',
    [context.customerId, context.executionId, context.step],
  );
  if (!isRecord(answer))
    throw new SyncStepInputError('The applied slice evidence is invalid.');
  const applied = new Map<string, Record<string, unknown>>();
  for (const [key, value] of Object.entries(answer)) {
    if (!isRecord(value))
      throw new SyncStepInputError('The applied slice evidence is invalid.');
    applied.set(key, value);
  }
  return applied;
}

async function readAggregateEvidenceFile(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  step: JobStepName,
  round: number,
  kind: string,
  slice: number,
): Promise<Record<string, unknown> | undefined> {
  const path = batchResultsRoundPath(jobId, executionId, step, 0, round);
  if (!(await store.exists(path))) return undefined;
  const value = await store.readJson(path, maximumListingFileBytes);
  if (!isRecord(value) || value['kind'] !== kind || value['slice'] !== slice)
    throw new SyncStepInputError('The aggregate evidence is invalid.');
  return value;
}

function aggregateEvidenceIds(value: unknown, kind: string): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string'))
    throw new SyncStepInputError(`The ${kind} evidence is invalid.`);
  return value as string[];
}

function aggregateBatteryBefore(value: unknown): BatteryBefore[] {
  if (!Array.isArray(value))
    throw new SyncStepInputError('The battery evidence is invalid.');
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry['deviceId'] !== 'string')
      throw new SyncStepInputError('The battery evidence is invalid.');
    return { deviceId: entry['deviceId'], battery: entry['battery'] ?? null };
  });
}

function aggregateBatteryEntries(value: unknown): BatteryEntry[] {
  if (!Array.isArray(value))
    throw new SyncStepInputError('The battery evidence is invalid.');
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry['deviceId'] !== 'string')
      throw new SyncStepInputError('The battery evidence is invalid.');
    return {
      deviceId: entry['deviceId'],
      battery: entry['battery'],
      reports: entry['reports'],
    };
  });
}

function aggregateJobItems(value: unknown): JobItem[] {
  if (!Array.isArray(value))
    throw new SyncStepInputError('The battery result evidence is invalid.');
  return value.map((entry) => {
    if (!isRecord(entry) || Object.keys(entry).length !== 1)
      throw new SyncStepInputError('The battery result evidence is invalid.');
    const [, fields] = Object.entries(entry)[0] as [string, unknown];
    if (!isRecord(fields))
      throw new SyncStepInputError('The battery result evidence is invalid.');
    return entry as JobItem;
  });
}

/** Whether any evidence of an earlier attempt exists for this step. */
function hasAggregateEvidence(evidence: AggregateEvidence): boolean {
  for (const entry of evidence.removals.values())
    if (entry.intent !== undefined || entry.result !== undefined) return true;
  for (const entry of evidence.batteries.values())
    if (entry.before !== undefined || entry.result !== undefined) return true;
  return evidence.applied.size > 0;
}

/**
 * The removals of one slice. A confirmed result file answers first. A removal slice whose ledger
 * row exists answers the IDs of its last file-held intent, whose boundary check the committed write
 * passed (review round 5, R11). An intent without a ledger row is no removal. The per-item refusal
 * evidence is the intent file list; the ledger keeps counts only (review round 5, R12).
 */
function confirmedRemovalIds(
  proposed: readonly string[],
  sliceIndex: number,
  evidence: AggregateEvidence,
): readonly string[] {
  const record = evidence.removals.get(sliceIndex);
  if (record?.result !== undefined) return record.result;
  const applied = evidence.applied.get(`removal:${sliceIndex}`);
  if (applied === undefined) return [];
  const removedCount = numberCount(applied['removed']);
  if (record?.intent === undefined) {
    // The store lost the intent file. The counts still answer the two certain cases.
    if (removedCount === 0) return [];
    if (removedCount === proposed.length) return proposed;
    throw new SyncStepInputError('The applied removal evidence is missing.');
  }
  if (removedCount !== record.intent.length)
    throw new SyncStepInputError('The applied removal evidence is invalid.');
  return record.intent;
}

/**
 * The soft delete of every removal slice, through the ledger write of its own transaction. The
 * write verifies at its boundary that every intent ID is still removable. A newer presence narrows
 * the file-held intent and the call retries, so the applied IDs are exactly the boundary decision
 * (review round 5, R11).
 */
async function applyRemovals(
  dependencies: SyncJobDependencies,
  type: EntityType,
  store: JobFileStore,
  context: JobStepContext,
  removalSlices: readonly (readonly string[])[],
  summary: ListingSummary,
  evidence: AggregateEvidence,
  writeStale: (value: Record<string, unknown>) => Promise<void>,
): Promise<Set<string>> {
  const removed = new Set<string>();
  for (let sliceIndex = 0; sliceIndex < removalSlices.length; sliceIndex += 1) {
    const proposed = removalSlices[sliceIndex] as readonly string[];
    const record = evidence.removals.get(sliceIndex);
    if (record?.result !== undefined) {
      for (const id of record.result) removed.add(id);
      continue;
    }
    let intent = record?.intent ?? proposed;
    let refused = record?.refused ?? [];
    let attempt = record?.attempt ?? 0;
    if (record?.intent === undefined)
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        removalIntentRound(sliceIndex),
        { kind: 'removals', slice: sliceIndex, attempt, ids: intent, refused },
      );
    if (evidence.applied.has(`removal:${sliceIndex}`)) {
      const confirmed = confirmedRemovalIds(proposed, sliceIndex, evidence);
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        removalResultRound(sliceIndex),
        { kind: 'removal-result', slice: sliceIndex, removed: confirmed },
      );
      for (const id of confirmed) removed.add(id);
      continue;
    }
    // Review round 6, R13: the count bounds this invocation only. The durable attempt below keeps
    // growing, so the newest evidence wins when a later invocation loads it.
    let staleAnswers = 0;
    for (;;) {
      const answer = sliceAnswerOf(
        await storeCall(
          dependencies,
          'SELECT cc.apply_full_sync_removals($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            context.customerId,
            context.executionId,
            context.step,
            sliceIndex,
            type,
            JSON.stringify(intent),
            summary.observedAt,
            intent.length + refused.length,
          ],
        ),
      );
      if (answer['stale'] === true) {
        const blocked = aggregateEvidenceIds(
          answer['refused'] ?? [],
          'refused',
        );
        refused = [...refused, ...blocked];
        intent = intent.filter((id) => !blocked.includes(id));
        attempt += 1;
        // The narrowed intent lands before the refusal, so a retry of this slice never reloads an
        // obsolete intent (review round 6, R13).
        await writeStale({
          kind: 'removals',
          slice: sliceIndex,
          attempt,
          ids: intent,
          refused,
        });
        staleAnswers += 1;
        if (staleAnswers > maximumAggregateAttempts)
          throw new SyncStepInputError(
            'The removal slice changed at every attempt.',
          );
        continue;
      }
      if (numberCount(answer['removed']) !== intent.length)
        throw new SyncStepInputError('The applied removal answer is invalid.');
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        removalResultRound(sliceIndex),
        { kind: 'removal-result', slice: sliceIndex, removed: intent },
      );
      for (const id of intent) removed.add(id);
      break;
    }
  }
  return removed;
}

/** The battery pages of the listing, in slices of the job batch size. */
async function batteryPlan(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  summary: ListingSummary,
  size: number,
): Promise<BatterySlice[]> {
  const batteries: BatteryEntry[] = [];
  for (
    let round = summary.devicePages + 1;
    round <= summary.devicePages + summary.batteryPages;
    round += 1
  ) {
    const page = await readListingRound(store, jobId, executionId, round);
    for (const item of page.success) {
      const [deviceId, value] = entryOf(item);
      if (value['battery'] === undefined || value['reports'] === undefined)
        continue;
      batteries.push({
        deviceId,
        battery: value['battery'],
        reports: value['reports'],
      });
    }
  }
  // One write per device, as the upsert takes the last row of the page (design 5.3).
  const unique = new Map(batteries.map((entry) => [entry.deviceId, entry]));
  return nonEmptySlices([...unique.values()], size);
}

/**
 * The battery writes of the aggregate, continuing after the evidence of an earlier attempt. The
 * before-records are durable before the write. The write verifies them at its own boundary and
 * returns `stale` when a row moved, so the changed fields are the fields this execution actually
 * wrote: no later observation enters the result and no earlier one erases the applied change
 * (review round 5, R11).
 */
async function applyBatterySlices(
  dependencies: SyncJobDependencies,
  store: JobFileStore,
  context: JobStepContext,
  batterySlices: readonly BatterySlice[],
  removalSlices: number,
  evidence: AggregateEvidence,
  writeStale: (value: Record<string, unknown>) => Promise<void>,
): Promise<JobItem[]> {
  const changed: JobItem[] = [];
  for (let sliceIndex = 0; sliceIndex < batterySlices.length; sliceIndex += 1) {
    const slice = batterySlices[sliceIndex] as BatterySlice;
    const record = evidence.batteries.get(sliceIndex);
    if (record?.result !== undefined) {
      changed.push(...record.result);
      continue;
    }
    const values = record?.values ?? slice;
    const ids = values.map((entry) => entry.deviceId);
    let before =
      record?.before ??
      (await readBatteryBefore(dependencies, context.customerId, ids));
    let attempt = record?.attempt ?? 0;
    if (record?.before === undefined)
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        batteryEvidenceRound(sliceIndex, removalSlices),
        { kind: 'batteries', slice: sliceIndex, attempt, before, values },
      );
    const applied = evidence.applied.get(`battery:${sliceIndex}`);
    if (applied !== undefined) {
      if (record?.before === undefined) {
        // The store lost the before-record. The count still answers the no-change case.
        if (numberCount(applied['changed']) !== 0)
          throw new SyncStepInputError(
            'The applied battery evidence is missing.',
          );
        continue;
      }
      const items = batteryChangesFromBefore(before, values);
      if (numberCount(applied['changed']) !== items.length)
        throw new SyncStepInputError(
          'The applied battery evidence is invalid.',
        );
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        batteryResultRound(sliceIndex, removalSlices, batterySlices.length),
        { kind: 'battery-result', slice: sliceIndex, changed: items },
      );
      changed.push(...items);
      continue;
    }
    // Review round 6, R13: the count bounds this invocation only. The refreshed before-record lands
    // before the refusal, so a later invocation starts from the current boundary.
    let staleAnswers = 0;
    for (;;) {
      const answer = sliceAnswerOf(
        await storeCall(
          dependencies,
          'SELECT cc.apply_full_sync_batteries($1,$2,$3,$4,$5,$6) AS result',
          [
            context.customerId,
            context.executionId,
            context.step,
            sliceIndex,
            JSON.stringify(values),
            JSON.stringify(before),
          ],
        ),
      );
      if (answer['stale'] === true) {
        attempt += 1;
        before = await readBatteryBefore(dependencies, context.customerId, ids);
        await writeStale({
          kind: 'batteries',
          slice: sliceIndex,
          attempt,
          before,
          values,
        });
        staleAnswers += 1;
        if (staleAnswers > maximumAggregateAttempts)
          throw new SyncStepInputError(
            'The battery slice changed at every attempt.',
          );
        continue;
      }
      const items = batteryChangesFromBefore(before, values);
      if (numberCount(answer['changed']) !== items.length)
        throw new SyncStepInputError('The applied battery answer is invalid.');
      await writeAggregateEvidence(
        store,
        context.jobId,
        context.executionId,
        context.step,
        batteryResultRound(sliceIndex, removalSlices, batterySlices.length),
        { kind: 'battery-result', slice: sliceIndex, changed: items },
      );
      changed.push(...items);
      break;
    }
  }
  return changed;
}

function sliceAnswerOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value))
    throw new SyncStepInputError('The applied slice answer is invalid.');
  if (value['stale'] === true) {
    if (value['applied'] !== false)
      throw new SyncStepInputError('The applied slice answer is invalid.');
    return value;
  }
  if (value['applied'] !== true || typeof value['now'] !== 'boolean')
    throw new SyncStepInputError('The applied slice answer is invalid.');
  return value;
}

/** A count of the applied answer or the ledger row. */
function numberCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new SyncStepInputError('The applied count is invalid.');
  return value;
}

/** One stored battery value of a slice, or null when the device has no row. */
interface BatteryBefore {
  readonly deviceId: string;
  readonly battery: unknown;
}

/** The stored battery fields that this slice writes, before it writes them. */
async function readBatteryBefore(
  dependencies: SyncJobDependencies,
  customerId: string,
  ids: readonly string[],
): Promise<BatteryBefore[]> {
  const answer = await storeCall(
    dependencies,
    'SELECT cc.read_device_batteries($1,$2) AS result',
    [customerId, JSON.stringify(ids)],
  );
  if (!Array.isArray(answer))
    throw new SyncStepInputError('The stored battery evidence is invalid.');
  const stored = new Map<string, unknown>();
  for (const entry of answer) {
    if (!isRecord(entry) || typeof entry['deviceId'] !== 'string')
      throw new SyncStepInputError('The stored battery evidence is invalid.');
    stored.set(entry['deviceId'], entry['battery'] ?? null);
  }
  return ids.map((deviceId) => ({
    deviceId,
    battery: stored.get(deviceId) ?? null,
  }));
}

/** The battery change of this slice: the intent values against the boundary before-records. */
function batteryChangesFromBefore(
  before: readonly BatteryBefore[],
  values: readonly BatteryEntry[],
): JobItem[] {
  const beforeById = new Map(
    before.map((entry) => [entry.deviceId, entry.battery]),
  );
  const items: JobItem[] = [];
  for (const entry of values) {
    const stored = beforeById.get(entry.deviceId);
    if (stored === undefined || stored === null) continue;
    const battery = batteryRecordOf(entry.battery);
    if (sameBattery(stored, battery)) continue;
    items.push({ [entry.deviceId]: { battery } });
  }
  return items;
}

/** The stored battery value of a page observation, as `cc.device_record` renders it. */
function batteryRecordOf(value: unknown): unknown {
  // The released runners and the unit-test store name a battery as a plain value; the Google
  // reader names the rendered object. Both keep the same equality rule.
  if (!isRecord(value)) return value;
  if (value['status'] !== 'reported') return { status: value['status'] };
  return {
    status: 'reported',
    health: value['health'],
    capacityPercent: value['capacityPercent'],
    reportedAt: value['reportedAt'],
  };
}

/** Battery equality by value: a timestamp keeps its instant, not its text form. */
function sameBattery(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right)) return left === right;
  if (left['status'] !== right['status']) return false;
  if (left['status'] !== 'reported') return true;
  return (
    left['health'] === right['health'] &&
    capacityOf(left['capacityPercent']) ===
      capacityOf(right['capacityPercent']) &&
    instantOf(left['reportedAt']) === instantOf(right['reportedAt'])
  );
}

function capacityOf(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function instantOf(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/** The applied outcomes of a step whose final file never landed, from its evidence files. */
async function evidenceOutcomes(
  entries: readonly (readonly [string, JobItemValue])[],
  removalSlices: readonly (readonly string[])[],
  batterySlices: readonly BatterySlice[],
  evidence: AggregateEvidence,
): Promise<JobItem[] | undefined> {
  if (!hasAggregateEvidence(evidence)) return undefined;
  const removed = new Set<string>();
  for (let sliceIndex = 0; sliceIndex < removalSlices.length; sliceIndex += 1)
    for (const id of confirmedRemovalIds(
      removalSlices[sliceIndex] as readonly string[],
      sliceIndex,
      evidence,
    ))
      removed.add(id);
  const batteries: JobItem[] = [];
  for (let sliceIndex = 0; sliceIndex < batterySlices.length; sliceIndex += 1) {
    const record = evidence.batteries.get(sliceIndex);
    if (record?.result !== undefined) {
      batteries.push(...record.result);
      continue;
    }
    const applied = evidence.applied.get(`battery:${sliceIndex}`);
    if (
      record?.before === undefined ||
      record.values === undefined ||
      applied === undefined
    )
      continue;
    const items = batteryChangesFromBefore(record.before, record.values);
    if (numberCount(applied['changed']) !== items.length)
      throw new SyncStepInputError('The applied battery evidence is invalid.');
    batteries.push(...items);
  }
  return [...composeRemovals(entries, removed), ...batteries];
}

function composeRemovals(
  entries: readonly (readonly [string, JobItemValue])[],
  removed: ReadonlySet<string>,
): JobItem[] {
  return entries.map(([id]) => ({
    [id]: removed.has(id) ? { removed: true } : {},
  }));
}
/**
 * Fill Redis from the stored records and raise the query generation (ruling 11). Postgres has
 * published, so a cache fault changes no answer: the next read fills the cache.
 */
async function refreshCache(
  dependencies: SyncJobDependencies,
  type: EntityType,
  context: JobStepContext,
  removed: ReadonlySet<string>,
): Promise<void> {
  try {
    if (removed.size > 0)
      await dependencies.cache.remove(
        [...removed].map((id) => entityKey(type, context.customerId, id)),
      );
    for (let after = ''; !context.signal.aborted; ) {
      const records = recordsById(
        await storeCall(
          dependencies,
          type === 'device'
            ? 'SELECT cc.page_device_records($1,$2,$3) AS result'
            : 'SELECT cc.page_user_records($1,$2,$3) AS result',
          [context.customerId, after, cachePageSize],
        ),
      );
      if (records.size === 0) break;
      await writeCache(dependencies, type, context, records, new Set());
      after = [...records.keys()].at(-1) as string;
    }
    await dependencies.cache.increment(
      queryGenerationKey(type, context.customerId),
    );
  } catch (failure) {
    warnSwallowedError('SyncJob', failure);
  }
}

/**
 * The execution failure code of a full sync (ruling 6): the listing code when the job failure set
 * holds it, `interrupted` for a cancel, and `request-failed` otherwise.
 */
function listingFailureCode(
  status: string,
  failure: readonly JobItem[],
): string | null {
  if (status === 'completed') return null;
  if (status === 'cancelled') return 'interrupted';
  const codes = failure
    .map((entry) => failureCodeOf(entry))
    .filter((code): code is string => code !== undefined);
  return (
    codes.find((code) => deviceSyncFailureSchema.safeParse(code).success) ??
    'request-failed'
  );
}

/**
 * The `full-sync` event after `finalize` (ruling 11, guard G14). It carries the state answer of
 * ruling 8, so the client keeps the base schema.
 */
function fullSyncFinished(
  dependencies: SyncJobDependencies,
  type: EntityType,
): (context: JobFinishedContext) => Promise<void> {
  return async (context) => {
    const state = await storeCall(
      dependencies,
      type === 'device'
        ? 'SELECT cc.device_sync_projection($1) AS result'
        : 'SELECT cc.user_sync_projection($1) AS result',
      [context.customerId],
    );
    const event: EntityEvent = entityEventSchema.parse({
      type: 'full-sync',
      entityType: type,
      sync: state,
    });
    await dependencies.cache.publish(
      entityEventsChannel(context.customerId),
      JSON.stringify(event),
    );
  };
}

/* --------------------------------------------------------------------------------------------- */
/* The shared helpers of the full sync types                                                     */
/* --------------------------------------------------------------------------------------------- */

async function storeCall(
  dependencies: SyncJobDependencies,
  sql: string,
  values: unknown[],
): Promise<unknown> {
  return (await dependencies.database.query(sql, values)).rows[0]?.['result'];
}

function entityIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  if (keys.length !== 1 || keys[0] === undefined)
    throw new SyncStepInputError('The job item holds exactly one entity ID.');
  return keys[0];
}

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string'))
    throw new SyncStepInputError('The cached entity page is invalid.');
  return value as string[];
}

function slices<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += size)
    groups.push(items.slice(start, start + size));
  return groups;
}
