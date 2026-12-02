import {
  JOB_BATCH_RESULT_MAX_BYTES,
  jobBatchInputFileSchema,
  jobBatchResultFileSchema,
  type JobBatchInputFile,
  type JobBatchInputItem,
  type JobBatchOutcome,
  type JobBatchResultFile,
  type JobBatchResultItem,
} from '@campus/application-contracts';
import { performance } from 'node:perf_hooks';
import { JOB_PLAN_INPUT_MAX_BYTES } from './job-planner';
import { operationFieldOrder } from './jobs';

/**
 * The loader of the job detail table (fan-out addendum section 10.2, card B6a). One load runs in
 * one transaction: `cc.begin_job_detail_load` takes the job lock and answers each changed batch,
 * `cc.replace_job_detail_batch` rewrites the rows of each batch, and `cc.finish_job_detail_load`
 * sets the read time. The batch files stay the record, so a failed load rolls back and the rows
 * that an earlier read committed stay.
 *
 * The loader reads a batch only when the batch row moved: a new result version, a new status, or
 * no load row at all.
 */

export interface JobDetailQueryResult {
  rows: Record<string, unknown>[];
}
export interface JobDetailQueryClient {
  query(text: string, values?: unknown[]): Promise<JobDetailQueryResult>;
}
export interface JobDetailDatabase {
  connection: JobDetailQueryClient;
}
/** The artifact store reads of section 2.5. The loader only reads; it stages no file. */
export interface JobDetailStorage {
  /**
   * Read one published artifact on the transaction client of the running load. The load holds
   * that client, so the read borrows no second pool connection and cannot starve the pool.
   */
  openReadWithin(
    client: JobDetailQueryClient,
    artifactId: string,
  ): Promise<AsyncIterable<Buffer>>;
}
export type JobDetailTransaction = <T>(
  run: (client: JobDetailQueryClient) => Promise<T>,
) => Promise<T>;

export interface JobDetailLoaderOptions {
  database: JobDetailDatabase;
  transaction: JobDetailTransaction;
  storage: JobDetailStorage;
}

/** One changed batch, as `cc.begin_job_detail_load` answers it (section 10.2 step 2). */
export interface ChangedJobDetailBatch {
  batch: number;
  firstItem: number;
  itemCount: number;
  status: string;
  resultVersion: number;
  inputArtifactId: string;
  resultArtifactId: string | null;
  closeReason: string | null;
  /** The batch change time in UTC text, with microseconds. */
  changedAt: string;
}

/** The work of one load, with the time of each stage. */
export interface JobDetailLoadResult {
  jobId: string;
  /** The batches whose rows this call rewrote. */
  batches: number;
  /** The item rows this call inserted. */
  rows: number;
  timings: {
    beginMs: number;
    readMs: number;
    writeMs: number;
    finishMs: number;
    totalMs: number;
  };
}

/** One row of `cc.job_detail_items`, as the loader passes it to `replace`. */
export interface JobDetailItemRow {
  operationNumber: number;
  fieldPosition: number;
  entityId: string;
  serialNumber: string;
  orgUnitPath: string;
  field: string | null;
  baselineValue: string | null;
  requestedValue: string | null;
  outcome: JobBatchOutcome;
  reason: string | null;
  googleStatus: number | null;
  googleReason: string | null;
  observedValue: string | null;
  observedAt: string | null;
  updatedAt: string;
  commandId: string | null;
  commandState: string | null;
  commandExpiresAt: string | null;
  verifiedBy: string | null;
  commandExecutedAt: string | null;
}

/** The section 2.5 outcome set. The SQL function refuses any other value. */
const outcomes: ReadonlySet<JobBatchOutcome> = new Set<JobBatchOutcome>([
  'pending',
  'issued',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'expired',
  'cancelled',
]);

/**
 * The batch files that one load reads at a time, ahead of the writes of the same load.
 *
 * The read-ahead keeps a file read behind the write of the batch before it, but every read is
 * another query on the one transaction client, so a deep queue puts the reads of 64 artifacts in
 * front of the next write. Card B6a measured the first load of 100,000 items at 4 CPUs: a
 * read-ahead of 32 answered p50 911.6 and 913.5 ms, a read-ahead of 8 answered 881.1 and 863.2 ms,
 * and a read-ahead of 4 answered 848.4 ms. Eight still holds four batches of input and result
 * files ready while the writer works.
 */
