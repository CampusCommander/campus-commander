import { z } from 'zod';
import {
  DEVICE_UPDATE_FIELD_LIMITS,
  DEVICE_UPDATE_FIELD_ORDER,
  deviceUpdateChangeSchema,
  type DeviceUpdateField,
} from '@campus/application-contracts';
import { userCategoryJobId } from '../users/user-category-plans';
import type { UserPreviewFiles } from '../users/user-preview-files';
import { parseIntCursor } from './device-update-rows';

/**
 * The stateless device preview files of the job execution design (Rulings 1 and 4, slice 6c1).
 *
 * A preview owns one folder under `{artifacts.location}/previews/{previewId}/` through the slice 8a
 * store. The API writes `targets[N].json` first, then `summary.json`. Each target file holds 1,000
 * targets in ordinal order. PostgreSQL holds no preview row. A preview without a summary file does
 * not exist.
 */

/** The number of targets that one target file holds. */
export const DEVICE_PREVIEW_TARGETS_PER_FILE = 1000;

/**
 * JSON.stringify writes one UTF-16 code unit as at most six bytes: a control character becomes
 * `\u00xx` and a lone surrogate `\udxxx`. The bound below counts every device string at that
 * maximum, so UTF-8 expansion and JSON escaping both fit.
 */
const JSON_ESCAPED_UNIT_BYTES = 6;

/**
 * The longest device value that the contract and the schema accept: `cc.devices` checks every
 * writable column with `length(..) <= 4096`, and the contract caps an edit baseline and the
 * target wire values at `max(4096)`.
 */
const DEVICE_VALUE_MAX_UNITS = 4096;

/** The escaped bytes of one device value at that bound. */
const DEVICE_VALUE_MAX_BYTES = DEVICE_VALUE_MAX_UNITS * JSON_ESCAPED_UNIT_BYTES;

/** The requested value of one field: the contract limit, or 4,096 units for the path. */
function requestedValueMaxBytes(field: DeviceUpdateField): number {
  const units =
    field === 'orgUnitPath'
      ? DEVICE_VALUE_MAX_UNITS
      : DEVICE_UPDATE_FIELD_LIMITS[field];
  return units * JSON_ESCAPED_UNIT_BYTES;
}

/**
 * Keys, quotes, colons, commas, and braces around one update field row (87 bytes), the longest
 * field name (`annotatedLocation`, 17), and the longest disposition (`unchanged`, 9).
 */
const UPDATE_FIELD_ROW_FIXED_BYTES = 87 + 17 + 9;

/**
 * The fixed keys, quotes, colons, commas, and braces around one update target (128 bytes), plus
 * its ordinal (6), timestamp (32), and disposition (9), then its device ID (128), serial number
 * (256), path (4,096), and exclusion reason (64, the wire bound), each at the escaped per-unit
 * bound.
 */
const UPDATE_TARGET_METADATA_MAX_BYTES =
  128 + 6 + 32 + 9 + (128 + 256 + 4096 + 64) * JSON_ESCAPED_UNIT_BYTES;

/**
 * One update target at every accepted bound: all five fields, each with its requested value at
 * the field limit and its observed and baseline values at the 4,096-unit read bound. A selection
 * target repeats its stored value as observation and baseline, so the stored value counts twice.
 */
function updateTargetMaxBytes(): number {
  let fieldRows = 0;
  for (const field of DEVICE_UPDATE_FIELD_ORDER)
    fieldRows +=
      UPDATE_FIELD_ROW_FIXED_BYTES +
      requestedValueMaxBytes(field) +
      2 * DEVICE_VALUE_MAX_BYTES;
  return (
    UPDATE_TARGET_METADATA_MAX_BYTES +
    fieldRows +
    DEVICE_UPDATE_FIELD_ORDER.length -
    1
  );
}

/**
 * The fixed keys, quotes, colons, commas, and braces around one command or status target (136
 * bytes), plus its ordinal (6), timestamp (32), and disposition (9), then its device ID (128),
 * serial number (256), path (4,096), observed status (64), and exclusion reason (64), each at
 * the escaped per-unit bound.
 */
const ACTION_TARGET_MAX_BYTES =
  136 + 6 + 32 + 9 + (128 + 256 + 4096 + 64 + 64) * JSON_ESCAPED_UNIT_BYTES;

