import * as z from 'zod';
import { securityEventSchema } from './application-contracts';
import { entityTypeSchema } from './entity-types';
import { jobDisplayIdSchema } from './job-identifiers';
import {
  jobActionSchema,
  jobExecutionTriggerSchema,
  jobOutcomeSchema,
  jobScheduleRefSchema,
  jobScopeSchema,
  jobStatusSchema,
} from './jobs';

/**
 * The Audit records read contracts (audit technical design section 7 and section 11 card 10).
 *
 * The SQL read `cc.read_audit_records` answers the rows and the SQL cursor shape. The API
 * encodes the cursor to the opaque `nextCursor` string of the page answer (card 11).
 *
 * Names follow the Audit list UI card: the owner and the actor carry `principalId` and
 * `displayName`, and the counts carry the names of the job progress.
 */

const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const displayName = z.string().min(1).max(200);

/** The `source` filter values of the Audit records read. Absent means `all`. */
export const AUDIT_RECORD_SOURCES = ['all', 'jobs', 'actions'] as const;
export const auditRecordSourceSchema = z.enum(AUDIT_RECORD_SOURCES);
export type AuditRecordSource = z.infer<typeof auditRecordSourceSchema>;

/** The `entityType` filter values. `userCategory` names a category job row. */
export const AUDIT_RECORD_ENTITY_TYPES = [
  'device',
  'user',
  'userCategory',
] as const;
export const auditRecordEntityTypeSchema = z.enum(AUDIT_RECORD_ENTITY_TYPES);
export type AuditRecordEntityType = z.infer<typeof auditRecordEntityTypeSchema>;

/** The filter input of the Audit records read (design section 7). `entityId` works alone. */
export const auditRecordFilterSchema = z.strictObject({
  source: auditRecordSourceSchema.optional(),
  entityType: auditRecordEntityTypeSchema.optional(),
  entityId: z.string().min(1).max(200).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
  owner: z.array(z.uuid()).min(1).max(100).optional(),
  actionType: z.array(securityEventSchema).min(1).max(100).optional(),
});
export type AuditRecordFilter = z.infer<typeof auditRecordFilterSchema>;

/** One person on an Audit row: a job owner or an action actor. Null reads as the system. */
export const auditRecordPersonSchema = z.strictObject({
  principalId: z.uuid(),
  displayName,
});
export type AuditRecordPerson = z.infer<typeof auditRecordPersonSchema>;

/**
 * The outcome of one entity index row (migration 090): the outcomes of the job page without
 * `pending`, because a pending item holds no index row.
 */
export const auditEntityOutcomeSchema = jobOutcomeSchema.exclude(['pending']);
export type AuditEntityOutcome = z.infer<typeof auditEntityOutcomeSchema>;

/** One job row of the Audit records list: one execution of a job. */
export const auditRecordJobRowSchema = z.strictObject({
  kind: z.literal('job'),
  /** The execution ID. */
  id: z.uuid(),
  at: timestamp,
  jobId: z.uuid(),
  displayId: jobDisplayIdSchema,
  /** The job type, or null when the stored type is null. */
  type: z.string().min(1).max(64).nullable(),
  number: z.number().int().min(1),
  action: jobActionSchema,
  entityType: entityTypeSchema,
  scope: jobScopeSchema,
  trigger: jobExecutionTriggerSchema,
  owner: auditRecordPersonSchema.nullable(),
  schedule: jobScheduleRefSchema.nullable(),
  status: jobStatusSchema,
  succeeded: count,
  /** The failed items alone. An item of the next four counts is not a failed item. */
  failed: count,
  unknown: count,
  expired: count,
  skipped: count,
  cancelled: count,
  /** Present only under an `entityId` filter: the outcome of the matching index row. */
  entityOutcome: auditEntityOutcomeSchema.optional(),
});
export type AuditRecordJobRow = z.infer<typeof auditRecordJobRowSchema>;

/** One platform action row of the Audit records list: one security event. */
export const auditRecordActionRowSchema = z.strictObject({
  kind: z.literal('action'),
  id: z.uuid(),
  at: timestamp,
  event: securityEventSchema,
  actor: auditRecordPersonSchema.nullable(),
  targetId: z.uuid().nullable(),
  targetLabel: displayName.nullable(),
  detail: z.string().max(100).nullable(),
  correlationId: z.uuid(),
});
export type AuditRecordActionRow = z.infer<typeof auditRecordActionRowSchema>;

export const auditRecordRowSchema = z.discriminatedUnion('kind', [
  auditRecordJobRowSchema,
  auditRecordActionRowSchema,
]);
export type AuditRecordRow = z.infer<typeof auditRecordRowSchema>;

/** One page of the Audit records answer. Card 11 encodes and decodes `nextCursor`. */
export const auditRecordPageSchema = z.strictObject({
  rows: z.array(auditRecordRowSchema).max(100),
  matching: count,
  nextCursor: z.string().min(1).max(1024).nullable(),
  observedAt: timestamp,
});
export type AuditRecordPage = z.infer<typeof auditRecordPageSchema>;
