import * as z from 'zod';
import { csvCellText, csvTextBytes } from './csv';
import { DEVICE_IMPORT_ROW_LIMIT } from './device-import';
import {
  jobDisplayIdSchema,
  jobExportPurposeSchema,
  type JobDisplayId,
  type JobExportPurpose,
} from './jobs';
import {
  canNameAnotherUser,
  USER_EDIT_READ_ONLY_TOKEN,
  userEditColumns,
  userEditGuardCell,
  userEditLabelIsSafe,
  type UserEditColumn,
} from './user-edit-template';
import {
  USER_ATTRIBUTE_FIELD_LIMIT,
  userAttributeCategoriesSchema,
  userAttributeKey,
  userAttributeKeySchema,
  userRowSchema,
  userSelectionKeySchema,
  userSortFieldSchema,
  type UserAdminRole,
  type UserAttributeCategory,
  type UserCustomSchemas,
  type UserStatus,
  type UserTwoStep,
} from './users';

/**
 * The export contracts of the user export and import
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 2 and 4).
 *
 * An edit export writes the template of `user-edit-template.ts`. A report writes the visible grid
 * columns. This module holds the request, the receipt, the job options, the file names, the line
 * limit of both files, and the headers and cells of a report. A report cell here has no guard, and
 * the export worker writes it with `userEditGuardCell`. A header takes none.
 * "The record" is `docs/research/user-file-spreadsheet-round-trip.md`.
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

/** The label of each static column, as the grid names it. `userReportHeaders` gives its header. */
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

/** The fields of a user that a file can hold. An export reads no other field. */
export const userExportRowSchema = userRowSchema.pick({
  userId: true,
  primaryEmail: true,
  orgUnitPath: true,
  fullName: true,
  suspended: true,
  archived: true,
  lastLoginTime: true,
  creationTime: true,
  twoStepEnrolled: true,
  isAdmin: true,
  isDelegatedAdmin: true,
  department: true,
  title: true,
  customSchemas: true,
});
export type UserExportRow = z.infer<typeof userExportRowSchema>;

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
  row: UserExportRow,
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

/**
 * The label of each column that a report can hold, by its column ID. The grid names an attribute in
 * the same way: two attributes with one name add their category.
 */
function reportLabels(
  categories: readonly UserAttributeCategory[],
): Map<string, string> {
  const labels = new Map<string, string>(
    Object.entries(USER_REPORT_FIELD_LABELS),
  );
  const names = categories.flatMap(({ fields }) =>
    fields.map(({ displayName }) => displayName),
  );
  for (const { schemaName, displayName: category, fields } of categories)
    for (const { fieldName, displayName } of fields)
      labels.set(
        userAttributeKey(schemaName, fieldName),
        names.indexOf(displayName) === names.lastIndexOf(displayName)
          ? displayName
          : `${displayName} · ${category}`,
      );
  return labels;
}

/** The rule that the request and the job options share. */
const columnsOfPurpose = [
  ({
    purpose,
    columns,
  }: {
    purpose: JobExportPurpose;
    columns: readonly UserReportColumn[];
  }): boolean => (purpose === 'report') === columns.length > 0,
  { message: 'A report names its columns, and an edit export names none.' },
] as const;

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
  .refine(...columnsOfPurpose);
export type UserExportRequest = z.infer<typeof userExportRequestSchema>;

/**
 * The options of a user export job. The export route writes them into `jobConfig.json`, and the
 * worker reads them in each batch. `categories` holds the category cache at the time of the request.
 * A change in Google between two batches then moves no column.
 */
export const userExportJobOptionsSchema = z
  .strictObject({
    purpose: userExportRequestSchema.shape.purpose,
    columns: userExportRequestSchema.shape.columns,
    categories: userAttributeCategoriesSchema.shape.categories,
  })
  .refine(...columnsOfPurpose)
  .refine(
    ({ columns, categories }) => {
      const labels = reportLabels(categories);
      return columns.every((column) => labels.has(column));
    },
    {
      message: 'An attribute column names an attribute of the categories.',
      // A malformed category name has no column ID, so this rule reads valid categories only.
      when: ({ issues }) => issues.length === 0,
    },
  );
