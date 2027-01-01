import * as z from 'zod';
import { assetActionLabels } from './access';
import { CSV_MAX_CELL_LENGTH } from './csv';
import {
  DEVICE_IMPORT_FAILED_OUTCOMES,
  DEVICE_IMPORT_NOT_RUN_TEXTS,
  DEVICE_IMPORT_REJECTION_TEXTS,
  DEVICE_IMPORT_REPORT_PAGE_SIZE,
  DEVICE_IMPORT_ROW_LIMIT,
  deviceImportCountsSchema,
  deviceImportNotRunReasonSchema,
  deviceImportNotRunSchema,
  deviceImportReceiptSchema,
  deviceImportRefreshSchema,
  deviceImportRefusalSchema,
  deviceImportReportQuerySchema,
} from './device-import';
import {
  EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH,
  editImportModeSchema,
} from './edit-template-rules';
import {
  jobAccountRowSchema,
  jobAccountRowsPageSchema,
  jobAccountRowViewSchema,
  jobDisplayIdSchema,
  jobImportPlanSchema,
} from './jobs';
import {
  USER_EDIT_REFUSAL_CODES,
  userEditCanonicalPath,
  type UserEditRefusalCode,
} from './user-edit-template';
import {
  jsonDictionarySchema,
  USER_ACCOUNT_CONFIRM_PHRASES,
  USER_ATTRIBUTE_FIELD_LIMIT,
  userAccountGoogleRoleSchema,
  userAttributeCategoriesSchema,
  userAttributeCategorySchema,
  userAttributeFieldSchema,
  userAttributeKeySchema,
  userAttributeRowValueSchema,
  userRowSchema,
  userStatusSchema,
} from './users';

/**
 * The import contracts of the user export and import
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 3 to 6, 9, and 10).
 *
 * A validation reads a file of the user template, stores a report and a plan, and Execute runs the
 * plan as one job. This module holds the upload, the reasons, the report, the plan routes, the rows
 * of the change job, and its job item. The cell rules stay in `user-edit-template.ts`. A shape or a
 * text that users share with devices comes from `device-import.ts`.
 */

export {
  /** The reason of a unit that does not exist, for a person with access to every unit. */
  deviceImportUnitRejectionText as userImportUnitRejectionText,
  /** The plan routes take the device shapes. */
  deviceImportPlanCancelRequestSchema as userImportPlanCancelRequestSchema,
  deviceImportPlanCancelAnswerSchema as userImportPlanCancelAnswerSchema,
  /** The phrase is null for a plan that suspends no user. */
  deviceImportExecuteRequestSchema as userImportExecuteRequestSchema,
  type DeviceImportPlanCancelRequest as UserImportPlanCancelRequest,
  type DeviceImportPlanCancelAnswer as UserImportPlanCancelAnswer,
  type DeviceImportExecuteRequest as UserImportExecuteRequest,
} from './device-import';

const count = z.number().int().min(0);
/** The number of a row in the file. The header row is row 1. */
const fileRow = z.number().int().min(2);
const { userId, orgUnitPath, primaryEmail } = userRowSchema.shape;
const importId = jobDisplayIdSchema.refine((id) => id.startsWith('IMP-'), {
  message: 'A validation job carries an IMP display ID.',
});
const changeId = jobDisplayIdSchema.refine((id) => id.startsWith('CHG-'), {
  message: 'An import job carries a CHG display ID.',
});

/** A cell as the file holds it. The CSV reader and Zod both count code points. */
const fileCell = z.string().max(CSV_MAX_CELL_LENGTH);

/** The query of `POST /api/users/imports`. The file itself is the body. */
export const userImportUploadQuerySchema = z.strictObject({
  mode: editImportModeSchema,
  name: deviceImportReceiptSchema.shape.name,
});
export type UserImportUploadQuery = z.infer<typeof userImportUploadQuerySchema>;

/** The receipt of an upload, and of a file that is validated again. */
export const userImportReceiptSchema = deviceImportReceiptSchema.extend({
  displayId: importId,
});
export type UserImportReceipt = z.infer<typeof userImportReceiptSchema>;

/** The body of `POST /api/users/imports/{displayId}/revalidate`. */
export const userImportRevalidateRequestSchema = z.strictObject({});

