import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, type Routes } from '@angular/router';
import {
  jobAccountRowSchema,
  jobAccountRowsPageSchema,
  jobDetailSchema,
  jobSummarySchema,
  userImportChangeRowsPageSchema,
  type JobAccountRow,
  type JobAttributeRow,
  type JobCategoryRow,
  type JobDetail,
  type JobOperation,
  type UserImportChange,
  type UserImportChangeRow,
  type UserImportChangeRowsPage,
} from '@campus/application-contracts';
import { afterEach, vi } from 'vitest';
import { routes } from '../app.routes';
import { AuthStore } from '../auth.store';
import { JobDetailPage } from './job-detail';
import {
  latestActivityLine,
  formatTime,
  type AccountTotals,
} from './job-detail-fields';
import { JobDetailStore } from './job-detail.store';
import { isUserImportAction } from './job-result-fields';
import { ACCOUNT_JOB_ACTIONS, formatTimestamp } from './job-fields';

const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};

const operation = (overrides: Partial<JobOperation> = {}): JobOperation => ({
  operationId: 'UPD-006-1',
  deviceId: 'synthetic-device-1',
  serialNumber: 'C0A1-7F2D',
  orgUnitPath: '/School A',
  field: 'annotatedLocation',
  operation: 'replace',
  baselineValue: 'Science wing',
  requestedValue: 'North lab',
  outcome: 'succeeded',
  outcomeReason: null,
  googleStatus: 200,
  googleReason: null,
  observedValue: 'North lab',
  verifiedBy: 'write-response',
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: '2026-10-19T10:36:00.000Z',
  ...overrides,
});

const sixOperations = (): JobOperation[] => [
  operation(),
  operation({ operationId: 'UPD-006-2', serialNumber: 'C0A1-7F31' }),
  operation({ operationId: 'UPD-006-3', serialNumber: 'C0A1-7F44' }),
  operation({ operationId: 'UPD-006-4', serialNumber: 'C0A1-7F62' }),
  operation({
    operationId: 'UPD-006-5',
    serialNumber: 'C0A1-7F77',
    outcome: 'failed',
    outcomeReason: 'permission-denied',
    googleStatus: 403,
    googleReason: 'Forbidden',
  }),
  operation({
    operationId: 'UPD-006-6',
    serialNumber: 'C0A1-7F84',
    outcome: 'unknown',
    googleStatus: null,
    outcomeReason: null,
  }),
];

/** Two devices with two changed fields each: one succeeded device and one lost answer. */
const multiFieldOperations = (): JobOperation[] => [
  operation({
    operationId: 'UPD-007-1-annotatedLocation',
    deviceId: 'synthetic-device-1',
    serialNumber: '01P0T1V',
    field: 'annotatedLocation',
    operation: 'replace',
    baselineValue: 'Pine Valley cart 6',
    requestedValue: 'Pine Valley cart 7',
    outcome: 'succeeded',
    observedValue: 'Pine Valley cart 7',
  }),
  operation({
    operationId: 'UPD-007-1-notes',
    deviceId: 'synthetic-device-1',
    serialNumber: '01P0T1V',
    field: 'notes',
    operation: 'replace',
    baselineValue: null,
    requestedValue: 'Cart 7 loaner pool',
    outcome: 'succeeded',
    observedValue: 'Cart 7 loaner pool',
  }),
  operation({
    operationId: 'UPD-007-2-annotatedLocation',
    deviceId: 'synthetic-device-2',
    serialNumber: '02QJANY',
    field: 'annotatedLocation',
    operation: 'replace',
    baselineValue: 'Pine Valley cart 6',
    requestedValue: 'Pine Valley cart 7',
    outcome: 'unknown',
    googleStatus: null,
    observedValue: null,
    verifiedBy: null,
  }),
  operation({
    operationId: 'UPD-007-2-notes',
    deviceId: 'synthetic-device-2',
    serialNumber: '02QJANY',
    field: 'notes',
    operation: 'replace',
    baselineValue: null,
    requestedValue: 'Cart 7 loaner pool',
    outcome: 'unknown',
    googleStatus: null,
    observedValue: null,
    verifiedBy: null,
  }),
];

const multiFieldJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'UPD-007',
    scope: { kind: 'devices', deviceCount: 2 },
    changes: [
      {
        field: 'annotatedLocation',
        mode: 'replace',
        value: 'Pine Valley cart 7',
      },
      { field: 'notes', mode: 'replace', value: 'Cart 7 loaner pool' },
    ],
    progress: {
      total: 2,
      succeeded: 1,
      failed: 0,
      unknown: 1,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
    latestActivity: {
      at: '2026-10-21T19:06:00.000Z',
      failed: { count: 0, operations: [] },
      unknown: {
        count: 1,
        operations: [
          {
            operationId: 'UPD-007-2-annotatedLocation',
            deviceId: 'synthetic-device-2',
            serialNumber: '02QJANY',
            updatedAt: '2026-10-21T19:06:00.000Z',
          },
          {
            operationId: 'UPD-007-2-notes',
            deviceId: 'synthetic-device-2',
            serialNumber: '02QJANY',
            updatedAt: '2026-10-21T19:06:00.000Z',
          },
        ],
      },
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

/** Three devices with their own fields: the edit-list shape of state 12, with no shared changes. */
const editListOperations = (): JobOperation[] => [
  operation({
    operationId: 'UPD-008-1-annotatedAssetId',
    deviceId: 'synthetic-device-1',
    serialNumber: '01P0T1V',
    field: 'annotatedAssetId',
    operation: 'replace',
    baselineValue: null,
    requestedValue: 'CB415508',
    observedValue: 'CB415508',
    verifiedBy: 'write-response',
  }),
  operation({
    operationId: 'UPD-008-1-orgUnitPath',
    deviceId: 'synthetic-device-1',
    serialNumber: '01P0T1V',
    field: 'orgUnitPath',
    operation: 'move',
    baselineValue: '/Chrome Devices/Lowell Academy/One to One',
    requestedValue:
      '/Chrome Devices/Pine Valley Elementary School/Cart Devices',
    observedValue: '/Chrome Devices/Pine Valley Elementary School/Cart Devices',
    verifiedBy: 'write-response',
  }),
  operation({
    operationId: 'UPD-008-2-annotatedAssetId',
    deviceId: 'synthetic-device-2',
    serialNumber: '04QVJBY',
    field: 'annotatedAssetId',
    operation: 'replace',
    baselineValue: null,
    requestedValue: 'CB415509',
    outcome: 'failed',
    outcomeReason: 'quota',
    googleStatus: 429,
    googleReason: 'Google quota stopped the update for 04QVJBY.',
    observedValue: null,
    verifiedBy: null,
  }),
  operation({
    operationId: 'UPD-008-3-notes',
    deviceId: 'synthetic-device-3',
    serialNumber: '0727D2E',
    field: 'notes',
    operation: 'replace',
    baselineValue: null,
    requestedValue: 'Hinge repaired',
    observedValue: 'Hinge repaired',
    verifiedBy: 'write-response',
  }),
];

/** The edit-list job with one read-back that holds a third value (review B1). */
const divergentEditListOperations = (): JobOperation[] =>
  editListOperations().map((row) =>
    row.operationId === 'UPD-008-2-annotatedAssetId'
      ? operation({
          operationId: row.operationId,
          deviceId: row.deviceId,
          serialNumber: row.serialNumber,
          field: 'annotatedAssetId',
          operation: 'replace',
          baselineValue: 'tag-before',
          requestedValue: 'tag-requested',
          observedValue: 'tag-observed',
          outcome: 'failed',
          outcomeReason: 'value-differs',
          googleStatus: 200,
          googleReason: null,
          verifiedBy: 'read-back',
          updatedAt: row.updatedAt,
        })
      : row,
  );

/** The edit-list job of state 12: four rows, one failed, and no frozen change list. */
const editListJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'UPD-008',
    status: 'completed-with-errors',
    scope: { kind: 'devices', deviceCount: 3 },
    previewDisplayId: 'PV-008',
    changes: null,
    progress: {
      total: 3,
      succeeded: 2,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
    latestActivity: {
      at: '2026-10-23T19:23:00.000Z',
      failed: {
        count: 1,
        operations: [
          {
            operationId: 'UPD-008-2-annotatedAssetId',
            deviceId: 'synthetic-device-2',
            serialNumber: '04QVJBY',
            outcomeReason: 'quota',
            googleStatus: 429,
            googleReason: 'Google quota stopped the update for 04QVJBY.',
            updatedAt: '2026-10-23T19:23:00.000Z',
          },
        ],
      },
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
    ...overrides,
  });

const commandOperation = (
  overrides: Partial<JobOperation> = {},
): JobOperation =>
  operation({
    field: null,
    operation: 'reboot',
    baselineValue: null,
    requestedValue: null,
    ...overrides,
  });

/** The six command rows of the step 5 mockup, state 09. */
const commandOperations = (): JobOperation[] => [
  commandOperation({ operationId: 'CMD-001-1', serialNumber: '01P0T1V' }),
  commandOperation({
    operationId: 'CMD-001-2',
    serialNumber: '02A1MB6',
    outcome: 'failed',
    outcomeReason: 'command-failed',
    googleStatus: null,
    googleReason: 'The device failed to execute the command.',
  }),
  commandOperation({
    operationId: 'CMD-001-3',
    serialNumber: '02QJANY',
    outcome: 'pending',
    commandId: '4100000003',
    commandState: 'acknowledged',
  }),
  commandOperation({
    operationId: 'CMD-001-4',
    serialNumber: '04A9BVS',
    outcome: 'pending',
    commandId: '4100000004',
    commandState: 'pending-delivery',
  }),
  commandOperation({
    operationId: 'CMD-001-5',
    serialNumber: '04XTBHJ',
    outcome: 'expired',
  }),
  commandOperation({
    operationId: 'CMD-001-6',
    serialNumber: '08V5B5S',
    outcome: 'unknown',
    outcomeReason: 'not-observed',
  }),
];

const commandJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'CMD-001',
    action: 'reboot-devices',
    status: 'awaiting-devices',
    changes: null,
    commandType: 'REBOOT',
    progress: {
      total: 6,
      succeeded: 1,
      failed: 1,
      unknown: 1,
      skipped: 0,
      expired: 1,
      cancelled: 0,
      pending: 2,
    },
    cancelRequest: null,
    latestActivity: {
      at: '2026-10-20T19:08:00.000Z',
      failed: {
        count: 1,
        operations: [
          {
            operationId: 'CMD-001-2',
            deviceId: 'synthetic-device-2',
            serialNumber: '02A1MB6',
            outcomeReason: 'command-failed',
            googleStatus: null,
            googleReason: 'The device failed to execute the command.',
            updatedAt: '2026-10-20T19:08:00.000Z',
          },
        ],
      },
      unknown: {
        count: 1,
        operations: [
          {
            operationId: 'CMD-001-6',
            deviceId: 'synthetic-device-6',
            serialNumber: '08V5B5S',
            updatedAt: '2026-10-20T19:08:00.000Z',
          },
        ],
      },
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

const statusJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'STS-002',
    action: 'disable-devices',
    statusAction: 'disable',
    status: 'completed',
    changes: null,
    progress: {
      total: 2,
      succeeded: 1,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
    latestActivity: {
      at: '2026-10-20T19:08:00.000Z',
      failed: { count: 1, operations: [] },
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
    ...overrides,
  });

const statusOperations = (): JobOperation[] => [
  operation({
    operationId: 'STS-002-1',
    serialNumber: '01P0T1V',
    field: null,
    operation: 'disable',
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    outcome: 'succeeded',
    googleStatus: 200,
  }),
  operation({
    operationId: 'STS-002-2',
    serialNumber: '02A1MB6',
    field: null,
    operation: 'disable',
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    outcome: 'failed',
    outcomeReason: 'status-conflict',
    googleStatus: null,
    googleReason: 'The device status does not match.',
  }),
];

const job = (overrides: Partial<JobDetail> = {}): JobDetail => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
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
  ...overrides,
});

interface SetupOptions {
  job?: JobDetail | null;
  operations?: JobOperation[];
  attention?: boolean;
  nextCursor?: string | null;
  missing?: boolean;
  offline?: boolean;
  stale?: boolean;
  error?: string;
  operationsError?: string;
  loading?: boolean;
  reconciling?: string[];
  reconcileError?: string;
  notice?: string;
  grants?: string[];
  identityId?: string;
  assetCoverage?: Array<{ action: string; coverage: 'all' | 'scoped' }>;
  phase?: number;
  categoryRows?: JobCategoryRow[];
  categoryTotal?: number;
  attributeRows?: JobAttributeRow[];
  attributeTotals?: { all: number; failed: number };
  attributeView?: 'all' | 'failed';
  accountRows?: JobAccountRow[];
  accountTotals?: AccountTotals | null;
  userImportRows?: UserImportChangeRow[];
  userImportTotals?: UserImportChangeRowsPage['totals'] | null;
  userImportPageCount?: number;
  shownIndex?: number;
  hasPrevious?: boolean;
  hasNext?: boolean;
  reading?: boolean;
}

function setup(options: SetupOptions = {}) {
  const currentJob = signal<JobDetail | null>(
    options.job === undefined ? job() : options.job,
  );
  const operations = signal<readonly JobOperation[]>(
    options.operations ?? sixOperations(),
  );
  const attention = signal(options.attention ?? false);
  const store = {
    job: currentJob,
    operations,
    resultKind: computed(() => {
      const action = currentJob()?.action;
      if (
        action === 'create-category' ||
        action === 'edit-category' ||
        action === 'delete-category'
      )
        return 'category' as const;
      if (action === 'set-attributes') return 'value' as const;
      if (action && ACCOUNT_JOB_ACTIONS.includes(action))
        return 'account' as const;
      if (isUserImportAction(action)) return 'user-import' as const;
      return 'device' as const;
    }),
    categoryRows: signal<readonly JobCategoryRow[]>(options.categoryRows ?? []),
    categoryTotal: signal(options.categoryTotal ?? 0),
    attributeRows: signal<readonly JobAttributeRow[]>(
      options.attributeRows ?? [],
    ),
    attributeTotals: signal(options.attributeTotals ?? { all: 0, failed: 0 }),
    accountRows: signal<readonly JobAccountRow[]>(options.accountRows ?? []),
    accountTotals: signal(options.accountTotals ?? null),
    userImportRows: signal<readonly UserImportChangeRow[]>(
      options.userImportRows ?? [],
    ),
    userImportTotals: signal(options.userImportTotals ?? null),
    userImportPageCount: signal(options.userImportPageCount ?? 1),
    attributeView: signal<'all' | 'failed'>(options.attributeView ?? 'all'),
    nextCursor: signal(options.nextCursor ?? null),
    loading: signal(options.loading ?? false),
    loaded: signal(!options.loading),
    reading: signal(options.reading ?? false),
    refreshing: signal(false),
    offline: signal(options.offline ?? false),
    stale: signal(options.stale ?? false),
    error: signal(options.error ?? ''),
    missing: signal(options.missing ?? false),
    operationsError: signal(options.operationsError ?? ''),
    attention,
    shownIndex: signal(options.shownIndex ?? 0),
    hasPrevious: signal(options.hasPrevious ?? false),
    hasNext: signal(options.hasNext ?? !!options.nextCursor),
    reconciling: signal<ReadonlySet<string>>(
      new Set(options.reconciling ?? []),
    ),
    reconcileError: signal(options.reconcileError ?? ''),
    notice: signal(options.notice ?? ''),
    cancelling: signal(false),
    cancelError: signal(''),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    setAttention: vi.fn(),
    setAttributeView: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    reconcile: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(true),
  };
  const grants = (
    options.grants ?? ['jobs:read', 'devices:read', 'devices:write']
  ).map((action) => ({
    action,
    scope: { kind: 'platform' },
  }));
  const session = signal({
    identity: {
      id: options.identityId ?? person.id,
      grants,
      assetCoverage:
        options.assetCoverage ??
        grants.map((grant) => ({
          action: grant.action,
          coverage: 'all' as const,
        })),
    },
  });
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [JobDetailPage],
    providers: [
      provideRouter([]),
      { provide: JobDetailStore, useValue: store },
      {
        provide: AuthStore,
        useValue: {
          metadata: signal({ phase: options.phase ?? 3 }),
          session,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(JobDetailPage);
  fixture.componentRef.setInput('displayId', 'UPD-006');
  fixture.detectChanges();
  return {
    store,
    fixture,
    element: fixture.nativeElement as HTMLElement,
    session,
  };
}

const text = (element: HTMLElement) => element.textContent ?? '';
const button = (element: HTMLElement, name: string) =>
  [...element.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === name,
  ) as HTMLButtonElement | undefined;
const link = (element: HTMLElement, name: string) =>
  [...element.querySelectorAll('a')].find(
    (candidate) => candidate.getAttribute('aria-label') === name,
  ) as HTMLAnchorElement | undefined;

/** A failed case must not leave the fake clock for the next case. */
afterEach(() => {
  vi.useRealTimers();
});

it('registers the job detail route under the jobs path', () => {
  const shell = routes.find((route) => route.path === '') as
    | (Routes[number] & { children?: Routes })
    | undefined;
  const detail = shell?.children?.find(
    (route) => route.path === 'jobs/:displayId',
  );
  expect(detail?.title).toBe('Job details · Campus Commander');
  expect(detail?.canActivate).toHaveLength(1);
  expect(detail?.loadComponent).toBeTypeOf('function');
});

it('reads again when the route moves to another job', () => {
  const { store, fixture } = setup();
  expect(store.init).toHaveBeenCalledWith('UPD-006');
  fixture.componentRef.setInput('displayId', 'UPD-014');
  fixture.detectChanges();
  expect(store.init).toHaveBeenCalledWith('UPD-014');
});

it('shows the identity, counters, and operations of frame 104:209', () => {
  const { element } = setup();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Update device annotations',
  );
  expect(text(element)).toContain('Job UPD-006 · Needs review');
  expect(
    element.querySelector('#job-identity-title')?.textContent?.trim(),
  ).toBe('UPD-006 · 6 devices');
  expect(text(element)).toContain('Requested by District Admin');
  expect(text(element)).toContain('Duration: 5m 02s');
  expect(text(element)).toContain('Needs review');

  expect(
    [...element.querySelectorAll('.counter dt')].map((label) =>
      label.textContent?.trim(),
    ),
  ).toEqual([
    'Succeeded',
    'Failed',
    'Unknown',
    'Expired',
    'Pending',
    'Skipped',
    'Cancelled',
  ]);
  expect(
    [...element.querySelectorAll('.counter .value')].map((value) =>
      value.textContent?.trim(),
    ),
  ).toEqual(['4', '1', '1', '0', '0', '0', '0']);

  expect(
    [...element.querySelectorAll('th')].map((header) =>
      header.textContent?.trim(),
    ),
  ).toEqual([
    'Device',
    'Operation',
    'Before',
    'Requested',
    'Outcome',
    'Updated',
    'Actions',
  ]);
  expect(element.querySelectorAll('tbody tr')).toHaveLength(6);
  expect(text(element)).toContain('C0A1-7F2D');
  expect(text(element)).toContain('Annotated location');
  expect(text(element)).toContain('Science wing');
  expect(text(element)).toContain('North lab');
  expect(text(element)).toContain(formatTime('2026-10-19T10:36:00.000Z'));
  expect(text(element)).toContain('Rows 1–6 of 6 operations');
  expect(link(element, 'Open device C0A1-7F77')?.getAttribute('href')).toBe(
    '/devices/synthetic-device-1',
  );
  expect(
    [...element.querySelectorAll('a')]
      .find((candidate) => candidate.textContent?.trim() === 'Back to jobs')
      ?.getAttribute('href'),
  ).toBe('/jobs');
});

it('renders one row per device and field with the before and requested values', () => {
  const { element } = setup({
    job: multiFieldJob(),
    operations: multiFieldOperations(),
  });
  const rows = [...element.querySelectorAll('tbody tr')];
  expect(rows).toHaveLength(4);
  const cells = (index: number) =>
    [...rows[index].querySelectorAll('td')].map(
      (cell) => cell.textContent?.trim() ?? '',
    );
  expect(cells(0)[1]).toBe('Annotated location');
  expect(cells(0)[2]).toBe('Pine Valley cart 6');
  expect(cells(0)[3]).toBe('Pine Valley cart 7');
  expect(cells(1)[1]).toBe('Notes');
  expect(cells(1)[2]).toBe('Not set');
  expect(cells(1)[3]).toBe('Cart 7 loaner pool');
  // Each field row names its device, so the two rows of one device hold the same serial.
  expect(rows[0].textContent).toContain('01P0T1V');
  expect(rows[1].textContent).toContain('01P0T1V');
  // A lost answer marks every field row of the device Unknown and offers Reconcile on each.
  expect(cells(2)[4]).toContain('Unknown');
  expect(cells(3)[4]).toContain('Unknown');
  expect(
    [...element.querySelectorAll('button')].filter(
      (candidate) => candidate.textContent?.trim() === 'Reconcile',
    ),
  ).toHaveLength(2);
  // Latest activity names the device once, though both field rows carry its sample.
  const activity = element.querySelector('.activity p')?.textContent ?? '';
  expect(activity.match(/02QJANY/g)).toHaveLength(1);
});

it('renders an edit-list job without shared changes and without a row total', () => {
  const { element } = setup({
    job: editListJob(),
    operations: editListOperations(),
  });
  const rows = [...element.querySelectorAll('tbody tr')];
  expect(rows).toHaveLength(4);
  const cells = (index: number) =>
    [...rows[index].querySelectorAll('td')].map(
      (cell) => cell.textContent?.trim() ?? '',
    );
  // One row per device and field, each with its own field, baseline, and requested value.
  expect(cells(0)[1]).toBe('Asset tag');
  expect(cells(0)[2]).toBe('Not set');
  expect(cells(0)[3]).toBe('CB415508');
  expect(cells(1)[1]).toBe('Organization unit');
  expect(cells(1)[2]).toBe('/Chrome Devices/Lowell Academy/One to One');
  expect(cells(1)[3]).toBe(
    '/Chrome Devices/Pine Valley Elementary School/Cart Devices',
  );
  expect(cells(2)[1]).toBe('Asset tag');
  expect(cells(2)[3]).toBe('CB415509');
  expect(cells(3)[1]).toBe('Notes');
  expect(cells(3)[3]).toBe('Hinge repaired');
  // One device holds two rows, so the header counts devices and the footer states no total.
  const heading = element.querySelector('#job-identity-title')?.textContent;
  expect(heading?.trim()).toBe('UPD-008 · 3 devices');
  expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
    'Rows 1–4',
  );
  // A failed asset tag row names the built update sentence, not the stored Google reason.
  expect(cells(2)[4]).toContain('Failed');
  expect(cells(2)[4]).toContain('Google quota stopped the update for 04QVJBY.');
});

it('renders the observed value of a divergent edit-list row', () => {
  // Review B1: baseline, requested, and observed values all differ, and each stays distinct.
  const { element } = setup({
    job: editListJob(),
    operations: divergentEditListOperations(),
  });
  const rows = [...element.querySelectorAll('tbody tr')];
  const cells = (index: number) =>
    [...rows[index].querySelectorAll('td')].map(
      (cell) => cell.textContent?.trim() ?? '',
    );
  expect(cells(2)[2]).toBe('tag-before');
  expect(cells(2)[3]).toContain('tag-requested');
  expect(cells(2)[3]).toContain('Observed: tag-observed');
  // The row keeps the app failure sentence of the action, not the stored Google reason.
  expect(cells(2)[4]).toContain('04QVJBY does not hold the requested value.');
  // The edit-list footer still states the shown range alone.
  expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
    'Rows 1–4',
  );
  // A row whose read-back matches its request adds no observed line.
  expect(cells(0)[3]).toBe('CB415508');
});

it('shows the observed value when the observation repeats the Clear label', () => {
  // Review B2: a Clear request renders "Clear value", which is also valid field content.
  const clearJob = job({
    displayId: 'UPD-009',
    status: 'completed-with-errors',
    scope: { kind: 'devices', deviceCount: 1 },
    previewDisplayId: 'PV-009',
    changes: null,
    progress: {
      total: 1,
      succeeded: 0,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
  });
  const { element } = setup({
    job: clearJob,
    operations: [
      operation({
        operationId: 'UPD-009-1-notes',
        serialNumber: '0727D2E',
        field: 'notes',
        operation: 'clear',
        baselineValue: 'notes-before',
        requestedValue: null,
        observedValue: 'Clear value',
        outcome: 'failed',
        outcomeReason: 'value-differs',
        googleStatus: 200,
        googleReason: null,
        verifiedBy: 'read-back',
      }),
    ],
  });
  const row = element.querySelector('tbody tr') as HTMLTableRowElement;
  const cells = [...row.querySelectorAll('td')].map(
    (cell) => cell.textContent?.trim() ?? '',
  );
  expect(cells[1]).toBe('Notes');
  expect(cells[2]).toBe('notes-before');
  expect(cells[3]).toContain('Clear value');
  expect(cells[3]).toContain('Observed: Clear value');
  expect(row.querySelectorAll('.observed-value')).toHaveLength(1);
  // The row keeps the built update sentence of the action.
  expect(cells[4]).toContain('0727D2E does not hold the requested value.');
});

it('shows the observed value in the failure evidence', async () => {
  const { element, fixture } = setup({
    job: editListJob(),
    operations: divergentEditListOperations(),
  });
  button(element, 'Inspect failure')?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).toContain('Failure details · 04QVJBY');
  expect(text(element)).toContain('Observed value');
  expect(text(element)).toContain('tag-observed');
});

it('offers no Reconcile for any field row without devices:write', () => {
  const { element } = setup({
    job: multiFieldJob(),
    operations: multiFieldOperations(),
    grants: ['jobs:read', 'devices:read'],
  });
  expect(text(element)).toContain('02QJANY');
  expect(button(element, 'Reconcile')).toBeUndefined();
});

it('marks every field row of a reconciling operation as pending', () => {
  const { element } = setup({
    job: multiFieldJob(),
    operations: multiFieldOperations(),
    // A click names one field row. One PATCH settles the whole operation.
    reconciling: ['UPD-007-2-notes'],
  });
  expect(text(element).match(/Reconciling/g)).toHaveLength(2);
  expect(button(element, 'Reconcile')).toBeUndefined();
});

it('shows Inspect failure and the evidence panel', async () => {
  const { element, fixture } = setup();
  const inspect = button(element, 'Inspect failure');
  expect(inspect).toBeDefined();
  inspect?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  expect(text(element)).toContain('Failure details · C0A1-7F77');
  expect(text(element)).toContain('Outcome reason');
  expect(text(element)).toContain('permission-denied');
  expect(text(element)).toContain('Google status');
  expect(text(element)).toContain('403');
  expect(text(element)).toContain('Google reason');
  expect(text(element)).toContain('Forbidden');
  expect(text(element)).toContain('Updated');

  button(element, 'Close')?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).not.toContain('Failure details');
});

