import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { UserRow } from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import { EntitySelectionProvider } from './entity-selection';
import { UserGrid } from '../users/user-grid';
import { UsersStore } from '../users/users.store';
import { UserAttributeGridDraft } from '../users/user-attribute-grid-draft';
import { userDescriptor } from '../users/user-descriptor';

/**
 * The Users grid passes its pending selection to the shared pending datasource
 * (design section 5, EK-F2). These cases mount the grid, so they exercise the caller
 * boundary that the kit datasource cannot prove by itself.
 */

const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';

const row = (userId: string, fullName: string): UserRow => ({
  userId,
  primaryEmail: `${userId}@example.org`,
  orgUnitPath: '/Students',
  givenName: null,
  familyName: null,
  fullName,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: null,
  creationTime: null,
  twoStepEnrolled: false,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: '2026-12-06T12:00:00.000Z',
  stale: false,
  recordVersion: 1,
});

const rows = [row('u1', 'Amara'), row('u2', 'Bo')];

type Call = (
  path: string,
  body: unknown,
  owns?: () => boolean,
) => Promise<Response | null>;

/** Mount the Users grid on the pending view with the real selection provider. */
function mounted(
  call: Call,
  active: boolean,
  loadPending: () => Promise<UserRow[] | null> = async () => rows,
) {
  const provider = new EntitySelectionProvider(userDescriptor, {
    call,
    context: () => ({ predicates: [], attributes: [] }),
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: UsersStore,
        useValue: {
          page: signal(null),
          offline: signal(false),
          sync: signal(null),
          refreshStatus: signal(''),
          categoriesError: signal(null),
          categoriesRecovery: signal(false),
          attributes: signal([]),
          selection: { spec: signal(null) },
        },
      },
      {
        provide: UserAttributeGridDraft,
        useValue: { entries: signal([]), live: signal(null) },
      },
    ],
  });
  TestBed.overrideComponent(UserGrid, { set: { template: '' } });
  const fixture = TestBed.createComponent(UserGrid);
  const setGridOption = vi.fn();
  const api = {
    setGridOption,
    setFilterModel: vi.fn(),
    getFilterModel: () => ({}),
    getGridOption: () => active,
    getColumnState: () => [],
    applyColumnState: vi.fn(),
    refreshServerSide: vi.fn(),
    refreshCells: vi.fn(),
  };
  (fixture.componentInstance as unknown as { api: unknown }).api = api;
  fixture.componentRef.setInput('load', vi.fn());
  fixture.componentRef.setInput('loadPending', loadPending);
  fixture.componentRef.setInput('selection', { provider, tabId });
  fixture.componentRef.setInput('saveState', vi.fn());
  fixture.componentRef.setInput(
    'pendingIds',
    rows.map(({ userId }) => userId),
  );
  fixture.detectChanges();
  const datasource = setGridOption.mock.calls
    .filter(([name]) => name === 'serverSideDatasource')
    .map(([, value]) => value)
    .filter(
      (value): value is { getRows: (params: unknown) => void } =>
        typeof (value as { update?: unknown })?.update === 'function',
    )
    .at(-1);
  if (!datasource)
    throw new Error('The pending datasource did not install on the grid.');
  const block = () => {
    const success = vi.fn();
    const fail = vi.fn();
    datasource.getRows({
      request: { startRow: 0, endRow: 100, sortModel: [] },
      api: { getGridOption: () => active },
      success,
      fail,
    });
    return { success, fail };
  };
  return { provider, call, block };
}

describe('the Users pending view caller', () => {
  it('keeps only the selected users through Show All Selected', async () => {
    const call = vi.fn<Call>(async (path) =>
      path === '/selection/resolve'
        ? Response.json({ selected: { u1: true, u2: false } })
        : Response.json({ selection: { terms: [], selectedCount: 0 } }),
    );
    const { block } = mounted(call, true);
    const { success, fail } = block();

    await vi.waitFor(() => expect(success).toHaveBeenCalled());
    expect(fail).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledWith({
      rowData: [rows[0]],
      rowCount: 1,
    });
    const resolve = call.mock.calls.find(
      ([path]) => path === '/selection/resolve',
    );
    expect(resolve?.[1]).toMatchObject({
      gridId: 'users',
      tabId,
      rowIds: rows.map(({ userId }) => userId),
    });
  });

  it('fails the pending block when the selection answer fails', async () => {
    const call = vi.fn<Call>(async (path) => {
      if (path === '/selection/resolve') throw new Error('unavailable');
      return Response.json({ selection: { terms: [], selectedCount: 0 } });
    });
    const { block } = mounted(call, true);
    const { success, fail } = block();

    await vi.waitFor(() => expect(fail).toHaveBeenCalled());
    expect(success).not.toHaveBeenCalled();
  });

  it('lists every pending user when Show All Selected is off', async () => {
    const call = vi.fn<Call>(async () =>
      Response.json({ selection: { terms: [], selectedCount: 0 } }),
    );
    const { block } = mounted(call, false);
    const { success, fail } = block();

    await vi.waitFor(() => expect(success).toHaveBeenCalled());
    expect(fail).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledWith({ rowData: rows, rowCount: 2 });
    expect(
      call.mock.calls.some(([path]) => path === '/selection/resolve'),
    ).toBe(false);
  });
});
