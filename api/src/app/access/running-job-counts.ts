import type { Logger } from '@nestjs/common';
import {
  DEVICE_ACTION_PERMISSIONS,
  jobDisplayIdSchema,
  userImportApplyJobOptionsSchema,
  userImportJobItemSchema,
  type EntityType,
} from '@campus/application-contracts';
import {
  JobFileNotFoundError,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import * as z from 'zod';
import { logSwallowedError } from '../error-log';
import {
  maximumJobConfigBytes,
  maximumResultsFileBytes,
} from '../jobs/job-execution-reads';

/**
 * OU access S2-B8: the running job lines of a role save answer (design section 3.13, choice
 * SC2). The reader lists the live running executions of the people who hold the saved role,
 * reads the unfinished items of each job, and asks `cc.screen_job_batch_scope` how many items
 * their run subject no longer covers. It adds no second path test.
 */
export const RUNNING_JOB_TYPES = [
  'deviceUpdate',
  'deviceStatus',
  'deviceCommand',
  'deviceExport',
  'deviceImportApply',
  'userAttributeUpdate',
  'userAccountAction',
  'userExport',
  'userImportApply',
] as const;
export type RunningJobType = (typeof RUNNING_JOB_TYPES)[number];

export const RUNNING_JOB_ENTRY_LIMIT = 20;
export const RUNNING_JOB_TIME_LIMIT_MS = 3000;
export const RUNNING_JOB_SCREEN_CHUNK = 1000;

/** The item scope that one job type answers for each of its items (design section 3.6). */
export interface RunningJobItemScope {
  readonly entity: EntityType;
  readonly actions: readonly string[];
  readonly destination?: string;
}

/** The per-type item actions. The API keeps its own small map because it cannot import the worker. */
export type RunningJobItemActions = (
  item: Readonly<Record<string, unknown>>,
  options: Readonly<Record<string, unknown>>,
) => RunningJobItemScope;

/** One running job line of the role save answer. */
export interface RunningJobCount {
  readonly displayId: string;
  readonly entity: EntityType;
  readonly skippedCount: number;
}

/** The data step of each counted job type (design section 3.13). */
const DATA_STEPS: Readonly<Record<RunningJobType, JobStepName>> = Object.freeze(
  {
    deviceUpdate: 'updateApiData',
    deviceStatus: 'updateApiData',
    deviceImportApply: 'updateApiData',
    deviceCommand: 'issueCommands',
    deviceExport: 'buildExport',
    userAttributeUpdate: 'updateApiData',
    userAccountAction: 'updateApiData',
    userExport: 'buildExport',
    userImportApply: 'updateApiData',
  },
);

/** The item array key of each counted job type. */
const DATA_KEYS: Readonly<Record<RunningJobType, 'devices' | 'users'>> =
  Object.freeze({
    deviceUpdate: 'devices',
    deviceStatus: 'devices',
    deviceCommand: 'devices',
    deviceExport: 'devices',
    deviceImportApply: 'devices',
    userAttributeUpdate: 'users',
    userAccountAction: 'users',
    userExport: 'users',
    userImportApply: 'users',
  });

/** The entity type of each counted job type. */
const ENTITIES: Readonly<Record<RunningJobType, EntityType>> = Object.freeze({
  deviceUpdate: 'device',
  deviceStatus: 'device',
  deviceCommand: 'device',
  deviceExport: 'device',
  deviceImportApply: 'device',
  userAttributeUpdate: 'user',
  userAccountAction: 'user',
  userExport: 'user',
  userImportApply: 'user',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One item entry of a jobConfig data array: one object keyed by the entity ID. */
function itemEntry(item: Readonly<Record<string, unknown>>): {
  readonly id: string;
  readonly value: Record<string, unknown>;
} {
  const keys = Object.keys(item);
  if (keys.length !== 1 || keys[0] === undefined)
    throw new Error('The job item names no single entity.');
  const id = keys[0];
  const value = item[id];
  if (!isRecord(value)) throw new Error('The job item holds no value object.');
  return { id, value };
}

/** The permission of one device status or command action. */
function deviceActionPermission(action: unknown): string {
  if (
    typeof action === 'string' &&
    Object.hasOwn(DEVICE_ACTION_PERMISSIONS, action)
  )
    return DEVICE_ACTION_PERMISSIONS[
      action as keyof typeof DEVICE_ACTION_PERMISSIONS
    ];
  throw new Error('The job item names no device action.');
}

/** The requested destination of a move in an update item, when the item moves the device. */
function updateDestination(
  item: Readonly<Record<string, unknown>>,
): string | undefined {
  const { value } = itemEntry(item);
  const change = value['orgUnitPath'];
  if (!isRecord(change)) return undefined;
  const requested = change['requested'];
  return typeof requested === 'string' ? requested : undefined;
}

function deviceUpdateItemActions(
  item: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  const destination = updateDestination(item);
  return {
    entity: 'device',
    actions: ['devices:bulk-actions', 'devices:write'],
    ...(destination === undefined ? {} : { destination }),
  };
}

function deviceActionItemActions(
  _item: Readonly<Record<string, unknown>>,
  options: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  return {
    entity: 'device',
    actions: [
      'devices:bulk-actions',
      deviceActionPermission(options['action']),
    ],
  };
}

function exportItemActions(): RunningJobItemScope {
  return {
    entity: 'device',
    actions: ['devices:read', 'devices:bulk-actions', 'devices:export'],
  };
}

function userExportItemActions(): RunningJobItemScope {
  return {
    entity: 'user',
    actions: ['users:read', 'users:bulk-actions', 'users:export'],
  };
}

function userAttributeItemActions(
  _item: Readonly<Record<string, unknown>>,
  options: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  return {
    entity: 'user',
    actions:
      options['source'] === 'selection'
        ? ['users:write', 'users:bulk-actions']
        : ['users:write'],
  };
}

/** An account job takes the actions of a value job, and a move adds its destination (S4 design 8). */
function userAccountItemActions(
  item: Readonly<Record<string, unknown>>,
  options: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  const { value } = itemEntry(item);
  const scope = userAttributeItemActions(item, options);
  if (value['action'] !== 'move-org-unit') return scope;
  const destination = value['after'];
  if (typeof destination !== 'string')
    throw new Error('The account move item names no destination.');
  return { ...scope, destination };
}

function importApplyItemActions(
  item: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  const { value } = itemEntry(item);
  const actions = ['devices:bulk-actions'];
  let hasFields = false;
  for (const [field, change] of Object.entries(value)) {
    if (field === 'status') continue;
    if (!isRecord(change))
      throw new Error(
        'The import apply field entry holds no before and requested value.',
      );
    hasFields = true;
  }
  if (hasFields) actions.push('devices:write');
  if (value['status'] !== undefined) {
    if (!isRecord(value['status']))
      throw new Error('The import apply status entry holds no status value.');
    const status = value['status'];
    const action = String(status['action'] ?? '');
    if (
      action !== 'disable' &&
      action !== 'reenable' &&
      action !== 'deprovision'
    )
      throw new Error('The import apply status action is invalid.');
    if (action === 'deprovision') {
      const reason = status['reason'];
      if (typeof reason !== 'string' || reason.length === 0)
        throw new Error('The import apply deprovision holds no reason.');
    }
    actions.push(deviceActionPermission(action));
  }
  const change = value['orgUnitPath'];
  const requested = isRecord(change) ? change['requested'] : undefined;
  return {
    entity: 'device',
    actions,
    ...(typeof requested === 'string' ? { destination: requested } : {}),
  };
}

/** The item actions of `userImportApply`, equal to `importItemActions` of the worker. */
function userImportApplyItemActions(
  item: Readonly<Record<string, unknown>>,
  options: Readonly<Record<string, unknown>>,
): RunningJobItemScope {
  const parsedOptions = userImportApplyJobOptionsSchema.safeParse(options);
  if (!parsedOptions.success)
    throw new Error('The import job options are invalid.');
  const parsed = userImportJobItemSchema.safeParse(item);
  if (!parsed.success) throw new Error('The import job item is invalid.');
  const entry = Object.values(parsed.data)[0]!;
  for (const change of entry.changes) {
    if (change.type !== 'attribute') continue;
    const key = change.attribute.slice('attr:'.length);
    const dot = key.indexOf('.');
    const schemaName = key.slice(0, dot);
    const fieldName = key.slice(dot + 1);
    const found = parsedOptions.data.fields.some(
      (field) =>
        field.schemaName === schemaName && field.fieldName === fieldName,
    );
    if (!found)
      throw new Error('The import job attribute change has no field.');
  }
  const unit = entry.changes.find((change) => change.type === 'org-unit');
  return {
    entity: 'user',
    actions: ['users:write', 'users:bulk-actions'],
    ...(unit === undefined ? {} : { destination: unit.newValue }),
  };
}

/**
 * The item actions of each counted job type. The integration suite proves this map equal to
 * the worker `itemActions` of each type (acceptance item 3).
 */
export const RUNNING_JOB_ITEM_ACTIONS: Readonly<
  Record<RunningJobType, RunningJobItemActions>
> = Object.freeze({
  deviceUpdate: deviceUpdateItemActions,
  deviceStatus: deviceActionItemActions,
  deviceCommand: deviceActionItemActions,
  deviceExport: exportItemActions,
  deviceImportApply: importApplyItemActions,
  userAttributeUpdate: userAttributeItemActions,
  userAccountAction: userAccountItemActions,
  userExport: userExportItemActions,
  userImportApply: userImportApplyItemActions,
});

/**
 * One list statement: the people with a live assignment of the saved role, their running
 * executions that hold no failure and no cancel request, and the newest execution of each live
 * job of a counted type. No session version is bound, because a save raises the version
 * of its own actor when the actor holds the role (SC14).
 */
const LIST_SQL = `WITH eligible AS (
  SELECT DISTINCT ON (j.job_id)
    j.job_id,j.display_id,j.customer_id,j.type,e.execution_id,
    COALESCE((SELECT array_agg(b.batch ORDER BY b.batch)
      FROM cc.job_execution_batches b
      WHERE b.execution_id=e.execution_id AND b.step_name=CASE j.type
        WHEN 'deviceCommand' THEN 'issueCommands'
        WHEN 'deviceExport' THEN 'buildExport'
        WHEN 'userExport' THEN 'buildExport'
        ELSE 'updateApiData' END
        AND b.status IN ('succeeded','failed','cancelled')),ARRAY[]::int[]) AS ended_batches,
    e.begun_at AS activity_at,j.created_at
  FROM cc.jobs j
  JOIN cc.job_executions e ON e.job_id=j.job_id
  WHERE j.type=ANY($2::text[])
    AND j.deleted_at IS NULL
    AND e.status IN ('queued','running','awaiting-devices')
    AND e.failure IS NULL
    AND e.cancel_requested_at IS NULL
    AND e.run_subject IN (
      SELECT a.principal_id FROM cc.access_assignments a
      WHERE a.role_id=$1 AND a.deleted_at IS NULL)
  ORDER BY j.job_id,e.number DESC
)
SELECT job_id,display_id,customer_id,type,execution_id,ended_batches
FROM eligible
ORDER BY activity_at DESC,created_at DESC,display_id DESC`;

const listRowSchema = z.object({
  job_id: z.uuid(),
  display_id: jobDisplayIdSchema,
  customer_id: z.string().min(1).max(128),
  type: z.enum(RUNNING_JOB_TYPES),
  execution_id: z.uuid(),
  ended_batches: z
    .array(z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]))
    .nullable()
    .optional(),
});

interface RunningJobRow {
  readonly jobId: string;
  readonly displayId: string;
  readonly customerId: string;
  readonly type: RunningJobType;
  readonly executionId: string;
  readonly endedBatches: ReadonlySet<number>;
}

const jobConfigSchema = z.object({
  batchSize: z.number().int().min(1).max(1000),
  options: z.record(z.string(), z.unknown()).optional(),
  data: z.record(z.string(), z.unknown()),
});

interface ConfigItem {
  readonly id: string;
  readonly item: Readonly<Record<string, unknown>>;
}

function configItemsOf(
  data: Record<string, unknown>,
  key: 'devices' | 'users',
): ConfigItem[] {
  const list = data[key];
  if (!Array.isArray(list))
    throw new Error('The job config holds no item list.');
  if (list.length > 1_000_000)
    throw new Error('The job config holds too many items.');
  return list.map((entry): ConfigItem => {
    if (!isRecord(entry))
      throw new Error('The job config item is not an object.');
    const keys = Object.keys(entry);
    if (keys.length !== 1 || keys[0] === undefined)
      throw new Error('The job config item names no single entity.');
    const id = keys[0];
    if (id.length < 1 || id.length > 128)
      throw new Error('The job config item names an invalid entity.');
    if (!isRecord(entry[id]))
      throw new Error('The job config item holds no value object.');
    return { id, item: entry };
  });
}

/** The recorded OrgUnit path of one item, by the rule of the worker `recordedPath`. */
function recordedPathOf(
  data: Record<string, unknown>,
  id: string,
): string | undefined {
  const recorded = data['recorded'];
  if (!isRecord(recorded) || !Object.hasOwn(recorded, id)) return undefined;
  const entry = recorded[id];
  if (!isRecord(entry)) return undefined;
  const path = entry['orgUnitPath'];
  return typeof path === 'string' && path.length > 0 ? path : undefined;
}

/** The round size of the job options, by the rule of `roundSize` in the worker. */
function roundSizeOf(options: Readonly<Record<string, unknown>>): number {
  const requested = options['roundSize'];
  return typeof requested === 'number' &&
    Number.isInteger(requested) &&
    requested >= 1 &&
    requested <= 250
    ? requested
    : 250;
}

/** The entity IDs named by the `success`, `failure`, and `issued` arrays of a result file. */
function resultIdsOf(document: unknown, into: Set<string>): void {
  if (
    !isRecord(document) ||
    !Array.isArray(document['success']) ||
    !Array.isArray(document['failure'])
  )
    throw new Error('The job result file is outside its schema.');
  for (const name of ['success', 'failure', 'issued'] as const) {
    const entries = document[name];
    if (entries === undefined && name === 'issued') continue;
    if (!Array.isArray(entries))
      throw new Error('The job result file is outside its schema.');
    for (const entry of entries) {
      if (!isRecord(entry))
        throw new Error('The job result file holds an invalid entry.');
      const keys = Object.keys(entry);
      if (keys.length !== 1 || keys[0] === undefined)
        throw new Error('The job result file holds an invalid entry.');
      const id = keys[0];
      if (id.length < 1 || id.length > 128)
        throw new Error('The job result file holds an invalid entry.');
      into.add(id);
    }
  }
}

const screenRowSchema = z.array(
  z.object({ item_id: z.string(), outside: z.boolean() }),
);

function outsideCountOf(
  items: readonly { readonly id: string }[],
  rows: Record<string, unknown>[],
): number {
  const parsed = screenRowSchema.safeParse(rows);
  if (!parsed.success || parsed.data.length !== items.length)
    throw new Error('The scope screen answered an unexpected row count.');
  const expected = new Set(items.map((item) => item.id));
  const seen = new Set<string>();
  let outside = 0;
  for (const row of parsed.data) {
    if (!expected.has(row.item_id) || seen.has(row.item_id))
      throw new Error('The scope screen answered an unexpected item.');
    seen.add(row.item_id);
    if (row.outside) outside += 1;
  }
  if (seen.size !== expected.size)
    throw new Error('The scope screen answered an unexpected item.');
  return outside;
}

interface ScreenItem {
  readonly id: string;
  readonly entity: EntityType;
  readonly actions: readonly string[];
  readonly path?: string;
  readonly destination?: string;
}

class DeadlineReached extends Error {
  constructor() {
    super('The running job count deadline passed.');
    this.name = 'DeadlineReached';
  }
}

const DEADLINE_SIGNAL = Symbol('running-job-count-deadline');

/**
 * One deadline for the whole count. The clock checks honor the injected test clock, and the
 * timer bounds every awaited dependency, so a held promise cannot keep the save waiting past it.
 */
class CountDeadline {
  private readonly signal: Promise<typeof DEADLINE_SIGNAL>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private fired = false;

  constructor(
    private readonly now: () => number,
    private readonly at: number,
  ) {
    const remaining = Math.max(0, at - now());
    this.signal = new Promise<typeof DEADLINE_SIGNAL>((resolve) => {
      this.timer = setTimeout(() => {
        this.fired = true;
        resolve(DEADLINE_SIGNAL);
      }, remaining);
    });
  }

  get passed(): boolean {
    return this.fired || this.now() >= this.at;
  }

  check(): void {
    if (this.passed) throw new DeadlineReached();
  }

  /**
   * Await one dependency until the deadline, then stop the count with DeadlineReached. The
   * dependency has already started when this call arrives, so both handlers attach before the
   * expiry check can exit: a later rejection stays observed instead of becoming unhandled.
   */
  async wait<T>(operation: Promise<T>): Promise<T> {
    const settled = Promise.race([
      operation.then((value) => ({ value })),
      this.signal.then(() => undefined),
    ]);
    // Observe the race before the expiry check exits, so a rejection on either path stays
    // handled even though the caller never awaits the race.
    void settled.catch(() => undefined);
    this.check();
    const outcome = await settled;
    this.check();
    return (outcome as { readonly value: T }).value;
  }

  close(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export interface RunningJobCountsOptions {
  /** The test clock. The production clock is `Date.now`. */
  readonly now?: () => number;
  /** The warning sink of the swallowed faults. */
  readonly logger?: Pick<Logger, 'warn'>;
}

interface QueryResult {
  readonly rows: Record<string, unknown>[];
}

/**
 * The running job counts of one role save. The store opens on the first use, as the held reader
 * of `DevicesService` opens its store, and a failed open retries on the next call.
 */
export class RunningJobCounts {
  private readonly now: () => number;
  private readonly logger: Pick<Logger, 'warn'> | undefined;
  private storePromise: Promise<JobFileStore> | undefined;

  constructor(
    private readonly query: (
      text: string,
      values?: unknown[],
    ) => Promise<QueryResult>,
    private readonly openStore: () => Promise<JobFileStore>,
    options: RunningJobCountsOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
  }

  /** The counts of the running jobs whose run subject holds the saved role. */
  async forRole(
    roleId: string,
    correlationId: string,
  ): Promise<RunningJobCount[]> {
    const deadline = new CountDeadline(
      this.now,
      this.now() + RUNNING_JOB_TIME_LIMIT_MS,
    );
    try {
      let rows: Record<string, unknown>[];
      try {
        const answer = await deadline.wait(
          this.query(LIST_SQL, [roleId, [...RUNNING_JOB_TYPES]]),
        );
        rows = answer.rows ?? [];
      } catch (error) {
        if (error instanceof DeadlineReached) this.warnTimeout(correlationId);
        else
          this.warn(
            'The running job list could not be read.',
            error,
            correlationId,
          );
        return [];
      }
      let jobs: RunningJobRow[];
      try {
        jobs = listRowSchema
          .array()
          .parse(rows)
          .map((row) => ({
            jobId: row.job_id,
            displayId: row.display_id,
            customerId: row.customer_id,
            type: row.type,
            executionId: row.execution_id,
            endedBatches: new Set(
              (row.ended_batches ?? []).map((batch) => Number(batch)),
            ),
          }));
      } catch (error) {
        this.warn(
          'The running job list could not be read.',
          error,
          correlationId,
        );
        return [];
      }
      const counts: RunningJobCount[] = [];
      for (const job of jobs) {
        if (counts.length >= RUNNING_JOB_ENTRY_LIMIT) break;
        if (deadline.passed) {
          this.warnTimeout(correlationId);
          break;
        }
        try {
          const skippedCount = await this.countJob(job, deadline);
          if (skippedCount > 0) {
            deadline.check();
            counts.push({
              displayId: job.displayId,
              entity: ENTITIES[job.type],
              skippedCount,
            });
          }
        } catch (error) {
          if (error instanceof DeadlineReached) {
            this.warnTimeout(correlationId);
            break;
          }
          this.warn(
            'The running job count could not be read.',
            error,
            correlationId,
          );
        }
      }
      return counts;
    } finally {
      deadline.close();
    }
  }

  private async store(): Promise<JobFileStore> {
    if (!this.storePromise) {
      const opening = this.openStore();
      this.storePromise = opening;
      try {
        return await opening;
      } catch (error) {
        if (this.storePromise === opening) this.storePromise = undefined;
        throw error;
      }
    }
    return this.storePromise;
  }

  /** One optional JSON read of the job store. A missing file answers undefined. */
  private async readJson(
    store: JobFileStore,
    path: string,
    maxBytes: number,
    deadline: CountDeadline,
  ): Promise<unknown | undefined> {
    deadline.check();
    const exists = await deadline.wait(store.exists(path));
    deadline.check();
    if (!exists) return undefined;
    try {
      const value = await deadline.wait(store.readJson(path, maxBytes));
      deadline.check();
      return value;
    } catch (error) {
      if (error instanceof JobFileNotFoundError) return undefined;
      throw error;
    }
  }

  /** The unfinished items of one job, screened in chunks of at most 1,000 items. */
  private async countJob(
    job: RunningJobRow,
    deadline: CountDeadline,
  ): Promise<number> {
    deadline.check();
    const store = await deadline.wait(this.store());
    deadline.check();
    const document = await this.readJson(
      store,
      jobConfigPath(job.jobId),
      maximumJobConfigBytes,
      deadline,
    );
    if (document === undefined)
      throw new Error('The job config file is missing.');
    const config = jobConfigSchema.safeParse(document);
    if (!config.success)
      throw new Error('The job config is outside its schema.');
    const items = configItemsOf(config.data.data, DATA_KEYS[job.type]);
    const options = config.data.options ?? {};
    const roundSize = roundSizeOf(options);
    const dataStep = DATA_STEPS[job.type];
    const endedIds = new Set<string>();
    for (
      let batchIndex = 0;
      batchIndex * config.data.batchSize < items.length;
      batchIndex += 1
    ) {
      deadline.check();
      const batchItems = items.slice(
        batchIndex * config.data.batchSize,
        (batchIndex + 1) * config.data.batchSize,
      );
      if (job.endedBatches.has(batchIndex)) {
        for (const { id } of batchItems) endedIds.add(id);
        continue;
      }
      const finalFile = await this.readJson(
        store,
        batchResultsPath(job.jobId, job.executionId, dataStep, batchIndex),
        maximumResultsFileBytes,
        deadline,
      );
      if (finalFile !== undefined) resultIdsOf(finalFile, endedIds);
      // An export batch holds one round. Another type splits the batch by the round size.
      const roundCount =
        job.type === 'deviceExport' || job.type === 'userExport'
          ? 1
          : Math.ceil(batchItems.length / roundSize);
      // A round in flight has no round file, so its items still count.
      for (let round = 1; round <= roundCount; round += 1) {
        deadline.check();
        const roundFile = await this.readJson(
          store,
          batchResultsRoundPath(
            job.jobId,
            job.executionId,
            dataStep,
            batchIndex,
            round,
          ),
          maximumResultsFileBytes,
          deadline,
        );
        if (roundFile !== undefined) resultIdsOf(roundFile, endedIds);
      }
    }
    const itemActions = RUNNING_JOB_ITEM_ACTIONS[job.type];
    const screenItems: ScreenItem[] = [];
    for (const { id, item } of items) {
      if (endedIds.has(id)) continue;
      const scope = itemActions(item, options);
      const path = recordedPathOf(config.data.data, id);
      screenItems.push({
        id,
        entity: scope.entity,
        actions: [...scope.actions],
        ...(path === undefined ? {} : { path }),
        ...(scope.destination === undefined
          ? {}
          : { destination: scope.destination }),
      });
    }
    if (screenItems.length === 0) return 0;
    let skippedCount = 0;
    for (
      let start = 0;
      start < screenItems.length;
      start += RUNNING_JOB_SCREEN_CHUNK
    ) {
      deadline.check();
      const chunk = screenItems.slice(start, start + RUNNING_JOB_SCREEN_CHUNK);
      const answer = await deadline.wait(
        this.query(
          'SELECT item_id,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
          [job.customerId, job.executionId, JSON.stringify(chunk)],
        ),
      );
      deadline.check();
      skippedCount += outsideCountOf(chunk, answer.rows ?? []);
    }
    deadline.check();
    return skippedCount;
  }

  /** Log one swallowed timeout with its correlation ID and no job value. */
  private warnTimeout(correlationId: string): void {
    this.warn(
      'The running job count deadline passed.',
      new DeadlineReached(),
      correlationId,
    );
  }

  /**
   * Log one swallowed fault with its correlation ID. The logged error carries a fixed message
   * only, so a log line holds no item ID, OrgUnit path, or entity name.
   */
  private warn(message: string, error: unknown, correlationId: string): void {
    const code =
      isRecord(error) &&
      typeof error.code === 'string' &&
      /^[A-Za-z0-9_]+$/.test(error.code)
        ? error.code
        : undefined;
    const safe = Object.assign(new Error(message), { cause: error });
    if (code !== undefined) (safe as Error & { code?: string }).code = code;
    logSwallowedError('RunningJobCounts', safe, correlationId, this.logger);
  }
}
