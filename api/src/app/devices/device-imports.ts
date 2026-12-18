import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as z from 'zod';
import {
  DEVICE_ACTION_PERMISSIONS,
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_IMPORT_FAILED_OUTCOMES,
  DEVICE_IMPORT_NOT_RUN_TEXTS,
  DEVICE_IMPORT_REPORT_PAGE_SIZE,
  createCsvReader,
  createCsvWriter,
  deprovisionReasonSchema,
  deviceEditEscapeCell,
  deviceEditUnescapeCell,
  deviceImportChangeSummarySchema,
  deviceImportCountsSchema,
  deviceImportModeSchema,
  deviceImportNotRunReasonSchema,
  deviceImportPlanCancelAnswerSchema,
  deviceImportReceiptSchema,
  deviceImportReportLineSchema,
  deviceImportReportSchema,
  deviceStatusActionSchema,
  deviceUpdateFieldSchema,
  googleDriveImportReceiptSchema,
  isAuthorized,
  jobImportPlanSchema,
  matchDeviceEditHeaders,
  type Action,
  type CsvRecord,
  type DeviceDriveSourceType,
  type DeviceEditColumnKey,
  type DeviceImportChange,
  type DeviceImportChangeSummary,
  type DeviceImportCounts,
  type DeviceImportMode,
  type DeviceImportNotRun,
  type DeviceImportNotRunReason,
  type DeviceImportPlanCancelAnswer,
  type DeviceImportPlanCancelRequest,
  type DeviceImportReceipt,
  type DeviceImportReport,
  type DeviceImportReportLine,
  type DeviceImportReportQuery,
  type DeviceImportReportView,
  type DeviceStatusAction,
  type DeviceSyncState,
  type DeviceUpdateField,
  type GoogleDriveImportReceipt,
  type GoogleDriveImportRequest,
  type JobImportPlan,
  type JobOutcome,
  type JobPerson,
  type SessionResponse,
} from '@campus/application-contracts';
import type { JobDetailReads } from '../jobs/job-detail-reads';
import { measuredAt } from './device-updates';
import {
  JobFileNotFoundError,
  batchResultsPath,
  jobConfigPath,
  stepIndexPath,
  uploadPath,
  type JobFileStore,
} from '@campus/job-files';
import {
  DefiniteOrchestrationUnavailable,
  MAXIMUM_JOB_RESULTS_BYTES,
  type JobCreation,
  type JobStart,
  type JobStartInput,
} from '../jobs/job-start';
import {
  TERMINAL_EXECUTION_STATUSES,
  maximumJobConfigBytes,
  readExecutionImportOutputs,
  type ExecutionImportOutputs,
} from '../jobs/job-execution-reads';

/**
 * The API side of one validation job
 * (`docs/superpowers/specs/2026-10-28-device-export-import-design.md`, sections 1, 4, 6, and 8).
 * `POST /api/devices/imports` streams the uploaded file into the store and creates the job. The
 * report, the rejected file, the plan cancel, and the revalidation read the job, its report tables,
 * and its plan.
 */

/** The import display ID of the job routes. Another prefix names no validation job. */
const importDisplayId = /^IMP-\d{3,}$/;

/** A job holds a report in these two states. A running, failed, or cancelled job holds none. */
const REPORT_STATUSES: readonly string[] = [
  'completed',
  'completed-with-errors',
];

/** Every import request checks these actions at the connected customer's district scope. */
export const DEVICE_IMPORT_ACTIONS: readonly Action[] = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
];

/** A rejected-rows download checks the job visibility and this read action (design section 1). */
export const DEVICE_IMPORT_DOWNLOAD_ACTIONS: readonly Action[] = [
  'devices:read',
];

/** The status actions whose permission the job row records (design section 6, step 1). */
export const DEVICE_IMPORT_STATUS_ACTIONS: readonly DeviceStatusAction[] = [
  'disable',
  'reenable',
  'deprovision',
];

/** The query of `POST /api/devices/imports`. The file itself is the body (design section 4). */
export const deviceImportUploadQuerySchema = z.strictObject({
  mode: deviceImportModeSchema,
  name: z.string().min(1).max(255),
});
export type DeviceImportUploadQuery = z.output<
  typeof deviceImportUploadQuerySchema
>;

/** The body of the revalidation route: an empty strict object (design section 1). */
export const deviceImportEmptyBodySchema = z.strictObject({});

interface QueryResult {
  rows: Record<string, unknown>[];
}
export interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface ImportsDatabase {
  connection: QueryClient;
  /** One transaction of the import routes. Execute runs every step of section 7 in it. */
  transaction<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
}
/** The job file store calls of the import routes (design 5.1 and 5.6). */
export type ImportFiles = Pick<
  JobFileStore,
  'openRead' | 'readJson' | 'exists' | 'write'
>;

/**
 * The production job file store, built on demand. The store opens its root on the first call, so an
 * API instance without a configured artifacts location still starts, and only the import call that
 * needs the store fails (503 `storage-unavailable`).
 */
export function importFiles(
  location: string,
  store: (location: string) => Promise<JobFileStore>,
): ImportFiles {
  let opened: Promise<JobFileStore> | undefined;
  const current = (): Promise<JobFileStore> => {
    opened ??= store(location).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    openRead: async (path) => (await current()).openRead(path),
    readJson: async (path, maxBytes) =>
      (await current()).readJson(path, maxBytes),
    exists: async (path) => (await current()).exists(path),
    write: async (path, source, maxBytes) =>
      (await current()).write(path, source, maxBytes),
  };
}

/** The start seam of the import routes: the job row, the jobConfig, and the Kestra start. */
export type ImportsStart = Pick<JobStart, 'create' | 'launch'>;

/** The import type of the job execution pattern (design 7.2 row `deviceImportValidate`). */
export const IMPORT_JOB_TYPE = 'deviceImportValidate';

/** The upload cap that the card keeps (owner answer 1). The route enforces it on the stream. */
export const MAXIMUM_IMPORT_BYTES = 1 << 30;

/** The facts of one Drive import source, as the route stores them (design section 7). */
export interface DeviceImportDriveSource {
  /** The verified sign-in subject that the worker mints its token for. */
  subject: string;
  sourceType: DeviceDriveSourceType;
  /** The file name that Drive answered, never a browser value. */
  name: string;
  /** The byte size that Drive answered. A Google Sheet answers no size, so the job stores zero. */
  sizeBytes: number;
  /** The current title of the chosen tab. A CSV file carries none. */
  tabTitle: string | null;
}

/** The Drive read of one import route (design section 7). */
export interface ImportsDrive {
  importSource(
    session: SessionResponse,
    cookie: string | undefined,
    current: DeviceSyncState,
    request: GoogleDriveImportRequest,
  ): Promise<DeviceImportDriveSource>;
}

/** One rejected-rows CSV file, ready to stream. */
export interface DeviceImportRejectedFile {
  name: string;
  chunks: AsyncIterable<Buffer>;
}

/** The import report reads of the detail table (card B9b item 4). */
export type DeviceImportReportReads = Pick<JobDetailReads, 'importReport'>;

/**
 * The job, its detail row, its plan, and the caller's visibility, in one statement. The customer
 * predicate keeps another customer's display ID out of the answer, so the caller reads a missing
 * job.
 */
const jobSql = `SELECT j.job_id,j.display_id,j.status,i.mode,i.source_name,i.source_size_bytes,
  i.rows_read,i.unchanged,i.no_change_needed,i.proposed,i.rejected,i.stale_devices_read,
  i.oldest_observed_at,i.plan_id,i.plan_revision,i.plan_state,i.plan_expires_at,i.plan_changed_at,
  i.status_permissions,
  p.id AS plan_changed_by_id,p.display_name AS plan_changed_by_name,
  cc.job_visible($1,$2,$3,j.requested_by) AS visible
  FROM cc.jobs j JOIN cc.device_import_jobs i ON i.job_id=j.job_id
  LEFT JOIN cc.application_principals p ON p.id=i.plan_changed_by
  WHERE j.customer_id=$3 AND j.display_id=$4 AND j.kind='device-import'`;

/**
 * The header of one visible job of the connected customer in the job execution pattern (040). The
 * type tells the new-model path from the old one.
 */
const jobHeaderSql = `SELECT j.job_id,j.display_id,j.type,j.action,j.status,
  cc.job_visible($3,$4,$1,j.requested_by) AS visible
  FROM cc.jobs j WHERE j.customer_id=$1 AND j.display_id=$2 AND j.kind='device-import'`;

/** The report, plan, and execution facts of one new-model validation job (migration 047). */
const readImportJobSql = 'SELECT cc.read_import_job($1,$2,$3,$4) AS result';

/** The plan cancel of one new-model validation job (migration 047). */
const cancelImportPlanSql =
  'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result';

/** The serial numbers of the devices on one page of the proposed view. */
const importDeviceSerialSql = `SELECT device_id,left(serial_number,256) AS serial_number
  FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])`;

const cancelPlanSql =
  'SELECT cc.cancel_device_import_plan($1,$2,$3,$4,$5,$6) AS result';

/** The person behind one plan change. The plan columns keep the principal ID alone. */
const planPersonSql =
  'SELECT p.id,p.display_name FROM cc.application_principals p WHERE p.id=$1';

/** The field changes and the status actions of one report (state 13). */
const changeSummarySql = `SELECT count(*) FILTER (WHERE change_type='field')::integer AS field_changes,
  count(DISTINCT device_id) FILTER (WHERE change_type='field')::integer AS field_change_devices,
  count(*) FILTER (WHERE change_type='status' AND status_action='disable')::integer AS disable,
  count(*) FILTER (WHERE change_type='status' AND status_action='reenable')::integer AS reenable,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('reason',d.reason,'devices',d.devices) ORDER BY d.reason)
    FROM (SELECT deprovision_reason AS reason,count(*)::integer AS devices
      FROM cc.device_import_changes WHERE job_id=$1 AND change_type='status'
        AND status_action='deprovision' GROUP BY deprovision_reason) d),'[]'::jsonb) AS deprovision
  FROM cc.device_import_changes WHERE job_id=$1`;

/** True when one import links a job with a `batch_count` (card B9b items 3 and 4). */
const pipelineImportSql = `SELECT EXISTS(
    SELECT 1 FROM cc.device_import_changes c
    JOIN cc.jobs j ON j.job_id=c.linked_job_id
    WHERE c.job_id=$1 AND c.linked_job_id IS NOT NULL AND j.batch_count IS NOT NULL
  ) AS pipeline`;

