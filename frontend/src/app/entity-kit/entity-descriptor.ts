/**
 * The browser descriptor (design section 4). One plain typed object per entity. Every kit
 * function takes it as its first argument, and every entity difference that the browser data
 * layer reads sits here.
 *
 * A kit module never names an entity route, field, or noun. The descriptor of the entity
 * supplies them, and the entity slice holds the value.
 */

import type { FilterModel } from 'ag-grid-community';

/** The event fields that every stream frame of one entity holds. */
export interface EntityStreamEvent {
  /** The frame name: `entity-batch`, `job-finished`, `full-sync`, or a further frame. */
  readonly type: string;
  /**
   * The entity that the event belongs to. Absent on a frame that names no entity, such as the
   * device `job-finished`.
   */
  readonly entityType?: string;
}

/** The parse step of a contract schema that rejects an unreadable frame. */
export interface EntityFrameSchema<TEvent> {
  safeParse(
    value: unknown,
  ):
    | { readonly success: true; readonly data: TEvent }
    | { readonly success: false };
}

/** The parse step of a contract schema that throws on an unreadable body. */
export interface EntityRowsSchema<TRows> {
  parse(value: unknown): TRows;
}

/** The message nouns of one entity. The messages and the banner read them. */
export interface EntityNouns {
  /** One row: `device`. */
  readonly one: string;
  /** More than one row: `devices`. */
  readonly many: string;
}

/** One entity as the browser data layer reads it (design section 4). */
export interface EntityDescriptor<
  TRow,
  TEvent extends EntityStreamEvent = EntityStreamEvent,
> {
  /** The entity type of the stream frames, and the filter of the feed. */
  readonly type: string;
  /** The route prefix of every request. A store passes the rest of the path. */
  readonly route: string;
  /** The row field that holds the row ID. */
  readonly rowId: keyof TRow & string;
  /** The body field of a rows-by-ID request. */
  readonly byIdsField: string;
  /** The most IDs that one rows-by-ID request carries. */
  readonly byIdsLimit: number;
  /** The rows-by-ID answer schema. An unreadable body fails the read. */
  readonly rowsSchema: EntityRowsSchema<readonly TRow[]>;
  /** The stream frame schema of the entity. */
  readonly streamEventSchema: EntityFrameSchema<TEvent>;
  /** The stream frame names that the entity follows. */
  readonly events: readonly string[];
  /** The title of the stale banner. */
  readonly bannerTitle: string;
  /** The message nouns of the entity. */
  readonly nouns: EntityNouns;
  /** The name of the refresh action, such as `Refresh Devices`. */
  readonly refreshButton: string;
  /**
   * The record version of one row. The row refresh drops an answer older than the held record
   * when the descriptor holds it (R8). Absent when an answer replaces the held row.
   */
  readonly rowVersion?: (row: TRow) => number;
  /**
   * The entity replaces named row fields. The row refresh patches a held row when the
   * descriptor sets it (B4). Absent when the store never patches.
   */
  readonly rowPatch?: boolean;
}

/** A sort of one query: a field and a direction. */
export interface EntitySort {
  readonly field: string;
  readonly direction: 'asc' | 'desc';
}

/** One entry of a grid sort model. */
export interface EntitySortModelEntry {
  readonly colId: string;
  readonly sort: 'asc' | 'desc';
}

/** The grouped fields of a query, outermost first, and the keys of the open group. */
export interface EntityGroup<TField extends string = string> {
  by: TField[];
  keys: string[];
}

/** One term of a selection: the predicates that Select All captured. */
export interface EntitySelectionTerm<TPredicate> {
  readonly type: 'all';
  readonly predicates: readonly TPredicate[];
}

/** One group term of a selection: its predicates, the grouped fields, and the group keys. */
export interface EntitySelectionGroup<
  TPredicate,
  TField extends string = string,
> {
  readonly predicates: readonly TPredicate[];
  readonly by: readonly TField[];
  readonly route: readonly string[];
}

/** A selection as the API reports it. The group terms exist only on a grouped entity. */
export interface EntitySelectionSpec<
  TPredicate,
  TField extends string = string,
> {
  readonly terms: readonly EntitySelectionTerm<TPredicate>[];
  readonly groups?: readonly EntitySelectionGroup<TPredicate, TField>[];
  readonly added?: number;
  readonly excluded?: number;
  readonly selectedCount: number;
  readonly expiredAt: string | null;
}

/** One change of a selection, as the grid reports it and as the API receives it. */
export type EntitySelectionOp<TPredicate, TField extends string = string> =
  | { readonly op: 'selectAll'; readonly predicates: readonly TPredicate[] }
  | { readonly op: 'deselectAll' }
  | { readonly op: 'select' | 'deselect'; readonly ids: readonly string[] }
  | {
      readonly op: 'selectGroup' | 'deselectGroup';
      readonly predicates: readonly TPredicate[];
      readonly by: readonly TField[];
      readonly route: readonly string[];
    };

/** One page of a query. */
export interface EntityPage<TRow> {
  readonly rows: TRow[];
  readonly matching: number;
  readonly total: number;
  readonly observedAt: string | null;
  readonly refreshJobId: string | null;
}

/** The rows of one grouped level and their counts. The grid reads each row's key. */
export interface EntityGroupPage {
  readonly groups: readonly unknown[];
  readonly groupCount: number;
  readonly matching: number;
  readonly total: number;
  readonly observedAt: string | null;
}

