import type {
  DefaultColumnMenuItem,
  GetColumnMenuItemsParams,
  MenuItemDef,
} from 'ag-grid-community';

/**
 * The LibreGrid column menu item that opens a filter popup. Its popup appends only the
 * filter's own GUI and applies nothing, because AG Grid draws Apply and Reset in the
 * filter wrapper. The header filter button and `api.showColumnFilter` open that wrapper.
 */
const COLUMN_FILTER_ITEM = 'columnFilter';

/** The `Filter` item that opens the AG Grid filter popup of the column. */
function filterItem(columnId: string): MenuItemDef {
  return {
    name: 'Filter',
    icon: 'filter',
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
