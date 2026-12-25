import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { JobPerson, JobSummary } from '@campus/application-contracts';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  JOBS_PAGE_SIZE,
  JobsStore,
  jobsActivityReadable,
  jobsReadable,
} from './jobs.store';
import type { JobEventSource } from './jobs.store';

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
  expiresAt: '2026-10-20T12:00:00.000Z',
});

const job = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 1,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Maya Chen',
  },
  createdAt: '2026-10-19T12:00:00.000Z',
  startedAt: '2026-10-19T12:00:00.000Z',
  finishedAt: null,
  progress: {
    total: 48,
    succeeded: 36,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 12,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
  ...overrides,
});

const list = (
  jobs: JobSummary[],
  nextCursor: string | null = null,
  matching = jobs.length,
) =>
  Response.json({
    jobs,
    matching,
    nextCursor,
    observedAt: '2026-10-19T12:01:00.000Z',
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
  ) {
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
  request: (path: string) => Promise<Response> = async () => list([job()]),
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor(maya),
  ),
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
  const store = TestBed.inject(JobsStore);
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

describe('jobsReadable', () => {
  const auth = (
    grants: { action: string; scope?: { kind: string } }[] | null,
    phase = 3,
  ) =>
    ({
      metadata: () => ({ phase }),
      session: () =>
        grants === null
          ? null
          : {
              identity: {
                grants,
                assetCoverage: ASSET_ACTIONS.filter((action) =>
                  grants.some((grant) => grant.action === action),
                ).map((action) => ({ action, coverage: 'all' as const })),
              },
            },
      can: (action: string, resource: { kind: string }) =>
        phase === 3 &&
        (grants ?? []).some(
          (grant) =>
            grant.action === action && grant.scope?.kind === resource.kind,
        ),
    }) as unknown as InstanceType<typeof AuthStore>;

  it('shows Jobs to a jobs:read holder', () => {
    expect(jobsReadable(auth([{ action: 'jobs:read' }]))).toBe(true);
  });

  it('shows Jobs to a devices:read holder', () => {
    expect(jobsReadable(auth([{ action: 'devices:read' }]))).toBe(true);
  });

  it('shows Jobs to a jobs:manage holder', () => {
    expect(jobsReadable(auth([{ action: 'jobs:manage' }]))).toBe(true);
  });

  it('shows Jobs to a users:read holder', () => {
    // Owner ruling 2026-12-13: a Users reader opens the Jobs entry, the list, and its own job.
    expect(jobsReadable(auth([{ action: 'users:read' }]))).toBe(true);
  });

  it('shows Jobs to an audit:read holder at platform scope', () => {
    expect(
      jobsReadable(
        auth([{ action: 'audit:read', scope: { kind: 'platform' } }]),
      ),
    ).toBe(true);
  });

  it('shows Jobs to no one for an audit:read grant outside platform scope', () => {
    expect(
      jobsReadable(
        auth([{ action: 'audit:read', scope: { kind: 'district' } }]),
      ),
    ).toBe(false);
  });

  it('keeps the activity menu on the Jobs gate', () => {
    // The seen marker of that menu writes through cc.job_reader, so a Users reader stays out.
    expect(jobsActivityReadable(auth([{ action: 'users:read' }]))).toBe(false);
    expect(jobsActivityReadable(auth([{ action: 'jobs:read' }]))).toBe(true);
    expect(
      jobsActivityReadable(
        auth([{ action: 'audit:read', scope: { kind: 'platform' } }]),
      ),
    ).toBe(false);
  });

  it('hides Jobs without either action', () => {
    expect(jobsReadable(auth([{ action: 'schools:read' }]))).toBe(false);
  });

  it('hides Jobs before phase 3', () => {
    expect(jobsReadable(auth([{ action: 'jobs:read' }], 1))).toBe(false);
  });
});

it('keeps the schedule display ID of a scheduled job row', async () => {
  const { store } = setup(async () =>
    list([job({ schedule: { displayId: 'SCH-004' } })]),
  );
  await store.init();
  expect(store.page()?.jobs[0]?.schedule?.displayId).toBe('SCH-004');
});

it('opens the Jobs stream and reads the first page without a filter', async () => {
  const { store, stream, requestMock } = setup();
  await store.init();
  expect(stream.listeners.has('job-changed')).toBe(true);
  expect(requestMock).toHaveBeenCalledWith(`/api/jobs?limit=${JOBS_PAGE_SIZE}`);
  expect(store.loading()).toBe(false);
  expect(store.loaded()).toBe(true);
  expect(store.page()?.jobs).toHaveLength(1);
  expect(store.offline()).toBe(false);
  expect(store.error()).toBe('');
});

it('maps each filter to the server query and starts a new page', async () => {
  const { store, requestMock } = setup();
  await store.init();
  store.setFilters([
    { field: 'status', values: ['needs-review'] },
    {
      field: 'requestedBy',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Maya Chen',
    },
  ]);
  await vi.waitFor(() => expect(requestMock).toHaveBeenCalledTimes(2));
  const path = requestMock.mock.calls[1][0];
  const params = new URLSearchParams(path.split('?')[1]);
  expect(params.get('status')).toBe('needs-review');
  expect(params.get('requestedBy')).toBe(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  );
  expect(params.get('cursor')).toBeNull();
  expect(store.pageIndex()).toBe(0);
});

it('pages with the API cursor and returns with Previous', async () => {
  const { store, requestMock } = setup(async (path) =>
    path.includes('cursor=cursor-2')
      ? list([job({ displayId: 'UPD-002' })], null, 2)
      : list([job()], 'cursor-2', 2),
  );
  await store.init();
  expect(store.hasNext()).toBe(true);
  store.next();
  await vi.waitFor(() =>
    expect(store.page()?.jobs[0].displayId).toBe('UPD-002'),
  );
  expect(
    requestMock.mock.calls.some(([path]) => path.includes('cursor=cursor-2')),
  ).toBe(true);
  expect(store.hasPrevious()).toBe(true);
  expect(store.hasNext()).toBe(false);
  store.previous();
  await vi.waitFor(() =>
    expect(store.page()?.jobs[0].displayId).toBe('UPD-014'),
  );
  expect(store.pageIndex()).toBe(0);
});

it('serializes Next and Previous while a cursor read is held', async () => {
  const held: ((response: Response) => void)[] = [];
  const { store, requestMock } = setup((path) =>
    path.includes('cursor=')
      ? new Promise<Response>((resolve) => held.push(resolve))
      : Promise.resolve(list([job()], 'cursor-2', 51)),
  );
  await store.init();
  expect(store.hasNext()).toBe(true);

  store.next();
  await flush();
  expect(store.reading()).toBe(true);
  expect(store.pageIndex()).toBe(1);
  // A repeated Next and a Previous wait for the read in flight.
  store.next();
  store.previous();
  expect(store.pageIndex()).toBe(1);
  expect(store.shownIndex()).toBe(0);
  expect(
    requestMock.mock.calls.filter(([path]) => path.includes('cursor=cursor-2')),
  ).toHaveLength(1);

  held[0](list([job({ displayId: 'UPD-002' })], null, 51));
  await vi.waitFor(() => {
    expect(store.shownIndex()).toBe(1);
    expect(store.reading()).toBe(false);
  });
  expect(store.pageIndex()).toBe(1);
  expect(store.page()?.jobs[0].displayId).toBe('UPD-002');
  expect(store.hasPrevious()).toBe(true);
  expect(store.hasNext()).toBe(false);
  // Rows 51–51 of 51: the shown page, not the requested one, sets the range.
  expect(JOBS_PAGE_SIZE * store.shownIndex() + 1).toBe(51);

  store.previous();
  await vi.waitFor(() => {
    expect(store.shownIndex()).toBe(0);
    expect(store.reading()).toBe(false);
  });
  expect(store.pageIndex()).toBe(0);
  expect(requestMock.mock.calls.at(-1)?.[0]).toBe(
    `/api/jobs?limit=${JOBS_PAGE_SIZE}`,
  );
});

it('keeps the shown page and cursor when a paging read fails', async () => {
  let fail = true;
  const { store, requestMock } = setup(async (path) =>
    path.includes('cursor=')
      ? fail
        ? new Response(null, { status: 500 })
        : list([job({ displayId: 'UPD-002' })], null, 51)
      : list([job()], 'cursor-2', 51),
  );
  await store.init();

  store.next();
  await vi.waitFor(() => expect(store.stale()).toBe(true));
  expect(store.page()?.jobs[0].displayId).toBe('UPD-014');
  expect(store.shownIndex()).toBe(0);
  expect(store.pageIndex()).toBe(1);
  expect(store.hasPrevious()).toBe(false);
  expect(store.hasNext()).toBe(true);

  fail = false;
  store.next();
  await vi.waitFor(() => {
    expect(store.shownIndex()).toBe(1);
    expect(store.reading()).toBe(false);
  });
  expect(
    requestMock.mock.calls.filter(([path]) => path.includes('cursor=cursor-2')),
  ).toHaveLength(2);
  expect(store.page()?.jobs[0].displayId).toBe('UPD-002');

  store.previous();
  await vi.waitFor(() => expect(store.shownIndex()).toBe(0));
  expect(store.pageIndex()).toBe(0);
});

it('ignores an event at the held revision and reads above it after 250 ms', async () => {
  vi.useFakeTimers();
  const { store, stream, requestMock } = setup();
  await store.init();
  await flush();
  const before = requestMock.mock.calls.length;
  stream.emit(
    'job-changed',
    new MessageEvent('job-changed', {
      data: JSON.stringify({
        type: 'job-changed',
        jobId: job().jobId,
        displayId: 'UPD-014',
        revision: 1,
        requestedBy: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(requestMock).toHaveBeenCalledTimes(before);
  stream.emit(
    'job-changed',
    new MessageEvent('job-changed', {
      data: JSON.stringify({
        type: 'job-changed',
        jobId: job().jobId,
        displayId: 'UPD-014',
        revision: 2,
        requestedBy: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    }),
  );
  await vi.advanceTimersByTimeAsync(249);
  expect(requestMock).toHaveBeenCalledTimes(before);
  await vi.advanceTimersByTimeAsync(1);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 1);
});

it('marks the reader dirty on every stream open', async () => {
  vi.useFakeTimers();
  const { store, stream, requestMock } = setup();
  await store.init();
  await flush();
  const before = requestMock.mock.calls.length;
  stream.emit('open');
  await vi.advanceTimersByTimeAsync(250);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 1);
});

it('keeps the last received state and marks the page offline after a failed read', async () => {
  let offline = false;
  const { store } = setup(async () => {
    if (offline) throw new Error('offline');
    return list([job()]);
  });
  await store.init();
  offline = true;
  await store.refresh();
  expect(store.offline()).toBe(true);
  expect(store.page()?.jobs).toHaveLength(1);
  expect(store.stale()).toBe(false);
});

it('shows unavailable when the first read fails without rows', async () => {
  const { store } = setup(async () => {
    throw new Error('offline');
  });
  await store.init();
  expect(store.loading()).toBe(false);
  expect(store.page()).toBeNull();
  expect(store.error()).toBe('Job status is unavailable.');
  expect(store.offline()).toBe(true);
});

it('retries a failed read after 5 s', async () => {
  vi.useFakeTimers();
  let fail = false;
  const { store, stream, requestMock } = setup(async () => {
    if (fail) throw new Error('network');
    return list([job()]);
  });
  await store.init();
  await flush();
  fail = true;
  const before = requestMock.mock.calls.length;
  stream.emit(
    'job-changed',
    new MessageEvent('job-changed', {
      data: JSON.stringify({
        type: 'job-changed',
        jobId: job().jobId,
        displayId: 'UPD-014',
        revision: 2,
        requestedBy: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    }),
  );
  await vi.advanceTimersByTimeAsync(250);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 1);
  await vi.advanceTimersByTimeAsync(4999);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 1);
  await vi.advanceTimersByTimeAsync(1);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 2);
});

it('reads requesters for the actor autocomplete', async () => {
  const requesters: JobPerson[] = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Maya Chen',
    },
  ];
  const { store, requestMock } = setup(async () =>
    Response.json({ requesters }),
  );
  await expect(store.requesters('May')).resolves.toEqual(requesters);
  expect(requestMock).toHaveBeenCalledWith(
    '/api/jobs/requesters?query=May&limit=20',
  );
});

it('clears one person jobs before another person held read lands', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(maya),
  );
  const pending: ((response: Response) => void)[] = [];
  const { store } = setup(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
    session,
  );
  TestBed.tick();
  const init = store.init();
  await flush();
  pending[0](list([job()]));
  await init;
  expect(store.page()?.jobs).toHaveLength(1);
  expect(store.loaded()).toBe(true);

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(alex));
  TestBed.tick();
  // The previous person's rows are gone before the new read answers.
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.loading()).toBe(true);
  expect(pending).toHaveLength(2);

  pending[1](list([job({ displayId: 'UPD-101' })]));
  await vi.waitFor(() => expect(store.loaded()).toBe(true));
  expect(store.page()?.jobs[0].displayId).toBe('UPD-101');
});

