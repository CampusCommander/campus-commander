import {
  DEVICE_UPDATE_FIELD_ORDER,
  JOB_BATCH_FILE_LIMITS,
  jobBatchInputFileSchema,
  jobBatchResultFileSchema,
  type JobBatchInputFile,
  type JobBatchOutcome,
  type JobBatchResultFile,
  type JobBatchResultItem,
} from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';
import { JOB_PLAN_INPUT_MAX_BYTES } from './job-planner';

/**
 * The job batch dispatcher of the fan-out addendum sections 4.2, 4.3, and 6.5. One pass reserves
 * free batch slots and starts one Kestra execution per reserved batch. The recovery ends or
 * returns the timed batches. The closing write publishes the final version of a batch that holds
 * a version and lost its runner.
 *
 * Card B5 owns the batch runner, the worker route `/dispatch/job-batch`, and the EntityCache.
 */

export interface JobBatchQueryResult {
  rows: Record<string, unknown>[];
}
export interface JobBatchQueryClient {
  query(text: string, values?: unknown[]): Promise<JobBatchQueryResult>;
}
export interface JobBatchDatabase {
  connection: JobBatchQueryClient;
}
/** One file that the storage service staged inside the caller's transaction. */
export interface JobBatchStagedArtifact {
  artifactId: string;
  attemptId: string;
  sizeBytes: number;
  sha256: string;
}
export interface JobBatchStorage {
  openRead(artifactId: string): Promise<AsyncIterable<Buffer>>;
  storeJsonStreamWithin(
    client: JobBatchQueryClient,
    source: AsyncIterable<Buffer>,
    maxBytes: number,
  ): Promise<JobBatchStagedArtifact>;
  discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
}
export type JobBatchTransaction = <T>(
  run: (client: JobBatchQueryClient) => Promise<T>,
) => Promise<T>;

/** The seven inputs of the `job_batch` flow (addendum section 5). */
export interface JobBatchStart {
  customerId: string;
  jobId: string;
  kind: string;
  /** The batch number, from 0. */
  batch: number;
  /** The attempt that the dispatcher reserved. */
  attemptId: string;
  inputArtifactId: string;
  correlationId: string;
}
export interface JobBatchOrchestration {
  startJobBatch(input: JobBatchStart): Promise<string>;
}

/** One batch that `cc.reserve_job_batches` reserved (addendum section 4.2). */
export interface ReservedJobBatch {
  customerId: string;
  jobId: string;
  displayId: string;
  kind: string;
  batch: number;
  attemptId: string;
  attemptCount: number;
  inputArtifactId: string;
  correlationId: string;
}

/** One batch of the closing write list (addendum section 4.3). */
export interface ClosingJobBatch {
  customerId: string;
  jobId: string;
  displayId: string;
  kind: string;
  batch: number;
  itemCount: number;
  closeReason: string;
  inputArtifactId: string;
  resultArtifactId: string;
  resultVersion: number;
}

export interface JobBatchDispatcherOptions {
  database: JobBatchDatabase;
  transaction: JobBatchTransaction;
  storage: JobBatchStorage;
  orchestration: JobBatchOrchestration;
  /** The installer batch concurrency (addendum section 12.1). A development unit holds none. */
  installerBatchConcurrency?: number | null;
}

/** The set of outcomes that no later version changes (addendum sections 6.3 and 6.5 step 1). */
const terminalOutcomes: ReadonlySet<JobBatchOutcome> = new Set<JobBatchOutcome>(
  ['succeeded', 'failed', 'unknown', 'skipped', 'cancelled', 'expired'],
);

/** The largest UTF-8 encoding of one UTF-16 unit in a JSON string, as the planner documents. */
const JSON_UNIT_MAX_BYTES = 6;
/** The quotes of one encoded JSON string. */
const JSON_STRING_QUOTES_BYTES = 2;
const encodedStringMaxBytes = (units: number): number =>
  units * JSON_UNIT_MAX_BYTES + JSON_STRING_QUOTES_BYTES;
/** The largest decimal encoding of one PostgreSQL integer column. */
const INTEGER_MAX_DIGITS = 10;
/** A timestamp with an offset holds at most 35 characters; 40 bounds every encoding. */
const TIMESTAMP_MAX_UNITS = 40;
const LONGEST_FIELD_UNITS = Math.max(
  ...DEVICE_UPDATE_FIELD_ORDER.map((field) => field.length),
);
const RESULT_FIELD_MAX_BYTES =
  '{"field":'.length +
  encodedStringMaxBytes(LONGEST_FIELD_UNITS) +
  ',"observedValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  '}'.length;
const RESULT_FIELDS_MAX_BYTES =
  ',"fields":['.length +
  DEVICE_UPDATE_FIELD_ORDER.length * RESULT_FIELD_MAX_BYTES +
  (DEVICE_UPDATE_FIELD_ORDER.length - 1) +
  ']'.length;
