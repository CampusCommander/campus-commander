import type { ColumnState } from 'ag-grid-community';
import { z } from 'zod';

/**
 * The saved column layout of one person and one grid (owner Q1 A and Q2 A).
 *
 * The layout holds the shown or hidden state, the order, the width, and the pinned side of
 * each column. It holds no row data, sort, filter, grouping, page, or view flag. A browser
 * entry holds one layout for one grid and one person. This module reads, checks, and writes
 * that entry. It names no route, field, or noun of an entity, so a later grid calls it with
 * its own grid ID.
 */

/** The settings of one column. */
export interface EntityColumnLayoutItem {
  colId: string;
  hide: boolean;
  width: number;
  pinned: 'left' | 'right' | null;
}

/** The column settings of one person and one grid. */
export interface EntityColumnLayout {
  version: 1;
  columns: EntityColumnLayoutItem[];
}

/** What an apply or a write treats as fixed. */
export interface EntityColumnLayoutOptions {
  /** Columns that the layout never holds and an apply never changes. */
  omit?: readonly string[];
  /** Columns whose pinned side stays at the definition value. */
  lockPinned?: readonly string[];
}

/** A write also compares a column outside the recorded default with its definition. */
export interface EntityColumnLayoutWriteOptions
  extends EntityColumnLayoutOptions {
  definitions?: readonly EntityColumnLayoutItem[];
  /** The columns that the grid holds now. A removed column leaves the comparison (E7). */
  active?: readonly string[];
}

/** The browser storage of a grid. A spec passes its own store. */
type ColumnLayoutStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The `localStorage` prefix of one layout entry. */
export const COLUMN_LAYOUT_STORAGE_PREFIX = 'cc.grid-layout.';

/** The browser storage global that holds the layout entries. */
export const COLUMN_LAYOUT_STORAGE_GLOBAL = 'localStorage';

/** The one save delay of a grid (E4). */
export const COLUMN_LAYOUT_SAVE_DELAY = 300;

/** The state sources that a saved layout follows (E4). */
const columnLayoutSources = [
  'columnVisibility',
  'columnOrder',
  'columnSizing',
  'columnPinning',
] as const;

/**
 * True when a state event changed a column setting (E4). The grid start and the layout
 * apply are not a person's change.
 */
export function isColumnLayoutChange(
  sources: readonly string[] | undefined,
): boolean {
  if (!sources?.length) return false;
  if (sources.some((source) => source === 'gridInitializing')) return false;
  return sources.some((source) =>
    (columnLayoutSources as readonly string[]).includes(source),
  );
}

/** The service columns of AG Grid. A layout never holds them. */
const serviceColumnPrefixes = ['ag-Grid-SelectionColumn', 'ag-Grid-AutoColumn'];

/** True for a service column. Its settings stay at the definition (E5, G10). */
function isServiceColumnId(colId: string): boolean {
  return serviceColumnPrefixes.some((prefix) => colId.startsWith(prefix));
}

const columnLayoutItemSchema = z.strictObject({
  colId: z.string().min(1),
  hide: z.boolean(),
  width: z.number().finite().positive(),
  pinned: z.enum(['left', 'right']).nullable(),
});

const columnLayoutSchema = z.strictObject({
  version: z.literal(1),
  columns: z.array(columnLayoutItemSchema),
});

/**
 * The recorded default layout of each grid, for the page life. The first state of a grid
 * before a layout applies is its default layout (E7). A column that appears later, such as
 * an attribute column, reaches the record before its layout applies.
 */
const defaultColumns = new Map<string, EntityColumnLayoutItem[]>();

/** The entry key of one grid and one person (E2). */
export function columnLayoutStorageKey(
  gridId: string,
  principalId: string,
): string {
  return `${COLUMN_LAYOUT_STORAGE_PREFIX}${gridId}.${principalId}`;
}

function browserStorage(): ColumnLayoutStorage | null {
  try {
    const globals = globalThis as unknown as Record<
      string,
      ColumnLayoutStorage | undefined
    >;
    return globals[COLUMN_LAYOUT_STORAGE_GLOBAL] ?? null;
  } catch {
    return null;
  }
}

