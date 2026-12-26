import { DOCUMENT } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, vi } from 'vitest';
import type {
  DeviceOrgUnitTree,
  JobDetail,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { LiveFeeds } from '../jobs/live-feeds';
import type { JobEventSource } from '../jobs/job-stream';
import { DevicePreviewRefresh } from './device-preview-refresh';
import {
  DEVICE_ORG_UNIT_TREE_REFRESH,
  DeviceOrgUnitTreeStore,
} from './device-org-unit-tree.store';
import {
  USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
  UserAccountOrgUnitTreeStore,
} from '../users/user-account-org-unit-tree.store';

const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const observedAt = '2026-12-15T12:00:00.000Z';
const jobId = '33333333-3333-4333-8333-333333333333';
const nextJobId = '44444444-4444-4444-8444-444444444444';
const otherJobId = '55555555-5555-4555-8555-555555555555';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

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
      writable: true,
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
      { provide: DEVICE_ORG_UNIT_TREE_REFRESH, useValue: refreshes },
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

it('keeps the writable flag of every organization unit row (S2-F1)', async () => {
  const { store } = setup(async () =>
    Response.json(
      granted({
        orgUnits: [
          {
            orgUnitId: 'ou-root',
            name: 'example.org',
            orgUnitPath: '/',
            parentOrgUnitId: null,
            writable: true,
          },
          {
            orgUnitId: 'ou-smith',
            name: 'Smith Elementary',
            orgUnitPath: '/Smith Elementary',
            parentOrgUnitId: 'ou-root',
            writable: true,
          },
          {
            orgUnitId: 'ou-jones',
            name: 'Jones Middle',
            orgUnitPath: '/Jones Middle',
            parentOrgUnitId: 'ou-root',
            writable: false,
          },
        ],
      }),
    ),
  );
  await store.load();
  expect(store.units()).toEqual([
    {
      id: 'ou-root',
      name: 'example.org',
      path: '/',
      parentId: null,
      writable: true,
    },
    {
      id: 'ou-smith',
      name: 'Smith Elementary',
      path: '/Smith Elementary',
      parentId: 'ou-root',
      writable: true,
    },
    {
      id: 'ou-jones',
      name: 'Jones Middle',
      path: '/Jones Middle',
      parentId: 'ou-root',
      writable: false,
    },
  ]);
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

/** The parts of EventSource that the shared helper uses through JobStream. */
class FakeSource {
  readyState = 0;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(name: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, data?: unknown): void {
    const event =
      data === undefined
        ? new Event(name)
        : new MessageEvent(name, {
            data: typeof data === 'string' ? data : JSON.stringify(data),
          });
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

const jobChanged = (id: string, displayId: string) => ({
  type: 'job-changed' as const,
  jobId: id,
  displayId,
  revision: 2,
  requestedBy: principal,
});

const completedJob = (displayId: string, id: string): JobDetail => ({
  jobId: id,
  displayId,
  revision: 1,
  action: 'refresh-inventory',
  status: 'completed',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 6 },
  requestedBy: { id: principal, displayName: 'District operator' },
  createdAt: '2026-10-19T12:00:00.000Z',
  startedAt: '2026-10-19T12:01:00.000Z',
  finishedAt: null,
  progress: {
    total: 6,
    succeeded: 2,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 4,
  },
  cancelRequest: null,
  failure: null,
  confirmedBy: { id: principal, displayName: 'District operator' },
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: '2026-10-19T12:01:00.000Z',
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  phase: null,
  exportSummary: null,
  importSummary: null,
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
});

/** Two real followers on the sheet's shared stream: the root preview helper and the tree's. */
function setupFollowers(answer: (read: number) => DeviceOrgUnitTree) {
  let treeReads = 0;
  const jobReads: string[] = [];
  const request = vi.fn(async (path: string): Promise<Response> => {
    if (path === '/api/devices/updates/org-units') {
      treeReads += 1;
      return Response.json(answer(treeReads));
    }
    if (path.startsWith('/api/jobs/')) {
      const displayId = decodeURIComponent(path.slice('/api/jobs/'.length));
      jobReads.push(displayId);
      return Response.json(
        completedJob(displayId, displayId === 'REF-001' ? jobId : nextJobId),
      );
    }
    return Response.json({}, { status: 404 });
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: DOCUMENT,
        useValue: {
          visibilityState: 'visible',
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
      { provide: AuthStore, useValue: { session: signal(null), request } },
    ],
  });
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  const preview = TestBed.inject(DevicePreviewRefresh);
  const treeRefresh = TestBed.inject(DEVICE_ORG_UNIT_TREE_REFRESH);
  const store = TestBed.inject(DeviceOrgUnitTreeStore);
  const sources: FakeSource[] = [];
  const opened: string[] = [];
  const open = (url: string) => {
    opened.push(url);
    const source = new FakeSource();
    sources.push(source);
    return source as unknown as JobEventSource;
  };
  preview.eventSource = open;
  treeRefresh.eventSource = open;
  return {
    store,
    preview,
    treeRefresh,
    request,
    sources,
    opened,
    treeReads: () => treeReads,
    jobReads,
  };
}

async function waitForReplacementTree(
  stream: ReturnType<typeof setupFollowers>,
) {
  await vi.waitFor(() => {
    if (stream.treeReads() < 2 || stream.store.loading())
      throw new Error('The replacement tree read has not settled.');
  });
}

afterEach(() => {
  TestBed.resetTestingModule();
});

it('R1: a preview follow started after the tree follow leaves the tree follow running', async () => {
  const stream = setupFollowers((read) =>
    read === 1 ? granted({ stale: true, refreshJobId: jobId }) : granted(),
  );
  expect(stream.treeRefresh).not.toBe(stream.preview);
  await stream.store.load();
  expect(stream.store.stale()).toBe(true);
  expect(stream.sources).toHaveLength(1);

  // The sheet starts its preview follow. It must not stop the tree follow.
  const previewSettled = vi.fn();
  stream.preview.follow(nextJobId, previewSettled);

  // The tree job settles and its replacement read runs while the preview follow stays active.
  stream.sources[0]!.emit('job-changed', jobChanged(jobId, 'REF-001'));
  await waitForReplacementTree(stream);
  expect(stream.treeReads()).toBe(2);
  expect(stream.store.stale()).toBe(false);
  expect(stream.jobReads).toEqual(['REF-001']);
  expect(previewSettled).not.toHaveBeenCalled();

  // The tree replacement read did not stop the preview follow.
  stream.sources[0]!.emit('job-changed', jobChanged(nextJobId, 'REF-002'));
  await vi.waitFor(() => {
    if (previewSettled.mock.calls.length !== 1)
      throw new Error('The preview follow did not settle.');
  });
  expect(stream.jobReads).toEqual(['REF-001', 'REF-002']);
});

/** Both root tree stores with their own refresh instances (S4-F2). */
function setupBoth(answer: (path: string) => Promise<Response>) {
  const request = vi.fn(answer);
  const deviceRefreshes = new FakeRefreshes();
  const usersRefreshes = new FakeRefreshes();
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session: signal({ identity: { id: principal } }),
          interruptedPrincipalId: signal<string | null>(null),
          request,
        },
      },
      { provide: DEVICE_ORG_UNIT_TREE_REFRESH, useValue: deviceRefreshes },
      {
        provide: USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
        useValue: usersRefreshes,
      },
    ],
  });
  return {
    device: TestBed.inject(DeviceOrgUnitTreeStore),
    users: TestBed.inject(UserAccountOrgUnitTreeStore),
    request,
    deviceRefreshes,
    usersRefreshes,
  };
}

