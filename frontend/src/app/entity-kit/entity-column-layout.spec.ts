import type { ColumnState } from 'ag-grid-community';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLUMN_LAYOUT_SAVE_DELAY,
  COLUMN_LAYOUT_STORAGE_PREFIX,
  columnLayoutStorageKey,
  columnStateFromLayout,
  isColumnLayoutChange,
  isDefaultColumnLayout,
  layoutFromColumnState,
  mergeColumnLayout,
  readColumnLayout,
  recordDefaultColumnLayout,
  resetColumnLayoutDefaults,
  writeColumnLayout,
  type EntityColumnLayout,
  type EntityColumnLayoutItem,
} from './entity-column-layout';

/**
 * The saved column layout of the kit (E1, E2, E5, E7). Each case states its entry, its
 * principal, its column state, and its events first.
 */

const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** A browser store that records its calls and fails on request. */
class FakeStorage {
  readonly items = new Map<string, string>();
  readonly calls: string[] = [];
  failGet = false;
  failSet = false;
  failRemove = false;

  getItem(key: string): string | null {
    this.calls.push(`get ${key}`);
    if (this.failGet) throw new Error('getItem failed');
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.calls.push(`set ${key}`);
    if (this.failSet) throw new Error('setItem failed');
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.calls.push(`remove ${key}`);
    if (this.failRemove) throw new Error('removeItem failed');
    this.items.delete(key);
  }
}

/** One column state of a definition. */
function column(colId: string, state: Partial<ColumnState> = {}): ColumnState {
  return { colId, hide: false, width: 200, pinned: null, ...state };
}

/** The device grid's definitions, as the grid reports them at its start. */
const definitions = [
  column('details', { width: 56, pinned: 'left' }),
  column('serialNumber', { width: 230 }),
  column('model', { width: 230 }),
  column('assetTag', { width: 230, hide: true }),
];

afterEach(() => {
  resetColumnLayoutDefaults();
});

describe('the layout entry', () => {
  it('U G1 names the key by grid and person, and holds only the four settings', () => {
    const state = [
      column('details', { hide: true, pinned: 'left' }),
      column('serialNumber', { width: 260 }),
      column('ag-Grid-SelectionColumn', { width: 40 }),
      column('model', { hide: true, pinned: 'right' }),
    ];
    const layout = layoutFromColumnState(state, ['details']);
    expect(columnLayoutStorageKey('devices', principal)).toBe(
      `${COLUMN_LAYOUT_STORAGE_PREFIX}devices.${principal}`,
    );
    expect(layout).toEqual({
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 260, pinned: null },
        { colId: 'model', hide: true, width: 200, pinned: 'right' },
      ],
    });
    for (const item of layout.columns)
      expect(Object.keys(item)).toEqual(['colId', 'hide', 'width', 'pinned']);
  });

  it('U G2 reads back the entry that the write stored', () => {
    const storage = new FakeStorage();
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [column('serialNumber', { width: 260 })].map((item) => ({
        colId: item.colId,
        hide: item.hide === true,
        width: item.width!,
        pinned: null,
      })),
    };
    writeColumnLayout('devices', principal, layout, {}, storage);
    expect(readColumnLayout('devices', principal, storage)).toEqual(layout);
    expect(storage.items.get(`cc.grid-layout.devices.${principal}`)).toBe(
      JSON.stringify(layout),
    );
  });
});

