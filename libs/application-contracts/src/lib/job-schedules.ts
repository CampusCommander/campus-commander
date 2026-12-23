import { z } from 'zod';
import { entityTypeSchema } from './entity-types';
import { googleCustomerIdSchema } from './google-connection';
import { jobActionSchema, jobPersonSchema, jobStatusSchema } from './jobs';
import { jobDisplayIdSchema, scheduleDisplayIdSchema } from './job-identifiers';

/**
 * The schedule contracts of design section 14 slice 11a (design 4.4, 12 Q1 to Q5, and the
 * eng-lead ruling of 2026-12-13). The body holds one rule kind and its fields; the shared rule
 * module `job-schedule-rule.ts` rejects a field of another kind, an unknown zone, and a date that
 * a calendar does not hold.
 *
 * The body carries no anchor: `weekAnchor` stores `startDate` (Ruling 1).
 */
export const jobScheduleFrequencySchema = z.enum([
  'daily',
  'weekly',
  'monthly-day',
  'monthly-weekday',
]);
export const jobScheduleWeekdaySchema = z.number().int().min(1).max(7);
export const jobScheduleTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time of day from 00:00 to 23:59.');
export const jobScheduleDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date in the form YYYY-MM-DD.');
export const jobScheduleMonthEdgeSchema = z.enum(['first', 'last']);
export const jobSchedulePositionSchema = z.enum([
  '1',
  '2',
  '3',
  '4',
  '5',
  'last',
]);

export const jobScheduleBodySchema = z.strictObject({
  frequency: jobScheduleFrequencySchema,
  runTime: jobScheduleTimeSchema,
  /** The schedule zone. The effective customer zone fills an absent value (owner answer). */
  timeZone: z.string().min(1).max(64).optional(),
  startDate: jobScheduleDateSchema,
  endDate: jobScheduleDateSchema.optional(),
  weekdays: z.array(jobScheduleWeekdaySchema).min(1).max(7).optional(),
  weekInterval: z.number().int().min(1).optional(),
  monthEdge: jobScheduleMonthEdgeSchema.optional(),
  monthWeekday: jobScheduleWeekdaySchema.optional(),
  monthWeekdayPosition: jobSchedulePositionSchema.optional(),
});

/** One skip row that part b records when a due run meets a running execution (Ruling 6). */
export const jobScheduleSkipSchema = z.strictObject({
  dueAt: z.iso.datetime({ offset: true }),
  reason: z.literal('overlap'),
});

/** The built-in customer time zone until a platform administrator saves another zone (Ruling 13). */
export const DEFAULT_CUSTOMER_TIME_ZONE = 'America/New_York';

/** The schedule row that the 11a SQL answer shapes, without the fields of slice 11c. */
export const jobScheduleRowSchema = z.strictObject({
  scheduleId: z.uuid(),
  frequency: jobScheduleFrequencySchema,
  weekdays: z.array(jobScheduleWeekdaySchema).nullable(),
  weekInterval: z.number().int().positive().nullable(),
  monthEdge: jobScheduleMonthEdgeSchema.nullable(),
  monthWeekday: jobScheduleWeekdaySchema.nullable(),
  monthWeekdayPosition: jobSchedulePositionSchema.nullable(),
  runTime: jobScheduleTimeSchema,
  timeZone: z.string().min(1).max(64),
  startDate: jobScheduleDateSchema,
  endDate: jobScheduleDateSchema.nullable(),
  enabled: z.boolean(),
  pausedReason: z.literal('permission-changed').nullable(),
  lastSkip: jobScheduleSkipSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  changedAt: z.iso.datetime({ offset: true }),
});
export type JobScheduleRow = z.infer<typeof jobScheduleRowSchema>;

/** The state of one schedule at one observation: active, paused, or ended (Ruling 5). */
export const jobScheduleStatusSchema = z.enum(['active', 'paused', 'ended']);
export type JobScheduleStatus = z.infer<typeof jobScheduleStatusSchema>;

/** The job of one schedule, with the action and target count that the Jobs summary answers. */
export const jobScheduleJobSchema = z.strictObject({
  displayId: jobDisplayIdSchema,
  action: jobActionSchema,
  entityType: entityTypeSchema,
  targetCount: z.number().int().min(0).nullable(),
});
export type JobScheduleJob = z.infer<typeof jobScheduleJobSchema>;

