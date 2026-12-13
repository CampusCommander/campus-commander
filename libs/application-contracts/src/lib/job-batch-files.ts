import * as z from 'zod';
import {
  DEPROVISION_REASONS,
  DEVICE_UPDATE_FIELD_ORDER,
  deprovisionReasonSchema,
  deviceUpdateChangeSchema,
  deviceUpdateFieldSchema,
} from './devices';
import { deviceStatusActionSchema } from './device-actions';

/**
 * The three file shapes of the fan-out addendum section 2.5. Every file is one JSON document in
 * the artifact store: the job manifest, the batch input file, and one batch result version. The
 * files carry the item payloads and the per-item results, and PostgreSQL holds the job summary and
 * the audit index (rules J7 and J16).
 */

/**
 * The bounds of the three file shapes. The schemas read them, and the planner derives its file
 * byte caps from them, so a raised bound moves both together.
 */
export const JOB_BATCH_FILE_LIMITS = Object.freeze({
  /** The largest job batch size that `cc.job_settings` permits (031). */
  batchSize: 1000,
  /** The largest item count of one batch input file or one batch result version. */
  itemsPerBatch: 1000,
  /** The largest job manifest artifact list: one input file per batch. */
  manifestArtifacts: 100_000,
  /** The largest artifact ID, in UTF-16 units. */
  artifactIdUnits: 256,
  /** The largest device entity ID, in UTF-16 units. */
  entityIdUnits: 128,
  /** The largest serial number, in UTF-16 units. */
  serialNumberUnits: 256,
  /** The largest OrgUnit path, in UTF-16 units. */
  pathUnits: 4096,
  /** The largest baseline or request value, in UTF-16 units. */
  valueUnits: 4096,
});

const timestamp = z.iso.datetime({ offset: true });
const schemaVersion = z.literal(1);
const jobId = z.uuid();
const artifactId = z.string().min(1).max(JOB_BATCH_FILE_LIMITS.artifactIdUnits);
const entityId = z.string().min(1).max(JOB_BATCH_FILE_LIMITS.entityIdUnits);
const serialNumber = z.string().max(JOB_BATCH_FILE_LIMITS.serialNumberUnits);
const orgUnitPath = z
  .string()
  .min(1)
  .max(JOB_BATCH_FILE_LIMITS.pathUnits)
  .startsWith('/');
const value = z.string().max(JOB_BATCH_FILE_LIMITS.valueUnits);

/** The seven preview actions (addendum section 1). The manifest names its action. */
const previewActions = [
  'annotated-location',
  'reboot',
  'wipe-users',
  'powerwash',
  'disable',
  'reenable',
  'deprovision',
] as const;
/** The action of one sealed preview (IMP-2 addendum section 2.2). */
export const jobBatchPreviewActionSchema = z.enum(previewActions);
export type JobBatchPreviewAction = z.infer<typeof jobBatchPreviewActionSchema>;

/**
 * The job actions (IMP-2 addendum section 2.2). `import-changes` names the one import job; the
 * other seven actions keep their one-action jobs.
 */
export const jobBatchActionSchema = z.enum([
  ...previewActions,
  'import-changes',
]);
export type JobBatchAction = z.infer<typeof jobBatchActionSchema>;

/**
 * The outcome set of an operation (addendum section 2.5, `017-jobs.sql:268`). `pending` is an item
 * that no round sent yet.
 */
export const jobBatchOutcomeSchema = z.enum([
  'pending',
  'issued',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'expired',
  'cancelled',
]);
export type JobBatchOutcome = z.infer<typeof jobBatchOutcomeSchema>;

/** The Google command states of an issued command item (addendum section 2.5). */
export const jobBatchCommandStateSchema = z.enum([
  'pending-delivery',
  'sent',
  'acknowledged',
]);
export type JobBatchCommandState = z.infer<typeof jobBatchCommandStateSchema>;

