import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { JobBatchOutcome } from '@campus/application-contracts';
import {
  JobFileNotFoundError,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  resultsPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import { z } from 'zod';
import {
  TERMINAL_EXECUTION_STATUSES,
  maximumJobConfigBytes,
  maximumResultsFileBytes,
} from './job-execution-reads';
import { operationFieldOrder } from './jobs';

/**
 * The item load of a new-model job (job execution design sections 5.5, 5.6, 9, and 14 slice 10b).
 * Rule J17: the API loads the batch files into the temporary PostgreSQL table when a person opens
 * the job, and the files stay the record. The load writes the one `cc.job_detail_items` table with
 * the same columns as the pipeline load, so the detail, the operations page, and Reconcile read one
 * shape.
 *
 * One load runs in one transaction. `cc.begin_execution_detail_load` takes the job lock and answers
 * each batch whose state key moved. The loader reads jobConfig once and, for a terminal execution,
 * `results.json` once; a running execution reads the evidence file of each changed batch. It then
 * writes each batch through `cc.replace_execution_detail_batch` and sets the read time through
 * `cc.finish_job_detail_load`. A fault rolls the load back.
 */

/** The outcome set of `cc.job_detail_items`, as the design section 2.5 columns name it. */
const OUTCOMES: ReadonlySet<JobBatchOutcome> = new Set<JobBatchOutcome>([
  'pending',
  'issued',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'expired',
  'cancelled',
]);

/** The item kind of one job type (ruling 2). */
export type JobExecutionItemKind = 'update' | 'status' | 'command';

/** One evidence source of a running batch, in reading order (ruling 2). */
export type JobExecutionEvidence =
  | { readonly file: JobStepName }
  | { readonly newestRound: JobStepName };

/** One entry of the item read map (ruling 2). */
export interface JobExecutionItemRead {
  /** The item kind of the type. */
  readonly kind: JobExecutionItemKind;
  /** The steps of the state key, in order. Their attempts form the running key. */
  readonly steps: readonly JobStepName[];
  /** The evidence of a running batch, in reading order. */
  readonly evidence: readonly JobExecutionEvidence[];
}

/**
 * The item read map of this slice (ruling 2). A type without an entry keeps the answers of
 * `de5b6fcc` on every route, because the route switch sends it to the released read. Each family
 * card adds its own entry. The functions take the map as a parameter, so a test passes its own.
 */
export const JOB_EXECUTION_ITEM_READS: Readonly<
  Record<string, JobExecutionItemRead>
> = Object.freeze({
  deviceUpdate: Object.freeze({
    kind: 'update',
    steps: Object.freeze(['updateApiData', 'verifyApiData'] as JobStepName[]),
    evidence: Object.freeze([
      { file: 'verifyApiData' } as JobExecutionEvidence,
      { file: 'updateApiData' } as JobExecutionEvidence,
    ]),
  }),
  deviceStatus: Object.freeze({
    kind: 'status',
    steps: Object.freeze(['updateApiData', 'verifyApiData'] as JobStepName[]),
    evidence: Object.freeze([
      { file: 'verifyApiData' } as JobExecutionEvidence,
      { file: 'updateApiData' } as JobExecutionEvidence,
    ]),
  }),
  deviceCommand: Object.freeze({
    kind: 'command',
    steps: Object.freeze(['issueCommands', 'pollCommands'] as JobStepName[]),
    evidence: Object.freeze([
      { file: 'pollCommands' } as JobExecutionEvidence,
      { newestRound: 'pollCommands' } as JobExecutionEvidence,
      { file: 'issueCommands' } as JobExecutionEvidence,
    ]),
  }),
});

/** The status that a status action requests (`api/src/app/jobs/job-planner.ts` STATUS_REQUEST). */
const STATUS_REQUESTS: Readonly<Record<string, string>> = Object.freeze({
  disable: 'DISABLED',
  reenable: 'ACTIVE',
  deprovision: 'DEPROVISIONED',
});

/** One query result, as the loader uses it. */
export interface JobExecutionItemQueryResult {
  rows: Record<string, unknown>[];
}
export interface JobExecutionItemQueryClient {
  query(text: string, values?: unknown[]): Promise<JobExecutionItemQueryResult>;
}
export type JobExecutionItemTransaction = <T>(
  run: (client: JobExecutionItemQueryClient) => Promise<T>,
) => Promise<T>;

export interface JobExecutionItemLoaderOptions {
  transaction: JobExecutionItemTransaction;
  /** The storage root of design 5.1 (`config.artifacts.location`). */
  location: string;
  /** The job file store factory, as `JobsService` takes it. It runs on first use. */
  store: (location: string) => Promise<JobFileStore>;
  /** The type read map. The production map is the default, so a test passes its own entry. */
  reads?: Readonly<Record<string, JobExecutionItemRead>>;
}

/** One answer row of `cc.begin_execution_detail_load` (scope item 1). */
export interface ChangedExecutionBatch {
  executionId: string;
  executionStatus: string;
  batch: number;
  firstItem: number;
  itemCount: number;
  /** The state key of the batch: `final`, or the status and attempts of the state-key steps. */
  state: string;
  /** The batch time in UTC text, with microseconds. */
  batchAt: string;
}

/** One row of `cc.job_detail_items`, as the loader passes it to `replace`. */
export interface ExecutionItemRow {
  operationNumber: number;
  fieldPosition: number;
  entityId: string;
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

/** The work of one load. */
export interface JobExecutionItemLoadResult {
  jobId: string;
  /** The execution whose rows this load wrote, or null for a job without an execution. */
  executionId: string | null;
  batches: number;
  rows: number;
}

/** One item of the jobConfig data, in the shape that its kind writes (design 5.3). */
interface ConfigItem {
  deviceId: string;
  /** The field rows of an update item, in contract order. Another kind holds null. */
  fields:
    | readonly {
        field: string;
        before: string | null;
        requested: string | null;
      }[]
    | null;
  /** The cached status of a status item. Another kind holds null. */
  statusBefore: string | null;
}

/** The jobConfig facts that the load reads. */
interface JobConfigItems {
  items: readonly ConfigItem[];
}

/** One parsed entry of a result file, keyed by its device. */
interface ResultEntry {
  deviceId: string;
  kind: 'success' | 'failure' | 'issued';
  values: Record<string, unknown>;
}

/** The entries of one result file, by device ID. A later entry of the same device wins. */
type ResultIndex = ReadonlyMap<string, ResultEntry>;

const EMPTY_INDEX: ResultIndex = new Map();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new Error(message);
}

/** The jobConfig as design 5.3 writes it. A document outside this shape is a store fault. */
const configSchema = z.object({
  type: z.string().min(1).max(64),
  jobId: z.uuid(),
  customerId: z.string().min(1).max(64),
  batchSize: z.number().int().min(1),
  data: z.object({ devices: z.array(z.unknown()).max(1_000_000) }),
});

/** The field entry of one update item. */
const fieldValueSchema = z.strictObject({
  before: z.string().max(4096).nullable(),
  requested: z.string().max(4096).nullable(),
});

/** The inner object of one status item. */
const statusValueSchema = z.strictObject({
  status: z.strictObject({ before: z.string().max(4096).nullable() }),
});

const timestampSchema = z.iso.datetime({ offset: true });

/** One entry of a result file, exactly one device and one value object. */
function entryOf(value: unknown, kind: ResultEntry['kind']): ResultEntry {
  if (!isRecord(value))
    return invalid('The job result entry is not an object.');
  const [deviceId, ...rest] = Object.keys(value);
  if (deviceId === undefined || rest.length !== 0)
    return invalid('The job result entry names no single device.');
  if (deviceId.length < 1 || deviceId.length > 128)
    return invalid('The job result entry names an invalid device.');
  const inner = value[deviceId];
  if (!isRecord(inner))
    return invalid('The job result entry holds no value object.');
  if (kind === 'failure') {
    const error = inner['error'];
    if (typeof error !== 'string' || error.length < 1 || error.length > 1024)
      return invalid('The job result failure entry holds no error code.');
  }
  if (kind === 'issued') {
    if (
      typeof inner['commandId'] !== 'string' ||
      !/^[0-9]{1,20}$/.test(inner['commandId'])
    )
      return invalid('The issued command entry holds no command ID.');
    const state = inner['commandState'];
    if (
      state !== 'pending-delivery' &&
      state !== 'sent' &&
      state !== 'acknowledged'
    )
      return invalid('The issued command entry holds no command state.');
  }
  const observedAt = inner['observedAt'];
  if (observedAt != null && !timestampSchema.safeParse(observedAt).success)
    return invalid('The job result entry holds an invalid observation time.');
  const verifiedBy = inner['verifiedBy'];
  if (
    verifiedBy != null &&
    verifiedBy !== 'write-response' &&
    verifiedBy !== 'read-back'
  )
    return invalid('The job result entry holds invalid evidence.');
  const googleStatus = inner['googleStatus'];
  if (
    googleStatus != null &&
    (!Number.isInteger(googleStatus) ||
      Number(googleStatus) < 100 ||
      Number(googleStatus) > 599)
  )
    return invalid('The job result entry holds an invalid Google status.');
  // A command writes two more times, and each is an optional ISO stamp.
  for (const key of ['commandExpiresAt', 'commandExecutedAt']) {
    const stamp = inner[key];
    if (stamp != null && !timestampSchema.safeParse(stamp).success)
      return invalid('The job result entry holds an invalid command time.');
  }
  return { deviceId, kind, values: inner };
}

/** Index the entries of one result document. A missing array holds no entry. */
function indexOf(document: unknown): ResultIndex {
  if (!isRecord(document))
    return invalid('The job result file is not an object.');
  const index = new Map<string, ResultEntry>();
  for (const [name, kind] of [
    ['success', 'success'],
    ['failure', 'failure'],
    ['issued', 'issued'],
  ] as const) {
    const entries = document[name];
    if (entries === undefined) continue;
    if (!Array.isArray(entries))
      return invalid('The job result file holds no entry array.');
    for (const entry of entries) {
      const parsed = entryOf(entry, kind);
      index.set(parsed.deviceId, parsed);
    }
  }
  if (
    !Array.isArray(document['success']) ||
    !Array.isArray(document['failure'])
  )
    return invalid('The job result file holds no success and failure arrays.');
  return index;
}

/**
 * The attempt of one state-key step in a batch key. The key holds the execution status and each
 * step of the state key, for example `running|updateApiData=3,verifyApiData=-`.
 */
export function attemptOf(state: string, step: string): number | null {
  const separator = state.indexOf('|');
  if (separator < 0) return null;
  for (const part of state.slice(separator + 1).split(',')) {
    const [name, value] = part.split('=');
    if (name !== step) continue;
    if (value === undefined || value === '-') return null;
    const attempt = Number(value);
    return Number.isInteger(attempt) && attempt >= 0 ? attempt : null;
  }
  return null;
}

/** The field position of one update field, at its contract order (design addendum section 1). */
function fieldPositionOf(field: string): number {
  const position = operationFieldOrder.indexOf(
    field as (typeof operationFieldOrder)[number],
  );
  if (position < 0)
    return invalid(
      `The job config field ${field} is outside the contract order.`,
    );
  return position + 1;
}

/** One item of the jobConfig data, in the shape of its kind. */
function configItemOf(value: unknown, kind: JobExecutionItemKind): ConfigItem {
  if (!isRecord(value)) return invalid('The job config item is not an object.');
  const [deviceId, ...rest] = Object.keys(value);
  if (deviceId === undefined || rest.length !== 0)
    return invalid('The job config item names no single device.');
  if (deviceId.length < 1 || deviceId.length > 128)
    return invalid('The job config item names an invalid device.');
  const inner = value[deviceId];
  if (!isRecord(inner))
    return invalid('The job config item holds no value object.');
  if (kind === 'command') {
    if (Object.keys(inner).length !== 0)
      return invalid('The job config command item holds a value.');
    return { deviceId, fields: null, statusBefore: null };
  }
  if (kind === 'status') {
    const parsed = statusValueSchema.safeParse(inner);
    if (!parsed.success)
      return invalid('The job config status item is outside its schema.');
    return {
      deviceId,
      fields: null,
      statusBefore: parsed.data.status.before,
    };
  }
  const fields: {
    field: string;
    before: string | null;
    requested: string | null;
  }[] = [];
  for (const [field, entry] of Object.entries(inner)) {
    fields.push({ field, ...fieldValueSchema.parse(entry) });
    fieldPositionOf(field);
  }
  if (fields.length === 0)
    return invalid('The job config update item holds no field value.');
  // The rows of one item answer at their contract order, whatever the file order.
  fields.sort(
    (left, right) => fieldPositionOf(left.field) - fieldPositionOf(right.field),
  );
  return { deviceId, fields, statusBefore: null };
}

/** The parsed jobConfig of one load. */
function jobConfigItemsOf(
  document: unknown,
  type: string,
  jobId: string,
  customerId: string,
  kind: JobExecutionItemKind,
): JobConfigItems {
  const parsed = configSchema.safeParse(document);
  if (!parsed.success) return invalid('The job config is outside its schema.');
  if (
    parsed.data.type !== type ||
    parsed.data.jobId !== jobId ||
    parsed.data.customerId !== customerId
  )
    return invalid('The job config names another job.');
  return {
    items: parsed.data.data.devices.map((item) => configItemOf(item, kind)),
  };
}

/** The outcome of one item entry (ruling 6). */
function outcomeOf(
  entry: ResultEntry | undefined,
  terminal: boolean,
): JobBatchOutcome {
  if (entry === undefined) {
    if (terminal)
      return invalid('The results file holds no entry of the operation.');
    return 'pending';
  }
  if (entry.kind === 'success') return 'succeeded';
  if (entry.kind === 'issued') return 'issued';
  const error = String(entry.values['error']);
  if (
    error === 'unknown' ||
    error === 'cancelled' ||
    error === 'expired' ||
    error === 'skipped'
  )
    return error;
  return 'failed';
}

/** A string value of one entry, or null. */
function textOf(entry: ResultEntry | undefined, key: string): string | null {
  const value = entry?.values[key];
  return typeof value === 'string' ? value : null;
}

export class JobExecutionItemLoader {
  private readonly transaction: JobExecutionItemTransaction;
  private readonly location: string;
  private readonly buildStore: (location: string) => Promise<JobFileStore>;
  private readonly reads: Readonly<Record<string, JobExecutionItemRead>>;
  /** The one file store of this loader, built on first use (module wiring rule). */
  private storePromise: Promise<JobFileStore> | undefined;

  constructor(options: JobExecutionItemLoaderOptions) {
    this.transaction = options.transaction;
    this.location = options.location;
    this.buildStore = options.store;
    this.reads = options.reads ?? JOB_EXECUTION_ITEM_READS;
  }

  /**
   * The item read map entry of one job row, or undefined for a type without an entry. The route
   * switch sends only a type with an entry to the new reads (ruling 11).
   */
  readOf(job: Record<string, unknown>): JobExecutionItemRead | undefined {
    if (job['type'] === null || job['type'] === undefined) return undefined;
    const type = String(job['type']);
    return Object.hasOwn(this.reads, type) ? this.reads[type] : undefined;
  }

  /**
   * Load every changed batch of one visible job. The caller checks the job visibility first, so a
   * refused caller never reaches the loader and writes no load row.
   */
  async load(
    customerId: string,
    job: Record<string, unknown>,
  ): Promise<JobExecutionItemLoadResult> {
    const jobId = String(job['job_id']);
    const type = job['type'] === null ? '' : String(job['type']);
    const read = this.readOf(job);
    if (read === undefined)
      return { jobId, executionId: null, batches: 0, rows: 0 };
    try {
      return await this.transaction(async (client) => {
        const changed = await this.begin(client, customerId, jobId, read.steps);
        // No changed batch reads no file. The read time still moves, so an open page keeps its
        // rows from the 30-minute expiry.
        if (changed.length === 0) {
          await this.finish(client, jobId);
          return { jobId, executionId: null, batches: 0, rows: 0 };
        }
        const store = await this.storeOnce();
        const config = jobConfigItemsOf(
          await store.readJson(jobConfigPath(jobId), maximumJobConfigBytes),
          type,
          jobId,
          customerId,
          read.kind,
        );
        const first = changed[0] as ChangedExecutionBatch;
        const executionId = first.executionId;
        const terminal = TERMINAL_EXECUTION_STATUSES.has(first.executionStatus);
        const results = terminal
          ? await this.readResults(store, jobId, executionId)
          : null;
        let rows = 0;
        for (const batch of changed) {
          const batchRows = await this.batchRows(
            store,
            job,
            read,
            config,
            batch,
            results,
          );
          rows += await this.replace(client, jobId, batch, batchRows);
        }
        await this.finish(client, jobId);
        return { jobId, executionId, batches: changed.length, rows };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /** The one file store of this loader. A failed build retries on the next load. */
  private async storeOnce(): Promise<JobFileStore> {
    if (this.storePromise === undefined)
      this.storePromise = this.buildStore(this.location);
    try {
      return await this.storePromise;
    } catch (error) {
      this.storePromise = undefined;
      throw error;
    }
  }

  /** `cc.begin_execution_detail_load`: the changed batches of the latest execution. */
  private async begin(
    client: JobExecutionItemQueryClient,
    customerId: string,
    jobId: string,
    steps: readonly JobStepName[],
  ): Promise<ChangedExecutionBatch[]> {
    const rows = (
      await client.query(
        'SELECT * FROM cc.begin_execution_detail_load($1,$2,$3::text[])',
        [customerId, jobId, [...steps]],
      )
    ).rows;
    return rows.map((row) => ({
      executionId: String(row['execution_id']),
      executionStatus: String(row['execution_status']),
      batch: Number(row['batch']),
      firstItem: Number(row['first_item']),
      itemCount: Number(row['item_count']),
      state: String(row['state']),
      batchAt: String(row['batch_at']),
    }));
  }

  /** `cc.replace_execution_detail_batch`: write the rows of one batch. */
  private async replace(
    client: JobExecutionItemQueryClient,
    jobId: string,
    batch: ChangedExecutionBatch,
    rows: readonly ExecutionItemRow[],
  ): Promise<number> {
    const answer = (
      await client.query(
        'SELECT cc.replace_execution_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
        [
          jobId,
          batch.executionId,
          batch.batch,
          batch.state,
          JSON.stringify(rows),
        ],
      )
    ).rows[0]?.['result'];
    return Number(answer ?? 0);
  }

  /** `cc.finish_job_detail_load`: the read time of the job. */
  private async finish(
    client: JobExecutionItemQueryClient,
    jobId: string,
  ): Promise<void> {
    await client.query('SELECT cc.finish_job_detail_load($1) AS result', [
      jobId,
    ]);
  }

  /**
   * `results.json` of one terminal execution, read once under the write cap (ruling 4). A missing
   * or malformed file answers 503 through the load above.
   */
  private async readResults(
    store: JobFileStore,
    jobId: string,
    executionId: string,
  ): Promise<ResultIndex> {
    const document = await store.readJson(
      resultsPath(jobId, executionId),
      maximumResultsFileBytes,
    );
    if (!isRecord(document))
      return invalid('The results file is not an object.');
    if (document['jobId'] != null && document['jobId'] !== jobId)
      return invalid('The results file names another job.');
    if (
      document['executionId'] != null &&
      document['executionId'] !== executionId
    )
      return invalid('The results file names another execution.');
    return indexOf(document);
  }

  /** The entries of one running batch, in the evidence order of ruling 2. */
  private async evidenceOf(
    store: JobFileStore,
    jobId: string,
    executionId: string,
    read: JobExecutionItemRead,
    batch: ChangedExecutionBatch,
  ): Promise<ResultIndex> {
    for (const source of read.evidence) {
      if ('file' in source) {
        const document = await this.tryRead(
          store,
          batchResultsPath(jobId, executionId, source.file, batch.batch),
        );
        if (document !== undefined) return indexOf(document);
        continue;
      }
      const attempt = attemptOf(batch.state, source.newestRound);
      if (attempt === null) continue;
      for (let round = Math.floor(attempt / 10) + 1; round >= 1; round -= 1) {
        const document = await this.tryRead(
          store,
          batchResultsRoundPath(
            jobId,
            executionId,
            source.newestRound,
            batch.batch,
            round,
          ),
        );
        if (document !== undefined) return indexOf(document);
      }
    }
    return EMPTY_INDEX;
  }

  /** One optional file read. A missing file answers undefined; another fault throws. */
  private async tryRead(
    store: JobFileStore,
    path: string,
  ): Promise<unknown | undefined> {
    try {
      return await store.readJson(path, maximumResultsFileBytes);
    } catch (error) {
      if (error instanceof JobFileNotFoundError) return undefined;
      throw error;
    }
  }

  /** Every row of one changed batch (rulings 3, 5, and 6). */
  private async batchRows(
    store: JobFileStore,
    job: Record<string, unknown>,
    read: JobExecutionItemRead,
    config: JobConfigItems,
    batch: ChangedExecutionBatch,
    results: ResultIndex | null,
  ): Promise<ExecutionItemRow[]> {
    const index =
      results ??
      (await this.evidenceOf(
        store,
        String(job['job_id']),
        batch.executionId,
        read,
        batch,
      ));
    const rows: ExecutionItemRow[] = [];
    for (
      let operation = batch.firstItem;
      operation < batch.firstItem + batch.itemCount;
      operation += 1
    ) {
      const item = config.items[operation - 1];
      if (item === undefined)
        return invalid('The job config holds no item of the operation.');
      const entry = index.get(item.deviceId);
      const outcome = outcomeOf(entry, results !== null);
      if (!OUTCOMES.has(outcome))
        return invalid(`The batch outcome ${String(outcome)} is unknown.`);
      const base = {
        operationNumber: operation,
        entityId: item.deviceId,
        outcome,
        reason: entry?.kind === 'failure' ? textOf(entry, 'error') : null,
        googleStatus:
          typeof entry?.values['googleStatus'] === 'number'
            ? (entry.values['googleStatus'] as number)
            : null,
        googleReason: textOf(entry, 'googleReason'),
        observedAt: textOf(entry, 'observedAt'),
        updatedAt: textOf(entry, 'observedAt') ?? batch.batchAt,
        verifiedBy:
          textOf(entry, 'verifiedBy') === 'write-response' ||
          textOf(entry, 'verifiedBy') === 'read-back'
            ? textOf(entry, 'verifiedBy')
            : null,
        commandId: textOf(entry, 'commandId'),
        commandState: textOf(entry, 'commandState'),
        commandExpiresAt: textOf(entry, 'commandExpiresAt'),
        commandExecutedAt: textOf(entry, 'commandExecutedAt'),
      };
      if (read.kind === 'update') {
        for (const field of item.fields ?? []) {
          rows.push({
            ...base,
            fieldPosition: fieldPositionOf(field.field),
            field: field.field,
            baselineValue: field.before,
            requestedValue: field.requested,
            observedValue:
              entry?.kind === 'success' &&
              typeof entry.values[field.field] === 'string'
                ? (entry.values[field.field] as string)
                : null,
          });
        }
        continue;
      }
      if (read.kind === 'status') {
        const action = job['action'] === null ? '' : String(job['action']);
        rows.push({
          ...base,
          fieldPosition: 0,
          field: null,
          baselineValue: item.statusBefore,
          requestedValue: STATUS_REQUESTS[action] ?? null,
          observedValue:
            entry?.kind === 'success' &&
            typeof entry.values['status'] === 'string'
              ? (entry.values['status'] as string)
              : null,
        });
        continue;
      }
      rows.push({
        ...base,
        fieldPosition: 0,
        field: null,
        baselineValue: null,
        requestedValue: null,
        observedValue: null,
      });
    }
    return rows;
  }
}
