import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_BATCH_RESULT_MAX_BYTES,
  googleCustomerIdSchema,
  jobBatchInputFileSchema,
  jobBatchResultFileSchema,
  type DeviceObservation,
  type JobBatchInputFile,
  type JobBatchInputItem,
  type JobBatchResultFile,
  type JobBatchResultItem,
} from '@campus/application-contracts';
import {
  BatchServiceError,
  GoogleConnectionError,
  QUOTA_TIME_LIMIT_REASON,
  type BatchResponseEvent,
  type CredentialCipher,
  type DelegatedCredential,
  type DeviceChangePart,
  type DeviceState,
  type DeviceStatusChange,
  type DeviceStatusPart,
  type DeviceStatusResult,
  type DeviceWrite,
  type DeviceWriteFields,
  type IssuedDeviceCommand,
} from '@campus/google-connection';
import { DeviceSyncError } from './device-sync';
import type { EntityCache } from './entity-cache';
import {
  classifyStatus,
  classifyWrite,
  isScopeFailure,
  type ClaimedOperation,
  type PublicationElement,
  type TrackedWrite,
  type WriteOutcome,
} from './device-update';
import {
  notFoundResult,
  settleReadBack,
  statusValues,
  verificationFailedResult,
} from './job-batch-readback';
import { publicationOf, publishPublication } from './job-batch-publication';
import type {
  DeviceArtifactDescriptor,
  DeviceArtifactStore,
} from './device-export-store';

/**
 * The batch runner of the fan-out addendum sections 6.1 to 6.4 and 9. One request runs one job
 * batch: it claims the batch, reads the input file and the current result version, sends the
 * remaining items through GoogleBatchRequest, publishes a result version before each round and at
 * the end, and releases or settles the batch.
 *
 * The runner reuses the item classification of the old write path (`classifyWrite`,
 * `classifyStatus`, `sameFieldValue`, `observedField`, `observedValues`) and its publication
 * handling. The old path itself is unchanged.
 */

/** The eight keys of the `job_batch` flow body (addendum section 5). */
export const jobBatchRequestSchema = z.strictObject({
  /** The Kestra execution identity. `executionIdSchema` of the worker routes allows the same form. */
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  customerId: googleCustomerIdSchema,
  jobId: z.uuid(),
  kind: z.enum([
    'device-update',
    'device-command',
    'device-status',
    'device-import-apply',
  ]),
  batch: z.number().int().min(0),
  attemptId: z.uuid(),
  inputArtifactId: z.string().min(1).max(256),
  correlationId: z.uuid(),
});
export type JobBatchRequest = z.infer<typeof jobBatchRequestSchema>;

/** The seven counters of one result version (addendum section 2.2). */
export interface JobBatchCounts {
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  cancelled: number;
  expired: number;
  issued: number;
}

/** The settings of one batch attempt. The claim answers them (addendum section 2.4). */
export interface JobBatchSettings {
  batchConcurrency: number;
  jobBatchSize: number;
  googleBatchLimit: number;
  quotaTimeLimitSeconds: number;
  quotaMaxWaitSeconds: number;
}

/**
 * The outcome of one runner request. Every outcome answers 200 with an `outcome`, except a store
 * failure (503) and a bad body (400).
 */
export interface JobBatchAnswer {
  outcome:
    | 'superseded'
    | 'stopped'
    | 'busy'
    | 'done'
    | 'input-mismatch'
    | 'settled'
    | 'awaiting-devices'
    | 'released'
    | 'attempt-fenced';
  /** The job failure that stopped the batch, when one was recorded or read. */
  failure?: string | null;
  /** The number of result versions this attempt published. */
  versions?: number;
}

export interface JobBatchQueryResult {
  rows: Record<string, unknown>[];
}
export interface JobBatchQueryClient {
  query(text: string, values?: unknown[]): Promise<JobBatchQueryResult>;
}
export interface JobBatchDatabase extends JobBatchQueryClient {
  transaction<T>(run: (client: JobBatchQueryClient) => Promise<T>): Promise<T>;
}

/** The options of one Google batch call: the pool settings, the quota bounds, and the hooks. */
export interface JobBatchCallOptions<T> {
  batchSize?: number;
  quotaTimeLimitMs?: number;
  maxDelayMs?: number;
  onSend?(parts: readonly T[]): void | Promise<void>;
  onResponse?(event: BatchResponseEvent<unknown>): void | Promise<void>;
  onBatch?(event: { round: number; sentCount: number }): void | Promise<void>;
}

/** The Google calls of one batch kind. `GoogleDeviceReader` satisfies it. */
export interface JobBatchReader {
  patchDevices(
    credential: DelegatedCredential,
    customerId: string,
    writes: readonly {
      deviceId: string;
      fields: Record<string, string | null>;
    }[],
    signal: AbortSignal,
    options: JobBatchCallOptions<string>,
  ): Promise<unknown>;
  issueDeviceCommands(
    credential: DelegatedCredential,
    customerId: string,
    commands: readonly { deviceId: string; commandType: string }[],
    signal: AbortSignal,
    options: JobBatchCallOptions<string>,
  ): Promise<unknown>;
  changeDeviceStatus(
    credential: DelegatedCredential,
    customerId: string,
    changes: readonly {
      deviceId: string;
      action: 'disable' | 'reenable' | 'deprovision';
      deprovisionReason?: string;
    }[],
    signal: AbortSignal,
    options: JobBatchCallOptions<DeviceStatusPart>,
  ): Promise<unknown>;
  /** One mixed call: a field write and a status change of the same round (IMP-2 section 4.1). */
  applyDeviceChanges(
    credential: DelegatedCredential,
    customerId: string,
    changes: readonly (DeviceWrite | DeviceStatusChange)[],
    signal: AbortSignal,
    options: JobBatchCallOptions<DeviceChangePart>,
  ): Promise<unknown>;
  deviceStates(
    credential: DelegatedCredential,
    customerId: string,
    deviceIds: readonly string[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
    },
  ): Promise<DeviceState[]>;
}

