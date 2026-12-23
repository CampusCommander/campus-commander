import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { installLiveStreams, liveStreams } from './live-streams';

const customerId = 'C0123456';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};
const alexId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const readerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/**
 * The operation rows of frame 104:209. Six rows fill one page.
 * The attention filter keeps the failed and unknown rows only.
 */
const operations = [
  {
    operationId: 'UPD-006-1',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-1',
    serialNumber: 'C0A1-7F2D',
    orgUnitPath: '/School A',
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
  },
  {
    operationId: 'UPD-006-2',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-2',
    serialNumber: 'C0A1-7F31',
    orgUnitPath: '/School A',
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
  },
  {
    operationId: 'UPD-006-3',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-3',
    serialNumber: 'C0A1-7F44',
    orgUnitPath: '/School A',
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
  },
  {
    operationId: 'UPD-006-4',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-4',
    serialNumber: 'C0A1-7F62',
    orgUnitPath: '/School A',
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
  },
  {
    operationId: 'UPD-006-5',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-5',
    serialNumber: 'C0A1-7F77',
    orgUnitPath: '/School A',
    operation: 'replace',
    baselineValue: 'Science wing',
    requestedValue: 'North lab',
    outcome: 'failed',
    outcomeReason: 'permission-denied',
    googleStatus: 403,
    googleReason: 'Forbidden',
    observedValue: null,
    verifiedBy: null,
    commandId: null,
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    updatedAt: '2026-10-19T10:35:00.000Z',
  },
  {
    operationId: 'UPD-006-6',
    field: 'annotatedLocation',
    deviceId: 'synthetic-device-6',
    serialNumber: 'C0A1-7F84',
    orgUnitPath: '/School A',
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
  },
];

