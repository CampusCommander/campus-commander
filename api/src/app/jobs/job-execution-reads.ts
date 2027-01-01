import { ServiceUnavailableException } from '@nestjs/common';
import {
  JobFileNotFoundError,
  jobConfigPath,
  resultsPath,
  type JobFileStore,
} from '@campus/job-files';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
  deprovisionReasonSchema,
  jsonDictionarySchema,
  deviceExportFileName,
  deviceImportChangeSummarySchema,
  deviceImportCountsSchema,
  deviceImportModeSchema,
  deviceImportRefreshSchema,
  jobDisplayIdSchema,
  jobExportFileFormatSchema,
  jobExportPurposeSchema,
  userExportFileName,
  userImportOutputsSchema,
  type DeprovisionReason,
  type DeviceExportFormat,
  type JobAction,
  type JobExportPurpose,
  type JobPhase,
  type JobPhaseName,
  type JobStatus,
  type UserImportOutputs,
} from '@campus/application-contracts';
import { z } from 'zod';
import { jobVisibleSql } from './job-visibility';

/**
 * The execution reads of the job list and the job detail (design sections 4.3, 5.6, 5.7, and 14
 * slice 10a). The file holds the one read map of a job type, the two mappings that the summary
 * needs, the reader of `results.json` outputs, and the reader of the Deprovision reason of
 * `jobConfig.json`.
 *
 * Every function takes the map as a parameter. The production map is the default, so a test
 * passes its own entry.
 */

/**
 * The write cap of `results.json` (`worker/src/job-steps.ts`, design 5.6). Review rounds 3 R4c and
 * 4 R4d: the start path admits a job whose aggregate results exceed the old 256 MiB cap, and the
 * one-string writer and reader cannot carry more than the runtime string capacity, so the reader
 * takes the shared contract bound that the writer uses.
 */
export const maximumResultsFileBytes = JOB_RESULTS_MAX_BYTES;

/**
 * The write cap of `jobConfig.json` (`worker/src/job-steps.ts`, design 5.3). Review round 2 R4b:
 * the API admits a job with the largest one-batch input bound, so this reader uses the same bound.
 * A lower cap refused the Deprovision reason read of an admitted job.
 */
export const maximumJobConfigBytes = JOB_BATCH_INPUT_MAX_BYTES;

/** The state columns of one step, as one statement of the read map answers them. */
export interface ExecutionStepState {
  step_name: string;
  position: number;
  status: string;
  batch_count: number | null;
  started_at: unknown;
  /** The items of all batches of the step. */
  item_total: number;
  /** The items of the batches that ended. */
  items_finished: number;
  success_sum: number;
  failure_sum: number;
  skipped_sum: number;
  cancelled_sum: number;
  unknown_sum: number;
  expired_sum: number;
}

/** One recorded device value of `jobConfig.json` `data.recorded`. */
export const recordedDeviceSchema = z.strictObject({
  orgUnitPath: z.string().min(1).max(4096).startsWith('/').nullable(),
  serialNumber: z.string().max(256).nullable(),
});
export type RecordedDevice = z.infer<typeof recordedDeviceSchema>;

/** One recorded user value of `jobConfig.json` `data.recorded`. */
export const recordedUserSchema = z.strictObject({
  orgUnitPath: z.string().min(1).max(4096).startsWith('/').nullable(),
  name: z.string().max(4096).nullable(),
});
export type RecordedUser = z.infer<typeof recordedUserSchema>;

/** One target of a job read: its ID and the values recorded at confirmation. */
export interface ExecutionTarget {
  deviceId: string;
  serialNumber: string | null;
  orgUnitPath: string | null;
}

/**
 * Parse the recorded values map of one job config for the item, target, and user value reads.
 * The map is keyed by the entity ID and an absent map answers null. A malformed map throws, so
 * each caller answers 503 `job-store-unavailable` as each other file fault does.
 */
