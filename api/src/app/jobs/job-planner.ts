import {
  DEPROVISION_REASONS,
  DEVICE_UPDATE_FIELD_ORDER,
  JOB_BATCH_FILE_LIMITS,
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_BATCH_MANIFEST_PREVIEWS,
  deviceUpdateModeSchema,
  jobBatchActionSchema,
  type DeprovisionReason,
  type DeviceStatusAction,
  type DeviceUpdateChange,
  type DeviceUpdateField,
  type JobBatchManifest,
  type JobBatchPreview,
} from '@campus/application-contracts';
import { createHash, randomUUID } from 'node:crypto';

/**
 * The planner of the fan-out addendum section 3. It reads the eligible preview targets, stages one
 * batch input file per job batch and the job manifest, writes the job through
 * `cc.create_job_plan`, and drops the confirmed preview targets last.
 *
 * Card B9 calls it inside the confirmation transaction. The devices module registers it.
 */

export interface PlannerQueryResult {
  rows: Record<string, unknown>[];
}
export interface PlannerQueryClient {
  query(text: string, values?: unknown[]): Promise<PlannerQueryResult>;
}
/** The staged file of one artifact, as the storage service answers it. */
export interface PlannerStagedArtifact {
  artifactId: string;
  attemptId: string;
  sizeBytes: number;
  sha256: string;
}
export interface PlannerStorage {
  /**
   * Stage one JSON document inside the caller's transaction. A failure removes its own partial
   * file; the caller removes the files of an earlier stage after its rollback.
   */
  storeJsonStreamWithin(
    client: PlannerQueryClient,
    source: AsyncIterable<Buffer>,
    maxBytes: number,
  ): Promise<PlannerStagedArtifact>;
}

/** The caller inputs of one plan (section 3). The caller owns the transaction. */
export interface JobPlannerInput {
  customerId: string;
  previewId: string;
  /** The confirmer. The job header and the detail row record it. */
  confirmerId: string;
  /** The confirmer permission version of the same transaction. */
  permissionVersion: number;
  correlationId: string;
}

/**
 * The caller inputs of one import plan (IMP-2 addendum section 3). One call plans every preview of
 * the Execute. The preview list keeps the order of the confirmation calls, and the manifest names
 * its previews in that order.
 */
export interface ImportPlannerInput {
  customerId: string;
  previewIds: string[];
  /** The confirmer. The job header and the detail row record it. */
  confirmerId: string;
  /** The confirmer permission version of the same transaction. */
  permissionVersion: number;
  correlationId: string;
}

/** One pending job batch, as the writer inserts it (section 2.2). */
export interface PlannedJobBatch {
  batch: number;
  firstItem: number;
  itemCount: number;
  inputArtifactId: string;
}

/** One plan request beyond the preview: the caller's staged files, and the preview-target rule. */
export interface JobPlanOptions {
  /** The files this caller already staged, kept for `discardStaged` after a rollback. */
  staged?: PlannerStagedArtifact[];
  /**
   * Keep the confirmed preview targets in the caller's transaction. Execute sets it, because its
   * link reads the targets before the caller's one drop. The default drops them last, as section 3
   * step 4 requires of a confirmation.
   */
  keepPreviewTargets?: boolean;
}

/** The result of one plan. The caller commits the transaction. */
export interface JobPlan {
  jobId: string;
  displayId: string;
  batchSize: number;
  batchCount: number;
  targetCount: number;
  batches: PlannedJobBatch[];
  manifestArtifactId: string;
  /** Each file this call staged, in stage order, for `discardStaged` after a rollback. */
  files: PlannerStagedArtifact[];
}

/** The result of one import plan (IMP-2 addendum section 2.1). */
export interface JobImportPlan extends JobPlan {
  /** The distinct devices of the plan. A field item and a status item of one device count once. */
  deviceCount: number;
  /** The sealed previews of the one job, in the order that the manifest names them. */
  previews: JobBatchPreview[];
}

/** A refusal of the planner before the writer runs. The reason follows the API vocabulary. */
export class JobPlannerError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'JobPlannerError';
    this.reason = reason;
  }
}

/**
 * The largest UTF-8 encoding of one UTF-16 code unit inside a JSON string. JSON.stringify writes a
 * control character or an unpaired surrogate as `\uXXXX`, six bytes. Every other unit takes one to
 * three bytes, and a surrogate pair takes four bytes for its two units.
 */
