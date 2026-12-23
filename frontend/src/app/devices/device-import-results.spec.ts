import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  DeviceImportReport,
  JobDetail,
  JobImportPlan,
  JobOperation,
  JobSummary,
} from '@campus/application-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { DeviceExportImportDialog } from './device-export-import-dialog';
import { DeviceExportImportStore } from './device-export-import.store';

/**
 * C1 of card XF3: state 16 (the Execute confirmation), states 17 and 17b (the execution
 * results), and the Failed tab, against a mocked API (design sections 7 and 8).
 */

const importJobId = '1a1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a11';
const updateJobId = '2b1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a12';
const planId = '4d1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a14';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
/** A future expiry, so the open plan stays open whenever the suite runs. */
const futureExpiry = () =>
  new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const at = (secondsAgo: number) =>
  new Date(Date.now() - secondsAgo * 1000).toISOString();

const openPlan = {
  planId,
  revision: 2,
  state: 'open' as const,
  expiresAt: futureExpiry(),
  changedBy: null,
  changedAt: null,
};
const executedPlan = {
  planId,
  revision: 3,
  state: 'executed' as const,
  expiresAt: futureExpiry(),
  changedBy: person,
  changedAt: at(120),
};

const summary = (
  overrides: Partial<JobSummary> & Pick<JobSummary, 'jobId' | 'displayId'>,
): JobSummary => ({
  revision: 4,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  requestedBy: person,
  createdAt: at(600),
  startedAt: at(300),
  finishedAt: null,
  progress: {
    total: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 3,
  },
  phase: null,
  exportSummary: null,
  importSummary: null,
  failure: null,
  cancelRequest: null,
  ...overrides,
});

/** State 17: the one import job of the executed plan runs its four changes. */
const runningJobs: JobSummary[] = [
  summary({
    jobId: updateJobId,
    displayId: 'CHG-001',
    action: 'apply-device-import',
    status: 'running',
    progress: {
      total: 4,
      succeeded: 2,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 2,
    },
  }),
];

