import type {
  DefaultColumnMenuItem,
  FilterOpenedEvent,
  GetColumnMenuItemsParams,
  MenuItemDef,
} from 'ag-grid-community';

/**
 * The LibreGrid column menu item that opens a filter popup. Its popup appends only the
 * filter's own GUI and applies nothing, because AG Grid draws Apply and Reset in the
 * filter wrapper. The header filter button and `api.showColumnFilter` open that wrapper.
 */
const COLUMN_FILTER_ITEM = 'columnFilter';

/**
 * Focus the first control of the filter popup. AG Grid focuses a text or date filter
 * input itself. The set filter takes no focus, so Escape never reaches its popup. The
 * popup opens one frame after `showColumnFilter`. A set filter that refreshes its values
 * on open rebuilds its controls when it attaches, so wait that frame before focus lands.
 * A popup that already holds focus keeps it.
 */
function focusFilterPopup(filterGui: HTMLElement): void {
  requestAnimationFrame(() => {
    if (!filterGui.isConnected) return;
    const active = document.activeElement;
    if (active instanceof Node && filterGui.contains(active)) return;
    filterGui
      .querySelector<HTMLElement>('input, button, [tabindex]')
      ?.focus({ preventScroll: true });
  });
}

/**
 * The `filterOpened` handler of both grids. The header filter button and the column menu
 * `Filter` item open a filter popup, and the set filter takes no focus on its own. The
 * Filters tool panel keeps its behavior: it renders each filter in its card, outside a
 * filter popup (gap 2). A popup whose text or date control already holds focus keeps it.
 */
export function focusOpenedFilter(event: FilterOpenedEvent): void {
  if (!event.column.isColumn) return;
  if (event.source === 'TOOLBAR') return;
  if (!event.eGui.closest('.ag-menu')) return;
  focusFilterPopup(event.eGui);
}

/** The `Filter` item that opens the AG Grid filter popup of the column. */
function filterItem(columnId: string): MenuItemDef {
  return {
    name: 'Filter',
    icon: 'filter',
    // The grid's `onFilterOpened` handler moves focus into the popup.
    action: (params) => params.api.showColumnFilter(columnId),
  };
}

/**
 * The column menu items with the `Filter` item replaced. The replacement opens the AG Grid
 * filter popup, so Apply and Reset commit through the filter model that the grid turns into
 * chips. Every other item keeps its place. A column without a filter gets no `Filter` item,
 * as the LibreGrid item hides itself.
 */
export function columnMenuItems(
  params: Pick<GetColumnMenuItemsParams, 'column' | 'defaultItems'>,
): (DefaultColumnMenuItem | MenuItemDef)[] {
  const column = params.column;
  const columnId = column?.getColId();
  const items: (DefaultColumnMenuItem | MenuItemDef)[] = [];
  for (const item of params.defaultItems) {
    if (item !== COLUMN_FILTER_ITEM) {
      items.push(item);
      continue;
    }
    if (columnId !== undefined && column?.getColDef().filter)
      items.push(filterItem(columnId));
  }
  return items;
}
