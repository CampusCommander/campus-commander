import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userImportChangeRowsPageSchema,
  userImportChangeRowsQuerySchema,
  type JobAccountRow,
  type JobAccountRowsPage,
  type JobAttributeRow,
  type JobCategoryRow,
  type JobDetail,
  type JobOperation,
  type JobOperationsPage,
  type UserImportChangeRow,
  type UserImportChangeRowsPage,
} from '@campus/application-contracts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { JobDetailStore } from './job-detail.store';
import { ACCOUNT_JOB_ACTIONS } from './job-fields';
import type { JobEventSource } from './job-stream';

const jobId = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};

const detail = (overrides: Partial<JobDetail> = {}): JobDetail => ({
  jobId,
  displayId: 'UPD-006',
  revision: 4,
  action: 'update-device-annotations',
  status: 'needs-review',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 6 },
  requestedBy: person,
  createdAt: '2026-10-19T10:31:00.000Z',
  startedAt: '2026-10-19T10:31:00.000Z',
  finishedAt: '2026-10-19T10:36:02.000Z',
  progress: {
    total: 6,
    succeeded: 4,
    failed: 1,
    unknown: 1,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  cancelRequest: null,
  failure: null,
  confirmedBy: person,
  previewDisplayId: 'PV-006',
  changes: [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ],
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: ['/School A'],
  canCancel: false,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: '2026-10-19T10:36:00.000Z',
    failed: { count: 1, operations: [] },
    unknown: { count: 1, operations: [] },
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
  ...overrides,
});

const operation = (overrides: Partial<JobOperation> = {}): JobOperation => ({
  operationId: 'UPD-006-6',
  deviceId: 'synthetic-device-6',
  serialNumber: 'C0A1-7F84',
  orgUnitPath: '/School A',
  field: 'annotatedLocation',
  operation: 'replace',
  baselineValue: 'Science wing',
  requestedValue: 'North lab',
  outcome: 'unknown',
  outcomeReason: null,
  googleStatus: null,
  googleReason: null,
  observedValue: null,
  verifiedBy: null,
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: '2026-10-19T10:36:00.000Z',
  ...overrides,
});

const operationsPage = (
  operations: JobOperation[] = [operation()],
  nextCursor: string | null = null,
): JobOperationsPage => ({ operations, nextCursor });

/** A status job fixture. The display ID follows the route under test. */
const statusDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
  detail({
    displayId: 'STS-002',
    action: 'disable-devices',
    statusAction: 'disable',
    changes: null,
    ...overrides,
  });

/** The unknown status operation that Reconcile acts on. */
const statusOperation = (overrides: Partial<JobOperation> = {}): JobOperation =>
  operation({
    operationId: 'STS-002-2',
    field: null,
    operation: 'disable',
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    ...overrides,
  });

const sessionFor = (id: string) => ({
  identity: {
    id,
    displayName: 'District Admin',
    permissionVersion: 1,
    permissions: [],
    grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
    preferences: { theme: 'light', navigationCollapsed: false },
  },
  csrfToken: 'a'.repeat(64),
  expiresAt: '2026-10-20T12:00:00.000Z',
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
  request: (path: string, body?: unknown) => Promise<Response> = async (
    path,
  ) =>
    path.includes('/operations')
      ? Response.json(operationsPage())
      : Response.json(detail()),
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor(person.id),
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
  const store = TestBed.inject(JobDetailStore);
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

it('reads the job, Latest activity, and the first operations page', async () => {
  const { store, stream, requestMock } = setup();
  await store.init('UPD-006');
  expect(stream.listeners.has('job-changed')).toBe(true);
  expect(requestMock.mock.calls[0][0]).toBe('/api/jobs/UPD-006');
  expect(requestMock.mock.calls[1][0]).toBe(
    '/api/jobs/UPD-006/operations?limit=6',
  );
  expect(store.job()?.displayId).toBe('UPD-006');
  expect(store.operations()).toHaveLength(1);
  expect(store.loading()).toBe(false);
  expect(store.loaded()).toBe(true);
  expect(store.error()).toBe('');
});

it('reads with attention=true and clears it again', async () => {
  const { store, requestMock } = setup();
  await store.init('UPD-006');
  requestMock.mockClear();
  store.setAttention(true);
  await vi.waitFor(() => expect(store.reading()).toBe(false));
  expect(requestMock.mock.calls[1][0]).toBe(
    '/api/jobs/UPD-006/operations?attention=true&limit=6',
  );
  expect(store.attention()).toBe(true);
  expect(store.operations()).toHaveLength(1);

  requestMock.mockClear();
  store.setAttention(false);
  await vi.waitFor(() => expect(store.reading()).toBe(false));
  expect(requestMock.mock.calls[1][0]).toBe(
    '/api/jobs/UPD-006/operations?limit=6',
  );
});

it('pages with the operations cursor and back', async () => {
  const { store, requestMock } = setup(async (path) => {
    if (!path.includes('/operations')) return Response.json(detail());
    return path.includes('cursor=6')
      ? Response.json(
          operationsPage([operation({ operationId: 'UPD-006-12' })], null),
        )
      : Response.json(operationsPage([operation()], '6'));
  });
  await store.init('UPD-006');
  expect(store.hasNext()).toBe(true);
  expect(store.hasPrevious()).toBe(false);

  store.next();
  await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
  expect(
    requestMock.mock.calls.some(([path]) => path.includes('cursor=6')),
  ).toBe(true);
  expect(store.operations()[0].operationId).toBe('UPD-006-12');
  expect(store.hasPrevious()).toBe(true);
  expect(store.hasNext()).toBe(false);

  store.previous();
  await vi.waitFor(() => expect(store.shownIndex()).toBe(0));
  expect(store.operations()[0].operationId).toBe('UPD-006-6');
});

it('ignores another job event and reads on a higher revision after 250 ms', async () => {
  vi.useFakeTimers();
  const { store, stream, requestMock } = setup();
  await store.init('UPD-006');
  await flush();
  const before = requestMock.mock.calls.length;

  stream.emit(
    'job-changed',
    new MessageEvent('job-changed', {
      data: JSON.stringify({
        type: 'job-changed',
        jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
        displayId: 'UPD-007',
        revision: 9,
        requestedBy: person.id,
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
        jobId,
        displayId: 'UPD-006',
        revision: 4,
        requestedBy: person.id,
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
        jobId,
        displayId: 'UPD-006',
        revision: 5,
        requestedBy: person.id,
      }),
    }),
  );
  await vi.advanceTimersByTimeAsync(249);
  expect(requestMock).toHaveBeenCalledTimes(before);
  await vi.advanceTimersByTimeAsync(1);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 2);
});

it('reads on every stream open', async () => {
  vi.useFakeTimers();
  const { store, stream, requestMock } = setup();
  await store.init('UPD-006');
  await flush();
  const before = requestMock.mock.calls.length;
  stream.emit('open');
  await vi.advanceTimersByTimeAsync(250);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 2);
});

it('keeps the job visible when the operations read fails', async () => {
  const { store } = setup(async (path) =>
    path.includes('/operations')
      ? new Response(null, { status: 500 })
      : Response.json(detail()),
  );
  await store.init('UPD-006');
  expect(store.job()?.displayId).toBe('UPD-006');
  expect(store.loaded()).toBe(true);
  expect(store.operations()).toHaveLength(0);
  expect(store.operationsError()).toBe('Operation results are unavailable.');
  expect(store.stale()).toBe(false);
  store.leave();
});

it('shows the missing state for a 404 job and stops reading', async () => {
  vi.useFakeTimers();
  const { store, requestMock } = setup(
    async () => new Response(null, { status: 404 }),
  );
  await store.init('UPD-006');
  await flush();
  expect(store.missing()).toBe(true);
  expect(store.job()).toBeNull();
  expect(store.loading()).toBe(false);
  expect(store.error()).toBe('');
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(1);
});

it('keeps the last job state and marks it offline after a network failure', async () => {
  vi.useFakeTimers();
  let offline = false;
  const { store } = setup(async (path) => {
    if (offline) throw new Error('offline');
    return path.includes('/operations')
      ? Response.json(operationsPage())
      : Response.json(detail());
  });
  await store.init('UPD-006');
  await flush();
  offline = true;
  await store.refresh();
  expect(store.offline()).toBe(true);
  expect(store.stale()).toBe(false);
  expect(store.job()?.displayId).toBe('UPD-006');
  store.leave();
});