/** State 17b: the one import job ended, and the Re-enable of 04XTBHJ failed. */
const finishedJobs: JobSummary[] = [
  summary({
    jobId: updateJobId,
    displayId: 'CHG-001',
    action: 'apply-device-import',
    status: 'completed-with-errors',
    finishedAt: at(150),
    progress: {
      total: 4,
      succeeded: 3,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
  }),
];

const importDetail = (overrides: Partial<JobDetail> = {}): JobDetail => ({
  jobId: importJobId,
  displayId: 'IMP-001',
  revision: 6,
  action: 'validate-device-import',
  status: 'completed',
  entityType: 'device',
  scope: { kind: 'rows', deviceCount: 7 },
  requestedBy: person,
  createdAt: at(900),
  startedAt: at(880),
  finishedAt: at(840),
  progress: {
    total: 7,
    succeeded: 7,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  phase: null,
  exportSummary: null,
  failure: null,
  importSummary: {
    mode: 'sync-changes',
    planState: 'open',
    proposed: 4,
    rejected: 2,
    refusal: null,
  },
  importSource: {
    name: 'devices-for-editing-EXP-001.csv',
    sourceType: 'csv',
    sizeBytes: 1024,
    rowsRead: 11,
    candidateRows: 9,
    tabTitle: null,
    refusalText: null,
  },
  plan: openPlan,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  exportFile: null,
  cancelRequest: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: at(60),
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  ...overrides,
});

const fieldChange = (
  field: 'annotatedLocation' | 'notes' | 'orgUnitPath',
  currentValue: string | null,
  newValue: string | null,
) => ({
  type: 'field' as const,
  field,
  operation: 'replace' as const,
  currentValue,
  newValue,
});

const report = (
  overrides: Partial<DeviceImportReport> = {},
): DeviceImportReport => ({
  jobId: importJobId,
  displayId: 'IMP-001',
  view: 'proposed',
  page: 0,
  pageCount: 1,
  counts: {
    rows: 6,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 4,
    rejected: 2,
  },
  refresh: { staleDevicesRead: 9, oldestObservedAt: at(3600) },
  changes: {
    fieldChanges: 3,
    fieldChangeDevices: 3,
    disable: 0,
    reenable: 1,
    deprovision: [],
  },
  lines: [
    {
      row: 2,
      deviceId: 'C0A1-0001',
      serialNumber: '01P0T1V',
      change: fieldChange('annotatedLocation', 'Room 12', 'Room 14'),
      column: null,
      submittedValue: null,
      reason: null,
      notRun: null,
      jobDisplayId: 'CHG-001',
      operationNumber: 1,
      outcome: 'succeeded',
    },
    {
      row: 3,
      deviceId: 'C0A1-0002',
      serialNumber: '02A1MB6',
      change: fieldChange('notes', 'Loaner', 'Clear value'),
      column: null,
      submittedValue: null,
      reason: null,
      notRun: null,
      jobDisplayId: 'CHG-001',
      operationNumber: 2,
      outcome: 'succeeded',
    },
    {
      row: 4,
      deviceId: 'C0A1-0003',
      serialNumber: '02QJANY',
      change: fieldChange('orgUnitPath', '/Chrome Devices/Lowell', '/Library'),
      column: null,
      submittedValue: null,
      reason: null,
      notRun: null,
      jobDisplayId: 'CHG-001',
      operationNumber: 3,
      outcome: 'pending',
    },
    {
      row: 5,
      deviceId: 'C0A1-0004',
      serialNumber: '04XTBHJ',
      change: {
        type: 'status',
        action: 'reenable',
        reason: null,
        currentValue: 'DISABLED',
        newValue: 'ACTIVE',
      },
      column: null,
      submittedValue: null,
      reason: null,
      notRun: null,
      jobDisplayId: 'CHG-001',
      operationNumber: 4,
      outcome: 'failed',
    },
  ],
  total: 4,
  plan: openPlan,
  ...overrides,
});

const operation = (
  operationId: string,
  outcome: JobOperation['outcome'],
  overrides: Partial<JobOperation> = {},
): JobOperation => ({
  operationId,
  deviceId: 'C0A1-0001',
  serialNumber: '01P0T1V',
  orgUnitPath: '/Chrome Devices/Lowell',
  field: 'annotatedLocation',
  operation: 'replace',
  baselineValue: 'Room 12',
  requestedValue: 'Room 14',
  outcome,
  outcomeReason: null,
  googleStatus: null,
  googleReason: null,
  observedValue: null,
  verifiedBy: null,
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: at(120),
  ...overrides,
});

const operationsPage = (operations: readonly JobOperation[]) => ({
  operations,
  nextCursor: null,
});

const response = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

/** The answer of Execute: the executed plan and the one import job that it created. */
const executeAnswer = () => ({
  plan: executedPlan,
  receipts: [
    {
      jobId: updateJobId,
      displayId: 'CHG-001',
      action: 'apply-device-import',
      status: 'accepted' as const,
      deviceCount: 3,
    },
  ],
  conflicts: 0,
  excluded: 0,
});

/** One `job-changed` message of the tab's shared feed. */
const jobEvent = (jobId: string, displayId: string, revision: number) => ({
  type: 'job-changed' as const,
  jobId,
  displayId,
  revision,
  requestedBy: person.id,
});

/**
 * A running import with twelve changes on two pages. The operations of the second page stay
 * held until the test releases them, so a navigation read owns the results cycle (R4).
 */
function heldNextPage() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  let detailReads = 0;
  let reportReads = 0;
  const line = (row: number) => ({
    ...report().lines[0],
    row,
    deviceId: `C0A1-${String(row).padStart(4, '0')}`,
    jobDisplayId: 'CHG-001',
    operationNumber: row,
    outcome: 'succeeded' as const,
  });
  const counts = {
    rows: 14,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 12,
    rejected: 2,
  };
  const pages = [
    report({
      plan: executedPlan,
      pageCount: 2,
      total: 12,
      counts,
      lines: Array.from({ length: 10 }, (_, index) => line(index + 1)),
    }),
    report({
      plan: executedPlan,
      page: 1,
      pageCount: 2,
      total: 12,
      counts,
      lines: [line(11), line(12)],
    }),
  ];
  const failedView = report({
    view: 'failed',
    plan: executedPlan,
    pageCount: 1,
    total: 0,
    counts,
    lines: [],
  });
  const request = vi.fn(async (path: string) => {
    if (path.includes('/operations?')) {
      const numbers =
        new URL(path, 'http://localhost').searchParams.get('number') ?? '';
      if (numbers === '11,12') {
        held = true;
        await gate;
      }
      return response(
        operationsPage(
          numbers
            .split(',')
            .filter(Boolean)
            .map((number) => operation(`CHG-001-${number}`, 'succeeded')),
        ),
      );
    }
    if (path.includes('/report?')) {
      reportReads += 1;
      const url = new URL(path, 'http://localhost');
      const page = Number(url.searchParams.get('page') ?? '0');
      return response(
        url.searchParams.get('view') === 'failed'
          ? failedView
          : pages[Math.min(page, pages.length - 1)],
      );
    }
    detailReads += 1;
    return response(
      importDetail({
        revision: 8,
        plan: executedPlan,
        planJobs: runningJobs,
        executionCounts: {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 1,
          notRun: 0,
        },
      }),
    );
  });
  return {
    request,
    release,
    state: () => ({ detailReads, reportReads, held }),
  };
}

/** The API of one executed import: its detail, its report views, and its operations. */
function api(
  state: {
    detail: () => JobDetail;
    proposed: () => DeviceImportReport;
    failed: () => DeviceImportReport;
    operations: () => readonly JobOperation[];
    rejected?: () => DeviceImportReport;
  },
  answer: () => Response = () => response(executeAnswer()),
) {
  return vi.fn(async (path: string, _body?: unknown) => {
    if (path.endsWith('/execute')) return answer();
    if (path.includes('/operations?')) {
      return response(operationsPage(state.operations()));
    }
    if (path.includes('/report?')) {
      const view = new URL(path, 'http://localhost').searchParams.get('view');
      if (view === 'rejected' && state.rejected)
        return response(state.rejected());
      return response(view === 'failed' ? state.failed() : state.proposed());
    }
    if (path.includes('/rejected')) return response({});
    return response(state.detail());
  });
}

function setup(
  request: ReturnType<typeof api>,
  detail: JobDetail = importDetail(),
) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          session: () => null,
          can: () => true,
          request,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(DeviceExportImportDialog);
  fixture.componentRef.setInput(
    'tabId',
    '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  );
  const store = TestBed.inject(DeviceExportImportStore);
  const sources: { url: string }[] = [];
  const listeners = new Map<string, (message: MessageEvent<string>) => void>();
  store.eventSource = (url: string) => {
    sources.push({ url });
    return {
      addEventListener: (name: string, handler: EventListener) => {
        listeners.set(name, handler as (message: MessageEvent<string>) => void);
      },
      close: () => undefined,
    } as never;
  };
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  /** One message of the tab's shared `/api/events` feed. */
  const emit = (name: string, data: unknown) => {
    const listener = listeners.get(name);
    if (!listener) throw new Error(`The feed holds no ${name} listener.`);
    listener({ data: JSON.stringify(data) } as MessageEvent<string>);
  };
  const render = async () => {
    // The job read, the report page, and the operations settle on microtasks and timers.
    for (let turn = 0; turn < 4; turn += 1) {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const panel = () =>
    element.querySelector<HTMLElement>('section[role="dialog"]');
  const text = () => panel()?.textContent?.replace(/\s+/g, ' ') ?? '';
  const button = (label: string) =>
    [...(panel()?.querySelectorAll('button') ?? [])].find(
      (candidate) =>
        candidate.textContent?.replace(/\s+/g, ' ').trim() === label,
    );
  return {
    fixture,
    element,
    store,
    render,
    panel,
    text,
    button,
    request,
    sources,
    detail,
    emit,
  };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
});

beforeEach(() => {
  TestBed.resetTestingModule();
});

/**
 * A running import with twelve changes on two pages. The detail read that an event or a shared
 * feed reopen starts stays held until the test releases it, so the detail owns the cycle (R4).
 */
function heldDetail() {
  let release: () => void = () => undefined;
  let holdNext = false;
  let detailReads = 0;
  let reportReads = 0;
  let operationsReads = 0;
  const line = (row: number) => ({
    ...report().lines[0],
    row,
    deviceId: `C0A1-${String(row).padStart(4, '0')}`,
    jobDisplayId: 'CHG-001',
    operationNumber: row,
    outcome: 'succeeded' as const,
  });
  const counts = {
    rows: 14,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 12,
    rejected: 2,
  };
  const pages = [
    report({
      plan: executedPlan,
      pageCount: 2,
      total: 12,
      counts,
      lines: Array.from({ length: 10 }, (_, index) => line(index + 1)),
    }),
    report({
      plan: executedPlan,
      page: 1,
      pageCount: 2,
      total: 12,
      counts,
      lines: [line(11), line(12)],
    }),
  ];
  const failedView = report({
    view: 'failed',
    plan: executedPlan,
    pageCount: 1,
    total: 0,
    counts,
    lines: [],
  });
  const request = vi.fn(async (path: string) => {
    if (path.includes('/operations?')) {
      operationsReads += 1;
      const numbers =
        new URL(path, 'http://localhost').searchParams.get('number') ?? '';
      return response(
        operationsPage(
          numbers
            .split(',')
            .filter(Boolean)
            .map((number) => operation(`CHG-001-${number}`, 'succeeded')),
        ),
      );
    }
    if (path.includes('/report?')) {
      reportReads += 1;
      const url = new URL(path, 'http://localhost');
      const page = Number(url.searchParams.get('page') ?? '0');
      return response(
        url.searchParams.get('view') === 'failed'
          ? failedView
          : pages[Math.min(page, pages.length - 1)],
      );
    }
    detailReads += 1;
    if (holdNext) {
      holdNext = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return response(
      importDetail({
        revision: 8,
        plan: executedPlan,
        planJobs: runningJobs,
        executionCounts: {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 1,
          notRun: 0,
        },
      }),
    );
  });
  return {
    request,
    hold: () => {
      holdNext = true;
    },
    release: () => release(),
    state: () => ({ detailReads, reportReads, operationsReads }),
  };
}

/**
 * An executed import whose next detail read stays held. The IMP revision stays 8, so a later
 * detail read that carries the same child revision has no other reason to read the results
 * (R5). The answer keeps the child revision that the read saw when it started, so a test can
 * raise the revision while that read stays held.
 */
function heldChildRead() {
  let holdNext = false;
  let release: () => void = () => undefined;
  let detailReads = 0;
  let reportReads = 0;
  let operationsReads = 0;
  let childRevision = 4;
  const request = vi.fn(async (path: string) => {
    if (path.includes('/operations?')) {
      operationsReads += 1;
      return response(
        operationsPage([
          operation('CHG-001-1', 'succeeded'),
          operation('CHG-001-2', 'succeeded'),
          operation('CHG-001-3', 'pending'),
          operation('CHG-001-4', 'failed', {
            operation: 'reenable',
            field: null,
            baselineValue: 'DISABLED',
            requestedValue: 'ACTIVE',
          }),
        ]),
      );
    }
    if (path.includes('/report?')) {
      reportReads += 1;
      const view = new URL(path, 'http://localhost').searchParams.get('view');
      return response(
        view === 'failed'
          ? report({ view: 'failed', plan: executedPlan, lines: [], total: 0 })
          : report({ plan: executedPlan }),
      );
    }
    detailReads += 1;
    const revision = childRevision;
    if (holdNext) {
      holdNext = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return response(
      importDetail({
        revision: 8,
        plan: executedPlan,
        planJobs: [{ ...runningJobs[0], revision }],
        executionCounts: {
          succeeded: 2,
          failed: 1,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 1,
          notRun: 0,
        },
      }),
    );
  });
  return {
    request,
    hold: () => {
      holdNext = true;
    },
    release: () => release(),
    setChildRevision: (revision: number) => {
      childRevision = revision;
    },
    state: () => ({ detailReads, reportReads, operationsReads }),
  };
}

/** One tab or pager control of the results table (states 17 and 17b). */
type ResultsControl = 'Next' | 'Previous' | 'Failed' | 'All changes';

function clickControl(element: HTMLElement, control: ResultsControl): void {
  const button =
    control === 'Next' || control === 'Previous'
      ? element.querySelector<HTMLButtonElement>(
          `button[aria-label="${control} results page"]`,
        )
      : [
          ...element.querySelectorAll<HTMLButtonElement>('.report-tabs button'),
        ].find((tab) => tab.textContent?.includes(control));
  expect(button).toBeDefined();
  button?.click();
}

/**
 * The reciprocal of the held-navigation cases: the IMP detail read owns the results cycle, and
 * the chosen tab or pager control waits for the whole cycle without starting a read of its own.
 */
async function expectHeldDetailQueues(
  control: ResultsControl,
  invalidation: 'event' | 'reopen',
) {
  const fixture = heldDetail();
  const { store, element, render, text, emit } = setup(fixture.request);
  store.openJob('IMP-001');
  await render();
  expect(store.step()).toBe('results');

  // Put the control where it changes the page or the tab.
  if (control === 'Previous') {
    clickControl(element, 'Next');
    await render();
    expect(store.reportPage()).toBe(1);
  }
  if (control === 'All changes') {
    clickControl(element, 'Failed');
    await render();
    expect(store.reportView()).toBe('failed');
  }

  // The invalidation starts the IMP detail read, and its answer stays held.
  fixture.hold();
  if (invalidation === 'event')
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 5));
  else emit('open', {});
  await new Promise((resolve) => setTimeout(resolve, 320));
  const held = fixture.state();
  expect(held.detailReads).toBe(2);

  // The chosen control waits for the whole cycle and starts no read of its own (R4).
  clickControl(element, control);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(fixture.state()).toEqual(held);
  if (control === 'Next') expect(store.reportPage()).toBe(0);
  if (control === 'Previous') expect(store.reportPage()).toBe(1);
  if (control === 'Failed') expect(store.reportView()).toBe('proposed');
  if (control === 'All changes') expect(store.reportView()).toBe('failed');

  fixture.release();
  await render();
  await render();
  await render();

  // The detail ended, so the queued choice shows its own page or tab (R4).
  if (control === 'Next') {
    expect(store.reportPage()).toBe(1);
    expect(text()).toContain('Rows 11–12 of 12 changes');
  }
  if (control === 'Previous') {
    expect(store.reportPage()).toBe(0);
    expect(text()).toContain('Rows 1–10 of 12 changes');
  }
  if (control === 'Failed') {
    expect(store.reportView()).toBe('failed');
    expect(text()).toContain('No change failed.');
  }
  if (control === 'All changes') {
    expect(store.reportView()).toBe('proposed');
    expect(text()).toContain('Rows 1–10 of 12 changes');
  }
  store.close();
}

describe('Execute and its results', () => {
  it('opens the Execute confirmation with the sequence, the rows that stay out, and the phrase', async () => {
    const request = api({
      detail: () => importDetail(),
      proposed: () => report(),
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [],
    });
    const { store, render, text, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('report');

    store.openConfirm();
    await render();

    expect(store.step()).toBe('confirm');
    // The question names the changes of the plan.
    expect(text()).toContain('Execute 4 changes on 4 devices?');
    expect(text()).toContain(
      'Execute creates one job. It runs the field changes and the status changes side by side.',
    );
    // The sequence: one numbered step holds the field lines and the Re-enable line (G4 A).
    const steps = [...(panel()?.querySelectorAll('.seq-job') ?? [])].map(
      (job) => ({
        number: job
          .closest('.seq-step')
          ?.querySelector('.phase-dot')
          ?.textContent?.trim(),
        action: job.querySelector('.seq-action > span')?.textContent?.trim(),
        line: job.querySelector('.seq-line')?.textContent?.trim() ?? null,
        scope: job.querySelector('.seq-scope')?.textContent?.trim(),
      }),
    );
    expect(steps).toEqual([
      {
        number: '1',
        action: 'Update device annotations',
        line: '3 field changes',
        scope: '3 devices',
      },
      {
        number: '1',
        action: 'Re-enable devices',
        line: null,
        scope: '1 device',
      },
    ]);
    expect(text()).toContain(
      'The 2 rejected rows stay out. Nothing in them runs.',
    );
    expect(
      panel()?.querySelector('ol[aria-label="Job that Execute creates"]'),
    ).not.toBeNull();
    expect(panel()?.querySelectorAll('ol.seq.plan > .seq-step')).toHaveLength(
      1,
    );
    expect(panel()?.querySelector('mat-form-field')).toBeNull();
  });

  it('keeps Execute disabled until the typed phrase matches a Deprovision plan', async () => {
    const request = api({
      detail: () => importDetail(),
      proposed: () =>
        report({
          changes: {
            fieldChanges: 3,
            fieldChangeDevices: 3,
            disable: 0,
            reenable: 1,
            deprovision: [
              { reason: 'DEPROVISION_REASON_RETIRING_DEVICE', devices: 1 },
            ],
          },
        }),
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [],
    });
    const { store, render, text, panel, button } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    expect(text()).toContain(
      'Deprovision removes these devices from active management.',
    );
    expect(text()).toContain('Type DEPROVISION to confirm');
    const execute = () =>
      [...(panel()?.querySelectorAll('button') ?? [])].find((candidate) =>
        /^Execute \d+ changes$/.test(
          candidate.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        ),
      );
    expect(execute()?.disabled).toBe(true);

    // A wrong phrase keeps Execute disabled and shows the error of the built sheet.
    const input = panel()?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('the typed phrase field is missing');
    input.value = 'deprovisions';
    input.dispatchEvent(new Event('input'));
    await render();
    expect(execute()?.disabled).toBe(true);
    expect(text()).toContain('The phrase does not match. Type DEPROVISION.');

    input.value = 'DEPROVISION';
    input.dispatchEvent(new Event('input'));
    await render();
    expect(execute()?.disabled).toBe(false);
    expect(text()).not.toContain('The phrase does not match.');
    expect(button('Back to review')).not.toBeUndefined();
  });

  it('sends the plan and the typed phrase, then shows the results', async () => {
    let executed = false;
    const request = api(
      {
        detail: () =>
          executed
            ? importDetail({
                plan: executedPlan,
                planJobs: runningJobs,
                executionCounts: {
                  succeeded: 2,
                  failed: 0,
                  unknown: 0,
                  skipped: 0,
                  expired: 0,
                  cancelled: 0,
                  pending: 2,
                  notRun: 0,
                },
              })
            : importDetail(),
        proposed: () => report({ plan: executed ? executedPlan : openPlan }),
        failed: () => report({ view: 'failed', lines: [], total: 0 }),
        operations: () => [
          operation('CHG-001-1', 'succeeded'),
          operation('CHG-001-2', 'succeeded'),
          operation('CHG-001-3', 'pending'),
          operation('CHG-001-4', 'pending', {
            operation: 'reenable',
            field: null,
            baselineValue: 'DISABLED',
            requestedValue: 'ACTIVE',
          }),
        ],
      },
      () => {
        executed = true;
        return response(executeAnswer());
      },
    );
    const { store, render, request: calls } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    const accepted = await store.execute();
    await render();

    expect(accepted).toBe(true);
    const post = calls.mock.calls.find(([path]) =>
      String(path).endsWith('/execute'),
    );
    expect(post?.[1]).toEqual({
      planId,
      planRevision: 2,
      typedPhrase: null,
    });
    expect(store.step()).toBe('results');
  });

  it('names a permission refusal and stays on the confirmation', async () => {
    const request = api(
      {
        detail: () => importDetail(),
        proposed: () => report(),
        failed: () => report({ view: 'failed', lines: [], total: 0 }),
        operations: () => [],
      },
      () => response({ error: 'forbidden' }, 403),
    );
    const { store, render, text } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    await expect(store.execute()).resolves.toBe(false);
    await render();

    expect(store.step()).toBe('confirm');
    expect(text()).toContain(
      'You do not have permission to execute this plan.',
    );
  });

  it('shows the count sum, the jobs band, and the result of each change', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: runningJobs,
          executionCounts: {
            succeeded: 2,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 2,
            notRun: 0,
          },
        }),
      proposed: () =>
        report({
          plan: executedPlan,
          lines: [
            report().lines[0],
            report().lines[1],
            report().lines[2],
            // The status change runs in the one import job, which is still running.
            { ...report().lines[3], outcome: 'pending' },
          ],
        }),
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [
        operation('CHG-001-1', 'succeeded'),
        operation('CHG-001-2', 'succeeded'),
        operation('CHG-001-3', 'pending'),
        operation('CHG-001-4', 'pending', {
          operation: 'reenable',
          field: null,
          baselineValue: 'DISABLED',
          requestedValue: 'ACTIVE',
        }),
      ],
    });
    const { store, render, text, panel } = setup(request);
    store.openJob('IMP-001');
    await render();

    expect(store.step()).toBe('results');
    // The count sum: 4 changes = 2 Succeeded + 2 Pending.
    const sum = [
      ...(panel()?.querySelectorAll('.rs-sum .count-term') ?? []),
    ].map(
      (term) =>
        `${term.querySelector('dd')?.textContent?.trim()} ${term
          .querySelector('dt')
          ?.textContent?.trim()}`,
    );
    expect(sum).toEqual(['4 changes', '2 Succeeded', '2 Pending']);
    // The live indicator belongs to state 17, and no end time shows while a job runs.
    expect(text()).toContain('Updated live');
    expect(text()).not.toContain('Finished ');

    // The jobs band: the one import job of the plan, with its bar and its own progress.
    const jobs = [...(panel()?.querySelectorAll('.job-item') ?? [])].map(
      (job) => job.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toContain('CHG-001');
    expect(jobs[0]).toContain('Import changes');
    expect(jobs[0]).toContain('Running');
    expect(jobs[0]).toContain('2 of 4 complete · 2 pending');
    expect(
      panel()?.querySelectorAll('.job-progress mat-progress-bar'),
    ).toHaveLength(1);

    // The table keeps the report columns and adds the Result column.
    const head = [...(panel()?.querySelectorAll('th') ?? [])].map((cell) =>
      cell.textContent?.trim(),
    );
    expect(head).toEqual([
      'Row',
      'Device',
      'Change',
      'Current value',
      'New value',
      'Result',
    ]);
    const results = [...(panel()?.querySelectorAll('td.col-result') ?? [])].map(
      (cell) => cell.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(results).toEqual(['Succeeded', 'Succeeded', 'Pending', 'Pending']);
    expect(text()).toContain('Rows 1–4 of 4 changes');
  });

  it('replaces the live line with the end time when every job is final', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: finishedJobs,
          executionCounts: {
            succeeded: 3,
            failed: 1,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 0,
          },
        }),
      proposed: () => report({ plan: executedPlan }),
      failed: () =>
        report({
          view: 'failed',
          plan: executedPlan,
          lines: [report().lines[3]],
          total: 1,
        }),
      operations: () => [
        operation('CHG-001-1', 'succeeded'),
        operation('CHG-001-2', 'succeeded'),
        operation('CHG-001-3', 'succeeded'),
        operation('CHG-001-4', 'failed', {
          operation: 'reenable',
          field: null,
          baselineValue: 'DISABLED',
          requestedValue: 'ACTIVE',
          outcomeReason: 'status-conflict',
          googleReason:
            'A device with status ACTIVE does not allow this action.',
        }),
      ],
    });
    const { store, render, text, panel } = setup(request);
    store.openJob('IMP-001');
    await render();

    expect(text()).not.toContain('Updated live');
    expect(text()).toContain('Finished ');
    const sum = [
      ...(panel()?.querySelectorAll('.rs-sum .count-term') ?? []),
    ].map(
      (term) =>
        `${term.querySelector('dd')?.textContent?.trim()} ${term
          .querySelector('dt')
          ?.textContent?.trim()}`,
    );
    expect(sum).toEqual(['4 changes', '3 Succeeded', '1 Failed']);

    // The Failed tab lists the failed Re-enable with the Google reason under its chip.
    const cells = () => panel()?.querySelectorAll('td.col-result') ?? [];
    expect(cells()).toHaveLength(4);
    store.setReportView('failed');
    await render();
    expect(store.reportView()).toBe('failed');
    const failed = [...(panel()?.querySelectorAll('td.col-result') ?? [])].map(
      (cell) => cell.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(failed).toEqual([
      'Failed A device with status ACTIVE does not allow this action.',
    ]);
    expect(text()).toContain('04XTBHJ');
    expect(text()).toContain('Re-enable');
  });

  it('shows the count pill of each tab and the empty Failed view', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: finishedJobs,
          executionCounts: {
            succeeded: 4,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 0,
          },
        }),
      proposed: () =>
        report({
          plan: executedPlan,
          // The proposed row count names devices. The All changes pill counts change lines,
          // which the report total carries (R2).
          counts: {
            rows: 6,
            unchanged: 0,
            noChangeNeeded: 0,
            proposed: 2,
            rejected: 4,
          },
          total: 4,
        }),
      failed: () =>
        report({ view: 'failed', plan: executedPlan, lines: [], total: 0 }),
      operations: () => [operation('CHG-001-1', 'succeeded')],
    });
    const { store, render, text, panel } = setup(request);
    store.openJob('IMP-001');
    await render();

    const tabs = [
      ...(panel()?.querySelectorAll('.report-tabs button') ?? []),
    ].map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim());
    expect(tabs).toEqual(['All changes 4', 'Failed 0']);

    store.setReportView('failed');
    await render();
    expect(text()).toContain('No change failed.');
  });

  it('reads the next page of the results with the operations of that page', async () => {
    const first = report({
      plan: executedPlan,
      pageCount: 2,
      counts: {
        rows: 16,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 14,
        rejected: 2,
      },
      total: 14,
    });
    const second = report({
      plan: executedPlan,
      page: 1,
      pageCount: 2,
      counts: first.counts,
      total: 14,
      lines: [
        {
          ...report().lines[0],
          row: 12,
          deviceId: '05ZZZZZ',
          jobDisplayId: 'CHG-001',
          operationNumber: 9,
          outcome: 'succeeded',
        },
      ],
    });
    const request = vi.fn(async (path: string) => {
      if (path.includes('/operations?')) {
        const numbers = new URL(path, 'http://localhost').searchParams.get(
          'number',
        );
        return response(
          operationsPage(
            numbers === '9'
              ? [operation('CHG-001-9', 'succeeded', { deviceId: '05ZZZZZ' })]
              : [
                  operation('CHG-001-1', 'succeeded'),
                  operation('CHG-001-2', 'succeeded'),
                  operation('CHG-001-3', 'succeeded'),
                  operation('CHG-001-4', 'succeeded', {
                    operation: 'reenable',
                    field: null,
                  }),
                ],
          ),
        );
      }
      if (path.includes('/report?')) {
        const page = new URL(path, 'http://localhost').searchParams.get('page');
        return response(page === '1' ? second : first);
      }
      return response(
        importDetail({
          plan: executedPlan,
          planJobs: finishedJobs,
          executionCounts: {
            succeeded: 14,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 0,
          },
        }),
      );
    });
    const { store, render, text, request: calls } = setup(request);
    store.openJob('IMP-001');
    await render();
    expect(text()).toContain('Rows 1–4 of 14 changes');

    store.nextReportPage();
    await render();

    expect(store.reportPage()).toBe(1);
    expect(text()).toContain('Rows 11–11 of 14 changes');
    const numbers = calls.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes('/operations?'))
      .map((path) =>
        new URL(path, 'http://localhost').searchParams.get('number'),
      );
    // Each page reads its own operations: the second page asks for its one operation.
    expect(numbers).toContain('9');
  });

  it('opens the results from the Activity row of an executed import', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: finishedJobs,
          executionCounts: {
            succeeded: 4,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 0,
          },
        }),
      proposed: () => report({ plan: executedPlan }),
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [operation('CHG-001-1', 'succeeded')],
    });
    const { store, render, text, panel } = setup(request);
    // The Devices page opens the dialog at `/devices?job=IMP-001` (behavior 5).
    store.openJob('IMP-001');
    await render();

    expect(store.step()).toBe('results');
    expect(text()).toContain('Executed by Review administrator');
    // The results section carries its own accessible name (section 8).
    expect(
      panel()?.querySelector('section[aria-label="Execution results"]'),
    ).not.toBeNull();
  });

  it('keeps one shared feed and opens no EventSource of its own', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: finishedJobs,
          executionCounts: {
            succeeded: 4,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 0,
          },
        }),
      proposed: () => report({ plan: executedPlan }),
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [operation('CHG-001-1', 'succeeded')],
    });
    const { store, render, sources } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();
    await store.execute();
    await render();
    store.nextReportPage();
    await render();

    expect(sources).toEqual([{ url: '/api/events' }]);
  });

  it('keeps the Execute confirmation and its phrase across unchanged-plan rereads', async () => {
    let plan: JobImportPlan = { ...openPlan };
    const base = api({
      detail: () => importDetail({ plan }),
      proposed: () => report({ plan }),
      failed: () => report({ view: 'failed', plan, lines: [], total: 0 }),
      operations: () => [],
    });
    // Hold the next detail read so the confirmation is open while it lands.
    let holdNext = false;
    let release!: () => void;
    const request = vi.fn(async (path: string, body?: unknown) => {
      if (holdNext && path.endsWith('/IMP-001')) {
        holdNext = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return base(path, body);
    });
    const { store, render, text } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();
    store.typedPhrase.set('DEPROVISION');
    await render();

    // A late initial-open read and a later reread of the same frozen plan keep the step.
    holdNext = true;
    const late = store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('confirm');
    expect(release).toBeDefined();
    release();
    await late;
    await render();
    expect(store.step()).toBe('confirm');
    expect(store.typedPhrase()).toBe('DEPROVISION');
    expect(text()).toContain('Execute 4 changes on 4 devices?');

    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('confirm');

    // A relevant plan change invalidates the confirmation and reads the new plan.
    plan = { ...openPlan, revision: 3 };
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('report');
    expect(store.plan()?.revision).toBe(3);
  });

  it('leaves the confirmation when the plan is cancelled', async () => {
    let plan: JobImportPlan = { ...openPlan };
    const request = api({
      detail: () => importDetail({ plan }),
      proposed: () => report({ plan }),
      failed: () => report({ view: 'failed', plan, lines: [], total: 0 }),
      operations: () => [],
    });
    const { store, render, text } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();
    expect(store.step()).toBe('confirm');

    plan = {
      ...openPlan,
      revision: 3,
      state: 'cancelled',
      changedBy: person,
      changedAt: at(30),
    };
    store.openJob('IMP-001');
    await render();

    expect(store.step()).toBe('report');
    expect(store.plan()?.state).toBe('cancelled');
    expect(text()).toContain('Cancelled by Review administrator');
  });

  it('counts devices, changes, and status jobs in their own units', async () => {
    const overlapping = report({
      counts: {
        rows: 8,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 4,
        rejected: 4,
      },
      changes: {
        fieldChanges: 5,
        fieldChangeDevices: 3,
        disable: 2,
        reenable: 0,
        deprovision: [],
      },
      total: 7,
    });
    const request = api({
      detail: () => importDetail(),
      proposed: () => overlapping,
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [],
    });
    const { store, render, text, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    // Seven change lines on four proposed rows. A field change and a Disable of one device
    // count once in the device total (R2).
    expect(text()).toContain('Execute 7 changes on 4 devices?');
    // One job holds the field changes and the Disable change (G3 A).
    expect(text()).toContain(
      'Execute creates one job. It runs the field changes and the status changes side by side.',
    );
    const actions = [...(panel()?.querySelectorAll('.seq-job') ?? [])]
      .map((job) =>
        job.querySelector('.seq-action > span')?.textContent?.trim(),
      )
      .filter((action) => action);
    expect(actions).toEqual(['Update device annotations', 'Disable devices']);
    // The two lines sit in one numbered step.
    expect(
      [...(panel()?.querySelectorAll('ol.seq.plan > .seq-step') ?? [])].length,
    ).toBe(1);
  });

  it('matches the API phrase comparison exactly', async () => {
    let executed = false;
    const request = api(
      {
        detail: () =>
          executed
            ? importDetail({
                plan: executedPlan,
                planJobs: runningJobs,
                executionCounts: {
                  succeeded: 0,
                  failed: 0,
                  unknown: 0,
                  skipped: 0,
                  expired: 0,
                  cancelled: 0,
                  pending: 1,
                  notRun: 0,
                },
              })
            : importDetail(),
        proposed: () =>
          report({
            plan: executed ? executedPlan : openPlan,
            changes: {
              fieldChanges: 3,
              fieldChangeDevices: 3,
              disable: 0,
              reenable: 1,
              deprovision: [
                { reason: 'DEPROVISION_REASON_RETIRING_DEVICE', devices: 1 },
              ],
            },
          }),
        failed: () => report({ view: 'failed', lines: [], total: 0 }),
        operations: () => [],
      },
      () => {
        executed = true;
        return response(executeAnswer());
      },
    );
    const { store, render, text, panel, request: calls } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    const input = panel()?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('the typed phrase field is missing');
    const execute = () =>
      [...(panel()?.querySelectorAll('button') ?? [])].find((candidate) =>
        /^Execute \d+ changes$/.test(
          candidate.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        ),
      );

    // The API compares the trimmed phrase exactly, so lowercase never enables Execute (R3).
    input.value = 'deprovision';
    input.dispatchEvent(new Event('input'));
    await render();
    expect(execute()?.disabled).toBe(true);
    expect(text()).toContain('The phrase does not match. Type DEPROVISION.');

    // Whitespace around the exact phrase matches, and the request sends the trimmed phrase.
    input.value = ' DEPROVISION ';
    input.dispatchEvent(new Event('input'));
    await render();
    expect(execute()?.disabled).toBe(false);
    await execute()?.click();
    await render();

    const post = calls.mock.calls.find(([path]) =>
      String(path).endsWith('/execute'),
    );
    expect(post?.[1]).toEqual({
      planId,
      planRevision: 2,
      typedPhrase: 'DEPROVISION',
    });
    expect(store.step()).toBe('results');
  });

  it('runs one complete results read at a time and coalesces an event during it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let detailReads = 0;
    let reportReads = 0;
    let operationsReads = 0;
    let impRevision = 8;
    const request = vi.fn(async (path: string) => {
      if (path.includes('/operations?')) {
        operationsReads += 1;
        await gate;
        return response(
          operationsPage([
            operation('CHG-001-1', 'succeeded'),
            operation('CHG-001-4', 'pending', {
              operation: 'reenable',
              field: null,
            }),
          ]),
        );
      }
      if (path.includes('/report?')) {
        reportReads += 1;
        const view = new URL(path, 'http://localhost').searchParams.get('view');
        return response(
          view === 'failed'
            ? report({
                view: 'failed',
                plan: executedPlan,
                lines: [],
                total: 0,
              })
            : report({ plan: executedPlan }),
        );
      }
      detailReads += 1;
      return response(
        importDetail({
          revision: impRevision,
          plan: executedPlan,
          planJobs: runningJobs,
          executionCounts: {
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 1,
            notRun: 0,
          },
        }),
      );
    });
    const { store, render, emit } = setup(request);
    store.openJob('IMP-001');
    await render();
    expect(detailReads).toBe(1);
    expect(reportReads).toBe(2);
    expect(operationsReads).toBe(1);

    // Two newer plan-job events arrive while the first operations read is held.
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 5));
    await new Promise((resolve) => setTimeout(resolve, 300));
    impRevision = 9;
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 6));
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The detail read waits for the whole cycle, so no second page or operations read starts
    // while the first one is held (R4).
    expect(detailReads).toBe(1);
    expect(reportReads).toBe(2);
    expect(operationsReads).toBe(1);
    release();
    await render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await render();

    // The events coalesce into one later complete cycle of the page and its operations (R4).
    expect(detailReads).toBe(2);
    expect(reportReads).toBe(4);
    expect(operationsReads).toBe(2);
  });

  it('keeps the Failed tab chosen during a held next page when a job event arrives', async () => {
    const fixture = heldNextPage();
    const { store, element, render, text, emit } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('results');
    expect(text()).toContain('Rows 1–10 of 12 changes');
    const next = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Next results page"]',
    );
    const failed = [
      ...element.querySelectorAll<HTMLButtonElement>('.report-tabs button'),
    ].find((tab) => tab.textContent?.includes('Failed'));
    expect(next?.disabled).toBe(false);
    expect(failed).toBeDefined();

    // The next page reads its report and then holds its operations.
    next?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.reportPage()).toBe(1);
    expect(fixture.state().held).toBe(true);
    const held = fixture.state();

    // The person chooses Failed while that page still holds its operations, and a newer
    // plan-job event arrives. No detail read starts during the held navigation (R4).
    failed?.click();
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 5));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fixture.state()).toEqual(held);
    expect(store.reportView()).toBe('proposed');

    fixture.release();
    await render();
    await render();
    await render();

    // The queued tab opens, and the background reconcile keeps it (R4).
    expect(store.reportView()).toBe('failed');
    expect(store.reportPage()).toBe(0);
    expect(text()).toContain('No change failed.');
    expect(failed?.textContent).toContain('Failed');
    store.close();
  });

  it('keeps the Failed tab chosen during a held next page when the shared feed reopens', async () => {
    const fixture = heldNextPage();
    const { store, element, render, text, emit } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('results');
    const next = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Next results page"]',
    );
    const failed = [
      ...element.querySelectorAll<HTMLButtonElement>('.report-tabs button'),
    ].find((tab) => tab.textContent?.includes('Failed'));

    next?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.reportPage()).toBe(1);
    expect(fixture.state().held).toBe(true);
    const held = fixture.state();

    // The shared feed reopens after a reconnect, and the person chooses Failed while the
    // held page still owns the cycle.
    failed?.click();
    emit('open', {});
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fixture.state()).toEqual(held);
    expect(store.reportView()).toBe('proposed');

    fixture.release();
    await render();
    await render();
    await render();

    expect(store.reportView()).toBe('failed');
    expect(store.reportPage()).toBe(0);
    expect(text()).toContain('No change failed.');
    store.close();
  });

  // The reciprocal R4 cases: the detail read owns the slot first, and every results control
  // queues behind it while keeping the page or tab that the person chose.
  it('holds Next behind a detail read that a job event started', async () => {
    await expectHeldDetailQueues('Next', 'event');
  });

  it('holds Previous behind a detail read that a feed reopen started', async () => {
    await expectHeldDetailQueues('Previous', 'reopen');
  });

  it('holds the Failed tab behind a detail read that a job event started', async () => {
    await expectHeldDetailQueues('Failed', 'event');
  });

  it('holds All changes behind a detail read that a feed reopen started', async () => {
    await expectHeldDetailQueues('All changes', 'reopen');
  });

  it('holds Next behind a detail read that a feed reopen started', async () => {
    await expectHeldDetailQueues('Next', 'reopen');
  });

  it('holds Previous behind a detail read that a job event started', async () => {
    await expectHeldDetailQueues('Previous', 'event');
  });

  it('holds the Failed tab behind a detail read that a feed reopen started', async () => {
    await expectHeldDetailQueues('Failed', 'reopen');
  });

  it('holds All changes behind a detail read that a job event started', async () => {
    await expectHeldDetailQueues('All changes', 'event');
  });

  it('reconciles the results page after reentry when only a child job changed', async () => {
    let childRevision = 4;
    let status: 'running' | 'failed' = 'running';
    let outcome: 'pending' | 'failed' = 'pending';
    const jobs = (): JobSummary[] => [
      {
        ...runningJobs[0],
        revision: childRevision,
        status,
        progress: {
          total: 4,
          succeeded: outcome === 'failed' ? 3 : 2,
          failed: outcome === 'failed' ? 1 : 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: outcome === 'failed' ? 0 : 1,
        },
      },
    ];
    const proposedLines = () => [
      report().lines[0],
      report().lines[1],
      report().lines[2],
      { ...report().lines[3], outcome },
    ];
    const request = vi.fn(async (path: string) => {
      if (path.includes('/operations?')) {
        return response(
          operationsPage([
            operation('CHG-001-1', 'succeeded'),
            operation('CHG-001-2', 'succeeded'),
            operation('CHG-001-3', 'succeeded'),
            operation('CHG-001-4', outcome, {
              operation: 'reenable',
              field: null,
              baselineValue: 'DISABLED',
              requestedValue: 'ACTIVE',
              outcomeReason: outcome === 'failed' ? 'status-conflict' : null,
              googleReason:
                outcome === 'failed'
                  ? 'A device with status ACTIVE does not allow this action.'
                  : null,
            }),
          ]),
        );
      }
      if (path.includes('/report?')) {
        const view = new URL(path, 'http://localhost').searchParams.get('view');
        if (view === 'failed') {
          const lines = outcome === 'failed' ? [proposedLines()[3]] : [];
          return response(
            report({
              view: 'failed',
              plan: executedPlan,
              lines,
              total: lines.length,
            }),
          );
        }
        return response(report({ plan: executedPlan, lines: proposedLines() }));
      }
      return response(
        importDetail({
          // The IMP header revision stays the same; only the child job changes (R5).
          revision: 8,
          plan: executedPlan,
          planJobs: jobs(),
          executionCounts: {
            succeeded: outcome === 'failed' ? 3 : 2,
            failed: outcome === 'failed' ? 1 : 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: outcome === 'failed' ? 0 : 1,
            notRun: 0,
          },
        }),
      );
    });
    const { store, render, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    const resultCells = () =>
      [...(panel()?.querySelectorAll('td.col-result') ?? [])].map((cell) =>
        cell.textContent?.replace(/\s+/g, ' ').trim(),
      );
    expect(resultCells()[3]).toBe('Pending');

    // The dialog closes, the child job fails, and the IMP revision never changes.
    store.close();
    status = 'failed';
    outcome = 'failed';
    childRevision = 5;
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('results');
    expect(resultCells()[3]).toContain('Failed');
    expect(resultCells()[3]).toContain(
      'A device with status ACTIVE does not allow this action.',
    );

    // The Failed tab keeps its page. A change that moves from failed to pending leaves it.
    await store.setReportView('failed');
    await render();
    expect(resultCells()).toHaveLength(1);

    store.close();
    outcome = 'pending';
    childRevision = 6;
    store.openJob('IMP-001');
    await render();
    expect(store.reportView()).toBe('failed');
    expect(store.reportPage()).toBe(0);
    expect(resultCells()).toHaveLength(0);
  });

  it('starts no results read when an ordinary detail read sees the same child revision', async () => {
    const fixture = heldChildRead();
    const { store, render, emit } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();
    expect(fixture.state()).toEqual({
      detailReads: 1,
      reportReads: 2,
      operationsReads: 1,
    });

    // A plan job event starts a detail read, and that read stays held.
    fixture.hold();
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 5));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fixture.state().detailReads).toBe(2);

    // A second event while the read is held queues one later detail read.
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 6));
    await new Promise((resolve) => setTimeout(resolve, 300));
    fixture.release();
    await render();
    await render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await render();

    // The held read answers its pending event. The queued read holds the same child
    // revision, so it reads no results page (R5).
    expect(fixture.state()).toEqual({
      detailReads: 3,
      reportReads: 4,
      operationsReads: 2,
    });
  });

  it('starts one results read when a detail read sees a newer child revision', async () => {
    const fixture = heldChildRead();
    const { store, render, emit } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();

    fixture.hold();
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 5));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fixture.state().detailReads).toBe(2);

    // The child job moves while the detail read stays held, and one later read is queued.
    fixture.setChildRevision(5);
    emit('job-changed', jobEvent(updateJobId, 'CHG-001', 6));
    await new Promise((resolve) => setTimeout(resolve, 300));
    fixture.release();
    await render();
    await render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await render();

    // The held read answers its pending event, and the queued read sees the newer child
    // revision, so it reads the results page once (R5).
    expect(fixture.state()).toEqual({
      detailReads: 3,
      reportReads: 6,
      operationsReads: 3,
    });
  });

  it('reconciles the results page after a feed reopen with unchanged revisions', async () => {
    const fixture = heldChildRead();
    const { store, render, emit } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();
    expect(fixture.state()).toEqual({
      detailReads: 1,
      reportReads: 2,
      operationsReads: 1,
    });

    // Every shared feed open reconciles the retained page, even with no new revision (R5).
    emit('open', {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    await render();
    await render();

    expect(fixture.state()).toEqual({
      detailReads: 2,
      reportReads: 4,
      operationsReads: 2,
    });
  });

  it('reconciles the results page after a reentry with unchanged revisions', async () => {
    const fixture = heldChildRead();
    const { store, render } = setup(fixture.request);
    store.openJob('IMP-001');
    await render();
    expect(fixture.state()).toEqual({
      detailReads: 1,
      reportReads: 2,
      operationsReads: 1,
    });

    // The dialog closes and reopens on the same job with no new revision. The reentry
    // still reconciles the page that it kept (R5).
    store.close();
    store.openJob('IMP-001');
    await render();
    await render();

    expect(fixture.state()).toEqual({
      detailReads: 2,
      reportReads: 4,
      operationsReads: 2,
    });
  });

  it('describes a lost Execute answer as unconfirmed and keeps the plan identity', async () => {
    let failNext = true;
    let executed = false;
    const request = vi.fn(async (path: string, _body?: unknown) => {
      if (path.endsWith('/execute')) {
        if (failNext) {
          failNext = false;
          throw new TypeError('The answer was lost.');
        }
        executed = true;
        return response(executeAnswer());
      }
      if (path.includes('/operations?')) {
        return response(operationsPage([operation('CHG-001-1', 'pending')]));
      }
      if (path.includes('/report?')) {
        const view = new URL(path, 'http://localhost').searchParams.get('view');
        return response(
          view === 'failed'
            ? report({
                view: 'failed',
                plan: executedPlan,
                lines: [],
                total: 0,
              })
            : report({ plan: executed ? executedPlan : openPlan }),
        );
      }
      return response(
        importDetail(
          executed
            ? {
                plan: executedPlan,
                planJobs: runningJobs,
                executionCounts: {
                  succeeded: 0,
                  failed: 0,
                  unknown: 0,
                  skipped: 0,
                  expired: 0,
                  cancelled: 0,
                  pending: 1,
                  notRun: 0,
                },
              }
            : {},
        ),
      );
    });
    const { store, render, text, request: calls } = setup(request);
    store.openJob('IMP-001');
    await render();
    store.openConfirm();
    await render();

    await expect(store.execute()).resolves.toBe(false);
    await render();

    // The lost answer never claims that the plan did not run (R6).
    expect(text()).toContain(
      'Cannot reach Campus Commander. The plan may have run. Check this import before you execute again.',
    );
    expect(text()).not.toContain('The plan did not run.');
    // The reread keeps the confirmation and the original plan identity.
    expect(store.step()).toBe('confirm');
    expect(store.plan()?.planId).toBe(planId);
    expect(store.plan()?.revision).toBe(2);

    // A retry reuses the same plan identity.
    await expect(store.execute()).resolves.toBe(true);
    await render();
    const posts = calls.mock.calls.filter(([path]) =>
      String(path).endsWith('/execute'),
    );
    expect(posts).toHaveLength(2);
    expect(posts[0][1]).toEqual(posts[1][1]);
    expect(store.step()).toBe('results');
  });

  it('shows no wait note while the one import job runs', async () => {
    const jobs = (): JobSummary[] => [
      {
        ...runningJobs[0],
        revision: 5,
        status: 'running',
        progress: {
          total: 4,
          succeeded: 3,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 1,
        },
      },
    ];
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: jobs(),
          executionCounts: {
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 1,
            notRun: 0,
          },
        }),
      proposed: () =>
        report({
          plan: executedPlan,
          lines: [
            report().lines[0],
            report().lines[1],
            report().lines[2],
            { ...report().lines[3], outcome: 'pending' },
          ],
        }),
      failed: () =>
        report({ view: 'failed', plan: executedPlan, lines: [], total: 0 }),
      operations: () => [
        operation('CHG-001-1', 'succeeded'),
        operation('CHG-001-2', 'succeeded'),
        operation('CHG-001-3', 'succeeded'),
        operation('CHG-001-4', 'pending', {
          operation: 'reenable',
          field: null,
          baselineValue: 'DISABLED',
          requestedValue: 'ACTIVE',
        }),
      ],
    });
    const { store, render, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    const cells = [...(panel()?.querySelectorAll('td.col-result') ?? [])].map(
      (cell) => cell.textContent?.replace(/\s+/g, ' ').trim(),
    );
    // The one import job runs its pending status change, so no update job blocks it (R7).
    expect(cells[3]).toBe('Pending');
  });

  it('shows no wait note for a one-change import job', async () => {
    const request = api({
      detail: () =>
        importDetail({
          plan: executedPlan,
          planJobs: [
            {
              ...runningJobs[0],
              revision: 5,
              status: 'running',
              progress: {
                total: 1,
                succeeded: 0,
                failed: 0,
                unknown: 0,
                skipped: 0,
                expired: 0,
                cancelled: 0,
                pending: 1,
              },
            },
          ],
          executionCounts: {
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 1,
            notRun: 0,
          },
        }),
      proposed: () =>
        report({
          plan: executedPlan,
          lines: [
            report().lines[0],
            report().lines[1],
            report().lines[2],
            { ...report().lines[3], outcome: 'pending' },
          ],
        }),
      failed: () =>
        report({ view: 'failed', plan: executedPlan, lines: [], total: 0 }),
      operations: () => [
        operation('CHG-001-1', 'succeeded'),
        operation('CHG-001-2', 'succeeded'),
        operation('CHG-001-3', 'succeeded'),
        operation('CHG-001-4', 'pending', {
          operation: 'reenable',
          field: null,
          baselineValue: 'DISABLED',
          requestedValue: 'ACTIVE',
        }),
      ],
    });
    const { store, render, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    const cells = [...(panel()?.querySelectorAll('td.col-result') ?? [])].map(
      (cell) => cell.textContent?.replace(/\s+/g, ' ').trim(),
    );
    // The one import job has no update job to wait for (R7).
    expect(cells[3]).toBe('Pending');
  });
});

