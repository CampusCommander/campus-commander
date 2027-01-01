import { mkdirSync } from 'node:fs';
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import {
  jobDetailSchema,
  userExportRequestSchema,
  userPageSchema,
  userRowSchema,
  userSelectionSpecSchema,
  type JobDetail,
  type JobSummary,
  type UserRow,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { expectFocusIndicator } from './ui-focus';

const shots = process.env['USER_EXPORT_SHOTS'] ?? 'dist/user-export-shots';
test.beforeAll(() => mkdirSync(shots, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const now = Date.parse('2026-11-01T14:42:00.000Z');
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const PERSON = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Lee Tran',
};
const TAB = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const JOB_ID = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const people = [
  'Aaliyah Brooks',
  'Aaron Whitfield',
  'Abdul Karim',
  'Abigail Chen',
  'Adam Novak',
  'Adriana Flores',
];

const row = (name: string): UserRow =>
  userRowSchema.parse({
    userId: `1100000000000000000${String(people.indexOf(name) + 1).padStart(2, '0')}`,
    primaryEmail: `${name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    orgUnitPath: '/Students/High School',
    givenName: name.split(' ')[0],
    familyName: name.split(' ').at(-1),
    fullName: name,
    suspended: ['Adam Novak'].includes(name),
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
  });

function detail(options: {
  displayId: string;
  purpose: 'edit' | 'report';
  ready: boolean;
  canDownload?: boolean;
}): JobDetail {
  const { displayId, purpose, ready } = options;
  const name =
    purpose === 'edit'
      ? `users-for-editing-${displayId}.csv`
      : `user-report-${displayId}.csv`;
  return jobDetailSchema.parse({
    jobId: JOB_ID,
    displayId,
    revision: ready ? 4 : 2,
    action: 'export-users',
    status: ready ? 'completed' : 'running',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 48 },
    requestedBy: PERSON,
    createdAt: at(-2),
    startedAt: at(-1),
    finishedAt: ready ? at(0) : null,
    progress: ready
      ? {
          total: 48,
          succeeded: 48,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        }
      : {
          total: 48,
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 48,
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
    canCancel: !ready,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: at(0),
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: ready ? null : { name: 'write-rows', done: 32, total: 48 },
    exportSummary: { purpose },
    importSummary: null,
    exportFile: ready
      ? {
          name,
          format: 'csv',
          sizeBytes: purpose === 'edit' ? 11674 : 6042,
          rows: 48,
          columns: purpose === 'edit' ? 21 : 6,
          expiresAt: null,
          sheetUrl: null,
          ...(options.canDownload === undefined
            ? {}
            : { canDownload: options.canDownload }),
        }
      : null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });
}

/** The strict Jobs-grid summary of a user export detail, without detail-only fields. */
function summaryOf(d: JobDetail): JobSummary {
  return {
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
  };
}

class ExportCampus {
  grants = ['users:read', 'users:bulk-actions', 'users:export'];
  users = people.map(row);
  selected = 0;
  selectedIds = new Set<string>();
  calls: { path: string; body?: unknown }[] = [];
  paths: string[] = [];
  driveReads = 0;
  cancelRequests: string[] = [];
  exportPosts: { body: unknown; tabId: string; purpose: string }[] = [];
  jobReads = 0;
  /** Browser download events, one entry per event; never merged. */
  downloads: string[] = [];
  /** Page requests for a user export file, one entry per request; never merged. */
  fileRequests: string[] = [];
  recordDownload(path: string): void {
    this.downloads.push(path);
  }
  recordFileRequest(path: string): void {
    this.fileRequests.push(path);
  }
  editReady = false;
  editCanDownload: boolean | undefined = true;
  reportReady = true;
  reportCanDownload: boolean | undefined = true;
  refuseNext = false;
  failNext = false;
  refuseReason = 'selection-expired';
  abortNext = false;
  offline = false;
  answerMode: 'normal' | '403' | 'missing' | 'string' = 'normal';
  reportCancelRequested = false;
  jobs: JobSummary[] = [];
  activityRunning: JobSummary[] = [];

  session = () => ({
    identity: {
      ...PERSON,
      permissionVersion: 1,
      permissions: [],
      grants: this.grants.map((action) => ({
        action,
        scope: { kind: 'platform' },
      })),
      assetCoverage: this.grants.map((action) => ({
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
      terms: this.selected ? [{ type: 'all', predicates: [] }] : [],
      added: 0,
      excluded: 0,
      selectedCount: this.selected,
      expiredAt: null,
    });

  reportDetail() {
    const base = detail({
      displayId: 'EXP-002',
      purpose: 'report',
      ready: this.reportReady,
      canDownload: this.reportCanDownload,
    });
    return {
      ...base,
      canCancel: base.canCancel,
      cancelRequest: this.reportCancelRequested
        ? { at: at(0), by: PERSON }
        : null,
    };
  }

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    this.paths.push(path);
    if (path === '/api/google/drive') this.driveReads += 1;
    if (this.offline && path.startsWith('/api/users/'))
      return route.abort('failed');
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, json: body });
    if (path.includes('/cancel')) {
      this.cancelRequests.push(path);
      if (path === '/api/jobs/EXP-002/cancel') {
        this.reportCancelRequested = true;
        return json(this.reportDetail());
      }
      return json({});
    }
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
          userCount: this.users.length,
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
          rows: this.users,
          matching: this.users.length,
          total: this.users.length,
          observedAt: at(-30),
          refreshJobId: null,
        }),
      });
    if (path === '/api/users/by-ids') {
      const wanted = (request.postDataJSON() as { userIds: string[] }).userIds;
      return json({
        rows: this.users.filter((user) => wanted.includes(user.userId)),
      });
    }
    if (path === '/api/users/freshness')
      return json({ freshness: { stale: 0, refreshing: false } });
    if (path === '/api/users/selection/resolve') {
      const { rowIds } = request.postDataJSON() as { rowIds: string[] };
      return json({
        selected: Object.fromEntries(
          rowIds
            .filter((id) => this.selectedIds.has(id))
            .map((id) => [id, true]),
        ),
      });
    }
    if (path === '/api/users/selection/ops') {
      const body = request.postDataJSON() as {
        ops?: { op: string; ids?: string[] }[];
      };
      for (const op of body.ops ?? []) {
        if (op.op === 'selectAll') {
          this.selected = this.users.length;
          this.selectedIds = new Set(this.users.map((user) => user.userId));
        } else if (op.op === 'deselectAll') {
          this.selected = 0;
          this.selectedIds.clear();
        } else if (op.op === 'select') {
          for (const id of op.ids ?? []) this.selectedIds.add(id);
          this.selected = this.selectedIds.size;
        } else if (op.op === 'deselect') {
          for (const id of op.ids ?? []) this.selectedIds.delete(id);
          this.selected = this.selectedIds.size;
        }
      }
      return json({ selection: this.selection() });
    }
    if (path === '/api/users/selection')
      return json({ selection: this.selection() });
    if (path === '/api/users/selection/refresh')
      return json({ selection: this.selection() });
    if (path === '/api/users/exports' && request.method() === 'POST') {
      const raw = request.postDataJSON();
      const parsed = userExportRequestSchema.parse(raw);
      const record = {
        body: raw,
        tabId: parsed.tabId,
        purpose: parsed.purpose,
      };
      this.calls.push({ path, body: raw });
      this.exportPosts.push(record);
      if (this.abortNext) {
        this.abortNext = false;
        return route.abort('failed');
      }
      if (this.failNext) {
        this.failNext = false;
        return json({ reason: this.refuseReason }, 409);
      }
      if (this.refuseNext) {
        this.refuseNext = false;
        return json({ reason: this.refuseReason }, 409);
      }
      const displayId = parsed.purpose === 'report' ? 'EXP-002' : 'EXP-001';
      return json(
        {
          jobId: JOB_ID,
          displayId,
          status: 'accepted',
          rows: 48,
          omittedCount: parsed.purpose === 'edit' ? 2 : 0,
        },
        201,
      );
    }
    if (path === '/api/jobs/EXP-001' || path === '/api/jobs/EXP-002') {
      this.jobReads += 1;
      if (this.answerMode === '403') return json({}, 403);
      const base =
        path === '/api/jobs/EXP-001'
          ? detail({
              displayId: 'EXP-001',
              purpose: 'edit',
              ready: this.editReady,
              canDownload: this.editCanDownload,
            })
          : this.reportDetail();
      if (this.answerMode === 'missing' && base.exportFile) {
        const exportFile = Object.fromEntries(
          Object.entries(base.exportFile).filter(
            ([key]) => key !== 'canDownload',
          ),
        );
        return json({ ...base, exportFile });
      }
      if (this.answerMode === 'string' && base.exportFile)
        return json({
          ...base,
          exportFile: { ...base.exportFile, canDownload: 'yes' },
        });
      return json(base);
    }
    if (
      path === '/api/jobs/EXP-001/operations' ||
      path === '/api/jobs/EXP-002/operations'
    )
      return json({ operations: [], nextCursor: null });
    if (path === '/api/jobs/requesters') return json({ requesters: [PERSON] });
    if (path === '/api/jobs')
      return json({
        jobs: this.jobs,
        matching: this.jobs.length,
        nextCursor: null,
        observedAt: at(0),
      });
    if (path === '/api/users/exports/EXP-001/file') {
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'content-disposition':
            'attachment; filename="users-for-editing-EXP-001.csv"',
        },
        body: 'User ID,Name\nID-1,Aaliyah Brooks\n',
      });
    }
    if (path === '/api/users/exports/EXP-002/file') {
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'content-disposition':
            'attachment; filename="user-report-EXP-002.csv"',
        },
        body: 'Name,Primary email\nAaliyah Brooks,aaliyah.brooks@example.org\n',
      });
    }
    if (path === '/api/customer') return json({ customer: null });
    if (path === '/api/google-connection') return json({ connection: null });
    if (path === '/api/google-connection/health') return json({ health: null });
    if (path === '/api/jobs/activity')
      return json({
        running: {
          count: this.activityRunning.length,
          jobs: this.activityRunning,
        },
        waiting: { count: 0, jobs: [] },
        recent: { count: 0, jobs: [], nextExpiryAt: null },
        attention: false,
        seenAt: at(0),
        observedAt: at(0),
      });
    if (path.startsWith('/api/jobs/EXP-')) return json({}, 404);
    return json({}, 404);
  }
}

const bulkButton = (page: Page) =>
  page.getByRole('button', { name: 'Bulk Actions', exact: true });

const USER_LAYOUT_KEY = `cc.grid-layout.users.${PERSON.id}`;
/** Any user export file path, whichever export ID it carries. */
const USER_EXPORT_FILE_PATH = /^\/api\/users\/exports\/[^/]+\/file$/;

async function storedColumnIds(page: Page): Promise<string[]> {
  const raw = await page.evaluate(
    (key) => window.localStorage.getItem(key),
    USER_LAYOUT_KEY,
  );
  if (!raw) return [];
  const entry = JSON.parse(raw) as { columns?: { colId: string }[] };
  return (entry.columns ?? []).map((column) => column.colId);
}

async function displayedHeaderKeys(page: Page): Promise<string[]> {
  const cells = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>('.ag-header-cell[col-id]'),
    )
      .map((cell) => ({
        id: cell.getAttribute('col-id') ?? '',
        x: cell.getBoundingClientRect().x,
        width: cell.getBoundingClientRect().width,
      }))
      .filter((cell) => cell.width > 0)
      .sort((left, right) => left.x - right.x),
  );
  const report = new Set([
    'fullName',
    'primaryEmail',
    'orgUnitPath',
    'status',
    'lastLoginTime',
    'twoStep',
  ]);
  return cells
    .map((cell) => cell.id)
    .filter((id) => report.has(id) || id.startsWith('attr:'));
}

async function moveColumnByKeyboard(
  page: Page,
  label: string,
  direction: 'up' | 'down',
): Promise<void> {
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  const panel = page.locator('.lgr-columns-tool-panel');
  await expect(panel).toBeVisible();
  await panel.getByRole('searchbox', { name: 'Search columns' }).focus();
  const move = panel.getByRole('button', {
    name: `Move ${label} ${direction}`,
    exact: true,
  });
  for (let press = 0; press < 160; press += 1) {
    if (await move.evaluate((element) => element === document.activeElement))
      break;
    await page.keyboard.press('Tab');
  }
  await expect(move).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  await expect(panel).toHaveCount(0);
}

async function openUsers(page: Page, campus = new ExportCampus()) {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  page.on('download', (download) => {
    campus.recordDownload(new URL(download.url()).pathname);
  });
  // Separate path-wide observation: every page request for any user export
  // file, with no merging or double count against downloads.
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (USER_EXPORT_FILE_PATH.test(path)) campus.recordFileRequest(path);
  });
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  return campus;
}

async function selectAll(page: Page): Promise<string> {
  const op = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/users/selection/ops' &&
      request.method() === 'POST',
  );
  await page.locator('.lgr-ssrm-selection-footer__select-all').click();
  await expect(
    page.getByRole('button', { name: 'Show All Selected (6)' }),
  ).toBeVisible();
  const body = (await op).postDataJSON() as { tabId?: unknown };
  expect(typeof body.tabId).toBe('string');
  return body.tabId as string;
}

async function openMenu(page: Page): Promise<Locator> {
  await expect(bulkButton(page)).toBeEnabled();
  await bulkButton(page).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  return menu;
}

const dialog = (page: Page) => page.getByRole('dialog');
const button = (scope: Locator, name: string) =>
  scope.locator('.export-actions').getByRole('button', { name, exact: true });

async function openExport(page: Page, name: 'Export' | 'Reports') {
  const menu = await openMenu(page);
  await menu.getByRole('menuitem', { name, exact: true }).click();
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  return panel;
}

test('an exporter without User Write sends one edit POST, closes without cancel, reopens, and downloads only from the file route', async ({
  page,
}) => {
  const campus = await openUsers(page);
  const tabId = await selectAll(page);
  const panel = await openExport(page, 'Export');
  await expect(
    panel.getByRole('heading', { name: 'Export users', level: 2 }),
  ).toBeVisible();
  await expect(panel).toContainText('6 selected users · Not submitted');
  await expect(panel).toContainText('CSV file');
  await expect(panel).toContainText(
    'The file holds personal data: names, email addresses, and attribute values.',
  );
  await expect(panel.locator('mat-radio-button')).toHaveCount(0);
  await expect(panel.locator('input[type="file"]')).toHaveCount(0);
  await expect(panel).not.toContainText('Google Sheet');
  await page.screenshot({ path: `${shots}/01-edit-setup.png` });

  await button(panel, 'Export 6 users').click();
  await expect(panel).toContainText('Job');
  await expect(panel.getByRole('link', { name: 'EXP-001' })).toHaveAttribute(
    'href',
    '/jobs/EXP-001',
  );
  await expect(panel).toContainText('Running');
  await expect(panel).toContainText('32 of 48');
  await expect(panel).toContainText('Prepare download');
  await expect(panel).toContainText(
    '2 selected users are outside your access and are left out of the export.',
  );
  await expect(panel).toContainText(
    'Closing this dialog keeps the export running.',
  );
  await expect(panel.locator('a[download]')).toHaveCount(0);
  await page.screenshot({ path: `${shots}/02-edit-running.png` });

  expect(campus.exportPosts).toHaveLength(1);
  expect(campus.exportPosts[0]!.body).toStrictEqual({
    gridId: 'users',
    tabId: tabId,
    purpose: 'edit',
    sort: { field: 'fullName', direction: 'asc' },
    columns: [],
  });
  expect(campus.exportPosts[0]!.tabId).toBe(tabId);
  expect(tabId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(campus.driveReads).toBe(0);

  // Close keeps the export running and sends no cancel.
  await button(panel, 'Close').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(campus.cancelRequests).toEqual([]);
  await openExport(page, 'Export');
  await expect(dialog(page)).toContainText('Running');
  expect(campus.exportPosts).toHaveLength(1);

  // The job becomes ready while the dialog is closed.
  await button(dialog(page), 'Close').click();
  campus.editReady = true;
  await openExport(page, 'Export');
  await expect(dialog(page)).toContainText('Completed');
  await expect(dialog(page)).toContainText('Ready');
  await expect(dialog(page)).toContainText('users-for-editing-EXP-001.csv');
  const link = dialog(page).locator('a[download]');
  await expect(link).toHaveAttribute('href', '/api/users/exports/EXP-001/file');
  await expect(link).toHaveText('Download CSV');
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  await page.screenshot({ path: `${shots}/03-edit-ready.png` });
  const downloadPromise = page.waitForEvent('download');
  await link.click();
  const download = await downloadPromise;
  expect(new URL(download.url()).pathname).toBe(
    '/api/users/exports/EXP-001/file',
  );
  // One permitted click is the positive control: exactly one browser event,
  // and no separate page request for the file.
  expect(campus.downloads).toEqual(['/api/users/exports/EXP-001/file']);
  expect(campus.fileRequests).toEqual([]);
  await button(dialog(page), 'Done').click();
  await expect(dialog(page)).toHaveCount(0);
  // A new Export opens a fresh setup; no automatic resend happened.
  const fresh = await openExport(page, 'Export');
  await expect(
    fresh.getByRole('heading', { name: 'Export users', level: 2 }),
  ).toBeVisible();
  await expect(button(fresh, 'Cancel')).toBeVisible();
  expect(campus.exportPosts).toHaveLength(1);
  expect(campus.downloads).toEqual(['/api/users/exports/EXP-001/file']);
  expect(campus.fileRequests).toEqual([]);
});

test('a report sends the visible grid columns in order, shows the pending no-file facts with false canDownload, and downloads only on click', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.reportCanDownload = false;
  const tabId = await selectAll(page);
  const panel = await openExport(page, 'Reports');
  await expect(
    panel.getByRole('heading', { name: 'Create a report', level: 2 }),
  ).toBeVisible();
  const chips = panel.locator('.col-chips li');
  await expect(chips).toHaveText([
    'Name',
    'Primary email',
    'Organization unit',
    'Status',
    'Last sign-in',
    '2-step verification',
  ]);
  await page.screenshot({ path: `${shots}/04-report-setup.png` });
  await button(panel, 'Create report').click();
  await expect(panel).toContainText('Completed');
  await expect(panel).toContainText('user-report-EXP-002.csv');
  await expect(panel).toContainText('Ready');
  await expect(panel).not.toContainText('Download CSV');
  await expect(panel).not.toContainText('mandatory');
  await expect(panel.locator('a[download]')).toHaveCount(0);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  expect(campus.exportPosts).toHaveLength(1);
  expect(campus.exportPosts[0]!.body).toStrictEqual({
    gridId: 'users',
    tabId: tabId,
    purpose: 'report',
    sort: { field: 'fullName', direction: 'asc' },
    columns: [
      'fullName',
      'primaryEmail',
      'orgUnitPath',
      'status',
      'lastLoginTime',
      'twoStep',
    ],
  });
  await page.screenshot({ path: `${shots}/05-report-ready-denied-file.png` });
  // False keeps the facts and gives no href or request.
  expect(campus.reportCanDownload).toBe(false);
});

test('a ready report with canDownload true issues the user file request only on click', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.reportCanDownload = true;
  await selectAll(page);
  const panel = await openExport(page, 'Reports');
  await button(panel, 'Create report').click();
  await expect(panel).toContainText('Completed');
  const link = panel.locator('a[download]');
  await expect(link).toHaveAttribute('href', '/api/users/exports/EXP-002/file');
  await expect(link).toHaveText('Download CSV');
  await expect(panel).toContainText('6 columns');
  await expect(panel).not.toContainText('Expired');
  await expect(panel).not.toContainText('Available until');
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  const downloadPromise = page.waitForEvent('download');
  await link.click();
  const download = await downloadPromise;
  expect(new URL(download.url()).pathname).toBe(
    '/api/users/exports/EXP-002/file',
  );
  // One permitted click is the positive control: exactly one browser event,
  // and no separate page request for the file.
  expect(campus.downloads).toEqual(['/api/users/exports/EXP-002/file']);
  expect(campus.fileRequests).toEqual([]);
});

test('double click at the start button with an immediate refusal sends one POST and shows the reason', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.refuseNext = true;
  await selectAll(page);
  const panel = await openExport(page, 'Export');
  const start = button(panel, 'Export 6 users');
  const box = (await start.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect(panel).toContainText(
    'Your selection expired. Select the users again.',
  );
  await page.waitForTimeout(800);
  expect(campus.exportPosts).toHaveLength(1);
});

test('keyboard opens the menu and dialog, Escape closes and returns focus to Bulk Actions', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  await bulkButton(page).focus();
  await expect(bulkButton(page)).toBeFocused();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  // Without User Write the first entry is Export; Enter opens it.
  await expect(menu.getByRole('menuitem', { name: 'Export' })).toBeFocused();
  await page.keyboard.press('Enter');
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('heading', { name: 'Export users' }),
  ).toBeFocused();
  // Tab stays inside the dialog.
  for (let index = 0; index < 12; index += 1) {
    await page.keyboard.press('Tab');
    const inside = await panel.evaluate((element) =>
      element.contains(document.activeElement),
    );
    expect(inside).toBe(true);
  }
  // Help has only Export and Reports.
  await panel.locator('button[aria-controls="export-help"]').click();
  const help = panel.locator('app-device-export-help');
  await expect(help).toBeVisible();
  await expect(help.locator('mat-button-toggle')).toHaveCount(4);
  await expect(help).toContainText('Export and import help');
  await expect(help).toContainText('Reports');
  await expect(help).toContainText('Import');
  await expect(help).toContainText('Review');
  await expect(help).not.toContainText('Import a file');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(bulkButton(page)).toBeFocused();
  expect(campus.exportPosts).toEqual([]);
});

test('without User Export the menu keeps two disabled rows with their own reason and opens no dialog', async ({
  page,
}) => {
  const campus = new ExportCampus();
  campus.grants = ['users:read', 'users:bulk-actions'];
  await openUsers(page, campus);
  await selectAll(page);
  const menu = await openMenu(page);
  await expect(menu.getByRole('menuitem')).toHaveText([
    'ExportRequires User Export',
    'ReportsRequires User Export',
    'ImportRequires User Write',
  ]);
  for (const item of await menu.getByRole('menuitem').all()) {
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute(
      'aria-describedby',
      /bulk-(export|report|import)-reason/,
    );
  }
  await page.screenshot({ path: `${shots}/06-menu-no-export.png` });
  await page.keyboard.press('Escape');
  expect(campus.exportPosts).toEqual([]);
});

test('a forged user export landing for another person opens no dialog and shows no file link', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.jobReads = 0;
  await page.route('**/api/jobs/EXP-001', (route) => {
    campus.jobReads += 1;
    route.fulfill({
      json: detail({
        displayId: 'EXP-001',
        purpose: 'edit',
        ready: true,
        canDownload: true,
      }),
    });
  });
  // Replace the requester in the session answer with another person for this landing.
  await page.route('**/api/auth/session', (route) => {
    const session = campus.session();
    route.fulfill({
      json: {
        ...session,
        identity: {
          ...session.identity,
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          displayName: 'Other Person',
        },
      },
    });
  });
  await page.goto('/users?job=EXP-001');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('a[download]')).toHaveCount(0);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
});

test('double click at the start button with immediate success sends one POST', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  const panel = await openExport(page, 'Export');
  const start = button(panel, 'Export 6 users');
  const box = (await start.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect(panel).toContainText('Job');
  await expect(panel.getByRole('link', { name: 'EXP-001' })).toHaveAttribute(
    'href',
    '/jobs/EXP-001',
  );
  await page.waitForTimeout(800);
  expect(campus.exportPosts).toHaveLength(1);
});

test('report columns follow the displayed order after a pinned column move (S5-F2 F3)', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await moveColumnByKeyboard(page, 'Primary email', 'up');
  await expect
    .poll(async () => {
      const ids = await storedColumnIds(page);
      return (
        ids.indexOf('primaryEmail') !== -1 &&
        ids.indexOf('primaryEmail') < ids.indexOf('fullName')
      );
    })
    .toBe(true);
  // Pinned Name remains first on screen.

  const displayed = await displayedHeaderKeys(page);
  expect(displayed.slice(0, 2)).toEqual(['fullName', 'primaryEmail']);
  const tabId = await selectAll(page);
  const panel = await openExport(page, 'Reports');
  await expect(panel.locator('.col-chips li')).toHaveText([
    'Name',
    'Primary email',
    'Organization unit',
    'Status',
    'Last sign-in',
    '2-step verification',
  ]);
  await button(panel, 'Create report').click();
  await expect(panel).toContainText('Completed');
  expect(campus.exportPosts).toHaveLength(1);
  expect(campus.exportPosts[0]!.body).toStrictEqual({
    gridId: 'users',
    tabId: tabId,
    purpose: 'report',
    sort: { field: 'fullName', direction: 'asc' },
    columns: [
      'fullName',
      'primaryEmail',
      'orgUnitPath',
      'status',
      'lastLoginTime',
      'twoStep',
    ],
  });
});

test('two independent Users tabs send their own tab ID, sort direction and displayed columns', async ({
  page,
}) => {
  const campus = await openUsers(page);
  const firstTab = await selectAll(page);
  const nameHeader = page.locator('.ag-header-cell[col-id="fullName"]');
  await nameHeader.click();
  if ((await nameHeader.getAttribute('aria-sort')) !== 'descending')
    await nameHeader.click();
  await expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
  const firstDisplayed = await displayedHeaderKeys(page);
  const firstPanel = await openExport(page, 'Reports');
  await button(firstPanel, 'Create report').click();
  await expect(firstPanel).toContainText('Completed');

  const secondPage = await page.context().newPage();
  try {
    await openUsers(secondPage, campus);
    const secondTab = await selectAll(secondPage);
    const secondDisplayed = await displayedHeaderKeys(secondPage);
    const secondPanel = await openExport(secondPage, 'Reports');
    await expect(secondPanel.locator('.col-chips li')).toHaveText([
      'Name',
      'Primary email',
      'Organization unit',
      'Status',
      'Last sign-in',
      '2-step verification',
    ]);
    await button(secondPanel, 'Create report').click();
    await expect(secondPanel).toContainText('Completed');
    expect(campus.exportPosts).toHaveLength(2);
    const [first, second] = campus.exportPosts;
    expect(firstTab).not.toBe(secondTab);
    expect(first!.tabId).toBe(firstTab);
    expect(second!.tabId).toBe(secondTab);
    expect(first!.body).toStrictEqual({
      gridId: 'users',
      tabId: firstTab,
      purpose: 'report',
      sort: { field: 'fullName', direction: 'desc' },
      columns: firstDisplayed,
    });
    expect(second!.body).toStrictEqual({
      gridId: 'users',
      tabId: secondTab,
      purpose: 'report',
      sort: { field: 'fullName', direction: 'asc' },
      columns: secondDisplayed,
    });
  } finally {
    await secondPage.close();
  }
});

test('in-place refresh clears the user file link in the dialog for false and denied answers without requesting the file (S5-F2 F1)', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  const panel = await openExport(page, 'Reports');
  await button(panel, 'Create report').click();
  await expect(panel.locator('a[download]')).toHaveAttribute(
    'href',
    '/api/users/exports/EXP-002/file',
  );
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  await liveStreams(page).waitForOpen('/api/events');
  const event = {
    type: 'job-changed',
    jobId: JOB_ID,
    displayId: 'EXP-002',
    revision: 5,
    requestedBy: PERSON.id,
  };
  // Valid false keeps the facts and removes the link.
  campus.reportCanDownload = false;
  await liveStreams(page).send('/api/events', 'job-changed', event);
  await expect(panel.locator('a[download]')).toHaveCount(0);
  await expect(panel).toContainText('user-report-EXP-002.csv');
  await expect(panel).toContainText('Ready');
  await expect(panel).toContainText('6 columns');
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  // A denied refresh clears the refused detail and its link.
  campus.answerMode = '403';
  await liveStreams(page).send('/api/events', 'job-changed', event);
  await expect(panel.locator('a[download]')).toHaveCount(0);
  await expect(panel).not.toContainText('user-report-EXP-002.csv');
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
});

test('start refusals show stale selection, category, network loss and recovery without an automatic resend', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  // Stale selection on the report.
  campus.refuseNext = true;
  campus.refuseReason = 'selection-expired';
  let panel = await openExport(page, 'Reports');
  await button(panel, 'Create report').click();
  await expect(panel).toContainText(
    'Your selection expired. Select the users again.',
  );
  expect(campus.exportPosts).toHaveLength(1);
  await button(panel, 'Cancel').click();
  // Changed categories on the next report.
  campus.refuseNext = true;
  campus.refuseReason = 'category-changed';
  panel = await openExport(page, 'Reports');
  await button(panel, 'Create report').click();
  await expect(panel).toContainText(
    'The attribute columns changed. Reload the grid, then create the report again.',
  );
  expect(campus.exportPosts).toHaveLength(2);
  await page.waitForTimeout(800);
  expect(campus.exportPosts).toHaveLength(2);
  await button(panel, 'Cancel').click();
  // A lost start answer is unconfirmed and never resent.
  campus.abortNext = true;
  panel = await openExport(page, 'Export');
  await button(panel, 'Export 6 users').click();
  await expect(panel).toContainText(
    'Campus Commander did not confirm the export. Check Jobs before you try again.',
  );
  expect(campus.exportPosts).toHaveLength(3);
  await page.waitForTimeout(800);
  expect(campus.exportPosts).toHaveLength(3);
  // An explicit reopen and click succeeds; no automatic request came before it.
  await button(panel, 'Cancel').click();
  panel = await openExport(page, 'Export');
  await button(panel, 'Export 6 users').click();
  await expect(panel).toContainText('Running');
  expect(campus.exportPosts).toHaveLength(4);
});

test('offline disables both Export entries with their own reasons and reconnect enables them', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  campus.offline = true;
  // A failed grid read puts the Users store offline; the page keeps its data.
  await page.locator('.ag-header-cell[col-id="fullName"]').click();
  await expect(page.getByText('Cannot reach Campus Commander')).toBeVisible();
  await expect
    .poll(async () =>
      page
        .getByRole('button', { name: 'Bulk Actions', exact: true })
        .isEnabled(),
    )
    .toBe(true);
  let menu = await openMenu(page);
  const exportItem = menu.getByRole('menuitem', { name: /Export/ }).first();
  await expect(exportItem).toBeDisabled();
  await expect(exportItem).toContainText(
    'Export is unavailable while you are offline.',
  );
  const reportItem = menu.getByRole('menuitem', { name: /Reports/ }).first();
  await expect(reportItem).toBeDisabled();
  await expect(reportItem).toContainText(
    'Reports are unavailable while you are offline.',
  );
  await page.keyboard.press('Escape');
  // Reconnect and a successful grid read re-enable both entries.
  campus.offline = false;
  await page.locator('.ag-header-cell[col-id="fullName"]').click();
  await expect
    .poll(async () => {
      menu = await openMenu(page);
      const name = await menu
        .getByRole('menuitem', { name: /^Export/ })
        .first()
        .isEnabled();
      await page.keyboard.press('Escape');
      return name;
    })
    .toBe(true);
  expect(campus.exportPosts).toEqual([]);
});

test('Jobs shows the user CSV route only with canDownload true, counts two allowed clicks separately from denials, and drops the link on a denied or missing refresh (S5-F2 F1, F6)', async ({
  page,
}) => {
  const campus = new ExportCampus();
  campus.grants = [...campus.grants, 'jobs:read'];
  await openUsers(page, campus);
  await page.goto('/jobs/EXP-002');
  await expect(page).toHaveURL(/\/jobs\/EXP-002$/);
  const fileCard = page.locator('.file-card');
  await expect(fileCard).toContainText('user-report-EXP-002.csv');
  await expect(fileCard).toContainText('Ready');
  await expect(fileCard).toContainText('5.9 KB · 48 rows · 6 columns');
  let link = fileCard.locator('a[download]');
  await expect(link).toHaveAttribute('href', '/api/users/exports/EXP-002/file');
  await expect(link).toHaveText('Download CSV');
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  const downloadOnce = async () => {
    const wait = page.waitForEvent('download');
    await link.click();
    const download = await wait;
    expect(new URL(download.url()).pathname).toBe(
      '/api/users/exports/EXP-002/file',
    );
  };
  // Two allowed clicks on the same file count twice as downloads. Chromium's
  // download handling emits no page request for the file, so the request
  // counter stays empty.
  await downloadOnce();
  await downloadOnce();
  expect(campus.downloads).toEqual([
    '/api/users/exports/EXP-002/file',
    '/api/users/exports/EXP-002/file',
  ]);
  expect(campus.fileRequests).toEqual([]);
  const downloadsAfterAllowed = campus.downloads.length;
  const requestsAfterAllowed = campus.fileRequests.length;

  // The same ready file with canDownload false keeps the facts and removes the link.
  campus.reportCanDownload = false;
  await page.reload();
  await expect(fileCard).toContainText('user-report-EXP-002.csv');
  await expect(fileCard).toContainText('Ready');
  await expect(fileCard).toContainText('5.9 KB · 48 rows · 6 columns');
  await expect(fileCard.locator('a[href]')).toHaveCount(0);
  await expect(fileCard).not.toContainText('Download');
  await expect(fileCard).not.toContainText('mandatory');
  expect(campus.downloads).toHaveLength(downloadsAfterAllowed);
  expect(campus.fileRequests).toHaveLength(requestsAfterAllowed);

  // A denied in-place refresh removes the earlier link and keeps the facts.
  campus.reportCanDownload = true;
  await page.reload();
  link = fileCard.locator('a[download]');
  await expect(link).toHaveAttribute('href', '/api/users/exports/EXP-002/file');
  await liveStreams(page).waitForOpen('/api/events');
  campus.answerMode = '403';
  await liveStreams(page).send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: JOB_ID,
    displayId: 'EXP-002',
    revision: 5,
    requestedBy: PERSON.id,
  });
  await expect(fileCard.locator('a[href]')).toHaveCount(0);
  await expect(fileCard).toContainText('user-report-EXP-002.csv');
  await expect(fileCard).toContainText('Ready');
  expect(campus.downloads).toHaveLength(downloadsAfterAllowed);
  expect(campus.fileRequests).toHaveLength(requestsAfterAllowed);

  // A missing flag gives no link. Wait for the detail answer before checking.
  campus.answerMode = 'missing';
  const missingDetail = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/jobs/EXP-002' &&
      response.request().method() === 'GET',
  );
  await page.reload();
  await missingDetail;
  await expect(page.locator('.file-card a[href]')).toHaveCount(0);
  await expect(
    page.locator('a[href="/api/users/exports/EXP-002/file"]'),
  ).toHaveCount(0);
  await expect(page.getByText('Download CSV')).toHaveCount(0);
  expect(campus.downloads).toHaveLength(downloadsAfterAllowed);
  expect(campus.fileRequests).toHaveLength(requestsAfterAllowed);
});

test('Jobs lists a user export, opens its detail and cancels through the Jobs flow', async ({
  page,
}) => {
  const campus = new ExportCampus();
  campus.grants = [...campus.grants, 'jobs:read'];
  await openUsers(page, campus);
  campus.reportReady = false;
  campus.jobs = [summaryOf(campus.reportDetail())];
  await page.goto('/jobs');
  const row = page.getByRole('row', { name: /EXP-002/ });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Export users');
  await expect(row).toContainText('Writing rows');
  await expect(row).toContainText('32 of 48 rows written');
  await row.getByRole('link', { name: 'EXP-002' }).click();
  await expect(page).toHaveURL(/\/jobs\/EXP-002$/);
  const cancel = page.locator('#cancel-job');
  await expect(cancel).toBeEnabled();
  await cancel.click();
  const question = page.getByRole('alertdialog');
  await expect(question).toContainText('Cancel pending work on EXP-002?');
  await expect(question).toContainText(
    '32 of 48 rows are written. The export stops at its next batch.',
  );
  await expect(question).toContainText('No file is written. No user changes.');
  await question.getByRole('button', { name: 'Stop the export' }).click();
  await expect
    .poll(() => campus.cancelRequests)
    .toEqual(['/api/jobs/EXP-002/cancel']);
  await expect(cancel).toHaveAttribute('aria-disabled', 'true');
  await expect(cancel).toHaveText('Cancellation requested');
});

test('keyboard focus stays in the dialog across start and Ready, announces status and shows visible contrast (S5-F2 F7)', async ({
  page,
}) => {
  const campus = await openUsers(page);
  await selectAll(page);
  await bulkButton(page).focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  await expect(menu.getByRole('menuitem', { name: 'Export' })).toBeFocused();
  await page.keyboard.press('Enter');
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  // Tab to the primary action, checking every stop stays in the dialog.
  let onPrimary = false;
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    expect(
      await panel.evaluate((element) =>
        element.contains(document.activeElement),
      ),
    ).toBe(true);
    const outline = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      const style = active ? getComputedStyle(active) : null;
      return {
        tag: active?.tagName ?? '',
        text: active?.textContent?.trim() ?? '',
        style: style?.outlineStyle ?? 'none',
        width: parseFloat(style?.outlineWidth ?? '0'),
      };
    });
    if (outline.tag === 'BUTTON' || outline.tag === 'A') {
      expect(outline.style, `${outline.text} focus outline style`).toBe(
        'solid',
      );
      expect(
        outline.width,
        `${outline.text} focus outline width`,
      ).toBeGreaterThanOrEqual(2);
    }
    if (outline.text === 'Export 6 users') {
      onPrimary = true;
      break;
    }
  }
  expect(onPrimary).toBe(true);
  const primary = await expectFocusIndicator(page);
  expect(primary.label?.contrast ?? 0).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({ path: `${shots}/07-start-focused-1440.png` });
  // Hover keeps the filled label at 4.5:1.
  const startButton = button(panel, 'Export 6 users');
  const box = (await startButton.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(120);
  const hovered = await expectFocusIndicator(page);
  expect(hovered.label?.contrast ?? 0).toBeGreaterThanOrEqual(4.5);
  // Start with Enter; focus stays inside and Escape closes immediately.
  await page.keyboard.press('Enter');
  await expect(panel).toContainText('Running');
  expect(
    await panel.evaluate((element) => element.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  expect(campus.exportPosts).toHaveLength(1);

  // Reopen, focus the running footer Close, and move to Ready through the live event.
  const reopened = await openExport(page, 'Export');
  await expect(reopened).toContainText('Running');
  await liveStreams(page).waitForOpen('/api/events');
  const close = reopened
    .locator('.export-actions')
    .getByRole('button', { name: 'Close', exact: true });
  await close.focus();
  await expect(close).toBeFocused();
  await expectFocusIndicator(page);
  campus.editReady = true;
  await liveStreams(page).send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: JOB_ID,
    displayId: 'EXP-001',
    revision: 5,
    requestedBy: PERSON.id,
  });
  await expect(reopened).toContainText('Ready');
  // The footer control disappears at Ready: focus must stay in the dialog immediately.
  expect(
    await reopened.evaluate((element) =>
      element.contains(document.activeElement),
    ),
  ).toBe(true);
  const status = await reopened.locator('[role="status"]').textContent();
  expect(status).toContain('Job EXP-001');
  expect(status).toContain('Ready');
  await page.screenshot({ path: `${shots}/08-edit-ready-1440.png` });
  // Escape works immediately after the live transition.
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);

  // Reopen the ready job and check every ready control keeps a visible focus outline.
  const ready = await openExport(page, 'Export');
  await expect(ready).toContainText('Ready');
  let sawDownload = false;
  let sawDone = false;
  for (let index = 0; index < 12 && (!sawDownload || !sawDone); index += 1) {
    if (index > 0) await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      const style = element ? getComputedStyle(element) : null;
      return {
        inside: !!element && !!element.closest('.export-dialog'),
        tag: element?.tagName ?? '',
        text: element?.textContent?.trim() ?? '',
        style: style?.outlineStyle ?? 'none',
        width: parseFloat(style?.outlineWidth ?? '0'),
      };
    });
    expect(state.inside, 'ready focus inside').toBe(true);
    if (state.tag === 'BUTTON' || state.tag === 'A') {
      expect(state.style, `${state.text} ready outline style`).toBe('solid');
      expect(
        state.width,
        `${state.text} ready outline width`,
      ).toBeGreaterThanOrEqual(2);
    }
    if (state.text === 'Download CSV') sawDownload = true;
    if (state.text === 'Done') sawDone = true;
  }
  expect(sawDownload).toBe(true);
  expect(sawDone).toBe(true);
  await expect(ready.locator('.file-name')).toHaveAttribute(
    'title',
    'users-for-editing-EXP-001.csv',
  );
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
});

test('narrow Help and file cards stay reachable without overlap in both themes (S5-F2 F8)', async ({
  page,
}) => {
  const campus = new ExportCampus();
  campus.grants = [...campus.grants, 'jobs:read'];
  await openUsers(page, campus);
  await selectAll(page);
  const centerHits = async (locator: Locator) =>
    locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return hit === element || element.contains(hit);
    });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      document.documentElement.setAttribute('data-theme', value);
    }, theme);
    await page.setViewportSize({ width: 1440, height: 900 });
    const wide = await openExport(page, 'Export');
    await page.screenshot({ path: `${shots}/09-setup-${theme}-1440.png` });
    await wide.locator('button[aria-controls="export-help"]').click();
    await page.screenshot({ path: `${shots}/10-help-${theme}-1440.png` });
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 800 });
    const panel = await openExport(page, 'Export');
    await page.screenshot({ path: `${shots}/11-setup-${theme}-320.png` });
    const helpButton = panel.locator('button[aria-controls="export-help"]');
    expect(await centerHits(helpButton)).toBe(true);
    await helpButton.focus();
    await page.keyboard.press('Enter');
    const help = panel.locator('app-device-export-help');
    await expect(help).toBeVisible();
    await page.screenshot({ path: `${shots}/12-help-export-${theme}-320.png` });
    const dialogBox = (await panel.boundingBox())!;
    const helpBox = (await help.boundingBox())!;
    expect(dialogBox.width).toBeLessThanOrEqual(304);
    expect(helpBox.width).toBeGreaterThan(250);
    expect(helpBox.x).toBeGreaterThanOrEqual(dialogBox.x);
    expect(helpBox.x + helpBox.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width + 0.5,
    );
    await expect(help).toContainText('Export and import help');
    await expect(help).toContainText(
      'Export writes one row per selected user.',
    );
    // Help topics and the dialog controls are reachable at 320.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const exportToggle = help.getByRole('radio', { name: 'Export' });
    const reportsToggle = help.getByRole('radio', { name: 'Reports' });
    await expect(exportToggle).toBeFocused();
    await expectFocusIndicator(page);
    await page.keyboard.press('ArrowRight');
    await expect(reportsToggle).toBeFocused();
    await expectFocusIndicator(page);
    expect(await centerHits(reportsToggle)).toBe(true);
    await page.keyboard.press('Space');
    await expect(help).toContainText(
      'Reports writes the visible grid columns of the selected users, in grid order.',
    );
    await page.screenshot({
      path: `${shots}/13-help-reports-${theme}-320.png`,
    });
    for (const control of [
      helpButton,
      panel.getByRole('button', { name: 'Close', exact: true }),
      button(panel, 'Cancel'),
      button(panel, 'Export 6 users'),
    ]) {
      expect(await centerHits(control)).toBe(true);
    }
    // No page overflow and the dialog scrolls internally.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // The narrow Jobs file cards keep both complete filenames and separate Ready from Download.
  campus.reportReady = true;
  campus.reportCanDownload = true;
  campus.editReady = true;
  campus.editCanDownload = true;
  const textRects = (scope: Locator, wanted: string) =>
    scope.evaluate((element, text) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        const value = node.textContent ?? '';
        const index = value.indexOf(text);
        if (index !== -1) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + text.length);
          return Array.from(range.getClientRects()).map((rect) => ({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          }));
        }
        node = walker.nextNode();
      }
      return [];
    }, wanted);
  const overlaps = (
    first: { x: number; y: number; width: number; height: number },
    second: { x: number; y: number; width: number; height: number },
  ) =>
    first.x < second.x + second.width &&
    second.x < first.x + first.width &&
    first.y < second.y + second.height &&
    second.y < first.y + first.height;
  for (const [displayId, filename] of [
    ['EXP-002', 'user-report-EXP-002.csv'],
    ['EXP-001', 'users-for-editing-EXP-001.csv'],
  ] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/jobs/${displayId}`);
    await expect(page.locator('.file-card')).toContainText(filename);
    await page.screenshot({
      path: `${shots}/14-jobs-ready-light-${displayId}-1440.png`,
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      await page.setViewportSize({ width: 320, height: 800 });
      await page.screenshot({
        path: `${shots}/15-jobs-ready-${theme}-${displayId}-320.png`,
      });
      const card = page.locator('.file-card');
      const name = card.locator('.file-name');
      const ready = card.locator('.status-chip');
      const link = card.locator('a[download]');
      await expect(link).toBeVisible();
      await expect(name).toHaveText(filename);
      await expect(name).toHaveAttribute('title', filename);
      const [nameRects, readyRects, linkRects] = await Promise.all([
        textRects(name, filename),
        textRects(ready, 'Ready'),
        textRects(link, 'Download CSV'),
      ]);
      for (const rects of [nameRects, readyRects, linkRects]) {
        expect(rects.length).toBeGreaterThan(0);
        for (const rect of rects) {
          expect(rect.width).toBeGreaterThan(0);
          expect(rect.height).toBeGreaterThan(0);
        }
      }
      for (const [left, right] of [
        [nameRects, readyRects],
        [readyRects, linkRects],
        [nameRects, linkRects],
      ] as const) {
        for (const first of left)
          for (const second of right)
            expect(overlaps(first, second)).toBe(false);
      }
      // Scroll the link into view before checking its hit target.
      await link.scrollIntoViewIfNeeded();
      expect(await centerHits(link)).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
    }
  }
});

async function startGridJobWithDetailGate(
  page: Page,
  purpose: 'edit' | 'report',
  holdCalls: readonly number[] = [1],
) {
  const displayId = purpose === 'report' ? 'EXP-002' : 'EXP-001';
  const state = { calls: 0, held: new Map<number, Route>() };
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path !== `/api/jobs/${displayId}` || route.request().method() !== 'GET')
      return route.fallback();
    state.calls += 1;
    if (holdCalls.includes(state.calls)) {
      state.held.set(state.calls, route);
      return;
    }
    return route.fulfill({
      json: detail({ displayId, purpose, ready: true, canDownload: false }),
    });
  });
  await selectAll(page);
  const panel = await openExport(
    page,
    purpose === 'report' ? 'Reports' : 'Export',
  );
  await button(
    panel,
    purpose === 'report' ? 'Create report' : 'Export 6 users',
  ).click();
  await expect(panel.getByRole('link', { name: displayId })).toHaveAttribute(
    'href',
    `/jobs/${displayId}`,
  );
  await expect.poll(() => state.held.has(1)).toBe(true);
  return { displayId, state, panel };
}