it('shows unavailable when the first job read fails', async () => {
  const { store } = setup(async () => {
    throw new Error('offline');
  });
  await store.init('UPD-006');
  expect(store.loading()).toBe(false);
  expect(store.missing()).toBe(false);
  expect(store.error()).toBe('Job details are unavailable.');
  expect(store.offline()).toBe(true);
  store.leave();
});

it('retries a failed read after 5 s', async () => {
  vi.useFakeTimers();
  let fail = true;
  const { store, requestMock } = setup(async (path) => {
    if (fail) throw new Error('network');
    return path.includes('/operations')
      ? Response.json(operationsPage())
      : Response.json(detail());
  });
  await store.init('UPD-006');
  await flush();
  const before = requestMock.mock.calls.length;
  fail = false;
  await vi.advanceTimersByTimeAsync(4999);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before);
  await vi.advanceTimersByTimeAsync(1);
  await flush();
  expect(requestMock).toHaveBeenCalledTimes(before + 2);
  expect(store.job()?.displayId).toBe('UPD-006');
});

describe('Reconcile', () => {
  it('marks the row as reconciling after a 202 and clears it on the next read', async () => {
    const { store } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 202 });
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    await store.reconcile(operation());
    expect(store.reconciling().has('UPD-006-6')).toBe(true);
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');
    expect(store.reconcileError()).toBe('');

    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.notice()).toBe('');
  });

  it('reconciles a disable operation through its numbered endpoint', async () => {
    const target = statusOperation();
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 202 });
      return path.includes('/operations')
        ? Response.json(operationsPage([target]))
        : Response.json(statusDetail());
    });
    await store.init('STS-002');
    requestMock.mockClear();
    await store.reconcile(target);
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/STS-002/operations/2/reconcile',
      {},
    );
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');
    expect(store.reconciling().has('STS-002-2')).toBe(true);
    expect(store.reconcileError()).toBe('');
  });

  it('reconciles a re-enable operation through its numbered endpoint', async () => {
    const target = statusOperation({
      operationId: 'STS-003-1',
      operation: 'reenable',
      baselineValue: 'DISABLED',
      requestedValue: 'ACTIVE',
    });
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 202 });
      return path.includes('/operations')
        ? Response.json(operationsPage([target]))
        : Response.json(
            statusDetail({
              displayId: 'STS-003',
              action: 'reenable-devices',
              statusAction: 'reenable',
            }),
          );
    });
    await store.init('STS-003');
    requestMock.mockClear();
    await store.reconcile(target);
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/STS-003/operations/1/reconcile',
      {},
    );
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');
    expect(store.reconciling().has('STS-003-1')).toBe(true);
  });

  it('reconciles a field-suffixed update operation through its numbered endpoint', async () => {
    // The API names one update row per device and field (addendum section 1).
    const target = operation({ operationId: 'UPD-006-4-annotatedLocation' });
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 202 });
      return path.includes('/operations')
        ? Response.json(operationsPage([target]))
        : Response.json(detail());
    });
    await store.init('UPD-006');
    requestMock.mockClear();
    await store.reconcile(target);
    expect(requestMock).toHaveBeenCalledWith(
      '/api/jobs/UPD-006/operations/4/reconcile',
      {},
    );
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');
    expect(store.reconciling().has('UPD-006-4-annotatedLocation')).toBe(true);
    expect(store.reconcileError()).toBe('');
  });

  it('does not reconcile a command operation', async () => {
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 202 });
      return path.includes('/operations')
        ? Response.json(operationsPage([statusOperation()]))
        : Response.json(statusDetail());
    });
    await store.init('STS-002');
    requestMock.mockClear();
    await store.reconcile(
      statusOperation({ operationId: 'CMD-001-2', operation: 'reboot' }),
    );
    expect(requestMock).not.toHaveBeenCalled();
    expect(store.reconcileError()).toBe(
      'Reconcile could not start. Try again.',
    );
    expect(store.reconciling().size).toBe(0);
  });

  it('reads the job again after a 409 operation-settled answer', async () => {
    let settled = false;
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) {
        settled = true;
        return Response.json({ reason: 'operation-settled' }, { status: 409 });
      }
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const before = requestMock.mock.calls.length;
    await store.reconcile(operation());
    expect(settled).toBe(true);
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.notice()).toBe(
      'The operation settled. Reading the job again.',
    );
    expect(requestMock.mock.calls.length).toBeGreaterThan(before + 1);
  });

  it('shows a permission message after a 403 answer', async () => {
    const { store } = setup(async (path, body) =>
      body !== undefined
        ? new Response(null, { status: 403 })
        : path.includes('/operations')
          ? Response.json(operationsPage())
          : Response.json(detail()),
    );
    await store.init('UPD-006');
    await store.reconcile(operation());
    expect(store.reconcileError()).toBe(
      'You do not have permission to reconcile this operation.',
    );
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
  });

  it('shows a message for an unexpected answer', async () => {
    const { store } = setup(async (path, body) =>
      body !== undefined
        ? new Response(null, { status: 500 })
        : path.includes('/operations')
          ? Response.json(operationsPage())
          : Response.json(detail()),
    );
    await store.init('UPD-006');
    await store.reconcile(operation());
    expect(store.reconcileError()).toBe(
      'Reconcile could not start. Try again.',
    );
  });

  it('shows an offline message when the request cannot reach the server', async () => {
    const { store } = setup(async (path, body) => {
      if (body !== undefined) throw new Error('offline');
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    await store.reconcile(operation());
    expect(store.reconcileError()).toBe(
      'Cannot reach Campus Commander. Reconcile did not start.',
    );
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
  });
});

it('leaves the page and stops the stream', async () => {
  const { store, stream } = setup();
  await store.init('UPD-006');
  store.leave();
  expect(stream.readyState).toBe(2);
});

describe('principal boundary', () => {
  const otherPerson = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('clears the previous person data before another person reads', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const pending: ((response: Response) => void)[] = [];
    const { store } = setup(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
      session,
    );
    TestBed.tick();
    const init = store.init('UPD-006');
    await flush();
    expect(pending).toHaveLength(1);
    pending[0](Response.json(detail()));
    await flush();
    pending[1](Response.json(operationsPage()));
    await init;
    expect(store.job()?.displayId).toBe('UPD-006');
    expect(store.operations()).toHaveLength(1);
    expect(store.loaded()).toBe(true);

    session.set(null);
    TestBed.tick();
    session.set(sessionFor(otherPerson));
    TestBed.tick();
    // The previous person's job, rows, and revision baseline are gone before the read.
    expect(store.job()).toBeNull();
    expect(store.operations()).toHaveLength(0);
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(true);
    expect(pending).toHaveLength(3);

    pending[2](new Response(null, { status: 500 }));
    await vi.waitFor(() => expect(store.loading()).toBe(false));
    expect(store.job()).toBeNull();
    expect(store.error()).toBe('Job details are unavailable.');
  });

  it('rejects the previous person held answer', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const pending: ((response: Response) => void)[] = [];
    const { store } = setup(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
      session,
    );
    TestBed.tick();
    const init = store.init('UPD-006');
    await flush();
    expect(pending).toHaveLength(1);

    session.set(null);
    TestBed.tick();
    session.set(sessionFor(otherPerson));
    TestBed.tick();
    expect(store.job()).toBeNull();

    // The previous person's detail answer arrives after the next person signed in.
    pending[0](Response.json(detail()));
    await flush();
    expect(store.job()).toBeNull();
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(true);
    expect(pending).toHaveLength(2);

    pending[1](new Response(null, { status: 500 }));
    await vi.waitFor(() => expect(store.loading()).toBe(false));
    expect(store.job()).toBeNull();
    await init;
  });

  it('keeps the state while the same person resumes', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const { store, requestMock } = setup(undefined, session);
    TestBed.tick();
    await store.init('UPD-006');
    const reads = requestMock.mock.calls.length;

    session.set(null);
    TestBed.tick();
    session.set(sessionFor(person.id));
    TestBed.tick();
    expect(store.job()?.displayId).toBe('UPD-006');
    expect(store.operations()).toHaveLength(1);
    // The resumed session rereads on the next stream open only.
    expect(requestMock.mock.calls.length).toBe(reads);
  });
});

