import { describe, expect, it, vi } from 'vitest';
import type { GridApi } from 'ag-grid-community';
import type { SsrmSelectionService } from '@libregrid/server-side-selection';
import type {
  DeviceRow,
  DeviceSelectionSpec,
  UserSelectionSpec,
} from '@campus/application-contracts';
import {
  EntitySelectionProvider,
  entitySelectionScope,
  entitySelectionTab,
} from './entity-selection';
import {
  TEST_ENTITY_GRID_ID,
  testEntityDescriptor,
  type TestEntitySelectionContext,
  type TestEntitySelectionSpec,
} from './testing/test-entity';
import { deviceDescriptor } from '../devices/device-descriptor';
import { userDescriptor } from '../users/user-descriptor';

/**
 * The selection provider of the kit (design section 5, EK-F2). The test entity covers the
 * options that neither real entity holds: no groups and no request fence. The device and
 * the user descriptors cover the guards of Scope item 9 (G8 to G18).
 */

const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';

const testSpec = (
  extra: Partial<TestEntitySelectionSpec> = {},
): TestEntitySelectionSpec => ({
  terms: [],
  added: 0,
  excluded: 0,
  selectedCount: 0,
  expiredAt: null,
  ...extra,
});

const deviceSpec = (
  extra: Partial<DeviceSelectionSpec> = {},
): DeviceSelectionSpec => ({
  terms: [],
  groups: [],
  added: 0,
  excluded: 0,
  selectedCount: 0,
  expiredAt: null,
  ...extra,
});

const userSpec = (
  extra: Partial<UserSelectionSpec> = {},
): UserSelectionSpec => ({
  terms: [],
  added: 0,
  excluded: 0,
  selectedCount: 0,
  expiredAt: null,
  ...extra,
});

type Call = (
  path: string,
  body: unknown,
  owns?: () => boolean,
) => Promise<Response | null>;

const selectionOf = (body: unknown) => Response.json({ selection: body });

/** The provider of the test entity, which has no fence and no groups. */
function providerOf(
  call: Call,
  context: () => TestEntitySelectionContext = () => ({ predicates: [] }),
) {
  return new EntitySelectionProvider(testEntityDescriptor, { call, context });
}

const deviceProvider = (call: Call) =>
  new EntitySelectionProvider(deviceDescriptor, {
    call,
    context: () => ({ predicates: [], by: [] }),
  });

const userProvider = (call: Call) =>
  new EntitySelectionProvider(userDescriptor, {
    call,
    context: () => ({ predicates: [], attributes: [] }),
  });

/** A response that the test releases. */
function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('the selection tab of an entity', () => {
  it('keeps one tab per entity and browser tab (G8)', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => void values.set(name, value),
    };

    const deviceTab = entitySelectionTab(deviceDescriptor, storage);
    const userTab = entitySelectionTab(userDescriptor, storage);
    const itemTab = entitySelectionTab(testEntityDescriptor, storage);

    expect([...values.keys()].sort()).toEqual([
      'cc.devices.selection-tab',
      'cc.items.selection-tab',
      'cc.users.selection-tab',
    ]);
    expect(values.get('cc.devices.selection-tab')).toBe(deviceTab);
    expect(values.get('cc.users.selection-tab')).toBe(userTab);
    expect(values.get('cc.items.selection-tab')).toBe(itemTab);
    // Each entity reads only its own storage key.
    expect(entitySelectionTab(deviceDescriptor, storage)).toBe(deviceTab);
    expect(entitySelectionTab(userDescriptor, storage)).toBe(userTab);
  });

  it('creates a tab when the storage is blocked (G8)', () => {
    const blocked = {
      getItem: (): string | null => {
        throw new Error('blocked');
      },
      setItem: () => undefined,
    };
    expect(entitySelectionTab(testEntityDescriptor, blocked)).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(entitySelectionTab(deviceDescriptor, null)).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });
});