it('closes the failure panel when a job or a person replaces the data', async () => {
  const { element, fixture, store, session } = setup();
  button(element, 'Inspect failure')?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).toContain('Failure details · C0A1-7F77');

  // The store clears the job on a change of person. The panel must not stay open.
  store.job.set(null);
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).not.toContain('Failure details');

  store.job.set(job());
  fixture.detectChanges();
  await fixture.whenStable();
  button(element, 'Inspect failure')?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).toContain('Failure details · C0A1-7F77');

  session.set({
    identity: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      grants: [],
      assetCoverage: [],
    },
  });
  fixture.detectChanges();
  await fixture.whenStable();
  expect(text(element)).not.toContain('Failure details');
});

it('shows Reconcile only for an unknown row and the required actions', () => {
  const allowed = setup();
  expect(button(allowed.element, 'Reconcile')).toBeDefined();
  expect(button(allowed.element, 'Inspect failure')).toBeDefined();

  const readOnly = setup({ grants: ['jobs:read', 'devices:read'] });
  expect(button(readOnly.element, 'Reconcile')).toBeUndefined();
  expect(button(readOnly.element, 'Inspect failure')).toBeDefined();

  // The requester needs no job permission (owner, 2026-12-24). Another person does.
  const grants = ['devices:read', 'devices:write'];
  const own = setup({ grants });
  expect(button(own.element, 'Reconcile')).toBeDefined();
  const requestedBy = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Tech Lee',
  };
  const noJobsRead = setup({ grants, job: job({ requestedBy }) });
  expect(button(noJobsRead.element, 'Reconcile')).toBeUndefined();

  // An update job keeps the step 4 rule: Change device status grants no Reconcile.
  const statusOnly = setup({
    grants: ['jobs:read', 'devices:read', 'devices:status'],
  });
  expect(button(statusOnly.element, 'Reconcile')).toBeUndefined();
});

it('renders the command job of state 09 with counters, chips, and no Reconcile', () => {
  const { element } = setup({
    job: commandJob(),
    operations: commandOperations(),
  });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Reboot devices',
  );
  expect(text(element)).toContain('Job CMD-001 · Awaiting devices');
  expect(
    element.querySelector('#job-identity-title')?.textContent?.trim(),
  ).toBe('CMD-001 · 6 devices');

  expect(
    [...element.querySelectorAll('.counter dt')].map((label) =>
      label.textContent?.trim(),
    ),
  ).toEqual([
    'Succeeded',
    'Failed',
    'Unknown',
    'Expired',
    'Pending',
    'Skipped',
    'Cancelled',
  ]);
  expect(
    [...element.querySelectorAll('.counter .value')].map((value) =>
      value.textContent?.trim(),
    ),
  ).toEqual(['1', '1', '1', '1', '2', '0', '0']);

  const rows = [...element.querySelectorAll<HTMLElement>('tbody tr')];
  expect(rows).toHaveLength(6);
  for (const row of rows) expect(row.textContent).toContain('Reboot');
  expect(rows[0]?.textContent).toContain('Succeeded');
  expect(rows[1]?.textContent).toContain('Failed');
  expect(rows[1]?.textContent).toContain(
    'The device failed to execute the command.',
  );
  expect(rows[2]?.textContent).toContain('Acknowledged');
  expect(rows[3]?.textContent).toContain('Pending delivery');
  expect(rows[4]?.textContent).toContain('Expired');
  expect(rows[5]?.textContent).toContain('Unknown');
  expect(rows[0]?.textContent).toContain('—');
  expect(rows[0]?.textContent).toContain('Reboot');
  expect(button(element, 'Inspect failure')).toBeDefined();
  expect(button(element, 'Reconcile')).toBeUndefined();
  expect(button(element, 'Show 3 needing attention')).toBeDefined();
});

it('renders a Powerwash job with every command state and Google expiry', () => {
  const expiry = '2031-10-22T14:11:00.000Z';
  const operations = [
    commandOperation({
      operationId: 'CMD-008-1',
      serialNumber: '01P0T1V',
      operation: 'powerwash',
      outcome: 'pending',
      commandId: '4100000001',
      commandState: 'acknowledged',
      commandExpiresAt: expiry,
    }),
    commandOperation({
      operationId: 'CMD-008-2',
      serialNumber: '02A1MB6',
      operation: 'powerwash',
      outcome: 'failed',
      outcomeReason: 'command-failed',
      googleReason: 'The device failed to execute the command.',
      commandId: '4100000002',
    }),
    commandOperation({
      operationId: 'CMD-008-3',
      serialNumber: '02QJANY',
      operation: 'powerwash',
      outcome: 'pending',
      commandId: '4100000003',
      commandState: 'pending-delivery',
      commandExpiresAt: expiry,
    }),
    commandOperation({
      operationId: 'CMD-008-4',
      serialNumber: '04XTBHJ',
      operation: 'powerwash',
      outcome: 'unknown',
      outcomeReason: 'not-observed',
      commandId: '4100000004',
      commandExpiresAt: expiry,
    }),
    commandOperation({
      operationId: 'CMD-008-5',
      serialNumber: '04A9BVS',
      operation: 'powerwash',
      outcome: 'failed',
      outcomeReason: 'command-cancelled',
      googleReason: null,
      commandId: '4100000005',
    }),
    commandOperation({
      operationId: 'CMD-008-6',
      serialNumber: '08V5B5S',
      operation: 'powerwash',
      outcome: 'succeeded',
      commandId: '4100000006',
      commandExpiresAt: expiry,
    }),
    commandOperation({
      operationId: 'CMD-008-7',
      serialNumber: '05C2Z8P',
      operation: 'powerwash',
      outcome: 'expired',
      commandId: '4100000007',
      commandExpiresAt: expiry,
    }),
  ];
  const { element } = setup({
    job: commandJob({
      displayId: 'CMD-008',
      action: 'powerwash-devices',
      commandType: 'REMOTE_POWERWASH',
      progress: {
        total: 7,
        succeeded: 1,
        failed: 2,
        unknown: 1,
        skipped: 0,
        expired: 1,
        cancelled: 0,
        pending: 2,
      },
      cancelRequest: null,
    }),
    operations,
  });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Powerwash devices',
  );
  expect(text(element)).toContain('Job CMD-008 · Awaiting devices');

  const rows = [...element.querySelectorAll<HTMLElement>('tbody tr')];
  expect(rows).toHaveLength(7);
  for (const row of rows) {
    expect(row.textContent).toContain('Powerwash');
    expect(row.textContent).toContain('—');
  }
  const expires = `Expires ${formatTimestamp(expiry)}`;
  expect(rows[0]?.textContent).toContain('Acknowledged');
  expect(rows[0]?.textContent).toContain(expires);
  expect(rows[1]?.textContent).toContain('Failed');
  expect(rows[1]?.textContent).toContain(
    'The device failed to execute the command.',
  );
  expect(rows[2]?.textContent).toContain('Pending delivery');
  expect(rows[2]?.textContent).toContain(expires);
  expect(rows[3]?.textContent).toContain('Unknown');
  expect(rows[3]?.textContent).toContain('No result in 30 days');
  expect(rows[3]?.textContent).toContain(expires);
  expect(rows[4]?.textContent).toContain('Failed');
  expect(rows[4]?.textContent).toContain('Google cancelled the command.');
  expect(rows[5]?.textContent).toContain('Succeeded');
  expect(rows[5]?.textContent).not.toContain('Expires');
  expect(rows[6]?.textContent).toContain('Expired');
  expect(rows[6]?.textContent).not.toContain('Expires');
  expect(button(element, 'Reconcile')).toBeUndefined();
});