describe('operations query boundary', () => {
  it('drops an unfiltered operations answer after attention changes', async () => {
    let hold = false;
    let failDetail = false;
    const pages: ((response: Response) => void)[] = [];
    const { store } = setup(async (path) => {
      if (path.includes('/operations')) {
        if (hold)
          return new Promise<Response>((resolve) => pages.push(resolve));
        return Response.json(operationsPage([operation()], '6'));
      }
      return failDetail
        ? new Response(null, { status: 500 })
        : Response.json(detail());
    });
    await store.init('UPD-006');
    expect(store.operations()).toHaveLength(1);
    expect(store.nextCursor()).toBe('6');

    hold = true;
    const refreshing = store.refresh();
    await flush();
    expect(pages).toHaveLength(1);

    store.setAttention(true);
    failDetail = true;
    pages[0](Response.json(operationsPage([operation()], '6')));
    await refreshing;
    await vi.waitFor(() => expect(store.reading()).toBe(false));

    // The obsolete answer does not restore the unfiltered rows or its cursor.
    expect(store.attention()).toBe(true);
    expect(store.operations()).toHaveLength(0);
    expect(store.nextCursor()).toBeNull();
    expect(store.shownIndex()).toBe(0);
    expect(store.job()?.displayId).toBe('UPD-006');
    expect(store.stale()).toBe(true);
  });

  it('does not restore the old page index or cursor after attention changes', async () => {
    let hold = false;
    let failDetail = false;
    const pages: ((response: Response) => void)[] = [];
    const { store } = setup(async (path) => {
      if (path.includes('/operations')) {
        if (hold)
          return new Promise<Response>((resolve) => pages.push(resolve));
        return path.includes('cursor=6')
          ? Response.json(
              operationsPage([operation({ operationId: 'UPD-006-7' })], null),
            )
          : Response.json(operationsPage([operation()], '6'));
      }
      return failDetail
        ? new Response(null, { status: 500 })
        : Response.json(detail());
    });
    await store.init('UPD-006');
    store.next();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
    expect(store.hasPrevious()).toBe(true);

    hold = true;
    const refreshing = store.refresh();
    await flush();
    expect(pages).toHaveLength(1);
    store.setAttention(true);
    failDetail = true;
    pages[0](
      Response.json(
        operationsPage([operation({ operationId: 'UPD-006-7' })], null),
      ),
    );
    await refreshing;
    await vi.waitFor(() => expect(store.reading()).toBe(false));

    expect(store.shownIndex()).toBe(0);
    expect(store.hasPrevious()).toBe(false);
    expect(store.operations()).toHaveLength(0);
  });
});

describe('Reconcile concurrency', () => {
  it('keeps a 202 mark when a read completes before the answer', async () => {
    const held: ((response: Response) => void)[] = [];
    const { store } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const reconciling = store.reconcile(operation());
    await flush();
    expect(store.reconciling().has('UPD-006-6')).toBe(true);

    // A read that finishes while the request is held must not clear the mark.
    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(true);

    held[0](new Response(null, { status: 202 }));
    await reconciling;
    expect(store.reconciling().has('UPD-006-6')).toBe(true);
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');

    // A later completed read clears the accepted mark and its notice.
    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.notice()).toBe('');
  });

  it('keeps accepted marks independent for two operations', async () => {
    const held: ((response: Response) => void)[] = [];
    const { store } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const first = store.reconcile(operation());
    await flush();
    await store.refresh();
    held[0](new Response(null, { status: 202 }));
    await first;

    const second = store.reconcile(operation({ operationId: 'UPD-006-7' }));
    await flush();
    expect(store.reconciling().has('UPD-006-6')).toBe(true);
    expect(store.reconciling().has('UPD-006-7')).toBe(true);

    // The read clears the first accepted mark only. The second request is held.
    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.reconciling().has('UPD-006-7')).toBe(true);

    held[1](new Response(null, { status: 202 }));
    await second;
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.reconciling().has('UPD-006-7')).toBe(true);

    await store.refresh();
    expect(store.reconciling().has('UPD-006-7')).toBe(false);
  });

  it('drops a held answer after the route opens another job', async () => {
    const otherJobId = '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
    const held: ((response: Response) => void)[] = [];
    const { store } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      if (path.includes('/operations')) return Response.json(operationsPage());
      return path.includes('UPD-014')
        ? Response.json(
            detail({ displayId: 'UPD-014', jobId: otherJobId, revision: 1 }),
          )
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const reconciling = store.reconcile(operation());
    await flush();
    await store.init('UPD-014');
    expect(store.displayId()).toBe('UPD-014');

    held[0](new Response(null, { status: 202 }));
    await reconciling;
    expect(store.notice()).toBe('');
    expect(store.reconciling()).toHaveLength(0);
  });

  it('does not read again when a held 409 answers after leave', async () => {
    const held: ((response: Response) => void)[] = [];
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const reconciling = store.reconcile(operation());
    await flush();
    store.leave();
    const reads = requestMock.mock.calls.length;

    held[0](Response.json({ reason: 'operation-settled' }, { status: 409 }));
    await reconciling;
    await flush();
    expect(requestMock.mock.calls.length).toBe(reads);
    expect(store.notice()).toBe('');
    expect(store.reconciling()).toHaveLength(0);
  });

  it('reads the job again after a 404 answer', async () => {
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) return new Response(null, { status: 404 });
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const before = requestMock.mock.calls.length;
    await store.reconcile(operation());
    expect(store.reconcileError()).toBe(
      'This job or operation no longer exists.',
    );
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(requestMock.mock.calls.length).toBeGreaterThan(before + 1);
    expect(store.job()?.displayId).toBe('UPD-006');
  });

  it('does not clear a newer request mark when an abandoned answer arrives', async () => {
    const held: ((response: Response) => void)[] = [];
    const { store } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    const first = store.reconcile(operation());
    await flush();
    store.leave();

    // A new mount starts its own request for the same operation.
    await store.init('UPD-006');
    const second = store.reconcile(operation());
    await flush();
    expect(store.reconciling().has('UPD-006-6')).toBe(true);

    // The abandoned request terminates. It must not clear the newer mark or notice.
    held[0](new Response(null, { status: 202 }));
    await first;
    expect(store.reconciling().has('UPD-006-6')).toBe(true);
    expect(store.notice()).toBe('');

    held[1](new Response(null, { status: 202 }));
    await second;
    expect(store.reconciling().has('UPD-006-6')).toBe(true);
    expect(store.notice()).toBe('Reconcile started for C0A1-7F84.');

    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
  });
});

describe('Reconcile interruption', () => {
  it('releases a terminated request mark when a 401 interrupts the session', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    // AuthStore clears the session before it returns 401 (auth.store.ts:159-183).
    const { store, requestMock } = setup(async (path, body) => {
      if (body !== undefined) {
        session.set(null);
        return new Response(null, { status: 401 });
      }
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    }, session);
    TestBed.tick();
    await store.init('UPD-006');
    await store.reconcile(operation());
    // The request terminated without acceptance, so no orphan mark remains.
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.notice()).toBe('');
    expect(store.reconcileError()).toBe('');

    // The session is interrupted, then the same person recovers.
    TestBed.tick();
    expect(store.job()?.displayId).toBe('UPD-006');
    session.set(sessionFor(person.id));
    TestBed.tick();

    const before = requestMock.mock.calls.length;
    await store.refresh();
    expect(requestMock.mock.calls.length).toBeGreaterThan(before);
    // The operation still reads as unknown, and Reconcile is offered again.
    expect(store.operations()).toHaveLength(1);
    expect(store.operations()[0].outcome).toBe('unknown');
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
  });

  it('releases a held request that terminates while the session is interrupted', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const held: ((response: Response) => void)[] = [];
    const { store } = setup(async (path, body) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => held.push(resolve));
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    }, session);
    TestBed.tick();
    await store.init('UPD-006');
    const reconciling = store.reconcile(operation());
    await flush();
    expect(store.reconciling().has('UPD-006-6')).toBe(true);

    session.set(null);
    TestBed.tick();
    held[0](new Response(null, { status: 202 }));
    await reconciling;
    // The answer arrived after the session ended, so it cannot mark this page.
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.notice()).toBe('');

    session.set(sessionFor(person.id));
    TestBed.tick();
    await store.refresh();
    expect(store.reconciling().has('UPD-006-6')).toBe(false);
    expect(store.operations()[0].outcome).toBe('unknown');
  });
});