const JSON_UNIT_MAX_BYTES = 6;
/** The quotes of one encoded JSON string. */
const JSON_STRING_QUOTES_BYTES = 2;
/** The largest encoding of one JSON string of at most `maxUnits` UTF-16 units, with its quotes. */
const encodedStringMaxBytes = (maxUnits: number): number =>
  maxUnits * JSON_UNIT_MAX_BYTES + JSON_STRING_QUOTES_BYTES;

/** The largest decimal encoding of a PostgreSQL `integer` column: 2,147,483,647. */
const INTEGER_MAX_DIGITS = 10;
const MAX_BATCH_SIZE_DIGITS = String(JOB_BATCH_FILE_LIMITS.batchSize).length;

/** The fields of one update item: every contract field. */
const FIELD_COUNT = DEVICE_UPDATE_FIELD_ORDER.length;
/** The longest field name, mode, and action, for the widest encoded entry. */
const LONGEST_FIELD_UNITS = Math.max(
  ...DEVICE_UPDATE_FIELD_ORDER.map((field) => field.length),
);
const LONGEST_MODE_UNITS = Math.max(
  ...deviceUpdateModeSchema.options.map((mode) => mode.length),
);
const LONGEST_ACTION_UNITS = Math.max(
  ...jobBatchActionSchema.options.map((action) => action.length),
);

/**
 * The largest batch input file: the envelope, every item of the batch at its largest, and the
 * commas between the items, all in UTF-8 after JSON escaping. The contract derives it from the
 * input schema, so the runner reads the same bound that the planner stages below.
 */
export const JOB_PLAN_INPUT_MAX_BYTES = JOB_BATCH_INPUT_MAX_BYTES;

/** One manifest change with a value at its largest. A clear change encodes smaller. */
const CHANGE_MAX_BYTES =
  '{"field":'.length +
  encodedStringMaxBytes(LONGEST_FIELD_UNITS) +
  ',"mode":'.length +
  encodedStringMaxBytes(LONGEST_MODE_UNITS) +
  ',"value":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  '}'.length;
/**
 * The largest job manifest: the envelope, every change at its largest, one artifact ID per batch at
 * the largest width the file schema permits, and the preview list of an import manifest at its
 * largest, in UTF-8 after JSON escaping.
 */
const LONGEST_PREVIEW_ACTION_UNITS = Math.max(
  ...jobBatchActionSchema.options.map((action) => action.length),
);
const LONGEST_PREVIEW_REASON_UNITS = Math.max(
  ...DEPROVISION_REASONS.map((reason) => reason.length),
  'null'.length,
);
/** One preview entry at its largest: its ID, its action, its reason, and its digest. */
const PREVIEW_MAX_BYTES =
  '{"previewId":'.length +
  encodedStringMaxBytes(36) +
  ',"action":'.length +
  encodedStringMaxBytes(LONGEST_PREVIEW_ACTION_UNITS) +
  ',"reason":'.length +
  encodedStringMaxBytes(LONGEST_PREVIEW_REASON_UNITS) +
  ',"digest":'.length +
  encodedStringMaxBytes(64) +
  '}'.length;
export const JOB_PLAN_MANIFEST_MAX_BYTES =
  '{"schemaVersion":1,"jobId":'.length +
  encodedStringMaxBytes(36) +
  ',"action":'.length +
  encodedStringMaxBytes(LONGEST_ACTION_UNITS) +
  ',"actionVersion":'.length +
  INTEGER_MAX_DIGITS +
  ',"changes":['.length +
  FIELD_COUNT * CHANGE_MAX_BYTES +
  (FIELD_COUNT - 1) +
  ']'.length +
  ',"requester":'.length +
  encodedStringMaxBytes(36) +
  ',"confirmer":'.length +
  encodedStringMaxBytes(36) +
  ',"digest":'.length +
  encodedStringMaxBytes(64) +
  ',"batchSize":'.length +
  MAX_BATCH_SIZE_DIGITS +
  ',"inputArtifactIds":['.length +
  (JOB_BATCH_FILE_LIMITS.manifestArtifacts *
    (encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.artifactIdUnits) + 1) -
    1) +
  ']'.length +
  ',"previews":['.length +
  (JOB_BATCH_MANIFEST_PREVIEWS * (PREVIEW_MAX_BYTES + 1) - 1) +
  ']}\n'.length;