describe('the apply', () => {
  it('U G3 drops an unknown column and applies the other items', () => {
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 260, pinned: null },
        { colId: 'gone', hide: true, width: 120, pinned: null },
        { colId: 'model', hide: true, width: 240, pinned: null },
      ],
    };
    const state = columnStateFromLayout(layout, definitions);
    expect(state.map((item) => item.colId)).toEqual([
      'serialNumber',
      'model',
      'details',
      'assetTag',
    ]);
    expect(state.some((item) => item.colId === 'gone')).toBe(false);
  });

  it('U G4 keeps the definition of a column that the entry does not name', () => {
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [{ colId: 'model', hide: false, width: 240, pinned: 'right' }],
    };
    const state = columnStateFromLayout(layout, definitions);
    expect(state).toEqual([
      { colId: 'model', hide: false, width: 240, pinned: 'right' },
      { colId: 'details', hide: false, width: 56, pinned: 'left' },
      { colId: 'serialNumber', hide: false, width: 230, pinned: null },
      { colId: 'assetTag', hide: true, width: 230, pinned: null },
    ]);
  });

  it('U G10 keeps the locked columns and the locked pin', () => {
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [
        { colId: 'details', hide: true, width: 10, pinned: null },
        { colId: 'fullName', hide: false, width: 240, pinned: null },
      ],
    };
    const state = columnStateFromLayout(
      layout,
      [
        column('details', { width: 56, pinned: 'left' }),
        column('fullName', { pinned: 'left' }),
      ],
      { omit: ['details'], lockPinned: ['fullName'] },
    );
    expect(state).toEqual([
      { colId: 'fullName', hide: false, width: 240, pinned: 'left' },
      { colId: 'details', hide: false, width: 56, pinned: 'left' },
    ]);
  });

  // R1: a stored service-column item never changes a locked column at restoration.
  it('U G10 ignores a stored service-column item during restoration', () => {
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [
        {
          colId: 'ag-Grid-SelectionColumn',
          hide: true,
          width: 120,
          pinned: null,
        },
        {
          colId: 'ag-Grid-AutoColumn-orgUnitPath',
          hide: true,
          width: 120,
          pinned: null,
        },
        { colId: 'model', hide: true, width: 240, pinned: null },
      ],
    };
    const state = columnStateFromLayout(layout, [
      column('ag-Grid-SelectionColumn', { width: 50, pinned: 'left' }),
      column('ag-Grid-AutoColumn-orgUnitPath', { width: 220, pinned: 'left' }),
      column('model'),
      column('serialNumber'),
    ]);
    expect(state).toEqual([
      { colId: 'model', hide: true, width: 240, pinned: null },
      {
        colId: 'ag-Grid-SelectionColumn',
        hide: false,
        width: 50,
        pinned: 'left',
      },
      {
        colId: 'ag-Grid-AutoColumn-orgUnitPath',
        hide: false,
        width: 220,
        pinned: 'left',
      },
      { colId: 'serialNumber', hide: false, width: 200, pinned: null },
    ]);
  });
});

describe('the check', () => {
  it('U G5 opens the default layout and removes the entry for bad data', () => {
    const key = columnLayoutStorageKey('devices', principal);
    const cases: unknown[] = [
      { version: 2, columns: [] },
      {
        version: 1,
        columns: [{ colId: 'a', hide: false, width: 0, pinned: null }],
      },
      {
        version: 1,
        columns: [{ colId: 'a', hide: false, width: 200, pinned: 'middle' }],
      },
      {
        version: 1,
        columns: [
          { colId: 'a', hide: false, width: 200, pinned: null, extra: 1 },
        ],
      },
    ];
    for (const entry of cases) {
      const storage = new FakeStorage();
      storage.items.set(key, JSON.stringify(entry));
      expect(readColumnLayout('devices', principal, storage)).toBeNull();
      expect(storage.items.has(key)).toBe(false);
    }
    const storage = new FakeStorage();
    storage.items.set(key, '{');
    expect(readColumnLayout('devices', principal, storage)).toBeNull();
    expect(storage.items.has(key)).toBe(false);
  });

  it('U G6 removes the entry when the layout equals the default', () => {
    const storage = new FakeStorage();
    const key = columnLayoutStorageKey('devices', principal);
    storage.items.set(key, JSON.stringify({ version: 1, columns: [] }));
    recordDefaultColumnLayout('devices', definitions);
    const layout = layoutFromColumnState(definitions, ['details']);
    writeColumnLayout(
      'devices',
      principal,
      layout,
      { omit: ['details'] },
      storage,
    );
    expect(storage.items.has(key)).toBe(false);
    expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  });

  it('U G5 compares a late attribute column with its definition', () => {
    recordDefaultColumnLayout('devices', [column('serialNumber')]);
    const layout: EntityColumnLayout = {
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 200, pinned: null },
        { colId: 'attr', hide: true, width: 165, pinned: null },
      ],
    };
    const options = {
      definitions: [{ colId: 'attr', hide: true, width: 165, pinned: null }],
    };
    expect(isDefaultColumnLayout('devices', layout, options)).toBe(true);
    expect(
      isDefaultColumnLayout(
        'devices',
        {
          version: 1,
          columns: [
            { colId: 'attr', hide: false, width: 165, pinned: null },
            { colId: 'serialNumber', hide: false, width: 200, pinned: null },
          ],
        },
        options,
      ),
    ).toBe(false);
  });

  // R4: a removed attribute leaves the expected layout, so the entry is removed.
  it('U G6 compares only the columns that the grid holds', () => {
    const storage = new FakeStorage();
    const key = columnLayoutStorageKey('users', principal);
    recordDefaultColumnLayout('users', [
      column('status', { width: 130 }),
      column('attr:Student.grade_level', { hide: true, width: 165 }),
    ]);
    const definitions: EntityColumnLayoutItem[] = [
      {
        colId: 'attr:Student.grade_level',
        hide: true,
        width: 165,
        pinned: null,
      },
    ];
    const layout = layoutFromColumnState([column('status', { width: 130 })]);
    storage.items.set(key, JSON.stringify(layout));
    // Without the active columns, the removed attribute keeps the comparison unequal.
    expect(
      isDefaultColumnLayout('users', layout, { definitions }),
    ).toBe(false);
    writeColumnLayout(
      'users',
      principal,
      layout,
      { definitions, active: ['status'] },
      storage,
    );
    expect(storage.items.has(key)).toBe(false);
    expect(storage.calls.filter((call) => call.startsWith('set'))).toEqual([]);
  });
});

