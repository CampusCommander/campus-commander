import type {
  CellKeyDownEvent,
  ColumnState,
  GridState,
  IServerSideGetRowsParams,
} from 'ag-grid-community';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, vi } from 'vitest';
import type { DeviceRow } from '@campus/application-contracts';
import type {
  SelectionSpec,
  ServerSideSelectionProvider,
  SsrmSelectionService,
} from '@libregrid/server-side-selection';
import {
  detailsKeyHandler,
  deviceColumnDefs,
  DeviceGroupCell,
  deviceGroupColumn,
} from './device-columns';
import { DeviceGrid } from './device-grid';
import { detailsTarget } from './device-grid-options';
import { DevicesStore } from './devices.store';
import { AuthStore } from '../auth.store';
import {
  entityDatasource,
  entityDefaultGridState,
  entitySavedGridState,
  entitySortFromModel,
} from '../entity-kit/entity-datasource';
import { EntitySelectionProvider } from '../entity-kit/entity-selection';
import { GROUP_LIMIT, deviceDescriptor } from './device-descriptor';
import {
  columnLayoutStorageKey,
  COLUMN_LAYOUT_STORAGE_GLOBAL,
  resetColumnLayoutDefaults,
  type EntityColumnLayout,
} from '../entity-kit/entity-column-layout';