/**
 * The reasons of a rejected row (design section 6). The first ones are the refusals of the user
 * template, and each refusal brings its own text.
 *
 * `user-unknown` covers a hidden, an unknown, and a removed user. The three answers stay equal: the
 * same code, column, submitted value, and text, and no value of the stored user. A difference tells
 * a person that a hidden user exists (design section 5).
 */
export const USER_IMPORT_REJECTIONS = [
  ...USER_EDIT_REFUSAL_CODES,
  'user-id-duplicate',
  'user-unknown',
  'current-values-unavailable',
  'outside-write-access',
  'org-unit-outside',
  'org-unit-unknown',
  'status-archived',
  'account-protected',
] as const;
export const userImportRejectionSchema = z.enum(USER_IMPORT_REJECTIONS);
export type UserImportRejection = z.infer<typeof userImportRejectionSchema>;

/** The text of each reason above that names no value and does not come from the template. */
export const USER_IMPORT_REJECTION_TEXTS: Readonly<
  Record<
    Exclude<
      UserImportRejection,
      UserEditRefusalCode | 'outside-write-access' | 'org-unit-unknown'
    >,
    string
  >
> = Object.freeze({
  'user-id-duplicate': 'Another row uses this User ID.',
  'user-unknown': 'No user with this ID in your access.',
  'current-values-unavailable':
    DEVICE_IMPORT_REJECTION_TEXTS['current-values-unavailable'],
  'org-unit-outside': 'This organization unit is outside your access.',
  'status-archived': 'This user is archived. Leave New status blank.',
  'account-protected':
    'Used for the Google connection. An import cannot change its status or organization unit.',
});

/**
 * The two reasons of a row that a spreadsheet split at a sign other than the comma. Both have the
 * code `value-damaged`, and both read the file alone.
 */
export const USER_IMPORT_SPLIT_ROW_TEXTS = Object.freeze({
  /** A filled cell stands under a blank header. */
  outsideColumns:
    'This row has a value outside the columns. Open the CSV file with the comma as its only separator.',
  /** The Organization unit cell is blank beside an unknown column. */
  blankUnit:
    'The Organization unit cell is blank, and the file has an unknown column. Write the unit path, and open the CSV file with the comma as its only separator.',
});

/** The warning of a row that suspends or moves a Google administrator. It never blocks Execute. */
export const USER_IMPORT_ADMINISTRATOR_WARNING =
  'This user is a Google administrator. Review the change before you execute.';

/** The reason of a user that the person can read and cannot change. An import needs both
 * permissions, and the text names the missing one and the unit of the user. */
export function userImportOutsideAccessText(
  permission: 'users:write' | 'users:bulk-actions',
  path: string,
): string {
  return `Outside your access. You do not have ${assetActionLabels[permission]} for ${path}.`;
}

/** One reason of a rejected row. */
export const userImportReasonSchema = z.strictObject({
  code: userImportRejectionSchema,
  /** The column of the refused cell, as the Cell column of the screen names it. */
  column: fileCell.min(1).nullable(),
  submittedValue: fileCell.nullable(),
  /** The sentence of the screen. It can repeat a whole cell or a stored value, so it has no
   * bound. */
  text: z.string().min(1),
});
export type UserImportReason = z.infer<typeof userImportReasonSchema>;

const differentValues = { message: 'A change holds two different values.' };
const accountStatus = userStatusSchema.exclude(['archived']);
const statusChange = z
  .strictObject({
    type: z.literal('status'),
    currentValue: accountStatus,
    newValue: accountStatus,
  })
  .refine((change) => change.currentValue !== change.newValue, differentValues);
const orgUnitChange = z
  .strictObject({
    type: z.literal('org-unit'),
    currentValue: orgUnitPath,
    newValue: orgUnitPath,
  })
  .refine(
    (change) =>
      userEditCanonicalPath(change.currentValue) !==
      userEditCanonicalPath(change.newValue),
    differentValues,
  );

