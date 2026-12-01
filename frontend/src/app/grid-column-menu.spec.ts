import type { Column, FilterOpenedEvent, MenuItemDef } from 'ag-grid-community';
import { vi } from 'vitest';
import { columnMenuItems, focusOpenedFilter } from './grid-column-menu';

/** A column whose definition holds the given filter. */
function column(id: string, filter: unknown): Column {
  return {
    getColId: () => id,
    getColDef: () => ({ filter }),
  } as unknown as Column;
}

const defaultItems = ['sortAscending', 'columnFilter', 'resetColumns'] as const;

/** A `filterOpened` event for one filter GUI, opened from the column menu or a tool panel. */
function opened(
  gui: HTMLElement,
  source: FilterOpenedEvent['source'] = 'COLUMN_MENU',
): FilterOpenedEvent {
  return {
    column: { isColumn: true, getColId: () => 'battery' },
    source,
    eGui: gui,
  } as unknown as FilterOpenedEvent;
}

/** A filter popup that holds a set filter's search box and value list. */
function popup(): {
  menu: HTMLElement;
  gui: HTMLElement;
  search: HTMLInputElement;
} {
  const menu = document.createElement('div');
  menu.className = 'ag-menu ag-filter-menu';
  const gui = document.createElement('div');
  gui.className = 'ag-filter';
  const search = document.createElement('input');
  search.type = 'search';
  search.setAttribute('aria-label', 'Search filter values');
  gui.append(search);
  menu.append(gui);
  document.body.append(menu);
  return { menu, gui, search };
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

it('replaces the column filter item and keeps every other item in place', () => {
  const api = { showColumnFilter: vi.fn() };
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
  const { menu, gui, search } = popup();

  focusOpenedFilter(opened(gui));
  await frame();

  expect(document.activeElement).toBe(search);
  menu.remove();
});

it('keeps the focus that a text filter takes', async () => {
  const { menu, gui } = popup();
  const input = document.createElement('input');
  gui.append(input);
  input.focus();

  focusOpenedFilter(opened(gui));
  await frame();

  expect(document.activeElement).toBe(input);
  menu.remove();
});

it('ignores a tool panel open', async () => {
  const card = document.createElement('div');
  card.className = 'lgr-filter-card-body';
  const input = document.createElement('input');
  card.append(input);
  document.body.append(card);

  focusOpenedFilter(opened(card, 'TOOLBAR'));
  await frame();

  expect(document.activeElement).not.toBe(input);
  card.remove();
});
