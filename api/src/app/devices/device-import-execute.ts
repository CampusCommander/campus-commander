import {
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  DEVICE_ACTION_PHRASES,
  deviceImportExecuteAnswerSchema,
  deviceImportJobReceiptSchema,
  deviceImportNotRunReasonSchema,
  type DeprovisionReason,
  type DeviceAction,
  type DeviceImportExecuteAnswer,
  type DeviceImportExecuteRequest,
  type DeviceImportJobReceipt,
  type DeviceImportNotRunReason,
  type DeviceStatusAction,
  type DeviceSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  actionManifestDigest,
  actionTargets,
  statusExclusion,
  type ActionDigestTarget,
  type ActionPreviewTarget,
} from './device-actions';
import {
  ManifestDigest,
  deviceWriteFunctionError,
  editPreviewTargets,
  targetDocument,
  type PreviewTarget,
} from './device-updates';
import { importPlanAnswer } from './device-imports';
import type { StagedArtifact } from '../storage/storage.service';
import type { JobImportPlan } from '../jobs/job-planner';
import { logSwallowedError } from '../error-log';
import { DeviceWriteConfirm } from './device-write-confirm';

/**
 * Execute of one import plan
 * (`docs/superpowers/specs/2026-10-28-device-export-import-design.md`, section 7, card XBA).
 * One transaction runs the recheck of the route, the typed phrase, the plan lock, the paged plan
 * read, the conflict split, one preview per action and reason, and the links. A refusal rolls back
 * every job.
 */

/** One page of Execute holds 250 devices (design section 7, step 4). */
const PAGE_SIZE = 250;

/** A preview of Execute lives 15 minutes, as the built preview routes do. */
const PREVIEW_MINUTES = 15;

/**
 * The action of one preview of Execute: the edit list or one of the device actions. The preview
 * table names the edit list `annotated-location`, which no device action carries.
 */
type PreviewAction = 'annotated-location' | DeviceAction;

/** The job row that Execute names. Another customer, another kind, and an invisible job read 404. */
const planJobSql = `SELECT j.job_id,j.display_id,j.requested_by
  FROM cc.jobs j JOIN cc.device_import_jobs i ON i.job_id=j.job_id
  WHERE j.customer_id=$1 AND j.display_id=$2 AND j.kind='device-import'
    AND cc.job_visible($3,$4,$1,j.requested_by)`;

/** The plan holds a Deprovision, so its Execute needs the typed phrase (design section 7, step 2). */
const phraseSql = `SELECT count(*)::integer AS rows FROM cc.device_import_changes
  WHERE job_id=$1 AND change_type='status' AND status_action='deprovision'`;

const lockSql =
  'SELECT cc.lock_device_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result';

/**
 * One page of the plan with the current values of each device (design section 7, step 4). The page
 * names 250 devices in `COLLATE "C"` order, which is the JavaScript order of plain device IDs, and
 * a page holds every change row of each of its devices. The client binds the next device ID, so no
 * call reads two pages.
 */
const pageSql = `WITH page AS (
    SELECT c.device_id AS device_id FROM cc.device_import_changes c
    WHERE c.job_id=$1 AND ($2::text IS NULL OR c.device_id COLLATE "C">$2)
    GROUP BY c.device_id ORDER BY c.device_id COLLATE "C" LIMIT $3)
  SELECT p.device_id,c.ordinal,c.change_type,c.field,c.mode,c.status_action,c.deprovision_reason,
    c.current_value,c.new_value,c.not_run_reason,c.linked_job_id,
    d.device_id AS found_device_id,d.serial_number,d.org_unit_path,d.annotated_location,d.asset_tag,
    d.annotated_user,d.notes,d.status,d.status_observed_at,d.last_entity_sync,d.removed_at
  FROM page p
  JOIN cc.device_import_changes c ON c.job_id=$1 AND c.device_id=p.device_id
  LEFT JOIN cc.devices d ON d.customer_id=$4 AND d.device_id=p.device_id
  ORDER BY p.device_id COLLATE "C",c.ordinal`;