export type UserExportJobOptions = z.infer<typeof userExportJobOptionsSchema>;

/**
 * The most UTF-16 units of a cell that Excel reads whole. It ends the row inside a longer cell, and the
 * rest can run as a formula (the record, "A long cell"). In a Windows region with `;` as its list
 * separator, a whole line is one cell (the record, "A long line at a semicolon").
 */
const EXCEL_CELL_MAX_UNITS = 32_758;

/**
 * Whether a program runs or cuts a part of this report cell. A report with one column holds no
 * separator, so LibreOffice saves it with another sign and without quotes. Excel then splits at each
 * comma.
 */
export function userReportCellBreaks(text: string, columns: number): boolean {
  const [, ...parts] = text.split(',');
  return (
    userEditGuardCell(text).length > EXCEL_CELL_MAX_UNITS ||
    // This line feed is not a part of the cell, so the rule for a last line does not read it.
    (columns === 1 && canNameAnotherUser(`\n${parts.join(',')}`))
  );
}

/**
 * The headers of a report, in column order. The options hold each attribute of a column.
 *
 * LibreOffice splits a file at each sign that stands equally often in every line, the header line too
 * (the record, "A sign in every line"). So no header of a report holds such a sign:
 *
 * - No header takes a guard, because each row can hold one guard tab. An unsafe label leaves as its
 *   key, for example `[Family.Contact]`, as in the edit file.
 * - Each space of a label leaves as a no-break space, because each name can hold one space. A person
 *   reads the label of the grid. A lookup that types a plain space does not find the header.
 * - The longest labels leave as their keys while the line is too long (`headersWithinLimit`).
 */
export function userReportHeaders({
  columns,
  categories,
}: Pick<UserExportJobOptions, 'columns' | 'categories'>): string[] {
  const labels = reportLabels(categories);
  return headersWithinLimit(
    columns.map((column) => {
      const label = labels.get(column) ?? column;
      const key = `[${column.slice('attr:'.length)}]`;
      const isSafe =
        userEditLabelIsSafe(label) &&
        !userReportCellBreaks(label, columns.length);
      return [
        isSafe ? label.replaceAll(' ', '\u00a0') : key,
        column.startsWith('attr:') ? key : null,
      ];
    }),
  );
}

/**
 * The headers of the edit file, in column order and under both limits of a line. Trailing
 * columns written by one route count in the line budget too (S5-B7 review round 1).
 */
export function userEditHeaders(
  categories: readonly UserAttributeCategory[],
  trailing: readonly string[] = [],
): string[] {
  const columns: (readonly [string, string | null])[] = userEditColumns(
    categories,
  ).map(({ header, key, attribute }) => [
    header,
    attribute ? `[${key}]` : null,
  ]);
  const extras: (readonly [string, string | null])[] = trailing.map(
    (header) => [header, null],
  );
  return headersWithinLimit([...columns, ...extras]);
}

/**
 * The most UTF-8 bytes of one line of an export. LibreOffice cuts a longer line when it looks for
 * the separator. A plain save then changes numbers of other users (the record, "A long line").
 */
export const USER_EDIT_LINE_MAX_BYTES = 65_534;

/** The lines of a cell, from its text in the file. */
const linesOf = (text: string): string[] => text.split(/[\r\n]/);

/** The two limits of a line: the size of each line of a cell, and the most that a line can have. */
const LINE_LIMITS: readonly [
  sizesOf: (text: string, index: number) => number[],
  most: number,
][] = [
  // Excel reads over a line end in the quotes of the first cell, so that cell counts whole.
  [
    (text, index) =>
      (index === 0 ? [text] : linesOf(text)).map((line) => line.length),
    EXCEL_CELL_MAX_UNITS,
  ],
  [(text) => linesOf(text).map(csvTextBytes), USER_EDIT_LINE_MAX_BYTES],
];

