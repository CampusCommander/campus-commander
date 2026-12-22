import * as z from 'zod';
import {
  DEVICE_BY_IDS_LIMIT,
  DEVICE_UPDATE_FIELD_LIMITS,
  deviceSelectionKeySchema,
  deviceUpdateChangesSchema,
  deviceUpdateEditSchema,
  deviceUpdateFieldSchema,
} from './devices';
import { googleFailureSchema } from './google-connection';
import { jobDisplayIdSchema, previewDisplayIdSchema } from './jobs';
import { jobScheduleBodySchema, jobScheduleSchema } from './job-schedules';

const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const deviceId = z.string().min(1).max(128);
const serialNumber = z.string().max(256);
const selectionKeyShape = {
  gridId: deviceSelectionKeySchema.shape.gridId,
  tabId: deviceSelectionKeySchema.shape.tabId,
};

/** The annotated-location limit that the step 4 sheet counts against. */
export const DEVICE_UPDATE_VALUE_MAX =
  DEVICE_UPDATE_FIELD_LIMITS.annotatedLocation;
/** The value bounds of section 2.3. The count is code points, not UTF-16 units. */
export const deviceUpdateValueSchema = z
  .string()
  .refine(
    (value) => {
      const length = [...value].length;
      return length >= 1 && length <= DEVICE_UPDATE_VALUE_MAX;
    },
    { message: 'Annotated location holds 1 to 200 characters.' },
  )
  .refine((value) => value.trim().length > 0, {
    message: 'Annotated location needs a visible character.',
  });
export type DeviceUpdateValue = z.infer<typeof deviceUpdateValueSchema>;

const manifestDigest = z.string().regex(/^[a-f0-9]{64}$/);

/** The preview request of section 2.3. It carries one to four changes, each field once. */
export const deviceUpdatePreviewRequestSchema = z.strictObject({
  ...selectionKeyShape,
  changes: deviceUpdateChangesSchema,
});
export type DeviceUpdatePreviewRequest = z.infer<
  typeof deviceUpdatePreviewRequestSchema
>;

/** The edits of one save: 1 to 2,500 edits on at most 500 devices (addendum section 1). */
export const DEVICE_UPDATE_EDITS_LIMIT = 2500;
export const deviceUpdateEditsSchema = z
  .array(deviceUpdateEditSchema)
  .min(1)
  .max(DEVICE_UPDATE_EDITS_LIMIT)
  .refine(
    (edits) =>
      new Set(edits.map((edit) => edit.deviceId)).size <= DEVICE_BY_IDS_LIMIT,
    { message: `An edit list holds at most ${DEVICE_BY_IDS_LIMIT} devices.` },
  )
  .refine(
    (edits) =>
      new Set(edits.map((edit) => `${edit.deviceId}\u0000${edit.field}`))
        .size === edits.length,
    { message: 'A device and field occur once.' },
  );
export type DeviceUpdateEdits = z.infer<typeof deviceUpdateEditsSchema>;

/**
 * The edit-list preview request of section 1. Each edit carries its own baseline, so one request
 * serves the grid, the single-device sheet, and a later CSV import.
 */
export const deviceUpdateEditPreviewRequestSchema = z.strictObject({
  edits: deviceUpdateEditsSchema,
});
export type DeviceUpdateEditPreviewRequest = z.infer<
  typeof deviceUpdateEditPreviewRequestSchema
>;

/** The preview summary of section 2.3. Its counts cover the frozen targets. */
export const deviceUpdatePreviewSchema = z
  .strictObject({
    previewId: z.uuid(),
    displayId: previewDisplayIdSchema,
    /**
     * The frozen changes, in contract order. A selection preview carries one to four. An edit
     * list answers null, because each of its rows carries its own request.
     */
    changes: deviceUpdateChangesSchema.nullable(),
    /** The number of eligible device-field rows. */
    fieldChanges: count,
    selected: count,
    eligible: count,
    unchanged: count,
    excluded: count,
    /** The devices whose current value differs from their baseline and their request. */
    conflicts: count,
    oldestObservedAt: timestamp.nullable(),
    stale: z.boolean(),
    preparedAt: timestamp,
    expiresAt: timestamp,
    manifestDigest,
    /** The refresh job this preview started for its stale targets, when one started. */
    refreshJobId: z.uuid().nullable(),
  })
  .refine(
    (preview) =>
      preview.selected ===
      preview.eligible +
        preview.unchanged +
        preview.excluded +
        preview.conflicts,
    {
      message:
        'Selected equals the sum of eligible, unchanged, excluded, and conflicts.',
    },
  );
