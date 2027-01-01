import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import {
  jobDetailSchema,
  jobSummarySchema,
  userPageSchema,
  userRowSchema,
  userSelectionSpecSchema,
  type JobDetail,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { settleMenu } from './menu-settling';

test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const at = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();
const PERSON = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Lee Tran',
};
const TAB = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const IMP_JOB = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const CHG_JOB = '22222222-2222-4222-8222-222222222222';
const plan = (state: 'open' | 'executed') => ({
  planId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  state,
  expiresAt: at(60),
  changedBy: null,
  changedAt: null,
});

const users = [
  userRowSchema.parse({
    userId: '110000000000000000001',
    primaryEmail: 'aaliyah.brooks@example.org',
    orgUnitPath: '/Students/High School',
    givenName: 'Aaliyah',
    familyName: 'Brooks',
    fullName: 'Aaliyah Brooks',
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: at(-900),
    creationTime: at(-500_000),
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {},
    lastEntitySync: at(-30),
    stale: false,
    recordVersion: 1,
  }),
];

const importDetail = (): JobDetail =>
  jobDetailSchema.parse({
    jobId: IMP_JOB,
    displayId: 'IMP-001',
    revision: 4,
    action: 'validate-user-import',
    status: 'completed',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 1 },
    requestedBy: PERSON,
    createdAt: at(-4),
    startedAt: at(-3),
    finishedAt: at(-2),
    progress: {
      total: 1,
      succeeded: 1,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
    failure: null,
    confirmedBy: null,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: [],
    canCancel: false,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: at(-2),
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: null,
    exportSummary: null,
    importSummary: {
      mode: 'sync-changes',
      planState: 'open',
      proposed: 1,
      rejected: 0,
      refusal: null,
    },
    exportFile: null,
    importSource: {
      name: 'users.csv',
      sourceType: 'csv',
      sizeBytes: 134,
      rowsRead: 1,
      candidateRows: 1,
      tabTitle: null,
      refusalText: null,
    },
    plan: plan('open'),
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });

const reportBody = (view: string) => ({
  jobId: IMP_JOB,
  displayId: 'IMP-001',
  view,
  page: 0,
  pageCount: 1,
  total: view === 'proposed' ? 1 : 0,
  rows:
    view === 'proposed'
      ? [
          {
            row: 2,
            userId: '110000000000000000001',
            userName: 'Aaliyah Brooks',
            primaryEmail: 'aaliyah.brooks@example.org',
            googleRole: null,
            changes: [
              { type: 'status', currentValue: 'active', newValue: 'suspended' },
            ],
            reasons: [],
            warnings: [],
            notRun: null,
          },
        ]
      : [],
  counts: {
    rows: 1,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 1,
    rejected: 0,
  },
  refresh: { staleUsersRead: 0, oldestObservedAt: null },
  summary: {
    changes: 1,
    attributeChanges: 0,
    attributeUsers: 0,
    moves: 0,
    reactivations: 0,
    suspensions: 1,
    googleAdministrators: 0,
    suspendedAdministrators: 0,
    suspendedNames: ['Aaliyah Brooks'],
  },
  plan: plan('open'),
});

const totals = () => ({
  all: 1,
  succeeded: 1,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
});

class ImportCampus {
  grants = [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'users:export',
    'connection:read',
  ];
  paths: string[] = [];
  uploadPosts: { query: URLSearchParams; body: string | null }[] = [];
  reportReads = 0;
  executePosts = 0;
  resultsReads = 0;
  executed = false;

  session = () => ({
    identity: {
      ...PERSON,
      permissionVersion: 1,
      permissions: [],
      grants: this.grants.map((action) => ({
        action,
        scope: { kind: 'platform' },
      })),
      assetCoverage: this.grants
        .filter((action) => action.startsWith('users:'))
        .map((action) => ({
          action,
          coverage: 'all',
        })),
      preferences: { theme: 'light', navigationCollapsed: false },
    },
    csrfToken: 'a'.repeat(64),
    expiresAt: at(60),
  });

