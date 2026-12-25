import { DOCUMENT } from '@angular/common';
import { signal, type Provider, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { CustomerStore } from '../customer-settings/customer.store';
import { ConnectionStore } from '../google-connection/connection.store';
import type { DevicePredicate, DeviceRow } from '@campus/application-contracts';
import { deviceSyncStateSchema } from '@campus/application-contracts';
import { deviceDescriptor } from './device-descriptor';
import { DevicesStore } from './devices.store';
import type { DeviceEventSource } from './devices.store';
import { LiveFeeds } from '../jobs/live-feeds';

const state = (status: string, extra: Record<string, unknown> = {}) => ({
  customerId: 'C0123456',
  generation: 1,
  status,
  observedAt: status === 'ready' ? '2026-10-05T12:00:00.000Z' : null,
  deviceCount: status === 'ready' ? 450 : 0,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...extra,
});
const page = {
  rows: [],
  matching: 96,
  total: 450,
  observedAt: '2026-10-05T12:00:00.000Z',
  refreshJobId: null,
};

const sessionFor = (id: string) => ({
  identity: {
    id,
    permissionVersion: 1,
    grants: [{ action: 'devices:read', scope: { kind: 'platform' } }],
    assetCoverage: [{ action: 'devices:read', coverage: 'all' as const }],
  },
  csrfToken: 'session',
});

function setup(
  request: ReturnType<typeof vi.fn>,
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor('actor'),
  ),
  doc?: unknown,
) {
  const providers: Provider[] = [
    {
      provide: AuthStore,
      useValue: {
        request,
        metadata: () => ({ phase: 3 }),
        session,
        interrupted: () => false,
        // The access reload of the `access-changed` frame (S1 design 3.4 item 8).
        restore: vi.fn().mockResolvedValue(true),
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
  if (doc) providers.push({ provide: DOCUMENT, useValue: doc });
  TestBed.configureTestingModule({ providers });
  const store = TestBed.inject(DevicesStore);
  // The tab's shared connection. A test that needs a delay sets it on the service.
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  feeds.reopenDelay = 0;
  return store;
}

it('queries rows with the active filters and sort and keeps the counts', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ page }));
  const store = setup(request);
  store.setView({
    predicates: [{ field: 'assetTag', operator: 'startsWith', value: 'HS-04' }],
    sort: { field: 'assetTag', direction: 'desc' },
    selection: null,
  });
  await store.rows(100, 100);
  expect(request).toHaveBeenCalledWith('/api/devices/query', {
    predicates: [{ field: 'assetTag', operator: 'startsWith', value: 'HS-04' }],
    sort: { field: 'assetTag', direction: 'desc' },
    offset: 100,
    limit: 100,
    selection: null,
  });
  expect(store.page()).toEqual({
    matching: 96,
    total: 450,
    observedAt: page.observedAt,
  });
  expect(store.readable()).toBe(true);
});

it('keeps the last counts and reports offline when the network fails', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ page }))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(Response.json({ sync: state('ready') }));
  const store = setup(request);
  await store.rows(0, 100);
  expect(await store.rows(100, 100)).toBeNull();
  expect(store.offline()).toBe(true);
  expect(store.page()?.matching).toBe(96);
  const before = store.revision();
  await store.reconnect();
  expect(store.offline()).toBe(false);
  expect(store.revision()).toBe(before + 1);
});

it('changing filters forgets the row position and leaves reloads to the grid', () => {
  const store = setup(vi.fn());
  store.position.set({ index: 4, deviceId: 'd4' });
  const before = store.revision();
  store.setPredicates([{ field: 'notes', operator: 'isEmpty' }]);
  expect(store.revision()).toBe(before);
  expect(store.position()).toBeNull();
  store.position.set({ index: 4, deviceId: 'd4' });
  store.setPredicates([{ field: 'notes', operator: 'isEmpty' }]);
  expect(store.position()).toEqual({ index: 4, deviceId: 'd4' });
});

it('a different grid query forgets the opened row and the same query keeps it', () => {
  const store = setup(vi.fn());
  const view = {
    predicates: [],
    sort: { field: 'serialNumber' as const, direction: 'asc' as const },
    selection: null,
  };
  store.position.set({ index: 4, deviceId: 'd4' });
  store.setView({ ...view });
  expect(store.position()).not.toBeNull();
  store.setView({
    ...view,
    selection: { gridId: 'devices', tabId: store.selectionTab },
  });
  expect(store.position()).toBeNull();
});

it('sends selection requests through the signed-in connection', async () => {
  const request = vi.fn().mockResolvedValue(
    Response.json({
      selection: {
        terms: [],
        added: 0,
        excluded: 0,
        selectedCount: 0,
        expiredAt: null,
      },
    }),
  );
  const store = setup(request);
  await store.selection.getSpec({
    gridId: 'devices',
    tabId: store.selectionTab,
  });
  expect(request).toHaveBeenCalledWith('/api/devices/selection', {
    gridId: 'devices',
    tabId: store.selectionTab,
  });
});

it('ignores counts from a query whose filters changed meanwhile', async () => {
  let finish: (response: Response) => void = () => undefined;
  const request = vi.fn().mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const store = setup(request);
  const pending = store.rows(0, 100);
  store.setView({
    predicates: [{ field: 'notes', operator: 'isEmpty' }],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
  });
  finish(Response.json({ page }));
  await pending;
  expect(store.page()).toBeNull();
});

it('clears browsing state when a different person signs in', () => {
  const session = signal(sessionFor('actor'));
  const store = setup(vi.fn(), session);
  TestBed.tick();
  store.setPredicates([{ field: 'notes', operator: 'isEmpty' }]);
  store.position.set({ index: 2, deviceId: 'd2' });
  store.gridState.set({ pagination: { page: 3, pageSize: 100 } });
  store.selectedView.set(true);
  session.set(sessionFor('someone-else'));
  TestBed.tick();
  expect(store.predicates()).toEqual([]);
  expect(store.position()).toBeNull();
  expect(store.gridState()).toBeNull();
  expect(store.selectedView()).toBe(false);
  expect(store.view().predicates).toEqual([]);
});

it('starts the next person with a first stream and nothing to recover', async () => {
  const session = signal(sessionFor('actor'));
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () => Response.json({ rows: [rowFor('d1', false)] }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request, session);
  const opened = streams(store);
  const { api } = grid([rowFor('d1', false)]);
  store.gridRows.attach(api);
  TestBed.tick();
  await store.init();
  opened[0].open();

  session.set(sessionFor('someone-else'));
  TestBed.tick();
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  const before = store.revision();
  const reads = statusReads(request);
  opened[1].open();

  // The next person's first open recovers no row of the person before.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(statusReads(request)).toBe(reads);
  expect(request).not.toHaveBeenCalledWith(
    '/api/devices/by-ids',
    expect.anything(),
  );
  expect(store.revision()).toBe(before);
});

describe('a new person over a followed device stream', () => {
  function ready() {
    return routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/by-ids': () =>
        Response.json({ rows: [rowFor('d1', false)] }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
  }

  it('reads the new person status on the replaced connection', async () => {
    const session = signal(sessionFor('actor'));
    const request = ready();
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    await store.init();
    opened[0].open();
    expect(statusReads(request)).toBe(1);

    session.set(sessionFor('someone-else'));
    TestBed.tick();
    // The replacement connection carries the new session cookie.
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The new person's status decides whether this store follows the device events.
    await vi.waitFor(() => expect(store.syncLoaded()).toBe(true));
    expect(store.sync()?.status).toBe('ready');
    expect(statusReads(request)).toBe(2);

    // The new person's first open recovers nothing and reads nothing more.
    opened[1].open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statusReads(request)).toBe(2);
  });

  it('reads the new person status when the previous read is still in flight', async () => {
    let held = false;
    let release: () => void = () => undefined;
    const request = vi.fn(async (path: string) => {
      if (path !== '/api/devices/sync') throw new TypeError('Failed to fetch');
      if (held) await new Promise<void>((resolve) => (release = resolve));
      return Response.json({ sync: state('ready') });
    });
    const session = signal(sessionFor('actor'));
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    await store.init();
    opened[0].open();

    held = true;
    const reading = store.init();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    // The answer of the read that the reset interrupted belongs to the person before.
    held = false;
    release();
    await reading;
    await vi.waitFor(() => expect(statusReads(request)).toBe(3));
    await vi.waitFor(() => expect(store.syncLoaded()).toBe(true));
    expect(store.sync()?.status).toBe('ready');
  });

  it('reconciles a first open that arrives while the admission read runs', async () => {
    let held = false;
    let release: () => void = () => undefined;
    let current: object = state('ready');
    const request = vi.fn(async (path: string) => {
      if (path === '/api/devices/sync') {
        const answer = current;
        if (held) await new Promise<void>((resolve) => (release = resolve));
        return Response.json({ sync: answer });
      }
      if (path === '/api/devices/freshness')
        return Response.json({ freshness: { stale: 0, refreshing: false } });
      throw new TypeError('Failed to fetch');
    });
    const session = signal(sessionFor('actor'));
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    await store.init();
    opened[0].open();

    // The new person's admission read answers `running`. The sync ends before the open.
    held = true;
    current = running(null);
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    const before = store.revision();
    opened[1].open();
    current = state('ready', { observedAt: LATER });
    held = false;
    release();
    // The first open uses the admission read that is still in flight, then reconciles.
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    expect(store.sync()?.status).toBe('ready');
  });

  it.each([
    ['a denied status read', 'denied'],
    ['a customer without a sync', 'missing'],
  ] as const)(
    'restores the device subscription after %s stopped it',
    async (_case, stop) => {
      let status: 'denied' | 'missing' | object = stop;
      const request = routes({
        '/api/devices/sync': () =>
          status === 'denied'
            ? Response.json({ code: 'forbidden' }, { status: 403 })
            : Response.json({ sync: status === 'missing' ? null : status }),
        '/api/devices/by-ids': () =>
          Response.json({ rows: [rowFor('d1', false)] }),
        '/api/devices/freshness': () =>
          Response.json({ freshness: { stale: 0, refreshing: false } }),
      });
      const session = signal(sessionFor('actor'));
      const store = setup(request, session);
      const opened = streams(store);
      TestBed.tick();
      await store.init();
      // The status stopped this store before it subscribed.
      expect(opened).toHaveLength(0);
      expect(store.sync()).toBeNull();

      const { api } = grid([rowFor('d1', false)]);
      store.gridRows.attach(api);
      status = state('ready');
      session.set(sessionFor('someone-else'));
      TestBed.tick();
      // The new person's read restores the subscription and loads the status.
      await vi.waitFor(() => expect(opened).toHaveLength(1));
      await vi.waitFor(() => expect(store.syncLoaded()).toBe(true));
      expect(store.sync()?.status).toBe('ready');
      expect(statusReads(request)).toBe(2);

      // The store follows the device events again on the restored subscription.
      opened[0].open();
      opened[0].send('entity-batch', batchEvent(['d1']));
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
          deviceIds: ['d1'],
        }),
      );
    },
  );
});

/**
 * An admission read that is still in flight when a newer open reads the status itself. The newer
 * open's decision owns the store from then on, so the older answer changes nothing.
 */
