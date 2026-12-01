import type { Column, MenuItemDef } from 'ag-grid-community';
import { vi } from 'vitest';
import { columnMenuItems } from './grid-column-menu';

/** A column whose definition holds the given filter. */
function column(id: string, filter: unknown): Column {
  return {
    getColId: () => id,
    getColDef: () => ({ filter }),
  } as unknown as Column;
}

const defaultItems = [
  'sortAscending',
  'columnFilter',
  'resetColumns',
] as const;

it('replaces the column filter item and keeps every other item in place', () => {
  const showColumnFilter = vi.fn();
  const items = columnMenuItems({
    column: column('model', 'agTextColumnFilter'),
    defaultItems: [...defaultItems],
  });
  expect(items).toHaveLength(3);
  expect(items[0]).toBe('sortAscending');
  expect(items[2]).toBe('resetColumns');
  const filter = items[1] as MenuItemDef;
  expect(filter).toMatchObject({ name: 'Filter', icon: 'filter' });
  filter.action?.({ api: { showColumnFilter } } as never);
  expect(showColumnFilter).toHaveBeenCalledWith('model');
});

it('adds no Filter item for a column without a filter', () => {
  const items = columnMenuItems({
    column: column('details', false),
    defaultItems: [...defaultItems],
  });
  expect(items).toEqual(['sortAscending', 'resetColumns']);
});

it('adds no Filter item for a column group', () => {
  const items = columnMenuItems({
    column: null,
    defaultItems: [...defaultItems],
  });
  expect(items).toEqual(['sortAscending', 'resetColumns']);
});