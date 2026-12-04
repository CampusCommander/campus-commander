import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_BATCH_RESULT_MAX_BYTES,
  googleCustomerIdSchema,
  jobBatchInputFileSchema,
  jobBatchResultFileSchema,
  type JobBatchInputFile,
  type JobBatchInputItem,
  type JobBatchResultFile,
  type JobBatchResultItem,
} from '@campus/application-contracts';
import {
  BatchServiceError,
  GoogleConnectionError,
  type BatchFailure,
  type CredentialCipher,
  type DelegatedCredential,
  type DeviceState,
} from '@campus/google-connection';
import { DeviceSyncError } from './device-sync';
import type { EntityCache } from './entity-cache';
import type {
  DeviceArtifactDescriptor,
  DeviceArtifactStore,
} from './device-export-store';
import type {
  JobBatchDatabase,
  JobBatchEntityElement,
  JobBatchSettings,
} from './job-batch-runner';
import {
  notFoundResult,
  settleReadBack,
  verificationFailedResult,
  type ReadBackKind,
} from './job-batch-readback';
import { publicationOf, publishPublication } from './job-batch-publication';

/**
 * The batch reconcile of the fan-out addendum section 10.4 (card B6c). One request reads the
 * verify lease that the API claimed, reads the batch input file and the current result version,
 * reads the named item or every `unknown` update and status item back through `deviceStates`,
 * settles each answer by write jobs design section 5.7, and publishes one new result version
 * through `cc.publish_job_batch_reconcile`.
 *
 * The run never writes to Google. A lapsed or replaced verify attempt publishes nothing. A quota
 * answer retries inside GoogleBatchRequest until the quota time limit (rules J6 and J13), and the
 * verify lease renews every 30 seconds while the call waits.
 */

/** The seven keys of the batch reconcile body. The flow sends the operation as text. */
export const jobBatchReconcileRequestSchema = z.strictObject({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  customerId: googleCustomerIdSchema,
  jobId: z.uuid(),
  batch: z.number().int().min(0),
  /** A whole operation number, or `all`. Kestra sends the input as text. */
  operationNumber: z.union([
    z.literal('all'),
    z.number().int().min(1),
    z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().min(1)),
  ]),
  /** The verify attempt that the API claim set. */
  verifyAttempt: z.uuid(),
  correlationId: z.uuid(),
});
export type JobBatchReconcileRequest = z.infer<
  typeof jobBatchReconcileRequestSchema
>;

/** The outcome of one reconcile request. Every outcome answers 200. */
export interface JobBatchReconcileAnswer {
  outcome:
    | 'superseded'
    | 'version-changed'
    | 'nothing-to-do'
    | 'attempt-fenced'
    | 'settled';
  /** The items whose GET this run sent. */
  verified?: number;
  /** The items that reached a terminal outcome in this run. */
  settled?: number;
}