/** The contract order of the five writable fields (addendum section 2.5). */
const FIELD_ORDER = [
  'annotatedLocation',
  'annotatedAssetId',
  'annotatedUser',
  'notes',
  'orgUnitPath',
] as const;

/** The request that a status action writes, as today's operation columns do (017:4584-4587). */
const STATUS_REQUEST: Partial<Record<string, string>> = {
  disable: 'DISABLED',
  reenable: 'ACTIVE',
  deprovision: 'DEPROVISIONED',
};

interface PlannerField {
  field: DeviceUpdateField;
  baselineValue: string | null;
  requestedValue: string | null;
}
interface PlannerTarget {
  operationNumber: number;
  entityId: string;
  serialNumber: string;
  orgUnitPath: string;
  observedValue: string | null;
  requestedValue: string | null;
  fields: PlannerField[];
}

/** The preview actions of the one import job (IMP-2 addendum section 2.2). */
const IMPORT_PREVIEW_ACTIONS = [
  'annotated-location',
  'disable',
  'reenable',
  'deprovision',
] as const;
type ImportPreviewAction = (typeof IMPORT_PREVIEW_ACTIONS)[number];

/** One item of the one import job (IMP-2 addendum section 2.2). */
interface PlannerImportItem {
  operationNumber: number;
  entityId: string;
  serialNumber: string;
  orgUnitPath: string;
  fields: PlannerField[];
  /** The observed status of a status item, at the item level. A field item carries none. */
  baselineValue?: string | null;
  /** The requested status of a status item, at the item level. A field item carries none. */
  requestedValue?: string | null;
  /** The status action of a status item. A field item carries none. */
  statusAction?: DeviceStatusAction;
  /** The Google reason of a Deprovision item, and no other status item. */
  deprovisionReason?: DeprovisionReason;
}

const stringOf = (row: Record<string, unknown>, key: string): string =>
  row[key] as string;
const nullableString = (
  row: Record<string, unknown>,
  key: string,
): string | null => (row[key] === null ? null : (row[key] as string));

export class JobPlanner {
  private readonly storage: PlannerStorage;

  constructor(storage: PlannerStorage) {
    this.storage = storage;
  }

