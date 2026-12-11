import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type {
  DeviceFleetStatus,
  UserFleetStatus,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import type { DeviceEventSource } from '../devices/devices.store';
import { LiveFeeds } from '../jobs/live-feeds';
import { FleetStatusStore } from './fleet-status.store';
import {
  FLEET_STATUS_LOAD_FAILURE,
  USER_FLEET_STATUS_LOAD_FAILURE,
} from './fleet-status.store';

const sessionFor = (id: string, grants = ['devices:read']) => ({
  identity: {
    id,
    permissionVersion: 1,
    grants: grants.map((action) => ({ action, scope: { kind: 'platform' } })),
    assetCoverage: grants.map((action) => ({
      action,
      coverage: 'all' as const,
    })),
    preferences: { theme: 'light', navigationCollapsed: false },
  },
  csrfToken: 'session',
});

function answer(overrides: Partial<DeviceFleetStatus> = {}): DeviceFleetStatus {
  return {
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T12:12:00.000Z',
      deviceCount: 4812,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-11-30T14:15:00.000Z',
    timeZone: 'America/New_York',
    cutoffs: {
      contact7: '2026-11-23T05:00:00.000Z',
      contact28: '2026-11-02T04:00:00.000Z',
      contact90: '2026-09-01T04:00:00.000Z',
      today: '2026-11-30',
      expirationLater: '2027-11-30',
    },
    devices: {
      population: 4812,
      total: 4849,
      active: 4780,
      disabled: 32,
      deprovisioned: 37,
      otherStatus: 0,
    },
    orgUnits: { rows: [], truncated: false },
    contact: {
      days0to7: 3960,
      days8to28: 488,
      days29to90: 241,
      over90: 96,
      never: 27,
      noRecentContact: 364,
    },
    battery: {
      normal: 3702,
      replaceSoon: 418,
      replaceNow: 205,
      noReport: 451,
      unavailable: 36,
    },
    autoUpdate: null,
    ...overrides,
  };
}

function setup(
  request: ReturnType<typeof vi.fn>,
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor('actor'),
  ),
) {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          metadata: () => ({ phase: 3 }),
          session,
          // The access reload of the `access-changed` frame (S1 design 3.4 item 8).
          restore: vi.fn().mockResolvedValue(true),
        },
      },
    ],
  });
  const store = TestBed.inject(FleetStatusStore);
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  feeds.reopenDelay = 0;
  store.timeZone = () => 'America/New_York';
  // A test that inspects the stream replaces this factory with `streams(store)` before init.
  store.eventSource = () => new FakeStream() as unknown as DeviceEventSource;
  return store;
}

class FakeStream {
  readyState = 0;
  closed = false;
  readonly opened: string[] = [];
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();
  addEventListener(name: string, listener: (event: Event) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.fire('open');
  }
  send(name: string, data: unknown): void {
    this.fire(name, JSON.stringify(data));
  }
  fail(readyState: number): void {
    this.readyState = readyState;
    this.fire('error');
  }
  private fire(name: string, data?: string): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener({ data } as unknown as Event);
  }
}

function streams(store: FleetStatusStore): FakeStream[] {
  const opened: FakeStream[] = [];
  store.eventSource = () => {
    const stream = new FakeStream();
    opened.push(stream);
    return stream as unknown as DeviceEventSource;
  };
  return opened;
}

const fullSync = (observedAt: string) => ({
  type: 'full-sync',
  entityType: 'device',
  sync: {
    customerId: 'C0123456',
    generation: 2,
    status: 'ready',
    observedAt,
    deviceCount: 4813,
    failure: null,
    telemetryFailure: null,
    startedAt: null,
    checkedAt: null,
    stale: false,
  },
});

const ready = () => Response.json(answer());

/** The count reads of a request mock. */
const countReads = (request: ReturnType<typeof vi.fn>): number =>
  request.mock.calls.filter(([path]) =>
    String(path).startsWith('/api/devices/fleet-status'),
  ).length;

/** A count answer whose body decodes when the test releases it. */
function heldBody(): {
  response: () => Response;
  decoding: () => boolean;
  release: () => void;
} {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  const response = () => {
    const full = Response.json(answer());
    const parse = full.json.bind(full);
    return {
      status: full.status,
      ok: full.ok,
      json: async () => {
        started = true;
        await gate;
        return parse();
      },
    } as Response;
  };
  return { response, decoding: () => started, release };
}

