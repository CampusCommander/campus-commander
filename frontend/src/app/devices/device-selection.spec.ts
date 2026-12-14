import { vi } from 'vitest';
import type { DeviceSelectionSpec } from '@campus/application-contracts';
import {
  EntitySelectionProvider,
  entitySelectionScope,
  entitySelectionTab,
} from '../entity-kit/entity-selection';
import {
  deviceDescriptor,
  type DeviceSelectionContext,
} from './device-descriptor';

/** The store adds the descriptor route to each selection path, as `entityRequest` does. */
function providerFor(
  call: (path: string, body: unknown) => Promise<Response | null>,
  context: () => DeviceSelectionContext = () => ({ predicates: [], by: [] }),
) {
  return new EntitySelectionProvider(deviceDescriptor, {
    call: (path, body) => call(`/api/devices${path}`, body),
    context,
  });
}

const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const spec: DeviceSelectionSpec = {
  terms: [
    {
      type: 'all',
      predicates: [
        { field: 'assetTag', operator: 'startsWith', value: 'HS-04' },
      ],
    },
  ],
  groups: [],
  added: 0,
  excluded: 1,
  selectedCount: 95,
  expiredAt: null,
};

it('sends Select All with the grid filters as device predicates', async () => {
  const call = vi.fn().mockResolvedValue(Response.json({ selection: spec }));
  const provider = providerFor(call);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [
      {
        op: 'selectAll',
        filter: {
          assetTag: { filterType: 'text', type: 'startsWith', filter: 'HS-04' },
        },
      },
      { op: 'deselect', ids: ['d1'] },
    ],
  });
  expect(call).toHaveBeenCalledWith('/api/devices/selection/ops', {
    gridId: 'devices',
    tabId,
    ops: [
      { op: 'selectAll', predicates: spec.terms[0].predicates },
      { op: 'deselect', ids: ['d1'] },
    ],
  });
  expect(provider.spec()?.selectedCount).toBe(95);
});

it('selects exactly the pending rows while the pending view is on', async () => {
  const call = vi.fn().mockResolvedValue(Response.json({ selection: spec }));
  const provider = providerFor(call);
  // The pending view lists rows outside the person's filters, so an unrestricted
  // Select All would capture the whole inventory (SELECT-01).
  provider.pendingScope.set(['d1', 'd4']);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'selectAll', filter: {} }],
  });
  expect(call.mock.calls[0][1].ops).toEqual([
    { op: 'select', ids: ['d1', 'd4'] },
  ]);
});

it('returns Select All to the person filters after the pending view', async () => {
  const call = vi.fn().mockResolvedValue(Response.json({ selection: spec }));
  const provider = providerFor(call);
  provider.pendingScope.set(['d1', 'd4']);
  provider.pendingScope.set(null);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [
      {
        op: 'selectAll',
        filter: {
          assetTag: { filterType: 'text', type: 'startsWith', filter: 'HS-04' },
        },
      },
    ],
  });
  expect(call.mock.calls[0][1].ops).toEqual([
    { op: 'selectAll', predicates: spec.terms[0].predicates },
  ]);
});

it('counts applied selection changes, not reads', async () => {
  const call = vi
    .fn()
    .mockImplementation(async () => Response.json({ selection: spec }));
  const provider = providerFor(call);
  expect(provider.revision()).toBe(0);
  await provider.getSpec({ gridId: 'devices', tabId });
  expect(provider.revision()).toBe(0);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'deselect', ids: ['d1'] }],
  });
  expect(provider.revision()).toBe(1);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'select', ids: ['d2'] }],
  });
  expect(provider.revision()).toBe(2);
});

it('reports the selection in the grid filter form', async () => {
  const provider = providerFor(
    vi.fn().mockResolvedValue(Response.json({ selection: spec })),
  );
  expect(await provider.getSpec({ gridId: 'devices', tabId })).toEqual({
    terms: [
      {
        type: 'all',
        filter: {
          assetTag: { filterType: 'text', type: 'startsWith', filter: 'HS-04' },
        },
      },
    ],
    selectedCount: 95,
  });
});

