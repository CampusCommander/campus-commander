import { signal } from '@angular/core';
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

const sessionFor = (id: string, grants = ['devices:read', 'users:read']) => ({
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
      observedAt: '2026-12-06T12:00:00.000Z',
      deviceCount: 4812,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-12-06T12:00:00.000Z',
    timeZone: 'America/New_York',
    cutoffs: {
      contact7: '2026-11-29T05:00:00.000Z',
      contact28: '2026-11-08T04:00:00.000Z',
      contact90: '2026-09-07T04:00:00.000Z',
      today: '2026-12-06',
      expirationLater: '2027-12-06',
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

function userAnswer(overrides: Partial<UserFleetStatus> = {}): UserFleetStatus {
  return {
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-12-06T11:08:00.000Z',
      userCount: 6240,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-12-06T12:00:00.000Z',
    users: {
      total: 6240,
      active: 5986,
      suspended: 112,
      archived: 142,
      admins: 48,
      adminsWithoutTwoStep: 9,
    },
    orgUnits: { rows: [], truncated: false },
    ...overrides,
  };
}

function setup(request: ReturnType<typeof vi.fn>) {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          metadata: () => ({ phase: 3 }),
          session: signal(sessionFor('actor')),
        },
      },
    ],
  });
  const store = TestBed.inject(FleetStatusStore);
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  feeds.reopenDelay = 0;
  store.timeZone = () => 'America/New_York';
  return store;
}

class FakeStream {
  readyState = 0;
  closed = false;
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

const deviceSync = (generation: number) => ({
  customerId: 'C0123456',
  generation,
  status: 'ready',
  observedAt: '2026-12-06T12:02:00.000Z',
  deviceCount: 4813,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
});

const userSync = (generation: number) => ({
  customerId: 'C0123456',
  generation,
  status: 'ready',
  observedAt: '2026-12-06T12:02:00.000Z',
  userCount: 6241,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
});

const deviceReads = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([path]) =>
    String(path).startsWith('/api/devices/fleet-status'),
  ).length;

const userReads = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([path]) =>
    String(path).startsWith('/api/users/fleet-status'),
  ).length;

it('routes each full sync to the counts of its own entity', async () => {
  const request = vi.fn(async (path: string) =>
    String(path).startsWith('/api/users/fleet-status')
      ? Response.json(userAnswer())
      : Response.json(answer()),
  );
  const store = setup(request);
  const opened = streams(store);
  await Promise.all([store.init(), store.initUsers()]);
  opened[0].open();
  const devices = deviceReads(request);
  const users = userReads(request);

  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'user',
    sync: userSync(2),
  });
  await vi.waitFor(() => expect(userReads(request)).toBe(users + 1));
  expect(deviceReads(request)).toBe(devices);

  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: deviceSync(2),
  });
  await vi.waitFor(() => expect(deviceReads(request)).toBe(devices + 1));
  expect(userReads(request)).toBe(users + 1);
  store.leave();
});