it('reads the count route with the browser time zone', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const store = setup(request);
  await store.init();
  expect(request).toHaveBeenCalledWith(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
    undefined,
  );
  expect(store.answer()?.devices?.population).toBe(4812);
  expect(store.loaded()).toBe(true);
  expect(store.loading()).toBe(false);
});

it('reads nothing without devices:read', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const store = setup(request, signal(sessionFor('actor', ['users:read'])));
  await store.init();
  expect(request).not.toHaveBeenCalled();
  expect(store.answer()).toBeNull();
});

it('hides the device sections after a 403', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ code: 'forbidden' }, { status: 403 }));
  const store = setup(request);
  await store.init();
  expect(store.denied()).toBe(true);
  expect(store.answer()).toBeNull();
  expect(store.loaded()).toBe(true);
  expect(store.error()).toBe('');
});

it('shows the error state and keeps the counts on a 5xx', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(Response.json({}, { status: 503 }));
  const store = setup(request);
  await store.init();
  expect(store.answer()?.devices?.population).toBe(4812);
  await store.load();
  expect(store.error()).toBe(FLEET_STATUS_LOAD_FAILURE);
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('shows the error state on a network failure', async () => {
  const request = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  const store = setup(request);
  await store.init();
  expect(store.error()).toBe(FLEET_STATUS_LOAD_FAILURE);
  expect(store.offline()).toBe(true);
  expect(store.answer()).toBeNull();
});

it('keeps the counts when the answer fails its schema', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(Response.json({ sync: null }));
  const store = setup(request);
  await store.init();
  await store.load();
  expect(store.error()).toBe(FLEET_STATUS_LOAD_FAILURE);
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('reloads on a full-sync event', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(
      Response.json(answer({ readAt: '2026-11-30T15:00:00.000Z' })),
    );
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  expect(opened).toHaveLength(1);
  opened[0].send('full-sync', fullSync('2026-11-30T14:55:00.000Z'));
  await vi.waitFor(() =>
    expect(store.answer()?.readAt).toBe('2026-11-30T15:00:00.000Z'),
  );
});

it('changes nothing on an entity-batch event', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].send('entity-batch', {
    type: 'entity-batch',
    entityType: 'device',
    ids: ['synthetic-device-1'],
    removedIds: [],
  });
  opened[0].send('job-finished', { type: 'job-finished', failure: null });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(request).toHaveBeenCalledTimes(1);
});

it('reloads on a replaced connection', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].open();
  opened[0].fail(2);
  // The closed stream reopens after the reopen delay and reports a replaced connection.
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

it('refreshes the counts through the built full sync route', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync') {
      return Response.json({
        sync: {
          customerId: 'C0123456',
          generation: 2,
          status: 'running',
          observedAt: '2026-11-30T12:12:00.000Z',
          deviceCount: 4812,
          failure: null,
          telemetryFailure: null,
          startedAt: '2026-11-30T14:20:00.000Z',
          checkedAt: '2026-11-30T14:20:00.000Z',
          stale: false,
        },
      });
    }
    return ready();
  });
  const store = setup(request);
  await store.init();
  await store.refreshAll();
  expect(request).toHaveBeenCalledWith('/api/devices/sync', {});
  expect(store.refreshing()).toBe(true);
  // The counts stay while the sync runs.
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('reads a 409 device-sync-running as running', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync')
      return Response.json({ reason: 'device-sync-running' }, { status: 409 });
    return ready();
  });
  const store = setup(request);
  await store.init();
  await store.refreshAll();
  // The 409 reads the counts again, which answers the running status.
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.error()).toBe('');
});

it('reads again for another person while the page is mounted', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  await store.init();
  expect(request).toHaveBeenCalledTimes(1);
  session.set(sessionFor('second'));
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

it('clears the refresh request after a 409 and sends another POST', async () => {
  let posts = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync') {
      posts += 1;
      return Response.json({ reason: 'device-sync-running' }, { status: 409 });
    }
    return ready();
  });
  const store = setup(request);
  await store.init();
  await store.refreshAll();
  expect(posts).toBe(1);
  expect(store.starting()).toBe(false);
  await store.refreshAll();
  expect(posts).toBe(2);
});