const markSql =
  'SELECT cc.mark_device_import_changes($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::jsonb,$7::jsonb) AS result';

const openSql =
  'SELECT cc.open_device_update_preview($1::uuid,$2::integer,$3::text,$4::integer,$5::text,$6::jsonb,$7::integer,$8::text) AS result';

const addSql =
  'SELECT cc.add_device_update_preview_targets($1::uuid,$2::integer,$3::text,$4::uuid,$5::jsonb) AS result';

const sealSql =
  'SELECT cc.seal_device_update_preview($1::uuid,$2::integer,$3::text,$4::uuid,$5::text) AS result';

const dropSql = 'SELECT cc.drop_confirmed_preview_targets($1::jsonb) AS result';

const linkSql =
  'SELECT cc.link_device_import_jobs($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::jsonb,$7::jsonb,$8::uuid) AS result';

/** The changes that Execute left out, as the answer and the report count them. */
const countsSql = `SELECT count(*) FILTER (WHERE not_run_reason='changed-after-validation')::integer
    AS conflicts,
  count(*) FILTER (WHERE not_run_reason IN ('status-unknown','device-deprovisioned','device-active',
    'device-disabled'))::integer AS excluded
  FROM cc.device_import_changes WHERE job_id=$1`;

interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface ExecuteDatabase {
  connection: QueryClient;
  transaction<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
}
export interface ExecuteStorage {
  /**
   * Stage one manifest inside the Execute transaction. The caller's client carries the artifact
   * row, so a plan lock holder never borrows a second connection from the pool.
   */
  storeJsonStreamWithin(
    client: QueryClient,
    source: AsyncIterable<Buffer>,
    maxBytes: number,
  ): Promise<StagedArtifact>;
  /** Remove the file of a manifest whose transaction rolled back. */
  discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<unknown>;
}
export interface ExecuteDispatch {
  /** One dispatcher pass after the commit (addendum section 4.1). */
  dispatchBatches(customerId: string): Promise<number>;
}

/** One Execute service: the clock and the confirmation of card B9c. */
export interface DeviceImportExecuteOptions {
  /** Monotonic milliseconds of the plan status answer. */
  clock?: () => number;
  /** The begin check, the planner, and the finish check of every preview. */
  confirm: DeviceWriteConfirm;
}

/** One change that Execute leaves out of its previews, with its reason. */
interface Disposition {
  ordinal: number;
  reason: DeviceImportNotRunReason;
}

/** One status preview target of one page, with its device and its cached status. */
interface StatusTarget {
  target: ActionPreviewTarget;
  action: DeviceStatusAction;
  reason: DeprovisionReason | null;
}

/** The split of one page: what conflicts, what cannot run, and what each preview receives. */
interface PageSplit {
  devices: number;
  conflicts: string[];
  dispositions: Disposition[];
  edits: PreviewTarget[];
  statuses: StatusTarget[];
}

/** One Execute inside its transaction: the wire answer, and whether it created the plan jobs. */
interface LockedOutcome {
  answer: DeviceImportExecuteAnswer;
  created: boolean;
}

/** One preview of the plan, filled page by page (design section 7, steps 9 to 11). */
interface PreviewRun {
  action: PreviewAction;
  reason: DeprovisionReason | null;
  previewId: string | null;
  ordinal: number;
  /** The edit digest of the eligible rows, fed target by target. */
  digest: ManifestDigest;
  /** The two fields of each status device that its digest covers. */
  statuses: ActionDigestTarget[];
}

/** One text value, or null for a column that holds no value. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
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

/** Split one page into conflicts, exclusions, and the targets of each preview (section 7, 5 to 8). */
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

/**
 * The plan echo of an expiry that the mark function reported. The function read the stored clock,
 * so the state is `expired` even when the caller host clock is behind the database clock.
 */
function expiredPlan(plan: unknown): Record<string, unknown> {
  return { ...((plan ?? {}) as Record<string, unknown>), state: 'expired' };
}