describe('an admission answer that a newer open replaced', () => {
  /**
   * Opens Devices for one person, changes the person while the admission read is held, and lets a
   * replacement open read the status. Status reads after the first two answer from `answer`.
   */
  async function delayedAdmission(answer: (read: number) => Response) {
    let reads = 0;
    let release: () => void = () => undefined;
    const request = vi.fn(async (path: string) => {
      if (path === '/api/devices/freshness')
        return Response.json({ freshness: { stale: 0, refreshing: false } });
      if (path !== '/api/devices/sync') throw new TypeError('Failed to fetch');
      reads += 1;
      // The second read is the new person's admission. It answers only when the test says so.
      if (reads === 2) {
        await new Promise<void>((resolve) => (release = resolve));
        return Response.json({ sync: running(null) });
      }
      return answer(reads);
    });
    const session = signal(sessionFor('actor'));
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    await store.init();
    opened[0].open();

    session.set(sessionFor('someone-else'));
    TestBed.tick();
    // The reset source closes before its first open, so the replacement open reads the status.
    opened[1].fail(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(3);
    return {
      request,
      store,
      opened,
      reads: () => reads,
      release: () => release(),
    };
  }

  it('keeps the current retry and recovers without the older answer', async () => {
    vi.useFakeTimers();
    try {
      let status = 200;
      const admission = await delayedAdmission(() =>
        status === 200
          ? Response.json({ sync: state('ready') })
          : Response.json({}, { status }),
      );

      // The replacement open fails its own status read and schedules the current retry.
      status = 503;
      admission.opened[2].open();
      await vi.advanceTimersByTimeAsync(0);
      expect(admission.reads()).toBe(3);
      expect(admission.store.error()).toBe(
        'Device inventory status is unavailable.',
      );

      // A device frame waits for the current open's status read.
      const before = admission.store.revision();
      admission.opened[2].send('full-sync', {
        type: 'full-sync',
        entityType: 'device',
        sync: state('ready', { observedAt: LATER }),
      });
      expect(admission.store.revision()).toBe(before);

      // The older admission answers after the newer open owns the decision. It changes nothing.
      admission.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(admission.reads()).toBe(3);
      expect(admission.store.sync()).toBeNull();
      expect(admission.store.error()).toBe(
        'Device inventory status is unavailable.',
      );

      // The current open still retries, then follows its held frame.
      status = 200;
      await vi.advanceTimersByTimeAsync(5000);
      expect(admission.reads()).toBe(5);
      expect(admission.store.sync()?.status).toBe('ready');
      expect(admission.store.sync()?.observedAt).toBe(LATER);
      expect(admission.store.error()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'a denied status read',
      () => Response.json({ code: 'forbidden' }, { status: 403 }),
      false,
      'Device inventory status is unavailable.',
    ],
    [
      'a customer without a sync',
      () => Response.json({ sync: null }),
      true,
      '',
    ],
  ] as const)(
    'does not restore the subscription that %s stopped',
    async (_case, answer, loaded, error) => {
      vi.useFakeTimers();
      try {
        let stopped = false;
        const admission = await delayedAdmission(() =>
          stopped ? answer() : Response.json({ sync: state('ready') }),
        );

        // The replacement open reads a stop of this store alone.
        stopped = true;
        admission.opened[2].open();
        await vi.advanceTimersByTimeAsync(0);
        expect(admission.opened[2].closed).toBe(true);

        // The older successful admission answers after the newer stop. It must not follow again.
        admission.release();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(admission.opened).toHaveLength(3);
        expect(admission.reads()).toBe(3);
        expect(admission.store.sync()).toBeNull();
        expect(admission.store.syncLoaded()).toBe(loaded);
        expect(admission.store.error()).toBe(error);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

/**
 * The admission of the person before is still in flight when the next person's open reads a stop.
 * The older answer belongs to a replaced person, so its cleanup starts no admission and follows
 * no device events.
 */
describe('an admission of the person before a stop', () => {
  /**
   * Opens Devices for one person and holds the admission read. The next person's reset source
   * closes before its first open, and the replacement open reads `stop`. Later reads answer ready.
   */
  async function delayedPersonAndStop(stop: () => Response) {
    let reads = 0;
    let release: () => void = () => undefined;
    let stopped = false;
    const request = vi.fn(async (path: string) => {
      if (path === '/api/devices/freshness')
        return Response.json({ freshness: { stale: 0, refreshing: false } });
      if (path !== '/api/devices/sync') throw new TypeError('Failed to fetch');
      reads += 1;
      // The first read is the person before. It answers only when the test says so.
      if (reads === 1) {
        await new Promise<void>((resolve) => (release = resolve));
        return Response.json({ sync: state('ready') });
      }
      return stopped ? stop() : Response.json({ sync: state('ready') });
    });
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    const store = setup(request, session);
    const feeds = TestBed.inject(LiveFeeds);
    // The production reopen delay. The replacement open follows the failed reset source.
    feeds.reopenDelay = 5000;
    const opened = streams(store);
    TestBed.tick();
    const first = store.init();

    session.set(sessionFor('someone-else'));
    TestBed.tick();
    // The reset source closes before its first open. Its replacement reads the status.
    opened[0].fail(2);
    await vi.advanceTimersByTimeAsync(5000);
    stopped = true;
    opened[1].open();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened[1].closed).toBe(true);
    expect(reads).toBe(2);
    expect(store.sync()).toBeNull();

    return {
      store,
      opened,
      first,
      session,
      reads: () => reads,
      // The stop answered. The person before's answer arrives after status reads succeed again.
      recover: () => {
        stopped = false;
      },
      release: () => release(),
    };
  }

  it.each([
    [
      'a denied status read',
      () => Response.json({ code: 'forbidden' }, { status: 403 }),
      false,
      'Device inventory status is unavailable.',
    ],
    [
      'a customer without a sync',
      () => Response.json({ sync: null }),
      true,
      '',
    ],
  ] as const)(
    'starts no admission when the person before answers after %s',
    async (_case, stop, loaded, error) => {
      vi.useFakeTimers();
      try {
        const admission = await delayedPersonAndStop(stop);

        admission.recover();
        admission.release();
        await admission.first;
        await vi.advanceTimersByTimeAsync(60_000);

        // The older answer starts no admission and restores no subscription.
        expect(admission.reads()).toBe(2);
        expect(admission.opened).toHaveLength(2);
        expect(admission.store.sync()).toBeNull();
        expect(admission.store.syncLoaded()).toBe(loaded);
        expect(admission.store.error()).toBe(error);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('reads the newest person when another person took the admission meanwhile', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      let releaseFirst: () => void = () => undefined;
      let releaseSecond: () => void = () => undefined;
      const request = vi.fn(async (path: string) => {
        if (path === '/api/devices/freshness')
          return Response.json({ freshness: { stale: 0, refreshing: false } });
        if (path !== '/api/devices/sync')
          throw new TypeError('Failed to fetch');
        const read = ++reads;
        if (read === 1)
          await new Promise<void>((resolve) => (releaseFirst = resolve));
        if (read === 2)
          await new Promise<void>((resolve) => (releaseSecond = resolve));
        return Response.json({ sync: state('ready') });
      });
      const session = signal(sessionFor('actor'));
      const store = setup(request, session);
      const feeds = TestBed.inject(LiveFeeds);
      feeds.reopenDelay = 5000;
      const opened = streams(store);
      TestBed.tick();
      const first = store.init();

      // The second person's open reads the status while the first admission still waits.
      session.set(sessionFor('second'));
      TestBed.tick();
      opened[0].fail(2);
      await vi.advanceTimersByTimeAsync(5000);
      opened[1].open();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(2);

      // A third person arrives while both earlier reads wait. The newest person needs a read.
      session.set(sessionFor('third'));
      TestBed.tick();
      releaseFirst();
      await first;
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(3);
      expect(store.sync()?.status).toBe('ready');
      expect(store.syncLoaded()).toBe(true);

      // The second person's answer belongs to the person before. It changes nothing.
      releaseSecond();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(3);
      expect(store.sync()?.status).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  type Recovery = 'init' | 'remount' | 'resume' | 'reconnect';

  /** Requests the recovery of the stopped store while the person before's answer waits. */
  async function requestRecovery(
    kind: Recovery,
    person: Awaited<ReturnType<typeof delayedPersonAndStop>>,
  ): Promise<void> {
    if (kind === 'init') {
      void person.store.init();
      return;
    }
    if (kind === 'remount') {
      person.store.leave();
      void person.store.init();
      return;
    }
    if (kind === 'resume') {
      // The session is interrupted, then the same person resumes it.
      person.session.set(null);
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      person.session.set(sessionFor('someone-else'));
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      return;
    }
    // The browser comes back from offline.
    void person.store.reconnect();
    await vi.advanceTimersByTimeAsync(0);
  }

  it.each(
    (['denied', 'missing'] as const).flatMap((stop) =>
      (
        [
          ['an init', 'init'],
          ['a leave and init', 'remount'],
          ['a session resume', 'resume'],
          ['an offline reconnect', 'reconnect'],
        ] as const
      ).map(
        ([label, kind]) =>
          [`${label} after a ${stop} stop`, kind, stop] as const,
      ),
    ),
  )('recovers on %s', async (_case, kind, stopKind) => {
    vi.useFakeTimers();
    try {
      const stop = () =>
        stopKind === 'denied'
          ? Response.json({ code: 'forbidden' }, { status: 403 })
          : Response.json({ sync: null });
      const person = await delayedPersonAndStop(stop);
      const before = person.reads();

      // The explicit request arrives while the person before's answer still waits.
      person.recover();
      await requestRecovery(kind, person);
      // A reconnect reads the status directly. Every other entry waits for the handover.
      expect(person.reads()).toBe(kind === 'reconnect' ? before + 1 : before);

      person.release();
      await person.first;
      await vi.advanceTimersByTimeAsync(0);

      // The handover answered the request: this person's own status read followed.
      expect(person.reads()).toBe(
        kind === 'reconnect' ? before + 2 : before + 1,
      );
      expect(person.store.sync()?.status).toBe('ready');
      expect(person.store.syncLoaded()).toBe(true);
      expect(person.store.error()).toBe('');

      // The restored subscription follows the device events again.
      expect(person.opened).toHaveLength(3);
      person.opened[2].open();
      await vi.advanceTimersByTimeAsync(0);
      const revision = person.store.revision();
      person.opened[2].send('full-sync', {
        type: 'full-sync',
        entityType: 'device',
        sync: state('ready', { observedAt: LATER }),
      });
      expect(person.store.revision()).toBe(revision + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

const groupBody = {
  groups: [{ key: '/School A', devices: 150 }],
  groupCount: 2,
  matching: 450,
  total: 450,
  observedAt: page.observedAt,
};

it('only the outermost grouped query reports counts and the group limit', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ groups: groupBody }))
    .mockResolvedValueOnce(
      Response.json({ page: { ...page, matching: 150, rows: [] } }),
    );
  const store = setup(request);
  const root = {
    predicates: [],
    sort: { field: 'serialNumber' as const, direction: 'asc' as const },
    selection: null,
    group: { by: ['orgUnitPath' as const], keys: [] },
  };
  store.setView(root);
  await store.groups(root);
  expect(request).toHaveBeenCalledWith('/api/devices/groups', {
    ...root,
    offset: 0,
    limit: 1000,
  });
  expect(store.page()?.matching).toBe(450);
  expect(store.groupLimit()).toBe(true);
  store.setView({
    ...root,
    group: { by: ['orgUnitPath'], keys: ['/School A'] },
  });
  await store.rows(0, 1000);
  expect(store.page()?.matching).toBe(450);
});

it('describes the grid to the selection provider', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ selected: { '/School A': true } }));
  const store = setup(request);
  store.setView({
    predicates: [{ field: 'notes', operator: 'isEmpty' }],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
    group: { by: ['orgUnitPath'], keys: [] },
  });
  await store.selection.resolveSelected({
    gridId: 'devices',
    tabId: store.selectionTab,
    rowIds: [],
    groupRoutes: ['/School A'],
  });
  expect(request).toHaveBeenCalledWith('/api/devices/selection/resolve', {
    gridId: 'devices',
    tabId: store.selectionTab,
    rowIds: [],
    groupRoutes: ['/School A'],
    predicates: [{ field: 'notes', operator: 'isEmpty' }],
    by: ['orgUnitPath'],
  });
});

it('does not report the group limit for Next device inside a group', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ page: { ...page, matching: 135 } }));
  const store = setup(request);
  store.view.set({
    predicates: [],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
    group: { by: ['battery'], keys: ['replace-soon'] },
  });
  await store.neighbor(4);
  expect(store.groupLimit()).toBe(false);
});

const JOB = '33333333-3333-4333-8333-333333333333';
const batchEvent = (ids: string[], removedIds: string[] = []) => ({
  type: 'entity-batch',
  entityType: 'device',
  ids,
  removedIds,
});

/** Answers each request by path. A path without a route fails like the network. */
function routes(
  table: Record<string, (body: unknown) => Response | Promise<Response>>,
) {
  return vi.fn(async (path: string, body?: unknown) => {
    const route = table[path];
    if (!route) throw new TypeError('Failed to fetch');
    return route(body);
  });
}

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
  fail(readyState: number): void {
    this.readyState = readyState;
    this.fire('error');
  }
  private fire(name: string, data?: string): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener({ data } as unknown as Event);
  }
}

function streams(store: DevicesStore): FakeStream[] {
  const opened: FakeStream[] = [];
  store.eventSource = () => {
    const stream = new FakeStream();
    opened.push(stream);
    return stream as unknown as DeviceEventSource;
  };
  return opened;
}

const rowFor = (
  deviceId: string,
  stale: boolean,
  overrides: Partial<DeviceRow> = {},
): DeviceRow => ({
  deviceId,
  serialNumber: deviceId.toUpperCase(),
  model: null,
  assetTag: null,
  orgUnitPath: '/',
  lastContact: null,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: { status: 'no-report' },
  lastEntitySync: '2026-10-06T11:00:00.000Z',
  stale,
  ...overrides,
});

/** A document whose visibility a test sets. */
class FakeDocument {
  visibilityState: DocumentVisibilityState = 'visible';
  private readonly listeners = new Set<() => void>();

  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener);
  }

  show(): void {
    this.visibilityState = 'visible';
    for (const listener of this.listeners) listener();
  }

  hide(): void {
    this.visibilityState = 'hidden';
    for (const listener of this.listeners) listener();
  }
}

function grid(rows: DeviceRow[]) {
  const nodes = rows.map((data) => ({
    id: data.deviceId,
    data,
    group: false,
    updateData: vi.fn(),
  }));
  const api = {
    forEachNode: (visit: (node: unknown) => void) => nodes.forEach(visit),
    getRowNode: (id: string) => nodes.find((node) => node.id === id),
  };
  return { nodes, api: api as never };
}

