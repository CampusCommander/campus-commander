import type { ColDef, ColumnState, GridState } from 'ag-grid-community';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, vi } from 'vitest';
import type { UserRow } from '@campus/application-contracts';
import type {
  SelectionSpec,
  ServerSideSelectionProvider,
  SsrmSelectionService,
} from '@libregrid/server-side-selection';
import { AuthStore } from '../auth.store';
import { UserGrid } from './user-grid';
import { userColumnDefs } from './user-columns';
import type { UserAttributeColumn } from './user-fields';
import { UsersStore } from './users.store';
import { UserAttributeGridDraft } from './user-attribute-grid-draft';
import {
  columnLayoutStorageKey,
  COLUMN_LAYOUT_STORAGE_GLOBAL,
  resetColumnLayoutDefaults,
  type EntityColumnLayout,
} from '../entity-kit/entity-column-layout';
import { EntitySelectionProvider } from '../entity-kit/entity-selection';

/**
 * The users grid keeps its column layout across a reload (E2 to E9). The fake grid holds
 * the column state that a started AG Grid reports, so each case states its saved entry,
 * its principal, its column state, and its events.
 */

afterEach(() => {
  resetColumnLayoutDefaults();
  vi.useRealTimers();
  vi.unstubAllGlobals();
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

/** One attribute column of the category read. */
function attribute(
  schemaName: string,
  fieldName: string,
  label: string,
  multiValued = false,
): UserAttributeColumn {
  return {
    id: `attr:${schemaName}.${fieldName}`,
    schemaName,
    fieldName,
    schemaDisplayName: `${schemaName} information`,
    label,
    field: {
      fieldId: `${schemaName}.${fieldName}`,
      fieldName,
      displayName: label,
      fieldType: 'STRING',
      multiValued,
      indexed: true,
      readAccessType: 'ALL_DOMAIN_USERS',
      numericIndexingSpec: null,
      holders: 1,
    },
  };
}

const gradeLevel = attribute('Student', 'grade_level', 'Grade level');
const programs = attribute('Student', 'programs', 'Programs', true);

/** The columns of one column definition set, as a started grid reports them. */
function stateOf(
  defs: readonly (ColDef<UserRow> | { children?: unknown[] })[],
): ColumnState[] {
  const state: ColumnState[] = [];
  const add = (definition: ColDef<UserRow>) => {
    state.push({
      colId: String(definition.colId),
      hide: definition.hide === true,
      width: typeof definition.width === 'number' ? definition.width : 200,
      pinned:
        definition.pinned === 'left' || definition.pinned === 'right'
          ? definition.pinned
          : null,
      sort: null,
      sortIndex: null,
    });
  };
  for (const definition of defs) {
    if ('children' in definition && Array.isArray(definition.children)) {
      for (const child of definition.children) add(child as ColDef<UserRow>);
      continue;
    }
    add(definition as ColDef<UserRow>);
  }
  return state;
}

/** The module and session of one test, shared by a grid and its replacement. */
interface GridSetup {
  storage: LayoutStorage;
  session: ReturnType<typeof gridSession>;
}

const gridSession = (principal: string | null) =>
  signal(principal ? { identity: { id: principal } } : null);

function configureGrid(
  principal: string | null = null,
  attributes: readonly UserAttributeColumn[] = [],
): GridSetup {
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
        provide: UsersStore,
        useValue: {
          page: signal(null),
          offline: signal(false),
          sync: signal(null),
          refreshStatus: signal(''),
          categoriesError: signal(''),
          categoriesRecovery: signal(false),
          attributes: signal(attributes),
          selection: { spec: signal(null) },
        },
      },
      {
        provide: UserAttributeGridDraft,
        useValue: {
          entries: signal([]),
          live: signal(null),
          entryFor: () => null,
          valueFor: () => '',
          baselineFor: () => '',
          reasonFor: () => '',
          revert: vi.fn(),
          settleWithRows: vi.fn(),
          beginLive: vi.fn(),
          updateLive: vi.fn(),
          endLive: vi.fn(),
          stageText: vi.fn(),
          stageList: vi.fn(),
          stageClear: vi.fn(),
          stageBool: vi.fn(),
        },
      },
    ],
  });
  TestBed.overrideComponent(UserGrid, { set: { template: '' } });
  return { storage, session };
}