it('renders a Deprovision job with its reason and status rows', () => {
  const deprovision = (overrides: Partial<JobOperation> = {}) =>
    operation({
      operationId: 'STS-003-1',
      serialNumber: '01P0T1V',
      field: null,
      operation: 'deprovision',
      baselineValue: 'ACTIVE',
      requestedValue: 'DEPROVISIONED',
      outcome: 'succeeded',
      googleStatus: 200,
      verifiedBy: 'write-response',
      observedValue: 'DEPROVISIONED',
      ...overrides,
    });
  const { element } = setup({
    job: job({
      displayId: 'STS-003',
      action: 'deprovision-devices',
      statusAction: 'deprovision',
      status: 'completed-with-errors',
      changes: null,
      deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
      progress: {
        total: 5,
        succeeded: 4,
        failed: 1,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
      cancelRequest: null,
      latestActivity: {
        at: '2026-10-22T14:16:00.000Z',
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
    }),
    operations: [
      deprovision(),
      deprovision({ operationId: 'STS-003-2', serialNumber: '02A1MB6' }),
      deprovision({ operationId: 'STS-003-3', serialNumber: '02QJANY' }),
      deprovision({
        operationId: 'STS-003-4',
        serialNumber: '04QVJBY',
        baselineValue: 'DISABLED',
      }),
      deprovision({
        operationId: 'STS-003-5',
        serialNumber: '04XTBHJ',
        outcome: 'failed',
        outcomeReason: 'status-conflict',
        googleStatus: null,
        verifiedBy: null,
        observedValue: null,
        googleReason:
          'A device with status DEPROVISIONED does not allow this action.',
      }),
    ],
  });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Deprovision devices',
  );
  expect(text(element)).toContain('Deprovision reason: Retiring from fleet');
  const rows = [...element.querySelectorAll<HTMLElement>('tbody tr')];
  expect(rows).toHaveLength(5);
  expect(rows[0]?.textContent).toContain('Deprovision');
  expect(rows[0]?.textContent).toContain('Active');
  expect(rows[0]?.textContent).toContain('Deprovisioned');
  expect(rows[3]?.textContent).toContain('Disabled');
  expect(rows[4]?.textContent).toContain('Failed');
  expect(rows[4]?.textContent).toContain(
    'A device with status DEPROVISIONED does not allow this action.',
  );
  // A status grant alone does not authorize Deprovision.
  expect(button(element, 'Reconcile')).toBeUndefined();
});

it('offers Deprovision Reconcile only with the deprovision permission', () => {
  const unknown = operation({
    operationId: 'STS-003-1',
    field: null,
    operation: 'deprovision',
    baselineValue: 'ACTIVE',
    requestedValue: 'DEPROVISIONED',
    outcome: 'unknown',
    outcomeReason: 'invalid-response',
    googleStatus: null,
    verifiedBy: null,
    observedValue: null,
  });
  const deprovisionJob = job({
    displayId: 'STS-003',
    action: 'deprovision-devices',
    statusAction: 'deprovision',
    status: 'needs-review',
    changes: null,
    deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
  });

  const statusOnly = setup({
    job: deprovisionJob,
    operations: [unknown],
    grants: ['jobs:read', 'devices:read', 'devices:status'],
  });
  expect(button(statusOnly.element, 'Reconcile')).toBeUndefined();

  const allowed = setup({
    job: deprovisionJob,
    operations: [unknown],
    grants: ['jobs:read', 'devices:read', 'devices:deprovision'],
  });
  expect(button(allowed.element, 'Reconcile')).toBeDefined();
});

it('gives a sent command its own chip', () => {
  const { element } = setup({
    job: commandJob(),
    operations: [
      commandOperation({
        operationId: 'CMD-001-3',
        outcome: 'pending',
        commandId: '4100000003',
        commandState: 'sent',
      }),
    ],
  });
  expect(text(element)).toContain('Sent');
  expect(text(element)).not.toContain('Pending delivery');
});

it('renders the operations of a status job with the requested status', () => {
  const { element } = setup({
    job: statusJob(),
    operations: statusOperations(),
  });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Disable devices',
  );
  expect(text(element)).toContain('Job STS-002 · Completed');
  const rows = [...element.querySelectorAll<HTMLElement>('tbody tr')];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain('Disable');
  expect(rows[0]?.textContent).toContain('Active');
  expect(rows[0]?.textContent).toContain('Disabled');
  expect(rows[0]?.textContent).toContain('Succeeded');
  expect(rows[1]?.textContent).toContain('Failed');
  expect(rows[1]?.textContent).toContain('The device status does not match.');

  const reenable = setup({
    job: statusJob({
      displayId: 'STS-003',
      action: 'reenable-devices',
      statusAction: 'reenable',
    }),
    operations: [
      operation({
        operationId: 'STS-003-1',
        operation: 'reenable',
        baselineValue: 'DISABLED',
        requestedValue: 'ACTIVE',
      }),
    ],
  });
  expect(reenable.element.querySelector('h1')?.textContent?.trim()).toBe(
    'Re-enable devices',
  );
  expect(text(reenable.element)).toContain('Re-enable');
  expect(text(reenable.element)).toContain('Disabled');
  expect(text(reenable.element)).toContain('Active');
});

it('keeps Reconcile for an unknown status row but not for a command row', () => {
  const unknownStatus = operation({
    operationId: 'STS-002-1',
    operation: 'disable',
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    outcome: 'unknown',
    outcomeReason: 'invalid-response',
  });
  const status = setup({
    job: statusJob({ status: 'needs-review' }),
    operations: [unknownStatus],
    grants: ['jobs:read', 'devices:read', 'devices:status'],
  });
  expect(button(status.element, 'Reconcile')).toBeDefined();

  // An update grant does not authorize the Reconcile of a status operation.
  const writeOnly = setup({
    job: statusJob({ status: 'needs-review' }),
    operations: [unknownStatus],
    grants: ['jobs:read', 'devices:read', 'devices:write'],
  });
  expect(button(writeOnly.element, 'Reconcile')).toBeUndefined();

  const command = setup({
    job: commandJob({ status: 'needs-review' }),
    operations: [commandOperations()[5]!],
  });
  expect(button(command.element, 'Reconcile')).toBeUndefined();
  expect(button(command.element, 'Inspect failure')).toBeUndefined();
});

it('sends a status Reconcile click to the store with its operation', () => {
  const target = operation({
    operationId: 'STS-002-3',
    operation: 'disable',
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    outcome: 'unknown',
    outcomeReason: 'invalid-response',
  });
  const { element, store } = setup({
    job: statusJob({ status: 'needs-review' }),
    operations: [target],
    grants: ['jobs:read', 'devices:read', 'devices:status'],
  });
  button(element, 'Reconcile')?.click();
  expect(store.reconcile).toHaveBeenCalledWith(target);
});

it('hides the device eye without devices:read', () => {
  const { element } = setup({ grants: ['jobs:read'] });
  expect(link(element, 'Open device C0A1-7F77')).toBeUndefined();
  expect(text(element)).toContain('C0A1-7F77');
});

it('marks a reconciled row while the Reconcile request is pending', () => {
  const { element } = setup({
    reconciling: ['UPD-006-6'],
  });
  expect(text(element)).toContain('Reconciling');
  expect(button(element, 'Reconcile')).toBeUndefined();
});

it('switches the attention filter with the frame button copy', () => {
  const { element, store } = setup();
  const showAttention = button(element, 'Show 2 needing attention');
  expect(showAttention).toBeDefined();
  showAttention?.click();
  expect(store.setAttention).toHaveBeenCalledWith(true);

  const filtered = setup({ attention: true });
  expect(button(filtered.element, 'Show all operations')).toBeDefined();
  expect(text(filtered.element)).not.toContain('Show 2 needing attention');
});

it('shows the counter line for a job with no samples', () => {
  const running = job({
    status: 'running',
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
    latestActivity: {
      at: '2026-10-19T10:42:00.000Z',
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
  const { element } = setup({ job: running, operations: [] });
  expect(text(element)).toContain(latestActivityLine(running));
  expect(text(element)).toContain('Latest activity');
});

it('flips an open export file to Expired at its deadline', async () => {
  // On the real clock, a stall of the processor passes the deadline before the first check.
  vi.useFakeTimers();
  const exportJob = job({
    displayId: 'EXP-001',
    action: 'export-devices',
    status: 'completed',
    scope: { kind: 'devices', deviceCount: 6 },
    phase: null,
    exportSummary: { purpose: 'edit' },
    exportFile: {
      name: 'devices-for-editing-EXP-001.csv',
      format: 'csv',
      sizeBytes: 7987,
      rows: 6,
      columns: 10,
      expiresAt: new Date(Date.now() + 300).toISOString(),
      sheetUrl: null,
      canDownload: true,
    },
    changes: null,
    finishedAt: new Date().toISOString(),
  });
  const { fixture, element } = setup({ job: exportJob, operations: [] });
  expect(text(element)).toContain('Ready');
  expect(
    [...element.querySelectorAll('a')].some(
      (candidate) => candidate.textContent?.trim() === 'Download CSV',
    ),
  ).toBe(true);
  // The deadline passes without a job event or a manual read.
  await vi.advanceTimersByTimeAsync(450);
  fixture.detectChanges();
  expect(text(element)).toContain('Expired');
  expect(text(element)).toContain('The file expired');
  const download = [...element.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Download CSV',
  );
  expect(download?.disabled).toBe(true);
});

it('shows a Sheet export file without a byte size or an expiry line', () => {
  const exportJob = job({
    displayId: 'EXP-003',
    action: 'export-devices',
    status: 'completed',
    scope: { kind: 'devices', deviceCount: 6 },
    phase: null,
    exportSummary: { purpose: 'edit' },
    exportFile: {
      name: 'devices-for-editing-EXP-003',
      format: 'sheet',
      sizeBytes: null,
      rows: 6,
      columns: 10,
      expiresAt: null,
      sheetUrl: 'https://docs.google.com/spreadsheets/d/1Abc_def-ghi/edit',
      canDownload: true,
    },
    changes: null,
    finishedAt: new Date().toISOString(),
  });
  const { element } = setup({ job: exportJob, operations: [] });
  expect(text(element)).toContain('devices-for-editing-EXP-003');
  expect(text(element)).toContain('6 rows');
  expect(text(element)).toContain('10 columns');
  expect(text(element)).toContain('Saved in your Google Drive');
  expect(text(element)).not.toContain('Download CSV');
  // The Sheet name and the primary action open the Sheet in a new tab (choice 3).
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/1Abc_def-ghi/edit';
  const links = [...element.querySelectorAll('a')].filter(
    (candidate) => candidate.getAttribute('href') === sheetUrl,
  );
  expect(links.map((link) => link.textContent?.trim())).toEqual([
    'devices-for-editing-EXP-003',
    'Open in Google Sheets',
  ]);
  for (const link of links) {
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  }
  // A Sheet never expires and holds no byte size (Drive slice design section 1).
  expect(text(element)).not.toContain('Available until');
  expect(text(element)).not.toContain('KB');
});

it('expires a 30-day file at its deadline on the job page', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const retention = 30 * 24 * 60 * 60 * 1000;
  const exportJob = job({
    displayId: 'EXP-030',
    action: 'export-devices',
    status: 'completed',
    scope: { kind: 'devices', deviceCount: 6 },
    phase: null,
    exportSummary: { purpose: 'report' },
    exportFile: {
      name: 'device-report-EXP-030.csv',
      format: 'csv',
      sizeBytes: 4096,
      rows: 6,
      columns: 10,
      expiresAt: new Date(start + retention).toISOString(),
      sheetUrl: null,
      canDownload: true,
    },
    changes: null,
    finishedAt: new Date().toISOString(),
  });
  const { fixture, element } = setup({ job: exportJob, operations: [] });
  const download = () =>
    [...element.querySelectorAll('a, button')].find(
      (candidate) => candidate.textContent?.trim() === 'Download CSV',
    );
  expect(text(element)).toContain('Ready');
  expect(download()?.tagName).toBe('A');
  // The retention is longer than one native timer, and the file still flips.
  await vi.advanceTimersByTimeAsync(retention + 60_000);
  fixture.detectChanges();
  expect(text(element)).toContain('Expired');
  expect(text(element)).toContain('The file expired');
  expect(download()?.tagName).toBe('BUTTON');
  expect((download() as HTMLButtonElement).disabled).toBe(true);
});

it('shows a refresh job with counters and Latest activity only', () => {
  const refresh = job({
    displayId: 'REF-004',
    action: 'refresh-inventory',
    status: 'completed',
    changes: null,
    progress: {
      total: null,
      succeeded: 128,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: null,
    },
    cancelRequest: null,
    latestActivity: {
      at: '2026-10-19T10:42:00.000Z',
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
  const { element } = setup({ job: refresh, operations: [] });
  expect(element.querySelector('#operations-title')).toBeNull();
  expect(text(element)).not.toContain('Operation results');
  expect(text(element)).toContain('128');
  expect(text(element)).toContain('Latest activity');
  expect(text(element)).toContain('128 devices read. The refresh completed.');
});

it('shows the saved-none label and activity of a cancelled Refresh all', () => {
  const refresh = job({
    displayId: 'REF-001',
    action: 'refresh-inventory',
    status: 'cancelled',
    scope: { kind: 'all-devices', deviceCount: null },
    changes: null,
    progress: {
      total: null,
      succeeded: 600,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: null,
    },
    cancelRequest: request,
    latestActivity: {
      at: '2026-10-26T14:42:00.000Z',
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
  const { element } = setup({ job: refresh, operations: [] });
  expect(element.querySelector('.counter dt')?.textContent?.trim()).toBe(
    'Read · none saved',
  );
  expect(element.querySelector('.counter .value')?.textContent?.trim()).toBe(
    '600',
  );
  expect(text(element)).toContain(
    'Cancellation ended the refresh. It saved none of the devices that it read, and it marked no device removed.',
  );
});

it('shows the missing, offline, unavailable, and loading states', () => {
  const missing = setup({ job: null, missing: true });
  expect(text(missing.element)).toContain('Job not found');
  expect(text(missing.element)).toContain(
    'This job does not exist or was removed.',
  );
  expect(
    [...missing.element.querySelectorAll('a')]
      .find((candidate) => candidate.textContent?.trim() === 'Back to jobs')
      ?.getAttribute('href'),
  ).toBe('/jobs');

  const offline = setup({ job: null, offline: true });
  expect(text(offline.element)).toContain('Cannot reach Campus Commander');
  expect(button(offline.element, 'Retry')).toBeDefined();

  const unavailable = setup({
    job: null,
    error: 'Job details are unavailable.',
  });
  expect(text(unavailable.element)).toContain('Job details are unavailable');
  expect(button(unavailable.element, 'Retry')).toBeDefined();

  const loading = setup({ job: null, loading: true });
  expect(text(loading.element)).toContain('Loading job details…');
  expect(
    loading.element.querySelector('[aria-label="Loading the job"]'),
  ).not.toBeNull();
});

it('keeps the job visible with a stale banner and an operations error', () => {
  const { element } = setup({
    stale: true,
    operationsError: 'Operation results are unavailable.',
  });
  expect(text(element)).toContain('Job state is stale');
  expect(text(element)).toContain('Operation results are unavailable.');
  expect(text(element)).toContain('C0A1-7F2D');
});

it('shows the empty attention result', () => {
  const { element } = setup({ attention: true, operations: [] });
  expect(text(element)).toContain('No operations need attention.');
});

it('shows the empty operations result for a job without rows', () => {
  const { element } = setup({ operations: [] });
  expect(text(element)).toContain('No operations recorded for this job.');
});

it('renders Reconcile messages and the pending notice', () => {
  const failed = setup({
    reconcileError: 'Reconcile could not start. Try again.',
    notice: 'Reconcile started for C0A1-7F84.',
  });
  expect(text(failed.element)).toContain(
    'Reconcile could not start. Try again.',
  );
  expect(text(failed.element)).toContain('Reconcile started for C0A1-7F84.');
});

it('pages with the operations controls', () => {
  const { element, store } = setup({ nextCursor: '6' });
  const next = element.querySelector<HTMLButtonElement>(
    'button[aria-label="Next operations page"]',
  );
  expect(next?.disabled).toBe(false);
  next?.click();
  expect(store.next).toHaveBeenCalled();
  expect(
    element.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous operations page"]',
    )?.disabled,
  ).toBe(true);
});

const runningJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'UPD-001',
    status: 'running',
    scope: { kind: 'devices', deviceCount: 48 },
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
    canCancel: true,
    finishedAt: null,
    ...overrides,
  });

const request = { at: '2026-10-26T14:42:00.000Z', by: person };

const cancelButton = (element: HTMLElement) =>
  element.querySelector<HTMLButtonElement>('#cancel-job');

it('offers Cancel pending work to the requester while work remains', () => {
  const { element } = setup({ job: runningJob() });
  const cancel = cancelButton(element);
  expect(cancel).not.toBeNull();
  expect(cancel?.textContent?.trim()).toBe('Cancel pending work');
  expect(cancel?.disabled).toBe(false);
});

it('offers Cancel pending work from canCancel true without a grant', () => {
  const { element } = setup({ job: runningJob(), grants: [] });
  const cancel = cancelButton(element);
  expect(cancel).not.toBeNull();
  expect(cancel?.textContent?.trim()).toBe('Cancel pending work');
  expect(cancel?.disabled).toBe(false);
});

it('hides Cancel pending work when canCancel is false even with a jobs:manage grant', () => {
  const { element } = setup({
    job: runningJob({ canCancel: false }),
    grants: ['jobs:read', 'jobs:manage', 'devices:read', 'devices:write'],
  });
  expect(cancelButton(element)).toBeNull();
});

it('hides Cancel pending work without work to stop even when canCancel is true', () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  expect(cancelButton(element)).not.toBeNull();

  store.job.set(runningJob({ status: 'awaiting-devices' }));
  fixture.detectChanges();
  expect(cancelButton(element)).toBeNull();

  store.job.set(
    runningJob({
      status: 'completed',
      progress: {
        total: 48,
        succeeded: 48,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    }),
  );
  fixture.detectChanges();
  expect(cancelButton(element)).toBeNull();
});

it('shows the cancel with canCancel true to another person without a grant', () => {
  const { element, fixture, session } = setup({
    job: runningJob(),
    grants: [],
  });
  session.set({
    identity: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      grants: [],
      assetCoverage: [],
    },
  });
  fixture.detectChanges();
  expect(cancelButton(element)?.textContent?.trim()).toBe(
    'Cancel pending work',
  );
});

it('asks once with the running question and both paragraphs described', async () => {
  const { element, fixture } = setup({ job: runningJob() });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.getAttribute('aria-describedby')).toBe(
    'cancel-question-one cancel-question-two',
  );
  expect(dialog?.querySelector('#cancel-job-title')?.textContent?.trim()).toBe(
    'Cancel pending work on UPD-001?',
  );
  expect(
    dialog?.querySelector('#cancel-question-one')?.textContent?.trim(),
  ).toBe(
    '12 of 48 operations are pending. Those that have not reached Google end Cancelled and never run.',
  );
  expect(
    dialog?.querySelector('#cancel-question-two')?.textContent?.trim(),
  ).toBe(
    'Requests already sent to Google finish and keep their results. The 36 confirmed updates stay. Nothing rolls back.',
  );
  expect(
    [...(dialog?.querySelectorAll('button') ?? [])].map((candidate) =>
      candidate.textContent?.trim(),
    ),
  ).toEqual(['Keep job running', 'Cancel pending work']);
});

it('closes the question with Escape and returns focus to the control', async () => {
  const { element, fixture } = setup({ job: runningJob() });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  fixture.detectChanges();
  await fixture.whenStable();

  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(cancelButton(element));
});

it('sends the cancel through the store and returns focus after the answer', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  const confirm = [...dialog.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Cancel pending work',
  );
  confirm?.click();
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  await fixture.whenStable();

  expect(store.cancel).toHaveBeenCalledTimes(1);
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(cancelButton(element));
});

it('keeps focus on the confirm control while the cancel answer is held', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  let release!: (value: boolean) => void;
  store.cancel.mockImplementation(() => {
    store.cancelling.set(true);
    return new Promise<boolean>((resolve) => {
      release = resolve;
    });
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  const confirm = [...dialog.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Cancel pending work',
  ) as HTMLButtonElement;
  confirm.focus();
  confirm.click();
  fixture.detectChanges();
  await fixture.whenStable();

  // The control stays focusable and announces its disabled state during the POST.
  expect(confirm.disabled).toBe(false);
  expect(confirm.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(confirm);

  release(false);
  await fixture.whenStable();
});

it('closes a held question with Escape and returns focus to the control', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  let release!: (value: boolean) => void;
  store.cancel.mockImplementation(() => {
    store.cancelling.set(true);
    return new Promise<boolean>((resolve) => {
      release = resolve;
    });
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  const confirm = [...dialog.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Cancel pending work',
  ) as HTMLButtonElement;
  confirm.click();
  fixture.detectChanges();
  await fixture.whenStable();

  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  fixture.detectChanges();
  await fixture.whenStable();

  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  const cancel = cancelButton(element);
  expect(cancel?.textContent?.trim()).toBe('Cancelling…');
  expect(document.activeElement).toBe(cancel);

  release(false);
  await fixture.whenStable();
});

it('closes a held question with Keep job running and keeps focus', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  let release!: (value: boolean) => void;
  store.cancel.mockImplementation(() => {
    store.cancelling.set(true);
    return new Promise<boolean>((resolve) => {
      release = resolve;
    });
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  const confirm = [...dialog.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Cancel pending work',
  ) as HTMLButtonElement;
  confirm.click();
  fixture.detectChanges();
  await fixture.whenStable();

  [...dialog.querySelectorAll('button')]
    .find((candidate) => candidate.textContent?.trim() === 'Keep job running')
    ?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(cancelButton(element));

  release(false);
  await fixture.whenStable();
});

it('shows a skipped device row with the drafted reason in the neutral style and no text otherwise', () => {
  const { element } = setup({
    operations: [
      operation({
        operationId: 'UPD-006-1',
        serialNumber: 'C0A1-7F2D',
        outcome: 'skipped',
        outcomeReason: 'permission-changed',
      }),
      operation({
        operationId: 'UPD-006-2',
        serialNumber: 'C0A1-7F31',
        outcome: 'skipped',
        outcomeReason: 'permission-denied',
      }),
      operation({
        operationId: 'UPD-006-3',
        serialNumber: 'C0A1-7F84',
        outcome: 'failed',
        outcomeReason: 'value-differs',
        googleStatus: 200,
        googleReason: 'Google text',
      }),
    ],
  });
  const rows = [
    ...element.querySelectorAll<HTMLElement>(
      '.operations-table:not(.value-table) tbody tr',
    ),
  ];
  expect(rows).toHaveLength(3);
  expect(rows[0].querySelector('.outcome-note')?.textContent?.trim()).toBe(
    'The permission for this device changed before the request was sent.',
  );
  expect(rows[0].querySelector('.outcome-reason')).toBeNull();
  expect(rows[1].querySelector('.outcome-note')).toBeNull();
  expect(rows[1].querySelector('.outcome-reason')).toBeNull();
  expect(rows[1].textContent).not.toContain('permission-denied');
  expect(rows[2].querySelector('.outcome-reason')?.textContent?.trim()).toBe(
    'C0A1-7F84 does not hold the requested value.',
  );
  expect(rows[2].querySelector('.outcome-note')).toBeNull();
});

it('closes the question with the 403 sentence, removes the control, and focuses Refresh after a reread with canCancel false', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancel.mockImplementation(async () => {
    store.cancelError.set('You do not have permission to cancel this job.');
    store.job.set(runningJob({ canCancel: false }));
    return false;
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  button(dialog, 'Cancel pending work')?.click();
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(element.textContent).toContain(
    'You do not have permission to cancel this job.',
  );
  expect(cancelButton(element)).toBeNull();
  expect(document.activeElement).toBe(element.querySelector('#job-refresh'));
});

it('keeps the control and the sentence when a 403 reread still answers canCancel true', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancel.mockImplementation(async () => {
    store.cancelError.set('You do not have permission to cancel this job.');
    store.job.set(runningJob({ canCancel: true }));
    return false;
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  button(dialog, 'Cancel pending work')?.click();
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(element.textContent).toContain(
    'You do not have permission to cancel this job.',
  );
  expect(cancelButton(element)).not.toBeNull();
  expect(document.activeElement).toBe(cancelButton(element));
});

it('closes the open question with the 403 sentence and focuses Refresh when a read answers canCancel false', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).not.toBeNull();
  store.job.set(runningJob({ canCancel: false }));
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(element.textContent).toContain(
    'You do not have permission to cancel this job.',
  );
  expect(cancelButton(element)).toBeNull();
  expect(document.activeElement).toBe(element.querySelector('#job-refresh'));
});

it('replaces the page with Job not found and no old data after a 404 cancel write', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancel.mockImplementation(async () => {
    store.job.set(null);
    store.missing.set(true);
    store.cancelError.set('This job no longer exists.');
    return false;
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  button(dialog, 'Cancel pending work')?.click();
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(element.querySelector('#job-missing-title')?.textContent?.trim()).toBe(
    'Job not found',
  );
  expect(element.textContent).not.toContain('UPD-001');
  expect(element.textContent).not.toContain('This job no longer exists.');
  expect(element.querySelector('.operations-table')).toBeNull();
  expect(document.activeElement).toBe(
    element.querySelector('#job-missing-back'),
  );
});

it('closes the question on a lost read and does not reopen it when the job returns', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).not.toBeNull();
  store.job.set(null);
  store.missing.set(true);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(element.querySelector('#job-missing-title')).not.toBeNull();
  expect(document.activeElement).toBe(
    element.querySelector('#job-missing-back'),
  );

  store.job.set(runningJob({ canCancel: true }));
  store.missing.set(false);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
  expect(cancelButton(element)).not.toBeNull();
});

it('focuses Back to jobs when the job disappears after the answer', async () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancel.mockImplementation(async () => {
    store.cancelling.set(true);
    store.job.set(null);
    store.missing.set(true);
    store.cancelling.set(false);
    return false;
  });
  cancelButton(element)?.click();
  fixture.detectChanges();
  await fixture.whenStable();

  const dialog = element.querySelector('[role="alertdialog"]') as HTMLElement;
  [...dialog.querySelectorAll('button')]
    .find(
      (candidate) => candidate.textContent?.trim() === 'Cancel pending work',
    )
    ?.click();
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  await fixture.whenStable();

  expect(element.querySelector('#job-missing-title')).not.toBeNull();
  expect(document.activeElement).toBe(
    element.querySelector('#job-missing-back'),
  );
});

it('does not reopen the question while a cancel request is held', () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancelling.set(true);
  fixture.detectChanges();

  const cancel = cancelButton(element);
  expect(cancel?.textContent?.trim()).toBe('Cancelling…');
  expect(cancel?.disabled).toBe(false);
  expect(cancel?.getAttribute('aria-disabled')).toBe('true');

  cancel?.click();
  fixture.detectChanges();
  expect(element.querySelector('[role="alertdialog"]')).toBeNull();
});

it('keeps the request visible while the job runs and after it ends', async () => {
  const { element, fixture, store } = setup({
    job: runningJob({ cancelRequest: request }),
  });

  const cancel = cancelButton(element);
  expect(cancel?.textContent?.trim()).toBe('Cancellation requested');
  expect(cancel?.getAttribute('aria-disabled')).toBe('true');
  expect(cancel?.disabled).toBe(false);
  expect(cancel?.tabIndex).toBe(0);
  expect(text(element)).toContain(
    'Cancellation requested · The job stops within 30 seconds',
  );
  expect(text(element)).toContain('Cancellation requested by District Admin');

  // The job ends cancelled: the banner goes, the identity line stays, and the control leaves.
  store.job.set(
    runningJob({
      status: 'cancelled',
      cancelRequest: request,
      progress: {
        total: 48,
        succeeded: 38,
        failed: 1,
        unknown: 1,
        skipped: 0,
        expired: 0,
        cancelled: 8,
        pending: 0,
      },
    }),
  );
  fixture.detectChanges();
  await fixture.whenStable();
  expect(cancelButton(element)).toBeNull();
  expect(text(element)).not.toContain('The job stops within 30 seconds');
  expect(text(element)).toContain('Cancellation requested by District Admin');
  expect(text(element)).toContain('Cancelled');
});

it('shows the command banner while a command job has a cancel request', () => {
  const { element } = setup({
    job: commandJob({ cancelRequest: request }),
    operations: commandOperations(),
  });
  expect(text(element)).toContain(
    'Cancellation requested · Sent commands still run on their devices',
  );
  expect(text(element)).toContain(
    'Campus Commander sends no new command. Each sent command runs when its device connects, or it expires. Nothing rolls back.',
  );
  expect(text(element)).not.toContain('The job stops within 30 seconds');
});

it('shows the cancel refusal beside the toolbar', () => {
  const { element, fixture, store } = setup({ job: runningJob() });
  store.cancelError.set('You do not have permission to cancel this job.');
  fixture.detectChanges();
  const alert = element.querySelector('[role="alert"]');
  expect(alert?.textContent?.trim()).toBe(
    'You do not have permission to cancel this job.',
  );
});

/** One stored row of the category result table (card J5). */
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

/** The category job of an edit with a rename and a removal (CA state 07). */
const categoryJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'CAT-014',
    action: 'edit-category',
    status: 'completed',
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 1 },
    changes: null,
    category: {
      scopeName: 'School Devices',
      previousName: 'Year',
      rows: [],
      total: 9,
      nextCursor: '1',
    },
    ...overrides,
  });