const statusReads = (request: ReturnType<typeof routes>) =>
  request.mock.calls.filter(
    ([path, body]) => path === '/api/devices/sync' && body === undefined,
  ).length;

it('follows Refresh all through the event stream instead of polling', async () => {
  const request = routes({
    '/api/devices/sync': (body) =>
      body === undefined
        ? Response.json({ sync: state('ready') })
        : Response.json({ sync: state('running') }, { status: 201 }),
  });
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].open();
  await store.refreshAll();
  expect(store.sync()?.status).toBe('running');
  const before = store.revision();
  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: state('ready'),
  });
  expect(store.sync()?.status).toBe('ready');
  expect(store.revision()).toBe(before + 1);
  expect(statusReads(request)).toBe(1);
});

it('follows a refresh that is already running', async () => {
  const request = routes({
    '/api/devices/sync': (body) =>
      body === undefined
        ? Response.json({ sync: state('running') })
        : Response.json({ reason: 'device-sync-running' }, { status: 409 }),
  });
  const store = setup(request);
  await store.refreshAll();
  expect(store.sync()?.status).toBe('running');
  expect(store.error()).toBe('');
});

it('opens one stream while Devices is mounted and ignores it after leave', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
  });
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  await store.init();
  expect(opened).toHaveLength(1);
  store.leave();
  expect(opened[0].closed).toBe(true);
  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: state('running'),
  });
  expect(store.sync()?.status).toBe('ready');
});

it('opens no stream without a Google connection', async () => {
  const store = setup(
    routes({ '/api/devices/sync': () => Response.json({ sync: null }) }),
  );
  const opened = streams(store);
  await store.init();
  expect(opened).toHaveLength(0);
});

it('refetches only the held rows that a batch names and updates them in place', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () =>
      Response.json({ rows: [rowFor('d1', false), rowFor('d2', false)] }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  const opened = streams(store);
  const { nodes, api } = grid([
    rowFor('d1', true),
    rowFor('d2', true),
    rowFor('d3', true),
  ]);
  store.gridRows.attach(api);
  await store.init();
  opened[0].send('entity-batch', batchEvent(['d1', 'd9'], ['d2']));
  await vi.waitFor(() =>
    expect(nodes[0].updateData).toHaveBeenCalledWith(rowFor('d1', false)),
  );
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1', 'd2'],
  });
  expect(nodes[2].updateData).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(store.freshness()).toEqual({ stale: 0, refreshing: false }),
  );
});

it('counts stale devices for the counted query when its counts change', async () => {
  const request = routes({
    '/api/devices/query': () => Response.json({ page }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 12, refreshing: true } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  const predicates: DevicePredicate[] = [
    { field: 'assetTag', operator: 'startsWith', value: 'HS-04' },
  ];
  store.setView({
    predicates,
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
  });
  await store.rows(0, 100);
  await vi.waitFor(() =>
    expect(store.freshness()).toEqual({ stale: 12, refreshing: true }),
  );
  expect(request).toHaveBeenCalledWith('/api/devices/freshness', {
    predicates,
    selection: null,
  });
});

it('keeps the cause of a failed refresh job until a new job starts', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/query': () =>
      Response.json({ page: { ...page, refreshJobId: JOB } }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 3, refreshing: false } }),
  });
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].send('job-finished', { type: 'job-finished', failure: 'quota' });
  expect(store.jobFailure()).toBe('quota');
  await store.rows(0, 100);
  expect(store.jobFailure()).toBeNull();
});

it('recounts on a job-finished event with a null failure and keeps the banner cause', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 4, refreshing: false } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  const opened = streams(store);
  await store.init();
  opened[0].send('job-finished', { type: 'job-finished', failure: 'quota' });
  expect(store.jobFailure()).toBe('quota');
  const counted = () =>
    request.mock.calls.filter(([path]) => path === '/api/devices/freshness')
      .length;
  const before = counted();
  opened[0].send('job-finished', { type: 'job-finished', failure: null });
  await vi.waitFor(() => expect(counted()).toBeGreaterThan(before));
  expect(store.jobFailure()).toBe('quota');
});

it('refetches held rows on a successful job-finished event', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () =>
      Response.json({ rows: [rowFor('d1', false), rowFor('d2', false)] }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  const opened = streams(store);
  const { nodes, api } = grid([rowFor('d1', true), rowFor('d2', true)]);
  store.gridRows.attach(api);
  await store.init();
  opened[0].send('job-finished', { type: 'job-finished', failure: null });
  await vi.waitFor(() =>
    expect(nodes[0].updateData).toHaveBeenCalledWith(rowFor('d1', false)),
  );
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1', 'd2'],
  });
});

it('reconciles after a native reconnect: the status read, every held row, and a recount', async () => {
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () =>
      Response.json({
        rows: [rowFor('d1', false), rowFor('d2', false), rowFor('d3', false)],
      }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request);
  const opened = streams(store);
  const { api } = grid([
    rowFor('d1', true),
    rowFor('d2', false),
    rowFor('d3', true),
  ]);
  store.gridRows.attach(api);
  await store.init();
  opened[0].open();
  expect(statusReads(request)).toBe(1);
  // The browser retries by itself while the stream is CONNECTING.
  opened[0].fail(0);
  opened[0].open();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith('/api/devices/freshness', {
      predicates: [],
      selection: null,
    }),
  );
  // The read before the device events and the read of the reconcile.
  expect(statusReads(request)).toBe(3);
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1', 'd2', 'd3'],
  });
  expect(opened).toHaveLength(1);
});

it('refetches a fresh held row after a hidden tab returns', async () => {
  const doc = new FakeDocument();
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () =>
      Response.json({
        rows: [
          rowFor('d1', false, { assetTag: 'after' }),
          rowFor('d2', false, { assetTag: 'other' }),
        ],
      }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request, undefined, doc);
  const opened = streams(store);
  const { nodes, api } = grid([
    rowFor('d1', false, { assetTag: 'before' }),
    rowFor('d2', false, { assetTag: 'other' }),
  ]);
  store.gridRows.attach(api);
  await store.init();
  opened[0].open();
  expect(store.sync()?.status).toBe('ready');

  // The tab loses its connection and its events.
  doc.hide();
  expect(opened[0].closed).toBe(true);

  // The authoritative value changed while the tab was hidden.
  doc.show();
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();

  await vi.waitFor(() =>
    expect(nodes[0].updateData).toHaveBeenCalledWith(
      rowFor('d1', false, { assetTag: 'after' }),
    ),
  );
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1', 'd2'],
  });
});

it('refetches a fresh held row when the tab hides before the first open', async () => {
  const doc = new FakeDocument();
  const request = routes({
    '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    '/api/devices/by-ids': () =>
      Response.json({ rows: [rowFor('d1', false, { assetTag: 'after' })] }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request, undefined, doc);
  const opened = streams(store);
  const { nodes, api } = grid([rowFor('d1', false, { assetTag: 'before' })]);
  store.gridRows.attach(api);
  await store.init();
  // The source exists, but the browser has not opened it yet.
  expect(opened).toHaveLength(1);
  expect(opened[0].readyState).toBe(0);

  // The tab loses its connection before that first open, and its events with it.
  doc.hide();
  expect(opened[0].closed).toBe(true);

  // The authoritative value changed while the tab was hidden.
  doc.show();
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  opened[1].open();

  await vi.waitFor(() =>
    expect(nodes[0].updateData).toHaveBeenCalledWith(
      rowFor('d1', false, { assetTag: 'after' }),
    ),
  );
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1'],
  });
});

it('reopens a closed stream after a status read and stays closed after the session ends', async () => {
  let signedIn = true;
  const request = routes({
    '/api/devices/sync': () =>
      signedIn
        ? Response.json({ sync: state('ready') })
        : Response.json({ code: 'access-changed' }, { status: 401 }),
  });
  const store = setup(request);
  const opened = streams(store);
  await store.init();
  opened[0].open();
  opened[0].fail(2);
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  expect(opened[0].closed).toBe(true);
  opened[0].send('full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: state('running'),
  });
  expect(store.sync()?.status).toBe('ready');
  // The replacement reads the status before it follows the device events.
  opened[1].open();
  await vi.waitFor(() => expect(statusReads(request)).toBe(3));
  signedIn = false;
  opened[1].fail(2);
  await vi.waitFor(() => expect(opened).toHaveLength(3));
  // The denied read stops this store. The tab connection opens for no second store.
  opened[2].open();
  await vi.waitFor(() => expect(statusReads(request)).toBe(4));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(opened).toHaveLength(3);
  expect(opened[2].closed).toBe(true);
});

it('reopens a stream that stays silent past the timeout', async () => {
  vi.useFakeTimers();
  try {
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
    });
    const store = setup(request);
    TestBed.inject(LiveFeeds).timeout = 1000;
    const opened = streams(store);
    await store.init();
    opened[0].open();
    await vi.advanceTimersByTimeAsync(900);
    opened[0].send('ping', {});
    await vi.advanceTimersByTimeAsync(900);
    expect(opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
  } finally {
    vi.useRealTimers();
  }
});

describe('reconcile after the stream closed', () => {
  async function dropped(observedAt: string) {
    let current = state('ready');
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/by-ids': () =>
        Response.json({ rows: [rowFor('d1', false)] }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    const { api } = grid([rowFor('d1', true)]);
    store.gridRows.attach(api);
    await store.init();
    opened[0].open();
    const reads = statusReads(request);
    const before = store.revision();
    current = state('ready', { observedAt });
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    opened[1].open();
    return { request, store, reads, before };
  }

  it('reloads the grid when a full sync ended while the stream was closed', async () => {
    const { request, store, reads, before } = await dropped(
      '2026-10-06T12:00:00.000Z',
    );
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    // One read before the new stream opens and one after it.
    expect(statusReads(request)).toBe(reads + 2);
  });

  it('refetches stale rows and recounts when the status did not change', async () => {
    const { request, store, reads, before } = await dropped(
      '2026-10-05T12:00:00.000Z',
    );
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/devices/freshness', {
        predicates: [],
        selection: null,
      }),
    );
    expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
      deviceIds: ['d1'],
    });
    expect(store.revision()).toBe(before);
    expect(statusReads(request)).toBe(reads + 2);
  });

  it('reloads the grid when a full sync ends between the reopen status read and the open', async () => {
    let current = state('ready');
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    current = state('running');
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: current,
    });
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The full sync ends before the new subscription is active, so its event is lost.
    current = state('ready', { observedAt: '2026-10-06T12:00:00.000Z' });
    const before = store.revision();
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    expect(store.sync()?.status).toBe('ready');
  });
});

describe('reopen after an access change', () => {
  /** The store, its streams, and the row answer that the next query returns. */
  function openStore(doc?: unknown) {
    const counts = { ...page };
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/query': () => Response.json({ page: counts }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request, undefined, doc);
    const opened = streams(store);
    return { request, store, opened, counts };
  }

  it('reloads the grid rows and counts on an access-changed restart (G1, G5)', async () => {
    const { store, opened, counts } = openStore();
    await store.init();
    opened[0].open();
    await store.rows(0, 100);
    expect(store.page()?.matching).toBe(96);
    const before = store.revision();

    // Two frames in a row: one identity reload runs at a time, so one restart follows.
    opened[0].send('access-changed', { type: 'access-changed' });
    opened[0].send('access-changed', { type: 'access-changed' });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));

    // The sync status did not change. The grid still reloads, and the count line follows
    // the answer of the new access.
    expect(store.sync()?.observedAt).toBe(state('ready').observedAt);
    counts.matching = 455;
    counts.total = 455;
    await store.rows(0, 100);
    expect(store.page()).toMatchObject({ matching: 455, total: 455 });
    expect(store.revision()).toBe(before + 1);
  });

  it('reloads no grid on an ordinary reconnect with an unchanged status (G4)', async () => {
    const { request, store, opened } = openStore();
    await store.init();
    opened[0].open();
    await store.rows(0, 100);
    const reads = statusReads(request);
    const before = store.revision();
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    opened[1].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(reads + 2));
    expect(store.revision()).toBe(before);
  });

  it('reloads once when the restarted connection retries natively (G4)', async () => {
    const { request, store, opened } = openStore();
    await store.init();
    opened[0].open();
    await store.rows(0, 100);
    const before = store.revision();

    opened[0].send('access-changed', { type: 'access-changed' });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    const reads = statusReads(request);

    // The browser retries the restarted connection itself: CONNECTING, then open on the
    // same source. The reason ended with its first open, so this one reloads no grid.
    opened[1].fail(0);
    opened[1].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(reads + 2));
    expect(store.revision()).toBe(before + 1);
  });

  it('reloads the grid when the restarted connection fails before it opens (G1)', async () => {
    const { store, opened } = openStore();
    await store.init();
    opened[0].open();
    await store.rows(0, 100);
    const before = store.revision();

    opened[0].send('access-changed', { type: 'access-changed' });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The replacement closes before its first open. The reopen still answers for the restart.
    opened[1].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(3));
    opened[2].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
  });

  it('reloads the grid when the restore completes while the tab is hidden', async () => {
    const doc = new FakeDocument();
    const { store, opened } = openStore(doc);
    const auth = TestBed.inject(AuthStore) as unknown as {
      restore: () => Promise<boolean>;
    };
    let resolveRestore: (value: boolean) => void = () => undefined;
    auth.restore = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRestore = resolve;
        }),
    );
    await store.init();
    opened[0].open();
    await store.rows(0, 100);
    const before = store.revision();

    opened[0].send('access-changed', { type: 'access-changed' });
    // The tab hides while the identity reload is in flight. The reload finishes hidden.
    doc.hide();
    resolveRestore(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(opened).toHaveLength(1);

    // The visible tab restarts with the reason, and the grid reloads once.
    doc.show();
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
  });
});