/** The grid of the users page, without a real AG Grid. */
function mounted(
  principal: string | null = null,
  initial: {
    state?: GridState | null;
    saved?: EntityColumnLayout;
    attributes?: readonly UserAttributeColumn[];
  } = {},
  selection: {
    provider?: ServerSideSelectionProvider;
    selectedView?: boolean;
  } = {},
  setup: GridSetup | null = null,
) {
  const { storage, session } =
    setup ?? configureGrid(principal, initial.attributes ?? []);
  if (initial.saved && principal)
    storage.items.set(
      columnLayoutStorageKey('users', principal),
      JSON.stringify(initial.saved),
    );
  const fixture = TestBed.createComponent(UserGrid);
  fixture.componentRef.setInput('load', vi.fn());
  fixture.componentRef.setInput('selection', {
    provider: selection.provider ?? ({} as never),
    tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  });
  if (selection.selectedView)
    fixture.componentRef.setInput('selectedView', true);
  fixture.componentRef.setInput('attributes', initial.attributes ?? []);
  if (initial.state) fixture.componentRef.setInput('state', initial.state);
  const saveState = vi.fn();
  fixture.componentRef.setInput('saveState', saveState);

  // The default layout of the users columns, as a real grid reports it.
  const definition = stateOf(userColumnDefs({}));
  let columnState: ColumnState[] = definition.map((column) => ({
    ...column,
  }));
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
  const gridOptions: Record<string, unknown> = {
    ssrmSelectionViewActive: selection.selectedView === true,
  };
  const setGridOption = vi.fn((name: string, value: unknown) => {
    gridOptions[name] = value;
    // A column definition set rebuilds the columns from their definitions.
    if (name === 'columnDefs')
      columnState = stateOf(
        value as readonly (ColDef<UserRow> | { children?: unknown[] })[],
      );
  });
  const setFilterModel = vi.fn();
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
    getFilterModel: () => ({}),
    getColumnState: () => columnState,
    // AG Grid's displayed order: pinned-left, center, pinned-right, hidden excluded. Off-screen
    // columns stay in the list in their displayed order.
    getAllDisplayedColumns: () => {
      const visible = columnState.filter((column) => !column.hide);
      return [
        ...visible.filter((column) => column.pinned === 'left'),
        ...visible.filter(
          (column) => column.pinned !== 'left' && column.pinned !== 'right',
        ),
        ...visible.filter((column) => column.pinned === 'right'),
      ].map((column) => ({ getColId: () => String(column.colId) }));
    },
    applyColumnState,
    resetColumnState,
    refreshServerSide,
    getGridOption: (name: string) => gridOptions[name] ?? false,
    paginationGetPageSize: () => 100,
    paginationGetCurrentPage: () => 0,
  };
  (fixture.componentInstance as unknown as { api: unknown }).api = api;
  fixture.detectChanges();
  const options = (
    fixture.componentInstance as unknown as {
      options: {
        onStateUpdated: (event: { sources: string[] }) => void;
        onGridPreDestroyed: (event: unknown) => void;
        ssrmSelection: {
          provider: ServerSideSelectionProvider;
          onReady: (service: SsrmSelectionService) => void;
        };
      };
    }
  ).options;
  const ready = () => {
    (
      fixture.componentInstance as unknown as {
        ready: (event: { api: typeof api }) => void;
      }
    ).ready({ api });
  };
  return {
    fixture,
    api,
    options,
    ready,
    saveState,
    setGridOption,
    setFilterModel,
    refreshServerSide,
    applyColumnState,
    storage,
    setColumn,
    addColumn,
    columnState: () => columnState,
    definition,
    session,
    ssrmSelection: options.ssrmSelection,
  };
}

const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// E4: one save after 300 ms, under the key of the signed-in person.
it('S G1 saves one entry 300 ms after a column change', () => {
  const { ready, options, setColumn, storage } = mounted(principal);
  ready();
  setColumn('status', { width: 260, hide: true });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnVisibility', 'columnSizing'] });
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  vi.advanceTimersByTime(299);
  expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  vi.advanceTimersByTime(1);
  const writes = storage.calls.filter((call) => call.startsWith('set'));
  expect(writes).toHaveLength(1);
  const entry = JSON.parse(
    storage.items.get(columnLayoutStorageKey('users', principal))!,
  ) as { version: number; columns: Record<string, unknown>[] };
  expect(entry.version).toBe(1);
  expect(entry.columns.find((item) => item['colId'] === 'status')).toEqual({
    colId: 'status',
    hide: true,
    width: 260,
    pinned: null,
  });
  for (const item of entry.columns)
    expect(Object.keys(item)).toEqual(['colId', 'hide', 'width', 'pinned']);
});