  selection = () =>
    userSelectionSpecSchema.parse({
      terms: [],
      added: 0,
      excluded: 0,
      selectedCount: 0,
      expiredAt: null,
    });

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    this.paths.push(path);
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, json: body });
    if (path === '/api/application')
      return json({
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'client-review',
      });
    if (path === '/api/auth/session') return json(this.session());
    if (path === '/api/users/sync')
      return json({
        sync: {
          customerId: 'C0123456',
          generation: 1,
          status: 'ready',
          observedAt: at(-30),
          userCount: users.length,
          failure: null,
          startedAt: null,
          checkedAt: null,
          stale: false,
        },
      });
    if (path === '/api/users/attribute-categories')
      return json({
        categories: [],
        limits: {
          categories: 0,
          categoryLimit: 100,
          attributes: 0,
          attributeLimit: 100,
        },
        observedAt: at(-30),
      });
    if (path === '/api/users/org-units') return json({ orgUnits: [] });
    if (path === '/api/users/query')
      return json({
        page: userPageSchema.parse({
          rows: users,
          matching: users.length,
          total: users.length,
          observedAt: at(-30),
          refreshJobId: null,
        }),
      });
    if (path === '/api/users/freshness')
      return json({ freshness: { stale: 0, refreshing: false } });
    if (path === '/api/users/selection')
      return json({ selection: this.selection() });
    if (path === '/api/customer') return json({ customer: null });
    if (path === '/api/google-connection')
      return json({
        connection: {
          customerId: 'C0123456',
          generation: 1,
          clientId: '123456789',
          subject: 'admin@example.org',
          observedAt: at(-5),
          confirmedAt: at(-5),
          observation: {
            customerId: 'C0123456',
            primaryDomain: 'example.org',
            domains: [
              {
                name: 'example.org',
                primary: true,
                verified: true,
                aliases: [],
              },
            ],
          },
        },
      });
    if (path === '/api/google-connection/health') return json({ health: null });
    if (path === '/api/jobs/activity')
      return json({
        running: { count: 0, jobs: [] },
        waiting: { count: 0, jobs: [] },
        recent: { count: 0, jobs: [], nextExpiryAt: null },
        attention: false,
        seenAt: at(0),
        observedAt: at(0),
      });
    if (path === '/api/users/imports' && request.method() === 'POST') {
      this.uploadPosts.push({
        query: url.searchParams,
        body: request.postData(),
      });
      return json(
        {
          jobId: IMP_JOB,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 134,
        },
        201,
      );
    }
    if (path === '/api/jobs/IMP-001') {
      if (!this.executed) return json(importDetail());
      return json({
        ...importDetail(),
        status: 'completed',
        plan: plan('executed'),
        planJobs: [
          jobSummarySchema.parse({
            jobId: CHG_JOB,
            displayId: 'CHG-001',
            revision: 1,
            action: 'apply-user-import',
            status: 'completed',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 1 },
            requestedBy: PERSON,
            createdAt: at(-1),
            startedAt: at(-1),
            finishedAt: at(0),
            progress: {
              total: 1,
              succeeded: 1,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
            },
            phase: null,
            exportSummary: null,
            importSummary: null,
            failure: null,
            cancelRequest: null,
          }),
        ],
        executionCounts: {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 0,
        },
      });
    }
    if (path.startsWith('/api/users/imports/IMP-001/report')) {
      this.reportReads += 1;
      return json(reportBody(url.searchParams.get('view') ?? 'proposed'));
    }
    if (path === '/api/users/imports/IMP-001/execute') {
      this.executePosts += 1;
      this.executed = true;
      return json({
        plan: plan('executed'),
        receipt: {
          jobId: CHG_JOB,
          displayId: 'CHG-001',
          action: 'apply-user-import',
          status: 'accepted',
          userCount: 1,
        },
        notRunCount: 0,
      });
    }
    if (path.startsWith('/api/jobs/CHG-001/user-import-rows')) {
      this.resultsReads += 1;
      const view = url.searchParams.get('view') === 'failed' ? 'failed' : 'all';
      return json({
        view,
        page: 0,
        pageCount: 1,
        total: 1,
        rows: [
          {
            row: 2,
            userId: '110000000000000000001',
            userName: 'Aaliyah Brooks',
            primaryEmail: 'aaliyah.brooks@example.org',
            outcome: 'succeeded',
            failureText: null,
            changes: [
              { type: 'status', currentValue: 'active', newValue: 'suspended' },
            ],
          },
        ],
        totals: { users: totals(), changes: totals() },
      });
    }
    if (path.startsWith('/api/jobs/CHG-001'))
      return json({
        ...importDetail(),
        displayId: 'CHG-001',
        action: 'apply-user-import',
      });
    return json({}, 404);
  }
}

