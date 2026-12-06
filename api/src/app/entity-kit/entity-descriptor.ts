/**
 * The server entity descriptor (design section 4, defaults D1 and D14).
 *
 * The descriptor is one plain typed object per entity. Every kit function takes it as its
 * first argument. The kit holds no abstract base class, no generic repository, and no
 * registry. Each card adds the fields of its layer.
 */

/** The value adder of one statement: it appends a value and answers its placeholder. */
export type Add = (value: unknown) => string;

/** The grouped fields of a query, outermost first, and the keys of the open group. */
export interface EntityGrouping {
  readonly by: readonly string[];
  readonly keys: readonly string[];
}

/** A selection as the storage holds it. The groups are absent on the user entity. */
export interface EntitySelection<P> {
  readonly terms: readonly (readonly P[])[];
  readonly groups?: readonly {
    readonly predicates: readonly P[];
    readonly by: readonly string[];
    readonly route: readonly string[];
  }[];
  readonly additions: readonly string[];
  readonly exceptions: readonly string[];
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

export interface EntityDescriptor<P, S, Row = unknown, Detail = unknown> {
  readonly type: string;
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
  /** The gate statement of the entity, byte for byte, until card EK-B4 replaces both. */
  readonly gateSql: string;
  /** The select list of the selection IDs statement. */
  readonly selectionSelect: string;
  /** A select expression that the detail statement adds after the grid columns. */
  readonly detailColumns?: string;
  /** The alias of a row count in the OU list and the group list. */
  readonly countAlias: string;
}
