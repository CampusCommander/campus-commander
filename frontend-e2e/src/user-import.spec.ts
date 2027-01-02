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
import { installLiveStreams, liveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { textContrast } from './ui-contrast';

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
const plan = (state: 'open' | 'executed' | 'expired' | 'cancelled') => ({
  planId: '11111111-1111-4111-8111-111111111111',
  revision: state === 'open' ? 1 : 2,
  state,
  expiresAt: at(state === 'open' ? 60 : -5),
  changedBy: state === 'open' ? null : PERSON,
  changedAt: state === 'open' ? null : at(-1),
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

/** The strict Jobs summary of a user import detail, without detail-only fields. */
const importSummaryOf = (d: JobDetail) => ({
  jobId: d.jobId,
  displayId: d.displayId,
  revision: d.revision,
  action: d.action,
  status: d.status,
  entityType: d.entityType,
  scope: d.scope,
  requestedBy: d.requestedBy,
  createdAt: d.createdAt,
  startedAt: d.startedAt,
  finishedAt: d.finishedAt,
  progress: d.progress,
  phase: d.phase,
  exportSummary: d.exportSummary,
  importSummary: d.importSummary,
  failure: d.failure,
  cancelRequest: d.cancelRequest,
});

const reportBody = (
  view: string,
  planState: 'open' | 'expired' | 'cancelled' = 'open',
  moveOnly = false,
  long = false,
  page = 0,
) => {
  const longRows = (pageIndex: number) =>
    Array.from({ length: pageIndex === 0 ? 10 : 4 }, (_, offset) => {
      const index = pageIndex * 10 + offset;
      return {
        row: index + 2,
        userId: `1100000000000000000${String(index + 1).padStart(2, '0')}`,
        userName: `Example User ${index + 1}`,
        primaryEmail: `example.user${index + 1}@example.org`,
        googleRole: index < 2 ? 'super' : null,
        changes: [
          {
            type: 'status',
            currentValue: 'active',
            newValue: 'suspended',
          },
        ],
        reasons: [],
        warnings: [],
        notRun: null,
      };
    });
  const rows =
    view === 'proposed'
      ? long
        ? longRows(page)
        : [
            {
              row: 2,
              userId: '110000000000000000001',
              userName: 'Aaliyah Brooks',
              primaryEmail: 'aaliyah.brooks@example.org',
              googleRole: null,
              changes: [
                moveOnly
                  ? {
                      type: 'org-unit',
                      currentValue: '/Students/High School',
                      newValue: '/Staff/District Office',
                    }
                  : {
                      type: 'status',
                      currentValue: 'active',
                      newValue: 'suspended',
                    },
              ],
              reasons: [],
              warnings: [],
              notRun: null,
            },
          ]
      : [];
  const proposed = long ? 14 : 1;
  const suspendedNames = moveOnly
    ? []
    : long
      ? Array.from({ length: 5 }, (_, index) => `Example User ${index + 1}`)
      : ['Aaliyah Brooks'];
  return {
    jobId: IMP_JOB,
    displayId: 'IMP-001',
    view,
    page: long ? page : 0,
    pageCount: long ? 2 : 1,
    total: view === 'proposed' ? (long ? 14 : rows.length) : 0,
    rows,
    counts: {
      rows: long ? 60 : 1,
      unchanged: long ? 46 : 0,
      noChangeNeeded: 0,
      proposed,
      rejected: 0,
    },
    refresh: long
      ? { staleUsersRead: 4, oldestObservedAt: at(-30) }
      : { staleUsersRead: 0, oldestObservedAt: null },
    summary: {
      changes: proposed,
      attributeChanges: 0,
      attributeUsers: 0,
      moves: moveOnly ? 1 : 0,
      reactivations: 0,
      suspensions: moveOnly ? 0 : proposed,
      googleAdministrators: long ? 2 : 0,
      suspendedAdministrators: long ? 1 : 0,
      suspendedNames,
    },
    plan: plan(planState),
  };
};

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
  grants = ['users:read', 'users:write', 'users:bulk-actions', 'users:export'];
  paths: string[] = [];
  uploadPosts: { query: URLSearchParams; body: string | null }[] = [];
  reportReads = 0;
  pageOneReads = 0;
  jobDetailReads = 0;
  executePosts = 0;
  cancelPosts = 0;
  revalidatePosts = 0;
  stopPosts = 0;
  resultsReads = 0;
  revision = 4;
  person = PERSON;
  theme: 'light' | 'dark' | 'system' = 'light';
  activityRecent: ReturnType<typeof importSummaryOf>[] = [];
  executed = false;
  running = false;
  stopped = false;
  expired = false;
  cancelled = false;
  moveOnly = false;
  longReport = false;
  uploadRefusal = false;
  executeRefusal = false;
  cancelRefusal = false;
  cancelAccessReload = false;
  revalidateRefusal = false;
  holdUpload: Promise<void> | null = null;
  holdDetail: Promise<void> | null = null;
  holdPage: Promise<void> | null = null;
  holdCancel: Promise<void> | null = null;
  holdRevalidate: Promise<void> | null = null;
  holdExecute: Promise<void> | null = null;
  executeStarted: (() => void) | null = null;
  detailStarted: (() => void) | null = null;
  pageStarted: (() => void) | null = null;

  session = () => ({
    identity: {
      ...this.person,
      permissionVersion: 1,
      permissions: [],
      grants: this.grants.map((action) => ({
        action,
        scope: { kind: 'platform' },
      })),
      assetCoverage: this.grants
        .filter(
          (action) => action.startsWith('users:') || action === 'jobs:read',
        )
        .map((action) => ({
          action,
          coverage: 'all',
        })),
      preferences: { theme: this.theme, navigationCollapsed: false },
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
    // No user right includes the Google connection, so the server refuses this read.
    if (path === '/api/google-connection')
      return json({ reason: 'forbidden' }, 403);
    if (path === '/api/google-connection/health') return json({ health: null });
    if (path === '/api/jobs/activity')
      return json({
        running: { count: 0, jobs: [] },
        waiting: { count: 0, jobs: [] },
        recent: {
          count: this.activityRecent.length,
          jobs: this.activityRecent,
          nextExpiryAt: null,
        },
        attention: false,
        seenAt: at(0),
        observedAt: at(0),
      });
    if (path === '/api/users/imports' && request.method() === 'POST') {
      this.uploadPosts.push({
        query: url.searchParams,
        body: request.postData(),
      });
      if (this.holdUpload) await this.holdUpload;
      if (this.uploadRefusal)
        return json({ reason: 'connection-required' }, 409);
      return json(
        {
          jobId: IMP_JOB,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: url.searchParams.get('mode') ?? 'sync-changes',
          name: url.searchParams.get('name') ?? 'users.csv',
          sizeBytes: 134,
        },
        201,
      );
    }
    if (path === '/api/jobs/IMP-001/cancel' && request.method() === 'POST') {
      this.stopPosts += 1;
      this.stopped = true;
      return json({});
    }
    if (path === '/api/users/imports/IMP-001/cancel') {
      this.cancelPosts += 1;
      if (this.holdCancel) await this.holdCancel;
      if (this.cancelAccessReload)
        return json({ reason: 'access-reloaded' }, 409);
      if (this.cancelRefusal) return json({}, 500);
      this.cancelled = true;
      return json({ plan: plan('cancelled') });
    }
    if (path === '/api/jobs/IMP-001') {
      this.jobDetailReads += 1;
      this.detailStarted?.();
      if (this.holdDetail) await this.holdDetail;
      const detail = () => ({ ...importDetail(), revision: this.revision });
      if (this.cancelled)
        return json({
          ...detail(),
          plan: plan('cancelled'),
          importSummary: {
            ...importDetail().importSummary!,
            planState: 'cancelled',
          },
        });
      if (this.expired)
        return json({
          ...detail(),
          plan: plan('expired'),
          importSummary: {
            ...importDetail().importSummary!,
            planState: 'expired',
          },
        });
      if (this.running)
        return json({
          ...detail(),
          status: this.stopped ? 'cancelled' : 'running',
          finishedAt: this.stopped ? at(0) : null,
          plan: null,
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: null,
          },
          importSource: {
            ...importDetail().importSource!,
            rowsRead: 10,
            candidateRows: 10,
          },
          progress: {
            total: 10,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: this.stopped ? 10 : 0,
            pending: this.stopped ? 0 : 10,
          },
        });
      if (!this.executed) return json(detail());
      return json({
        ...detail(),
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
      const page = Number(url.searchParams.get('page') ?? '0');
      if (page === 1) {
        this.pageOneReads += 1;
        this.pageStarted?.();
        if (this.holdPage) await this.holdPage;
      }
      return json(
        reportBody(
          url.searchParams.get('view') ?? 'proposed',
          this.cancelled ? 'cancelled' : this.expired ? 'expired' : 'open',
          this.moveOnly,
          this.longReport,
          page,
        ),
      );
    }
    if (path === '/api/users/imports/IMP-001/revalidate') {
      this.revalidatePosts += 1;
      if (this.holdRevalidate) await this.holdRevalidate;
      if (this.revalidateRefusal)
        return json({ reason: 'source-expired' }, 410);
      this.expired = false;
      this.running = true;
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
    if (path === '/api/users/imports/IMP-001/execute') {
      this.executePosts += 1;
      this.executeStarted?.();
      if (this.holdExecute) await this.holdExecute;
      if (this.executeRefusal)
        return json({ reason: 'plan-expired', plan: plan('expired') }, 410);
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
      if (view === 'failed')
        return json({
          view,
          page: 0,
          pageCount: 1,
          total: 0,
          rows: [],
          // The global totals of the job match the All changes answer; an empty Failed page
          // is not a job with zero users and zero changes (finding 3333).
          totals: { users: totals(), changes: totals() },
        });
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

async function openImport(
  page: Page,
  campus = new ImportCampus(),
  keyboard = false,
  scheme: 'light' | 'dark' = 'light',
  motion: 'reduce' | 'no-preference' = 'reduce',
) {
  await page.clock.setFixedTime(
    new Date(Date.parse('2026-11-01T14:42:00.000Z')),
  );
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: motion });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  const bulk = page.getByRole('button', { name: 'Bulk Actions', exact: true });
  await expect(bulk).toBeEnabled();
  if (!keyboard) {
    await bulk.click();
  } else {
    await tabTo(page, bulk, 140);
    await page.keyboard.press('Enter');
  }
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  const names = (
    await menu
      .getByRole('menuitem')
      .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
  ).filter(
    (name) => name === 'Export' || name === 'Reports' || name === 'Import',
  );
  expect(names).toEqual(['Export', 'Reports', 'Import']);
  if (!keyboard) {
    await menu.getByRole('menuitem', { name: 'Import', exact: true }).click();
  } else {
    let onImport = false;
    for (let step = 0; step < 12; step += 1) {
      const active = await page.evaluate(() =>
        document.activeElement?.textContent?.trim(),
      );
      if (active === 'Import') {
        onImport = true;
        break;
      }
      await page.keyboard.press('ArrowDown');
    }
    if (!onImport) {
      await page.keyboard.press('Home');
      for (let step = 0; step < 12; step += 1) {
        const active = await page.evaluate(() =>
          document.activeElement?.textContent?.trim(),
        );
        if (active === 'Import') {
          onImport = true;
          break;
        }
        await page.keyboard.press('ArrowDown');
      }
    }
    expect(onImport).toBe(true);
    await page.keyboard.press('Enter');
  }
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('heading', { name: 'Import users', level: 2 }),
  ).toBeVisible();
  return { campus, panel };
}

async function openImportLanding(
  page: Page,
  campus: ImportCampus,
  path = '/users?job=IMP-001',
  scheme: 'light' | 'dark' = 'light',
) {
  await page.clock.setFixedTime(
    new Date(Date.parse('2026-11-01T14:42:00.000Z')),
  );
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await page.goto(path);
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  return { campus, panel };
}

async function centerOf(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error('The control has no box.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function doubleClickAt(page: Page, target: Locator) {
  const center = await centerOf(page, target);
  await page.mouse.dblclick(center.x, center.y);
}

async function clickAt(page: Page, target: Locator) {
  const center = await centerOf(page, target);
  await page.mouse.click(center.x, center.y);
}

async function tabTo(page: Page, target: Locator, max = 40) {
  for (let step = 0; step < max; step += 1) {
    const focused = await target.evaluate(
      (element) => element === document.activeElement,
    );
    if (focused) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Keyboard traversal did not reach the target.');
}

async function chooseFileWithChooser(page: Page, panel: Locator) {
  const browse = panel.getByRole('button', { name: 'Choose CSV file' });
  const chooser = page.waitForEvent('filechooser');
  await browse.click();
  await (await chooser).setFiles(csvFile);
  await expect(panel).toContainText('Header check passed.');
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
  await expect(panel).toContainText(campus.moveOnly ? 'Move' : 'Suspend');
}

test('the review click sends no Execute when it opens the confirm step, then typed SUSPEND runs the plan', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await chooseAndValidate(panel, campus);

  const reviewExecute = button(panel, /^Execute 1 change/);
  await expect(reviewExecute).toBeEnabled();
  await doubleClickAt(page, reviewExecute);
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
  await doubleClickAt(page, confirmButton);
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

test('a keyboard-only pass uses the chooser, opens confirm on Enter, and ignores held Enter on a move-only plan', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.moveOnly = true;
  campus.running = true;
  const { panel } = await openImport(page, campus, true);
  await expect(panel.getByRole('dialog')).toHaveCount(0);
  const browse = panel.getByRole('button', { name: 'Choose CSV file' });
  // Listen before the traversal: the browser turns interception on asynchronously, and an
  // Enter directly after the request opens the native chooser unseen.
  const chooser = page.waitForEvent('filechooser');
  await tabTo(page, browse);
  await page.keyboard.press('Enter');
  await (await chooser).setFiles(csvFile);
  await expect(panel).toContainText('Header check passed.');
  const start = button(panel, 'Start validation');
  await tabTo(page, start);
  await page.keyboard.press('Enter');
  await expect(button(panel, 'Stop validation')).toBeVisible();
  await expect(panel).toContainText('Rows read');
  await expect(panel).toContainText('Edited rows');
  await liveStreams(page).waitForOpen('/api/events');
  campus.running = false;
  campus.revision = 5;
  await liveStreams(page).send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: IMP_JOB,
    displayId: 'IMP-001',
    revision: 5,
    requestedBy: PERSON.id,
  });
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  const execute = button(panel, /^Execute 1 change/);
  await tabTo(page, execute, 80);
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  const confirm = panel.locator('.step.confirm');
  await expect(confirm).toBeVisible();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(confirm.getByRole('heading')).toBeFocused();
  expect(campus.executePosts).toBe(0);
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeEnabled();
  await expect(confirmButton).not.toHaveClass(/destructive/);
  await tabTo(page, confirmButton);
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('tab', { name: /^All changes/ })).toBeVisible();
  expect(campus.executePosts).toBe(1);
});

test('running validation shows rows read, Stop validation and Close keeps it running', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.running = true;
  const { panel } = await openImport(page, campus);
  await chooseFileWithChooser(page, panel);
  await button(panel, 'Start validation').click();
  await expect(button(panel, 'Stop validation')).toBeVisible();
  await expect(panel).toContainText('Rows read');
  await expect(panel).toContainText('Edited rows');
  await expect(panel).toContainText('10');
  await button(panel, 'Close').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(campus.stopPosts).toBe(0);
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  await menu.getByRole('menuitem', { name: 'Import', exact: true }).click();
  const reopened = dialog(page);
  await expect(reopened).toBeVisible();
  await expect(button(reopened, 'Stop validation')).toBeVisible();
  expect(campus.stopPosts).toBe(0);
  await button(reopened, 'Stop validation').click();
  await expect.poll(() => campus.stopPosts).toBe(1);
});

test('double click Start validation at real coordinates sends one upload on success', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await chooseFileWithChooser(page, panel);
  await doubleClickAt(page, button(panel, 'Start validation'));
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  expect(campus.uploadPosts).toHaveLength(1);
});

test('double click Start validation after an immediate refusal sends one upload', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.uploadRefusal = true;
  const { panel } = await openImport(page, campus);
  await chooseFileWithChooser(page, panel);
  await doubleClickAt(page, button(panel, 'Start validation'));
  await expect(panel).toContainText(
    'Connect Google Workspace before you import users.',
  );
  expect(campus.uploadPosts).toHaveLength(1);
});

test('double click Cancel import on an immediate success sends one cancel and shows Import again', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await chooseAndValidate(panel, campus);
  await doubleClickAt(page, button(panel, 'Cancel import'));
  await expect(button(panel, 'Import again')).toBeEnabled();
  expect(campus.cancelPosts).toBe(1);
});

test('double click Validate again on an immediate success sends one request and enters validation', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.expired = true;
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  const again = button(panel, 'Validate again');
  await expect(again).toBeEnabled();
  await doubleClickAt(page, again);
  await expect(button(panel, 'Stop validation')).toBeVisible();
  expect(campus.revalidatePosts).toBe(1);
});