const dialog = (page: Page) => page.getByRole('dialog');
const button = (scope: Locator, name: string | RegExp) =>
  scope.locator('.export-actions').getByRole('button', { name });

async function openImport(page: Page, campus = new ImportCampus()) {
  await page.clock.setFixedTime(
    new Date(Date.parse('2026-11-01T14:42:00.000Z')),
  );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  const bulk = page.getByRole('button', { name: 'Bulk Actions', exact: true });
  await expect(bulk).toBeEnabled();
  await bulk.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  expect(campus.paths).toContain('/api/google-connection');
  const names = (
    await menu
      .getByRole('menuitem')
      .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
  ).filter(
    (name) => name === 'Export' || name === 'Reports' || name === 'Import',
  );
  expect(names).toEqual(['Export', 'Reports', 'Import']);
  await menu.getByRole('menuitem', { name: 'Import', exact: true }).click();
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('heading', { name: 'Import users', level: 2 }),
  ).toBeVisible();
  return { campus, panel };
}

const csv =
  'User ID,Name,Primary email,Current status,New status,Organization unit,Checksum\r\n' +
  '110000000000000000001,Aaliyah Brooks,aaliyah.brooks@example.org,ACTIVE,SUSPENDED,,x\r\n';
const csvFile = {
  name: 'users.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(csv, 'utf8'),
};

async function chooseAndValidate(panel: Locator, campus: ImportCampus) {
  await panel.locator('input[type="file"]').setInputFiles(csvFile);
  await expect(panel).toContainText('Header check passed.');
  await button(panel, 'Start validation').click();
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  expect(campus.uploadPosts).toHaveLength(1);
  expect(campus.uploadPosts[0]?.query.get('mode')).toBe('sync-changes');
  expect(campus.uploadPosts[0]?.query.get('name')).toBe('users.csv');
  expect([...campus.uploadPosts[0]!.query.keys()].sort()).toEqual([
    'mode',
    'name',
  ]);
  expect(campus.uploadPosts[0]?.body).toContain('Aaliyah Brooks');
  await expect(panel).toContainText('Suspend');
}

test('the review click sends no Execute when it opens the confirm step, then typed SUSPEND runs the plan', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await chooseAndValidate(panel, campus);

  const reviewExecute = button(panel, /^Execute 1 change/);
  await expect(reviewExecute).toBeEnabled();
  await reviewExecute.dblclick();
  const confirm = panel.locator('.step.confirm');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Execute 1 change on 1 user?');
  await expect(panel.locator('.one-way')).toContainText('Suspend 1 user');
  expect(campus.executePosts).toBe(0);

  const phrase = panel.getByLabel('Type SUSPEND to confirm');
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeDisabled();
  await phrase.fill('suspend');
  await expect(confirmButton).toBeDisabled();
  await phrase.fill(' SUSPEND ');
  await expect(confirmButton).toBeEnabled();
  await expect(confirmButton).toHaveClass(/destructive/);
  await confirmButton.click();
  await expect(panel.getByRole('tab', { name: /^All changes/ })).toBeVisible();
  expect(campus.executePosts).toBe(1);
  await expect.poll(() => campus.resultsReads).toBeGreaterThan(0);

  const closed = campus.paths.filter((path) =>
    /\/api\/(google\/drive|users\/imports\/schedule)|device|operations/.test(
      path,
    ),
  );
  expect(closed).toEqual([]);
});

test('a keyboard-only pass reaches the report and opens confirm on Enter', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await expect(panel.getByRole('dialog')).toHaveCount(0);
  await panel.locator('input[type="file"]').focus();
  await panel.locator('input[type="file"]').setInputFiles(csvFile);
  await expect(panel).toContainText('Header check passed.');
  const start = button(panel, 'Start validation');
  await start.focus();
  await page.keyboard.press('Enter');
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  const execute = button(panel, /^Execute 1 change/);
  await execute.focus();
  await page.keyboard.down('Enter');
  await page.waitForTimeout(250);
  await page.keyboard.up('Enter');
  const confirm = panel.locator('.step.confirm');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('heading')).toBeFocused();
  expect(campus.executePosts).toBe(0);
  await panel.getByLabel('Type SUSPEND to confirm').focus();
  await page.keyboard.type('SUSPEND');
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeEnabled();
  await confirmButton.focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('tab', { name: /^All changes/ })).toBeVisible();
  expect(campus.executePosts).toBe(1);
});
