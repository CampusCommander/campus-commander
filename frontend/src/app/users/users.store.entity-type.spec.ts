import { signal, type Provider, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type {
  UserAttributeCategories,
  UserRow,
  UserSyncState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { CustomerStore } from '../customer-settings/customer.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { LiveFeeds } from '../jobs/live-feeds';
import { UsersStore } from './users.store';
import type { UserEventSource } from './users.store';

const sync = (
  status: string,
  extra: Partial<UserSyncState> = {},
): UserSyncState => ({
  customerId: 'C0123456',
  generation: 1,
  status: status as UserSyncState['status'],
  observedAt: status === 'ready' ? '2026-12-06T12:00:00.000Z' : null,
  userCount: status === 'ready' ? 450 : 0,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...extra,
});

const deviceSync = (extra: Record<string, unknown> = {}) => ({
  customerId: 'C0123456',
  generation: 2,
  status: 'ready',
  observedAt: '2026-12-06T12:01:00.000Z',
  deviceCount: 4813,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...extra,
});

const userRow = (extra: Partial<UserRow> = {}): UserRow => ({
  userId: '110000000000000000001',
  primaryEmail: 'aaliyah.brooks@example.org',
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
  lastEntitySync: '2026-12-06T12:00:00.000Z',
  stale: false,
  recordVersion: 1,
  ...extra,
});

const categories: UserAttributeCategories = {
  categories: [],
  limits: {
    categories: 0,
    categoryLimit: 100,
    attributes: 0,
    attributeLimit: 100,
  },
  observedAt: '2026-12-06T12:00:00.000Z',
};

const sessionFor = (id: string) => ({
  identity: {
    id,
    permissionVersion: 1,
    grants: [{ action: 'users:read', scope: { kind: 'platform' } }],
  },
  csrfToken: 'session',
});

function setup(
  request: ReturnType<typeof vi.fn>,
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor('actor'),
  ),
) {
  const providers: Provider[] = [
    {
      provide: AuthStore,
      useValue: {
        request,
        metadata: () => ({ phase: 3 }),
        session,
        interrupted: () => false,
      },
    },
    {
      provide: CustomerStore,
      useValue: { refresh: vi.fn().mockResolvedValue(undefined) },
    },
    {
      provide: ConnectionStore,
      useValue: { refresh: vi.fn().mockResolvedValue(undefined) },
    },
  ];
  TestBed.configureTestingModule({ providers });
  const store = TestBed.inject(UsersStore);
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  feeds.reopenDelay = 0;
  store.recountDelay = 0;
  return store;
}

const row = userRow();
const answers: Record<string, unknown> = {
  '/api/users/sync': { sync: sync('ready') },
  '/api/users/attribute-categories': categories,
  '/api/users/org-units': { orgUnits: [] },
  '/api/users/by-ids': { rows: [row] },
  '/api/users/freshness': { freshness: { stale: 0, refreshing: false } },
};

const answer = () =>
  vi.fn((path: string) => Promise.resolve(Response.json(answers[path] ?? {})));

/** A controllable EventSource. */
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

function streams(store: UsersStore): FakeStream[] {
  const opened: FakeStream[] = [];
  (
    store as unknown as {
      eventSource: (url: string) => UserEventSource;
    }
  ).eventSource = () => {
    const stream = new FakeStream();
    opened.push(stream);
    return stream as unknown as UserEventSource;
  };
  return opened;
}

const byIdsReads = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([path]) => path === '/api/users/by-ids');

it('applies the users batch and drops the device batch', async () => {
  const request = answer();
  const store = setup(request);
  const opened = streams(store);
  const node = { group: false, data: row, updateData: vi.fn() };
  store.rowRefresh.attach({
    forEachNode: (callback: (item: typeof node) => void) => callback(node),
    getRowNode: () => node,
  } as never);
  await store.init();
  opened[0].open();

  opened[0].send('entity-batch', {
    type: 'entity-batch',
    entityType: 'device',
    ids: [row.userId],
    removedIds: [],
  });
  await Promise.resolve();
  expect(byIdsReads(request)).toHaveLength(0);
  expect(node.updateData).not.toHaveBeenCalled();

  opened[0].send('entity-batch', {
    type: 'entity-batch',
    entityType: 'user',
    ids: [row.userId],
    removedIds: [],
  });
  await vi.waitFor(() => expect(byIdsReads(request)).toHaveLength(1));
  expect(byIdsReads(request)[0][1]).toEqual({ userIds: [row.userId] });
  await vi.waitFor(() => expect(node.updateData).toHaveBeenCalledWith(row));
  store.leave();
});

it('applies the users full sync and drops the device full sync', async () => {
  const request = answer();
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].open();
  const revision = store.revision();

  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: deviceSync(),
  });
  await Promise.resolve();
  expect(store.sync()?.userCount).toBe(450);
  expect(store.revision()).toBe(revision);

  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'user',
    sync: sync('ready', { generation: 2, userCount: 451 }),
  });
  await vi.waitFor(() => expect(store.sync()?.userCount).toBe(451));
  expect(store.revision()).toBeGreaterThan(revision);
  store.leave();
});