const categoryRows = (): JobCategoryRow[] => [
  categoryRow(),
  categoryRow({
    change: 'removed',
    displayName: 'Asset tag',
    fieldType: 'STRING',
    holders: 3,
    previousName: null,
  }),
];

/** One user row of the value result table (UM state 10). */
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

/** The value job of 18 users (UM state 10). */
const valueJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'UAT-003',
    action: 'set-attributes',
    status: 'completed-with-errors',
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 18 },
    changes: null,
    ...overrides,
  });

const headerTexts = (element: HTMLElement): string[] =>
  [...element.querySelectorAll('table thead th')].map(
    (th) => th.textContent?.trim() ?? '',
  );

it('shows a category job with its action title, its category, and the change table', () => {
  const { element } = setup({
    job: categoryJob(),
    categoryRows: categoryRows(),
    categoryTotal: 9,
    nextCursor: '1',
  });

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Edit category',
  );
  expect(
    element.querySelector('#job-identity-title')?.textContent?.trim(),
  ).toBe('CAT-014 · School Devices');
  expect(headerTexts(element)).toEqual([
    'Change',
    'Attribute',
    'Effect',
    'Outcome',
  ]);
  expect(text(element)).toContain('Rename category');
  expect(text(element)).toContain('Year → Grade');
  expect(text(element)).toContain('No user values change');
  expect(text(element)).toContain('Remove attribute');
  expect(text(element)).toContain('Asset tag (Text)');
  expect(text(element)).toContain('Deletes its values on 3 users');
  expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
    '1–2 of 9 changes',
  );
});

it('shows a category job with no rows as an empty change table', () => {
  const { element } = setup({ job: categoryJob(), categoryRows: [] });
  expect(text(element)).toContain('No changes recorded for this job.');
});

it('shows a value job with its title, its user count, and the results table', () => {
  const { element, store } = setup({
    job: valueJob(),
    grants: ['jobs:read', 'users:write'],
    attributeRows: [
      attributeRow(),
      attributeRow({
        operation: 8,
        userId: 'synthetic-user-2',
        userName: 'Blake Ortiz',
        primaryEmail: 'blake@example.org',
        currentValue: false,
        newValue: true,
        outcome: 'failed',
        failureText: 'The value must be a whole number.',
      }),
      attributeRow({
        operation: 9,
        userId: 'synthetic-user-3',
        userName: null,
        primaryEmail: 'casey@example.org',
        outcome: 'unknown',
      }),
    ],
    attributeTotals: { all: 18, failed: 2 },
  });

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Set attributes',
  );
  expect(
    element.querySelector('#job-identity-title')?.textContent?.trim(),
  ).toBe('UAT-003 · 18 users');
  expect(headerTexts(element)).toEqual([
    'User',
    'Primary email',
    'Current value',
    'New value',
    'Outcome',
  ]);
  expect(text(element)).toEqual(expect.stringContaining('All'));
  expect(text(element)).toEqual(expect.stringContaining('18'));
  expect(text(element)).toContain('Avery Chen');
  expect(text(element)).toContain('avery@example.org');
  expect(text(element)).toContain('Not set');
  expect(text(element)).toContain('Seven');
  expect(text(element)).toContain('No');
  expect(text(element)).toContain('Yes');
  expect(text(element)).toContain('The value must be a whole number.');
  expect(text(element)).toContain('casey@example.org');
  expect(text(element)).toContain('1–3 of 18 changes');
  // Value rows have no Reconcile action; only device operation rows do.
  expect(button(element, 'Reconcile')).toBeUndefined();
  const failedTab = [...element.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes('Failed'),
  );
  failedTab?.click();
  expect(store.setAttributeView).toHaveBeenCalledWith('failed');
});

it('shows the skipped user row reason in the neutral style and keeps the failed style', () => {
  const { element } = setup({
    job: valueJob(),
    grants: ['jobs:read', 'users:read'],
    attributeRows: [
      attributeRow({
        operation: 7,
        outcome: 'skipped',
        failureText:
          'The permission to set attributes changed before this user was written.',
      }),
      attributeRow({
        operation: 8,
        outcome: 'skipped',
        failureText: null,
      }),
      attributeRow({
        operation: 9,
        outcome: 'failed',
        failureText: 'The value must be a whole number.',
      }),
    ],
    attributeTotals: { all: 3, failed: 1 },
  });
  const rows = [
    ...element.querySelectorAll<HTMLElement>('.value-table tbody tr'),
  ];
  expect(rows).toHaveLength(3);
  expect(rows[0].querySelector('.status-chip')?.textContent?.trim()).toBe(
    'Skipped',
  );
  expect(rows[0].querySelector('.status-chip')?.className).toContain(
    'tone-neutral',
  );
  expect(rows[0].querySelector('.outcome-note')?.textContent?.trim()).toBe(
    'The permission to set attributes changed before this user was written.',
  );
  expect(rows[0].querySelector('.outcome-reason')).toBeNull();
  expect(rows[1].querySelector('.outcome-note')).toBeNull();
  expect(rows[1].querySelector('.outcome-reason')).toBeNull();
  expect(rows[2].querySelector('.outcome-reason')?.textContent?.trim()).toBe(
    'The value must be a whole number.',
  );
  expect(rows[2].querySelector('.outcome-note')).toBeNull();
});

it('shows the Failed view of a value job with its own total', () => {
  const { element } = setup({
    job: valueJob(),
    attributeView: 'failed',
    attributeRows: [
      attributeRow({
        outcome: 'failed',
        failureText: 'Grade is not a number.',
      }),
    ],
    attributeTotals: { all: 18, failed: 1 },
  });
  expect(text(element)).toContain('1–1 of 1 change');
  expect(text(element)).toContain('Grade is not a number.');
});

it('shows the empty Failed view of a value job', () => {
  const { element } = setup({
    job: valueJob(),
    attributeView: 'failed',
    attributeRows: [],
    attributeTotals: { all: 18, failed: 0 },
  });
  expect(text(element)).toContain('No failed changes.');
});

it('links a value user to the user details page with users:read (UM state 10)', () => {
  const { element } = setup({
    job: valueJob(),
    grants: ['jobs:read', 'users:read'],
    attributeRows: [attributeRow()],
    attributeTotals: { all: 1, failed: 0 },
  });
  const eye = link(element, 'Open details for Avery Chen');
  expect(eye).toBeDefined();
  expect(eye?.getAttribute('href')).toBe('/users/synthetic-user-1');
});

it('hides the value user link without users:read', () => {
  const { element } = setup({
    job: valueJob(),
    grants: ['jobs:read', 'users:write'],
    attributeRows: [attributeRow()],
    attributeTotals: { all: 1, failed: 0 },
  });
  expect(link(element, 'Open details for Avery Chen')).toBeUndefined();
});

it('mutes the current value and marks Not set (UM state 10)', () => {
  const { element } = setup({
    job: valueJob(),
    attributeRows: [
      attributeRow(),
      attributeRow({
        operation: 8,
        userId: 'synthetic-user-2',
        userName: 'Blake Ortiz',
        primaryEmail: 'blake@example.org',
        currentValue: 'Six',
      }),
    ],
    attributeTotals: { all: 2, failed: 0 },
  });
  const cells = [
    ...element.querySelectorAll<HTMLElement>(
      '.value-table tbody tr td.val-current',
    ),
  ];
  expect(cells[0].classList.contains('not-set')).toBe(true);
  expect(cells[1].classList.contains('not-set')).toBe(false);
  const arrows = [
    ...element.querySelectorAll<HTMLElement>(
      '.value-table .val-new .material-symbols-outlined',
    ),
  ];
  expect(arrows).toHaveLength(2);
  expect(arrows[0].textContent?.trim()).toBe('arrow_forward');
});

it('marks a removal new value as Not set', () => {
  const { element } = setup({
    job: valueJob(),
    attributeRows: [attributeRow({ newValue: null })],
    attributeTotals: { all: 1, failed: 0 },
  });
  const fresh = element.querySelector<HTMLElement>(
    '.value-table .val-new > span:last-child',
  );
  expect(fresh?.classList.contains('not-set')).toBe(true);
  expect(fresh?.textContent?.trim()).toBe('Not set');
});

it('joins the value views to the table region (UM state 10)', () => {
  const { element } = setup({
    job: valueJob(),
    attributeRows: [attributeRow()],
    attributeTotals: { all: 1, failed: 0 },
  });
  const region = element.querySelector('.result-region');
  expect(region?.querySelector('.result-views .result-tabs')).not.toBeNull();
  expect(region?.querySelector('.result-table.value-table')).not.toBeNull();
  expect(region?.querySelector('.grid-footer')).not.toBeNull();
});

