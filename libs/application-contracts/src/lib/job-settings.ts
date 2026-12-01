import { z } from 'zod';
import { googleCustomerIdSchema } from './google-connection';

/**
 * The five job batch settings of addendum section 2.4, each an integer within its bound.
 * A null `batchConcurrency` means "use the installer value" (owner answer JS3).
 */
export const jobSettingsSchema = z.strictObject({
  batchConcurrency: z.number().int().min(1).max(64).nullable(),
  jobBatchSize: z.number().int().min(1).max(1000),
  googleBatchLimit: z.number().int().min(1).max(250),
  quotaTimeLimitSeconds: z.number().int().min(60).max(3600),
  quotaMaxWaitSeconds: z.number().int().min(1).max(300),
});
/** The settings that apply to a batch. A null saved value is replaced by the installer value. */
export const effectiveJobSettingsSchema = jobSettingsSchema.extend({
  batchConcurrency: z.number().int().min(1).max(64),
});
export const jobSettingsWriteSchema = z.strictObject({
  requestId: z.uuid(),
  customerId: googleCustomerIdSchema,
  expectedRevision: z.number().int().min(0).max(2147483646),
  settings: jobSettingsSchema,
});
export const jobSettingsReceiptSchema = z.strictObject({
  requestId: z.uuid(),
  customerId: googleCustomerIdSchema,
  revision: z.number().int().positive(),
  settings: jobSettingsSchema,
  savedAt: z.iso.datetime({ offset: true }),
});
/** The actor and the time of the newest revision. */
export const jobSettingsLastChangeSchema = z.strictObject({
  actorId: z.uuid(),
  actorDisplayName: z.string().min(1).max(256),
  savedAt: z.iso.datetime({ offset: true }),
});
export const jobSettingsStateSchema = z.strictObject({
  customerId: googleCustomerIdSchema,
  revision: z.number().int().nonnegative(),
  lastRequestId: z.uuid().nullable(),
  settings: jobSettingsSchema.nullable(),
  effective: effectiveJobSettingsSchema,
  installerBatchConcurrency: z.number().int().min(1).max(64),
  lastChange: jobSettingsLastChangeSchema.nullable(),
});
export type JobSettingsState = z.infer<typeof jobSettingsStateSchema>;
export type JobSettings = z.infer<typeof jobSettingsSchema>;
export type JobSettingsReceipt = z.infer<typeof jobSettingsReceiptSchema>;
