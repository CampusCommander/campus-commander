import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  deviceImportModeSchema,
  isAuthorized,
  jobAttributeRowsPageSchema,
  jobCancelRefusalSchema,
  jobCategoryDetailSchema,
  jobDetailSchema,
  jobExecutionsPageSchema,
  jobListSchema,
  jobRequestersSchema,
  jobSeenSchema,
  jobSummarySchema,
  jobTargetsPageSchema,
  userAttributeKey,
  userAttributeFailureText,
  type EntityType,
  type DeprovisionReason,
  type JobAction,
  type JobAttributeRow,
  type JobAttributeRowView,
  type JobAttributeRowsPage,
  type JobCancelRefusal,
  type JobCategoryDetail,
  type JobCategoryRow,
  type JobCategorySummary,
  type JobDetail,
  type JobExecution,
  type JobExecutionsPage,
  type JobExportPurpose,
  type JobFailedActivityOperation,
  type JobImportSummary,
  type JobLatestActivity,
  type JobList,
  type JobOperation,
  type JobOutcome,
  type JobRequesters,
  type JobSeen,
  type JobStatus,
  type JobSummary,
  type JobTarget,
  type JobTargetsPage,
  type JobUnknownActivityOperation,
  type SessionResponse,
} from '@campus/application-contracts';
import type { JobServiceOrchestration } from './job-service';
import type { ReconcileCheck } from '../devices/device-updates-actions';
import { importApplyExecutionCounts } from '../devices/device-imports';
import { wireValue } from '../users/user-attribute-previews';
import { createJobFileStore, type JobFileStore } from '@campus/job-files';
import {
  attachExecutionExportPurposes as loadExecutionExportPurposes,
  attachExecutionImportFacts as loadExecutionImportFacts,
  attachExecutionSteps as loadExecutionSteps,
  JOB_TYPE_READS,
  TERMINAL_EXECUTION_STATUSES,
  executionPhase,
  executionProgressCounts,
  readExecutionDeprovisionReason,
  readExecutionExportFile,
  readExecutionExportOptions,
  readExecutionTargets,
  type ExecutionExportFile,
  type ExecutionImportOutputs,
  type ExecutionImportSource,
  type ExecutionStepState,
  type JobTypeRead,
} from './job-execution-reads';
import {
  hasUserAttributeBatch,
  readUserAttributeBatchRows,
  readUserAttributeJobConfig,
  readUserAttributeJobOutcomes,
  readUserCategoryJobConfig,
  userAttributeOutcome,
  type UserAttributeFileRow,
  type UserAttributeJobConfig,
  type UserAttributeJobOutcomes,
  type UserAttributeOutcome,
} from './user-write-job-reads';

/** One query result, as the API uses it. */
interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface JobsDatabase {
  connection: QueryClient;
}

/**
 * One permission check of a Reconcile request. The route supplies it, so the service runs the
 * checks in the order of the route: `read` before the job lookup, then the write check of the
 * operation kind (design section 6).
 */
export type ReconcileAuthorizer = (check: ReconcileCheck) => Promise<void>;

/** The seven filters of the Jobs grid (section 2.5). */
export interface JobFilters {
  jobId?: string;
  status?: JobStatus[];
  action?: JobAction[];
  entityType?: EntityType[];
  requestedBy?: string[];
  createdFrom?: string;
  createdTo?: string;
  finishedFrom?: string;
  finishedTo?: string;
}

export const ACTIVITY_RUNNING_ROWS = 50;
export const ACTIVITY_WAITING_ROWS = 50;
export const ACTIVITY_RECENT_ROWS = 10;
export const ACTIVITY_WINDOW = '24 hours';

export const measuredAt = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);
export const measuredAtOrNull = (value: unknown): string | null =>
  value == null ? null : measuredAt(value);
export const counted = (value: unknown): number => Number(value ?? 0);

export function translate(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z.object({ code: z.string() }).safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  throw new ServiceUnavailableException(
    { reason: 'job-store-unavailable' },
    { cause: error },
  );
}

/** The status of each cancel refusal (design section 1). */
const cancelRefusalStatuses: Readonly<Record<JobCancelRefusal, number>> = {
  'job-not-found': 404,
  'cancel-not-permitted': 403,
  'job-finished': 409,
  'nothing-to-stop': 409,
};

/**
 * The cancel call raises one reason per refusal as DETAIL, as the released sync start did.
 * conflicts (016). The route maps that reason to its status of design section 1.
 */
export function translateCancel(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z
    .object({ code: z.string(), detail: z.string().optional() })
    .safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (parsed.success && parsed.data.code === 'P0001') {
    const refusal = jobCancelRefusalSchema.safeParse(parsed.data.detail);
    if (refusal.success) {
      const response = { reason: refusal.data };
      if (cancelRefusalStatuses[refusal.data] === 404)
        throw new NotFoundException(response);
      if (cancelRefusalStatuses[refusal.data] === 403)
        throw new ForbiddenException(response);
      throw new ConflictException(response);
    }
  }
  throw new ServiceUnavailableException(
    { reason: 'job-store-unavailable' },
    { cause: error },
  );
}

/**
 * A cursor names the last row of the previous page: its created time and its display ID.
 * The query returns the database time as text with microseconds, so the keyset keeps the
 * exact precision that PostgreSQL sorts and compares with.
 */
export function encodeCursor(row: Record<string, unknown>): string {
  const exact = row['created_at_cursor'];
  return Buffer.from(
    JSON.stringify([
      typeof exact === 'string' ? exact : measuredAt(row['created_at']),
      String(row['display_id']),
    ]),
  ).toString('base64url');
}

export function decodeCursor(
  cursor: string | undefined,
): { createdAt: string; displayId: string } | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [createdAt, displayId] = parsed;
      if (
        typeof createdAt === 'string' &&
        typeof displayId === 'string' &&
        !Number.isNaN(Date.parse(createdAt))
      )
        return { createdAt, displayId };
    }
  } catch {
    // A cursor that does not parse answers 400 below.
  }
  throw new BadRequestException({ reason: 'invalid-cursor' });
}

/** The keyset cursor of one executions page: the last execution number of the previous page. */
function decodeExecutionNumberCursor(
  cursor: string | undefined,
): number | null {
  if (!cursor) return null;
  if (/^[1-9]\d{0,17}$/.test(cursor)) {
    const number = Number(cursor);
    if (Number.isSafeInteger(number)) return number;
  }
  throw new BadRequestException({ reason: 'invalid-cursor' });
}

/** The index cursor of one target devices page: the index of the next item. */
function decodeTargetCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  if (/^\d{1,9}$/.test(cursor)) {
    const index = Number(cursor);
    if (Number.isSafeInteger(index)) return index;
  }
  throw new BadRequestException({ reason: 'invalid-cursor' });
}

const actionKinds: Readonly<Record<JobAction, string>> = {
  'update-device-annotations': 'device-update',
  'refresh-inventory': 'inventory-refresh',
  'reboot-devices': 'device-command',
  'wipe-user-data': 'device-command',
  'powerwash-devices': 'device-command',
  'disable-devices': 'device-status',
  'reenable-devices': 'device-status',
  'deprovision-devices': 'device-status',
  'export-devices': 'device-export',
  'validate-device-import': 'device-import',
  // The category job and the value job (document B sections 7.1 and 7.2).
  'create-category': 'user-schema-change',
  'edit-category': 'user-schema-change',
  'delete-category': 'user-schema-change',
  'set-attributes': 'user-attribute-update',
  // The one import job of Execute (IMP-2 addendum E1).
  'apply-device-import': 'device-import-apply',
};

/**
 * The plan action of each category job action. All three share the `user-schema-change` kind, so the
 * plan row decides which job of the kind matches an action filter.
 */
const categoryActions: Readonly<Record<string, JobAction>> = {
  'create-category': 'create-category',
  'edit-category': 'edit-category',
  'delete-category': 'delete-category',
};

/** The job action of one write row. A missing action reads as the annotated-location update. */
const writeActions: Readonly<Record<string, JobAction>> = {
  'annotated-location': 'update-device-annotations',
  reboot: 'reboot-devices',
  'wipe-users': 'wipe-user-data',
  powerwash: 'powerwash-devices',
  disable: 'disable-devices',
  reenable: 'reenable-devices',
  deprovision: 'deprovision-devices',
};

/**
 * The stored action of each public command or status job action. The action filter needs this
 * direction: both commands share the `device-command` kind, and all three status changes share
 * `device-status`, so the stored row decides which job of the kind matches.
 */
const storedActions: Readonly<Partial<Record<JobAction, string>>> = {
  'reboot-devices': 'reboot',
  'wipe-user-data': 'wipe-users',
  'powerwash-devices': 'powerwash',
  'disable-devices': 'disable',
  'reenable-devices': 'reenable',
  'deprovision-devices': 'deprovision',
};

/** The operation word of each command or status job action. */
const operationWords: Readonly<
  Partial<Record<JobAction, JobOperation['operation']>>
> = {
  'reboot-devices': 'reboot',
  'wipe-user-data': 'wipe-users',
  'powerwash-devices': 'powerwash',
  'disable-devices': 'disable',
  'reenable-devices': 'reenable',
  'deprovision-devices': 'deprovision',
};

/**
 * The plan state of a validation job. The API derives `expired` from the expiry, because no writer
 * changes a stale open plan (design section 1). The state stays as stored for every other value.
 */
function planStateOf(
  row: Record<string, unknown>,
  now: number,
): JobImportSummary['planState'] {
  const state = (row['plan_state'] as JobImportSummary['planState']) ?? null;
  if (state !== 'open' || row['plan_expires_at'] == null) return state;
  return Date.parse(measuredAt(row['plan_expires_at'])) <= now
    ? 'expired'
    : 'open';
}

/**
 * The stored action of one job row (eng-lead ruling on open point 4). A new-model row holds the
 * write-once `cc.jobs.action` that `cc.create_job` writes, and it holds no detail row. An old row
 * keeps the detail source of its kind: `cc.device_update_jobs.action` for a write job, and the
 * category plan action. Every read statement projects the detail action as `detail_action`, so the
 * two sources never share one column name (review R1).
 */
function storedActionOf(row: Record<string, unknown>): unknown {
  const typed = row['type'] !== null && row['type'] !== undefined;
  return typed ? row['action'] : (row['detail_action'] ?? row['action']);
}

/**
 * The job action of one header row. The kind decides first, then the write action, the category plan
 * action, or the value job. A typed category row stores its action in `cc.jobs.action`, and an old
 * category row stores it in its plan row (card J4).
 */