it('clears the refresh request when a count read lands during the POST', async () => {
  let posts = 0;
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync') {
      posts += 1;
      return held;
    }
    return ready();
  });
  const store = setup(request);
  await store.init();
  const refreshing = store.refreshAll();
  await store.load();
  release(Response.json({ sync: answer().sync }));
  await refreshing;
  expect(store.starting()).toBe(false);
  await store.refreshAll();
  expect(posts).toBe(2);
});

it('clears the protected counts when the same person loses Device Read', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  await store.init();
  expect(store.answer()?.devices?.population).toBe(4812);
  session.set(sessionFor('actor', ['users:read']));
  TestBed.tick();
  await vi.waitFor(() => expect(store.answer()).toBeNull());
  expect(store.readable()).toBe(false);
  expect(store.denied()).toBe(true);
  expect(store.loaded()).toBe(false);
});

it('drops a pending answer when the same person loses Device Read', async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi.fn().mockReturnValueOnce(held);
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  const initializing = store.init();
  session.set(sessionFor('actor', ['users:read']));
  TestBed.tick();
  release(ready());
  await initializing;
  await Promise.resolve();
  expect(store.answer()).toBeNull();
  expect(store.denied()).toBe(true);
});

it('hides the sections when Refresh Devices answers 403', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync')
      return Response.json({ code: 'forbidden' }, { status: 403 });
    return ready();
  });
  const store = setup(request);
  await store.init();
  await store.refreshAll();
  expect(store.denied()).toBe(true);
  expect(store.answer()).toBeNull();
  expect(store.loaded()).toBe(true);
});

it('keeps the refusal when a count answer that began before it lands', async () => {
  let release: (response: Response) => void = () => undefined;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync')
      return Response.json({ code: 'forbidden' }, { status: 403 });
    reads += 1;
    return reads === 2 ? held : ready();
  });
  const store = setup(request);
  await store.init();
  const rereading = store.load();
  expect(store.loading()).toBe(true);
  await store.refreshAll();
  expect(store.denied()).toBe(true);
  expect(store.loading()).toBe(false);
  // The answer began before the refusal, so it has no claim on the cleared page.
  release(ready());
  await rereading;
  expect(store.denied()).toBe(true);
  expect(store.answer()).toBeNull();
  expect(store.loaded()).toBe(true);
  expect(store.loading()).toBe(false);
  // A later authorized read recovers the page.
  await store.load();
  expect(store.denied()).toBe(false);
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('keeps the refusal when a count body that began before it decodes', async () => {
  const body = heldBody();
  let reads = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/api/devices/sync')
      return Response.json({ code: 'forbidden' }, { status: 403 });
    reads += 1;
    return reads === 2 ? body.response() : ready();
  });
  const store = setup(request);
  await store.init();
  const rereading = store.load();
  await vi.waitFor(() => expect(body.decoding()).toBe(true));
  await store.refreshAll();
  expect(store.denied()).toBe(true);
  // The HTTP answer is complete; its body decodes after the refusal.
  body.release();
  await rereading;
  expect(store.denied()).toBe(true);
  expect(store.answer()).toBeNull();
  expect(store.loaded()).toBe(true);
  expect(store.error()).toBe('');
});

it('does not subscribe or read after a leave during the first read', async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi.fn().mockReturnValueOnce(held);
  const store = setup(request);
  const opened = streams(store);
  const initializing = store.init();
  store.leave();
  release(ready());
  await initializing;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(opened).toHaveLength(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(store.answer()).toBeNull();
});

it('follows the stream again after Device Read returns', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  const opened = streams(store);
  await store.init();
  expect(opened).toHaveLength(1);
  session.set(sessionFor('actor', ['users:read']));
  TestBed.tick();
  await vi.waitFor(() => expect(store.denied()).toBe(true));
  expect(opened[0].closed).toBe(true);
  session.set(sessionFor('actor'));
  TestBed.tick();
  await vi.waitFor(() => expect(store.denied()).toBe(false));
  // One current subscription, which receives the events of the shared connection again.
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  const reads = countReads(request);
  opened[1].send('full-sync', fullSync('2026-11-30T14:55:00.000Z'));
  await vi.waitFor(() => expect(countReads(request)).toBe(reads + 1));
  // A second handler would send the same event twice.
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(countReads(request)).toBe(reads + 1);
});