test('move-only coordinate double click opens confirmation and sends one Execute to a ready button', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.moveOnly = true;
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  const reviewExecute = button(panel, /^Execute 1 change/);
  await expect(reviewExecute).toBeEnabled();
  await doubleClickAt(page, reviewExecute);
  const confirm = panel.locator('.step.confirm');
  await expect(confirm).toBeVisible();
  expect(campus.executePosts).toBe(0);
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeEnabled();
  await expect(confirmButton).not.toHaveClass(/destructive/);
  await doubleClickAt(page, confirmButton);
  await expect(panel.getByRole('tab', { name: /^All changes/ })).toBeVisible();
  expect(campus.executePosts).toBe(1);
});

test('double click Cancel import after an immediate refusal sends one cancel', async ({
  page,
}) => {
  const { campus, panel } = await openImport(page);
  await chooseAndValidate(panel, campus);
  campus.cancelRefusal = true;
  await doubleClickAt(page, button(panel, 'Cancel import'));
  await expect(panel.locator('.export-actions [role="alert"]')).toBeVisible();
  expect(campus.cancelPosts).toBe(1);
});

test('double click Validate again after an immediate refusal sends one request and offers Import again', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.expired = true;
  campus.revalidateRefusal = true;
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  const again = button(panel, 'Validate again');
  await expect(again).toBeEnabled();
  await doubleClickAt(page, again);
  await expect(panel).toContainText(
    'The uploaded file is no longer available. Import the file again.',
  );
  expect(campus.revalidatePosts).toBe(1);
  await expect(button(panel, 'Import again')).toBeEnabled();
});

