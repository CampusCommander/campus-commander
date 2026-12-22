import * as z from 'zod';
import { googleFailureSchema } from './google-connection';

const orgUnitId = z.string().min(1).max(128);
/** The path rule of `ac/devices.ts:10`: a leading slash, 1 to 4,096 UTF-16 units. */
const orgUnitPath = z.string().min(1).max(4096).startsWith('/');

/** One organization unit of the Google tree, in Google's casing. */
export const deviceOrgUnitTreeEntrySchema = z.strictObject({
  orgUnitId,
  name: z.string().min(1).max(256),
  orgUnitPath,
  /** The root unit has no parent, so its entry carries null. */
  parentOrgUnitId: orgUnitId.nullable(),
});
export type DeviceOrgUnitTreeEntry = z.infer<
  typeof deviceOrgUnitTreeEntrySchema
>;

/**
 * One entry of the OU picker answer (S2 design 3.4 item 1): the tree entry and whether the
 * person holds Device Write over the unit. Only `deviceOrgUnitTreeSchema` uses it; the Google
 * tree schema stays `deviceOrgUnitTreeEntrySchema` for the directory sync job.
 */
export const deviceOrgUnitTreePickerEntrySchema =
  deviceOrgUnitTreeEntrySchema.extend({
    writable: z.boolean(),
  });
export type DeviceOrgUnitTreePickerEntry = z.infer<
  typeof deviceOrgUnitTreePickerEntrySchema
>;

/**
 * The three answers of the tree read (section 6). A read always ran, so the
 * write-access state `unchecked` never occurs here.
 */
export const deviceOrgUnitTreeStateSchema = z.enum([
  'granted',
  'denied',
  'unavailable',
]);
export type DeviceOrgUnitTreeState = z.infer<
  typeof deviceOrgUnitTreeStateSchema
>;

const deviceOrgUnitTreeShape = z.strictObject({
  state: deviceOrgUnitTreeStateSchema,
  /** The one scope that the read mints. */
  scope: z.string().min(1).max(512),
  failure: googleFailureSchema.nullable(),
  /** The whole tree while granted. Null in the other states. */
  orgUnits: z
    .array(deviceOrgUnitTreePickerEntrySchema)
    .min(1)
    .max(10000)
    .nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  /** True only in a granted answer whose tree is older than the freshness window. */
  stale: z.boolean(),
  /** The `orgUnitSync` job that the read started or joined; non-null only while stale. */
  refreshJobId: z.uuid().nullable(),
});

/** The answer of `GET /api/devices/updates/org-units`. */
export const deviceOrgUnitTreeSchema = deviceOrgUnitTreeShape
  .refine(
    (answer) => (answer.state === 'granted') === (answer.orgUnits !== null),
    { message: 'Only a granted answer carries the tree.' },
  )
  .refine(
    (answer) => (answer.state === 'granted') === (answer.failure === null),
    { message: 'Only a granted answer carries no failure.' },
  )
  .refine((answer) => !answer.stale || answer.state === 'granted', {
    message: 'Only a granted answer marks the tree stale.',
  })
  .refine((answer) => answer.refreshJobId === null || answer.stale, {
    message: 'Only a stale answer names a refresh job.',
  });
export type DeviceOrgUnitTree = z.infer<typeof deviceOrgUnitTreeSchema>;
