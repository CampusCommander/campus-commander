import * as z from 'zod';
import { deprovisionReasonSchema, deviceUpdateChangesSchema } from './devices';
import {
  DEVICE_EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH,
  deviceImportModeSchema,
} from './device-edit-template';
import { entityTypeSchema } from './entity-types';
import { jobFailureSchema } from './job-failures';
import {
  userAttributeCategoryPlanPropertySchema,
  userAttributeFieldTypeSchema,
  userAttributeKeySchema,
  userAttributeRowValueSchema,
  userAccountValueSchema,
} from './users';
import {
  jobDisplayIdSchema,
  previewDisplayIdSchema,
  scheduleDisplayIdSchema,
} from './job-identifiers';

export { jobDisplayIdSchema, previewDisplayIdSchema, scheduleDisplayIdSchema };
export type {
  JobDisplayId,
  PreviewDisplayId,
  ScheduleDisplayId,
} from './job-identifiers';
export { jobFailureSchema };
export type { JobFailure } from './job-failures';

const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const revision = z.number().int().min(1);
const deviceId = z.string().min(1).max(128);
const userId = z.string().min(1).max(128);
const serialNumber = z.string().max(256);
const orgUnitPath = z.string().min(1).max(4096).startsWith('/');
const displayName = z.string().min(1).max(200);
/** Product codes of operations. The vocabulary stays open (section 1.4). */
const productCode = z.string().min(1).max(64);

/** One operation ID. Its prefix and number repeat the display ID of its job (section 1.4). An
 * update row adds the field ID, because an update job answers one row per device and field. A
 * category job answers one row, and it names no field. A value job answers one row for each user,
 * so its operation ID repeats the `UAT` display ID and names no field either. An account job
 * repeats the `UAC` display ID and names no field. */
export const jobOperationIdSchema = z
  .string()
  .regex(
    /^(?:(?:UPD|CMD|STS|CAT|UAT|CHG|UAC)-\d{3,}-\d+|(?:UPD|CHG)-\d{3,}-\d+-(annotatedLocation|annotatedAssetId|annotatedUser|notes|orgUnitPath))$/,
  );

/** The five writable field IDs of an update operation, in contract order (addendum section 1). */
export const jobOperationFieldSchema = z.enum([
  'annotatedLocation',
  'annotatedAssetId',
  'annotatedUser',
  'notes',
  'orgUnitPath',
]);
export type JobOperationField = z.infer<typeof jobOperationFieldSchema>;