/** The escaped bytes of the largest target record, plus one comma between two targets. */
const TARGET_MAX_BYTES =
  Math.max(updateTargetMaxBytes(), ACTION_TARGET_MAX_BYTES) + 1;

/**
 * The cap of one device target file (`targets[N].json`), shared by the write and the read. A file
 * holds 1,000 targets. A file ends with the store's trailing newline.
 */
export const DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES =
  DEVICE_PREVIEW_TARGETS_PER_FILE * TARGET_MAX_BYTES + 1;

/** The seven actions of the device write families. */
const actionSchema = z.enum([
  'annotated-location',
  'reboot',
  'wipe-users',
  'powerwash',
  'disable',
  'reenable',
  'deprovision',
]);

const dispositionSchema = z.enum([
  'eligible',
  'unchanged',
  'excluded',
  'conflict',
]);

const deprovisionReasonSchema = z.enum([
  'DEPROVISION_REASON_RETIRING_DEVICE',
  'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT',
  'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
  'DEPROVISION_REASON_UPGRADE_TRANSFER',
]);

export type PreviewDisposition = z.infer<typeof dispositionSchema>;

/** One frozen field row of an update target. */
export interface PreviewFieldRecord {
  field: DeviceUpdateField;
  requestedValue: string | null;
  observedValue: string | null;
  baselineValue: string | null;
  disposition: PreviewDisposition;
}

/** One frozen target of an update preview. */
export interface PreviewTargetRecord {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string;
  observedAt: string | null;
  disposition: PreviewDisposition;
  exclusionReason: string | null;
  fields: PreviewFieldRecord[];
}

/** One frozen target of a command or status preview. */
export interface PreviewActionTargetRecord {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string;
  observedStatus: string | null;
  observedAt: string | null;
  disposition: 'eligible' | 'excluded';
  exclusionReason: string | null;
}

/** A target file and the disposition counts that a filtered page uses to skip it. */
export interface PreviewTargetFileCount {
  /** The file number N of `targets[N].json`. */
  ordinal: number;
  /** The number of targets in the file. */
  count: number;
  /** The number of rows with disposition eligible: field rows for an update, targets otherwise. */
  eligible: number;
  unchanged: number;
  excluded: number;
  conflicts: number;
}

/** One target file summary for a preview. */
const targetFileSchema = z.strictObject({
  ordinal: z.number().int().min(0),
  count: z.number().int().min(0),
  eligible: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  excluded: z.number().int().min(0),
  conflicts: z.number().int().min(0),
});

/** The freeze record of one device preview. Every field that confirmation reads lives here. */
export const devicePreviewSummarySchema = z.strictObject({
  previewId: z.uuid(),
  displayId: z.string().min(1).max(64),
  createdBy: z.uuid(),
  permissionVersion: z.number().int().min(1),
  customerId: z.string().min(1).max(64),
  generation: z.number().int().min(0),
  /** The scope revision of the session that froze the preview (S2 design 3.3 item 6). */
  scopeRevision: z.number().int().positive(),
  action: actionSchema,
  actionVersion: z.number().int().min(1),
  deprovisionReason: deprovisionReasonSchema.nullable(),
  changes: z.array(deviceUpdateChangeSchema).nullable(),
  fieldChanges: z.number().int().min(0),
  selected: z.number().int().min(0),
  eligible: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  excluded: z.number().int().min(0),
  conflicts: z.number().int().min(0),
  oldestObservedAt: z.string().nullable(),
  stale: z.boolean(),
  refreshJobId: z.uuid().nullable(),
  preparedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetFiles: z.array(targetFileSchema),
});

export type DevicePreviewSummary = z.infer<typeof devicePreviewSummarySchema>;

/** One frozen update target page row, with the value that confirmation would write. */
export interface UpdatePageRecord {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string;
  field: DeviceUpdateField;
  requestedValue: string | null;
  observedValue: string | null;
  baselineValue: string | null;
  disposition: PreviewDisposition;
  exclusionReason: string | null;
}

/** One eligible target of the confirmation, in ordinal order. */
export interface EligibleTargetRecord {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string | null;
  observedValue: string | null;
}