it('shows unavailable instead of the previous person rows when the next read fails', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(maya),
  );
  let fail = false;
  const { store } = setup(
    async () => (fail ? new Response(null, { status: 500 }) : list([job()])),
    session,
  );
  TestBed.tick();
  await store.init();
  expect(store.page()?.jobs).toHaveLength(1);

  fail = true;
  session.set(null);
  TestBed.tick();
  session.set(sessionFor(alex));
  TestBed.tick();
  await vi.waitFor(() => expect(store.loading()).toBe(false));
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.stale()).toBe(false);
  expect(store.error()).toBe('Job status is unavailable.');
});

it('rejects a late answer for the previous person', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(maya),
  );
  const pending: ((response: Response) => void)[] = [];
  const { store } = setup(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
    session,
  );
  TestBed.tick();
  const init = store.init();
  await flush();
  expect(pending).toHaveLength(1);

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(alex));
  TestBed.tick();
  expect(store.page()).toBeNull();

  // The previous person's read answers after the next person signed in.
  pending[0](list([job()]));
  await flush();
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.loading()).toBe(true);
  expect(pending).toHaveLength(2);

  pending[1](list([job({ displayId: 'UPD-101' })]));
  await vi.waitFor(() => expect(store.loaded()).toBe(true));
  expect(store.page()?.jobs[0].displayId).toBe('UPD-101');
  await init;
});

it('keeps the state while the same person resumes', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(maya),
  );
  const { store, requestMock } = setup(undefined, session);
  TestBed.tick();
  await store.init();
  const reads = requestMock.mock.calls.length;

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(maya));
  TestBed.tick();
  expect(store.page()?.jobs).toHaveLength(1);
  expect(store.loaded()).toBe(true);
  expect(requestMock).toHaveBeenCalledTimes(reads);
});

it('leaves the page and stops the stream', async () => {
  const { store, stream } = setup();
  await store.init();
  store.leave();
  expect(stream.readyState).toBe(2);
});