const RESULT_ITEM_MAX_BYTES =
  '{"operationNumber":'.length +
  INTEGER_MAX_DIGITS +
  ',"outcome":'.length +
  encodedStringMaxBytes('cancelled'.length) +
  ',"reason":'.length +
  encodedStringMaxBytes(1024) +
  ',"googleStatus":'.length +
  3 +
  ',"googleReason":'.length +
  encodedStringMaxBytes(1024) +
  ',"quotaRetries":'.length +
  INTEGER_MAX_DIGITS +
  ',"transientRetries":'.length +
  INTEGER_MAX_DIGITS +
  ',"observedAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"verifiedBy":'.length +
  encodedStringMaxBytes('write-response'.length) +
  RESULT_FIELDS_MAX_BYTES +
  ',"commandId":'.length +
  encodedStringMaxBytes(20) +
  ',"commandState":'.length +
  encodedStringMaxBytes('pending-delivery'.length) +
  ',"commandExpiresAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"commandExecutedAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"pollAfter":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"pollDeadlineAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  '}'.length;
/**
 * The largest batch result version that the file schema permits, in UTF-8 after JSON escaping.
 * The closing write stages below this bound, and a read above it leaves the batch for the next
 * tick.
 */
export const JOB_BATCH_RESULT_MAX_BYTES =
  '{"schemaVersion":1,"jobId":'.length +
  encodedStringMaxBytes(36) +
  ',"batch":'.length +
  INTEGER_MAX_DIGITS +
  ',"attemptId":'.length +
  encodedStringMaxBytes(36) +
  ',"version":'.length +
  INTEGER_MAX_DIGITS +
  ',"sending":['.length +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch *
    (encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.artifactIdUnits) + 1) -
    1) +
  '],"items":['.length +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch * (RESULT_ITEM_MAX_BYTES + 1) - 1) +
  ']}\n'.length;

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

interface ClosingVersion {
  file: JobBatchResultFile;
  counts: JobBatchCounts;
  /** The earliest `pollAfter` of the issued items, or null. */
  nextPollAt: string | null;
}

export class JobBatchDispatcher {
  private readonly database: JobBatchDatabase;
  private readonly transaction: JobBatchTransaction;
  private readonly storage: JobBatchStorage;
  private readonly orchestration: JobBatchOrchestration;
  private readonly installerBatchConcurrency: number | null;

  constructor(options: JobBatchDispatcherOptions) {
    this.database = options.database;
    this.transaction = options.transaction;
    this.storage = options.storage;
    this.orchestration = options.orchestration;
    this.installerBatchConcurrency = options.installerBatchConcurrency ?? null;
  }

  private async result<T>(text: string, values: unknown[] = []): Promise<T> {
    const rows = (await this.database.connection.query(text, values)).rows;
    return rows[0]?.['result'] as T;
  }

  /**
   * The reserved batches of one pass. The call passes the installer value of the environment.
   * A unit that holds none passes null, so the SQL uses a saved revision or 4 (migration 031).
   */
  async reserve(customerId: string): Promise<ReservedJobBatch[]> {
    const reserved = await this.result<ReservedJobBatch[] | null>(
      'SELECT cc.reserve_job_batches($1,$2::integer) AS result',
      [customerId, this.installerBatchConcurrency],
    );
    return Array.isArray(reserved) ? reserved : [];
  }

  /**
   * One pass of section 4.2: reserve the free slots, then start one execution per reserved batch
   * and record it. A failed start changes nothing at once, so the start deadline returns the batch
   * to pending (section 4.3).
   */
  async dispatch(customerId: string): Promise<number> {
    const reserved = await this.reserve(customerId);
    let started = 0;
    for (const batch of reserved) {
      try {
        const executionId = await this.orchestration.startJobBatch({
          customerId: batch.customerId,
          jobId: batch.jobId,
          kind: batch.kind,
          batch: Number(batch.batch),
          attemptId: batch.attemptId,
          inputArtifactId: batch.inputArtifactId,
          correlationId: batch.correlationId,
        });
        // A delayed record of a replaced attempt answers false and changes nothing.
        await this.result<boolean>(
          'SELECT cc.record_job_batch_start($1,$2,$3,$4,$5) AS result',
          [
            batch.customerId,
            batch.jobId,
            batch.batch,
            batch.attemptId,
            executionId,
          ],
        );
        started += 1;
      } catch {
        // The batch stays starting. The start deadline of section 4.3 returns it.
      }
    }
    return started;
  }

  /** The timed rows of section 4.3 and the closing write list that they answer. */
  async recover(customerId: string): Promise<ClosingJobBatch[]> {
    const closing = await this.result<ClosingJobBatch[] | null>(
      'SELECT cc.recover_job_batches($1) AS result',
      [customerId],
    );
    return Array.isArray(closing) ? closing : [];
  }