describe('the person', () => {
  it('U G8 reads and writes only the key of the signed-in person', () => {
    const storage = new FakeStorage();
    storage.items.set(
      columnLayoutStorageKey('devices', principal),
      JSON.stringify({
        version: 1,
        columns: [
          { colId: 'serialNumber', hide: true, width: 200, pinned: null },
        ],
      }),
    );
    expect(readColumnLayout('devices', other, storage)).toBeNull();
    expect(readColumnLayout('devices', null, storage)).toBeNull();
    expect(storage.calls).toEqual([
      `get ${columnLayoutStorageKey('devices', other)}`,
    ]);

    storage.calls.length = 0;
    writeColumnLayout(
      'devices',
      null,
      { version: 1, columns: [] },
      {},
      storage,
    );
    expect(storage.calls).toEqual([]);
  });
});

describe('the storage error', () => {
  it('U G16 opens the default layout and throws nothing', () => {
    const storage = new FakeStorage();
    storage.items.set(columnLayoutStorageKey('devices', principal), '{}');
    storage.failGet = true;
    expect(readColumnLayout('devices', principal, storage)).toBeNull();

    storage.failSet = true;
    expect(() =>
      writeColumnLayout(
        'devices',
        principal,
        {
          version: 1,
          columns: [{ colId: 'model', hide: true, width: 200, pinned: null }],
        },
        {},
        storage,
      ),
    ).not.toThrow();
  });
});

describe('the events', () => {
  it('U G1 follows the four column sources and ignores the grid start', () => {
    for (const source of [
      'columnVisibility',
      'columnOrder',
      'columnSizing',
      'columnPinning',
    ])
      expect(isColumnLayoutChange([source])).toBe(true);
    expect(isColumnLayoutChange(['filter'])).toBe(false);
    expect(isColumnLayoutChange(['sort'])).toBe(false);
    expect(isColumnLayoutChange(['rowGroup'])).toBe(false);
    expect(isColumnLayoutChange(['gridInitializing'])).toBe(false);
    expect(isColumnLayoutChange(['gridInitializing', 'columnVisibility'])).toBe(
      false,
    );
    expect(isColumnLayoutChange(undefined)).toBe(false);
    expect(COLUMN_LAYOUT_SAVE_DELAY).toBe(300);
  });
});

describe('the late attribute set', () => {
  it('U G14 keeps the saved attribute items in a write before the set arrives', () => {
    const saved: EntityColumnLayout = {
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 200, pinned: null },
        { colId: 'attr', hide: false, width: 180, pinned: null },
        { colId: 'model', hide: false, width: 200, pinned: null },
      ],
    };
    const current = layoutFromColumnState([
      column('serialNumber', { width: 260 }),
      column('model'),
    ]);
    expect(mergeColumnLayout(saved, current)).toEqual({
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 260, pinned: null },
        { colId: 'attr', hide: false, width: 180, pinned: null },
        { colId: 'model', hide: false, width: 200, pinned: null },
      ],
    });
    expect(mergeColumnLayout(null, current)).toEqual(current);
  });

  // R2: an arriving column takes only its own saved item, never the older static settings.
  it('U G14 folds only the columns that the caller names', () => {
    const saved: EntityColumnLayout = {
      version: 1,
      columns: [
        { colId: 'serialNumber', hide: false, width: 200, pinned: null },
        {
          colId: 'ag-Grid-SelectionColumn',
          hide: true,
          width: 120,
          pinned: null,
        },
        { colId: 'attr:one', hide: false, width: 180, pinned: null },
        { colId: 'attr:two', hide: true, width: 165, pinned: null },
      ],
    };
    const current = layoutFromColumnState([
      column('serialNumber', { width: 260 }),
    ]);
    expect(
      mergeColumnLayout(saved, current, ['attr:two']).columns,
    ).toEqual([
      { colId: 'serialNumber', hide: false, width: 260, pinned: null },
      { colId: 'attr:two', hide: true, width: 165, pinned: null },
    ]);
  });
});