describe('Cancel', () => {
  const cancelRequest = async (path: string): Promise<Response> => {
    if (path.endsWith('/cancel')) return Response.json({});
    if (path.includes('/operations')) return Response.json(operationsPage());
    return Response.json(detail());
  };

  it('posts the request and rereads the job', async () => {
    const { store, requestMock } = setup(cancelRequest);
    await store.init('UPD-006');
    const reads = () =>
      requestMock.mock.calls.filter(
        ([path]) =>
          path === '/api/jobs/UPD-006' ||
          path === '/api/jobs/UPD-006/operations?limit=6',
      ).length;
    expect(reads()).toBe(2);

    expect(await store.cancel()).toBe(true);
    expect(requestMock).toHaveBeenCalledWith('/api/jobs/UPD-006/cancel', {});
    expect(reads()).toBe(4);
    expect(store.cancelling()).toBe(false);
    expect(store.cancelError()).toBe('');
  });

  it('reads again after a 403 refusal and keeps the server answer', async () => {
    const allowed = true;
    const { store, requestMock } = setup(async (path) => {
      if (path.endsWith('/cancel'))
        return Response.json(
          { reason: 'cancel-not-permitted' },
          { status: 403 },
        );
      if (path.includes('/operations')) return Response.json(operationsPage());
      return Response.json(detail({ canCancel: allowed }));
    });
    await store.init('UPD-006');
    const before = requestMock.mock.calls.length;

    expect(await store.cancel()).toBe(false);
    expect(store.cancelError()).toBe(
      'You do not have permission to cancel this job.',
    );
    // The command, the job read, and its operations read.
    expect(requestMock.mock.calls.length).toBe(before + 3);
    expect(store.job()?.canCancel).toBe(true);
    expect(store.cancelling()).toBe(false);
  });

  it('shows the 403 refusal after a reread that answers canCancel false', async () => {
    let allowed = false;
    const { store, requestMock } = setup(async (path) => {
      if (path.endsWith('/cancel'))
        return Response.json(
          { reason: 'cancel-not-permitted' },
          { status: 403 },
        );
      if (path.includes('/operations')) return Response.json(operationsPage());
      return Response.json(detail({ canCancel: allowed }));
    });
    // Start with the control permitted, then let the reread remove it.
    allowed = true;
    await store.init('UPD-006');
    allowed = false;
    const before = requestMock.mock.calls.length;

    expect(await store.cancel()).toBe(false);
    expect(requestMock.mock.calls.length).toBe(before + 3);
    expect(store.job()?.canCancel).toBe(false);
    expect(store.cancelError()).toBe(
      'You do not have permission to cancel this job.',
    );
  });

  it('waits for a queued reread after a 403 before cancel returns', async () => {
    let releaseOperations: (response: Response) => void = () => undefined;
    let holdOperations = true;
    let operationsRequested = false;
    let allowed = true;
    const { store } = setup((path) => {
      if (path.endsWith('/cancel'))
        return Promise.resolve(
          Response.json({ reason: 'cancel-not-permitted' }, { status: 403 }),
        );
      if (path.includes('/operations')) {
        if (holdOperations) {
          operationsRequested = true;
          return new Promise<Response>((resolve) => {
            releaseOperations = resolve;
          });
        }
        return Promise.resolve(Response.json(operationsPage()));
      }
      return Promise.resolve(Response.json(detail({ canCancel: allowed })));
    });
    const init = store.init('UPD-006');
    await vi.waitFor(() => expect(operationsRequested).toBe(true));
    expect(store.job()?.canCancel).toBe(true);
    allowed = false;

    const cancel = store.cancel();
    await vi.waitFor(() =>
      expect(store.cancelError()).toBe(
        'You do not have permission to cancel this job.',
      ),
    );
    let finished = false;
    void cancel.then(() => {
      finished = true;
    });
    await flush();
    // The reread is queued behind the held operations read; cancel has not returned yet.
    expect(finished).toBe(false);
    holdOperations = false;
    releaseOperations(Response.json(operationsPage()));
    expect(await cancel).toBe(false);
    expect(finished).toBe(true);
    expect(store.job()?.canCancel).toBe(false);
    await init;
  });

  it('reads again when the job finished before the request', async () => {
    const { store, requestMock } = setup(async (path) =>
      path.endsWith('/cancel')
        ? Response.json({ reason: 'job-finished' }, { status: 409 })
        : path.includes('/operations')
          ? Response.json(operationsPage())
          : Response.json(detail()),
    );
    await store.init('UPD-006');
    const before = requestMock.mock.calls.length;

    expect(await store.cancel()).toBe(false);
    expect(store.cancelError()).toBe(
      'The job finished before the cancel arrived.',
    );
    // The command, the job read, and its operations read.
    expect(requestMock.mock.calls.length).toBe(before + 3);
  });

  it('sends one request while the first answer is held', async () => {
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { store, requestMock } = setup((path) =>
      path.endsWith('/cancel')
        ? held
        : path.includes('/operations')
          ? Promise.resolve(Response.json(operationsPage()))
          : Promise.resolve(Response.json(detail())),
    );
    await store.init('UPD-006');

    const first = store.cancel();
    expect(store.cancelling()).toBe(true);
    expect(await store.cancel()).toBe(false);
    expect(
      requestMock.mock.calls.filter(([path]) => path.endsWith('/cancel')),
    ).toHaveLength(1);

    release(Response.json({}));
    expect(await first).toBe(true);
    expect(store.cancelling()).toBe(false);
  });

  it('keeps the next job busy when an obsolete cancel answer arrives', async () => {
    const held = new Map<string, (response: Response) => void>();
    const { store, requestMock } = setup((path) => {
      if (path.endsWith('/cancel'))
        return new Promise<Response>((resolve) => held.set(path, resolve));
      return path.includes('/operations')
        ? Promise.resolve(Response.json(operationsPage()))
        : Promise.resolve(Response.json(detail()));
    });
    await store.init('UPD-006');
    const earlier = store.cancel();
    expect(store.cancelling()).toBe(true);

    // Back to jobs and open the next job while the first answer is still held.
    store.leave();
    await store.init('STS-002');
    const current = store.cancel();
    expect(store.cancelling()).toBe(true);

    // The earlier job's answer must not release the newer request's guard.
    held.get('/api/jobs/UPD-006/cancel')?.(Response.json({}));
    expect(await earlier).toBe(false);
    expect(store.cancelling()).toBe(true);

    // A second click during the newer request sends no second POST.
    expect(await store.cancel()).toBe(false);
    expect(
      requestMock.mock.calls.filter(
        ([path]) => path === '/api/jobs/STS-002/cancel',
      ),
    ).toHaveLength(1);

    held.get('/api/jobs/STS-002/cancel')?.(Response.json({}));
    expect(await current).toBe(true);
    expect(store.cancelling()).toBe(false);
  });

  it('clears the previous refusal on a new request', async () => {
    let refuse = true;
    const { store } = setup(async (path) => {
      if (path.endsWith('/cancel'))
        return refuse
          ? Response.json({ reason: 'cancel-not-permitted' }, { status: 403 })
          : Response.json({});
      return path.includes('/operations')
        ? Response.json(operationsPage())
        : Response.json(detail());
    });
    await store.init('UPD-006');
    await store.cancel();
    expect(store.cancelError()).not.toBe('');

    refuse = false;
    expect(await store.cancel()).toBe(true);
    expect(store.cancelError()).toBe('');
  });
});

/** One stored category row of the state 07 table. */
const categoryRow = (
  overrides: Partial<JobCategoryRow> = {},
): JobCategoryRow => ({
  change: 'rename',
  displayName: 'Grade',
  fieldType: null,
  range: null,
  holders: null,
  previousName: 'Year',
  outcome: 'succeeded',
  ...overrides,
});

