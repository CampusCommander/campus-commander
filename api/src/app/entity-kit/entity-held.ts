import { z } from 'zod';
import { jobConfigPath, type JobFileStore } from '@campus/job-files';
import { maximumJobConfigBytes } from '../jobs/job-execution-reads';
import { logSwallowedError } from '../error-log';

/** One entity type of the held read (2026-12-17 ruling, item 2). */
export type HeldEntity = 'device' | 'user';

export interface HeldTypeProfile {
  readonly types: readonly string[];
  readonly dataKey: string;
  readonly step: string;
}

/** The held types, data keys, and release steps of the two grids. */
export type HeldTypeMap = Readonly<Record<string, HeldTypeProfile>>;

export const HELD_TYPE_MAP: HeldTypeMap = Object.freeze({
  device: Object.freeze({
    types: Object.freeze([
      'deviceSync',
      'deviceUpdate',
      'deviceStatus',
      'deviceImportApply',
    ]),
    dataKey: 'devices',
    step: 'updateEntityCache',
  }),
  user: Object.freeze({
    types: Object.freeze([
      'userSync',
      'userAttributeUpdate',
      'userAccountAction',
      'userImportApply',
    ]),
    dataKey: 'users',
    step: 'updateEntityCache',
  }),
});

export interface HeldQueryAnswer {
  readonly rows: Record<string, unknown>[];
}

export interface EntityHeldOptions {
  readonly entity: HeldEntity;
  readonly query: (text: string, values: unknown[]) => Promise<HeldQueryAnswer>;
  readonly store: () => Promise<JobFileStore>;
  readonly typeMap?: HeldTypeMap;
  readonly maximumConfigBytes?: number;
}

const executionRowSchema = z.object({
  job_id: z.uuid(),
  execution_id: z.uuid(),
  type: z.string(),
  batch_size: z.number().int().min(1).max(1000),
  target_count: z.number().int().nonnegative(),
  released: z.array(z.number().int().nonnegative()),
});

const jobConfigSchema = z.object({
  batchSize: z.number().int().min(1).max(1000),
  data: z.record(z.string(), z.unknown()),
});

const heldExecutionSql =
  'SELECT job_id, execution_id, type, batch_size, target_count, released ' +
  'FROM cc.entity_held_executions($1::text, $2::text[], $3::text)';

const MAX_CACHED_JOBS = 32;

/**
 * The held set of one entity type (design section 2.5, slice 10c ruling).
 *
 * A running execution holds every item of its jobConfig data key, except the items of a batch
 * whose release-step batch row ended. Jobs of every requester count. The PostgreSQL read answers
 * execution state only; this class reads each jobConfig once and keeps its ordered ID list in
 * process memory, because a jobConfig is write-once.
 */
export class EntityHeld {
  private readonly types: readonly string[];
  private readonly dataKey: string;
  private readonly step: string;
  private readonly query: EntityHeldOptions['query'];
  private readonly store: EntityHeldOptions['store'];
  private readonly maximumBytes: number;
  private readonly configIds = new Map<string, string[]>();

  constructor(options: EntityHeldOptions) {
    const profile = (options.typeMap ?? HELD_TYPE_MAP)[options.entity];
    if (!profile) throw new TypeError('The held entity type is not mapped.');
    this.types = profile.types;
    this.dataKey = profile.dataKey;
    this.step = profile.step;
    this.query = options.query;
    this.store = options.store;
    this.maximumBytes = options.maximumConfigBytes ?? maximumJobConfigBytes;
  }

  /**
   * Answers the subset of `ids` that a non-terminal execution of `customerId` holds, in the
   * caller's order. A SQL, store, schema, or cap fault marks no row from this read.
   */
  async heldIds(customerId: string, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    try {
      if (this.types.length === 0) return [];
      const answer = await this.query(heldExecutionSql, [
        customerId,
        [...this.types],
        this.step,
      ]);
      const rows = z.array(executionRowSchema).parse(answer.rows ?? []);
      const wanted = new Set(ids);
      const held = new Set<string>();
      for (const row of rows) {
        if (!this.types.includes(row.type)) continue;
        const items = await this.orderedIds(row.job_id);
        const released = new Set(row.released);
        const end = Math.min(items.length, row.target_count);
        for (let index = 0; index < end; index += 1) {
          if (released.has(Math.floor(index / row.batch_size))) continue;
          const id = items[index]!;
          if (wanted.has(id)) held.add(id);
        }
      }
      return ids.filter((id) => held.has(id));
    } catch (error) {
      logSwallowedError('EntityHeld', error);
      return [];
    }
  }

  /** The ordered item IDs of one jobConfig, read once per job ID. */
  private async orderedIds(jobId: string): Promise<string[]> {
    const cached = this.configIds.get(jobId);
    if (cached) return cached;
    const fileStore = await this.store();
    const value = await fileStore.readJson(
      jobConfigPath(jobId),
      this.maximumBytes,
    );
    const config = jobConfigSchema.parse(value);
    const items = config.data[this.dataKey];
    if (!Array.isArray(items))
      throw new Error(`The jobConfig has no ${this.dataKey} item list.`);
    const ids: string[] = [];
    for (const item of items) {
      if (typeof item !== 'object' || item === null || Array.isArray(item))
        throw new Error('The jobConfig item is not an object.');
      const keys = Object.keys(item);
      if (keys.length !== 1)
        throw new Error('The jobConfig item does not hold one key.');
      ids.push(keys[0]!);
    }
    this.remember(jobId, ids);
    return ids;
  }

  private remember(jobId: string, ids: string[]): void {
    if (this.configIds.size >= MAX_CACHED_JOBS) {
      const oldest = this.configIds.keys().next().value;
      if (oldest !== undefined) this.configIds.delete(oldest);
    }
    this.configIds.set(jobId, ids);
  }
}