const LOAD_READS = 8;

/** One changed batch with its rows, or the failure that stopped its read. */
type LoadedBatch =
  | { batch: ChangedJobDetailBatch; rows: JobDetailItemRow[] }
  | { batch: ChangedJobDetailBatch; error: unknown };

/**
 * Release one artifact stream at once. A load that stops must end a paused read before the
 * transaction callback returns: the callback releases the client, and a read that kept going would
 * run its next query inside whichever transaction borrows that client next.
 */
function closeStream(stream: AsyncIterable<Buffer>): void {
  const close = (stream as { destroy?: () => void }).destroy;
  if (typeof close !== 'function') return;
  try {
    close.call(stream);
  } catch {
    // A stream that already closed holds nothing to release.
  }
}

/**
 * The stop of one load (card B6a, section 10.2). A failed batch stops every other read of the same
 * load: no read starts a new artifact query, and a read that already holds a stream ends it. The
 * loader then settles every started read before it leaves the transaction, so no read outlives the
 * client that the transaction releases.
 */
class JobDetailReadStop {
  private readonly stopped = new Error(
    'The job detail load stopped after a failed batch.',
  );
  private readonly streams = new Set<AsyncIterable<Buffer>>();
  private active = false;

  /** True after the first failure of this load. A new read does not start. */
  get isStopped(): boolean {
    return this.active;
  }

  /** End every open stream and refuse every later read of this load. */
  stop(): void {
    this.active = true;
    for (const stream of this.streams) closeStream(stream);
    this.streams.clear();
  }

  /** Refuse one read whose batch starts after the stop. */
  check(): void {
    if (this.active) throw this.stopped;
  }

  /** Register one open stream, or close it when the stop came first. */
  track(stream: AsyncIterable<Buffer>): void {
    if (this.active) {
      closeStream(stream);
      throw this.stopped;
    }
    this.streams.add(stream);
  }

  untrack(stream: AsyncIterable<Buffer>): void {
    this.streams.delete(stream);
  }
}

/** The field schema answers a string union, so one lookup names its position. */
function fieldPosition(field: string): number {
  const position = operationFieldOrder.indexOf(
    field as (typeof operationFieldOrder)[number],
  );
  if (position < 0)
    throw new Error(`The batch field ${field} is outside the contract order.`);
  return position + 1;
}

/**
 * The payload of one batch: the rows with their null fields dropped. The SQL recordset reads a
 * missing key as NULL, so the request carries no `null` tokens. Card B6a measured the smaller
 * request at 0.7 ms less per batch, because PostgreSQL parses the request once per call.
 *
 * A null becomes `undefined` rather than a deleted property. `JSON.stringify` omits an
 * undefined property, so the request is the same, and the object keeps one shape: deleting a
 * property moves the object to dictionary mode, which made this loop the largest client cost
 * of a load (177 ms against 69 ms for 200 batches of 500 rows).
 */
function payloadRows(rows: JobDetailItemRow[]): string {
  for (const row of rows) {
    const entry = row as unknown as Record<string, unknown>;
    for (const key of Object.keys(entry))
      if (entry[key] === null) entry[key] = undefined;
  }
  return JSON.stringify(rows);
}

export class JobDetailLoader {
  private readonly transaction: JobDetailTransaction;
  private readonly storage: JobDetailStorage;

  constructor(options: JobDetailLoaderOptions) {
    this.transaction = options.transaction;
    this.storage = options.storage;
  }