/** The category detail of an edit with a rename and a removal (card J5). */
const categoryDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
  detail({
    displayId: 'CAT-014',
    action: 'edit-category',
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 1 },
    changes: null,
    category: {
      scopeName: 'School Devices',
      previousName: 'Year',
      rows: [
        categoryRow(),
        categoryRow({
          change: 'removed',
          displayName: 'Asset tag',
          fieldType: 'STRING',
          holders: 3,
          previousName: null,
          outcome: 'pending',
        }),
      ],
      total: 9,
      nextCursor: null,
    },
    ...overrides,
  });

/** One user row of the value result table. */
const attributeRow = (
  overrides: Partial<JobAttributeRow> = {},
): JobAttributeRow => ({
  operation: 7,
  userId: 'synthetic-user-1',
  userName: 'Avery Chen',
  primaryEmail: 'avery@example.org',
  attribute: 'attr:grade.name',
  displayName: 'Grade',
  currentValue: null,
  newValue: 'Seven',
  outcome: 'succeeded',
  failureText: null,
  ...overrides,
});

/** The value detail of a Set attributes job with 18 users (UM state 10). */
const valueDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
  detail({
    displayId: 'UAT-003',
    action: 'set-attributes',
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 18 },
    changes: null,
    ...overrides,
  });

describe('category jobs', () => {
  it('reads the category page from the detail request and pages it by cursor', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path.includes('/operations'))
        throw new Error('a category job reads no operations page');
      if (path.includes('cursor=1'))
        return Response.json(
          categoryDetail({
            category: {
              scopeName: 'School Devices',
              previousName: 'Year',
              rows: [
                categoryRow({
                  displayName: 'Room',
                  change: 'added',
                  fieldType: 'STRING',
                  previousName: null,
                }),
              ],
              total: 9,
              nextCursor: null,
            },
          }),
        );
      return Response.json(
        categoryDetail({
          category: {
            scopeName: 'School Devices',
            previousName: 'Year',
            rows: [categoryRow()],
            total: 9,
            nextCursor: '1',
          },
        }),
      );
    });
    await store.init('CAT-014');
    expect(requestMock.mock.calls[0][0]).toBe('/api/jobs/CAT-014?limit=6');
    expect(store.resultKind()).toBe('category');
    expect(store.categoryRows()).toHaveLength(1);
    expect(store.categoryTotal()).toBe(9);
    expect(store.hasNext()).toBe(true);
    expect(store.operations()).toHaveLength(0);

    store.next();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
    expect(
      requestMock.mock.calls.some(
        ([path]) => path === '/api/jobs/CAT-014?cursor=1&limit=6',
      ),
    ).toBe(true);
    expect(store.categoryRows()[0].displayName).toBe('Room');
    expect(store.hasNext()).toBe(false);
  });
});

describe('value jobs', () => {
  it('reads the All view of attribute rows with the server totals', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path.includes('/attribute-rows'))
        return Response.json({
          rows: [
            attributeRow(),
            attributeRow({
              operation: 8,
              outcome: 'failed',
              failureText: 'Grade is not a number.',
            }),
          ],
          totals: { all: 18, failed: 1 },
          nextCursor: '8:attr:grade.name',
        });
      return Response.json(valueDetail());
    });
    await store.init('UAT-003');
    expect(requestMock.mock.calls[0][0]).toBe('/api/jobs/UAT-003');
    expect(requestMock.mock.calls[1][0]).toBe(
      '/api/jobs/UAT-003/attribute-rows?view=all&limit=10',
    );
    expect(store.resultKind()).toBe('value');
    expect(store.attributeRows()).toHaveLength(2);
    expect(store.attributeTotals()).toEqual({ all: 18, failed: 1 });
    expect(store.hasNext()).toBe(true);

    store.next();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
    expect(
      requestMock.mock.calls.some(
        ([path]) =>
          path ===
          '/api/jobs/UAT-003/attribute-rows?view=all&cursor=8%3Aattr%3Agrade.name&limit=10',
      ),
    ).toBe(true);
  });

  it('reads the Failed view from its first page', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path.includes('/attribute-rows'))
        return Response.json({
          rows: [
            attributeRow({
              outcome: 'failed',
              failureText: 'Grade is not a number.',
            }),
          ],
          totals: { all: 18, failed: 1 },
          nextCursor: null,
        });
      return Response.json(valueDetail());
    });
    await store.init('UAT-003');
    requestMock.mockClear();
    store.setAttributeView('failed');
    await vi.waitFor(() => expect(store.reading()).toBe(false));
    expect(requestMock.mock.calls[1][0]).toBe(
      '/api/jobs/UAT-003/attribute-rows?view=failed&limit=10',
    );
    expect(store.attributeView()).toBe('failed');
    expect(store.shownIndex()).toBe(0);
  });

  it('keeps the value rows when the attribute read fails', async () => {
    const { store } = setup(async (path) => {
      if (path.includes('/attribute-rows'))
        return Response.json({ reason: 'internal' }, { status: 500 });
      return Response.json(valueDetail());
    });
    await store.init('UAT-003');
    expect(store.job()?.displayId).toBe('UAT-003');
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.error()).toBe('');
  });

  it('treats a 404 of the attribute rows as a lost view with no retry', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path.includes('/attribute-rows'))
        return Response.json({ reason: 'job-not-found' }, { status: 404 });
      return Response.json(valueDetail());
    });
    await store.init('UAT-003');
    expect(store.missing()).toBe(true);
    expect(store.job()).toBeNull();
    expect(store.attributeRows()).toEqual([]);
    expect(store.attributeTotals()).toEqual({ all: 0, failed: 0 });
    expect(store.operationsError()).toBe('');
    expect(store.error()).toBe('');
    expect(requestMock).toHaveBeenCalledTimes(2);
    await flush();
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});

/** One user of a Suspend job (S4 state 05). */
const accountRow = (overrides: Partial<JobAccountRow> = {}): JobAccountRow => ({
  operation: 1,
  userId: 'synthetic-user-1',
  userName: 'Avery Chen',
  primaryEmail: 'avery@example.org',
  currentValue: false,
  newValue: true,
  outcome: 'succeeded',
  failureText: null,
  ...overrides,
});

const accountTotals: JobAccountRowsPage['totals'] = {
  all: 20,
  succeeded: 14,
  failed: 1,
  unknown: 1,
  skipped: 2,
  cancelled: 2,
  pending: 0,
};

/** One page of account rows. The contract parses each page. */
const accountPage = (
  overrides: Partial<JobAccountRowsPage> = {},
): JobAccountRowsPage =>
  jobAccountRowsPageSchema.parse({
    rows: [accountRow()],
    totals: accountTotals,
    nextCursor: null,
    ...overrides,
  });

const accountDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
  jobDetailSchema.parse(
    detail({
      displayId: 'UAC-002',
      action: 'suspend-users',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 20 },
      changes: null,
      ...overrides,
    }),
  );