test('double click Execute in the confirm step after an immediate refusal sends one request', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.executeRefusal = true;
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  await button(panel, /^Execute 1 change/).click();
  const confirm = panel.locator('.step.confirm');
  await expect(confirm).toBeVisible();
  await panel.getByLabel('Type SUSPEND to confirm').fill('SUSPEND');
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeEnabled();
  await doubleClickAt(page, confirmButton);
  await expect(panel).toContainText(
    'The plan expired. Validate the file again.',
  );
  expect(campus.executePosts).toBe(1);
  await expect(button(panel, 'Validate again')).toBeEnabled();
});

test('a held Execute answer after Close does not reopen the dialog or open results', async ({
  page,
}) => {
  const campus = new ImportCampus();
  let release!: () => void;
  campus.holdExecute = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const executeStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  campus.executeStarted = started;
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  await button(panel, /^Execute 1 change/).click();
  await expect(panel.locator('.step.confirm')).toBeVisible();
  await panel.getByLabel('Type SUSPEND to confirm').fill('SUSPEND');
  const confirmButton = button(panel, /^Execute 1 change/);
  await expect(confirmButton).toBeEnabled();
  const answered = page.waitForResponse((response) =>
    response.url().includes('/api/users/imports/IMP-001/execute'),
  );
  await clickAt(page, confirmButton);
  await executeStarted;
  expect(campus.executePosts).toBe(1);
  await panel
    .getByRole('button', { name: 'Close', exact: true })
    .first()
    .click();
  await expect(dialog(page)).toHaveCount(0);
  release();
  await answered;
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  expect(campus.resultsReads).toBe(0);
});