/** One item of a column state. A service column, or a column without a width, holds none. */
function layoutItem(column: ColumnState): EntityColumnLayoutItem | null {
  if (isServiceColumnId(column.colId)) return null;
  const width = column.width;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0)
    return null;
  return {
    colId: column.colId,
    hide: column.hide === true,
    width,
    pinned:
      column.pinned === 'left' || column.pinned === 'right'
        ? column.pinned
        : null,
  };
}

/** The layout items of one column state, in state order. */
export function entityColumnLayoutItems(
  state: readonly ColumnState[],
): EntityColumnLayoutItem[] {
  const items: EntityColumnLayoutItem[] = [];
  for (const column of state) {
    const item = layoutItem(column);
    if (item) items.push(item);
  }
  return items;
}

/** The layout of one column state, without the columns that the caller omits (E5). */
export function layoutFromColumnState(
  state: readonly ColumnState[],
  omit: readonly string[] = [],
): EntityColumnLayout {
  const omitted = new Set(omit);
  return {
    version: 1,
    columns: entityColumnLayoutItems(state).filter(
      (item) => !omitted.has(item.colId),
    ),
  };
}

/** Record the default layout of a grid. A recorded column keeps its first state (E7). */
export function recordDefaultColumnLayout(
  gridId: string,
  state: readonly ColumnState[],
): void {
  const recorded = defaultColumns.get(gridId) ?? [];
  const known = new Set(recorded.map((item) => item.colId));
  const added = entityColumnLayoutItems(state).filter(
    (item) => !known.has(item.colId),
  );
  defaultColumns.set(gridId, [...recorded, ...added]);
}

/** Start a new page life. The specs call it between cases. */
export function resetColumnLayoutDefaults(): void {
  defaultColumns.clear();
}

/** The recorded default layout of one grid (E7). */
export function defaultColumnLayout(gridId: string): EntityColumnLayout {
  return {
    version: 1,
    columns: (defaultColumns.get(gridId) ?? []).map((item) => ({ ...item })),
  };
}

/** Remove the saved layout of one person and one grid (E7). */
export function clearColumnLayout(
  gridId: string,
  principalId: string | null,
): void {
  if (!principalId) return;
  removeEntry(browserStorage(), columnLayoutStorageKey(gridId, principalId));
}

function sameItem(
  left: EntityColumnLayoutItem,
  right: EntityColumnLayoutItem,
): boolean {
  return (
    left.colId === right.colId &&
    left.hide === right.hide &&
    left.width === right.width &&
    left.pinned === right.pinned
  );
}

function sameColumns(
  left: readonly EntityColumnLayoutItem[],
  right: readonly EntityColumnLayoutItem[],
): boolean {
  if (left.length !== right.length) return false;
  for (const [index, item] of left.entries()) {
    const other = right[index];
    if (!other || !sameItem(item, other)) return false;
  }
  return true;
}

/** True when a layout equals the default layout of its grid (E7). */
export function isDefaultColumnLayout(
  gridId: string,
  layout: EntityColumnLayout,
  options: EntityColumnLayoutWriteOptions = {},
): boolean {
  const omitted = new Set(options.omit ?? []);
  // R4: a column that the grid no longer holds leaves the expected layout, so a deleted
  // attribute never keeps the entry alive.
  const active = options.active ? new Set(options.active) : null;
  const expected = (defaultColumns.get(gridId) ?? [])
    .filter(
      (item) =>
        !omitted.has(item.colId) && (!active || active.has(item.colId)),
    )
    .map((item) => ({ ...item }));
  const known = new Set(expected.map((item) => item.colId));
  for (const definition of options.definitions ?? []) {
    if (omitted.has(definition.colId) || known.has(definition.colId)) continue;
    if (active && !active.has(definition.colId)) continue;
    // A definition compares only while the layout holds the column. A column that the
    // grid does not hold yet stays out of the default layout.
    if (!layout.columns.some((item) => item.colId === definition.colId))
      continue;
    known.add(definition.colId);
    expected.push({ ...definition });
  }
  return sameColumns(layout.columns, expected);
}

/**
 * The full column state that a layout asks for (E5). Each column of the entry that the grid
 * holds takes the entry order and settings. Each column that the entry does not name keeps
 * the state that the caller passes, which is the definition after a grid start or a column
 * rebuild. A column outside the state drops from the apply.
 */
