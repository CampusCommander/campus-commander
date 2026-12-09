import type { ColDef, ColumnState, GridState } from 'ag-grid-community';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, vi } from 'vitest';
import type { UserRow } from '@campus/application-contracts';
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

/** The grid of the users page, without a real AG Grid. */
function mounted(
  principal: string | null = null,
  initial: {
    state?: GridState | null;
    saved?: EntityColumnLayout;
    attributes?: readonly UserAttributeColumn[];
  } = {},
) {
  const storage = new LayoutStorage();
  if (initial.saved && principal)
    storage.items.set(
      columnLayoutStorageKey('users', principal),
      JSON.stringify(initial.saved),
    );
  vi.stubGlobal(COLUMN_LAYOUT_STORAGE_GLOBAL, storage);
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session: signal(principal ? { identity: { id: principal } } : null),
        },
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
          attributes: signal(initial.attributes ?? []),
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
  const fixture = TestBed.createComponent(UserGrid);
  fixture.componentRef.setInput('load', vi.fn());
  fixture.componentRef.setInput('selection', {
    provider: {},
    tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  });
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
  const setGridOption = vi.fn((name: string, value: unknown) => {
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
    applyColumnState,
    resetColumnState,
    refreshServerSide,
    getGridOption: () => false,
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
    columnState: () => columnState,
    definition,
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
