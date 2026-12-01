import type { Column, FilterOpenedEvent, MenuItemDef } from 'ag-grid-community';
import { vi } from 'vitest';
import { columnMenuItems } from './grid-column-menu';

/** A column whose definition holds the given filter. */
function column(id: string, filter: unknown): Column {
  return {
    getColId: () => id,
    getColDef: () => ({ filter }),
  } as unknown as Column;
}

/** The grid API calls of one Filter item, and the listener that it registers. */
function filterApi() {
  let opened: ((event: FilterOpenedEvent) => void) | undefined;
  const api = {
    showColumnFilter: vi.fn(),
    addEventListener: vi.fn(
      (type: string, listener: (event: FilterOpenedEvent) => void) => {
        if (type === 'filterOpened') opened = listener;
      },
    ),
    removeEventListener: vi.fn(),
  };
  return {
    api,
    open: (event: { column?: unknown; eGui: HTMLElement }) =>
      opened?.(event as FilterOpenedEvent),
  };
}

/** The Filter item of the default menu. */
function filterItemOf(id: string, filter: unknown): MenuItemDef {
  const items = columnMenuItems({
    column: column(id, filter),
    defaultItems: ['sortAscending', 'columnFilter', 'resetColumns'],
  });
  return items[1] as MenuItemDef;
}

const defaultItems = ['sortAscending', 'columnFilter', 'resetColumns'] as const;

it('replaces the column filter item and keeps every other item in place', () => {
  const { api } = filterApi();
  const items = columnMenuItems({
    column: column('model', 'agTextColumnFilter'),
    defaultItems: [...defaultItems],
  });
  expect(items).toHaveLength(3);
  expect(items[0]).toBe('sortAscending');
  expect(items[2]).toBe('resetColumns');
  const filter = items[1] as MenuItemDef;
  expect(filter).toMatchObject({ name: 'Filter', icon: 'filter' });
  filter.action?.({ api } as never);
  expect(api.showColumnFilter).toHaveBeenCalledWith('model');
  expect(api.addEventListener).toHaveBeenCalledWith(
    'filterOpened',
    expect.any(Function),
  );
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

it('moves focus into a set filter popup that takes none', async () => {
  const { api, open } = filterApi();
  const filterGui = document.createElement('div');
  const search = document.createElement('input');
  search.type = 'search';
  filterGui.append(search);
  document.body.append(filterGui);

  filterItemOf('battery', 'agSetColumnFilter').action?.({ api } as never);
  open({
    column: { isColumn: true, getColId: () => 'battery' },
    eGui: filterGui,
  });

  expect(api.removeEventListener).toHaveBeenCalledWith(
    'filterOpened',
    expect.any(Function),
  );
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(document.activeElement).toBe(search);
  filterGui.remove();
});

it('keeps the focus that a text filter takes', async () => {
  const { api, open } = filterApi();
  const filterGui = document.createElement('div');
  const operator = document.createElement('button');
  const input = document.createElement('input');
  filterGui.append(operator, input);
  document.body.append(filterGui);
  input.focus();

  filterItemOf('model', 'agTextColumnFilter').action?.({ api } as never);
  open({
    column: { isColumn: true, getColId: () => 'model' },
    eGui: filterGui,
  });

  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(document.activeElement).toBe(input);
  filterGui.remove();
});
