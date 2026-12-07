import type { IServerSideGetRowsParams } from 'ag-grid-community';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceRow, UserRow } from '@campus/application-contracts';
import {
  entityDatasource,
  entityDefaultGridState,
  entityPendingDatasource,
  entitySavedGridState,
  entitySortFromModel,
  sortEntityRows,
  sortModelFromColumnState,
} from './entity-datasource';
import {
  TEST_ENTITY_GRID_ID,
  testEntityDescriptor,
  type TestEntityRow,
} from './testing/test-entity';
import { deviceDescriptor } from '../devices/device-descriptor';
import { userDescriptor } from '../users/user-descriptor';

/**
 * The query datasource and the pending datasource of the kit (design section 5, EK-F2).
 * The test entity covers the options that neither real entity holds. The device and the
 * user descriptors cover the guards of Scope item 9 (G1 to G7).
 */

const item = (itemId: string, overrides: Partial<TestEntityRow> = {}) => ({
  itemId,
  label: itemId,
  revision: 1,
  ...overrides,
});

const deviceRow = (deviceId: string, overrides: Partial<DeviceRow> = {}) =>
  ({
    deviceId,
    serialNumber: deviceId.toUpperCase(),
    model: 'Dell Chromebook 3100',
    assetTag: null,
    orgUnitPath: '/Chrome Devices',
    lastContact: '2026-10-19T11:58:00Z',
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: { status: 'no-report' },
    lastEntitySync: '2026-10-19T12:00:00.000Z',
    stale: false,
    ...overrides,
  }) as DeviceRow;

const userRow = (userId: string, overrides: Partial<UserRow> = {}) =>
  ({
    userId,
    primaryEmail: `${userId}@example.org`,
    orgUnitPath: '/Students/High School',
    givenName: 'Aaliyah',
    familyName: 'Brooks',
    fullName: 'Aaliyah Brooks',
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: '2026-11-01T12:00:00.000Z',
    creationTime: '2020-08-01T12:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {},
    lastEntitySync: '2026-11-16T10:00:00.000Z',
    stale: false,
    recordVersion: 1,
    ...overrides,
  }) as UserRow;

/** One page of a query. */
const page = <TRow>(rows: TRow[]) => ({
  rows,
  matching: rows.length,
  total: rows.length,
  observedAt: null,
  refreshJobId: null,
});

interface Request {
  startRow?: number | null;
  endRow?: number | null;
  sortModel?: { colId: string; sort: 'asc' | 'desc' }[];
  filterModel?: unknown;
  rowGroupCols?: { id: string; displayName: string }[];
  groupKeys?: string[];
}

function block<TRow>(request: Request, selectedView = false) {
  const success = vi.fn();
  const fail = vi.fn();
  const params = {
    request: {
      startRow: request.startRow ?? null,
      endRow: request.endRow ?? null,
      sortModel: request.sortModel ?? [],
      filterModel: request.filterModel ?? null,
      rowGroupCols: request.rowGroupCols ?? [],
      groupKeys: request.groupKeys ?? [],
    },
    api: { getGridOption: () => selectedView },
    success,
    fail,
  } as unknown as IServerSideGetRowsParams<TRow>;
  return { params, success, fail };
}

const loadedView = (load: ReturnType<typeof vi.fn>) => load.mock.calls[0]![2];