/** The size of the longest line of a row, from the size of each line of its cells. */
function longestLine(cells: readonly (readonly number[])[]): number {
  let longest = 0;
  // A separator stands before each cell but the first one.
  let open = -1;
  for (const [first, ...rest] of cells) {
    open += 1 + first;
    for (const size of rest) {
      longest = Math.max(longest, open);
      open = size;
    }
  }
  return Math.max(longest, open);
}

/**
 * The header line of an export under both limits. No header takes a guard, so Excel can run a label
 * behind its cut. While the line is longer, the longest label leaves as its key, as an unsafe label does,
 * and the import still reads each key. Each column gives its header, and its key or null for a fixed one.
 *
 * The keys of 100 attributes alone can pass the limit of units. Excel ran nothing behind the cut of such a
 * line (the record, "A long line at a semicolon").
 */
function headersWithinLimit(
  columns: readonly (readonly [header: string, key: string | null])[],
): string[] {
  const headers = columns.map(([header]) => header);
  for (const [sizesOf, most] of LINE_LIMITS) {
    // No header holds a line end, so it has one size.
    const sizeOf = (header: string) => sizesOf(csvCellText(header), 0)[0];
    const labels = columns
      .flatMap(([header, key], index) => {
        if (key === null || headers[index] === key) return [];
        // The edit file writes the key behind the label.
        const rest = header.endsWith(key) ? sizeOf(key) : 0;
        return [{ index, key, size: sizeOf(header) - rest }];
      })
      .sort((left, right) => right.size - left.size);
    for (const { index, key } of labels) {
      if (longestLine(headers.map((header) => [sizeOf(header)])) <= most) break;
      headers[index] = key;
    }
  }
  return headers;
}

/**
 * The cells of one row of an export under both limits. While a line of the row is longer, the longest
 * attribute cell leaves as `[read only]`. In a report the longest other cell leaves after them, because
 * four long texts can fill a line and no import reads a report. A list of the edit file ends a line
 * after each value, so a row with long lists can hold more than one line.
 *
 * Both limits hold together. A cell with line ends joins the lines around it when it leaves, so the
 * limits are checked again after each replacement.
 *
 * This function takes and gives the cells without their guard, one for each column. It counts the
 * quotes, the separators, and the guards. Compute the checksum after it, because the checksum covers
 * the cells as the file holds them.
 */
export function userEditRowWithinLimit(
  columns: readonly Pick<UserEditColumn, 'kind' | 'attribute'>[],
  cells: readonly string[],
  purpose: JobExportPurpose,
): string[] {
  const row = [...cells];
  // Each cell is written once. A row of 100 long cells is slow when each step writes them again.
  const texts = cells.map((cell, index) =>
    csvCellText(userEditGuardCell(cell, columns[index].kind)),
  );
  const isFixed = (index: number) => columns[index].attribute === null;
  // A replacement can take a cell with line ends and join the lines around it. So each limit is
  // checked again until a whole turn replaces no cell.
  for (let replaced = true; replaced; ) {
    replaced = false;
    for (const [sizesOf, most] of LINE_LIMITS) {
      const lines = texts.map(sizesOf);
      if (longestLine(lines) <= most) continue;
      const sizes = lines.map((cell) =>
        cell.reduce((sum, size) => sum + 1 + size, -1),
      );
      const leaving = [...sizes.keys()]
        // The token makes no shorter cell shorter.
        .filter((index) => sizes[index] > USER_EDIT_READ_ONLY_TOKEN.length)
        .filter((index) => purpose === 'report' || !isFixed(index))
        .sort(
          (left, right) =>
            Number(isFixed(left)) - Number(isFixed(right)) ||
            sizes[right] - sizes[left],
        );
      for (const index of leaving) {
        if (longestLine(lines) <= most) break;
        row[index] = texts[index] = USER_EDIT_READ_ONLY_TOKEN;
        lines[index] = [USER_EDIT_READ_ONLY_TOKEN.length];
        replaced = true;
      }
    }
  }
  return row;
}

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
