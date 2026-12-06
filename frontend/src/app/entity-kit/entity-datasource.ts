import type {
  ColumnState,
  GridState,
  IServerSideDatasource,
  IServerSideGetRowsParams,
} from 'ag-grid-community';
// The selection module declares the grid option that Show All Selected reads.
import type {} from '@libregrid/server-side-selection';
import type {
  EntityGroupPage,
  EntityPage,
  EntityQueryDescriptor,
  EntityQueryParts,
  EntitySortModelEntry,
  EntityStreamEvent,
} from './entity-descriptor';

/**
 * The query datasource and the pending datasource of one entity (design section 5, EK-F2).
 *
 * The adapter turns LibreGrid block requests into the query of the entity. The descriptor
 * supplies the filter rules, the sort rules, the grouping rules, and the view that the
 * store's loader reads. This module names no route, field, or noun of an entity.
 */

/** What one query datasource reads and reports. */
export interface EntityDatasourceInput<TRow, TParts extends EntityQueryParts> {
  /** Reads one page of the query. */
  readonly load: (
    offset: number,
    limit: number,
    view: TParts['view'],
  ) => Promise<EntityPage<TRow> | null>;
  /** Reports each loaded page, after the grid receives its rows. */
  readonly onLoaded?: (page: EntityPage<TRow>) => void;
  /** The selection key of Show All Selected. */
  readonly selection?: TParts['selectionKey'];
  /** Reads one grouped level, outermost first. */
  readonly loadGroups?: (
    view: TParts['view'],
  ) => Promise<EntityGroupPage | null>;
  /** The columns of the grid's attribute filters, when the entity has them. */
  readonly columns?: () => readonly TParts['column'][];
  /** The predicates that the grid has no column filter for (R4). */
  readonly kept?: () => readonly TParts['predicate'][];
  /** Reports a filter that matches no row, so the page shows its recovery (R6). */
  readonly unmatchable?: () => void;
}

/**
 * Adapt LibreGrid block requests to the query endpoint (GRID-01).
 *
 * A block reads the predicates of its filter model, the sort of its sort model, and the
 * grouped fields of its row groups. The descriptor turns them into the view that the
 * loader reads.
 */
export function entityDatasource<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  input: EntityDatasourceInput<TRow, TParts>,
): IServerSideDatasource<TRow> {
  const grouping = descriptor.grouping;
  const columns = (): readonly TParts['column'][] => input.columns?.() ?? [];
  return {
    getRows(params: IServerSideGetRowsParams<TRow>) {
      let predicates: TParts['predicate'][];
      let by: TParts['groupField'][] = [];
      try {
        const modeled = descriptor.filter.predicates(
          params.request.filterModel,
          columns(),
        );
        const kept = input.kept?.() ?? [];
        predicates = descriptor.filter.keep
          ? descriptor.filter.keep(modeled, kept)
          : modeled;
        if (grouping)
          by = (params.request.rowGroupCols ?? []).map((column) =>
            grouping.field(column.id),
          );
      } catch (error) {
        // A filter that matches no row answers an empty page, not a load failure (R6).
        if (descriptor.filter.emptySet?.(error)) {
          input.unmatchable?.();
          params.success({ rowData: [], rowCount: 0 });
          return;
        }
        params.fail();
        return;
      }
      const keys = params.request.groupKeys ?? [];
      const view = descriptor.view({
        predicates,
        sort: descriptor.sort.model(params.request.sortModel),
        // Show All Selected limits the query to this tab's selection.
        selection:
          input.selection && params.api.getGridOption('ssrmSelectionViewActive')
            ? input.selection
            : null,
        ...(by.length ? { group: { by, keys: [...keys] } } : {}),
      });
      if (by.length && keys.length < by.length) {
        if (!input.loadGroups) return params.fail();
        input.loadGroups(view).then(
          (page) => {
            if (!page) return params.fail();
            // LibreGrid reads each group row's key and keeps it for the grouped column.
            params.success({
              rowData: page.groups as unknown as TRow[],
              rowCount: page.groupCount,
            });
          },
          () => params.fail(),
        );
        return;
      }
      const offset = params.request.startRow ?? 0;
      const limit =
        grouping && by.length
          ? grouping.limit
          : Math.min(
              200,
              Math.max(1, (params.request.endRow ?? offset + 100) - offset),
            );
      input.load(offset, limit, view).then(
        (page) => {
          if (!page) return params.fail();
          params.success({ rowData: page.rows, rowCount: page.matching });
          input.onLoaded?.(page);
        },
        () => params.fail(),
      );
    },
  };
}

/**
 * Sort the pending view's rows in the browser. The server orders a query by its sort
 * column with nulls last, then by the row ID in the same direction. The pending view has
 * no server query, so it follows the same order here.
 */