test('closing a landed import drops only its job parameter and keeps other query parameters', async ({
  page,
}) => {
  const campus = new ImportCampus();
  const { panel } = await openImportLanding(
    page,
    campus,
    '/users?keep=yes&job=IMP-001',
  );
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  await panel
    .getByRole('button', { name: 'Close', exact: true })
    .first()
    .click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/users\?keep=yes$/);
});

test('a held Cancel outcome across real Back and Forward reconciles when the answer returns', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.grants = [...campus.grants, 'jobs:read'];
  campus.moveOnly = true;
  campus.activityRecent = [importSummaryOf(importDetail())];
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
  const activity = page.getByRole('button', { name: /^Activity:/ });
  await expect(activity).toBeEnabled();
  await activity.click();
  const row = page.locator('a.row[href="/users?job=IMP-001"]');
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page).toHaveURL(/\/users\?job=IMP-001$/);
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  await expect(button(panel, 'Cancel import')).toBeEnabled();
  let releaseCancel!: () => void;
  campus.holdCancel = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  await button(panel, 'Cancel import').click();
  await expect.poll(() => campus.cancelPosts).toBe(1);
  await page.goBack();
  await expect(page).toHaveURL(/\/users$/);
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  const readsBeforeForward = campus.jobDetailReads;
  await page.goForward();
  await expect(page).toHaveURL(/\/users\?job=IMP-001$/);
  await expect
    .poll(() => campus.jobDetailReads)
    .toBeGreaterThan(readsBeforeForward);
  const reopened = dialog(page);
  await expect(reopened).toBeVisible();
  await expect(button(reopened, 'Cancel import')).toBeDisabled();
  await expect(button(reopened, /^Execute 1 change/)).toBeDisabled();
  releaseCancel();
  await expect(button(reopened, 'Import again')).toBeEnabled();
  await expect(button(reopened, 'Cancel import')).toHaveCount(0);
  expect(campus.cancelPosts).toBe(1);
});