export function actionOf(row: Record<string, unknown>): JobAction {
  const kind = String(row['kind']);
  if (kind === 'inventory-refresh') return 'refresh-inventory';
  if (kind === 'device-export') return 'export-devices';
  if (kind === 'device-import') return 'validate-device-import';
  // The one import job stores `import-changes` in its detail row (IMP-2 addendum E1).
  if (kind === 'device-import-apply') return 'apply-device-import';
  if (kind === 'user-attribute-update') return 'set-attributes';
  if (kind === 'user-schema-change') {
    // A typed category row reads the stored action. An old row reads the plan row, which holds no
    // value for a typed row (review R1).
    const typed = row['type'] !== null && row['type'] !== undefined;
    const categoryAction = typed ? row['action'] : row['plan_action'];
    return (
      categoryActions[String(categoryAction)] ?? 'update-device-annotations'
    );
  }
  return (
    writeActions[String(storedActionOf(row))] ?? 'update-device-annotations'
  );
}

/**
 * The category block of a category job header (card J4): the display name that the plan writes, or
 * the cached name of a delete. Another kind of job carries none.
 */
function categorySummaryOf(
  row: Record<string, unknown>,
): JobCategorySummary | undefined {
  const scopeName = row['plan_scope_name'];
  return typeof scopeName === 'string' ? { scopeName } : undefined;
}

/**
 * The outcome word of one category job row, from the status of its one call (CA state 07, document B
 * section 7.3). A queued or running job reads pending.
 */
