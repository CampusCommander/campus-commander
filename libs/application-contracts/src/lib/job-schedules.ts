import { z } from 'zod';
import { googleCustomerIdSchema } from './google-connection';

/**
 * The schedule contracts of design section 14 slice 11a (design 4.4, 12 Q1 to Q5, and the
 * eng-lead ruling of 2026-12-13). The body holds one rule kind and its fields; the rule module
 * `api/src/app/jobs/job-schedule-rule.ts` rejects a field of another kind, an unknown zone, and a
 * date that a calendar does not hold.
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

/** The row that the read and each write answer, with the next run that the API computes. */
export const jobScheduleSchema = z.strictObject({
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
  nextRunAt: z.iso.datetime({ offset: true }).nullable(),
});
export const jobScheduleResponseSchema = z.strictObject({
  schedule: jobScheduleSchema.nullable(),
});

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