describe('the selection provider of the test entity', () => {
  it('reports the saved terms in the grid filter form', async () => {
    const call = vi.fn().mockResolvedValue(
      selectionOf(
        testSpec({
          terms: [
            {
              type: 'all',
              predicates: [
                { field: 'label', operator: 'contains', value: 'ab' },
              ],
            },
          ],
          selectedCount: 4,
        }),
      ),
    );
    const provider = providerOf(call);

    expect(
      await provider.getSpec({ gridId: TEST_ENTITY_GRID_ID, tabId }),
    ).toEqual({
      terms: [
        {
          type: 'all',
          filter: {
            label: { filterType: 'text', type: 'contains', filter: 'ab' },
          },
        },
      ],
      selectedCount: 4,
    });
    // The test entity has no fence, so the answer publishes without a ticket.
    expect(provider.spec()?.selectedCount).toBe(4);
    expect(call).toHaveBeenCalledWith('/selection', {
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
    });
  });

  it('sends every request on the descriptor route', async () => {
    const paths: string[] = [];
    const call = vi.fn(async (path: string) => {
      paths.push(`${testEntityDescriptor.route}${path}`);
      return Response.json({ selection: testSpec(), selected: { a: true } });
    });
    const provider = providerOf(call);

    await provider.getSpec({ gridId: TEST_ENTITY_GRID_ID, tabId });
    await provider.applyOps({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      ops: [{ op: 'select', ids: ['a'] }],
    });
    await provider.resolveSelected({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      rowIds: ['a'],
      groupRoutes: [],
    });

    expect(paths).toEqual([
      '/api/items/selection',
      '/api/items/selection/ops',
      '/api/items/selection/resolve',
    ]);
  });

  it('sends no group operation (design section 5)', async () => {
    const call = vi.fn();
    const provider = providerOf(call);

    await provider.applyOps({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      ops: [{ op: 'selectGroup', route: ['/a'] }],
    });

    expect(call).not.toHaveBeenCalled();
  });

  it('sends no group route when it resolves rows (design section 5)', async () => {
    const call = vi.fn().mockResolvedValue(Response.json({ selected: {} }));
    const provider = providerOf(call);

    await provider.resolveSelected({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      rowIds: ['a'],
      groupRoutes: ['/ignored'],
    });

    expect(Object.keys(call.mock.calls[0]![1] as object).sort()).toEqual([
      'gridId',
      'predicates',
      'rowIds',
      'tabId',
    ]);
  });

  it('answers the empty spec for a body it cannot read', async () => {
    const provider = providerOf(
      vi.fn().mockResolvedValue(Response.json({ selection: { terms: 'no' } })),
    );

    expect(
      await provider.getSpec({ gridId: TEST_ENTITY_GRID_ID, tabId }),
    ).toEqual({ terms: [], selectedCount: 0 });
    expect(provider.spec()).toBeNull();
  });

  it('counts every applied change', async () => {
    const provider = providerOf(vi.fn(async () => selectionOf(testSpec())));

    expect(provider.revision()).toBe(0);
    await provider.getSpec({ gridId: TEST_ENTITY_GRID_ID, tabId });
    expect(provider.revision()).toBe(0);
    await provider.applyOps({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      ops: [{ op: 'select', ids: ['a'] }],
    });
    expect(provider.revision()).toBe(1);
  });

  it('shows an ended selection as empty', () => {
    const provider = providerOf(vi.fn());
    provider.spec.set(testSpec({ selectedCount: 41 }));

    provider.clear();

    expect(provider.spec()?.selectedCount).toBe(0);
    expect(provider.spec()?.terms).toEqual([]);
  });

  it('names the pending rows for Select All a second time', async () => {
    const call = vi.fn().mockResolvedValue(selectionOf(testSpec()));
    const provider = providerOf(call);

    provider.setPending(['a', 'b']);
    provider.setPending(['a', 'b']);
    await provider.applyOps({
      gridId: TEST_ENTITY_GRID_ID,
      tabId,
      ops: [{ op: 'selectAll', filter: {} }],
    });

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![1]).toMatchObject({
      ops: [{ op: 'select', ids: ['a', 'b'] }],
    });
  });
});