/** Refuse a field list that does not follow the contract order or repeats a field. */
function refuseFieldOrder(
  fields: readonly { field: (typeof DEVICE_UPDATE_FIELD_ORDER)[number] }[],
  context: z.RefinementCtx,
): void {
  let position = -1;
  for (const [index, entry] of fields.entries()) {
    const next = DEVICE_UPDATE_FIELD_ORDER.indexOf(entry.field);
    if (next <= position)
      context.addIssue({
        code: 'custom',
        message: 'The field list follows the contract order.',
        path: [index, 'field'],
      });
    position = Math.max(position, next);
  }
}

/** One changed field of one update item (addendum section 2.5). */
export const jobBatchFieldSchema = z.strictObject({
  field: deviceUpdateFieldSchema,
  baselineValue: value.nullable(),
  requestedValue: value.nullable(),
});
export type JobBatchField = z.infer<typeof jobBatchFieldSchema>;

/**
 * One item of a batch input file: the operation number, the entity, its OrgUnit path, and the
 * changed fields. An update item holds one entry per eligible field row in contract order. A
 * command or a status item holds an empty `fields` list. A status item also holds the baseline and
 * the request of today's operation columns at the item level, as the addendum names, and the
 * status action that it runs (IMP-2 addendum section 2.2).
 */
export const jobBatchInputItemSchema = z
  .strictObject({
    operationNumber: z.number().int().min(1),
    entityId,
    serialNumber,
    orgUnitPath,
    fields: z.array(jobBatchFieldSchema).max(DEVICE_UPDATE_FIELD_ORDER.length),
    /**
     * The status baseline and request of one operation. Today's columns write the observed status
     * for a command too, so a command item carries them and leaves the request null.
     */
    baselineValue: value.nullable().optional(),
    requestedValue: value.nullable().optional(),
    /** The status action of a status item of an import job. A field item carries none. */
    statusAction: deviceStatusActionSchema.optional(),
    /** The Google reason of a Deprovision status item, and no other status item. */
    deprovisionReason: deprovisionReasonSchema.optional(),
  })
  .superRefine((item, context) => {
    refuseFieldOrder(item.fields, context);
    if (item.fields.length > 0 && 'baselineValue' in item)
      context.addIssue({
        code: 'custom',
        message: 'An update item carries no item-level value.',
        path: ['baselineValue'],
      });
    if (item.fields.length > 0 && 'requestedValue' in item)
      context.addIssue({
        code: 'custom',
        message: 'An update item carries no item-level value.',
        path: ['requestedValue'],
      });
    if (item.fields.length > 0 && 'statusAction' in item)
      context.addIssue({
        code: 'custom',
        message: 'A status item carries no field rows.',
        path: ['statusAction'],
      });
    if (
      item.deprovisionReason !== undefined &&
      item.statusAction !== 'deprovision'
    )
      context.addIssue({
        code: 'custom',
        message: 'A Deprovision reason belongs to a Deprovision item.',
        path: ['deprovisionReason'],
      });
    if (
      item.statusAction === 'deprovision' &&
      item.deprovisionReason === undefined
    )
      context.addIssue({
        code: 'custom',
        message: 'A Deprovision item names its reason.',
        path: ['deprovisionReason'],
      });
  });
export type JobBatchInputItem = z.infer<typeof jobBatchInputItemSchema>;

/** The batch input file (addendum section 2.5). One immutable file per job batch. */
export const jobBatchInputFileSchema = z.strictObject({
  schemaVersion,
  jobId,
  batch: z.number().int().min(0),
  items: z
    .array(jobBatchInputItemSchema)
    .min(1)
    .max(JOB_BATCH_FILE_LIMITS.itemsPerBatch),
});
export type JobBatchInputFile = z.infer<typeof jobBatchInputFileSchema>;

/**
 * One sealed preview of an import job manifest (IMP-2 addendum section 2.2). The reason is
 * present for a Deprovision preview and null otherwise.
 */