// The kit keeps the default layout for the page life, so each case starts it again.
afterEach(() => {
  resetColumnLayoutDefaults();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const row: DeviceRow = {
  deviceId: 'synthetic-device-1',
  serialNumber: 'C0A1-0001',
  lastEntitySync: '2026-10-05T12:00:00.000Z',
  stale: false,
  model: 'Lenovo 100e Gen 4',
  assetTag: 'HS-0401',
  orgUnitPath: '/School A',
  lastContact: '2026-10-05T11:58:00Z',
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'replace-soon',
    capacityPercent: 78,
    reportedAt: '2026-10-05T11:00:00Z',
  },
};
type Getter = (params: { data: DeviceRow }) => unknown;

it('orders columns after the details icon and hides optional fields', () => {
  const columns = deviceColumnDefs(() => undefined, {
    now: () => Date.parse('2026-10-05T12:00:00Z'),
  });
  expect(columns.map((column) => column.colId)).toEqual([
    'details',
    'serialNumber',
    'status',
    'model',
    'autoUpdateThrough',
    'assetTag',
    'annotatedUser',
    'orgUnitPath',
    'battery',
    'lastContact',
    'annotatedLocation',
    'notes',
  ]);
  expect(columns[0].pinned).toBe('left');
  // GRID-03: the details icon stays right after the checkbox, before a group column.
  expect(columns[0].lockPosition).toBe('left');
  expect(
    columns.filter((column) => column.hide).map((column) => column.colId),
  ).toEqual([
    'status',
    'autoUpdateThrough',
    'annotatedUser',
    'annotatedLocation',
    'notes',
  ]);
  expect(
    columns.find((column) => column.colId === 'autoUpdateThrough')?.width,
  ).toBe(230);
  const value = (id: string) =>
    (columns.find((column) => column.colId === id)!.valueGetter as Getter)({
      data: { ...row, annotatedUser: 'maya.chen@example.org' },
    });
  expect(value('annotatedUser')).toBe('maya.chen@example.org');
  expect(value('battery')).toBe('Replace soon');
  expect(value('lastContact')).toBe('2 min ago');
  expect(value('notes')).toBe('');
});

it('loads grid blocks with the column filters and the header sort', async () => {
  const load = vi.fn().mockResolvedValue({
    rows: [row],
    matching: 96,
    total: 450,
    observedAt: null,
    refreshJobId: null,
  });
  const success = vi.fn();
  const fail = vi.fn();
  entityDatasource(deviceDescriptor, { load }).getRows({
    request: {
      startRow: 100,
      endRow: 200,
      sortModel: [{ colId: 'assetTag', sort: 'desc' }],
      filterModel: {
        assetTag: { filterType: 'text', type: 'startsWith', filter: 'HS-04' },
      },
    },
    success,
    fail,
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(success).toHaveBeenCalled());
  expect(load).toHaveBeenCalledWith(100, 100, {
    predicates: [{ field: 'assetTag', operator: 'startsWith', value: 'HS-04' }],
    sort: { field: 'assetTag', direction: 'desc' },
    selection: null,
  });
  expect(success).toHaveBeenCalledWith({ rowData: [row], rowCount: 96 });
  expect(fail).not.toHaveBeenCalled();
});

it('fails the block for a filter the device query cannot express', () => {
  const load = vi.fn();
  const fail = vi.fn();
  entityDatasource(deviceDescriptor, { load }).getRows({
    request: {
      startRow: 0,
      endRow: 100,
      sortModel: [],
      filterModel: {
        model: { filterType: 'text', type: 'notContains', filter: 'x' },
      },
    },
    success: vi.fn(),
    fail,
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  expect(fail).toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
});

it('fails the block when the query fails', async () => {
  const fail = vi.fn();
  entityDatasource(deviceDescriptor, {
    load: vi.fn().mockResolvedValue(null),
  }).getRows({
    request: { startRow: 0, endRow: 100, sortModel: [] },
    success: vi.fn(),
    fail,
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(fail).toHaveBeenCalled());
});

it('falls back to serial order for columns without a query field', () => {
  expect(
    entitySortFromModel(deviceDescriptor, [{ colId: 'details', sort: 'asc' }]),
  ).toEqual({
    field: 'serialNumber',
    direction: 'asc',
  });
  expect(entitySortFromModel(deviceDescriptor, undefined)).toEqual({
    field: 'serialNumber',
    direction: 'asc',
  });
});

it('starts in serial order and saves grid state without row selection', () => {
  // Partial state keeps the column definitions' hidden and pinned columns.
  expect(entityDefaultGridState(deviceDescriptor)).toEqual({
    sort: { sortModel: [{ colId: 'serialNumber', sort: 'asc' }] },
    partialColumnState: true,
  });
  const sort = { sortModel: [{ colId: 'assetTag', sort: 'desc' as const }] };
  const filter = {
    filterModel: { notes: { filterType: 'text', type: 'blank' } },
  };
  expect(
    entitySavedGridState(deviceDescriptor, {
      sort,
      filter,
      rowSelection: ['d1'],
      pagination: { page: 2, pageSize: 100 },
    }),
  ).toEqual({ sort, filter, pagination: { page: 2, pageSize: 100 } });
});

it('reports each loaded page after the grid receives its rows', async () => {
  const order: string[] = [];
  entityDatasource(deviceDescriptor, {
    load: vi.fn().mockResolvedValue({
      rows: [row],
      matching: 96,
      total: 450,
      observedAt: null,
      refreshJobId: null,
    }),
    onLoaded: (page) => order.push(`loaded ${page.matching}`),
  }).getRows({
    request: { startRow: 0, endRow: 100, sortModel: [] },
    success: () => order.push('success'),
    fail: vi.fn(),
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(order).toEqual(['success', 'loaded 96']));
});

it('opens details with Enter and leaves Space to row selection', () => {
  const onDetails = vi.fn();
  const handler = detailsKeyHandler(onDetails);
  const node = { rowIndex: 3, group: false };
  const press = (colId: string, key: string, target = node) =>
    handler({
      column: { getColId: () => colId },
      data: row,
      node: target,
      event: new KeyboardEvent('keydown', { key }),
    } as unknown as CellKeyDownEvent<DeviceRow>);
  press('details', 'Enter');
  press('details', ' ');
  press('serialNumber', 'Enter');
  press('details', 'Enter', { rowIndex: 0, group: true });
  expect(onDetails.mock.calls).toEqual([[row, node]]);
});

it('gives each data column the filter of its field type', () => {
  const columns = deviceColumnDefs(() => undefined, {
    orgUnits: () => ['/', '/School A'],
  });
  const column = (id: string) =>
    columns.find((candidate) => candidate.colId === id)!;
  expect(column('details').filter).toBe(false);
  expect(column('assetTag').filter).toBe('agTextColumnFilter');
  expect(column('assetTag').filterParams.filterOptions).toEqual([
    'contains',
    'startsWith',
    'equals',
    'blank',
  ]);
  expect(
    column('lastContact').filterParams.filterOptions.map(
      (option: { displayKey: string }) => option.displayKey,
    ),
  ).toEqual(['before', 'after', 'inRange', 'blank', 'beforeOrEmpty']);
  expect(
    column('lastContact').filterParams.filterOptions.map(
      (option: { displayName: string }) => option.displayName,
    ),
  ).toEqual([
    'Before',
    'On or after',
    'Between',
    'Is empty',
    'Before or empty',
  ]);
  expect(column('battery').filter).toBe('agSetColumnFilter');
  expect(column('battery').filterParams.values).toEqual([
    'normal',
    'replace-soon',
    'replace-now',
    'no-report',
    'unavailable',
  ]);
  expect(column('battery').filterParams.suppressSorting).toBe(true);
  expect(
    column('battery').filterParams.valueFormatter({ value: 'no-report' }),
  ).toBe('No battery report');
  const units: string[][] = [];
  column('orgUnitPath').filterParams.values({
    success: (values: string[]) => units.push(values),
  });
  expect(units).toEqual([['/', '/School A']]);
  expect(
    column('orgUnitPath').filterParams.treeListPathGetter('/School A'),
  ).toEqual(['/', 'School A']);
});

it('limits the query to the selection while Show All Selected is on', async () => {
  const load = vi.fn().mockResolvedValue({
    rows: [],
    matching: 0,
    total: 450,
    observedAt: null,
    refreshJobId: null,
  });
  const key = {
    gridId: 'devices' as const,
    tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  };
  entityDatasource(deviceDescriptor, { load, selection: key }).getRows({
    request: { startRow: 0, endRow: 100, sortModel: [], filterModel: {} },
    api: {
      getGridOption: (name: string) => name === 'ssrmSelectionViewActive',
    },
    success: vi.fn(),
    fail: vi.fn(),
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(load.mock.calls[0][2].selection).toEqual(key);
});

const groupPage = {
  groups: [
    { key: 'normal', devices: 300 },
    { key: 'replace-soon', devices: 135 },
  ],
  groupCount: 2,
  matching: 435,
  total: 450,
  observedAt: null,
};

it('loads one grouped level with its device counts', async () => {
  const load = vi.fn();
  const loadGroups = vi.fn().mockResolvedValue(groupPage);
  const success = vi.fn();
  entityDatasource(deviceDescriptor, { load, loadGroups }).getRows({
    request: {
      sortModel: [],
      filterModel: {},
      rowGroupCols: [{ id: 'battery', displayName: 'Battery' }],
      groupKeys: [],
    },
    api: { getGridOption: () => false },
    success,
    fail: vi.fn(),
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(success).toHaveBeenCalled());
  expect(loadGroups).toHaveBeenCalledWith({
    predicates: [],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
    group: { by: ['battery'], keys: [] },
  });
  expect(success).toHaveBeenCalledWith({
    rowData: groupPage.groups,
    rowCount: 2,
  });
  expect(load).not.toHaveBeenCalled();
});

it('loads an open group in one request up to the group limit', async () => {
  const load = vi.fn().mockResolvedValue({
    rows: [row],
    matching: 135,
    total: 450,
    observedAt: null,
    refreshJobId: null,
  });
  entityDatasource(deviceDescriptor, { load, loadGroups: vi.fn() }).getRows({
    request: {
      sortModel: [],
      filterModel: {},
      rowGroupCols: [{ id: 'battery', displayName: 'Battery' }],
      groupKeys: ['replace-soon'],
    },
    api: { getGridOption: () => false },
    success: vi.fn(),
    fail: vi.fn(),
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(load.mock.calls[0].slice(0, 2)).toEqual([0, GROUP_LIMIT]);
  expect(load.mock.calls[0][2].group).toEqual({
    by: ['battery'],
    keys: ['replace-soon'],
  });
});

it('fails a grouped level that the device query cannot group', () => {
  const fail = vi.fn();
  entityDatasource(deviceDescriptor, {
    load: vi.fn(),
    loadGroups: vi.fn(),
  }).getRows({
    request: {
      sortModel: [],
      filterModel: {},
      rowGroupCols: [{ id: 'serialNumber', displayName: 'Serial' }],
      groupKeys: [],
    },
    api: { getGridOption: () => false },
    success: vi.fn(),
    fail,
  } as unknown as IServerSideGetRowsParams<DeviceRow>);
  expect(fail).toHaveBeenCalled();
});

it('groups by organization unit, model, and battery with counts', () => {
  const columns = deviceColumnDefs(() => undefined);
  expect(
    columns
      .filter((column) => column.enableRowGroup)
      .map((column) => column.colId),
  ).toEqual(['model', 'orgUnitPath', 'battery']);
  const battery = columns.find((column) => column.colId === 'battery')!;
  const groupNode = { group: true, field: 'battery' };
  const groupRow = { key: 'replace-soon', devices: 1350 };
  expect(
    (battery.valueGetter as Getter)({
      data: groupRow,
      node: groupNode,
    } as never),
  ).toBe('');
  // AG Grid formats group values with the grouped column, so the cell builds its own label.
  expect(deviceGroupColumn.cellRenderer).toBe(DeviceGroupCell);
  const cell = new DeviceGroupCell();
  cell.init({
    node: {
      ...groupNode,
      key: 'replace-soon',
      expanded: false,
      childrenAfterGroup: [],
      addEventListener: () => undefined,
    },
    data: groupRow,
    value: 'replace-soon',
    api: { getGridOption: () => 'serverSide' },
  } as never);
  expect(cell.getGui().textContent).toBe('Replace soon (1,350)');
});

it('finds a grouped device by its index inside the group', () => {
  const parent = {
    group: true,
    __lgrSsrmRoute: ['replace-soon'],
    data: { key: 'replace-soon', devices: 135 },
  };
  // Next device walks the group, so it needs the group's size.
  expect(
    detailsTarget({ rowIndex: 40, sourceRowIndex: 7, parent } as never),
  ).toEqual({ index: 7, route: ['replace-soon'], count: 135 });
  expect(
    detailsTarget({ rowIndex: 40, sourceRowIndex: 40, parent: null } as never),
  ).toEqual({ index: 40, route: null, count: null });
  expect(detailsTarget({ rowIndex: null, parent: null } as never)).toBeNull();
});

/** A browser store that records its calls. */
class LayoutStorage {
  readonly items = new Map<string, string>();
  readonly calls: string[] = [];

  getItem(key: string): string | null {
    this.calls.push(`get ${key}`);
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.calls.push(`set ${key}`);
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.calls.push(`remove ${key}`);
    this.items.delete(key);
  }
}

/** The module and session of one test, shared by a grid and its replacement. */
interface GridSetup {
  storage: LayoutStorage;
  session: ReturnType<typeof gridSession>;
}

const gridSession = (principal: string | null) =>
  signal(principal ? { identity: { id: principal } } : null);

function configureGrid(principal: string | null = null): GridSetup {
  const storage = new LayoutStorage();
  const session = gridSession(principal);
  vi.stubGlobal(COLUMN_LAYOUT_STORAGE_GLOBAL, storage);
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: { session },
      },
      {
        provide: DevicesStore,
        useValue: {
          page: signal(null),
          pendingMatching: signal<number | null>(null),
          offline: signal(false),
          sync: signal(null),
          groupLimit: signal(false),
          refreshStatus: signal(''),
          selection: { spec: signal(null) },
        },
      },
    ],
  });
  TestBed.overrideComponent(DeviceGrid, { set: { template: '' } });
  return { storage, session };
}

/** The grid the store's resume signal reaches, without starting a real grid. */
function mounted(
  principal: string | null = null,
  initial: {
    state?: GridState | null;
    saved?: EntityColumnLayout;
    entries?: Record<string, string>;
  } = {},
  selection: {
    provider?: ServerSideSelectionProvider;
    selectedView?: boolean;
  } = {},
  setup: GridSetup | null = null,
) {
  const { storage, session } = setup ?? configureGrid(principal);
  for (const [key, value] of Object.entries(initial.entries ?? {}))
    storage.items.set(key, value);
  if (initial.saved && principal)
    storage.items.set(
      columnLayoutStorageKey('devices', principal),
      JSON.stringify(initial.saved),
    );
  const fixture = TestBed.createComponent(DeviceGrid);
  const load = vi.fn();
  fixture.componentRef.setInput('load', load);
  fixture.componentRef.setInput('loadGroups', vi.fn());
  const loadPending = vi.fn().mockResolvedValue([]);
  fixture.componentRef.setInput('loadPending', loadPending);
  fixture.componentRef.setInput('selection', {
    provider: selection.provider ?? ({} as never),
    tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  });
  if (selection.selectedView)
    fixture.componentRef.setInput('selectedView', true);
  if (initial.state) fixture.componentRef.setInput('state', initial.state);
  const saveState = vi.fn();
  fixture.componentRef.setInput('saveState', saveState);
  const retryServerSideLoads = vi.fn();
  const gridOptions: Record<string, unknown> = {
    ssrmSelectionViewActive: selection.selectedView === true,
  };
  const setGridOption = vi.fn((name: string, value: unknown) => {
    gridOptions[name] = value;
  });
  const setFilterModel = vi.fn();
  let rowGroups = ['orgUnitPath'];
  const setRowGroupColumns = vi.fn((ids: string[]) => {
    rowGroups = [...ids];
  });
  // The default layout of the device columns, as a real grid reports it.
  const definition: ColumnState[] = deviceColumnDefs(() => undefined).map(
    (column) => ({
      colId: String(column.colId),
      hide: column.hide === true,
      width: typeof column.width === 'number' ? column.width : 200,
      pinned:
        column.pinned === 'left' || column.pinned === 'right'
          ? column.pinned
          : null,
      sort: null,
      sortIndex: null,
    }),
  );
  let columnState: ColumnState[] = [
    { colId: 'serialNumber', sort: 'asc', sortIndex: 0 },
  ];
  /** The state of a started grid, for the layout cases. */
  const setDefinition = () => {
    columnState = definition.map((column) => ({ ...column }));
  };
  /** One column change, as the grid makes it. */
  const setColumn = (colId: string, values: Partial<ColumnState>) => {
    columnState = columnState.map((column) =>
      column.colId === colId ? { ...column, ...values } : column,
    );
  };
  /** A column that AG Grid adds itself, such as the selection column. */
  const addColumn = (column: ColumnState) => {
    columnState = [...columnState, { ...column }];
  };
  const applyColumnState = vi.fn(
    (params: {
      state: ColumnState[];
      applyOrder?: boolean;
      defaultState?: ColumnState;
    }) => {
      const next = columnState.map((column) => ({ ...column }));
      for (const item of params.state) {
        const target = next.find((column) => column.colId === item.colId);
        if (target) Object.assign(target, item);
      }
      if (params.applyOrder) {
        const order = new Map(
          params.state.map((item, index) => [item.colId, index] as const),
        );
        next.sort(
          (left, right) =>
            (order.get(left.colId) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(right.colId) ?? Number.MAX_SAFE_INTEGER),
        );
      }
      columnState = next;
    },
  );
  const refreshServerSide = vi.fn();
  /**
   * The Reset Columns call of the grid: it returns the definitions and keeps a width that a
   * person set (AG Grid behavior).
   */
  const resetColumnState = vi.fn(() => {
    const widths = new Map(
      columnState.map((column) => [column.colId, column.width]),
    );
    columnState = definition.map((column) => ({
      ...column,
      width: widths.get(column.colId) ?? column.width,
    }));
  });
  const api = {
    setGridOption,
    setFilterModel,
    setRowGroupColumns,
    getFilterModel: () => ({}),
    getRowGroupColumns: () => rowGroups.map((id) => ({ getColId: () => id })),
    getColumnState: () => columnState,
    setSort: (model: ColumnState[]) => {
      columnState = model;
    },
    applyColumnState,
    resetColumnState,
    refreshServerSide,
    retryServerSideLoads,
    getGridOption: (name: string) => gridOptions[name] ?? false,
  };
  (fixture.componentInstance as unknown as { api: unknown }).api = api;
  fixture.detectChanges();
  // The mount's first effect run is not a resume.
  retryServerSideLoads.mockClear();
  /** The grid options, for the handlers that the grid itself would call. */
  const options = (
    fixture.componentInstance as unknown as {
      options: {
        onColumnRowGroupChanged: () => void;
        onStateUpdated: (event: { sources: string[] }) => void;
        onGridPreDestroyed: (event: unknown) => void;
        getColumnMenuItems: (params: { defaultItems: string[] }) => string[];
        ssrmSelection: {
          provider: ServerSideSelectionProvider;
          onReady: (service: SsrmSelectionService) => void;
        };
      };
    }
  ).options;
  /** The grid start, as the grid reports it. */
  const ready = () => {
    (
      fixture.componentInstance as unknown as {
        ready: (event: { api: typeof api }) => void;
      }
    ).ready({ api });
  };
  return {
    fixture,
    retryServerSideLoads,
    api,
    options,
    ready,
    load,
    loadPending,
    saveState,
    setGridOption,
    setFilterModel,
    setRowGroupColumns,
    applyColumnState,
    refreshServerSide,
    storage,
    setColumn,
    addColumn,
    setDefinition,
    columnState: () => columnState,
    definition,
    principal,
    session,
    ssrmSelection: options.ssrmSelection,
  };
}

/** The datasource installs, in order. A view switch shows up as a new one. */
function datasources(setGridOption: ReturnType<typeof vi.fn>) {
  return setGridOption.mock.calls
    .filter(([name]) => name === 'serverSideDatasource')
    .map(([, datasource]) => datasource) as Array<{
    getRows: (params: unknown) => void;
  }>;
}

// S5: the blocks whose loads failed retry, and the rows that loaded stay in place.
it('reports the displayed grid columns in grid order', () => {
  const { fixture, api } = mounted();
  // The grid answers its own column state: the details column, the selection column, and the
  // Group column are not report fields (design section 5).
  (api as unknown as { getColumnState: () => unknown[] }).getColumnState =
    () => [
      { colId: 'details', hide: false },
      { colId: 'ag-Grid-SelectionColumn', hide: false },
      { colId: 'serialNumber', hide: false },
      { colId: 'status', hide: true },
      { colId: 'assetTag', hide: false },
      { colId: 'devicesGroup', hide: false },
    ];
  expect(fixture.componentInstance.reportColumns()).toEqual([
    'serialNumber',
    'assetTag',
  ]);
});

it('retries the failed server-side blocks when a resumed session asks for it', () => {
  const { fixture, retryServerSideLoads } = mounted();
  expect(retryServerSideLoads).not.toHaveBeenCalled();
  fixture.componentRef.setInput('resumeRevision', 1);
  fixture.detectChanges();
  expect(retryServerSideLoads).toHaveBeenCalledTimes(1);
  fixture.componentRef.setInput('resumeRevision', 2);
  fixture.detectChanges();
  expect(retryServerSideLoads).toHaveBeenCalledTimes(2);
});

// The pending view of the in-grid editing record: flat rows of the draft's devices.
it('switches to the pending view and puts the person grouping back', async () => {
  const {
    fixture,
    loadPending,
    setGridOption,
    setFilterModel,
    setRowGroupColumns,
  } = mounted();

  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();

  // The pending view is flat: the person's filters and grouping leave the grid.
  expect(setRowGroupColumns).toHaveBeenCalledWith([]);
  expect(setFilterModel).toHaveBeenCalledWith(null);
  expect(setGridOption).toHaveBeenCalledWith(
    'serverSideDatasource',
    expect.objectContaining({ getRows: expect.any(Function) }),
  );
  // One read answers the view, and only a block request starts it.
  expect(loadPending).not.toHaveBeenCalled();

  const datasource = setGridOption.mock.calls.at(-1)![1] as {
    getRows: (params: unknown) => void;
  };
  const success = vi.fn();
  datasource.getRows({
    request: { startRow: 0, endRow: 100, sortModel: [], filterModel: null },
    success,
    fail: vi.fn(),
  });
  await vi.waitFor(() =>
    expect(success).toHaveBeenCalledWith({ rowData: [], rowCount: 0 }),
  );
  expect(loadPending).toHaveBeenCalledWith(['d1']);

  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();
  expect(setRowGroupColumns).toHaveBeenLastCalledWith(['orgUnitPath']);
  expect(setGridOption).toHaveBeenLastCalledWith(
    'serverSideDatasource',
    expect.objectContaining({ getRows: expect.any(Function) }),
  );
});

it('ignores a column filter while the pending view is on', () => {
  const { fixture, api } = mounted();
  const filtersChange = vi.fn();
  fixture.componentInstance.filtersChange.subscribe(filtersChange);
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  const options = (
    fixture.componentInstance as unknown as {
      options: { onFilterChanged: () => void };
    }
  ).options;

  options.onFilterChanged();
  expect(filtersChange).not.toHaveBeenCalled();

  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();
  options.onFilterChanged();
  expect(filtersChange).toHaveBeenCalled();
  expect(api.setFilterModel).toHaveBeenCalledWith(null);
});

// B2: a revision reload keeps the pending datasource while the pending view is on.
it('reloads the pending view when a reconnect changes the revision', async () => {
  const { fixture, api, load, loadPending, setGridOption } = mounted();
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  const before = datasources(setGridOption).length;

  fixture.componentRef.setInput('revision', 1);
  fixture.detectChanges();

  const installed = datasources(setGridOption);
  expect(installed).toHaveLength(before + 1);
  const datasource = installed.at(-1)!;
  const success = vi.fn();
  datasource.getRows({
    request: { startRow: 0, endRow: 100, sortModel: [], filterModel: null },
    success,
    fail: vi.fn(),
  });
  await vi.waitFor(() => expect(loadPending).toHaveBeenCalledWith(['d1']));
  expect(success).toHaveBeenCalled();
  // The revision did not put the person's query datasource back on screen.
  expect(load).not.toHaveBeenCalled();
  expect(api.getRowGroupColumns()).toEqual([]);
});

it('keeps the pending datasource through a completed full sync revision', async () => {
  const { fixture, load, loadPending, setGridOption } = mounted();
  fixture.componentRef.setInput('pendingIds', ['d1', 'd4']);
  fixture.detectChanges();
  fixture.componentRef.setInput('revision', 2);
  fixture.detectChanges();

  const datasource = datasources(setGridOption).at(-1)!;
  datasource.getRows({
    request: { startRow: 0, endRow: 100, sortModel: [], filterModel: null },
    success: vi.fn(),
    fail: vi.fn(),
  });
  await vi.waitFor(() =>
    expect(loadPending).toHaveBeenCalledWith(['d1', 'd4']),
  );
  expect(load).not.toHaveBeenCalled();
});

// B3: grouping controls cannot break the flat pending view.
it('keeps the pending view flat when a grouping control changes the grouping', async () => {
  const { fixture, api, options, setRowGroupColumns } = mounted();
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  expect(setRowGroupColumns).toHaveBeenCalledWith([]);

  // The Columns panel or an API caller groups the rows while the view is pending.
  api.setRowGroupColumns(['orgUnitPath']);
  options.onColumnRowGroupChanged();

  await vi.waitFor(() =>
    expect(setRowGroupColumns).toHaveBeenLastCalledWith([]),
  );
  expect(api.getRowGroupColumns()).toEqual([]);
});

it('leaves grouping out of the pending view column menu', () => {
  const { fixture, options } = mounted();
  const items = () =>
    options.getColumnMenuItems({ defaultItems: ['sortAsc', 'sortDesc'] });
  expect(items()).toEqual([
    'sortAsc',
    'sortDesc',
    'separator',
    'rowGroup',
    'rowUnGroup',
  ]);

  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  expect(items()).toEqual(['sortAsc', 'sortDesc']);

  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();
  expect(items()).toContain('rowGroup');
});

// B5: the person's sort returns with Show all devices.
it('puts the person sort back when the pending view closes', () => {
  const { fixture, api, applyColumnState } = mounted();
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();

  // The person changes the sort inside the pending view.
  api.setSort([{ colId: 'model', sort: 'desc', sortIndex: 0 }]);
  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();

  expect(applyColumnState).toHaveBeenCalledWith({
    defaultState: { sort: null },
    state: [{ colId: 'serialNumber', sort: 'asc', sortIndex: 0 }],
  });
});

it('saves the person sort priority, not the column order, while pending', () => {
  const { fixture, api, options, saveState } = mounted();
  // The person sorted by Model, then added Serial as the second sort. Column state
  // arrives in column order (Serial before Model), so only sortIndex holds the priority.
  api.setSort([
    { colId: 'serialNumber', sort: 'asc', sortIndex: 1 },
    { colId: 'model', sort: 'asc', sortIndex: 0 },
  ]);
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  // The pending view takes its own sort; the person's captured sort stays intact.
  api.setSort([{ colId: 'assetTag', sort: 'desc', sortIndex: 0 }]);

  options.onGridPreDestroyed({
    state: { filter: { model: {} } },
    api: { getGridOption: () => false },
  });

  expect(saveState).toHaveBeenCalledWith(
    {
      sort: {
        sortModel: [
          { colId: 'model', sort: 'asc' },
          { colId: 'serialNumber', sort: 'asc' },
        ],
      },
      filter: { model: {} },
      rowGroup: { groupColIds: ['orgUnitPath'] },
    },
    false,
  );
});

it('saves the person sort and grouping while the pending view is on', () => {
  const { fixture, api, options, saveState } = mounted();
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  api.setSort([{ colId: 'model', sort: 'desc', sortIndex: 0 }]);

  options.onGridPreDestroyed({
    state: {
      sort: { sortModel: [{ colId: 'model', sort: 'desc' }] },
      filter: { model: {} },
    },
    api: { getGridOption: () => false },
  });

  expect(saveState).toHaveBeenCalledWith(
    {
      sort: { sortModel: [{ colId: 'serialNumber', sort: 'asc' }] },
      filter: { model: {} },
      rowGroup: { groupColIds: ['orgUnitPath'] },
    },
    false,
  );
});

// E4: one save after 300 ms, under the key of the signed-in person.
it('D G1 saves one entry 300 ms after a column change', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { ready, options, setColumn, setDefinition, storage } =
    mounted(principal);
  setDefinition();
  ready();
  setColumn('model', { width: 260, hide: true });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnVisibility', 'columnSizing'] });
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  vi.advanceTimersByTime(299);
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  vi.advanceTimersByTime(1);
  const writes = storage.calls.filter((call) => call.startsWith('set'));
  expect(writes).toHaveLength(1);
  const key = columnLayoutStorageKey('devices', principal);
  const entry = JSON.parse(storage.items.get(key)!) as {
    version: number;
    columns: Record<string, unknown>[];
  };
  expect(entry.version).toBe(1);
  expect(entry.columns.find((item) => item['colId'] === 'model')).toEqual({
    colId: 'model',
    hide: true,
    width: 260,
    pinned: null,
  });
  for (const item of entry.columns)
    expect(Object.keys(item)).toEqual(['colId', 'hide', 'width', 'pinned']);
});

// E3: the saved layout opens the grid, before the first row read.
it('D G2 opens with the saved order, widths, pins, and hidden columns', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'assetTag', hide: false, width: 250, pinned: null },
      { colId: 'serialNumber', hide: true, width: 230, pinned: null },
      { colId: 'notes', hide: false, width: 300, pinned: 'right' },
    ],
  };
  const { ready, applyColumnState, columnState, setGridOption, setDefinition } =
    mounted(principal, { saved });
  setDefinition();
  const before = datasources(setGridOption).length;
  ready();
  expect(applyColumnState).toHaveBeenCalledTimes(1);
  const call = applyColumnState.mock.calls[0]![0] as {
    state: ColumnState[];
    applyOrder: boolean;
  };
  expect(call.applyOrder).toBe(true);
  expect(call.state.slice(0, 3).map((item) => item.colId)).toEqual([
    'assetTag',
    'serialNumber',
    'notes',
  ]);
  const state = columnState();
  expect(state.find((item) => item.colId === 'assetTag')).toMatchObject({
    hide: false,
    width: 250,
    pinned: null,
  });
  expect(state.find((item) => item.colId === 'serialNumber')!.hide).toBe(true);
  expect(state.find((item) => item.colId === 'notes')!.pinned).toBe('right');
  expect(datasources(setGridOption)).toHaveLength(before + 1);
});

// Q3 A, E7: Reset Columns clears the entry.
it('D G7 Reset Columns returns the default layout and removes the entry', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [{ colId: 'model', hide: true, width: 260, pinned: null }],
  };
  const { ready, api, setDefinition, columnState, storage } = mounted(
    principal,
    { saved },
  );
  setDefinition();
  ready();
  expect(
    columnState().find((column) => column.colId === 'model'),
  ).toMatchObject({
    hide: true,
    width: 260,
  });
  api.resetColumnState();
  // E7: the saved width returns to the width of the definition.
  expect(
    columnState().find((column) => column.colId === 'model'),
  ).toMatchObject({
    hide: false,
    width: 200,
  });
  expect(storage.items.has(columnLayoutStorageKey('devices', principal))).toBe(
    false,
  );
});