  /**
   * Plan one confirmed preview. Every row lands through `cc.create_job_plan`, and
   * `cc.drop_confirmed_preview_targets` runs last, in the caller's transaction, unless the caller
   * keeps the targets for its import link. A throw leaves the caller to roll back and pass
   * `options.staged` to `discardStaged`.
   *
   * `options.staged` collects the files this call staged as they land, so the caller holds them
   * when the call throws. The result carries the same list.
   */
  async plan(
    client: PlannerQueryClient,
    input: JobPlannerInput,
    options: JobPlanOptions = {},
  ): Promise<JobPlan> {
    const staged = options.staged ?? [];
    const settings = await this.one(
      client,
      'SELECT cc.job_settings($1) AS settings',
      [input.customerId],
    );
    const batchSize = Number(
      (settings['settings'] as Record<string, unknown>)['jobBatchSize'],
    );
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
      throw new JobPlannerError(
        'plan-invalid',
        'The job batch size is invalid.',
      );
    const preview = await this.one(
      client,
      `SELECT preview_id,customer_id,created_by,action,action_version,manifest_digest,job_id
        FROM cc.device_update_previews WHERE preview_id=$1 AND customer_id=$2`,
      [input.previewId, input.customerId],
    );
    if (
      preview['preview_id'] === undefined ||
      preview['customer_id'] !== input.customerId
    )
      throw new JobPlannerError(
        'preview-not-found',
        'The preview does not exist.',
      );
    if (preview['job_id'] !== null)
      throw new JobPlannerError(
        'preview-confirmed',
        'The preview already holds a job.',
      );
    const action = stringOf(preview, 'action');
    const actionVersion = Number(preview['action_version']);
    const requester = stringOf(preview, 'created_by');
    const digest = preview['manifest_digest'];
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
      throw new JobPlannerError(
        'preview-unsealed',
        'The preview holds no sealed digest.',
      );
    const changes = this.changes(
      await this.rows(
        client,
        `SELECT field,mode,value FROM cc.device_update_changes WHERE preview_id=$1
          ORDER BY array_position($2::text[],field)`,
        [input.previewId, FIELD_ORDER],
      ),
    );
    const targetRows = await this.rows(
      client,
      `SELECT t.ordinal,t.device_id,t.serial_number,t.org_unit_path,t.observed_value
        FROM cc.device_update_preview_targets t
        WHERE t.preview_id=$1 AND t.disposition='eligible' ORDER BY t.ordinal`,
      [input.previewId],
    );
    if (targetRows.length === 0)
      throw new JobPlannerError(
        'nothing-to-update',
        'The preview holds no eligible target.',
      );
    const fieldRows = await this.rows(
      client,
      `SELECT f.ordinal,f.field,f.baseline_value,f.requested_value
        FROM cc.device_update_target_fields f
        JOIN cc.device_update_preview_targets t
          ON t.preview_id=f.preview_id AND t.ordinal=f.ordinal
        WHERE f.preview_id=$1 AND t.disposition='eligible' AND f.disposition='eligible'
        ORDER BY f.ordinal,array_position($2::text[],f.field)`,
      [input.previewId, FIELD_ORDER],
    );
    const targets = this.targets(action, targetRows, fieldRows);
    // The job ID exists before the first stage, because every file names it (section 3).
    const jobId = randomUUID();
    const files: PlannerStagedArtifact[] = [];
    const batches: PlannedJobBatch[] = [];
    const batchCount = Math.ceil(targets.length / batchSize);
    for (let batch = 0; batch < batchCount; batch += 1) {
      const items = targets.slice(batch * batchSize, (batch + 1) * batchSize);
      const descriptor = await this.storage.storeJsonStreamWithin(
        client,
        this.inputFile(jobId, batch, items),
        JOB_PLAN_INPUT_MAX_BYTES,
      );
      files.push(descriptor);
      staged.push(descriptor);
      batches.push({
        batch,
        firstItem: batch * batchSize + 1,
        itemCount: items.length,
        inputArtifactId: descriptor.artifactId,
      });
    }
    const manifest: JobBatchManifest = {
      schemaVersion: 1,
      jobId,
      action: action as JobBatchManifest['action'],
      actionVersion,
      changes,
      requester,
      confirmer: input.confirmerId,
      digest,
      batchSize,
      inputArtifactIds: batches.map((batch) => batch.inputArtifactId),
    };
    const manifestFile = await this.storage.storeJsonStreamWithin(
      client,
      this.manifestFile(manifest),
      JOB_PLAN_MANIFEST_MAX_BYTES,
    );
    files.push(manifestFile);
    staged.push(manifestFile);
    const written = await this.one(
      client,
      `SELECT cc.create_job_plan($1::text,$2::uuid,$3::uuid,$4::uuid,$5::integer,$6::uuid,
        $7::text,$8::integer,$9::jsonb) AS result`,
      [
        input.customerId,
        input.previewId,
        jobId,
        input.confirmerId,
        input.permissionVersion,
        input.correlationId,
        manifestFile.artifactId,
        batchSize,
        JSON.stringify(batches),
      ],
    );
    const result = written['result'] as Record<string, unknown>;
    // Section 3 step 4: the confirmed preview targets leave last, in the same transaction. Execute
    // keeps them for its link and drops every preview of the plan after that link.
    if (options.keepPreviewTargets !== true)
      await client.query(
        'SELECT cc.drop_confirmed_preview_targets($1::jsonb) AS result',
        [JSON.stringify([input.previewId])],
      );
    return {
      jobId,
      displayId: String(result['displayId']),
      batchSize,
      batchCount,
      targetCount: targets.length,
      batches,
      manifestArtifactId: manifestFile.artifactId,
      files,
    };
  }