/** The change of one attribute. A null value is no value, so null never stands on both sides. */
const attributeChange = z.strictObject({
  type: z.literal('attribute'),
  attribute: userAttributeKeySchema,
  /** The display name of the category cache, without the category. The key tells two equal names
   * apart. */
  label: userAttributeFieldSchema.shape.displayName,
  /**
   * Each stored value is JSON, also one that breaks a rule of the value editor. A list entry
   * without a readable value stays as Google stores it, so a change that drops it holds two values.
   */
  currentValue: z.json(),
  newValue: z.json(),
});
function valuesDiffer(change: {
  currentValue: unknown;
  newValue: unknown;
}): boolean {
  return (
    JSON.stringify(change.currentValue) !== JSON.stringify(change.newValue)
  );
}

/**
 * One change of a row, as the screen shows it. A list of an attribute holds its values alone,
 * without the `type` that Google stores beside each value. A later slice adds an entry type for a
 * new user.
 */
export const userImportChangeSchema = z.discriminatedUnion('type', [
  statusChange,
  orgUnitChange,
  attributeChange
    .extend({ newValue: userAttributeRowValueSchema.nullable() })
    .refine(valuesDiffer, differentValues),
]);
export type UserImportChange = z.infer<typeof userImportChangeSchema>;

/** The most changes of one user: the status, the organization unit, and each attribute. */
export const USER_IMPORT_CHANGE_LIMIT = 2 + USER_ATTRIBUTE_FIELD_LIMIT;

/** The reasons of a row that Execute leaves out (design section 9). */
export const userImportNotRunReasonSchema =
  deviceImportNotRunReasonSchema.extract([
    'changed-after-validation',
    'no-change-needed',
  ]);
export type UserImportNotRunReason = z.infer<
  typeof userImportNotRunReasonSchema
>;
export const USER_IMPORT_NOT_RUN_TEXTS: Readonly<
  Record<UserImportNotRunReason, string>
> = Object.freeze({
  'changed-after-validation':
    DEVICE_IMPORT_NOT_RUN_TEXTS['changed-after-validation'],
  'no-change-needed': DEVICE_IMPORT_NOT_RUN_TEXTS['no-change-needed'],
});
export const userImportNotRunSchema = deviceImportNotRunSchema.extend({
  reason: userImportNotRunReasonSchema,
});
export type UserImportNotRun = z.infer<typeof userImportNotRunSchema>;

/**
 * One row of `{jobId}/importNotRun.json` of a change job (card S5-B8 scope 5). The row names its
 * place and its reason alone. It holds no user ID, no name, and no value, because a person with
 * job access can open the change job without the right to read the validation report.
 */
export const userImportNotRunRowSchema = z.strictObject({
  /** The 0-based validation batch of the row. */
  batch: count,
  row: fileRow,
  reason: userImportNotRunReasonSchema,
});
export type UserImportNotRunRow = z.infer<typeof userImportNotRunRowSchema>;

/** `{jobId}/importNotRun.json` of one change job. The rows stand in file order, each once. */
export const userImportNotRunFileSchema = z.strictObject({
  version: z.literal(1),
  rows: z
    .array(userImportNotRunRowSchema)
    .max(DEVICE_IMPORT_ROW_LIMIT)
    .refine(
      (rows) =>
        rows.every(
          (row, index) =>
            index === 0 ||
            (rows[index - 1]!.batch <= row.batch &&
              rows[index - 1]!.row < row.row),
        ),
      {
        message:
          'The not-run file holds its rows in file order, each row once.',
      },
    ),
});
export type UserImportNotRunFile = z.infer<typeof userImportNotRunFileSchema>;

/**
 * The limits of one user import Execute (card S5-B8 scope 4; design section 12). The card lowers
 * the design byte cap and counts from R71, whose runs held ASCII text alone: one character above
 * U+00FF doubles the worker string of `readJson`, and a read of 50,000 users with 10 changes and
 * one such character ends the worker at 66 MB of heap. Eng-lead ruling R89 keeps these three
 * limits and raises the worker container to 768 MiB. The 768 MiB container held them at 557,276
 * to 558,224 KiB peak RSS in the R89 measurement; a 512 MiB container fails the 460,000 KiB line.
 */
export const USER_IMPORT_EXECUTE_LIMITS = Object.freeze({
  /** The running users of one change job. */
  users: 50_000,
  /** The open changes of the running users. */
  changes: 250_000,
  /** The bytes of the whole `jobConfig.json` file, the newline included. */
  bytes: 41_943_040,
});
export type UserImportExecuteLimits = typeof USER_IMPORT_EXECUTE_LIMITS;