/** The detail card of frame 104:209. */
const reviewJob = {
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
    failed: {
      count: 1,
      operations: [
        {
          operationId: 'UPD-006-5',
          deviceId: 'synthetic-device-5',
          serialNumber: 'C0A1-7F77',
          outcomeReason: 'permission-denied',
          googleStatus: 403,
          googleReason: 'Forbidden',
          updatedAt: '2026-10-19T10:35:00.000Z',
        },
      ],
    },
    unknown: {
      count: 1,
      operations: [
        {
          operationId: 'UPD-006-6',
          deviceId: 'synthetic-device-6',
          serialNumber: 'C0A1-7F84',
          updatedAt: '2026-10-19T10:36:00.000Z',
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
};

/** The running job of frame 228:4524. */
const runningJob = {
  ...reviewJob,
  jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 3,
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  createdAt: '2026-10-19T10:40:00.000Z',
  startedAt: '2026-10-19T10:40:00.000Z',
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
  latestActivity: {
    at: '2026-10-19T10:42:08.000Z',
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
};

/** A refresh job holds no operations (design 2.5). */
const refreshJob = {
  jobId: '2f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'REF-004',
  revision: 2,
  action: 'refresh-inventory',
  status: 'completed',
  entityType: 'device',
  scope: { kind: 'all-devices', deviceCount: null },
  requestedBy: person,
  createdAt: '2026-10-19T10:20:00.000Z',
  startedAt: '2026-10-19T10:21:00.000Z',
  finishedAt: '2026-10-19T10:21:42.000Z',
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
  failure: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  latestActivity: {
    at: '2026-10-19T10:21:42.000Z',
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
};

const runningOperations = operations.map((operation, index) => ({
  ...operation,
  operationId: `UPD-014-${index + 1}`,
  deviceId: `synthetic-device-${index + 1}`,
  outcome: 'succeeded',
  outcomeReason: null,
  googleStatus: 200,
  googleReason: null,
  observedValue: 'North lab',
  verifiedBy: 'write-response',
  updatedAt: '2026-10-19T10:42:08.000Z',
}));

/** The row of one device and field of the PNG 09 job (mockup note 21). */
const fieldRow = (
  device: number,
  serialNumber: string,
  source: string,
  field: 'annotatedLocation' | 'notes' | 'orgUnitPath',
  values: {
    baselineValue: string | null;
    requestedValue: string;
    outcome: 'failed' | 'unknown' | 'succeeded';
    observedValue: string | null;
    updatedAt: string;
  },
) => ({
  operationId: `UPD-007-${device}-${field}`,
  field,
  deviceId: `synthetic-device-${device}`,
  serialNumber,
  orgUnitPath: source,
  operation: field === 'orgUnitPath' ? 'move' : 'replace',
  baselineValue: values.baselineValue,
  requestedValue: values.requestedValue,
  outcome: values.outcome,
  outcomeReason: values.outcome === 'failed' ? 'value-differs' : null,
  googleStatus: values.outcome === 'failed' ? 200 : null,
  googleReason: null,
  observedValue: values.observedValue,
  verifiedBy:
    values.outcome === 'succeeded' || values.outcome === 'failed'
      ? 'read-back'
      : null,
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: values.updatedAt,
});

const lowell = '/Chrome Devices/Lowell Academy/One to One';
const hughes = '/Chrome Devices/Hughes Academy/One to One';
const cart = '/Chrome Devices/Pine Valley Elementary School/Cart Devices';

/**
 * The job of PNG 09: five devices, three changed fields, one failed device, one lost answer.
 * Asset tag leaves the bulk update, so Annotated location takes its place.
 */
const png09Job = {
  jobId: '3f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-007',
  revision: 2,
  action: 'update-device-annotations',
  status: 'needs-review',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 5 },
  requestedBy: person,
  createdAt: '2026-10-21T23:03:00.000Z',
  startedAt: '2026-10-21T23:03:00.000Z',
  finishedAt: '2026-10-21T23:06:12.000Z',
  progress: {
    total: 5,
    succeeded: 3,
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
  previewDisplayId: 'PV-009',
  changes: [
    {
      field: 'annotatedLocation',
      mode: 'replace',
      value: 'Pine Valley cart 7',
    },
    { field: 'notes', mode: 'replace', value: 'Cart 7 loaner pool' },
    { field: 'orgUnitPath', mode: 'move', value: cart },
  ],
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: [lowell, hughes],
  canCancel: false,
  correlationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  latestActivity: {
    at: '2026-10-21T23:06:00.000Z',
    failed: {
      count: 1,
      operations: [
        {
          operationId: 'UPD-007-1',
          deviceId: 'synthetic-device-1',
          serialNumber: '01P0T1V',
          outcomeReason: 'value-differs',
          googleStatus: 200,
          googleReason: null,
          updatedAt: '2026-10-21T23:05:00.000Z',
        },
      ],
    },
    unknown: {
      count: 1,
      operations: [
        {
          operationId: 'UPD-007-2',
          deviceId: 'synthetic-device-2',
          serialNumber: '02QJANY',
          updatedAt: '2026-10-21T23:06:00.000Z',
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
};

/** The first operations page: 01P0T1V failed, 02QJANY lost, six rows of fifteen. */
const png09Operations = [
  fieldRow(1, '01P0T1V', lowell, 'annotatedLocation', {
    baselineValue: 'Pine Valley cart 6',
    requestedValue: 'Pine Valley cart 7',
    outcome: 'failed',
    observedValue: 'Pine Valley cart 7',
    updatedAt: '2026-10-21T23:05:00.000Z',
  }),
  fieldRow(1, '01P0T1V', lowell, 'notes', {
    baselineValue: null,
    requestedValue: 'Cart 7 loaner pool',
    outcome: 'failed',
    observedValue: 'Cart 7 loaner pool',
    updatedAt: '2026-10-21T23:05:00.000Z',
  }),
  fieldRow(1, '01P0T1V', lowell, 'orgUnitPath', {
    baselineValue: lowell,
    requestedValue: cart,
    outcome: 'failed',
    observedValue: lowell,
    updatedAt: '2026-10-21T23:05:00.000Z',
  }),
  fieldRow(2, '02QJANY', lowell, 'annotatedLocation', {
    baselineValue: 'Pine Valley cart 6',
    requestedValue: 'Pine Valley cart 7',
    outcome: 'unknown',
    observedValue: null,
    updatedAt: '2026-10-21T23:06:00.000Z',
  }),
  fieldRow(2, '02QJANY', lowell, 'notes', {
    baselineValue: null,
    requestedValue: 'Cart 7 loaner pool',
    outcome: 'unknown',
    observedValue: null,
    updatedAt: '2026-10-21T23:06:00.000Z',
  }),
  fieldRow(2, '02QJANY', lowell, 'orgUnitPath', {
    baselineValue: lowell,
    requestedValue: cart,
    outcome: 'unknown',
    observedValue: null,
    updatedAt: '2026-10-21T23:06:00.000Z',
  }),
];

async function signIn(page: Page) {
  await installLiveStreams(page);
  const state = {
    reconcileStatus: 202,
    identity: 'district' as 'district' | 'alex' | 'readonly',
    fail: false,
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const grants =
      state.identity === 'alex'
        ? ['devices:read']
        : state.identity === 'readonly'
          ? ['jobs:read', 'devices:read']
          : ['jobs:read', 'devices:read', 'devices:write'];
    if (path === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (path === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id:
              state.identity === 'alex'
                ? alexId
                : state.identity === 'readonly'
                  ? readerId
                  : person.id,
            displayName:
              state.identity === 'alex'
                ? 'Alex Rivera'
                : state.identity === 'readonly'
                  ? 'Review reader'
                  : person.displayName,
            permissionVersion: 1,
            permissions: [],
            grants: grants.map((action) => ({
              action,
              scope: { kind: 'district', customerId },
            })),
            assetCoverage: grants
              .filter((action) =>
                [
                  'devices:read',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(action),
              )
              .map((action) => ({ action, coverage: 'all' as const })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/jobs/UPD-006')
      return state.fail
        ? route.fulfill({ status: 500 })
        : route.fulfill({ json: reviewJob });
    if (path === '/api/jobs/UPD-014')
      return route.fulfill({ json: runningJob });
    if (path === '/api/jobs/REF-004')
      return route.fulfill({ json: refreshJob });
    if (path === '/api/jobs/UPD-006/operations') {
      if (state.fail) return route.fulfill({ status: 500 });
      const attention = url.searchParams.get('attention') === 'true';
      return route.fulfill({
        json: {
          operations: attention
            ? operations.filter(
                (operation) =>
                  operation.outcome === 'failed' ||
                  operation.outcome === 'unknown',
              )
            : operations,
          nextCursor: null,
        },
      });
    }
    if (path === '/api/jobs/UPD-014/operations')
      return route.fulfill({
        json: {
          operations: runningOperations,
          nextCursor: url.searchParams.get('cursor') ? null : '6',
        },
      });
    if (path === '/api/jobs/REF-004/operations')
      return route.fulfill({ json: { operations: [], nextCursor: null } });
    if (path.endsWith('/reconcile'))
      return route.fulfill({
        status: state.reconcileStatus,
        json:
          state.reconcileStatus === 409 ? { reason: 'operation-settled' } : {},
      });
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    return route.fulfill({ json: {} });
  });
  return state;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
});

test('renders the job of frame 104:209 with identity, counters, operations, and activity', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.goto('/jobs/UPD-006');

  await expect(
    page.getByRole('heading', {
      name: 'Update device annotations',
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText('Job UPD-006 · Needs review')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'UPD-006 · 6 devices', exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Requested by District Admin/)).toBeVisible();
  await expect(page.getByText('Duration: 5m 02s')).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Jobs', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('link', { name: 'Back to jobs' }),
  ).toHaveAttribute('href', '/jobs');

  const counter = (label: string) =>
    page.locator('.counter').filter({ hasText: label });
  await expect(counter('Succeeded')).toContainText('4');
  await expect(counter('Failed')).toContainText('1');
  await expect(counter('Unknown')).toContainText('1');
  await expect(counter('Pending')).toContainText('0');
  await expect(counter('Skipped')).toContainText('0');
  await expect(counter('Cancelled')).toContainText('0');

  await expect(
    page.getByRole('columnheader', { name: 'Device', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Operation', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Before', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Requested', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Outcome', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Updated', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.operations-table tbody tr')).toHaveCount(6);
  await expect(
    page.getByRole('link', { name: 'Open device C0A1-7F77' }),
  ).toHaveAttribute('href', '/devices/synthetic-device-5');
  await expect(page.getByText('Rows 1–6 of 6 operations')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Next operations page' }),
  ).toBeDisabled();
  await expect(
    page.locator('.activity p').getByText(/Permission failure on C0A1-7F77/),
  ).toBeVisible();
  await expect(
    page.locator('.activity p').getByText(/C0A1-7F84 requires reconciliation/),
  ).toBeVisible();

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-review.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole('button', { name: 'Choose theme' }).click();
  await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.cdk-overlay-container > *')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-review-dark.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.setViewportSize({ width: 320, height: 800 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-review-320.png'),
    fullPage: true,
  });
});

test('filters to the operations needing attention of frame 231:4707', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.goto('/jobs/UPD-006');
  await expect(page.getByText('Rows 1–6 of 6 operations')).toBeVisible();

  await page.getByRole('button', { name: 'Show 2 needing attention' }).click();
  await expect(
    page.getByRole('button', { name: 'Show all operations' }),
  ).toBeVisible();
  await expect(page.locator('.operations-table tbody tr')).toHaveCount(2);
  await expect(page.getByText('2 matching operations · 6 total')).toBeVisible();
  await expect(
    page.locator('.device-cell', { hasText: 'C0A1-7F77' }),
  ).toBeVisible();
  await expect(
    page.locator('.device-cell', { hasText: 'C0A1-7F84' }),
  ).toBeVisible();
  await expect(
    page.locator('.counter').filter({ hasText: 'Succeeded' }),
  ).toContainText('4');

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-attention.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole('button', { name: 'Show all operations' }).click();
  await expect(page.locator('.operations-table tbody tr')).toHaveCount(6);
  await expect(page.getByText('Rows 1–6 of 6 operations')).toBeVisible();
});

test('renders the running job of frame 228:4524 with its counter line', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.goto('/jobs/UPD-014');

  await expect(
    page.getByRole('heading', { name: 'UPD-014 · 48 devices', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Job UPD-014 · Running')).toBeVisible();
  await expect(page.getByText('Rows 1–6 of 48 operations')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Next operations page' }),
  ).toBeEnabled();
  await expect(page.locator('.activity p')).toHaveText(
    /· 36 updates confirmed\. Twelve operations remain pending\.$/,
  );

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-running.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole('button', { name: 'Next operations page' }).click();
  await expect(
    page.getByRole('button', { name: 'Previous operations page' }),
  ).toBeEnabled();
});

test('shows a refresh job with counters and Latest activity only', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.goto('/jobs/REF-004');

  await expect(
    page.getByRole('heading', { name: 'Refresh inventory', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Job REF-004 · Completed')).toBeVisible();
  await expect(page.getByText('Operation results')).toHaveCount(0);
  await expect(page.locator('.activity p')).toContainText(
    '128 devices read. The refresh completed.',
  );
  await expect(
    page.locator('.counter').filter({ hasText: 'Succeeded' }),
  ).toContainText('128');
  await expect(
    page.locator('.counter').filter({ hasText: 'Pending' }),
  ).toContainText('—');

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-refresh.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('records the row range on the last attention page', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const failedOperation = (index: number) => ({
    ...operations[4],
    operationId: `UPD-006-${index}`,
    deviceId: `synthetic-device-${index}`,
    serialNumber: `C0A1-90${String(index).padStart(2, '0')}`,
  });
  const sevenFailed = Array.from({ length: 7 }, (_, index) =>
    failedOperation(index + 1),
  );
  await page.route('**/api/jobs/UPD-006', (route) =>
    route.fulfill({
      json: {
        ...reviewJob,
        entityType: 'device',
        scope: { kind: 'devices', deviceCount: 12 },
        progress: {
          total: 12,
          succeeded: 5,
          failed: 7,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        latestActivity: {
          at: '2026-10-19T10:36:00.000Z',
          failed: { count: 7, operations: [] },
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
      },
    }),
  );
  await page.route('**/api/jobs/UPD-006/operations*', (route) => {
    const url = new URL(route.request().url());
    const attention = url.searchParams.get('attention') === 'true';
    const cursor = url.searchParams.get('cursor');
    if (!attention)
      return route.fulfill({
        json: { operations, nextCursor: '6' },
      });
    return route.fulfill({
      json: cursor
        ? { operations: sevenFailed.slice(6), nextCursor: null }
        : { operations: sevenFailed.slice(0, 6), nextCursor: '6' },
    });
  });
  await page.goto('/jobs/UPD-006');
  await expect(page.getByText('Rows 1–6 of 12 operations')).toBeVisible();

  await page.getByRole('button', { name: 'Show 7 needing attention' }).click();
  await expect(
    page.getByText('Rows 1–6 matching operations · 12 total'),
  ).toBeVisible();
  await expect(page.locator('.operations-table tbody tr')).toHaveCount(6);

  await page.getByRole('button', { name: 'Next operations page' }).click();
  await expect(page.locator('.operations-table tbody tr')).toHaveCount(1);
  await expect(
    page.getByText('Rows 7–7 matching operation · 12 total'),
  ).toBeVisible();
  await expect(
    page.getByText(/^7 matching operations · 12 total$/),
  ).toHaveCount(0);

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-attention-last-page.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('shows refresh activity with failed device counts', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.route('**/api/jobs/REF-004', (route) =>
    route.fulfill({
      json: {
        ...refreshJob,
        status: 'completed-with-errors',
        entityType: 'device',
        scope: { kind: 'devices', deviceCount: 12 },
        progress: {
          total: 12,
          succeeded: 6,
          failed: 6,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
        latestActivity: {
          at: '2026-10-19T10:21:42.000Z',
          failed: { count: 6, operations: [] },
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
      },
    }),
  );
  await page.goto('/jobs/REF-004');

  await expect(page.locator('.activity p')).toContainText(
    '6 devices read. 6 devices could not be read. The refresh completed with errors.',
  );
  await expect(page.getByText('Operation results')).toHaveCount(0);

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-refresh-errors.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('keeps long operation values inside the table', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const longSerial = 'C0A1-7F2D-EXTREMELY-LONG-SERIAL-000000000001';
  const longValue =
    'The north laboratory of the science wing, second floor, room 214';
  await page.route('**/api/jobs/UPD-006/operations*', (route) =>
    route.fulfill({
      json: {
        operations: [
          {
            ...operations[0],
            serialNumber: longSerial,
            baselineValue: longValue,
            requestedValue: `${longValue} (annotated)`,
            outcome: 'unknown',
            googleStatus: null,
            verifiedBy: null,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.goto('/jobs/UPD-006');
  await expect(page.getByText(longSerial)).toBeVisible();
  await expect(page.getByText(`${longValue} (annotated)`)).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-long-content.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.setViewportSize({ width: 320, height: 800 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-long-content-320.png'),
    fullPage: true,
  });
});

/** The time text that the page renders for a timestamp, in the browser's timezone. */
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });

test('renders one row per device and field for the job of PNG 09', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.route('**/api/jobs/UPD-007', (route) =>
    route.fulfill({ json: png09Job }),
  );
  await page.route('**/api/jobs/UPD-007/operations*', (route) =>
    route.fulfill({
      json: { operations: png09Operations, nextCursor: '2:4' },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/jobs/UPD-007');

  await expect(
    page.getByRole('heading', {
      name: 'Update device annotations',
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText('Job UPD-007 · Needs review')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'UPD-007 · 5 devices', exact: true }),
  ).toBeVisible();
  const counter = (label: string) =>
    page.locator('.counter').filter({ hasText: label });
  await expect(counter('Succeeded')).toContainText('3');
  await expect(counter('Failed')).toContainText('1');
  await expect(counter('Unknown')).toContainText('1');

  const rows = page.locator('.operations-table tbody tr');
  await expect(rows).toHaveCount(6);
  const cell = (row: number, column: number) =>
    rows.nth(row).locator('td').nth(column);
  // One row per device and field, with the before and requested value of that field.
  await expect(cell(0, 0)).toContainText('01P0T1V');
  await expect(cell(0, 1)).toHaveText('Annotated location');
  await expect(cell(0, 2)).toHaveText('Pine Valley cart 6');
  await expect(cell(0, 3)).toHaveText('Pine Valley cart 7');
  await expect(cell(1, 0)).toContainText('01P0T1V');
  await expect(cell(1, 1)).toHaveText('Notes');
  await expect(cell(1, 2)).toHaveText('Not set');
  await expect(cell(1, 3)).toHaveText('Cart 7 loaner pool');
  await expect(cell(2, 1)).toHaveText('Organization unit');
  await expect(cell(2, 2)).toHaveText(lowell);
  await expect(cell(2, 3)).toContainText(cart);
  // The failed move still holds the baseline path, so the row names what Google returned.
  await expect(cell(2, 3)).toContainText(`Observed: ${lowell}`);
  // A row whose read-back matched its request adds no observed line.
  await expect(rows.nth(0).locator('.observed-value')).toHaveCount(0);
  await expect(rows.nth(2).locator('.observed-value')).toHaveCount(1);

  // Every field row of 01P0T1V carries the outcome of the device's one PATCH.
  for (const index of [0, 1, 2]) {
    await expect(cell(index, 4)).toContainText('Failed');
    await expect(cell(index, 4)).toContainText(
      '01P0T1V does not hold the requested value.',
    );
    await expect(
      rows.nth(index).getByRole('button', { name: 'Inspect failure' }),
    ).toBeVisible();
  }
  // A lost answer marks each field of 02QJANY Unknown and offers Reconcile on each row.
  for (const index of [3, 4, 5]) {
    await expect(cell(index, 4)).toContainText('Unknown');
    await expect(
      rows.nth(index).getByRole('button', { name: 'Reconcile' }),
    ).toBeVisible();
  }
  await expect(page.getByText('Rows 1–6', { exact: true })).toBeVisible();
  // Latest activity names each device once.
  await expect(page.locator('.activity p')).toHaveText(
    `${clock('2026-10-21T23:06:00.000Z')} · 01P0T1V does not hold the requested value. 02QJANY requires reconciliation before any retry.`,
  );

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-png09-1440x900.png'),
  });
  await page.screenshot({
    path: testInfo.outputPath('job-detail-png09-full.png'),
    fullPage: true,
  });
  // The page puts the operations region below a 1440x900 fold, so capture it on its own.
  await page
    .getByRole('heading', { name: 'Operation results' })
    .evaluate((element) => element.scrollIntoView({ block: 'start' }));
  // The bounded table (max-height 480, UI-03) holds six rows only partly, so show its last row.
  await page.locator('.table-scroll').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.screenshot({
    path: testInfo.outputPath('job-detail-png09-table-1440x900.png'),
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('shows Reconcile on no field row without devices:write', async ({
  page,
}, testInfo) => {
  const state = await signIn(page);
  state.identity = 'readonly';
  await page.route('**/api/jobs/UPD-007', (route) =>
    route.fulfill({ json: png09Job }),
  );
  await page.route('**/api/jobs/UPD-007/operations*', (route) =>
    route.fulfill({
      json: { operations: png09Operations, nextCursor: null },
    }),
  );
  await page.goto('/jobs/UPD-007');

  await expect(page.getByText('Rows 1–6', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconcile' })).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Inspect failure' }),
  ).toHaveCount(3);
  await expect(page.locator('.activity p')).toContainText(
    '02QJANY requires reconciliation before any retry.',
  );

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-read-only-unknown.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('inspects a failure and reconciles an unknown operation', async ({
  page,
}, testInfo) => {
  const state = await signIn(page);
  await page.goto('/jobs/UPD-006');

  await page.getByRole('button', { name: 'Inspect failure' }).click();
  await expect(
    page.getByRole('heading', { name: 'Failure details · C0A1-7F77' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused();
  const panel = page.locator('.failure-panel');
  await expect(panel).toContainText('permission-denied');
  await expect(panel).toContainText('403');
  await expect(panel).toContainText('Forbidden');
  await expect(
    panel.locator('dt').filter({ hasText: 'Updated' }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-inspect-failure.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.failure-panel')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Inspect failure' }),
  ).toBeFocused();

  await page.getByRole('button', { name: 'Reconcile' }).click();
  await expect(page.getByText('Reconciling')).toBeVisible();
  await expect(
    page.getByText('Reconcile started for C0A1-7F84.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconcile' })).toHaveCount(0);

  state.reconcileStatus = 409;
  await page.locator('#job-refresh').click();
  await expect(page.getByRole('button', { name: 'Reconcile' })).toBeVisible();
  await page.getByRole('button', { name: 'Reconcile' }).click();
  await expect(
    page.getByText('The operation settled. Reading the job again.'),
  ).toBeVisible();
  await expect(page.getByText('Reconciling')).toHaveCount(0);
});

test('releases the reconciling mark when a 401 interrupts the session', async ({
  page,
}, testInfo) => {
  const state = await signIn(page);
  await page.goto('/jobs/UPD-006');
  await expect(page.getByRole('button', { name: 'Reconcile' })).toBeVisible();

  // AuthStore clears the session before the store sees the 401 answer.
  state.reconcileStatus = 401;
  await page.getByRole('button', { name: 'Reconcile' }).click();
  await expect(
    page.getByRole('button', { name: 'Recheck access' }),
  ).toBeVisible();
  await expect(page.getByText('Reconciling')).toHaveCount(0);

  // The same person recovers with the same grants.
  state.reconcileStatus = 202;
  await page.getByRole('button', { name: 'Recheck access' }).click();
  await expect(page.getByText('Requested by District Admin')).toBeVisible();

  // A successful reread keeps the operation unknown and offers Reconcile again.
  await page.locator('#job-refresh').click();
  await expect(page.getByRole('button', { name: 'Reconcile' })).toBeVisible();
  await expect(page.getByText('Reconciling')).toHaveCount(0);
  await expect(page.getByText('Reconcile started for C0A1-7F84.')).toHaveCount(
    0,
  );

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-after-interruption.png'),
    fullPage: true,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('refreshes the stale job from the page control while the banner shows', async ({
  page,
}, testInfo) => {
  let detailReads = 0;
  let failDetail = false;
  await signIn(page);
  // One failed detail read leaves the held job on screen and shows the stale banner.
  await page.route('**/api/jobs/UPD-006', (route) => {
    detailReads++;
    return failDetail ? route.fulfill({ status: 500 }) : route.fallback();
  });
  await page.goto('/jobs/UPD-006');
  await expect(page.getByText('Requested by District Admin')).toBeVisible();

  // A job-changed event invalidates the held job. Its read fails, so the job stays stale.
  await liveStreams(page).waitForOpen('/api/events');
  failDetail = true;
  await liveStreams(page).send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    displayId: 'UPD-006',
    revision: 5,
    requestedBy: person.id,
  });
  await expect(
    page.getByRole('heading', { name: 'Job state is stale' }),
  ).toBeVisible();
  // The stale banner and the page toolbar hold a Refresh button each.
  await expect(page.getByRole('button', { name: 'Refresh' })).toHaveCount(2);
  await expect(page.locator('#job-refresh')).toBeVisible();

  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath('job-detail-stale-refresh.png'),
  });

  // The page control reads one detail again and clears the banner.
  const readsBefore = detailReads;
  failDetail = false;
  await page.locator('#job-refresh').click();
  await expect(
    page.getByRole('heading', { name: 'Job state is stale' }),
  ).toHaveCount(0);
  await expect.poll(() => detailReads).toBe(readsBefore + 1);
});

test('clears the previous person job after another person signs in', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/jobs/UPD-006');
  await expect(page.getByText('Requested by District Admin')).toBeVisible();
  await expect(page.getByText('C0A1-7F2D')).toBeVisible();
  // The regression only exists while the document keeps the root store.
  await page.evaluate(() => {
    (
      globalThis as unknown as { jobDetailDocument?: string }
    ).jobDetailDocument = 'kept';
  });

  state.identity = 'alex';
  state.fail = true;
  await page.getByRole('button', { name: 'Open user menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(
    page.getByRole('heading', { name: 'Sign in', exact: true }),
  ).toBeVisible();

  await page.goBack();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { jobDetailDocument?: string }).jobDetailDocument,
    ),
  ).toBe('kept');
  await expect(
    page.getByRole('button', { name: 'Open user menu' }),
  ).toContainText('Alex Rivera');
  await expect(
    page.getByRole('heading', { name: 'Job details are unavailable' }),
  ).toBeVisible();
  // The previous person's requester, counters, and rows are gone.
  await expect(page.getByText('Requested by District Admin')).toHaveCount(0);
  await expect(page.getByText('C0A1-7F2D')).toHaveCount(0);
  await expect(page.getByText('Operation results')).toHaveCount(0);
});