it('S G2 opens with the saved order, widths, pins, and hidden columns', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 240, pinned: 'right' },
      { colId: 'orgUnitPath', hide: true, width: 210, pinned: null },
      { colId: 'fullName', hide: false, width: 220, pinned: 'left' },
    ],
  };
  const { ready, applyColumnState, columnState } = mounted(principal, {
    saved,
  });
  ready();
  expect(applyColumnState).toHaveBeenCalledTimes(1);
  const call = applyColumnState.mock.calls[0]![0] as {
    state: ColumnState[];
    applyOrder: boolean;
  };
  expect(call.applyOrder).toBe(true);
  expect(call.state.slice(0, 3).map((item) => item.colId)).toEqual([
    'status',
    'orgUnitPath',
    'fullName',
  ]);
  const state = columnState();
  expect(state[0]).toMatchObject({ colId: 'status', width: 240 });
  expect(state.find((item) => item.colId === 'status')!.pinned).toBe('right');
  expect(state.find((item) => item.colId === 'orgUnitPath')!.hide).toBe(true);
  expect(state.find((item) => item.colId === 'fullName')).toMatchObject({
    width: 220,
    pinned: 'left',
  });
});

it('S G7 Reset Columns returns the default layout and removes the entry', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [{ colId: 'status', hide: true, width: 240, pinned: null }],
  };
  const { ready, api, columnState, storage } = mounted(principal, {
    saved,
  });
  ready();
  expect(
    columnState().find((column) => column.colId === 'status'),
  ).toMatchObject({ hide: true, width: 240 });
  api.resetColumnState();
  expect(
    columnState().find((column) => column.colId === 'status'),
  ).toMatchObject({ hide: false, width: 130 });
  expect(storage.items.has(columnLayoutStorageKey('users', principal))).toBe(
    false,
  );
});

it('S G9 opens with the in-memory state and reads no entry', () => {
  const { ready, applyColumnState, storage } = mounted(principal, {
    state: { partialColumnState: true },
    saved: {
      version: 1,
      columns: [{ colId: 'status', hide: true, width: 240, pinned: null }],
    },
  });
  ready();
  expect(applyColumnState).not.toHaveBeenCalled();
  expect(storage.calls.filter((call) => call.startsWith('get'))).toEqual([]);
});

it('S G12 writes nothing in the pending view and once when it ends', () => {
  const { fixture, ready, options, setColumn, storage } = mounted(principal);
  ready();
  fixture.componentRef.setInput('pendingIds', ['u1']);
  fixture.detectChanges();
  setColumn('status', { width: 300 });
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

it('S G14 applies the saved attribute columns when they arrive', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 240, pinned: null },
      { colId: gradeLevel.id, hide: false, width: 180, pinned: null },
    ],
  };
  const { fixture, ready, columnState } = mounted(principal, { saved });
  ready();
  expect(columnState().some((column) => column.colId === gradeLevel.id)).toBe(
    false,
  );

  // The category read adds the attribute columns after the grid starts.
  fixture.componentRef.setInput('attributes', [gradeLevel, programs]);
  fixture.detectChanges();

  const state = columnState();
  const grade = state.find((column) => column.colId === gradeLevel.id)!;
  expect(grade).toMatchObject({ hide: false, width: 180 });
  expect(state.indexOf(grade)).toBe(1);
  // A new attribute stays hidden.
  expect(state.find((column) => column.colId === programs.id)!.hide).toBe(true);
});