describe('reopen after a failed status read', () => {
  /** Answers status reads with `statuses` in turn, then with a ready status. */
  function statusSequence(statuses: number[]) {
    return routes({
      '/api/devices/sync': () => {
        const status = statuses.shift() ?? 200;
        return status === 200
          ? Response.json({ sync: state('ready') })
          : Response.json({}, { status });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
  }

  it('retries a failed status read until it succeeds', async () => {
    const request = statusSequence([200, 502, 503]);
    const store = setup(request);
    store.statusRetryDelay = 0;
    const opened = streams(store);
    await store.init();
    opened[0].open();
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The replacement reads the status before it follows the device events.
    opened[1].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(5));
    expect(store.sync()?.status).toBe('ready');
    expect(store.error()).toBe('');
  });

  it.each([401, 403])(
    'stops only this store after a %i status read',
    async (status) => {
      const request = statusSequence([200, status]);
      const store = setup(request);
      const opened = streams(store);
      await store.init();
      opened[0].open();
      opened[0].fail(2);
      await vi.waitFor(() => expect(opened).toHaveLength(2));
      opened[1].open();
      await vi.waitFor(() =>
        expect(store.error()).toBe('Device inventory status is unavailable.'),
      );
      await vi.waitFor(() => expect(opened[1].closed).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(statusReads(request)).toBe(2);
      expect(opened).toHaveLength(2);
    },
  );

  it('backs a failed status read off to the cap and starts over after a success', async () => {
    vi.useFakeTimers();
    try {
      let status = 200;
      const reads: number[] = [];
      const request = routes({
        '/api/devices/sync': () => {
          reads.push(Date.now());
          return status === 200
            ? Response.json({ sync: state('ready') })
            : Response.json({}, { status });
        },
        '/api/devices/freshness': () =>
          Response.json({ freshness: { stale: 0, refreshing: false } }),
      });
      const store = setup(request);
      store.statusRetryDelay = 1000;
      store.statusRetryCap = 4000;
      const opened = streams(store);
      await store.init();
      opened[0].open();
      status = 503;
      opened[0].fail(2);
      await vi.waitFor(() => expect(opened).toHaveLength(2));
      // The replacement open reads the status before it follows the device events.
      opened[1].open();
      await vi.advanceTimersByTimeAsync(0);
      const failed = reads.length;
      await vi.advanceTimersByTimeAsync(11_000);
      // Each failed read doubles the wait until the cap holds it at 4 s.
      expect(
        reads
          .slice(failed)
          .map((time, index) => time - reads[failed - 1 + index]),
      ).toEqual([1000, 2000, 4000, 4000]);

      // A successful read starts the waits over.
      status = 200;
      await vi.advanceTimersByTimeAsync(4000);
      expect(store.sync()?.status).toBe('ready');
      status = 503;
      opened[1].fail(2);
      await vi.waitFor(() => expect(opened).toHaveLength(3));
      opened[2].open();
      await vi.advanceTimersByTimeAsync(0);
      const next = reads.length;
      await vi.advanceTimersByTimeAsync(999);
      expect(reads).toHaveLength(next);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toHaveLength(next + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers when a retry of an older open is pending', async () => {
    vi.useFakeTimers();
    try {
      let status = 200;
      const request = routes({
        '/api/devices/sync': () =>
          status === 200
            ? Response.json({ sync: state('ready') })
            : Response.json({}, { status }),
        '/api/devices/freshness': () =>
          Response.json({ freshness: { stale: 0, refreshing: false } }),
      });
      const store = setup(request);
      store.statusRetryDelay = 1000;
      store.statusRetryCap = 4000;
      const opened = streams(store);
      await store.init();
      opened[0].open();

      // The first open fails its status read and schedules a retry.
      status = 503;
      opened[0].fail(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveLength(2);
      opened[1].open();
      await vi.advanceTimersByTimeAsync(0);
      expect(statusReads(request)).toBe(2);
      // The retry of that open fails again and schedules the next one.
      await vi.advanceTimersByTimeAsync(1000);
      expect(statusReads(request)).toBe(3);

      // A replacement open fails too while the older retry still waits.
      opened[1].fail(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveLength(3);
      opened[2].open();
      await vi.advanceTimersByTimeAsync(0);
      expect(statusReads(request)).toBe(4);
      // The current open owns the retry. The older timer cannot strand it.
      const revision = store.revision();
      opened[2].send('full-sync', {
        type: 'full-sync',
        entityType: 'device',
        sync: state('ready', { observedAt: LATER }),
      });
      await vi.advanceTimersByTimeAsync(3999);
      expect(statusReads(request)).toBe(4);
      expect(store.revision()).toBe(revision);

      // The status answers again. The current open redoes its read and releases the held frame.
      status = 200;
      await vi.advanceTimersByTimeAsync(1);
      expect(statusReads(request)).toBe(6);
      expect(store.sync()?.status).toBe('ready');
      expect(store.sync()?.observedAt).toBe(LATER);
      expect(store.revision()).toBe(revision + 1);
      expect(store.error()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens the stream when the same person resumes an interrupted session', async () => {
    let signedIn = true;
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    const request = routes({
      '/api/devices/sync': () =>
        signedIn
          ? Response.json({ sync: state('ready') })
          : Response.json({ code: 'access-changed' }, { status: 401 }),
    });
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    await store.init();
    opened[0].open();
    signedIn = false;
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The replacement reads the status before it follows the device events; the 401 stops it.
    opened[1].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(2));
    // AuthStore clears the session on the 401 and restores it on resume.
    session.set(null);
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(opened).toHaveLength(2);
    signedIn = true;
    session.set(sessionFor('actor'));
    TestBed.tick();
    await vi.waitFor(() => expect(opened).toHaveLength(3));
  });

  it('keeps the baseline of a first stream that closes before it opens', async () => {
    const current = state('ready');
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/by-ids': () =>
        Response.json({ rows: [rowFor('d1', false)] }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    const { api } = grid([rowFor('d1', false)]);
    store.gridRows.attach(api);
    await store.init();
    // The source closes before it ever opens, so its events are lost.
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    const before = store.revision();
    opened[1].open();
    // The next open recovers the held rows, and the unchanged status bumps no revision.
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
        deviceIds: ['d1'],
      }),
    );
    expect(store.revision()).toBe(before);
  });
});

it('recounts when a page that scrolling loads starts a refresh job', async () => {
  let refreshJobId: string | null = null;
  let stale = 0;
  const request = routes({
    '/api/devices/query': () =>
      Response.json({ page: { ...page, refreshJobId } }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale, refreshing: stale > 0 } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  await store.rows(0, 100);
  await vi.waitFor(() =>
    expect(store.freshness()).toEqual({ stale: 0, refreshing: false }),
  );
  refreshJobId = JOB;
  stale = 12;
  await store.rows(100, 100);
  await vi.waitFor(() =>
    expect(store.freshness()).toEqual({ stale: 12, refreshing: true }),
  );
});

const LATER = '2026-10-06T12:00:00.000Z';
const EARLIER = '2026-10-06T11:00:00.000Z';
/** A running status with the start and check times that order status answers (S2). */
const running = (startedAt: string | null, checkedAt: string | null = null) =>
  state('running', { startedAt, checkedAt });
const unreadable = () => new Response('{"sync":', { status: 200 });
/** A finished sync with the start and check times of the reviewer probes (F1). */
const CHECK = '2026-10-06T12:30:00.000Z';
const finished = (startedAt: string, checkedAt: string) =>
  state('ready', { observedAt: LATER, startedAt, checkedAt });

/**
 * Held-out answers that predate the current status (F1).
 * The first two repeat the start instant in another spelling, so the check decides.
 * The rest carry precision below a millisecond, which a millisecond parse loses.
 */
const earlierProbes = [
  {
    name: 'an equal start in the seconds form and an earlier check',
    current: finished(LATER, CHECK),
    answer: running('2026-10-06T12:00:00Z', EARLIER),
  },
  {
    name: 'an equal start in an offset form and an earlier check',
    current: finished(LATER, CHECK),
    answer: running('2026-10-06T13:00:00.000+01:00', EARLIER),
  },
  {
    name: 'an older finish that repeats the start in the seconds form',
    current: finished(LATER, CHECK),
    answer: state('ready', {
      observedAt: LATER,
      startedAt: '2026-10-06T12:00:00Z',
      checkedAt: EARLIER,
    }),
  },
  {
    name: 'an earlier start below a millisecond',
    current: running('2026-10-06T12:00:00.456999Z'),
    answer: running('2026-10-06T12:00:00.456001Z'),
  },
  {
    name: 'an earlier check below a millisecond in another start spelling',
    current: running(LATER, '2026-10-06T12:30:00.456999+00:00'),
    answer: running('2026-10-06T12:00:00Z', '2026-10-06T12:30:00.456001+00:00'),
  },
  {
    name: 'an earlier check below a millisecond after the same start',
    current: running(LATER, '2026-10-06T12:30:00.456999+00:00'),
    answer: running(LATER, '2026-10-06T12:30:00.456001+00:00'),
  },
  {
    name: 'an earlier check at nanosecond precision',
    current: running(LATER, '2026-10-06T12:30:00.456001002Z'),
    answer: running(LATER, '2026-10-06T12:30:00.456001001Z'),
  },
  // The F1 review round 2 cases: minute-only timestamps are valid contract values.
  {
    name: 'an older start in the minute form against a nanosecond start',
    current: finished('2026-10-06T12:00:00.000000001Z', CHECK),
    answer: finished('2026-10-06T12:00Z', CHECK),
  },
  {
    name: 'an older check in the minute form against a nanosecond check',
    current: running(LATER, '2026-10-06T12:30:00.000000001Z'),
    answer: running(LATER, '2026-10-06T12:30Z'),
  },
  {
    name: 'an older check in the minute form with an offset',
    current: running(LATER, '2026-10-06T12:30:00.000000001Z'),
    answer: running('2026-10-06T12:00:00Z', '2026-10-06T13:30+01:00'),
  },
];

/** Answers that outdate the current status by less than a millisecond (F1). Each one replaces. */
const laterProbes = [
  {
    name: 'an equal start in the seconds form and a later check below a millisecond',
    current: running(LATER, '2026-10-06T12:30:00.456001+00:00'),
    answer: running('2026-10-06T12:00:00Z', '2026-10-06T12:30:00.456999+00:00'),
  },
  {
    name: 'a later start below a millisecond',
    current: running('2026-10-06T12:00:00.456001Z'),
    answer: running('2026-10-06T12:00:00.456999Z'),
  },
  {
    name: 'a later check below a millisecond after the same start',
    current: running(LATER, '2026-10-06T12:30:00.456001+00:00'),
    answer: running(LATER, '2026-10-06T12:30:00.456999+00:00'),
  },
  {
    name: 'a later check at nanosecond precision',
    current: running(LATER, '2026-10-06T12:30:00.456001001Z'),
    answer: running(LATER, '2026-10-06T12:30:00.456001002Z'),
  },
  // The reverse of the F1 review round 2 cases. Each one replaces.
  {
    name: 'a newer start in the nanosecond form against a minute start',
    current: finished('2026-10-06T12:00Z', CHECK),
    answer: finished('2026-10-06T12:00:00.000000001Z', CHECK),
  },
  {
    name: 'a newer check in the nanosecond form against a minute check',
    current: running(LATER, '2026-10-06T12:30Z'),
    answer: running(LATER, '2026-10-06T12:30:00.000000001Z'),
  },
  {
    name: 'a newer check in the nanosecond form against a minute check with an offset',
    current: running(LATER, '2026-10-06T13:30+01:00'),
    answer: running('2026-10-06T12:00:00Z', '2026-10-06T12:30:00.000000001Z'),
  },
];

describe('the order of status answers', () => {
  /** Reads `current`, then `answer`, and returns the store. */
  async function answered(current: object, answer: object) {
    let status = current;
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: status }),
    });
    const store = setup(request);
    await store.loadSync();
    expect(store.sync()).toEqual(current);
    status = answer;
    await store.loadSync();
    return store;
  }

  const older = [
    {
      name: 'an earlier start',
      current: running(LATER),
      answer: running(EARLIER),
    },
    {
      name: 'the same start and an earlier check',
      current: running(LATER, LATER),
      answer: running(LATER, EARLIER),
    },
    { name: 'a missing start', current: running(LATER), answer: running(null) },
    {
      name: 'a missing check after the same start',
      current: running(LATER, LATER),
      answer: running(LATER, null),
    },
  ];
  it.each(older)(
    'keeps the current status when the answer has $name',
    async ({ current, answer }) => {
      const store = await answered(current, answer);
      expect(store.sync()).toEqual(current);
    },
  );

  const newer = [
    {
      name: 'a later start',
      current: running(EARLIER),
      answer: running(LATER),
    },
    {
      name: 'the same start and a later check',
      current: running(EARLIER, EARLIER),
      answer: running(EARLIER, LATER),
    },
    {
      name: 'a missing current start',
      current: running(null),
      answer: running(LATER),
    },
  ];
  it.each(newer)(
    'replaces the current status when the answer has $name',
    async ({ current, answer }) => {
      const store = await answered(current, answer);
      expect(store.sync()).toEqual(answer);
    },
  );

  it.each(earlierProbes)(
    'keeps the current status when a status read answers with $name',
    async ({ current, answer }) => {
      const store = await answered(current, answer);
      expect(store.sync()).toEqual(current);
    },
  );

  it.each(laterProbes)(
    'replaces the current status when a status read answers with $name',
    async ({ current, answer }) => {
      const store = await answered(current, answer);
      expect(store.sync()).toEqual(answer);
    },
  );

  /**
   * Every timestamp spelling that the contract accepts (F1 review round 2).
   * Both operands use one spelling, so a spelling without an exact parse reaches no
   * order and the replacing answer fails the rejection case.
   */
  const spellings = [
    {
      name: 'minutes with Z',
      older: '2026-10-06T12:30Z',
      newer: '2026-10-06T12:31Z',
    },
    {
      name: 'minutes with a positive offset',
      older: '2026-10-06T13:30+01:00',
      newer: '2026-10-06T13:31+01:00',
    },
    {
      name: 'minutes with a negative offset',
      older: '2026-10-06T06:30-06:00',
      newer: '2026-10-06T06:31-06:00',
    },
    {
      name: 'seconds without a fraction',
      older: '2026-10-06T12:30:00Z',
      newer: '2026-10-06T12:30:01Z',
    },
    {
      name: 'one fraction digit',
      older: '2026-10-06T12:30:00.1Z',
      newer: '2026-10-06T12:30:00.2Z',
    },
    {
      name: 'three fraction digits',
      older: '2026-10-06T12:30:00.123Z',
      newer: '2026-10-06T12:30:00.124Z',
    },
    {
      name: 'six fraction digits',
      older: '2026-10-06T12:30:00.123456Z',
      newer: '2026-10-06T12:30:00.123457Z',
    },
    {
      name: 'nine fraction digits',
      older: '2026-10-06T12:30:00.000000001Z',
      newer: '2026-10-06T12:30:00.000000002Z',
    },
    {
      name: 'seconds with a positive offset',
      older: '2026-10-06T13:30:00+01:00',
      newer: '2026-10-06T13:30:01+01:00',
    },
    {
      name: 'nine fraction digits with a negative offset',
      older: '2026-10-06T06:30:00.000000001-06:00',
      newer: '2026-10-06T06:30:00.000000002-06:00',
    },
  ];

  it.each(spellings)(
    'keeps the current status when the answer is older in $name',
    async ({ older, newer }) => {
      const store = await answered(
        running(LATER, newer),
        running(LATER, older),
      );
      expect(store.sync()).toEqual(running(LATER, newer));
    },
  );

  it.each(spellings)(
    'replaces the current status when the answer is newer in $name',
    async ({ older, newer }) => {
      const store = await answered(
        running(LATER, older),
        running(LATER, newer),
      );
      expect(store.sync()).toEqual(running(LATER, newer));
    },
  );

  it.each([
    { name: 'the seconds form', answer: '2026-10-06T12:30:00Z' },
    { name: 'the fraction form', answer: '2026-10-06T12:30:00.000Z' },
    { name: 'the offset form', answer: '2026-10-06T13:30+01:00' },
  ])(
    'replaces a minute-form check with the same instant in $name',
    async ({ answer }) => {
      const store = await answered(
        running(LATER, '2026-10-06T12:30Z'),
        running(LATER, answer),
      );
      expect(store.sync()?.checkedAt).toBe(answer);
    },
  );

  it('replaces the current status with an equal answer and its stale value', async () => {
    const store = await answered(
      state('ready', { stale: false }),
      state('ready', { stale: true }),
    );
    expect(store.sync()?.stale).toBe(true);
  });

  it.each([
    { name: 'another customer', answer: { customerId: 'C0654321' } },
    { name: 'a new generation', answer: { generation: 3 } },
  ])('replaces the current status for $name', async ({ answer }) => {
    const store = await answered(running(LATER), {
      ...state('ready', { observedAt: LATER, startedAt: EARLIER }),
      ...answer,
    });
    expect(store.sync()?.status).toBe('ready');
  });

  it('ignores a full-sync event older than the current status', async () => {
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: running(LATER) }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    const current = store.sync();
    const before = store.revision();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER, startedAt: EARLIER }),
    });
    expect(store.sync()).toEqual(current);
    expect(store.revision()).toBe(before);
  });

  /** Opens a stream on `current` and reports the revision before the event. */
  async function answeredByEvent(current: object, answer: object) {
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    const before = store.revision();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: answer,
    });
    return { store, before };
  }

  it.each(earlierProbes)(
    'ignores a full-sync event that carries $name and keeps the revision',
    async ({ current, answer }) => {
      const { store, before } = await answeredByEvent(current, answer);
      expect(store.sync()).toEqual(current);
      expect(store.revision()).toBe(before);
    },
  );

  it.each(laterProbes)(
    'replaces the current status when a full-sync event carries $name',
    async ({ current, answer }) => {
      const { store } = await answeredByEvent(current, answer);
      expect(store.sync()).toEqual(answer);
    },
  );

  it('keeps the current status when a refresh answer is older', async () => {
    let answer = running(LATER);
    const request = routes({
      '/api/devices/sync': (body) =>
        body === undefined
          ? Response.json({ sync: state('ready') })
          : Response.json({ sync: answer }, { status: 201 }),
    });
    const store = setup(request);
    await store.loadSync();
    await store.refreshAll();
    const current = store.sync();
    expect(current?.status).toBe('running');
    answer = state('ready', { observedAt: LATER, startedAt: EARLIER });
    await store.refreshAll();
    expect(store.sync()).toEqual(current);
  });

  /** Reads `current`, then starts a refresh whose answer is `answer`. */
  async function answeredByRefresh(current: object, answer: object) {
    const request = routes({
      '/api/devices/sync': (body) =>
        body === undefined
          ? Response.json({ sync: current })
          : Response.json({ sync: answer }, { status: 201 }),
    });
    const store = setup(request);
    await store.loadSync();
    await store.refreshAll();
    return store;
  }

  it.each(earlierProbes)(
    'keeps the current status when a refresh answers with $name',
    async ({ current, answer }) => {
      const store = await answeredByRefresh(current, answer);
      expect(store.sync()).toEqual(current);
    },
  );

  it.each(laterProbes)(
    'replaces the current status when a refresh answers with $name',
    async ({ current, answer }) => {
      const store = await answeredByRefresh(current, answer);
      expect(store.sync()).toEqual(answer);
    },
  );
});