export function recordedValuesOf<T>(
  value: unknown,
  schema: z.ZodType<T>,
): ReadonlyMap<string, T> | null {
  if (value === undefined) return null;
  const parsed = jsonDictionarySchema(schema).safeParse(value);
  if (!parsed.success)
    throw new Error('The job config recorded values are outside the schema.');
  const entries = Object.entries(parsed.data);
  if (entries.some(([id]) => id.length < 1 || id.length > 128))
    throw new Error('The job config recorded values hold an invalid ID.');
  return new Map(entries);
}

/** One entry of the read map (design 4.3 and 5.6). */
export interface JobTypeRead {
  /** The step that carries the final per-item result of the type. */
  resultStep: string;
  /** The phase name of an export or validation step (design 2). */
  phases?: Readonly<Record<string, JobPhaseName>>;
  /** Steps that run as one single step, so their phase counts no total (scope item 8). */
  singleSteps?: readonly string[];
  /** True when `results.json` holds the export outputs of the type (design 5.7). */
  exportOutputs?: boolean;
}

/**
 * The read map of this slice. A family card adds its own entry and card 9a adds the export and
 * validation entries (open points 5 and 6). A type without an entry reads its execution counts
 * only, and no phase.
 */
export const JOB_TYPE_READS: Readonly<Record<string, JobTypeRead>> =
  Object.freeze({
    deviceUpdate: Object.freeze({ resultStep: 'verifyApiData' }),
    deviceCommand: Object.freeze({ resultStep: 'pollCommands' }),
    deviceStatus: Object.freeze({ resultStep: 'verifyApiData' }),
    deviceSync: Object.freeze({ resultStep: 'updateEntityCache' }),
    userSync: Object.freeze({ resultStep: 'updateEntityCache' }),
    // Slice 9a: the export type reads its phase from its three steps and its file from the
    // `outputs` block of `results.json` (design 5.7 and scope items 3 and 8). The dialog follows the
    // job through this phase while the execution runs.
    deviceExport: Object.freeze({
      resultStep: 'buildExport',
      phases: Object.freeze({
        buildExport: 'write-rows',
        aggregateDataset: 'prepare-download',
        writeSheet: 'create-sheet',
      }),
      singleSteps: Object.freeze(['aggregateDataset', 'writeSheet']),
      exportOutputs: true,
    }),
    // Users S5-B3: a user export runs the same two steps for its CSV file. It writes no Sheet.
    userExport: Object.freeze({
      resultStep: 'buildExport',
      phases: Object.freeze({
        buildExport: 'write-rows',
        aggregateDataset: 'prepare-download',
      }),
      singleSteps: Object.freeze(['aggregateDataset']),
      exportOutputs: true,
    }),
    // Slice 9b: the import validation reads its phases from its five steps, and its source kind
    // decides the first phase (drive-read for a Drive source, else header-check). The rows live in
    // the job files, so the import facts are attached from jobConfig and results.json.
    deviceImportValidate: Object.freeze({
      resultStep: 'validateRows',
      phases: Object.freeze({
        readSource: 'header-check',
        selectStale: 'refresh',
        fetchFromApi: 'refresh',
        updateEntityCache: 'refresh',
        validateRows: 'compare',
      }),
      singleSteps: Object.freeze(['readSource']),
    }),
    // Slice 9c: the import apply type runs the steps of `deviceUpdate`, so its read entry is the
    // same single result step.
    deviceImportApply: Object.freeze({ resultStep: 'verifyApiData' }),
    // Users S5-B6: the user validation runs the same five steps as the device validation, and the
    // user change job runs the same steps as the device change job.
    userImportValidate: Object.freeze({
      resultStep: 'validateRows',
      phases: Object.freeze({
        readSource: 'header-check',
        selectStale: 'refresh',
        fetchFromApi: 'refresh',
        updateEntityCache: 'refresh',
        validateRows: 'compare',
      }),
      singleSteps: Object.freeze(['readSource']),
    }),
    userImportApply: Object.freeze({ resultStep: 'verifyApiData' }),
    // Audit card 14: both change report types read their counts from the readEntityChanges step.
    deviceChangeReport: Object.freeze({ resultStep: 'readEntityChanges' }),
    userChangeReport: Object.freeze({ resultStep: 'readEntityChanges' }),
    // Users S4-B3: both user write types read back with verifyApiData.
    userAccountAction: Object.freeze({ resultStep: 'verifyApiData' }),
    userAttributeUpdate: Object.freeze({ resultStep: 'verifyApiData' }),
  });