// E7: a grid that opened from in-memory state still clears the entry at Reset Columns.
it('D G7 clears the entry after an open from in-memory state', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [{ colId: 'model', hide: true, width: 260, pinned: null }],
  };
  const { ready, options, api, definition, setDefinition, storage } = mounted(
    principal,
    {
      state: { partialColumnState: true },
      saved,
    },
  );
  setDefinition();
  ready();
  expect(storage.calls.filter((call) => call.startsWith('get'))).toEqual([]);
  vi.useFakeTimers();
  api.applyColumnState({ state: definition, applyOrder: true });
  options.onStateUpdated({ sources: ['columnVisibility'] });
  vi.advanceTimersByTime(300);
  expect(storage.items.has(columnLayoutStorageKey('devices', principal))).toBe(
    false,
  );
});

// E2, E8: no layout passes between people, and no principal runs no storage call.
it('D G8 reads and writes only the key of the signed-in person', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const {
    ready,
    applyColumnState,
    options,
    setColumn,
    setDefinition,
    storage,
  } = mounted(other, {
    entries: {
      [columnLayoutStorageKey('devices', principal)]: JSON.stringify({
        version: 1,
        columns: [{ colId: 'model', hide: true, width: 260, pinned: null }],
      }),
    },
  });
  setDefinition();
  ready();
  expect(applyColumnState).not.toHaveBeenCalled();
  expect(storage.calls.filter((call) => call.startsWith('get'))).toEqual([
    `get ${columnLayoutStorageKey('devices', other)}`,
  ]);
  setColumn('notes', { width: 320 });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnSizing'] });
  vi.advanceTimersByTime(300);
  expect(storage.items.has(columnLayoutStorageKey('devices', other))).toBe(
    true,
  );
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([
    `set ${columnLayoutStorageKey('devices', other)}`,
  ]);
});