/**
 * The most code points of a warning. Both warnings of `matchUserEditHeaders` repeat a whole header
 * cell, and the one of a removed attribute is the longer one.
 */
export const USER_IMPORT_WARNING_MAX_LENGTH = Math.max(
  EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH,
  'The attribute of the column "" no longer exists. The column changes nothing.'
    .length + CSV_MAX_CELL_LENGTH,
);

/**
 * One row of the report. A rejected row shows the name and the email of its file cells, never of
 * the stored user, so both are plain texts and the user ID can be missing.
 */
export const userImportReportRowSchema = z
  .strictObject({
    /** The key of the row: its number in the file, or null for the header row. */
    row: fileRow.nullable(),
    userId: userId.nullable(),
    userName: fileCell.nullable(),
    primaryEmail: fileCell.nullable(),
    /** The chip of a Google administrator. */
    googleRole: userAccountGoogleRoleSchema.nullable(),
    /** The status first, then the move, then the attributes in file order. */
    changes: z.array(userImportChangeSchema).max(USER_IMPORT_CHANGE_LIMIT),
    reasons: z.array(userImportReasonSchema),
    warnings: z.array(z.string().min(1).max(USER_IMPORT_WARNING_MAX_LENGTH)),
    /** The reason that Execute left the row out. */
    notRun: userImportNotRunSchema.nullable(),
  })
  .refine((row) => row.reasons.length === 0 || row.changes.length === 0, {
    message: 'A rejected row holds no change.',
  })
  .refine(
    (row) =>
      row.googleRole === null ||
      row.reasons.every((reason) => reason.code !== 'user-unknown'),
    { message: 'A Google role of an unknown user tells that the user exists.' },
  );
export type UserImportReportRow = z.infer<typeof userImportReportRowSchema>;

export const USER_IMPORT_REPORT_VIEWS = [
  'proposed',
  'rejected',
  'warnings',
  'not-run',
] as const;
export const userImportReportViewSchema = z.enum(USER_IMPORT_REPORT_VIEWS);
export type UserImportReportView = z.infer<typeof userImportReportViewSchema>;

/** The entries of one page of the report or of the change rows. */
export const USER_IMPORT_PAGE_SIZE = DEVICE_IMPORT_REPORT_PAGE_SIZE;

/** The entries that a view counts in one row. `total` counts them over the whole view. */
const ENTRIES_OF_VIEW: Readonly<
  Record<UserImportReportView, (row: UserImportReportRow) => number>
> = {
  proposed: (row) => row.changes.length,
  rejected: (row) => (row.reasons.length === 0 ? 0 : 1),
  warnings: (row) => row.warnings.length,
  'not-run': (row) => (row.notRun === null ? 0 : 1),
};

function fitsPage(entries: readonly number[]): boolean {
  return (
    entries.every((entriesOfRow) => entriesOfRow > 0) &&
    entries.reduce((sum, entriesOfRow) => sum + entriesOfRow, 0) <=
      USER_IMPORT_PAGE_SIZE
  );
}
const pageRule = {
  message: `A page holds at most ${USER_IMPORT_PAGE_SIZE} entries, and each row holds at least one.`,
};

/** The place of one page in its view. A page past the last page answers the last page. */
const pageShape = {
  /** The 0-based index of this page. */
  page: count,
  pageCount: z.number().int().min(1),
  /** The entries of the whole view. */
  total: count,
};
const pageQuery = deviceImportReportQuerySchema.shape.page;

/** The query of `GET /api/users/imports/{displayId}/report`. */
export const userImportReportQuerySchema = z.strictObject({
  view: userImportReportViewSchema.default('proposed'),
  page: pageQuery,
});
export type UserImportReportQuery = z.output<
  typeof userImportReportQuerySchema
>;

/** The refresh facts under the row counts. */
export const userImportRefreshSchema = z.strictObject({
  /** The users that this validation read from Google. */
  staleUsersRead: count,
  oldestObservedAt: deviceImportRefreshSchema.shape.oldestObservedAt,
});
export type UserImportRefresh = z.infer<typeof userImportRefreshSchema>;