it('reloads on a replaced connection after access returns', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  const opened = streams(store);
  await store.init();
  session.set(sessionFor('actor', ['users:read']));
  TestBed.tick();
  await vi.waitFor(() => expect(store.denied()).toBe(true));
  session.set(sessionFor('actor'));
  TestBed.tick();
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();
  opened[1].fail(2);
  await vi.waitFor(() => expect(opened).toHaveLength(3));
  const reads = countReads(request);
  opened[2].open();
  await vi.waitFor(() => expect(countReads(request)).toBe(reads + 1));
});

it('does not subscribe when the page leaves during a recovery read', async () => {
  let release: (response: Response) => void = () => undefined;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(ready())
    .mockReturnValueOnce(held);
  const session = signal(sessionFor('actor'));
  const store = setup(request, session);
  const opened = streams(store);
  await store.init();
  session.set(sessionFor('actor', ['users:read']));
  TestBed.tick();
  await vi.waitFor(() => expect(store.denied()).toBe(true));
  session.set(sessionFor('actor'));
  TestBed.tick();
  await vi.waitFor(() => expect(countReads(request)).toBe(2));
  store.leave();
  release(ready());
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(opened).toHaveLength(1);
  expect(store.answer()).toBeNull();
});

/** The user answer of the stored design: 6,240 users and 112 suspended of them. */
function userAnswer(overrides: Partial<UserFleetStatus> = {}): UserFleetStatus {
  return {
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T11:08:00.000Z',
      userCount: 6240,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-11-30T14:15:00.000Z',
    users: {
      total: 6240,
      active: 5986,
      suspended: 112,
      archived: 142,
      admins: 48,
      adminsWithoutTwoStep: 9,
    },
    orgUnits: {
      rows: [
        {
          path: '/',
          ownUsers: 0,
          totalUsers: 6240,
        },
        {
          path: '/Staff',
          ownUsers: 850,
          totalUsers: 850,
        },
        {
          path: '/Students',
          ownUsers: 0,
          totalUsers: 5390,
        },
        {
          path: '/Students/High School',
          ownUsers: 2980,
          totalUsers: 2980,
        },
        {
          path: '/Students/Middle School',
          ownUsers: 2410,
          totalUsers: 2410,
        },
      ],
      truncated: false,
    },
    ...overrides,
  };
}

/** The two count reads of a person who holds both read permissions. */
function both(request: ReturnType<typeof vi.fn>): void {
  request.mockImplementation(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json(userAnswer())
      : Response.json(answer()),
  );
}

const bothReads = signal(sessionFor('actor', ['devices:read', 'users:read']));

const userReadsOf = (request: ReturnType<typeof vi.fn>): number =>
  request.mock.calls.filter(([path]) =>
    String(path).startsWith('/api/users/fleet-status'),
  ).length;

const userFullSync = (observedAt: string) => ({
  type: 'full-sync',
  entityType: 'user',
  sync: {
    customerId: 'C0123456',
    generation: 2,
    status: 'ready',
    observedAt,
    userCount: 6240,
    failure: null,
    startedAt: null,
    checkedAt: null,
    stale: false,
  },
});

it('reads both count routes in parallel', async () => {
  let inFlight = 0;
  let peak = 0;
  const request = vi.fn(async (path: string) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return String(path).startsWith('/api/users/fleet-status')
      ? Response.json(userAnswer())
      : Response.json(answer());
  });
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await Promise.all([store.init(), store.initUsers()]);
  expect(peak).toBe(2);
  expect(countReads(request)).toBe(1);
  expect(userReadsOf(request)).toBe(1);
  expect(store.answer()?.devices?.population).toBe(4812);
  expect(store.userAnswer()?.users?.total).toBe(6240);
});

it('reads no user counts without users:read', async () => {
  const request = vi.fn().mockResolvedValue(ready());
  const store = setup(request);
  await store.init();
  await store.initUsers();
  expect(userReadsOf(request)).toBe(0);
  expect(store.userReadable()).toBe(false);
  expect(store.userAnswer()).toBeNull();
});