export const jobBatchPreviewSchema = z.strictObject({
  previewId: z.uuid(),
  action: jobBatchPreviewActionSchema,
  reason: deprovisionReasonSchema.nullable(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type JobBatchPreview = z.infer<typeof jobBatchPreviewSchema>;

/** The largest preview list of one import job: the field preview and a status preview per action. */
export const JOB_BATCH_MANIFEST_PREVIEWS = 7;

/**
 * The job manifest (addendum section 2.5): the action, its version, the changes in contract order,
 * the requester, the confirmer, the preview digest, the job batch size, and the input artifacts in
 * batch order. An `import-changes` manifest names the sealed previews of its one job and holds no
 * change list (IMP-2 addendum section 2.2).
 */
export const jobBatchManifestSchema = z
  .strictObject({
    schemaVersion,
    jobId,
    action: jobBatchActionSchema,
    actionVersion: z.number().int().min(1),
    changes: z
      .array(deviceUpdateChangeSchema)
      .max(DEVICE_UPDATE_FIELD_ORDER.length),
    requester: z.uuid(),
    confirmer: z.uuid(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    batchSize: z.number().int().min(1).max(JOB_BATCH_FILE_LIMITS.batchSize),
    inputArtifactIds: z
      .array(artifactId)
      .min(1)
      .max(JOB_BATCH_FILE_LIMITS.manifestArtifacts),
    /** The sealed previews of the one import job. Only an `import-changes` manifest holds one. */
    previews: z
      .array(jobBatchPreviewSchema)
      .min(1)
      .max(JOB_BATCH_MANIFEST_PREVIEWS)
      .optional(),
  })
  .superRefine((manifest, context) => {
    refuseFieldOrder(manifest.changes, context);
    if (manifest.action !== 'import-changes') {
      if (manifest.previews !== undefined)
        context.addIssue({
          code: 'custom',
          message: 'Only an import-changes manifest names previews.',
          path: ['previews'],
        });
      return;
    }
    if (manifest.previews === undefined)
      context.addIssue({
        code: 'custom',
        message: 'An import-changes manifest names its previews.',
        path: ['previews'],
      });
    if (manifest.changes.length > 0)
      context.addIssue({
        code: 'custom',
        message: 'An import-changes manifest holds no change list.',
        path: ['changes'],
      });
  });
export type JobBatchManifest = z.infer<typeof jobBatchManifestSchema>;

/** The observed value of one field in a batch result version (addendum section 2.5). */
export const jobBatchResultFieldSchema = z.strictObject({
  field: deviceUpdateFieldSchema,
  observedValue: value.nullable(),
});
export type JobBatchResultField = z.infer<typeof jobBatchResultFieldSchema>;

/**
 * One settled item of a batch result version. The outcome, the reason, the Google answer, the retry
 * counts, the observation time, and the evidence belong to the operation. A command item adds its
 * command state and poll schedule.
 */
export const jobBatchResultItemSchema = z
  .strictObject({
    operationNumber: z.number().int().min(1),
    outcome: jobBatchOutcomeSchema,
    reason: z.string().max(1024).nullish(),
    googleStatus: z.number().int().min(100).max(599).nullish(),
    googleReason: z.string().max(1024).nullish(),
    quotaRetries: z.number().int().min(0),
    transientRetries: z.number().int().min(0),
    /** The polls that this item has sent (command design §4 step 7). Absent before its first poll. */
    pollCount: z.number().int().min(0).optional(),
    observedAt: timestamp.nullish(),
    verifiedBy: z.enum(['write-response', 'read-back']).nullish(),
    fields: z
      .array(jobBatchResultFieldSchema)
      .max(DEVICE_UPDATE_FIELD_ORDER.length),
    commandId: z
      .string()
      .regex(/^[0-9]{1,20}$/)
      .nullish(),
    commandState: jobBatchCommandStateSchema.nullish(),
    commandExpiresAt: timestamp.nullish(),
    commandExecutedAt: timestamp.nullish(),
    pollAfter: timestamp.nullish(),
    pollDeadlineAt: timestamp.nullish(),
  })
  .superRefine((item, context) => {
    refuseFieldOrder(item.fields, context);
  });
export type JobBatchResultItem = z.infer<typeof jobBatchResultItemSchema>;

/**
 * One batch result version (addendum sections 6.3 and 6.6). Every version is a new artifact. A
 * version before the final one lists the request IDs of its next round in `sending`, so a lost
 * worker leaves at most one round in doubt.
 */
export const jobBatchResultFileSchema = z.strictObject({
  schemaVersion,
  jobId,
  batch: z.number().int().min(0),
  attemptId: z.uuid(),
  version: z.number().int().min(1),
  /** The request IDs that left the worker in the round before this version. */
  sending: z.array(z.string().min(1).max(256)).max(1000),
  items: z
    .array(jobBatchResultItemSchema)
    .max(JOB_BATCH_FILE_LIMITS.itemsPerBatch),
});
export type JobBatchResultFile = z.infer<typeof jobBatchResultFileSchema>;

/** The largest UTF-8 encoding of one UTF-16 unit in a JSON string, as the planner documents. */
const JSON_UNIT_MAX_BYTES = 6;
/** The quotes of one encoded JSON string. */
const JSON_STRING_QUOTES_BYTES = 2;
const encodedStringMaxBytes = (units: number): number =>
  units * JSON_UNIT_MAX_BYTES + JSON_STRING_QUOTES_BYTES;
/** The largest decimal encoding of one PostgreSQL integer column. */
const INTEGER_MAX_DIGITS = 10;
/** A timestamp with an offset holds at most 35 characters; 40 bounds every encoding. */
const TIMESTAMP_MAX_UNITS = 40;
const LONGEST_FIELD_UNITS = Math.max(
  ...DEVICE_UPDATE_FIELD_ORDER.map((field) => field.length),
);
/** The longest status action of a status item. */
const LONGEST_STATUS_ACTION_UNITS = 'deprovision'.length;
/** The longest Deprovision reason of the four that Google accepts. */
const LONGEST_DEPROVISION_REASON_UNITS = Math.max(
  ...DEPROVISION_REASONS.map((reason) => reason.length),
);
const RESULT_FIELD_MAX_BYTES =
  '{"field":'.length +
  encodedStringMaxBytes(LONGEST_FIELD_UNITS) +
  ',"observedValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  '}'.length;
const RESULT_FIELDS_MAX_BYTES =
  ',"fields":['.length +
  DEVICE_UPDATE_FIELD_ORDER.length * RESULT_FIELD_MAX_BYTES +
  (DEVICE_UPDATE_FIELD_ORDER.length - 1) +
  ']'.length;
const RESULT_ITEM_MAX_BYTES =
  '{"operationNumber":'.length +
  INTEGER_MAX_DIGITS +
  ',"outcome":'.length +
  encodedStringMaxBytes('cancelled'.length) +
  ',"reason":'.length +
  encodedStringMaxBytes(1024) +
  ',"googleStatus":'.length +
  3 +
  ',"googleReason":'.length +
  encodedStringMaxBytes(1024) +
  ',"quotaRetries":'.length +
  INTEGER_MAX_DIGITS +
  ',"transientRetries":'.length +
  INTEGER_MAX_DIGITS +
  ',"pollCount":'.length +
  INTEGER_MAX_DIGITS +
  ',"observedAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"verifiedBy":'.length +
  encodedStringMaxBytes('write-response'.length) +
  RESULT_FIELDS_MAX_BYTES +
  ',"commandId":'.length +
  encodedStringMaxBytes(20) +
  ',"commandState":'.length +
  encodedStringMaxBytes('pending-delivery'.length) +
  ',"commandExpiresAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"commandExecutedAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"pollAfter":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"pollDeadlineAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  '}'.length;

/** One field entry of an input item with both values at their largest (planner derivation). */
const INPUT_FIELD_MAX_BYTES =
  '{"field":'.length +
  encodedStringMaxBytes(LONGEST_FIELD_UNITS) +
  ',"baselineValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  ',"requestedValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  '}'.length;
/** The fields array of one input item at its largest. */
const INPUT_FIELDS_MAX_BYTES =
  ',"fields":['.length +
  DEVICE_UPDATE_FIELD_ORDER.length * INPUT_FIELD_MAX_BYTES +
  (DEVICE_UPDATE_FIELD_ORDER.length - 1) +
  ']'.length;
/** One input item at its largest: every field, every value, and the widest identifiers. */
const INPUT_ITEM_MAX_BYTES =
  '{"operationNumber":'.length +
  INTEGER_MAX_DIGITS +
  ',"entityId":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.entityIdUnits) +
  ',"serialNumber":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.serialNumberUnits) +
  ',"orgUnitPath":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.pathUnits) +
  INPUT_FIELDS_MAX_BYTES +
  // The two status keys of an import item. A status item holds no field row, so no item carries
  // every field and both keys. Counting both here covers either shape and keeps the bound safe.
  ',"statusAction":'.length +
  encodedStringMaxBytes(LONGEST_STATUS_ACTION_UNITS) +
  ',"deprovisionReason":'.length +
  encodedStringMaxBytes(LONGEST_DEPROVISION_REASON_UNITS) +
  '}'.length;

/**
 * The largest batch input file that the input schema permits, in UTF-8 after JSON escaping. The
 * planner stages below this bound and the runner reads below it (addendum section 2.5). Both
 * derive it from the shared file limits, so a raised bound moves the writer and the reader
 * together.
 */
export const JOB_BATCH_INPUT_MAX_BYTES =
  '{"schemaVersion":1,"jobId":'.length +
  encodedStringMaxBytes(36) +
  ',"batch":'.length +
  INTEGER_MAX_DIGITS +
  ',"items":['.length +
  JOB_BATCH_FILE_LIMITS.itemsPerBatch * INPUT_ITEM_MAX_BYTES +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch - 1) +
  ']}\n'.length;

/**
 * The largest batch result version that the file schema permits, in UTF-8 after JSON escaping.
 * The runner and the closing write stage below this bound, and a read above it leaves the batch
 * for the next attempt (addendum section 2.5).
 */
export const JOB_BATCH_RESULT_MAX_BYTES =
  '{"schemaVersion":1,"jobId":'.length +
  encodedStringMaxBytes(36) +
  ',"batch":'.length +
  INTEGER_MAX_DIGITS +
  ',"attemptId":'.length +
  encodedStringMaxBytes(36) +
  ',"version":'.length +
  INTEGER_MAX_DIGITS +
  ',"sending":['.length +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch *
    (encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.artifactIdUnits) + 1) -
    1) +
  '],"items":['.length +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch * (RESULT_ITEM_MAX_BYTES + 1) - 1) +
  ']}\n'.length;