describe('account jobs', () => {
  const paths = (requestMock: { mock: { calls: unknown[][] } }) =>
    requestMock.mock.calls.map(([path]) => path);

  /** Answers the job at once and holds each answer of its rows. */
  const holdRows = (
    session?: WritableSignal<ReturnType<typeof sessionFor> | null>,
  ) => {
    const rows: ((response: Response) => void)[] = [];
    const answer = async (path: string) =>
      path.includes('/account-rows')
        ? new Promise<Response>((resolve) => rows.push(resolve))
        : Response.json(accountDetail({ displayId: path.split('/')[3] }));
    return { ...setup(answer, session), rows };
  };

  it('reads the account rows with the server totals and no other row route', async () => {
    const { store, requestMock } = setup(async (path) =>
      path.includes('/account-rows')
        ? Response.json(accountPage({ nextCursor: '10' }))
        : Response.json(accountDetail()),
    );
    await store.init('UAC-002');
    expect(paths(requestMock)).toEqual([
      '/api/jobs/UAC-002',
      '/api/jobs/UAC-002/account-rows?view=all&limit=10',
    ]);
    expect(store.accountRows()).toEqual([accountRow()]);
    expect(store.accountTotals()).toEqual(accountTotals);
    expect(store.hasNext()).toBe(true);
    expect(store.hasPrevious()).toBe(false);
    expect(store.operationsError()).toBe('');
  });

  it.each(ACCOUNT_JOB_ACTIONS)('gives %s the account table', (action) => {
    const { store } = setup();
    store.job.set(accountDetail({ action }));
    expect(store.resultKind()).toBe('account');
  });

  it('names the account table by the display ID before the first answer', () => {
    const { store } = setup(() => new Promise<Response>(() => undefined));
    void store.init('UAC-002');
    expect(store.job()).toBeNull();
    expect(store.resultKind()).toBe('account');
    expect(store.accountTotals()).toBeNull();
  });

  it('pages the account rows with the server cursor and back', async () => {
    const second = accountRow({ operation: 11, userId: 'synthetic-user-11' });
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/account-rows'))
        return Response.json(accountDetail());
      return path.includes('cursor=10')
        ? Response.json(accountPage({ rows: [second] }))
        : Response.json(accountPage({ nextCursor: '10' }));
    });
    await store.init('UAC-002');
    requestMock.mockClear();
    store.next();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
    expect(paths(requestMock)).toEqual([
      '/api/jobs/UAC-002',
      '/api/jobs/UAC-002/account-rows?view=all&cursor=10&limit=10',
    ]);
    expect(store.accountRows()).toEqual([second]);
    expect(store.hasNext()).toBe(false);

    store.previous();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(0));
    expect(store.accountRows()).toEqual([accountRow()]);
  });

  it('reads the Failed view from its first page and keeps the totals', async () => {
    const failed = accountRow({
      operation: 15,
      outcome: 'failed',
      failureText: 'Google refused the change.',
    });
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/account-rows'))
        return Response.json(accountDetail());
      return path.includes('view=failed')
        ? Response.json(accountPage({ rows: [failed] }))
        : Response.json(accountPage({ nextCursor: '10' }));
    });
    await store.init('UAC-002');
    store.next();
    await vi.waitFor(() => expect(store.shownIndex()).toBe(1));

    requestMock.mockClear();
    store.setAttributeView('failed');
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toEqual(accountTotals);
    expect(store.shownIndex()).toBe(0);
    await vi.waitFor(() => expect(store.accountRows()).toEqual([failed]));
    expect(paths(requestMock)).toEqual([
      '/api/jobs/UAC-002',
      '/api/jobs/UAC-002/account-rows?view=failed&limit=10',
    ]);
    expect(store.hasPrevious()).toBe(false);
  });

  it('treats a 404 of the account rows as a lost job with no retry', async () => {
    let lost = false;
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/account-rows'))
        return Response.json(accountDetail());
      return lost
        ? Response.json({ reason: 'job-not-found' }, { status: 404 })
        : Response.json(accountPage());
    });
    await store.init('UAC-002');
    expect(store.accountRows()).toHaveLength(1);

    lost = true;
    await store.refresh();
    expect(store.missing()).toBe(true);
    expect(store.job()).toBeNull();
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
    expect(store.operationsError()).toBe('');
    const reads = requestMock.mock.calls.length;
    await flush();
    expect(requestMock).toHaveBeenCalledTimes(reads);
  });

  it.each([
    [
      'a 503',
      () => Response.json({ reason: 'job-store-unavailable' }, { status: 503 }),
    ],
    ['a body that is no JSON', () => new Response('<html></html>')],
    [
      'the rows of a value job',
      () =>
        Response.json({
          rows: [attributeRow()],
          totals: { all: 1, failed: 0 },
          nextCursor: null,
        }),
    ],
    [
      'totals that do not add up',
      () =>
        Response.json({
          rows: [accountRow()],
          totals: { ...accountTotals, failed: 4 },
          nextCursor: null,
        }),
    ],
  ])('keeps the job and shows no row after %s', async (_name, answer) => {
    const { store, requestMock } = setup(async (path) =>
      path.includes('/account-rows')
        ? answer()
        : Response.json(accountDetail()),
    );
    await store.init('UAC-002');
    expect(paths(requestMock)[1]).toContain('/account-rows?');
    expect(store.job()?.displayId).toBe('UAC-002');
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
    expect(store.offline()).toBe(false);
    expect(store.reading()).toBe(false);
  });

  it('marks the page offline when the row read cannot reach the server', async () => {
    const { store } = setup(async (path) => {
      if (path.includes('/account-rows')) throw new TypeError('network');
      return Response.json(accountDetail());
    });
    await store.init('UAC-002');
    expect(store.offline()).toBe(true);
    expect(store.operationsError()).toBe(
      'Cannot reach Campus Commander. Result rows may be out of date.',
    );
  });

  it('keeps the last rows and totals when a later read fails', async () => {
    let fail = false;
    const { store } = setup(async (path) => {
      if (!path.includes('/account-rows'))
        return Response.json(accountDetail());
      return fail
        ? new Response(null, { status: 503 })
        : Response.json(accountPage());
    });
    await store.init('UAC-002');
    fail = true;
    await store.refresh();
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.accountRows()).toEqual([accountRow()]);
    expect(store.accountTotals()).toEqual(accountTotals);
  });

  it('drops the held answer of the earlier view', async () => {
    const { store, rows } = holdRows();
    void store.init('UAC-002');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    store.setAttributeView('failed');
    rows[0](Response.json(accountPage({ nextCursor: '10' })));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
    expect(store.nextCursor()).toBeNull();

    const failed = accountRow({ operation: 15, outcome: 'failed' });
    rows[1](Response.json(accountPage({ rows: [failed] })));
    await vi.waitFor(() => expect(store.accountRows()).toEqual([failed]));
  });

  it('drops a held second page after a view change', async () => {
    const { store, rows } = holdRows();
    void store.init('UAC-002');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    rows[0](Response.json(accountPage({ nextCursor: '10' })));
    await vi.waitFor(() => expect(store.hasNext()).toBe(true));
    await vi.waitFor(() => expect(store.reading()).toBe(false));

    store.next();
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    store.setAttributeView('failed');
    rows[1](
      Response.json(accountPage({ rows: [accountRow({ operation: 11 })] })),
    );
    await vi.waitFor(() => expect(rows).toHaveLength(3));
    expect(store.accountRows()).toEqual([]);
    expect(store.shownIndex()).toBe(0);
  });

  it('drops the held answer of another job', async () => {
    const { store, rows } = holdRows();
    void store.init('UAC-002');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    void store.init('UAC-003');
    rows[0](Response.json(accountPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.job()?.displayId).toBe('UAC-003');
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
  });

  it('drops the held answer of the previous person', async () => {
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const { store, rows } = holdRows(session);
    TestBed.tick();
    void store.init('UAC-002');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    session.set(sessionFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
    TestBed.tick();
    rows[0](Response.json(accountPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
  });

  it('clears the rows, the totals, and the view when another job opens', async () => {
    const { store, rows } = holdRows();
    void store.init('UAC-002');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    rows[0](Response.json(accountPage()));
    await vi.waitFor(() => expect(store.accountRows()).toHaveLength(1));
    store.setAttributeView('failed');
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    rows[1](Response.json(accountPage()));
    await vi.waitFor(() => expect(store.accountRows()).toHaveLength(1));

    void store.init('UAC-003');
    expect(store.accountRows()).toEqual([]);
    expect(store.accountTotals()).toBeNull();
    expect(store.attributeView()).toBe('all');
  });
});

describe('user import jobs', () => {
  const paths = (requestMock: { mock: { calls: unknown[][] } }) =>
    requestMock.mock.calls.map(([path]) => path);
  const zeros = {
    total: 20,
    succeeded: 8,
    failed: 1,
    unknown: 1,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 10,
  };
  const baseTotals = {
    users: {
      all: 10,
      succeeded: 8,
      failed: 1,
      unknown: 1,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    },
    changes: {
      all: 14,
      succeeded: 11,
      failed: 2,
      unknown: 1,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    },
  };
  const changeRow = (
    overrides: Partial<UserImportChangeRow> = {},
  ): UserImportChangeRow => ({
    row: 2,
    userId: 'synthetic-user-1',
    userName: 'Avery Chen',
    primaryEmail: 'avery@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
    ],
    ...overrides,
  });
  const importPage = (
    overrides: Partial<UserImportChangeRowsPage> = {},
  ): UserImportChangeRowsPage =>
    userImportChangeRowsPageSchema.parse({
      view: 'all',
      page: 0,
      pageCount: 2,
      total: 14,
      rows: [changeRow()],
      totals: baseTotals,
      ...overrides,
    });
  const failedPage = (
    overrides: Partial<UserImportChangeRowsPage> = {},
  ): UserImportChangeRowsPage =>
    userImportChangeRowsPageSchema.parse({
      view: 'failed',
      page: 0,
      pageCount: 1,
      total: 3,
      rows: [changeRow({ outcome: 'failed', failureText: 'Google refused.' })],
      totals: baseTotals,
      ...overrides,
    });
  const importDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
    jobDetailSchema.parse(
      detail({
        displayId: 'IMP-001',
        action: 'validate-user-import',
        entityType: 'user',
        scope: { kind: 'rows', deviceCount: 12 },
        changes: null,
        confirmedBy: null,
        previewDisplayId: null,
        targetOrgUnitPaths: null,
        progress: {
          total: 12,
          succeeded: 8,
          failed: 4,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        phase: null,
        importSummary: {
          mode: 'sync-changes',
          planState: 'open',
          proposed: 4,
          rejected: 0,
          refusal: null,
        },
        importSource: {
          name: 'users.csv',
          sourceType: 'csv',
          sizeBytes: 1024,
          rowsRead: 12,
          candidateRows: 4,
          tabTitle: null,
          refusalText: null,
        },
        plan: {
          planId: '11111111-1111-4111-8111-111111111111',
          revision: 1,
          state: 'open',
          expiresAt: '2099-10-20T10:36:00.000Z',
          changedBy: null,
          changedAt: null,
        },
        importDisplayId: null,
        planJobs: null,
        executionCounts: null,
        ...overrides,
      }),
    );
  const changeDetail = (overrides: Partial<JobDetail> = {}): JobDetail =>
    jobDetailSchema.parse(
      detail({
        displayId: 'CHG-001',
        action: 'apply-user-import',
        entityType: 'user',
        scope: { kind: 'devices', deviceCount: 20 },
        changes: null,
        confirmedBy: null,
        previewDisplayId: null,
        targetOrgUnitPaths: ['/School A'],
        progress: zeros,
        phase: null,
        importSummary: null,
        importSource: null,
        plan: null,
        importDisplayId: 'IMP-001',
        planJobs: null,
        executionCounts: null,
        canCancel: true,
        ...overrides,
      }),
    );

  it('validation rows: a user validation sends no rows request and no operations request', async () => {
    const { store, requestMock } = setup(async (path) =>
      path.includes('/IMP-001')
        ? Response.json(importDetail())
        : Response.json(importDetail()),
    );
    await store.init('IMP-001');
    await store.refresh();
    store.next();
    expect(paths(requestMock)).toEqual([
      '/api/jobs/IMP-001',
      '/api/jobs/IMP-001',
    ]);
    for (const path of paths(requestMock)) {
      expect(path).not.toContain('/user-import-rows');
      expect(path).not.toContain('/operations');
      expect(path).not.toContain('/attribute-rows');
      expect(path).not.toContain('/account-rows');
    }
    expect(store.resultKind()).toBe('user-import');
    expect(store.operations()).toEqual([]);
    expect(store.userImportRows()).toEqual([]);
    expect(store.job()?.displayId).toBe('IMP-001');
  });

  it('rows query: sends view and page alone, with no limit or cursor', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/user-import-rows'))
        return Response.json(changeDetail());
      return path.includes('view=failed')
        ? Response.json(failedPage())
        : Response.json(importPage());
    });
    await store.init('CHG-001');
    expect(paths(requestMock)).toEqual([
      '/api/jobs/CHG-001',
      '/api/jobs/CHG-001/user-import-rows?view=all&page=0',
    ]);
    expect(store.resultKind()).toBe('user-import');
    expect(store.job()?.displayId).toBe('CHG-001');
    expect(store.userImportRows()).toEqual([changeRow()]);
    expect(store.userImportTotals()).toEqual(baseTotals);
    expect(store.userImportPageCount()).toBe(2);
    expect(store.hasNext()).toBe(true);
    expect(store.hasPrevious()).toBe(false);
    expect(store.operationsError()).toBe('');

    const query = new URL(paths(requestMock)[1] as string, 'http://x')
      .searchParams;
    expect([...query.keys()].sort()).toEqual(['page', 'view']);
    expect(query.get('view')).toBe('all');
    expect(query.get('page')).toBe('0');
    expect(
      userImportChangeRowsQuerySchema.parse({
        view: query.get('view'),
        page: Number(query.get('page')),
      }),
    ).toEqual({ view: 'all', page: 0 });
    expect(
      userImportChangeRowsQuerySchema.safeParse({
        view: 'all',
        page: 0,
        limit: '10',
      }).success,
    ).toBe(false);
    expect(
      userImportChangeRowsQuerySchema.safeParse({
        view: 'all',
        page: 0,
        cursor: '10',
      }).success,
    ).toBe(false);

    requestMock.mockClear();
    store.setAttributeView('failed');
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toEqual(baseTotals);
    expect(store.shownIndex()).toBe(0);
    await vi.waitFor(() =>
      expect(store.userImportRows()).toEqual([
        changeRow({ outcome: 'failed', failureText: 'Google refused.' }),
      ]),
    );
    expect(paths(requestMock)).toEqual([
      '/api/jobs/CHG-001',
      '/api/jobs/CHG-001/user-import-rows?view=failed&page=0',
    ]);
  });

  it('rows answer: paints an answer only for the requested view', async () => {
    let wrong = true;
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/user-import-rows'))
        return Response.json(changeDetail());
      return Response.json(wrong ? failedPage() : importPage());
    });
    await store.init('CHG-001');
    expect(paths(requestMock)[1]).toBe(
      '/api/jobs/CHG-001/user-import-rows?view=all&page=0',
    );
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toBeNull();
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.job()?.displayId).toBe('CHG-001');

    wrong = false;
    await store.refresh();
    expect(store.userImportRows()).toEqual([changeRow()]);
    expect(store.userImportTotals()).toEqual(baseTotals);
    expect(store.operationsError()).toBe('');
  });

  it('rows answer: strips an answer of the other view when the view changed', async () => {
    const rows: ((response: Response) => void)[] = [];
    const { store } = setup(async (path) => {
      if (path.includes('/user-import-rows'))
        return new Promise<Response>((resolve) => rows.push(resolve));
      return Response.json(changeDetail());
    });
    void store.init('CHG-001');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    store.setAttributeView('failed');
    // The held answer is the All view, while the page now requests Failed.
    rows[0](Response.json(importPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toBeNull();
    expect(store.operationsError()).toBe('');
    rows[1](Response.json(failedPage()));
    await vi.waitFor(() =>
      expect(store.userImportRows()).toEqual([
        changeRow({ outcome: 'failed', failureText: 'Google refused.' }),
      ]),
    );
    expect(store.operationsError()).toBe('');
  });

  it('rows answer: shows the page that the server answers, even past the end', async () => {
    let call = 0;
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/user-import-rows'))
        return Response.json(changeDetail());
      call++;
      if (call === 1) return Response.json(importPage({ pageCount: 3 }));
      if (call === 2)
        // The request names page 1, past the new end. The server answers page 0.
        return Response.json(
          importPage({ page: 0, pageCount: 1, rows: [changeRow({ row: 9 })] }),
        );
      return Response.json(
        importPage({ page: 1, pageCount: 2, rows: [changeRow({ row: 11 })] }),
      );
    });
    await store.init('CHG-001');
    expect(store.hasNext()).toBe(true);
    requestMock.mockClear();
    store.next();
    await vi.waitFor(() => expect(store.userImportPageCount()).toBe(1));
    expect(paths(requestMock)).toEqual([
      '/api/jobs/CHG-001',
      '/api/jobs/CHG-001/user-import-rows?view=all&page=1',
    ]);
    expect(store.shownIndex()).toBe(0);
    expect(store.pageIndex()).toBe(0);
    expect(store.hasNext()).toBe(false);
    expect(store.hasPrevious()).toBe(false);
    expect(store.userImportRows().map(({ row }) => row)).toEqual([9]);
    await vi.waitFor(() => expect(store.reading()).toBe(false));
  });

  it('rows answer: keeps the last totals with the error line after a failed read', async () => {
    let fail: 'none' | '503' | 'expired' = 'none';
    const { store } = setup(async (path) => {
      if (!path.includes('/user-import-rows'))
        return Response.json(changeDetail());
      if (fail === '503') return new Response(null, { status: 503 });
      if (fail === 'expired') {
        const raw = JSON.parse(JSON.stringify(importPage()));
        raw.rows[0].outcome = 'expired';
        return Response.json(raw);
      }
      return Response.json(importPage());
    });
    await store.init('CHG-001');
    fail = '503';
    await store.refresh();
    expect(store.job()?.displayId).toBe('CHG-001');
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.userImportRows()).toEqual([changeRow()]);
    expect(store.userImportTotals()).toEqual(baseTotals);

    // An expired outcome is no row outcome; it paints nothing and reads as unavailable.
    fail = 'expired';
    await store.refresh();
    expect(store.operationsError()).toBe('Result rows are unavailable.');
    expect(store.userImportRows()).toEqual([changeRow()]);
    expect(store.userImportTotals()).toEqual(baseTotals);
  });

  it('treats a 404 of the user change rows as a lost job with no retry', async () => {
    let lost = false;
    const { store, requestMock } = setup(async (path) => {
      if (!path.includes('/user-import-rows'))
        return Response.json(changeDetail());
      return lost
        ? Response.json({ reason: 'job-not-found' }, { status: 404 })
        : Response.json(importPage());
    });
    await store.init('CHG-001');
    expect(store.userImportRows()).toHaveLength(1);
    lost = true;
    await store.refresh();
    expect(store.missing()).toBe(true);
    expect(store.job()).toBeNull();
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toBeNull();
    expect(store.userImportPageCount()).toBe(1);
    expect(store.operationsError()).toBe('');
    const reads = requestMock.mock.calls.length;
    await flush();
    expect(requestMock).toHaveBeenCalledTimes(reads);
  });

  const holdImportRows = () => {
    const rows: ((response: Response) => void)[] = [];
    const answer = async (path: string) => {
      if (path.includes('/user-import-rows'))
        return new Promise<Response>((resolve) => rows.push(resolve));
      const displayId = path.split('/')[3];
      return Response.json(changeDetail({ displayId }));
    };
    return { ...setup(answer), rows };
  };

  it('rows answer: drops a late answer after a new view', async () => {
    const { store, rows } = holdImportRows();
    void store.init('CHG-001');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    store.setAttributeView('failed');
    rows[0](Response.json(importPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toBeNull();
    rows[1](Response.json(failedPage()));
    await vi.waitFor(() =>
      expect(store.userImportRows()).toEqual([
        changeRow({ outcome: 'failed', failureText: 'Google refused.' }),
      ]),
    );
  });

  it('rows answer: drops a late page 1 answer after a return to page 0', async () => {
    const { store, rows } = holdImportRows();
    void store.init('CHG-001');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    rows[0](Response.json(importPage()));
    await vi.waitFor(() => expect(store.hasNext()).toBe(true));
    await vi.waitFor(() => expect(store.reading()).toBe(false));
    store.next();
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    (store as unknown as { go(index: number): void }).go(0);
    rows[1](
      Response.json(importPage({ page: 1, rows: [changeRow({ row: 11 })] })),
    );
    await vi.waitFor(() => expect(rows).toHaveLength(3));
    expect(store.userImportRows().map(({ row }) => row)).toEqual([2]);
    expect(store.shownIndex()).toBe(0);
    rows[2](
      Response.json(importPage({ page: 0, rows: [changeRow({ row: 12 })] })),
    );
    await vi.waitFor(() =>
      expect(store.userImportRows().map(({ row }) => row)).toEqual([12]),
    );
    expect(store.shownIndex()).toBe(0);
  });

  it('rows answer: drops a late answer after another job opens', async () => {
    const { store, rows } = holdImportRows();
    void store.init('CHG-001');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    void store.init('CHG-002');
    rows[0](Response.json(importPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(store.job()?.displayId).toBe('CHG-002');
    expect(store.userImportRows()).toEqual([]);
    expect(store.userImportTotals()).toBeNull();
  });

  it('rows answer: drops a late answer after another person signs in', async () => {
    const rows: ((response: Response) => void)[] = [];
    const session = signal<ReturnType<typeof sessionFor> | null>(
      sessionFor(person.id),
    );
    const withSession = setup(
      async (path: string) =>
        path.includes('/user-import-rows')
          ? new Promise<Response>((resolve) => rows.push(resolve))
          : Response.json(changeDetail()),
      session,
    );
    void withSession.store.init('CHG-001');
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    session.set(sessionFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
    TestBed.tick();
    rows[0](Response.json(importPage()));
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(withSession.store.userImportRows()).toEqual([]);
    expect(withSession.store.userImportTotals()).toBeNull();
  });

  it('names the user change table by the display ID before the first answer', () => {
    const { store } = setup(() => new Promise<Response>(() => undefined));
    void store.init('CHG-001');
    expect(store.job()).toBeNull();
    expect(store.resultKind()).toBe('device');
    expect(store.userImportTotals()).toBeNull();
  });

  it('gives the user import actions the change table by action, not by prefix', async () => {
    const { store } = setup();
    store.job.set(importDetail());
    expect(store.resultKind()).toBe('user-import');
    store.job.set(changeDetail());
    expect(store.resultKind()).toBe('user-import');
    // A device import with the same CHG prefix keeps the device table.
    store.job.set(
      jobDetailSchema.parse(
        detail({
          displayId: 'CHG-001',
          action: 'apply-device-import',
          changes: null,
        }),
      ),
    );
    expect(store.resultKind()).toBe('device');
    store.job.set(
      jobDetailSchema.parse(
        detail({
          displayId: 'IMP-001',
          action: 'validate-device-import',
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: null,
          },
        }),
      ),
    );
    expect(store.resultKind()).toBe('device');
  });
});

describe('lost job state', () => {
  it('clears every job field when /operations answers 404', async () => {
    const { store, requestMock } = setup(async (path) => {
      if (path.includes('/operations'))
        return Response.json({ reason: 'job-not-found' }, { status: 404 });
      return Response.json(detail());
    });
    await store.init('UPD-006');
    expect(store.missing()).toBe(true);
    expect(store.job()).toBeNull();
    expect(store.operations()).toEqual([]);
    expect(store.operationsError()).toBe('');
    expect(store.error()).toBe('');
    expect(requestMock).toHaveBeenCalledTimes(2);
    await flush();
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('clears totals, refusal, notice, and Reconcile state on a lost job', async () => {
    let lost = false;
    let refuse = true;
    const { store } = setup(async (path, body) => {
      if (body !== undefined && refuse)
        return Response.json(
          { reason: 'cancel-not-permitted' },
          { status: 403 },
        );
      if (body !== undefined) return Response.json({}, { status: 202 });
      if (path.includes('/attribute-rows'))
        return lost
          ? Response.json({ reason: 'job-not-found' }, { status: 404 })
          : Response.json({
              rows: [attributeRow()],
              totals: { all: 18, failed: 1 },
              nextCursor: null,
            });
      return Response.json(valueDetail({ canCancel: true }));
    });
    await store.init('UAT-003');
    expect(store.attributeTotals()).toEqual({ all: 18, failed: 1 });
    await store.cancel();
    expect(store.cancelError()).toBe(
      'You do not have permission to cancel this job.',
    );
    refuse = false;
    await store.reconcile(operation({ operationId: 'UPD-003-1' }));
    expect(store.notice()).toContain('Reconcile started');
    expect(store.reconciling().size).toBe(1);

    lost = true;
    await store.refresh();
    expect(store.missing()).toBe(true);
    expect(store.job()).toBeNull();
    expect(store.cancelError()).toBe('');
    expect(store.notice()).toBe('');
    expect(store.reconcileError()).toBe('');
    expect(store.reconciling().size).toBe(0);
    expect(store.cancelling()).toBe(false);
    expect(store.attributeRows()).toEqual([]);
    expect(store.attributeTotals()).toEqual({ all: 0, failed: 0 });
  });
});