/** One eligible field row of the confirmation, in contract field order. */
export interface EligibleFieldRecord {
  ordinal: number;
  field: string;
  baselineValue: string | null;
  requestedValue: string | null;
}

/** The eligible targets and their eligible field rows of one preview. */
export interface EligiblePreview {
  targets: EligibleTargetRecord[];
  fields: EligibleFieldRecord[];
}

/** One frozen Asset tag row of an update preview. */
export interface AssetTagRecord {
  deviceId: string;
  serialNumber: string;
  requestedValue: string;
}

/** One page of frozen targets, before the service attaches duplicate serial numbers. */
export interface UpdateTargetPage {
  rows: UpdatePageRecord[];
  nextCursor: string | null;
}

/** One page of frozen action targets. */
export interface ActionTargetPage {
  rows: PreviewActionTargetRecord[];
  nextCursor: string | null;
}

function isUpdateTarget(
  target: PreviewTargetRecord | PreviewActionTargetRecord,
): target is PreviewTargetRecord {
  return Array.isArray((target as PreviewTargetRecord).fields);
}

/** The disposition counts of each target file (Ruling 1). */
export function targetFileCounts(
  targets: readonly (PreviewTargetRecord | PreviewActionTargetRecord)[],
): PreviewTargetFileCount[] {
  const counts: PreviewTargetFileCount[] = [];
  for (
    let ordinal = 0;
    ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE < targets.length;
    ordinal += 1
  ) {
    const chunk = targets.slice(
      ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE,
      (ordinal + 1) * DEVICE_PREVIEW_TARGETS_PER_FILE,
    );
    const file: PreviewTargetFileCount = {
      ordinal,
      count: chunk.length,
      eligible: 0,
      unchanged: 0,
      excluded: 0,
      conflicts: 0,
    };
    for (const target of chunk) {
      const rows = isUpdateTarget(target) ? target.fields : [target];
      for (const row of rows) {
        const key =
          row.disposition === 'conflict' ? 'conflicts' : row.disposition;
        file[key] += 1;
      }
    }
    counts.push(file);
  }
  return counts;
}

function fieldPosition(field: string): number {
  return DEVICE_UPDATE_FIELD_ORDER.indexOf(field as DeviceUpdateField) + 1;
}

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? 100, 1), 1000);
}

/** The file name of the target file N of a preview. N starts at 0. */
function targetsFileName(ordinal: number): string {
  return `targets${ordinal}.json`;
}

/** The slice 8a store methods that the device preview files use. */
type DevicePreviewStore = Pick<
  UserPreviewFiles,
  'writeJson' | 'readJson' | 'writeSummary' | 'readSummary'
>;

/** The write-once device preview files, through the slice 8a store. */
export class DevicePreviewFiles {
  private readonly store: DevicePreviewStore;

  constructor(store: DevicePreviewStore) {
    this.store = store;
  }

  /**
   * Write the target files in order, then the summary. A failed target file write leaves no
   * summary, so the preview does not exist. Every path is write-once; a second write refuses.
   * The target files use `DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES` because 1,000 accepted device
   * records can exceed the shared store's default cap.
   */
  async write(
    previewId: string,
    targets: readonly (PreviewTargetRecord | PreviewActionTargetRecord)[],
    summary: Omit<DevicePreviewSummary, 'previewId' | 'targetFiles'>,
  ): Promise<DevicePreviewSummary> {
    const complete = devicePreviewSummarySchema.parse({
      ...summary,
      previewId,
      targetFiles: targetFileCounts(targets),
    });
    for (
      let ordinal = 0;
      ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE < targets.length;
      ordinal += 1
    ) {
      await this.store.writeJson(
        previewId,
        targetsFileName(ordinal),
        targets.slice(
          ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE,
          (ordinal + 1) * DEVICE_PREVIEW_TARGETS_PER_FILE,
        ),
        DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES,
      );
    }
    await this.store.writeSummary(previewId, complete);
    return complete;
  }

  /** Read the summary, or answer null when the preview does not exist. */
  async summary(previewId: string): Promise<DevicePreviewSummary | null> {
    const raw = await this.store.readSummary(previewId);
    if (raw === null) return null;
    return devicePreviewSummarySchema.parse(raw);
  }

