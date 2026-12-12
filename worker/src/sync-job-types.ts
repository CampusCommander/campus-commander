import {
  ENTITY_INFLIGHT_SECONDS,
  entityEventsChannel,
  entityKey,
  entitySyncJobSchema,
  inflightKey,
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
  type CredentialCipher,
  type DelegatedCredential,
} from '@campus/google-connection';
import { recordSeconds, type EntityCache } from './entity-cache';
import type { DeviceSyncDatabase } from './device-sync';
import { DeviceSyncError } from './device-sync';
import { warnSwallowedError } from './error-log';
import type {
  JobCacheStep,
  JobExternalStep,
  JobFinishedContext,
  JobItem,
  JobItemValue,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
} from './job-types';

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

/** The two sync types of the production frame. */
export function createSyncJobTypes(
  dependencies: SyncJobDependencies,
): readonly JobTypeDefinition[] {
  return [
    {
      type: 'deviceSync',
      dataKey: 'devices',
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
      steps: ['fetchFromApi', 'updateEntityCache'],
      resultStep: 'updateEntityCache',
      handlers: {
        fetchFromApi: userFetch(dependencies),
        updateEntityCache: userCache(dependencies),
      },
      finished: finishedHook(dependencies, 'user'),
    },
  ];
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
  dependencies: SyncJobDependencies,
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
  dependencies: SyncJobDependencies,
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
  dependencies: SyncJobDependencies,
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
  dependencies: SyncJobDependencies,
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
  dependencies: SyncJobDependencies,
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
function deviceFetch(dependencies: SyncJobDependencies): JobExternalStep {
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
  dependencies: SyncJobDependencies,
  sql: string,
  values: unknown[],
): Promise<unknown> {
  return (await dependencies.database.query(sql, values)).rows[0]?.['result'];
}

/** Write the Redis records and evict the accepted removals (design 6.2 step 2b). */
async function writeCache(
  dependencies: SyncJobDependencies,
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
  dependencies: SyncJobDependencies,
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

/** The device cache write: the upsert, the batteries, the removals, Redis, and the event. */
function deviceCache(dependencies: SyncJobDependencies): JobCacheStep {
  return {
    input: 'fetchFromApi',
    async apply(success, context) {
      const entries = success.map(entryOf);
      // Review round 1, R3. A cancel request that arrived before this batch applied refuses the
      // unapplied work: no EntityCache row, no Redis record, and no entity-batch event (guard
      // G10). The fetched items record `cancelled`, so the batch ends cancelled. Earlier batches
      // keep their applied result files and changed fields.
      if (context.cancelRequested === true) return cancelledEntries(entries);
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
            'read',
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
      await publishBatch(dependencies, 'device', context, presentIds, [
        ...removed,
      ]);
      return { success: applied, failure: [] };
    },
  };
}

/** The user cache write: the upsert, the removals, Redis, and the event. */
function userCache(dependencies: SyncJobDependencies): JobCacheStep {
  return {
    input: 'fetchFromApi',
    async apply(success, context) {
      const entries = success.map(entryOf);
      // Review round 1, R3: the same pre-upsert cancellation boundary as the device cache.
      if (context.cancelRequested === true) return cancelledEntries(entries);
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

/** The failure codes that `job-finished` may carry (`deviceSyncFailureSchema`). */
const finishedFailureCodes: ReadonlySet<string> = new Set([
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
  'key-unavailable',
  'interrupted',
  'orchestration-unavailable',
]);

/**
 * `job-finished` after `finalize` records the summary (eng-lead ruling 6). Its failure is null for
 * `completed`, the one Google code when every failure entry holds one code, and `request-failed`
 * otherwise.
 */
function finishedHook(
  dependencies: SyncJobDependencies,
  type: EntityType,
): (context: JobFinishedContext) => Promise<void> {
  return async (context) => {
    const codes = new Set<string | null>(
      context.failure.map((item) => {
        const [, value] = entryOf(item);
        return typeof value.error === 'string' ? value.error : null;
      }),
    );
    const one = codes.size === 1 ? [...codes][0] : undefined;
    // A stopped execution reports the one refusal code of the contract. A cancel has no code of
    // its own, so it reports `interrupted`, as the released runner did.
    const failure =
      context.status === 'completed'
        ? null
        : context.status === 'cancelled'
          ? 'interrupted'
          : typeof one === 'string' && finishedFailureCodes.has(one)
            ? one
            : 'request-failed';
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
