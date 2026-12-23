import {
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  DEVICE_ACTION_PHRASES,
  JOB_RESULT_FILE_LIMITS,
  deviceImportExecuteAnswerSchema,
  deviceImportJobReceiptSchema,
  deviceImportNotRunReasonSchema,
  type DeprovisionReason,
  type DeviceImportExecuteAnswer,
  type DeviceImportExecuteRequest,
  type DeviceImportJobReceipt,
  type DeviceImportNotRunReason,
  type DeviceStatusAction,
  type DeviceSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  actionTargets,
  statusExclusion,
  type ActionPreviewTarget,
} from './device-actions';
import { editPreviewTargets, type PreviewTarget } from './device-updates';
import { DEVICE_IMPORT_ACTIONS } from './device-imports';
import {
  importNotRunCounts,
  importPlanAnswer,
  loadImportApplyFacts,
  readImportJobSchema,
  readImportValidationBatch,
  readProposedLineCounts,
  storeFaultOf,
  type ChangeLineValue,
  type ImportFiles,
  type QueryClient,
  type StoredImportJob,
  type ValidateBatchValue,
} from './device-imports';
import {
  DefiniteOrchestrationUnavailable,
  type JobCreation,
  type JobStart,
  type JobStartInput,
} from '../jobs/job-start';
import { readExecutionImportOutputs } from '../jobs/job-execution-reads';
import { jobTargetPaths } from '../jobs/job-target-paths';

/**
 * Execute of one import plan
 * (`docs/superpowers/specs/2026-10-28-device-export-import-design.md`, section 7, slice 9c).
 * One transaction reads the new-model IMP job and its plan, checks the phrase, locks the plan, and
 * builds the CHG jobConfig from the `validateRows` batchResults files. Every change then lives in
 * files: PostgreSQL holds only the job row, its execution state, and the plan row.
 */

/** The `cc.read_import_job` call of Execute (slice 9c scope item 6.1). */
const readImportJobSql =
  'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result';

/** The plan lock of Execute (slice 9c scope item 3). */
const lockImportPlanSql =
  'SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[]) AS result';

/** The plan write of Execute (slice 9c scope item 3). */
const executeImportPlanSql =
  'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result';

/** One batch of device rows, read in one query (guard G19). */
const batchDevicesSql = `SELECT device_id,serial_number,org_unit_path,annotated_location,asset_tag,
  annotated_user,notes,status,status_observed_at,last_entity_sync,removed_at
  FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])`;

/** The job settings call of the confirm switch. */
const settingsSql = 'SELECT cc.job_settings($1) AS result';

/** The widest created time of the capacity check (job-start.ts). */
const CAPACITY_CREATED_ON = '1970-01-01T00:00:00.000Z';

/** The apply job pointer of an executed plan, as `cc.lock_import_plan` answers it. */
const applyPointerSchema = z.object({
  jobId: z.uuid(),
  displayId: z.string().min(1),
  targetCount: z.number().int().min(0),
});

export interface ExecuteDatabase {
  connection: QueryClient;
  transaction<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
}

/** One Execute service: the clock of the plan status answer. */
export interface DeviceImportExecuteOptions {
  /** Monotonic milliseconds of the plan status answer. */
  clock?: () => number;
}

/** One change that Execute leaves out of its items, with its reason. */
interface Disposition {
  ordinal: number;
  reason: DeviceImportNotRunReason;
}

/** One eligible status target of one batch, with its device and its cached status. */
interface StatusTarget {
  target: ActionPreviewTarget;
  action: DeviceStatusAction;
  reason: DeprovisionReason | null;
}

/** The split of one batch: what conflicts, what cannot run, and what each target receives. */
interface PageSplit {
  devices: number;
  conflicts: string[];
  dispositions: Disposition[];
  edits: PreviewTarget[];
  statuses: StatusTarget[];
}

/** The CHG input of one freshly executed plan and the answer of the request. */
interface ExecutedPlanOutcome {
  answer: DeviceImportExecuteAnswer;
  creation: JobCreation | null;
  start: JobStartInput | null;
}