describe('the datasource of an entity', () => {
  it('reads one block with the filters and the sort of the grid', async () => {
    const rows = [item('a'), item('b')];
    const load = vi.fn().mockResolvedValue(page(rows));
    const { params, success } = block<TestEntityRow>({
      startRow: 0,
      endRow: 100,
      sortModel: [{ colId: 'revision', sort: 'desc' }],
      filterModel: {
        label: { filterType: 'text', type: 'contains', filter: 'ab' },
      },
    });

    entityDatasource(testEntityDescriptor, { load }).getRows(params);
    await vi.waitFor(() => expect(success).toHaveBeenCalled());

    expect(load).toHaveBeenCalledWith(0, 100, {
      predicates: [{ field: 'label', operator: 'contains', value: 'ab' }],
      sort: { field: 'revision', direction: 'desc' },
      selection: null,
    });
    expect(success).toHaveBeenCalledWith({ rowData: rows, rowCount: 2 });
  });

  it('reads at most 200 rows, at least 1 row, and 100 rows by default (G3)', async () => {
    const load = vi.fn().mockResolvedValue(page([]));
    const source = entityDatasource(testEntityDescriptor, { load });

    source.getRows(block<TestEntityRow>({ startRow: 0, endRow: 500 }).params);
    source.getRows(block<TestEntityRow>({ startRow: 7, endRow: 7 }).params);
    source.getRows(block<TestEntityRow>({}).params);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));

    expect(load.mock.calls.map((call) => call[1])).toEqual([200, 1, 100]);
  });

  it('fails the block on every error of the filter mapping (G2)', async () => {
    const load = vi.fn();
    const source = entityDatasource(testEntityDescriptor, { load });
    const unknown = block<TestEntityRow>({
      filterModel: {
        revision: { filterType: 'number', type: 'equals', filter: 3 },
      },
    });
    const unreadable = block<TestEntityRow>({
      filterModel: { label: 'not a filter model' },
    });

    source.getRows(unknown.params);
    source.getRows(unreadable.params);

    expect(unknown.fail).toHaveBeenCalled();
    expect(unreadable.fail).toHaveBeenCalled();
    expect(unknown.success).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('reads a flat page for an entity without groups, even with group columns (G1)', async () => {
    const rows = [userRow('u1')];
    const load = vi.fn().mockResolvedValue(page(rows));
    const loadGroups = vi.fn();
    const { params, success } = block<UserRow>({
      startRow: 0,
      endRow: 100,
      rowGroupCols: [{ id: 'orgUnitPath', displayName: 'Organization unit' }],
    });

    entityDatasource(userDescriptor, { load, loadGroups }).getRows(params);
    await vi.waitFor(() => expect(success).toHaveBeenCalled());

    expect(loadGroups).not.toHaveBeenCalled();
    expect(loadedView(load).group).toBeUndefined();
    expect(success).toHaveBeenCalledWith({ rowData: rows, rowCount: 1 });
  });

  it('reports each loaded page after the grid receives its rows', async () => {
    const order: string[] = [];
    const load = vi.fn().mockResolvedValue(page([item('a')]));
    const { params } = block<TestEntityRow>({ startRow: 0, endRow: 100 });
    params.success = () => order.push('success');

    entityDatasource(testEntityDescriptor, {
      load,
      onLoaded: (loaded) => order.push(`loaded ${loaded.matching}`),
    }).getRows(params);
    await vi.waitFor(() => expect(order).toEqual(['success', 'loaded 1']));
  });

  it('fails the block when the loader answers null', async () => {
    const { params, fail } = block<TestEntityRow>({ startRow: 0, endRow: 100 });
    entityDatasource(testEntityDescriptor, {
      load: () => Promise.resolve(null),
    }).getRows(params);
    await vi.waitFor(() => expect(fail).toHaveBeenCalled());
  });

  it('limits the query to the selection only in Show All Selected', async () => {
    const load = vi.fn().mockResolvedValue(page([]));
    const source = entityDatasource(testEntityDescriptor, {
      load,
      selection: { gridId: TEST_ENTITY_GRID_ID, tabId: 'tab-1' },
    });

    source.getRows(block<TestEntityRow>({ startRow: 0, endRow: 100 }).params);
    source.getRows(
      block<TestEntityRow>({ startRow: 0, endRow: 100 }, true).params,
    );
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    expect(load.mock.calls[0]![2].selection).toBeNull();
    expect(load.mock.calls[1]![2].selection).toEqual({
      gridId: TEST_ENTITY_GRID_ID,
      tabId: 'tab-1',
    });
  });
});

