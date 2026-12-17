import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { DeviceOrgUnitTree } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { DevicePreviewRefresh } from './device-preview-refresh';
import { DeviceOrgUnitTreeStore } from './device-org-unit-tree.store';

const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const observedAt = '2026-12-15T12:00:00.000Z';
const jobId = '33333333-3333-4333-8333-333333333333';
const nextJobId = '44444444-4444-4444-8444-444444444444';

const granted = (over: Partial<DeviceOrgUnitTree> = {}): DeviceOrgUnitTree => ({
  state: 'granted',
  scope,
  failure: null,
  orgUnits: [
    {
      orgUnitId: 'ou-root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
    },
  ],
  observedAt,
  stale: false,
  refreshJobId: null,
  ...over,
});

class FakeRefreshes {
  readonly follows: { jobId: string; onSettled: () => void }[] = [];
  stops = 0;
  follow(jobId: string, onSettled: () => void): void {
    this.follows.push({ jobId, onSettled });
  }
  stop(): void {
    this.stops += 1;
  }
}

function setup(answer: (path: string) => Promise<Response>) {
  const request = vi.fn(answer);
  const refreshes = new FakeRefreshes();
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthStore, useValue: { session: signal(null), request } },
      { provide: DevicePreviewRefresh, useValue: refreshes },
    ],
  });
  return {
    store: TestBed.inject(DeviceOrgUnitTreeStore),
    request,
    refreshes,
  };
}

async function settleReload(
  request: ReturnType<typeof vi.fn>,
  store: DeviceOrgUnitTreeStore,
  calls: number,
) {
  await vi.waitFor(() => {
    if (request.mock.calls.length < calls || store.loading())
      throw new Error('The replacement read has not settled.');
  });
}

it('answers a fresh tree with stale false and starts no follow', async () => {
  const { store, request, refreshes } = setup(async () =>
    Response.json(granted()),
  );
  expect(await store.load()).toMatchObject({ stale: false });
  expect(request).toHaveBeenCalledWith('/api/devices/updates/org-units');
  expect(store.stale()).toBe(false);
  expect(refreshes.follows).toHaveLength(0);
});

it('exposes stale from the last answer and follows its refresh job', async () => {
  const { store, refreshes } = setup(async () =>
    Response.json(granted({ stale: true, refreshJobId: jobId })),
  );
  await store.load();
  expect(store.stale()).toBe(true);
  expect(refreshes.follows.map((entry) => entry.jobId)).toEqual([jobId]);
});

it('leaves a stale answer without a refresh job unfollowed', async () => {
  const { store, refreshes } = setup(async () =>
    Response.json(granted({ stale: true, refreshJobId: null })),
  );
  await store.load();
  expect(store.stale()).toBe(true);
  expect(refreshes.follows).toHaveLength(0);
});

it('reloads once when the followed job settles and clears a fresh marker', async () => {
  let reads = 0;
  const { store, request, refreshes } = setup(async () => {
    reads += 1;
    return Response.json(
      reads === 1 ? granted({ stale: true, refreshJobId: jobId }) : granted(),
    );
  });
  await store.load();
  expect(refreshes.follows).toHaveLength(1);
  refreshes.follows[0]!.onSettled();
  await settleReload(request, store, 2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.stale()).toBe(false);
  expect(refreshes.follows).toHaveLength(1);
});

it('G9: the replacement answer with a new refreshJobId starts no second follow', async () => {
  let reads = 0;
  const { store, request, refreshes } = setup(async () => {
    reads += 1;
    return Response.json(
      reads === 1
        ? granted({ stale: true, refreshJobId: jobId })
        : granted({ stale: true, refreshJobId: nextJobId }),
    );
  });
  await store.load();
  refreshes.follows[0]!.onSettled();
  await settleReload(request, store, 2);
  expect(store.tree()).toMatchObject({ stale: true, refreshJobId: nextJobId });
  expect(store.stale()).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
  expect(refreshes.follows.map((entry) => entry.jobId)).toEqual([jobId]);
});

it('a new load stops the running follow and reads again', async () => {
  let reads = 0;
  const { store, request, refreshes } = setup(async () => {
    reads += 1;
    return Response.json(
      reads === 1 ? granted({ stale: true, refreshJobId: jobId }) : granted(),
    );
  });
  await store.load();
  const stopsBefore = refreshes.stops;
  await store.load();
  expect(refreshes.stops).toBe(stopsBefore + 1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.stale()).toBe(false);
  expect(refreshes.follows).toHaveLength(1);
});

it('a failed re-read after the job keeps the shown tree and its marker', async () => {
  let reads = 0;
  const { store, request, refreshes } = setup(async () => {
    reads += 1;
    if (reads === 1)
      return Response.json(granted({ stale: true, refreshJobId: jobId }));
    return Response.json({ reason: 'unavailable' }, { status: 503 });
  });
  const shown = await store.load();
  expect(shown).toMatchObject({ stale: true });
  refreshes.follows[0]!.onSettled();
  await settleReload(request, store, 2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.tree()).toEqual(shown);
  expect(store.stale()).toBe(true);
  expect(store.message()).toBe(
    'Google organization unit reads are unavailable.',
  );
});

it('a failed first read reports its message and keeps no tree', async () => {
  const { store } = setup(async () =>
    Response.json({ reason: 'unavailable' }, { status: 503 }),
  );
  expect(await store.load()).toBeNull();
  expect(store.tree()).toBeNull();
  expect(store.stale()).toBe(false);
  expect(store.message()).toBe(
    'Google organization unit reads are unavailable.',
  );
});