/** The collected CHG jobConfig data of one plan. */
interface CollectedApply {
  devices: Record<string, Record<string, unknown>>[];
  recorded: Record<
    string,
    { orgUnitPath: string | null; serialNumber: string | null }
  >;
  notRun: Record<string, Record<string, DeviceImportNotRunReason>>;
  counts: { conflicts: number; excluded: number };
  targetPaths: string[] | null;
}

interface RecordedDeviceValue {
  orgUnitPath: string | null;
  serialNumber: string | null;
}

/** One text value, or null for a column that holds no value. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Whether the session holds one of the required actions of Execute with `scoped` coverage. Such a
 * session must compare the current path of each device with its validated path.
 */
function holdsScopedAction(
  session: SessionResponse,
  permissions: readonly string[],
): boolean {
  const required = new Set<string>([...DEVICE_IMPORT_ACTIONS, ...permissions]);
  return (session.identity.assetCoverage ?? []).some(
    (entry) => required.has(entry.action) && entry.coverage === 'scoped',
  );
}

/** The status reason of one change, or null for an eligible target. */
function notRunReason(reason: string): DeviceImportNotRunReason {
  return deviceImportNotRunReasonSchema.parse(reason);
}

/** The device row of one change row, in the shape that the builders read. */
function deviceOf(row: Record<string, unknown>): Record<string, unknown> {
  return {
    device_id: row['device_id'],
    serial_number: row['serial_number'],
    org_unit_path: row['org_unit_path'],
    annotated_location: row['annotated_location'],
    asset_tag: row['asset_tag'],
    annotated_user: row['annotated_user'],
    notes: row['notes'],
    status: row['status'],
    status_observed_at: row['status_observed_at'],
    last_entity_sync: row['last_entity_sync'],
    removed_at: row['removed_at'],
  };
}

/** Split one batch into conflicts, exclusions, and the targets of each change (section 7, 5 to 8). */
export function planPage(rows: readonly Record<string, unknown>[]): PageSplit {
  const byDevice = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const deviceId = String(row['device_id']);
    const device = byDevice.get(deviceId);
    if (device) device.push(row);
    else byDevice.set(deviceId, [row]);
  }
  const split: PageSplit = {
    devices: byDevice.size,
    conflicts: [],
    dispositions: [],
    edits: [],
    statuses: [],
  };
  for (const [deviceId, deviceRows] of byDevice) {
    const first = deviceRows[0] as Record<string, unknown>;
    const open = deviceRows.filter(
      (row) => row['not_run_reason'] == null && row['linked_job_id'] == null,
    );
    if (open.length === 0) continue;
    // A device that left the inventory keeps no preview and no job (design section 3).
    if (first['found_device_id'] == null || first['removed_at'] != null) {
      for (const row of open)
        split.dispositions.push({
          ordinal: Number(row['ordinal']),
          reason: 'removed',
        });
      continue;
    }
    const device = deviceOf(first);
    const fieldRows = open.filter((row) => row['change_type'] === 'field');
    if (fieldRows.length > 0) {
      // One row per field, in ordinal order, with the value that validation compared (section 7, 7).
      const seen = new Set<string>();
      const edits = fieldRows
        .slice()
        .sort(
          (left, right) => Number(left['ordinal']) - Number(right['ordinal']),
        )
        .filter((row) => {
          const field = String(row['field']);
          if (seen.has(field)) return false;
          seen.add(field);
          return true;
        })
        .map((row) => ({
          deviceId,
          field: row['field'] as PreviewTarget['fields'][number]['field'],
          mode: row['mode'] as 'replace' | 'clear' | 'move',
          ...(row['mode'] === 'clear'
            ? {}
            : { value: String(row['new_value']) }),
          baselineValue: textOrNull(row['current_value']),
        }));
      const target = editPreviewTargets([device], edits)[0] as PreviewTarget;
      if (target.disposition === 'conflict') {
        // One conflict row makes the device a conflict device, and the preview never confirms it.
        split.conflicts.push(deviceId);
        continue;
      }
      if (target.disposition === 'excluded') {
        for (const row of open)
          split.dispositions.push({
            ordinal: Number(row['ordinal']),
            reason: 'removed',
          });
        continue;
      }
      for (const row of fieldRows) {
        const field = target.fields.find((one) => one.field === row['field']);
        if (!field || field.disposition === 'unchanged')
          split.dispositions.push({
            ordinal: Number(row['ordinal']),
            reason: 'no-change-needed',
          });
      }
      if (target.disposition === 'eligible') split.edits.push(target);
    }
    for (const row of open) {
      if (row['change_type'] !== 'status') continue;
      const action = row['status_action'] as DeviceStatusAction;
      const exclusion = statusExclusion(action, textOrNull(row['status']));
      if (exclusion !== null) {
        split.dispositions.push({
          ordinal: Number(row['ordinal']),
          reason: notRunReason(exclusion),
        });
        continue;
      }
      split.statuses.push({
        action,
        reason: (row['deprovision_reason'] as DeprovisionReason | null) ?? null,
        target: actionTargets([device], action)[0] as ActionPreviewTarget,
      });
    }
  }
  return split;
}