// E2, E8: without a principal, no storage call runs.
it('D G8 runs no storage call without a principal', () => {
  const { ready, options, setColumn, setDefinition, storage } = mounted(null);
  setDefinition();
  ready();
  setColumn('notes', { width: 320 });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnSizing'] });
  vi.advanceTimersByTime(300);
  expect(storage.calls).toEqual([]);
});

// E3: an in-memory state opens and reads no entry.
it('D G9 opens with the in-memory state and reads no entry', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { ready, applyColumnState, storage } = mounted(principal, {
    state: { partialColumnState: true },
    saved: {
      version: 1,
      columns: [{ colId: 'model', hide: true, width: 260, pinned: null }],
    },
  });
  ready();
  expect(applyColumnState).not.toHaveBeenCalled();
  expect(storage.calls.filter((call) => call.startsWith('get'))).toEqual([]);
});

// E5a: a grouped column saves as shown, because the grouping drops at a reload.
it('D G11 saves a grouped column as shown', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { ready, api, options, setColumn, setDefinition, storage } =
    mounted(principal);
  setDefinition();
  ready();
  api.setRowGroupColumns(['model']);
  setColumn('model', { hide: true });
  // Another column differs, so the layout differs from the default and writes.
  setColumn('notes', { width: 320, hide: false });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnVisibility', 'rowGroup'] });
  vi.advanceTimersByTime(300);
  const entry = JSON.parse(
    storage.items.get(columnLayoutStorageKey('devices', principal))!,
  ) as EntityColumnLayout;
  expect(entry.columns.find((item) => item.colId === 'model')!.hide).toBe(
    false,
  );
});

