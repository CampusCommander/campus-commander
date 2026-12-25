import * as z from 'zod';
import { DEVICE_IMPORT_ROW_LIMIT } from './device-import';
import {
  jobDisplayIdSchema,
  jobExportPurposeSchema,
  type JobDisplayId,
  type JobExportPurpose,
} from './jobs';
import {
  USER_ATTRIBUTE_FIELD_LIMIT,
  userAttributeKeySchema,
  userSelectionKeySchema,
  userSortFieldSchema,
  type UserAdminRole,
  type UserCustomSchemas,
  type UserRow,
  type UserStatus,
  type UserTwoStep,
} from './users';

/**
 * The export contracts of the user export and import
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 2 and 4).
 *
 * An edit export writes the template of `user-edit-template.ts`. A report writes the visible grid
 * columns. This module holds the request, the receipt, the file names, and the columns and cells of
 * a report. A cell here has no guard. The export worker writes it with `userEditGuardCell`.
 */

const count = z.number().int().min(0);

/** The most users of one export. An import reads the same number of rows, so each export fits. */
export const USER_EXPORT_USER_LIMIT = DEVICE_IMPORT_ROW_LIMIT;

/** The ten static columns of a report, in the order of the grid. */
export const USER_REPORT_FIELD_IDS = [
  'fullName',
  'primaryEmail',
  'orgUnitPath',
  'status',
  'adminRole',
  'lastLoginTime',
  'twoStep',
  'creationTime',
  'department',
  'title',
] as const;
export const userReportFieldIdSchema = z.enum(USER_REPORT_FIELD_IDS);
export type UserReportFieldId = z.infer<typeof userReportFieldIdSchema>;

/** The header of each static column, as the grid names it. */
export const USER_REPORT_FIELD_LABELS: Readonly<
  Record<UserReportFieldId, string>
> = Object.freeze({
  fullName: 'Name',
  primaryEmail: 'Primary email',
  orgUnitPath: 'Organization unit',
  status: 'Status',
  adminRole: 'Admin role',
  lastLoginTime: 'Last sign-in',
  twoStep: '2-step verification',
  creationTime: 'Created',
  department: 'Department',
  title: 'Title',
});

/** The words of the three columns that hold a fixed set of values, as the grid shows them. */
export const USER_STATUS_LABELS: Readonly<Record<UserStatus, string>> =
  Object.freeze({
    active: 'Active',
    suspended: 'Suspended',
    archived: 'Archived',
  });
export const USER_ADMIN_ROLE_LABELS: Readonly<Record<UserAdminRole, string>> =
  Object.freeze({
    super: 'Super admin',
    delegated: 'Delegated admin',
    none: 'Not an admin',
  });
export const USER_TWO_STEP_LABELS: Readonly<Record<UserTwoStep, string>> =
  Object.freeze({ enrolled: 'Enrolled', 'not-enrolled': 'Not enrolled' });

/** One column of a report: a static column, or the key of an attribute. */
export const userReportColumnSchema = z.union([
  userReportFieldIdSchema,
  userAttributeKeySchema,
]);
export type UserReportColumn = z.infer<typeof userReportColumnSchema>;

/** The most columns of a report: each static column and each attribute of the account. */
export const USER_REPORT_COLUMN_LIMIT =
  USER_REPORT_FIELD_IDS.length + USER_ATTRIBUTE_FIELD_LIMIT;

/** Read an own property. A category and an attribute can have the name `constructor`. */
function own(holder: unknown, key: string): unknown {
  return typeof holder === 'object' &&
    holder !== null &&
    Object.hasOwn(holder, key)
    ? (holder as Record<string, unknown>)[key]
    : undefined;
}

/**
 * The stored values of one attribute, in order. Google stores a list as `{ type, value }` entries.
 * An entry without a value has no text.
 */
function attributeCellText(schemas: UserCustomSchemas, key: string): string {
  const [schemaName, fieldName] = key.slice('attr:'.length).split('.');
  const stored = own(own(schemas, schemaName), fieldName);
  return (Array.isArray(stored) ? stored : [stored])
    .map((entry: unknown) => own(entry, 'value') ?? entry)
    .filter((value) => ['string', 'number', 'boolean'].includes(typeof value))
    .map((value) =>
      typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value),
    )
    .join(', ');
}

function utcTime(time: string): string {
  return new Date(time).toISOString();
}

/**
 * The text of one report cell. It holds the words of the grid. Only the two time columns differ,
 * because a file needs the whole time: they hold an ISO 8601 UTC time.
 */
export function userReportCellText(
  column: UserReportColumn,
  row: UserRow,
): string {
  switch (column) {
    case 'fullName':
      return row.fullName ?? '';
    case 'primaryEmail':
      return row.primaryEmail;
    case 'orgUnitPath':
      return row.orgUnitPath;
    case 'status':
      if (row.archived) return USER_STATUS_LABELS.archived;
      return USER_STATUS_LABELS[row.suspended ? 'suspended' : 'active'];
    case 'adminRole':
      if (row.isAdmin) return USER_ADMIN_ROLE_LABELS.super;
      return USER_ADMIN_ROLE_LABELS[
        row.isDelegatedAdmin ? 'delegated' : 'none'
      ];
    case 'lastLoginTime':
      return row.lastLoginTime === null ? 'Never' : utcTime(row.lastLoginTime);
    case 'twoStep':
      return USER_TWO_STEP_LABELS[
        row.twoStepEnrolled ? 'enrolled' : 'not-enrolled'
      ];
    case 'creationTime':
      return row.creationTime === null ? '' : utcTime(row.creationTime);
    case 'department':
      return row.department ?? '';
    case 'title':
      return row.title ?? '';
    default:
      return attributeCellText(row.customSchemas, column);
  }
}

/** The request of `POST /api/users/exports`. The selection stays on the server. */
export const userExportRequestSchema = z
  .strictObject({
    ...userSelectionKeySchema.shape,
    purpose: jobExportPurposeSchema,
    /** The grid sort. The rows of the file follow it. */
    sort: z.strictObject({
      field: userSortFieldSchema,
      direction: z.enum(['asc', 'desc']),
    }),
    /** The visible columns of a report, in grid order. */
    columns: z
      .array(userReportColumnSchema)
      .max(USER_REPORT_COLUMN_LIMIT)
      .refine((columns) => new Set(columns).size === columns.length, {
        message: 'A column occurs once.',
      }),
  })
  .refine(
    ({ purpose, columns }) => (purpose === 'report') === columns.length > 0,
    { message: 'A report names its columns, and an edit export names none.' },
  );
export type UserExportRequest = z.infer<typeof userExportRequestSchema>;

/** The receipt of the export route. */
export const userExportReceiptSchema = z.strictObject({
  jobId: z.uuid(),
  displayId: jobDisplayIdSchema.refine((id) => id.startsWith('EXP-'), {
    message: 'An export job carries an EXP display ID.',
  }),
  status: z.literal('accepted'),
  /** The users that the file holds. */
  rows: count,
  /**
   * The selected users that the export leaves out. It counts only users that the person can read,
   * so it never tells that a hidden user exists (design section 5).
   */
  omittedCount: count,
});
export type UserExportReceipt = z.infer<typeof userExportReceiptSchema>;

/** The file name of an export, for example `users-for-editing-EXP-001.csv`. */
export function userExportFileName(
  purpose: JobExportPurpose,
  displayId: JobDisplayId,
): string {
  const stem = purpose === 'edit' ? 'users-for-editing' : 'user-report';
  return `${stem}-${displayId}.csv`;
}