/** The ten job statuses of section 1.2. An awaiting-devices command job holds no write slot. */
export const jobStatusSchema = z.enum([
  'accepted',
  'queued',
  'held',
  'running',
  'awaiting-devices',
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

/** The job actions of section 1, design section 1, and the two user job kinds. A status job holds
 * disable, re-enable, or deprovision. An export job holds `export-devices`, and a validation job
 * holds `validate-device-import`. A category job holds one of the three category actions (document B
 * section 7.1), and a value job holds `set-attributes` (document B section 7.2). The one import job
 * of Execute holds `apply-device-import` (IMP-2 addendum G1), a change report job holds
 * `report-changes` (audit design section 8), and an account job holds one of the six account
 * actions (S4 design section 1). The last three belong to the export, the validation, and the import
 * of Google users (user export design section 4). */
export const jobActionSchema = z.enum([
  'update-device-annotations',
  'refresh-inventory',
  'reboot-devices',
  'wipe-user-data',
  'powerwash-devices',
  'disable-devices',
  'reenable-devices',
  'deprovision-devices',
  'export-devices',
  'validate-device-import',
  'create-category',
  'edit-category',
  'delete-category',
  'set-attributes',
  'apply-device-import',
  'report-changes',
  'suspend-users',
  'reactivate-users',
  'move-users',
  'sign-out-users',
  'require-password-change',
  'reset-password',
  'export-users',
  'validate-user-import',
  'apply-user-import',
]);
export type JobAction = z.infer<typeof jobActionSchema>;
export const JOB_ACTION_LABELS: Readonly<Record<JobAction, string>> = {
  'update-device-annotations': 'Update device annotations',
  'refresh-inventory': 'Refresh inventory',
  'reboot-devices': 'Reboot devices',
  'wipe-user-data': 'Wipe user data',
  'powerwash-devices': 'Powerwash devices',
  'disable-devices': 'Disable devices',
  'reenable-devices': 'Re-enable devices',
  'deprovision-devices': 'Deprovision devices',
  'export-devices': 'Export devices',
  'validate-device-import': 'Validate device import',
  // The three titles of the category dialog (S2 sign-off item 1, CA notes).
  'create-category': 'Create category',
  'edit-category': 'Edit category',
  'delete-category': 'Delete category',
  // The action name of the approved results screen (UM state 10).
  'set-attributes': 'Set attributes',
  // The approved job name of the one import job (IMP-2 addendum G1).
  'apply-device-import': 'Import changes',
  // The drafted action name of the change report job (audit design section 8, ruling 2026-12-20).
  'report-changes': 'Change report',
  // The six account actions of S4 design section 1, in the table order.
  'suspend-users': 'Suspend users',
  'reactivate-users': 'Reactivate users',
  'move-users': 'Move users',
  'sign-out-users': 'Sign out users',
  'require-password-change': 'Require password change',
  'reset-password': 'Reset password',
  // The three file jobs of Google users (user export design section 4).
  'export-users': 'Export users',
  'validate-user-import': 'Validate user import',
  'apply-user-import': 'Import changes',
};

/** The export jobs of devices and users. Only these carry a purpose and a file. */
const isExport = (action: JobAction): boolean =>
  action === 'export-devices' || action === 'export-users';
/** The validation jobs of devices and users. Only these carry a source and a plan. */
const isValidation = (action: JobAction): boolean =>
  action === 'validate-device-import' || action === 'validate-user-import';

/** A running full sync knows no total. Its pending count stays unknown. */
export const jobProgressSchema = z
  .strictObject({
    total: count.nullable(),
    succeeded: count,
    failed: count,
    unknown: count,
    skipped: count,
    /** A command that Google reports EXPIRED (section 1, terminal status). */
    expired: count,
    /** An operation that never left the worker (design section 1). */
    cancelled: count,
    pending: count.nullable(),
  })
  .refine(
    (progress) => (progress.total === null) === (progress.pending === null),
    {
      message: 'Total and pending count together.',
    },
  );
export type JobProgress = z.infer<typeof jobProgressSchema>;

/** The progress phases of design section 2, in job order. An export writes rows and prepares a
 * download. A validation reads a header, refreshes, compares, and writes a report. The Drive slice
 * adds the Sheet write and the Drive read (design section 1). */
export const JOB_PHASES = [
  'write-rows',
  'create-sheet',
  'prepare-download',
  'drive-read',
  'header-check',
  'refresh',
  'compare',
  'report',
] as const;
export const jobPhaseNameSchema = z.enum(JOB_PHASES);
export type JobPhaseName = z.infer<typeof jobPhaseNameSchema>;

/** One phase of an export or a validation job (design sections 1 and 2). */
export const jobPhaseSchema = z.strictObject({
  name: jobPhaseNameSchema,
  /** Rows or devices that the phase finished. */
  done: count,
  /** The phase total, or null when the phase counts no total, as Prepare download does. */
  total: count.nullable(),
});
export type JobPhase = z.infer<typeof jobPhaseSchema>;

/** The two export purposes of design sections 1 and 5. An edit export writes the template. A report
 * export writes the visible grid columns. */
export const JOB_EXPORT_PURPOSES = ['edit', 'report'] as const;
export const jobExportPurposeSchema = z.enum(JOB_EXPORT_PURPOSES);
export type JobExportPurpose = z.infer<typeof jobExportPurposeSchema>;

/** The two export file formats of the Drive slice (design section 1). A CSV export writes a file,
 * and a Sheet export writes a Google Sheet. `DEVICE_EXPORT_FORMATS` names the same list. */
export const JOB_EXPORT_FILE_FORMATS = ['csv', 'sheet'] as const;
export const jobExportFileFormatSchema = z.enum(JOB_EXPORT_FILE_FORMATS);
export type JobExportFileFormat = z.infer<typeof jobExportFileFormatSchema>;

/** The export summary block of the Jobs grid (state 26). It stays null for another kind of job. */
export const jobExportSummarySchema = z.strictObject({
  purpose: jobExportPurposeSchema,
});
export type JobExportSummary = z.infer<typeof jobExportSummarySchema>;

/** One person behind a job: its requester or its confirmer. */
export const jobPersonSchema = z.strictObject({
  id: z.uuid(),
  displayName,
});
export type JobPerson = z.infer<typeof jobPersonSchema>;

/** One stored cancel request: when a person asked, and who (design section 1). */
export const jobCancelRequestSchema = z.strictObject({
  at: timestamp,
  by: jobPersonSchema,
});
export type JobCancelRequest = z.infer<typeof jobCancelRequestSchema>;

export const jobScopeSchema = z.strictObject({
  kind: z.enum(['devices', 'all-devices', 'rows']),
  /** The target count of the entity type that the job names. A running full sync holds null. A rows
   * scope holds the row count. */
  deviceCount: count.nullable(),
});
export type JobScope = z.infer<typeof jobScopeSchema>;

/** The plan states of design section 1. The API derives `expired` from the expiry. */
export const JOB_IMPORT_PLAN_STATES = [
  'open',
  'executed',
  'cancelled',
  'expired',
] as const;
export const jobImportPlanStateSchema = z.enum(JOB_IMPORT_PLAN_STATES);
export type JobImportPlanState = z.infer<typeof jobImportPlanStateSchema>;

/** The plan facts of a validation job (design section 1, `td:667`). */
export const jobImportPlanSchema = z.strictObject({
  planId: z.uuid(),
  revision,
  state: jobImportPlanStateSchema,
  expiresAt: timestamp,
  /** The person and the time of the state change. An open plan carries neither. */
  changedBy: jobPersonSchema.nullable(),
  changedAt: timestamp.nullable(),
});
export type JobImportPlan = z.infer<typeof jobImportPlanSchema>;

/** The import summary block of the Jobs grid (state 26). It stays null for another kind of job. */
export const jobImportSummarySchema = z.strictObject({
  mode: deviceImportModeSchema,
  /** The plan state, or null before the report creates a plan. */
  planState: jobImportPlanStateSchema.nullable(),
  proposed: count,
  rejected: count,
  /** The refusal code of a failed header check (design section 6). */
  refusal: z.string().min(1).max(64).nullable(),
});
export type JobImportSummary = z.infer<typeof jobImportSummarySchema>;

/** The three import source types of the Drive slice (design section 1). `csv` is the uploaded
 * file. `drive-sheet` names a Sheet tab, and `drive-csv` a CSV file in Drive.
 * `DEVICE_IMPORT_SOURCE_TYPES` names the same list. */
export const JOB_IMPORT_SOURCE_TYPES = [
  'csv',
  'drive-sheet',
  'drive-csv',
] as const;
export const jobImportSourceTypeSchema = z.enum(JOB_IMPORT_SOURCE_TYPES);
export type JobImportSourceType = z.infer<typeof jobImportSourceTypeSchema>;

/** The changes of an executed import plan by outcome (design section 8). A change that Execute
 * never ran counts under `notRun`. */
export const jobExecutionCountsSchema = z.strictObject({
  succeeded: count,
  failed: count,
  unknown: count,
  skipped: count,
  expired: count,
  cancelled: count,
  pending: count,
  notRun: count,
});
export type JobExecutionCounts = z.infer<typeof jobExecutionCountsSchema>;

/** The category of a category job in a summary (card J4). The scope line of the Jobs grid and the
 * dialog takes the category display name (S2 sign-off item 1). The key stays absent for another
 * kind of job, so a device job answer keeps its shape. */
export const jobCategorySummarySchema = z.strictObject({
  /** The category display name that the plan writes, or the cached name of a delete. */
  scopeName: displayName,
});
export type JobCategorySummary = z.infer<typeof jobCategorySummarySchema>;

/** The schedule link of one Jobs row (slice 11c Ruling 11). The key stays absent on a row without
 * a schedule. */
export const jobScheduleRefSchema = z.strictObject({
  displayId: scheduleDisplayIdSchema,
});
export type JobScheduleRef = z.infer<typeof jobScheduleRefSchema>;

/**
 * What a refresh job reads when that is not the entities of its type: the organization units of
 * `orgUnitSync` or the custom attribute categories of `userSchemaSync`. The progress counts of these
 * jobs count the changed items, not the read items.
 */
export const jobRefreshOfSchema = z.enum([
  'organization-units',
  'custom-attribute-categories',
]);
export type JobRefreshOf = z.infer<typeof jobRefreshOfSchema>;

/** One job row of the Jobs grid (section 2.5). */
export const jobSummarySchema = z
  .strictObject({
    jobId: z.uuid(),
    displayId: jobDisplayIdSchema,
    revision,
    action: jobActionSchema,
    status: jobStatusSchema,
    /** The entity type of the job. It names what `scope.deviceCount` counts (document A section 5). */
    entityType: entityTypeSchema,
    /** It stays absent for a refresh of devices or users, and for another job. */
    refreshOf: jobRefreshOfSchema.optional(),
    scope: jobScopeSchema,
    /** The category of a category job (card J4). It stays absent for another kind of job. */
    category: jobCategorySummarySchema.optional(),
    /** The schedule of a scheduled job (slice 11c Ruling 11). It stays absent on another row. */
    schedule: jobScheduleRefSchema.optional(),
    requestedBy: jobPersonSchema,
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
    progress: jobProgressSchema,
    /** The phase of an export or a validation job (design section 2). It stays null for another
     * kind of job, and before the worker writes the first phase. */
    phase: jobPhaseSchema.nullable(),
    /** The export summary of the Jobs grid (state 26). It stays null for another kind of job. */
    exportSummary: jobExportSummarySchema.nullable(),
    /** The import summary of the Jobs grid (state 26). It stays null for another kind of job. */
    importSummary: jobImportSummarySchema.nullable(),
    failure: jobFailureSchema.nullable(),
    /** The stored cancel request. It stays null until a person asks to cancel the job. */
    cancelRequest: jobCancelRequestSchema.nullable(),
  })
  .refine(
    (summary) => summary.exportSummary === null || isExport(summary.action),
    { message: 'Only an export job carries an export summary.' },
  )
  .refine(
    (summary) => summary.importSummary === null || isValidation(summary.action),
    { message: 'Only a validation job carries an import summary.' },
  )
  .refine(
    (summary) =>
      summary.phase === null ||
      isExport(summary.action) ||
      isValidation(summary.action),
    { message: 'Only an export or a validation job carries a phase.' },
  )
  .refine(
    (summary) =>
      summary.refreshOf === undefined || summary.action === 'refresh-inventory',
    { message: 'Only a refresh job names what it reads.' },
  );
export type JobSummary = z.infer<typeof jobSummarySchema>;

/** The trigger of one execution: a person or parent workflow, or the schedule (design 4.2). */
export const jobExecutionTriggerSchema = z.enum(['start', 'schedule']);
export type JobExecutionTrigger = z.infer<typeof jobExecutionTriggerSchema>;

/** One execution of a scheduled or started job, as the schedule runs list answers it (slice 11c
 * Ruling 9). The progress mapping is the 10a mapping of the job summary. */
export const jobExecutionSchema = z.strictObject({
  number: z.number().int().min(1),
  trigger: jobExecutionTriggerSchema,
  status: jobStatusSchema,
  progress: jobProgressSchema,
  failure: jobFailureSchema.nullable(),
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});
export type JobExecution = z.infer<typeof jobExecutionSchema>;

/** One keyset page of the executions of one job, newest first (slice 11c Ruling 9). */
export const jobExecutionsPageSchema = z.strictObject({
  executions: z.array(jobExecutionSchema),
  matching: count,
  nextCursor: z.string().min(1).max(64).nullable(),
  observedAt: timestamp,
});
export type JobExecutionsPage = z.infer<typeof jobExecutionsPageSchema>;

/** One device that a job targets, with the serial number and organization unit recorded at
 * confirmation in `jobConfig.json` (slice 11c Ruling 10). Both null when the job holds no recorded
 * map or no entry for the device. */
export const jobTargetSchema = z.strictObject({
  deviceId: z.string().min(1).max(128),
  serialNumber: z.string().max(256).nullable(),
  orgUnitPath: z.string().min(1).max(4096).startsWith('/').nullable(),
});
export type JobTarget = z.infer<typeof jobTargetSchema>;

/** One index page of the target devices of one job, in file order (slice 11c Ruling 10). */
export const jobTargetsPageSchema = z.strictObject({
  targets: z.array(jobTargetSchema),
  matching: count,
  nextCursor: z.string().min(1).max(64).nullable(),
});
export type JobTargetsPage = z.infer<typeof jobTargetsPageSchema>;

/** The four refusals of the cancel route (design section 1). */
export const jobCancelRefusalSchema = z.enum([
  'job-not-found',
  'cancel-not-permitted',
  'job-finished',
  'nothing-to-stop',
]);
export type JobCancelRefusal = z.infer<typeof jobCancelRefusalSchema>;

/** The operation outcomes that the API shows. A dispatched or issued operation reads pending. */
export const jobOutcomeSchema = z.enum([
  'pending',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'expired',
  /** An operation that never left the worker (design section 1). */
  'cancelled',
]);
export type JobOutcome = z.infer<typeof jobOutcomeSchema>;

/** The change of one category result row (CA state 07). `rename` moves the category label, and the
 * other three are the plan changes of document B section 6.1. */
export const jobCategoryRowChangeSchema = z.enum([
  'rename',
  'added',
  'changed',
  'removed',
]);
export type JobCategoryRowChange = z.infer<typeof jobCategoryRowChangeSchema>;

/** The new range of a range change (document B section 5). A bound may stay open. */
export const jobCategoryRangeSchema = z.strictObject({
  minValue: z.number().nullable(),
  maxValue: z.number().nullable(),
});
export type JobCategoryRange = z.infer<typeof jobCategoryRangeSchema>;

/** One row of the category result table (CA state 07): the change, the attribute, the facts of its
 * effect, and the outcome of the job. A rename row names the two category labels and no attribute. */
export const jobCategoryRowSchema = z
  .strictObject({
    change: jobCategoryRowChangeSchema,
    /** The attribute display name, or the category label that the plan writes on a rename. */
    displayName,
    /** The info type of the attribute (document B section 8.1). A rename row carries none. */
    fieldType: userAttributeFieldTypeSchema.nullable(),
    /** The new range of a range change. Another row carries none. */
    range: jobCategoryRangeSchema.nullable(),
    /** The holder count of a removal. Another row carries none. */
    holders: count.nullable(),
    /** The category label before a rename. Another row carries none. */
    previousName: displayName.nullable(),
    /** The properties that a changed row edits, so the Effect cell reads no plan or cache. A rename,
     * an added, and a removed row carry none. */
    properties: z
      .array(userAttributeCategoryPlanPropertySchema)
      .max(5)
      .optional(),
    /** The outcome of the one call that the job makes (document B section 7.1). */
    outcome: jobOutcomeSchema,
  })
  .refine(
    (row) =>
      (row.change === 'rename') ===
      (row.previousName !== null && row.fieldType === null),
    {
      message: 'A rename row names the old category label and no info type.',
    },
  )
  .refine((row) => (row.change === 'removed') === (row.holders !== null), {
    message: 'A removed attribute carries its holder count.',
  })
  .refine((row) => row.range === null || row.change === 'changed', {
    message: 'Only a changed attribute carries a range.',
  });
export type JobCategoryRow = z.infer<typeof jobCategoryRowSchema>;

export const jobVerifiedBySchema = z.enum(['write-response', 'read-back']);
export type JobVerifiedBy = z.infer<typeof jobVerifiedBySchema>;

/** The stored command states that one poll can observe (section 1, command operation states). */
export const jobCommandStateSchema = z.enum([
  'pending-delivery',
  'sent',
  'acknowledged',
]);
export type JobCommandState = z.infer<typeof jobCommandStateSchema>;

/** One operation of a write job (section 1.4). The command fields stay null outside a command job. */
export const jobOperationSchema = z.strictObject({
  operationId: jobOperationIdSchema,
  deviceId,
  serialNumber,
  orgUnitPath,
  /** The written field of an update row. It stays null for a command or a status row. */
  field: jobOperationFieldSchema.nullable(),
  operation: z.enum([
    'replace',
    'clear',
    'move',
    'reboot',
    'wipe-users',
    'powerwash',
    'disable',
    'reenable',
    'deprovision',
  ]),
  baselineValue: z.string().max(4096).nullable(),
  requestedValue: z.string().max(4096).nullable(),
  outcome: jobOutcomeSchema,
  outcomeReason: productCode.nullable(),
  googleStatus: z.number().int().min(100).max(599).nullable(),
  googleReason: z.string().min(1).max(256).nullable(),
  observedValue: z.string().max(4096).nullable(),
  verifiedBy: jobVerifiedBySchema.nullable(),
  /** The Google command ID of an issued command (section 1, command operation states). */
  commandId: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .nullable(),
  commandState: jobCommandStateSchema.nullable(),
  /** The expiry that Google returned, or null before the first poll stores it. */
  commandExpiresAt: timestamp.nullable(),
  commandExecutedAt: timestamp.nullable(),
  updatedAt: timestamp,
});
export type JobOperation = z.infer<typeof jobOperationSchema>;

/** One failed sample of the Latest activity line. */
export const jobFailedActivityOperationSchema = z.strictObject({
  operationId: jobOperationIdSchema,
  deviceId,
  serialNumber,
  outcomeReason: productCode.nullable(),
  googleStatus: z.number().int().min(100).max(599).nullable(),
  googleReason: z.string().min(1).max(256).nullable(),
  /**
   * The status action of a status row, or null for a field row and for a command row (IMP-2
   * addendum section 9). The key stays optional, so a fixture that predates it parses unchanged.
   */
  statusAction: z
    .enum(['disable', 'reenable', 'deprovision'])
    .nullable()
    .optional(),
  updatedAt: timestamp,
});
export type JobFailedActivityOperation = z.infer<
  typeof jobFailedActivityOperationSchema
>;

/** One unknown sample of the Latest activity line. */
export const jobUnknownActivityOperationSchema = z.strictObject({
  operationId: jobOperationIdSchema,
  deviceId,
  serialNumber,
  updatedAt: timestamp,
});
export type JobUnknownActivityOperation = z.infer<
  typeof jobUnknownActivityOperationSchema
>;

/** Latest activity of one job (section 2.5). Each outcome carries at most three samples. */
export const jobLatestActivitySchema = z.strictObject({
  at: timestamp,
  failed: z.strictObject({
    count,
    operations: z.array(jobFailedActivityOperationSchema).max(3),
  }),
  unknown: z.strictObject({
    count,
    operations: z.array(jobUnknownActivityOperationSchema).max(3),
  }),
});
export type JobLatestActivity = z.infer<typeof jobLatestActivitySchema>;

/** The category result table of one category job (card J4, CA state 07). It carries every fact that
 * a row of the approved table needs, so the client reads no category cache. The key stays absent
 * for another kind of job. */
export const jobCategoryDetailSchema = jobCategorySummarySchema.extend({
  /** The category label that an edit moved from, or null when the label did not change. */
  previousName: displayName.nullable(),
  /** One page of the result rows, in plan order, with the rename row of a changed label first. */
  rows: z.array(jobCategoryRowSchema).max(200),
  /** The logical row count of the job, beyond the page. */
  total: count,
  /** The cursor of the next page, or null on the last page. */
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type JobCategoryDetail = z.infer<typeof jobCategoryDetailSchema>;

/** One job detail row. Refresh jobs hold null in every write field. */
export const jobDetailSchema = jobSummarySchema
  .safeExtend({
    /** The category result table of a category job (card J4). It stays absent for another job. */
    category: jobCategoryDetailSchema.optional(),
    confirmedBy: jobPersonSchema.nullable(),
    previewDisplayId: previewDisplayIdSchema.nullable(),
    /** The frozen changes of a selection job, in contract order. Null for an edit-list job and
     * outside an update job. */
    changes: deviceUpdateChangesSchema.nullable(),
    /** The Google command of a command job. It stays null for another job. */
    commandType: z
      .enum(['REBOOT', 'WIPE_USERS', 'REMOTE_POWERWASH'])
      .nullable(),
    /** The request of a status job. It stays null for another job. */
    statusAction: z.enum(['disable', 'reenable', 'deprovision']).nullable(),
    /** The frozen reason of a Deprovision job. It stays null for another job. */
    deprovisionReason: deprovisionReasonSchema.nullable(),
    targetOrgUnitPaths: z.array(orgUnitPath).max(10000).nullable(),
    /** True when the person requested the job or manages it by scope or whole domain (S3 design
     * 3.10 item 3). The job state does not matter; the client keeps its state rules in `cancelState`. */
    canCancel: z.boolean(),
    /** The file of an export job (design sections 1 and 5). It stays null for another job. A Sheet
     * file carries a null size and expiry, because it never expires (Drive slice design section 1). */
    exportFile: z
      .strictObject({
        name: z.string().min(1).max(255),
        /** The file format. A built CSV answer fills it (Drive slice design section 1). */
        format: jobExportFileFormatSchema.default('csv'),
        sizeBytes: count.nullable(),
        rows: count,
        columns: count,
        expiresAt: timestamp.nullable(),
        /** The link of a Sheet, built from the stored spreadsheet ID. A CSV file carries none. */
        sheetUrl: z.url().max(2048).nullable().default(null),
        /** Whether the file rule gives this person the file of this run (user export design section 10).
         * Google Drive decides who opens a Sheet, so this answer hides no Sheet link. */
        canDownload: z.boolean(),
      })
      .nullable(),
    /** The source of a validation job (design sections 1 and 6). It stays null for another job. */
    importSource: z
      .strictObject({
        name: z.string().min(1).max(255),
        /** The source type. A built answer fills the uploaded file (Drive slice design section 1). */
        sourceType: jobImportSourceTypeSchema.default('csv'),
        sizeBytes: count,
        rowsRead: count,
        candidateRows: count,
        /** The chosen tab of a Sheet. A CSV file carries none. */
        tabTitle: z.string().min(1).max(255).nullable().default(null),
        /** The refusal text of a failed header check, for states 23 and 26. The header refusal of
         * `matchDeviceEditHeaders` repeats a whole header label, so the bound follows that
         * producer (`DEVICE_EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH`). A lost Drive source also
         * stores its sentence here, for state 13. */
        refusalText: z
          .string()
          .min(1)
          .max(DEVICE_EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH)
          .nullable(),
      })
      .nullable(),
    /** The plan of a validation job (design section 1). It stays null for another job. */
    plan: jobImportPlanSchema.nullable(),
    /** The validation job that created this write job (design section 8). */
    importDisplayId: jobDisplayIdSchema.nullable(),
    /** The one import job of an executed plan (design section 8, IMP-2 addendum E9). */
    planJobs: z.array(jobSummarySchema).max(1).nullable(),
    /** The changes of an executed plan by outcome (design section 8). */
    executionCounts: jobExecutionCountsSchema.nullable(),
    correlationId: z.uuid(),
    latestActivity: jobLatestActivitySchema,
  })
  .refine(
    (detail) =>
      (detail.action === 'deprovision-devices') ===
      (detail.deprovisionReason !== null),
    {
      message:
        'A Deprovision job carries its reason, and another job carries none.',
    },
  )
  .refine((detail) => detail.exportFile === null || isExport(detail.action), {
    message: 'Only an export job carries a file.',
  })
  .refine(
    (detail) =>
      (detail.importSource === null && detail.plan === null) ||
      isValidation(detail.action),
    { message: 'Only a validation job carries a source and a plan.' },
  )
  .refine(
    (detail) =>
      (detail.planJobs === null && detail.executionCounts === null) ||
      isValidation(detail.action),
    { message: 'Only a validation job carries the jobs and counts of a plan.' },
  )
  .refine(
    (detail) =>
      detail.importDisplayId === null ||
      !(isExport(detail.action) || isValidation(detail.action)),
    {
      message:
        'An export or a validation job links no other job, because a plan links its own jobs.',
    },
  );
export type JobDetail = z.infer<typeof jobDetailSchema>;

/** The activity summary of section 2.5. Each section caps its rows. */
export const jobActivitySchema = z.strictObject({
  running: z.strictObject({
    count,
    jobs: z.array(jobSummarySchema).max(50),
  }),
  waiting: z.strictObject({
    count,
    jobs: z.array(jobSummarySchema).max(50),
  }),
  recent: z.strictObject({
    count,
    jobs: z.array(jobSummarySchema).max(10),
    /** The finished time of the oldest counted job plus 24 hours. */
    nextExpiryAt: timestamp.nullable(),
  }),
  attention: z.boolean(),
  seenAt: timestamp.nullable(),
  observedAt: timestamp,
});
export type JobActivity = z.infer<typeof jobActivitySchema>;

/** The job channel of section 3.1. Job events never travel on the entity channel. */
export const jobEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('job-changed'),
    jobId: z.uuid(),
    displayId: jobDisplayIdSchema,
    revision,
    /** The principal ID of the requester. */
    requestedBy: z.uuid(),
  }),
]);
export type JobEvent = z.infer<typeof jobEventSchema>;