  /**
   * Load every changed batch of one visible job. The caller checks the job visibility first, so a
   * refused caller never reaches the loader and writes no load row.
   */
  async load(customerId: string, jobId: string): Promise<JobDetailLoadResult> {
    return this.transaction(async (client) => {
      const started = performance.now();
      const changed = (
        await client.query('SELECT * FROM cc.begin_job_detail_load($1,$2)', [
          customerId,
          jobId,
        ])
      ).rows.map((row) => changedBatchOf(row));
      const beginMs = performance.now() - started;
      let rows = 0;
      let readMs = 0;
      let writeMs = 0;
      // The store reads run ahead of the writes on this transaction client. The reads of the next
      // LOAD_READS batches run while the transaction writes the current batch, and no read borrows
      // a second pool connection, so a cold read cannot starve the pool while it holds one.
      const stop = new JobDetailReadStop();
      const ahead = new Map<number, Promise<LoadedBatch>>();
      const read = (index: number): void => {
        const batch = changed[index];
        if (batch === undefined || stop.isStopped) return;
        ahead.set(
          index,
          this.readBatch(client, jobId, batch, stop).then(
            (batchRows) => ({ batch, rows: batchRows }),
            (error: unknown) => ({ batch, error }),
          ),
        );
      };
      for (let index = 0; index < LOAD_READS; index += 1) read(index);
      try {
        for (let index = 0; index < changed.length; index += 1) {
          const readStart = performance.now();
          const loaded = await ahead.get(index);
          readMs += performance.now() - readStart;
          ahead.delete(index);
          if (loaded === undefined) continue;
          if ('error' in loaded) throw loaded.error;
          read(index + LOAD_READS);
          const writeStart = performance.now();
          const answer = (
            await client.query(
              'SELECT cc.replace_job_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
              [
                jobId,
                loaded.batch.batch,
                loaded.batch.resultVersion,
                loaded.batch.status,
                payloadRows(loaded.rows),
              ],
            )
          ).rows[0]?.['result'];
          writeMs += performance.now() - writeStart;
          rows += Number(answer ?? 0);
        }
        const finishStart = performance.now();
        await client.query('SELECT cc.finish_job_detail_load($1) AS result', [
          jobId,
        ]);
        const finishMs = performance.now() - finishStart;
        return {
          jobId,
          batches: changed.length,
          rows,
          timings: {
            beginMs,
            readMs,
            writeMs,
            finishMs,
            totalMs: performance.now() - started,
          },
        };
      } catch (error) {
        // A read that outlives this callback would run its next artifact query on the released
        // client, inside the next borrower's transaction. Stop every read, then settle them all.
        stop.stop();
        await Promise.allSettled([...ahead.values()]);
        throw error;
      }
    });
  }

  /** The rows of one changed batch, from its input file and its current result version. */
  private async readBatch(
    client: JobDetailQueryClient,
    jobId: string,
    batch: ChangedJobDetailBatch,
    stop: JobDetailReadStop,
  ): Promise<JobDetailItemRow[]> {
    const input = await this.readArtifact(
      client,
      batch.inputArtifactId,
      jobBatchInputFileSchema,
      JOB_PLAN_INPUT_MAX_BYTES,
      stop,
    );
    const current =
      batch.resultArtifactId === null || batch.resultVersion === 0
        ? null
        : await this.readArtifact(
            client,
            batch.resultArtifactId,
            jobBatchResultFileSchema,
            JOB_BATCH_RESULT_MAX_BYTES,
            stop,
          );
    return this.batchRows(jobId, batch, input, current);
  }

  /**
   * The rows of one batch. The input file holds every item, the result version holds the settled
   * outcomes, and a cancelled or skipped batch without a version gives every item its close
   * outcome (section 10.2 step 3).
   */
  private batchRows(
    jobId: string,
    batch: ChangedJobDetailBatch,
    input: JobBatchInputFile,
    current: JobBatchResultFile | null,
  ): JobDetailItemRow[] {
    if (input.jobId !== jobId || input.batch !== batch.batch)
      throw new Error('The batch input file does not match the batch.');
    if (
      current !== null &&
      (current.jobId !== jobId ||
        current.batch !== batch.batch ||
        current.version !== batch.resultVersion)
    )
      throw new Error('The batch result version does not match the batch.');
    const results = new Map<number, JobBatchResultItem>(
      (current?.items ?? []).map((item) => [item.operationNumber, item]),
    );
    const closed =
      batch.resultArtifactId === null &&
      (batch.status === 'cancelled' || batch.status === 'skipped');
    const rows: JobDetailItemRow[] = [];
    for (const item of input.items) {
      const result = results.get(item.operationNumber);
      const base = this.itemRow(batch, item, result, closed);
      if (item.fields.length === 0) {
        rows.push({
          ...base,
          fieldPosition: 0,
          field: null,
          baselineValue: item.baselineValue ?? null,
          requestedValue: item.requestedValue ?? null,
          observedValue: null,
        });
        continue;
      }
      for (const entry of item.fields)
        rows.push({
          ...base,
          fieldPosition: fieldPosition(entry.field),
          field: entry.field,
          baselineValue: entry.baselineValue,
          requestedValue: entry.requestedValue,
          observedValue:
            result?.fields.find((field) => field.field === entry.field)
              ?.observedValue ?? null,
        });
    }
    return rows;
  }