  /**
   * Plan the one import job of an Execute (IMP-2 addendum sections 2.1 to 2.3 and 3). One call reads
   * the eligible targets of every preview in one order, stages one batch input file per batch and
   * the job manifest, and writes the header, the detail row, and the batch rows through
   * `cc.create_import_job_plan`. The preview targets stay for the caller's import link, which runs
   * before the caller's one drop. A throw leaves the caller to roll back and pass `options.staged`
   * to `discardStaged`.
   */
  async planImport(
    client: PlannerQueryClient,
    input: ImportPlannerInput,
    options: JobPlanOptions = {},
  ): Promise<JobImportPlan> {
    const staged = options.staged ?? [];
    const settings = await this.one(
      client,
      'SELECT cc.job_settings($1) AS settings',
      [input.customerId],
    );
    const batchSize = Number(
      (settings['settings'] as Record<string, unknown>)['jobBatchSize'],
    );
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
      throw new JobPlannerError(
        'plan-invalid',
        'The job batch size is invalid.',
      );
    if (input.previewIds.length < 1 || input.previewIds.length > 7)
      throw new JobPlannerError(
        'plan-invalid',
        'The import plan holds one to seven previews.',
      );
    const previewRows = await this.rows(
      client,
      `SELECT p.preview_id,p.customer_id,p.created_by,p.action,p.deprovision_reason,
        p.action_version,p.manifest_digest,p.job_id
      FROM cc.device_update_previews p
      WHERE p.preview_id=ANY($1::uuid[]) AND p.customer_id=$2
      ORDER BY array_position($1::uuid[],p.preview_id)`,
      [input.previewIds, input.customerId],
    );
    if (previewRows.length !== input.previewIds.length)
      throw new JobPlannerError(
        'preview-not-found',
        'The preview does not exist.',
      );
    const previews: JobBatchPreview[] = [];
    for (const preview of previewRows) {
      const action = stringOf(preview, 'action');
      if (!IMPORT_PREVIEW_ACTIONS.includes(action as ImportPreviewAction))
        throw new JobPlannerError(
          'plan-invalid',
          'The preview action belongs to no import job.',
        );
      if (preview['job_id'] !== null)
        throw new JobPlannerError(
          'preview-confirmed',
          'The preview already holds a job.',
        );
      const digest = preview['manifest_digest'];
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
        throw new JobPlannerError(
          'preview-unsealed',
          'The preview holds no sealed digest.',
        );
      previews.push({
        previewId: stringOf(preview, 'preview_id'),
        action: action as ImportPreviewAction,
        reason:
          preview['deprovision_reason'] === null
            ? null
            : (preview['deprovision_reason'] as DeprovisionReason),
        digest,
      });
    }
    const targetRows = await this.rows(
      client,
      `SELECT t.preview_id,t.ordinal,t.device_id,t.serial_number,t.org_unit_path,t.observed_value,
        p.action,p.deprovision_reason
      FROM cc.device_update_preview_targets t
      JOIN cc.device_update_previews p ON p.preview_id=t.preview_id
      WHERE t.preview_id=ANY($1::uuid[]) AND p.customer_id=$2 AND t.disposition='eligible'
      ORDER BY t.device_id COLLATE "C",
        CASE WHEN p.action='annotated-location' THEN 0 ELSE 1 END,
        t.preview_id,t.ordinal`,
      [input.previewIds, input.customerId],
    );
    if (targetRows.length === 0)
      throw new JobPlannerError(
        'nothing-to-update',
        'The preview holds no eligible target.',
      );
    const fieldRows = await this.rows(
      client,
      `SELECT f.preview_id,f.ordinal,f.field,f.baseline_value,f.requested_value
      FROM cc.device_update_target_fields f
      JOIN cc.device_update_preview_targets t
        ON t.preview_id=f.preview_id AND t.ordinal=f.ordinal
      WHERE f.preview_id=ANY($1::uuid[]) AND t.disposition='eligible' AND f.disposition='eligible'
      ORDER BY f.preview_id,f.ordinal,array_position($2::text[],f.field)`,
      [input.previewIds, FIELD_ORDER],
    );
    const items = this.importItems(targetRows, fieldRows);
    // The job ID exists before the first stage, because every file names it.
    const jobId = randomUUID();
    const files: PlannerStagedArtifact[] = [];
    const batches: PlannedJobBatch[] = [];
    const batchCount = Math.ceil(items.length / batchSize);
    for (let batch = 0; batch < batchCount; batch += 1) {
      const batchItems = items.slice(
        batch * batchSize,
        (batch + 1) * batchSize,
      );
      const descriptor = await this.storage.storeJsonStreamWithin(
        client,
        this.importInputFile(jobId, batch, batchItems),
        JOB_PLAN_INPUT_MAX_BYTES,
      );
      files.push(descriptor);
      staged.push(descriptor);
      batches.push({
        batch,
        firstItem: batch * batchSize + 1,
        itemCount: batchItems.length,
        inputArtifactId: descriptor.artifactId,
      });
    }
    // The manifest names the sealed previews in the order of the confirmation calls. Its digest is
    // the SHA-256 of the preview digests in that order (IMP-2 addendum section 14 E3).
    const manifest: JobBatchManifest = {
      schemaVersion: 1,
      jobId,
      action: 'import-changes',
      actionVersion: 1,
      changes: [],
      requester: stringOf(
        previewRows[0] as Record<string, unknown>,
        'created_by',
      ),
      confirmer: input.confirmerId,
      digest: createHash('sha256')
        .update(previews.map((preview) => preview.digest).join(''))
        .digest('hex'),
      batchSize,
      inputArtifactIds: batches.map((batch) => batch.inputArtifactId),
      previews,
    };
    const manifestFile = await this.storage.storeJsonStreamWithin(
      client,
      this.manifestFile(manifest),
      JOB_PLAN_MANIFEST_MAX_BYTES,
    );
    files.push(manifestFile);
    staged.push(manifestFile);
    const written = await this.one(
      client,
      `SELECT cc.create_import_job_plan($1::text,$2::jsonb,$3::uuid,$4::uuid,$5::integer,
        $6::uuid,$7::text,$8::integer,$9::jsonb) AS result`,
      [
        input.customerId,
        JSON.stringify(input.previewIds),
        jobId,
        input.confirmerId,
        input.permissionVersion,
        input.correlationId,
        manifestFile.artifactId,
        batchSize,
        JSON.stringify(batches),
      ],
    );
    const result = written['result'] as Record<string, unknown>;
    return {
      jobId,
      displayId: String(result['displayId']),
      batchSize,
      batchCount,
      targetCount: items.length,
      deviceCount: Number(result['deviceCount']),
      batches,
      manifestArtifactId: manifestFile.artifactId,
      files,
      previews,
    };
  }