  private async file(previewId: string, ordinal: number): Promise<unknown[]> {
    const value = await this.store.readJson(
      previewId,
      targetsFileName(ordinal),
      DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES,
    );
    if (value === null)
      throw new Error(`The preview target file ${ordinal} is missing.`);
    if (!Array.isArray(value))
      throw new Error(`The preview target file ${ordinal} is invalid.`);
    return value;
  }

  /**
   * One page of frozen update field rows. The disposition filter, the `ordinal:fieldPosition`
   * cursor, and the limit keep the rules of the released SQL page. The summary's per-file counts
   * decide which target files hold the rows of the page.
   */
  async updatePage(
    previewId: string,
    summary: DevicePreviewSummary,
    options: {
      disposition?: string;
      cursor?: string;
      limit?: number;
    },
  ): Promise<UpdateTargetPage> {
    const dispositions = ['eligible', 'unchanged', 'excluded', 'conflict'];
    if (
      options.disposition !== undefined &&
      !dispositions.includes(options.disposition)
    )
      return { rows: [], nextCursor: null };
    const disposition = options.disposition as PreviewDisposition | undefined;
    const pageSize = pageLimit(options.limit);
    const after = parseIntCursor(options.cursor);
    const rows: UpdatePageRecord[] = [];
    let nextCursor: string | null = null;
    for (const file of [...summary.targetFiles].sort(
      (left, right) => left.ordinal - right.ordinal,
    )) {
      if (file.count === 0) continue;
      if (
        disposition !== undefined &&
        file[disposition === 'conflict' ? 'conflicts' : disposition] === 0
      )
        continue;
      const first = file.ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE;
      const last = first + file.count - 1;
      if (last < after.ordinal) continue;
      const targets = (await this.file(
        previewId,
        file.ordinal,
      )) as PreviewTargetRecord[];
      for (const target of targets) {
        if (target.ordinal < after.ordinal) continue;
        const fields = [...target.fields].sort(
          (left, right) =>
            fieldPosition(left.field) - fieldPosition(right.field),
        );
        for (const field of fields) {
          if (disposition !== undefined && field.disposition !== disposition)
            continue;
          const position = fieldPosition(field.field);
          if (target.ordinal === after.ordinal && position <= after.position)
            continue;
          if (rows.length === pageSize) {
            const previous = rows[rows.length - 1];
            // The last row of this page names the cursor of the next page.
            nextCursor =
              previous === undefined
                ? null
                : `${previous.ordinal}:${fieldPosition(previous.field)}`;
            return { rows, nextCursor };
          }
          rows.push({
            ordinal: target.ordinal,
            deviceId: target.deviceId,
            serialNumber: target.serialNumber,
            orgUnitPath: target.orgUnitPath,
            field: field.field,
            requestedValue: field.requestedValue,
            observedValue: field.observedValue,
            baselineValue: field.baselineValue,
            disposition: field.disposition,
            exclusionReason: target.exclusionReason,
          });
        }
      }
    }
    return { rows, nextCursor };
  }

  /**
   * One page of frozen command or status targets. The ordinal cursor and the limit keep the rules
   * of the released SQL page.
   */
  async actionPage(
    previewId: string,
    summary: DevicePreviewSummary,
    options: {
      disposition?: string;
      cursor?: string;
      limit?: number;
    },
  ): Promise<ActionTargetPage> {
    if (
      options.disposition !== undefined &&
      options.disposition !== 'eligible' &&
      options.disposition !== 'excluded'
    )
      return { rows: [], nextCursor: null };
    const disposition = options.disposition as
      | 'eligible'
      | 'excluded'
      | undefined;
    const pageSize = pageLimit(options.limit);
    const parsed = Number(options.cursor ?? -1);
    const after = Number.isInteger(parsed) && parsed >= -1 ? parsed : -1;
    const rows: PreviewActionTargetRecord[] = [];
    for (const file of [...summary.targetFiles].sort(
      (left, right) => left.ordinal - right.ordinal,
    )) {
      if (file.count === 0) continue;
      if (disposition !== undefined && file[disposition] === 0) continue;
      const first = file.ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE;
      const last = first + file.count - 1;
      if (last <= after) continue;
      const targets = (await this.file(
        previewId,
        file.ordinal,
      )) as PreviewActionTargetRecord[];
      for (const target of targets) {
        if (target.ordinal <= after) continue;
        if (disposition !== undefined && target.disposition !== disposition)
          continue;
        if (rows.length === pageSize) {
          const previous = rows[rows.length - 1] as
            | PreviewActionTargetRecord
            | undefined;
          return {
            rows,
            nextCursor:
              previous === undefined ? null : String(previous.ordinal),
          };
        }
        rows.push(target);
      }
    }
    return { rows, nextCursor: null };
  }