/** One change line as a `planPage` row, with the cache values of its device. */
function planRowOf(
  deviceId: string,
  ordinal: number,
  line: ChangeLineValue,
  device: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    device_id: deviceId,
    ordinal,
    change_type: line.changeType,
    field: line.changeType === 'field' ? (line.field ?? null) : null,
    mode: line.changeType === 'field' ? (line.mode ?? null) : null,
    status_action: line.changeType === 'status' ? (line.action ?? null) : null,
    deprovision_reason:
      line.changeType === 'status' ? (line.reason ?? null) : null,
    current_value: line.currentValue,
    new_value: line.newValue,
    not_run_reason: null,
    linked_job_id: null,
    found_device_id: device === undefined ? null : device['device_id'],
    serial_number:
      device === undefined ? null : (device['serial_number'] ?? null),
    org_unit_path:
      device === undefined ? null : (device['org_unit_path'] ?? null),
    annotated_location:
      device === undefined ? null : (device['annotated_location'] ?? null),
    asset_tag: device === undefined ? null : (device['asset_tag'] ?? null),
    annotated_user:
      device === undefined ? null : (device['annotated_user'] ?? null),
    notes: device === undefined ? null : (device['notes'] ?? null),
    status: device === undefined ? null : (device['status'] ?? null),
    status_observed_at:
      device === undefined ? null : (device['status_observed_at'] ?? null),
    last_entity_sync:
      device === undefined ? null : (device['last_entity_sync'] ?? null),
    removed_at: device === undefined ? null : (device['removed_at'] ?? null),
  };
}

/** The not-run reason key of one change line: its field name or `status`. */
function changeKeyOf(line: ChangeLineValue): string {
  return line.changeType === 'field' ? (line.field ?? '') : 'status';
}

/**
 * The results-file bound of one CHG start (scope item 6.7): each item is charged its success entry
 * plus one failure entry, because a two-part entry holds both (Ruling 6).
 */
export function importApplyResultsUpperBound(
  devices: readonly unknown[],
): number {
  let bytes = JOB_RESULT_FILE_LIMITS.envelopeBytes;
  for (const item of devices) {
    const text = JSON.stringify(item);
    bytes +=
      (text === undefined ? 0 : Buffer.byteLength(text, 'utf8')) +
      JOB_RESULT_FILE_LIMITS.successMetadataBytes +
      JOB_RESULT_FILE_LIMITS.failureEntryBytes;
  }
  return bytes;
}

export class DeviceImportExecute {
  private readonly database: ExecuteDatabase;
  private readonly jobStart: JobStart;
  private readonly files: ImportFiles;
  private readonly clock: () => number;

  constructor(
    database: ExecuteDatabase,
    jobStart: JobStart,
    files: ImportFiles,
    options: DeviceImportExecuteOptions = {},
  ) {
    this.database = database;
    this.jobStart = jobStart;
    this.files = files;
    this.clock = options.clock ?? (() => Date.now());
  }