for (const purpose of ['edit', 'report'] as const) {
  test(`bare Users after the grid-started ${purpose} job shows no dialog or href and does not revalidate (S5-F2 F5)`, async ({
    page,
  }) => {
    const campus = await openUsers(page);
    const { displayId, state, panel } = await startGridJobWithDetailGate(
      page,
      purpose,
    );
    const filename =
      purpose === 'report'
        ? `user-report-${displayId}.csv`
        : `users-for-editing-${displayId}.csv`;
    const href = `/api/users/exports/${displayId}/file`;

    // Follow the real dialog job link to Jobs; its own read answers canDownload false.
    await panel.getByRole('link', { name: displayId }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${displayId}$`));
    const fileCard = page.locator('.file-card');
    await expect(fileCard).toContainText(filename);
    await expect(fileCard).toContainText('Ready');
    await expect(fileCard.locator('a[href]')).toHaveCount(0);
    expect(state.calls).toBe(2);

    // Release the earlier Users read with canDownload true, then navigate to bare Users.
    await state.held.get(1)!.fulfill({
      json: detail({ displayId, purpose, ready: true, canDownload: true }),
    });
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await expect(page).toHaveURL(/\/users$/);
    await expect(
      page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
    ).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(state.calls).toBe(2);
    await page.waitForTimeout(200);
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(state.calls).toBe(2);
    await page.screenshot({
      path: `${shots}/16-bare-users-after-return-${purpose}.png`,
    });

    // Explicit reopen reads the current detail (false) before showing a job or link.
    const reopened = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await expect.poll(() => state.calls).toBe(3);
    await expect(reopened).toContainText('Ready');
    await expect(reopened).toContainText(filename);
    await expect(reopened.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(campus.exportPosts).toHaveLength(1);
    expect(campus.downloads).toEqual([]);
    expect(campus.fileRequests).toEqual([]);
  });

  test(`Back to bare Users before the held ${purpose} detail answers opens no dialog and reopens through a current read (S5-F2 F5)`, async ({
    page,
  }) => {
    const campus = await openUsers(page);
    const { displayId, state, panel } = await startGridJobWithDetailGate(
      page,
      purpose,
      [1, 3],
    );
    const filename =
      purpose === 'report'
        ? `user-report-${displayId}.csv`
        : `users-for-editing-${displayId}.csv`;
    const href = `/api/users/exports/${displayId}/file`;

    await panel.getByRole('link', { name: displayId }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${displayId}$`));
    await expect(page.locator('.file-card')).toContainText(filename);
    await expect(page.locator('.file-card a[href]')).toHaveCount(0);
    expect(state.calls).toBe(2);

    // Back before the older Users answer arrives: no dialog and no late link.
    await page.goBack();
    await expect(page).toHaveURL(/\/users$/);
    await expect(
      page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
    ).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(state.calls).toBe(2);

    // Explicit reopen while the old read is pending shows a loading view and no link.
    const reopened = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await expect(reopened).toBeVisible();
    await expect(reopened.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(state.calls).toBe(2);

    // The stale true answer is ignored; the queued current read is issued instead.
    await state.held.get(1)!.fulfill({
      json: detail({ displayId, purpose, ready: true, canDownload: true }),
    });
    await expect.poll(() => state.calls).toBe(3);
    await expect.poll(() => state.held.has(3)).toBe(true);
    await expect(reopened.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    await expect(reopened).not.toContainText(filename);

    // The current read answers false: facts with no link.
    await state.held.get(3)!.fulfill({
      json: detail({ displayId, purpose, ready: true, canDownload: false }),
    });
    await expect(reopened).toContainText('Ready');
    await expect(reopened).toContainText(filename);
    await expect(reopened.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(campus.exportPosts).toHaveLength(1);
    expect(campus.downloads).toEqual([]);
    expect(campus.fileRequests).toEqual([]);
  });

  test(`an already Ready grid-started ${purpose} job does not reappear on bare Users after leaving and returning (S5-F2 F5)`, async ({
    page,
  }) => {
    const campus = new ExportCampus();
    campus.editReady = true;
    campus.reportReady = true;
    await openUsers(page, campus);
    const displayId = purpose === 'report' ? 'EXP-002' : 'EXP-001';
    const filename =
      purpose === 'report'
        ? `user-report-${displayId}.csv`
        : `users-for-editing-${displayId}.csv`;
    const href = `/api/users/exports/${displayId}/file`;
    await selectAll(page);
    const panel = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await button(
      panel,
      purpose === 'report' ? 'Create report' : 'Export 6 users',
    ).click();
    await expect(panel).toContainText('Ready');
    await expect(panel.locator(`a[href="${href}"]`)).toBeVisible();
    expect(campus.jobReads).toBe(1);

    // Jobs answers false for the same ready file.
    campus.editCanDownload = false;
    campus.reportCanDownload = false;
    await panel.getByRole('link', { name: displayId }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${displayId}$`));
    const fileCard = page.locator('.file-card');
    await expect(fileCard).toContainText(filename);
    await expect(fileCard).toContainText('Ready');
    await expect(fileCard.locator('a[href]')).toHaveCount(0);
    expect(campus.jobReads).toBe(2);

    // Bare Users after return shows no dialog or link and does not revalidate.
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await expect(page).toHaveURL(/\/users$/);
    await expect(
      page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
    ).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(campus.jobReads).toBe(2);
    await page.waitForTimeout(150);
    await expect(dialog(page)).toHaveCount(0);
    expect(campus.jobReads).toBe(2);

    // Explicit reopen reads current detail; false removes the old link.
    const reopened = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await expect(reopened).toContainText('Ready');
    await expect(reopened).toContainText(filename);
    await expect(reopened.locator('a[download]')).toHaveCount(0);
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
    expect(campus.jobReads).toBe(3);
    expect(campus.exportPosts).toHaveLength(1);
    expect(campus.downloads).toEqual([]);
    expect(campus.fileRequests).toEqual([]);
  });

  test(`header X and explicit reopen keep one held ${purpose} start and resume its accepted job (S5-F2 F4, F5)`, async ({
    page,
  }) => {
    const campus = await openUsers(page);
    const displayId = purpose === 'report' ? 'EXP-002' : 'EXP-001';
    const posts = { calls: 0, held: null as Route | null };
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (
        path === '/api/users/exports' &&
        route.request().method() === 'POST'
      ) {
        posts.calls += 1;
        if (posts.calls === 1) {
          posts.held = route;
          return;
        }
      }
      return route.fallback();
    });
    await selectAll(page);
    const panel = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await button(
      panel,
      purpose === 'report' ? 'Create report' : 'Export 6 users',
    ).click();
    await expect.poll(() => posts.held !== null).toBe(true);
    await expect(panel).toContainText('Starting the export…');

    // Real header X click while the start is held.
    await panel
      .locator('.export-tools')
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await expect(dialog(page)).toHaveCount(0);
    expect(posts.calls).toBe(1);

    // Reopen while the POST is held: the same start resumes, disabled, with no second POST.
    const reopened = await openExport(
      page,
      purpose === 'report' ? 'Reports' : 'Export',
    );
    await expect(reopened).toContainText('Starting the export…');
    const primary = reopened.locator('.export-actions button[mat-flat-button]');
    await expect(primary).toHaveText('Starting the export…');
    await expect(primary).toBeDisabled();
    await page.waitForTimeout(900);
    expect(posts.calls).toBe(1);

    // Releasing the single POST moves to its job.
    await posts.held!.fallback();
    await expect(
      reopened.getByRole('link', { name: displayId }),
    ).toHaveAttribute('href', `/jobs/${displayId}`);
    expect(posts.calls).toBe(1);
    expect(campus.exportPosts).toHaveLength(1);
    expect(campus.downloads).toEqual([]);
    expect(campus.fileRequests).toEqual([]);
    expect(campus.cancelRequests).toEqual([]);
  });
}

test('a bell job link lands on Users, Back clears the view and Forward reads current detail before a link (S5-F2 F5)', async ({
  page,
}) => {
  const campus = new ExportCampus();
  campus.grants = [...campus.grants, 'jobs:read'];
  campus.activityRunning = [
    summaryOf(detail({ displayId: 'EXP-001', purpose: 'edit', ready: false })),
  ];
  campus.editReady = true;
  campus.editCanDownload = true;
  await openUsers(page, campus);
  const reads = { calls: 0, held: null as Route | null };
  let holdNext = false;
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path !== '/api/jobs/EXP-001' || route.request().method() !== 'GET')
      return route.fallback();
    reads.calls += 1;
    if (holdNext) {
      holdNext = false;
      reads.held = route;
      return;
    }
    return route.fallback();
  });
  await page.getByRole('button', { name: /^Activity:/ }).click();
  const row = page.locator('a.row[href="/users?job=EXP-001"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Export users');
  await row.click();
  await expect(page).toHaveURL(/\/users\?job=EXP-001$/);
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Ready');
  const link = panel.locator('a[href="/api/users/exports/EXP-001/file"]');
  await expect(link).toBeVisible();
  expect(reads.calls).toBe(1);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);

  // Back clears the landing view; bare Users shows no dialog or link.
  await page.goBack();
  await expect(page).toHaveURL(/\/users$/);
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('a[download]')).toHaveCount(0);
  await expect(
    page.locator('a[href="/api/users/exports/EXP-001/file"]'),
  ).toHaveCount(0);
  expect(reads.calls).toBe(1);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);

  // Forward holds its read; no dialog or link until the current detail answers.
  holdNext = true;
  campus.editCanDownload = false;
  await page.goForward();
  await expect(page).toHaveURL(/\/users\?job=EXP-001$/);
  await expect.poll(() => reads.calls).toBe(2);
  await expect.poll(() => reads.held !== null).toBe(true);
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('a[download]')).toHaveCount(0);
  await expect(
    page.locator('a[href="/api/users/exports/EXP-001/file"]'),
  ).toHaveCount(0);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
  await reads.held!.fulfill({
    json: detail({
      displayId: 'EXP-001',
      purpose: 'edit',
      ready: true,
      canDownload: false,
    }),
  });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Ready');
  await expect(panel).toContainText('users-for-editing-EXP-001.csv');
  await expect(panel.locator('a[download]')).toHaveCount(0);
  await expect(
    page.locator('a[href="/api/users/exports/EXP-001/file"]'),
  ).toHaveCount(0);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);

  // Closing the landed job removes only its own query.
  await button(panel, 'Done').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/users$/);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
});

test('closing a landed job keeps other Users query parameters (S5-F2 F5)', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.editReady = true;
  await page.goto('/users?keep=1&job=EXP-001');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  const panel = dialog(page);
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Ready');
  await button(panel, 'Done').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/users\?keep=1$/);
  expect(campus.downloads).toEqual([]);
  expect(campus.fileRequests).toEqual([]);
});