describe('the row answers that a change makes old (SELECT-01)', () => {
  const key = { gridId: 'devices', tabId };
  const rows = { ...key, rowIds: ['d1'], groupRoutes: [] };
  const deselectAll = { ...key, ops: [{ op: 'deselectAll' as const }] };

  it('reads the rows again when a change applies during the read', async () => {
    const first = held<Response>();
    const answers = [
      first.promise,
      Promise.resolve(Response.json({ selected: { d1: false } })),
    ];
    const provider = deviceProvider(async (path) =>
      path === '/selection/resolve'
        ? (answers.shift() ?? null)
        : selectionOf(deviceSpec()),
    );

    const resolved = provider.resolveSelected(rows);
    await provider.applyOps(deselectAll);
    // The API read the rows before the change, and this answer arrives after it.
    first.release(Response.json({ selected: { d1: true } }));

    expect(await resolved).toEqual({ d1: false });
    expect(answers).toEqual([]);
  });

  it('refreshes the rows once when they resolved while a change waited', async () => {
    const provider = deviceProvider(async (path) =>
      path === '/selection/resolve'
        ? Response.json({ selected: { d1: true } })
        : selectionOf(deviceSpec()),
    );
    let changed: (event: { source: string }) => void = () => undefined;
    const refresh = vi.fn();
    provider.attach(
      { refresh } as unknown as SsrmSelectionService,
      {
        addEventListener: (name: string, listener: typeof changed) => {
          if (name === 'selectionChanged') changed = listener;
        },
        getDisplayedRowAtIndex: () => undefined,
      } as unknown as GridApi<DeviceRow>,
    );

    // An answer of the API is not a change of the person.
    changed({ source: 'api' });
    await provider.resolveSelected(rows);
    await provider.applyOps(deselectAll);
    expect(refresh).not.toHaveBeenCalled();

    // The person changes a row, and the rows resolve before the change leaves the queue.
    changed({ source: 'checkboxSelected' });
    await provider.resolveSelected(rows);
    await provider.applyOps(deselectAll);
    expect(refresh).toHaveBeenCalledTimes(1);

    await provider.resolveSelected(rows);
    await provider.applyOps(deselectAll);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('the guards of the devices and the users', () => {
  it('keeps the pending Select All inside the batch limits (G11)', async () => {
    const deviceCall = vi.fn().mockResolvedValue(selectionOf(deviceSpec()));
    const device = deviceProvider(deviceCall);
    const ids = Array.from({ length: 2001 }, (_, index) => `d${index}`);
    device.pendingScope.set(ids);
    await device.applyOps({
      gridId: 'devices',
      tabId,
      ops: [{ op: 'selectAll', filter: {} }],
    });
    expect(deviceCall.mock.calls[0]![1]).toMatchObject({
      ops: [
        { op: 'select', ids: ids.slice(0, 2000) },
        { op: 'select', ids: ids.slice(2000) },
      ],
    });

    const userCall = vi.fn().mockResolvedValue(selectionOf(userSpec()));
    const user = userProvider(userCall);
    user.setPending(ids);
    await user.applyOps({
      gridId: 'users',
      tabId,
      ops: [{ op: 'selectAll', filter: {} }],
    });
    expect(userCall).toHaveBeenCalledTimes(1);
    expect(userCall.mock.calls[0]![1]).toMatchObject({
      ops: [{ op: 'select', ids }],
    });
  });

  it('rejects a device filter that no query can express (G12)', async () => {
    const call = vi.fn();
    const provider = deviceProvider(call);

    await expect(
      provider.applyOps({
        gridId: 'devices',
        tabId,
        ops: [
          {
            op: 'selectAll',
            filter: {
              model: { filterType: 'text', type: 'notContains', filter: 'x' },
            },
          },
        ],
      }),
    ).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it('sends no request for a user group operation (G13)', async () => {
    const call = vi.fn();
    const provider = userProvider(call);

    await provider.applyOps({
      gridId: 'users',
      tabId,
      ops: [{ op: 'selectGroup', route: ['/Students'] }],
    });

    expect(call).not.toHaveBeenCalled();
  });

  it('sends the exact user resolve body (G14)', async () => {
    const call = vi.fn().mockResolvedValue(Response.json({ selected: {} }));
    const provider = userProvider(call);

    await provider.resolveSelected({
      gridId: 'users',
      tabId,
      rowIds: ['u1'],
      groupRoutes: [],
    });

    expect(Object.keys(call.mock.calls[0]![1] as object).sort()).toEqual([
      'gridId',
      'predicates',
      'rowIds',
      'tabId',
    ]);
  });

  it('publishes nothing after a reset, and keeps the revision (G9, G16)', async () => {
    const first = held<Response>();
    const call = vi
      .fn()
      .mockResolvedValueOnce(first.promise)
      .mockResolvedValue(selectionOf(userSpec({ selectedCount: 3 })));
    const provider = userProvider(call);
    // Twenty-character IDs split the list into two request bodies.
    const ids = Array.from(
      { length: 1800 },
      (_, index) => `1100000000000000${String(index).padStart(4, '0')}`,
    );

    const applying = provider.applyOps({
      gridId: 'users',
      tabId,
      ops: [{ op: 'select', ids }],
    });
    provider.reset();
    first.release(selectionOf(userSpec({ selectedCount: ids.length })));
    await applying;

    expect(call).toHaveBeenCalledTimes(1);
    expect(provider.spec()).toBeNull();
    expect(provider.revision()).toBe(0);
  });

  it('keeps an in-flight read when another provider resets (G9)', async () => {
    const answer = held<Response>();
    const call = vi
      .fn()
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue(selectionOf(userSpec({ selectedCount: 2 })));
    const first = userProvider(call);
    const second = userProvider(call);

    const reading = first.getSpec({ gridId: 'users', tabId });
    // The other provider's reset must not fence this provider's started read.
    second.reset();
    answer.release(selectionOf(userSpec({ selectedCount: 7 })));

    expect((await reading).selectedCount).toBe(7);
    expect(first.spec()?.selectedCount).toBe(7);
    expect(second.spec()).toBeNull();
  });

  it('ignores an old read after a reset and a later read (G9)', async () => {
    const old = held<Response>();
    const later = held<Response>();
    const call = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(later.promise);
    const provider = userProvider(call);

    // The old request starts, the reset lands, and a later request starts.
    const before = provider.getSpec({ gridId: 'users', tabId });
    provider.reset();
    const after = provider.getSpec({ gridId: 'users', tabId });

    // The old answer arrives while the later request is still open.
    old.release(selectionOf(userSpec({ selectedCount: 9 })));
    expect((await before).selectedCount).toBe(0);
    expect(provider.spec()).toBeNull();

    later.release(selectionOf(userSpec({ selectedCount: 5 })));
    expect((await after).selectedCount).toBe(5);
    expect(provider.spec()?.selectedCount).toBe(5);
  });

  it('rejects an unreadable device spec (G10)', async () => {
    const provider = deviceProvider(
      vi.fn().mockResolvedValue(Response.json({ selection: { terms: 'no' } })),
    );

    await expect(
      provider.getSpec({ gridId: 'devices', tabId }),
    ).rejects.toThrow();
  });

  it('stops a user change whose answer it cannot read (G10)', async () => {
    const provider = userProvider(
      vi.fn().mockResolvedValue(Response.json({ selection: { terms: 'no' } })),
    );

    await provider.applyOps({
      gridId: 'users',
      tabId,
      ops: [{ op: 'select', ids: ['u1'] }],
    });

    expect(provider.spec()).toBeNull();
    expect(provider.revision()).toBe(0);
  });

  it('names the status bar of each entity (G17)', () => {
    expect(entitySelectionScope(deviceDescriptor, null)).toBe('');
    expect(entitySelectionScope(userDescriptor, null)).toBe('');
    expect(entitySelectionScope(deviceDescriptor, deviceSpec())).toBe('');
    expect(
      entitySelectionScope(
        deviceDescriptor,
        deviceSpec({ terms: [{ type: 'all', predicates: [] }] }),
      ),
    ).toBe('Selected by filter: All devices');
    expect(
      entitySelectionScope(
        userDescriptor,
        userSpec({ terms: [{ type: 'all', predicates: [] }] }),
      ),
    ).toBe('Selected by filter: All users');
    expect(
      entitySelectionScope(
        testEntityDescriptor,
        testSpec({ terms: [{ type: 'all', predicates: [] }] }),
      ),
    ).toBe('Selected by filter: All items');
  });

  it('names the unavailable text of each entity (G18)', async () => {
    await expect(
      deviceProvider(vi.fn().mockResolvedValue(null)).getSpec({
        gridId: 'devices',
        tabId,
      }),
    ).rejects.toThrow('The device selection is unavailable.');
    await expect(
      userProvider(vi.fn().mockResolvedValue(null)).getSpec({
        gridId: 'users',
        tabId,
      }),
    ).rejects.toThrow('The user selection is unavailable.');
    await expect(
      providerOf(vi.fn().mockResolvedValue(null)).getSpec({
        gridId: TEST_ENTITY_GRID_ID,
        tabId,
      }),
    ).rejects.toThrow('The item selection is unavailable.');
  });
});