it('resolves loaded rows and fails when the API is unreachable', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ selected: { d1: true, d2: false } }))
    .mockResolvedValueOnce(null);
  const provider = providerFor(call);
  expect(
    await provider.resolveSelected({
      gridId: 'devices',
      tabId,
      rowIds: ['d1', 'd2'],
      groupRoutes: [],
    }),
  ).toEqual({ d1: true, d2: false });
  await expect(provider.getSpec({ gridId: 'devices', tabId })).rejects.toThrow(
    'The device selection is unavailable.',
  );
});

it('splits large row batches to the API limit', async () => {
  const call = vi.fn().mockResolvedValue(Response.json({ selection: spec }));
  const provider = providerFor(call);
  const ids = Array.from({ length: 2500 }, (_, index) => `d${index}`);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'select', ids }],
  });
  expect(
    call.mock.calls[0][1].ops.map((op: { ids: string[] }) => op.ids.length),
  ).toEqual([2000, 500]);
});

it('keeps one selection tab per browser tab', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
  };
  const first = entitySelectionTab(deviceDescriptor, storage);
  expect(entitySelectionTab(deviceDescriptor, storage)).toBe(first);
  const blocked = {
    getItem: (): string | null => {
      throw new Error('blocked');
    },
    setItem: () => undefined,
  };
  expect(entitySelectionTab(deviceDescriptor, blocked)).toMatch(
    /^[0-9a-f-]{36}$/,
  );
});

it('describes what Select All captured', () => {
  expect(entitySelectionScope(deviceDescriptor, null)).toBe('');
  expect(entitySelectionScope(deviceDescriptor, spec)).toBe(
    'Selected by filter: Asset tag starts with: HS-04 · 1 excluded',
  );
  expect(
    entitySelectionScope(deviceDescriptor, {
      terms: [{ type: 'all', predicates: [] }],
      groups: [],
      added: 2,
      excluded: 0,
      selectedCount: 450,
      expiredAt: null,
    }),
  ).toBe('Selected by filter: All devices · 2 added');
});

const context = () => ({
  predicates: spec.terms[0].predicates,
  by: ['battery' as const],
});

it('sends group selections with the grid filters and grouped fields', async () => {
  const call = vi.fn().mockResolvedValue(Response.json({ selection: spec }));
  const provider = providerFor(call, context);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'selectGroup', route: ['replace-soon'] }],
  });
  expect(call.mock.calls[0][1].ops).toEqual([
    {
      op: 'selectGroup',
      predicates: spec.terms[0].predicates,
      by: ['battery'],
      route: ['replace-soon'],
    },
  ]);
});

it('resolves group rows even when no device rows are loaded', async () => {
  const call = vi
    .fn()
    .mockResolvedValue(Response.json({ selected: { 'replace-soon': true } }));
  const provider = providerFor(call, context);
  expect(
    await provider.resolveSelected({
      gridId: 'devices',
      tabId,
      rowIds: [],
      groupRoutes: ['replace-soon'],
    }),
  ).toEqual({ 'replace-soon': true });
  expect(call.mock.calls[0][1].by).toEqual(['battery']);
});

it('reports selected groups to LibreGrid and the status bar', async () => {
  const grouped: DeviceSelectionSpec = {
    terms: [],
    groups: [
      {
        predicates: [],
        by: ['orgUnitPath', 'battery'],
        route: ['/School A', 'replace-soon'],
      },
    ],
    added: 0,
    excluded: 0,
    selectedCount: 12,
    expiredAt: null,
  };
  const provider = providerFor(
    vi.fn().mockResolvedValue(Response.json({ selection: grouped })),
  );
  expect((await provider.getSpec({ gridId: 'devices', tabId })).terms).toEqual([
    { type: 'group', route: ['/School A', 'replace-soon'] },
  ]);
  expect(entitySelectionScope(deviceDescriptor, grouped)).toBe(
    'Selected groups: /School A › Replace soon',
  );
});

const deviceIds = (count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      `${String(index).padStart(8, '0')}-4c1e-4b8e-9a51-2b7f0f6d8a10`,
  );
const bodySizes = (call: ReturnType<typeof vi.fn>) =>
  call.mock.calls.map(
    ([, body]) => new TextEncoder().encode(JSON.stringify(body)).length,
  );