/**
 * The largest JSON encoding of one variable result string, in bytes (review round 4, R4e): the
 * failure `error` and the Google `googleReason`. A results file is a byte-capacity contract and
 * `writeJson` escapes one control unit as six bytes, so the bound counts encoded bytes, not
 * UTF-16 units. `boundedResultText` enforces it, and the failure allowance below assumes it.
 */
export const JOB_RESULT_REASON_MAX_BYTES = 1_024;

/** One encoder for the encoded sizes of this module. */
const textEncoder = new TextEncoder();

/** The JSON encoding of one value, in UTF-8 bytes, as `writeJson` stores it. */
function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : textEncoder.encode(text).length;
}

/** The JSON encoding of one string, in UTF-8 bytes, without the two quotes. */
function jsonStringBytes(value: string): number {
  return jsonBytes(value) - JSON_STRING_QUOTES_BYTES;
}

/**
 * Truncate one variable result string to `JOB_RESULT_REASON_MAX_BYTES` of its JSON encoding
 * (review round 4, R4e). A string inside the bound stays verbatim, so an ordinary Google reason
 * keeps its text. A longer string keeps the longest prefix that fits, so a failure entry that the
 * one HTTP refusal path produces stays inside the per-entry allowance.
 */
export function boundedResultText(value: string): string {
  if (jsonStringBytes(value) <= JOB_RESULT_REASON_MAX_BYTES) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      jsonStringBytes(value.slice(0, middle)) <= JOB_RESULT_REASON_MAX_BYTES
    )
      low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