/** The proposed changes by kind, for the review and the confirm step. A user moves once and has one
 * status change, so each of these three counts is also a number of users. */
export const userImportSummarySchema = z
  .strictObject({
    changes: count,
    attributeChanges: count,
    attributeUsers: count,
    moves: count,
    reactivations: count,
    suspensions: count,
    /** The Google administrators with a proposed suspension or move. */
    googleAdministrators: count,
    /** The Google administrators among the suspended users. */
    suspendedAdministrators: count,
    /** The names of the first ten suspended users, in row order. The email stands for a user without
     * a name, as in the grid. */
    suspendedNames: z.array(fileCell).max(10),
  })
  .refine(
    (summary) =>
      summary.changes ===
      summary.attributeChanges +
        summary.moves +
        summary.reactivations +
        summary.suspensions,
    { message: 'The four kinds of change add up to the changes.' },
  );
export type UserImportSummary = z.infer<typeof userImportSummarySchema>;

/**
 * One page of the report. `proposed` pages by change, so a user stands on two pages when a page
 * ends inside the user, and the second page repeats the row, the name, and the email. `rejected`
 * and `not-run` page by row, and `warnings` pages by warning.
 *
 * No field counts the rejected rows by reason. Such a count tells how many hidden users a file
 * names.
 */
export const userImportReportSchema = z
  .strictObject({
    jobId: z.uuid(),
    displayId: importId,
    view: userImportReportViewSchema,
    ...pageShape,
    rows: z.array(userImportReportRowSchema),
    counts: deviceImportCountsSchema,
    refresh: userImportRefreshSchema,
    summary: userImportSummarySchema,
    /** Null when no row proposes a change. */
    plan: jobImportPlanSchema.nullable(),
  })
  .refine(
    ({ view, rows }) => fitsPage(rows.map(ENTRIES_OF_VIEW[view])),
    pageRule,
  );
export type UserImportReport = z.infer<typeof userImportReportSchema>;

/**
 * The options of a validation job. The import route writes them into `jobConfig.json`, and each step
 * reads them. `categories` holds the category cache at the time of the upload, so each step reads the
 * same attributes. Execute compares its etags (design section 6).
 */
export const userImportJobOptionsSchema = z.strictObject({
  mode: editImportModeSchema,
  source: z.strictObject({
    type: z.literal('csv'),
    /** The stored upload. A file that is validated again stays in the folder of its first job. */
    path: z.string().min(1).max(512),
    name: deviceImportReceiptSchema.shape.name,
    sizeBytes: deviceImportReceiptSchema.shape.sizeBytes,
  }),
  categories: userAttributeCategoriesSchema.shape.categories,
});
export type UserImportJobOptions = z.infer<typeof userImportJobOptionsSchema>;

/** One changed attribute of a change job, as its options name the field. */
export const userImportApplyFieldSchema = z.strictObject({
  schemaName: userAttributeCategorySchema.shape.schemaName,
  fieldName: userAttributeFieldSchema.shape.fieldName,
  fieldType: userAttributeFieldSchema.shape.fieldType,
  multiValued: userAttributeFieldSchema.shape.multiValued,
});
export type UserImportApplyField = z.infer<typeof userImportApplyFieldSchema>;

/**
 * The options of one change job (`userImportApply`). S5-B8 writes them into `jobConfig.json`, and
 * the worker parses them. An empty `fields` list is valid, because a file can hold status changes
 * alone.
 */
export const userImportApplyJobOptionsSchema = z
  .strictObject({
    roundSize: z.number().int().min(1).max(250),
    fields: z.array(userImportApplyFieldSchema).max(USER_ATTRIBUTE_FIELD_LIMIT),
  })
  .refine(
    ({ fields }) =>
      new Set(
        fields.map((entry) => `${entry.schemaName}\u0000${entry.fieldName}`),
      ).size === fields.length,
    { message: 'Each field occurs once.' },
  );
export type UserImportApplyJobOptions = z.infer<
  typeof userImportApplyJobOptionsSchema
>;

/** What a row of `validateRows` holds in both of its forms. */
const checkedRowShape = {
  row: fileRow,
  /** Whether this validation read the user from Google. */
  read: z.boolean(),
};