// E9: the pending view writes nothing, and leaving it writes once.
it('D G12 writes nothing in the pending view and once when it ends', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { fixture, ready, options, setColumn, setDefinition, storage } =
    mounted(principal);
  setDefinition();
  ready();
  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  setColumn('notes', { width: 320 });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnSizing'] });
  vi.advanceTimersByTime(300);
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);

  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();
  vi.advanceTimersByTime(300);
  expect(storage.calls.filter((call) => call.startsWith('set'))).toHaveLength(
    1,
  );

  // Show All Selected writes nothing.
  fixture.componentRef.setInput('selectedView', true);
  fixture.detectChanges();
  vi.advanceTimersByTime(300);
  fixture.componentRef.setInput('selectedView', false);
  fixture.detectChanges();
  vi.advanceTimersByTime(300);
  expect(storage.calls.filter((call) => call.startsWith('set'))).toHaveLength(
    1,
  );
});

// E4: a waiting save runs at once at pagehide and at the grid destroy.
it('D G15 flushes a waiting save at pagehide and at the grid destroy', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { ready, options, setColumn, setDefinition, storage } =
    mounted(principal);
  setDefinition();
  ready();
  const key = columnLayoutStorageKey('devices', principal);
  setColumn('notes', { width: 320 });
  options.onStateUpdated({ sources: ['columnSizing'] });
  window.dispatchEvent(new Event('pagehide'));
  expect(storage.items.has(key)).toBe(true);
  expect(
    (JSON.parse(storage.items.get(key)!) as EntityColumnLayout).columns.find(
      (item) => item.colId === 'notes',
    )!.width,
  ).toBe(320);

  setColumn('notes', { width: 340 });
  options.onStateUpdated({ sources: ['columnSizing'] });
  options.onGridPreDestroyed({
    state: {},
    api: { getGridOption: () => false },
  });
  expect(
    (JSON.parse(storage.items.get(key)!) as EntityColumnLayout).columns.find(
      (item) => item.colId === 'notes',
    )!.width,
  ).toBe(340);
});