it('reads no device counts without devices:read', async () => {
  const request = vi.fn().mockResolvedValue(Response.json(userAnswer()));
  const store = setup(request, signal(sessionFor('actor', ['users:read'])));
  await store.init();
  await store.initUsers();
  expect(countReads(request)).toBe(0);
  expect(userReadsOf(request)).toBe(1);
  expect(store.userAnswer()?.users?.suspended).toBe(112);
});

it('hides the user sections after a 403 and keeps the device sections', async () => {
  const request = vi.fn(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json({ code: 'forbidden' }, { status: 403 })
      : Response.json(answer()),
  );
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await Promise.all([store.init(), store.initUsers()]);
  expect(store.userDenied()).toBe(true);
  expect(store.userLoaded()).toBe(true);
  expect(store.userAnswer()).toBeNull();
  expect(store.userError()).toBe('');
  // The device half is untouched.
  expect(store.denied()).toBe(false);
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('hides the device sections after a 403 and keeps the user sections', async () => {
  const request = vi.fn(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json(userAnswer())
      : Response.json({ code: 'forbidden' }, { status: 403 }),
  );
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await Promise.all([store.init(), store.initUsers()]);
  expect(store.denied()).toBe(true);
  expect(store.answer()).toBeNull();
  expect(store.userDenied()).toBe(false);
  expect(store.userAnswer()?.users?.total).toBe(6240);
});

it('shows the user route failure and keeps the device counts', async () => {
  const request = vi.fn(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json({}, { status: 503 })
      : Response.json(answer()),
  );
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await Promise.all([store.init(), store.initUsers()]);
  expect(store.userError()).toBe(USER_FLEET_STATUS_LOAD_FAILURE);
  expect(store.userAnswer()).toBeNull();
  expect(store.error()).toBe('');
  expect(store.answer()?.devices?.population).toBe(4812);
});

it('keeps the last user counts when a user read fails', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(answer()))
    .mockResolvedValueOnce(Response.json(userAnswer()))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await Promise.all([store.init(), store.initUsers()]);
  await store.loadUsers();
  expect(store.userError()).toBe(USER_FLEET_STATUS_LOAD_FAILURE);
  expect(store.userOffline()).toBe(true);
  expect(store.userAnswer()?.users?.total).toBe(6240);
});

it('keeps the user counts when a user body fails its schema', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(userAnswer()))
    .mockResolvedValueOnce(Response.json({ sync: null }));
  const store = setup(request, signal(sessionFor('actor', ['users:read'])));
  await store.initUsers();
  await store.loadUsers();
  expect(store.userError()).toBe(USER_FLEET_STATUS_LOAD_FAILURE);
  expect(store.userAnswer()?.users?.total).toBe(6240);
});