  /**
   * The items of the one import job, in the order of the link: the device ID in `COLLATE "C"`
   * order, and the field target before the status target (IMP-2 addendum section 2.3). One field
   * target becomes one field item. One status target becomes one status item with its action, its
   * request, and the reason of a Deprovision.
   */
  private importItems(
    targetRows: readonly Record<string, unknown>[],
    fieldRows: readonly Record<string, unknown>[],
  ): PlannerImportItem[] {
    const fieldsByTarget = new Map<string, PlannerField[]>();
    for (const row of fieldRows) {
      const key = `${stringOf(row, 'preview_id')}\u0000${String(row['ordinal'])}`;
      const fields = fieldsByTarget.get(key) ?? [];
      fields.push({
        field: stringOf(row, 'field') as DeviceUpdateField,
        baselineValue: nullableString(row, 'baseline_value'),
        requestedValue: nullableString(row, 'requested_value'),
      });
      fieldsByTarget.set(key, fields);
    }
    return targetRows.map((row, index) => {
      const action = stringOf(row, 'action');
      const key = `${stringOf(row, 'preview_id')}\u0000${String(row['ordinal'])}`;
      const item: PlannerImportItem = {
        operationNumber: index + 1,
        entityId: stringOf(row, 'device_id'),
        serialNumber: stringOf(row, 'serial_number'),
        orgUnitPath: stringOf(row, 'org_unit_path'),
        fields: fieldsByTarget.get(key) ?? [],
      };
      if (action === 'annotated-location') return item;
      const statusAction = action as DeviceStatusAction;
      return {
        ...item,
        baselineValue: nullableString(row, 'observed_value'),
        requestedValue: STATUS_REQUEST[statusAction] ?? null,
        statusAction,
        ...(statusAction === 'deprovision'
          ? {
              deprovisionReason: row['deprovision_reason'] as DeprovisionReason,
            }
          : {}),
      };
    });
  }