/** S2-F2: the import rejection reason and an executed plan after a lost answer. */
describe('the import rejection reason and scope-changed at the execute', () => {
  it('shows the server reason text of a rejected row in the Reason cell', async () => {
    const reason = 'The org unit /Outside is outside the file template.';
    const rejectedView = report({
      view: 'rejected',
      pageCount: 1,
      total: 1,
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
      lines: [
        {
          row: 2,
          deviceId: null,
          serialNumber: null,
          change: null,
          column: 'orgUnitPath',
          submittedValue: '/Outside',
          reason,
          notRun: null,
          jobDisplayId: null,
          operationNumber: null,
          outcome: null,
        },
      ],
      plan: openPlan,
    });
    const request = api({
      detail: () =>
        importDetail({
          importSummary: {
            mode: 'sync-changes',
            planState: 'open',
            proposed: 0,
            rejected: 1,
            refusal: null,
          },
        }),
      proposed: () => report(),
      rejected: () => rejectedView,
      failed: () => report({ view: 'failed', lines: [], total: 0 }),
      operations: () => [],
    });
    const { store, render, panel } = setup(request);
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('report');
    expect(store.reportView()).toBe('rejected');
    const cell = panel()?.querySelector('td.col-reason');
    expect(cell?.textContent?.replace(/\s+/g, ' ').trim()).toContain(reason);
  });

  it('opens the results of an executed plan after a lost answer and offers no Validate again (S2-F2)', async () => {
    const executedDetail = importDetail({
      revision: 8,
      status: 'completed',
      plan: executedPlan,
      planJobs: runningJobs,
      executionCounts: {
        succeeded: 2,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 2,
        notRun: 0,
      },
      importSummary: {
        mode: 'sync-changes',
        planState: 'executed',
        proposed: 4,
        rejected: 2,
        refusal: null,
      },
    });
    let executed = false;
    let executes = 0;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith('/execute')) {
        executes += 1;
        if (executes === 1) throw new Error('lost answer');
        executed = true;
        return response({ reason: 'scope-changed' }, 409);
      }
      if (path.includes('/operations?')) {
        return response(operationsPage([]));
      }
      if (path.includes('/report?')) {
        const view = new URL(path, 'http://localhost').searchParams.get('view');
        return response(
          report({
            view: view === 'failed' ? 'failed' : 'proposed',
            plan: executed ? executedPlan : openPlan,
            lines: executed ? report().lines : [report().lines[0]],
            total: view === 'failed' ? 0 : 4,
          }),
        );
      }
      if (path.includes('/rejected')) return response({});
      return response(executed ? executedDetail : importDetail());
    });
    const { store, render, text } = setup(
      request as unknown as ReturnType<typeof api>,
    );
    store.openJob('IMP-001');
    await render();
    expect(store.step()).toBe('report');
    store.openConfirm();
    await render();
    expect(store.step()).toBe('confirm');

    expect(await store.execute()).toBe(false);
    await render();
    expect(store.step()).toBe('confirm');
    expect(store.executeError()).toContain('may have run');

    expect(await store.execute()).toBe(false);
    await render();
    expect(store.step()).toBe('results');
    expect(text()).toContain('Executed');
    expect(text()).not.toContain('Validate again');
    expect(text()).not.toContain('Your access changed after this check.');
    expect(executes).toBe(2);
  });
});