describe('the sort and the grid state of an entity', () => {
  it('maps the sort model through the descriptor (G4)', () => {
    expect(
      entitySortFromModel(userDescriptor, [
        { colId: 'fullName', sort: 'desc' },
      ]),
    ).toEqual({ field: 'fullName', direction: 'desc' });
    expect(entitySortFromModel(userDescriptor, [])).toEqual({
      field: 'fullName',
      direction: 'asc',
    });
    expect(
      entitySortFromModel(userDescriptor, [{ colId: 'unknown', sort: 'desc' }]),
    ).toEqual({ field: 'fullName', direction: 'asc' });
    expect(
      entitySortFromModel(deviceDescriptor, [
        { colId: 'assetTag', sort: 'asc' },
      ]),
    ).toEqual({ field: 'assetTag', direction: 'asc' });
  });

  it('starts each grid in its own order', () => {
    expect(entityDefaultGridState(deviceDescriptor)).toEqual({
      sort: { sortModel: [{ colId: 'serialNumber', sort: 'asc' }] },
      partialColumnState: true,
    });
    expect(entityDefaultGridState(userDescriptor)).toEqual({
      sort: { sortModel: [{ colId: 'fullName', sort: 'asc' }] },
      partialColumnState: true,
    });
  });

  it('saves grid state without the server-owned row selection', () => {
    const state = {
      sort: { sortModel: [{ colId: 'label', sort: 'asc' as const }] },
      rowSelection: ['a'],
      pagination: { page: 2, pageSize: 50 },
    };
    expect(entitySavedGridState(testEntityDescriptor, state)).toEqual({
      sort: state.sort,
      pagination: state.pagination,
    });
  });

  it('orders a saved sort model by its priority', () => {
    expect(
      sortModelFromColumnState(testEntityDescriptor, [
        { colId: 'label', sort: 'desc', sortIndex: 1 },
        { colId: 'revision', sort: 'asc', sortIndex: 0 },
        { colId: 'itemId' },
      ]),
    ).toEqual([
      { colId: 'revision', sort: 'asc' },
      { colId: 'label', sort: 'desc' },
    ]);
  });

  it('sorts pending rows by numbers and keeps a missing value last (G5)', () => {
    const rows = [
      item('a', { revision: 10 }),
      item('b', { revision: 2 }),
      item('c', { revision: 9 }),
    ];
    expect(
      sortEntityRows(testEntityDescriptor, rows, {
        field: 'revision',
        direction: 'asc',
      }).map((row) => row.itemId),
    ).toEqual(['b', 'c', 'a']);
    expect(
      sortEntityRows(
        userDescriptor,
        [
          userRow('u1', { lastLoginTime: null }),
          userRow('u2', { lastLoginTime: '2026-01-01T00:00:00.000Z' }),
        ],
        { field: 'lastLoginTime', direction: 'asc' },
      ).map((row) => row.userId),
    ).toEqual(['u2', 'u1']);
  });

  it('orders the user status as text (G5)', () => {
    const rows = [
      userRow('u3', { suspended: true }),
      userRow('u1', { archived: true }),
      userRow('u2'),
    ];
    expect(
      sortEntityRows(userDescriptor, rows, {
        field: 'status',
        direction: 'asc',
      }).map((row) => row.userId),
    ).toEqual(['u2', 'u1', 'u3']);
  });
});