/** One change line, joined with its device and the job that runs it (design section 8). The
 * statement pages in source-row and ordinal order, so every page of a view is stable. Card B10a
 * removes the operation read, so an outcome reads null. */
const changeLineSql = `SELECT c.source_row,c.device_id,left(d.serial_number,256) AS serial_number,
  c.change_type,c.field,c.mode,c.status_action,c.deprovision_reason,c.current_value,c.new_value,
  c.not_run_reason,j.display_id AS linked_display_id,c.operation_number,NULL::text AS operation_status
  FROM cc.device_import_changes c
  LEFT JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=c.device_id
  LEFT JOIN cc.jobs j ON j.job_id=c.linked_job_id
  WHERE c.job_id=$2
  ORDER BY c.source_row,c.ordinal LIMIT $3 OFFSET $4`;

/**
 * The Failed tab of an import that does not run through the pipeline. Such an import links no job
 * and holds no operation outcome, so the view answers no line (card B10a item 5).
 */
const failedLineSql = `SELECT c.source_row,c.device_id,left(d.serial_number,256) AS serial_number,
  c.change_type,c.field,c.mode,c.status_action,c.deprovision_reason,c.current_value,c.new_value,
  c.not_run_reason,j.display_id AS linked_display_id,c.operation_number,NULL::text AS operation_status
  FROM cc.device_import_changes c
  LEFT JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=c.device_id
  LEFT JOIN cc.jobs j ON j.job_id=c.linked_job_id
  WHERE c.job_id=$2 AND false
  ORDER BY c.source_row,c.ordinal LIMIT $3 OFFSET $4`;

const rejectedLineSql = `SELECT r.source_row,left(r.device_id_cell,128) AS device_id,r.column_name,
  r.submitted_value,r.reason,left(r.template_cells[2],256) AS serial_number
  FROM cc.device_import_rejections r WHERE r.job_id=$1
  ORDER BY r.source_row,r.ordinal LIMIT $2 OFFSET $3`;

const warningLineSql = `SELECT w.source_row,w.device_id,w.warning FROM cc.device_import_warnings w
  WHERE w.job_id=$1 ORDER BY w.ordinal LIMIT $2 OFFSET $3`;

/** One source row of the rejected file: its ten template cells and every reason of the row. */
const rejectedFileSql = `SELECT r.source_row,
  (SELECT rr.template_cells FROM cc.device_import_rejections rr WHERE rr.job_id=r.job_id
    AND rr.source_row=r.source_row AND rr.template_cells IS NOT NULL ORDER BY rr.ordinal LIMIT 1)
    AS template_cells,
  string_agg(r.reason,'; ' ORDER BY r.ordinal) AS reasons
  FROM cc.device_import_rejections r WHERE r.job_id=$1
  GROUP BY r.job_id,r.source_row ORDER BY r.source_row LIMIT $2 OFFSET $3`;

/** The rows of one rejected-file page. */
const REJECTED_FILE_PAGE = 1_000;

/** The stored operation status of each outcome that the API shows (design section 8). */
const OPERATION_OUTCOMES: Readonly<Record<string, JobOutcome>> = Object.freeze({
  pending: 'pending',
  dispatched: 'pending',
  issued: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
  unknown: 'unknown',
  skipped: 'skipped',
  expired: 'expired',
  cancelled: 'cancelled',
});

/** The outcome of one operation status. A null status names a change that no operation ran. */
function operationOutcome(status: unknown): JobOutcome | null {
  if (status === null || status === undefined) return null;
  const outcome = OPERATION_OUTCOMES[String(status)];
  if (!outcome)
    throw new Error(`The operation status ${String(status)} is unknown.`);
  return outcome;
}

/** A stored text value, or null for a column that holds no value. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Parse an upload query. A refused query names its first issue, as the export route does. */
export function deviceImportUploadInput(
  query: unknown,
): DeviceImportUploadQuery {
  const parsed = deviceImportUploadQuerySchema.safeParse(query);
  if (!parsed.success)
    throw new BadRequestException({
      reason: 'invalid-import',
      message: parsed.error.issues[0]?.message ?? 'The request is invalid.',
    });
  return parsed.data;
}

/** The jobConfig source of a new-model job, as the routes read it. */
interface ImportSourceOptions {
  type: string;
  path?: string;
  name: string;
  sizeBytes: number | null;
}

/** Parse the source block of a new-model jobConfig. A malformed source answers 503. */
function sourceOf(
  options: Readonly<Record<string, unknown>>,
): ImportSourceOptions {
  const parsed = z
    .object({
      type: z.string().min(1),
      path: z.string().min(1).optional(),
      name: z.string().min(1),
      sizeBytes: z.number().int().min(0).nullable(),
    })
    .safeParse(options['source']);
  if (!parsed.success)
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  return parsed.data;
}

/** The apply job pointer of an executed plan (slice 9c, `cc.read_import_job`). */
const readImportApplyJobSchema = z.object({
  jobId: z.uuid(),
  displayId: z.string().min(1),
  targetCount: z.number().int().min(0),
});
export type ImportApplyPointer = z.infer<typeof readImportApplyJobSchema>;

/** The stored facts of one new-model import job as `cc.read_import_job` answers them. */
export const readImportJobSchema = z.object({
  jobId: z.uuid(),
  displayId: z.string(),
  visible: z.literal(true),
  action: z.string(),
  execution: z
    .object({
      executionId: z.uuid(),
      status: z.string(),
      finishedAt: z.unknown(),
    })
    .nullable(),
  plan: z
    .object({
      planId: z.uuid(),
      revision: z.number().int(),
      state: z.string(),
      expiresAt: z.unknown(),
      changedBy: z.uuid().nullable(),
      changedByDisplayName: z.string().nullable(),
      changedAt: z.unknown(),
    })
    .nullable(),
  /** The apply job of an executed plan, or null before Execute. */
  applyJob: readImportApplyJobSchema.nullable().optional(),
});
export type StoredImportJob = z.infer<typeof readImportJobSchema>;

/** One rejection reason of the parse or compare pass. */
const rejectionReasonSchema = z.object({
  column: z.string().min(1).nullable(),
  submittedValue: z.string().nullable(),
  reason: z.string().min(1),
});
type RejectionReasonValue = z.infer<typeof rejectionReasonSchema>;

/** One change line of a compared row, as `validateRows` writes it. */
export const changeLineSchema = z.object({
  changeType: z.enum(['field', 'status']),
  field: deviceUpdateFieldSchema.optional(),
  mode: z.enum(['replace', 'clear', 'move']).optional(),
  action: deviceStatusActionSchema.optional(),
  reason: z.string().nullable().optional(),
  currentValue: z.string().nullable(),
  newValue: z.string().nullable(),
});
export type ChangeLineValue = z.infer<typeof changeLineSchema>;

/** The parse-pass counts of `readSource`; the rows stream in its record file (review R10). */
const sourceEntrySchema = z.object({
  rows: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  candidates: z.number().int().min(0),
  rejected: z.number().int().min(0),
  rejectedReasons: z.number().int().min(0),
  warnings: z.number().int().min(0),
  records: z.string().min(1).max(1024),
});
type SourceEntryValue = z.infer<typeof sourceEntrySchema>;

/** One streamed record of the parse pass. */
const sourceRecordSchema = z.discriminatedUnion('k', [
  z.object({
    k: z.literal('warning'),
    row: z.number().int().nullable(),
    deviceId: z.string().nullable(),
    warning: z.string(),
  }),
  z.object({
    k: z.literal('rejected'),
    row: z.number().int().min(2),
    deviceIdCell: z.string(),
    reasons: z.array(rejectionReasonSchema),
  }),
  z.object({
    k: z.literal('candidate'),
    deviceId: z.string(),
    row: z.number().int().min(2),
    cells: z.array(z.string()).length(10),
  }),
]);
type SourceRecordValue = z.infer<typeof sourceRecordSchema>;

/** One success item of `validateRows` batchResults. */
const validateSuccessSchema = z.object({
  row: z.number().int().min(2),
  lines: z.array(changeLineSchema),
  warnings: z.array(z.string()),
  read: z.boolean().optional(),
  observedAt: z.string().nullable().optional(),
});

/** One failure item of `validateRows` batchResults. */
const validateFailureSchema = z.object({
  error: z.literal('row-rejected'),
  row: z.number().int().min(2),
  reasons: z.array(rejectionReasonSchema),
  read: z.boolean().optional(),
  observedAt: z.string().nullable().optional(),
});

/** One batchResults file of `validateRows`. */
export const validateBatchSchema = z.object({
  success: z.array(z.record(z.string(), validateSuccessSchema)),
  failure: z.array(z.record(z.string(), validateFailureSchema)),
});
export type ValidateBatchValue = z.infer<typeof validateBatchSchema>;

/** The `validateRows` step index: one proposed change-line count per batch (slice 9b, G19). */
const proposedIndexSchema = z.strictObject({
  version: z.literal(1),
  proposedLines: z.array(z.number().int().min(0)),
});

/** The CHG jobConfig that Execute writes (slice 9c Rulings 3 and 4). */
const applyConfigSchema = z.object({
  batchSize: z.number().int().min(1),
  options: z.object({
    notRun: z
      .record(z.string(), z.record(z.string(), deviceImportNotRunReasonSchema))
      .optional(),
  }),
  data: z.object({
    devices: z.array(z.record(z.string(), z.unknown())),
  }),
});

/** One batchResults file of `verifyApiData` of the CHG job. */
const verifyBatchSchema = z.object({
  success: z.array(z.record(z.string(), z.unknown())),
  failure: z.array(z.record(z.string(), z.record(z.string(), z.unknown()))),
});
type VerifyEntry = { ok: true } | { ok: false; value: Record<string, unknown> };

/** The not-run reasons that answer the `excluded` count of the Execute answer. */
const STATUS_EXCLUSION_REASONS: ReadonlySet<DeviceImportNotRunReason> = new Set(
  [
    'status-unknown',
    'device-deprovisioned',
    'device-active',
    'device-disabled',
  ],
);

/** The facts of one executed plan that the report and the detail derive from its CHG files. */
export interface ImportApplyFacts {
  readonly applyJobId: string;
  readonly applyDisplayId: string;
  readonly batchSize: number;
  readonly operationNumbers: ReadonlyMap<string, number>;
  readonly notRun: ReadonlyMap<
    string,
    ReadonlyMap<string, DeviceImportNotRunReason>
  >;
  readonly executionId: string | null;
  readonly executionStatus: string | null;
}