/** One encoded result string at its byte bound, with its quotes. */
const RESULT_STRING_MAX_BYTES =
  JOB_RESULT_REASON_MAX_BYTES + JSON_STRING_QUOTES_BYTES;
/**
 * The widest failure value: both variable Google strings, the status, the observation stamp, the
 * verification label, and the connection label. Every failure entry that the device family
 * produces is one of these shapes (review round 4, R4e).
 */
const FAILURE_VALUE_MAX_BYTES =
  '{"error":'.length +
  RESULT_STRING_MAX_BYTES +
  ',"googleStatus":599'.length +
  ',"googleReason":'.length +
  RESULT_STRING_MAX_BYTES +
  ',"observedAt":'.length +
  encodedStringMaxBytes(TIMESTAMP_MAX_UNITS) +
  ',"verifiedBy":"read-back"'.length +
  ',"connection":"execution-ended"'.length +
  '}'.length;
/**
 * One failure entry at its largest: the widest entity ID key and the widest value. A failure
 * entry holds neither the requested nor the baseline values of its item, so it does not grow
 * with the item.
 */
const FAILURE_ENTRY_MAX_BYTES =
  '{"'.length +
  JOB_BATCH_FILE_LIMITS.entityIdUnits * JSON_UNIT_MAX_BYTES +
  '":'.length +
  FAILURE_VALUE_MAX_BYTES +
  '}'.length;