  /** The operation columns of one item, which every field row of that item shares. */
  private itemRow(
    batch: ChangedJobDetailBatch,
    item: JobBatchInputItem,
    result: JobBatchResultItem | undefined,
    closed: boolean,
  ): Omit<
    JobDetailItemRow,
    | 'fieldPosition'
    | 'field'
    | 'baselineValue'
    | 'requestedValue'
    | 'observedValue'
  > {
    const outcome = this.outcomeOf(batch, result, closed);
    if (!outcomes.has(outcome))
      throw new Error(`The batch outcome ${String(outcome)} is unknown.`);
    return {
      operationNumber: item.operationNumber,
      entityId: item.entityId,
      serialNumber: item.serialNumber,
      orgUnitPath: item.orgUnitPath,
      outcome,
      // A closed batch without a version carries its close reason on every item.
      reason: result?.reason ?? (closed ? batch.closeReason : null) ?? null,
      googleStatus: result?.googleStatus ?? null,
      googleReason: result?.googleReason ?? null,
      observedAt: result?.observedAt ?? null,
      // The result item holds no update time, so the observation time or the batch change stands.
      updatedAt: result?.observedAt ?? batch.changedAt,
      commandId: result?.commandId ?? null,
      commandState: result?.commandState ?? null,
      commandExpiresAt: result?.commandExpiresAt ?? null,
      verifiedBy: result?.verifiedBy ?? null,
      commandExecutedAt: result?.commandExecutedAt ?? null,
    };
  }

  /** The outcome of one item: the result version, the close outcome, or pending. */
  private outcomeOf(
    batch: ChangedJobDetailBatch,
    result: JobBatchResultItem | undefined,
    closed: boolean,
  ): JobBatchOutcome {
    if (result !== undefined) return result.outcome;
    if (closed) return batch.status === 'skipped' ? 'skipped' : 'cancelled';
    return 'pending';
  }

  /** Read one published artifact on the load client within its cap and parse it with its schema. */
  private async readArtifact<T>(
    client: JobDetailQueryClient,
    artifactId: string,
    schema: { parse(value: unknown): T },
    maxBytes: number,
    stop: JobDetailReadStop,
  ): Promise<T> {
    // A stopped load starts no artifact query: the query would run after the client is released.
    stop.check();
    const stream = await this.storage.openReadWithin(client, artifactId);
    stop.track(stream);
    let ended = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        // A stopped load ends a paused stream: it holds the client until the read settles.
        stop.check();
        const bytes = Buffer.from(chunk);
        chunks.push(bytes);
        size += bytes.length;
        if (size > maxBytes)
          throw new Error('The job batch file exceeds its size limit.');
      }
      ended = true;
      return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } finally {
      stop.untrack(stream);
      if (!ended) closeStream(stream);
    }
  }
}

/** A timestamp column as ISO text. The driver answers a Date, and the text keeps its milliseconds. */
function timestampOf(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** One answer row of `cc.begin_job_detail_load`. */
function changedBatchOf(row: Record<string, unknown>): ChangedJobDetailBatch {
  return {
    batch: Number(row['batch']),
    firstItem: Number(row['first_item']),
    itemCount: Number(row['item_count']),
    status: String(row['status']),
    resultVersion: Number(row['result_version']),
    inputArtifactId: String(row['input_artifact_id']),
    resultArtifactId:
      row['result_artifact_id'] == null
        ? null
        : String(row['result_artifact_id']),
    closeReason:
      row['close_reason'] == null ? null : String(row['close_reason']),
    changedAt: timestampOf(row['changed_at']),
  };
}
