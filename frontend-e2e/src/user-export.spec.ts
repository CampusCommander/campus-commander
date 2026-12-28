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
  type UserRow,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { settleMenu } from './menu-settling';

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
  fileRequests: string[] = [];
  editReady = false;
  reportReady = true;
  reportCanDownload: boolean | undefined = true;
  refuseNext = false;
  failNext = false;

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

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    this.paths.push(path);
    if (path === '/api/google/drive') this.driveReads += 1;
    if (path.includes('/cancel')) {
      this.cancelRequests.push(path);
      return route.fulfill({ status: 200, json: {} });
    }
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
      if (this.failNext) {
        this.failNext = false;
        return json({ reason: 'selection-expired' }, 409);
      }
      if (this.refuseNext) {
        this.refuseNext = false;
        return json({ reason: 'selection-expired' }, 409);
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
    if (path === '/api/jobs/EXP-001') {
      this.jobReads += 1;
      return json(
        detail({
          displayId: 'EXP-001',
          purpose: 'edit',
          ready: this.editReady,
          canDownload: true,
        }),
      );
    }
    if (path === '/api/jobs/EXP-002') {
      this.jobReads += 1;
      return json(
        detail({
          displayId: 'EXP-002',
          purpose: 'report',
          ready: this.reportReady,
          canDownload: this.reportCanDownload,
        }),
      );
    }
    if (path === '/api/users/exports/EXP-001/file') {
      this.fileRequests.push(path);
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
      this.fileRequests.push(path);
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
    if (path === '/api/jobs/activity') return json({ summary: null });
    if (path.startsWith('/api/jobs/EXP-')) return json({}, 404);
    return json({}, 404);
  }
}

const bulkButton = (page: Page) =>
  page.getByRole('button', { name: 'Bulk Actions', exact: true });

async function openUsers(page: Page, campus = new ExportCampus()) {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  return campus;
}

async function selectAll(page: Page): Promise<void> {
  await page.locator('.lgr-ssrm-selection-footer__select-all').click();
  await expect(
    page.getByRole('button', { name: 'Show All Selected (6)' }),
  ).toBeVisible();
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
  await selectAll(page);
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
    tabId: campus.exportPosts[0]!.tabId,
    purpose: 'edit',
    sort: { field: 'fullName', direction: 'asc' },
    columns: [],
  });
  expect(campus.exportPosts[0]!.tabId).toMatch(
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
  expect(campus.fileRequests).toEqual([]);
  await page.screenshot({ path: `${shots}/03-edit-ready.png` });
  const downloadPromise = page.waitForEvent('download');
  await link.click();
  const download = await downloadPromise;
  expect(new URL(download.url()).pathname).toBe(
    '/api/users/exports/EXP-001/file',
  );
  await button(dialog(page), 'Done').click();
  await expect(dialog(page)).toHaveCount(0);
  // A new Export opens a fresh setup; no automatic resend happened.
  const fresh = await openExport(page, 'Export');
  await expect(
    fresh.getByRole('heading', { name: 'Export users', level: 2 }),
  ).toBeVisible();
  await expect(button(fresh, 'Cancel')).toBeVisible();
  expect(campus.exportPosts).toHaveLength(1);
});

test('a report sends the visible grid columns in order, shows the pending no-file facts with false canDownload, and downloads only on click', async ({
  page,
}) => {
  const campus = await openUsers(page);
  campus.reportCanDownload = false;
  await selectAll(page);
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
  expect(campus.fileRequests).toEqual([]);
  expect(campus.exportPosts).toHaveLength(1);
  expect(campus.exportPosts[0]!.body).toStrictEqual({
    gridId: 'users',
    tabId: campus.exportPosts[0]!.tabId,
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
  expect(campus.fileRequests).toEqual([]);
  const downloadPromise = page.waitForEvent('download');
  await link.click();
  const download = await downloadPromise;
  expect(new URL(download.url()).pathname).toBe(
    '/api/users/exports/EXP-002/file',
  );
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
  await expect(help.locator('mat-button-toggle')).toHaveCount(2);
  await expect(help).toContainText('Export and import help');
  await expect(help).toContainText('Reports');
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
  ]);
  for (const item of await menu.getByRole('menuitem').all()) {
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute(
      'aria-describedby',
      /bulk-(export|report)-reason/,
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
  expect(campus.fileRequests).toEqual([]);
});