/**
 * The bounds of the aggregate results file that the step frame writes at the end of an execution
 * (design 5.6; review rounds 3 R4c and 4 R4d and R4e). `results.json` holds one entry per admitted
 * item. A success entry repeats the observed values of its jobConfig item and adds the observation
 * stamp. A failure entry holds the bounded reason strings and the widest entity ID, and never the
 * item values. One entry therefore stays below the larger of the two shapes.
 */
export const JOB_RESULT_FILE_LIMITS = Object.freeze({
  /** The largest item count of one job: the start schema bound of `targetCount`. */
  items: 100_000,
  /** The bound of one variable result string, in encoded bytes (`boundedResultText`). */
  reasonBytes: JOB_RESULT_REASON_MAX_BYTES,
  /** The metadata that one success entry adds over its jobConfig item: the stamp. */
  successMetadataBytes:
    ',"observedAt":'.length + encodedStringMaxBytes(TIMESTAMP_MAX_UNITS),
  /** The largest failure entry, including the widest entity ID key. */
  failureEntryBytes: FAILURE_ENTRY_MAX_BYTES,
  /** The results envelope: the two identities, the status, and the two timestamps. */
  envelopeBytes:
    '{"jobId":"","executionId":"","status":"","startedAt":"","finishedAt":"","success":[],"failure":[]}'
      .length +
    2 * 36 +
    2 * 24 +
    24 +
    24,
});

/**
 * The largest aggregate results file that the one-string writer and reader can carry, in encoded
 * bytes (design 5.6; review round 4, R4d). `writeJson` serializes the whole document with
 * `JSON.stringify`, and `readJson` decodes the whole file into one string. Node holds at most
 * `2^29 - 24` UTF-16 units in one string, so a larger file has no valid encode or decode. A UTF-8
 * byte count is never below its UTF-16 unit count, so this byte cap bounds both steps.
 */
export const JOB_RESULTS_MAX_BYTES = 2 ** 29 - 24;

/**
 * The largest aggregate results file of one start, from the jobConfig items that the start admits
 * (review round 4, R4d). A success entry repeats its item's values and adds the observation stamp;
 * a failure entry holds the bounded reason strings only. One entry stays below the larger shape,
 * and the sum over the items bounds the document. A start whose bound exceeds
 * `JOB_RESULTS_MAX_BYTES` cannot be serialized as one string, so admission refuses it before the
 * job row and the preview link. The bound covers a type whose success entries repeat the values
 * of their jobConfig items, as the device write family does.
 */
export function jobResultsUpperBound(items: readonly unknown[]): number {
  let bytes = JOB_RESULT_FILE_LIMITS.envelopeBytes;
  for (const item of items)
    bytes += Math.max(
      jsonBytes(item) + JOB_RESULT_FILE_LIMITS.successMetadataBytes,
      JOB_RESULT_FILE_LIMITS.failureEntryBytes,
    );
  return bytes;
}