test('a held report page turn stays on page one and a closed view ignores the late page', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.longReport = true;
  let releasePage!: () => void;
  campus.holdPage = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  const { panel } = await openImport(page, campus);
  await chooseAndValidate(panel, campus);
  await expect(panel.locator('.report-table tbody a.device-link')).toHaveCount(
    10,
  );
  await expect(panel).toContainText('Rows 1–10 of 14 proposed changes');
  const pageOne = page.waitForResponse(
    (response) =>
      response.url().includes('/api/users/imports/IMP-001/report') &&
      response.url().includes('page=1'),
  );
  await panel.getByRole('button', { name: 'Next results page' }).click();
  await expect.poll(() => campus.pageOneReads).toBe(1);
  await expect(panel.locator('.report-table tbody a.device-link')).toHaveCount(
    10,
  );
  await expect(panel).toContainText('Rows 1–10 of 14 proposed changes');
  await expect(panel).not.toContainText('Example User 11');
  await panel
    .getByRole('button', { name: 'Close', exact: true })
    .first()
    .click();
  await expect(dialog(page)).toHaveCount(0);
  releasePage();
  await pageOne;
  await expect(dialog(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  await menu.getByRole('menuitem', { name: 'Import', exact: true }).click();
  const reopened = dialog(page);
  await expect(reopened).toBeVisible();
  await expect(reopened).toContainText('Rows 1–10 of 14 proposed changes');
  await expect(reopened).toContainText('Example User 1');
  await expect(reopened).not.toContainText('Example User 11');
});

test('a held Cancel answer after the signed-in person changes closes the work on a bare job link', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.moveOnly = true;
  const { panel } = await openImportLanding(page, campus, '/users?job=IMP-001');
  await expect(
    panel.getByRole('tab', { name: /^Proposed changes/ }),
  ).toBeVisible();
  let releaseCancel!: () => void;
  campus.holdCancel = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  await button(panel, 'Cancel import').click();
  await expect.poll(() => campus.cancelPosts).toBe(1);
  campus.person = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Other Admin',
  };
  campus.cancelAccessReload = true;
  releaseCancel();
  await expect(page).toHaveURL(/\/login/);
  await expect(dialog(page)).toHaveCount(0);
  expect(campus.cancelPosts).toBe(1);
});