it('keys and labels the two attribute rows of one user', () => {
  const { element } = setup({
    job: valueJob(),
    attributeRows: [
      attributeRow({ currentValue: 'Six' }),
      attributeRow({
        attribute: 'attr:room.name',
        displayName: 'Room',
        currentValue: '101',
        newValue: '102',
      }),
    ],
    attributeTotals: { all: 2, failed: 0 },
  });
  const rows = [
    ...element.querySelectorAll<HTMLElement>('.value-table tbody tr'),
  ];
  expect(rows).toHaveLength(2);
  expect(
    rows.map((row) => row.querySelector('.row-attribute')?.textContent?.trim()),
  ).toEqual(['Grade', 'Room']);
  expect(text(rows[0])).toContain('Avery Chen');
  expect(text(rows[0])).toContain('Six');
  expect(text(rows[0])).toContain('Seven');
  expect(text(rows[1])).toContain('101');
  expect(text(rows[1])).toContain('102');
});

it('keeps the state 10 user cell without an attribute line for a one-attribute job', () => {
  const { element } = setup({
    job: valueJob(),
    attributeRows: [
      attributeRow(),
      attributeRow({
        operation: 8,
        userId: 'synthetic-user-2',
        userName: 'Blake Ortiz',
        primaryEmail: 'blake@example.org',
      }),
    ],
    attributeTotals: { all: 2, failed: 0 },
  });
  expect(element.querySelectorAll('.value-table tbody tr')).toHaveLength(2);
  expect(element.querySelector('.row-attribute')).toBeNull();
  expect(headerTexts(element)).toEqual([
    'User',
    'Primary email',
    'Current value',
    'New value',
    'Outcome',
  ]);
});

