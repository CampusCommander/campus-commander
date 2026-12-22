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
  recordedDeviceSchema,
  recordedValuesOf,
  type RecordedDevice,
} from './job-execution-reads';
import { operationFieldOrder } from './jobs';

/** The item load of a new-model job (design 5.5, 5.6, 9, J17 of slice 10b). */

export type JobExecutionItemKind = 'update' | 'status' | 'command';

export type JobExecutionEvidence =
  | { readonly file: JobStepName }
  | { readonly newestRound: JobStepName };

/** One entry of the item read map (ruling 2). */
export interface JobExecutionItemRead {
  readonly kind: JobExecutionItemKind;
  /** The steps of the state key, in order. */
  readonly steps: readonly JobStepName[];
  readonly evidence: readonly JobExecutionEvidence[];
}

/** The item read map of this slice (ruling 2). A type without an entry keeps the released answer. */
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

/** The status that a status action requests (the retired planner STATUS_REQUEST). */
const STATUS_REQUESTS: Readonly<Record<string, string>> = Object.freeze({
  disable: 'DISABLED',
  reenable: 'ACTIVE',
  deprovision: 'DEPROVISIONED',
});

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
  location: string;
  store: (location: string) => Promise<JobFileStore>;
  reads?: Readonly<Record<string, JobExecutionItemRead>>;
}

export interface ChangedExecutionBatch {
  executionId: string;
  executionStatus: string;
  batch: number;
  firstItem: number;
  itemCount: number;
  state: string;
  batchAt: string;
}

export interface ExecutionItemRow {
  operationNumber: number;
  fieldPosition: number;
  entityId: string;
  field: string | null;
  baselineValue: string | null;
  requestedValue: string | null;
  serialNumber: string;
  orgUnitPath: string;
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

export interface JobExecutionItemLoadResult {
  jobId: string;
  executionId: string | null;
  batches: number;
  rows: number;
}

interface ConfigItem {
  deviceId: string;
  fields:
    | readonly {
        field: string;
        before: string | null;
        requested: string | null;
      }[]
    | null;
  statusBefore: string | null;
}

interface JobConfigItems {
  items: readonly ConfigItem[];
  recorded: ReadonlyMap<string, RecordedDevice> | null;
}

interface ResultEntry {
  deviceId: string;
  kind: 'success' | 'failure' | 'issued';
  values: Record<string, unknown>;
}

type ResultIndex = ReadonlyMap<string, ResultEntry>;

const EMPTY_INDEX: ResultIndex = new Map();

/** One running batch's evidence, and whether the load row may store the exact key. */
interface BatchEvidence {
  readonly index: ResultIndex;
  /** True when the newest round file or the final file of the batch supplied the evidence. */
  readonly exact: boolean;
}

/**
 * The provisional state of a running command load (FX-7). The load row holds it when the evidence
 * is not the newest round file or the final file, so the next begin answers the batch as changed
 * and the next read loads the batch again. The prefix keeps it distinct from every key that
 * `cc.begin_execution_detail_load` computes, which starts with an execution status or `final`.
 */
function provisionalStateOf(state: string): string {
  return `provisional|${state}`;
}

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
  data: z.object({
    devices: z.array(z.unknown()).max(1_000_000),
    recorded: z.unknown().optional(),
  }),
});

const fieldValueSchema = z.strictObject({
  before: z.string().max(4096).nullable(),
  requested: z.string().max(4096).nullable(),
});

const statusValueSchema = z.strictObject({
  status: z.strictObject({ before: z.string().max(4096).nullable() }),
});

const timestampSchema = z.iso.datetime({ offset: true });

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
 * The attempt of one step in a state key such as
 * `running|updateApiData=3:running,verifyApiData=-:-`. The status after `:` is ignored here, so a
 * key without a status still decodes its attempt.
 */
export function attemptOf(state: string, step: string): number | null {
  const separator = state.indexOf('|');
  if (separator < 0) return null;
  for (const part of state.slice(separator + 1).split(',')) {
    const [name, value] = part.split('=');
    if (name !== step) continue;
    if (value === undefined) return null;
    const attemptText = value.split(':', 1)[0];
    if (attemptText === undefined || attemptText === '-') return null;
    const attempt = Number(attemptText);
    return Number.isInteger(attempt) && attempt >= 0 ? attempt : null;
  }
  return null;
}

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
    recorded: recordedValuesOf(parsed.data.data.recorded, recordedDeviceSchema),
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