/**
 * A row that passed each test, as `validateRows` stores it under its user ID. A row without a change
 * is one too. The name, the email, and the unit are the stored ones, and Execute compares with them.
 */
export const userImportValidatedRowSchema = z.strictObject({
  ...checkedRowShape,
  userName: userRowSchema.shape.fullName,
  primaryEmail,
  orgUnitPath,
  googleRole: userImportReportRowSchema.shape.googleRole,
  changes: userImportReportRowSchema.shape.changes,
  warnings: userImportReportRowSchema.shape.warnings,
  observedAt: userRowSchema.shape.lastEntitySync,
});
export type UserImportValidatedRow = z.infer<
  typeof userImportValidatedRowSchema
>;

/**
 * A row that a test refused, as `validateRows` stores it under its user ID. The name and the email
 * are cells of the file, never of the stored user.
 */
export const userImportRefusedRowSchema = z.strictObject({
  ...checkedRowShape,
  error: z.literal('row-rejected'),
  userName: fileCell,
  primaryEmail: fileCell,
  reasons: z.array(userImportReasonSchema).min(1),
  /** Null when no stored user was compared. */
  observedAt: userRowSchema.shape.lastEntitySync.nullable(),
});
export type UserImportRefusedRow = z.infer<typeof userImportRefusedRowSchema>;

/**
 * The index of the result files of `validateRows`, with one entry for each batch. A report page finds
 * its rows here, so it opens the files of its own rows alone (design section 12).
 */
export const userImportStepIndexSchema = z.strictObject({
  version: z.literal(1),
  batches: z.array(
    z.strictObject({
      /** Null when a cancel request ended the batch before a row had an answer. */
      firstRow: fileRow.nullable(),
      changes: count,
      rejected: count,
      warnings: count,
    }),
  ),
});
export type UserImportStepIndex = z.infer<typeof userImportStepIndexSchema>;

/** The `outputs` of `results.json` of a validation job. */
export const userImportOutputsSchema = z.strictObject({
  /** Null when the job stopped before each candidate row had an answer. */
  counts: deviceImportCountsSchema.nullable(),
  refresh: userImportRefreshSchema,
  summary: userImportSummarySchema,
  /** The warnings of the header row and of each row. */
  warnings: count,
  /** The fault that stopped the file before a row check, or null. */
  refusal: z
    .strictObject({
      code: z.union([deviceImportRefusalSchema, z.literal('source-expired')]),
      text: z.string().min(1),
    })
    .nullable(),
  source: z.strictObject({
    name: deviceImportReceiptSchema.shape.name,
    sizeBytes: deviceImportReceiptSchema.shape.sizeBytes,
    mode: editImportModeSchema,
  }),
});
export type UserImportOutputs = z.infer<typeof userImportOutputsSchema>;

/** The word that a person types before Execute runs a plan that suspends a user. */
export const USER_IMPORT_CONFIRM_PHRASE = USER_ACCOUNT_CONFIRM_PHRASES.suspend;

/** The answer of `POST /api/users/imports/{displayId}/execute`. */
export const userImportExecuteAnswerSchema = z.strictObject({
  plan: jobImportPlanSchema,
  /** The one job that runs the plan. */
  receipt: z.strictObject({
    jobId: z.uuid(),
    displayId: changeId,
    action: z.literal('apply-user-import'),
    status: z.literal('accepted'),
    userCount: count.min(1),
  }),
  /** The rows that do not run. The `not-run` view of the report names them. */
  notRunCount: count,
});
export type UserImportExecuteAnswer = z.infer<
  typeof userImportExecuteAnswerSchema
>;

/** The outcomes of the Failed view. An Unknown user stands there too, as on Devices. */
export const USER_IMPORT_FAILED_OUTCOMES = DEVICE_IMPORT_FAILED_OUTCOMES;

/** The query of `GET /api/jobs/{displayId}/user-import-rows`. */
export const userImportChangeRowsQuerySchema = z.strictObject({
  view: jobAccountRowViewSchema.default('all'),
  page: pageQuery,
});
export type UserImportChangeRowsQuery = z.output<
  typeof userImportChangeRowsQuerySchema
>;

/** One user of the change job. One request holds all changes of a user, so they share one outcome
 * and one failure text. */