/** The five execution statuses that end an execution (design 4.2). */
export const TERMINAL_EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

/** The result step of one job type, or undefined for a type without a read entry. */
function resultStepOf(
  type: string | null,
  steps: readonly ExecutionStepState[],
  reads: Readonly<Record<string, JobTypeRead>>,
): ExecutionStepState | undefined {
  const name = type === null ? undefined : reads[type]?.resultStep;
  if (name === undefined) return undefined;
  return steps.find((step) => step.step_name === name);
}

/**
 * The counts that the progress block shows for one new-model job (ruling 3). A terminal
 * execution counts its own counters. Another execution counts the batch sums of the result
 * step of its type. A type without a result step, and a job without an execution, count 0.
 * The failure count is the total of the entries without a success. A skipped, cancelled,
 * unknown, or expired entry is part of it and is not a failed item (090), so the failed answer
 * subtracts the four counts. Each count is a required input, so no caller can leave one out.
 */
export function executionProgressCounts(
  input: {
    type: string | null;
    terminal: boolean;
    successCount: number;
    failureCount: number;
    skippedCount: number;
    cancelledCount: number;
    unknownCount: number;
    expiredCount: number;
    steps: readonly ExecutionStepState[];
  },
  reads: Readonly<Record<string, JobTypeRead>> = JOB_TYPE_READS,
): {
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  expired: number;
  cancelled: number;
} {
  const step = input.terminal
    ? undefined
    : resultStepOf(input.type, input.steps, reads);
  const count = (stored: number, sum: number | undefined) =>
    input.terminal ? stored : (sum ?? 0);
  const failures = count(input.failureCount, step?.failure_sum);
  const unknown = count(input.unknownCount, step?.unknown_sum);
  const skipped = count(input.skippedCount, step?.skipped_sum);
  const expired = count(input.expiredCount, step?.expired_sum);
  const cancelled = count(input.cancelledCount, step?.cancelled_sum);
  return {
    succeeded: count(input.successCount, step?.success_sum),
    failed: Math.max(0, failures - unknown - skipped - expired - cancelled),
    unknown,
    skipped,
    expired,
    cancelled,
  };
}

/** The last step of a finished execution that the phase map names, in workflow order. */
function lastNamedStep(
  steps: readonly ExecutionStepState[],
  phases: Readonly<Record<string, JobPhaseName>>,
): ExecutionStepState | undefined {
  let found: ExecutionStepState | undefined;
  for (const step of steps) {
    if (step.started_at === null || step.started_at === undefined) continue;
    if (phases[step.step_name] === undefined) continue;
    if (found === undefined || step.position > found.position) found = step;
  }
  return found;
}

/**
 * The phase of one new-model job (ruling 5). Only an export or validation action carries one,
 * as the contract refine of `jobSummarySchema` requires. A running execution names its current
 * step. A finished execution names the last started step that the map holds. A step that the map
 * does not name answers no phase.
 */
