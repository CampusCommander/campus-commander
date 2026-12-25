import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type {
  JobExecution,
  JobSchedule,
  JobScheduleBody,
  JobTarget,
} from '@campus/application-contracts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  ScheduleDetailStore,
  TARGETS_PAGE_SIZE,
} from './schedule-detail.store';
import { scheduleUnconfirmedMessage } from './schedule-fields';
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
  lastRun: {
    number: 2,
    status: 'completed-with-errors',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  },
  ...overrides,
});

const execution = (number: number): JobExecution => ({
  number,
  trigger: 'schedule',
  status: number === 2 ? 'completed-with-errors' : 'completed',
  progress: {
    total: 42,
    succeeded: number === 2 ? 40 : 42,
    failed: number === 2 ? 2 : 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  failure: null,
  createdAt: `2026-12-${number === 2 ? '11' : '01'}T11:00:00.000Z`,
  startedAt: `2026-12-${number === 2 ? '11' : '01'}T11:00:00.000Z`,
  finishedAt: `2026-12-${number === 2 ? '11' : '01'}T11:08:00.000Z`,
});

const target = (index: number): JobTarget => ({
  deviceId: `device-${index}`,
  serialNumber: `FX2A7KQ${index}`,
  orgUnitPath: '/Students/Grade 4/Cart 3',
});

const runsAnswer = (
  executions: JobExecution[] = [execution(2), execution(1)],
) =>
  Response.json({
    executions,
    matching: executions.length,
    nextCursor: null,
    observedAt: '2026-12-17T12:00:00.000Z',
  });

const targetsAnswer = (
  targets: JobTarget[] = [1, 2, 3, 4, 5].map(target),
  nextCursor: string | null = 't2',
) =>
  Response.json({
    targets,
    matching: 42,
    nextCursor,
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
  emit(name: string, data = ''): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener(new MessageEvent(name, { data }));
  }
}

type Handler = (path: string, body: unknown) => Promise<Response> | Response;

function defaultHandler(): Handler {
  return async (path, body) => {
    if (path === '/api/job-schedules/SCH-004') {
      return Response.json({ schedule: schedule() });
    }
    if (path.startsWith('/api/jobs/CMD-118/executions')) return runsAnswer();
    if (path.startsWith('/api/jobs/CMD-118/targets')) {
      const url = new URL(path, 'http://localhost');
      return targetsAnswer(
        url.searchParams.get('cursor') === 't2'
          ? [target(6), target(7)]
          : [1, 2, 3, 4, 5].map(target),
        url.searchParams.get('cursor') === 't2' ? null : 't2',
      );
    }
    if (path.endsWith('/schedule/pause')) {
      return Response.json({
        schedule: schedule({
          status: 'paused',
          enabled: false,
          nextRunAt: null,
          pausedBy: { id: maya, displayName: 'Dana Whitfield' },
          pausedAt: '2026-12-17T12:00:00.000Z',
        }),
      });
    }
    if (path.endsWith('/schedule/resume')) {
      return Response.json({ schedule: schedule() });
    }
    if (path.endsWith('/schedule/change')) {
      const next = body as JobScheduleBody;
      return Response.json({
        schedule: schedule({
          runTime: next.runTime,
          startDate: next.startDate,
          timeZone: next.timeZone,
        }),
      });
    }
    if (path.endsWith('/schedule/delete')) {
      return Response.json({ schedule: schedule() });
    }
    return Response.json({}, { status: 404 });
  };
}

function setup(
  handler: Handler = defaultHandler(),
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor(maya),
  ),
) {
  const stream = new FakeStream();
  const requestMock = vi.fn(
    async (path: string, body?: unknown) => await handler(path, body),
  );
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
  const store = TestBed.inject(ScheduleDetailStore);
  store.eventSource = () => stream as unknown as JobEventSource;
  // A failed read retries every 5 s until the page leaves the store. Later spec files share
  // this worker, so a retry loop that stays runs inside their fake clocks.
  onTestFinished(() => store.leave());
  return { store, stream, requestMock, session };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ScheduleDetailStore', () => {
  it('reads the schedule, its newest runs, and the first target page', async () => {
    const { store, requestMock } = setup();
    await store.init('SCH-004');
    expect(requestMock).toHaveBeenCalledWith('/api/job-schedules/SCH-004');
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/executions?limit=100',
    );
    expect(requestMock).toHaveBeenCalledWith(
      `/api/jobs/CMD-118/targets?limit=${TARGETS_PAGE_SIZE}`,
    );
    expect(store.schedule()?.displayId).toBe('SCH-004');
    expect(store.loaded()).toBe(true);
    expect(store.loading()).toBe(false);
    expect(store.runs().map((run) => run.number)).toEqual([2, 1]);
    expect(store.runsMatching()).toBe(2);
    expect(store.targets()).toHaveLength(5);
    expect(store.targetsMatching()).toBe(42);
    expect(store.targetShownIndex()).toBe(0);
    expect(store.targetsHasPrevious()).toBe(false);
    expect(store.targetsHasNext()).toBe(true);
  });

  it('follows the targets cursor and keeps previous cursors', async () => {
    const { store, requestMock } = setup();
    await store.init('SCH-004');
    requestMock.mockClear();
    store.nextTargets();
    await vi.waitFor(() => expect(store.targetShownIndex()).toBe(1));
    expect(requestMock).toHaveBeenCalledWith(
      `/api/jobs/CMD-118/targets?limit=5&cursor=t2`,
    );
    expect(store.targets().map((item) => item.deviceId)).toEqual([
      'device-6',
      'device-7',
    ]);
    expect(store.targetsHasPrevious()).toBe(true);
    expect(store.targetsHasNext()).toBe(false);

    requestMock.mockClear();
    store.previousTargets();
    await vi.waitFor(() => expect(store.targetShownIndex()).toBe(0));
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/targets?limit=5',
    );
  });

  it('skips the targets read for a full sync schedule', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path === '/api/job-schedules/SCH-004')
        return Response.json({
          schedule: schedule({
            system: true,
            job: {
              displayId: 'REF-231',
              action: 'refresh-inventory',
              entityType: 'device',
              targetCount: null,
            },
          }),
        });
      if (path.startsWith('/api/jobs/REF-231/executions')) return runsAnswer();
      return Response.json({}, { status: 404 });
    });
    await store.init('SCH-004');
    expect(
      requestMock.mock.calls.some(([path]) =>
        String(path).includes('/targets'),
      ),
    ).toBe(false);
    expect(store.targets()).toEqual([]);
    expect(store.targetsLoading()).toBe(false);
    expect(store.loaded()).toBe(true);
  });

  it('keeps the target page on failure and retries the same page', async () => {
    let failTargets = true;
    const { store } = setup(async (path) => {
      if (path.startsWith('/api/jobs/CMD-118/targets')) {
        if (failTargets) return Response.json({}, { status: 503 });
        return targetsAnswer([target(6)], null);
      }
      return defaultHandler()(path, undefined);
    });
    await store.init('SCH-004');
    expect(store.targetsError()).toBe('Devices are unavailable.');
    expect(store.targets()).toEqual([]);
    store.nextTargets();
    await vi.waitFor(() =>
      expect(store.targetsError()).toBe('Devices are unavailable.'),
    );
    failTargets = false;
    await store.reloadTargets();
    expect(store.targetsError()).toBe('');
    expect(store.targets().map((item) => item.deviceId)).toEqual(['device-6']);
    expect(store.targetsHasNext()).toBe(false);
  });

  it('shows the runs error and reloads runs alone on retry', async () => {
    let failRuns = true;
    const { store, requestMock } = setup(async (path) => {
      if (path.startsWith('/api/jobs/CMD-118/executions')) {
        if (failRuns) return Response.json({}, { status: 503 });
        return runsAnswer();
      }
      return defaultHandler()(path, undefined);
    });
    await store.init('SCH-004');
    expect(store.runsError()).toBe('Runs are unavailable.');
    expect(store.runs()).toEqual([]);
    expect(store.schedule()?.displayId).toBe('SCH-004');
    failRuns = false;
    requestMock.mockClear();
    await store.reloadRuns();
    expect(store.runsError()).toBe('');
    expect(store.runs()).toHaveLength(2);
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/executions?limit=100',
    );
  });

  it('pauses and resumes with an empty body and updates the schedule', async () => {
    const { store, requestMock } = setup();
    await store.init('SCH-004');
    expect(await store.toggle(true)).toEqual({ status: 'confirmed' });
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/schedule/pause',
      {},
    );
    expect(store.schedule()?.status).toBe('paused');
    expect(store.busy()).toBe(false);

    requestMock.mockClear();
    expect(await store.toggle(false)).toEqual({ status: 'confirmed' });
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/schedule/resume',
      {},
    );
    expect(store.schedule()?.status).toBe('active');
  });

  it('keeps the schedule and maps a refused pause', async () => {
    const { store } = setup(async (path) => {
      if (path.endsWith('/schedule/pause'))
        return Response.json({ reason: 'forbidden' }, { status: 403 });
      return defaultHandler()(path, undefined);
    });
    await store.init('SCH-004');
    const message = await store.toggle(true);
    expect(message).toEqual({
      status: 'error',
      message: 'You can no longer change this schedule.',
    });
    expect(store.schedule()?.status).toBe('active');
    expect(store.busy()).toBe(false);
  });

  it('sends the timing body to change and maps a 400', async () => {
    let refuse = true;
    const { store, requestMock } = setup(async (path, body) => {
      if (path.endsWith('/schedule/change')) {
        if (refuse)
          return Response.json({ reason: 'invalid-schedule' }, { status: 400 });
        return Response.json({ schedule: schedule({ runTime: '07:15' }) });
      }
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    const body: JobScheduleBody = {
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '07:15',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    };
    expect(await store.change(body)).toEqual({
      status: 'error',
      message: 'The schedule did not save. Check the dates and times.',
    });
    expect(store.schedule()?.runTime).toBe('06:00');
    refuse = false;
    expect(await store.change(body)).toEqual({ status: 'confirmed' });
    expect(requestMock).toHaveBeenLastCalledWith(
      '/api/jobs/CMD-118/schedule/change',
      body,
    );
    expect(store.schedule()?.runTime).toBe('07:15');
  });

  it('maps a protected delete to 409 copy and keeps the schedule', async () => {
    const { store, requestMock } = setup(async (path, body) => {
      if (path.endsWith('/schedule/delete'))
        return Response.json({ reason: 'schedule-protected' }, { status: 409 });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(await store.remove()).toEqual({
      status: 'error',
      message: 'This schedule cannot be deleted.',
    });
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/CMD-118/schedule/delete',
      {},
    );
    expect(store.schedule()?.displayId).toBe('SCH-004');
    expect(store.busy()).toBe(false);
  });

  it('reports a network failure without losing the schedule', async () => {
    let offline = false;
    const { store } = setup(async (path, body) => {
      if (path.endsWith('/schedule/pause') && offline)
        throw new TypeError('Failed to fetch');
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    offline = true;
    expect(await store.toggle(true)).toEqual({
      status: 'error',
      message: 'Cannot reach Campus Commander. The schedule did not change.',
    });
    expect(store.schedule()?.displayId).toBe('SCH-004');
  });

  it('shows missing when the schedule answers 404 or a null schedule', async () => {
    const { store } = setup(async (path) =>
      path === '/api/job-schedules/SCH-404'
        ? Response.json({ reason: 'schedule-not-found' }, { status: 404 })
        : path === '/api/job-schedules/SCH-000'
          ? Response.json({ schedule: null })
          : defaultHandler()(path, undefined),
    );
    await store.init('SCH-404');
    expect(store.missing()).toBe(true);
    expect(store.loading()).toBe(false);
    expect(store.schedule()).toBeNull();
    await store.init('SCH-000');
    expect(store.missing()).toBe(true);
  });

  it('shows offline and unavailable states and keeps rows stale on reread failure', async () => {
    let mode: 'ok' | 'network' | 'server' = 'ok';
    const { store } = setup(async (path, body) => {
      if (mode === 'network') throw new TypeError('Failed to fetch');
      if (mode === 'server') return Response.json({}, { status: 503 });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    mode = 'network';
    await store.refresh();
    expect(store.offline()).toBe(true);
    expect(store.stale()).toBe(false);
    expect(store.schedule()?.displayId).toBe('SCH-004');
    mode = 'server';
    await store.refresh();
    expect(store.offline()).toBe(false);
    expect(store.stale()).toBe(true);
    expect(store.error()).toBe('');
    expect(store.schedule()?.displayId).toBe('SCH-004');
  });

  it('shows unavailable when the first read returns 503', async () => {
    const { store } = setup(async () => Response.json({}, { status: 503 }));
    await store.init('SCH-004');
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(false);
    expect(store.error()).toBe('Schedule details are unavailable.');
  });

  it('opens the stream, rereads on job-changed, and closes on leave', async () => {
    vi.useFakeTimers();
    const { store, stream, requestMock } = setup();
    await store.init('SCH-004');
    expect(stream.listeners.has('job-changed')).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(3);
    stream.emit(
      'job-changed',
      JSON.stringify({
        type: 'job-changed',
        jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
        displayId: 'CMD-118',
        revision: 5,
        requestedBy: maya,
      }),
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(requestMock).toHaveBeenCalledTimes(6);
    store.leave();
    expect(stream.readyState).toBe(2);
  });

  it('resets for another schedule and drops a late answer', async () => {
    const pending: ((response: Response) => void)[] = [];
    const { store, requestMock } = setup(async (path) => {
      if (path === '/api/job-schedules/SCH-005')
        return new Promise<Response>((resolve) => pending.push(resolve));
      return defaultHandler()(path, undefined);
    });
    await store.init('SCH-004');
    expect(store.schedule()?.displayId).toBe('SCH-004');
    const second = store.init('SCH-005');
    expect(store.schedule()).toBeNull();
    expect(store.loading()).toBe(true);
    expect(store.runs()).toEqual([]);
    expect(store.targets()).toEqual([]);
    pending[0](
      Response.json({
        schedule: schedule({ displayId: 'SCH-005', runTime: '08:00' }),
      }),
    );
    await second;
    expect(store.loaded()).toBe(true);
    expect(store.schedule()?.displayId).toBe('SCH-005');
    expect(requestMock).toHaveBeenCalledWith('/api/job-schedules/SCH-005');
  });

  it('resets when another person signs in and ignores the last person rows', async () => {
    const pending: ((response: Response) => void)[] = [];
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(maya),
    );
    const { store } = setup(async (path) => {
      if (path === '/api/job-schedules/SCH-004')
        return new Promise<Response>((resolve) => pending.push(resolve));
      return defaultHandler()(path, undefined);
    }, session);
    TestBed.tick();
    const init = store.init('SCH-004');
    pending[0](Response.json({ schedule: schedule() }));
    await init;
    expect(store.loaded()).toBe(true);

    session.set(null);
    TestBed.tick();
    session.set(sessionFor(alex));
    TestBed.tick();
    expect(store.schedule()).toBeNull();
    expect(store.loaded()).toBe(false);
    // Resume issues a fresh schedule read; resolve it for the new person.
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1](
      Response.json({
        schedule: schedule({
          displayId: 'SCH-007',
          createdBy: { id: alex, displayName: 'Alex Rivera' },
        }),
      }),
    );
    await vi.waitFor(() => expect(store.loaded()).toBe(true));
    expect(store.schedule()?.displayId).toBe('SCH-007');
  });

  it('drops a held older read after a confirmed pause', async () => {
    let reads = 0;
    let release: ((response: Response) => void) | null = null;
    const { store } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004') {
        reads += 1;
        if (reads === 2)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return Response.json({ schedule: schedule() });
      }
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    const reread = store.refresh();
    await vi.waitFor(() => expect(release).not.toBeNull());
    expect(await store.toggle(true)).toEqual({ status: 'confirmed' });
    expect(store.schedule()?.status).toBe('paused');
    release!(Response.json({ schedule: schedule() }));
    await reread;
    expect(store.schedule()?.status).toBe('paused');
  });

  it('drops a held older read after a confirmed timing change', async () => {
    let reads = 0;
    let release: ((response: Response) => void) | null = null;
    const { store } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004') {
        reads += 1;
        if (reads === 2)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return Response.json({ schedule: schedule() });
      }
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    const reread = store.refresh();
    await vi.waitFor(() => expect(release).not.toBeNull());
    const body: JobScheduleBody = {
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    };
    expect(await store.change(body)).toEqual({ status: 'confirmed' });
    expect(store.schedule()?.runTime).toBe('07:00');
    release!(Response.json({ schedule: schedule() }));
    await reread;
    expect(store.schedule()?.runTime).toBe('07:00');
  });

  it('still publishes an ordinary held live reread', async () => {
    let reads = 0;
    let release: ((response: Response) => void) | null = null;
    const { store } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004') {
        reads += 1;
        if (reads === 2)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return Response.json({ schedule: schedule() });
      }
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    const reread = store.refresh();
    await vi.waitFor(() => expect(release).not.toBeNull());
    release!(Response.json({ schedule: schedule({ runTime: '08:15' }) }));
    await reread;
    expect(store.schedule()?.runTime).toBe('08:15');
  });

  it.each([
    ['malformed JSON', () => new Response('not json', { status: 200 })],
    [
      'schema-invalid JSON',
      () => Response.json({ schedule: { displayId: 'SCH-004' } }),
    ],
    ['a null schedule', () => Response.json({ schedule: null })],
  ])(
    'treats a change answer with %s as unconfirmed',
    async (_label, answer) => {
      const { store } = setup(async (path, body) => {
        if (path.endsWith('/schedule/change')) return answer();
        return defaultHandler()(path, body);
      });
      await store.init('SCH-004');
      const body: JobScheduleBody = {
        frequency: 'weekly',
        weekdays: [5],
        weekInterval: 2,
        runTime: '07:00',
        timeZone: 'America/New_York',
        startDate: '2026-11-27',
      };
      expect(await store.change(body)).toEqual({
        status: 'unconfirmed',
        message: scheduleUnconfirmedMessage('change'),
      });
      expect(store.schedule()?.runTime).toBe('06:00');
      expect(store.stale()).toBe(true);
      expect(store.busy()).toBe(false);
    },
  );

  it('treats a malformed pause acknowledgment as unconfirmed', async () => {
    const { store } = setup(async (path, body) => {
      if (path.endsWith('/schedule/pause'))
        return new Response('not json', { status: 200 });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(await store.toggle(true)).toEqual({
      status: 'unconfirmed',
      message: scheduleUnconfirmedMessage('toggle'),
    });
    expect(store.schedule()?.status).toBe('active');
    expect(store.stale()).toBe(true);
  });

  it('rejects an answer for another schedule without replacing the page', async () => {
    const { store } = setup(async (path, body) => {
      if (path.endsWith('/schedule/pause'))
        return Response.json({ schedule: schedule({ displayId: 'SCH-005' }) });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(await store.toggle(true)).toEqual({
      status: 'unconfirmed',
      message: scheduleUnconfirmedMessage('toggle'),
    });
    expect(store.schedule()?.displayId).toBe('SCH-004');
    expect(store.schedule()?.status).toBe('active');
  });

  it('returns ignored for a delete answer after the page left', async () => {
    const { store } = setup();
    await store.init('SCH-004');
    store.leave();
    expect(await store.remove()).toEqual({ status: 'ignored' });
  });

  it('advances the observation time on each accepted schedule read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T15:00:00.000Z'));
    const { store } = setup();
    await store.init('SCH-004');
    expect(store.observedAt().toISOString()).toBe('2026-12-17T15:00:00.000Z');
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    await store.refresh();
    expect(store.observedAt().toISOString()).toBe('2026-12-26T12:00:00.000Z');
  });

  it.each([
    {
      name: 'pause',
      suffix: '/schedule/pause',
      call: (store: ScheduleDetailStore) => store.toggle(true),
    },
    {
      name: 'resume',
      suffix: '/schedule/resume',
      call: (store: ScheduleDetailStore) => store.toggle(false),
    },
    {
      name: 'change',
      suffix: '/schedule/change',
      call: (store: ScheduleDetailStore) =>
        store.change({
          frequency: 'weekly',
          weekdays: [5],
          weekInterval: 2,
          runTime: '07:15',
          timeZone: 'America/New_York',
          startDate: '2026-11-27',
        }),
    },
    {
      name: 'delete',
      suffix: '/schedule/delete',
      call: (store: ScheduleDetailStore) => store.remove(),
    },
  ])(
    'rereads after a 403 on $name and keeps the server canManage answer',
    async ({ suffix, call }) => {
      for (const canManage of [false, true]) {
        TestBed.resetTestingModule();
        const { store, requestMock } = setup(async (path, body) => {
          if (path.startsWith('/api/jobs/CMD-118/executions'))
            return runsAnswer();
          if (path.startsWith('/api/jobs/CMD-118/targets'))
            return targetsAnswer();
          if (path === '/api/job-schedules/SCH-004')
            return Response.json({ schedule: schedule({ canManage }) });
          if (path.endsWith(suffix))
            return Response.json({ reason: 'forbidden' }, { status: 403 });
          return defaultHandler()(path, body);
        });
        await store.init('SCH-004');
        requestMock.mockClear();
        expect(await call(store)).toEqual({
          status: 'error',
          message: 'You can no longer change this schedule.',
        });
        // The refused write, then the schedule read with its two row reads.
        expect(requestMock).toHaveBeenCalledTimes(4);
        expect(store.schedule()?.canManage).toBe(canManage);
        expect(store.missing()).toBe(false);
        expect(store.busy()).toBe(false);
      }
    },
  );

  it('waits for a queued reread after a 403 before the write returns', async () => {
    let releaseRuns: (response: Response) => void = () => undefined;
    let holdRuns = true;
    let runsRequested = false;
    let pausePosted = false;
    let allowed = true;
    const { store } = setup(async (path) => {
      if (path === '/api/job-schedules/SCH-004')
        return Response.json({ schedule: schedule({ canManage: allowed }) });
      if (path.startsWith('/api/jobs/CMD-118/executions')) {
        if (holdRuns) {
          runsRequested = true;
          return new Promise<Response>((resolve) => {
            releaseRuns = resolve;
          });
        }
        return runsAnswer();
      }
      if (path.startsWith('/api/jobs/CMD-118/targets')) return targetsAnswer();
      if (path.endsWith('/schedule/pause')) {
        pausePosted = true;
        return Response.json({ reason: 'forbidden' }, { status: 403 });
      }
      return defaultHandler()(path, undefined);
    });
    const init = store.init('SCH-004');
    await vi.waitFor(() => expect(runsRequested).toBe(true));
    expect(store.schedule()?.canManage).toBe(true);
    allowed = false;

    const toggle = store.toggle(true);
    await vi.waitFor(() => expect(pausePosted).toBe(true));
    let finished = false;
    void toggle.then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    // The reread is queued behind the held runs read; the write has not returned yet.
    expect(finished).toBe(false);
    holdRuns = false;
    releaseRuns(runsAnswer());
    expect(await toggle).toEqual({
      status: 'error',
      message: 'You can no longer change this schedule.',
    });
    expect(finished).toBe(true);
    expect(store.schedule()?.canManage).toBe(false);
    await init;
  });

  it('shows the 404 sentence after a refused write and replaces the page when the reread is 404', async () => {
    let lost = false;
    const { store, requestMock } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004')
        return lost
          ? Response.json({ reason: 'schedule-not-found' }, { status: 404 })
          : Response.json({ schedule: schedule() });
      if (path.endsWith('/schedule/pause')) {
        lost = true;
        return Response.json({ reason: 'schedule-not-found' }, { status: 404 });
      }
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    requestMock.mockClear();
    expect(await store.toggle(true)).toEqual({
      status: 'error',
      message: 'This schedule no longer exists.',
    });
    // The refused write and the schedule read; no row read follows the lost page.
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(store.missing()).toBe(true);
    expect(store.schedule()).toBeNull();
    expect(store.runs()).toEqual([]);
    expect(store.runsError()).toBe('');
    expect(store.targets()).toEqual([]);
    expect(store.targetsError()).toBe('');
  });

  it('treats a 404 of /executions as a lost view with no rows or retry', async () => {
    const { store, requestMock } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004')
        return Response.json({ schedule: schedule() });
      if (path.startsWith('/api/jobs/CMD-118/executions'))
        return Response.json({ reason: 'job-not-found' }, { status: 404 });
      if (path.startsWith('/api/jobs/CMD-118/targets')) return targetsAnswer();
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(store.missing()).toBe(true);
    expect(store.schedule()).toBeNull();
    expect(store.runs()).toEqual([]);
    expect(store.runsError()).toBe('');
    expect(store.targets()).toEqual([]);
    expect(store.targetsError()).toBe('');
    expect(store.error()).toBe('');
    // The schedule read and the executions read; the targets read never starts.
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('treats a 404 of /targets as a lost view and clears the loaded runs', async () => {
    const { store, requestMock } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004')
        return Response.json({ schedule: schedule() });
      if (path.startsWith('/api/jobs/CMD-118/executions')) return runsAnswer();
      if (path.startsWith('/api/jobs/CMD-118/targets'))
        return Response.json({ reason: 'job-not-found' }, { status: 404 });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(store.missing()).toBe(true);
    expect(store.schedule()).toBeNull();
    expect(store.runs()).toEqual([]);
    expect(store.runsError()).toBe('');
    expect(store.targets()).toEqual([]);
    expect(store.targetsError()).toBe('');
    expect(requestMock).toHaveBeenCalledTimes(3);
  });

  it('clears every field of the schedule when the page read answers 404', async () => {
    let lost = false;
    const { store, requestMock } = setup(async (path, body) => {
      if (path === '/api/job-schedules/SCH-004')
        return lost
          ? Response.json({ reason: 'schedule-not-found' }, { status: 404 })
          : Response.json({ schedule: schedule() });
      return defaultHandler()(path, body);
    });
    await store.init('SCH-004');
    expect(store.schedule()?.displayId).toBe('SCH-004');
    expect(store.runs()).toHaveLength(2);
    lost = true;
    requestMock.mockClear();
    await store.refresh();
    expect(store.missing()).toBe(true);
    expect(store.schedule()).toBeNull();
    expect(store.runs()).toEqual([]);
    expect(store.runsMatching()).toBe(0);
    expect(store.runsError()).toBe('');
    expect(store.targets()).toEqual([]);
    expect(store.targetsMatching()).toBe(0);
    expect(store.targetsNextCursor()).toBeNull();
    expect(store.targetsError()).toBe('');
    expect(store.error()).toBe('');
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});