function textOf(entry: ResultEntry | undefined, key: string): string | null {
  const value = entry?.values[key];
  return typeof value === 'string' ? value : null;
}

/**
 * One applied value of a success entry (review R2). An update success names every field of its
 * item and a status success names `status`; each value is a string or null (a Clear). A missing
 * or non-string value is outside the file schema and refuses the load instead of becoming null.
 */
function successValueOf(
  entry: ResultEntry | undefined,
  key: string,
): string | null {
  if (entry?.kind !== 'success') return null;
  if (!Object.hasOwn(entry.values, key))
    return invalid(`The job result success entry holds no ${key} value.`);
  const value = entry.values[key];
  if (value === null) return null;
  if (typeof value !== 'string')
    return invalid(
      `The job result success entry holds an invalid ${key} value.`,
    );
  return value;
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

  /** The item read map entry of one job row, or undefined for a type without an entry. */
  readOf(job: Record<string, unknown>): JobExecutionItemRead | undefined {
    if (job['type'] === null || job['type'] === undefined) return undefined;
    const type = String(job['type']);
    return Object.hasOwn(this.reads, type) ? this.reads[type] : undefined;
  }

  /** Load every changed batch of one visible job. One transaction rolls back on any fault. */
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
          const loaded = await this.batchRows(
            store,
            job,
            read,
            config,
            batch,
            results,
          );
          const state = loaded.exact
            ? batch.state
            : provisionalStateOf(batch.state);
          rows += await this.replace(client, jobId, batch, state, loaded.rows);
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
    state: string,
    rows: readonly ExecutionItemRow[],
  ): Promise<number> {
    const answer = (
      await client.query(
        'SELECT cc.replace_execution_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
        [jobId, batch.executionId, batch.batch, state, JSON.stringify(rows)],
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

  /** `results.json` of one terminal execution, read once under the write cap (ruling 4). */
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

  /**
   * The entries of one running batch, in the evidence order of ruling 2, and whether the evidence
   * is the newest round file or the final file of the batch. A running command batch stores the
   * exact key only in those two cases. An earlier round, the issue file, or no file leaves the
   * load provisional (FX-7) so that the next begin reloads the batch once the round lands.
   */
  private async evidenceOf(
    store: JobFileStore,
    jobId: string,
    executionId: string,
    read: JobExecutionItemRead,
    batch: ChangedExecutionBatch,
  ): Promise<BatchEvidence> {
    const hasNewestRound = read.evidence.some(
      (source) => 'newestRound' in source,
    );
    const finalStep = read.steps[read.steps.length - 1];
    for (const source of read.evidence) {
      if ('file' in source) {
        const document = await this.tryRead(
          store,
          batchResultsPath(jobId, executionId, source.file, batch.batch),
        );
        if (document !== undefined) {
          return {
            index: indexOf(document),
            exact: !hasNewestRound || source.file === finalStep,
          };
        }
        continue;
      }
      const attempt = attemptOf(batch.state, source.newestRound);
      if (attempt === null) continue;
      const newest = Math.floor(attempt / 10) + 1;
      for (let round = newest; round >= 1; round -= 1) {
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
        if (document !== undefined) {
          return { index: indexOf(document), exact: round === newest };
        }
      }
    }
    return { index: EMPTY_INDEX, exact: !hasNewestRound };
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

  /** Every row of one changed batch (rulings 3, 5, and 6) and whether its key is exact. */
  private async batchRows(
    store: JobFileStore,
    job: Record<string, unknown>,
    read: JobExecutionItemRead,
    config: JobConfigItems,
    batch: ChangedExecutionBatch,
    results: ResultIndex | null,
  ): Promise<{ rows: ExecutionItemRow[]; exact: boolean }> {
    const evidence =
      results === null
        ? await this.evidenceOf(
            store,
            String(job['job_id']),
            batch.executionId,
            read,
            batch,
          )
        : { index: results, exact: true };
    const index = evidence.index;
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
      const recorded = config.recorded?.get(item.deviceId);
      const base = {
        operationNumber: operation,
        entityId: item.deviceId,
        outcome,
        reason:
          entry?.kind === 'failure'
            ? outcome === 'skipped'
              ? textOf(entry, 'reason')
              : textOf(entry, 'error')
            : null,
        serialNumber: recorded?.serialNumber ?? '',
        orgUnitPath: recorded?.orgUnitPath ?? '/',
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
            observedValue: successValueOf(entry, field.field),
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
          observedValue: successValueOf(entry, 'status'),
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
    return { rows, exact: evidence.exact };
  }
}