describe('the pending datasource of an entity', () => {
  it('reads the whole view once and pages the answer in the browser', async () => {
    const rows = [item('c'), item('a'), item('b')];
    const load = vi.fn().mockResolvedValue(rows);
    const source = entityPendingDatasource(testEntityDescriptor, load);

    const first = block<TestEntityRow>({ startRow: 0, endRow: 2 });
    source.getRows(first.params);
    await vi.waitFor(() => expect(first.success).toHaveBeenCalled());
    const second = block<TestEntityRow>({ startRow: 2, endRow: 100 });
    source.getRows(second.params);
    await vi.waitFor(() => expect(second.success).toHaveBeenCalled());

    expect(load).toHaveBeenCalledTimes(1);
    expect(
      (first.success.mock.calls[0]![0] as { rowData: TestEntityRow[] }).rowData,
    ).toEqual([rows[1], rows[2]]);
    expect(
      (second.success.mock.calls[0]![0] as { rowData: TestEntityRow[] })
        .rowData,
    ).toEqual([rows[0]]);
  });

  it('fails the view when the read answers null', async () => {
    const source = entityPendingDatasource(testEntityDescriptor, () =>
      Promise.resolve(null),
    );
    const { params, fail } = block<TestEntityRow>({ startRow: 0, endRow: 100 });
    source.getRows(params);
    await vi.waitFor(() => expect(fail).toHaveBeenCalled());
  });

  it('applies a newer observation to the next page (G6)', async () => {
    const rows = [item('a', { label: 'first' })];
    const source = entityPendingDatasource(
      testEntityDescriptor,
      vi.fn().mockResolvedValue(rows),
    );
    const first = block<TestEntityRow>({ startRow: 0, endRow: 100 });
    source.getRows(first.params);
    await vi.waitFor(() => expect(first.success).toHaveBeenCalled());

    // The test entity has no row version, so the latest observation replaces the row.
    source.update([item('a', { label: 'current', revision: 0 })]);
    const second = block<TestEntityRow>({ startRow: 0, endRow: 100 });
    source.getRows(second.params);
    await vi.waitFor(() => expect(second.success).toHaveBeenCalled());

    expect(
      (second.success.mock.calls[0]![0] as { rowData: TestEntityRow[] })
        .rowData[0]?.label,
    ).toBe('current');
  });

  it('replaces a device row with the latest observation (G6)', async () => {
    const rows = [deviceRow('d1', { model: 'Dell Chromebook 3100' })];
    const source = entityPendingDatasource(
      deviceDescriptor,
      vi.fn().mockResolvedValue(rows),
    );
    const first = block<DeviceRow>({ startRow: 0, endRow: 100 });
    source.getRows(first.params);
    await vi.waitFor(() => expect(first.success).toHaveBeenCalled());

    // The device rows carry no record version, so no answer is older than another.
    source.update([deviceRow('d1', { model: 'CURRENT-MODEL' })]);
    const second = block<DeviceRow>({ startRow: 0, endRow: 100 });
    source.getRows(second.params);
    await vi.waitFor(() => expect(second.success).toHaveBeenCalled());

    expect(
      (second.success.mock.calls[0]![0] as { rowData: DeviceRow[] }).rowData[0]
        ?.model,
    ).toBe('CURRENT-MODEL');
  });

  it('keeps the higher record version of the users (G6)', async () => {
    const rows = [
      userRow('u1', { recordVersion: 2, fullName: 'Amara Okafor' }),
    ];
    const source = entityPendingDatasource(
      userDescriptor,
      vi.fn().mockResolvedValue(rows),
    );
    const first = block<UserRow>({ startRow: 0, endRow: 100 });
    source.getRows(first.params);
    await vi.waitFor(() => expect(first.success).toHaveBeenCalled());

    source.update([userRow('u1', { recordVersion: 1, fullName: 'Old Name' })]);
    const second = block<UserRow>({ startRow: 0, endRow: 100 });
    source.getRows(second.params);
    await vi.waitFor(() => expect(second.success).toHaveBeenCalled());

    expect(
      (second.success.mock.calls[0]![0] as { rowData: UserRow[] }).rowData[0]
        ?.fullName,
    ).toBe('Amara Okafor');
  });

  it('lists every pending row in Show All Selected without a resolve (G7)', async () => {
    const rows = [item('a'), item('b')];
    const resolve = vi.fn();
    const source = entityPendingDatasource(
      testEntityDescriptor,
      vi.fn().mockResolvedValue(rows),
      { key: { gridId: TEST_ENTITY_GRID_ID, tabId: 'tab-1' }, resolve },
    );
    const { params, success } = block<TestEntityRow>(
      { startRow: 0, endRow: 100 },
      true,
    );

    source.getRows(params);
    await vi.waitFor(() => expect(success).toHaveBeenCalled());

    expect(resolve).not.toHaveBeenCalled();
    expect(
      (success.mock.calls[0]![0] as { rowData: TestEntityRow[] }).rowData,
    ).toEqual(rows);
  });
});