export function columnStateFromLayout(
  layout: EntityColumnLayout,
  defaults: readonly ColumnState[],
  options: EntityColumnLayoutOptions = {},
): ColumnState[] {
  const omitted = new Set(options.omit ?? []);
  const locked = new Set(options.lockPinned ?? []);
  const current = new Map(
    defaults.map((column) => [column.colId, column] as const),
  );
  const named = new Set<string>();
  const state: ColumnState[] = [];
  for (const item of layout.columns) {
    // R1: a stored service-column item never changes the selection or group column.
    if (isServiceColumnId(item.colId)) continue;
    const column = current.get(item.colId);
    if (!column || omitted.has(item.colId) || named.has(item.colId)) continue;
    named.add(item.colId);
    state.push({
      colId: item.colId,
      hide: item.hide,
      width: item.width,
      pinned: locked.has(item.colId) ? (column.pinned ?? null) : item.pinned,
    });
  }
  for (const column of defaults) {
    // A service column never takes stored settings, and it keeps its place in the order.
    if (named.has(column.colId)) continue;
    state.push({
      colId: column.colId,
      hide: column.hide === true,
      width: column.width,
      pinned: column.pinned ?? null,
    });
  }
  return state;
}

/**
 * Fold the saved items of the columns that the grid does not hold yet into a current
 * layout (E6). The users grid reads the attribute columns after it starts, so a save before
 * the first attribute set keeps those items. A caller that names the arriving columns folds
 * only those, so an older entry never replays over a column that the grid already held (R2).
 */
export function mergeColumnLayout(
  saved: EntityColumnLayout | null,
  current: EntityColumnLayout,
  only?: readonly string[],
): EntityColumnLayout {
  if (!saved) return current;
  const wanted = only ? new Set(only) : null;
  const placed = new Set(current.columns.map((item) => item.colId));
  const columns = current.columns.map((item) => ({ ...item }));
  const savedIndex = new Map(
    saved.columns.map((item, index) => [item.colId, index] as const),
  );
  for (const item of saved.columns) {
    if (isServiceColumnId(item.colId)) continue;
    if (placed.has(item.colId)) continue;
    if (wanted && !wanted.has(item.colId)) continue;
    placed.add(item.colId);
    // The missing column lands after the nearest saved column that the grid holds, so
    // the saved order survives the first attribute set.
    let at = 0;
    for (
      let index = (savedIndex.get(item.colId) ?? 0) - 1;
      index >= 0;
      index--
    ) {
      const before = saved.columns[index];
      if (!before) continue;
      const found = columns.findIndex(
        (column) => column.colId === before.colId,
      );
      if (found >= 0) {
        at = found + 1;
        break;
      }
    }
    columns.splice(at, 0, { ...item });
  }
  return { version: 1, columns };
}

function removeEntry(storage: ColumnLayoutStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // A storage error opens the default layout and shows no message.
  }
}

/**
 * Read the saved layout of one person and one grid (E2). Without a principal, the function
 * reads nothing. A missing entry answers null. Bad JSON, a bad item, or another version
 * removes the entry and answers null (E5).
 */
export function readColumnLayout(
  gridId: string,
  principalId: string | null,
  storage: ColumnLayoutStorage | null = browserStorage(),
): EntityColumnLayout | null {
  if (!principalId) return null;
  const key = columnLayoutStorageKey(gridId, principalId);
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const parsed = columnLayoutSchema.safeParse(JSON.parse(raw) as unknown);
    if (parsed.success) return parsed.data;
  } catch {
    // A storage error opens the default layout.
  }
  removeEntry(storage, key);
  return null;
}

/**
 * Save the layout of one person and one grid (E2, E7). Without a principal, the function
 * writes nothing. A layout equal to the default removes the entry. A storage error shows no
 * message.
 */
export function writeColumnLayout(
  gridId: string,
  principalId: string | null,
  layout: EntityColumnLayout,
  options: EntityColumnLayoutWriteOptions = {},
  storage: ColumnLayoutStorage | null = browserStorage(),
): void {
  if (!principalId) return;
  const key = columnLayoutStorageKey(gridId, principalId);
  if (isDefaultColumnLayout(gridId, layout, options)) {
    removeEntry(storage, key);
    return;
  }
  try {
    storage?.setItem(key, JSON.stringify(layout));
  } catch {
    // A storage error opens the default layout and shows no message.
  }
}