export type DeviceUpdatePreview = z.infer<typeof deviceUpdatePreviewSchema>;

/** One frozen preview target (section 2.3). A removed device stays as an exclusion. */
export const deviceUpdateTargetSchema = z.strictObject({
  deviceId,
  serialNumber,
  field: deviceUpdateFieldSchema,
  observedValue: z.string().max(4096).nullable(),
  /** The value that the row held when the preview froze it. */
  baselineValue: z.string().max(4096).nullable(),
  approvedValue: z.string().max(4096).nullable(),
  /** The serial number of another device that holds the requested Asset tag. */
  duplicateSerialNumber: serialNumber.nullable(),
  /** True when every holder of the requested Asset tag lies outside the read scope. */
  duplicateOutsideAccess: z.boolean(),
  disposition: z.enum(['eligible', 'unchanged', 'excluded', 'conflict']),
  /** Present for an excluded target only: for example `removed`. */
  exclusionReason: z.string().min(1).max(64).nullable(),
});
export type DeviceUpdateTarget = z.infer<typeof deviceUpdateTargetSchema>;

/**
 * The 400 answer of a selection or edit preview whose Organization unit destination lies outside
 * the Device Write scope (S2 design 3.3 item 7). It carries the first refused destination that
 * the request sent and no other path.
 */
export const deviceUpdateDestinationRefusalSchema = z.strictObject({
  reason: z.literal('destination-outside-scope'),
  orgUnitPath: z.string().min(1).max(4096).startsWith('/'),
});
export type DeviceUpdateDestinationRefusal = z.infer<
  typeof deviceUpdateDestinationRefusalSchema
>;

/** One targets page. The route caps a page at 1,000 rows. */
export const deviceUpdateTargetsSchema = z
  .array(deviceUpdateTargetSchema)
  .max(1000);

/** The answer of `GET .../targets` (section 2.3). `nextCursor` pages the frozen targets. */
export const deviceUpdateTargetsPageSchema = z.strictObject({
  targets: deviceUpdateTargetsSchema,
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type DeviceUpdateTargetsPage = z.infer<
  typeof deviceUpdateTargetsPageSchema
>;

/** The confirmation body of section 2.4. */
export const deviceUpdateConfirmRequestSchema = z.strictObject({
  manifestDigest,
  acknowledged: z.literal(true),
  /** The schedule of a scheduled confirmation (slice 11c2). Absent means run now. */
  schedule: jobScheduleBodySchema.optional(),
});
export type DeviceUpdateConfirmRequest = z.infer<
  typeof deviceUpdateConfirmRequestSchema
>;

/** The confirmation receipt of section 2.4. The receipt page renders it. */
export const deviceUpdateJobReceiptSchema = z.strictObject({
  jobId: z.uuid(),
  displayId: jobDisplayIdSchema,
  status: z.literal('accepted'),
  deviceCount: count,
  updateCount: count,
  /** The schedule of the created job, present for a scheduled confirmation only. */
  schedule: jobScheduleSchema.optional(),
});
export type DeviceUpdateJobReceipt = z.infer<
  typeof deviceUpdateJobReceiptSchema
>;

/** The write-access states of section 4.2. */
export const deviceWriteAccessStateSchema = z.enum([
  'granted',
  'denied',
  'unavailable',
  'unchecked',
]);
export type DeviceWriteAccessState = z.infer<
  typeof deviceWriteAccessStateSchema
>;

/** The write-access projection of section 2.7. */
export const deviceWriteAccessSchema = z.strictObject({
  state: deviceWriteAccessStateSchema,
  /** The Google scope that the check mints. It reads null without a check. */
  scope: z.string().min(1).max(512).nullable(),
  failure: googleFailureSchema.nullable(),
  checkedAt: timestamp.nullable(),
});
export type DeviceWriteAccess = z.infer<typeof deviceWriteAccessSchema>;

export {
  DEVICE_WRITE_ACCESS_DENIED_MESSAGE,
  DEVICE_ORG_UNIT_TREE_DENIED_MESSAGE,
  deviceWriteAccessMessage,
  deviceOrgUnitTreeMessage,
} from './device-write-access-message';

/**
 * The documented answer of `POST /api/devices/updates/access/check` inside the
 * 30-second interval: status 429 with the route body `{reason:'busy'}`. The GET
 * route never answers this status. `applicationErrorSchema` names `busy` in the
 * wider application vocabulary.
 */
export const DEVICE_WRITE_ACCESS_BUSY_ANSWER = Object.freeze({
  status: 429,
  reason: 'busy',
} as const);