/** The newest execution of the scheduled job (Ruling 1). */
export const jobScheduleLastRunSchema = z.strictObject({
  number: z.number().int().min(1),
  status: jobStatusSchema,
  createdAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type JobScheduleLastRun = z.infer<typeof jobScheduleLastRunSchema>;

/** One schedule answer: the 11a fields plus the fields of slice 11c (Ruling 1). One schema serves
 * the 11a read, every 11a write answer, the list rows, and the read by schedule ID. */
export const jobScheduleSchema = jobScheduleRowSchema.extend({
  nextRunAt: z.iso.datetime({ offset: true }).nullable(),
  displayId: scheduleDisplayIdSchema,
  system: z.boolean(),
  status: jobScheduleStatusSchema,
  job: jobScheduleJobSchema,
  createdBy: jobPersonSchema,
  changedBy: jobPersonSchema.nullable(),
  pausedBy: jobPersonSchema.nullable(),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  lastRun: jobScheduleLastRunSchema.nullable(),
  /** True when the person created the schedule or manages the job by scope or whole domain
   * (S3 design 3.7 item 8 and 3.10 item 3). */
  canManage: z.boolean(),
});
export const jobScheduleResponseSchema = z.strictObject({
  schedule: jobScheduleSchema.nullable(),
});

/** The list query of Ruling 6. `status` and `createdBy` take the comma list or repeated query form
 * of the Jobs list; `system` takes `true` or `false`. */
const manyQuery = <Schema extends z.ZodTypeAny>(schema: Schema, max = 100) =>
  z
    .preprocess(
      (value) =>
        value === undefined
          ? undefined
          : Array.isArray(value)
            ? value
            : String(value).split(','),
      z.array(schema).max(max),
    )
    .optional();
export const jobScheduleListQuerySchema = z.strictObject({
  status: manyQuery(jobScheduleStatusSchema),
  createdBy: manyQuery(z.uuid()),
  system: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type JobScheduleListQuery = z.infer<typeof jobScheduleListQuerySchema>;

/** The list answer of Ruling 6, in the server order. `matching` counts the rows after the `status`
 * filter. */
export const jobScheduleListSchema = z.strictObject({
  schedules: z.array(jobScheduleSchema),
  matching: z.number().int().min(0),
  nextCursor: z.string().min(1).max(1024).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
});
export type JobScheduleList = z.infer<typeof jobScheduleListSchema>;

/**
 * The customer time zone setting of design 12 Q5 and the eng-lead ruling of 2026-12-13. The
 * setting has its own route and revision chain, because `customerSettingsSchema` is strict and a
 * new key there breaks the client parse.
 */
export const customerTimeZoneSchema = z.string().min(1).max(64);
export const customerTimeZoneStateSchema = z.strictObject({
  customerId: googleCustomerIdSchema,
  timeZone: customerTimeZoneSchema,
  /** True while the install holds no saved row and answers `America/New_York`. */
  isDefault: z.boolean(),
  revision: z.number().int().nonnegative(),
  lastRequestId: z.uuid().nullable(),
  savedAt: z.iso.datetime({ offset: true }).nullable(),
});
export const customerTimeZoneResponseSchema = z.strictObject({
  timeZone: customerTimeZoneStateSchema.nullable(),
});
export const customerTimeZoneWriteSchema = z.strictObject({
  requestId: z.uuid(),
  customerId: googleCustomerIdSchema,
  expectedRevision: z.number().int().min(0).max(2147483646),
  timeZone: customerTimeZoneSchema,
});
export const customerTimeZoneReceiptSchema = z.strictObject({
  requestId: z.uuid(),
  customerId: googleCustomerIdSchema,
  revision: z.number().int().positive(),
  timeZone: customerTimeZoneSchema,
  savedAt: z.iso.datetime({ offset: true }),
});

export type JobScheduleFrequency = z.infer<typeof jobScheduleFrequencySchema>;
export type JobScheduleBody = z.infer<typeof jobScheduleBodySchema>;
export type JobScheduleSkip = z.infer<typeof jobScheduleSkipSchema>;
export type JobSchedule = z.infer<typeof jobScheduleSchema>;
export type CustomerTimeZoneState = z.infer<typeof customerTimeZoneStateSchema>;
export type CustomerTimeZoneReceipt = z.infer<
  typeof customerTimeZoneReceiptSchema
>;