function categoryRowOutcome(status: string): JobOutcome {
  switch (status) {
    case 'completed':
      return 'succeeded';
    case 'failed':
    case 'completed-with-errors':
      return 'failed';
    case 'needs-review':
      return 'unknown';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

/** The page of category result rows that a detail read answers without a query. */
const DEFAULT_CATEGORY_ROWS = 100;
/** The largest page of category result rows. A plan holds at most 200 changes and one rename. */
const MAX_CATEGORY_ROWS = 200;

/**
 * The result row cursor of a category job: the zero-based position of the last returned logical row
 * of the table. The first page carries no cursor. The position stays apart from a value job's stored
 * target ordinal, so the two routes never share a cursor domain.
 */
export function decodeCategoryRowCursor(
  cursor: string | undefined,
): number | null {
  if (!cursor) return null;
  if (/^\d+$/.test(cursor)) {
    const position = Number(cursor);
    if (Number.isSafeInteger(position)) return position;
  }
  throw new BadRequestException({ reason: 'invalid-cursor' });
}

/**
 * The page parameters of a category result read (card J4). Express answers a repeated query key as
 * an array, so the read accepts one string per key. A read validates these parameters only after it
 * identifies a category job, because every other kind of job ignores them (card J4, item 6).
 */
function categoryPageOf(query: unknown): { cursor?: string; limit?: string } {
  const page =
    typeof query === 'object' && query !== null
      ? (query as Record<string, unknown>)
      : {};
  const cursor = page['cursor'];
  const limit = page['limit'];
  if (cursor !== undefined && typeof cursor !== 'string')
    throw new BadRequestException({ reason: 'invalid-cursor' });
  if (limit !== undefined && typeof limit !== 'string')
    throw new BadRequestException({ reason: 'invalid-request' });
  return { cursor, limit };
}

/**
 * The category result table of a category job (card J4, CA state 07). The plan stores each change,
 * the body of the Google call, and migration 030 adds the label of a rename, the info type of each
 * change, and the properties of each change. The job status decides the outcome of the one call,
 * because a plan holds no outcome. The read answers one page with the logical total, so a client
 * never holds the whole table.
 */
function categoryDetailOf(
  row: Record<string, unknown>,
  query: unknown,
): JobCategoryDetail | undefined {
  const changes = row['plan_changes'];
  if (!Array.isArray(changes)) return undefined;
  const { cursor, limit } = categoryPageOf(query);
  const pageSize = limit === undefined ? DEFAULT_CATEGORY_ROWS : Number(limit);
  if (
    !/^\d+$/.test(limit ?? '0') ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_CATEGORY_ROWS
  )
    throw new BadRequestException({ reason: 'invalid-request' });
  const after = decodeCategoryRowCursor(cursor);
  const scopeName = String(row['plan_scope_name']);
  const outcome = categoryRowOutcome(String(row['status']));
  const body = (row['plan_body'] ?? {}) as { fields?: unknown };
  const fields = new Map(
    (Array.isArray(body.fields) ? body.fields : [])
      .filter(
        (field): field is Record<string, unknown> =>
          typeof field === 'object' && field !== null,
      )
      .map((field) => [String(field['fieldName']), field]),
  );
  // Migration 030 stores one info type for each change, in the order of the plan changes. The
  // type stays apart from the body, because a removed attribute leaves the body (CA state 07).
  const types = Array.isArray(row['plan_field_types'])
    ? row['plan_field_types']
    : [];
  const previousName =
    row['plan_previous_name'] == null
      ? null
      : String(row['plan_previous_name']);
  const rows: JobCategoryRow[] = [];
  // A label that the edit moves reads as a rename row above the attribute changes.
  if (previousName !== null && previousName !== scopeName)
    rows.push({
      change: 'rename',
      displayName: scopeName,
      fieldType: null,
      range: null,
      holders: null,
      previousName,
      properties: [],
      outcome,
    });
  for (const [index, change] of changes.entries()) {
    if (typeof change !== 'object' || change === null) continue;
    const rowChange = change as Record<string, unknown>;
    const fieldName = String(rowChange['fieldName']);
    const field = fields.get(fieldName);
    const properties = (
      Array.isArray(rowChange['properties'])
        ? rowChange['properties'].map(String)
        : []
    ) as NonNullable<JobCategoryRow['properties']>;
    // A same-name replacement keeps the cached type of its Removed row and the body type of its
    // Added row, so the stored entry must name the same change before it decides the type.
    const stored = types[index];
    const storedType =
      typeof stored === 'object' &&
      stored !== null &&
      String((stored as Record<string, unknown>)['fieldName']) === fieldName
        ? (stored as Record<string, unknown>)['fieldType']
        : undefined;
    const spec = field?.['numericIndexingSpec'];
    rows.push({
      change: actionChangeOf(String(rowChange['change'])),
      displayName: String(rowChange['displayName']),
      fieldType: (storedType ?? field?.['fieldType'] ?? null) as
        | JobCategoryRow['fieldType']
        | null,
      range:
        rowChange['change'] === 'changed' &&
        properties.includes('numericIndexingSpec') &&
        typeof spec === 'object' &&
        spec !== null
          ? {
              minValue: numberOrNull(
                (spec as Record<string, unknown>)['minValue'],
              ),
              maxValue: numberOrNull(
                (spec as Record<string, unknown>)['maxValue'],
              ),
            }
          : null,
      holders:
        rowChange['holders'] == null ? null : Number(rowChange['holders']),
      previousName: null,
      properties,
      outcome,
    });
  }
  const start = after === null ? 0 : after + 1;
  const page = rows.slice(start, start + pageSize);
  const end = start + page.length;
  return jobCategoryDetailSchema.parse({
    scopeName,
    previousName,
    rows: page,
    total: rows.length,
    nextCursor: end < rows.length ? String(end - 1) : null,
  });
}

/** The plan change of one row, as the contract names it. */
function actionChangeOf(change: string): JobCategoryRow['change'] {
  return change === 'added' || change === 'removed' || change === 'changed'
    ? change
    : 'changed';
}

/** A stored range bound, or null when the bound is open or absent. */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The shown status of SO-2 A and design decision 1: a job sits in Waiting while no batch of it has
 * started, so a pipeline job reads as `queued` until its first batch claim. The stored status stays
 * `running`, because the batch reservation claims only a running job and the planner, the cancel,
 * the recovery, and the fan-in read that stored status. The SQL fragment and the function below
 * are the one rule in its two forms.
 */
export const PIPELINE_QUEUED_SQL =
  "j.status='running' AND j.batch_count IS NOT NULL AND j.started_at IS NULL";

/**
 * The latest execution of a new-model job, as the lateral join `x` of every job read (ruling 2).
 * A row without a type joins no execution, so the old rows keep their columns. Every column
 * carries the `execution_` prefix, so `SELECT j.*, x.*` answers one row without a duplicate name.
 */
export const EXECUTION_JOIN_SQL = `LEFT JOIN LATERAL (
  SELECT e.execution_id AS execution_id, e.number AS execution_number,
    e.status AS execution_status, e.current_step AS execution_current_step,
    e.success_count AS execution_success_count, e.failure_count AS execution_failure_count,
    e.failure AS execution_failure, e.started_at AS execution_started_at,
    e.finished_at AS execution_finished_at, e.cancel_requested_at AS execution_cancel_requested_at,
    e.cancel_requested_by AS execution_cancel_requested_by
  FROM cc.job_executions e
  WHERE j.type IS NOT NULL AND e.job_id=j.job_id
  ORDER BY e.number DESC LIMIT 1) x ON true`;

/**
 * The status that one job row shows (rulings 2 and 3). A new-model row shows the status of its
 * latest execution, or `accepted` before the first execution. An old row keeps the rule of
 * `PIPELINE_QUEUED_SQL`. The SQL fragment and the summary functions are the one rule in its forms.
 */
export const SHOWN_STATUS_SQL =
  "(CASE WHEN j.type IS NOT NULL THEN COALESCE(x.execution_status,'accepted') WHEN " +
  `${PIPELINE_QUEUED_SQL} THEN 'queued' ELSE j.status END)`;

/** The end time that one job row shows (ruling 3). A new-model row reads its execution. */
export const SHOWN_FINISHED_SQL =
  '(CASE WHEN j.type IS NOT NULL THEN x.execution_finished_at ELSE j.finished_at END)';

/** The step states of one job row, as the step query of this answer attached them. */
function executionStepsOf(
  row: Record<string, unknown>,
): readonly ExecutionStepState[] {
  const value = row['execution_steps'];
  return Array.isArray(value) ? (value as ExecutionStepState[]) : [];
}

/** The status that one job row shows. See `PIPELINE_QUEUED_SQL` for the same rule in SQL. */
export function shownStatus(row: Record<string, unknown>): JobStatus {
  const hasBatch =
    row['batch_count'] !== null && row['batch_count'] !== undefined;
  const notStarted =
    row['started_at'] === null || row['started_at'] === undefined;
  if (row['status'] === 'running' && hasBatch && notStarted) return 'queued';
  return row['status'] as JobStatus;
}

/** The heading that the scope block shows: a validation job counts distinct devices. */
export function deviceCountOf(row: Record<string, unknown>): number | null {
  const total =
    row['target_count'] == null ? null : Number(row['target_count']);
  return row['kind'] === 'device-import-apply' && row['type'] == null
    ? row['device_count'] == null
      ? null
      : Number(row['device_count'])
    : total;
}

/** The progress block of one summary, from its six counters and its total. */
export function progressOf(
  total: number | null,
  counters: {
    succeeded: number;
    failed: number;
    unknown: number;
    skipped: number;
    expired: number;
    cancelled: number;
  },
): JobSummary['progress'] {
  return {
    total,
    ...counters,
    pending:
      total === null
        ? null
        : Math.max(
            0,
            total -
              counters.succeeded -
              counters.failed -
              counters.unknown -
              counters.skipped -
              counters.expired -
              counters.cancelled,
          ),
  };
}

/** The schedule link of one summary row (slice 11c Ruling 11). The key stays absent for a job
 * without a schedule, so every reader that does not join the schedule keeps its answer. */
function scheduleRefOf(row: Record<string, unknown>): {
  schedule?: { displayId: string };
} {
  return row['schedule_display_id'] == null
    ? {}
    : { schedule: { displayId: String(row['schedule_display_id']) } };
}

/**
 * The summary of one new-model job (ruling 3). Status, both times, both counts, the failure, and
 * the cancel request read the latest execution. The total, the action, the scope, and the job
 * identity read the job row. The progress counts leave the other four counters at 0 (open point
 * 3). The phase reads its step only for an export or validation action (ruling 5).
 */
export function executionJobSummary(
  row: Record<string, unknown>,
  reads: Readonly<Record<string, JobTypeRead>> = JOB_TYPE_READS,
  now: number = Date.now(),
): JobSummary {
  const type = row['type'] == null ? null : String(row['type']);
  const status = String(row['execution_status'] ?? 'accepted') as JobStatus;
  const terminal = TERMINAL_EXECUTION_STATUSES.has(status);
  const total =
    row['target_count'] == null ? null : Number(row['target_count']);
  const steps = executionStepsOf(row);
  const action = actionOf(row);
  const counts = executionProgressCounts(
    {
      type,
      terminal,
      successCount: counted(row['execution_success_count']),
      failureCount: counted(row['execution_failure_count']),
      steps,
    },
    reads,
  );
  // A stored request names the person from the header join of the execution cancel requester.
  const cancelAt = row['execution_cancel_requested_at'];
  // A typed category row keeps its scope name in `target_org_unit_paths` at creation. The list
  // reads that metadata column and opens no file (open point 1, eng-lead ruling).
  const paths = row['target_org_unit_paths'];
  const category =
    type === 'userSchemaChange'
      ? categorySummaryOf({
          plan_scope_name:
            Array.isArray(paths) && typeof paths[0] === 'string'
              ? paths[0]
              : null,
        })
      : undefined;
  return jobSummarySchema.parse({
    jobId: row['job_id'],
    displayId: row['display_id'],
    revision: Number(row['revision']),
    action,
    status,
    entityType: row['entity_type'],
    scope: { kind: row['scope_kind'], deviceCount: deviceCountOf(row) },
    ...scheduleRefOf(row),
    ...(category === undefined ? {} : { category }),
    requestedBy: {
      id: row['requested_by'],
      displayName: row['requested_by_name'],
    },
    createdAt: measuredAt(row['created_at']),
    startedAt: measuredAtOrNull(row['execution_started_at']),
    finishedAt: measuredAtOrNull(row['execution_finished_at']),
    progress: progressOf(total, {
      ...counts,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
    }),
    phase: executionPhase(
      {
        type,
        action,
        status,
        currentStep:
          row['execution_current_step'] == null
            ? null
            : String(row['execution_current_step']),
        steps,
        sourceType:
          row['import_source_type'] == null
            ? null
            : String(row['import_source_type']),
      },
      reads,
    ),
    // A new-model job holds no export or import detail row. The export purpose and the import
    // facts come from its job files, which the read attaches as `export_purpose` and
    // `import_outputs` (review R6, slice 9b scope item 8).
    exportSummary:
      row['export_purpose'] == null
        ? null
        : { purpose: row['export_purpose'] as JobExportPurpose },
    importSummary: executionImportSummaryOf(row, status, now),
    failure: (row['execution_failure'] as JobSummary['failure']) ?? null,
    cancelRequest:
      cancelAt == null
        ? null
        : {
            at: measuredAt(cancelAt),
            by: {
              id: row['execution_cancel_requested_by'],
              displayName: row['execution_cancel_requested_by_name'],
            },
          },
  });
}

/** The plan object that `cc.read_import_job` answers for a finished validation execution. */
const importPlanReadSchema = z.object({
  planId: z.uuid(),
  revision: z.number().int().min(1),
  state: z.string(),
  expiresAt: z.unknown(),
  changedBy: z.uuid().nullable(),
  changedByDisplayName: z.string().nullable(),
  changedAt: z.unknown(),
});

/**
 * The source block of one new-model validation job detail (review R4). The jobConfig names the
 * source; the outputs answer the row facts and the refusal text. A running job keeps zero rows.
 */
function executionImportSourceOf(
  row: Record<string, unknown>,
): JobDetail['importSource'] {
  if (row['type'] !== 'deviceImportValidate') return null;
  const source = row['import_source'] as
    | ExecutionImportSource
    | null
    | undefined;
  const outputs = row['import_outputs'] as
    | ExecutionImportOutputs
    | null
    | undefined;
  const name = source?.name ?? outputs?.source.name ?? null;
  if (name === null) return null;
  const counts = outputs?.counts;
  const rowsRead = counts?.rows ?? 0;
  const unchanged = counts?.unchanged ?? 0;
  const sourceType =
    source?.type ??
    ('csv' as NonNullable<JobDetail['importSource']>['sourceType']);
  return {
    name,
    sourceType: sourceType as NonNullable<
      JobDetail['importSource']
    >['sourceType'],
    sizeBytes: source?.sizeBytes ?? outputs?.source.sizeBytes ?? 0,
    rowsRead,
    candidateRows: Math.max(0, rowsRead - unchanged),
    tabTitle: source?.tabTitle ?? null,
    refusalText: outputs?.refusal?.text ?? null,
  };
}

/**
 * The plan block of one new-model validation job detail (review R4 and ruling 4). The plan exists
 * only when the execution ended completed or completed-with-errors with a proposed row. Its
 * identity, revision, expiry, and change metadata come from `cc.read_import_job`.
 */
function executionImportPlanOf(
  row: Record<string, unknown>,
  now: number,
): JobDetail['plan'] {
  const parsed = importPlanReadSchema.safeParse(row['import_plan']);
  if (!parsed.success) return null;
  const outputs = row['import_outputs'] as
    | ExecutionImportOutputs
    | null
    | undefined;
  if (
    outputs === null ||
    outputs === undefined ||
    outputs.counts.proposed === 0
  )
    return null;
  const plan = parsed.data;
  const expiresAt = measuredAt(plan.expiresAt);
  const state: 'open' | 'expired' | 'cancelled' | 'executed' =
    plan.state === 'cancelled' || plan.state === 'executed'
      ? plan.state
      : Date.parse(expiresAt) <= now
        ? 'expired'
        : 'open';
  return {
    planId: plan.planId,
    revision: plan.revision,
    state,
    expiresAt,
    changedBy:
      plan.changedBy === null
        ? null
        : {
            id: plan.changedBy,
            displayName: plan.changedByDisplayName ?? '',
          },
    changedAt: measuredAtOrNull(plan.changedAt),
  };
}

/**
 * The import summary of a new-model validation job (slice 9b scope item 8). The mode is the job's
 * stored action; the counts and the refusal code come from the `outputs` block of its results
 * file. The plan exists only after a completed execution with a proposed row (ruling 4).
 */
function executionImportSummaryOf(
  row: Record<string, unknown>,
  status: JobStatus,
  now: number,
): JobImportSummary | null {
  if (row['type'] !== 'deviceImportValidate') return null;
  const outputs =
    row['import_outputs'] == null
      ? null
      : (row['import_outputs'] as ExecutionImportOutputs);
  const finished = status === 'completed' || status === 'completed-with-errors';
  let planState: JobImportSummary['planState'] = null;
  const proposed = outputs?.counts.proposed ?? 0;
  if (finished && proposed > 0) {
    const stored = row['import_plan_state'];
    if (
      stored === 'cancelled' ||
      stored === 'executed' ||
      stored === 'expired'
    ) {
      planState = stored;
    } else {
      const finishedAt = row['execution_finished_at'];
      const expired =
        finishedAt != null &&
        Date.parse(measuredAt(finishedAt)) + 60 * 60 * 1000 <= now;
      planState = expired ? 'expired' : 'open';
    }
  }
  return {
    mode: deviceImportModeSchema.parse(row['action']),
    planState,
    proposed,
    rejected: outputs?.counts.rejected ?? 0,
    refusal: outputs?.refusal?.code ?? null,
  };
}

/** One job header row as a summary of section 2.5. A new-model row takes its own branch. */
export function jobSummary(
  row: Record<string, unknown>,
  now: number = Date.now(),
): JobSummary {
  if (row['type'] !== null && row['type'] !== undefined)
    return executionJobSummary(row, JOB_TYPE_READS, now);
  return pipelineJobSummary(row, now);
}

/** The summary of one job row of the old pipeline, unchanged from the base commit. */
function pipelineJobSummary(
  row: Record<string, unknown>,
  now: number = Date.now(),
): JobSummary {
  const total =
    row['target_count'] == null ? null : Number(row['target_count']);
  // The heading of an import job counts distinct devices, and one device can hold two items
  // (IMP-2 addendum section 7 and E8). Every other job keeps the item count.
  const deviceCount = deviceCountOf(row);
  const succeeded = counted(row['succeeded']);
  const failed = counted(row['failed']);
  const unknown = counted(row['unknown']);
  const skipped = counted(row['skipped']);
  const expired = counted(row['expired']);
  const cancelled = counted(row['cancelled']);
  // The phase of an export or a validation job (design section 2). A finished job keeps the phase
  // of its last batch, its refusal, or its stop.
  const phase =
    row['phase'] == null
      ? null
      : {
          name: row['phase'],
          done: counted(row['phase_done']),
          total: row['phase_total'] == null ? null : Number(row['phase_total']),
        };
  // The blocks of design section 1, from the export and import detail rows. Each stays null for
  // another kind of job.
  const exportSummary =
    row['export_purpose'] == null ? null : { purpose: row['export_purpose'] };
  const importSummary =
    row['import_mode'] == null
      ? null
      : {
          mode: row['import_mode'],
          planState: planStateOf(row, now),
          proposed: counted(row['proposed']),
          rejected: counted(row['rejected']),
          refusal: (row['refusal'] as string | null) ?? null,
        };
  const category = categorySummaryOf(row);
  return jobSummarySchema.parse({
    jobId: row['job_id'],
    displayId: row['display_id'],
    revision: Number(row['revision']),
    action: actionOf(row),
    status: shownStatus(row),
    entityType: row['entity_type'],
    scope: { kind: row['scope_kind'], deviceCount },
    ...(category === undefined ? {} : { category }),
    ...scheduleRefOf(row),
    requestedBy: {
      id: row['requested_by'],
      displayName: row['requested_by_name'],
    },
    createdAt: measuredAt(row['created_at']),
    startedAt: measuredAtOrNull(row['started_at']),
    finishedAt: measuredAtOrNull(row['finished_at']),
    progress: {
      total,
      succeeded,
      failed,
      unknown,
      skipped,
      expired,
      // An operation that never left the worker has settled, so it is not pending (design section 1).
      cancelled,
      pending:
        total === null
          ? null
          : Math.max(
              0,
              total -
                succeeded -
                failed -
                unknown -
                skipped -
                expired -
                cancelled,
            ),
    },
    // The blocks of design section 1, from the phase columns and the detail tables.
    phase,
    exportSummary,
    importSummary,
    failure: row['failure'],
    // The stored request, with the person in the shape of requestedBy (design section 5).
    cancelRequest:
      row['cancel_requested_at'] == null
        ? null
        : {
            at: measuredAt(row['cancel_requested_at']),
            by: {
              id: row['cancel_requested_by'],
              displayName: row['cancel_requested_by_name'],
            },
          },
  });
}

/** The field IDs of an update operation, in contract order (design addendum section 1). */
export const operationFieldOrder = [
  'annotatedLocation',
  'annotatedAssetId',
  'annotatedUser',
  'notes',
  'orgUnitPath',
] as const;

/**
 * The operation page cursor of section 2.5: the operation number and the field position of the
 * last row. A command or status row holds position 0 (design addendum section 1).
 */
export function operationCursor(row: Record<string, unknown>): string {
  return `${String(row['operation_number'])}:${Number(row['field_position'] ?? 0)}`;
}

/**
 * The cursor shape of the operations route. The route answers `<number>:<position>`, so the query
 * schema accepts the cursor that the route itself returned. `decodeOperationCursor` bounds each
 * position and answers `job-not-found` for a cursor outside the domain.
 */
export const operationCursorSchema = z.string().regex(/^\d+:\d+$/);

export function decodeOperationCursor(
  cursor: string | undefined,
): { number: number; position: number } | null {
  if (!cursor) return null;
  const [number, position, ...rest] = cursor.split(':');
  const parsedNumber = Number(number);
  const parsedPosition = Number(position);
  if (
    rest.length === 0 &&
    Number.isInteger(parsedNumber) &&
    parsedNumber >= 1 &&
    Number.isInteger(parsedPosition) &&
    parsedPosition >= 0
  )
    return { number: parsedNumber, position: parsedPosition };
  throw new NotFoundException({ reason: 'job-not-found' });
}

/**
 * The result row cursor of the value job: the user ordinal and the attribute. The route answers
 * `<ordinal>:<schemaName>.<fieldName>`, so the query schema accepts the cursor that it returned.
 * A stored target ordinal starts at zero, so the decoder accepts zero. The operation number of a
 * row starts at one, and it stays apart from this cursor.
 */
export const attributeRowCursorSchema = z
  .string()
  .regex(/^\d+:[A-Za-z0-9_-]{1,200}\.[A-Za-z0-9_-]{1,200}$/);

export function decodeAttributeRowCursor(
  cursor: string | undefined,
): { ordinal: number; schemaName: string; fieldName: string } | null {
  if (!cursor) return null;
  const match = /^(\d+):([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{1,200})$/.exec(
    cursor,
  );
  const ordinal = match ? Number(match[1]) : NaN;
  if (match && Number.isSafeInteger(ordinal) && ordinal >= 0)
    return { ordinal, schemaName: match[2]!, fieldName: match[3]! };
  throw new BadRequestException({ reason: 'invalid-cursor' });
}

/** One value result row of card J4, from one frozen user row and one stored value. */
function attributeRow(row: Record<string, unknown>): JobAttributeRow {
  const failure = row['failure'] == null ? null : String(row['failure']);
  const reason =
    row['google_reason'] == null ? null : String(row['google_reason']);
  const outcome = String(row['outcome']);
  return {
    operation: Number(row['operation']),
    userId: String(row['user_id']),
    userName: row['user_name'] == null ? null : String(row['user_name']),
    primaryEmail: String(row['primary_email']),
    attribute: userAttributeKey(
      String(row['schema_name']),
      String(row['field_name']),
    ),
    displayName: String(row['display_name']),
    currentValue: wireValue(row['current_value']),
    newValue: wireValue(row['requested_value']),
    // A row that the worker has not reached yet reads pending, as the job progress does.
    outcome:
      outcome === 'pending' || outcome === 'dispatched'
        ? 'pending'
        : (outcome as JobOutcome),
    failureText:
      failure === null ? null : userAttributeFailureText(failure, reason),
  };
}

/** The cursor of one value result row: the user ordinal and the attribute. */
export function attributeRowCursor(row: Record<string, unknown>): string {
  return `${String(row['ordinal'])}:${String(row['schema_name'])}.${String(
    row['field_name'],
  )}`;
}

/**
 * The status action that an import job row requests, from the value that the planner wrote
 * (`job-planner.ts` `STATUS_REQUEST`). The one import job stores one action for every row, so a
 * status row names its own action by its requested value (IMP-2 addendum section 9).
 */
const importStatusOperations: Readonly<
  Record<string, JobOperation['operation']>
> = {
  DISABLED: 'disable',
  ACTIVE: 'reenable',
  DEPROVISIONED: 'deprovision',
};

/** The operation word of one row: the write action, the Move of a path, or the field mode. */
function operationOf(
  row: Record<string, unknown>,
  field: JobOperation['field'],
): JobOperation['operation'] {
  const action = writeActions[String(row['action'])];
  const word = action === undefined ? undefined : operationWords[action];
  if (word !== undefined) return word;
  // Organization unit offers Move alone (design addendum section 1).
  if (field === 'orgUnitPath') return 'move';
  // Each annotation field row carries its own request, and a null request is the Clear mode
  // (addendum section 2). The job-wide header names no field, so the row decides its mode.
  if (field !== null)
    return row['field_requested_value'] == null ? 'clear' : 'replace';
  // A status row of the one import job names its action by the value that it requests.
  const importAction = importStatusOperations[String(row['requested_value'])];
  if (importAction !== undefined) return importAction;
  return 'replace';
}

/**
 * One operation row of a value job (design card K24, B section 7.2). A value operation is one user,
 * so `deviceId` names the user and `serialNumber` the primary email. The requested and observed
 * values stay null, because one operation covers several attributes and the contract carries one
 * string for each.
 */
export function valueOperation(
  row: Record<string, unknown>,
  displayId: string,
  operationNumber: number,
): JobOperation {
  const status = String(row['outcome']);
  return {
    operationId: `${displayId}-${operationNumber}`,
    deviceId: String(row['user_id']),
    serialNumber: String(row['primary_email'] ?? ''),
    // A user operation carries the organization unit of the cached user, or the root unit.
    orgUnitPath: String(row['org_unit_path'] ?? '/'),
    field: null,
    operation: 'replace',
    baselineValue: null,
    requestedValue: null,
    outcome:
      status === 'dispatched' || status === 'pending'
        ? 'pending'
        : (status as JobOperation['outcome']),
    outcomeReason: (row['outcome_reason'] as string | null) ?? null,
    googleStatus:
      row['google_status'] == null ? null : Number(row['google_status']),
    googleReason: (row['google_reason'] as string | null) ?? null,
    observedValue: null,
    verifiedBy: (row['verified_by'] as JobOperation['verifiedBy']) ?? null,
    commandId: null,
    // The stored last observation stays as evidence. A value operation names no command.
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    updatedAt: measuredAt(row['updated_at']),
  };
}

/**
 * One operation row. A dispatched or issued operation reads pending (section 2.2). An update row
 * reads its baseline, request, and observation from its field row, so every row of one device
 * carries the result of that device's one PATCH (design addendum section 1).
 */
export function jobOperation(
  row: Record<string, unknown>,
  displayId: string,
): JobOperation {
  const status = String(row['status']);
  const field = (row['field'] as JobOperation['field']) ?? null;
  const number = String(row['operation_number']);
  const fieldValue = (name: string): string | null =>
    field === null
      ? ((row[name] as string | null) ?? null)
      : ((row[`field_${name}`] as string | null) ?? null);
  return {
    operationId:
      field === null
        ? `${displayId}-${number}`
        : `${displayId}-${number}-${field}`,
    deviceId: String(row['device_id']),
    serialNumber: String(row['serial_number'] ?? ''),
    orgUnitPath: String(row['org_unit_path'] ?? ''),
    field,
    operation: operationOf(row, field),
    baselineValue: fieldValue('baseline_value'),
    requestedValue: fieldValue('requested_value'),
    outcome:
      status === 'dispatched' || status === 'issued'
        ? 'pending'
        : (status as JobOperation['outcome']),
    outcomeReason: (row['outcome_reason'] as string | null) ?? null,
    googleStatus:
      row['google_status'] == null ? null : Number(row['google_status']),
    googleReason: (row['google_reason'] as string | null) ?? null,
    observedValue: fieldValue('observed_value'),
    verifiedBy: (row['verified_by'] as JobOperation['verifiedBy']) ?? null,
    commandId: (row['command_id'] as string | null) ?? null,
    // The stored last observation stays as evidence. The API exposes it only while the command is issued.
    commandState:
      status === 'issued'
        ? ((row['command_state'] as JobOperation['commandState']) ?? null)
        : null,
    commandExpiresAt: measuredAtOrNull(row['command_expires_at']),
    commandExecutedAt: measuredAtOrNull(row['command_executed_at']),
    updatedAt: measuredAt(row['updated_at']),
  };
}

/**
 * The status action of one failed sample. A status row names its action by the requested value
 * that the planner wrote (`job-planner.ts` `STATUS_REQUEST`). A field row and a command row name
 * none (IMP-2 addendum section 9).
 */
function sampleStatusAction(
  row: Record<string, unknown>,
): JobFailedActivityOperation['statusAction'] {
  if (row['field'] != null) return null;
  const action = importStatusOperations[String(row['requested_value'])];
  return action === 'disable' ||
    action === 'reenable' ||
    action === 'deprovision'
    ? action
    : null;
}

/** Latest activity of one job (section 2.5). Counts come from the job counters, never from the page. */
export function latestActivity(
  job: Record<string, unknown>,
  failed: readonly Record<string, unknown>[],
  unknown: readonly Record<string, unknown>[],
  displayId: string,
): JobLatestActivity {
  return {
    at: measuredAt(job['changed_at']),
    failed: {
      count: counted(job['failed']),
      operations: failed.map(
        (row): JobFailedActivityOperation => ({
          operationId: `${displayId}-${row['operation_number']}`,
          deviceId: String(row['device_id']),
          serialNumber: String(row['serial_number'] ?? ''),
          outcomeReason: (row['outcome_reason'] as string | null) ?? null,
          googleStatus:
            row['google_status'] == null ? null : Number(row['google_status']),
          googleReason: (row['google_reason'] as string | null) ?? null,
          statusAction: sampleStatusAction(row),
          updatedAt: measuredAt(row['updated_at']),
        }),
      ),
    },
    unknown: {
      count: counted(job['unknown']),
      operations: unknown.map(
        (row): JobUnknownActivityOperation => ({
          operationId: `${displayId}-${row['operation_number']}`,
          deviceId: String(row['device_id']),
          serialNumber: String(row['serial_number'] ?? ''),
          updatedAt: measuredAt(row['updated_at']),
        }),
      ),
    },
  };
}

/** The optional dependencies of the jobs reads. The file store serves the export detail only. */
export interface JobsOptions {
  /** The storage root of design 5.1 (`config.artifacts.location`). */
  location?: string;
  /** The job file store factory, as the job start service takes it. */
  store?: (location: string) => Promise<JobFileStore>;
  /** The type read map. The production map is the default, so a test passes its own entry. */
  reads?: Readonly<Record<string, JobTypeRead>>;
}

/**
 * Latest activity of one new-model job (ruling 3). The failed count reads the same mapped progress
 * rule as the summary (review R2): a terminal execution counts its own two counters, and another
 * execution counts the batch sums of the result step of its type. A new-model row holds no per-item
 * samples, so both lists stay empty. A cancelled job keeps its failure count, which the activity
 * panel reads for attention (ruling 7).
 */
export function executionLatestActivity(
  job: Record<string, unknown>,
  reads: Readonly<Record<string, JobTypeRead>> = JOB_TYPE_READS,
): JobLatestActivity {
  const status = String(job['execution_status'] ?? 'accepted');
  const counts = executionProgressCounts(
    {
      type: job['type'] == null ? null : String(job['type']),
      terminal: TERMINAL_EXECUTION_STATUSES.has(status),
      successCount: counted(job['execution_success_count']),
      failureCount: counted(job['execution_failure_count']),
      steps: executionStepsOf(job),
    },
    reads,
  );
  return {
    at: measuredAt(job['changed_at']),
    failed: { count: counts.failed, operations: [] },
    unknown: { count: 0, operations: [] },
  };
}

/**
 * The jobs reads of section 2.5. Every read applies `cc.job_visible` and resolves the display ID
 * to the job ID (section 1.6). A new-model row joins its latest execution and reads its state
 * (design section 14 slice 10a).
 */
export class Jobs {
  private readonly database: JobsDatabase;
  private readonly location: string;
  private readonly store: (location: string) => Promise<JobFileStore>;
  private readonly reads: Readonly<Record<string, JobTypeRead>>;

  constructor(database: JobsDatabase, options: JobsOptions = {}) {
    this.database = database;
    this.location = options.location ?? '';
    this.store =
      options.store ?? ((location) => createJobFileStore({ location }));
    this.reads = options.reads ?? JOB_TYPE_READS;
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async rows(text: string, values: unknown[] = []) {
    try {
      return (await this.database.connection.query(text, values)).rows;
    } catch (error) {
      translate(error);
    }
  }

  /** The connected customer of a caller with jobs:read, jobs:manage, or devices:read (ruling 1). */
  async customer(session: SessionResponse): Promise<string> {
    const rows = await this.rows(
      'SELECT r.customer_id FROM cc.job_reader($1,$2) r',
      this.actor(session),
    );
    const customerId = rows[0]?.['customer_id'];
    if (typeof customerId !== 'string')
      throw new ServiceUnavailableException({ reason: 'connection-required' });
    return customerId;
  }

  /**
   * The customer of one Jobs read. The Jobs gate admits jobs:read, jobs:manage, and devices:read.
   * A caller that reads users alone opens the read of its own jobs (owner ruling 2026-12-13), so
   * the Users gate names the customer. Every read applies `cc.job_visible`, which keeps the job of
   * another requester out. A write route keeps `customer`, so no read admission widens a write.
   */
  async readCustomer(session: SessionResponse): Promise<string> {
    try {
      return await this.customer(session);
    } catch (error) {
      // The Users gate answers the refusal of a caller without users:read unchanged.
      if (!(error instanceof ForbiddenException)) throw error;
      const rows = await this.rows(
        "SELECT r.customer_id FROM cc.entity_job_reader($1,$2,'user') r",
        this.actor(session),
      );
      const customerId = rows[0]?.['customer_id'];
      if (typeof customerId !== 'string')
        throw new ServiceUnavailableException({
          reason: 'connection-required',
        });
      return customerId;
    }
  }

  /** True when `cc.job_visible` passes for one requested-by principal (the Jobs stream). */
  async visible(
    session: SessionResponse,
    customerId: string,
    requestedBy: string,
  ): Promise<boolean> {
    const rows = await this.rows(
      'SELECT cc.job_visible($1,$2,$3,$4) AS visible',
      [...this.actor(session), customerId, requestedBy],
    );
    return rows[0]?.['visible'] === true;
  }

  async list(
    session: SessionResponse,
    customerId: string,
    filters: JobFilters,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<JobList> {
    const actor = this.actor(session);
    const pageSize = Math.min(Math.max(limit ?? 50, 1), 100);
    const after = decodeCursor(cursor);
    const build = (paged: boolean) => {
      const values: unknown[] = [...actor, customerId];
      const where = [
        'j.customer_id=$3',
        'cc.job_visible($1,$2,$3,j.requested_by)',
      ];
      const add = (value: unknown) => {
        values.push(value);
        return `$${values.length}`;
      };
      if (filters.jobId) where.push(`j.display_id=${add(filters.jobId)}`);
      if (filters.status?.length)
        // The filter compares the shown status of both models (ruling 2 and 3), so `queued`
        // selects a not-started pipeline job and a queued execution, and `running` leaves the
        // not-started pipeline job out.
        where.push(`${SHOWN_STATUS_SQL}=ANY(${add(filters.status)}::text[])`);
      if (filters.action?.length) {
        const kinds = [
          ...new Set(filters.action.map((action) => actionKinds[action])),
        ];
        where.push(`j.kind=ANY(${add(kinds)}::text[])`);
        // Both commands share one kind, and so do the three status changes. The stored action
        // narrows each single action, and a mix keeps one predicate that admits every chosen one.
        const stored = filters.action
          .map((action) => storedActions[action])
          .filter((action): action is string => action !== undefined);
        if (stored.length > 0)
          // A typed row reads the stored action of `cc.jobs.action`; an old row keeps the detail
          // row (review R1).
          where.push(
            `(j.kind NOT IN ('device-command','device-status') OR ` +
              `(CASE WHEN j.type IS NOT NULL THEN j.action ELSE u.action END)=ANY(${add(stored)}::text[]))`,
          );
        // The three category actions share one kind. The stored action narrows each single action
        // of a typed row, and the plan row narrows an old row (review R1).
        const categoryPlan = filters.action
          .map((action) => categoryActions[action])
          .filter((action): action is JobAction => action !== undefined);
        if (categoryPlan.length > 0)
          where.push(
            `(j.kind<>'user-schema-change' OR ` +
              `(CASE WHEN j.type IS NOT NULL THEN j.action ELSE catp.action END)=ANY(${add(categoryPlan)}::text[]))`,
          );
      }
      // The entity type of the job names what the count counts (document A section 5).
      if (filters.entityType?.length)
        where.push(`j.entity_type=ANY(${add(filters.entityType)}::text[])`);
      if (filters.requestedBy?.length)
        where.push(`j.requested_by=ANY(${add(filters.requestedBy)}::uuid[])`);
      if (filters.createdFrom)
        where.push(`j.created_at>=${add(filters.createdFrom)}::timestamptz`);
      if (filters.createdTo)
        where.push(`j.created_at<=${add(filters.createdTo)}::timestamptz`);
      // The finished filters compare the shown end time of both models (ruling 2 and 3).
      if (filters.finishedFrom)
        where.push(
          `${SHOWN_FINISHED_SQL}>=${add(filters.finishedFrom)}::timestamptz`,
        );
      if (filters.finishedTo)
        where.push(
          `${SHOWN_FINISHED_SQL}<=${add(filters.finishedTo)}::timestamptz`,
        );
      // Ruling 11: a scheduled job without an execution stays out of the list, its matching count,
      // and the activity panel. The predicate sits in this shared condition, so the count and the
      // page apply the same rule.
      where.push(
        'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
      );
      if (paged && after)
        where.push(
          `(j.created_at,j.display_id)<(${add(after.createdAt)}::timestamptz,${add(after.displayId)})`,
        );
      return { values, where: where.join(' AND ') };
    };
    const countedQuery = build(false);
    // The count answers the row total of all pages, so it joins the execution only when a shown
    // value decides the answer (ruling 2).
    const countedJoin =
      filters.status?.length || filters.finishedFrom || filters.finishedTo
        ? EXECUTION_JOIN_SQL
        : '';
    const countedRow = (
      await this.rows(
        `SELECT count(*)::int AS matching, clock_timestamp() AS observed_at
          FROM cc.jobs j ${countedJoin}
          LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
          LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
          LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
          WHERE ${countedQuery.where}`,
        countedQuery.values,
      )
    )[0];
    const pageQuery = build(true);
    const rows = await this.rows(
      `SELECT j.*, x.*, u.action AS detail_action, u.device_count, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal,
        CASE WHEN sch.schedule_id IS NULL THEN NULL ELSE cc.job_display_id('SCH',sch.display_number) END AS schedule_display_id,
        to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.job_schedules sch ON sch.job_id=j.job_id
        WHERE ${pageQuery.where}
        ORDER BY j.created_at DESC, j.display_id DESC
        LIMIT $${pageQuery.values.length + 1}`,
      [...pageQuery.values, pageSize + 1],
    );
    const page = rows.slice(0, pageSize);
    await this.attachExecutionSteps(actor, customerId, page);
    await this.attachExportPurposes(page);
    await this.attachImportFacts(page, actor, customerId);
    // One clock read gives every row of the page one plan-expiry decision.
    const now = Date.now();
    return jobListSchema.parse({
      jobs: page.map((row) => jobSummary(row, now)),
      matching: counted(countedRow?.['matching']),
      nextCursor:
        rows.length > pageSize && page.length > 0
          ? encodeCursor(page[page.length - 1])
          : null,
      observedAt: measuredAt(countedRow?.['observed_at']),
    });
  }

  /**
   * The executions of one visible job, newest first (slice 11c Ruling 9). The keyset is the
   * execution number: `e.number < cursor`. The progress of every row follows the 10a mapping.
   */
  async executions(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<JobExecutionsPage> {
    const actor = this.actor(session);
    const pageSize = Math.min(Math.max(limit ?? 50, 1), 100);
    const after = decodeExecutionNumberCursor(cursor);
    const job = (
      await this.rows(
        `SELECT j.job_id, j.type,
          to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...actor, customerId, displayId],
      )
    )[0];
    if (job === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const observedAt = measuredAt(job['observed_at']);
    if (job['type'] === null || job['type'] === undefined)
      return jobExecutionsPageSchema.parse({
        executions: [],
        matching: 0,
        nextCursor: null,
        observedAt,
      });
    const jobId = String(job['job_id']);
    const countedRow = (
      await this.rows(
        `SELECT count(*)::int AS matching
          FROM cc.job_executions e
          JOIN cc.jobs j ON j.job_id=e.job_id
          WHERE e.job_id=$4 AND j.customer_id=$3
            AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...actor, customerId, jobId],
      )
    )[0];
    const pageValues: unknown[] = [...actor, customerId, jobId];
    let afterSql = '';
    if (after !== null) {
      pageValues.push(after);
      afterSql = ` AND e.number<$${pageValues.length}`;
    }
    pageValues.push(pageSize + 1);
    const rows = await this.rows(
      `SELECT e.execution_id, e.number, e.trigger, e.status, e.failure,
        e.success_count, e.failure_count, e.current_step,
        to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
        to_char(e.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
        to_char(e.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at,
        j.type, j.kind, j.target_count
        FROM cc.job_executions e
        JOIN cc.jobs j ON j.job_id=e.job_id
        WHERE e.job_id=$4 AND j.customer_id=$3
          AND cc.job_visible($1,$2,$3,j.requested_by)${afterSql}
        ORDER BY e.number DESC
        LIMIT $${pageValues.length}`,
      pageValues,
    );
    const page = rows.slice(0, pageSize);
    const active = page.filter(
      (row) => !TERMINAL_EXECUTION_STATUSES.has(String(row['status'])),
    );
    if (active.length > 0)
      await loadExecutionSteps(
        (text, values) => this.rows(text, values ?? []),
        actor,
        customerId,
        active,
      );
    const executions = page.map((row): JobExecution => {
      const status = String(row['status']) as JobStatus;
      const terminal = TERMINAL_EXECUTION_STATUSES.has(status);
      const type = String(row['type']);
      const total =
        row['target_count'] == null ? null : Number(row['target_count']);
      const steps = executionStepsOf(row);
      const counts = executionProgressCounts(
        {
          type,
          terminal,
          successCount: counted(row['success_count']),
          failureCount: counted(row['failure_count']),
          steps,
        },
        this.reads,
      );
      return {
        number: Number(row['number']),
        trigger: String(row['trigger']) as JobExecution['trigger'],
        status,
        progress: progressOf(total, {
          ...counts,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
        }),
        failure: (row['failure'] as JobExecution['failure']) ?? null,
        createdAt: measuredAt(row['created_at']),
        startedAt: measuredAtOrNull(row['started_at']),
        finishedAt: measuredAtOrNull(row['finished_at']),
      };
    });
    return jobExecutionsPageSchema.parse({
      executions,
      matching: counted(countedRow?.['matching']),
      nextCursor:
        rows.length > pageSize && page.length > 0
          ? String(page[page.length - 1]['number'])
          : null,
      observedAt,
    });
  }

  /**
   * The target devices of one visible job, in the order of `jobConfig.json` (slice 11c
   * Ruling 10). The page reads the file once and attaches serial number and organization unit from
   * the cache in one query. Full sync jobs and jobs without a devices list answer 409.
   */
  async targets(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<JobTargetsPage> {
    const actor = this.actor(session);
    const pageSize = Math.min(Math.max(limit ?? 50, 1), 100);
    const start = decodeTargetCursor(cursor);
    const job = (
      await this.rows(
        `SELECT j.job_id, j.type
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...actor, customerId, displayId],
      )
    )[0];
    if (job === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const type = job['type'] == null ? null : String(job['type']);
    if (type === 'deviceFullSync' || type === 'userFullSync')
      throw new ConflictException({ reason: 'job-targets-unavailable' });
    const jobId = String(job['job_id']);
    let store;
    try {
      store = await this.store(this.location);
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    const ids = await readExecutionTargets(store, jobId);
    if (ids === null)
      throw new ConflictException({ reason: 'job-targets-unavailable' });
    const pageIds = ids.slice(start, start + pageSize);
    const end = start + pageIds.length;
    const cache = new Map<string, Record<string, unknown>>();
    if (pageIds.length > 0) {
      const deviceRows = await this.rows(
        `SELECT d.device_id, d.serial_number, d.org_unit_path
          FROM cc.devices d
          JOIN cc.jobs j ON j.job_id=$4
          WHERE d.customer_id=$3 AND j.customer_id=$3
            AND cc.job_visible($1,$2,$3,j.requested_by)
            AND d.device_id=ANY($5::text[])`,
        [...actor, customerId, jobId, pageIds],
      );
      for (const device of deviceRows)
        cache.set(String(device['device_id']), device);
    }
    return jobTargetsPageSchema.parse({
      targets: pageIds.map((deviceId): JobTarget => {
        const device = cache.get(deviceId);
        return {
          deviceId,
          serialNumber:
            device?.['serial_number'] == null
              ? null
              : String(device['serial_number']),
          orgUnitPath:
            device?.['org_unit_path'] == null
              ? null
              : String(device['org_unit_path']),
        };
      }),
      matching: ids.length,
      nextCursor: end < ids.length ? String(end) : null,
    });
  }

  /**
   * The step states of the latest executions of one answer, in one query (ruling 3). The shared
   * read joins `cc.jobs` and applies `cc.job_visible`, as every execution read does (ruling 8).
   */
  private attachExecutionSteps(
    actor: [string, number],
    customerId: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    return loadExecutionSteps(
      (text, values) => this.rows(text, values ?? []),
      actor,
      customerId,
      rows,
    );
  }

  /** The header of one visible job, with the write rows and the confirmer of a write job. */
  async header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const row = (
      await this.rows(
        `SELECT j.*, x.*, p.display_name AS requested_by_name,
          cb.display_name AS cancel_requested_by_name,
          xcb.display_name AS execution_cancel_requested_by_name,
          u.confirmed_by, u.action AS detail_action, u.device_count, c.changes, pr.deprovision_reason,
          catp.action AS plan_action,
          COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
          catp.body AS plan_body,
          catp.changes AS plan_changes, catp.previous_display_name AS plan_previous_name,
          catp.change_field_types AS plan_field_types,
          cp.display_name AS confirmed_by_name, pr.display_id AS preview_display_id,
          e.purpose AS export_purpose,
          e.format AS export_format, e.spreadsheet_id,
          e.file_name, e.file_size_bytes, e.file_row_count, e.file_column_count, e.file_expires_at,
          i.mode AS import_mode, i.source_type, i.source_name, i.source_tab_title,
          i.source_size_bytes, i.rows_read, i.candidate_rows,
          i.proposed, i.rejected,
          i.refusal, i.refusal_text, i.plan_id, i.plan_revision, i.plan_state, i.plan_expires_at,
          i.plan_changed_by, i.plan_changed_at, pc.display_name AS plan_changed_by_name,
          impj.display_id AS import_display_id
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.application_principals pc ON pc.id=i.plan_changed_by
        LEFT JOIN cc.jobs impj ON impj.job_id=u.import_job_id
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(
            jsonb_strip_nulls(jsonb_build_object('field',ch.field,'mode',ch.mode,'value',ch.value))
            ORDER BY array_position($5::text[],ch.field)) AS changes
          FROM cc.device_update_changes ch WHERE ch.preview_id=u.preview_id) c ON true
        LEFT JOIN cc.application_principals cp ON cp.id=u.confirmed_by
        LEFT JOIN cc.device_update_previews pr ON pr.preview_id=u.preview_id
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...this.actor(session), customerId, displayId, operationFieldOrder],
      )
    )[0];
    if (row !== undefined) {
      await this.attachExecutionSteps(this.actor(session), customerId, [row]);
      await this.attachExportPurposes([row]);
      await this.attachImportFacts([row], this.actor(session), customerId);
    }
    return row;
  }

  /**
   * The changes of an executed plan by outcome (design section 8). A change without a link counts
   * as not run, and a linked change counts as pending, because card B10a removes the operation
   * read. The route switch answers the pipeline counts of an import with a linked pipeline job.
   */
  private async executionCounts(
    jobId: unknown,
  ): Promise<Record<string, unknown> | undefined> {
    return (
      await this.rows(
        `SELECT
          count(*) FILTER (WHERE c.linked_job_id IS NULL)::int AS not_run,
          count(*) FILTER (WHERE c.linked_job_id IS NOT NULL)::int AS pending
        FROM cc.device_import_changes c
        WHERE c.job_id=$1`,
        [jobId],
      )
    )[0];
  }

  /**
   * The one import job of an executed import plan (design section 8, IMP-2 addendum section 9).
   * Each row holds the header fields of one summary.
   */
  private async planJobs(
    jobId: unknown,
    newModel = false,
  ): Promise<Record<string, unknown>[]> {
    if (newModel)
      return this.rows(
        `SELECT j.*, x.*, p.display_name AS requested_by_name,
          cb.display_name AS cancel_requested_by_name,
          xcb.display_name AS execution_cancel_requested_by_name
        FROM cc.import_plans ip
        JOIN cc.jobs j ON j.job_id=ip.apply_job_id
        ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        WHERE ip.job_id=$1 AND ip.state='executed' AND j.type='deviceImportApply'`,
        [jobId],
      );
    return this.rows(
      `SELECT j.*, u.action, u.device_count, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name
      FROM cc.device_update_jobs u
      JOIN cc.jobs j ON j.job_id=u.job_id
      JOIN cc.application_principals p ON p.id=j.requested_by
      LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
      WHERE u.import_job_id=$1 AND j.kind='device-import-apply'`,
      [jobId],
    );
  }

  /**
   * The execution counts of one executed new-model import plan (slice 9c scope item 8). They come
   * from the validation lines and the CHG job files, so the report and the detail share one rule.
   */
  private async newImportCounts(
    job: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const jobId = String(job['job_id']);
    const executionId = job['execution_id'];
    if (executionId == null) return undefined;
    const apply = (
      await this.rows(
        `SELECT j.job_id, j.display_id
        FROM cc.import_plans p
        JOIN cc.jobs j ON j.job_id=p.apply_job_id
        WHERE p.job_id=$1 AND p.state='executed' AND j.type='deviceImportApply'`,
        [jobId],
      )
    )[0];
    if (apply === undefined) return undefined;
    try {
      const counts = await importApplyExecutionCounts(
        {
          query: async (text, values) => ({
            rows: await this.rows(text, values ?? []),
          }),
        },
        await this.store(this.location),
        jobId,
        String(executionId),
        {
          jobId: String(apply['job_id']),
          displayId: String(apply['display_id']),
        },
      );
      return {
        succeeded: counts.succeeded,
        failed: counts.failed,
        unknown: counts.unknown,
        skipped: counts.skipped,
        expired: counts.expired,
        cancelled: counts.cancelled,
        pending: counts.pending,
        not_run: counts.notRun,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    const now = Date.now();
    const executionJob = job['type'] !== null && job['type'] !== undefined;
    // The command and status detail fields read the same stored action as the label (review R1).
    const storedAction = storedActionOf(job);
    const planState = planStateOf(job, now);
    const newImport = job['type'] === 'deviceImportValidate';
    // Only an executed plan holds jobs and results. An open, cancelled, or expired plan holds none.
    // A new-model plan reads its state from `cc.import_plans`, not the old job detail columns.
    const executed = newImport
      ? job['import_plan_state'] === 'executed'
      : job['kind'] === 'device-import' && planState === 'executed';
    const [planJobs, counts] = await Promise.all([
      executed
        ? this.planJobs(job['job_id'], newImport)
        : Promise.resolve(null),
      executed
        ? newImport
          ? this.newImportCounts(job)
          : this.executionCounts(job['job_id'])
        : Promise.resolve(null),
    ]);
    if (newImport && planJobs !== null)
      await this.attachExecutionSteps(
        this.actor(session),
        customerId,
        planJobs,
      );
    const category =
      job['type'] === 'userSchemaChange'
        ? await this.executionCategoryDetail(job, query)
        : categoryDetailOf(job, query);
    return jobDetailSchema.parse({
      ...(executionJob
        ? executionJobSummary(job, this.reads)
        : pipelineJobSummary(job, now)),
      // The category result table of a category job (card J4). It stays absent for another kind,
      // so the page of a caller of another kind changes no answer.
      category,
      confirmedBy:
        job['confirmed_by'] == null
          ? null
          : {
              id: job['confirmed_by'],
              displayName: job['confirmed_by_name'],
            },
      previewDisplayId: job['preview_display_id'] ?? null,
      changes: job['changes'] ?? null,
      commandType:
        storedAction === 'reboot'
          ? 'REBOOT'
          : storedAction === 'wipe-users'
            ? 'WIPE_USERS'
            : storedAction === 'powerwash'
              ? 'REMOTE_POWERWASH'
              : null,
      statusAction:
        storedAction === 'disable' ||
        storedAction === 'reenable' ||
        storedAction === 'deprovision'
          ? storedAction
          : null,
      deprovisionReason: executionJob
        ? storedAction === 'deprovision'
          ? await this.executionDeprovisionReason(job)
          : null
        : (job['deprovision_reason'] ?? null),
      targetOrgUnitPaths:
        job['type'] === 'userSchemaChange'
          ? null
          : (job['target_org_unit_paths'] ?? null),
      // The file of an export job (design sections 1 and 6). A Sheet keeps a null size and expiry,
      // and its link comes from the stored spreadsheet ID alone. A new-model export reads the
      // outputs of results.json (ruling 6).
      exportFile: executionJob
        ? await this.executionExportFile(job)
        : job['file_name'] == null
          ? null
          : {
              name: job['file_name'],
              format: job['export_format'],
              sizeBytes:
                job['file_size_bytes'] == null
                  ? null
                  : Number(job['file_size_bytes']),
              rows: counted(job['file_row_count']),
              columns: counted(job['file_column_count']),
              expiresAt: measuredAtOrNull(job['file_expires_at']),
              sheetUrl:
                job['spreadsheet_id'] == null
                  ? null
                  : `https://docs.google.com/spreadsheets/d/${String(job['spreadsheet_id'])}/edit`,
            },
      // The source of a validation job (design sections 1 and 7). A new-model job reads jobConfig
      // and the outputs (review R4); an old-model job keeps its detail columns.
      importSource:
        job['type'] === 'deviceImportValidate'
          ? executionImportSourceOf(job)
          : job['source_name'] == null
            ? null
            : {
                name: job['source_name'],
                sourceType: job['source_type'],
                sizeBytes: counted(job['source_size_bytes']),
                rowsRead: counted(job['rows_read']),
                candidateRows: counted(job['candidate_rows']),
                tabTitle: (job['source_tab_title'] as string | null) ?? null,
                refusalText: (job['refusal_text'] as string | null) ?? null,
              },
      plan:
        job['type'] === 'deviceImportValidate'
          ? executionImportPlanOf(job, now)
          : job['plan_id'] == null || planState === null
            ? null
            : {
                planId: job['plan_id'],
                revision: Number(job['plan_revision']),
                state: planState,
                expiresAt: measuredAt(job['plan_expires_at']),
                changedBy:
                  job['plan_changed_by'] == null
                    ? null
                    : {
                        id: job['plan_changed_by'],
                        displayName: job['plan_changed_by_name'],
                      },
                changedAt: measuredAtOrNull(job['plan_changed_at']),
              },
      importDisplayId: job['import_display_id'] ?? null,
      planJobs:
        planJobs === null ? null : planJobs.map((row) => jobSummary(row, now)),
      executionCounts:
        counts == null
          ? null
          : {
              succeeded: counted(counts['succeeded']),
              failed: counted(counts['failed']),
              unknown: counted(counts['unknown']),
              skipped: counted(counts['skipped']),
              expired: counted(counts['expired']),
              cancelled: counted(counts['cancelled']),
              pending: counted(counts['pending']),
              notRun: counted(counts['not_run']),
            },
      correlationId: job['correlation_id'],
      // A new-model job answers the counts of its latest execution, without samples (ruling 3).
      latestActivity: executionJob
        ? executionLatestActivity(job, this.reads)
        : latestActivity(job, [], [], String(job['display_id'])),
    });
  }

  /**
   * The export file of one new-model job (ruling 6). Only the detail reads `results.json`, and only
   * for a terminal execution whose type entry sets `exportOutputs`. The list, the header, and the
   * activity panel read `jobConfig.json` alone for the purpose (review R6), and no count comes from
   * a file. A failed store or read answers 503 `job-store-unavailable`.
   */
  private async executionExportFile(
    job: Record<string, unknown>,
  ): Promise<ExecutionExportFile | null> {
    if (this.reads[String(job['type'])]?.exportOutputs !== true) return null;
    const status = String(job['execution_status'] ?? 'accepted');
    if (!TERMINAL_EXECUTION_STATUSES.has(status)) return null;
    try {
      const store = await this.store(this.location);
      const jobId = String(job['job_id']);
      const options = await readExecutionExportOptions(store, jobId);
      return await readExecutionExportFile(
        store,
        jobId,
        String(job['execution_id']),
        status,
        options,
        String(job['display_id']),
      );
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /**
   * Attach the exported purpose of each new-model export row of one answer (review R6). The list,
   * the header, and the activity panel call it before they map a row. A storage fault leaves the
   * summary null, because each answer still opens and no file fact comes from it.
   */
  async attachExportPurposes(rows: Record<string, unknown>[]): Promise<void> {
    if (!rows.some((row) => row['type'] === 'deviceExport')) return;
    try {
      await loadExecutionExportPurposes(await this.store(this.location), rows);
    } catch {
      // A row without purpose keeps a null export summary in this answer.
    }
  }

  /**
   * Attach the source type and terminal outputs of each new-model validation row of one answer
   * (slice 9b scope item 8). The list, the header, and the activity panel call it before they map
   * a row. A storage fault leaves the import facts absent, because the answers still open.
   */
  async attachImportFacts(
    rows: Record<string, unknown>[],
    actor?: [string, number],
    customerId?: string,
  ): Promise<void> {
    const imports = rows.filter(
      (row) => row['type'] === 'deviceImportValidate',
    );
    if (imports.length === 0) return;
    try {
      await loadExecutionImportFacts(await this.store(this.location), rows);
    } catch {
      // A row without import facts keeps the zero summary in this answer.
    }
    if (!actor || !customerId) return;
    for (const row of imports) {
      const displayId = row['display_id'];
      if (typeof displayId !== 'string') continue;
      try {
        const result = (
          await this.rows('SELECT cc.read_import_job($1,$2,$3,$4) AS result', [
            actor[0],
            actor[1],
            customerId,
            displayId,
          ])
        )[0]?.['result'] as { plan?: unknown } | null | undefined;
        const outputs = row['import_outputs'] as
          | ExecutionImportOutputs
          | null
          | undefined;
        const plan = result?.plan;
        const planState =
          plan !== null &&
          typeof plan === 'object' &&
          'state' in plan &&
          typeof (plan as { state?: unknown }).state === 'string'
            ? (plan as { state: string }).state
            : null;
        if (
          planState !== null &&
          outputs !== null &&
          outputs !== undefined &&
          outputs.counts.proposed > 0
        ) {
          row['import_plan_state'] = planState;
          if (row['type'] === 'deviceImportValidate') row['import_plan'] = plan;
        }
      } catch {
        // A row without a plan state keeps the plan absent in this answer.
      }
    }
  }

  /**
   * The Deprovision reason of one new-model job, from the `options` block of its
   * `jobConfig.json` (eng-lead ruling E1). Only a typed `deprovision` detail calls this read. The
   * list, the header, the filters, and the activity panel read no file. A failed store or read
   * answers 503 `job-store-unavailable`.
   */
  private async executionDeprovisionReason(
    job: Record<string, unknown>,
  ): Promise<DeprovisionReason> {
    try {
      const store = await this.store(this.location);
      return await readExecutionDeprovisionReason(store, String(job['job_id']));
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /** The category block of a typed CAT job from jobConfig options; a fault answers 503. */
  private async executionCategoryDetail(
    job: Record<string, unknown>,
    query: unknown,
  ): Promise<JobCategoryDetail | undefined> {
    try {
      const { options, beforeFieldTypes } = await readUserCategoryJobConfig(
        await this.store(this.location),
        String(job['job_id']),
      );
      const bodyFieldTypes = new Map<string, string>();
      const bodyFields = options.body?.['fields'];
      if (Array.isArray(bodyFields)) {
        for (const field of bodyFields) {
          if (typeof field !== 'object' || field === null) continue;
          const record = field as Record<string, unknown>;
          if (
            typeof record['fieldName'] === 'string' &&
            typeof record['fieldType'] === 'string'
          )
            bodyFieldTypes.set(record['fieldName'], record['fieldType']);
        }
      }
      const storedTypes = (fieldName: string): string | undefined =>
        Object.hasOwn(options.fieldTypes, fieldName)
          ? options.fieldTypes[fieldName]
          : undefined;
      const types = options.changes.map((change) => {
        const record =
          typeof change === 'object' && change !== null
            ? (change as Record<string, unknown>)
            : {};
        const fieldName = String(record['fieldName'] ?? '');
        const changeKind = String(record['change'] ?? '');
        return {
          fieldName,
          fieldType:
            changeKind === 'removed'
              ? (beforeFieldTypes.get(fieldName) ?? storedTypes(fieldName))
              : (bodyFieldTypes.get(fieldName) ?? storedTypes(fieldName)),
        };
      });
      return categoryDetailOf(
        {
          plan_changes: options.changes,
          plan_scope_name: options.scopeName,
          status: String(job['execution_status'] ?? 'accepted'),
          plan_body: options.body,
          plan_field_types: types,
          plan_previous_name: options.previousName,
        },
        query,
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ServiceUnavailableException
      )
        throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /**
   * The value rows of a typed UAT job from its files, with the user name and display name of the
   * database. The header read came first. PostgreSQL orders the rows and applies the cursor with
   * its own collation, as the old reader does. A failed store or read answers 503
   * `job-store-unavailable`.
   */
  private async executionAttributeRows(
    job: Record<string, unknown>,
    customerId: string,
    view: JobAttributeRowView,
    after: { ordinal: number; schemaName: string; fieldName: string } | null,
    pageSize: number,
  ): Promise<JobAttributeRowsPage> {
    const jobId = String(job['job_id']);
    const executionId =
      job['execution_id'] == null ? null : String(job['execution_id']);
    const targetCount =
      job['target_count'] == null ? 0 : Number(job['target_count']);
    let store: JobFileStore;
    let config: UserAttributeJobConfig;
    let outcomes: UserAttributeJobOutcomes;
    try {
      store = await this.store(this.location);
      config = await readUserAttributeJobConfig(store, jobId);
      outcomes = await readUserAttributeJobOutcomes(store, {
        jobId,
        executionId,
        targetCount,
        config,
      });
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    const totals = {
      all: counted(config.rowCount),
      failed: counted(outcomes.failed),
    };
    if (executionId === null || targetCount <= 0)
      return jobAttributeRowsPageSchema.parse({
        rows: [],
        totals,
        nextCursor: null,
      });
    const batchCount = outcomes.byBatch.length;
    const startBatch =
      after === null
        ? 0
        : Math.min(Math.floor(after.ordinal / config.batchSize), batchCount);
    const pageRows: Record<string, unknown>[] = [];
    for (
      let batch = startBatch;
      batch < batchCount && pageRows.length <= pageSize;
      batch += 1
    ) {
      let batchRows: UserAttributeFileRow[];
      try {
        if (!(await hasUserAttributeBatch(store, jobId, executionId, batch)))
          continue;
        batchRows = await readUserAttributeBatchRows(
          store,
          jobId,
          executionId,
          batch,
          config.batchSize,
        );
      } catch (error) {
        if (error instanceof ServiceUnavailableException) throw error;
        throw new ServiceUnavailableException(
          { reason: 'job-store-unavailable' },
          { cause: error },
        );
      }
      const outcomeMap = outcomes.byBatch[batch] ?? null;
      const candidates: {
        row: UserAttributeFileRow;
        outcome: UserAttributeOutcome;
      }[] = [];
      for (const row of batchRows) {
        const outcome = userAttributeOutcome(outcomeMap, row.userId);
        if (view === 'failed' && outcome.outcome !== 'failed') continue;
        candidates.push({ row, outcome });
      }
      if (candidates.length === 0) continue;
      const details = await this.rows(
        `SELECT p.i::int AS input_index, u.full_name AS user_name,
          COALESCE(
            (SELECT f->>'displayName' FROM jsonb_array_elements(c.fields) f
              WHERE f->>'fieldName'=p.field_name LIMIT 1),
            p.field_name
          ) AS display_name
        FROM unnest($2::int[],$3::text[],$4::text[],$5::text[])
          WITH ORDINALITY AS p(ordinal,user_id,schema_name,field_name,i)
        LEFT JOIN cc.users u ON u.customer_id=$1 AND u.user_id=p.user_id
        LEFT JOIN cc.user_attribute_categories c
          ON c.customer_id=$1 AND c.schema_name=p.schema_name
        WHERE $6::integer IS NULL OR
          (p.ordinal,p.schema_name,p.field_name)>($6::integer,$7::text,$8::text)
        ORDER BY p.ordinal, p.schema_name, p.field_name
        LIMIT $9`,
        [
          customerId,
          candidates.map(({ row }) => row.ordinal),
          candidates.map(({ row }) => row.userId),
          candidates.map(({ row }) => row.schemaName),
          candidates.map(({ row }) => row.fieldName),
          after?.ordinal ?? null,
          after?.schemaName ?? null,
          after?.fieldName ?? null,
          pageSize + 1 - pageRows.length,
        ],
      );
      for (const detail of details) {
        const candidate = candidates[Number(detail['input_index']) - 1];
        if (candidate === undefined)
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        const { row, outcome } = candidate;
        pageRows.push({
          ordinal: row.ordinal,
          operation: row.ordinal + 1,
          user_id: row.userId,
          primary_email: row.primaryEmail,
          schema_name: row.schemaName,
          field_name: row.fieldName,
          current_value: row.before,
          requested_value: row.requested,
          outcome: outcome.outcome,
          failure: outcome.failure,
          google_reason: outcome.googleReason,
          user_name: detail['user_name'] ?? null,
          display_name: detail['display_name'] ?? row.fieldName,
        });
        if (pageRows.length > pageSize) break;
      }
    }
    const page = pageRows.slice(0, pageSize);
    return jobAttributeRowsPageSchema.parse({
      rows: page.map((row) => attributeRow(row)),
      totals,
      nextCursor:
        pageRows.length > pageSize && page.length > 0
          ? attributeRowCursor(page[page.length - 1]!)
          : null,
    });
  }

  /**
   * The value result rows of a value job (card J4, UM state 10). One row for each user and
   * attribute, with the totals of both views on every page. The read applies the job visibility of
   * the list, so a caller outside it learns nothing.
   */
  async attributeRows(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    view: JobAttributeRowView,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<JobAttributeRowsPage> {
    // The job read comes first, so a caller outside the job visibility learns nothing.
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    const pageSize = Math.min(Math.max(limit ?? 100, 1), 1000);
    const after = decodeAttributeRowCursor(cursor);
    if (job['type'] === 'userAttributeUpdate')
      return await this.executionAttributeRows(
        job,
        customerId,
        view,
        after,
        pageSize,
      );
    const values = [...this.actor(session), customerId, displayId];
    const totals = (
      await this.rows(
        `SELECT count(*)::int AS all_rows,
          count(*) FILTER (WHERE COALESCE(t.outcome,'pending')='failed')::int AS failed_rows
        FROM cc.user_attribute_preview_targets t
        JOIN cc.user_attribute_update_jobs u ON u.preview_id=t.preview_id
        JOIN cc.jobs j ON j.job_id=u.job_id
        JOIN cc.user_attribute_target_values v
          ON v.preview_id=t.preview_id AND v.ordinal=t.ordinal AND v.disposition='eligible'
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by) AND t.disposition='eligible'`,
        values,
      )
    )[0];
    const rows = await this.rows(
      `SELECT t.ordinal, t.operation, t.user_id, cu.full_name AS user_name, t.primary_email,
        v.schema_name, v.field_name, v.current_value, v.requested_value,
        COALESCE(t.outcome,'pending') AS outcome, t.failure, t.google_reason,
        COALESCE((SELECT a->>'displayName'
          FROM cc.user_attribute_categories c, LATERAL jsonb_array_elements(c.fields) a
          WHERE c.customer_id=$3 AND c.schema_name=v.schema_name
            AND a->>'fieldName'=v.field_name
          LIMIT 1), v.field_name) AS display_name
      FROM (
        SELECT o.preview_id, o.ordinal, o.user_id, o.primary_email, o.outcome, o.failure,
          o.google_reason, row_number() OVER (ORDER BY o.ordinal)::int AS operation
        FROM cc.user_attribute_preview_targets o
        JOIN cc.user_attribute_update_jobs u ON u.preview_id=o.preview_id
        JOIN cc.jobs j ON j.job_id=u.job_id
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by) AND o.disposition='eligible'
      ) t
      JOIN cc.user_attribute_target_values v
        ON v.preview_id=t.preview_id AND v.ordinal=t.ordinal AND v.disposition='eligible'
      LEFT JOIN cc.users cu ON cu.customer_id=$3 AND cu.user_id=t.user_id
      WHERE ($5::boolean IS NOT TRUE OR COALESCE(t.outcome,'pending')='failed')
        AND ($6::integer IS NULL OR (t.ordinal,v.schema_name,v.field_name)>
          ($6::integer,$7::text,$8::text))
      ORDER BY t.ordinal, v.schema_name, v.field_name
      LIMIT $9`,
      [
        ...values,
        view === 'failed',
        after?.ordinal ?? null,
        after?.schemaName ?? null,
        after?.fieldName ?? null,
        pageSize + 1,
      ],
    );
    const page = rows.slice(0, pageSize);
    return jobAttributeRowsPageSchema.parse({
      rows: page.map((row) => attributeRow(row)),
      totals: {
        all: counted(totals?.['all_rows']),
        failed: counted(totals?.['failed_rows']),
      },
      nextCursor:
        rows.length > pageSize && page.length > 0
          ? attributeRowCursor(page[page.length - 1]!)
          : null,
    });
  }

  /**
   * Reconcile one `unknown` operation. A typed value job answers `operation-not-found` until slice
   * 10 (design Q9, Ruling 9). The job read runs before the job lookup, so a caller without it
   * learns nothing about the job.
   */
  async reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    _operationNumber: number,
    _correlationId: string,
    _orchestration: JobServiceOrchestration,
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation> {
    // The job read comes first, so a caller without it learns nothing about the job.
    await authorize('read');
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    throw new NotFoundException({ reason: 'operation-not-found' });
  }

  /**
   * Request the cancel of one job (design section 5). The SQL function decides every refusal, so
   * the API reads nothing before it answers. A stored request answers its current summary, also
   * after the job ends, and writes no second audit row.
   */
  async cancel(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<JobSummary> {
    let rows: Record<string, unknown>[];
    try {
      rows = (
        await this.database.connection.query(
          'SELECT cc.request_job_cancel($1,$2,$3,$4,$5) AS result',
          [...this.actor(session), customerId, displayId, correlationId],
        )
      ).rows;
    } catch (error) {
      translateCancel(error);
    }
    const result = rows[0]?.['result'];
    const outcome =
      result && typeof result === 'object' && 'outcome' in result
        ? result.outcome
        : null;
    if (outcome !== 'requested' && outcome !== 'repeated')
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    return jobSummary(job);
  }

  async seen(session: SessionResponse): Promise<JobSeen> {
    const rows = await this.rows(
      'SELECT cc.record_job_activity_seen($1,$2) AS seen_at',
      this.actor(session),
    );
    return jobSeenSchema.parse({
      seenAt: measuredAt(rows[0]?.['seen_at']),
    });
  }

  async requesters(
    session: SessionResponse,
    customerId: string,
    query: string,
    limit: number | undefined,
  ): Promise<JobRequesters> {
    const pageSize = Math.min(Math.max(limit ?? 20, 1), 20);
    const rows = await this.rows(
      `SELECT p.id, p.display_name FROM cc.application_principals p
        WHERE p.id IN (SELECT j.requested_by FROM cc.jobs j
          WHERE j.customer_id=$3 AND cc.job_visible($1,$2,$3,j.requested_by)
            AND ($4::text='' OR p.display_name ILIKE $4||'%'))
        ORDER BY p.display_name, p.id LIMIT $5`,
      [...this.actor(session), customerId, query, pageSize],
    );
    return jobRequestersSchema.parse({
      requesters: rows.map((row) => ({
        id: row['id'],
        displayName: row['display_name'],
      })),
    });
  }
}

/**
 * True when the caller holds jobs:read or jobs:manage at platform scope, or at district scope of
 * this customer. jobs:manage holds the job visibility of jobs:read (engineering default 16).
 */
export const jobReadable = (
  session: SessionResponse,
  customerId: string,
): boolean => {
  const scope = { kind: 'district' as const, customerId };
  return (
    isAuthorized(session.identity.grants, 'jobs:read', scope) ||
    isAuthorized(session.identity.grants, 'jobs:manage', scope)
  );
};

/** The Jobs stream and the Jobs list ask the rule of `jobReadable` for every job of a customer. */
export const seesEveryJob = jobReadable;