it('keeps each selection change inside the edge body limit', async () => {
  const call = vi
    .fn()
    .mockImplementation(async () => Response.json({ selection: spec }));
  const provider = providerFor(call);
  const ids = deviceIds(2500);
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'select', ids }],
  });
  expect(Math.max(...bodySizes(call))).toBeLessThanOrEqual(65536);
  expect(
    call.mock.calls.flatMap(([, body]) =>
      body.ops.flatMap((op: { ids: string[] }) => op.ids),
    ),
  ).toEqual(ids);
});

it('keeps each resolve request inside the edge body limit', async () => {
  const call = vi
    .fn()
    .mockImplementation(async () => Response.json({ selected: {} }));
  const provider = providerFor(call, context);
  const rowIds = deviceIds(2000);
  const groupRoutes = Array.from(
    { length: 1500 },
    (_, index) => `/District/High schools/School ${index}`,
  );
  await provider.resolveSelected({
    gridId: 'devices',
    tabId,
    rowIds,
    groupRoutes,
  });
  expect(Math.max(...bodySizes(call))).toBeLessThanOrEqual(65536);
  expect(call.mock.calls.flatMap(([, body]) => body.rowIds)).toEqual(rowIds);
  expect(call.mock.calls.flatMap(([, body]) => body.groupRoutes)).toEqual(
    groupRoutes,
  );
});

/** A response that the test releases. */
function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** A response whose body decodes when the test releases it. */
function decoding(body: () => Promise<unknown>): Response {
  return { ok: true, json: body } as unknown as Response;
}

const selection = (body: DeviceSelectionSpec) =>
  Response.json({ selection: body });

it('does not let an old read replace a newer selection (R9)', async () => {
  const old = held<Response>();
  const call = vi
    .fn()
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue(selection({ ...spec, selectedCount: 1 }));
  const provider = providerFor(call);
  const reading = provider.getSpec({ gridId: 'devices', tabId });
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'deselect', ids: ['d1'] }],
  });
  expect(provider.spec()?.selectedCount).toBe(1);
  // The read started before the change, so its answer must not replace the change.
  old.release(selection({ ...spec, selectedCount: 0 }));
  expect((await reading).selectedCount).toBe(1);
  expect(provider.spec()?.selectedCount).toBe(1);
});

it('keeps the newer count when an older read answers last (R9)', async () => {
  const old = held<unknown>();
  const call = vi
    .fn()
    .mockResolvedValueOnce(decoding(() => old.promise))
    .mockResolvedValueOnce(selection({ ...spec, selectedCount: 0 }));
  const provider = providerFor(call);
  const reading = provider.getSpec({ gridId: 'devices', tabId });
  // A newer read publishes before the older body decodes.
  const newer = await provider.getSpec({ gridId: 'devices', tabId });
  expect(newer.selectedCount).toBe(0);
  old.release({ selection: { ...spec, selectedCount: 41 } });
  expect((await reading).selectedCount).toBe(0);
  expect(provider.spec()?.selectedCount).toBe(0);
});

it('stops the later batches of a selection change that a newer change replaced (R9)', async () => {
  const first = held<Response>();
  const call = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockImplementation(async () =>
      selection({ ...spec, selectedCount: 7 }),
    );
  const provider = providerFor(call);
  // 101 operations split the change into two request bodies.
  const ops = Array.from({ length: 101 }, (_, index) => ({
    op: 'select' as const,
    ids: [`d${index}`],
  }));
  const applying = provider.applyOps({ gridId: 'devices', tabId, ops });
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  // A newer change publishes while the older change waits for its first answer.
  await provider.applyOps({
    gridId: 'devices',
    tabId,
    ops: [{ op: 'select', ids: ['newer'] }],
  });
  expect(provider.spec()?.selectedCount).toBe(7);
  first.release(selection({ ...spec, selectedCount: 101 }));
  await applying;
  // The superseded change sent no later batch, and the newer change stands.
  expect(call).toHaveBeenCalledTimes(2);
  expect(provider.spec()?.selectedCount).toBe(7);
  expect(provider.revision()).toBe(1);
});