describe('account jobs', () => {
  const at = '2026-10-19T10:36:00.000Z';

  /**
   * A finished job of 20 users. Its answer counts the Unknown and the two Cancelled users in
   * Failed, as the API does (S4 design section 10).
   */
  const accountJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
    jobDetailSchema.parse(
      job({
        displayId: 'UAC-002',
        action: 'suspend-users',
        entityType: 'user',
        scope: { kind: 'devices', deviceCount: 20 },
        changes: null,
        progress: {
          total: 20,
          succeeded: 14,
          failed: 4,
          unknown: 0,
          skipped: 2,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        latestActivity: {
          at,
          failed: { count: 4, operations: [] },
          unknown: { count: 0, operations: [] },
        },
        ...overrides,
      }),
    );

  const accountRow = (overrides: Partial<JobAccountRow> = {}): JobAccountRow =>
    jobAccountRowSchema.parse({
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

  const { totals } = jobAccountRowsPageSchema.parse({
    rows: [],
    totals: {
      all: 20,
      succeeded: 14,
      failed: 1,
      unknown: 1,
      skipped: 2,
      cancelled: 2,
      pending: 0,
    },
    nextCursor: null,
  });

  /** One row for each settled outcome, with the texts of the contract. */
  const mixedRows = () => [
    accountRow(),
    accountRow({
      operation: 15,
      outcome: 'failed',
      failureText: 'Google refused the change.',
    }),
    accountRow({
      operation: 16,
      outcome: 'unknown',
      failureText: 'The network failed before Google answered.',
    }),
    accountRow({
      operation: 17,
      outcome: 'skipped',
      failureText:
        'The permission for this action changed before this user was changed.',
    }),
    accountRow({ operation: 19, outcome: 'cancelled' }),
  ];

  const counterTexts = (element: HTMLElement) =>
    Object.fromEntries(
      [...element.querySelectorAll('.counter')].map((counter) => [
        counter.querySelector('dt')?.textContent?.trim(),
        counter.querySelector('dd')?.textContent?.trim(),
      ]),
    );
  const activityText = (element: HTMLElement) =>
    element.querySelector('.activity p')?.textContent?.trim();
  const tabTexts = (element: HTMLElement) =>
    [...element.querySelectorAll('.result-tabs button')].map((tab) =>
      tab.textContent?.trim().replace(/\s+/g, ' '),
    );
  const footerText = (element: HTMLElement) =>
    element.querySelector('.footer-count')?.textContent?.trim();
  const messageText = (element: HTMLElement) =>
    element.querySelector('.grid-message')?.textContent?.trim();

  const status = ['Current status', 'New status'];
  const orgUnit = ['Current organization unit', 'New organization unit'];
  it.each([
    ['suspend-users', 'Suspend users', status, false],
    ['reactivate-users', 'Reactivate users', status, true],
    ['move-users', 'Move users', orgUnit, '/Students'],
    ['sign-out-users', 'Sign out users', [], null],
    ['require-password-change', 'Require password change', [], null],
    ['reset-password', 'Reset password', [], null],
  ] as const)(
    'shows the account table of %s with its columns',
    (action, label, columns, value) => {
      const { element } = setup({
        job: accountJob({ action }),
        accountRows: [accountRow({ currentValue: value, newValue: value })],
        accountTotals: totals,
      });
      expect(element.querySelector('h1')?.textContent?.trim()).toBe(label);
      expect(
        element.querySelector('#operations-title')?.textContent?.trim(),
      ).toBe('Results');
      expect(tabTexts(element)).toEqual(['All 20', 'Failed 1']);
      const region = element.querySelector('.table-scroll');
      expect(region?.getAttribute('aria-label')).toBe('Account results table');
      expect(region?.getAttribute('tabindex')).toBe('0');
      expect(element.querySelector('caption')?.textContent?.trim()).toBe(
        `${label} results for job UAC-002`,
      );
      expect(headerTexts(element)).toEqual([
        'User',
        'Primary email',
        ...columns,
        'Outcome',
      ]);
      expect(element.querySelectorAll('tbody td')).toHaveLength(
        3 + columns.length,
      );
      expect(footerText(element)).toBe('1–1 of 20 changes');
    },
  );

  it('reads both statuses in words and marks the new one with an arrow', () => {
    const { element } = setup({
      job: accountJob(),
      grants: ['jobs:read', 'users:read'],
      accountRows: [accountRow(), accountRow({ operation: 2, userName: null })],
      accountTotals: totals,
    });
    const words = (cell: Element) => {
      const copy = cell.cloneNode(true) as Element;
      for (const icon of copy.querySelectorAll('.material-symbols-outlined'))
        icon.remove();
      return copy.textContent?.trim();
    };
    const rows = [...element.querySelectorAll('tbody tr')];
    expect(
      rows.map((row) => [...row.querySelectorAll('td')].map(words)),
    ).toEqual([
      ['Avery Chen', 'avery@example.org', 'Active', 'Suspended', 'Succeeded'],
      [
        'avery@example.org',
        'avery@example.org',
        'Active',
        'Suspended',
        'Succeeded',
      ],
    ]);
    expect(
      rows.map((row) =>
        row
          .querySelector('.val-new .material-symbols-outlined')
          ?.textContent?.trim(),
      ),
    ).toEqual(['arrow_forward', 'arrow_forward']);
    expect(
      link(element, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect(link(element, 'Open details for avery@example.org')).toBeDefined();
  });

  it('hides the user link of an account row without users:read', () => {
    const { element } = setup({
      job: accountJob(),
      grants: ['jobs:read', 'users:write'],
      accountRows: [accountRow()],
      accountTotals: totals,
    });
    expect(element.querySelector('.user-cell a')).toBeNull();
    expect(element.querySelector('.user-cell')?.textContent?.trim()).toBe(
      'Avery Chen',
    );
  });

  it('breaks both paths of a move after each slash', () => {
    const { element } = setup({
      job: accountJob({ action: 'move-users' }),
      accountRows: [
        accountRow({
          currentValue: '/Schools/Lowell Academy/Students',
          newValue: '/Former students',
        }),
      ],
      accountTotals: totals,
    });
    const cells = [...element.querySelectorAll('tbody td')];
    expect(cells[2].textContent?.trim()).toBe(
      '/Schools/Lowell Academy/Students',
    );
    expect(cells[2].querySelectorAll('wbr')).toHaveLength(2);
    expect(cells[3].textContent?.trim()).toContain('/Former students');
    expect(cells[3].querySelectorAll('wbr')).toHaveLength(0);
  });

  it('shows every outcome of a mixed job in the counters, the tabs, and the rows', () => {
    const { element } = setup({
      job: accountJob(),
      accountRows: mixedRows(),
      accountTotals: totals,
    });
    expect(counterTexts(element)).toEqual({
      Succeeded: '14',
      Failed: '1',
      Unknown: '1',
      Expired: '0',
      Pending: '0',
      Skipped: '2',
      Cancelled: '2',
    });
    expect(activityText(element)).toBe(
      `${formatTime(at)} · 1 operation failed. 1 operation has an unknown outcome.`,
    );
    const outcomes = [...element.querySelectorAll('.outcome-cell')].map(
      (cell) => ({
        chip: cell.querySelector('.status-chip')?.textContent?.trim(),
        note: cell.querySelector('.outcome-note')?.textContent?.trim(),
        tone: cell.querySelector('.outcome-note')?.className,
      }),
    );
    expect(outcomes).toEqual([
      { chip: 'Succeeded', note: undefined, tone: undefined },
      {
        chip: 'Failed',
        note: 'Google refused the change.',
        tone: 'outcome-note tone-error',
      },
      {
        chip: 'Unknown',
        note: 'The network failed before Google answered.',
        tone: 'outcome-note tone-warning',
      },
      {
        chip: 'Skipped',
        note: 'The permission for this action changed before this user was changed.',
        tone: 'outcome-note tone-neutral',
      },
      {
        chip: 'Cancelled',
        note: 'Not sent to Google',
        tone: 'outcome-note tone-neutral',
      },
    ]);
  });

  it('offers no Reconcile and no attention filter', () => {
    const { element } = setup({
      job: accountJob(),
      accountRows: mixedRows(),
      accountTotals: totals,
    });
    expect(button(element, 'Reconcile')).toBeUndefined();
    expect(text(element)).not.toContain('needing attention');
    expect(text(element)).not.toContain('reconciliation');
  });

  const openCounts = {
    Succeeded: '14',
    Failed: '—',
    Unknown: '—',
    Expired: '0',
    Pending: '0',
    Skipped: '2',
    Cancelled: '—',
  };

  it('shows no count of the rows before their first totals', () => {
    const { element } = setup({ job: accountJob(), reading: true });
    expect(counterTexts(element)).toEqual(openCounts);
    expect(activityText(element)).toBe('Loading results…');
    expect(messageText(element)).toBe('Loading results…');
    expect(tabTexts(element)).toEqual(['All —', 'Failed —']);
    expect(footerText(element)).toBe('');
  });

  it.each([false, true])(
    'claims no count and no empty job after a failed first read (reading: %s)',
    (reading) => {
      const { element } = setup({
        job: accountJob(),
        operationsError: 'Result rows are unavailable.',
        reading,
      });
      expect(counterTexts(element)).toEqual(openCounts);
      expect(activityText(element)).toBe('Result rows are unavailable.');
      expect(messageText(element)).toBe('Result rows are unavailable.');
      expect(tabTexts(element)).toEqual(['All —', 'Failed —']);
      expect(footerText(element)).toBe('');
    },
  );

  it('keeps the last counts while a later read fails', () => {
    const { element } = setup({
      job: accountJob(),
      accountRows: mixedRows(),
      accountTotals: totals,
      operationsError: 'Result rows are unavailable.',
    });
    expect(counterTexts(element)).toMatchObject({ Failed: '1', Unknown: '1' });
    expect(activityText(element)).toContain('1 operation failed.');
    expect(tabTexts(element)).toEqual(['All 20', 'Failed 1']);
  });

  it('shows the built text of an empty job and of an empty Failed view', () => {
    const none = Object.fromEntries(
      Object.keys(totals).map((key) => [key, 0]),
    ) as AccountTotals;
    const all = setup({ job: accountJob(), accountTotals: none }).element;
    expect(messageText(all)).toBe('No results recorded for this job.');
    expect(footerText(all)).toBe('0 changes');

    const failed = setup({
      job: accountJob(),
      accountTotals: { ...totals, failed: 0, succeeded: 15 },
      attributeView: 'failed',
    }).element;
    expect(messageText(failed)).toBe('No failed changes.');
    expect(tabTexts(failed)).toEqual(['All 20', 'Failed 0']);
  });

  it('never calls a view with failed users empty while its rows are missing', () => {
    const { element } = setup({
      job: accountJob(),
      accountTotals: totals,
      attributeView: 'failed',
      stale: true,
    });
    expect(messageText(element)).toBe('Loading results…');
    expect(footerText(element)).toBe('0 of 1 change');
  });

  it('reads the Failed view and the next page through the store', () => {
    const { element, store } = setup({
      job: accountJob(),
      accountRows: mixedRows(),
      accountTotals: totals,
      nextCursor: '10',
    });
    [
      ...element.querySelectorAll<HTMLElement>('.result-tabs button'),
    ][1].click();
    expect(store.setAttributeView).toHaveBeenCalledWith('failed');
    element
      .querySelector<HTMLElement>('[aria-label="Next results page"]')
      ?.click();
    expect(store.next).toHaveBeenCalled();
  });

  it('asks the running cancel question with the row totals', () => {
    const running = accountJob({
      status: 'running',
      finishedAt: null,
      canCancel: true,
      progress: {
        total: 20,
        succeeded: 7,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 13,
      },
    });
    const { element, fixture } = setup({
      job: running,
      accountTotals: {
        all: 20,
        succeeded: 8,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 12,
      },
    });
    button(element, 'Cancel pending work')?.click();
    fixture.detectChanges();
    const question = text(
      element.querySelector('[role="alertdialog"]') as HTMLElement,
    );
    expect(question).toContain('12 of 20 operations are pending.');
    expect(question).toContain('The 8 confirmed changes stay.');
  });

  it('keeps the cancel control on the pending count of the job answer', () => {
    const { element } = setup({
      job: accountJob({
        status: 'running',
        finishedAt: null,
        canCancel: true,
      }),
      accountTotals: { ...totals, succeeded: 2, pending: 12 },
    });
    expect(button(element, 'Cancel pending work')).toBeUndefined();
  });
});

describe('user import jobs', () => {
  const at = '2026-10-19T14:31:00.000Z';
  const planId = '11111111-1111-4111-8111-111111111111';
  const future = '2099-10-20T14:31:00.000Z';
  const emptyProgress = {
    total: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  };
  const baseSummary = {
    mode: 'sync-changes' as const,
    planState: 'open' as const,
    proposed: 4,
    rejected: 0,
    refusal: null,
  };
  const baseSource = {
    name: 'users.csv',
    sourceType: 'csv' as const,
    sizeBytes: 1024,
    rowsRead: 12,
    candidateRows: 4,
    tabTitle: null,
    refusalText: null,
  };
  const planJobSummary = (overrides: Partial<JobDetail> = {}) =>
    jobSummarySchema.parse({
      jobId: '22222222-2222-4222-8222-222222222222',
      displayId: 'CHG-001',
      revision: 1,
      action: 'apply-user-import',
      status: 'queued',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 20 },
      requestedBy: person,
      createdAt: '2026-10-19T14:31:05.000Z',
      startedAt: null,
      finishedAt: null,
      progress: {
        total: 20,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 20,
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: null,
      ...overrides,
    });
  const userValidation = (overrides: Partial<JobDetail> = {}): JobDetail =>
    jobDetailSchema.parse(
      job({
        displayId: 'IMP-001',
        action: 'validate-user-import',
        entityType: 'user',
        status: 'completed',
        scope: { kind: 'rows', deviceCount: 12 },
        changes: null,
        confirmedBy: null,
        previewDisplayId: null,
        targetOrgUnitPaths: null,
        startedAt: '2026-10-19T14:31:00.000Z',
        finishedAt: '2026-10-19T14:31:02.000Z',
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
        importSummary: baseSummary,
        importSource: baseSource,
        plan: {
          planId,
          revision: 1,
          state: 'open',
          expiresAt: future,
          changedBy: null,
          changedAt: null,
        },
        importDisplayId: null,
        planJobs: [planJobSummary()],
        executionCounts: null,
        latestActivity: {
          at,
          failed: { count: 0, operations: [] },
          unknown: { count: 0, operations: [] },
        },
        ...overrides,
      }),
    );
  const userChange = (overrides: Partial<JobDetail> = {}): JobDetail =>
    jobDetailSchema.parse(
      job({
        displayId: 'CHG-001',
        action: 'apply-user-import',
        entityType: 'user',
        status: 'completed',
        scope: { kind: 'devices', deviceCount: 20 },
        changes: null,
        confirmedBy: null,
        previewDisplayId: null,
        targetOrgUnitPaths: ['/School A'],
        startedAt: '2026-10-19T14:31:00.000Z',
        finishedAt: '2026-10-19T14:31:02.000Z',
        progress: {
          total: 10,
          succeeded: 8,
          failed: 1,
          unknown: 1,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        phase: null,
        importSummary: null,
        importSource: null,
        plan: null,
        importDisplayId: 'IMP-001',
        planJobs: null,
        executionCounts: null,
        canCancel: false,
        latestActivity: {
          at,
          failed: { count: 1, operations: [] },
          unknown: { count: 1, operations: [] },
        },
        ...overrides,
      }),
    );

  const suspend: UserImportChange = {
    type: 'status',
    currentValue: 'active',
    newValue: 'suspended',
  };
  const move: UserImportChange = {
    type: 'org-unit',
    currentValue: '/Students/Middle School',
    newValue: '/Alumni',
  };
  const attribute = (
    key: string,
    label: string,
    currentValue: unknown,
    newValue: unknown,
  ): UserImportChange =>
    ({
      type: 'attribute',
      attribute: key,
      label,
      currentValue,
      newValue,
    }) as UserImportChange;
  const changeRow = (
    changes: UserImportChange[] = [suspend],
    overrides: Partial<UserImportChangeRow> = {},
  ): UserImportChangeRow => ({
    row: 2,
    userId: 'synthetic-user-1',
    userName: 'Avery Chen',
    primaryEmail: 'avery@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes,
    ...overrides,
  });
  const userRow = (
    row: number,
    outcome: UserImportChangeRow['outcome'],
    failureText: string | null = null,
    changes: UserImportChange[] = [suspend],
  ): UserImportChangeRow =>
    changeRow(changes, {
      row,
      userId: `synthetic-user-${row}`,
      userName: `User ${row}`,
      primaryEmail: `user${row}@example.org`,
      outcome,
      failureText,
    });
  const countRows = (rows: readonly UserImportChangeRow[]) => {
    const zero = (): UserImportChangeRowsPage['totals']['changes'] => ({
      all: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    });
    const users = zero();
    const changes = zero();
    for (const row of rows) {
      users[row.outcome]++;
      users.all++;
      for (let index = 0; index < row.changes.length; index++) {
        changes[row.outcome]++;
        changes.all++;
      }
    }
    return { users, changes };
  };
  const pageOf = (
    rows: UserImportChangeRow[],
    overrides: Partial<UserImportChangeRowsPage> = {},
  ): UserImportChangeRowsPage =>
    userImportChangeRowsPageSchema.parse({
      view: 'all',
      page: 0,
      pageCount: 1,
      total: countRows(rows).changes.all,
      rows,
      totals: countRows(rows),
      ...overrides,
    });
  const baseTotals = (): UserImportChangeRowsPage['totals'] => ({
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
  });

  const text = (element: HTMLElement) => element.textContent ?? '';
  const anchorByText = (element: HTMLElement, name: string) =>
    [...element.querySelectorAll('a')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const counterTexts = (element: HTMLElement) =>
    Object.fromEntries(
      [...element.querySelectorAll('.counter')].map((counter) => [
        counter.querySelector('dt')?.textContent?.trim(),
        counter.querySelector('dd')?.textContent?.trim(),
      ]),
    );
  const tabTexts = (element: HTMLElement) =>
    [...element.querySelectorAll('.result-tabs button')].map((tab) =>
      tab.textContent?.trim().replace(/\s+/g, ' '),
    );
  const footerText = (element: HTMLElement) =>
    element.querySelector('.footer-count')?.textContent?.trim();
  const messageText = (element: HTMLElement) =>
    element.querySelector('.grid-message')?.textContent?.trim();
  const activityText = (element: HTMLElement) =>
    element.querySelector('.activity p')?.textContent?.trim();
  const withoutIcons = (cell: Element) => {
    const copy = cell.cloneNode(true) as Element;
    for (const icon of copy.querySelectorAll('.material-symbols-outlined'))
      icon.remove();
    return copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  };
  const outcomeCells = (element: HTMLElement) =>
    [...element.querySelectorAll('.outcome-cell')].map((cell) => {
      const chip = cell.querySelector('.status-chip');
      return {
        chip: chip?.textContent?.trim(),
        chipClass: chip?.className,
        note: cell.querySelector('.outcome-note')?.textContent?.trim(),
        tone: cell.querySelector('.outcome-note')?.className,
      };
    });
  const chipLabel = (chip: Element) => {
    const copy = chip.querySelector('.change-text')?.cloneNode(true) as
      | Element
      | undefined;
    if (!copy) return '';
    for (const key of copy.querySelectorAll('.change-key')) key.remove();
    return copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  };
  const searchable = (element: HTMLElement): string[] => {
    const values = [element.textContent ?? ''];
    for (const node of element.querySelectorAll('*'))
      for (const attribute of [...node.attributes])
        values.push(attribute.value);
    return values;
  };

  it('shows the IMP page identity, plan line, change link, and latest activity', () => {
    const { element } = setup({ job: userValidation(), grants: ['jobs:read'] });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Validate user import',
    );
    expect(text(element)).toContain('Job IMP-001 · Completed');
    expect(
      element.querySelector('#job-identity-title')?.textContent?.trim(),
    ).toBe('IMP-001 · 12 users');
    expect(text(element)).toContain('Sync changes · users.csv');
    expect(text(element)).toContain('Plan open');
    const changesLink = anchorByText(element, 'Changes CHG-001');
    expect(changesLink?.getAttribute('href')).toBe('/jobs/CHG-001');
    expect(element.querySelector('.counters-section')).toBeNull();
    expect(element.querySelector('.operations')).toBeNull();
    expect(
      element.querySelector('[aria-label="User import results table"]'),
    ).toBeNull();
    expect(activityText(element)).toBe(
      `${formatTime(at)} · 12 rows checked. Plan open.`,
    );
  });

  it.each([
    [
      'open',
      {
        importSummary: baseSummary,
        plan: {
          planId,
          revision: 1,
          state: 'open' as const,
          expiresAt: future,
          changedBy: null,
          changedAt: null,
        },
        planJobs: null,
      },
      'Plan open',
      null,
      '12 rows checked. Plan open.',
    ],
    [
      'executed',
      {
        importSummary: { ...baseSummary, planState: 'executed' as const },
        plan: {
          planId,
          revision: 2,
          state: 'executed' as const,
          expiresAt: future,
          changedBy: person,
          changedAt: '2026-10-19T14:35:00.000Z',
        },
        planJobs: [planJobSummary()],
      },
      'Plan executed',
      'Changes CHG-001',
      '12 rows checked. Plan executed.',
    ],
    [
      'cancelled',
      {
        importSummary: { ...baseSummary, planState: 'cancelled' as const },
        plan: {
          planId,
          revision: 2,
          state: 'cancelled' as const,
          expiresAt: future,
          changedBy: person,
          changedAt: '2026-10-19T14:35:00.000Z',
        },
        planJobs: null,
      },
      'Plan cancelled',
      null,
      '12 rows checked. Plan cancelled.',
    ],
    [
      'expired',
      {
        importSummary: { ...baseSummary, planState: 'expired' as const },
        plan: {
          planId,
          revision: 1,
          state: 'expired' as const,
          expiresAt: '2026-10-19T15:31:00.000Z',
          changedBy: null,
          changedAt: null,
        },
        planJobs: null,
      },
      'Plan expired',
      null,
      '12 rows checked. Plan expired.',
    ],
    [
      'no plan with rejected rows',
      {
        importSummary: {
          mode: 'sync-changes' as const,
          planState: null,
          proposed: 0,
          rejected: 4,
          refusal: null,
        },
        plan: null,
        planJobs: null,
        progress: {
          total: 6,
          succeeded: 6,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
      },
      '4 rejected · no changes',
      null,
      '6 rows checked. 4 rejected · no changes.',
    ],
    [
      'no plan and no update',
      {
        importSummary: {
          mode: 'sync-changes' as const,
          planState: null,
          proposed: 0,
          rejected: 0,
          refusal: null,
        },
        plan: null,
        planJobs: null,
        progress: emptyProgress,
      },
      'No update needed',
      null,
      '0 rows checked. No update needed.',
    ],
  ] as const)(
    'shows each IMP plan state and no-plan summary: %s',
    (_name, overrides, planLine, linkLabel, activity) => {
      const { element } = setup({
        job: userValidation(overrides as Partial<JobDetail>),
        grants: ['jobs:read'],
      });
      expect(text(element)).toContain('Sync changes · users.csv');
      expect(text(element)).toContain(planLine);
      if (linkLabel) {
        expect(anchorByText(element, linkLabel)?.getAttribute('href')).toBe(
          '/jobs/' + linkLabel.replace('Changes ', ''),
        );
      } else {
        expect(
          [...element.querySelectorAll('a')].some((anchor) =>
            (anchor.getAttribute('href') ?? '').startsWith('/jobs/'),
          ),
        ).toBe(false);
      }
      expect(activityText(element)).toBe(`${formatTime(at)} · ${activity}`);
      expect(element.querySelector('.counters-section')).toBeNull();
      expect(element.querySelector('.operations')).toBeNull();
    },
  );

  it.each([
    ['unreadable-file', 'File is not UTF-8'],
    ['ragged-record', 'A row has too many columns'],
    ['unterminated-quote', 'An open quote'],
    ['malformed-quote', 'A misplaced quote'],
    ['cell-too-long', 'A cell is too long'],
    ['record-too-long', 'A row is too long'],
    ['too-many-rows', 'Too many rows'],
    ['header-refused', 'Header check failed'],
    ['drive-file-unavailable', 'Drive file unavailable'],
    ['drive-source-unavailable', 'Drive file unavailable'],
    ['source-too-large', 'File too large'],
    ['rows-too-large', 'Rows too large'],
    ['source-expired', 'File no longer available'],
    ['unknown-refusal-code-x', 'Validation failed'],
    ['constructor', 'Validation failed'],
  ] as const)(
    'shows the short label of refusal %s on the IMP page and never the raw code',
    (code, label) => {
      const { element } = setup({
        job: userValidation({
          status: 'failed',
          progress: emptyProgress,
          plan: null,
          planJobs: null,
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: code,
          },
        }),
        grants: ['jobs:read'],
      });
      expect(activityText(element)).toBe(
        `${formatTime(at)} · 0 rows checked. ${label}.`,
      );
      expect(text(element)).toContain(label);
      expect(text(element)).not.toContain(code);
      expect(text(element)).not.toContain('No update needed');
    },
  );

  it.each([
    [null, 'Validation failed'],
    ['storage-unavailable', 'Storage unavailable'],
    ['inventory-unavailable', 'Inventory unavailable'],
    ['permission-changed', 'Permission changed'],
    ['connection-changed', 'Connection changed'],
    ['drive-unavailable', 'Drive unavailable'],
    ['key-unavailable', 'Validation failed'],
    ['interrupted', 'Validation failed'],
    ['export-too-large', 'Validation failed'],
    ['sheet-write-failed', 'Validation failed'],
  ] as const)(
    'shows the failure label without a refusal code: %s',
    (failure, label) => {
      const { element } = setup({
        job: userValidation({
          status: 'failed',
          failure,
          progress: emptyProgress,
          plan: null,
          planJobs: null,
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: null,
          },
        }),
        grants: ['jobs:read'],
      });
      expect(activityText(element)).toBe(
        `${formatTime(at)} · 0 rows checked. ${label}.`,
      );
      expect(text(element)).not.toContain('No update needed');
      expect(text(element)).not.toContain('The export stopped');
      expect(text(element)).not.toContain('Export too large');
      expect(text(element)).not.toContain('Sheet write failed');
    },
  );

  it('shows the cancelled IMP page with its no-report line', () => {
    const { element } = setup({
      job: userValidation({
        status: 'cancelled',
        canCancel: false,
        phase: { name: 'refresh', done: 4, total: 12 },
        progress: {
          total: 12,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 12,
          pending: 0,
        },
        plan: null,
        planJobs: null,
        importSummary: {
          mode: 'sync-changes',
          planState: null,
          proposed: 0,
          rejected: 0,
          refusal: null,
        },
      }),
      grants: ['jobs:read'],
    });
    expect(text(element)).toContain('Sync changes · users.csv');
    expect(activityText(element)).toBe(
      `${formatTime(at)} · 4 of 12 stale users read. No report.`,
    );
    expect(text(element)).not.toContain('No update needed');
    expect(element.querySelector('.counters-section')).toBeNull();
    expect(element.querySelector('.operations')).toBeNull();
  });

  it('header refusal: hides refusalText and shows only the short refusal label', () => {
    const marker = 'Hidden header cell marker Q7-REFUSAL-9142';
    const statuses = [
      'accepted',
      'queued',
      'held',
      'running',
      'completed',
      'completed-with-errors',
      'failed',
      'needs-review',
      'cancelled',
    ] as const;
    const planStates = [
      'open',
      'executed',
      'cancelled',
      'expired',
      null,
    ] as const;
    for (const status of statuses) {
      for (const planState of planStates) {
        const job = userValidation({
          status,
          plan: planState
            ? {
                planId,
                revision: 1,
                state: planState,
                expiresAt: future,
                changedBy: null,
                changedAt: null,
              }
            : null,
          planJobs: planState === 'executed' ? [planJobSummary()] : null,
          importSummary: {
            mode: 'sync-changes',
            planState,
            proposed: 4822,
            rejected: 1,
            refusal: 'header-refused',
          },
          importSource: { ...baseSource, refusalText: marker },
          executionCounts: {
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
            notRun: 4821,
          },
        });
        const { element } = setup({ job, grants: ['jobs:read'] });
        const values = searchable(element);
        // The search finds the file name in the page.
        expect(values.some((value) => value.includes('users.csv'))).toBe(true);
        for (const value of values) {
          expect(value).not.toContain(marker);
          expect(value).not.toContain('4821');
          expect(value).not.toContain('4822');
        }
      }
    }
  });

  it('not run: keeps executionCounts.notRun and importSummary.proposed off the page', () => {
    const marker = 'Hidden header cell marker R8-4821';
    const { element } = setup({
      job: userValidation({
        importSummary: {
          mode: 'sync-changes',
          planState: 'executed',
          proposed: 739185,
          rejected: 1,
          refusal: null,
        },
        plan: {
          planId,
          revision: 2,
          state: 'executed',
          expiresAt: future,
          changedBy: person,
          changedAt: '2026-10-19T14:35:00.000Z',
        },
        planJobs: [planJobSummary()],
        executionCounts: {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 739184,
        },
        importSource: { ...baseSource, refusalText: marker },
      }),
      grants: ['jobs:read'],
    });
    const values = searchable(element);
    expect(values.some((value) => value.includes('users.csv'))).toBe(true);
    for (const value of values) {
      expect(value).not.toContain('739184');
      expect(value).not.toContain('739185');
      expect(value).not.toContain(marker);
    }
  });

  it('links: shows the change link from planJobs and the Import link only when present', () => {
    // Empty planJobs on an IMP gives no change link, though its plan line still shows.
    const noPlanJobs = setup({
      job: userValidation({
        importSummary: { ...baseSummary, planState: 'executed' },
        plan: {
          planId,
          revision: 2,
          state: 'executed',
          expiresAt: future,
          changedBy: person,
          changedAt: '2026-10-19T14:35:00.000Z',
        },
        planJobs: [],
      }),
      grants: ['jobs:read'],
    }).element;
    expect(text(noPlanJobs)).toContain('Plan executed');
    expect(anchorByText(noPlanJobs, 'Changes CHG-001')).toBeUndefined();
    expect(
      [...noPlanJobs.querySelectorAll('a')].some((anchor) =>
        (anchor.getAttribute('href') ?? '').startsWith('/jobs/'),
      ),
    ).toBe(false);

    // A CHG links its IMP; a null importDisplayId gives no line and no validation text.
    const withLink = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
    }).element;
    const importLink = anchorByText(withLink, 'Import IMP-001');
    expect(importLink?.getAttribute('href')).toBe('/jobs/IMP-001');

    const noLink = setup({
      job: userChange({ importDisplayId: null }),
      grants: ['jobs:read'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
    }).element;
    expect(anchorByText(noLink, 'Import IMP-001')).toBeUndefined();
    expect(text(noLink)).not.toContain('IMP-001');
    expect(text(noLink).toLowerCase()).not.toContain('validation');
  });

  it('links: hides the eye link without User Read', () => {
    const hidden = setup({
      job: userChange(),
      grants: ['jobs:read', 'users:write'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
    }).element;
    expect(hidden.querySelector('.user-cell a')).toBeNull();
    expect(hidden.querySelector('.user-cell')?.textContent?.trim()).toBe(
      'Avery Chen',
    );

    const shown = setup({
      job: userChange(),
      grants: ['jobs:read', 'users:read'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
    }).element;
    expect(
      link(shown, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect([...shown.querySelectorAll('tbody td')][1].textContent?.trim()).toBe(
      'avery@example.org',
    );
  });

  it('counts: counts users in the counters and changes in the tabs and footer', () => {
    const rows = [changeRow([suspend, move])];
    const { element, store } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: rows,
      userImportTotals: baseTotals(),
      userImportPageCount: 2,
      hasNext: true,
    });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Import changes',
    );
    expect(
      element.querySelector('#operations-title')?.textContent?.trim(),
    ).toBe('Results');
    expect(
      element.querySelector('.table-scroll')?.getAttribute('aria-label'),
    ).toBe('User import results table');
    expect(element.querySelector('caption')?.textContent?.trim()).toBe(
      'Import changes results for job CHG-001',
    );
    expect(counterTexts(element)).toEqual({
      Succeeded: '8',
      Failed: '1',
      Unknown: '1',
      Expired: '0',
      Pending: '0',
      Skipped: '0',
      Cancelled: '0',
    });
    expect(tabTexts(element)).toEqual(['All 14', 'Failed 3']);
    expect(footerText(element)).toBe('1–2 of 14 changes');
    expect(headerTexts(element)).toEqual([
      'User',
      'Primary email',
      'Change',
      'Current value',
      'New value',
      'Outcome',
    ]);
    expect(activityText(element)).toBe(
      `${formatTime(at)} · 1 operation failed. 1 operation has an unknown outcome.`,
    );
    expect(text(element)).not.toContain('Reconcile');
    expect(text(element)).not.toContain('reconciliation');
    expect(text(element)).not.toContain('needing attention');

    const tabs = element.querySelectorAll<HTMLElement>('.result-tabs button');
    tabs[1].click();
    expect(store.setAttributeView).toHaveBeenCalledWith('failed');
    element
      .querySelector<HTMLElement>('[aria-label="Next results page"]')
      ?.click();
    expect(store.next).toHaveBeenCalled();
  });

  it('counts: shows a dash in every counter before the first totals', () => {
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      reading: true,
    });
    expect(counterTexts(element)).toEqual({
      Succeeded: '—',
      Failed: '—',
      Unknown: '—',
      Expired: '—',
      Pending: '—',
      Skipped: '—',
      Cancelled: '—',
    });
    expect(tabTexts(element)).toEqual(['All —', 'Failed —']);
    expect(footerText(element)).toBe('');
    expect(messageText(element)).toBe('Loading results…');
    expect(activityText(element)).toBe('Loading results…');
  });

  it('counts: keeps the last totals with the error line after a failed read', () => {
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
      operationsError: 'Result rows are unavailable.',
    });
    expect(
      element.querySelector('.error[role="alert"]')?.textContent,
    ).toContain('Result rows are unavailable.');
    expect(counterTexts(element)).toMatchObject({
      Succeeded: '8',
      Failed: '1',
    });
    expect(tabTexts(element)).toEqual(['All 14', 'Failed 3']);
    expect(footerText(element)).toBe('1–1 of 14 changes');
    expect(activityText(element)).toContain('1 operation failed.');
  });

  it('shows the built empty text of a user import job and of an empty Failed view', () => {
    const none = {
      users: {
        all: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      },
      changes: {
        all: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      },
    };
    const all = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportTotals: none,
    }).element;
    expect(messageText(all)).toBe('No results recorded for this job.');
    expect(footerText(all)).toBe('0 changes');
    expect(tabTexts(all)).toEqual(['All 0', 'Failed 0']);

    const failed = setup({
      job: userChange(),
      grants: ['jobs:read'],
      attributeView: 'failed',
      userImportTotals: {
        users: { ...baseTotals().users, failed: 0, unknown: 0, succeeded: 10 },
        changes: {
          ...baseTotals().changes,
          failed: 0,
          unknown: 0,
          succeeded: 14,
        },
      },
    }).element;
    expect(messageText(failed)).toBe('No failed changes.');
    expect(tabTexts(failed)).toEqual(['All 14', 'Failed 0']);
    expect(footerText(failed)).toBe('0 changes');
  });

  it('outcomes: keeps Unknown apart from Failed and writes its line once under the first change', () => {
    const rows = [
      userRow(2, 'failed'),
      userRow(3, 'unknown', null, [suspend, move]),
    ];
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: rows,
      userImportTotals: pageOf(rows).totals,
    });
    const cells = outcomeCells(element);
    expect(cells).toHaveLength(3);
    expect(cells[0]).toMatchObject({
      chip: 'Failed',
      note: undefined,
      tone: undefined,
    });
    expect(cells[0].chipClass).toContain('tone-error');
    expect(cells[1]).toMatchObject({
      chip: 'Unknown',
      note: 'Google did not confirm this change.',
      tone: 'outcome-note tone-warning',
    });
    expect(cells[1].chipClass).toContain('tone-warning');
    expect(cells[1].chip).not.toBe(cells[0].chip);
    expect(cells[2]).toMatchObject({
      chip: 'Unknown',
      note: undefined,
      tone: undefined,
    });
    expect(cells[2].chipClass).toContain('tone-warning');
  });

  it('outcomes: shows each of the six outcomes with and without a server text', () => {
    const without = [
      userRow(2, 'pending'),
      userRow(3, 'succeeded'),
      userRow(4, 'failed'),
      userRow(5, 'unknown'),
      userRow(6, 'skipped'),
      userRow(7, 'cancelled'),
    ];
    const plain = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: without,
      userImportTotals: pageOf(without).totals,
    }).element;
    expect(outcomeCells(plain)).toEqual([
      {
        chip: 'Pending',
        chipClass: expect.any(String),
        note: undefined,
        tone: undefined,
      },
      {
        chip: 'Succeeded',
        chipClass: expect.any(String),
        note: undefined,
        tone: undefined,
      },
      {
        chip: 'Failed',
        chipClass: expect.any(String),
        note: undefined,
        tone: undefined,
      },
      {
        chip: 'Unknown',
        chipClass: expect.any(String),
        note: 'Google did not confirm this change.',
        tone: 'outcome-note tone-warning',
      },
      {
        chip: 'Skipped',
        chipClass: expect.any(String),
        note: undefined,
        tone: undefined,
      },
      {
        chip: 'Cancelled',
        chipClass: expect.any(String),
        note: 'Not sent to Google',
        tone: 'outcome-note tone-neutral',
      },
    ]);
    expect(tabTexts(plain)).toEqual(['All 6', 'Failed 2']);
    expect(plain.querySelectorAll('.outcome-note')).toHaveLength(2);

    const withTexts = [
      userRow(2, 'pending', 'Ignored pending text'),
      userRow(3, 'succeeded', 'Ignored success text'),
      userRow(4, 'failed', 'Google refused the change.'),
      userRow(5, 'unknown', 'The network failed before Google answered.'),
      userRow(
        6,
        'skipped',
        'The permission changed before this user was changed.',
      ),
      userRow(7, 'cancelled', 'Ignored cancelled text'),
    ];
    const written = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: withTexts,
      userImportTotals: pageOf(withTexts).totals,
    }).element;
    expect(outcomeCells(written).map(({ note }) => note)).toEqual([
      undefined,
      undefined,
      'Google refused the change.',
      'The network failed before Google answered.',
      'The permission changed before this user was changed.',
      'Not sent to Google',
    ]);
  });

  it('outcomes: refuses an expired outcome and keeps the Expired counter at zero', () => {
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
      operationsError: 'Result rows are unavailable.',
    });
    expect(text(element)).toContain('Result rows are unavailable.');
    expect(counterTexts(element)).toMatchObject({ Expired: '0' });
    expect(
      [...element.querySelectorAll('.outcome-cell .status-chip')].some(
        (chip) => chip.textContent?.trim() === 'Expired',
      ),
    ).toBe(false);
    expect(tabTexts(element)).toEqual(['All 14', 'Failed 3']);
  });

  it('values: reads every value form and marks an unreadable entry alone and inside a list', () => {
    const changes = [
      suspend,
      move,
      attribute('attr:school.bus', 'Bus', false, true),
      attribute('attr:school.clubs', 'Clubs', ['Band'], ['Band', 'Robotics']),
      attribute('attr:school.grade', 'Grade', 8, 9),
      attribute('attr:school.room', 'Room', '204', null),
      attribute('attr:school.seat', 'Seat', null, '12'),
      attribute('attr:school.meta', 'Meta', { nested: { a: 1 } }, 'clean'),
    ];
    const rows = [changeRow(changes, { row: 2 })];
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read', 'users:read'],
      userImportRows: rows,
      userImportTotals: pageOf(rows).totals,
    });
    const tableRows = [...element.querySelectorAll('tbody tr')];
    expect(tableRows).toHaveLength(8);
    // The user name, email, and eye link stand only under the first line.
    expect(tableRows[0].querySelector('.user-text')?.textContent?.trim()).toBe(
      'Avery Chen',
    );
    expect(tableRows[0].querySelectorAll('td')[1].textContent?.trim()).toBe(
      'avery@example.org',
    );
    expect(tableRows[0].querySelector('.user-cell a')).not.toBeNull();
    for (const row of tableRows.slice(1)) {
      expect(row.querySelectorAll('td')[0].textContent?.trim()).toBe('');
      expect(row.querySelectorAll('td')[1].textContent?.trim()).toBe('');
    }
    const chips = [...element.querySelectorAll('.change-chip')].map((chip) => ({
      label: chipLabel(chip),
      tone: [...chip.classList],
    }));
    expect(chips.map(({ label }) => label)).toEqual([
      'Suspend',
      'Move',
      'Bus',
      'Clubs',
      'Grade',
      'Room',
      'Seat',
      'Meta',
    ]);
    expect(chips[0].tone).toContain('tone-warning');
    expect(
      chips.slice(1).every(({ tone }) => tone.includes('tone-neutral')),
    ).toBe(true);
    const current = tableRows.map((row) =>
      withoutIcons(row.querySelectorAll('td')[3]),
    );
    const next = tableRows.map((row) =>
      withoutIcons(row.querySelectorAll('td')[4]),
    );
    expect(current).toEqual([
      'Active',
      '/Students/Middle School',
      'No',
      'Band',
      '8',
      '204',
      'Not set',
      'Unreadable value',
    ]);
    expect(next).toEqual([
      'Suspended',
      '/Alumni',
      'Yes',
      'Band, Robotics',
      '9',
      'Clear value',
      '12',
      'clean',
    ]);
    expect(
      tableRows[1].querySelectorAll('td')[3].querySelectorAll('wbr'),
    ).toHaveLength(1);
    expect(
      tableRows[1].querySelectorAll('td')[4].querySelectorAll('wbr'),
    ).toHaveLength(0);
    expect(
      tableRows[5].querySelector('.val-new .not-set')?.textContent?.trim(),
    ).toBe('Clear value');
    expect(
      tableRows[6].querySelector('.val-current.not-set')?.textContent?.trim(),
    ).toBe('Not set');
    const page = text(element);
    expect(page).not.toContain('[object Object]');
    expect(page).not.toContain('{"nested"');

    const listed = [
      changeRow(
        [
          attribute(
            'attr:school.tags',
            'Tags',
            ['Band', 3, true, { bad: 1 }],
            'Band',
          ),
        ],
        { row: 3 },
      ),
    ];
    const withList = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: listed,
      userImportTotals: pageOf(listed).totals,
    }).element;
    const currentList = withoutIcons(
      withList.querySelectorAll('tbody tr')[0].querySelectorAll('td')[3],
    );
    expect(currentList).toBe('Band, 3, Yes, Unreadable value');
    expect(text(withList)).not.toContain('[object Object]');
    expect(text(withList)).not.toContain('{"bad"');
  });

  it('values: shows the category under two attributes with one label and keeps markup as text', () => {
    const rows = [
      changeRow(
        [
          attribute('attr:school.locker', 'Locker', 'A1', 'B2'),
          attribute('attr:district.locker', 'Locker', 'C3', 'D4'),
          attribute('attr:school.room', 'Room', '1', '2'),
        ],
        { userName: '<b>Avery</b>', primaryEmail: 'avery@example.org' },
      ),
    ];
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: rows,
      userImportTotals: pageOf(rows).totals,
    });
    const chips = [...element.querySelectorAll('.change-chip')];
    expect(chips.map(chipLabel)).toEqual(['Locker', 'Locker', 'Room']);
    expect(
      chips.map(
        (chip) =>
          chip.querySelector('.change-key')?.textContent?.trim() ?? null,
      ),
    ).toEqual(['school', 'district', null]);
    expect(chips.every((chip) => chip.className.includes('tone-neutral'))).toBe(
      true,
    );
    expect(chips[0].querySelector('.change-key')?.textContent?.trim()).toBe(
      'school',
    );
    expect(chips[1].querySelector('.change-key')?.textContent?.trim()).toBe(
      'district',
    );
    const name = element.querySelector('.user-text');
    expect(name?.textContent?.trim()).toBe('<b>Avery</b>');
    expect(element.querySelector('.user-text b')).toBeNull();
    expect(element.querySelector('b')).toBeNull();
  });

  it('values: keeps the category on both sides of a page break and on return', () => {
    const firstPage = [
      changeRow([attribute('attr:school.room', 'Room', '1', '2')], { row: 2 }),
    ];
    const secondPage = [
      changeRow([attribute('attr:district.room', 'Room', '3', '4')], {
        row: 2,
      }),
    ];
    const categoryKeys = (page: HTMLElement) =>
      [...page.querySelectorAll('.change-chip .change-key')].map(
        (key) => key.textContent?.trim() ?? null,
      );
    const { element, store, fixture } = setup({
      job: userChange(),
      grants: ['jobs:read'],
      userImportRows: firstPage,
      userImportTotals: baseTotals(),
      shownIndex: 0,
      hasNext: true,
      userImportPageCount: 2,
    });
    expect(categoryKeys(element)).toEqual(['school']);
    store.shownIndex.set(1);
    store.userImportRows.set(secondPage);
    store.hasNext.set(false);
    store.hasPrevious.set(true);
    fixture.detectChanges();
    expect(categoryKeys(element)).toEqual(['district']);
    // Back returns to the first page and its category hint stays.
    store.shownIndex.set(0);
    store.userImportRows.set(firstPage);
    store.hasNext.set(true);
    store.hasPrevious.set(false);
    fixture.detectChanges();
    expect(categoryKeys(element)).toEqual(['school']);
  });

  it('repeats the user name, email, and eye link on a page that starts with their next change', () => {
    const changes = [
      suspend,
      move,
      attribute('attr:school.bus', 'Bus', false, true),
      attribute('attr:school.grade', 'Grade', 8, 9),
    ];
    const rows = [changeRow(changes, { row: 11 })];
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read', 'users:read'],
      userImportRows: rows,
      userImportTotals: baseTotals(),
      shownIndex: 1,
      hasPrevious: true,
      userImportPageCount: 2,
    });
    expect(text(element)).toContain('Avery Chen');
    expect(
      [...element.querySelectorAll('tbody tr')][0]
        .querySelectorAll('td')[1]
        .textContent?.trim(),
    ).toBe('avery@example.org');
    expect(
      link(element, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect(footerText(element)).toBe('11–14 of 14 changes');
    const previous = element.querySelector<HTMLButtonElement>(
      '[aria-label="Previous results page"]',
    );
    expect(previous?.disabled).toBe(false);
    const next = element.querySelector<HTMLButtonElement>(
      '[aria-label="Next results page"]',
    );
    expect(next?.disabled).toBe(true);
  });

  it('device jobs: the action decides the user or device page for the IMP and CHG prefixes', () => {
    const deviceValidation = jobDetailSchema.parse(
      job({
        displayId: 'IMP-001',
        action: 'validate-device-import',
        entityType: 'device',
        status: 'completed',
        scope: { kind: 'rows', deviceCount: 6 },
        changes: null,
        confirmedBy: null,
        previewDisplayId: null,
        targetOrgUnitPaths: null,
        finishedAt: '2026-10-19T10:36:02.000Z',
        progress: {
          total: 6,
          succeeded: 6,
          failed: 0,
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
          name: 'devices.csv',
          sourceType: 'csv',
          sizeBytes: 1024,
          rowsRead: 6,
          candidateRows: 4,
          tabTitle: null,
          refusalText: null,
        },
        plan: {
          planId,
          revision: 1,
          state: 'open',
          expiresAt: future,
          changedBy: null,
          changedAt: null,
        },
        importDisplayId: null,
        planJobs: null,
        executionCounts: null,
        latestActivity: {
          at,
          failed: { count: 0, operations: [] },
          unknown: { count: 0, operations: [] },
        },
      }),
    );
    const deviceValidationSetup = setup({
      job: deviceValidation,
      grants: ['jobs:read'],
    });
    const devicePage = deviceValidationSetup.element;
    expect(deviceValidationSetup.store.resultKind()).toBe('device');
    expect(devicePage.querySelector('h1')?.textContent?.trim()).toBe(
      'Validate device import',
    );
    expect(text(devicePage)).not.toContain('users.csv');
    expect(text(devicePage)).not.toContain('Sync changes ·');
    expect(text(devicePage)).not.toContain('Changes CHG-001');
    expect(
      devicePage.querySelector('[aria-label="User import results table"]'),
    ).toBeNull();
    expect(activityText(devicePage)).toBe(latestActivityLine(deviceValidation));
    expect(devicePage.querySelector('.operations')).toBeNull();

    const deviceChange = jobDetailSchema.parse(
      job({
        displayId: 'CHG-001',
        action: 'apply-device-import',
        entityType: 'device',
        status: 'completed',
        scope: { kind: 'devices', deviceCount: 6 },
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
        ],
        confirmedBy: person,
        previewDisplayId: 'PV-006',
        targetOrgUnitPaths: ['/School A'],
        startedAt: '2026-10-19T10:31:00.000Z',
        finishedAt: '2026-10-19T10:36:02.000Z',
        progress: {
          total: 6,
          succeeded: 6,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        phase: null,
        importSummary: null,
        importSource: null,
        plan: null,
        importDisplayId: 'IMP-001',
        planJobs: null,
        executionCounts: null,
        latestActivity: {
          at,
          failed: { count: 0, operations: [] },
          unknown: { count: 0, operations: [] },
        },
      }),
    );
    const deviceChangeSetup = setup({
      job: deviceChange,
      grants: ['jobs:read'],
      operations: [],
    });
    const deviceChangePage = deviceChangeSetup.element;
    expect(deviceChangeSetup.store.resultKind()).toBe('device');
    expect(deviceChangePage.querySelector('.result-views')).toBeNull();
    expect(
      deviceChangePage.querySelector(
        '[aria-label="User import results table"]',
      ),
    ).toBeNull();
    expect(deviceChangePage.querySelector('.counters-section')).not.toBeNull();
    expect(
      deviceChangePage.querySelector('#operations-title')?.textContent?.trim(),
    ).toBe('Operation results');
    expect(text(deviceChangePage)).toContain('Import IMP-001');

    const userPage = setup({
      job: userValidation(),
      grants: ['jobs:read'],
    }).element;
    expect(text(userPage)).toContain('Sync changes · users.csv');
    expect(text(userPage)).not.toContain('devices.csv');
    expect(userPage.querySelector('.counters-section')).toBeNull();
  });

  it('shows each page with the answers the jobs API gives the four persons', () => {
    const rows = [changeRow()];
    const reader = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const globalReader = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const auditor = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const runningValidation = (overrides: Partial<JobDetail> = {}) =>
      userValidation({
        status: 'running',
        finishedAt: null,
        canCancel: true,
        progress: {
          total: 12,
          succeeded: 4,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 8,
        },
        phase: null,
        plan: null,
        planJobs: null,
        importSummary: {
          mode: 'sync-changes',
          planState: null,
          proposed: 0,
          rejected: 0,
          refusal: null,
        },
        ...overrides,
      });
    const runningChange = (overrides: Partial<JobDetail> = {}) =>
      userChange({
        status: 'running',
        finishedAt: null,
        canCancel: true,
        progress: {
          total: 20,
          succeeded: 7,
          failed: 1,
          unknown: 1,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 11,
        },
        ...overrides,
      });
    const requesterCoverage = [
      { action: 'jobs:read', coverage: 'all' as const },
      { action: 'jobs:manage', coverage: 'all' as const },
      { action: 'users:read', coverage: 'all' as const },
    ];
    const requesterNoEyeCoverage = requesterCoverage.filter(
      (entry) => entry.action !== 'users:read',
    );
    // Scoped coverage comes from a role assignment over the target units; no platform grant.
    const scopedRead = [
      { action: 'jobs:read', coverage: 'scoped' as const },
      { action: 'users:read', coverage: 'scoped' as const },
    ];
    // A root assignment with descendants covers every unit through scoped coverage;
    // still no platform grant.
    const globalRead = [
      { action: 'jobs:read', coverage: 'scoped' as const },
      { action: 'users:read', coverage: 'scoped' as const },
    ];

    // Requester: both pages, the change link, cancel by canCancel, and the eye with User Read.
    const requesterImp = setup({
      job: runningValidation(),
      grants: ['jobs:read', 'jobs:manage', 'users:read'],
      identityId: person.id,
      assetCoverage: requesterCoverage,
    }).element;
    expect(requesterImp.querySelector('h1')?.textContent?.trim()).toBe(
      'Validate user import',
    );
    expect(button(requesterImp, 'Cancel pending work')).toBeDefined();
    const requesterChg = setup({
      job: runningChange(),
      grants: ['jobs:read', 'jobs:manage', 'users:read'],
      identityId: person.id,
      assetCoverage: requesterCoverage,
      userImportRows: rows,
      userImportTotals: baseTotals(),
    }).element;
    expect(
      anchorByText(requesterChg, 'Import IMP-001')?.getAttribute('href'),
    ).toBe('/jobs/IMP-001');
    expect(
      link(requesterChg, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect(button(requesterChg, 'Cancel pending work')).toBeDefined();

    // The same requester without User Read keeps both pages and cancel, and loses the eye.
    const requesterNoEyeChg = setup({
      job: runningChange(),
      grants: ['jobs:read', 'jobs:manage'],
      identityId: person.id,
      assetCoverage: requesterNoEyeCoverage,
      userImportRows: rows,
      userImportTotals: baseTotals(),
    }).element;
    expect(
      anchorByText(requesterNoEyeChg, 'Import IMP-001')?.getAttribute('href'),
    ).toBe('/jobs/IMP-001');
    expect(requesterNoEyeChg.querySelector('.user-cell a')).toBeNull();
    expect(button(requesterNoEyeChg, 'Cancel pending work')).toBeDefined();

    // Job Read over only the target units of the CHG: the IMP answers 404 and the CHG has no link.
    // The server gives this read-only reader no cancel while work remains.
    const scopedImp = setup({
      job: null,
      missing: true,
      grants: [],
      identityId: reader,
      assetCoverage: scopedRead,
    }).element;
    expect(text(scopedImp)).toContain('Job not found');
    expect(text(scopedImp)).toContain(
      'This job does not exist or was removed.',
    );
    const scopedChg = setup({
      job: runningChange({ importDisplayId: null, canCancel: false }),
      grants: [],
      identityId: reader,
      assetCoverage: scopedRead,
      userImportRows: rows,
      userImportTotals: baseTotals(),
    }).element;
    expect(anchorByText(scopedChg, 'Import IMP-001')).toBeUndefined();
    expect(text(scopedChg)).not.toContain('IMP-001');
    expect(text(scopedChg).toLowerCase()).not.toContain('validation');
    expect(
      link(scopedChg, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect(cancelButton(scopedChg)).toBeNull();
    expect(button(scopedChg, 'Cancel pending work')).toBeUndefined();

    // Job Read from a root assignment covering every unit: both pages, the link, the eye,
    // and no cancel without Job Manage.
    const globalImp = setup({
      job: runningValidation({ canCancel: false }),
      grants: [],
      identityId: globalReader,
      assetCoverage: globalRead,
    }).element;
    expect(globalImp.querySelector('h1')?.textContent?.trim()).toBe(
      'Validate user import',
    );
    expect(cancelButton(globalImp)).toBeNull();
    expect(button(globalImp, 'Cancel pending work')).toBeUndefined();
    const globalChg = setup({
      job: runningChange({ canCancel: false }),
      grants: [],
      identityId: globalReader,
      assetCoverage: globalRead,
      userImportRows: rows,
      userImportTotals: baseTotals(),
    }).element;
    expect(
      anchorByText(globalChg, 'Import IMP-001')?.getAttribute('href'),
    ).toBe('/jobs/IMP-001');
    expect(
      link(globalChg, 'Open details for Avery Chen')?.getAttribute('href'),
    ).toBe('/users/synthetic-user-1');
    expect(cancelButton(globalChg)).toBeNull();
    expect(button(globalChg, 'Cancel pending work')).toBeUndefined();

    // Audit alone: both pages and the link, never the cancel, and never the eye.
    const auditImp = setup({
      job: runningValidation({ canCancel: false }),
      grants: ['audit:read'],
      identityId: auditor,
      assetCoverage: [],
    }).element;
    expect(auditImp.querySelector('h1')?.textContent?.trim()).toBe(
      'Validate user import',
    );
    expect(cancelButton(auditImp)).toBeNull();
    expect(button(auditImp, 'Cancel pending work')).toBeUndefined();
    const auditChg = setup({
      job: runningChange({ canCancel: false }),
      grants: ['audit:read'],
      identityId: auditor,
      assetCoverage: [],
      userImportRows: rows,
      userImportTotals: baseTotals(),
    }).element;
    expect(anchorByText(auditChg, 'Import IMP-001')?.getAttribute('href')).toBe(
      '/jobs/IMP-001',
    );
    expect(cancelButton(auditChg)).toBeNull();
    expect(button(auditChg, 'Cancel pending work')).toBeUndefined();
    expect(auditChg.querySelector('.user-cell a')).toBeNull();
  });

  it('asks the validation cancel question, writes user sentences, and shows the validation banner', () => {
    const running = userValidation({
      status: 'running',
      finishedAt: null,
      canCancel: true,
      progress: {
        total: 12,
        succeeded: 4,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 8,
      },
      phase: null,
      plan: null,
      planJobs: null,
      importSummary: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      cancelRequest: { at, by: person },
    });
    const banner = setup({ job: running, grants: ['jobs:read'] });
    expect(text(banner.element)).toContain(
      'Cancellation requested · The job stops within 30 seconds',
    );
    expect(text(banner.element)).toContain(
      'The validation writes no report and no plan. No user changes.',
    );
    expect(text(banner.element)).not.toContain('device');

    const request = setup({
      job: userValidation({
        ...running,
        cancelRequest: null,
      }),
      grants: ['jobs:read'],
    });
    button(request.element, 'Cancel pending work')?.click();
    request.fixture.detectChanges();
    const runningDialog = text(
      request.element.querySelector('[role="alertdialog"]') as HTMLElement,
    );
    expect(runningDialog).toContain('The validation stops at its next batch.');
    expect(runningDialog).toContain('No plan is written. No user changes.');
    expect(button(request.element, 'Keep validation running')).toBeDefined();
    expect(button(request.element, 'Stop validation')).toBeDefined();
    expect(runningDialog).not.toContain('device');

    const waiting = setup({
      job: userValidation({
        ...running,
        status: 'queued',
        startedAt: null,
        cancelRequest: null,
        progress: {
          total: 12,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 12,
        },
      }),
      grants: ['jobs:read'],
    });
    button(waiting.element, 'Cancel pending work')?.click();
    waiting.fixture.detectChanges();
    const waitingDialog = text(
      waiting.element.querySelector('[role="alertdialog"]') as HTMLElement,
    );
    expect(waitingDialog).toContain('The validation stops at its next batch.');
    expect(waitingDialog).toContain('No plan is written. No user changes.');
    expect(button(waiting.element, 'Keep validation waiting')).toBeDefined();
    expect(button(waiting.element, 'Stop validation')).toBeDefined();
    expect(waitingDialog).not.toContain('device');
  });

  it('asks the user change cancel question with its totals and user sentences', () => {
    const waiting = setup({
      job: userChange({
        status: 'queued',
        startedAt: null,
        finishedAt: null,
        canCancel: true,
        progress: {
          total: 20,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 20,
        },
      }),
      grants: ['jobs:read'],
      userImportTotals: {
        users: {
          all: 20,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          cancelled: 0,
          pending: 20,
        },
        changes: {
          all: 20,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          cancelled: 0,
          pending: 20,
        },
      },
    });
    button(waiting.element, 'Cancel pending work')?.click();
    waiting.fixture.detectChanges();
    const waitingDialog = text(
      waiting.element.querySelector('[role="alertdialog"]') as HTMLElement,
    );
    expect(waitingDialog).toContain(
      'No operation has started. All 20 operations end Cancelled.',
    );
    expect(waitingDialog).toContain(
      'No request reaches Google. No user changes.',
    );
    expect(waitingDialog.toLowerCase()).not.toContain('device');

    const running = setup({
      job: userChange({
        status: 'running',
        finishedAt: null,
        canCancel: true,
        progress: {
          total: 20,
          succeeded: 7,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 13,
        },
      }),
      grants: ['jobs:read'],
      userImportTotals: {
        users: {
          all: 20,
          succeeded: 8,
          failed: 0,
          unknown: 0,
          skipped: 0,
          cancelled: 0,
          pending: 12,
        },
        changes: {
          all: 20,
          succeeded: 8,
          failed: 0,
          unknown: 0,
          skipped: 0,
          cancelled: 0,
          pending: 12,
        },
      },
    });
    button(running.element, 'Cancel pending work')?.click();
    running.fixture.detectChanges();
    const runningDialog = text(
      running.element.querySelector('[role="alertdialog"]') as HTMLElement,
    );
    expect(runningDialog).toContain('12 of 20 operations are pending.');
    expect(runningDialog).toContain('The 8 confirmed changes stay.');
    expect(runningDialog).toContain('Nothing rolls back.');
    expect(runningDialog.toLowerCase()).not.toContain('device');

    const noCancel = setup({
      job: userChange({
        status: 'running',
        finishedAt: null,
        canCancel: false,
      }),
      grants: ['jobs:read'],
      userImportTotals: baseTotals(),
    }).element;
    expect(button(noCancel, 'Cancel pending work')).toBeUndefined();
  });

  it('shows no Reconcile and no attention filter for a user change job with Device Write', () => {
    const { element } = setup({
      job: userChange(),
      grants: ['jobs:read', 'devices:write'],
      userImportRows: [changeRow()],
      userImportTotals: baseTotals(),
    });
    expect(button(element, 'Reconcile')).toBeUndefined();
    expect(text(element)).not.toContain('needing attention');
    expect(activityText(element)).not.toContain('reconciliation');
  });

  it('plan clock: marks an open plan expired after the passed hour', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const expiresAt = new Date(start + 60 * 60 * 1000).toISOString();
    const { fixture, element } = setup({
      job: userValidation({
        plan: {
          planId,
          revision: 1,
          state: 'open',
          expiresAt,
          changedBy: null,
          changedAt: null,
        },
      }),
      grants: ['jobs:read'],
    });
    expect(text(element)).toContain('Plan open');
    expect(text(element)).not.toContain('Plan expired');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1000);
    fixture.detectChanges();
    expect(text(element)).toContain('Plan expired');
    expect(text(element)).not.toContain('Plan open');
    expect(activityText(element)).toBe(
      `${formatTime(at)} · 12 rows checked. Plan expired.`,
    );
  });
});