it('reloads only the user counts on a user full sync event', async () => {
  const request = vi.fn();
  both(request);
  const store = setup(request, bothReads);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  expect(opened).toHaveLength(1);
  const devices = countReads(request);
  const users = userReadsOf(request);
  opened[0].send('full-sync', userFullSync('2026-11-30T14:40:00.000Z'));
  await vi.waitFor(() => expect(userReadsOf(request)).toBe(users + 1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(countReads(request)).toBe(devices);
});

it('reloads only the device counts on a full-sync event', async () => {
  const request = vi.fn();
  both(request);
  const store = setup(request, bothReads);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  expect(opened).toHaveLength(1);
  const devices = countReads(request);
  const users = userReadsOf(request);
  opened[0].send('full-sync', fullSync('2026-11-30T14:55:00.000Z'));
  await vi.waitFor(() => expect(countReads(request)).toBe(devices + 1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(userReadsOf(request)).toBe(users);
});

it('changes no count on an entity-batch event of either entity', async () => {
  const request = vi.fn();
  both(request);
  const store = setup(request, bothReads);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  opened[0].send('entity-batch', {
    type: 'entity-batch',
    entityType: 'user',
    ids: ['synthetic-user-1'],
    removedIds: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(countReads(request)).toBe(1);
  expect(userReadsOf(request)).toBe(1);
});

it('reloads both counts on a replaced connection', async () => {
  const request = vi.fn();
  both(request);
  const store = setup(request, bothReads);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  opened[0].open();
  opened[0].fail(2);
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();
  await vi.waitFor(() => expect(userReadsOf(request)).toBe(2));
  expect(countReads(request)).toBe(2);
});

it('reloads both counts on an access-changed restart (G3)', async () => {
  const devices = answer();
  const users = userAnswer();
  const request = vi.fn(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json(users)
      : Response.json(devices),
  );
  const store = setup(request, bothReads);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  opened[0].open();
  expect(countReads(request)).toBe(1);
  expect(userReadsOf(request)).toBe(1);

  // The answers of the new access hold the added OrgUnit.
  if (devices.devices) {
    devices.devices.population = 512;
    devices.devices.total = 512;
  }
  if (users.users) users.users.total = 512;
  opened[0].send('access-changed', { type: 'access-changed' });
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();
  await vi.waitFor(() => expect(countReads(request)).toBe(2));
  await vi.waitFor(() => expect(userReadsOf(request)).toBe(2));
  // The count line follows the answer of the new access.
  await vi.waitFor(() => expect(store.answer()?.devices?.total).toBe(512));
  await vi.waitFor(() => expect(store.userAnswer()?.users?.total).toBe(512));
  store.leave();
});

it('refreshes the user counts through the built user sync route', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/users/sync')
      return Response.json({
        sync: {
          customerId: 'C0123456',
          generation: 2,
          status: 'running',
          observedAt: '2026-11-30T11:08:00.000Z',
          userCount: 6240,
          failure: null,
          startedAt: '2026-11-30T14:20:00.000Z',
          checkedAt: '2026-11-30T14:20:00.000Z',
          stale: false,
        },
      });
    return Response.json(userAnswer());
  });
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await store.initUsers();
  await store.refreshUsers();
  expect(request).toHaveBeenCalledWith('/api/users/sync', {});
  expect(store.userRefreshing()).toBe(true);
  // The user counts stay while the sync runs.
  expect(store.userAnswer()?.users?.total).toBe(6240);
});

it('reads a 409 user-sync-running as running', async () => {
  let userReads = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/api/users/sync')
      return Response.json({ reason: 'user-sync-running' }, { status: 409 });
    userReads += 1;
    return Response.json(
      userAnswer({
        sync:
          userReads === 1
            ? userAnswer().sync
            : {
                customerId: 'C0123456',
                generation: 2,
                status: 'running',
                observedAt: '2026-11-30T11:08:00.000Z',
                userCount: 6240,
                failure: null,
                startedAt: '2026-11-30T14:20:00.000Z',
                checkedAt: '2026-11-30T14:20:00.000Z',
                stale: false,
              },
      }),
    );
  });
  const store = setup(
    request,
    signal(sessionFor('actor', ['devices:read', 'users:read'])),
  );
  await store.initUsers();
  await store.refreshUsers();
  expect(store.userError()).toBe('');
  // The reread answers the running sync that the POST reported.
  expect(store.userRefreshing()).toBe(true);
  expect(store.userRefreshPending()).toBe(true);
  expect(userReadsOf(request)).toBe(2);
});

it('hides the user sections when Refresh Users answers 403', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/users/sync')
      return Response.json({ code: 'forbidden' }, { status: 403 });
    return Response.json(userAnswer());
  });
  const store = setup(request, signal(sessionFor('actor', ['users:read'])));
  await store.initUsers();
  await store.refreshUsers();
  expect(store.userDenied()).toBe(true);
  expect(store.userAnswer()).toBeNull();
  expect(store.userLoaded()).toBe(true);
});

it('keeps the device sections when the user half loses User Read', async () => {
  const request = vi.fn();
  both(request);
  const session = signal(sessionFor('actor', ['devices:read', 'users:read']));
  const store = setup(request, session);
  await Promise.all([store.init(), store.initUsers()]);
  expect(store.userAnswer()?.users?.total).toBe(6240);
  session.set(sessionFor('actor', ['devices:read']));
  TestBed.tick();
  await vi.waitFor(() => expect(store.userAnswer()).toBeNull());
  expect(store.userDenied()).toBe(true);
  expect(store.answer()?.devices?.population).toBe(4812);
});