  /**
   * The eligible targets of the confirmation in ordinal order, with their eligible field rows. A
   * file whose counts hold no eligible row is skipped.
   */
  async eligible(
    previewId: string,
    summary: DevicePreviewSummary,
  ): Promise<EligiblePreview> {
    const isUpdate = summary.action === 'annotated-location';
    const targets: EligibleTargetRecord[] = [];
    const fields: EligibleFieldRecord[] = [];
    for (const file of [...summary.targetFiles].sort(
      (left, right) => left.ordinal - right.ordinal,
    )) {
      if (file.count === 0 || file.eligible === 0) continue;
      const records = await this.file(previewId, file.ordinal);
      if (isUpdate) {
        const updateTargets = records as PreviewTargetRecord[];
        for (const target of updateTargets) {
          if (target.disposition !== 'eligible') continue;
          targets.push({
            ordinal: target.ordinal,
            deviceId: target.deviceId,
            serialNumber: target.serialNumber,
            orgUnitPath: target.orgUnitPath,
            observedValue: null,
          });
          const eligibleFields = [...target.fields]
            .filter((field) => field.disposition === 'eligible')
            .sort(
              (left, right) =>
                fieldPosition(left.field) - fieldPosition(right.field),
            );
          for (const field of eligibleFields)
            fields.push({
              ordinal: target.ordinal,
              field: field.field,
              baselineValue: field.baselineValue,
              requestedValue: field.requestedValue,
            });
        }
      } else {
        const actionTargets = records as PreviewActionTargetRecord[];
        for (const target of actionTargets) {
          if (target.disposition !== 'eligible') continue;
          targets.push({
            ordinal: target.ordinal,
            deviceId: target.deviceId,
            serialNumber: target.serialNumber,
            orgUnitPath: target.orgUnitPath,
            observedValue: target.observedStatus,
          });
        }
      }
    }
    targets.sort((left, right) => left.ordinal - right.ordinal);
    fields.sort(
      (left, right) =>
        left.ordinal - right.ordinal ||
        fieldPosition(left.field) - fieldPosition(right.field),
    );
    return { targets, fields };
  }

  /**
   * The eligible Asset tag rows of an update preview in device ID order, for the duplicate
   * warning. Only target files that hold an eligible row are read.
   */
  async assetTags(
    previewId: string,
    summary: DevicePreviewSummary,
  ): Promise<AssetTagRecord[]> {
    const rows: AssetTagRecord[] = [];
    for (const file of [...summary.targetFiles].sort(
      (left, right) => left.ordinal - right.ordinal,
    )) {
      if (file.count === 0 || file.eligible === 0) continue;
      const targets = (await this.file(
        previewId,
        file.ordinal,
      )) as PreviewTargetRecord[];
      for (const target of targets) {
        for (const field of target.fields) {
          if (
            field.field === 'annotatedAssetId' &&
            field.disposition === 'eligible' &&
            typeof field.requestedValue === 'string'
          )
            rows.push({
              deviceId: target.deviceId,
              serialNumber: target.serialNumber,
              requestedValue: field.requestedValue,
            });
        }
      }
    }
    rows.sort((left, right) =>
      left.deviceId < right.deviceId
        ? -1
        : left.deviceId > right.deviceId
          ? 1
          : 0,
    );
    return rows;
  }
}

/**
 * Ruling 4: the derived job ID of slice 8a for the preview ID. A replayed or concurrent confirm
 * derives the same job ID, so the job row is the idempotence fence.
 */
export function devicePreviewJobId(previewId: string): string {
  return userCategoryJobId(previewId);
}