  /** Run one SECURITY DEFINER function and return its JSON result. */
  private async call<T>(
    client: QueryClient,
    text: string,
    values: unknown[],
  ): Promise<T> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The device import execute function returned no result.');
    return row['result'] as T;
  }

  /**
   * Run the Execute transaction, then launch the created CHG job after the commit. A definite
   * start refusal removes the accepted row (Ruling 9), so the plan row leaves with it through the
   * foreign key and reads open at revision 1 again. An uncertain start keeps both and answers 503.
   */
  async execute(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    input: DeviceImportExecuteRequest,
    correlationId: string,
    permissions: readonly string[] = [],
  ): Promise<DeviceImportExecuteAnswer> {
    const outcome = await this.database.transaction((client) =>
      this.locked(
        client,
        session,
        current,
        displayId,
        input,
        correlationId,
        permissions,
      ),
    );
    if (outcome.creation !== null && outcome.start !== null) {
      try {
        await this.jobStart.launch(outcome.creation, outcome.start);
      } catch (error) {
        if (error instanceof DefiniteOrchestrationUnavailable)
          await this.abandon(
            outcome.creation.jobId,
            session.identity.id,
            session.identity.permissionVersion,
            current.customerId,
          );
        throw error;
      }
    }
    return outcome.answer;
  }

  /** Remove the accepted CHG row of a definite start refusal (Ruling 9). */
  private async abandon(
    jobId: string,
    actorId: string,
    permissionVersion: number,
    customerId: string,
  ): Promise<void> {
    try {
      await this.database.connection.query(
        'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
        [actorId, permissionVersion, customerId, jobId],
      );
    } catch {
      // The start fault is the answer. A kept row still names the job that failed to start.
    }
  }

  private async locked(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    input: DeviceImportExecuteRequest,
    correlationId: string,
    permissions: readonly string[],
  ): Promise<ExecutedPlanOutcome> {
    const actor = session.identity.id;
    const version = session.identity.permissionVersion;
    // Step 1: the new-model IMP job. A missing, invisible, or old-model job reads null here.
    const read =
      (
        await client.query(readImportJobSql, [
          actor,
          version,
          current.customerId,
          displayId,
        ])
      ).rows[0]?.['result'] ?? null;
    if (read === null) throw new NotFoundException({ reason: 'job-not-found' });
    const parsedJob = readImportJobSchema.safeParse(read);
    if (!parsedJob.success)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const job = parsedJob.data;
    // Step 2: a plan with a Deprovision needs the typed phrase, trimmed and compared exactly.
    let deprovision = false;
    if (job.execution !== null) {
      const outputs = await readExecutionImportOutputs(
        this.files,
        job.jobId,
        job.execution.executionId,
        job.execution.status,
      );
      deprovision = outputs !== null && outputs.changes.deprovision.length > 0;
    }
    if (
      deprovision &&
      (input.typedPhrase ?? '').trim() !== DEVICE_ACTION_PHRASES.deprovision
    )
      throw new UnprocessableEntityException({ reason: 'phrase-mismatch' });
    // Step 3: the plan lock.
    const locked = await this.call<Record<string, unknown>>(
      client,
      lockImportPlanSql,
      [
        actor,
        version,
        current.customerId,
        job.jobId,
        input.planId,
        input.planRevision,
        [...permissions],
      ],
    );
    const outcome = String(locked['outcome']);
    if (outcome === 'executed') return await this.storedOutcome(client, locked);
    if (outcome !== 'locked') await this.outcomeFault(client, locked);
    const executionId = job.execution?.executionId;
    if (executionId === undefined)
      throw new Error('The locked import plan holds no execution.');
    // Steps 4 and 5: read the validation files batch by batch and build the CHG input.
    const collected = await this.collectApply(
      client,
      current,
      job,
      executionId,
      holdsScopedAction(session, permissions),
    );
    // Step 6: no item keeps the plan open and creates no row or file.
    if (collected.devices.length === 0)
      throw new ConflictException({ reason: 'nothing-to-run' });
    const roundSize = await this.roundSizeOf(client, current.customerId);
    const start: JobStartInput = {
      session: {
        identity: { id: actor, permissionVersion: version },
      },
      customerId: current.customerId,
      type: 'deviceImportApply',
      options: {
        roundSize,
        import: {
          jobId: job.jobId,
          displayId: job.displayId,
          planId: input.planId,
        },
        notRun: collected.notRun,
      },
      data: { devices: collected.devices, recorded: collected.recorded },
      targetCount: collected.devices.length,
      action: 'apply-device-import',
      targetOrgUnitPaths: collected.targetPaths,
      correlationId,
    };
    // Step 7: the jobConfig and results caps, before the row.
    if (
      this.jobStart.jobConfigBytes(start, CAPACITY_CREATED_ON) >
        this.jobStart.maximumJobConfigBytes ||
      importApplyResultsUpperBound(collected.devices) >
        this.jobStart.maximumJobResultsBytes
    )
      throw new PayloadTooLargeException({ reason: 'selection-too-large' });
    // Step 8: the CHG row on the transaction client, then the plan row.
    const creation = await this.jobStart.create(client, start);
    const written = await this.call<Record<string, unknown>>(
      client,
      executeImportPlanSql,
      [
        actor,
        version,
        current.customerId,
        job.jobId,
        input.planId,
        input.planRevision,
        [...permissions],
        creation.jobId,
      ],
    );
    if (String(written['outcome']) !== 'executed')
      await this.outcomeFault(client, written);
    const receipt = deviceImportJobReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      action: 'apply-device-import',
      status: 'accepted',
      deviceCount: collected.devices.length,
    });
    const answer = deviceImportExecuteAnswerSchema.parse({
      plan: await importPlanAnswer(client, this.clock, written['plan']),
      receipts: [receipt],
      conflicts: collected.counts.conflicts,
      excluded: collected.counts.excluded,
    });
    return { answer, creation, start };
  }

  /** Map one refusal outcome of the plan functions to its built error. */
  private async outcomeFault(
    client: QueryClient,
    value: Record<string, unknown>,
  ): Promise<never> {
    const outcome = String(value['outcome']);
    if (outcome === 'scope-changed')
      throw new ConflictException({ reason: 'scope-changed' });
    if (outcome === 'conflict')
      throw new ConflictException({
        reason: 'plan-conflict',
        plan: await importPlanAnswer(client, this.clock, value['plan']),
      });
    if (outcome === 'expired')
      throw new GoneException({
        reason: 'plan-expired',
        plan: await importPlanAnswer(client, this.clock, value['plan']),
      });
    if (outcome === 'not-found')
      throw new NotFoundException({ reason: 'job-not-found' });
    if (outcome === 'forbidden')
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    throw new Error(`The import plan function returned ${outcome}.`);
  }

  /** The stored answer of a repeated Execute (Ruling 8): no second job and no second plan row. */
  private async storedOutcome(
    client: QueryClient,
    locked: Record<string, unknown>,
  ): Promise<ExecutedPlanOutcome> {
    const parsed = applyPointerSchema.safeParse(locked['applyJob']);
    if (!parsed.success)
      throw new Error('The executed import plan holds no apply job.');
    const apply = parsed.data;
    let counts: { conflicts: number; excluded: number };
    try {
      const facts = await loadImportApplyFacts(client, this.files, {
        jobId: apply.jobId,
        displayId: apply.displayId,
      });
      counts = importNotRunCounts(facts.notRun);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const receipt: DeviceImportJobReceipt = deviceImportJobReceiptSchema.parse({
      jobId: apply.jobId,
      displayId: apply.displayId,
      action: 'apply-device-import',
      status: 'accepted',
      deviceCount: apply.targetCount,
    });
    const answer = deviceImportExecuteAnswerSchema.parse({
      plan: await importPlanAnswer(client, this.clock, locked['plan']),
      receipts: [receipt],
      conflicts: counts.conflicts,
      excluded: counts.excluded,
    });
    return { answer, creation: null, start: null };
  }

  /** Read one job setting that the confirm switch freezes as `roundSize`. */
  private async roundSizeOf(
    client: QueryClient,
    customerId: string,
  ): Promise<number> {
    const settings = await this.call<Record<string, unknown>>(
      client,
      settingsSql,
      [customerId],
    );
    const roundSize = Number(settings['googleBatchLimit']);
    if (!Number.isInteger(roundSize) || roundSize < 1 || roundSize > 250)
      throw new Error('The job settings answer no Google batch limit.');
    return roundSize;
  }

  /**
   * Steps 4 and 5: read the `validateRows` files in batch order, read the `cc.devices` rows of
   * each batch in one query, and build the CHG items and `options.notRun`. One batch of lines is
   * in memory at a time, beside the growing CHG data (guard G19).
   */
  private async collectApply(
    client: QueryClient,
    current: DeviceSyncState,
    job: StoredImportJob,
    executionId: string,
    scoped: boolean,
  ): Promise<CollectedApply> {
    const counts = await readProposedLineCounts(
      this.files,
      job.jobId,
      executionId,
    );
    const items = new Map<string, Record<string, unknown>>();
    const recordedByDevice = new Map<string, RecordedDeviceValue>();
    const notRun = new Map<string, Map<string, DeviceImportNotRunReason>>();
    const order: string[] = [];
    const orderSeen = new Set<string>();
    const itemSeen = new Set<string>();
    for (let batch = 0; batch < counts.length; batch += 1) {
      const document = await readImportValidationBatch(
        this.files,
        job.jobId,
        executionId,
        batch,
      );
      if (document === null)
        throw new ServiceUnavailableException({
          reason: 'job-store-unavailable',
        });
      await this.addBatch(
        client,
        current,
        document,
        scoped,
        items,
        recordedByDevice,
        notRun,
        order,
        orderSeen,
        itemSeen,
      );
    }
    const itemIds: string[] = [];
    const devices: Record<string, Record<string, unknown>>[] = [];
    for (const deviceId of order) {
      const value = items.get(deviceId);
      if (value === undefined) continue;
      itemIds.push(deviceId);
      devices.push({ [deviceId]: value });
    }
    const recorded = Object.fromEntries(
      order.flatMap((deviceId) => {
        if (!items.has(deviceId)) return [];
        const value = recordedByDevice.get(deviceId);
        return value === undefined ? [] : [[deviceId, value]];
      }),
    );
    const moveDestinations: Record<string, unknown> = {};
    for (const deviceId of itemIds) {
      const entry = items.get(deviceId)!;
      if (!Object.hasOwn(entry, 'orgUnitPath')) continue;
      const change = entry['orgUnitPath'];
      moveDestinations[deviceId] =
        typeof change === 'object' && change !== null
          ? (change as Record<string, unknown>)['requested']
          : undefined;
    }
    const targetPaths = jobTargetPaths(itemIds, recorded, moveDestinations);
    const notRunJson: Record<
      string,
      Record<string, DeviceImportNotRunReason>
    > = {};
    for (const deviceId of order) {
      const changes = notRun.get(deviceId);
      if (changes === undefined || changes.size === 0) continue;
      const entry: Record<string, DeviceImportNotRunReason> = {};
      for (const [key, reason] of changes) entry[key] = reason;
      notRunJson[deviceId] = entry;
    }
    return {
      devices,
      recorded,
      notRun: notRunJson,
      counts: importNotRunCounts(notRun),
      targetPaths,
    };
  }

  /** Split one validation batch into eligible parts and not-run changes. */
  private async addBatch(
    client: QueryClient,
    current: DeviceSyncState,
    document: ValidateBatchValue,
    scoped: boolean,
    items: Map<string, Record<string, unknown>>,
    recordedByDevice: Map<string, RecordedDeviceValue>,
    notRun: Map<string, Map<string, DeviceImportNotRunReason>>,
    order: string[],
    orderSeen: Set<string>,
    itemSeen: Set<string>,
  ): Promise<void> {
    const deviceIds: string[] = [];
    const seen = new Set<string>();
    for (const item of document.success)
      for (const deviceId of Object.keys(item)) {
        if (!seen.has(deviceId)) {
          seen.add(deviceId);
          deviceIds.push(deviceId);
        }
        if (!orderSeen.has(deviceId)) {
          orderSeen.add(deviceId);
          order.push(deviceId);
        }
      }
    const devices = new Map<string, Record<string, unknown>>();
    if (deviceIds.length > 0) {
      const rows = (
        await client.query(batchDevicesSql, [current.customerId, deviceIds])
      ).rows;
      for (const row of rows) {
        const deviceId = String(row['device_id']);
        devices.set(deviceId, row);
        recordedByDevice.set(deviceId, {
          orgUnitPath: textOrNull(row['org_unit_path']),
          serialNumber: textOrNull(row['serial_number']),
        });
      }
    }
    const moved = new Set<string>();
    if (scoped) {
      for (const item of document.success)
        for (const [deviceId, value] of Object.entries(item)) {
          const currentPath = textOrNull(
            devices.get(deviceId)?.['org_unit_path'] ?? null,
          );
          if (currentPath !== value.orgUnitPath) moved.add(deviceId);
        }
    }
    const rows: Record<string, unknown>[] = [];
    const linesByOrdinal = new Map<number, { deviceId: string; key: string }>();
    const keysByDevice = new Map<string, string[]>();
    let ordinal = 0;
    for (const item of document.success)
      for (const [deviceId, value] of Object.entries(item)) {
        const device = devices.get(deviceId);
        for (const line of value.lines) {
          const index = ordinal;
          ordinal += 1;
          const key = changeKeyOf(line);
          const keys = keysByDevice.get(deviceId) ?? [];
          if (!keys.includes(key)) keys.push(key);
          keysByDevice.set(deviceId, keys);
          if (moved.has(deviceId)) continue;
          linesByOrdinal.set(index, { deviceId, key });
          rows.push(planRowOf(deviceId, index, line, device));
        }
      }
    const setNotRun = (
      deviceId: string,
      key: string,
      reason: DeviceImportNotRunReason,
    ): void => {
      const changes =
        notRun.get(deviceId) ?? new Map<string, DeviceImportNotRunReason>();
      changes.set(key, reason);
      notRun.set(deviceId, changes);
    };
    for (const deviceId of moved)
      for (const key of keysByDevice.get(deviceId) ?? [])
        setNotRun(deviceId, key, 'changed-after-validation');
    const split = planPage(rows);
    for (const disposition of split.dispositions) {
      const info = linesByOrdinal.get(disposition.ordinal);
      if (info === undefined)
        throw new Error('The plan split named an unknown change ordinal.');
      setNotRun(info.deviceId, info.key, disposition.reason);
    }
    // One conflicting field makes every change of its device `changed-after-validation`.
    for (const deviceId of split.conflicts)
      for (const key of keysByDevice.get(deviceId) ?? [])
        setNotRun(deviceId, key, 'changed-after-validation');
    for (const edit of split.edits) {
      const entry = items.get(edit.deviceId) ?? {};
      for (const field of edit.fields) {
        if (field.disposition !== 'eligible') continue;
        entry[field.field] = {
          before: field.observedValue,
          requested: field.requestedValue,
        };
      }
      items.set(edit.deviceId, entry);
    }
    for (const status of split.statuses) {
      const deviceId = status.target.deviceId;
      const entry = items.get(deviceId) ?? {};
      entry['status'] = {
        before: status.target.observedStatus,
        action: status.action,
        reason: status.reason,
      };
      items.set(deviceId, entry);
    }
    for (const deviceId of deviceIds) {
      if (!items.has(deviceId) || itemSeen.has(deviceId)) continue;
      itemSeen.add(deviceId);
    }
  }
}
