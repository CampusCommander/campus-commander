import * as z from 'zod';
import { auditEntityOutcomeSchema } from './audit-records';
import { jobDisplayIdSchema } from './job-identifiers';

/**
 * The change-details report contracts (audit technical design section 8 and section 11
 * card 13).
 *
 * The API freezes the index rows of one entity in the report jobConfig `data`, keyed by row
 * ordinal. The worker `readEntityChanges` reads each frozen row and the job files of the job
 * that produced it, and `aggregateDataset` writes the report file. The report row carries the
 * before values from the jobConfig baseline at job creation and the after values from the
 * canonical result entry.
 */

const timestamp = z.iso.datetime({ offset: true });

/** The seven write job types whose executions reach a change report. */
export const AUDIT_REPORT_TYPES = [
  'deviceUpdate',
  'deviceStatus',
  'deviceCommand',
  'deviceImportApply',
  'userAttributeUpdate',
  'userAccountAction',
  'userPasswordReset',
  'userImportApply',
] as const;
export const auditReportTypeSchema = z.enum(AUDIT_REPORT_TYPES);
export type AuditReportType = z.infer<typeof auditReportTypeSchema>;

/** The largest index history of one entity (migration 075, `cc.read_entity_history`). */
export const AUDIT_REPORT_HISTORY_LIMIT = 100_000;

/**
 * The two report job types and the `data` key of the report jobConfig. The array at that key
 * holds one item per frozen index row, in row order.
 */
export const AUDIT_REPORT_DATA_KEYS = {
  deviceChangeReport: 'devices',
  userChangeReport: 'users',
} as const;
export type AuditReportJobType = keyof typeof AUDIT_REPORT_DATA_KEYS;
export type AuditReportDataKey =
  (typeof AUDIT_REPORT_DATA_KEYS)[AuditReportJobType];

/** The label that marks before values as the baseline at job creation. */
export const AUDIT_REPORT_BEFORE_LABEL = 'Baseline at job creation';

/**
 * One value of the before or after maps. A `value` state holds a JSON value, and `null` is an
 * actual empty value. `unavailable` means that no file holds the value. `notApplicable` means
 * that the job type has no before value.
 */
export const auditReportJsonSchema = z.json();
export type AuditReportJson = z.infer<typeof auditReportJsonSchema>;
export const auditReportValueSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('value'), value: auditReportJsonSchema }),
  z.strictObject({ state: z.literal('unavailable') }),
  z.strictObject({ state: z.literal('notApplicable') }),
]);
export type AuditReportValue = z.infer<typeof auditReportValueSchema>;

const fieldValues = z.record(z.string().min(1), auditReportValueSchema);

/** The before values of one report row, labelled as the baseline at job creation. */
export const auditReportBeforeSchema = z.strictObject({
  label: z.literal(AUDIT_REPORT_BEFORE_LABEL),
  values: fieldValues,
});
export type AuditReportBefore = z.infer<typeof auditReportBeforeSchema>;

/** One frozen index row of a report jobConfig item (card 12). */
export const auditReportItemSchema = z.strictObject({
  jobId: z.uuid(),
  executionId: z.uuid(),
  displayId: jobDisplayIdSchema,
  type: auditReportTypeSchema,
  itemKey: z.string().min(1).max(200),
  batch: z.number().int().min(0).nullable(),
  outcome: auditEntityOutcomeSchema,
  recordedAt: timestamp,
  begunAt: timestamp,
  actorId: z.uuid().nullable(),
});
export type AuditReportItem = z.infer<typeof auditReportItemSchema>;

const rowOrdinal = z.string().regex(/^(?:0|[1-9][0-9]{0,8})$/);

/** One report jobConfig item: the frozen index row keyed by its row ordinal from zero. */
export const auditReportJobItemSchema = z
  .record(rowOrdinal, auditReportItemSchema)
  .refine((item) => Object.keys(item).length === 1, {
    message: 'A report jobConfig item names one row ordinal.',
  });
export type AuditReportJobItem = z.infer<typeof auditReportJobItemSchema>;

/** The report jobConfig `data` items: one item per frozen index row, at most the history cap. */
export const auditReportJobItemsSchema = z
  .array(auditReportJobItemSchema)
  .max(AUDIT_REPORT_HISTORY_LIMIT)
  .refine(
    (items) => items.every((item, index) => Object.hasOwn(item, String(index))),
    { message: 'The report jobConfig items run from ordinal zero in order.' },
  );
export type AuditReportJobItems = z.infer<typeof auditReportJobItemsSchema>;

/** One report row: one job execution of the entity with its before and after values. */
export const auditReportRowSchema = z.strictObject({
  displayId: jobDisplayIdSchema,
  type: auditReportTypeSchema,
  actorId: z.uuid().nullable(),
  time: timestamp,
  outcome: auditEntityOutcomeSchema,
  before: auditReportBeforeSchema,
  after: fieldValues,
});
export type AuditReportRow = z.infer<typeof auditReportRowSchema>;

/** The report file `{jobId}/{executionId}/report.json`: one row per report item. */
export const auditReportFileSchema = z.strictObject({
  rows: z.array(auditReportRowSchema).max(AUDIT_REPORT_HISTORY_LIMIT),
});
export type AuditReportFile = z.infer<typeof auditReportFileSchema>;

/** The display ID form of a change report job (prefix RPT, migration 075). */
export const auditReportDisplayIdPattern = /^RPT-\d{3,}$/;
export const auditReportDisplayIdSchema = z
  .string()
  .regex(auditReportDisplayIdPattern);

/** The body of `POST /api/audit/reports`: one device or one user to report. */
export const auditReportStartRequestSchema = z.strictObject({
  entityType: z.enum(['device', 'user']),
  entityId: z.string().min(1).max(200),
});
export type AuditReportStartRequest = z.infer<
  typeof auditReportStartRequestSchema
>;

/** The receipt of `POST /api/audit/reports`: the started change report job. */
export const auditReportReceiptSchema = z.strictObject({
  jobId: z.uuid(),
  displayId: auditReportDisplayIdSchema,
});
export type AuditReportReceipt = z.infer<typeof auditReportReceiptSchema>;