export function executionPhase(
  input: {
    type: string | null;
    action: JobAction;
    status: JobStatus;
    currentStep: string | null;
    steps: readonly ExecutionStepState[];
    /** The source kind of a validation job, from jobConfig `options.source.type`. */
    sourceType?: string | null;
  },
  reads: Readonly<Record<string, JobTypeRead>> = JOB_TYPE_READS,
): JobPhase | null {
  if (
    input.action !== 'export-devices' &&
    input.action !== 'export-users' &&
    input.action !== 'validate-device-import' &&
    input.action !== 'validate-user-import'
  )
    return null;
  const phases = input.type === null ? undefined : reads[input.type]?.phases;
  if (phases === undefined) return null;
  const step = TERMINAL_EXECUTION_STATUSES.has(input.status)
    ? lastNamedStep(input.steps, phases)
    : input.steps.find((entry) => entry.step_name === input.currentStep);
  if (step === undefined) return null;
  // The readSource phase of a validation job names the Drive read when the source is a Drive
  // file or Sheet tab (slice 9b scope item 8). Another source keeps the header check.
  const name =
    step.step_name === 'readSource' &&
    (input.sourceType === 'drive-csv' || input.sourceType === 'drive-sheet')
      ? 'drive-read'
      : phases[step.step_name];
  if (name === undefined) return null;
  // The refresh phase of a validation job reports one resumable step across the stale check and
  // the Google read: done counts the devices of finished fetchFromApi batches, and total stays
  // unknown until selectStale ends (scope item 8).
  if (
    (input.action === 'validate-device-import' ||
      input.action === 'validate-user-import') &&
    name === 'refresh'
  ) {
    const selectStale = input.steps.find(
      (entry) => entry.step_name === 'selectStale',
    );
    const fetch = input.steps.find(
      (entry) => entry.step_name === 'fetchFromApi',
    );
    const selectStaleEnded =
      selectStale !== undefined &&
      (selectStale.status === 'succeeded' ||
        selectStale.status === 'failed' ||
        selectStale.status === 'cancelled');
    const known =
      selectStaleEnded && fetch !== undefined && fetch.batch_count !== null;
    return {
      name,
      done: fetch === undefined ? 0 : fetch.success_sum + fetch.failure_sum,
      total: known ? fetch.item_total : null,
    };
  }
  // A single step runs as one batch of one item, so its phase counts no total (scope item 8).
  const single =
    input.type !== null &&
    reads[input.type]?.singleSteps?.includes(step.step_name) === true;
  return {
    name,
    done: step.items_finished,
    // A step without batches counts no total (design 4.3).
    total: single || step.batch_count === null ? null : step.item_total,
  };
}

/** The `outputs` block that `results.json` holds for a validation job (design 5.7, slice 9b). */
export const executionImportOutputsSchema = z.strictObject({
  counts: deviceImportCountsSchema,
  refresh: deviceImportRefreshSchema,
  changes: deviceImportChangeSummarySchema,
  warnings: z.number().int().min(0),
  refusal: z
    .strictObject({
      code: z.string().min(1).max(64),
      text: z.string().min(1),
    })
    .nullable(),
  source: z.strictObject({
    name: z.string().min(1).max(512),
    sizeBytes: z.number().int().min(0).nullable(),
    mode: deviceImportModeSchema,
  }),
});
export type ExecutionImportOutputs = z.infer<
  typeof executionImportOutputsSchema
>;

/** The `outputs` block that `results.json` holds for an export (design 5.7, scope item 3). */
export const executionExportOutputsSchema = z.strictObject({
  exportPath: z.string().min(1).max(1024),
  sizeBytes: z.number().int().min(0).nullable(),
  rows: z.number().int().min(0),
  columns: z.number().int().min(0),
  sheetUrl: z.url().max(2048).nullable(),
});

/** The jobConfig facts that name the export file of one job. */
export interface ExecutionExportOptions {
  purpose: JobExportPurpose;
  format: DeviceExportFormat;
}

/**
 * True when a parsed `results.json` is an object that carries the `outputs` key. A present key
 * with a null or invalid value counts, so the schema check refuses it for every status (review
 * R3 round 2). The writer always emits one object per result, so another shape is a fault.
 */
function hasExportOutputs(
  document: unknown,
): document is Record<string, unknown> {
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  )
    return false;
  return Object.prototype.hasOwnProperty.call(document, 'outputs');
}

/** The export file of one terminal export execution, as the job detail shows it. */
export interface ExecutionExportFile {
  name: string;
  format: z.infer<typeof jobExportFileFormatSchema>;
  sizeBytes: number | null;
  rows: number;
  columns: number;
  expiresAt: null;
  sheetUrl: string | null;
}