/** The timers of one run. A test supplies a fake clock. */
export interface JobBatchTimers {
  setTimeout(handler: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(handler: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface JobBatchOptions {
  timers?: JobBatchTimers;
  now?: () => number;
  /** Wait for a delay. It answers false when the signal aborted first. */
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<boolean>;
  log?: (line: string) => void;
}

/** The claim poll of a busy batch (write jobs design section 5.4). */
const CLAIM_POLL_MS = 10_000;
const CLAIM_POLL_LIMIT_MS = 45 * 60_000;
/** Section 6.2: renew every 30 s under a 150-second watchdog, with a 180-second lease. */
const RENEW_MS = 30_000;
const WATCHDOG_MS = 150_000;
/** Section 6.4: stop the batch at 55 minutes, below the one-hour flow timeout. */
const GRACEFUL_STOP_MS = 55 * 60_000;
/** Write jobs design section 5.7: wait 30 s after a request ended before a read-back. */
const READ_BACK_WAIT_MS = 30_000;
/** The read-back chunk of one GET round (section 5.7). */
const READ_BACK_CHUNK = 250;
/** Addendum section 6.6 step 1: a command poll starts 15 s after settlement. */
const POLL_AFTER_MS = 15_000;
const DAY_MS = 86_400_000;
/** The watch window of every command except Wipe user data and Powerwash (ruling 2). */
const COMMAND_WINDOW_MS = 7 * DAY_MS;
/** Wipe user data and Powerwash keep a 30-day watch window (ruling 2). */
const LONG_COMMAND_WINDOW_MS = 30 * DAY_MS;

/** The Google command type of each command action (device-update.ts:171-177). */
const commandTypes: Readonly<Record<string, string>> = {
  reboot: 'REBOOT',
  'wipe-users': 'WIPE_USERS',
  powerwash: 'REMOTE_POWERWASH',
};

/** The commands with the 30-day watch window of ruling 2. */
const longCommands: ReadonlySet<string> = new Set(['wipe-users', 'powerwash']);

const claimAnswerSchema = z
  .object({
    outcome: z.enum(['superseded', 'stopped', 'busy', 'claimed', 'done']),
    kind: z.string().optional(),
    inputArtifactId: z.string().optional(),
    resultArtifactId: z.string().nullish(),
    resultVersion: z.number().int().min(0).optional(),
    settings: z
      .object({
        batchConcurrency: z.number().int().min(1),
        jobBatchSize: z.number().int().min(1),
        googleBatchLimit: z.number().int().min(1).max(250),
        quotaTimeLimitSeconds: z.number().int().min(1),
        quotaMaxWaitSeconds: z.number().int().min(1),
      })
      .optional(),
  })
  .passthrough();

const runReadSchema = z
  .object({
    outcome: z.enum(['ready', 'superseded']),
    generation: z.number().int().positive().optional(),
    credentialId: z.string().optional(),
    envelope: z.unknown().optional(),
    delegatedSubject: z.string().nullish(),
    action: z.string().nullish(),
    deprovisionReason: z.string().nullish(),
  })
  .passthrough();

const renewAnswerSchema = z
  .object({
    outcome: z.enum(['renewed', 'fenced']),
    cancelRequested: z.boolean().optional(),
    stopReason: z.string().nullish(),
  })
  .passthrough();

const releaseAnswerSchema = z
  .object({
    outcome: z.enum(['released', 'rejected']),
    reason: z.string().optional(),
  })
  .passthrough();

const publishAnswerSchema = z
  .object({
    outcome: z.enum(['published', 'rejected']),
    reason: z.string().optional(),
    version: z.number().int().optional(),
    batchStatus: z.string().optional(),
    cancelRequested: z.boolean().optional(),
    stopReason: z.string().nullish(),
    published: z.array(z.string()).optional(),
    removed: z.array(z.string()).optional(),
    publication: z.unknown().nullish(),
  })
  .passthrough();

/** One element of `p_entities` (card B5a; the shape is an engineering choice of this card). */
export interface JobBatchEntityElement {
  operationNumber: number;
  deviceId: string;
  source: 'write-response' | 'read-back';
  observedAt: string;
  values?: Record<string, string | null>;
  removed?: true;
}

/** One item of the run: its input operation, its tracked request, and its current result. */
interface RunItem {
  operation: JobBatchInputItem;
  claimed: ClaimedOperation;
  tracked: TrackedWrite;
  result: JobBatchResultItem;
  /**
   * The rule that classifies and reads back this item. An import batch holds field items and
   * status items, and one device can hold one of each (IMP-2 addendum section 2.2).
   */
  itemKind: 'device-update' | 'device-command' | 'device-status';
  /** The database time of the round that answered this item in this attempt. */
  answeredAt: Date | null;
  /** True when a read-back of this attempt already ran for the item. */
  readBack: boolean;
  /**
   * True when this attempt must verify the item with the read-back of section 5.7: an item that
   * an earlier attempt left in `sending`, or an item that this attempt settled `unknown`. A
   * terminal result that an earlier version holds is never a verification target (section 6.3).
   */
  verify: boolean;
}

/** One part of a round: its request ID, its call type, and the device IDs it names. */
interface RoundPart {
  id: string;
  callType: 'request' | 'patch' | 'status';
  deviceIds: readonly string[];
}

interface RunContext {
  readonly request: JobBatchRequest;
  readonly settings: JobBatchSettings;
  readonly credential: DelegatedCredential;
  readonly action: string | null;
  readonly deprovisionReason: string | null;
  readonly attempt: string;
  readonly customer: string;
  readonly jobId: string;
  readonly batch: number;
  readonly kind: JobBatchRequest['kind'];
  readonly items: RunItem[];
  /** The items by operation number, so one item never answers for another of its device. */
  readonly byOperation: Map<number, RunItem>;
  /** The item of each device that is not a status item: a field item, an update, or a command. */
  readonly deviceItems: Map<string, RunItem>;
  /** The status item of each device. An import batch names each device once. */
  readonly statusItems: Map<string, RunItem>;
  /** The parts of the current round, by part ID. */
  readonly roundParts: Map<string, RoundPart>;
  /** The operation numbers of the round that is leaving now, in decimal form. */
  roundIds: string[];
  version: number;
  entities: JobBatchEntityElement[];
  cancelRequested: boolean;
  stopReason: string | null;
  failureCode: string | null;
  /** The job failure that the database accepted for this attempt. It stops new work only. */
  recordedFailure: string | null;
  /**
   * The failure report that this attempt waits for. A renewal reads the committed failure on
   * another pool connection, so its answer can arrive before the report answer.
   */
  failureRecording: Promise<void> | null;
  scopeFailure: string | null;
  fenced: boolean;
  publishFailure: boolean;
  graceful: boolean;
  watchdogFired: boolean;
  renewalError: DeviceSyncError | null;
  published: number;
  removed: number;
}

/** A publish that the store rejected. It changes nothing. */
class PublishRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The job batch publish was rejected: ${reason}`);
    this.name = 'PublishRejected';
    this.reason = reason;
  }
}

/** A publish that reports a cancel request or a stop. The round never leaves. */
class PublishStopped extends Error {
  constructor() {
    super('The job batch publish reports a stop.');
    this.name = 'PublishStopped';
  }
}

const realTimers: JobBatchTimers = {
  setTimeout: (handler, milliseconds) => {
    const handle = setTimeout(handler, milliseconds);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (handler, milliseconds) => {
    const handle = setInterval(handler, milliseconds);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (milliseconds <= 0) return Promise.resolve(!signal.aborted);
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(true);
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', abort, { once: true });
    timer.unref();
  });
}

/** The result of an item that no version answered yet. */
function pendingResult(operationNumber: number): JobBatchResultItem {
  return {
    operationNumber,
    outcome: 'pending',
    reason: null,
    googleStatus: null,
    googleReason: null,
    quotaRetries: 0,
    transientRetries: 0,
    observedAt: null,
    verifiedBy: null,
    fields: [],
  };
}

/** The starting tracked request of one item. */
function trackedOf(claimed: ClaimedOperation): TrackedWrite {
  return {
    operation: claimed,
    sent: false,
    succeeded: false,
    observed: null,
    commandId: null,
    statusResult: null,
    status: null,
    attempts: { quota: 0, transient: 0 },
    final: null,
    settled: false,
  };
}

/** Map one batch input item to the operation shape of the old write path. */
function claimedOf(item: JobBatchInputItem): ClaimedOperation {
  return {
    operationNumber: item.operationNumber,
    deviceId: item.entityId,
    serialNumber: item.serialNumber,
    baselineValue: item.baselineValue ?? null,
    requestedValue: item.requestedValue ?? null,
    fields: item.fields,
  };
}

/**
 * The rule of one item. An import batch holds a field item and a status item of one device, and
 * each type keeps its own classification, entity value, and read-back (IMP-2 addendum section 4.3).
 */
function itemKindOf(
  operation: JobBatchInputItem,
  kind: JobBatchRequest['kind'],
): RunItem['itemKind'] {
  if (kind === 'device-command') return 'device-command';
  if (kind === 'device-status') return 'device-status';
  if (kind === 'device-import-apply')
    return operation.statusAction === undefined
      ? 'device-update'
      : 'device-status';
  return 'device-update';
}

/** The final value of each changed field of one item, as a PATCH body names it. */
function fieldsOf(item: RunItem): DeviceWriteFields {
  const fields: DeviceWriteFields = {};
  for (const field of item.operation.fields)
    fields[field.field] = field.requestedValue;
  return fields;
}

/** The status action order of one round, so one part carries one action and one reason. */
const statusActionOrder: Readonly<Record<string, number>> = {
  disable: 0,
  reenable: 1,
  deprovision: 2,
};

/**
 * The Google changes of one import round, in operation order within each call type. The field
 * writes come first, and the status changes follow grouped by action and reason, so `statusParts`
 * puts each group into as few parts as its 50-device limit permits.
 */
function importChangesOf(
  items: readonly RunItem[],
): (DeviceWrite | DeviceStatusChange)[] {
  const changes: (DeviceWrite | DeviceStatusChange)[] = [];
  for (const item of items) {
    if (item.itemKind !== 'device-update') continue;
    changes.push({ deviceId: item.operation.entityId, fields: fieldsOf(item) });
  }
  const statuses: DeviceStatusChange[] = [];
  for (const item of items) {
    if (item.itemKind !== 'device-status') continue;
    statuses.push({
      deviceId: item.operation.entityId,
      action: item.operation.statusAction ?? 'disable',
      ...(item.operation.deprovisionReason === undefined
        ? {}
        : { deprovisionReason: item.operation.deprovisionReason }),
    });
  }
  statuses.sort(
    (left, right) =>
      (statusActionOrder[left.action] ?? 0) -
        (statusActionOrder[right.action] ?? 0) ||
      (left.deprovisionReason ?? '').localeCompare(
        right.deprovisionReason ?? '',
      ),
  );
  changes.push(...statuses);
  return changes;
}

/** An item answered with an unknown outcome. */
function unknownResult(
  operationNumber: number,
  reason: string,
): JobBatchResultItem {
  return { ...pendingResult(operationNumber), outcome: 'unknown', reason };
}

/** An item ended by a close outcome. */
function closeResult(
  operationNumber: number,
  outcome: 'cancelled' | 'skipped',
  reason: string,
): JobBatchResultItem {
  return { ...pendingResult(operationNumber), outcome, reason };
}

/** The seven counters of one version (addendum section 2.2). */
function countsOf(items: readonly RunItem[]): JobBatchCounts {
  return countsOfResults(items.map((item) => item.result));
}

/** The seven counters of one result list. */
function countsOfResults(
  results: readonly JobBatchResultItem[],
): JobBatchCounts {
  const counts: JobBatchCounts = {
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 0,
  };
  for (const item of results) {
    if (item.outcome === 'pending') continue;
    counts[item.outcome] += 1;
  }
  return counts;
}

/** The earliest `pollAfter` of the issued items, or null. */
function nextPollOf(items: readonly RunItem[]): string | null {
  let earliest: string | null = null;
  for (const item of items) {
    if (item.result.outcome !== 'issued') continue;
    const schedule = item.result.pollAfter;
    if (typeof schedule !== 'string') continue;
    if (earliest === null || Date.parse(schedule) < Date.parse(earliest))
      earliest = schedule;
  }
  return earliest;
}

/** The scope failure of one settlement, as the old write path reports it (ruling 5). */
function scopeFailureOf(results: readonly WriteOutcome[]): string | null {
  const scoped = results
    .filter((result) => isScopeFailure(result.scopeFailure))
    .sort((a, b) => a.operationNumber - b.operationNumber);
  return scoped.length === 0 ? null : (scoped[0].scopeFailure ?? null);
}

/** The Google failure of one thrown call, by the mapping of section 7.2. */
function callFailure(error: unknown): string | null {
  if (error instanceof GoogleConnectionError) return error.code;
  if (error instanceof BatchServiceError)
    return error.code === 'malformed-response'
      ? 'invalid-response'
      : 'request-failed';
  return null;
}

/** One watchdog deadline. A renewal re-arms it. */
class Watchdog {
  private handle: unknown = null;
  private readonly timers: JobBatchTimers;
  private readonly onFire: () => void;

  constructor(timers: JobBatchTimers, onFire: () => void) {
    this.timers = timers;
    this.onFire = onFire;
  }

  arm(milliseconds: number): void {
    this.clear();
    this.handle = this.timers.setTimeout(
      () => {
        this.handle = null;
        this.onFire();
      },
      Math.max(0, milliseconds),
    );
  }

  clear(): void {
    if (this.handle === null) return;
    this.timers.clearTimeout(this.handle);
    this.handle = null;
  }
}

/**
 * One job batch of the pipeline (addendum sections 6.1 to 6.4). One instance serves one request.
 * Every database call is its own statement, and one publish is one transaction.
 */
export class JobBatchRunner {
  private readonly database: JobBatchDatabase;
  private readonly cipher: Pick<CredentialCipher, 'open'>;
  private readonly store: DeviceArtifactStore;
  private readonly cache: EntityCache;
  private readonly reader: JobBatchReader;
  private readonly timers: JobBatchTimers;
  private readonly now: () => number;
  private readonly sleep: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<boolean>;
  private readonly log: (line: string) => void;

  constructor(
    database: JobBatchDatabase,
    cipher: Pick<CredentialCipher, 'open'>,
    store: DeviceArtifactStore,
    cache: EntityCache,
    reader: JobBatchReader,
    options: JobBatchOptions = {},
  ) {
    this.database = database;
    this.cipher = cipher;
    this.store = store;
    this.cache = cache;
    this.reader = reader;
    this.timers = options.timers ?? realTimers;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
    this.log = options.log ?? (() => undefined);
  }

  /** Run one batch request. Every runner outcome is an answer, never a thrown stop. */
  async run(
    input: JobBatchRequest,
    signal: AbortSignal,
  ): Promise<JobBatchAnswer> {
    const request = jobBatchRequestSchema.parse(input);
    const startedAt = this.now();
    const claimed = await this.claim(request, signal);
    if (claimed.outcome !== 'claimed') return { outcome: claimed.outcome };
    const claimAnswer = claimed.answer;
    if (
      claimAnswer.kind !== request.kind ||
      claimAnswer.inputArtifactId !== request.inputArtifactId
    )
      return { outcome: 'input-mismatch' };
    const ready = await this.readRun(request);
    if (ready.outcome !== 'ready') return { outcome: 'attempt-fenced' };
    const inputFile = await this.readArtifact(
      request.inputArtifactId,
      jobBatchInputFileSchema,
      JOB_BATCH_INPUT_MAX_BYTES,
    );
    if (inputFile.jobId !== request.jobId || inputFile.batch !== request.batch)
      return { outcome: 'attempt-fenced' };
    const current =
      claimAnswer.resultArtifactId == null
        ? null
        : await this.readArtifact(
            claimAnswer.resultArtifactId,
            jobBatchResultFileSchema,
            JOB_BATCH_RESULT_MAX_BYTES,
          );
    const version = claimAnswer.resultVersion ?? 0;
    if (
      current !== null &&
      (current.jobId !== request.jobId ||
        current.batch !== request.batch ||
        current.version !== version)
    )
      return { outcome: 'attempt-fenced' };
    const settings = claimAnswer.settings ?? {
      batchConcurrency: 4,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 900,
      quotaMaxWaitSeconds: 60,
    };
    let credential: DelegatedCredential | null = null;
    try {
      credential = this.openCredential(ready, request.customerId);
    } catch {
      // A credential that cannot open gives key-unavailable before any request.
      credential = null;
    }
    const items = this.loadItems(inputFile, current, request.kind);
    const context: RunContext = {
      request,
      settings,
      credential: credential ?? (null as unknown as DelegatedCredential),
      action: ready.action ?? null,
      deprovisionReason: ready.deprovisionReason ?? null,
      attempt: request.attemptId,
      customer: request.customerId,
      jobId: request.jobId,
      batch: request.batch,
      kind: request.kind,
      items,
      byOperation: new Map(
        items.map((item) => [item.operation.operationNumber, item]),
      ),
      deviceItems: new Map(
        items
          .filter((item) => item.itemKind !== 'device-status')
          .map((item) => [item.operation.entityId, item]),
      ),
      statusItems: new Map(
        items
          .filter((item) => item.itemKind === 'device-status')
          .map((item) => [item.operation.entityId, item]),
      ),
      roundParts: new Map(),
      roundIds: [],
      version,
      entities: [],
      cancelRequested: false,
      stopReason: null,
      failureCode: credential === null ? 'key-unavailable' : null,
      recordedFailure: null,
      failureRecording: null,
      scopeFailure: null,
      fenced: false,
      publishFailure: false,
      graceful: false,
      watchdogFired: false,
      renewalError: null,
      published: 0,
      removed: 0,
    };
    if (credential === null) {
      await this.recordFailure(context);
      if (context.fenced) return { outcome: 'attempt-fenced' };
      return this.finalPublish(context);
    }
    const stop = new AbortController();
    const callSignal = AbortSignal.any([signal, stop.signal]);
    const watchdog = new Watchdog(this.timers, () => {
      context.watchdogFired = true;
      stop.abort();
    });
    watchdog.arm(WATCHDOG_MS - (this.now() - claimed.startedAt));
    const gracefulTimer = this.timers.setTimeout(
      () => {
        context.graceful = true;
        stop.abort();
      },
      Math.max(0, startedAt + GRACEFUL_STOP_MS - this.now()),
    );
    let renewalWork: Promise<void> = Promise.resolve();
    const renewalTimer = this.timers.setInterval(() => {
      renewalWork = renewalWork.then(() =>
        this.periodicRenewal(context, watchdog, stop),
      );
    }, RENEW_MS);
    let answer: JobBatchAnswer | null = null;
    try {
      // An item that an earlier attempt left in `sending` gets the read-back of section 5.7
      // before any new round.
      try {
        await this.readBack(context, callSignal, false);
      } catch (error) {
        this.absorbCallError(context, error);
      }
      if (!context.fenced && !context.publishFailure && !callSignal.aborted) {
        try {
          await this.send(context, callSignal, watchdog, stop);
        } catch (error) {
          this.absorbCallError(context, error);
        }
        // R3: a fatal answer ends the call without `onBatch`. Stamp every sent item that the
        // round did not answer, so the read-back still waits 30 s after the request ended.
        await this.stampSent(context);
      }
      if (!context.fenced && !context.publishFailure) {
        // The database keeps the first job failure. Record it before the unsent items close, so
        // their close outcome carries the accepted failure (R9).
        if (context.failureCode !== null && context.stopReason === null)
          await this.recordFailure(context);
        if (!context.fenced) {
          this.settleGraceful(context);
          // Section 6.4: a shutdown releases the batch. It does not add the 30-second
          // verification wait to the shutdown path (R2).
          if (!this.releasing(context, signal))
            await this.readBack(context, callSignal, true);
        }
      }
      if (context.fenced) answer = { outcome: 'attempt-fenced' };
      else if (context.publishFailure)
        throw new DeviceSyncError('store-unavailable');
      else if (this.releasing(context, signal))
        answer = await this.gracefulStop(context);
      else answer = await this.finalPublish(context);
    } finally {
      watchdog.clear();
      this.timers.clearTimeout(gracefulTimer);
      this.timers.clearInterval(renewalTimer);
      try {
        await renewalWork;
      } catch (error) {
        context.renewalError ??=
          error instanceof DeviceSyncError
            ? error
            : new DeviceSyncError('store-unavailable');
      }
    }
    if (context.renewalError !== null) throw context.renewalError;
    return answer as JobBatchAnswer;
  }

  /** True when the attempt must release: the 55-minute stop, the watchdog, or a worker stop. */
  private releasing(ctx: RunContext, signal: AbortSignal): boolean {
    return ctx.graceful || ctx.watchdogFired || signal.aborted;
  }

  /**
   * Turn one thrown Google or publish answer into the state of the attempt. A store failure and a
   * programming error keep propagating (section 9).
   */
  private absorbCallError(ctx: RunContext, error: unknown): void {
    if (error instanceof PublishRejected) {
      ctx.fenced = true;
      return;
    }
    if (error instanceof PublishStopped) {
      // The publish read a cancel request or a stop. The round sent nothing.
      return;
    }
    if (error instanceof DeviceSyncError) throw error;
    const failure = callFailure(error);
    if (failure === null) throw error;
    if (ctx.failureCode === null) ctx.failureCode = failure;
    if (error instanceof GoogleConnectionError && isScopeFailure(error.code))
      ctx.scopeFailure ??= error.code;
  }

  /**
   * R3: the database time after a call whose round never reached `onBatch`. Every item that left
   * the worker without an answer takes the stamp, so the read-back waits 30 s from the end of the
   * call (write jobs design section 5.7).
   */
  private async stampSent(ctx: RunContext): Promise<void> {
    if (
      !ctx.items.some((item) => item.tracked.sent && item.answeredAt === null)
    )
      return;
    const stamp = await this.clock();
    for (const item of ctx.items)
      if (item.tracked.sent && item.answeredAt === null)
        item.answeredAt = stamp;
  }

  /** Poll a busy claim every 10 s for at most 45 minutes (section 5.4). */
  private async claim(
    request: JobBatchRequest,
    signal: AbortSignal,
  ): Promise<
    | {
        outcome: 'claimed';
        answer: z.infer<typeof claimAnswerSchema>;
        startedAt: number;
      }
    | { outcome: 'superseded' | 'stopped' | 'busy' | 'done' }
  > {
    const deadline = this.now() + CLAIM_POLL_LIMIT_MS;
    for (;;) {
      const startedAt = this.now();
      const answer = claimAnswerSchema.parse(
        await this.call('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
          request.customerId,
          request.jobId,
          request.batch,
          request.attemptId,
          request.executionId,
        ]),
      );
      if (answer.outcome === 'claimed')
        return { outcome: 'claimed', answer, startedAt };
      if (answer.outcome !== 'busy') return { outcome: answer.outcome };
      if (this.now() >= deadline || signal.aborted) return { outcome: 'busy' };
      if (!(await this.sleep(CLAIM_POLL_MS, signal)))
        return { outcome: 'busy' };
    }
  }

  /** Read the live attempt: its credential material, its action, and its Deprovision reason. */
  private async readRun(
    request: JobBatchRequest,
  ): Promise<z.infer<typeof runReadSchema>> {
    return runReadSchema.parse(
      await this.call('SELECT cc.read_job_batch_run($1,$2,$3,$4) AS result', [
        request.customerId,
        request.jobId,
        request.batch,
        request.attemptId,
      ]),
    );
  }

  /** Open the claim credential, as the old write path opens it. A failure answers null. */
  private openCredential(
    claim: { envelope?: unknown; credentialId?: string; generation?: number },
    customer: string,
  ): DelegatedCredential {
    if (claim.credentialId === undefined || claim.generation === undefined)
      throw new DeviceSyncError('credential-changed');
    return this.cipher.open(claim.envelope, {
      recordId: claim.credentialId,
      customerId: customer,
      generation: claim.generation,
    });
  }

  /** Read one JSON artifact inside its byte bound. A read above the bound refuses. */
  private async readArtifact<T>(
    artifactId: string,
    schema: z.ZodType<T>,
    maxBytes: number,
  ): Promise<T> {
    let source: AsyncIterable<Uint8Array>;
    try {
      source = await this.store.openRead(artifactId);
    } catch {
      throw new DeviceSyncError('store-unavailable');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of source) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new DeviceSyncError('store-unavailable');
      chunks.push(Buffer.from(chunk));
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new DeviceSyncError('store-unavailable');
    }
    try {
      return schema.parse(value);
    } catch {
      // A file that does not match its shape is a store condition, not a bad request body.
      throw new DeviceSyncError('store-unavailable');
    }
  }

  /**
   * Build the item states of section 6.3. A terminal or `issued` outcome stays. An item that
   * this version holds as `pending` and lists in `sending` becomes `unknown` with reason
   * `interrupted`, and becomes a verification target of this attempt. Every other item stays
   * pending. The list holds operation numbers in decimal form for every kind (IMP-2 section 4.4).
   */
  private loadItems(
    input: JobBatchInputFile,
    current: JobBatchResultFile | null,
    kind: JobBatchRequest['kind'],
  ): RunItem[] {
    const known = new Map<number, JobBatchResultItem>();
    for (const item of current?.items ?? [])
      known.set(item.operationNumber, item);
    const sending = new Set(current?.sending ?? []);
    return input.items.map((operation) => {
      const claimed = claimedOf(operation);
      const previous = known.get(operation.operationNumber);
      let result = previous ?? pendingResult(operation.operationNumber);
      // Only an item of this attempt is a verification target. A terminal result that an earlier
      // version holds, an `unknown` included, stays as it is (R4).
      let verify = false;
      if (
        sending.has(String(operation.operationNumber)) &&
        result.outcome === 'pending'
      ) {
        // An update, status, or field item takes the read-back of section 5.7 before a new
        // round. A command item stays unknown and is never sent again.
        result = unknownResult(operation.operationNumber, 'interrupted');
        verify = itemKindOf(operation, kind) !== 'device-command';
      }
      return {
        operation,
        claimed,
        tracked: trackedOf(claimed),
        result,
        itemKind: itemKindOf(operation, kind),
        answeredAt: null,
        readBack: false,
        verify,
      };
    });
  }

  /** The pending items of this attempt. Only these items go to GoogleBatchRequest. */
  private pendingOf(ctx: RunContext): RunItem[] {
    return ctx.items.filter((item) => item.result.outcome === 'pending');
  }

  /** Send every pending item through the Google call of its kind. */
  private async send(
    ctx: RunContext,
    signal: AbortSignal,
    watchdog: Watchdog,
    stop: AbortController,
  ): Promise<void> {
    const pending = this.pendingOf(ctx);
    if (pending.length === 0 || signal.aborted) return;
    const common = {
      batchSize: ctx.settings.googleBatchLimit,
      quotaTimeLimitMs: ctx.settings.quotaTimeLimitSeconds * 1000,
      maxDelayMs: ctx.settings.quotaMaxWaitSeconds * 1000,
    };
    if (ctx.kind === 'device-update') {
      await this.reader.patchDevices(
        ctx.credential,
        ctx.customer,
        pending.map((item) => ({
          deviceId: item.operation.entityId,
          fields: Object.fromEntries(
            item.operation.fields.map((field) => [
              field.field,
              field.requestedValue,
            ]),
          ),
        })),
        signal,
        {
          ...common,
          onSend: (ids) => this.roundStart(ctx, ids, watchdog, stop),
          onResponse: (event) => this.roundResponse(ctx, event),
          onBatch: () => this.roundDelivered(ctx, watchdog, stop),
        },
      );
      return;
    }
    if (ctx.kind === 'device-command') {
      await this.reader.issueDeviceCommands(
        ctx.credential,
        ctx.customer,
        pending.map((item) => ({
          deviceId: item.operation.entityId,
          // The command type of the job action. No command carries a payload (D6).
          commandType: commandTypes[ctx.action ?? ''] ?? 'REBOOT',
        })),
        signal,
        {
          ...common,
          onSend: (ids) => this.roundStart(ctx, ids, watchdog, stop),
          onResponse: (event) => this.roundResponse(ctx, event),
          onBatch: () => this.roundDelivered(ctx, watchdog, stop),
        },
      );
      return;
    }
    if (ctx.kind === 'device-import-apply') {
      // IMP-2 addendum section 4.1: one call per round carries the field writes and the status
      // parts of that round. A round holds at most `googleBatchLimit` items, and one call keeps
      // one request in flight.
      for (
        let start = 0;
        start < pending.length;
        start += ctx.settings.googleBatchLimit
      ) {
        const round = pending.slice(
          start,
          start + ctx.settings.googleBatchLimit,
        );
        // The part mapping covers the whole call, so a quota failure of a part that waits for a
        // later retry still finds its devices.
        ctx.roundParts.clear();
        await this.reader.applyDeviceChanges(
          ctx.credential,
          ctx.customer,
          importChangesOf(round),
          signal,
          {
            ...common,
            onSend: (parts) => this.roundStart(ctx, parts, watchdog, stop),
            onResponse: (event) => this.roundResponse(ctx, event),
            onBatch: () => this.roundDelivered(ctx, watchdog, stop),
          },
        );
        if (signal.aborted) return;
      }
      return;
    }
    // A status part carries up to 50 devices, so the call would put 1,000 items in one round. Section
    // 6.3 caps a round at 250 items, so the runner cuts the status items into rounds here.
    for (
      let start = 0;
      start < pending.length;
      start += ctx.settings.googleBatchLimit
    ) {
      const round = pending.slice(start, start + ctx.settings.googleBatchLimit);
      // R6: one call retries its parts across several rounds. The part mapping covers the whole
      // call, so a quota failure of a part that waits for a later retry still finds its devices.
      ctx.roundParts.clear();
      await this.reader.changeDeviceStatus(
        ctx.credential,
        ctx.customer,
        round.map((item) => ({
          deviceId: item.operation.entityId,
          action:
            ctx.action === 'reenable'
              ? 'reenable'
              : ctx.action === 'deprovision'
                ? 'deprovision'
                : 'disable',
          // The frozen reason of the job travels in every Deprovision change (section 4).
          ...(ctx.action === 'deprovision'
            ? { deprovisionReason: ctx.deprovisionReason ?? undefined }
            : {}),
        })),
        signal,
        {
          ...common,
          onSend: (parts) => this.roundStart(ctx, parts, watchdog, stop),
          onResponse: (event) => this.roundResponse(ctx, event),
          onBatch: () => this.roundDelivered(ctx, watchdog, stop),
        },
      );
      if (signal.aborted) return;
    }
  }

  /**
   * The parts of a round, whichever shape the reader reports. A single-request call names its
   * request IDs, a status call names its status parts, and a mixed call names its parts with
   * their call type.
   */
  private sentParts(
    sent:
      | readonly string[]
      | readonly DeviceStatusPart[]
      | readonly DeviceChangePart[],
  ): RoundPart[] {
    if (sent.length === 0) return [];
    const first = sent[0];
    if (typeof first === 'string')
      return (sent as readonly string[]).map((id) => ({
        id,
        callType: 'request',
        deviceIds: [id],
      }));
    if ('callType' in first)
      return (sent as readonly DeviceChangePart[]).map((part) => ({
        id: part.id,
        callType: part.callType,
        deviceIds: part.deviceIds,
      }));
    return (sent as readonly DeviceStatusPart[]).map((part) => ({
      id: part.id,
      callType: 'status',
      deviceIds: part.deviceIds,
    }));
  }

  /**
   * The operation numbers of the round, in part order. The `sending` list holds operation numbers
   * for every kind, because one device can hold two items (IMP-2 addendum section 4.4).
   */
  private operationsOf(ctx: RunContext, parts: readonly RoundPart[]): number[] {
    const operations: number[] = [];
    const seen = new Set<number>();
    for (const part of parts) {
      for (const deviceId of part.deviceIds) {
        const item =
          part.callType === 'status'
            ? ctx.statusItems.get(deviceId)
            : ctx.deviceItems.get(deviceId);
        if (item === undefined) continue;
        const operationNumber = item.operation.operationNumber;
        if (seen.has(operationNumber)) continue;
        seen.add(operationNumber);
        operations.push(operationNumber);
      }
    }
    return operations;
  }

  /**
   * Section 6.3: publish the version that names this round before the round leaves. The publish
   * happens inside `onSend`, and the batch service awaits the hook before it builds the body, so a
   * round never leaves before its version commits. A cancel request or a stop reported by the
   * publish throws before the round leaves.
   */
  private async roundStart(
    ctx: RunContext,
    sent:
      | readonly string[]
      | readonly DeviceStatusPart[]
      | readonly DeviceChangePart[],
    watchdog: Watchdog,
    stop: AbortController,
  ): Promise<void> {
    if (
      ctx.fenced ||
      ctx.publishFailure ||
      ctx.cancelRequested ||
      ctx.stopReason !== null ||
      ctx.graceful ||
      ctx.watchdogFired ||
      stop.signal.aborted
    )
      throw new PublishStopped();
    const parts = this.sentParts(sent);
    const operations = this.operationsOf(ctx, parts);
    if (operations.length === 0) throw new PublishStopped();
    // The version lists operation numbers in decimal form for every kind (IMP-2 section 4.4).
    ctx.roundIds = operations.map(String);
    for (const part of parts) ctx.roundParts.set(part.id, part);
    const version = ctx.version + 1;
    const published = await this.publishVersion(
      ctx,
      version,
      ctx.roundIds,
      false,
      null,
    );
    if (published.outcome === 'rejected') {
      ctx.fenced = true;
      throw new PublishRejected(published.reason);
    }
    ctx.version = published.version;
    // The version holds the entities of the rounds before it, so the next version starts empty.
    ctx.entities = [];
    ctx.published += published.published.length;
    ctx.removed += published.removed.length;
    if (published.cancelRequested) {
      ctx.cancelRequested = true;
      throw new PublishStopped();
    }
    if (published.stopReason !== null) {
      ctx.stopReason = published.stopReason;
      throw new PublishStopped();
    }
    const round = new Set(operations);
    for (const item of ctx.items) {
      if (item.result.outcome !== 'pending') continue;
      if (round.has(item.operation.operationNumber)) item.tracked.sent = true;
    }
    watchdog.arm(WATCHDOG_MS);
    this.log(
      `job batch ${ctx.jobId}/${ctx.batch}: version ${version} sends ${operations.length} items`,
    );
  }

  /** One answer of the current round, in the shape of the old write path. */
  private roundResponse(
    ctx: RunContext,
    event: BatchResponseEvent<unknown>,
  ): void {
    const part = ctx.roundParts.get(event.id);
    const callType =
      part?.callType ?? (ctx.kind === 'device-status' ? 'status' : 'request');
    if (callType === 'status') {
      if (event.outcome.kind === 'success') {
        // Google answers 2xx even when every device fails, so each element carries its own
        // answer (addendum section 3). One device holds one status item.
        for (const answer of event.outcome.page as DeviceStatusResult[]) {
          const item = ctx.statusItems.get(answer.deviceId);
          if (item === undefined) continue;
          item.tracked.sent = true;
          item.tracked.statusResult = answer;
          item.tracked.status = event.status;
          item.tracked.attempts = event.attempts;
        }
        return;
      }
      if (event.outcome.kind === 'retry') return;
      for (const deviceId of part?.deviceIds ?? []) {
        const item = ctx.statusItems.get(deviceId);
        if (item === undefined) continue;
        item.tracked.sent = true;
        item.tracked.status = event.status;
        item.tracked.attempts = event.attempts;
        item.tracked.final = event.outcome.failure;
      }
      return;
    }
    // A single-request call names the device itself. A PATCH part of a mixed call names the
    // device in its part ID, so the part answers for the device it carries.
    const deviceId =
      part?.callType === 'patch' ? (part.deviceIds[0] ?? '') : event.id;
    const item = ctx.deviceItems.get(deviceId);
    if (item === undefined) return;
    if (event.outcome.kind === 'success') {
      item.tracked.sent = true;
      item.tracked.succeeded = true;
      item.tracked.final = null;
      item.tracked.status = event.status;
      item.tracked.attempts = event.attempts;
      if (item.itemKind === 'device-command') {
        const page = event.outcome.page as IssuedDeviceCommand;
        // The reader accepts only a digit commandId, so this is always present.
        item.tracked.commandId =
          typeof page.commandId === 'string' ? page.commandId : null;
        return;
      }
      item.tracked.observed = event.outcome.page as DeviceObservation;
      return;
    }
    if (event.outcome.kind === 'retry') return;
    item.tracked.sent = true;
    item.tracked.status = event.status;
    item.tracked.attempts = event.attempts;
    item.tracked.final = event.outcome.failure;
  }

  /**
   * The renewal of the round that ended, and the classification of its answers under the database
   * clock read after the round returned (write jobs design section 5.8). The next publish carries
   * these outcomes.
   */
  private async roundDelivered(
    ctx: RunContext,
    watchdog: Watchdog,
    stop: AbortController,
  ): Promise<void> {
    if (ctx.fenced || ctx.publishFailure || ctx.graceful || ctx.watchdogFired)
      return;
    const stamp = await this.clock();
    const renewed = await this.renew(ctx);
    if (renewed.outcome !== 'renewed') {
      ctx.fenced = true;
      stop.abort();
      return;
    }
    watchdog.arm(WATCHDOG_MS);
    if (renewed.cancelRequested === true) {
      ctx.cancelRequested = true;
      stop.abort();
    }
    if (typeof renewed.stopReason === 'string' && renewed.stopReason !== '') {
      ctx.stopReason = renewed.stopReason;
      stop.abort();
    }
    const results: WriteOutcome[] = [];
    for (const item of ctx.items) {
      if (item.answeredAt !== null) continue;
      const tracked = item.tracked;
      if (
        !tracked.succeeded &&
        tracked.final === null &&
        tracked.statusResult === null
      )
        continue;
      item.answeredAt = stamp;
      const classified = this.classifyItem(ctx, item);
      results.push(classified.outcome);
      if (classified.observedFailure !== null && ctx.failureCode === null)
        ctx.failureCode = classified.observedFailure;
      this.applyOutcome(ctx, item, classified.outcome, stamp);
    }
    if (ctx.scopeFailure === null) ctx.scopeFailure = scopeFailureOf(results);
  }

  /** The classifier of the job action: a status element, a command issue, or a write. */
  private classifyItem(
    ctx: RunContext,
    item: RunItem,
  ): { outcome: WriteOutcome; observedFailure: string | null } {
    // A cancel wins over a job failure: an unsent item becomes cancelled, so its classification
    // must stay pending here (section 6.3).
    const stopFailure = ctx.cancelRequested
      ? null
      : (ctx.stopReason ?? ctx.failureCode);
    // Each item of an import batch keeps the classification of its own type: a field item is a
    // write, and a status item is a status change (IMP-2 addendum section 4.3).
    const classified =
      item.itemKind === 'device-command'
        ? classifyWrite(item.tracked, stopFailure, true, false)
        : item.itemKind === 'device-status'
          ? classifyStatus(item.tracked, stopFailure)
          : classifyWrite(item.tracked, stopFailure, false, true);
    // J14: a stall past the quota time limit is a final failure with its own reason, whatever the
    // transient history of the request says (R7).
    if (item.tracked.final?.reason === QUOTA_TIME_LIMIT_REASON)
      return {
        ...classified,
        outcome: {
          ...classified.outcome,
          outcome: 'failed',
          outcomeReason: QUOTA_TIME_LIMIT_REASON,
        },
      };
    return classified;
  }

  /**
   * Write one classified outcome into the result item, with the observation of section 5.8. A
   * write response publishes its observed fields; a status success publishes its status.
   */
  private applyOutcome(
    ctx: RunContext,
    item: RunItem,
    outcome: WriteOutcome,
    stamp: Date | null,
  ): void {
    const at = stamp ?? new Date(this.now());
    const result: JobBatchResultItem = {
      operationNumber: outcome.operationNumber,
      outcome: outcome.outcome,
      reason: outcome.outcomeReason ?? null,
      googleStatus: outcome.googleStatus ?? null,
      googleReason: outcome.googleReason ?? null,
      quotaRetries: outcome.quotaRetries ?? 0,
      transientRetries: outcome.transientRetries ?? 0,
      observedAt: outcome.verifiedBy === undefined ? null : at.toISOString(),
      verifiedBy: outcome.verifiedBy ?? null,
      fields: [],
      commandId: outcome.commandId ?? null,
      commandState: null,
      commandExpiresAt: null,
      commandExecutedAt: null,
      pollAfter: null,
      pollDeadlineAt: null,
    };
    if (outcome.outcome === 'issued') {
      // Section 6.6 step 1: the final publish schedules the poll 15 s after its settlement. The
      // watch window starts at the issue time: 7 days for Reboot, 30 days for Wipe user data and
      // Powerwash (ruling 2). R10 moves the poll schedule to `finalPublish`.
      result.commandState = 'pending-delivery';
      result.pollAfter = null;
      result.pollDeadlineAt = new Date(
        at.getTime() +
          (longCommands.has(ctx.action ?? '')
            ? LONG_COMMAND_WINDOW_MS
            : COMMAND_WINDOW_MS),
      ).toISOString();
    }
    if (outcome.values !== undefined)
      result.fields = item.operation.fields.map((field) => ({
        field: field.field,
        observedValue: outcome.values?.[field.field] ?? null,
      }));
    item.result = result;
    // An item that this attempt settles unknown is a verification target of this attempt (R8).
    // A terminal unknown that an earlier version holds never reaches this method.
    if (result.outcome === 'unknown' && item.itemKind !== 'device-command')
      item.verify = true;
    if (outcome.verifiedBy !== 'write-response' || stamp === null) return;
    if (item.itemKind === 'device-status') {
      // A 2xx status answer that Google refused observed no new status (state the value only
      // after a success). The status is the one of this item's own action.
      if (result.outcome !== 'succeeded') return;
      const status =
        statusValues[item.operation.statusAction ?? ctx.action ?? ''];
      if (status === undefined) return;
      ctx.entities.push({
        operationNumber: outcome.operationNumber,
        deviceId: item.operation.entityId,
        source: 'write-response',
        observedAt: stamp.toISOString(),
        values: { status },
      });
      return;
    }
    if (result.outcome === 'pending' || outcome.values === undefined) return;
    ctx.entities.push({
      operationNumber: outcome.operationNumber,
      deviceId: item.operation.entityId,
      source: 'write-response',
      observedAt: stamp.toISOString(),
      values: outcome.values,
    });
  }

  /**
   * Resolve the answered items of the attempt. An item with an answer takes its classified
   * outcome. An unsent item stays pending for the close outcome of the final version.
   */
  private settleGraceful(ctx: RunContext): void {
    for (const item of ctx.items) {
      if (item.result.outcome !== 'pending') continue;
      const classified = this.classifyItem(ctx, item);
      if (classified.observedFailure !== null && ctx.failureCode === null)
        ctx.failureCode = classified.observedFailure;
      if (classified.outcome.outcome !== 'pending')
        this.applyOutcome(ctx, item, classified.outcome, item.answeredAt);
    }
  }

  /**
   * Section 6.3: the close of the items that were still pending when the final version began. A
   * cancel request gives `cancelled`; a stop or a job failure gives `skipped` with the accepted
   * failure (R5, R9). An abort without a disposition leaves `unknown/interrupted`, because a
   * final version holds no pending item. Every other result stays as it is.
   */
  private finalResults(
    base: readonly JobBatchResultItem[],
    pending: ReadonlySet<number>,
    cancelRequested: boolean,
    stopReason: string | null,
    previousReason: string | null,
  ): JobBatchResultItem[] {
    return base.map((result) => {
      const close = pending.has(result.operationNumber);
      if (cancelRequested) {
        // R5: a cancel observed at the final publication closes the pending items and the
        // skipped items that this attempt closed for the stop it had observed.
        if (
          close ||
          (previousReason !== null &&
            result.outcome === 'skipped' &&
            result.reason === previousReason)
        )
          return closeResult(result.operationNumber, 'cancelled', 'cancelled');
        return result;
      }
      if (!close) return result;
      if (stopReason !== null)
        return closeResult(result.operationNumber, 'skipped', stopReason);
      return unknownResult(result.operationNumber, 'interrupted');
    });
  }

  /** A stop that became a cancel request turns the skipped close outcomes into cancelled ones. */
  private convertToCancel(ctx: RunContext): void {
    ctx.cancelRequested = true;
    for (const item of ctx.items) {
      if (item.result.outcome !== 'skipped') continue;
      if (item.result.reason !== (ctx.stopReason ?? ctx.failureCode)) continue;
      item.result = closeResult(
        item.operation.operationNumber,
        'cancelled',
        'cancelled',
      );
    }
  }

  /**
   * Write jobs design section 5.7: read back the unknown update and status items. An update item
   * verified by the read gets succeeded or failed/value-differs. A 404 settles failed/not-found and
   * publishes a removal. A command item is never read back (section 6.3).
   */
  private async readBack(
    ctx: RunContext,
    signal: AbortSignal,
    wait: boolean,
  ): Promise<void> {
    // A command item is never read back (section 6.3).
    if (ctx.items.every((item) => item.itemKind === 'device-command')) return;
    // Only this attempt's verification targets: recovered `sending` items and items that this
    // attempt settled unknown. A terminal result from an earlier version stays (R4).
    const targets = ctx.items.filter(
      (item) =>
        item.verify && !item.readBack && item.result.outcome === 'unknown',
    );
    if (targets.length === 0) return;
    if (wait) {
      const stamps = targets
        .map((item) => item.answeredAt?.getTime())
        .filter((stamp): stamp is number => typeof stamp === 'number');
      if (stamps.length > 0) {
        // Wait 30 s after the last request of the attempt ended, then read.
        const after = Math.max(...stamps) + READ_BACK_WAIT_MS;
        let reading = await this.clock();
        for (
          let rounds = 0;
          reading.getTime() < after && rounds < 60;
          rounds += 1
        ) {
          if (!(await this.sleep(after - reading.getTime(), signal))) return;
          reading = await this.clock();
        }
      }
    }
    for (let start = 0; start < targets.length; start += READ_BACK_CHUNK) {
      if (signal.aborted) return;
      const chunk = targets.slice(start, start + READ_BACK_CHUNK);
      const checkedAt = await this.clock();
      let states: DeviceState[];
      try {
        // One device is read once per chunk, also when it holds a field item and a status item.
        states = await this.reader.deviceStates(
          ctx.credential,
          ctx.customer,
          [...new Set(chunk.map((item) => item.operation.entityId))],
          signal,
          {
            batchSize: ctx.settings.googleBatchLimit,
            quotaTimeLimitMs: ctx.settings.quotaTimeLimitSeconds * 1000,
            maxDelayMs: ctx.settings.quotaMaxWaitSeconds * 1000,
          },
        );
      } catch (error) {
        // A read-back that cannot run settles its verification targets unknown with
        // `verification-failed` (section 5.7, R8).
        if (callFailure(error) === null) throw error;
        for (const item of chunk) {
          item.readBack = true;
          this.failVerification(item);
        }
        if (signal.aborted) return;
        continue;
      }
      const byId = new Map(states.map((state) => [state.deviceId, state]));
      for (const item of chunk) {
        item.readBack = true;
        const state = byId.get(item.operation.entityId);
        if (state === undefined || state.status === 'failed') {
          // A missing or failed answer is not an observation of the device (section 5.7).
          this.failVerification(item);
          continue;
        }
        if (state.status === 'missing') {
          item.result = notFoundResult(item.result, checkedAt);
          ctx.entities.push({
            operationNumber: item.operation.operationNumber,
            deviceId: item.operation.entityId,
            source: 'read-back',
            observedAt: checkedAt.toISOString(),
            removed: true,
          });
          continue;
        }
        this.applyReadBack(ctx, item, state.device, checkedAt);
      }
    }
  }

  /**
   * Section 5.7: any non-404 read-back failure leaves the operation `unknown` with
   * `verification-failed`. The retry evidence of the write stays on the item (R8).
   */
  private failVerification(item: RunItem): void {
    item.result = verificationFailedResult(item.result);
  }

  /** One read-back answer that found the device: compare the observation with the request. */
  private applyReadBack(
    ctx: RunContext,
    item: RunItem,
    device: DeviceObservation,
    stamp: Date,
  ): void {
    // An import item settles by the rule of its own type and its own status action, so a field
    // item compares its fields and a status item compares its requested status (IMP-2 section 5).
    const settlement = settleReadBack(
      item.itemKind === 'device-status' ? 'device-status' : 'device-update',
      item.operation.statusAction ?? ctx.action,
      item.operation,
      device,
      stamp,
    );
    item.result = {
      ...item.result,
      outcome: settlement.outcome,
      reason: settlement.reason,
      observedAt: settlement.observedAt,
      verifiedBy: settlement.verifiedBy,
      fields: settlement.fields,
    };
    ctx.entities.push({
      operationNumber: item.operation.operationNumber,
      deviceId: item.operation.entityId,
      source: 'read-back',
      observedAt: settlement.observedAt,
      values: settlement.values,
    });
  }

  /**
   * Section 6.3: one result version in one transaction. The stage shares the publish transaction,
   * so a rejected publish leaves no file, and a committed publish names a file that exists. A
   * deadlock runs the transaction again, up to 3 times.
   */
  private async publishVersion(
    ctx: RunContext,
    version: number,
    sending: readonly string[],
    final: boolean,
    nextPollAt: string | null,
  ): Promise<PublishOutcome> {
    if (final) return this.publishFinal(ctx, version, nextPollAt);
    const file: JobBatchResultFile = {
      schemaVersion: 1,
      jobId: ctx.jobId,
      batch: ctx.batch,
      attemptId: ctx.attempt,
      version,
      sending: [...sending],
      items: ctx.items.map((item) => item.result),
    };
    const text = `${JSON.stringify(jobBatchResultFileSchema.parse(file))}\n`;
    if (Buffer.byteLength(text, 'utf8') > JOB_BATCH_RESULT_MAX_BYTES) {
      ctx.publishFailure = true;
      throw new DeviceSyncError('store-unavailable');
    }
    const counts = countsOf(ctx.items);
    for (let attemptNumber = 1; ; attemptNumber += 1) {
      let staged: DeviceArtifactDescriptor | null = null;
      try {
        const answer = await this.database.transaction(async (client) => {
          staged = await this.store.stageStreamWithin(
            client,
            { schemaVersion: 1, maxBytes: JOB_BATCH_RESULT_MAX_BYTES },
            streamOf(text),
          );
          const rows = (
            await client.query(
              'SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result',
              [
                ctx.customer,
                ctx.jobId,
                ctx.batch,
                ctx.attempt,
                version,
                (staged as DeviceArtifactDescriptor).artifactId,
                JSON.stringify(counts),
                final,
                nextPollAt,
                JSON.stringify(ctx.entities),
              ],
            )
          ).rows;
          const parsed = publishAnswerSchema.parse(rows[0]?.['result']);
          if (parsed.outcome === 'rejected')
            throw new PublishRejected(parsed.reason ?? 'superseded');
          return parsed;
        });
        const publication = publicationOf(answer.publication);
        // Section 3.6: the element of a committed publication is applied after the commit.
        await this.publishChange(ctx.customer, publication);
        return {
          outcome: 'published',
          version: answer.version ?? version,
          published: answer.published ?? [],
          removed: answer.removed ?? [],
          publication,
          batchStatus: answer.batchStatus ?? null,
          cancelRequested: answer.cancelRequested === true,
          stopReason:
            typeof answer.stopReason === 'string' ? answer.stopReason : null,
        };
      } catch (error) {
        const discarded = staged as unknown as DeviceArtifactDescriptor | null;
        if (discarded !== null) {
          try {
            await this.store.discardStaged({
              artifactId: discarded.artifactId,
              attemptId: discarded.attemptId,
            });
          } catch {
            /* The purge removes an orphaned stage. */
          }
        }
        if (error instanceof PublishRejected)
          return { outcome: 'rejected', reason: error.reason };
        const code =
          error !== null && typeof error === 'object'
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === '40P01' && attemptNumber < 3) continue;
        ctx.publishFailure = true;
        throw error instanceof DeviceSyncError
          ? error
          : new DeviceSyncError('store-unavailable');
      }
    }
  }

  /**
   * Section 6.3: the final version. R5: the publication transaction takes the job and batch locks
   * and reads the cancel request and the stop before it stages the file or writes the counters. A
   * cancellation that commits before that read closes the unsent items as cancelled. A
   * cancellation that commits after it waits for this transaction, so the file, the counters, and
   * the publication answer always report one disposition.
   */
  private async publishFinal(
    ctx: RunContext,
    version: number,
    nextPollAt: string | null,
  ): Promise<PublishOutcome> {
    const base = ctx.items.map((item) => item.result);
    const previousReason = ctx.stopReason ?? ctx.failureCode;
    const pending = new Set(
      base
        .filter((result) => result.outcome === 'pending')
        .map((result) => result.operationNumber),
    );
    for (let attemptNumber = 1; ; attemptNumber += 1) {
      let staged: DeviceArtifactDescriptor | null = null;
      try {
        const answer = await this.database.transaction(async (client) => {
          const disposition = await this.closeDisposition(client, ctx);
          if (disposition === null) throw new PublishRejected('superseded');
          const cancelRequested =
            ctx.cancelRequested || disposition.cancelRequested;
          const stopReason = disposition.stopReason ?? ctx.stopReason;
          const results = this.finalResults(
            base,
            pending,
            cancelRequested,
            stopReason,
            previousReason,
          );
          const file: JobBatchResultFile = {
            schemaVersion: 1,
            jobId: ctx.jobId,
            batch: ctx.batch,
            attemptId: ctx.attempt,
            version,
            sending: [],
            items: results,
          };
          const text = `${JSON.stringify(jobBatchResultFileSchema.parse(file))}\n`;
          if (Buffer.byteLength(text, 'utf8') > JOB_BATCH_RESULT_MAX_BYTES) {
            ctx.publishFailure = true;
            throw new DeviceSyncError('store-unavailable');
          }
          staged = await this.store.stageStreamWithin(
            client,
            { schemaVersion: 1, maxBytes: JOB_BATCH_RESULT_MAX_BYTES },
            streamOf(text),
          );
          const rows = (
            await client.query(
              'SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result',
              [
                ctx.customer,
                ctx.jobId,
                ctx.batch,
                ctx.attempt,
                version,
                (staged as DeviceArtifactDescriptor).artifactId,
                JSON.stringify(countsOfResults(results)),
                true,
                nextPollAt,
                JSON.stringify(ctx.entities),
              ],
            )
          ).rows;
          const parsed = publishAnswerSchema.parse(rows[0]?.['result']);
          if (parsed.outcome === 'rejected')
            throw new PublishRejected(parsed.reason ?? 'superseded');
          return { parsed, results, cancelRequested, stopReason };
        });
        ctx.items.forEach((item, index) => {
          item.result = answer.results[index];
        });
        ctx.cancelRequested = answer.cancelRequested;
        if (answer.cancelRequested) ctx.failureCode = null;
        ctx.stopReason = answer.stopReason;
        const publication = publicationOf(answer.parsed.publication);
        // Section 3.6: the element of a committed publication is applied after the commit.
        await this.publishChange(ctx.customer, publication);
        return {
          outcome: 'published',
          version: answer.parsed.version ?? version,
          published: answer.parsed.published ?? [],
          removed: answer.parsed.removed ?? [],
          publication,
          batchStatus: answer.parsed.batchStatus ?? null,
          cancelRequested: answer.parsed.cancelRequested === true,
          stopReason:
            typeof answer.parsed.stopReason === 'string'
              ? answer.parsed.stopReason
              : null,
        };
      } catch (error) {
        const discarded = staged as unknown as DeviceArtifactDescriptor | null;
        if (discarded !== null) {
          try {
            await this.store.discardStaged({
              artifactId: discarded.artifactId,
              attemptId: discarded.attemptId,
            });
          } catch {
            /* The purge removes an orphaned stage. */
          }
        }
        if (error instanceof PublishRejected)
          return { outcome: 'rejected', reason: error.reason };
        const code =
          error !== null && typeof error === 'object'
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === '40P01' && attemptNumber < 3) continue;
        ctx.publishFailure = true;
        throw error instanceof DeviceSyncError
          ? error
          : new DeviceSyncError('store-unavailable');
      }
    }
  }

  /**
   * R5: read the live disposition of the final version under the job and batch row locks. The
   * renewal takes both rows in the publish lock order, so a cancellation that commits while this
   * waits is the one read. A fenced attempt answers null, and the publication rejects.
   */
  private async closeDisposition(
    client: JobBatchQueryClient,
    ctx: RunContext,
  ): Promise<{ cancelRequested: boolean; stopReason: string | null } | null> {
    const rows = (
      await client.query(
        'SELECT cc.renew_job_batch_lease($1,$2,$3,$4) AS result',
        [ctx.customer, ctx.jobId, ctx.batch, ctx.attempt],
      )
    ).rows;
    const answer = renewAnswerSchema.parse(rows[0]?.['result']);
    if (answer.outcome !== 'renewed') return null;
    return {
      cancelRequested: answer.cancelRequested === true,
      stopReason:
        typeof answer.stopReason === 'string' && answer.stopReason !== ''
          ? answer.stopReason
          : null,
    };
  }

  /**
   * Handle one publication element after its commit (write jobs design section 3.6). A
   * progress-only row stays for the relay. A Redis failure keeps the row for the relay too.
   */
  private async publishChange(
    customer: string,
    element: PublicationElement | null,
  ): Promise<void> {
    await publishPublication(
      this.cache,
      (publicationIds) =>
        this.call('SELECT cc.complete_job_publications($1,$2) AS result', [
          customer,
          JSON.stringify(publicationIds),
        ]),
      customer,
      element,
    );
  }

  /** A clock read. It reads no table, and the worker holds no lock between calls. */
  private async clock(): Promise<Date> {
    const value = await this.call('SELECT clock_timestamp() AS result', []);
    const stamp = new Date(
      value instanceof Date || typeof value === 'string' ? value : Number.NaN,
    );
    if (Number.isNaN(stamp.getTime()))
      throw new DeviceSyncError('store-unavailable');
    return stamp;
  }

  /** One lease renewal. Its answer carries the cancel request and the stop (section 6.2). */
  private async renew(
    ctx: RunContext,
  ): Promise<z.infer<typeof renewAnswerSchema>> {
    return renewAnswerSchema.parse(
      await this.call(
        'SELECT cc.renew_job_batch_lease($1,$2,$3,$4) AS result',
        [ctx.customer, ctx.jobId, ctx.batch, ctx.attempt],
      ),
    );
  }

  /** The 30 s renewal loop. A cancel request or a stop aborts the call. */
  private async periodicRenewal(
    ctx: RunContext,
    watchdog: Watchdog,
    stop: AbortController,
  ): Promise<void> {
    if (
      ctx.fenced ||
      ctx.publishFailure ||
      ctx.graceful ||
      ctx.watchdogFired ||
      stop.signal.aborted
    )
      return;
    try {
      const answer = await this.renew(ctx);
      if (answer.outcome !== 'renewed') {
        ctx.fenced = true;
        stop.abort();
        return;
      }
      watchdog.arm(WATCHDOG_MS);
      if (answer.cancelRequested === true) {
        ctx.cancelRequested = true;
        stop.abort();
      }
      if (typeof answer.stopReason === 'string' && answer.stopReason !== '') {
        ctx.stopReason = answer.stopReason;
        // Section 5.7: the job failure that this attempt reported stops new work. It does not
        // end the read-back of the unknown items of the batch, which runs before the final
        // version (6.3 line 339). An abort here would end the 30-second read-back wait before
        // any device is read, because both waits are 30 seconds. The renewal reads the committed
        // row on its own pool connection, so its answer can arrive before the recording answer
        // reaches this process: wait for the pending report and compare the accepted failure.
        if (answer.stopReason !== ctx.recordedFailure) {
          if (ctx.recordedFailure === null && ctx.failureRecording !== null) {
            try {
              await ctx.failureRecording;
            } catch {
              // The caller of recordFailure reports that store failure.
            }
          }
          if (answer.stopReason !== ctx.recordedFailure) stop.abort();
        }
      }
    } catch (error) {
      const failure =
        error instanceof DeviceSyncError
          ? error
          : new DeviceSyncError('store-unavailable');
      if (failure.code === 'attempt-fenced') ctx.fenced = true;
      else ctx.renewalError ??= failure;
      stop.abort();
    }
  }

  /** Section 7.2 of the write jobs design: report the job failure before the final version. */
  private async recordFailure(ctx: RunContext): Promise<void> {
    const failureCode = ctx.failureCode;
    if (failureCode === null) return;
    // One report per attempt. The database keeps the first failure, so a second caller waits
    // for the report that is already in flight.
    if (ctx.failureRecording !== null) {
      await ctx.failureRecording;
      return;
    }
    const recording = this.reportFailure(ctx, failureCode);
    // The field is set before the first await, so a renewal that observes the committed row can
    // find the report that is still on its way.
    ctx.failureRecording = recording;
    try {
      await recording;
    } finally {
      ctx.failureRecording = null;
    }
  }

  /** One failure report. Its answer carries the first failure that the database accepted. */
  private async reportFailure(
    ctx: RunContext,
    failureCode: string,
  ): Promise<void> {
    const answer = z
      .object({
        outcome: z.enum(['recorded', 'rejected']),
        reason: z.string().optional(),
        /** The first job failure that the database accepted (034:382-393). */
        failure: z.string().nullish(),
      })
      .passthrough()
      .parse(
        await this.call(
          'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result',
          [
            ctx.customer,
            ctx.jobId,
            ctx.batch,
            ctx.attempt,
            failureCode,
            ctx.scopeFailure,
          ],
        ),
      );
    if (answer.outcome === 'recorded') {
      // R9: the database keeps the first failure. The attempt answers and closes its unsent items
      // with that accepted failure, not with its local code.
      ctx.stopReason =
        typeof answer.failure === 'string' ? answer.failure : failureCode;
      ctx.recordedFailure = ctx.stopReason;
      return;
    }
    if (answer.reason === 'cancel-requested') {
      this.convertToCancel(ctx);
      ctx.failureCode = null;
      return;
    }
    // superseded or lease-expired: the attempt cannot settle this batch.
    ctx.fenced = true;
  }

  /**
   * Section 6.4: at 55 minutes, or on a worker stop, publish a version with an empty `sending`
   * list and release the batch. Unsent items stay pending for the next attempt. A publish or a
   * release that reports a cancel request or a stop leads to the final version of section 6.3.
   */
  private async gracefulStop(ctx: RunContext): Promise<JobBatchAnswer> {
    if (
      ctx.cancelRequested ||
      ctx.stopReason !== null ||
      ctx.failureCode !== null
    ) {
      if (ctx.failureCode !== null && ctx.stopReason === null)
        await this.recordFailure(ctx);
      if (ctx.fenced) return { outcome: 'attempt-fenced' };
      this.settleGraceful(ctx);
      return this.finalPublish(ctx);
    }
    this.settleGraceful(ctx);
    const published = await this.publishVersion(
      ctx,
      ctx.version + 1,
      [],
      false,
      null,
    );
    if (published.outcome === 'rejected') return { outcome: 'attempt-fenced' };
    ctx.version = published.version;
    if (published.cancelRequested || published.stopReason !== null) {
      // R5: the final version applies the disposition that this publication observed.
      if (published.cancelRequested) this.convertToCancel(ctx);
      if (published.stopReason !== null) ctx.stopReason = published.stopReason;
      return this.finalPublish(ctx);
    }
    return this.release(ctx);
  }

  /** Section 6.4: the release that returns the batch to pending. */
  private async release(ctx: RunContext): Promise<JobBatchAnswer> {
    const answer = releaseAnswerSchema.parse(
      await this.call('SELECT cc.release_job_batch($1,$2,$3,$4) AS result', [
        ctx.customer,
        ctx.jobId,
        ctx.batch,
        ctx.attempt,
      ]),
    );
    if (answer.outcome === 'released')
      return { outcome: 'released', versions: ctx.version };
    const reason = answer.reason ?? 'superseded';
    if (reason === 'cancel-requested') {
      // R5: the pending items close `cancelled`; a resolved or issued outcome stays.
      this.convertToCancel(ctx);
      ctx.failureCode = null;
      return this.finalPublish(ctx);
    }
    if (reason === 'stopped') {
      // The release does not answer the stop. A renewal reads it while the lease is live.
      const renewed = await this.renew(ctx);
      if (
        renewed.outcome === 'renewed' &&
        typeof renewed.stopReason === 'string'
      )
        ctx.stopReason = renewed.stopReason;
      this.settleGraceful(ctx);
      return this.finalPublish(ctx);
    }
    return { outcome: 'attempt-fenced' };
  }

  /** Section 6.3: the final version, with an empty `sending` list and the poll schedule. */
  private async finalPublish(ctx: RunContext): Promise<JobBatchAnswer> {
    // R10: the poll schedule of a command that this attempt issued starts at the final
    // settlement. An item that an earlier version issued keeps its schedule.
    if (ctx.items.some((item) => item.result.outcome === 'issued')) {
      const settlement = await this.clock();
      for (const item of ctx.items) {
        if (item.result.outcome !== 'issued') continue;
        if (item.result.pollAfter != null) continue;
        item.result = {
          ...item.result,
          pollAfter: new Date(
            settlement.getTime() + POLL_AFTER_MS,
          ).toISOString(),
        };
      }
    }
    const issued = ctx.items.filter(
      (item) => item.result.outcome === 'issued',
    ).length;
    const nextPollAt =
      issued === 0
        ? null
        : (nextPollOf(ctx.items) ??
          new Date(this.now() + POLL_AFTER_MS).toISOString());
    const published = await this.publishVersion(
      ctx,
      ctx.version + 1,
      [],
      true,
      nextPollAt,
    );
    if (published.outcome === 'rejected') return { outcome: 'attempt-fenced' };
    ctx.version = published.version;
    return {
      outcome:
        published.batchStatus === 'awaiting-devices'
          ? 'awaiting-devices'
          : 'settled',
      failure: ctx.cancelRequested ? null : (ctx.stopReason ?? ctx.failureCode),
      versions: ctx.version,
    };
  }

  /** Run one `cc.*` function. Every failure is a store failure for the route. */
  private async call(sql: string, values: unknown[]): Promise<unknown> {
    try {
      return (await this.database.query(sql, values)).rows[0]?.['result'];
    } catch (error) {
      throw error instanceof DeviceSyncError
        ? error
        : new DeviceSyncError('store-unavailable');
    }
  }
}

/** The answer of one version publish. */
type PublishOutcome =
  | {
      outcome: 'published';
      version: number;
      published: string[];
      removed: string[];
      publication: PublicationElement | null;
      batchStatus: string | null;
      cancelRequested: boolean;
      stopReason: string | null;
    }
  | { outcome: 'rejected'; reason: string };

/** One JSON document as a one-chunk stream. */
async function* streamOf(text: string): AsyncIterable<Buffer> {
  yield Buffer.from(text, 'utf8');
}