export const jobEventsChannel = (customerId: string) =>
  `cc:job-events:${customerId}`;

/** The list answer of section 2.5. `nextCursor` pages the keyset sort. */
export const jobListSchema = z.strictObject({
  jobs: z.array(jobSummarySchema),
  matching: count,
  nextCursor: z.string().min(1).max(1024).nullable(),
  observedAt: timestamp,
});
export type JobList = z.infer<typeof jobListSchema>;

/** One page of operations of section 2.5. */
export const jobOperationsPageSchema = z.strictObject({
  operations: z.array(jobOperationSchema).max(1000),
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type JobOperationsPage = z.infer<typeof jobOperationsPageSchema>;

/** The two views of the value result table (UM notes composition 11): every row, or the failed
 * rows. */
export const JOB_ATTRIBUTE_ROW_VIEWS = ['all', 'failed'] as const;
export const jobAttributeRowViewSchema = z.enum(JOB_ATTRIBUTE_ROW_VIEWS);
export type JobAttributeRowView = z.infer<typeof jobAttributeRowViewSchema>;

/** One row of the value job results (card J4, UM state 10): the user, the attribute, its current
 * and new value, and the outcome of the user's one operation. */
export const jobAttributeRowSchema = z.strictObject({
  /** The operation number of the user, as the operations route and Reconcile name it. */
  operation: z.number().int().min(1),
  userId,
  /** The user name recorded at confirmation, or null when the job holds no recorded entry. */
  userName: z.string().max(4096).nullable(),
  primaryEmail: z.email().max(254),
  /** The C1 ID of the attribute (design C1). */
  attribute: userAttributeKeySchema,
  displayName,
  /** The value that the preview read, or null when the attribute holds none. */
  currentValue: userAttributeRowValueSchema.nullable(),
  /** The value that the confirm writes, or null for a removal. */
  newValue: userAttributeRowValueSchema.nullable(),
  outcome: jobOutcomeSchema,
  /** The drafted failure text, or the Google reason when no draft exists, or null. */
  failureText: z.string().min(1).max(1024).nullable(),
});
export type JobAttributeRow = z.infer<typeof jobAttributeRowSchema>;

/** One page of the value job results (card J4). Each page carries the server totals of both
 * views, so the client never counts the rows that it holds. */
export const jobAttributeRowsPageSchema = z.strictObject({
  rows: z.array(jobAttributeRowSchema).max(1000),
  totals: z.strictObject({ all: count, failed: count }),
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type JobAttributeRowsPage = z.infer<typeof jobAttributeRowsPageSchema>;

/** The two views of the account result table (S4 design section 2): every row, or the failed
 * rows. */
export const JOB_ACCOUNT_ROW_VIEWS = ['all', 'failed'] as const;
export const jobAccountRowViewSchema = z.enum(JOB_ACCOUNT_ROW_VIEWS);
export type JobAccountRowView = z.infer<typeof jobAccountRowViewSchema>;

/** The six outcomes of one account operation. Unknown stays apart from Failed (S4 design
 * section 10). */
export const JOB_ACCOUNT_OUTCOMES = [
  'pending',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'cancelled',
] as const;
export const jobAccountOutcomeSchema = z.enum(JOB_ACCOUNT_OUTCOMES);
export type JobAccountOutcome = z.infer<typeof jobAccountOutcomeSchema>;

/** One row of the account job results (S4 design section 2): the user, the current and the new
 * value, and the outcome. An action without a value holds null on both sides. */
export const jobAccountRowSchema = z.strictObject({
  /** The operation number of the user. */
  operation: z.number().int().min(1),
  userId,
  /** The user name recorded at confirmation, or null when the job holds no recorded entry. */
  userName: z.string().max(4096).nullable(),
  primaryEmail: z.email().max(254),
  /** The value that the preview read. */
  currentValue: userAccountValueSchema,
  /** The value that the job writes. */
  newValue: userAccountValueSchema,
  outcome: jobAccountOutcomeSchema,
  /** The drafted failure text, or the Google reason when no draft exists, or null. */
  failureText: z.string().min(1).max(1024).nullable(),
});
export type JobAccountRow = z.infer<typeof jobAccountRowSchema>;

/** One page of the account job results. The six outcomes add up to `all`. */
export const jobAccountRowsPageSchema = z.strictObject({
  rows: z.array(jobAccountRowSchema).max(1000),
  totals: z
    .strictObject({
      all: count,
      succeeded: count,
      failed: count,
      unknown: count,
      skipped: count,
      cancelled: count,
      pending: count,
    })
    .refine(
      (totals) =>
        totals.all ===
        totals.succeeded +
          totals.failed +
          totals.unknown +
          totals.skipped +
          totals.cancelled +
          totals.pending,
      { message: 'The six outcomes add up to all.' },
    ),
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type JobAccountRowsPage = z.infer<typeof jobAccountRowsPageSchema>;

/** The requesters answer of section 2.5. */
export const jobRequestersSchema = z.strictObject({
  requesters: z.array(jobPersonSchema).max(20),
});
export type JobRequesters = z.infer<typeof jobRequestersSchema>;

/** The answer of `POST /api/jobs/activity/seen`. */
export const jobSeenSchema = z.strictObject({ seenAt: timestamp });
export type JobSeen = z.infer<typeof jobSeenSchema>;