export function sortEntityRows<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  rows: readonly TRow[],
  sort: TParts['sort'],
): TRow[] {
  const direction = sort.direction === 'desc' ? -1 : 1;
  const id = (row: TRow): string => String(row[descriptor.rowId]);
  const byId = (left: TRow, right: TRow): number =>
    id(left) < id(right) ? -direction : id(left) > id(right) ? direction : 0;
  return [...rows].sort((left, right) => {
    const leftValue = descriptor.sort.pendingValue(left, sort.field);
    const rightValue = descriptor.sort.pendingValue(right, sort.field);
    // A missing value sorts last in both directions, as NULLS LAST does.
    if (leftValue === null && rightValue === null) return byId(left, right);
    if (leftValue === null) return 1;
    if (rightValue === null) return -1;
    const order =
      typeof leftValue === 'number' && typeof rightValue === 'number'
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue), 'en-US');
    return order === 0 ? byId(left, right) : order * direction;
  });
}

/** The sort of a grid sort model, or the initial sort of a grid that names none. */
export function entitySortFromModel<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  model: readonly EntitySortModelEntry[] | undefined,
): TParts['sort'] {
  return descriptor.sort.model(model);
}

/** Partial, so columns keep the hidden and pinned settings of their definitions. */
export function entityDefaultGridState<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>): GridState {
  const initial = descriptor.sort.initial;
  return {
    sort: { sortModel: [{ colId: initial.field, sort: initial.direction }] },
    partialColumnState: true,
  };
}

/** The server keeps the selection. Restoring row selection state would fight it. */
export function entitySavedGridState<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  _descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  state: GridState,
): GridState {
  const rest = { ...state };
  delete rest.rowSelection;
  return rest;
}

/**
 * A saved sort model orders its entries by priority. Column state arrives in column
 * order, so sortIndex decides which sort comes first (B5).
 */
export function sortModelFromColumnState<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  _descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  state: readonly ColumnState[],
): EntitySortModelEntry[] {
  return state
    .filter(
      (item): item is ColumnState & { sort: 'asc' | 'desc' } =>
        item.sort === 'asc' || item.sort === 'desc',
    )
    .sort(
      (left, right) =>
        (left.sortIndex ?? Number.MAX_SAFE_INTEGER) -
        (right.sortIndex ?? Number.MAX_SAFE_INTEGER),
    )
    .map((item) => ({ colId: item.colId, sort: item.sort }));
}

/** The pending view's datasource. */
export interface EntityPendingDatasource<TRow>
  extends IServerSideDatasource<TRow> {
  /**
   * Replace cached records with newer observations. A live refresh updates the grid
   * nodes; this keeps the next sort or page from restoring the old row (D7).
   */
  update(rows: readonly TRow[]): void;
}

/** The selection of the tab, so Show All Selected narrows the pending rows (R1-A). */
export interface EntityPendingSelection<TKey> {
  key: TKey;
  resolve: (ids: readonly string[]) => Promise<Record<string, boolean>>;
}

/**
 * The pending view's datasource (DRAFT-02, addendum section 5). One read answers the whole
 * view, because a draft holds at most 500 rows. Paging and a new sort reuse that answer, and
 * the browser sorts the rows by the grid's active sort model.
 */
export function entityPendingDatasource<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  load: () => Promise<TRow[] | null>,
  selection?: EntityPendingSelection<TParts['selectionKey']>,
): EntityPendingDatasource<TRow> {
  let read: Promise<TRow[] | null> | null = null;
  /** The rows of the one read, with every later observation applied. */
  let cached: TRow[] | null = null;
  const id = (row: TRow): string => String(row[descriptor.rowId]);
  /** Observations that arrived before the read answered, by row ID. */
  const observed = new Map<string, TRow>();
  const version = descriptor.rowVersion;
  /**
   * The newer of the read row and an observation, so a late old answer never regresses.
   * An entity without a row version takes the latest observation.
   */
  const merge = (rows: readonly TRow[]): TRow[] =>
    rows.map((row) => {
      const seen = observed.get(id(row));
      if (!seen) return row;
      if (version) return version(seen) >= version(row) ? seen : row;
      return seen;
    });
  return {
    getRows(params: IServerSideGetRowsParams<TRow>) {
      read ??= load();
      read.then(
        async (rows) => {
          if (!rows) return params.fail();
          cached = cached ? merge(cached) : merge(rows);
          let visible = cached;
          // Show All Selected asks the server for the selected rows of this tab, and the
          // pending view then keeps the ones that its rows answer (R1-A).
          if (
            selection &&
            descriptor.selection.pending.resolve &&
            params.api.getGridOption('ssrmSelectionViewActive') === true
          ) {
            try {
              const selected = await selection.resolve(
                cached.map((row) => id(row)),
              );
              visible = cached.filter((row) => selected[id(row)] === true);
            } catch {
              // The selection answer failed, so the view cannot name its rows.
              return params.fail();
            }
          }
          const sorted = sortEntityRows(
            descriptor,
            visible,
            descriptor.sort.model(params.request.sortModel),
          );
          const start = params.request.startRow ?? 0;
          const end = Math.min(
            params.request.endRow ?? start + 100,
            sorted.length,
          );
          params.success({
            rowData: sorted.slice(start, end),
            rowCount: sorted.length,
          });
        },
        () => params.fail(),
      );
    },
    update(rows) {
      for (const row of rows) {
        const seen = observed.get(id(row));
        if (seen && version && version(seen) > version(row)) continue;
        observed.set(id(row), row);
      }
      if (cached) cached = merge(cached);
    },
  };
}
