import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  isAuthorized,
  jobActivitySchema,
  jobAttributeRowsPageSchema,
  jobCancelRefusalSchema,
  jobCategoryDetailSchema,
  jobDetailSchema,
  jobListSchema,
  jobOperationsPageSchema,
  jobRequestersSchema,
  jobSeenSchema,
  jobSummarySchema,
  userAttributeKey,
  userAttributeFailureText,
  type EntityType,
  type JobAction,
  type JobActivity,
  type JobAttributeRow,
  type JobAttributeRowView,
  type JobAttributeRowsPage,
  type JobCancelRefusal,
  type JobCategoryDetail,
  type JobCategoryRow,
  type JobCategorySummary,
  type JobDetail,
  type JobFailedActivityOperation,
  type JobImportSummary,
  type JobLatestActivity,
  type JobList,
  type JobOperation,
  type JobOperationsPage,
  type JobOutcome,
  type JobRequesters,
  type JobSeen,
  type JobStatus,
  type JobSummary,
  type JobUnknownActivityOperation,
  type SessionResponse,
} from '@campus/application-contracts';
import type { JobServiceOrchestration } from './job-service';
import type { ReconcileCheck } from '../devices/device-updates-actions';
import { wireValue } from '../users/user-attribute-previews';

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
 * The cancel call raises one reason per refusal as DETAIL, as `cc.request_device_sync` raises its
 * conflicts (016). The route maps that reason to its status of design section 1.
 */