  /**
   * One closing write of section 6.5. It reads the input file and the current result version,
   * stages the final version in one transaction, and settles the batch through
   * `cc.close_job_batch`. A rejection or a failure discards the staged file and leaves the batch
   * for the next tick.
   */
  async close(batch: ClosingJobBatch): Promise<boolean> {
    let staged: JobBatchStagedArtifact | undefined;
    try {
      const input = await this.readArtifact(
        batch.inputArtifactId,
        jobBatchInputFileSchema,
        JOB_PLAN_INPUT_MAX_BYTES,
      );
      const current = await this.readArtifact(
        batch.resultArtifactId,
        jobBatchResultFileSchema,
        JOB_BATCH_RESULT_MAX_BYTES,
      );
      const closing = this.closingVersion(batch, input, current);
      await this.transaction(async (client) => {
        const descriptor = await this.storage.storeJsonStreamWithin(
          client,
          this.document(closing.file),
          JOB_BATCH_RESULT_MAX_BYTES,
        );
        staged = descriptor;
        const answer = (
          await client.query(
            'SELECT cc.close_job_batch($1,$2,$3,$4,$5,$6,$7::timestamptz) AS result',
            [
              batch.customerId,
              batch.jobId,
              batch.batch,
              closing.file.version,
              descriptor.artifactId,
              JSON.stringify(closing.counts),
              closing.nextPollAt,
            ],
          )
        ).rows[0]?.['result'] as { outcome?: unknown } | undefined;
        // A rejection rolls the transaction back, so the artifact row leaves with it.
        if (answer?.outcome !== 'closed')
          throw new Error('The closing write was rejected.');
      });
      return true;
    } catch {
      if (staged !== undefined)
        await this.storage.discardStaged(staged).catch(() => undefined);
      return false;
    }
  }

  /** Read one published artifact and parse it with its schema. */
  private async readArtifact<T>(
    artifactId: string,
    schema: { parse(value: unknown): T },
    maxBytes: number,
  ): Promise<T> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of await this.storage.openRead(artifactId)) {
      const bytes = Buffer.from(chunk);
      chunks.push(bytes);
      size += bytes.length;
      if (size > maxBytes)
        throw new Error('The job batch file exceeds its size limit.');
    }
    return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  }

  /**
   * The final version of section 6.5. A terminal outcome and an issued item stay. An item in
   * `sending` becomes `unknown` with reason `interrupted`. Every other item takes the close
   * outcome. The sending list holds one request ID, and the runner names that ID after the
   * operation number in decimal form, so the two lists join on the operation number.
   */
  private closingVersion(
    batch: ClosingJobBatch,
    input: JobBatchInputFile,
    current: JobBatchResultFile,
  ): ClosingVersion {
    if (input.jobId !== batch.jobId || input.batch !== batch.batch)
      throw new Error('The batch input file does not match the batch.');
    if (
      current.jobId !== batch.jobId ||
      current.batch !== batch.batch ||
      current.version !== Number(batch.resultVersion)
    )
      throw new Error('The batch result version does not match the batch.');
    const known = new Map(
      current.items.map((item) => [item.operationNumber, item]),
    );
    const sending = new Set(current.sending);
    const closeOutcome: JobBatchOutcome =
      batch.closeReason === 'cancelled' ? 'cancelled' : 'skipped';
    const items = input.items.map((entry): JobBatchResultItem => {
      const item = known.get(entry.operationNumber);
      if (item !== undefined && terminalOutcomes.has(item.outcome)) return item;
      if (item !== undefined && item.outcome === 'issued') return item;
      if (sending.has(String(entry.operationNumber)))
        return this.unresolved(entry.operationNumber, 'unknown', 'interrupted');
      return this.unresolved(
        entry.operationNumber,
        closeOutcome,
        batch.closeReason,
      );
    });
    const counts = this.counts(items);
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    if (
      items.length !== Number(batch.itemCount) ||
      total !== Number(batch.itemCount)
    )
      throw new Error('The closing write does not cover every item.');
    const issued = items.filter((item) => item.outcome === 'issued');
    let nextPollAt: string | null = null;
    if (issued.length > 0) {
      const schedules = issued.map((item) => item.pollAfter);
      if (schedules.some((value) => typeof value !== 'string'))
        throw new Error('An issued item holds no poll schedule.');
      nextPollAt = (schedules as string[]).reduce((earliest, value) =>
        Date.parse(value) < Date.parse(earliest) ? value : earliest,
      );
    }
    return {
      file: {
        schemaVersion: 1,
        jobId: batch.jobId,
        batch: Number(batch.batch),
        // The closing write has no runner attempt, so it names a fresh identity.
        attemptId: randomUUID(),
        version: Number(batch.resultVersion) + 1,
        sending: [],
        items,
      },
      counts,
      nextPollAt,
    };
  }

  private unresolved(
    operationNumber: number,
    outcome: JobBatchOutcome,
    reason: string,
  ): JobBatchResultItem {
    return {
      operationNumber,
      outcome,
      reason,
      quotaRetries: 0,
      transientRetries: 0,
      fields: [],
    };
  }

  private counts(items: readonly JobBatchResultItem[]): JobBatchCounts {
    const counts: JobBatchCounts = {
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      expired: 0,
      issued: 0,
    };
    for (const item of items) {
      if (item.outcome === 'pending')
        throw new Error('The closing write left an item pending.');
      counts[item.outcome] += 1;
    }
    return counts;
  }

  /** One JSON document as the bytes that the artifact store writes. */
  private async *document(document: unknown): AsyncIterable<Buffer> {
    yield Buffer.from(`${JSON.stringify(document)}\n`);
  }
}
