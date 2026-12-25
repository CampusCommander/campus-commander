import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { JobSchedule } from '@campus/application-contracts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { SCHEDULES_PAGE_SIZE, SchedulesStore } from './schedules.store';
import type { JobEventSource } from './job-stream';

const maya = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const alex = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const sessionFor = (id: string) => ({
  identity: {
    id,
    displayName: id === alex ? 'Alex Rivera' : 'Maya Chen',
    permissionVersion: 1,
    permissions: [],
    grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
    assetCoverage: [{ action: 'jobs:read', coverage: 'all' as const }],
    preferences: { theme: 'light', navigationCollapsed: false },
  },
  csrfToken: 'a'.repeat(64),
  expiresAt: '2026-12-20T12:00:00.000Z',
});

const schedule = (overrides: Partial<JobSchedule> = {}): JobSchedule => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  displayId: 'SCH-004',
  system: false,
  status: 'active',
  enabled: true,
  frequency: 'weekly',
  weekdays: [5],
  weekInterval: 2,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-11-27',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-25T11:00:00.000Z',
  createdAt: '2026-11-20T15:00:00.000Z',
  changedAt: '2026-11-20T15:00:00.000Z',
  createdBy: { id: maya, displayName: 'Dana Whitfield' },
  changedBy: { id: maya, displayName: 'Dana Whitfield' },
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42,
  },
  canManage: false,
  lastRun: null,
  ...overrides,
});

const list = (
  schedules: JobSchedule[],
  nextCursor: string | null = null,
  matching = schedules.length,
): Response =>
  Response.json({
    schedules,
    matching,
    nextCursor,
    observedAt: '2026-12-17T12:00:00.000Z',
  });

class FakeStream {
  readyState = 0;
  readonly listeners = new Map<
    string,
    ((event: MessageEvent<string>) => void)[]
  >();
  addEventListener(
    name: string,
    listener: (event: MessageEvent<string>) => void,
  ): void {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }
  close(): void {
    this.readyState = 2;
  }
  emit(
    name: string,
    event: MessageEvent<string> = new MessageEvent(name),
  ): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

function setup(
  request: (path: string) => Promise<Response> = async () => list([schedule()]),
  session = signal<ReturnType<typeof sessionFor> | null>(sessionFor(maya)),
) {
  const stream = new FakeStream();
  const requestMock = vi.fn(request);
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session,
          metadata: signal({ phase: 3 }),
          request: requestMock,
        },
      },
    ],
  });
  const store = TestBed.inject(SchedulesStore);
  store.eventSource = () => stream as unknown as JobEventSource;
  // A failed read retries every 5 s until the page leaves the store. Later spec files share
  // this worker, so a retry loop that stays runs inside their fake clocks.
  onTestFinished(() => store.leave());
  return { store, stream, requestMock, session };
}

const flush = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