/** The report facts of one proposed change after Execute. */
export interface ApplyChangeState {
  readonly notRun: DeviceImportNotRun | null;
  readonly jobDisplayId: string | null;
  readonly operationNumber: number | null;
  readonly outcome: JobOutcome | null;
}

/** One failed proposed change of the failed view after Execute. */
interface FailedChange {
  row: number;
  deviceId: string;
  line: ChangeLineValue;
  state: ApplyChangeState & { outcome: JobOutcome };
}

/** The counts of one executed plan by the outcome of the change. */
export interface ImportExecutionCounts {
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  expired: number;
  cancelled: number;
  pending: number;
  notRun: number;
}

/** The service-unavailable fault of one job store read or write. */
export function storeFaultOf(error: unknown): ServiceUnavailableException {
  if (error instanceof ServiceUnavailableException) return error;
  return new ServiceUnavailableException(
    { reason: 'job-store-unavailable' },
    { cause: error },
  );
}

/** The CHG jobConfig of one apply job: its batch size, item order, and not-run changes. */
async function readApplyConfig(
  files: Pick<JobFileStore, 'readJson'>,
  applyJobId: string,
): Promise<{
  batchSize: number;
  operationNumbers: Map<string, number>;
  notRun: Map<string, Map<string, DeviceImportNotRunReason>>;
}> {
  let document: unknown;
  try {
    document = await files.readJson(
      jobConfigPath(applyJobId),
      maximumJobConfigBytes,
    );
  } catch (error) {
    throw storeFaultOf(error);
  }
  const parsed = applyConfigSchema.safeParse(document);
  if (!parsed.success) throw storeFaultOf(parsed.error);
  const operationNumbers = new Map<string, number>();
  parsed.data.data.devices.forEach((item, index) => {
    const keys = Object.keys(item);
    if (keys.length !== 1)
      throw storeFaultOf(new Error('The apply job item names no one device.'));
    operationNumbers.set(keys[0] as string, index + 1);
  });
  const notRun = new Map<string, Map<string, DeviceImportNotRunReason>>();
  for (const [deviceId, changes] of Object.entries(
    parsed.data.options.notRun ?? {},
  ))
    notRun.set(deviceId, new Map(Object.entries(changes)));
  return { batchSize: parsed.data.batchSize, operationNumbers, notRun };
}

/**
 * Load the report facts of one executed plan: the CHG jobConfig and the latest execution of the
 * CHG job. The jobConfig holds the operation numbers, the not-run changes, and the batch size; the
 * execution status decides whether a missing verify entry is `pending` or `skipped`.
 */
export async function loadImportApplyFacts(
  source: QueryClient,
  files: Pick<JobFileStore, 'readJson'>,
  apply: { jobId: string; displayId: string },
): Promise<ImportApplyFacts> {
  const config = await readApplyConfig(files, apply.jobId);
  const row = (
    await source.query(
      'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
      [apply.jobId],
    )
  ).rows[0];
  return {
    applyJobId: apply.jobId,
    applyDisplayId: apply.displayId,
    batchSize: config.batchSize,
    operationNumbers: config.operationNumbers,
    notRun: config.notRun,
    executionId: row === undefined ? null : String(row['execution_id']),
    executionStatus: row === undefined ? null : String(row['status']),
  };
}

/** The conflicts and excluded changes of one `options.notRun`, as the Execute answer counts them. */
export function importNotRunCounts(
  notRun: ReadonlyMap<string, ReadonlyMap<string, DeviceImportNotRunReason>>,
): { conflicts: number; excluded: number } {
  let conflicts = 0;
  let excluded = 0;
  for (const changes of notRun.values())
    for (const reason of changes.values()) {
      if (reason === 'changed-after-validation') conflicts += 1;
      else if (STATUS_EXCLUSION_REASONS.has(reason)) excluded += 1;
    }
  return { conflicts, excluded };
}

/** One batchResults file of `validateRows`, or null when the batch wrote none. */
export async function readImportValidationBatch(
  files: Pick<JobFileStore, 'readJson'>,
  jobId: string,
  executionId: string,
  batch: number,
): Promise<ValidateBatchValue | null> {
  let document: unknown;
  try {
    document = await files.readJson(
      batchResultsPath(jobId, executionId, 'validateRows', batch),
      MAXIMUM_JOB_RESULTS_BYTES,
    );
  } catch (error) {
    if (error instanceof JobFileNotFoundError) return null;
    throw storeFaultOf(error);
  }
  const parsed = validateBatchSchema.safeParse(document);
  if (!parsed.success) throw storeFaultOf(parsed.error);
  return parsed.data;
}

/** The `validateRows` step index: one proposed change-line count per batch (slice 9b, G19). */
export async function readProposedLineCounts(
  files: Pick<JobFileStore, 'readJson'>,
  jobId: string,
  executionId: string,
): Promise<number[]> {
  let document: unknown;
  try {
    document = await files.readJson(
      stepIndexPath(jobId, executionId, 'validateRows'),
      MAXIMUM_JOB_RESULTS_BYTES,
    );
  } catch (error) {
    throw storeFaultOf(error);
  }
  const parsed = proposedIndexSchema.safeParse(document);
  if (!parsed.success) throw storeFaultOf(parsed.error);
  return parsed.data.proposedLines;
}

/** Every proposed change line of one validation execution, in source row and line order. */
export async function* importProposedLines(
  files: Pick<JobFileStore, 'readJson'>,
  jobId: string,
  executionId: string,
): AsyncGenerator<{ row: number; deviceId: string; line: ChangeLineValue }> {
  for (let batch = 0; ; batch += 1) {
    const document = await readImportValidationBatch(
      files,
      jobId,
      executionId,
      batch,
    );
    if (document === null) return;
    for (const item of document.success)
      for (const [deviceId, value] of Object.entries(item))
        for (const line of value.lines)
          yield { row: value.row, deviceId, line };
  }
}

/** The verify entries of one CHG batch, read once per report request. */
async function verifyEntriesOf(
  files: Pick<JobFileStore, 'readJson'>,
  facts: ImportApplyFacts,
  cache: Map<number, Map<string, VerifyEntry> | null>,
  batch: number,
): Promise<Map<string, VerifyEntry> | null> {
  if (cache.has(batch)) return cache.get(batch) ?? null;
  if (facts.executionId === null) {
    cache.set(batch, null);
    return null;
  }
  let document: unknown;
  try {
    document = await files.readJson(
      batchResultsPath(
        facts.applyJobId,
        facts.executionId,
        'verifyApiData',
        batch,
      ),
      MAXIMUM_JOB_RESULTS_BYTES,
    );
  } catch (error) {
    if (error instanceof JobFileNotFoundError) {
      cache.set(batch, null);
      return null;
    }
    throw storeFaultOf(error);
  }
  const parsed = verifyBatchSchema.safeParse(document);
  if (!parsed.success) throw storeFaultOf(parsed.error);
  const entries = new Map<string, VerifyEntry>();
  for (const item of parsed.data.success)
    for (const deviceId of Object.keys(item))
      entries.set(deviceId, { ok: true });
  for (const item of parsed.data.failure)
    for (const [deviceId, value] of Object.entries(item))
      entries.set(deviceId, { ok: false, value });
  cache.set(batch, entries);
  return entries;
}

/** The outcome of one change from the verify entry of its batch (scope item 7). */
function verifiedOutcome(
  entry: VerifyEntry | undefined,
  changeType: 'field' | 'status',
  finished: boolean,
): JobOutcome {
  if (entry === undefined) return finished ? 'skipped' : 'pending';
  if (entry.ok) return 'succeeded';
  const parts = entry.value['parts'];
  const code =
    typeof parts === 'object' && parts !== null && !Array.isArray(parts)
      ? (parts as Record<string, unknown>)[
          changeType === 'field' ? 'fields' : 'status'
        ]
      : undefined;
  if (code === 'succeeded' || code === 'unknown' || code === 'cancelled')
    return code;
  return 'failed';
}

/** One proposed change after Execute: its not-run reason or its CHG outcome. */
async function applyChangeOutcome(
  files: Pick<JobFileStore, 'readJson'>,
  facts: ImportApplyFacts,
  cache: Map<number, Map<string, VerifyEntry> | null>,
  deviceId: string,
  line: ChangeLineValue,
): Promise<ApplyChangeState> {
  const key = line.changeType === 'field' ? (line.field ?? '') : 'status';
  const reason = facts.notRun.get(deviceId)?.get(key);
  if (reason !== undefined)
    return {
      notRun: { reason, text: DEVICE_IMPORT_NOT_RUN_TEXTS[reason] },
      jobDisplayId: null,
      operationNumber: null,
      outcome: null,
    };
  const operationNumber = facts.operationNumbers.get(deviceId);
  if (operationNumber === undefined)
    throw storeFaultOf(
      new Error('The CHG jobConfig holds no item for one proposed device.'),
    );
  const batch = Math.floor((operationNumber - 1) / facts.batchSize);
  const entries = await verifyEntriesOf(files, facts, cache, batch);
  const finished =
    facts.executionStatus !== null &&
    TERMINAL_EXECUTION_STATUSES.has(facts.executionStatus);
  return {
    notRun: null,
    jobDisplayId: facts.applyDisplayId,
    operationNumber,
    outcome: verifiedOutcome(entries?.get(deviceId), line.changeType, finished),
  };
}

/**
 * The execution counts of one executed new-model plan (slice 9c scope item 8). Every proposed
 * change counts once: a left-out change counts as `notRun` only, and every other change counts by
 * the outcome of the report rule.
 */
export async function importApplyExecutionCounts(
  source: QueryClient,
  files: Pick<JobFileStore, 'readJson'>,
  impJobId: string,
  impExecutionId: string,
  apply: { jobId: string; displayId: string },
): Promise<ImportExecutionCounts> {
  const facts = await loadImportApplyFacts(source, files, apply);
  const counts: ImportExecutionCounts = {
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 0,
  };
  const cache = new Map<number, Map<string, VerifyEntry> | null>();
  for await (const change of importProposedLines(
    files,
    impJobId,
    impExecutionId,
  )) {
    const state = await applyChangeOutcome(
      files,
      facts,
      cache,
      change.deviceId,
      change.line,
    );
    if (state.notRun !== null) counts.notRun += 1;
    else if (state.outcome !== null) counts[state.outcome] += 1;
  }
  return counts;
}