/**
 * The status contract decides which timestamp strings the store can receive (F1 review round 2).
 * The store parses every one of them exactly, so this test pins the grammar.
 * A Zod upgrade that widens the grammar must fail here instead of reaching the store.
 */
describe('the timestamp grammar of the status contract', () => {
  /** A ready status whose three timestamps all use `timestamp`. */
  const status = (timestamp: string) =>
    state('ready', {
      observedAt: timestamp,
      startedAt: timestamp,
      checkedAt: timestamp,
    });

  const accepted = [
    // Minutes alone. Zod 4.4.2 accepts a timestamp without seconds.
    '2026-10-06T12:30Z',
    '2026-10-06T12:30+01:00',
    '2026-10-06T12:30-05:30',
    // Seconds with and without a fraction.
    '2026-10-06T12:30:00Z',
    '2026-10-06T12:30:00+01:00',
    '2026-10-06T12:30:00.1Z',
    '2026-10-06T12:30:00.12Z',
    '2026-10-06T12:30:00.123Z',
    '2026-10-06T12:30:00.1234Z',
    '2026-10-06T12:30:00.12345Z',
    '2026-10-06T12:30:00.123456Z',
    '2026-10-06T12:30:00.1234567Z',
    '2026-10-06T12:30:00.12345678Z',
    '2026-10-06T12:30:00.123456789Z',
    // Zod allows any number of fraction digits. The store keeps every digit.
    '2026-10-06T12:30:00.000000000000000000000001Z',
  ];

  const rejected = [
    '2026-10-06T12:30:00',
    '2026-10-06T12:30:00z',
    '2026-10-06T12:30.5Z',
    '2026-10-06 12:30:00Z',
    '2026-10-6T12:30Z',
    '2026-10-06T12:30:00+0100',
    '2026-10-06T12:30:00.Z',
    '2026-10-06T12:60:00Z',
    '2026-10-06T12:30:60Z',
    '2026-02-30T12:30:00Z',
  ];

  it.each(accepted)('accepts the status timestamp %s', (timestamp) => {
    expect(deviceSyncStateSchema.safeParse(status(timestamp)).success).toBe(
      true,
    );
  });

  it.each(rejected)('rejects the status timestamp %s', (timestamp) => {
    expect(deviceSyncStateSchema.safeParse(status(timestamp)).success).toBe(
      false,
    );
  });
});

describe('a status answer with an unreadable body', () => {
  const bodies = [
    { name: 'a body that is not JSON', body: unreadable },
    {
      name: 'a body that fails the status schema',
      body: () => Response.json({ sync: { status: 'nope' } }),
    },
  ];

  it.each(bodies)('reports $name as a failed status read', async ({ body }) => {
    const store = setup(
      vi.fn().mockImplementation(() => Promise.resolve(body())),
    );
    await expect(store.loadSync()).resolves.toBe(false);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    expect(store.sync()).toBeNull();
  });

  it.each(bodies)('follows the feed after $name', async ({ body }) => {
    let bad = true;
    const request = routes({
      '/api/devices/sync': () =>
        bad ? body() : Response.json({ sync: state('ready') }),
    });
    const store = setup(request);
    store.statusRetryDelay = 0;
    const opened = streams(store);
    await store.init();
    expect(opened).toHaveLength(0);
    bad = false;
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(statusReads(request)).toBe(2);
  });

  it.each(bodies)(
    'reports $name as a failed refresh start',
    async ({ body }) => {
      const store = setup(
        vi.fn().mockImplementation(() => Promise.resolve(body())),
      );
      await store.refreshAll();
      expect(store.error()).toBe('The refresh could not start.');
    },
  );
});

describe('a post-open status read', () => {
  /** A store whose stream dropped while a sync ran. The status route answers `current`. */
  async function dropped(current: object) {
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: running(null),
    });
    const before = store.revision();
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    return { request, store, opened, before };
  }

  it('reloads the grid when the read after the drop shows the sync ended', async () => {
    const { request, store, opened, before } = await dropped(
      state('ready', { observedAt: LATER }),
    );
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    expect(store.sync()?.status).toBe('ready');
    // The read before the device events and the read after the open.
    expect(statusReads(request)).toBe(3);
  });

  it('keeps the baseline when the read after the drop matches the status from before it', async () => {
    const { request, store, opened, before } = await dropped(running(null));
    opened[1].open();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/devices/freshness', {
        predicates: [],
        selection: null,
      }),
    );
    expect(store.revision()).toBe(before);
    expect(store.sync()?.status).toBe('running');
  });

  it('compares the next reconnect against the read of this open', async () => {
    const { request, store, opened, before } = await dropped(
      state('ready', { observedAt: LATER }),
    );
    opened[1].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    opened[1].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(3));
    opened[2].open();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/devices/freshness', {
        predicates: [],
        selection: null,
      }),
    );
    expect(store.revision()).toBe(before + 1);
  });
});