describe('SchedulesStore', () => {
  it('reads the first page from the server and keeps its order', async () => {
    const { store, requestMock } = setup(async () =>
      list(
        [
          schedule({ displayId: 'SCH-004' }),
          schedule({ displayId: 'SCH-002' }),
          schedule({
            scheduleId: '11111111-1111-4111-8111-111111111116',
            displayId: 'SCH-006',
            status: 'paused',
            enabled: false,
            nextRunAt: null,
          }),
          schedule({
            scheduleId: '11111111-1111-4111-8111-111111111113',
            displayId: 'SCH-003',
            status: 'ended',
            enabled: false,
            nextRunAt: null,
          }),
        ],
        null,
        4,
      ),
    );
    await store.init();
    expect(requestMock).toHaveBeenCalledWith(
      `/api/job-schedules?limit=${SCHEDULES_PAGE_SIZE}`,
    );
    expect(store.page()?.schedules.map((row) => row.displayId)).toEqual([
      'SCH-004',
      'SCH-002',
      'SCH-006',
      'SCH-003',
    ]);
    expect(store.loading()).toBe(false);
    expect(store.loaded()).toBe(true);
    expect(store.error()).toBe('');
    expect(store.hasPrevious()).toBe(false);
    expect(store.hasNext()).toBe(false);
  });

  it('sends the status and createdBy filters and returns to a fresh first page', async () => {
    const { store, requestMock } = setup();
    await store.init();
    requestMock.mockClear();
    store.setFilters([
      { field: 'status', values: ['active', 'paused'] },
      { field: 'createdBy', id: maya, displayName: 'Dana Whitfield' },
    ]);
    await flush();
    expect(requestMock).toHaveBeenCalledWith(
      `/api/job-schedules?status=active%2Cpaused&createdBy=${maya}&limit=50`,
    );
    await flush();
    expect(store.page()?.schedules[0].displayId).toBe('SCH-004');

    requestMock.mockClear();
    store.setFilters([
      { field: 'status', values: ['active', 'paused'] },
      { field: 'createdBy', id: maya, displayName: 'Dana Whitfield' },
    ]);
    await flush();
    expect(requestMock).not.toHaveBeenCalled();

    store.clearFilters();
    await flush();
    expect(requestMock).toHaveBeenCalledWith(
      `/api/job-schedules?limit=${SCHEDULES_PAGE_SIZE}`,
    );
  });

  it('uses the cursor from the previous answer for Next and Previous', async () => {
    const { store, requestMock } = setup(async (path) =>
      path.includes('cursor=c2')
        ? list([schedule({ displayId: 'SCH-006' })], null, 120)
        : path.includes('cursor=c1')
          ? list([schedule({ displayId: 'SCH-005' })], 'c2', 120)
          : list([schedule()], 'c1', 120),
    );
    await store.init();
    expect(store.hasNext()).toBe(true);

    store.next();
    await flush();
    expect(requestMock).toHaveBeenLastCalledWith(
      '/api/job-schedules?cursor=c1&limit=50',
    );
    expect(store.shownIndex()).toBe(1);
    expect(store.page()?.schedules[0].displayId).toBe('SCH-005');
    expect(store.hasPrevious()).toBe(true);

    store.previous();
    await flush();
    expect(requestMock).toHaveBeenLastCalledWith('/api/job-schedules?limit=50');
    expect(store.shownIndex()).toBe(0);
    expect(store.page()?.schedules[0].displayId).toBe('SCH-004');
  });

  it('shows the unavailable state when the first read fails', async () => {
    const { store } = setup(async () => Response.json({}, { status: 503 }));
    await store.init();
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(false);
    expect(store.error()).toBe('Schedule state is unavailable.');
    expect(store.offline()).toBe(false);
  });

  it('sets connection-required with no error on a 503 connection-required answer (OWNER-1)', async () => {
    let calls = 0;
    const { store } = setup(async () => {
      calls++;
      if (calls === 1)
        return Response.json(
          { reason: 'connection-required' },
          { status: 503 },
        );
      return list([schedule()]);
    });
    const connectionRequired = (
      store as unknown as { connectionRequired?: () => boolean }
    ).connectionRequired;
    await store.init();
    expect(store.error()).toBe('');
    expect(connectionRequired?.()).toBe(true);
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(false);
    expect(store.offline()).toBe(false);
    expect(store.stale()).toBe(false);
    await store.refresh();
    expect(connectionRequired?.()).toBe(false);
    expect(store.loaded()).toBe(true);
    expect(store.error()).toBe('');
  });

  it('sets offline on a network failure and stale on a later server failure', async () => {
    let calls = 0;
    const { store } = setup(async () => {
      calls++;
      if (calls === 1) return list([schedule()]);
      if (calls === 2) throw new TypeError('Failed to fetch');
      return Response.json({}, { status: 500 });
    });
    await store.init();
    expect(store.error()).toBe('');
    await store.refresh();
    expect(store.offline()).toBe(true);
    expect(store.stale()).toBe(false);
    expect(store.page()?.schedules).toHaveLength(1);
    await store.refresh();
    expect(store.offline()).toBe(false);
    expect(store.stale()).toBe(true);
    expect(store.error()).toBe('');
  });

  it('loads requesters from the shared endpoint', async () => {
    const { store, requestMock } = setup(async (path) =>
      path.startsWith('/api/jobs/requesters')
        ? Response.json({
            requesters: [{ id: maya, displayName: 'Maya Chen' }],
          })
        : list([schedule()]),
    );
    const people = await store.requesters('may');
    expect(people).toEqual([{ id: maya, displayName: 'Maya Chen' }]);
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/requesters?query=may&limit=20',
    );
  });

  it('rereads the shown page after a job-changed event and closes on leave', async () => {
    vi.useFakeTimers();
    const { store, stream, requestMock } = setup();
    await store.init();
    expect(requestMock).toHaveBeenCalledTimes(1);
    stream.emit(
      'job-changed',
      new MessageEvent('job-changed', {
        data: JSON.stringify({
          type: 'job-changed',
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'CMD-118',
          revision: 4,
          requestedBy: maya,
        }),
      }),
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(requestMock).toHaveBeenCalledTimes(2);
    stream.emit(
      'job-changed',
      new MessageEvent('job-changed', { data: 'not json' }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestMock).toHaveBeenCalledTimes(2);
    store.leave();
    expect(stream.readyState).toBe(2);
  });

  it('resets on another person and drops the old person answer', async () => {
    const pending: ((value: Response) => void)[] = [];
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(maya),
    );
    const { store, requestMock } = setup(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
      session,
    );
    TestBed.tick();
    const init = store.init();
    pending[0](list([schedule()]));
    await init;

    store.setFilters([{ field: 'status', values: ['active'] }]);
    await flush();
    expect(pending).toHaveLength(2);
    session.set(null);
    TestBed.tick();
    session.set(sessionFor(alex));
    TestBed.tick();
    expect(store.page()).toBeNull();
    expect(store.filters()).toEqual([]);
    expect(store.loaded()).toBe(false);
    pending[1](list([schedule({ displayId: 'SCH-099' })]));
    await flush();
    expect(store.page()).toBeNull();
    expect(store.loading()).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(3);
    pending[2](
      list([
        schedule({
          displayId: 'SCH-101',
          createdBy: { id: alex, displayName: 'Alex Rivera' },
        }),
      ]),
    );
    await vi.waitFor(() => expect(store.loaded()).toBe(true));
    expect(store.page()?.schedules[0].displayId).toBe('SCH-101');
  });

  it('reads the seeded system schedules alone when systemOnly is set', async () => {
    const system = schedule({
      displayId: 'SCH-001',
      system: true,
      frequency: 'daily',
      weekdays: null,
      weekInterval: null,
      runTime: '02:00',
      startDate: '2026-12-01',
      createdBy: {
        id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
        displayName: 'Campus Commander',
      },
      job: {
        displayId: 'REF-231',
        action: 'refresh-inventory',
        entityType: 'device',
        targetCount: null,
      },
    });
    const { store, requestMock } = setup(async () => list([system], null, 2));
    store.systemOnly.set(true);
    store.setFilters([{ field: 'status', values: ['active'] }]);
    await flush();
    expect(requestMock).toHaveBeenLastCalledWith(
      `/api/job-schedules?system=true&status=active&limit=${SCHEDULES_PAGE_SIZE}`,
    );
    expect(store.page()?.schedules.map((item) => item.displayId)).toEqual([
      'SCH-001',
    ]);
    store.leave();
  });
});
