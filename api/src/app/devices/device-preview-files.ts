import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  DEVICE_UPDATE_FIELD_ORDER,
  deviceUpdateChangeSchema,
  type DeviceUpdateField,
} from '@campus/application-contracts';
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

/** The write-once device preview files, through the slice 8a store. */
export class DevicePreviewFiles {
  private readonly store: Pick<
    UserPreviewFiles,
    'writeTargets' | 'readTargets' | 'writeSummary' | 'readSummary'
  >;

  constructor(
    store: Pick<
      UserPreviewFiles,
      'writeTargets' | 'readTargets' | 'writeSummary' | 'readSummary'
    >,
  ) {
    this.store = store;
  }

  /**
   * Write the target files in order, then the summary. A failed target file write leaves no
   * summary, so the preview does not exist. Every path is write-once; a second write refuses.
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
      await this.store.writeTargets(
        previewId,
        ordinal,
        targets.slice(
          ordinal * DEVICE_PREVIEW_TARGETS_PER_FILE,
          (ordinal + 1) * DEVICE_PREVIEW_TARGETS_PER_FILE,
        ),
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
    const value = await this.store.readTargets(previewId, ordinal);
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

/** The RFC 4122 namespace of the device preview job IDs (Ruling 4: one fixed namespace). */
const DEVICE_PREVIEW_JOB_NAMESPACE = Buffer.from(
  '1b4e28ba2fa111d2883f0019d5a26d1f',
  'hex',
);

/**
 * The name-based UUID (version 5) of one preview ID under one fixed namespace (Ruling 4). A
 * replayed or concurrent confirm derives the same job ID, so the job row is the idempotence fence.
 */
export function devicePreviewJobId(previewId: string): string {
  if (!z.uuid().safeParse(previewId).success)
    throw new Error('The device preview job ID needs a preview UUID.');
  const hash = createHash('sha1')
    .update(DEVICE_PREVIEW_JOB_NAMESPACE)
    .update(Buffer.from(previewId, 'utf8'))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