/** One compared change line, as the report schema shows it. */
function changeOfLine(line: ChangeLineValue): DeviceImportChange {
  if (line.changeType === 'field') {
    if (line.field === undefined)
      throw new Error('A field change line names no field.');
    return {
      type: 'field',
      field: line.field,
      operation: line.mode ?? 'replace',
      currentValue: line.currentValue,
      newValue: line.newValue,
    };
  }
  if (line.action === undefined)
    throw new Error('A status change line names no action.');
  const reason = line.reason ?? null;
  return {
    type: 'status',
    action: line.action,
    reason: reason === null ? null : deprovisionReasonSchema.parse(reason),
    currentValue: line.currentValue,
    newValue: line.newValue,
  };
}

/** The ten template cells of one source row from the stored upload file. */
function templateCellsOf(
  record: CsvRecord,
  mapping: ReadonlyMap<DeviceEditColumnKey, number>,
): string[] {
  return DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => {
    const index = mapping.get(column.key);
    return index === undefined ? '' : (record.cells[index] ?? '');
  });
}

/** The serial number of one rejected row, from its stored template cells (old SQL `[2]`). */
function serialNumberOf(cells: readonly string[] | undefined): string | null {
  if (cells === undefined || cells.length < 2) return null;
  return deviceEditUnescapeCell(String(cells[1] ?? '').slice(0, 256));
}

/** The count of proposed change lines in a change summary. */
function changeLineCount(summary: DeviceImportChangeSummary): number {
  return (
    summary.fieldChanges +
    summary.disable +
    summary.reenable +
    summary.deprovision.reduce((sum, entry) => sum + entry.devices, 0)
  );
}

/** One proposed change of a report line (design section 1). */
function changeOf(row: Record<string, unknown>): DeviceImportChange {
  const currentValue = textOrNull(row['current_value']);
  const newValue = textOrNull(row['new_value']);
  if (row['change_type'] === 'field')
    return {
      type: 'field',
      field: row['field'] as DeviceUpdateField,
      operation: row['mode'] as 'replace' | 'clear' | 'move',
      currentValue,
      newValue,
    };
  const reason = row['deprovision_reason'];
  return {
    type: 'status',
    action: row['status_action'] as DeviceStatusAction,
    reason:
      reason === null || reason === undefined
        ? null
        : deprovisionReasonSchema.parse(reason),
    currentValue,
    newValue,
  };
}

/**
 * The wire plan of one stored plan (design section 1). An open plan past its expiry reads
 * `expired`, so the report, the plan cancel, and Execute name one state one way.
 */
export function wirePlan(
  planId: unknown,
  revision: unknown,
  state: unknown,
  expiresAt: string | null,
  changedBy: JobPerson | null,
  changedAt: string | null,
  now = Date.now(),
): JobImportPlan {
  const stored = String(state);
  return jobImportPlanSchema.parse({
    planId,
    revision: Number(revision),
    state:
      stored === 'open' && expiresAt !== null && Date.parse(expiresAt) <= now
        ? 'expired'
        : stored,
    expiresAt,
    changedBy,
    changedAt,
  });
}

/**
 * The plan of one plan function, in the wire shape. The functions store the actor of a change as a
 * principal ID, so the caller resolves the person once. A conflict that names no plan answers null.
 * The caller passes the connection that runs the plan function: Execute passes the client of its
 * transaction, so a plan lock holder never borrows a second connection from the pool.
 */
export async function importPlanAnswer(
  source: QueryClient,
  clock: () => number,
  value: unknown,
): Promise<JobImportPlan | null> {
  if (value === null || value === undefined) return null;
  const stored = value as Record<string, unknown>;
  const changedById = stored['changedBy'];
  let changedBy: JobPerson | null = null;
  if (typeof changedById === 'string') {
    const row = (await source.query(planPersonSql, [changedById])).rows[0];
    if (!row)
      throw new Error(
        `The plan names no application principal ${changedById}.`,
      );
    changedBy = {
      id: String(row['id']),
      displayName: String(row['display_name']),
    };
  }
  return wirePlan(
    stored['planId'],
    stored['revision'],
    stored['state'],
    measuredAt(stored['expiresAt']),
    changedBy,
    measuredAt(stored['changedAt']),
    clock(),
  );
}

export class DeviceImports {
  private readonly database: ImportsDatabase;
  private readonly files: ImportFiles;
  private readonly start: ImportsStart;
  private readonly drive: ImportsDrive;
  private readonly reportReads: DeviceImportReportReads;
  private readonly clock: () => number;

  constructor(
    database: ImportsDatabase,
    files: ImportFiles,
    start: ImportsStart,
    drive: ImportsDrive,
    reportReads: DeviceImportReportReads,
    clock: () => number = () => Date.now(),
  ) {
    this.database = database;
    this.files = files;
    this.start = start;
    this.drive = drive;
    this.reportReads = reportReads;
    this.clock = clock;
  }

  /** The status permissions of the requester, for the job row of design section 6. */
  statusPermissions(
    session: SessionResponse,
    current: DeviceSyncState,
  ): DeviceStatusAction[] {
    const resource = {
      kind: 'district' as const,
      customerId: current.customerId,
    };
    return DEVICE_IMPORT_STATUS_ACTIONS.filter((action) =>
      isAuthorized(
        session.identity.grants,
        DEVICE_ACTION_PERMISSIONS[action],
        resource,
      ),
    );
  }