const reportJob = (overrides: Partial<JobDetail> = {}): JobDetail =>
  job({
    displayId: 'RPT-001',
    action: 'report-changes',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 5 },
    progress: {
      total: 5,
      succeeded: 5,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    changes: null,
    confirmedBy: null,
    previewDisplayId: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: null,
    canCancel: false,
    exportFile: null,
    exportSummary: null,
    importSummary: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
    ...overrides,
  });

it('offers the report download on the job page of a finished report job', () => {
  const { element } = setup({ job: reportJob() });
  expect(element.querySelector('#job-file-title')?.textContent?.trim()).toBe(
    'File',
  );
  expect(element.textContent).toContain('change-report-RPT-001.json');
  const download = [...element.querySelectorAll('a')].find(
    (candidate) => candidate.textContent?.trim() === 'Download report',
  );
  expect(download?.getAttribute('href')).toBe(
    '/api/audit/reports/RPT-001/file',
  );
  expect(download?.hasAttribute('download')).toBe(true);
  expect(button(element, 'Download report')).toBeUndefined();
});

it('disables the report download until the report job finishes', () => {
  const { element } = setup({ job: reportJob({ status: 'running' }) });
  const download = button(element, 'Download report');
  expect(download?.disabled).toBe(true);
  expect(
    [...element.querySelectorAll('a')].some(
      (candidate) => candidate.textContent?.trim() === 'Download report',
    ),
  ).toBe(false);
});