it('S G14 keeps the saved attribute items in a write before the set arrives', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 200, pinned: null },
      { colId: gradeLevel.id, hide: false, width: 180, pinned: null },
    ],
  };
  const { ready, options, setColumn, storage } = mounted(principal, { saved });
  ready();
  setColumn('status', { width: 240 });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnSizing'] });
  vi.advanceTimersByTime(300);
  const entry = JSON.parse(
    storage.items.get(columnLayoutStorageKey('users', principal))!,
  ) as EntityColumnLayout;
  expect(entry.columns.find((item) => item.colId === gradeLevel.id)).toEqual({
    colId: gradeLevel.id,
    hide: false,
    width: 180,
    pinned: null,
  });
  expect(entry.columns.find((item) => item.colId === 'status')!.width).toBe(
    240,
  );
});

// R2: the startup entry never replaces a change that the person made later.
it('S G14 keeps the current settings when the attribute set arrives', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 240, pinned: null },
      { colId: 'orgUnitPath', hide: false, width: 210, pinned: null },
      { colId: gradeLevel.id, hide: false, width: 180, pinned: null },
    ],
  };
  const { fixture, ready, setColumn, columnState } = mounted(principal, {
    saved,
  });
  ready();
  // The category answer is still on its way. The person widens Status and hides
  // Organization unit, and the new settings reach storage.
  setColumn('status', { width: 280 });
  setColumn('orgUnitPath', { hide: true });

  fixture.componentRef.setInput('attributes', [gradeLevel]);
  fixture.detectChanges();

  const state = columnState();
  expect(state.find((column) => column.colId === 'status')).toMatchObject({
    width: 280,
    hide: false,
  });
  expect(state.find((column) => column.colId === 'orgUnitPath')).toMatchObject({
    hide: true,
  });
  // The arriving attribute still takes its saved item.
  expect(state.find((column) => column.colId === gradeLevel.id)).toMatchObject({
    hide: false,
    width: 180,
  });
});

// R2: a later metadata rebuild keeps the settings of a column that the grid held.
it('S G14 keeps a hidden attribute hidden after a later metadata rebuild', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 200, pinned: null },
      { colId: gradeLevel.id, hide: false, width: 180, pinned: null },
    ],
  };
  const { fixture, ready, setColumn, columnState } = mounted(principal, {
    saved,
  });
  ready();
  fixture.componentRef.setInput('attributes', [gradeLevel]);
  fixture.detectChanges();
  expect(
    columnState().find((column) => column.colId === gradeLevel.id)!.hide,
  ).toBe(false);

  // The person hides it, then the category answer changes the label of the same ID.
  setColumn(gradeLevel.id, { hide: true });
  fixture.componentRef.setInput('attributes', [
    { ...gradeLevel, label: 'Grade level (changed)' },
  ]);
  fixture.detectChanges();

  expect(
    columnState().find((column) => column.colId === gradeLevel.id)!.hide,
  ).toBe(true);
  expect(
    columnState().find((column) => column.colId === gradeLevel.id)!.width,
  ).toBe(180);
});

// R1: a stored service-column item never changes a locked column.
it('S G10 keeps the selection column at its definition settings', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      {
        colId: 'ag-Grid-SelectionColumn',
        hide: true,
        width: 120,
        pinned: null,
      },
      { colId: 'status', hide: true, width: 240, pinned: null },
    ],
  };
  const { ready, addColumn, columnState } = mounted(principal, { saved });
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
    columnState().find((column) => column.colId === 'status'),
  ).toMatchObject({ hide: true, width: 240 });
});

// R3, E9: Reset Columns in the pending view writes nothing; leaving it writes once.
it('S G12 keeps the entry at Reset Columns during the pending view', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [{ colId: 'status', hide: true, width: 240, pinned: null }],
  };
  const { fixture, ready, api, storage } = mounted(principal, { saved });
  ready();
  const key = columnLayoutStorageKey('users', principal);
  expect(storage.items.has(key)).toBe(true);

  fixture.componentRef.setInput('pendingIds', ['u1']);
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