  /**
   * Resolve the named job of the connected customer that the caller may see. Another customer's
   * display ID, an invisible job, and a display ID of another kind all read as a missing job.
   */
  /**
   * The row of one visible job in the job execution pattern (040). The type tells the new-model
   * path from the old one, and `config_path` names the jobConfig of a new-model job.
   */
  private async jobHeader(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
  ): Promise<Record<string, unknown>> {
    if (!importDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    const row = (
      await this.database.connection.query(jobHeaderSql, [
        current.customerId,
        displayId,
        session.identity.id,
        session.identity.permissionVersion,
      ])
    ).rows[0];
    if (!row || row['visible'] === false)
      throw new NotFoundException({ reason: 'job-not-found' });
    return row;
  }

  /** The old-model detail row of one visible import job. */
  private async namedJob(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
  ): Promise<Record<string, unknown>> {
    if (!importDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    const row = (
      await this.database.connection.query(jobSql, [
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
        displayId,
      ])
    ).rows[0];
    if (!row || row['visible'] !== true)
      throw new NotFoundException({ reason: 'job-not-found' });
    return row;
  }

  /** A job holds a report only in a final state with one (design section 6). */
  private requireReport(row: Record<string, unknown>): void {
    const status = String(row['status']);
    if (!REPORT_STATUSES.includes(status))
      throw new ConflictException({ reason: 'report-not-ready', status });
  }

  /** The jobConfig options of one new-model job. */
  private async optionsOf(
    jobId: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    let config: unknown;
    try {
      config = await this.files.readJson(
        jobConfigPath(jobId),
        maximumJobConfigBytes,
      );
    } catch (error) {
      throw this.storeFault(error);
    }
    if (typeof config !== 'object' || config === null)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const options = (config as Record<string, unknown>)['options'];
    return typeof options === 'object' && options !== null
      ? (options as Record<string, unknown>)
      : {};
  }

  /** Map a job file read fault to the 503 of the routes. */
  private storeFault(error: unknown): ServiceUnavailableException {
    return storeFaultOf(error);
  }

  /** The stored facts of one new-model validation job, with the visibility check. */
  private async readImportJob(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
  ): Promise<StoredImportJob> {
    const raw = (
      await this.database.connection.query(readImportJobSql, [
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
        displayId,
      ])
    ).rows[0]?.['result'];
    if (raw === null || raw === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const parsed = readImportJobSchema.safeParse(raw);
    if (!parsed.success) throw this.storeFault(parsed.error);
    return parsed.data;
  }

  /** The report status of one new-model validation job, or 409 before the report exists. */
  private newReportStatus(job: StoredImportJob): {
    status: string;
    executionId: string;
  } {
    const status = job.execution?.status ?? 'accepted';
    if (!REPORT_STATUSES.includes(status))
      throw new ConflictException({ reason: 'report-not-ready', status });
    if (!job.execution)
      throw new ConflictException({ reason: 'report-not-ready', status });
    return { status, executionId: job.execution.executionId };
  }

  /** The `outputs` block of one completed execution. */
  private async outputsOf(
    jobId: string,
    executionId: string,
    status: string,
  ): Promise<ExecutionImportOutputs> {
    try {
      const outputs = await readExecutionImportOutputs(
        this.files,
        jobId,
        executionId,
        status,
      );
      if (outputs === null)
        throw new Error('The results file holds no outputs.');
      return outputs;
    } catch (error) {
      throw this.storeFault(error);
    }
  }

  /** The parse-pass entry of `readSource`. */
  private async sourceEntryOf(
    jobId: string,
    executionId: string,
  ): Promise<SourceEntryValue> {
    let document: unknown;
    try {
      document = await this.files.readJson(
        batchResultsPath(jobId, executionId, 'readSource', 0),
        MAXIMUM_JOB_RESULTS_BYTES,
      );
    } catch (error) {
      throw this.storeFault(error);
    }
    const parsed = z
      .object({
        success: z.array(z.record(z.string(), sourceEntrySchema)),
      })
      .safeParse(document);
    const entry = parsed.success
      ? parsed.data.success.map((item) => item['upload.csv'])[0]
      : undefined;
    if (entry === undefined)
      throw this.storeFault(new Error('missing readSource entry'));
    return entry;
  }

  /** Stream the parse-pass records of one job from its readSource record file (review R10). */
  private async *sourceRecordsOf(
    entry: SourceEntryValue,
  ): AsyncGenerator<SourceRecordValue> {
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await this.files.openRead(entry.records);
    } catch (error) {
      throw this.storeFault(error);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    const parseLine = (line: string): SourceRecordValue | null => {
      const text = line.trim();
      if (text === '' || text === '[' || text === ']') return null;
      const parsed = sourceRecordSchema.safeParse(
        JSON.parse(text.startsWith(',') ? text.slice(1) : text),
      );
      if (!parsed.success) throw parsed.error;
      return parsed.data;
    };
    try {
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const record = parseLine(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          if (record !== null) yield record;
          index = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      for (const line of buffer.split('\n')) {
        const record = parseLine(line);
        if (record !== null) yield record;
      }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw this.storeFault(error);
    }
  }

  /** The parse-pass warnings in file order. */
  private async *sourceWarningsOf(entry: SourceEntryValue): AsyncGenerator<{
    row: number | null;
    deviceId: string | null;
    warning: string;
  }> {
    for await (const record of this.sourceRecordsOf(entry))
      if (record.k === 'warning')
        yield {
          row: record.row,
          deviceId: record.deviceId,
          warning: record.warning,
        };
  }

  /** The parse-pass rejections in source-row order. */
  private async *sourceRejectionsOf(entry: SourceEntryValue): AsyncGenerator<{
    row: number;
    deviceIdCell: string;
    reasons: RejectionReasonValue[];
  }> {
    for await (const record of this.sourceRecordsOf(entry))
      if (record.k === 'rejected')
        yield {
          row: record.row,
          deviceIdCell: record.deviceIdCell,
          reasons: record.reasons,
        };
  }

  /** The compare-pass warnings, keyed by device ID, in source-row order. */
  private async *validateWarnings(
    jobId: string,
    executionId: string,
  ): AsyncGenerator<{ row: number; deviceId: string; warning: string }> {
    for (let batch = 0; ; batch++) {
      const document = await this.validateBatchOf(jobId, executionId, batch);
      if (document === null) return;
      for (const item of document.success) {
        for (const [deviceId, value] of Object.entries(item)) {
          for (const warning of value.warnings)
            yield { row: value.row, deviceId, warning };
        }
      }
    }
  }

  /** The index of `validateRows`: one proposed change-line count per batch. */
  private async proposedLineCounts(
    jobId: string,
    executionId: string,
  ): Promise<number[]> {
    return await readProposedLineCounts(this.files, jobId, executionId);
  }

  /** One batchResults file of `validateRows`, or null when the batch wrote none. */
  private async validateBatchOf(
    jobId: string,
    executionId: string,
    batch: number,
  ): Promise<ValidateBatchValue | null> {
    return await readImportValidationBatch(
      this.files,
      jobId,
      executionId,
      batch,
    );
  }

  /** The mode and the stored upload path of one new-model job. */
  private async sourceInfoOf(jobId: string): Promise<{
    mode: DeviceImportMode;
    path: string;
  }> {
    const options = await this.optionsOf(jobId);
    const source = sourceOf(options);
    return {
      mode: deviceImportModeSchema.parse(options['mode']),
      path: source.path ?? uploadPath(jobId),
    };
  }

  /**
   * Stream the stored upload file and yield either the requested rows (with their ten template
   * cells) or every row. A missing file or an unreadable body answers 503.
   */
  private async *uploadRows(
    jobId: string,
    wanted?: ReadonlySet<number>,
  ): AsyncGenerator<{ row: number; cells: string[] }> {
    const info = await this.sourceInfoOf(jobId);
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await this.files.openRead(info.path);
    } catch (error) {
      throw this.storeFault(error);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const reader = createCsvReader();
    let mapping: Map<DeviceEditColumnKey, number> | null = null;
    const decode = (chunk: Uint8Array | undefined): string => {
      try {
        return chunk === undefined
          ? decoder.decode()
          : decoder.decode(chunk, { stream: true });
      } catch (error) {
        throw this.storeFault(error);
      }
    };
    const out: { row: number; cells: string[] }[] = [];
    const feed = (records: readonly CsvRecord[]): void => {
      for (const record of records) {
        if (mapping === null) {
          const match = matchDeviceEditHeaders(record.cells, info.mode);
          if (!match.ok)
            throw this.storeFault(
              new Error('The stored upload header is invalid.'),
            );
          mapping = new Map(
            match.match.columns.map((column) => [column.key, column.index]),
          );
          continue;
        }
        if (wanted !== undefined && !wanted.has(record.row)) continue;
        out.push({ row: record.row, cells: templateCellsOf(record, mapping) });
      }
    };
    for await (const chunk of stream) {
      feed(reader.push(decode(chunk)));
      for (const row of out.splice(0)) yield row;
    }
    feed([...reader.push(decode(undefined)), ...reader.end()]);
    for (const row of out.splice(0)) yield row;
  }

  /** The serial numbers of the devices on one page, keyed by device ID. */
  private async serialNumbersOf(
    customerId: string,
    deviceIds: readonly string[],
  ): Promise<Map<string, string | null>> {
    if (deviceIds.length === 0) return new Map();
    const rows = (
      await this.database.connection.query(importDeviceSerialSql, [
        customerId,
        [...new Set(deviceIds)],
      ])
    ).rows;
    return new Map(
      rows.map((row) => [
        String(row['device_id']),
        typeof row['serial_number'] === 'string' ? row['serial_number'] : null,
      ]),
    );
  }

  /**
   * Create the job row, stream the upload to its own file, and start the flow (owner answer 1 and
   * scope item 1). The row comes first, so a refused person writes no file. A store fault removes
   * the accepted row and answers 503. A definite start refusal removes it too (owner answer 3). An
   * uncertain start keeps the row, and the flow tick fails it with `interrupted`.
   */
  async upload(
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceImportUploadQuery,
    body: AsyncIterable<Buffer>,
    correlationId: string,
  ): Promise<DeviceImportReceipt> {
    const source = {
      type: 'csv' as const,
      name: input.name,
      sizeBytes: null as number | null,
    };
    const start = this.startInput(
      session,
      current,
      input.mode,
      { ...source },
      correlationId,
    );
    const creation = await this.start.create(this.database.connection, start);
    let sizeBytes: number;
    try {
      const written = await this.files.write(
        uploadPath(creation.jobId),
        body,
        MAXIMUM_IMPORT_BYTES,
      );
      sizeBytes = written.sizeBytes;
    } catch {
      await this.abandon(
        creation.jobId,
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
      );
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    }
    await this.launchJob(
      creation,
      {
        ...start,
        options: {
          ...start.options,
          source: {
            ...source,
            path: uploadPath(creation.jobId),
            sizeBytes,
          },
        },
      },
      session,
      current,
    );
    return deviceImportReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      status: 'accepted',
      mode: input.mode,
      name: input.name,
      sizeBytes,
    });
  }

  /**
   * Revalidate the stored file of a named job (state 19). A new-model job points the new
   * jobConfig at the old source path; its file stays where the first job wrote it. A job of the
   * old model, or a new-model job without its upload, answers 410 `source-expired`.
   */
  async revalidate(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    correlationId: string,
  ): Promise<DeviceImportReceipt> {
    const job = await this.jobHeader(session, current, displayId);
    if (String(job['type']) !== IMPORT_JOB_TYPE)
      throw new GoneException({ reason: 'source-expired' });
    const jobId = String(job['job_id']);
    const options = await this.optionsOf(jobId);
    const stored = sourceOf(options);
    const path = stored.path ?? uploadPath(jobId);
    if (!(await this.files.exists(path)))
      throw new GoneException({ reason: 'source-expired' });
    const mode = deviceImportModeSchema.parse(options['mode']);
    const source = {
      type: 'csv' as const,
      path,
      name: stored.name,
      sizeBytes: stored.sizeBytes,
    };
    const start = this.startInput(
      session,
      current,
      mode,
      source,
      correlationId,
    );
    const creation = await this.start.create(this.database.connection, start);
    await this.launchJob(creation, start, session, current);
    return deviceImportReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      status: 'accepted',
      mode,
      name: stored.name,
      sizeBytes: stored.sizeBytes,
    });
  }