test('a 14-change review and its results keep rows and eye links operable at 1440x500 in both themes (finding E)', async ({
  page,
}) => {
  for (const scheme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 500 });
    const campus = new ImportCampus();
    campus.longReport = true;
    campus.theme = scheme;
    const { panel } = await openImport(page, campus, false, scheme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const background = await panel.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    expect(background, scheme).toBe(
      scheme === 'dark' ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)',
    );
    await chooseAndValidate(panel, campus);
    await expect(
      panel.getByRole('tab', { name: /^Proposed changes/ }),
    ).toBeVisible();
    await expect(panel.locator('.admin-notice')).toBeVisible();
    await expect(panel.locator('.admin-notice')).toContainText(
      '2 proposed users are Google administrators',
    );
    await expect(panel.locator('.meta-line')).toBeVisible();
    const eyeLinks = panel.locator('.report-table tbody a.device-link');
    await expect(eyeLinks).toHaveCount(10);
    const hitLink = async (index: number) => {
      const link = eyeLinks.nth(index);
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeVisible();
      const box = await link.boundingBox();
      if (!box) throw new Error('The eye link has no box.');
      const hit = await page.evaluate(
        ({ x, y }) => {
          const element = document.elementFromPoint(x, y);
          return {
            link: Boolean(element?.closest('a.device-link')),
            tag: element?.tagName ?? '',
          };
        },
        { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      );
      expect(hit.link, `${scheme} index ${index} hit ${hit.tag}`).toBe(true);
    };
    await hitLink(0);
    await hitLink(9);
    const execute = button(panel, /^Execute 14 changes/);
    await expect(execute).toBeEnabled();
    await execute.click();
    const confirm = panel.locator('.step.confirm');
    await expect(confirm).toBeVisible();
    await panel.getByLabel('Type SUSPEND to confirm').fill('SUSPEND');
    const confirmButton = button(panel, /^Execute 14 changes/);
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(
      panel.getByRole('tab', { name: /^All changes/ }),
    ).toBeVisible();
    await expect.poll(() => campus.resultsReads).toBeGreaterThan(0);
    const resultLinks = panel.locator('.report-table tbody a.device-link');
    await expect(resultLinks.first()).toBeVisible();
    const resultBox = await resultLinks.first().boundingBox();
    if (!resultBox) throw new Error('The result eye link has no box.');
    const resultHit = await page.evaluate(
      ({ x, y }) =>
        Boolean(document.elementFromPoint(x, y)?.closest('a.device-link')),
      {
        x: resultBox.x + resultBox.width / 2,
        y: resultBox.y + resultBox.height / 2,
      },
    );
    expect(resultHit, scheme).toBe(true);
  }
});

