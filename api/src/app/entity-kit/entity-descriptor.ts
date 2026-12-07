/**
 * The server entity descriptor (design section 4, defaults D1 and D14).
 *
 * The descriptor is one plain typed object per entity. Every kit function takes it as its
 * first argument. The kit holds no abstract base class, no generic repository, and no
 * registry. Each card adds the fields of its layer.
 */
import type { z } from 'zod';
import type { Action, EntityType } from '@campus/application-contracts';

/** The value adder of one statement: it appends a value and answers its placeholder. */
export type Add = (value: unknown) => string;

/** The grouped fields of a query, outermost first, and the keys of the open group. */
export interface EntityGrouping {
  readonly by: readonly string[];
  readonly keys: readonly string[];
}

/** One group of a grouped selection: its filters, its grouped fields, and its group keys. */
export interface EntitySelectionGroup<P> {
  readonly predicates: readonly P[];
  readonly by: readonly string[];
  readonly route: readonly string[];
}

/** A selection as the storage holds it. The groups are absent on the user entity. */
export interface EntitySelection<P> {
  readonly terms: readonly (readonly P[])[];
  readonly groups?: readonly EntitySelectionGroup<P>[];
  readonly additions: readonly string[];
  readonly exceptions: readonly string[];
}

/**
 * The selection rules of one entity (design section 4, row EK-B3 `selection`). The kit reads
 * every storage key, every schema, and every group rule from this field.
 */
export interface EntitySelectionConfig<P> {
  /** The Redis key prefix of a stored selection, ending with its separator. */
  readonly prefix: string;
  /** The predicate schema of one selection term. */
  readonly predicate: z.ZodType<P>;
  /** The group scope schema of a grouped entity. Absent when the entity has no groups. */
  readonly group?: z.ZodType<EntitySelectionGroup<P>>;
  /** The removed marker column of the selection IDs statement. */
  readonly removedColumn: string;
}

/** One grid or group query of the slice. */
export interface EntityQuery<P, S> {
  readonly predicates: readonly P[];
  readonly sort: S;
  readonly group?: EntityGrouping | null;
  readonly offset: number;
  readonly limit: number;
}

/** One requested row of the by-IDs read, with the entry version that Redis holds. */
export interface EntityEntryRef {
  readonly id: string;
  readonly version: number | null;
}

/** The entity parts of the by-IDs statement: the entry version and the conditional columns. */
export interface EntityRowsByIdConfig {
  readonly entryVersion: string;
  /** A record version that the users read carries beside the entry version. */
  readonly recordVersion?: string;
  /** The record columns as `[expression, alias]` pairs. */
  readonly columns: readonly (readonly [string, string])[];
  /** A select expression that follows the record columns, such as the support date. */
  readonly extraSelect?: string;
}

/** The sync state row of the entity: its table and the column of its published count. */
export interface EntityInventory {
  /** The sync state table, with its schema. */
  readonly table: string;
  /** The column that holds the published count of the entity. */
  readonly countColumn: string;
}

/** One Redis value of the entity: the entry version and the record that it serves. */
export interface EntityEntryValue {
  readonly version: number;
  readonly record: unknown;
}

/**
 * The cached entry of the entity. The schema parses one Redis value. The overlay turns a
 * current record into a row. An entity without an overlay serves the record as it is stored.
 */
export interface EntityEntry<Row> {
  readonly schema: {
    readonly parse: (value: unknown) => EntityEntryValue;
  };
  readonly overlay?: (
    entry: EntityEntryValue,
    row: Record<string, unknown>,
    now: number,
  ) => Row;
}

export interface EntityDescriptor<P, S, Row = unknown, Detail = unknown> {
  readonly type: EntityType;
  readonly from: string;
  /** The customer ID column of the source, qualified by its alias. */
  readonly customerColumn: string;
  readonly idColumn: string;
  readonly selectColumns: string;
  readonly predicateClauses: (predicates: readonly P[], add: Add) => string[];
  readonly orderBy: (sort: S) => string;
  /** The keys, order, and clauses of a grouped entity. Absent when the entity has no groups. */
  readonly grouping?: {
    readonly keys: Readonly<Record<string, string>>;
    readonly order: Readonly<Record<string, string>>;
    readonly clauses: (
      by: readonly string[],
      keys: readonly string[],
      add: Add,
    ) => string[];
  } | null;
  /** The OrgUnit path column, for the scope clause of OU slice S1. */
  readonly scopeColumn?: string;
  readonly rowsById: EntityRowsByIdConfig;
  readonly row: (row: Record<string, unknown>, cutoff: number) => Row;
  readonly detail: (row: Record<string, unknown>, cutoff: number) => Detail;
  /** An entity filter of the refreshing statement. Absent counts a refresh of any entity. */
  readonly refreshingFilter?: string;
  /** The gate statement of the entity. It calls `cc.entity_job_reader` with its type (EK-B4). */
  readonly gateSql: string;
  /** The select list of the selection IDs statement. */
  readonly selectionSelect: string;
  /** A select expression that the detail statement adds after the grid columns. */
  readonly detailColumns?: string;
  /** The alias of a row count in the OU list and the group list. */
  readonly countAlias: string;
  /** The sync state table and the count column of the grid page total. */
  readonly inventory: EntityInventory;
  /** The cached entry of the read path. */
  readonly entry: EntityEntry<Row>;
  /**
   * The freshness cutoff of the entity at `now`, in milliseconds. An entity without a
   * freshness window answers 0, so it never counts as stale.
   */
  readonly freshness: (now: number) => number;
  /** The parts of the query that the cache key covers, in order (N5). */
  readonly cacheKeyParts: (query: EntityQuery<P, S>) => readonly unknown[];
  /** The record field that holds the ID of the entry and of the row. */
  readonly recordIdField: string;
  /** The 404 reason of a detail read that answers no row (N3). */
  readonly notFound: string;
  /** The 503 reason of a refresh store failure. */
  readonly storeUnavailable: string;
  /** The logger context of a swallowed refresh-store failure. */
  readonly refreshLog: string;
  /** The selection rules of the entity. */
  readonly selection: EntitySelectionConfig<P>;
  /** The read action that opens the entity feed and its ping (design section 4, EK-B4). */
  readonly readAction: Action;
  /** The forwarding rules of the entity stream (design section 4, EK-B4). */
  readonly stream: EntityStreamConfig;
}

/**
 * The forwarding rules of one entity stream (design section 4, row EK-B4 `stream`).
 *
 * `jobFinishedType`, `extraEvents`, and `hiddenFailures` name the parts of that row and the
 * two twin rules that the shared feed keeps per entity. The feed parses every event that it
 * sends with `schema`.
 */
export interface EntityStreamConfig {
  /** The stream event schema of the entity. It parses every event that the feed sends. */
  readonly schema: { parse(value: unknown): unknown };
  /** True adds `entityType` to the `job-finished` event. */
  readonly jobFinishedType: boolean;
  /** The extra events of the entity. The feed forwards one with no read. */
  readonly extraEvents: readonly string[];
  /** The sync state fields that a hidden failure clears. */
  readonly hiddenFailures: readonly string[];
}
