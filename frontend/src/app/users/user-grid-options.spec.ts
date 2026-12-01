import type { IStatusPanelComp, IStatusPanelParams } from 'ag-grid-community';
import type { SsrmSelectionService } from '@libregrid/server-side-selection';
import { vi } from 'vitest';
import { userGridFeatures } from './user-grid-options';
import { focusOpenedFilter } from '../grid-column-menu';

const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';

function features() {
  return userGridFeatures({
    provider: {} as never,
    tabId,
    footer: document.createElement('div'),
    status: document.createElement('div'),
  });
}

it('pages, shows column tools and the status bar, and selects on the server', () => {
  const footer = document.createElement('div');
  const status = document.createElement('div');
  const provider = {
    getSpec: vi.fn(),
    applyOps: vi.fn(),
    resolveSelected: vi.fn(),
  };
  const onSelectionReady = vi.fn();
  const options = userGridFeatures({
    provider,
    tabId,
    footer,
    status,
    onSelectionReady,
  });
  expect(options.pagination).toBe(true);
  expect(options.paginationPageSize).toBe(100);
  expect(options.paginationPageSizeSelector).toEqual([50, 100, 250]);
  // The grid moves focus into the filter popup that the header filter button opens (FSFOC).
  expect(options.onFilterOpened).toBe(focusOpenedFilter);
  const sideBar = options.sideBar as {
    toolPanels: ({ id: string; toolPanelParams: object } | string)[];
  };
  expect(sideBar.toolPanels).toMatchObject([{ id: 'columns' }, 'filters']);
  // LibreGrid creates status panels with new, no Angular injector, and agInit.
  const panels = (options.statusBar?.statusPanels ?? []).map((definition) => {
    const Panel = definition.statusPanel as new () => IStatusPanelComp & {
      agInit?: (params: IStatusPanelParams) => void;
    };
    const panel = new Panel();
    panel.agInit?.({
      ...definition.statusPanelParams,
    } as unknown as IStatusPanelParams);
    return [definition.align, panel.getGui()];
  });
  expect(panels).toEqual([
    ['left', status],
    ['right', footer],
  ]);
  expect(options.rowSelection).toMatchObject({
    mode: 'multiRow',
    selectAll: 'currentPage',
  });
  expect(options.ssrmSelection).toMatchObject({
    provider,
    gridId: 'users',
    tabId,
  });
  const attachFooter = vi.fn();
  const service = { attachFooter } as unknown as SsrmSelectionService;
  options.ssrmSelection?.onReady?.(service);
  expect(attachFooter).toHaveBeenCalledWith(footer);
  expect(onSelectionReady).toHaveBeenCalledWith(service);
});

it('replaces the column filter item and keeps every other item in place', () => {
  const items = features().getColumnMenuItems?.({
    column: {
      getColId: () => 'primaryEmail',
      getColDef: () => ({ filter: 'agTextColumnFilter' }),
    },
    defaultItems: ['sortAscending', 'columnFilter', 'resetColumns'],
  } as never);
  expect(items).toEqual([
    'sortAscending',
    { name: 'Filter', icon: 'filter', action: expect.any(Function) },
    'resetColumns',
  ]);
});

it('offers no Filter item for a column without a filter', () => {
  const items = features().getColumnMenuItems?.({
    column: {
      getColId: () => 'details',
      getColDef: () => ({ filter: false }),
    },
    defaultItems: ['sortAscending', 'columnFilter'],
  } as never);
  expect(items).toEqual(['sortAscending']);
});