test('the report and results tab labels keep 4.5:1 contrast at once when the system theme turns dark (R97)', async ({
  page,
}) => {
  const campus = new ImportCampus();
  campus.longReport = true;
  campus.theme = 'system';
  const { panel } = await openImport(
    page,
    campus,
    false,
    'light',
    'no-preference',
  );
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
  await chooseAndValidate(panel, campus);
  const reportTabs = panel.locator('.report-tabs .mdc-tab__text-label');
  await expect(reportTabs.first()).toBeVisible();
  // The system color scheme turns dark while the dialog shows the review tabs.
  await page.emulateMedia({ colorScheme: 'dark' });
  for (let index = 0; index < (await reportTabs.count()); index += 1)
    expect(
      await textContrast(reportTabs.nth(index)),
      `report tab ${index}`,
    ).toBeGreaterThanOrEqual(4.5);
  const execute = button(panel, /^Execute 14 changes/);
  await expect(execute).toBeEnabled();
  await execute.click();
  await expect(panel.locator('.step.confirm')).toBeVisible();
  await panel.getByLabel('Type SUSPEND to confirm').fill('SUSPEND');
  await button(panel, /^Execute 14 changes/).click();
  await expect(panel.getByRole('tab', { name: /^All changes/ })).toBeVisible();
  await expect.poll(() => campus.resultsReads).toBeGreaterThan(0);
  const resultTabs = panel.locator('.report-tabs .mdc-tab__text-label');
  await expect(resultTabs.first()).toBeVisible();
  // Return to the light theme, let the labels settle, then turn dark again at once.
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => textContrast(resultTabs.first())).toBeGreaterThan(10);
  await page.emulateMedia({ colorScheme: 'dark' });
  for (let index = 0; index < (await resultTabs.count()); index += 1)
    expect(
      await textContrast(resultTabs.nth(index)),
      `results tab ${index}`,
    ).toBeGreaterThanOrEqual(4.5);
});