describe('a native reconnect of the Devices stream', () => {
  it('holds the device frames until its status read answers (G3)', async () => {
    const current = state('ready');
    let hold = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const request = routes({
      '/api/devices/sync': async () => {
        if (hold) await gate;
        return Response.json({ sync: current });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    const reads = statusReads(request);

    // The browser retries the connection itself: CONNECTING, then open on the same source.
    opened[0].fail(0);
    hold = true;
    opened[0].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(reads + 1));

    // A device frame arrives while the status read waits. It waits with the read.
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    expect(store.sync()?.observedAt).toBe(current.observedAt);

    // The status answers, and the frame applies.
    release();
    await vi.waitFor(() => expect(store.sync()?.observedAt).toBe(LATER));
  });

  it('stops only the Devices subscription after a denied reconnect (G4)', async () => {
    let status = 200;
    const request = routes({
      '/api/devices/sync': () =>
        status === 200
          ? Response.json({ sync: state('ready') })
          : Response.json({}, { status }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();

    // A job feed subscriber of another store follows the same tab connection.
    const jobChanged = vi.fn();
    TestBed.inject(LiveFeeds).subscribe('/api/events', {
      open: () => {
        throw new Error('The job feed reuses the tab connection.');
      },
      events: ['job-changed'],
      opened: vi.fn(),
      changed: jobChanged,
    });

    // The native reconnect reads a denied status.
    status = 403;
    const reads = statusReads(request);
    opened[0].fail(0);
    opened[0].open();
    await vi.waitFor(() => expect(statusReads(request)).toBe(reads + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The Devices subscription closed. The tab keeps the connection for the job feed.
    expect(opened[0].closed).toBe(false);
    opened[0].send('job-changed', { type: 'job-changed' });
    expect(jobChanged).toHaveBeenCalledTimes(1);

    // A device frame no longer reaches the stopped store.
    const observedAt = store.sync()?.observedAt;
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.sync()?.observedAt).toBe(observedAt);

    // A later open reaches no handler of the stopped subscription.
    const stopped = statusReads(request);
    opened[0].fail(0);
    opened[0].open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statusReads(request)).toBe(stopped);
    expect(store.error()).toBe('Device inventory status is unavailable.');
  });

  it('stops only the Devices subscription when the reconcile read denies (G4)', async () => {
    let reads = 0;
    const request = routes({
      '/api/devices/sync': () => {
        reads += 1;
        // The guarded read of the native reconnect answers. The reconcile read denies.
        return reads === 3
          ? Response.json({ code: 'forbidden' }, { status: 403 })
          : Response.json({ sync: state('ready') });
      },
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();

    // A job feed subscriber of another store follows the same tab connection.
    const jobChanged = vi.fn();
    TestBed.inject(LiveFeeds).subscribe('/api/events', {
      open: () => {
        throw new Error('The job feed reuses the tab connection.');
      },
      events: ['job-changed'],
      opened: vi.fn(),
      changed: jobChanged,
    });

    // The native reconnect reads a status, and its reconcile read denies.
    opened[0].fail(0);
    opened[0].open();
    await vi.waitFor(() => expect(reads).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.error()).toBe('Device inventory status is unavailable.');

    // The Devices subscription stopped. The tab keeps the connection for the job feed.
    expect(opened[0].closed).toBe(false);
    opened[0].send('job-changed', { type: 'job-changed' });
    expect(jobChanged).toHaveBeenCalledTimes(1);

    // A device frame no longer reaches the stopped store.
    const observedAt = store.sync()?.observedAt;
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.sync()?.observedAt).toBe(observedAt);

    // A later open reaches no handler of the stopped subscription.
    const stopped = reads;
    opened[0].fail(0);
    opened[0].open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(stopped);
  });
});

describe('a failed post-open read', () => {
  const failed = () => Response.json({}, { status: 503 });
  /** The wait before the store retries a failed status read. */
  const retryDelay = 500;

  // The fake clock drives the retry. On the real clock, one stall of the processor covers the
  // retry and the time limit of the wait, and the test fails.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A store whose stream dropped while a sync ran. `failNext()` breaks the next status read. */
  async function dropped(current: () => object) {
    let failures = 0;
    const request = routes({
      '/api/devices/sync': () => {
        if (failures > 0) {
          failures -= 1;
          return failed();
        }
        return Response.json({ sync: current() });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.statusRetryDelay = retryDelay;
    const opened = streams(store);
    await store.init();
    opened[0].open();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: running(null),
    });
    const before = store.revision();
    opened[0].fail(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(2);
    return { request, store, opened, before, failNext: () => (failures = 1) };
  }

  it('holds the device frames until the retry answers (G5)', async () => {
    const { store, opened, failNext } = await dropped(() => running(null));
    failNext();
    opened[1].open();
    opened[1].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    // The failed read answers, and the frames wait for its retry.
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    expect(store.sync()?.status).toBe('running');
    // The retry answers, and the held frame applies.
    await vi.advanceTimersByTimeAsync(1);
    expect(store.sync()?.observedAt).toBe(LATER);
  });

  it('retries the failed read of the open (G5)', async () => {
    const { request, store, opened, failNext } = await dropped(() =>
      running(null),
    );
    const reads = statusReads(request);
    failNext();
    opened[1].open();
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    expect(statusReads(request)).toBe(reads + 1);
    // The store retries the read, and the retry answers.
    await vi.advanceTimersByTimeAsync(1);
    expect(statusReads(request)).toBeGreaterThan(reads + 1);
    expect(store.error()).toBe('');
  });

  it('compares the retry against the status from before the drop (G5)', async () => {
    let current: object = running(null);
    const { store, opened, before, failNext } = await dropped(() => current);
    failNext();
    opened[1].open();
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    // The retry answers a finished sync. The baseline is the status from before the drop.
    current = state('ready', { observedAt: LATER });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.revision()).toBe(before + 1);
    expect(store.sync()?.status).toBe('ready');
    // The next reconnect compares against the answer of this open.
    opened[1].fail(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(3);
    opened[2].open();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.sync()?.observedAt).toBe(LATER);
    expect(store.revision()).toBe(before + 1);
  });
});

describe('a failed read of the post-open reconcile', () => {
  const failed = () => Response.json({}, { status: 503 });
  /** The wait before the store retries a failed status read. */
  const retryDelay = 500;

  // The fake clock drives the retry, as in the tests of the failed post-open read.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A store whose stream dropped while a sync ran. Read `failAt` answers 503.
   * The admission and the first open read the status, so the replacement open reads third.
   */
  async function dropped(failAt: number) {
    let reads = 0;
    let current: object = running(null);
    const request = routes({
      '/api/devices/sync': () => {
        reads += 1;
        return reads === failAt ? failed() : Response.json({ sync: current });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.statusRetryDelay = retryDelay;
    const opened = streams(store);
    await store.init();
    opened[0].open();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: running(null),
    });
    const before = store.revision();
    opened[0].fail(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(2);
    return {
      request,
      store,
      opened,
      before,
      reads: () => reads,
      answer: (value: object) => (current = value),
    };
  }

  it('holds the device frames until the retry of the reconcile read answers (G5)', async () => {
    const { store, opened } = await dropped(4);
    opened[1].open();
    // The status read before the events answers. The reconcile read fails. The frame waits.
    opened[1].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    expect(store.sync()?.observedAt).not.toBe(LATER);
    // The retry answers, and the held frame applies.
    await vi.advanceTimersByTimeAsync(1);
    expect(store.sync()?.observedAt).toBe(LATER);
  });

  it('retries the failed read of the reconcile without another open (G5)', async () => {
    const { store, opened, reads } = await dropped(4);
    opened[1].open();
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    const before = reads();
    // The retry reads the status and then reconciles again.
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(before + 2);
    expect(store.error()).toBe('');
    expect(opened).toHaveLength(2);
  });

  it('holds the device frames on a failed reconcile read of a native reconnect (G5)', async () => {
    // The admission and the first open read the status, so the native reconnect reads third.
    let reads = 0;
    const request = routes({
      '/api/devices/sync': () => {
        reads += 1;
        return reads === 4
          ? Response.json({}, { status: 503 })
          : Response.json({ sync: running(null) });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.statusRetryDelay = retryDelay;
    const opened = streams(store);
    await store.init();
    opened[0].open();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: running(null),
    });
    // The browser reconnects the same source: CONNECTING, then open.
    opened[0].fail(0);
    opened[0].open();
    opened[0].send('full-sync', {
      type: 'full-sync',
      entityType: 'device',
      sync: state('ready', { observedAt: LATER }),
    });
    // The reconcile read fails, and the frame waits for its retry.
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    expect(store.sync()?.observedAt).not.toBe(LATER);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.sync()?.observedAt).toBe(LATER);
  });

  it('compares the retry against the status from before the drop (G5)', async () => {
    const { store, opened, before, answer } = await dropped(4);
    opened[1].open();
    await vi.advanceTimersByTimeAsync(retryDelay - 1);
    expect(store.error()).toBe('Device inventory status is unavailable.');
    // The retry answers a finished sync. The baseline is the status from before the drop.
    answer(state('ready', { observedAt: LATER }));
    await vi.advanceTimersByTimeAsync(1);
    expect(store.revision()).toBe(before + 1);
    expect(store.sync()?.status).toBe('ready');
    // The next reconnect compares against the answer of this open.
    opened[1].fail(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(3);
    opened[2].open();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.sync()?.observedAt).toBe(LATER);
    expect(store.revision()).toBe(before + 1);
  });
});

describe('the first open after a running status', () => {
  it('reloads the grid when the sync ends before the stream subscribes', async () => {
    let current = running(null);
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: current }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    expect(opened).toHaveLength(1);
    const before = store.revision();
    current = state('ready', { observedAt: LATER });
    opened[0].open();
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    expect(store.sync()?.status).toBe('ready');
    expect(statusReads(request)).toBe(2);
  });

  it('makes no extra status read when the first open follows a ready status', async () => {
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    opened[0].open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statusReads(request)).toBe(1);
  });

  it('reconciles the first open after a refresh started before the stream opened', async () => {
    let current = state('ready');
    const request = routes({
      '/api/devices/sync': (body) =>
        body === undefined
          ? Response.json({ sync: current })
          : Response.json({ sync: running(null) }, { status: 201 }),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    const opened = streams(store);
    await store.init();
    expect(statusReads(request)).toBe(1);
    // Refresh all starts a full sync before the stream subscribes.
    await store.refreshAll();
    expect(store.sync()?.status).toBe('running');
    const before = store.revision();
    current = state('ready', { observedAt: LATER });
    opened[0].open();
    // The current status is running, so the first open reads after the open and reloads the grid.
    await vi.waitFor(() => expect(store.revision()).toBe(before + 1));
    expect(store.sync()?.status).toBe('ready');
    expect(statusReads(request)).toBe(2);
  });
});

describe('a resumed session', () => {
  function signedIn() {
    let signedIn = true;
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    const request = routes({
      '/api/devices/sync': () =>
        signedIn
          ? Response.json({ sync: state('ready') })
          : Response.json({ code: 'access-changed' }, { status: 401 }),
    });
    const store = setup(request, session);
    const opened = streams(store);
    TestBed.tick();
    return {
      session,
      store,
      opened,
      reads: () => statusReads(request),
      signOut: () => (signedIn = false),
      signIn: () => (signedIn = true),
    };
  }

  it('asks the grid to retry the failed blocks when the same person resumes', async () => {
    const { session, store, opened, reads, signOut, signIn } = signedIn();
    await store.init();
    opened[0].open();
    signOut();
    opened[0].fail(2);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The read before the device events denies the ended session, so this store stops.
    opened[1].open();
    await vi.waitFor(() => expect(reads()).toBe(2));
    expect(opened).toHaveLength(2);
    const before = store.resumeRevision();
    session.set(null);
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    signIn();
    session.set(sessionFor('actor'));
    TestBed.tick();
    await vi.waitFor(() => expect(store.resumeRevision()).toBe(before + 1));
    // The store reads the status again and follows the shared connection.
    await vi.waitFor(() => expect(opened).toHaveLength(3));
  });

  it('keeps the reset of another sign-in without a retry', () => {
    const { session, store, opened } = signedIn();
    const before = store.resumeRevision();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    expect(store.resumeRevision()).toBe(before);
    expect(store.revision()).toBe(1);
    expect(opened).toHaveLength(0);
  });
});

describe('the stale count of a new query', () => {
  const notes = {
    predicates: [{ field: 'notes' as const, operator: 'isEmpty' as const }],
    sort: { field: 'serialNumber' as const, direction: 'asc' as const },
    selection: null,
  };

  it('keeps the shown count until the new count arrives and counts at once', async () => {
    let stale = 12;
    let hold = Promise.resolve();
    const request = vi.fn(async (path: string) => {
      if (path === '/api/devices/query') return Response.json({ page });
      await hold;
      return Response.json({ freshness: { stale, refreshing: true } });
    });
    // recountDelay stays at 1000 ms. A new query must not wait for it.
    const store = setup(request);
    await store.rows(0, 100);
    await vi.waitFor(() => expect(store.freshness()?.stale).toBe(12), {
      timeout: 500,
    });
    let release: () => void = () => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    stale = 3;
    store.setView(notes);
    await store.rows(0, 100);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4), {
      timeout: 500,
    });
    expect(store.freshness()?.stale).toBe(12);
    release();
    await vi.waitFor(() => expect(store.freshness()?.stale).toBe(3));
  });

  it('drops the previous query count when the new count fails', async () => {
    let available = true;
    const request = vi.fn(async (path: string) =>
      path === '/api/devices/query'
        ? Response.json({ page })
        : available
          ? Response.json({ freshness: { stale: 12, refreshing: true } })
          : Response.json({}, { status: 503 }),
    );
    const store = setup(request);
    store.recountDelay = 0;
    await store.rows(0, 100);
    await vi.waitFor(() => expect(store.freshness()?.stale).toBe(12));
    available = false;
    store.setView(notes);
    await store.rows(0, 100);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(store.freshness()).toBeNull());
  });
});

describe('the Refresh menu requests', () => {
  const JOB_ID = '44444444-4444-4444-8444-444444444444';
  const selectionAnswer = (jobId: string | null, selected = 6) =>
    Response.json(
      { refresh: { jobId, selected } },
      { status: jobId === null ? 200 : 201 },
    );
  const domainAnswer = (
    sync: object,
    status: 'refreshed' | 'failed',
    reason: string | null,
  ) =>
    Response.json(
      { refresh: { sync, domain: { status, reason } } },
      { status: 201 },
    );

  it('posts the grid key for Refresh Selected and names the started job', async () => {
    const request = routes({
      '/api/devices/selection/refresh': () => selectionAnswer(JOB_ID),
    });
    const store = setup(request);
    await store.refreshSelection();
    expect(request).toHaveBeenCalledWith('/api/devices/selection/refresh', {
      gridId: 'devices',
      tabId: store.selectionTab,
    });
    expect(store.refreshStatus()).toBe(
      'Refresh started for 6 devices. Rows update as Google answers.',
    );
    expect(store.error()).toBe('');
    expect(store.refreshPending()).toBe(false);
  });

  it('names a selection that another refresh already reads', async () => {
    const request = routes({
      '/api/devices/selection/refresh': () => selectionAnswer(null),
    });
    const store = setup(request);
    await store.refreshSelection();
    expect(store.refreshStatus()).toBe(
      'Another refresh already reads these 6 devices.',
    );
  });

  it.each([
    [
      409,
      { reason: 'selection-expired', expiredAt: '2026-10-20T12:00:00.000Z' },
      'Your selection expired. Select the devices again.',
    ],
    [422, { reason: 'nothing-selected' }, 'The selection holds no devices.'],
    [
      422,
      { reason: 'selection-too-large' },
      'The selection holds more than 100,000 devices. Use Refresh Devices to read every device.',
    ],
  ])(
    'shows the answer of a %i %o Refresh Selected',
    async (status, body, text) => {
      const request = routes({
        '/api/devices/selection/refresh': () => Response.json(body, { status }),
      });
      const store = setup(request);
      await store.refreshSelection();
      expect(store.refreshStatus()).toBe(text);
      expect(store.error()).toBe('');
    },
  );

  it.each([
    [
      'orchestration-unavailable',
      'Campus Commander could not start the refresh. Check Diagnostics.',
    ],
    ['device-store-unavailable', 'The refresh could not start.'],
    ['connection-required', 'The refresh could not start.'],
  ])(
    'shows the error paragraph for a %s Refresh Selected failure',
    async (reason, text) => {
      const request = routes({
        '/api/devices/selection/refresh': () =>
          Response.json({ reason }, { status: 503 }),
      });
      const store = setup(request);
      await store.refreshSelection();
      expect(store.error()).toBe(text);
      expect(store.refreshStatus()).toBe('');
    },
  );

  it.each(['Refresh Selected', 'Refresh Domain'])(
    'shows the error paragraph for a 403 %s answer',
    async (action) => {
      const request = routes({
        '/api/devices/selection/refresh': () =>
          Response.json({ reason: 'forbidden' }, { status: 403 }),
        '/api/devices/domain/refresh': () =>
          Response.json({ reason: 'forbidden' }, { status: 403 }),
      });
      const store = setup(request);
      if (action === 'Refresh Selected') await store.refreshSelection();
      else await store.refreshDomain();
      expect(store.error()).toBe('The refresh could not start.');
      expect(store.refreshStatus()).toBe('');
      expect(store.refreshPending()).toBe(false);
    },
  );

  it('posts an empty body for Refresh Domain', async () => {
    const request = routes({
      '/api/devices/domain/refresh': () =>
        domainAnswer(state('running'), 'refreshed', null),
    });
    const store = setup(request);
    await store.refreshDomain();
    expect(request).toHaveBeenCalledWith('/api/devices/domain/refresh', {});
  });

  it('applies the sync and refreshes the shell after the domain check', async () => {
    const running = state('running');
    const request = routes({
      '/api/devices/domain/refresh': () =>
        domainAnswer(running, 'refreshed', null),
    });
    const store = setup(request);
    await store.refreshDomain();
    expect(store.sync()).toEqual(running);
    expect(store.refreshStatus()).toBe('Domain details refreshed.');
    expect(TestBed.inject(CustomerStore).refresh).toHaveBeenCalledTimes(1);
    expect(TestBed.inject(ConnectionStore).refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['busy', 'another Google check ran in the last 30 seconds'],
    ['unavailable', 'Campus Commander cannot run the Google check now'],
    ['permission-denied', 'Google access denied'],
  ])(
    'applies the sync and names the failed domain check: %s',
    async (reason, cause) => {
      const running = state('running');
      const request = routes({
        '/api/devices/domain/refresh': () =>
          domainAnswer(running, 'failed', reason),
      });
      const store = setup(request);
      await store.refreshDomain();
      expect(store.sync()).toEqual(running);
      expect(store.refreshStatus()).toBe(
        `Domain details did not refresh: ${cause}.`,
      );
      expect(TestBed.inject(CustomerStore).refresh).not.toHaveBeenCalled();
      expect(TestBed.inject(ConnectionStore).refresh).not.toHaveBeenCalled();
    },
  );

  it('rereads the sync state when a full sync already runs', async () => {
    const request = routes({
      '/api/devices/domain/refresh': () =>
        Response.json({ reason: 'device-sync-running' }, { status: 409 }),
      '/api/devices/sync': () => Response.json({ sync: state('running') }),
    });
    const store = setup(request);
    await store.refreshDomain();
    expect(store.sync()?.status).toBe('running');
    expect(store.refreshStatus()).toBe('');
    expect(store.error()).toBe('');
    expect(statusReads(request)).toBe(1);
    expect(TestBed.inject(CustomerStore).refresh).not.toHaveBeenCalled();
    expect(TestBed.inject(ConnectionStore).refresh).not.toHaveBeenCalled();
  });

  it('counts a refresh request as pending until its answer arrives', async () => {
    let release: (response: Response) => void = () => undefined;
    const hold = new Promise<Response>((resolve) => (release = resolve));
    const request = vi.fn(() => hold);
    const store = setup(request);
    const done = store.refreshSelection();
    expect(store.refreshPending()).toBe(true);
    release(selectionAnswer(JOB_ID));
    await done;
    expect(store.refreshPending()).toBe(false);
  });

  it('clears the last status line when the next refresh starts', async () => {
    const request = routes({
      '/api/devices/selection/refresh': () => selectionAnswer(JOB_ID),
    });
    const store = setup(request);
    await store.refreshSelection();
    expect(store.refreshStatus()).not.toBe('');
    let release: (response: Response) => void = () => undefined;
    const hold = new Promise<Response>((resolve) => (release = resolve));
    request.mockImplementationOnce(() => hold);
    const next = store.refreshDomain();
    expect(store.refreshStatus()).toBe('');
    release(domainAnswer(state('running'), 'refreshed', null));
    await next;
    expect(store.refreshStatus()).toBe('Domain details refreshed.');
  });

  it('clears the status line when the page leaves', async () => {
    const request = routes({
      '/api/devices/selection/refresh': () => selectionAnswer(JOB_ID),
    });
    const store = setup(request);
    await store.refreshSelection();
    store.leave();
    expect(store.refreshStatus()).toBe('');
  });

  it('drops a late answer after another person signs in', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    let release: (response: Response) => void = () => undefined;
    const hold = new Promise<Response>((resolve) => (release = resolve));
    const request = vi.fn(() => hold);
    const store = setup(request, session);
    // The first effect run records the current person before the sign-out.
    TestBed.tick();
    const done = store.refreshSelection();
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    expect(store.refreshStatus()).toBe('');
    release(selectionAnswer(JOB_ID));
    await done;
    expect(store.refreshStatus()).toBe('');
    expect(store.refreshPending()).toBe(false);
  });

  it('drops a late 409 sync reread after another person signs in', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => (release = resolve));
    let reads = 0;
    const request = vi.fn((path: string, body?: unknown) => {
      if (path === '/api/devices/domain/refresh')
        return Promise.resolve(
          Response.json({ reason: 'device-sync-running' }, { status: 409 }),
        );
      if (path === '/api/devices/sync' && body === undefined)
        return reads++ === 0
          ? held
          : Promise.resolve(Response.json({ sync: state('ready') }));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    const store = setup(request, session);
    // The first effect run records the current person before the sign-out.
    TestBed.tick();
    const done = store.refreshDomain();
    await vi.waitFor(() => expect(reads).toBe(1));
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    // The new person reads a ready status. Then the old person's held answer arrives.
    await store.loadSync();
    expect(store.sync()?.status).toBe('ready');
    release(Response.json({ sync: state('running') }));
    await done;
    expect(store.sync()?.status).toBe('ready');
    expect(store.syncLoaded()).toBe(true);
    expect(store.error()).toBe('');
    expect(store.refreshStatus()).toBe('');
    expect(store.refreshPending()).toBe(false);
  });

  it('drops a late failed 409 sync reread after another person signs in', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => (release = resolve));
    let reads = 0;
    const request = vi.fn((path: string, body?: unknown) => {
      if (path === '/api/devices/domain/refresh')
        return Promise.resolve(
          Response.json({ reason: 'device-sync-running' }, { status: 409 }),
        );
      if (path === '/api/devices/sync' && body === undefined)
        return reads++ === 0
          ? held
          : Promise.resolve(Response.json({ sync: state('ready') }));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    const store = setup(request, session);
    TestBed.tick();
    const done = store.refreshDomain();
    await vi.waitFor(() => expect(reads).toBe(1));
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    await store.loadSync();
    release(Response.json({}, { status: 503 }));
    await done;
    expect(store.sync()?.status).toBe('ready');
    expect(store.error()).toBe('');
    expect(store.refreshPending()).toBe(false);
  });

  it('drops a late Refresh Devices 409 sync reread after another person signs in', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => (release = resolve));
    let reads = 0;
    const request = vi.fn((path: string, body?: unknown) => {
      if (path === '/api/devices/sync' && body !== undefined)
        return Promise.resolve(
          Response.json({ reason: 'device-sync-running' }, { status: 409 }),
        );
      if (path === '/api/devices/sync')
        return reads++ === 0
          ? held
          : Promise.resolve(Response.json({ sync: state('ready') }));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    const store = setup(request, session);
    TestBed.tick();
    const done = store.refreshAll();
    await vi.waitFor(() => expect(reads).toBe(1));
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    await store.loadSync();
    release(Response.json({ sync: state('running') }));
    await done;
    expect(store.sync()?.status).toBe('ready');
    expect(store.error()).toBe('');
    expect(store.refreshPending()).toBe(false);
  });

  it('keeps a newer request pending when an earlier one ends', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    const releases: ((response: Response) => void)[] = [];
    const request = vi.fn(
      () => new Promise<Response>((resolve) => releases.push(resolve)),
    );
    const store = setup(request, session);
    TestBed.tick();
    const first = store.refreshSelection();
    // Another person signs in and starts a request while the first one is pending.
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('someone-else'));
    TestBed.tick();
    const second = store.refreshSelection();
    expect(store.refreshPending()).toBe(true);
    releases[0](selectionAnswer(JOB_ID));
    await first;
    expect(store.refreshPending()).toBe(true);
    releases[1](selectionAnswer(JOB_ID));
    await second;
    expect(store.refreshPending()).toBe(false);
  });

  it('leaves no pending state after a 401 and the same person resumes', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor('actor'),
    );
    const request = vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: 'access-changed' }, { status: 401 }),
      );
    const store = setup(request, session);
    // The first effect run records the current person before the sign-out.
    TestBed.tick();
    await store.refreshSelection();
    expect(store.refreshPending()).toBe(false);
    expect(store.refreshStatus()).toBe('');
    session.set(null);
    TestBed.tick();
    session.set(sessionFor('actor'));
    TestBed.tick();
    expect(store.refreshPending()).toBe(false);
    expect(store.refreshStatus()).toBe('');
  });
});