/** The parts of one grid request that an entity turns into its query view. */
export interface EntityViewParts<
  TPredicate,
  TSort extends EntitySort,
  TGroupField extends string,
  TKey,
> {
  predicates: TPredicate[];
  sort: TSort;
  selection: TKey | null;
  group?: EntityGroup<TGroupField>;
}

/** The key of one grid and one browser tab. */
export interface EntitySelectionKey {
  readonly gridId: string;
  readonly tabId: string;
}

/**
 * The entity types that the datasource and the selection provider read. One interface per
 * entity extends it with the types of that entity (design section 4).
 */
export interface EntityQueryParts {
  predicate: unknown;
  sort: EntitySort;
  groupField: string;
  group: EntityGroup<string>;
  selectionKey: EntitySelectionKey;
  selectionSpec: EntitySelectionSpec<unknown>;
  selectionContext: unknown;
  view: unknown;
  column: unknown;
}

/** How one entity maps a grid filter model to its query predicates and back. */
export interface EntityFilterRules<TPredicate, TColumn> {
  /** The predicates of a grid filter model. Throws on a model that no query can express. */
  predicates(model: unknown, columns: readonly TColumn[]): TPredicate[];
  /** The grid filter model of a selection term's predicates. */
  model(
    predicates: readonly TPredicate[],
    columns: readonly TColumn[],
  ): FilterModel;
  /** The status-bar chip of one predicate. */
  chip(predicate: TPredicate, columns: readonly TColumn[]): string;
  /** True when the error means a filter that matches no row (R6). */
  emptySet?(error: unknown): boolean;
  /** Merge the predicates that no column filter shows (R4). Absent when the grid shows all. */
  keep?(
    modeled: readonly TPredicate[],
    kept: readonly TPredicate[],
  ): TPredicate[];
  /** The predicates of a store context that no column filter shows (R4). */
  unshown?(predicates: readonly TPredicate[]): readonly TPredicate[];
  /** True when a change that no query can express sends nothing instead of a rejection. */
  ignoreOpError?(error: unknown): boolean;
}

/** The grouping rules of one entity. Absent when the entity has no groups. */
export interface EntityGroupingRules<TGroupField extends string> {
  /** One grouped column, or a throw when the column cannot group. */
  field(columnId: string): TGroupField;
  /** The most rows or groups that one grouped level loads. */
  readonly limit: number;
  /** The status-bar label of one group key. */
  label(field: TGroupField, key: string): string;
}

/** The rules that the query datasource reads. */
export interface EntityDatasourceRules<TRow, TParts extends EntityQueryParts> {
  readonly sort: {
    /** The sort of a grid that names no sortable column. */
    readonly initial: TParts['sort'];
    /** The sort of a grid sort model. */
    model(model: readonly EntitySortModelEntry[] | undefined): TParts['sort'];
    /** The value that the pending view orders one row by, or null for a missing value. */
    pendingValue(
      row: TRow,
      field: TParts['sort']['field'],
    ): string | number | null;
  };
  readonly filter: EntityFilterRules<TParts['predicate'], TParts['column']>;
  readonly grouping?: EntityGroupingRules<TParts['groupField']>;
  /** The view of one grid request. */
  view(
    parts: EntityViewParts<
      TParts['predicate'],
      TParts['sort'],
      TParts['groupField'],
      TParts['selectionKey']
    >,
  ): TParts['view'];
}

/** The rules that the selection provider reads. */
export interface EntitySelectionRules<TParts extends EntityQueryParts> {
  readonly selection: {
    /** The grid ID of the selection. */
    readonly gridId: string;
    /** The session storage key of the tab ID. */
    readonly tabKey: string;
    /** The key of one grid and tab. Throws on an unreadable key. */
    key(params: { gridId: string; tabId: string }): TParts['selectionKey'];
    /** The spec of a response body. A strict entity throws on an unreadable body. */
    spec(value: unknown): TParts['selectionSpec'] | null;
    /** The spec of a selection that ended. */
    empty(at: string): TParts['selectionSpec'];
    /** The text of an unavailable selection request. */
    readonly unavailableText: string;
    /** True when each request captures the epoch, the write ticket, and the read ticket. */
    readonly fence: boolean;
    readonly pending: {
      /** True when the pending IDs split into request batches. */
      readonly batches: boolean;
      /** True when Show All Selected resolves the pending rows. */
      readonly resolve: boolean;
    };
    /** The terms of a spec, for the grid. */
    terms(
      spec: TParts['selectionSpec'],
    ): readonly EntitySelectionTerm<TParts['predicate']>[];
    /** The group terms of a spec, for the grid. */
    groups?(
      spec: TParts['selectionSpec'],
    ): readonly EntitySelectionGroup<
      TParts['predicate'],
      TParts['groupField']
    >[];
    /** The predicates that the provider reads from the store context. */
    contextPredicates(
      context: TParts['selectionContext'],
    ): readonly TParts['predicate'][];
    /** The columns that the filter rules read from the store context. */
    contextColumns(
      context: TParts['selectionContext'],
    ): readonly TParts['column'][];
    /** The grouped fields that a group operation sends. */
    contextGroups?(
      context: TParts['selectionContext'],
    ): readonly TParts['groupField'][];
  };
}

/** One entity as the datasource and the selection provider read it. */
export type EntityQueryDescriptor<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
> = EntityDescriptor<TRow, TEvent> &
  EntityDatasourceRules<TRow, TParts> &
  EntitySelectionRules<TParts>;