// R4: a removed attribute does not keep the entry after Reset Columns.
it('S G6 removes the entry after a removed attribute and Reset Columns', () => {
  const saved: EntityColumnLayout = {
    version: 1,
    columns: [
      { colId: 'status', hide: false, width: 200, pinned: null },
      { colId: gradeLevel.id, hide: false, width: 180, pinned: null },
    ],
  };
  const { fixture, ready, api, options, storage, setColumn } = mounted(
    principal,
    { saved },
  );
  ready();
  fixture.componentRef.setInput('attributes', [gradeLevel]);
  fixture.detectChanges();
  const key = columnLayoutStorageKey('users', principal);
  setColumn('status', { width: 260 });
  vi.useFakeTimers();
  options.onStateUpdated({ sources: ['columnSizing'] });
  vi.advanceTimersByTime(300);
  expect(storage.items.has(key)).toBe(true);

  // The category answer removes the attribute column.
  fixture.componentRef.setInput('attributes', [programs]);
  fixture.detectChanges();
  api.resetColumnState();
  // The reset fires a state event, and its save must remove the entry.
  options.onStateUpdated({ sources: ['columnVisibility'] });
  vi.advanceTimersByTime(300);
  expect(storage.items.has(key)).toBe(false);

  // A waiting write at pagehide removes the entry too.
  api.resetColumnState();
  options.onStateUpdated({ sources: ['columnVisibility'] });
  window.dispatchEvent(new Event('pagehide'));
  expect(storage.items.has(key)).toBe(false);

  // A waiting write at the grid destroy removes the entry too.
  api.resetColumnState();
  options.onStateUpdated({ sources: ['columnVisibility'] });
  options.onGridPreDestroyed({
    state: { sort: { sortModel: [] }, filter: { model: {} } },
    api: { getGridOption: () => false },
  });
  expect(storage.items.has(key)).toBe(false);
});

describe('reportColumns (S5-F2 F3)', () => {
  it('reads displayed order with a pinned column first, not raw state order', () => {
    const { fixture, ready, api } = mounted(principal);
    ready();
    api.applyColumnState({
      state: [{ colId: 'primaryEmail' }, { colId: 'fullName' }],
      applyOrder: true,
    });
    // The raw state now holds primaryEmail before fullName.
    const raw = api.getColumnState().map((column) => String(column.colId));
    expect(raw.indexOf('primaryEmail')).toBeLessThan(raw.indexOf('fullName'));
    const keys = fixture.componentInstance.reportColumns();
    expect(keys.slice(0, 4)).toEqual([
      'fullName',
      'primaryEmail',
      'orgUnitPath',
      'status',
    ]);
  });

  it('keeps moved, hidden, off-screen and same-label attribute columns distinct', () => {
    const schoolGrade = attribute('School', 'grade_level', 'Grade level');
    const { fixture, ready, api, setColumn } = mounted(principal);
    ready();
    fixture.componentRef.setInput('attributes', [gradeLevel, schoolGrade]);
    fixture.detectChanges();
    // Show the optional columns and both same-label attributes; hide one attribute and Status.
    setColumn('title', { hide: false });
    setColumn('creationTime', { hide: false });
    setColumn(gradeLevel.id, { hide: false });
    setColumn(schoolGrade.id, { hide: false });
    api.applyColumnState({
      state: [{ colId: 'title' }, { colId: 'primaryEmail' }],
      applyOrder: true,
    });
    setColumn('status', { hide: true });
    setColumn(gradeLevel.id, { hide: true });
    // Rebuild displayed columns from the current state: the fake reads columnState.
    const keys = fixture.componentInstance.reportColumns();
    expect(keys.slice(0, 3)).toEqual(['fullName', 'title', 'primaryEmail']);
    expect(keys).not.toContain('status');
    expect(keys).not.toContain(gradeLevel.id);
    // The other category's same-label attribute keeps its own attr: key.
    expect(keys).toContain(schoolGrade.id);
    expect(keys).not.toContain('Grade level');
    // The far-right column is present even when the viewport cannot show it.
    expect(keys).toContain('creationTime');
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('returns no columns without a ready grid instead of substituting defaults', () => {
    const { fixture } = mounted(principal);
    (fixture.componentInstance as unknown as { api: unknown }).api = null;
    expect(fixture.componentInstance.reportColumns()).toEqual([]);
  });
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
  gridId: 'users',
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
  principalId: string | null = null,
  setup: GridSetup | null = null,
) {
  const grid = mounted(
    principalId,
    {},
    { provider, selectedView: true },
    setup,
  );
  grid.ready();
  grid.setGridOption.mockClear();
  grid.refreshServerSide.mockClear();
  return grid;
}

/** A grid that wants Show All Selected, with its selection service ready. */
function waitingGrid(principalId: string | null = null) {
  const selection = pendingSelection();
  const grid = heldGrid(selection.provider, principalId);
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