const rootNamed = (name: string, over: Partial<DeviceOrgUnitTree> = {}) =>
  granted({
    orgUnits: [
      {
        orgUnitId: 'ou-root',
        name,
        orgUnitPath: '/',
        parentOrgUnitId: null,
        writable: true,
      },
    ],
    ...over,
  });

it('S4-F2: each store reads its own path', async () => {
  const { device, users, request } = setupBoth(async (path) =>
    Response.json(
      path === '/api/users/account-org-units'
        ? rootNamed('Users root')
        : rootNamed('Devices root'),
    ),
  );
  await device.load();
  await users.load();
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/api/devices/updates/org-units',
    '/api/users/account-org-units',
  ]);
  expect(device.units()?.map((unit) => unit.name)).toEqual(['Devices root']);
  expect(users.units()?.map((unit) => unit.name)).toEqual(['Users root']);
});

it('S4-F2: a load of one store does not stop the follower of the other store', async () => {
  const { device, users, deviceRefreshes, usersRefreshes } = setupBoth(
    async (path) =>
      Response.json(
        path === '/api/users/account-org-units'
          ? rootNamed('Users root', { stale: true, refreshJobId: nextJobId })
          : rootNamed('Devices root', { stale: true, refreshJobId: jobId }),
      ),
  );
  await device.load();
  const deviceStops = deviceRefreshes.stops;
  const usersStops = usersRefreshes.stops;
  await users.load();
  // The users load starts its own follower and leaves the device follower alone.
  expect(deviceRefreshes.stops).toBe(deviceStops);
  expect(usersRefreshes.stops).toBe(usersStops + 1);
  expect(deviceRefreshes.follows.map((entry) => entry.jobId)).toEqual([jobId]);
  expect(usersRefreshes.follows.map((entry) => entry.jobId)).toEqual([
    nextJobId,
  ]);
  // A new device load stops the device follower and leaves the users follower.
  await device.load();
  expect(deviceRefreshes.stops).toBe(deviceStops + 1);
  expect(usersRefreshes.stops).toBe(usersStops + 1);
  expect(deviceRefreshes.follows).toHaveLength(2);
  expect(usersRefreshes.follows).toHaveLength(1);
});

it('R1: a tree follow started after a preview follow leaves the preview follow running', async () => {
  const stream = setupFollowers((read) =>
    read === 1 ? granted({ stale: true, refreshJobId: jobId }) : granted(),
  );
  const previewSettled = vi.fn();
  stream.preview.follow(nextJobId, previewSettled);

  // The delayed stale tree answer starts the tree follow and its load stop.
  await stream.store.load();
  expect(stream.store.stale()).toBe(true);
  expect(stream.sources).toHaveLength(1);

  // Another job's frame changes nothing.
  stream.sources[0]!.emit('job-changed', jobChanged(otherJobId, 'REF-003'));
  await new Promise((resolve) => setTimeout(resolve));
  expect(stream.jobReads).toEqual([]);
  expect(stream.treeReads()).toBe(1);
  expect(previewSettled).not.toHaveBeenCalled();

  // The tree job settles and reloads the tree beside the active preview follow.
  stream.sources[0]!.emit('job-changed', jobChanged(jobId, 'REF-001'));
  await waitForReplacementTree(stream);
  expect(stream.treeReads()).toBe(2);
  expect(stream.store.stale()).toBe(false);
  expect(stream.jobReads).toEqual(['REF-001']);
  expect(previewSettled).not.toHaveBeenCalled();

  // The preview follow still settles after the tree follow and reload.
  stream.sources[0]!.emit('job-changed', jobChanged(nextJobId, 'REF-002'));
  await vi.waitFor(() => {
    if (previewSettled.mock.calls.length !== 1)
      throw new Error('The preview follow did not settle.');
  });
  expect(stream.jobReads).toEqual(['REF-001', 'REF-002']);
});