  /** One batch input file of the one import job (IMP-2 addendum section 2.2). */
  private async *importInputFile(
    jobId: string,
    batch: number,
    items: readonly PlannerImportItem[],
  ): AsyncIterable<Buffer> {
    let chunk = `{"schemaVersion":1,"jobId":${JSON.stringify(jobId)},"batch":${batch},"items":[`;
    for (const [index, item] of items.entries()) {
      chunk += `${index === 0 ? '' : ','}${JSON.stringify(item)}`;
      if (chunk.length >= 262_144) {
        yield Buffer.from(chunk);
        chunk = '';
      }
    }
    yield Buffer.from(`${chunk}]}\n`);
  }

  private changes(
    rows: readonly Record<string, unknown>[],
  ): DeviceUpdateChange[] {
    return rows
      .map((row) => {
        const field = stringOf(row, 'field') as DeviceUpdateChange['field'];
        const mode = stringOf(row, 'mode') as DeviceUpdateChange['mode'];
        const value = row['value'];
        return value === null
          ? { field, mode }
          : { field, mode, value: String(value) };
      })
      .sort(
        (left, right) =>
          FIELD_ORDER.indexOf(left.field) - FIELD_ORDER.indexOf(right.field),
      );
  }

  /** The eligible targets, in ordinal order, with their eligible field rows in contract order. */
  private targets(
    action: string,
    targetRows: readonly Record<string, unknown>[],
    fieldRows: readonly Record<string, unknown>[],
  ): PlannerTarget[] {
    const byOrdinal = new Map<unknown, PlannerTarget>();
    const targets = targetRows.map((row, index) => {
      const target: PlannerTarget = {
        operationNumber: index + 1,
        entityId: stringOf(row, 'device_id'),
        serialNumber: stringOf(row, 'serial_number'),
        orgUnitPath: stringOf(row, 'org_unit_path'),
        observedValue: nullableString(row, 'observed_value'),
        requestedValue: STATUS_REQUEST[action] ?? null,
        fields: [],
      };
      byOrdinal.set(row['ordinal'], target);
      return target;
    });
    if (action === 'annotated-location')
      for (const row of fieldRows) {
        const target = byOrdinal.get(row['ordinal']);
        if (target === undefined) continue;
        target.fields.push({
          field: stringOf(row, 'field') as DeviceUpdateField,
          baselineValue: nullableString(row, 'baseline_value'),
          requestedValue: nullableString(row, 'requested_value'),
        });
      }
    for (const target of targets)
      target.fields.sort(
        (left, right) =>
          FIELD_ORDER.indexOf(left.field) - FIELD_ORDER.indexOf(right.field),
      );
    return targets;
  }

  /**
   * One batch input file (section 2.5). The writer joins the parts into 256 KiB chunks, because one
   * write call per item costs more than the bytes.
   */
  private async *inputFile(
    jobId: string,
    batch: number,
    items: readonly PlannerTarget[],
  ): AsyncIterable<Buffer> {
    let chunk = `{"schemaVersion":1,"jobId":${JSON.stringify(jobId)},"batch":${batch},"items":[`;
    for (const [index, item] of items.entries()) {
      const head = {
        operationNumber: item.operationNumber,
        entityId: item.entityId,
        serialNumber: item.serialNumber,
        orgUnitPath: item.orgUnitPath,
      };
      const value =
        item.fields.length > 0
          ? { ...head, fields: item.fields }
          : {
              ...head,
              fields: [],
              baselineValue: item.observedValue,
              requestedValue: item.requestedValue,
            };
      chunk += `${index === 0 ? '' : ','}${JSON.stringify(value)}`;
      if (chunk.length >= 262_144) {
        yield Buffer.from(chunk);
        chunk = '';
      }
    }
    yield Buffer.from(`${chunk}]}\n`);
  }

  /** The job manifest of section 2.5. It is small, so one write holds it. */
  private async *manifestFile(
    manifest: JobBatchManifest,
  ): AsyncIterable<Buffer> {
    yield Buffer.from(`${JSON.stringify(manifest)}\n`);
  }

  private async one(
    client: PlannerQueryClient,
    text: string,
    values: readonly unknown[],
  ): Promise<Record<string, unknown>> {
    const rows = await this.rows(client, text, values);
    return rows[0] ?? {};
  }

  private async rows(
    client: PlannerQueryClient,
    text: string,
    values: readonly unknown[],
  ): Promise<Record<string, unknown>[]> {
    const result = await client.query(text, [...values]);
    return result.rows;
  }
}