it('reads the pending view rows by device ID and counts them', async () => {
  const request = routes({
    '/api/devices/by-ids': () =>
      Response.json({ rows: [rowFor('d1', false), rowFor('d2', false)] }),
  });
  const store = setup(request);
  expect(await store.pendingRows(['d1', 'd2'])).toHaveLength(2);
  expect(request).toHaveBeenCalledWith('/api/devices/by-ids', {
    deviceIds: ['d1', 'd2'],
  });
  expect(store.pendingMatching()).toBe(2);
  expect(store.offline()).toBe(false);
});

it('marks a failed pending read and keeps its count', async () => {
  const request = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  const store = setup(request);
  expect(await store.pendingRows(['d1'])).toBeNull();
  // The view names the failure. The count stays at one row per changed device.
  expect(store.pendingMatching()).toBe(1);
  expect(store.pendingFailure()).toBe(true);
  expect(store.offline()).toBe(true);
});

it('stops counting the pending view when the person returns to the query', async () => {
  const request = routes({
    '/api/devices/by-ids': () => Response.json({ rows: [rowFor('d1', false)] }),
    '/api/devices/query': () => Response.json({ page }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  await store.pendingRows(['d1']);
  expect(store.pendingMatching()).toBe(1);
  await store.rows(0, 100);
  expect(store.pendingMatching()).toBeNull();
  expect(store.page()?.matching).toBe(96);
});

it('stops counting the pending view when a grouped query returns', async () => {
  const groups = {
    groups: [
      { key: '/Chrome Devices/A', devices: 3 },
      { key: '/Chrome Devices/B', devices: 3 },
    ],
    groupCount: 2,
    matching: 6,
    total: 6,
    observedAt: '2026-10-05T12:00:00.000Z',
  };
  const request = routes({
    '/api/devices/by-ids': () => Response.json({ rows: [rowFor('d1', false)] }),
    '/api/devices/groups': () => Response.json({ groups }),
    '/api/devices/freshness': () =>
      Response.json({ freshness: { stale: 0, refreshing: false } }),
  });
  const store = setup(request);
  store.recountDelay = 0;
  await store.pendingRows(['d1']);
  expect(store.pendingMatching()).toBe(1);

  // The restored grouped root loads through groups(), not rows().
  await store.groups({
    predicates: [],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
    group: { by: ['orgUnitPath'], keys: [] },
  });
  expect(store.pendingMatching()).toBeNull();
  expect(store.pendingFailure()).toBe(false);
});

it('ignores a pending read that answers after the person returns to the query', async () => {
  let finish: (rows: DeviceRow[]) => void = () => undefined;
  const request = vi.fn((path: string) => {
    if (path === '/api/devices/by-ids')
      return new Promise<Response>((resolve) => {
        finish = (rows) => resolve(Response.json({ rows }));
      });
    throw new TypeError('Failed to fetch');
  });
  const store = setup(request);
  const read = store.pendingRows(['d1']);
  store.clearPending();
  finish([rowFor('d1', false)]);
  expect(await read).toHaveLength(1);
  // The answer belongs to a view that closed, so it changes no count.
  expect(store.pendingMatching()).toBeNull();
});

it('clears a pending failure at the view boundary', async () => {
  const request = routes({
    '/api/devices/by-ids': () => new Response('{}', { status: 503 }),
  });
  const store = setup(request);
  expect(await store.pendingRows(['d1'])).toBeNull();
  expect(store.pendingFailure()).toBe(true);
  store.clearPending();
  expect(store.pendingFailure()).toBe(false);
  expect(store.pendingMatching()).toBeNull();
});

it('answers false when the OU read fails so a caller keeps its state', async () => {
  const request = routes({
    '/api/devices/org-units': () => new Response('{}', { status: 503 }),
  });
  const store = setup(request);
  expect(await store.loadOrgUnits()).toBe(false);
  expect(store.orgUnits()).toEqual([]);
});

it('answers true and stores the OU list after a successful read', async () => {
  const request = routes({
    '/api/devices/org-units': () =>
      Response.json({
        orgUnits: [
          { path: '/', devices: 0 },
          { path: '/Students', devices: 3415 },
        ],
      }),
  });
  const store = setup(request);
  expect(await store.loadOrgUnits()).toBe(true);
  expect(store.orgUnits().map((unit) => unit.path)).toEqual(['/', '/Students']);
});

for (const order of ['older-first', 'newer-first'] as const) {
  it(`keeps a job-finished refresh over an earlier row answer that lands ${order}`, async () => {
    let releaseOlder!: (answer: Response) => void;
    let releaseNewer!: (answer: Response) => void;
    const older = new Promise<Response>((resolve) => (releaseOlder = resolve));
    const newer = new Promise<Response>((resolve) => (releaseNewer = resolve));
    let reads = 0;
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/by-ids': () => (++reads === 1 ? older : newer),
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.recountDelay = 0;
    const opened = streams(store);
    const { nodes, api } = grid([rowFor('d1', true)]);
    for (const node of nodes)
      node.updateData.mockImplementation((row: DeviceRow) => {
        node.data = row;
      });
    store.gridRows.attach(api);
    await store.init();
    opened[0].send('entity-batch', batchEvent(['d1']));
    await vi.waitFor(() => expect(reads).toBe(1));
    opened[0].send('job-finished', { type: 'job-finished', failure: null });
    await vi.waitFor(() => expect(reads).toBe(2));
    if (order === 'older-first') {
      releaseOlder(Response.json({ rows: [rowFor('d1', true)] }));
      await vi.waitFor(() =>
        expect(nodes[0].updateData).toHaveBeenCalledTimes(1),
      );
      releaseNewer(Response.json({ rows: [rowFor('d1', false)] }));
      await vi.waitFor(() =>
        expect(nodes[0].updateData).toHaveBeenCalledTimes(2),
      );
    } else {
      releaseNewer(Response.json({ rows: [rowFor('d1', false)] }));
      await vi.waitFor(() => expect(nodes[0].data.stale).toBe(false));
      releaseOlder(Response.json({ rows: [rowFor('d1', true)] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(nodes[0].data.stale).toBe(false);
    expect(nodes[0].updateData).toHaveBeenCalledTimes(
      order === 'older-first' ? 2 : 1,
    );
  });
}

for (const order of ['older-first', 'newer-first'] as const) {
  it(`applies independent device answers when they land ${order}`, async () => {
    let releaseOlder!: (answer: Response) => void;
    let releaseNewer!: (answer: Response) => void;
    const older = new Promise<Response>((resolve) => (releaseOlder = resolve));
    const newer = new Promise<Response>((resolve) => (releaseNewer = resolve));
    const reads: string[][] = [];
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/by-ids': (body) => {
        const ids = (body as { deviceIds: string[] }).deviceIds;
        reads.push(ids);
        return ids.includes('d1') ? older : newer;
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.recountDelay = 0;
    const opened = streams(store);
    const { nodes, api } = grid([rowFor('d1', true), rowFor('d2', true)]);
    for (const node of nodes)
      node.updateData.mockImplementation((row: DeviceRow) => {
        node.data = row;
      });
    store.gridRows.attach(api);
    await store.init();
    opened[0].send('entity-batch', batchEvent(['d1']));
    await vi.waitFor(() => expect(reads).toEqual([['d1']]));
    opened[0].send('entity-batch', batchEvent(['d2']));
    await vi.waitFor(() => expect(reads).toEqual([['d1'], ['d2']]));
    const olderAnswer = () =>
      Response.json({ rows: [rowFor('d1', false, { notes: 'new d1' })] });
    const newerAnswer = () =>
      Response.json({ rows: [rowFor('d2', false, { notes: 'new d2' })] });
    if (order === 'older-first') {
      releaseOlder(olderAnswer());
      await vi.waitFor(() => expect(nodes[0].data.notes).toBe('new d1'));
      releaseNewer(newerAnswer());
    } else {
      releaseNewer(newerAnswer());
      await vi.waitFor(() => expect(nodes[1].data.notes).toBe('new d2'));
      releaseOlder(olderAnswer());
    }
    await vi.waitFor(() => expect(nodes[0].data.notes).toBe('new d1'));
    await vi.waitFor(() => expect(nodes[1].data.notes).toBe('new d2'));
    expect(nodes.map((node) => node.data.stale)).toEqual([false, false]);
  });
}

for (const order of ['older-first', 'newer-first'] as const) {
  it(`keeps every device fresh when an entity-batch for one device lands ${order} during a job-finished refresh`, async () => {
    let releaseCompletion!: (answer: Response) => void;
    let releaseBatch!: (answer: Response) => void;
    const completion = new Promise<Response>(
      (resolve) => (releaseCompletion = resolve),
    );
    const batch = new Promise<Response>((resolve) => (releaseBatch = resolve));
    const reads: string[][] = [];
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/by-ids': (body) => {
        const ids = (body as { deviceIds: string[] }).deviceIds;
        reads.push(ids);
        return ids.length === 2 ? completion : batch;
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.recountDelay = 0;
    const opened = streams(store);
    const { nodes, api } = grid([rowFor('d1', true), rowFor('d2', true)]);
    for (const node of nodes)
      node.updateData.mockImplementation((row: DeviceRow) => {
        node.data = row;
      });
    store.gridRows.attach(api);
    await store.init();
    opened[0].send('job-finished', { type: 'job-finished', failure: null });
    await vi.waitFor(() => expect(reads).toEqual([['d1', 'd2']]));
    opened[0].send('entity-batch', batchEvent(['d2']));
    await vi.waitFor(() => expect(reads).toEqual([['d1', 'd2'], ['d2']]));
    const completionAnswer = () =>
      Response.json({ rows: [rowFor('d1', false), rowFor('d2', false)] });
    const batchAnswer = () =>
      Response.json({ rows: [rowFor('d2', false, { notes: 'new d2' })] });
    if (order === 'older-first') {
      releaseCompletion(completionAnswer());
      await vi.waitFor(() => expect(nodes[0].data.stale).toBe(false));
      await vi.waitFor(() => expect(nodes[1].data.stale).toBe(false));
      releaseBatch(batchAnswer());
    } else {
      releaseBatch(batchAnswer());
      await vi.waitFor(() => expect(nodes[1].data.notes).toBe('new d2'));
      releaseCompletion(completionAnswer());
    }
    await vi.waitFor(() => expect(nodes[0].data.stale).toBe(false));
    await vi.waitFor(() => expect(nodes[1].data.notes).toBe('new d2'));
    expect(nodes[1].data.stale).toBe(false);
  });
}

for (const order of ['older-first', 'newer-first'] as const) {
  it(`keeps a held second completion page when a newer device event lands ${order}`, async () => {
    let releaseLast!: (answer: Response) => void;
    let releaseEvent!: (answer: Response) => void;
    const last = new Promise<Response>((resolve) => (releaseLast = resolve));
    const event = new Promise<Response>((resolve) => (releaseEvent = resolve));
    const count = deviceDescriptor.byIdsLimit + 1;
    const lastId = 'd' + (count - 1);
    const rows = Array.from({ length: count }, (_, index) =>
      rowFor('d' + index, true),
    );
    const reads: string[][] = [];
    const request = routes({
      '/api/devices/sync': () => Response.json({ sync: state('ready') }),
      '/api/devices/by-ids': (body) => {
        const ids = (body as { deviceIds: string[] }).deviceIds;
        reads.push(ids);
        if (ids[0] === lastId) return last;
        if (ids.length === 1) return event;
        return Response.json({ rows: ids.map((id) => rowFor(id, false)) });
      },
      '/api/devices/freshness': () =>
        Response.json({ freshness: { stale: 0, refreshing: false } }),
    });
    const store = setup(request);
    store.recountDelay = 0;
    const opened = streams(store);
    const { nodes, api } = grid(rows);
    for (const node of nodes)
      node.updateData.mockImplementation((row: DeviceRow) => {
        node.data = row;
      });
    store.gridRows.attach(api);
    await store.init();
    opened[0].send('job-finished', { type: 'job-finished', failure: null });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(reads[0]).toHaveLength(deviceDescriptor.byIdsLimit);
    expect(nodes[0].data.stale).toBe(false);
    expect(nodes[count - 1].data.stale).toBe(true);
    opened[0].send('entity-batch', batchEvent(['d0']));
    await vi.waitFor(() => expect(reads).toHaveLength(3));
    expect(reads[2]).toEqual(['d0']);
    const eventAnswer = () =>
      Response.json({ rows: [rowFor('d0', false, { notes: 'new d0' })] });
    if (order === 'older-first') {
      releaseLast(Response.json({ rows: [rowFor(lastId, false)] }));
      await vi.waitFor(() => expect(nodes[count - 1].data.stale).toBe(false));
      releaseEvent(eventAnswer());
    } else {
      releaseEvent(eventAnswer());
      await vi.waitFor(() => expect(nodes[0].data.notes).toBe('new d0'));
      releaseLast(Response.json({ rows: [rowFor(lastId, false)] }));
    }
    await vi.waitFor(() => expect(nodes[count - 1].data.stale).toBe(false));
    await vi.waitFor(() => expect(nodes[0].data.notes).toBe('new d0'));
    expect(nodes[0].data.stale).toBe(false);
  });
}

it('clears its status retry and recount timers when the root injector is destroyed', async () => {
  vi.useFakeTimers();
  try {
    const request = routes({
      '/api/devices/sync': () => new Response('{}', { status: 503 }),
      '/api/devices/query': () => Response.json({ page }),
    });
    const store = setup(request);
    store.statusRetryDelay = 1000;
    // The failed status read arms the status retry wait.
    await store.init();
    // The query answer arms the recount wait of the counted view.
    await store.rows(0, 100);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);
    // A test file ends and destroys the root injector while both timers wait.
    TestBed.resetTestingModule();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