/** The status action and reason of one preview, as its key. */
function previewKey(
  action: PreviewAction,
  reason: DeprovisionReason | null,
): string {
  return `${action}\u0000${reason ?? ''}`;
}

/**
 * The stable order of the confirmation calls: the preview key order, which names the action and
 * the reason of each preview. Execute keeps one preview per action and reason (IMP-2 addendum
 * section 14 E7).
 */
function previewOrder(left: PreviewRun, right: PreviewRun): number {
  const leftKey = previewKey(left.action, left.reason);
  const rightKey = previewKey(right.action, right.reason);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/** Chunk a list into pages of at most 250 entries. */
function paginate<T>(values: readonly T[]): T[][] {
  const pages: T[][] = [];
  for (let start = 0; start < values.length; start += PAGE_SIZE)
    pages.push(values.slice(start, start + PAGE_SIZE));
  return pages;
}

export class DeviceImportExecute {
  private readonly database: ExecuteDatabase;
  private readonly storage: ExecuteStorage;
  private readonly jobs: ExecuteDispatch;
  private readonly confirmations: DeviceWriteConfirm;
  private readonly clock: () => number;

  constructor(
    database: ExecuteDatabase,
    storage: ExecuteStorage,
    jobs: ExecuteDispatch,
    options: DeviceImportExecuteOptions,
  ) {
    this.database = database;
    this.storage = storage;
    this.jobs = jobs;
    this.confirmations = options.confirm;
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
   * Run the thirteen steps of design section 7 in one transaction, then run one dispatcher pass
   * for the jobs that it created. A document, a result set, and a call of this method never hold
   * more than one page. Every step reads through the transaction client, so a plan lock holder
   * never borrows a second connection from the pool (review round 1, R3).
   */
  async execute(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    input: DeviceImportExecuteRequest,
    correlationId: string,
  ): Promise<DeviceImportExecuteAnswer> {
    // The files of a rolled-back transaction lose their artifact rows. Their files leave with the
    // transaction, so the store removes each attempted file after the rollback.
    const staged: StagedArtifact[] = [];
    let outcome: LockedOutcome;
    try {
      outcome = await this.database.transaction((client) =>
        this.locked(
          client,
          session,
          current,
          displayId,
          input,
          correlationId,
          staged,
        ),
      );
    } catch (error) {
      await this.discard(staged);
      throw error;
    }
    // After the commit, run one dispatcher pass (addendum section 4.1). A missed run repeats on the
    // tick. A plan that ran before created no job here, so it dispatches nothing (step 3).
    if (outcome.created)
      await this.jobs
        .dispatchBatches(current.customerId)
        .catch((failure: unknown) =>
          logSwallowedError('DeviceImportExecute', failure, correlationId),
        );
    return outcome.answer;
  }

  /** Remove the attempt files that a rolled-back Execute left behind. */
  private async discard(staged: readonly StagedArtifact[]): Promise<void> {
    for (const one of staged)
      await this.storage.discardStaged(one).catch(() => undefined);
  }

  private async locked(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    input: DeviceImportExecuteRequest,
    correlationId: string,
    staged: StagedArtifact[],
  ): Promise<LockedOutcome> {
    const actor = session.identity.id;
    // The route already rechecked the three device actions and each status permission of the plan.
    const job = (
      await client.query(planJobSql, [
        current.customerId,
        displayId,
        actor,
        session.identity.permissionVersion,
      ])
    ).rows[0];
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = String(job['job_id']);
    // Step 2: a plan with a Deprovision needs the typed phrase, trimmed and compared exactly.
    if (this.needsPhrase(await client.query(phraseSql, [jobId]))) {
      if (
        (input.typedPhrase ?? '').trim() !== DEVICE_ACTION_PHRASES.deprovision
      )
        throw new UnprocessableEntityException({ reason: 'phrase-mismatch' });
    }
    // Step 3: the plan lock. It takes the global access lock, the IMP header, and the detail row.
    const locked = await this.call<Record<string, unknown>>(client, lockSql, [
      actor,
      session.identity.permissionVersion,
      current.customerId,
      jobId,
      input.planId,
      input.planRevision,
    ]);
    const outcome = String(locked['outcome']);
    if (outcome === 'executed')
      return {
        answer: await this.answer(
          client,
          current,
          jobId,
          locked,
          this.storedReceipt(locked),
        ),
        created: false,
      };
    if (outcome === 'conflict')
      throw new ConflictException({
        reason: 'plan-conflict',
        plan: await importPlanAnswer(client, this.clock, locked['plan']),
      });
    if (outcome === 'expired')
      throw new GoneException({
        reason: 'plan-expired',
        plan: await importPlanAnswer(client, this.clock, locked['plan']),
      });
    if (outcome === 'not-found')
      throw new NotFoundException({ reason: 'job-not-found' });
    if (outcome === 'forbidden')
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    if (outcome !== 'locked')
      throw new Error(`The plan lock returned ${outcome}.`);

    // Steps 4 to 12: the pages, the split, the previews, and the links.
    const previews = new Map<string, PreviewRun>();
    const plan = locked['plan'];
    await this.fill(client, session, current, jobId, input, previews, plan);
    const runs = [...previews.values()].sort(previewOrder);
    if (runs.length === 0)
      throw new ConflictException({ reason: 'nothing-to-run' });
    // Step 11: one confirmation covers every preview of the plan (IMP-2 addendum section 3). Every
    // preview seals first, then the begin checks and the one planner and finish calls run in the
    // preview key order.
    const requests = [];
    for (const run of runs) {
      const sealed = await this.seal(client, session, current, input, run);
      requests.push({
        previewId: run.previewId as string,
        manifestDigest: sealed.digest,
        typedPhrase: sealed.phrase,
      });
    }
    const confirmed = await this.confirmations.confirmImportWithin(
      client,
      {
        actorId: actor,
        permissionVersion: session.identity.permissionVersion,
        customerId: current.customerId,
        previews: requests,
      },
      { staged },
    );
    // Both link arguments are JSON documents. `pg` encodes a JavaScript array as a PostgreSQL
    // array, which `$6::jsonb` and `$7::jsonb` reject with 22P02 (review round 1, R1).
    const linked = await this.call<Record<string, unknown>>(client, linkSql, [
      actor,
      session.identity.permissionVersion,
      current.customerId,
      jobId,
      input.planId,
      JSON.stringify(runs.map((run) => run.previewId)),
      JSON.stringify([]),
      correlationId,
    ]);
    // Section 3 line 209: the link reads the eligible preview targets, so the one drop of every
    // preview of the plan runs after it.
    await this.call(client, dropSql, [
      JSON.stringify(runs.map((run) => run.previewId)),
    ]);
    return {
      answer: await this.answer(
        client,
        current,
        jobId,
        linked,
        this.plannedReceipt(confirmed.plan),
      ),
      created: true,
    };
  }

  /** Whether the plan holds a Deprovision change, which needs the typed phrase. */
  private needsPhrase(result: QueryResult): boolean {
    return Number(result.rows[0]?.['rows'] ?? 0) > 0;
  }

  /** The wire answer of one Execute, after the plan is executed. */
  private async answer(
    client: QueryClient,
    current: DeviceSyncState,
    jobId: string,
    value: Record<string, unknown>,
    receipt: DeviceImportJobReceipt,
  ): Promise<DeviceImportExecuteAnswer> {
    const outcome = String(value['outcome']);
    if (outcome === 'not-found')
      throw new NotFoundException({ reason: 'job-not-found' });
    if (outcome === 'forbidden')
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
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
    if (outcome !== 'executed')
      throw new Error(`The executed plan of an Execute answered ${outcome}.`);
    const counts = (await client.query(countsSql, [jobId])).rows[0];
    return deviceImportExecuteAnswerSchema.parse({
      plan: await importPlanAnswer(client, this.clock, value['plan']),
      receipts: [receipt],
      conflicts: Number(counts?.['conflicts'] ?? 0),
      excluded: Number(counts?.['excluded'] ?? 0),
    });
  }

  /** The one receipt of an Execute that wrote the job in this transaction. */
  private plannedReceipt(plan: JobImportPlan): DeviceImportJobReceipt {
    return deviceImportJobReceiptSchema.parse({
      jobId: plan.jobId,
      displayId: plan.displayId,
      action: 'apply-device-import',
      status: 'accepted',
      deviceCount: plan.deviceCount,
    });
  }

  /**
   * The one receipt of an executed plan, as `cc.link_device_import_jobs` stored it. The stored
   * receipt holds no action, so the route names the one action of the plan.
   */
  private storedReceipt(
    value: Record<string, unknown>,
  ): DeviceImportJobReceipt {
    const stored = Array.isArray(value['receipts'])
      ? (value['receipts'] as Record<string, unknown>[])
      : [];
    if (stored.length !== 1)
      throw new Error('The executed import plan holds no one receipt.');
    const receipt = stored[0] as Record<string, unknown>;
    return deviceImportJobReceiptSchema.parse({
      jobId: receipt['jobId'],
      displayId: receipt['displayId'],
      action: 'apply-device-import',
      status: receipt['status'],
      deviceCount: Number(receipt['deviceCount']),
    });
  }

  /** Steps 4 to 9: read the plan in pages of 250 devices, split each page, and fill the previews. */
  private async fill(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    jobId: string,
    input: DeviceImportExecuteRequest,
    previews: Map<string, PreviewRun>,
    plan: unknown,
  ): Promise<void> {
    let after: string | null = null;
    for (;;) {
      const rows: Record<string, unknown>[] = (
        await client.query(pageSql, [
          jobId,
          after,
          PAGE_SIZE,
          current.customerId,
        ])
      ).rows;
      if (rows.length === 0) return;
      const split = planPage(rows);
      await this.mark(client, session, current, jobId, input, split, plan);
      await this.add(client, session, current, split, previews);
      if (split.devices < PAGE_SIZE) return;
      after = String(rows[rows.length - 1]?.['device_id']);
    }
  }

  /**
   * Step 5: record the conflicts and the exclusions of one page, 250 entries per call. The mark
   * function reads the clock again, so a plan that expires after the lock answers 410 here and
   * rolls back every preview of the transaction (review round 1, R2).
   */
  private async mark(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    jobId: string,
    input: DeviceImportExecuteRequest,
    split: PageSplit,
    plan: unknown,
  ): Promise<void> {
    const devices = paginate(split.conflicts);
    const dispositions = paginate(split.dispositions);
    const calls = Math.max(devices.length, dispositions.length);
    for (let index = 0; index < calls; index += 1) {
      const result = await this.call<Record<string, unknown>>(client, markSql, [
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
        jobId,
        input.planId,
        JSON.stringify(devices[index] ?? []),
        JSON.stringify(dispositions[index] ?? []),
      ]);
      const outcome = String(result['outcome']);
      if (outcome === 'marked') continue;
      // The mark names only the expiry time, so the plan echo comes from the lock of step 3. It is
      // the same plan, with the same revision and expiry, and it reads one state with the other
      // expiry answers.
      if (outcome === 'expired')
        throw new GoneException({
          reason: 'plan-expired',
          plan: await importPlanAnswer(client, this.clock, expiredPlan(plan)),
        });
      if (outcome === 'conflict')
        throw new ConflictException({ reason: 'plan-conflict' });
      if (outcome === 'not-found')
        throw new NotFoundException({ reason: 'job-not-found' });
      if (outcome === 'forbidden')
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
      throw new Error(`The plan marks returned ${outcome}.`);
    }
  }

  /** Steps 7 to 10: fill each preview of one page with at most one page of targets. */
  private async add(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    split: PageSplit,
    previews: Map<string, PreviewRun>,
  ): Promise<void> {
    if (split.edits.length > 0) {
      const run = this.preview(previews, 'annotated-location', null);
      await this.open(client, session, current, run);
      const page = split.edits.map((target) => ({
        ...target,
        ordinal: run.ordinal++,
      }));
      run.digest.add(page);
      await this.addPage(client, session, current, run, targetDocument(page));
    }
    const grouped = new Map<string, StatusTarget[]>();
    for (const status of split.statuses) {
      const key = previewKey(status.action, status.reason);
      const targets = grouped.get(key);
      if (targets) targets.push(status);
      else grouped.set(key, [status]);
    }
    for (const targets of grouped.values()) {
      const first = targets[0] as StatusTarget;
      const run = this.preview(previews, first.action, first.reason);
      await this.open(client, session, current, run);
      const page = targets.map((entry) => ({
        target: entry.target,
        ordinal: run.ordinal++,
      }));
      for (const entry of page)
        run.statuses.push({
          deviceId: entry.target.deviceId,
          observedStatus: entry.target.observedStatus,
          disposition: 'eligible',
        });
      await this.addPage(
        client,
        session,
        current,
        run,
        page.map((entry) => ({
          ordinal: entry.ordinal,
          device_id: entry.target.deviceId,
          serial_number: entry.target.serialNumber,
          org_unit_path: entry.target.orgUnitPath,
          observed_value: entry.target.observedStatus,
          observed_at: entry.target.observedAt,
          disposition: entry.target.disposition,
          exclusion_reason: entry.target.exclusionReason,
        })),
      );
    }
  }

  /** The run of one preview, opened on its first page. */
  private preview(
    previews: Map<string, PreviewRun>,
    action: PreviewAction,
    reason: DeprovisionReason | null,
  ): PreviewRun {
    const key = previewKey(action, reason);
    const found = previews.get(key);
    if (found) return found;
    const run: PreviewRun = {
      action,
      reason,
      previewId: null,
      ordinal: 0,
      digest: new ManifestDigest(),
      statuses: [],
    };
    previews.set(key, run);
    return run;
  }

  /** Open the preview of one run, as preview creation does (design section 7, step 9). */
  private async open(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    run: PreviewRun,
  ): Promise<void> {
    if (run.previewId !== null) return;
    const opened = await this.call<Record<string, unknown>>(client, openSql, [
      session.identity.id,
      session.identity.permissionVersion,
      current.customerId,
      current.generation,
      run.action,
      null,
      PREVIEW_MINUTES,
      run.reason,
    ]);
    if (String(opened['outcome']) !== 'opened')
      deviceWriteFunctionError(opened);
    const preview = opened['preview'] as Record<string, unknown>;
    run.previewId = String(preview['preview_id']);
  }

  /** One page of frozen targets, at most 250, of one preview. */
  private async addPage(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    run: PreviewRun,
    targets: readonly unknown[],
  ): Promise<void> {
    if (targets.length === 0) return;
    const added = await this.call<Record<string, unknown>>(client, addSql, [
      session.identity.id,
      session.identity.permissionVersion,
      current.customerId,
      run.previewId,
      JSON.stringify(targets),
    ]);
    if (String(added['outcome']) !== 'added') deviceWriteFunctionError(added);
  }

  /**
   * Step 9 for one preview: the seal. A Deprovision preview passes the phrase of its action, so the
   * begin check of the one import confirmation reads it again. The step 2 gate already read it, and
   * a plan without a Deprovision sends none. The preview targets stay for the link of `locked`,
   * which runs before the plan's one drop.
   */
  private async seal(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceImportExecuteRequest,
    run: PreviewRun,
  ): Promise<{ digest: string; phrase: string | null }> {
    const previewId = run.previewId as string;
    const digest =
      run.action === 'annotated-location'
        ? run.digest.digest()
        : actionManifestDigest(run.action, run.statuses, run.reason);
    const sealed = await this.call<Record<string, unknown>>(client, sealSql, [
      session.identity.id,
      session.identity.permissionVersion,
      current.customerId,
      previewId,
      digest,
    ]);
    if (String(sealed['outcome']) !== 'sealed')
      deviceWriteFunctionError(sealed);
    return {
      digest,
      phrase:
        run.action === 'deprovision' ? (input.typedPhrase ?? '').trim() : null,
    };
  }
}