// R1: a stored service-column item never changes a locked column.
it('D G10 keeps the selection column at its definition settings', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      {
        colId: 'ag-Grid-SelectionColumn',
        hide: true,
        width: 120,
        pinned: null,
      },
      { colId: 'model', hide: true, width: 240, pinned: null },
    ],
  };
  const { ready, setDefinition, addColumn, columnState } = mounted(principal, {
    saved,
  });
  setDefinition();
  addColumn({
    colId: 'ag-Grid-SelectionColumn',
    hide: false,
    width: 50,
    pinned: 'left',
  });
  ready();
  expect(
    columnState().find((column) => column.colId === 'ag-Grid-SelectionColumn'),
  ).toMatchObject({ hide: false, width: 50, pinned: 'left' });
  expect(
    columnState().find((column) => column.colId === 'model'),
  ).toMatchObject({ hide: true, width: 240 });
});

// R3, E9: Reset Columns in the pending view writes nothing; leaving it writes once.
it('D G12 keeps the entry at Reset Columns during the pending view', () => {
  const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [{ colId: 'model', hide: true, width: 260, pinned: null }],
  };
  const { fixture, ready, api, setDefinition, storage } = mounted(principal, {
    saved,
  });
  setDefinition();
  ready();
  const key = columnLayoutStorageKey('devices', principal);
  expect(storage.items.has(key)).toBe(true);

  fixture.componentRef.setInput('pendingIds', ['d1']);
  fixture.detectChanges();
  vi.useFakeTimers();
  api.resetColumnState();
  expect(storage.items.get(key)).toBe(JSON.stringify(saved));
  expect(storage.calls.filter((call) => call.startsWith('remove'))).toEqual([]);

  fixture.componentRef.setInput('pendingIds', null);
  fixture.detectChanges();
  vi.advanceTimersByTime(300);
  expect(storage.items.has(key)).toBe(false);
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const selectionSpec = (selectedCount: number): SelectionSpec => ({
  terms: [],
  selectedCount,
});

const selectionTab = {
  gridId: 'devices',
  tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
};

type SelectionProvider = ServerSideSelectionProvider & {
  getSpec: ReturnType<typeof vi.fn>;
  resolveSelected: ReturnType<typeof vi.fn>;
  attach: ReturnType<typeof vi.fn>;
};

/** A selection provider that the grid recognizes as the entity provider. */
function selectionProvider(
  getSpec: () => Promise<SelectionSpec>,
): SelectionProvider {
  return Object.assign(
    Object.create(EntitySelectionProvider.prototype) as object,
    {
      getSpec: vi.fn(getSpec),
      applyOps: vi.fn().mockResolvedValue(undefined),
      resolveSelected: vi.fn().mockResolvedValue({}),
      attach: vi.fn(),
    },
  ) as SelectionProvider;
}

/** The selection service and view state of one grid. */
function selectionService() {
  const state: { spec?: SelectionSpec; active: boolean } = { active: false };
  const enter = vi.fn(() => {
    if ((state.spec?.selectedCount ?? 0) > 0) state.active = true;
  });
  const exit = vi.fn(() => {
    state.active = false;
  });
  const service = {
    attachFooter: vi.fn(),
    getSpec: () => state.spec,
    isViewActive: () => state.active,
    enterViewMode: enter,
    exitViewMode: exit,
    refresh: vi.fn(),
  } as unknown as SsrmSelectionService;
  return { state, service, enter, exit };
}

/** The selection service of a grid whose spec answers one held promise. */
function pendingSelection() {
  const pending = deferred<SelectionSpec>();
  const provider = selectionProvider(() => pending.promise);
  return { pending, provider, ...selectionService() };
}

/** A grid that wants Show All Selected, before its selection service is ready. */
function heldGrid(
  provider: ServerSideSelectionProvider,
  principal: string | null = null,
  setup: GridSetup | null = null,
) {
  const grid = mounted(principal, {}, { provider, selectedView: true }, setup);
  grid.ready();
  grid.setGridOption.mockClear();
  grid.refreshServerSide.mockClear();
  return grid;
}

/** A grid that wants Show All Selected, with its selection service ready. */
function waitingGrid(principal: string | null = null) {
  const selection = pendingSelection();
  const grid = heldGrid(selection.provider, principal);
  grid.ssrmSelection.onReady(selection.service);
  return { ...selection, grid };
}

/** Reads the spec through the grid's provider, as LibreGrid would. */
function readSpec(
  grid: ReturnType<typeof mounted>,
  state: { spec?: SelectionSpec },
  pending: Deferred<SelectionSpec>,
  spec: SelectionSpec,
): Promise<void> {
  const reading = grid.ssrmSelection.provider
    .getSpec(selectionTab)
    .then((answer) => {
      state.spec = answer;
    });
  pending.resolve(spec);
  return reading.then(() => Promise.resolve());
}

function failedSpec(
  grid: ReturnType<typeof mounted>,
  pending: Deferred<SelectionSpec>,
): Promise<void> {
  const reading = grid.ssrmSelection.provider.getSpec(selectionTab).then(
    () => undefined,
    () => undefined,
  );
  pending.reject(new Error('selection read failed'));
  return reading.then(() => Promise.resolve());
}

/** Starts the grid's spec read, as LibreGrid would, and stores its answer. */
function startSpecRead(
  grid: ReturnType<typeof mounted>,
  state: { spec?: SelectionSpec },
): Promise<void> {
  return grid.ssrmSelection.provider
    .getSpec(selectionTab)
    .then((answer) => {
      state.spec = answer;
    })
    .then(() => Promise.resolve());
}

const viewOptionCalls = (setGridOption: ReturnType<typeof vi.fn>) =>
  setGridOption.mock.calls.filter(
    ([name]) => name === 'ssrmSelectionViewActive',
  );

it('keeps Show All Selected while the selection count is unknown', async () => {
  const { grid, state, pending, enter, service } = waitingGrid();
  expect(enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(grid.setGridOption)).toEqual([]);
  expect(grid.refreshServerSide).not.toHaveBeenCalled();

  await readSpec(grid, state, pending, selectionSpec(2));

  expect(enter).toHaveBeenCalledTimes(1);
  expect(service.isViewActive()).toBe(true);
  expect(viewOptionCalls(grid.setGridOption)).toEqual([]);
  expect(grid.refreshServerSide).not.toHaveBeenCalled();
});

it('shows all records when the selection count is zero', async () => {
  const { grid, state, pending, enter, service } = waitingGrid();
  await readSpec(grid, state, pending, selectionSpec(0));

  expect(enter).not.toHaveBeenCalled();
  expect(service.isViewActive()).toBe(false);
  expect(grid.setGridOption).toHaveBeenCalledWith(
    'ssrmSelectionViewActive',
    false,
  );
  expect(grid.refreshServerSide).toHaveBeenCalledTimes(1);
});

it('shows all records when the selection read fails', async () => {
  const { grid, pending, enter, service } = waitingGrid();
  await failedSpec(grid, pending);

  expect(enter).not.toHaveBeenCalled();
  expect(service.isViewActive()).toBe(false);
  expect(grid.setGridOption).toHaveBeenCalledWith(
    'ssrmSelectionViewActive',
    false,
  );
  expect(grid.refreshServerSide).toHaveBeenCalledTimes(1);
});

it('changes nothing when the grid closes before the selection spec answers', async () => {
  const { grid, state, pending, enter } = waitingGrid();
  const reading = grid.ssrmSelection.provider.getSpec(selectionTab).then(
    (answer) => {
      state.spec = answer;
    },
    () => undefined,
  );
  grid.fixture.destroy();
  pending.resolve(selectionSpec(2));
  await reading;
  await Promise.resolve();
  await Promise.resolve();

  expect(enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(grid.setGridOption)).toEqual([]);
  expect(grid.refreshServerSide).not.toHaveBeenCalled();
});

it('changes nothing when another person signs in before the selection spec answers', async () => {
  const { grid, state, pending, enter } = waitingGrid('person-one');
  const reading = grid.ssrmSelection.provider.getSpec(selectionTab).then(
    (answer) => {
      state.spec = answer;
    },
    () => undefined,
  );
  grid.session.set({ identity: { id: 'person-two' } });
  grid.fixture.detectChanges();
  pending.resolve(selectionSpec(2));
  await reading;
  await Promise.resolve();
  await Promise.resolve();

  expect(enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(grid.setGridOption)).toEqual([]);
  expect(grid.refreshServerSide).not.toHaveBeenCalled();
});

it('changes nothing when the person leaves the view before the selection spec answers', async () => {
  const { grid, state, pending, enter } = waitingGrid();
  grid.fixture.componentRef.setInput('selectedView', false);
  grid.fixture.detectChanges();
  expect(grid.setGridOption).toHaveBeenCalledWith(
    'ssrmSelectionViewActive',
    false,
  );
  expect(grid.refreshServerSide).toHaveBeenCalledTimes(1);
  grid.setGridOption.mockClear();
  grid.refreshServerSide.mockClear();

  const reading = grid.ssrmSelection.provider.getSpec(selectionTab).then(
    (answer) => {
      state.spec = answer;
    },
    () => undefined,
  );
  pending.resolve(selectionSpec(2));
  await reading;
  await Promise.resolve();
  await Promise.resolve();

  expect(enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(grid.setGridOption)).toEqual([]);
  expect(grid.refreshServerSide).not.toHaveBeenCalled();
});

it('changes nothing when the grid closes before the selection service is ready', async () => {
  const pending = deferred<SelectionSpec>();
  const provider = selectionProvider(() => pending.promise);
  const closedSelection = selectionService();
  const replacementSelection = selectionService();
  const setup = configureGrid('person-one');
  const closed = heldGrid(provider, 'person-one', setup);
  const closedRead = startSpecRead(closed, closedSelection.state);
  closed.fixture.destroy();
  closed.setGridOption.mockClear();
  closed.refreshServerSide.mockClear();

  // A replacement grid owns the provider while the closed grid's answer is still held.
  const replacement = heldGrid(provider, 'person-one', setup);
  replacement.ssrmSelection.onReady(replacementSelection.service);
  const replacementRead = startSpecRead(
    replacement,
    replacementSelection.state,
  );
  const reads = provider.getSpec.mock.calls.length;

  // The closed grid's resolve answer arrives after its close, then the spec answer.
  closed.ssrmSelection.onReady(closedSelection.service);
  expect(closedSelection.enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(closed.setGridOption)).toEqual([]);
  expect(closed.refreshServerSide).not.toHaveBeenCalled();
  expect(provider.attach).toHaveBeenCalledTimes(1);
  expect(provider.attach).toHaveBeenCalledWith(
    replacementSelection.service,
    replacement.api,
  );

  pending.resolve(selectionSpec(2));
  await Promise.all([closedRead, replacementRead]);

  expect(closedSelection.enter).not.toHaveBeenCalled();
  expect(closedSelection.state.active).toBe(false);
  expect(viewOptionCalls(closed.setGridOption)).toEqual([]);
  expect(closed.refreshServerSide).not.toHaveBeenCalled();
  expect(provider.attach).toHaveBeenCalledTimes(1);
  expect(provider.attach).toHaveBeenCalledWith(
    replacementSelection.service,
    replacement.api,
  );
  expect(provider.getSpec).toHaveBeenCalledTimes(reads);
  expect(provider.resolveSelected).not.toHaveBeenCalled();
  expect(replacementSelection.enter).toHaveBeenCalledTimes(1);
  expect(replacementSelection.state.active).toBe(true);
});

it('changes nothing when another person signs in before the selection service is ready', async () => {
  const pending = deferred<SelectionSpec>();
  const provider = selectionProvider(() => pending.promise);
  const oldSelection = selectionService();
  const replacementSelection = selectionService();
  const setup = configureGrid('person-one');
  const old = heldGrid(provider, 'person-one', setup);
  const oldRead = startSpecRead(old, oldSelection.state);
  old.session.set({ identity: { id: 'person-two' } });
  old.fixture.detectChanges();
  old.setGridOption.mockClear();
  old.refreshServerSide.mockClear();

  // The new person's grid owns the provider before the old resolve answer arrives.
  const replacement = heldGrid(provider, 'person-two', setup);
  replacement.ssrmSelection.onReady(replacementSelection.service);
  const replacementRead = startSpecRead(
    replacement,
    replacementSelection.state,
  );
  const reads = provider.getSpec.mock.calls.length;

  old.ssrmSelection.onReady(oldSelection.service);
  expect(oldSelection.enter).not.toHaveBeenCalled();
  expect(viewOptionCalls(old.setGridOption)).toEqual([]);
  expect(old.refreshServerSide).not.toHaveBeenCalled();
  expect(provider.attach).toHaveBeenCalledTimes(1);
  expect(provider.attach).toHaveBeenCalledWith(
    replacementSelection.service,
    replacement.api,
  );

  pending.resolve(selectionSpec(2));
  await Promise.all([oldRead, replacementRead]);

  expect(oldSelection.enter).not.toHaveBeenCalled();
  expect(oldSelection.state.active).toBe(false);
  expect(viewOptionCalls(old.setGridOption)).toEqual([]);
  expect(old.refreshServerSide).not.toHaveBeenCalled();
  expect(provider.attach).toHaveBeenCalledTimes(1);
  expect(provider.attach).toHaveBeenCalledWith(
    replacementSelection.service,
    replacement.api,
  );
  expect(provider.getSpec).toHaveBeenCalledTimes(reads);
  expect(provider.resolveSelected).not.toHaveBeenCalled();
  expect(replacementSelection.enter).toHaveBeenCalledTimes(1);
  expect(replacementSelection.state.active).toBe(true);
});