export const userImportChangeRowSchema = jobAccountRowSchema
  .pick({
    userId: true,
    userName: true,
    primaryEmail: true,
    outcome: true,
    failureText: true,
  })
  .extend({
    row: fileRow,
    changes: z.array(userImportChangeSchema),
  });
export type UserImportChangeRow = z.infer<typeof userImportChangeRowSchema>;

/** The six outcomes, which add up to `all`. */
const outcomeTotals = jobAccountRowsPageSchema.shape.totals;

/**
 * One page of the change rows. It pages by change, as the `proposed` view of the report does.
 *
 * A row that does not run can name a user of another organization unit. Job access alone opens this
 * answer, so it holds no such row, no reason of one, and no count of them (design section 10).
 */
export const userImportChangeRowsPageSchema = z
  .strictObject({
    view: jobAccountRowViewSchema,
    ...pageShape,
    rows: z.array(userImportChangeRowSchema),
    totals: z.strictObject({ users: outcomeTotals, changes: outcomeTotals }),
  })
  .refine(
    ({ rows }) => fitsPage(rows.map((row) => row.changes.length)),
    pageRule,
  )
  .refine(
    ({ view, rows, total, totals: { changes } }) =>
      view === 'all'
        ? total === changes.all
        : total === changes.failed + changes.unknown &&
          rows.every((row) =>
            USER_IMPORT_FAILED_OUTCOMES.includes(row.outcome),
          ),
    {
      message:
        'The total counts the changes of the view, and the view `failed` holds Failed and Unknown.',
    },
  );
export type UserImportChangeRowsPage = z.infer<
  typeof userImportChangeRowsPageSchema
>;

/** One change of the job file. An attribute holds both values in the Google form, so a kept value
 * of a list keeps its `type` and its `customType`. */
export const userImportJobChangeSchema = z.discriminatedUnion('type', [
  statusChange,
  orgUnitChange,
  attributeChange.refine(valuesDiffer, differentValues),
]);
export type UserImportJobChange = z.infer<typeof userImportJobChangeSchema>;

/** The changes of one user in the job file. They leave as one request. */
export const userImportJobEntrySchema = z.strictObject({
  row: fileRow,
  /** The cached address at Execute. */
  primaryEmail,
  changes: z
    .array(userImportJobChangeSchema)
    .min(1)
    .max(USER_IMPORT_CHANGE_LIMIT)
    .refine(
      (changes) =>
        new Set(
          changes.map((change) =>
            change.type === 'attribute' ? change.attribute : change.type,
          ),
        ).size === changes.length,
      { message: 'Each change occurs once.' },
    ),
});
export type UserImportJobEntry = z.infer<typeof userImportJobEntrySchema>;

/** One item of the change job: `{ "<userId>": entry }`. */
export const userImportJobItemSchema = jsonDictionarySchema(
  userImportJobEntrySchema,
).refine(
  (item) => {
    const users = Object.keys(item);
    return users.length === 1 && userId.safeParse(users[0]).success;
  },
  { message: 'An import job item names one user.' },
);
export type UserImportJobItem = z.infer<typeof userImportJobItemSchema>;

/**
 * One user of `importUsers.json` in the folder of the change job (S5-B6 decision of the eng-lead).
 * The file holds one entry for each item of the job, in its item order, and no attribute value.
 */
export const userImportJobUserSchema = z.strictObject({
  userId,
  userName: userRowSchema.shape.fullName,
  /** The number of changes of the user in the job item, at least one. */
  changes: count.min(1).max(USER_IMPORT_CHANGE_LIMIT),
});
export type UserImportJobUser = z.infer<typeof userImportJobUserSchema>;

/** `{jobId}/importUsers.json` of one change job. It is strict and names each user once. */
export const userImportJobUsersSchema = z.strictObject({
  version: z.literal(1),
  /** The number of changes that did not run. */
  notRun: count,
  users: z
    .array(userImportJobUserSchema)
    .max(DEVICE_IMPORT_ROW_LIMIT)
    .refine(
      (users) =>
        new Set(users.map((user) => user.userId)).size === users.length,
      { message: 'The import users file names each user once.' },
    ),
});
export type UserImportJobUsers = z.infer<typeof userImportJobUsersSchema>;