  /**
   * Create one validation job from a Drive source (design section 7). The route read the source
   * facts first. The jobConfig names the Drive file, the tab, and the subject; the worker writes the
   * rows to `upload.csv` in the job folder.
   */
  async driveImport(
    session: SessionResponse,
    current: DeviceSyncState,
    input: GoogleDriveImportRequest,
    cookie: string | undefined,
    correlationId: string,
  ): Promise<GoogleDriveImportReceipt> {
    const source = await this.drive.importSource(
      session,
      cookie,
      current,
      input,
    );
    const start = this.startInput(
      session,
      current,
      input.mode,
      {
        type: source.sourceType,
        name: source.name,
        sizeBytes: source.sizeBytes,
        fileId: input.fileId,
        tabId: input.tabId,
        tabTitle: source.tabTitle,
        driveSubject: source.subject,
      },
      correlationId,
    );
    const creation = await this.start.create(this.database.connection, start);
    await this.launchJob(creation, start, session, current);
    return googleDriveImportReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      status: 'accepted',
      mode: input.mode,
      name: source.name,
      sourceType: source.sourceType,
      tabTitle: source.tabTitle,
    });
  }

  /** The one start input of the three import routes. The job data stays empty. */
  private startInput(
    session: SessionResponse,
    current: DeviceSyncState,
    mode: string,
    source: Readonly<Record<string, unknown>>,
    correlationId: string,
  ): JobStartInput {
    return {
      session,
      customerId: current.customerId,
      type: IMPORT_JOB_TYPE,
      options: {
        mode,
        source,
        statusPermissions: this.statusPermissions(session, current),
      },
      data: { devices: [] },
      targetCount: null,
      action: mode,
      targetOrgUnitPaths: null,
      correlationId,
    };
  }

  /**
   * Write the jobConfig and start the flow (scope item 6, as 9a does). A definite refusal removes
   * the row; an uncertain start keeps it and answers its 503 so the flow tick fails it later.
   */
  private async launchJob(
    creation: JobCreation,
    start: JobStartInput,
    session: SessionResponse,
    current: DeviceSyncState,
  ): Promise<void> {
    try {
      await this.start.launch(creation, start);
    } catch (error) {
      if (error instanceof DefiniteOrchestrationUnavailable)
        await this.abandon(
          creation.jobId,
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
        );
      throw error;
    }
  }

  /**
   * Remove the accepted row of a definite start refusal (owner answer 3). The call keeps the
   * original 503 when the cleanup itself fails.
   */
  private async abandon(
    jobId: string,
    actorId: string,
    permissionVersion: number,
    customerId: string,
  ): Promise<void> {
    try {
      await this.database.connection.query(
        'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
        [actorId, permissionVersion, customerId, jobId],
      );
    } catch {
      // The start fault is the answer. A kept row still names the job that failed to start.
    }
  }

  /** The report of one view and page (design sections 1 and 8). */
  async report(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    query: DeviceImportReportQuery,
  ): Promise<DeviceImportReport> {
    const header = await this.jobHeader(session, current, displayId);
    if (String(header['type']) === IMPORT_JOB_TYPE)
      return await this.newReport(session, current, displayId, query);
    const job = await this.namedJob(session, current, displayId);
    this.requireReport(job);
    const jobId = String(job['job_id']);
    const counts: DeviceImportCounts = deviceImportCountsSchema.parse({
      rows: Number(job['rows_read']),
      unchanged: Number(job['unchanged']),
      noChangeNeeded: Number(job['no_change_needed']),
      proposed: Number(job['proposed']),
      rejected: Number(job['rejected']),
    });
    const refresh = {
      staleDevicesRead: Number(job['stale_devices_read']),
      oldestObservedAt: measuredAt(job['oldest_observed_at']),
    };
    // A pipeline import takes the proposed and failed views from the detail table (card B9b
    // item 4). The other views, the counts, and the plan keep today's statements.
    if (
      (query.view === 'proposed' || query.view === 'failed') &&
      (await this.pipelineImport(jobId))
    ) {
      const table = await this.reportReads.importReport(
        session,
        current.customerId,
        displayId,
        query.page,
      );
      const lines = query.view === 'proposed' ? table.changes : table.failed;
      return deviceImportReportSchema.parse({
        jobId,
        displayId,
        view: query.view,
        page: lines.page,
        pageCount: lines.pageCount,
        counts,
        refresh,
        changes: await this.changeSummary(jobId),
        lines: lines.lines,
        total: lines.total,
        plan: this.plan(job),
      });
    }
    const total = await this.viewTotal(jobId, query.view);
    const pageCount = Math.max(
      1,
      Math.ceil(total / DEVICE_IMPORT_REPORT_PAGE_SIZE),
    );
    // A page past the last page answers the last page (ruling 2).
    const page = Math.min(query.page, pageCount - 1);
    return deviceImportReportSchema.parse({
      jobId,
      displayId,
      view: query.view,
      page,
      pageCount,
      counts,
      refresh,
      changes: await this.changeSummary(jobId),
      lines: await this.viewLines(current.customerId, jobId, query.view, page),
      total,
      plan: this.plan(job),
    });
  }

  /** The report of one new-model validation job, from its results and step files. */
  private async newReport(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    query: DeviceImportReportQuery,
  ): Promise<DeviceImportReport> {
    const job = await this.readImportJob(session, current, displayId);
    const { status, executionId } = this.newReportStatus(job);
    const outputs = await this.outputsOf(job.jobId, executionId, status);
    const applyFacts =
      job.plan?.state === 'executed' && job.applyJob != null
        ? await this.applyFactsOf(job.applyJob)
        : null;
    const sourceEntry =
      query.view === 'rejected' || query.view === 'warnings'
        ? await this.sourceEntryOf(job.jobId, executionId)
        : null;
    const totals: Record<DeviceImportReportView, number> = {
      proposed: changeLineCount(outputs.changes),
      failed: 0,
      rejected: 0,
      warnings: outputs.warnings,
    };
    let failedChanges: FailedChange[] | null = null;
    if (query.view === 'failed' && applyFacts !== null) {
      failedChanges = await this.newFailedChanges(
        job.jobId,
        executionId,
        applyFacts,
      );
      totals.failed = failedChanges.length;
    }
    if (query.view === 'rejected' && sourceEntry !== null)
      totals.rejected = await this.rejectionTotal(
        job.jobId,
        executionId,
        sourceEntry,
      );
    const total = totals[query.view];
    const pageCount = Math.max(
      1,
      Math.ceil(total / DEVICE_IMPORT_REPORT_PAGE_SIZE),
    );
    const page = Math.min(query.page, pageCount - 1);
    const offset = page * DEVICE_IMPORT_REPORT_PAGE_SIZE;
    let lines: DeviceImportReportLine[];
    switch (query.view) {
      case 'proposed':
        lines = await this.newProposedLines(
          current.customerId,
          job.jobId,
          executionId,
          offset,
          applyFacts,
        );
        break;
      case 'rejected':
        lines = await this.newRejectedLines(
          job.jobId,
          executionId,
          sourceEntry!,
          offset,
        );
        break;
      case 'warnings':
        lines = await this.newWarningLines(
          job.jobId,
          executionId,
          sourceEntry!,
          offset,
        );
        break;
      case 'failed':
        lines =
          failedChanges === null
            ? []
            : await this.failedLinesOf(
                current.customerId,
                failedChanges.slice(
                  offset,
                  offset + DEVICE_IMPORT_REPORT_PAGE_SIZE,
                ),
              );
        break;
      default:
        throw new Error(`The report view ${String(query.view)} is unknown.`);
    }
    return deviceImportReportSchema.parse({
      jobId: job.jobId,
      displayId: job.displayId,
      view: query.view,
      page,
      pageCount,
      counts: outputs.counts,
      refresh: outputs.refresh,
      changes: outputs.changes,
      lines,
      total,
      plan:
        outputs.counts.proposed > 0 ? this.storedImportPlan(job.plan) : null,
    });
  }

  /** The CHG facts of one executed plan, from its jobConfig and latest execution. */
  private async applyFactsOf(
    apply: ImportApplyPointer,
  ): Promise<ImportApplyFacts> {
    try {
      return await loadImportApplyFacts(this.database.connection, this.files, {
        jobId: apply.jobId,
        displayId: apply.displayId,
      });
    } catch (error) {
      throw this.storeFault(error);
    }
  }

  /** The report fact of one proposed change after Execute. */
  private async changeStateOf(
    facts: ImportApplyFacts,
    cache: Map<number, Map<string, VerifyEntry> | null>,
    deviceId: string,
    line: ChangeLineValue,
  ): Promise<ApplyChangeState> {
    try {
      return await applyChangeOutcome(this.files, facts, cache, deviceId, line);
    } catch (error) {
      throw this.storeFault(error);
    }
  }

  /** Every proposed change of the failed view, in source row and line order. */
  private async newFailedChanges(
    jobId: string,
    executionId: string,
    facts: ImportApplyFacts,
  ): Promise<FailedChange[]> {
    const cache = new Map<number, Map<string, VerifyEntry> | null>();
    const failures: FailedChange[] = [];
    try {
      for await (const entry of importProposedLines(
        this.files,
        jobId,
        executionId,
      )) {
        const state = await applyChangeOutcome(
          this.files,
          facts,
          cache,
          entry.deviceId,
          entry.line,
        );
        const outcome = state.outcome;
        if (outcome !== null && DEVICE_IMPORT_FAILED_OUTCOMES.includes(outcome))
          failures.push({
            row: entry.row,
            deviceId: entry.deviceId,
            line: entry.line,
            state: {
              notRun: state.notRun,
              jobDisplayId: state.jobDisplayId,
              operationNumber: state.operationNumber,
              outcome,
            },
          });
      }
    } catch (error) {
      throw this.storeFault(error);
    }
    return failures;
  }

  /** One page of the failed view, from its already selected failures. */
  private async failedLinesOf(
    customerId: string,
    changes: readonly FailedChange[],
  ): Promise<DeviceImportReportLine[]> {
    if (changes.length === 0) return [];
    const serials = await this.serialNumbersOf(
      customerId,
      changes.map((entry) => entry.deviceId),
    );
    return changes.map((entry) =>
      deviceImportReportLineSchema.parse({
        row: entry.row,
        deviceId: entry.deviceId,
        serialNumber: serials.get(entry.deviceId) ?? null,
        change: changeOfLine(entry.line),
        column: null,
        submittedValue: null,
        reason: null,
        notRun: entry.state.notRun,
        jobDisplayId: entry.state.jobDisplayId,
        operationNumber: entry.state.operationNumber,
        outcome: entry.state.outcome,
      }),
    );
  }

  /** The stored plan of one new-model job in the wire shape. */
  private storedImportPlan(
    plan: StoredImportJob['plan'],
  ): JobImportPlan | null {
    if (plan === null) return null;
    return wirePlan(
      plan.planId,
      plan.revision,
      plan.state,
      measuredAt(plan.expiresAt),
      plan.changedBy === null
        ? null
        : {
            id: plan.changedBy,
            displayName: String(plan.changedByDisplayName ?? ''),
          },
      measuredAt(plan.changedAt),
      this.clock(),
    );
  }

  /** One page of the proposed view, from the validateRows index and batchResults files. */
  private async newProposedLines(
    customerId: string,
    jobId: string,
    executionId: string,
    offset: number,
    applyFacts: ImportApplyFacts | null = null,
  ): Promise<DeviceImportReportLine[]> {
    const counts = await this.proposedLineCounts(jobId, executionId);
    // The index names the line count of every batch, so a page reads its own batches only.
    let batch = 0;
    let skip = offset;
    while (batch < counts.length && skip >= counts[batch]) {
      skip -= counts[batch];
      batch += 1;
    }
    const picked: {
      row: number;
      deviceId: string;
      line: ChangeLineValue;
    }[] = [];
    for (
      ;
      picked.length < DEVICE_IMPORT_REPORT_PAGE_SIZE && batch < counts.length;
      batch += 1
    ) {
      if (counts[batch] === 0) continue;
      const document = await this.validateBatchOf(jobId, executionId, batch);
      if (document === null) break;
      for (const item of document.success) {
        for (const [deviceId, value] of Object.entries(item)) {
          for (const line of value.lines) {
            if (skip > 0) {
              skip -= 1;
              continue;
            }
            if (picked.length < DEVICE_IMPORT_REPORT_PAGE_SIZE)
              picked.push({ row: value.row, deviceId, line });
            if (picked.length >= DEVICE_IMPORT_REPORT_PAGE_SIZE) break;
          }
          if (picked.length >= DEVICE_IMPORT_REPORT_PAGE_SIZE) break;
        }
        if (picked.length >= DEVICE_IMPORT_REPORT_PAGE_SIZE) break;
      }
    }
    const serials = await this.serialNumbersOf(
      customerId,
      picked.map((entry) => entry.deviceId),
    );
    const cache = new Map<number, Map<string, VerifyEntry> | null>();
    const states: ApplyChangeState[] = [];
    for (const entry of picked)
      states.push(
        applyFacts === null
          ? {
              notRun: null,
              jobDisplayId: null,
              operationNumber: null,
              outcome: null,
            }
          : await this.changeStateOf(
              applyFacts,
              cache,
              entry.deviceId,
              entry.line,
            ),
      );
    return picked.map((entry, index) => {
      const state = states[index] as ApplyChangeState;
      return deviceImportReportLineSchema.parse({
        row: entry.row,
        deviceId: entry.deviceId,
        serialNumber: serials.get(entry.deviceId) ?? null,
        change: changeOfLine(entry.line),
        column: null,
        submittedValue: null,
        reason: null,
        notRun: state.notRun,
        jobDisplayId: state.jobDisplayId,
        operationNumber: state.operationNumber,
        outcome: state.outcome,
      });
    });
  }

  /** The validateRows failure entries in source-row order. */
  private async *validateFailures(
    jobId: string,
    executionId: string,
  ): AsyncGenerator<{
    row: number;
    deviceId: string;
    reasons: RejectionReasonValue[];
  }> {
    for (let batch = 0; ; batch++) {
      const document = await this.validateBatchOf(jobId, executionId, batch);
      if (document === null) return;
      for (const item of document.failure) {
        for (const [deviceId, value] of Object.entries(item))
          yield { row: value.row, deviceId, reasons: value.reasons };
      }
    }
  }

  /** Merge the parse-pass and validate-pass rejections in source-row and reason order. */
  private async *mergedRejections(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
  ): AsyncGenerator<{
    row: number;
    deviceId: string | null;
    reason: RejectionReasonValue;
  }> {
    const sourceRejected = this.sourceRejectionsOf(sourceEntry);
    const failures = this.validateFailures(jobId, executionId);
    try {
      let nextSource = await sourceRejected.next();
      let nextFailure = await failures.next();
      while (!nextSource.done || !nextFailure.done) {
        const sourceRow = nextSource.done ? undefined : nextSource.value;
        const failureRow = nextFailure.done ? undefined : nextFailure.value;
        let pick:
          | {
              row: number;
              deviceId: string | null;
              reasons: RejectionReasonValue[];
            }
          | undefined;
        if (
          sourceRow !== undefined &&
          (failureRow === undefined || sourceRow.row <= failureRow.row)
        ) {
          pick = {
            row: sourceRow.row,
            deviceId:
              sourceRow.deviceIdCell === ''
                ? null
                : sourceRow.deviceIdCell.slice(0, 128),
            reasons: sourceRow.reasons,
          };
          nextSource = await sourceRejected.next();
        } else if (failureRow !== undefined) {
          pick = {
            row: failureRow.row,
            deviceId: failureRow.deviceId.slice(0, 128),
            reasons: failureRow.reasons,
          };
          nextFailure = await failures.next();
        }
        if (pick === undefined) continue;
        for (const reason of pick.reasons)
          yield { row: pick.row, deviceId: pick.deviceId, reason };
      }
    } finally {
      try {
        await sourceRejected.return(undefined);
      } finally {
        await failures.return(undefined);
      }
    }
  }

  /**
   * The rejections of both passes in source-row and reason order, starting at one line offset.
   * Both passes stream, so a page reads only the leading rows it needs.
   */
  private async rejectionLines(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
    offset: number,
    limit: number | null,
  ): Promise<
    {
      row: number;
      deviceId: string | null;
      reason: RejectionReasonValue;
    }[]
  > {
    const lines: {
      row: number;
      deviceId: string | null;
      reason: RejectionReasonValue;
    }[] = [];
    let index = 0;
    for await (const entry of this.mergedRejections(
      jobId,
      executionId,
      sourceEntry,
    )) {
      if (index >= offset) lines.push(entry);
      index += 1;
      if (limit !== null && lines.length >= limit) break;
    }
    return lines;
  }

  /** The number of rejection lines of a new-model job, across both passes. */
  private async rejectionTotal(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
  ): Promise<number> {
    let total = sourceEntry.rejectedReasons;
    for (let batch = 0; ; batch++) {
      const document = await this.validateBatchOf(jobId, executionId, batch);
      if (document === null) return total;
      for (const item of document.failure)
        for (const value of Object.values(item)) total += value.reasons.length;
    }
  }

  /** One page of the rejected view, with the serial number of each row. */
  private async newRejectedLines(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
    offset: number,
  ): Promise<DeviceImportReportLine[]> {
    const picked = await this.rejectionLines(
      jobId,
      executionId,
      sourceEntry,
      offset,
      DEVICE_IMPORT_REPORT_PAGE_SIZE,
    );
    const wanted = new Set(picked.map((entry) => entry.row));
    const serials = new Map<number, string | null>();
    if (wanted.size > 0)
      for await (const row of this.uploadRows(jobId, wanted))
        serials.set(row.row, serialNumberOf(row.cells));
    return picked.map((entry) =>
      deviceImportReportLineSchema.parse({
        row: entry.row,
        deviceId: entry.deviceId,
        serialNumber: serials.get(entry.row) ?? null,
        change: null,
        column: entry.reason.column,
        submittedValue: entry.reason.submittedValue,
        reason: entry.reason.reason,
        notRun: null,
        jobDisplayId: null,
        operationNumber: null,
        outcome: null,
      }),
    );
  }

  /** Merge the parse-pass and compare-pass warnings in source-row order (review R9). */
  private async *mergedWarnings(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
  ): AsyncGenerator<{
    row: number | null;
    deviceId: string | null;
    warning: string;
  }> {
    const sourceWarnings = this.sourceWarningsOf(sourceEntry);
    const validateWarnings = this.validateWarnings(jobId, executionId);
    try {
      let nextSource = await sourceWarnings.next();
      let nextValidate = await validateWarnings.next();
      while (!nextSource.done || !nextValidate.done) {
        const source = nextSource.done ? undefined : nextSource.value;
        const compare = nextValidate.done ? undefined : nextValidate.value;
        if (
          source !== undefined &&
          (compare === undefined ||
            source.row === null ||
            source.row <= compare.row)
        ) {
          yield source;
          nextSource = await sourceWarnings.next();
        } else if (compare !== undefined) {
          yield compare;
          nextValidate = await validateWarnings.next();
        }
      }
    } finally {
      try {
        await sourceWarnings.return(undefined);
      } finally {
        await validateWarnings.return(undefined);
      }
    }
  }

  /** One page of the warnings view, merged in source-row order before paging. */
  private async newWarningLines(
    jobId: string,
    executionId: string,
    sourceEntry: SourceEntryValue,
    offset: number,
  ): Promise<DeviceImportReportLine[]> {
    const wanted: {
      row: number | null;
      deviceId: string | null;
      warning: string;
    }[] = [];
    let index = 0;
    for await (const warning of this.mergedWarnings(
      jobId,
      executionId,
      sourceEntry,
    )) {
      if (index >= offset && wanted.length < DEVICE_IMPORT_REPORT_PAGE_SIZE)
        wanted.push(warning);
      index += 1;
      if (wanted.length >= DEVICE_IMPORT_REPORT_PAGE_SIZE) break;
    }
    return this.warningReportLines(wanted);
  }

  /** Map the picked warning entries to report lines. */
  private warningReportLines(
    entries: readonly {
      row: number | null;
      deviceId: string | null;
      warning: string;
    }[],
  ): DeviceImportReportLine[] {
    return entries.map((entry) =>
      deviceImportReportLineSchema.parse({
        row: entry.row,
        deviceId: entry.deviceId === null ? null : entry.deviceId.slice(0, 128),
        serialNumber: null,
        change: null,
        column: null,
        submittedValue: null,
        reason: entry.warning,
        notRun: null,
        jobDisplayId: null,
        operationNumber: null,
        outcome: null,
      }),
    );
  }

  /** True when one import links a job that runs through the batch pipeline. */
  private async pipelineImport(jobId: string): Promise<boolean> {
    const row = (
      await this.database.connection.query(pipelineImportSql, [jobId])
    ).rows[0];
    return row?.['pipeline'] === true;
  }

  /** The field changes and each status action of the plan, as state 13 shows them. */
  private async changeSummary(
    jobId: string,
  ): Promise<DeviceImportChangeSummary> {
    const row = (
      await this.database.connection.query(changeSummarySql, [jobId])
    ).rows[0];
    return deviceImportChangeSummarySchema.parse({
      fieldChanges: Number(row?.['field_changes'] ?? 0),
      fieldChangeDevices: Number(row?.['field_change_devices'] ?? 0),
      disable: Number(row?.['disable'] ?? 0),
      reenable: Number(row?.['reenable'] ?? 0),
      deprovision: row?.['deprovision'] ?? [],
    });
  }

  /** The plan facts of the job, with `expired` derived from the expiry (design section 1). */
  private plan(row: Record<string, unknown>): JobImportPlan | null {
    if (typeof row['plan_id'] !== 'string') return null;
    const expiresAt = measuredAt(row['plan_expires_at']);
    if (expiresAt === null) return null;
    const changedBy =
      typeof row['plan_changed_by_id'] === 'string'
        ? {
            id: row['plan_changed_by_id'],
            displayName: String(row['plan_changed_by_name']),
          }
        : null;
    return wirePlan(
      row['plan_id'],
      row['plan_revision'],
      row['plan_state'],
      expiresAt,
      changedBy,
      measuredAt(row['plan_changed_at']),
      this.clock(),
    );
  }

  /** The lines of one view. The failed view lists only the outcomes of its constant. */
  private async viewTotal(
    jobId: string,
    view: DeviceImportReportView,
  ): Promise<number> {
    const count = async (
      text: string,
      values: unknown[] = [jobId],
    ): Promise<number> =>
      Number(
        (await this.database.connection.query(text, values)).rows[0]?.[
          'total'
        ] ?? 0,
      );
    switch (view) {
      case 'proposed':
        return count(
          'SELECT count(*)::integer AS total FROM cc.device_import_changes WHERE job_id=$1',
        );
      case 'failed':
        // An import that does not run through the pipeline links no job, so it holds no failed
        // outcome (card B10a item 5).
        return 0;
      case 'rejected':
        return count(
          'SELECT count(*)::integer AS total FROM cc.device_import_rejections WHERE job_id=$1',
        );
      case 'warnings':
        return count(
          'SELECT count(*)::integer AS total FROM cc.device_import_warnings WHERE job_id=$1',
        );
      default:
        throw new Error(`The report view ${String(view)} is unknown.`);
    }
  }

  /** The lines of one view and page, ten at most (ruling 2). */
  private async viewLines(
    customerId: string,
    jobId: string,
    view: DeviceImportReportView,
    page: number,
  ): Promise<DeviceImportReportLine[]> {
    const offset = page * DEVICE_IMPORT_REPORT_PAGE_SIZE;
    const rows = async (text: string, values: unknown[]) =>
      (await this.database.connection.query(text, values)).rows;
    switch (view) {
      case 'proposed':
        return (
          await rows(changeLineSql, [
            customerId,
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            offset,
          ])
        ).map((row) => this.changeLine(row));
      case 'failed':
        return (
          await rows(failedLineSql, [
            customerId,
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            offset,
          ])
        ).map((row) => this.changeLine(row));
      case 'rejected':
        return (
          await rows(rejectedLineSql, [
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            offset,
          ])
        ).map((row) =>
          deviceImportReportLineSchema.parse({
            row: Number(row['source_row']),
            deviceId: row['device_id'] ?? null,
            serialNumber:
              typeof row['serial_number'] === 'string'
                ? deviceEditUnescapeCell(row['serial_number'])
                : null,
            change: null,
            column: row['column_name'] ?? null,
            submittedValue: row['submitted_value'] ?? null,
            reason: row['reason'],
            notRun: null,
            jobDisplayId: null,
            operationNumber: null,
            outcome: null,
          }),
        );
      case 'warnings':
        return (
          await rows(warningLineSql, [
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            offset,
          ])
        ).map((row) =>
          deviceImportReportLineSchema.parse({
            row:
              row['source_row'] === null || row['source_row'] === undefined
                ? null
                : Number(row['source_row']),
            deviceId: row['device_id'] ?? null,
            serialNumber: null,
            change: null,
            column: null,
            submittedValue: null,
            reason: row['warning'],
            notRun: null,
            jobDisplayId: null,
            operationNumber: null,
            outcome: null,
          }),
        );
      default:
        throw new Error(`The report view ${String(view)} is unknown.`);
    }
  }

  /** One proposed change line, with its job, operation, and outcome after Execute. */
  private changeLine(row: Record<string, unknown>): DeviceImportReportLine {
    const notRunReason = textOrNull(row['not_run_reason']);
    const reason =
      notRunReason === null
        ? null
        : deviceImportNotRunReasonSchema.parse(notRunReason);
    return deviceImportReportLineSchema.parse({
      row: Number(row['source_row']),
      deviceId: row['device_id'],
      serialNumber: row['serial_number'] ?? null,
      change: changeOf(row),
      column: null,
      submittedValue: null,
      reason: null,
      notRun:
        reason === null
          ? null
          : { reason, text: DEVICE_IMPORT_NOT_RUN_TEXTS[reason] },
      jobDisplayId:
        typeof row['linked_display_id'] === 'string'
          ? row['linked_display_id']
          : null,
      operationNumber:
        row['operation_number'] === null ||
        row['operation_number'] === undefined
          ? null
          : Number(row['operation_number']),
      outcome: operationOutcome(row['operation_status']),
    });
  }

  /**
   * The rejected rows as a CSV file (design section 1). The header takes the ten template columns,
   * then Row and Reason. One source row carries every reason of its row, and the file streams a
   * page of source rows at a time.
   */
  async rejected(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
  ): Promise<DeviceImportRejectedFile> {
    const header = await this.jobHeader(session, current, displayId);
    if (String(header['type']) === IMPORT_JOB_TYPE) {
      const job = await this.readImportJob(session, current, displayId);
      const { executionId } = this.newReportStatus(job);
      return {
        name: `device-import-${displayId}-rejected.csv`,
        chunks: this.rejectedCsvNew(job.jobId, executionId),
      };
    }
    const job = await this.namedJob(session, current, displayId);
    this.requireReport(job);
    return {
      name: `device-import-${displayId}-rejected.csv`,
      chunks: this.rejectedCsv(String(job['job_id'])),
    };
  }

  /** The rejected rows of one new-model job, streamed from the upload file and both passes. */
  private async *rejectedCsvNew(
    jobId: string,
    executionId: string,
  ): AsyncIterable<Buffer> {
    const sourceEntry = await this.sourceEntryOf(jobId, executionId);
    const rejections = this.mergedRejections(jobId, executionId, sourceEntry);
    try {
      let next = await rejections.next();
      const writer = createCsvWriter();
      yield Buffer.from(writer.start());
      yield Buffer.from(
        writer.row([...DEVICE_EDIT_TEMPLATE_HEADERS, 'Row', 'Reason']),
      );
      for await (const row of this.uploadRows(jobId)) {
        while (!next.done && next.value.row < row.row)
          next = await rejections.next();
        const reasons: string[] = [];
        while (!next.done && next.value.row === row.row) {
          reasons.push(next.value.reason.reason);
          next = await rejections.next();
        }
        if (reasons.length === 0) continue;
        const cells = row.cells
          .slice(0, DEVICE_EDIT_TEMPLATE_HEADERS.length)
          .map((cell) => deviceEditUnescapeCell(String(cell)));
        while (cells.length < DEVICE_EDIT_TEMPLATE_HEADERS.length)
          cells.push('');
        // The download escapes every cell again, so a stored value that starts a formula stays
        // text in a spreadsheet (design section 6.4). Every template column takes the same rule.
        yield Buffer.from(
          writer.row(
            [...cells, String(row.row), reasons.join('; ')].map((cell) =>
              deviceEditEscapeCell(cell),
            ),
          ),
        );
      }
    } finally {
      await rejections.return(undefined);
    }
  }

  private async *rejectedCsv(jobId: string): AsyncIterable<Buffer> {
    const writer = createCsvWriter();
    yield Buffer.from(writer.start());
    yield Buffer.from(
      writer.row([...DEVICE_EDIT_TEMPLATE_HEADERS, 'Row', 'Reason']),
    );
    for (let offset = 0; ; offset += REJECTED_FILE_PAGE) {
      const rows = (
        await this.database.connection.query(rejectedFileSql, [
          jobId,
          REJECTED_FILE_PAGE,
          offset,
        ])
      ).rows;
      for (const row of rows) {
        const stored = Array.isArray(row['template_cells'])
          ? row['template_cells']
          : [];
        const cells = stored
          .slice(0, DEVICE_EDIT_TEMPLATE_HEADERS.length)
          .map((cell) => deviceEditUnescapeCell(String(cell)));
        while (cells.length < DEVICE_EDIT_TEMPLATE_HEADERS.length)
          cells.push('');
        // The download escapes every cell again, so a stored value that starts a formula stays
        // text in a spreadsheet (design section 6.4). Every template column takes the same rule.
        yield Buffer.from(
          writer.row(
            [...cells, String(row['source_row']), String(row['reasons'])].map(
              (cell) => deviceEditEscapeCell(cell),
            ),
          ),
        );
      }
      if (rows.length < REJECTED_FILE_PAGE) return;
    }
  }

  /**
   * The status permissions that the job recorded at submission (design section 6, step 1). Execute
   * rechecks each one before it locks the plan (design section 7, step 1). A display ID that names
   * no visible job of the connected customer answers 404.
   */
  async statusActions(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
  ): Promise<DeviceStatusAction[]> {
    let stored: unknown;
    if (importDisplayId.test(displayId)) {
      const old = (
        await this.database.connection.query(jobSql, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          displayId,
        ])
      ).rows[0];
      if (old) {
        if (old['visible'] !== true)
          throw new NotFoundException({ reason: 'job-not-found' });
        stored = old['status_permissions'];
      } else {
        const header = await this.jobHeader(session, current, displayId);
        if (String(header['type']) !== IMPORT_JOB_TYPE)
          throw new NotFoundException({ reason: 'job-not-found' });
        const options = await this.optionsOf(String(header['job_id']));
        stored = options['statusPermissions'];
      }
    } else {
      throw new NotFoundException({ reason: 'job-not-found' });
    }
    if (!Array.isArray(stored)) return [];
    return DEVICE_IMPORT_STATUS_ACTIONS.filter((action) =>
      stored.includes(action),
    );
  }

  /** Cancel the open plan of one job. The requester alone cancels, and a repeat answers it. */
  async cancel(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    input: DeviceImportPlanCancelRequest,
  ): Promise<DeviceImportPlanCancelAnswer> {
    const header = await this.jobHeader(session, current, displayId);
    let result: Record<string, unknown> | undefined;
    if (String(header['type']) === IMPORT_JOB_TYPE) {
      const job = await this.readImportJob(session, current, displayId);
      let planId = input.planId;
      const status = job.execution?.status;
      if (
        job.execution !== null &&
        (status === 'completed' || status === 'completed-with-errors')
      ) {
        const outputs = await this.outputsOf(
          job.jobId,
          job.execution.executionId,
          status,
        );
        // Ruling 4 and review R5: a validation with no proposed row has no plan. The SQL guard
        // answers the no-plan conflict without a write; a non-matching ID keeps every authority
        // check and the lock order of the function while it returns that conflict.
        if (outputs.counts.proposed === 0)
          planId = '00000000-0000-0000-0000-000000000000';
      }
      result = (
        await this.database.connection.query(cancelImportPlanSql, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          header['job_id'],
          planId,
          input.planRevision,
        ])
      ).rows[0]?.['result'] as Record<string, unknown> | undefined;
    } else {
      const job = await this.namedJob(session, current, displayId);
      result = (
        await this.database.connection.query(cancelPlanSql, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          job['job_id'],
          input.planId,
          input.planRevision,
        ])
      ).rows[0]?.['result'] as Record<string, unknown> | undefined;
    }
    if (!result)
      throw new Error('The plan cancel function returned no result.');
    return await this.cancelAnswer(result);
  }

  /** Map one plan cancel outcome to the route answer or refusal. */
  private async cancelAnswer(
    result: Record<string, unknown>,
  ): Promise<DeviceImportPlanCancelAnswer> {
    switch (String(result['outcome'])) {
      case 'cancelled':
        return deviceImportPlanCancelAnswerSchema.parse({
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      case 'not-found':
        throw new NotFoundException({ reason: 'job-not-found' });
      case 'forbidden':
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
      case 'conflict':
        throw new ConflictException({
          reason: 'plan-conflict',
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      case 'expired':
        throw new GoneException({
          reason: 'plan-expired',
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      default:
        throw new Error(
          `The plan cancel function returned ${String(result['outcome'])}.`,
        );
    }
  }
}