function translateCancel(error: unknown): never {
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
 * The job action of one header row. The kind decides first, then the write action, the category plan
 * action, or the value job. A category job stores `action=null` in `cc.jobs`, so its plan row names
 * the action (card J4).
 */
function actionOf(row: Record<string, unknown>): JobAction {
  const kind = String(row['kind']);
  if (kind === 'inventory-refresh') return 'refresh-inventory';
  if (kind === 'device-export') return 'export-devices';
  if (kind === 'device-import') return 'validate-device-import';
  if (kind === 'user-attribute-update') return 'set-attributes';
  if (kind === 'user-schema-change')
    return (
      categoryActions[String(row['plan_action'])] ?? 'update-device-annotations'
    );
  return writeActions[String(row['action'])] ?? 'update-device-annotations';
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

/** One job header row as a summary of section 2.5. */
export function jobSummary(
  row: Record<string, unknown>,
  now: number = Date.now(),
): JobSummary {
  const total =
    row['target_count'] == null ? null : Number(row['target_count']);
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
    status: row['status'],
    entityType: row['entity_type'],
    scope: { kind: row['scope_kind'], deviceCount: total },
    ...(category === undefined ? {} : { category }),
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

/**
 * The jobs reads of section 2.5. Every read applies `cc.job_visible` and resolves the display ID
 * to the job ID (section 1.6).
 */
export class Jobs {
  private readonly database: JobsDatabase;

  constructor(database: JobsDatabase) {
    this.database = database;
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
        where.push(`j.status=ANY(${add(filters.status)}::text[])`);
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
          where.push(
            `(j.kind NOT IN ('device-command','device-status') OR u.action=ANY(${add(stored)}::text[]))`,
          );
        // The three category actions share one kind. The plan row narrows each single action.
        const categoryPlan = filters.action
          .map((action) => categoryActions[action])
          .filter((action): action is JobAction => action !== undefined);
        if (categoryPlan.length > 0)
          where.push(
            `(j.kind<>'user-schema-change' OR catp.action=ANY(${add(categoryPlan)}::text[]))`,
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
      if (filters.finishedFrom)
        where.push(`j.finished_at>=${add(filters.finishedFrom)}::timestamptz`);
      if (filters.finishedTo)
        where.push(`j.finished_at<=${add(filters.finishedTo)}::timestamptz`);
      if (paged && after)
        where.push(
          `(j.created_at,j.display_id)<(${add(after.createdAt)}::timestamptz,${add(after.displayId)})`,
        );
      return { values, where: where.join(' AND ') };
    };
    const countedQuery = build(false);
    const countedRow = (
      await this.rows(
        `SELECT count(*)::int AS matching, clock_timestamp() AS observed_at
          FROM cc.jobs j LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
          LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
          LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
          WHERE ${countedQuery.where}`,
        countedQuery.values,
      )
    )[0];
    const pageQuery = build(true);
    const rows = await this.rows(
      `SELECT j.*, u.action, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal,
        to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
        FROM cc.jobs j JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        WHERE ${pageQuery.where}
        ORDER BY j.created_at DESC, j.display_id DESC
        LIMIT $${pageQuery.values.length + 1}`,
      [...pageQuery.values, pageSize + 1],
    );
    const page = rows.slice(0, pageSize);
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

  /** The header of one visible job, with the write rows and the confirmer of a write job. */
  private async header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return (
      await this.rows(
        `SELECT j.*, p.display_name AS requested_by_name,
          cb.display_name AS cancel_requested_by_name,
          u.confirmed_by, u.action, c.changes, pr.deprovision_reason,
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
          impj.display_id AS import_display_id, waitj.display_id AS waits_for_display_id,
          (SELECT array_agg(w.display_id ORDER BY w.display_id)
            FROM cc.device_update_jobs wu JOIN cc.jobs w ON w.job_id=wu.job_id
            WHERE wu.wait_for_job_id=j.job_id) AS waiting_display_ids
        FROM cc.jobs j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.application_principals pc ON pc.id=i.plan_changed_by
        LEFT JOIN cc.jobs impj ON impj.job_id=u.import_job_id
        LEFT JOIN cc.jobs waitj ON waitj.job_id=u.wait_for_job_id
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
  }

  private async samples(
    jobId: unknown,
    status: 'failed' | 'unknown',
  ): Promise<Record<string, unknown>[]> {
    return this.rows(
      `SELECT operation_number,device_id,serial_number,outcome_reason,google_status,
        google_reason,updated_at FROM cc.device_update_operations
      WHERE job_id=$1 AND status=$2
      ORDER BY updated_at DESC, operation_number ASC LIMIT 3`,
      [jobId, status],
    );
  }

  /**
   * The jobs of an executed import plan (design section 8). The update job ran first, and the
   * status jobs follow it. Each row holds the header fields of one summary.
   */
  private async planJobs(jobId: unknown): Promise<Record<string, unknown>[]> {
    return this.rows(
      `SELECT j.*, u.action, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name
      FROM cc.device_update_jobs u
      JOIN cc.jobs j ON j.job_id=u.job_id
      JOIN cc.application_principals p ON p.id=j.requested_by
      LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
      WHERE u.import_job_id=$1
      ORDER BY CASE WHEN j.kind='device-update' THEN 0 ELSE 1 END, j.display_id`,
      [jobId],
    );
  }

  /**
   * The changes of an executed plan by outcome (design section 8). One aggregate query joins each
   * change with its operation. A change that Execute never ran holds no link and counts as not run.
   */
  private async executionCounts(
    jobId: unknown,
  ): Promise<Record<string, unknown> | undefined> {
    return (
      await this.rows(
        `SELECT
          count(*) FILTER (WHERE c.linked_job_id IS NULL)::int AS not_run,
          count(*) FILTER (WHERE o.status='succeeded')::int AS succeeded,
          count(*) FILTER (WHERE o.status='failed')::int AS failed,
          count(*) FILTER (WHERE o.status='unknown')::int AS unknown,
          count(*) FILTER (WHERE o.status='skipped')::int AS skipped,
          count(*) FILTER (WHERE o.status='expired')::int AS expired,
          count(*) FILTER (WHERE o.status='cancelled')::int AS cancelled,
          count(*) FILTER (WHERE o.status IN ('pending','dispatched','issued'))::int AS pending
        FROM cc.device_import_changes c
        LEFT JOIN cc.device_update_operations o
          ON o.job_id=c.linked_job_id AND o.operation_number=c.operation_number
        WHERE c.job_id=$1`,
        [jobId],
      )
    )[0];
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
    const planState = planStateOf(job, now);
    // Only an executed plan holds jobs and results. An open, cancelled, or expired plan holds none.
    const executed =
      job['kind'] === 'device-import' && planState === 'executed';
    const [failed, unknown, planJobs, counts] = await Promise.all([
      this.samples(job['job_id'], 'failed'),
      this.samples(job['job_id'], 'unknown'),
      executed ? this.planJobs(job['job_id']) : Promise.resolve(null),
      executed ? this.executionCounts(job['job_id']) : Promise.resolve(null),
    ]);
    return jobDetailSchema.parse({
      ...jobSummary(job, now),
      // The category result table of a category job (card J4). It stays absent for another kind,
      // so the page of a caller of another kind changes no answer.
      category: categoryDetailOf(job, query),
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
        job['action'] === 'reboot'
          ? 'REBOOT'
          : job['action'] === 'wipe-users'
            ? 'WIPE_USERS'
            : job['action'] === 'powerwash'
              ? 'REMOTE_POWERWASH'
              : null,
      statusAction:
        job['action'] === 'disable' ||
        job['action'] === 'reenable' ||
        job['action'] === 'deprovision'
          ? job['action']
          : null,
      deprovisionReason: job['deprovision_reason'] ?? null,
      targetOrgUnitPaths: job['target_org_unit_paths'] ?? null,
      // The file of an export job (design sections 1 and 6). A Sheet keeps a null size and expiry,
      // and its link comes from the stored spreadsheet ID alone.
      exportFile:
        job['file_name'] == null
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
      // The source of a validation job (design sections 1 and 7). A Drive source names its type,
      // and a Sheet adds the title of its chosen tab.
      importSource:
        job['source_name'] == null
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
        job['plan_id'] == null || planState === null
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
      waitsForDisplayId: job['waits_for_display_id'] ?? null,
      waitingDisplayIds: job['waiting_display_ids'] ?? null,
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
      latestActivity: latestActivity(
        job,
        failed,
        unknown,
        String(job['display_id']),
      ),
    });
  }

  async operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention: boolean,
    cursor: string | undefined,
    limit: number | undefined,
    numbers: number[] | undefined = undefined,
  ): Promise<JobOperationsPage> {
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    const pageSize = Math.min(Math.max(limit ?? 100, 1), 1000);
    // An update job answers one row per operation and field, so the cursor is "<number>:<position>"
    // (design addendum section 1).
    const after = decodeOperationCursor(cursor);
    const rows = await this.rows(
      `SELECT o.*, u.action, f.field,
        f.baseline_value AS field_baseline_value,
        f.requested_value AS field_requested_value,
        f.observed_value AS field_observed_value,
        CASE WHEN f.field IS NULL THEN 0
          ELSE array_position($7::text[],f.field) END AS field_position
        FROM cc.device_update_operations o
        JOIN cc.jobs j ON j.job_id=o.job_id
        LEFT JOIN cc.device_update_jobs u ON u.job_id=o.job_id
        LEFT JOIN cc.device_update_operation_fields f
          ON f.job_id=o.job_id AND f.operation_number=o.operation_number
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by)
          AND ($5::boolean IS NOT TRUE OR o.status IN ('failed','unknown','expired'))
          AND ($10::integer[] IS NULL OR o.operation_number=ANY($10::integer[]))
          AND ($6::integer IS NULL OR (o.operation_number,
            CASE WHEN f.field IS NULL THEN 0 ELSE array_position($7::text[],f.field) END)
            > ($6::integer,$8::integer))
        ORDER BY o.operation_number, field_position LIMIT $9`,
      [
        ...this.actor(session),
        customerId,
        displayId,
        attention,
        after?.number ?? null,
        operationFieldOrder,
        after?.position ?? null,
        pageSize + 1,
        numbers ?? null,
      ],
    );
    const page = rows.slice(0, pageSize);
    return jobOperationsPageSchema.parse({
      operations: page.map((row) => jobOperation(row, displayId)),
      nextCursor:
        rows.length > pageSize && page.length > 0
          ? operationCursor(page[page.length - 1]!)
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
   * Reconcile one `unknown` operation (design section 2.6). The route claims the read-back with a new
   * attempt and starts one reconcile flow. An operation under a live read-back lease claims nothing,
   * so it answers 202 without a second flow.
   *
   * The permission checks run in the order of the route: the job read before the job lookup, then the
   * write permission of the operation kind (design section 6). A refused request claims nothing.
   */
  async reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    orchestration: JobServiceOrchestration,
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation> {
    // The job read comes first, so a caller without it learns nothing about the job.
    await authorize('read');
    const job = await this.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = String(job['job_id']);
    // A value job reads one Unknown user back with the masked read (design card K24, B section 7.3).
    if (String(job['kind']) === 'user-attribute-update')
      return this.reconcileValue(
        customerId,
        jobId,
        displayId,
        operationNumber,
        correlationId,
        orchestration,
        authorize,
        session,
      );
    const row = (
      await this.rows(
        `SELECT o.*, u.action, f.field,
          f.baseline_value AS field_baseline_value,
          f.requested_value AS field_requested_value,
          f.observed_value AS field_observed_value,
          CASE WHEN f.field IS NULL THEN 0
            ELSE array_position($6::text[],f.field) END AS field_position
          FROM cc.device_update_operations o
          JOIN cc.jobs j ON j.job_id=o.job_id
          JOIN cc.device_update_jobs u ON u.job_id=o.job_id
          LEFT JOIN cc.device_update_operation_fields f
            ON f.job_id=o.job_id AND f.operation_number=o.operation_number
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by) AND o.operation_number=$5
          ORDER BY field_position LIMIT 1`,
        [
          ...this.actor(session),
          customerId,
          displayId,
          operationNumber,
          operationFieldOrder,
        ],
      )
    )[0];
    // A refresh job holds no operation rows, so it also answers operation-not-found.
    if (!row) throw new NotFoundException({ reason: 'operation-not-found' });
    const operation = operationOf(
      row,
      (row['field'] as JobOperation['field']) ?? null,
    );
    // A command operation has no Reconcile: record default 4 keeps a lost answer unknown, and the
    // job ends as Needs review (section 4 step 11). The rule covers Wipe user data and Powerwash
    // beside Reboot. No permission allows it.
    if (
      operation === 'reboot' ||
      operation === 'wipe-users' ||
      operation === 'powerwash'
    )
      throw new ConflictException({ reason: 'reconcile-unsupported' });
    // A status operation reads the status back, so it takes the permission of its action instead
    // of `devices:write`. A Deprovision takes `devices:deprovision` (record default 4).
    await authorize(
      operation === 'disable' || operation === 'reenable'
        ? 'status'
        : operation === 'deprovision'
          ? 'deprovision'
          : 'update',
    );
    if (String(row['status']) !== 'unknown')
      throw new ConflictException({ reason: 'operation-settled' });
    const attempt = randomUUID();
    const claimed = (
      await this.rows(
        `SELECT cc.claim_device_update_verification($1,$2,$3::jsonb,$4,$5,$6) AS result`,
        [
          customerId,
          jobId,
          JSON.stringify([operationNumber]),
          attempt,
          null,
          null,
        ],
      )
    )[0];
    const held = Array.isArray(claimed?.['result']) ? claimed['result'] : [];
    if (held.length > 0) {
      try {
        await orchestration.startDeviceUpdateReconcile({
          customerId,
          jobId,
          operationNumber,
          verifyAttempt: attempt,
          correlationId,
        });
      } catch {
        // The claim expires after 120 seconds, so the person can try again (design 653).
        throw new ServiceUnavailableException({
          reason: 'reconcile-unavailable',
        });
      }
    }
    return jobOperation(row, displayId);
  }

  /**
   * The read-back of one Unknown operation of a value job (design card K24, B section 7.3). A value
   * operation number counts the eligible users in ordinal order, and the operation reads exactly like
   * a device operation, with the user ID in `deviceId` and the primary email in `serialNumber`. The
   * requested and observed values stay null, because one value operation covers several attributes
   * and the contract carries one string for each.
   */
  private async reconcileValue(
    customerId: string,
    jobId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    orchestration: JobServiceOrchestration,
    authorize: ReconcileAuthorizer,
    session: SessionResponse,
  ): Promise<JobOperation> {
    const row = (
      await this.rows(
        `SELECT t.user_id,t.primary_email,COALESCE(cu.org_unit_path,'/') AS org_unit_path,
          t.outcome,t.outcome_reason,t.google_status,t.google_reason,t.verified_by,t.updated_at
          FROM (SELECT o.*,row_number() OVER (ORDER BY o.ordinal) AS number
            FROM cc.user_attribute_preview_targets o
            JOIN cc.user_attribute_update_jobs u ON u.preview_id=o.preview_id
            WHERE u.job_id=$4 AND o.disposition='eligible') t
          JOIN cc.jobs j ON j.job_id=$4
          LEFT JOIN cc.users cu ON cu.customer_id=j.customer_id AND cu.user_id=t.user_id
          WHERE j.customer_id=$3 AND j.display_id=$5
            AND cc.job_visible($1,$2,$3,j.requested_by) AND t.number=$6
          LIMIT 1`,
        [...this.actor(session), customerId, jobId, displayId, operationNumber],
      )
    )[0];
    if (!row) throw new NotFoundException({ reason: 'operation-not-found' });
    const operation = valueOperation(row, displayId, operationNumber);
    // A value operation writes user attributes, so its read-back needs the user write action.
    await authorize('value-write');
    if (String(row['outcome']) !== 'unknown')
      throw new ConflictException({ reason: 'operation-settled' });
    const attempt = randomUUID();
    const claimed = (
      await this.rows(
        'SELECT cc.claim_user_attribute_verification_one($1,$2,$3,$4) AS result',
        [customerId, jobId, attempt, operationNumber],
      )
    )[0];
    const result = claimed?.['result'];
    const outcome =
      result && typeof result === 'object' && 'outcome' in result
        ? String(result.outcome)
        : '';
    // `waiting` keeps the 30-second rule of C11: the person reads again after the window. `busy`
    // keeps a live read-back of another caller.
    if (outcome === 'claimed') {
      try {
        await orchestration.startUserAttributeReconcile({
          customerId,
          jobId,
          operationNumber,
          verifyAttempt: attempt,
          correlationId,
        });
      } catch {
        // The claim expires after 120 seconds, so the person can try again.
        throw new ServiceUnavailableException({
          reason: 'reconcile-unavailable',
        });
      }
    }
    return operation;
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

  async activity(
    session: SessionResponse,
    customerId: string,
  ): Promise<JobActivity> {
    const actor = this.actor(session);
    const visible = `j.customer_id=$3 AND cc.job_visible($1,$2,$3,j.requested_by)`;
    const nowRow = (await this.rows('SELECT clock_timestamp() AS now'))[0];
    const observedAt = measuredAt(nowRow?.['now']);
    const seenRow = (
      await this.rows(
        'SELECT seen_at FROM cc.job_activity_seen WHERE principal_id=$1',
        [actor[0]],
      )
    )[0];
    const seenAt = measuredAtOrNull(seenRow?.['seen_at']);
    const runningCount = (
      await this.rows(
        `SELECT count(*)::int AS count FROM cc.jobs j WHERE ${visible} AND j.status IN ('running','awaiting-devices')`,
        [...actor, customerId],
      )
    )[0];
    const running = await this.rows(
      `SELECT j.*, u.action, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal
        FROM cc.jobs j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        WHERE ${visible} AND j.status IN ('running','awaiting-devices')
        ORDER BY j.created_at DESC, j.display_id DESC LIMIT ${ACTIVITY_RUNNING_ROWS}`,
      [...actor, customerId],
    );
    const waitingCount = (
      await this.rows(
        `SELECT count(*)::int AS count FROM cc.jobs j
          WHERE ${visible} AND j.status IN ('accepted','queued','held')`,
        [...actor, customerId],
      )
    )[0];
    const waiting = await this.rows(
      `SELECT j.*, u.action, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal
        FROM cc.jobs j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        WHERE ${visible} AND j.status IN ('accepted','queued','held')
        ORDER BY j.target_count ASC NULLS LAST, j.created_at ASC, j.display_id ASC
        LIMIT ${ACTIVITY_WAITING_ROWS}`,
      [...actor, customerId],
    );
    const recentCount = (
      await this.rows(
        `SELECT count(*)::int AS count,
          min(j.finished_at) + interval '${ACTIVITY_WINDOW}' AS next_expiry_at
        FROM cc.jobs j
        WHERE ${visible} AND j.finished_at IS NOT NULL
          AND j.finished_at >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'`,
        [...actor, customerId],
      )
    )[0];
    const recent = await this.rows(
      `SELECT j.*, u.action, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal
        FROM cc.jobs j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        WHERE ${visible} AND j.finished_at IS NOT NULL
          AND j.finished_at >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'
        ORDER BY j.finished_at DESC LIMIT ${ACTIVITY_RECENT_ROWS}`,
      [...actor, customerId],
    );
    // The stored seen time is compared in SQL, so database microseconds decide the answer. A
    // cancelled job raises attention only with a failed or Unknown operation (record default 17).
    const attention = (
      await this.rows(
        `SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE ${visible}
          AND j.finished_at IS NOT NULL
          AND (j.status IN ('needs-review','completed-with-errors','failed')
            OR (j.status='cancelled' AND (j.failed>0 OR j.unknown>0)))
          AND j.finished_at > COALESCE((SELECT s.seen_at FROM cc.job_activity_seen s
            WHERE s.principal_id=$4),'-infinity'::timestamptz)) AS attention`,
        [...actor, customerId, actor[0]],
      )
    )[0];
    // One clock read gives every row of the panel one plan-expiry decision.
    const now = Date.now();
    return jobActivitySchema.parse({
      running: {
        count: counted(runningCount?.['count']),
        jobs: running.map((row) => jobSummary(row, now)),
      },
      waiting: {
        count: counted(waitingCount?.['count']),
        jobs: waiting.map((row) => jobSummary(row, now)),
      },
      recent: {
        count: counted(recentCount?.['count']),
        jobs: recent.map((row) => jobSummary(row, now)),
        nextExpiryAt: measuredAtOrNull(recentCount?.['next_expiry_at']),
      },
      attention: attention?.['attention'] === true,
      seenAt,
      observedAt,
    });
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