/** True for the two job types that hold a purpose and write an export file. */
export function isExportType(type: unknown): boolean {
  return type === 'deviceExport' || type === 'userExport';
}

/**
 * Read the export options of one job from its jobConfig (design 5.3 and 5.7). The purpose and the
 * format name the file and the summary of the job. A user export writes a CSV file only, so its
 * options hold no format. A missing file answers null, because a start that wrote no config still
 * holds a readable job; another read fault answers 503.
 */
export async function readExecutionExportOptions(
  store: JobFileStore,
  jobId: string,
  type: string,
): Promise<ExecutionExportOptions | null> {
  let document: unknown;
  try {
    document = await store.readJson(
      jobConfigPath(jobId),
      maximumJobConfigBytes,
    );
  } catch (error) {
    if (error instanceof JobFileNotFoundError) return null;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
  const block = z
    .object({
      options: z.object({
        purpose: jobExportPurposeSchema,
        format:
          type === 'userExport'
            ? z.literal('csv').default('csv')
            : jobExportFileFormatSchema,
      }),
    })
    .safeParse(document);
  return block.success ? block.data.options : null;
}

/**
 * Read the `outputs` block of `results.json` of one execution (ruling 6). The file sits at
 * `resultsPath(jobId, executionId)` and the read keeps the write cap of the same file. A missing
 * file, an unreadable file, or an `outputs` block outside the schema answers 503
 * `job-store-unavailable`. The file never expires (design 5.7), so `expiresAt` is null.
 *
 * A failed or cancelled execution that ended before aggregation writes a valid results file
 * without `outputs`, or no file at all. Both answer null for those statuses, so the detail still
 * opens (review R3). A completed execution without the block is a fault. A block that is present
 * but outside the schema is a fault for every status, because the file claims export outputs
 * (review R3 round 2).
 */
export async function readExecutionExportFile(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  status: string,
  options: ExecutionExportOptions | null,
  displayId: string,
  type: string,
): Promise<ExecutionExportFile | null> {
  const optional =
    status === 'failed' || status === 'cancelled' || status === 'needs-review';
  let document: unknown;
  try {
    document = await store.readJson(
      resultsPath(jobId, executionId),
      maximumResultsFileBytes,
    );
  } catch (error) {
    if (optional && error instanceof JobFileNotFoundError) return null;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
  try {
    // The writer omits `outputs` when a type has none (design 5.6), and a failed or cancelled
    // execution can end before the step that writes them. An absent block is a valid terminal
    // absence (review R3). A present block outside the schema is a store fault for every status:
    // the file claims export outputs, so the read cannot treat the claim as absence. A document
    // that is not one result object is a fault for every status as well.
    if (
      typeof document !== 'object' ||
      document === null ||
      Array.isArray(document)
    )
      throw new Error('The results file is not a job results object.');
    if (hasExportOutputs(document)) {
      const block = z
        .object({ outputs: executionExportOutputsSchema })
        .safeParse(document);
      if (!block.success)
        throw new Error('The results file holds malformed export outputs.');
      if (options === null) return null;
      const outputs = block.data.outputs;
      const id = jobDisplayIdSchema.parse(displayId);
      return {
        name:
          type === 'userExport'
            ? userExportFileName(options.purpose, id)
            : deviceExportFileName(options.purpose, id, options.format),
        format: options.format,
        sizeBytes: outputs.sizeBytes,
        rows: outputs.rows,
        columns: outputs.columns,
        expiresAt: null,
        sheetUrl: outputs.sheetUrl,
      };
    }
    if (optional) return null;
    throw new Error('The results file holds no export outputs.');
  } catch (error) {
    if (error instanceof ServiceUnavailableException) throw error;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
}

/**
 * Read the target devices of one new-model job (slice 11c Ruling 10). The list sits in the
 * `data.devices` block of `jobConfig.json`, and the read keeps the write cap of the same file.
 * The list, the header, the filters, the activity panel, and the device read no file. Each entry
 * holds one device ID key. The serial number and the path come from the `data.recorded` map, so a
 * job without a map answers null for both. A missing file, an unreadable file, an absent `data`
 * object, or a malformed `devices` or `recorded` block answers 503 `job-store-unavailable`. A
 * document whose `data` holds no `devices` key answers null, so the route answers 409
 * `job-targets-unavailable`. That test comes before the recorded values, because a user job records
 * names there.
 */
export async function readExecutionTargets(
  store: JobFileStore,
  jobId: string,
): Promise<ExecutionTarget[] | null> {
  try {
    const document = await store.readJson(
      jobConfigPath(jobId),
      maximumJobConfigBytes,
    );
    if (
      typeof document !== 'object' ||
      document === null ||
      Array.isArray(document)
    )
      throw new Error('The job config is not a job config object.');
    const data = (document as Record<string, unknown>)['data'];
    if (typeof data !== 'object' || data === null || Array.isArray(data))
      throw new Error('The job config holds no data object.');
    if (!('devices' in data)) return null;
    const recorded = recordedValuesOf(
      (data as Record<string, unknown>)['recorded'],
      recordedDeviceSchema,
    );
    const devices = (data as Record<string, unknown>)['devices'];
    if (!Array.isArray(devices))
      throw new Error('The job config devices block is not a list.');
    return devices.map((entry): ExecutionTarget => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
        throw new Error('The job config holds a malformed device entry.');
      const keys = Object.keys(entry);
      if (keys.length !== 1)
        throw new Error('The job config holds a device entry with two keys.');
      const id = keys[0];
      if (typeof id !== 'string' || id.length < 1 || id.length > 128)
        throw new Error('The job config holds an invalid device ID.');
      const value = recorded?.get(id);
      return {
        deviceId: id,
        serialNumber: value?.serialNumber ?? null,
        orgUnitPath: value?.orgUnitPath ?? null,
      };
    });
  } catch (error) {
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
}

/**
 * Attach the purpose of each new-model export row from its jobConfig, so the Jobs grid and the
 * activity read keep the export semantics of the old detail row (review R6). A row that already
 * names its purpose, and a fault of one read, leaves the summary null; the list still opens.
 */
export async function attachExecutionExportPurposes(
  store: JobFileStore,
  rows: Record<string, unknown>[],
): Promise<void> {
  for (const row of rows) {
    if (!isExportType(row['type']) || row['export_purpose'] != null) continue;
    try {
      const options = await readExecutionExportOptions(
        store,
        String(row['job_id']),
        String(row['type']),
      );
      if (options !== null) row['export_purpose'] = options.purpose;
    } catch {
      // A row without purpose keeps a null export summary in this answer.
    }
  }
}

/** The source facts of one validation job, from jobConfig `options.source` (slice 9b scope item 8). */
export interface ExecutionImportSource {
  type: string;
  name: string | null;
  sizeBytes: number | null;
  tabTitle: string | null;
}

/**
 * Read the source facts of one validation job from its jobConfig (slice 9b scope item 8). A
 * missing file answers null; another fault answers 503.
 */
export async function readExecutionImportSource(
  store: Pick<JobFileStore, 'readJson'>,
  jobId: string,
): Promise<ExecutionImportSource | null> {
  let document: unknown;
  try {
    document = await store.readJson(
      jobConfigPath(jobId),
      maximumJobConfigBytes,
    );
  } catch (error) {
    if (error instanceof JobFileNotFoundError) return null;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
  const block = z
    .object({
      options: z.object({
        source: z.object({
          type: z.string().min(1),
          name: z.string().min(1).max(255).optional(),
          sizeBytes: z.number().int().min(0).nullable().optional(),
          tabTitle: z.string().min(1).max(255).nullable().optional(),
        }),
      }),
    })
    .safeParse(document);
  if (!block.success) return null;
  const source = block.data.options.source;
  return {
    type: source.type,
    name: source.name ?? null,
    sizeBytes: source.sizeBytes ?? null,
    tabTitle: source.tabTitle ?? null,
  };
}

/**
 * Read the source type of one validation job from its jobConfig (slice 9b scope item 8). A
 * missing file answers null; another fault answers 503.
 */
export async function readExecutionImportSourceType(
  store: Pick<JobFileStore, 'readJson'>,
  jobId: string,
): Promise<string | null> {
  const source = await readExecutionImportSource(store, jobId);
  return source === null ? null : source.type;
}

/**
 * Read the `outputs` block of `results.json` of one validation execution. A failed, cancelled, or
 * needs-review execution may hold no block; a completed execution without one is a fault.
 */
export async function readExecutionImportOutputs(
  store: Pick<JobFileStore, 'readJson'>,
  jobId: string,
  executionId: string,
  status: string,
): Promise<ExecutionImportOutputs | null> {
  const optional = status !== 'completed' && status !== 'completed-with-errors';
  let document: unknown;
  try {
    document = await store.readJson(
      resultsPath(jobId, executionId),
      maximumResultsFileBytes,
    );
  } catch (error) {
    if (optional && error instanceof JobFileNotFoundError) return null;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  )
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  if (!Object.prototype.hasOwnProperty.call(document, 'outputs')) {
    if (optional) return null;
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  }
  const block = z
    .object({ outputs: executionImportOutputsSchema })
    .safeParse(document);
  if (!block.success)
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  return block.data.outputs;
}

/**
 * Read the `outputs` block of `results.json` of one user validation execution. The shape is
 * `userImportOutputsSchema`, whose `counts` can be null. A failed, cancelled, or needs-review
 * execution may hold no block; a completed execution without one is a fault.
 */
export async function readExecutionUserImportOutputs(
  store: Pick<JobFileStore, 'readJson'>,
  jobId: string,
  executionId: string,
  status: string,
): Promise<UserImportOutputs | null> {
  const optional = status !== 'completed' && status !== 'completed-with-errors';
  let document: unknown;
  try {
    document = await store.readJson(
      resultsPath(jobId, executionId),
      maximumResultsFileBytes,
    );
  } catch (error) {
    if (optional && error instanceof JobFileNotFoundError) return null;
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  )
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  if (!Object.prototype.hasOwnProperty.call(document, 'outputs')) {
    if (optional) return null;
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  }
  const block = z
    .object({ outputs: userImportOutputsSchema })
    .safeParse(document);
  if (!block.success)
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  return block.data.outputs;
}

/**
 * Attach the source type and the terminal outputs of each new-model validation row, so the Jobs
 * grid, the activity read, and the job header build the import summary without touching an old
 * detail row (slice 9b scope item 8). A read fault leaves the facts null; the list still opens.
 */
export async function attachExecutionImportFacts(
  store: JobFileStore,
  rows: Record<string, unknown>[],
): Promise<void> {
  for (const row of rows) {
    const type = row['type'];
    const device = type === 'deviceImportValidate';
    const user = type === 'userImportValidate';
    if (!device && !user) continue;
    try {
      const source = await readExecutionImportSource(
        store,
        String(row['job_id']),
      );
      if (source !== null) {
        row['import_source_type'] = source.type;
        row['import_source'] = source;
      }
    } catch {
      // A row without source facts keeps the header-check phase and no source blocks.
    }
    const executionId = row['execution_id'];
    const status = String(row['execution_status'] ?? '');
    if (
      executionId === null ||
      executionId === undefined ||
      !TERMINAL_EXECUTION_STATUSES.has(status)
    )
      continue;
    try {
      const outputs = device
        ? await readExecutionImportOutputs(
            store,
            String(row['job_id']),
            String(executionId),
            status,
          )
        : await readExecutionUserImportOutputs(
            store,
            String(row['job_id']),
            String(executionId),
            status,
          );
      if (outputs !== null) row['import_outputs'] = outputs;
    } catch {
      // A row without outputs keeps the zero summary in this answer.
    }
  }
}

/**
 * Read the Deprovision reason of one new-model job (eng-lead ruling E1). The reason sits in the
 * `options` block of `jobConfig.json`, and the read keeps the write cap of the same file. The
 * list, the header, the filters, and the activity panel read no file. A missing file, an
 * unreadable file, or a missing or invalid reason answers 503 `job-store-unavailable`. The
 * response contract requires a reason for a Deprovision job and none for another job.
 */
export async function readExecutionDeprovisionReason(
  store: JobFileStore,
  jobId: string,
): Promise<DeprovisionReason> {
  try {
    const document = await store.readJson(
      jobConfigPath(jobId),
      maximumJobConfigBytes,
    );
    const block = z
      .object({
        options: z.object({ deprovisionReason: deprovisionReasonSchema }),
      })
      .safeParse(document);
    if (!block.success)
      throw new Error('The job config holds no deprovision reason.');
    return block.data.options.deprovisionReason;
  } catch (error) {
    throw new ServiceUnavailableException(
      { reason: 'job-store-unavailable' },
      { cause: error },
    );
  }
}

/**
 * Attach the step states of the latest executions of one answer, in one query (ruling 3). The
 * read joins `cc.jobs` and applies the job visibility rule, as every execution read does (ruling 8).
 * Each row carries the item total, the finished items, and the six batch sums of its step. The
 * caller passes the rows method of its own database handle.
 */
export async function attachExecutionSteps(
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<Record<string, unknown>[]>,
  actor: readonly [string, number],
  customerId: string,
  page: Record<string, unknown>[],
): Promise<void> {
  const ids = page
    .filter((row) => row['type'] !== null && row['execution_id'] != null)
    .map((row) => String(row['execution_id']));
  if (ids.length === 0) return;
  const steps = await query(
    `SELECT s.execution_id, s.step_name, s.position, s.status, s.batch_count, s.started_at,
      COALESCE(b.item_total,0)::int AS item_total,
      COALESCE(b.items_finished,0)::int AS items_finished,
      COALESCE(b.success_sum,0)::int AS success_sum,
      COALESCE(b.failure_sum,0)::int AS failure_sum,
      COALESCE(b.skipped_sum,0)::int AS skipped_sum,
      COALESCE(b.cancelled_sum,0)::int AS cancelled_sum,
      COALESCE(b.unknown_sum,0)::int AS unknown_sum,
      COALESCE(b.expired_sum,0)::int AS expired_sum
      FROM cc.job_execution_steps s
      JOIN cc.job_executions e ON e.execution_id=s.execution_id
      JOIN cc.jobs j ON j.job_id=e.job_id
      LEFT JOIN LATERAL (
        SELECT sum(b.item_count)::int AS item_total,
          sum(b.item_count) FILTER (WHERE b.status IN ('succeeded','failed','cancelled'))::int
            AS items_finished,
          sum(b.success_count)::int AS success_sum,
          sum(b.failure_count)::int AS failure_sum,
          sum(b.skipped_count)::int AS skipped_sum,
          sum(b.cancelled_count)::int AS cancelled_sum,
          sum(b.unknown_count)::int AS unknown_sum,
          sum(b.expired_count)::int AS expired_sum
        FROM cc.job_execution_batches b
        WHERE b.execution_id=s.execution_id AND b.step_name=s.step_name) b ON true
      WHERE s.execution_id=ANY($4::uuid[]) AND j.customer_id=$3
        AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
      ORDER BY s.execution_id, s.position, s.step_name`,
    [actor[0], actor[1], customerId, ids],
  );
  const byExecution = new Map<string, Record<string, unknown>[]>();
  for (const step of steps) {
    const key = String(step['execution_id']);
    const list = byExecution.get(key);
    if (list === undefined) byExecution.set(key, [step]);
    else list.push(step);
  }
  for (const row of page)
    if (row['type'] !== null && row['execution_id'] != null)
      row['execution_steps'] =
        byExecution.get(String(row['execution_id'])) ?? [];
}
