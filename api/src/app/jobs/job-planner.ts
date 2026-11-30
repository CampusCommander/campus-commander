import {
  DEVICE_UPDATE_FIELD_ORDER,
  JOB_BATCH_FILE_LIMITS,
  deviceUpdateModeSchema,
  jobBatchActionSchema,
  type DeviceUpdateChange,
  type DeviceUpdateField,
  type JobBatchManifest,
} from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';

/**
 * The planner of the fan-out addendum section 3. It reads the eligible preview targets, stages one
 * batch input file per job batch and the job manifest, writes the job through
 * `cc.create_job_plan`, and drops the confirmed preview targets last.
 *
 * Card B9 calls it inside the confirm transaction. No module registers it and no route calls it.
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

/** One pending job batch, as the writer inserts it (section 2.2). */
export interface PlannedJobBatch {
  batch: number;
  firstItem: number;
  itemCount: number;
  inputArtifactId: string;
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

/** The largest number of eligible targets that a preview selects. */
const MAX_TARGETS = 100_000;
/** The largest decimal encoding of a PostgreSQL `integer` column: 2,147,483,647. */
const INTEGER_MAX_DIGITS = 10;
const MAX_TARGET_DIGITS = String(MAX_TARGETS).length;
/** The batch indices run from 0 to one less than the batch count, at one item per batch. */
const MAX_BATCH_DIGITS = String(MAX_TARGETS - 1).length;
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

/** One field entry with both values at their largest. A null value encodes smaller. */
const FIELD_ENTRY_MAX_BYTES =
  '{"field":'.length +
  encodedStringMaxBytes(LONGEST_FIELD_UNITS) +
  ',"baselineValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  ',"requestedValue":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.valueUnits) +
  '}'.length;
/** The fields array of one update item at its largest. */
const FIELDS_MAX_BYTES =
  ',"fields":['.length +
  FIELD_COUNT * FIELD_ENTRY_MAX_BYTES +
  (FIELD_COUNT - 1) +
  ']'.length;
/** One input item at its largest: every field, every value, and the widest identifiers. */
const INPUT_ITEM_MAX_BYTES =
  '{"operationNumber":'.length +
  MAX_TARGET_DIGITS +
  ',"entityId":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.entityIdUnits) +
  ',"serialNumber":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.serialNumberUnits) +
  ',"orgUnitPath":'.length +
  encodedStringMaxBytes(JOB_BATCH_FILE_LIMITS.pathUnits) +
  FIELDS_MAX_BYTES +
  '}'.length;
/**
 * The largest batch input file: the envelope, every item of the batch at its largest, and the
 * commas between the items, all in UTF-8 after JSON escaping.
 */
export const JOB_PLAN_INPUT_MAX_BYTES =
  '{"schemaVersion":1,"jobId":'.length +
  encodedStringMaxBytes(36) +
  ',"batch":'.length +
  MAX_BATCH_DIGITS +
  ',"items":['.length +
  JOB_BATCH_FILE_LIMITS.itemsPerBatch * INPUT_ITEM_MAX_BYTES +
  (JOB_BATCH_FILE_LIMITS.itemsPerBatch - 1) +
  ']}\n'.length;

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
 * The largest job manifest: the envelope, every change at its largest, and one artifact ID per
 * batch at the largest width the file schema permits, in UTF-8 after JSON escaping.
 */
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
   * `cc.drop_confirmed_preview_targets` runs last, in the caller's transaction. A throw leaves the
   * caller to roll back and pass `staged` to `discardStaged`.
   *
   * `staged` collects the files this call staged as they land, so the caller holds them when the
   * call throws. The result carries the same list.
   */
  async plan(
    client: PlannerQueryClient,
    input: JobPlannerInput,
    staged: PlannerStagedArtifact[] = [],
  ): Promise<JobPlan> {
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
    // Section 3 step 4: the confirmed preview targets leave last, in the same transaction.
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

  /** The frozen changes, in contract order, in the shape of the preview manifest. */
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