/** The read-back call of one reconcile. `GoogleDeviceReader` satisfies it. */
export interface JobBatchReconcileReader {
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
export interface JobBatchReconcileTimers {
  setInterval(handler: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface JobBatchReconcileOptions {
  timers?: JobBatchReconcileTimers;
  log?: (line: string) => void;
}

/** The verify lease renews every 30 seconds (section 10.4; write jobs design section 5.4). */
const RENEW_MS = 30_000;
/** One GET round holds at most 250 parts (section 5.7). */
const READ_BACK_LIMIT = 250;

const runReadSchema = z
  .object({
    outcome: z.enum(['ready', 'superseded']),
    kind: z.string().optional(),
    action: z.string().nullish(),
    generation: z.number().int().positive().optional(),
    credentialId: z.string().optional(),
    envelope: z.unknown().optional(),
    /** False when the connection, the generation, or the envelope refused the read. */
    hasCredential: z.boolean().optional(),
    delegatedSubject: z.string().nullish(),
    inputArtifactId: z.string().nullish(),
    resultArtifactId: z.string().nullish(),
    resultVersion: z.number().int().min(0).optional(),
    /** The verify lease deadline. */
    verifyLeaseExpiresAt: z.string().nullish(),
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

const renewAnswerSchema = z
  .object({
    outcome: z.enum(['renewed', 'fenced']),
    leaseExpiresAt: z.string().nullish(),
  })
  .passthrough();

const publishAnswerSchema = z
  .object({
    outcome: z.enum(['published', 'rejected']),
    reason: z.string().optional(),
    version: z.number().int().optional(),
    batchStatus: z.string().optional(),
    published: z.array(z.string()).optional(),
    removed: z.array(z.string()).optional(),
    publication: z.unknown().nullish(),
  })
  .passthrough();

/** The settings of an install that holds no revision (section 2.4). */
const defaultSettings: JobBatchSettings = {
  batchConcurrency: 4,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
};

const realTimers: JobBatchReconcileTimers = {
  setInterval: (handler, milliseconds) => setInterval(handler, milliseconds),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

/** One run item: its current result and the input item that names its entity. */
interface ReconcileItem {
  result: JobBatchResultItem;
  operation: JobBatchInputItem;
}

/** A publish that the store rejected. It changes nothing. */
class PublishRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The job batch reconcile publish was rejected: ${reason}`);
    this.name = 'PublishRejected';
    this.reason = reason;
  }
}

/** The seven counters of one version (addendum section 2.2). */
function countsOfResults(results: readonly JobBatchResultItem[]) {
  const counts = {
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

/** True when the error is a Google answer of the batch service, never a store failure. */
function isGoogleCondition(error: unknown): boolean {
  return (
    error instanceof GoogleConnectionError || error instanceof BatchServiceError
  );
}

/** The settled outcome of one failed part, for the run answer. */
function failedPart(): BatchFailure {
  return {
    kind: 'invalid-response',
    status: 0,
    reason: 'missing-part',
    attempts: { quota: 0, transient: 0 },
    body: null,
  };
}

/**
 * One batch reconcile. Every database call is its own statement, and the publish is one
 * transaction.
 */
export class JobBatchReconcile {
  private readonly database: JobBatchDatabase;
  private readonly cipher: Pick<CredentialCipher, 'open'>;
  private readonly store: DeviceArtifactStore;
  private readonly cache: EntityCache;
  private readonly reader: JobBatchReconcileReader;
  private readonly timers: JobBatchReconcileTimers;

  constructor(
    database: JobBatchDatabase,
    cipher: Pick<CredentialCipher, 'open'>,
    store: DeviceArtifactStore,
    cache: EntityCache,
    reader: JobBatchReconcileReader,
    options: JobBatchReconcileOptions = {},
  ) {
    this.database = database;
    this.cipher = cipher;
    this.store = store;
    this.cache = cache;
    this.reader = reader;
    this.timers = options.timers ?? realTimers;
  }

  /** Reconcile one item or every `unknown` item of one settled batch. */
  async run(
    body: JobBatchReconcileRequest,
    signal: AbortSignal,
  ): Promise<JobBatchReconcileAnswer> {
    const request = jobBatchReconcileRequestSchema.parse(body);
    const ready = await this.readRun(request);
    if (ready.outcome !== 'ready') return { outcome: 'superseded' };
    // A command batch never reconciles (command design section 4 step 11). An import batch holds
    // field items and status items, and each settles by the rule of its own type (IMP-2 section 6).
    if (
      ready.kind !== 'device-update' &&
      ready.kind !== 'device-status' &&
      ready.kind !== 'device-import-apply'
    )
      return { outcome: 'superseded' };
    const version = ready.resultVersion ?? 0;
    if (version < 1) return { outcome: 'superseded' };
    if (
      typeof ready.inputArtifactId !== 'string' ||
      ready.inputArtifactId === '' ||
      typeof ready.resultArtifactId !== 'string' ||
      ready.resultArtifactId === ''
    )
      throw new DeviceSyncError('store-unavailable');
    const input: JobBatchInputFile = await this.readArtifact(
      ready.inputArtifactId,
      jobBatchInputFileSchema,
      JOB_BATCH_INPUT_MAX_BYTES,
    );
    if (input.jobId !== request.jobId || input.batch !== request.batch)
      return { outcome: 'version-changed' };
    const current: JobBatchResultFile = await this.readArtifact(
      ready.resultArtifactId,
      jobBatchResultFileSchema,
      JOB_BATCH_RESULT_MAX_BYTES,
    );
    // A version other than the one that the read answers sends nothing.
    if (
      current.jobId !== request.jobId ||
      current.batch !== request.batch ||
      current.version !== version
    )
      return { outcome: 'version-changed' };
    const items = this.targets(request, input, current);
    if (items.length === 0)
      return { outcome: 'nothing-to-do', verified: 0, settled: 0 };
    const settings = ready.settings ?? defaultSettings;
    const action = ready.action ?? null;
    /** The read-back rule of one item: its own type in an import batch, the batch kind otherwise. */
    const kindOf = (operation: JobBatchInputItem): ReadBackKind =>
      ready.kind === 'device-import-apply'
        ? operation.statusAction === undefined
          ? 'device-update'
          : 'device-status'
        : ready.kind === 'device-status'
          ? 'device-status'
          : 'device-update';
    let credential: DelegatedCredential | null = null;
    try {
      credential = this.openCredential(ready, request.customerId);
    } catch {
      // A credential that cannot open reads nothing. Each target keeps `unknown` with
      // `verification-failed` (write jobs design section 5.7).
      credential = null;
    }
    const entities: JobBatchEntityElement[] = [];
    const fenced = await this.readBack(
      request,
      ready,
      items,
      credential,
      settings,
      action,
      kindOf,
      entities,
      signal,
    );
    if (fenced) return { outcome: 'attempt-fenced' };
    const results = current.items.map((item) => {
      const target = items.find(
        (entry) => entry.result.operationNumber === item.operationNumber,
      );
      return target?.result ?? item;
    });
    const published = await this.publish(
      request,
      version + 1,
      results,
      entities,
    );
    if (published.outcome === 'rejected') {
      return { outcome: 'attempt-fenced' };
    }
    return {
      outcome: 'settled',
      verified: items.length,
      settled: items.filter((item) => item.result.outcome !== 'unknown').length,
    };
  }

  /**
   * The targets of the request: the named item, or each `unknown` item for `all`. A target that
   * is not `unknown` is left out.
   */
  private targets(
    request: JobBatchReconcileRequest,
    input: JobBatchInputFile,
    current: JobBatchResultFile,
  ): ReconcileItem[] {
    const operationOf = (number: number): JobBatchInputItem => {
      const operation = input.items.find(
        (item) => item.operationNumber === number,
      );
      // A version that names no input item is a store condition, not a bad request.
      if (operation === undefined)
        throw new DeviceSyncError('store-unavailable');
      return operation;
    };
    const wanted =
      request.operationNumber === 'all'
        ? current.items
        : current.items.filter(
            (item) => item.operationNumber === request.operationNumber,
          );
    return wanted
      .filter((item) => item.outcome === 'unknown')
      .map((item) => ({
        result: item,
        operation: operationOf(item.operationNumber),
      }));
  }

  /**
   * Read the targets back under the verify lease. The lease renews every 30 seconds while the
   * call waits. A `fenced` renewal aborts the call, and the run publishes nothing.
   */
  private async readBack(
    request: JobBatchReconcileRequest,
    ready: z.infer<typeof runReadSchema>,
    items: ReconcileItem[],
    credential: DelegatedCredential | null,
    settings: JobBatchSettings,
    action: string | null,
    kindOf: (operation: JobBatchInputItem) => ReadBackKind,
    entities: JobBatchEntityElement[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (credential === null) {
      for (const item of items)
        item.result = verificationFailedResult(item.result);
      return false;
    }
    const controller = new AbortController();
    const callSignal = AbortSignal.any([signal, controller.signal]);
    let fenced = false;
    let renewalWork: Promise<void> = Promise.resolve();
    const timer = this.timers.setInterval(() => {
      renewalWork = renewalWork.then(async () => {
        if (fenced || callSignal.aborted) return;
        try {
          const answer = renewAnswerSchema.parse(
            await this.call(
              'SELECT cc.renew_job_batch_verification($1,$2,$3,$4) AS result',
              [
                request.customerId,
                request.jobId,
                request.batch,
                request.verifyAttempt,
              ],
            ),
          );
          if (answer.outcome !== 'renewed') {
            fenced = true;
            controller.abort();
          }
        } catch {
          // A renewal that cannot run leaves the lease unproven, so the run publishes nothing.
          fenced = true;
          controller.abort();
        }
      });
    }, RENEW_MS);
    const limit = Math.min(READ_BACK_LIMIT, settings.googleBatchLimit);
    try {
      for (let start = 0; start < items.length; start += limit) {
        if (fenced || callSignal.aborted) return true;
        const chunk = items.slice(start, start + limit);
        // The stamp is the database clock before the GET (section 5.7).
        const checkedAt = await this.clock();
        let states: DeviceState[];
        try {
          states = await this.reader.deviceStates(
            credential,
            request.customerId,
            // One device is read once per chunk, also when it holds a field item and a status item.
            [...new Set(chunk.map((item) => item.operation.entityId))],
            callSignal,
            {
              batchSize: limit,
              quotaTimeLimitMs: settings.quotaTimeLimitSeconds * 1000,
              maxDelayMs: settings.quotaMaxWaitSeconds * 1000,
            },
          );
        } catch (error) {
          // A renewal fence or a stopped request publishes nothing. Every other failure keeps
          // its targets `unknown` with `verification-failed` (section 5.7).
          if (fenced || callSignal.aborted) return true;
          if (!isGoogleCondition(error)) throw error;
          for (const item of chunk)
            item.result = verificationFailedResult(item.result);
          continue;
        }
        if (fenced || callSignal.aborted) return true;
        const byId = new Map(states.map((state) => [state.deviceId, state]));
        for (const item of chunk) {
          const state = byId.get(item.operation.entityId) ?? {
            deviceId: item.operation.entityId,
            status: 'failed' as const,
            failure: failedPart(),
          };
          if (state.status === 'failed') {
            item.result = verificationFailedResult(item.result);
            continue;
          }
          if (state.status === 'missing') {
            item.result = notFoundResult(item.result, checkedAt);
            entities.push({
              operationNumber: item.operation.operationNumber,
              deviceId: item.operation.entityId,
              source: 'read-back',
              observedAt: checkedAt.toISOString(),
              removed: true,
            });
            continue;
          }
          const settlement = settleReadBack(
            kindOf(item.operation),
            item.operation.statusAction ?? action,
            item.operation,
            state.device,
            checkedAt,
          );
          item.result = {
            ...item.result,
            outcome: settlement.outcome,
            reason: settlement.reason,
            observedAt: settlement.observedAt,
            verifiedBy: settlement.verifiedBy,
            fields: settlement.fields,
          };
          entities.push({
            operationNumber: item.operation.operationNumber,
            deviceId: item.operation.entityId,
            source: 'read-back',
            observedAt: settlement.observedAt,
            values: settlement.values,
          });
        }
      }
    } finally {
      this.timers.clearInterval(timer);
      // Drain the pending renewal before the fence answer. A renewal that answers `fenced` or
      // fails while the final GET finishes still fences the run, so the publish never starts.
      await renewalWork;
    }
    return fenced || callSignal.aborted;
  }

  /**
   * Stage and publish one reconcile version. The stage shares the publish transaction, so a
   * rejected publish leaves no file. A deadlock (`40P01`) runs the transaction again, up to 3
   * times.
   */
  private async publish(
    request: JobBatchReconcileRequest,
    version: number,
    results: readonly JobBatchResultItem[],
    entities: readonly JobBatchEntityElement[],
  ): Promise<
    | { outcome: 'published'; version: number }
    | { outcome: 'rejected'; reason: string }
  > {
    const file: JobBatchResultFile = {
      schemaVersion: 1,
      jobId: request.jobId,
      batch: request.batch,
      attemptId: request.verifyAttempt,
      version,
      sending: [],
      items: [...results],
    };
    const text = `${JSON.stringify(jobBatchResultFileSchema.parse(file))}\n`;
    if (Buffer.byteLength(text, 'utf8') > JOB_BATCH_RESULT_MAX_BYTES)
      throw new DeviceSyncError('store-unavailable');
    const counts = countsOfResults(results);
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
              'SELECT cc.publish_job_batch_reconcile($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) AS result',
              [
                request.customerId,
                request.jobId,
                request.batch,
                request.verifyAttempt,
                version,
                (staged as DeviceArtifactDescriptor).artifactId,
                JSON.stringify(counts),
                JSON.stringify(entities),
              ],
            )
          ).rows;
          const parsed = publishAnswerSchema.parse(rows[0]?.['result']);
          if (parsed.outcome === 'rejected')
            throw new PublishRejected(parsed.reason ?? 'superseded');
          return parsed;
        });
        // Section 2.6 shape: only the top-level publication holds the completed entity IDs and the
        // batch. The nested `job.publication` is the earlier fan-in value, so the run never reads
        // it.
        const publication = publicationOf(answer.publication);
        await publishPublication(
          this.cache,
          (publicationIds) =>
            this.call('SELECT cc.complete_job_publications($1,$2) AS result', [
              request.customerId,
              JSON.stringify(publicationIds),
            ]),
          request.customerId,
          publication,
        );
        return { outcome: 'published', version: answer.version ?? version };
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
        throw error instanceof DeviceSyncError
          ? error
          : new DeviceSyncError('store-unavailable');
      }
    }
  }

  /** The verification read of the live attempt. */
  private async readRun(
    request: JobBatchReconcileRequest,
  ): Promise<z.infer<typeof runReadSchema>> {
    return runReadSchema.parse(
      await this.call(
        'SELECT cc.read_job_batch_verification($1,$2,$3,$4) AS result',
        [
          request.customerId,
          request.jobId,
          request.batch,
          request.verifyAttempt,
        ],
      ),
    );
  }

  /** Open the credential of the live verify attempt, as the runner opens its claim. */
  private openCredential(
    ready: {
      envelope?: unknown;
      credentialId?: string;
      generation?: number;
    },
    customer: string,
  ): DelegatedCredential {
    if (ready.credentialId === undefined || ready.generation === undefined)
      throw new DeviceSyncError('credential-changed');
    return this.cipher.open(ready.envelope, {
      recordId: ready.credentialId,
      customerId: customer,
      generation: ready.generation,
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
      throw new DeviceSyncError('store-unavailable');
    }
  }

  /** A clock read. The worker holds no lock between calls. */
  private async clock(): Promise<Date> {
    const value = await this.call('SELECT clock_timestamp() AS result', []);
    const stamp = new Date(
      value instanceof Date || typeof value === 'string' ? value : Number.NaN,
    );
    if (Number.isNaN(stamp.getTime()))
      throw new DeviceSyncError('store-unavailable');
    return stamp;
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

/** One JSON document as a one-chunk stream. */
async function* streamOf(text: string): AsyncIterable<Buffer> {
  yield Buffer.from(text, 'utf8');
}