it('shows no report download on another job', () => {
  const { element } = setup();
  expect(element.querySelector('#job-file-title')).toBeNull();
  expect(element.textContent).not.toContain('Download report');
});

it('S5-B3 hides Download', () => {
  const controls = (shown: JobDetail) => {
    const { element } = setup({ job: shown, operations: [] });
    const card = element.querySelector<HTMLElement>('.file-card');
    return {
      card: card ? text(card) : '',
      names: [...(card?.querySelectorAll('a, button') ?? [])].map((control) =>
        control.textContent?.trim(),
      ),
    };
  };
  const fileJob = (file: Partial<NonNullable<JobDetail['exportFile']>>) =>
    job({
      displayId: 'EXP-001',
      action: 'export-devices',
      status: 'completed',
      scope: { kind: 'rows', deviceCount: 6 },
      phase: null,
      exportSummary: { purpose: 'edit' },
      exportFile: {
        name: 'devices-for-editing-EXP-001.csv',
        format: 'csv',
        sizeBytes: 7987,
        rows: 6,
        columns: 10,
        expiresAt: null,
        sheetUrl: null,
        canDownload: false,
        ...file,
      },
      changes: null,
      finishedAt: new Date().toISOString(),
    });
  const past = new Date(Date.now() - 60_000).toISOString();
  for (const [expiresAt, chip] of [
    [null, 'Ready'],
    [past, 'Expired'],
  ] as const) {
    // The name, the chip, and the facts stay without the right to the file.
    const refused = controls(fileJob({ expiresAt }));
    expect(refused.names).toEqual([]);
    for (const part of ['devices-for-editing-EXP-001.csv', chip, '6 rows'])
      expect(refused.card).toContain(part);
    expect(controls(fileJob({ expiresAt, canDownload: true })).names).toEqual([
      'Download CSV',
    ]);
  }
  // Google Drive decides who opens a Sheet, so its links stay.
  expect(
    controls(
      fileJob({
        name: 'devices-for-editing-EXP-003',
        format: 'sheet',
        sizeBytes: null,
        sheetUrl: 'https://docs.google.com/spreadsheets/d/1Abc_def-ghi/edit',
      }),
    ).names,
  ).toEqual(['devices-for-editing-EXP-003', 'Open in Google Sheets']);
  // The report of a change report job has its own rule.
  for (const status of ['completed', 'running'] as const)
    expect(controls(reportJob({ status })).names).toEqual(['Download report']);
});

describe('user export file decision on Jobs (S5-F2 behaviors 6 and F1/F6)', () => {
  const now = new Date().toISOString();
  const userFileJob = (
    file: Partial<NonNullable<JobDetail['exportFile']>> = {},
    overrides: Partial<JobDetail> = {},
  ) =>
    job({
      displayId: 'EXP-001',
      action: 'export-users',
      status: 'completed',
      scope: { kind: 'rows', deviceCount: 48 },
      phase: null,
      exportSummary: { purpose: 'edit' },
      exportFile: {
        name: 'users-for-editing-EXP-001.csv',
        format: 'csv',
        sizeBytes: 11673,
        rows: 48,
        columns: 21,
        expiresAt: null,
        sheetUrl: null,
        canDownload: true,
        ...file,
      },
      changes: null,
      finishedAt: now,
      ...overrides,
    });
  const card = (shown: JobDetail) => {
    const { element } = setup({ job: shown, operations: [] });
    const region = element.querySelector<HTMLElement>('.file-card');
    return {
      page: text(element),
      region: region ? text(region) : '',
      html: region?.innerHTML ?? '',
      links: [
        ...(region?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? []),
      ].map((link) => ({
        href: link.getAttribute('href'),
        label: link.textContent?.trim(),
      })),
      buttons: [...(region?.querySelectorAll('button') ?? [])].map((control) =>
        control.textContent?.trim(),
      ),
    };
  };

  it('offers the user CSV route only with canDownload true and keeps facts on false', () => {
    const allowed = card(userFileJob());
    expect(allowed.links).toEqual([
      {
        href: '/api/users/exports/EXP-001/file',
        label: 'Download CSV',
      },
    ]);
    expect(allowed.html).not.toContain('/api/devices/exports/');
    expect(allowed.region).toContain(
      'CSV file · 11.4 KB · 48 rows · 21 columns',
    );
    expect(allowed.page).toContain('The export file is ready.');

    for (const shown of [
      userFileJob({ canDownload: false }),
      userFileJob({ canDownload: undefined as never }),
    ]) {
      const refused = card(shown);
      expect(refused.links).toEqual([]);
      expect(refused.buttons).toEqual([]);
      expect(refused.html).not.toContain('Download');
      expect(refused.html).not.toContain('/file');
      expect(refused.region).toContain('users-for-editing-EXP-001.csv');
      expect(refused.region).toContain('Ready');
      expect(refused.region).toContain(
        'CSV file · 11.4 KB · 48 rows · 21 columns',
      );
      expect(refused.page).toContain('The export file is ready.');
    }
  });

  it('rejects incomplete user file facts and a Sheet phase', () => {
    expect(card(userFileJob({ sizeBytes: null })).links).toEqual([]);
    expect(card(userFileJob({ sizeBytes: null })).region).toBe('');
    expect(
      card(
        userFileJob(
          {},
          { phase: { name: 'create-sheet', done: 0, total: 48 } },
        ),
      ).region,
    ).toBe('');
    expect(
      card(
        userFileJob({
          format: 'sheet',
          name: 'users-for-editing-EXP-001',
          sizeBytes: null,
          sheetUrl: 'https://docs.google.com/spreadsheets/d/1Abc_def/edit',
        }),
      ).region,
    ).toBe('');
  });

  it('removes the user download while stale or offline and keeps facts and Ready', () => {
    for (const flag of ['stale', 'offline'] as const) {
      const { element } = setup({
        job: userFileJob(),
        operations: [],
        [flag]: true,
      });
      const region = element.querySelector<HTMLElement>('.file-card');
      expect(region).not.toBeNull();
      expect(text(region!)).toContain('users-for-editing-EXP-001.csv');
      expect(text(region!)).toContain('Ready');
      expect(text(region!)).toContain('48 rows');
      expect(
        [...(region?.querySelectorAll('a[href], button') ?? [])].map(
          (control) => control.textContent?.trim(),
        ),
      ).toEqual([]);
      expect(region!.innerHTML).not.toContain('/api/users/exports/');
      expect(region!.innerHTML).not.toContain('Download');
      expect(text(element)).toContain('The export file is ready.');
    }
  });

  it('keeps the device CSV link when a device job is stale', () => {
    const device = job({
      displayId: 'EXP-004',
      action: 'export-devices',
      status: 'completed',
      scope: { kind: 'devices', deviceCount: 6 },
      phase: null,
      exportSummary: { purpose: 'edit' },
      exportFile: {
        name: 'devices-for-editing-EXP-004.csv',
        format: 'csv',
        sizeBytes: 7987,
        rows: 6,
        columns: 10,
        expiresAt: null,
        sheetUrl: null,
        canDownload: true,
      },
      changes: null,
      finishedAt: now,
    });
    const { element } = setup({ job: device, operations: [], stale: true });
    const link = [
      ...element.querySelectorAll<HTMLAnchorElement>('a[href]'),
    ].find((candidate) => candidate.textContent?.trim() === 'Download CSV');
    expect(link?.getAttribute('href')).toBe(
      '/api/devices/exports/EXP-004/file',
    );
  });
});
