import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams, liveStreams } from './live-streams';

test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
const observedAt = '2026-12-17T15:00:00.000Z';
const clock = new Date('2026-12-17T15:00:00.000Z');
const maya = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Maya Chen',
};
const alex = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Alex Rivera',
};
const priya = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  displayName: 'Priya Nair',
};
const commander = {
  id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
  displayName: 'Campus Commander',
};
const evidenceDir =
  process.env['SCHEDULE_EVIDENCE_DIR'] ??
  path.join(process.cwd(), 'dist/e2e-evidence/jobs-schedule-pages');

const activeSchedule = {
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
  createdBy: maya,
  changedBy: maya,
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42,
  },
  canManage: true,
  lastRun: {
    number: 2,
    status: 'completed-with-errors',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  },
};

const pausedSchedule = {
  ...activeSchedule,
  scheduleId: '22222222-2222-4222-8222-222222222222',
  displayId: 'SCH-006',
  status: 'paused',
  enabled: false,
  nextRunAt: null,
  createdBy: alex,
  changedBy: alex,
  pausedBy: alex,
  pausedAt: '2026-12-12T13:30:00.000Z',
  createdAt: '2026-12-01T14:00:00.000Z',
  changedAt: '2026-12-12T13:30:00.000Z',
  job: {
    displayId: 'UPD-010',
    action: 'update-device-annotations',
    entityType: 'device',
    targetCount: 18,
  },
  canManage: false,
  lastRun: {
    number: 1,
    status: 'completed',
    createdAt: '2026-12-08T11:00:00.000Z',
    startedAt: '2026-12-08T11:00:00.000Z',
    finishedAt: '2026-12-08T11:04:00.000Z',
  },
};

const endedSchedule = {
  ...activeSchedule,
  scheduleId: '33333333-3333-4333-8333-333333333333',
  displayId: 'SCH-003',
  status: 'ended',
  enabled: false,
  nextRunAt: null,
  endDate: '2026-11-30',
  job: {
    displayId: 'CMD-104',
    action: 'powerwash-devices',
    entityType: 'device',
    targetCount: 12,
  },
  canManage: false,
  lastRun: null,
};

const systemSchedule = {
  scheduleId: '44444444-4444-4444-8444-444444444444',
  displayId: 'SCH-001',
  system: true,
  status: 'active',
  enabled: true,
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '02:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-18T07:00:00.000Z',
  createdAt: '2026-12-01T05:00:00.000Z',
  changedAt: '2026-12-01T05:00:00.000Z',
  createdBy: commander,
  changedBy: commander,
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'REF-231',
    action: 'refresh-inventory',
    entityType: 'device',
    targetCount: null,
  },
  canManage: false,
  lastRun: {
    number: 17,
    status: 'completed',
    createdAt: '2026-12-17T07:00:00.000Z',
    startedAt: '2026-12-17T07:00:00.000Z',
    finishedAt: '2026-12-17T07:14:00.000Z',
  },
};

const scheduledJob = {
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'CMD-118',
  revision: 2,
  action: 'reboot-devices',
  status: 'completed',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 42 },
  schedule: { displayId: 'SCH-004' },
  requestedBy: maya,
  createdAt: '2026-12-11T11:00:00.000Z',
  startedAt: '2026-12-11T11:00:00.000Z',
  finishedAt: '2026-12-11T11:09:00.000Z',
  progress: {
    total: 42,
    succeeded: 40,
    failed: 2,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
};

const plainJob = {
  jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 1,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: maya,
  createdAt: '2026-12-17T13:00:00.000Z',
  startedAt: '2026-12-17T13:00:00.000Z',
  finishedAt: null,
  progress: {
    total: 48,
    succeeded: 20,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 28,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
};

const executions = [
  {
    number: 2,
    trigger: 'schedule',
    status: 'completed-with-errors',
    progress: activeSchedule.job && {
      total: 42,
      succeeded: 40,
      failed: 2,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    failure: null,
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  },
  {
    number: 1,
    trigger: 'schedule',
    status: 'completed',
    progress: {
      total: 42,
      succeeded: 42,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    failure: null,
    createdAt: '2026-11-27T11:00:00.000Z',
    startedAt: '2026-11-27T11:00:00.000Z',
    finishedAt: '2026-11-27T11:07:00.000Z',
  },
];

const targets = Array.from({ length: 42 }, (_, index) => ({
  deviceId: `device-${index + 1}`,
  serialNumber:
    index === 41 ? null : `FX2A7KQ${String(index + 1).padStart(3, '0')}`,
  orgUnitPath: index === 41 ? null : '/Students/Grade 4/Cart 3',
}));

interface GrantScope {
  kind: string;
  customerId?: string;
  schoolId?: string;
}

interface Grant {
  action: string;
  scope: GrantScope;
}

const grants = (actions: string[]): Grant[] =>
  actions.map((action) => ({
    action,
    scope: { kind: 'district', customerId },
  }));

interface MockOptions {
  viewer?: { id: string; displayName: string };
  grants?: Grant[];
  own?: boolean;
  schedules?: typeof allSchedules;
  canManage?: boolean;
  writes?: 'ok' | 'pause-forbidden' | 'delete-protected';
  delay?: number;
}

const allSchedules = [
  activeSchedule,
  pausedSchedule,
  endedSchedule,
  systemSchedule,
];

interface ScheduleWrite {
  path: string;
  body: unknown;
}

async function mockApi(page: Page, options: MockOptions = {}) {
  await installLiveStreams(page);
  const viewer = options.viewer ?? maya;
  const viewerGrants =
    options.grants ?? grants(['jobs:read', 'devices:read', 'devices:write']);
  const state = {
    schedules: (options.schedules ?? allSchedules).map((schedule) => ({
      ...schedule,
      ...(options.canManage === undefined
        ? {}
        : { canManage: options.canManage }),
    })),
    writes: [] as ScheduleWrite[],
    scheduleQueries: [] as string[],
    jobsReads: 0,
    emptyNext: false,
    failListOnce: false,
    failPause: options.writes === 'pause-forbidden',
    failDelete: options.writes === 'delete-protected',
    targetsCursor: null as string | null,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    const method = request.method();
    if (routePath === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (routePath === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: viewer.id,
            displayName: viewer.displayName,
            permissionVersion: 1,
            permissions: [],
            grants: viewerGrants,
            assetCoverage: viewerGrants
              .filter((grant) =>
                [
                  'devices:read',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (routePath === '/api/jobs/requesters')
      return route.fulfill({ json: { requesters: [maya, alex] } });
    if (routePath === '/api/jobs' && method === 'GET') {
      state.jobsReads++;
      const rows = [scheduledJob, plainJob];
      return route.fulfill({
        json: {
          jobs: options.own
            ? rows.filter((job) => job.displayId === 'CMD-118')
            : rows,
          matching: options.own ? 1 : 2,
          nextCursor: null,
          observedAt,
        },
      });
    }
    if (routePath === '/api/job-schedules' && method === 'GET') {
      state.scheduleQueries.push(url.search);
      if (options.delay)
        await new Promise((resolve) => setTimeout(resolve, options.delay));
      if (state.failListOnce) {
        state.failListOnce = false;
        return route.fulfill({ status: 500, json: {} });
      }
      let rows = state.schedules;
      if (options.own)
        rows = rows.filter((schedule) => schedule.createdBy.id === viewer.id);
      const status = url.searchParams.get('status');
      if (status)
        rows = rows.filter((schedule) =>
          status.split(',').includes(schedule.status),
        );
      const createdBy = url.searchParams.get('createdBy');
      if (createdBy)
        rows = rows.filter((schedule) => schedule.createdBy.id === createdBy);
      if (state.emptyNext) {
        rows = [];
        state.emptyNext = false;
      }
      return route.fulfill({
        json: {
          schedules: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt,
        },
      });
    }
    const scheduleMatch = /^\/api\/job-schedules\/(SCH-\d+)$/.exec(routePath);
    if (scheduleMatch && method === 'GET') {
      const found = state.schedules.find(
        (schedule) => schedule.displayId === scheduleMatch[1],
      );
      return route.fulfill({
        status: found ? 200 : 404,
        json: found ? { schedule: found } : { error: 'schedule-not-found' },
      });
    }
    const writeMatch =
      /^\/api\/jobs\/(CMD-\d+)\/schedule\/(change|pause|resume|delete)$/.exec(
        routePath,
      );
    if (writeMatch && method === 'POST') {
      const action = writeMatch[2];
      const body = request.postDataJSON();
      state.writes.push({ path: routePath, body });
      const schedule = state.schedules.find(
        (row) => row.job.displayId === writeMatch[1],
      );
      if (!schedule)
        return route.fulfill({
          status: 404,
          json: { reason: 'job-not-found' },
        });
      if (action === 'pause') {
        if (state.failPause) {
          state.failPause = false;
          return route.fulfill({ status: 403, json: { reason: 'forbidden' } });
        }
        schedule.status = 'paused';
        schedule.enabled = false;
        schedule.nextRunAt = null;
        schedule.pausedBy = viewer;
        schedule.pausedAt = '2026-12-17T15:01:00.000Z';
        schedule.changedAt = '2026-12-17T15:01:00.000Z';
        return route.fulfill({ json: { schedule } });
      }
      if (action === 'resume') {
        schedule.status = 'active';
        schedule.enabled = true;
        schedule.nextRunAt = '2026-12-25T11:00:00.000Z';
        schedule.pausedBy = null;
        schedule.pausedAt = null;
        schedule.changedAt = '2026-12-17T15:02:00.000Z';
        return route.fulfill({ json: { schedule } });
      }
      if (action === 'change') {
        const update = body as Record<string, unknown>;
        if (typeof update['frequency'] === 'string')
          schedule.frequency = update['frequency'] as typeof schedule.frequency;
        if (typeof update['runTime'] === 'string')
          schedule.runTime = update['runTime'];
        if (typeof update['timeZone'] === 'string')
          schedule.timeZone = update['timeZone'];
        if (typeof update['startDate'] === 'string')
          schedule.startDate = update['startDate'];
        if (Array.isArray(update['weekdays']))
          schedule.weekdays = update['weekdays'] as number[];
        if (typeof update['weekInterval'] === 'number')
          schedule.weekInterval = update['weekInterval'];
        schedule.changedAt = '2026-12-17T15:03:00.000Z';
        schedule.changedBy = viewer;
        return route.fulfill({ json: { schedule } });
      }
      if (action === 'delete') {
        if (state.failDelete) {
          state.failDelete = false;
          return route.fulfill({
            status: 409,
            json: { reason: 'schedule-protected' },
          });
        }
        state.schedules = state.schedules.filter(
          (row) => row.scheduleId !== schedule.scheduleId,
        );
        return route.fulfill({ json: { schedule: null } });
      }
    }
    const executionsMatch = /^\/api\/jobs\/(CMD-\d+)\/executions$/.exec(
      routePath,
    );
    if (executionsMatch && method === 'GET')
      return route.fulfill({
        json: {
          executions,
          matching: executions.length,
          nextCursor: null,
          observedAt,
        },
      });
    const targetsMatch = /^\/api\/jobs\/(CMD-\d+)\/targets$/.exec(routePath);
    if (targetsMatch && method === 'GET') {
      const cursor = url.searchParams.get('cursor');
      const start = cursor === 'page-2' ? 5 : 0;
      const slice = targets.slice(start, start + 5);
      return route.fulfill({
        json: {
          targets: slice,
          matching: 42,
          nextCursor: start === 0 ? 'page-2' : null,
        },
      });
    }
    if (routePath === '/api/customer/time-zone')
      return route.fulfill({
        json: {
          timeZone: {
            customerId,
            timeZone: 'America/New_York',
            isDefault: true,
            revision: 0,
            lastRequestId: null,
            savedAt: null,
          },
        },
      });
    if (routePath === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    return route.fulfill({ json: {} });
  });
  return state;
}

async function shot(page: Page, name: string, fullPage = true) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(evidenceDir, name),
    fullPage,
    animations: 'disabled',
    caret: 'hide',
  });
}

async function expectNoAxeViolations(page: Page, selector?: string) {
  let builder = new AxeBuilder({ page }).exclude('.cdk-overlay-container');
  if (selector) builder = builder.include(selector);
  const results = await builder.analyze();
  expect(results.violations).toEqual([]);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);
  await page.evaluate(() => document.fonts.ready);
}

async function commitField(input: Locator, value: string) {
  await input.fill(value);
  await input.press('Tab');
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(clock);
});

test.describe('Jobs Schedules', () => {
  test('Schedules tab grid, own view, filters, and empty state', async ({
    page,
  }) => {
    const state = await mockApi(page);
    await page.goto('/jobs?view=schedules');
    await expect(
      page.getByRole('heading', { name: 'Jobs', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.subtitle')).toHaveText(
      'District activity · Updates, commands, imports and exports',
    );
    await expect(page.locator('#schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('#jobs-tab')).toHaveAttribute(
      'aria-selected',
      'false',
    );
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(4);
    const headers = page.locator('.schedules-table thead th');
    await expect(headers).toHaveText([
      'Schedule',
      'Repeats',
      'Next run',
      'Last run',
      'Status',
      'Created by',
    ]);
    const activeRow = rows.filter({ hasText: 'SCH-004' });
    await expect(activeRow).toContainText('Reboot devices · 42 devices');
    await expect(activeRow).toContainText(
      'Every other Friday at 6:00 AM Eastern',
    );
    await expect(activeRow).toContainText('Starting Nov 27, 2026');
    await expect(activeRow).toContainText('Fri, Dec 25');
    await expect(activeRow).toContainText('6:00 AM');
    await expect(activeRow).toContainText('Completed with errors');
    await expect(activeRow).toContainText('CMD-118 · Dec 11');
    await expect(activeRow).toContainText('Active');
    await expect(activeRow).toContainText('Maya Chen');
    await expect(activeRow.locator('a.details')).toHaveAttribute(
      'href',
      '/jobs/schedules/SCH-004',
    );
    await expect(activeRow.locator('.last-run-line a')).toHaveAttribute(
      'href',
      '/jobs/CMD-118',
    );
    const pausedRow = rows.filter({ hasText: 'SCH-006' });
    await expect(pausedRow).toContainText('Paused');
    await expect(pausedRow).toContainText('Paused by Alex Rivera, Dec 12');
    await expect(pausedRow.locator('td').nth(2)).toHaveText('None');
    const endedRow = rows.filter({ hasText: 'SCH-003' });
    await expect(endedRow).toContainText('Ended');
    await expect(endedRow).toContainText('End date Nov 30, 2026');
    await expect(endedRow).toContainText('No runs yet');
    const systemRow = rows.filter({ hasText: 'SCH-001' });
    await expect(systemRow).toContainText('Refresh inventory · All devices');
    await expect(systemRow).toContainText('Campus Commander');
    await expect(systemRow).toContainText('Job settings');
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '4 schedules',
    );
    await expect(page.locator('.grid-footer .footer-rows')).toHaveText(
      '1–4 of 4',
    );
    await expectNoAxeViolations(page);
    await shot(page, '04-schedules-tab-light.png');
    await setTheme(page, 'dark');
    await shot(page, '04-schedules-tab-dark.png');
    await setTheme(page, 'light');

    // Status filter through the filter editor.
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .fill('Status');
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .press('Enter');
    await page.getByLabel('Paused').check();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(state.scheduleQueries.at(-1)).toContain('status=paused');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('SCH-006');
    await expect(
      page.getByRole('button', { name: 'Remove filter Status: Paused' }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Remove filter Status: Paused' })
      .click();
    await expect(rows).toHaveCount(4);

    // No match state after a filtered read returns no rows.
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .fill('Status');
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .press('Enter');
    await page.getByLabel('Ended').check();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(rows).toHaveCount(1);
    state.emptyNext = true;
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(
      page.getByText('No schedules match these filters'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).first().click();
    await expect(rows).toHaveCount(4);

    // Own view: the subtitle changes and the server returns only own rows.
    await page.unroute('**/api/**');
    await mockApi(page, {
      viewer: maya,
      own: true,
      grants: grants(['users:read']),
    });
    await page.reload();
    await expect(page.locator('.subtitle')).toHaveText(
      'Your activity · Jobs and schedules that you started',
    );
    await expect(rows).toHaveCount(2);
    await expect(page.locator('.schedules-table')).not.toContainText('SCH-006');
    await expect(page.locator('.schedules-table')).not.toContainText('SCH-001');
    await shot(page, '05-schedules-tab-own-only-light.png');
    await expectNoAxeViolations(page);
  });

  test('shows a Central Time schedule in its schedule zone under America/New_York', async ({
    page,
  }) => {
    const central = {
      ...activeSchedule,
      scheduleId: '55555555-5555-4555-8555-555555555555',
      displayId: 'SCH-009',
      timeZone: 'America/Chicago',
      nextRunAt: '2026-12-25T12:00:00.000Z',
    };
    await mockApi(page, { schedules: [central] });
    await page.goto('/jobs?view=schedules');
    const row = page.locator('.schedules-table tbody tr');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('SCH-009');
    await expect(row).toContainText('6:00 AM');
    await expect(row).not.toContainText('7:00 AM');
    await row.locator('a.details').click();
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-009' }),
    ).toBeVisible();
    await expect(page.locator('#schedule-summary-title')).toContainText(
      'Central Time',
    );
    await expect(
      page.locator('.next-runs li > span:last-child').first(),
    ).toHaveText('Fri, Dec 25, 2026 · 6:00 AM');
    await expect(page.locator('.next-runs')).not.toContainText('7:00 AM');
  });

  test('Back to schedules returns to the Schedules tab with its filters', async ({
    page,
  }) => {
    const state = await mockApi(page);
    await page.goto('/jobs?view=schedules');
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(4);
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .fill('Status');
    await page
      .locator('app-schedule-filter')
      .getByRole('combobox')
      .press('Enter');
    await page.getByLabel('Paused').check();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('SCH-006');
    await rows.first().locator('a.details').click();
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-006' }),
    ).toBeVisible();
    await page.locator('#schedule-back').click();
    await expect(page).toHaveURL(/\/jobs\?view=schedules$/);
    await expect(page.locator('#schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(
      page.getByRole('button', { name: 'Remove filter Status: Paused' }),
    ).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('SCH-006');
    expect(state.scheduleQueries.at(-1)).toContain('status=paused');
  });

  test('a job-changed frame rereads the Schedules page once', async ({
    page,
  }) => {
    const state = await mockApi(page);
    const streams = liveStreams(page);
    await page.goto('/jobs?view=schedules');
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(4);
    await streams.waitForOpen('/api/events');
    const readsBefore = state.scheduleQueries.length;
    await streams.send('/api/events', 'job-changed', {
      type: 'job-changed',
      jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
      displayId: 'CMD-118',
      revision: 3,
      requestedBy: maya.id,
    });
    await expect
      .poll(() => state.scheduleQueries.length, { timeout: 5000 })
      .toBe(readsBefore + 1);
    await page.waitForTimeout(300);
    expect(state.scheduleQueries.length).toBe(readsBefore + 1);
  });

  test('Jobs tab Requested by links to the schedule page and keeps job rows', async ({
    page,
  }) => {
    const state = await mockApi(page);
    await page.goto('/jobs');
    const rows = page.locator('.jobs-table tbody tr');
    await expect(rows).toHaveCount(2);
    const scheduledRow = rows.filter({ hasText: 'CMD-118' });
    const scheduleLink = scheduledRow.getByRole('link', {
      name: 'Schedule SCH-004',
      exact: true,
    });
    await expect(scheduleLink).toBeVisible();
    await expect(scheduleLink).toHaveAttribute(
      'href',
      '/jobs/schedules/SCH-004',
    );
    await expect(
      scheduledRow.locator('.schedule-line .material-symbols-outlined'),
    ).toHaveText('event_repeat');
    await expect(
      rows.filter({ hasText: 'UPD-014' }).locator('.schedule-line'),
    ).toHaveCount(0);
    await shot(page, '03-jobs-tab-scheduled-run-light.png');
    await expectNoAxeViolations(page);
    await scheduleLink.click();
    await expect(page).toHaveURL(/\/jobs\/schedules\/SCH-004$/);
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    expect(state.schedules.length).toBe(4);
    await page.locator('#schedule-back').click();
    await expect(page).toHaveURL(/\/jobs\?view=schedules$/);
    await expect(page.locator('#schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.schedules-table tbody tr')).toHaveCount(4);
  });

  test('schedule page shows runs, paginated devices, edits timing, pauses, resumes, and deletes', async ({
    page,
  }) => {
    const state = await mockApi(page);
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(page.locator('.subtitle')).toHaveText(
      'Reboot devices · 42 devices',
    );
    await expect(page.locator('#schedule-back')).toHaveText(
      'Back to schedules',
    );
    await expect(page.locator('#schedule-back')).toHaveAttribute(
      'href',
      '/jobs?view=schedules',
    );
    await expect(page.locator('#schedule-summary-title')).toHaveText(
      'Every other Friday at 6:00 AM Eastern Time, starting Nov 27, 2026',
    );
    await expect(page.locator('.identity-meta')).toHaveText(
      'Created by Maya Chen, Nov 20, 2026 · No end date · Runs as Maya Chen',
    );
    await expect(page.locator('.identity .status-chip')).toHaveText('Active');
    const nextRuns = page.locator('.next-runs li > span:last-child');
    await expect(nextRuns).toHaveText([
      'Fri, Dec 25, 2026 · 6:00 AM',
      'Fri, Jan 8, 2027 · 6:00 AM',
      'Fri, Jan 22, 2027 · 6:00 AM',
    ]);
    await expect(page.locator('.next-note')).toHaveText(
      'Each run checks these devices and the permissions of Maya Chen again before it starts.',
    );
    const targetRows = page.locator('.targets-table tbody tr');
    await expect(targetRows).toHaveCount(5);
    await expect(page.locator('.targets-footer .range')).toHaveText(
      '1–5 of 42',
    );
    await expect(page.locator('.targets-table')).toContainText('FX2A7KQ001');
    await expect(page.locator('.targets-table')).toContainText(
      '/Students/Grade 4/Cart 3',
    );
    await expect(page.locator('.targets-table')).not.toContainText(
      'FX2A7KQ011',
    );
    await page.getByRole('button', { name: 'Next devices page' }).click();
    await expect(page.locator('.targets-table')).toContainText('FX2A7KQ006');
    await expect(page.locator('.targets-footer .range')).toHaveText(
      '6–10 of 42',
    );
    await page.getByRole('button', { name: 'Previous devices page' }).click();
    await expect(page.locator('.targets-table')).toContainText('FX2A7KQ001');

    const runRows = page.locator('.runs-table tbody tr');
    await expect(runRows).toHaveCount(2);
    await expect(runRows.first()).toContainText('Run 2');
    await expect(runRows.first()).toContainText('CMD-118 · Reboot devices');
    await expect(runRows.first()).toContainText('Completed with errors');
    await expect(runRows.first()).toContainText('40 of 42 complete');
    await expect(runRows.first().locator('a.details')).toHaveAttribute(
      'href',
      '/jobs/CMD-118',
    );
    await expect(page.locator('.runs-section .footer-count')).toHaveText(
      '2 runs',
    );
    await expectNoAxeViolations(page);
    await shot(page, '06-schedule-page-light.png');
    await setTheme(page, 'dark');
    await expectNoAxeViolations(page);
    await shot(page, '06-schedule-page-dark.png');
    await setTheme(page, 'light');

    // Pause without a confirmation, then Resume without one.
    await page.locator('#schedule-toggle').click();
    await expect(page.locator('.identity .status-chip')).toHaveText('Paused');
    await expect(page.locator('#schedule-toggle')).toContainText(
      'Resume schedule',
    );
    await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
    expect(state.writes.at(-1)).toEqual({
      path: '/api/jobs/CMD-118/schedule/pause',
      body: {},
    });
    await page.locator('#schedule-toggle').click();
    await expect(page.locator('.identity .status-chip')).toHaveText('Active');
    await expect(page.locator('#schedule-toggle')).toContainText(
      'Pause schedule',
    );
    expect(state.writes.at(-1)).toEqual({
      path: '/api/jobs/CMD-118/schedule/resume',
      body: {},
    });

    // Edit timing through the shared schedule form.
    await page.locator('#schedule-edit').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole('heading', { name: 'Edit schedule' }),
    ).toBeVisible();
    await expect(sheet.locator('.subtitle')).toHaveText(
      'SCH-004 · Reboot devices · 42 devices',
    );
    await expect(sheet.locator('.intro')).toHaveText(
      'Change when this schedule runs. To change the devices or the command, delete this schedule and create a new one.',
    );
    const form = sheet.locator('app-schedule-form');
    await expect(form.getByRole('combobox', { name: 'Repeats' })).toContainText(
      'Every week',
    );
    await expect(
      form.getByRole('combobox', { name: 'Time', exact: true }),
    ).toHaveValue('6:00 AM');
    await expect(
      form.getByRole('textbox', { name: 'Start date', exact: true }),
    ).toHaveValue('Nov 27, 2026');
    await expect(form.locator('app-time-zone-field')).toContainText(
      'New York · organization default',
    );
    await shot(page, '07-edit-schedule-light.png', false);
    await setTheme(page, 'dark');
    await shot(page, '07-edit-schedule-dark.png', false);
    await setTheme(page, 'light');
    await commitField(
      form.getByRole('combobox', { name: 'Time', exact: true }),
      '7:00 AM',
    );
    await sheet.getByRole('button', { name: 'Save schedule' }).click();
    await expect(sheet).toHaveCount(0);
    expect(state.writes.at(-1)?.path).toBe('/api/jobs/CMD-118/schedule/change');
    expect(state.writes.at(-1)?.body).toEqual({
      frequency: 'weekly',
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
      weekdays: [5],
      weekInterval: 2,
    });
    await expect(page.locator('#schedule-summary-title')).toHaveText(
      'Every other Friday at 7:00 AM Eastern Time, starting Nov 27, 2026',
    );
    await expect(page.locator('#schedule-edit')).toBeFocused();

    // Delete: outlined trigger opens the filled destructive confirmation.
    await page.locator('#schedule-delete').click();
    const dialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('Delete schedule SCH-004?');
    await expect(dialog).toContainText(
      'Every other Friday at 7:00 AM Eastern Time · Reboot 42 devices.',
    );
    await expect(dialog).toContainText(
      'Future runs stop. The job CMD-118 and its 2 runs stay on the Jobs page.',
    );
    await shot(page, '08-delete-schedule-light.png', false);
    await setTheme(page, 'dark');
    await shot(page, '08-delete-schedule-dark.png', false);
    await setTheme(page, 'light');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('#schedule-delete')).toBeFocused();
    await page.locator('#schedule-delete').click();
    await dialog.getByRole('button', { name: 'Delete schedule' }).click();
    await expect(page).toHaveURL(/\/jobs\?view=schedules$/);
    expect(state.writes.at(-1)).toEqual({
      path: '/api/jobs/CMD-118/schedule/delete',
      body: {},
    });
    await expect(page.locator('#schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.schedules-table tbody tr')).toHaveCount(3);
    await expect(page.locator('.schedules-table')).not.toContainText('SCH-004');
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '3 schedules',
    );
  });

  test('Enter on Pause schedule keeps focus on the toggle and a second Enter resumes', async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    const toggle = page.locator('#schedule-toggle');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.identity .status-chip')).toHaveText('Paused');
    await expect(toggle).toContainText('Resume schedule');
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.identity .status-chip')).toHaveText('Active');
    await expect(toggle).toContainText('Pause schedule');
    await expect(toggle).toBeFocused();
  });

  test('a confirmed delete focuses the Schedules tab on the Jobs page', async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await page.locator('#schedule-delete').click();
    const dialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Delete schedule' }).click();
    await expect(page).toHaveURL(/\/jobs\?view=schedules$/);
    await expect(page.locator('#schedules-tab')).toBeFocused();
  });

  test('a non-manager sees the manage note and no controls; a system schedule has no Delete', async ({
    page,
  }) => {
    await mockApi(page, {
      viewer: priya,
      grants: grants(['jobs:read', 'devices:read']),
      canManage: false,
    });
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(page.locator('.manage-note')).toHaveText(
      'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.',
    );
    await expect(page.locator('#schedule-toggle')).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toHaveCount(0);
    await expect(page.locator('#schedule-delete')).toHaveCount(0);
    await expectNoAxeViolations(page);
    await page.unroute('**/api/**');

    await mockApi(page, {
      viewer: priya,
      canManage: true,
      grants: [
        { action: 'jobs:read', scope: { kind: 'district', customerId } },
        {
          action: 'platform-users:manage',
          scope: { kind: 'platform' },
        },
      ],
    });
    await page.goto('/jobs/schedules/SCH-001');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-001' }),
    ).toBeVisible();
    await expect(page.locator('#schedule-toggle')).toBeVisible();
    await expect(page.locator('#schedule-edit')).toBeVisible();
    await expect(page.locator('#schedule-delete')).toHaveCount(0);
    await expect(page.locator('.scope-text')).toHaveText(
      'Every device in Google',
    );
    await expect(page.locator('.targets-table')).toHaveCount(0);
    await expect(page.getByText('Created by Campus Commander')).toBeVisible();
    await page.locator('#schedule-edit').click();
    const sheet = page.locator('.bulk-sheet');
    await expect(sheet.locator('.subtitle')).toHaveText(
      'SCH-001 · Full device sync · All devices',
    );
    await expect(sheet).toContainText(
      'Change when Campus Commander reads every device from Google.',
    );
    await expect(sheet).not.toContainText('End date');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);
    await expectNoAxeViolations(page);
  });

  test('shows refusals: pause 403 keeps the schedule and delete 409 keeps the dialog', async ({
    page,
  }) => {
    const state = await mockApi(page, { writes: 'pause-forbidden' });
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await page.locator('#schedule-toggle').click();
    await expect(page.getByRole('alert')).toHaveText(
      'You can no longer change this schedule.',
    );
    await expect(page.locator('.identity .status-chip')).toHaveText('Active');
    await expect(page.locator('#schedule-toggle')).toContainText(
      'Pause schedule',
    );
    expect(state.writes.at(-1)?.path).toBe('/api/jobs/CMD-118/schedule/pause');

    state.failDelete = true;
    await page.locator('#schedule-delete').click();
    const dialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Delete schedule' }).click();
    await expect(dialog.locator('.delete-error')).toHaveText(
      'This schedule cannot be deleted.',
    );
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/jobs\/schedules\/SCH-004$/);
  });

  test('shows the loading state, then stale state with Refresh rereading schedules', async ({
    page,
  }) => {
    const state = await mockApi(page, { delay: 700 });
    await page.goto('/jobs?view=schedules');
    await expect(
      page.getByRole('heading', { name: 'Loading schedules' }),
    ).toBeVisible();
    await expect(page.locator('.footer-count')).toHaveText('Loading schedules');
    await expect(
      page.getByText('Retrieving schedules and their next runs.'),
    ).toBeVisible();
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(4);
    state.failListOnce = true;
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByText('Schedule state is stale')).toBeVisible();
    await expect(rows).toHaveCount(4);
    await page
      .locator('.banner')
      .getByRole('button', { name: 'Refresh' })
      .click();
    await expect(page.getByText('Schedule state is stale')).toHaveCount(0);
  });

  test('wraps the Schedules tab and schedule page at 320 px without page overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await mockApi(page);
    await page.goto('/jobs?view=schedules');
    await expect(page.locator('.schedules-table tbody tr')).toHaveCount(4);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
    await page.locator('#schedule-edit').click();
    await expect(
      page.getByRole('dialog', { name: 'Edit schedule' }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('#schedule-edit')).toBeFocused();
    await page.locator('#schedule-delete').click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
  });

  test('shows the empty Schedules tab', async ({ page }) => {
    await mockApi(page, { schedules: [] });
    await page.goto('/jobs?view=schedules');
    await expect(page.getByText('No schedules yet')).toBeVisible();
    await expect(
      page.getByText('Choose Repeat on a schedule when you start a job.'),
    ).toBeVisible();
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '0 schedules',
    );
    await expect(page.locator('.grid-footer .footer-rows')).toHaveText(
      '0 of 0',
    );
  });

  test('shows the missing schedule page and the unavailable schedules list', async ({
    page,
  }) => {
    await installLiveStreams(page);
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/application')
        return route.fulfill({
          json: {
            phase: 3,
            authenticationConfigured: true,
            version: 'development',
            build: 'client-review',
          },
        });
      if (url.pathname === '/api/auth/session')
        return route.fulfill({
          json: {
            identity: {
              id: maya.id,
              displayName: maya.displayName,
              permissionVersion: 1,
              permissions: [],
              grants: grants(['jobs:read', 'devices:read']),
              assetCoverage: [
                { action: 'jobs:read', coverage: 'all' },
                { action: 'devices:read', coverage: 'all' },
              ],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'a'.repeat(64),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      if (url.pathname === '/api/job-schedules/SCH-999')
        return route.fulfill({
          status: 404,
          json: { error: 'schedule-not-found' },
        });
      if (url.pathname === '/api/jobs') return route.abort();
      if (url.pathname === '/api/job-schedules') return route.abort();
      if (url.pathname === '/api/customer')
        return route.fulfill({ json: { customer: null } });
      return route.fulfill({ json: {} });
    });
    await page.goto('/jobs/schedules/SCH-999');
    await expect(page.getByText('Schedule not found')).toBeVisible();
    await expect(
      page.getByText('This schedule does not exist or was removed.'),
    ).toBeVisible();
    await page.goto('/jobs?view=schedules');
    await expect(page.getByRole('alert')).toHaveText(
      'Schedule state is unavailable.',
    );
  });
});

test.describe('Review fixes: held answers, invalid acknowledgments, live clocks, modality', () => {
  test('an invalid save acknowledgment keeps the draft and a retry saves', async ({
    page,
  }) => {
    await mockApi(page);
    let malformed = true;
    await page.route('**/api/jobs/CMD-118/schedule/change', async (route) => {
      if (malformed) {
        malformed = false;
        return route.fulfill({
          status: 200,
          json: { schedule: { displayId: 'SCH-004' } },
        });
      }
      return route.fallback();
    });
    await page.goto('/jobs/schedules/SCH-004');
    await page.locator('#schedule-edit').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    const time = sheet.getByRole('combobox', { name: 'Time', exact: true });
    await commitField(time, '7:00 AM');
    await sheet.getByRole('button', { name: 'Save schedule' }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.edit-error')).toContainText(
      'We have not received a save confirmation.',
    );
    await expect(time).toHaveValue('7:00 AM');
    await expect(page.locator('#schedule-summary-title')).toHaveText(
      'Every other Friday at 6:00 AM Eastern Time, starting Nov 27, 2026',
    );
    await sheet.getByRole('button', { name: 'Save schedule' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('#schedule-summary-title')).toHaveText(
      'Every other Friday at 7:00 AM Eastern Time, starting Nov 27, 2026',
    );
    await expect(page.locator('#schedule-edit')).toBeFocused();
  });

  test('a held delete answer after Browser Back leaves the replacement page intact', async ({
    page,
  }) => {
    await mockApi(page);
    let heldRoute: Route | null = null;
    let decide!: (value: { status: number; json: unknown }) => void;
    await page.route('**/api/jobs/CMD-118/schedule/delete', async (route) => {
      heldRoute = route;
      const decision = await new Promise<{ status: number; json: unknown }>(
        (resolve) => {
          decide = resolve;
        },
      );
      await route.fulfill({ status: decision.status, json: decision.json });
    });
    await page.goto('/jobs');
    const jobsRows = page.locator('.jobs-table tbody tr');
    const scheduleLink = jobsRows
      .filter({ hasText: 'CMD-118' })
      .getByRole('link', { name: 'Schedule SCH-004' });
    await scheduleLink.click();
    await expect(page).toHaveURL(/\/jobs\/schedules\/SCH-004$/);
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await page.locator('#schedule-delete').click();
    const dialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await dialog.getByRole('button', { name: 'Delete schedule' }).click();
    await expect.poll(() => heldRoute !== null).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(/\/jobs$/);
    await expect(jobsRows.filter({ hasText: 'CMD-118' })).toBeVisible();
    await scheduleLink.click();
    await expect(page).toHaveURL(/\/jobs\/schedules\/SCH-004$/);
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    const toggle = page.locator('#schedule-toggle');
    await expect(toggle).toContainText('Pause schedule');
    decide({ status: 200, json: { schedule: null } });
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/jobs\/schedules\/SCH-004$/);
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(toggle).toContainText('Pause schedule');
    await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
  });

  test('a live reread after the clock advances recalculates next runs', async ({
    page,
  }) => {
    const state = await mockApi(page);
    const streams = liveStreams(page);
    await page.goto('/jobs/schedules/SCH-004');
    const nextRuns = page.locator('.next-runs li > span:last-child');
    await expect(nextRuns.first()).toHaveText('Fri, Dec 25, 2026 · 6:00 AM');
    await streams.waitForOpen('/api/events');
    await page.clock.setFixedTime(new Date('2026-12-26T12:00:00.000Z'));
    const active = state.schedules.find(
      (schedule) => schedule.displayId === 'SCH-004',
    );
    expect(active).toBeTruthy();
    if (active) active.nextRunAt = '2027-01-08T11:00:00.000Z';
    await streams.send('/api/events', 'job-changed', {
      type: 'job-changed',
      jobId: scheduledJob.jobId,
      displayId: 'CMD-118',
      revision: 3,
      requestedBy: maya.id,
    });
    await expect(nextRuns.first()).toHaveText('Fri, Jan 8, 2027 · 6:00 AM');
    await expect(page.locator('.next-runs')).not.toContainText('Dec 25, 2026');
    await expect(page.locator('.next-runs')).toContainText('6:00 AM');
  });

  test('edit sheet is a desktop sheet and a modal sheet below 600 px', async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto('/jobs/schedules/SCH-004');
    await page.locator('#schedule-edit').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    const scrim = page.locator('app-schedule-edit-sheet .sheet-scrim');
    await expect(sheet).toBeVisible();
    await expect(sheet).not.toHaveAttribute('aria-modal', 'true');
    await expect(scrim).not.toHaveClass(/is-visible/);
    const close = sheet.getByRole('button', { name: 'Close' });
    await close.focus();
    await page.keyboard.press('Shift+Tab');
    const insideDesktop = await page.evaluate(() => {
      const frame = document.querySelector(
        'app-schedule-edit-sheet .bulk-sheet',
      );
      return !!(frame?.contains(document.activeElement) ?? false);
    });
    expect(insideDesktop).toBe(false);

    await page.setViewportSize({ width: 420, height: 900 });
    await expect(sheet).toHaveAttribute('aria-modal', 'true');
    await expect(sheet).toHaveClass(/is-modal/);
    await expect(scrim).toHaveClass(/is-visible/);
    await close.focus();
    await page.waitForTimeout(50);
    await page.keyboard.press('Shift+Tab');
    const insideNarrow = await page.evaluate(() => {
      const frame = document.querySelector(
        'app-schedule-edit-sheet .bulk-sheet',
      );
      return !!(frame?.contains(document.activeElement) ?? false);
    });
    expect(insideNarrow).toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toBeFocused();
  });
});

const approvedCustomerId = 'C04x7k2qp';
const approvedClock = new Date('2026-12-13T15:15:00.000Z');
const approvedObservedAt = '2026-12-13T15:15:00.000Z';
const morgan = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  displayName: 'Morgan Reyes',
};
const dana = {
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  displayName: 'Dana Whitfield',
};
const lee = {
  id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  displayName: 'Lee Okafor',
};
const platformAdminGrants: Grant[] = [
  {
    action: 'devices:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  {
    action: 'users:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  {
    action: 'jobs:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  {
    action: 'jobs:manage',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  {
    action: 'job-settings:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  {
    action: 'schools:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
  { action: 'platform-users:manage', scope: { kind: 'platform' } },
];
const devicesReaderGrants: Grant[] = [
  {
    action: 'devices:read',
    scope: { kind: 'district', customerId: approvedCustomerId },
  },
];

const approvedSchedule = (overrides: Record<string, unknown> = {}) => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  displayId: 'SCH-004',
  system: false,
  status: 'active',
  enabled: true,
  frequency: 'weekly',
  weekdays: [5] as number[] | null,
  weekInterval: 2 as number | null,
  monthEdge: null as 'first' | 'last' | null,
  monthWeekday: null as number | null,
  monthWeekdayPosition: null as string | null,
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-11-27',
  endDate: null as string | null,
  pausedReason: null as 'permission-changed' | null,
  lastSkip: null,
  nextRunAt: '2026-12-25T11:00:00.000Z' as string | null,
  createdAt: '2026-11-20T15:00:00.000Z',
  changedAt: '2026-11-20T15:00:00.000Z',
  createdBy: dana,
  changedBy: dana,
  pausedBy: null as { id: string; displayName: string } | null,
  pausedAt: null as string | null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42 as number | null,
  },
  canManage: true,
  lastRun: {
    number: 2,
    status: 'completed-with-errors',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  } as {
    number: number;
    status: string;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
  } | null,
  ...overrides,
});

const approvedSchedules = [
  approvedSchedule({
    scheduleId: '44444444-4444-4444-8444-444444444444',
    displayId: 'SCH-001',
    system: true,
    frequency: 'daily',
    weekdays: null,
    weekInterval: null,
    runTime: '02:00',
    startDate: '2026-12-01',
    nextRunAt: '2026-12-14T07:00:00.000Z',
    createdAt: '2026-12-01T05:00:00.000Z',
    changedAt: '2026-12-01T05:00:00.000Z',
    createdBy: commander,
    changedBy: commander,
    job: {
      displayId: 'REF-231',
      action: 'refresh-inventory',
      entityType: 'device',
      targetCount: null,
    },
    canManage: false,
    lastRun: {
      number: 13,
      status: 'completed',
      createdAt: '2026-12-13T07:00:00.000Z',
      startedAt: '2026-12-13T07:00:00.000Z',
      finishedAt: '2026-12-13T07:14:00.000Z',
    },
  }),
  approvedSchedule({
    scheduleId: '55555555-5555-4555-8555-555555555555',
    displayId: 'SCH-002',
    system: true,
    frequency: 'daily',
    weekdays: null,
    weekInterval: null,
    runTime: '03:00',
    startDate: '2026-12-01',
    nextRunAt: '2026-12-14T08:00:00.000Z',
    createdAt: '2026-12-01T06:00:00.000Z',
    changedAt: '2026-12-01T06:00:00.000Z',
    createdBy: commander,
    changedBy: commander,
    job: {
      displayId: 'REF-232',
      action: 'refresh-inventory',
      entityType: 'user',
      targetCount: null,
    },
    canManage: false,
    lastRun: {
      number: 13,
      status: 'completed',
      createdAt: '2026-12-13T08:00:00.000Z',
      startedAt: '2026-12-13T08:00:00.000Z',
      finishedAt: '2026-12-13T08:06:00.000Z',
    },
  }),
  approvedSchedule({
    scheduleId: '66666666-6666-4666-8666-666666666666',
    displayId: 'SCH-003',
    weekInterval: 1,
    runTime: '07:00',
    startDate: '2026-11-06',
    nextRunAt: '2026-12-18T12:00:00.000Z',
    createdAt: '2026-11-06T12:00:00.000Z',
    changedAt: '2026-11-06T12:00:00.000Z',
    createdBy: morgan,
    changedBy: morgan,
    job: {
      displayId: 'EXP-044',
      action: 'export-devices',
      entityType: 'device',
      targetCount: 1208,
    },
    canManage: false,
    lastRun: {
      number: 6,
      status: 'completed',
      createdAt: '2026-12-11T12:00:00.000Z',
      startedAt: '2026-12-11T12:00:00.000Z',
      finishedAt: '2026-12-11T12:01:00.000Z',
    },
  }),
  approvedSchedule(),
  approvedSchedule({
    scheduleId: '77777777-7777-4777-8777-777777777777',
    displayId: 'SCH-006',
    frequency: 'monthly-weekday',
    weekdays: null,
    weekInterval: null,
    monthWeekday: 7,
    monthWeekdayPosition: '5',
    runTime: '05:00',
    timeZone: 'America/Chicago',
    startDate: '2026-12-07',
    nextRunAt: '2027-01-31T11:00:00.000Z',
    createdAt: '2026-12-07T11:00:00.000Z',
    changedAt: '2026-12-07T11:00:00.000Z',
    createdBy: dana,
    changedBy: dana,
    job: {
      displayId: 'CMD-076',
      action: 'reboot-devices',
      entityType: 'device',
      targetCount: 18,
    },
    canManage: false,
    lastRun: null,
  }),
  approvedSchedule({
    scheduleId: '88888888-8888-4888-8888-888888888888',
    displayId: 'SCH-005',
    status: 'paused',
    enabled: false,
    frequency: 'monthly-day',
    weekdays: null,
    weekInterval: null,
    monthEdge: 'last',
    runTime: '20:00',
    startDate: '2026-10-01',
    nextRunAt: null,
    createdAt: '2026-10-01T12:00:00.000Z',
    changedAt: '2026-12-02T15:00:00.000Z',
    createdBy: priya,
    changedBy: priya,
    pausedBy: priya,
    pausedAt: '2026-12-02T15:00:00.000Z',
    job: {
      displayId: 'UPD-090',
      action: 'update-device-annotations',
      entityType: 'device',
      targetCount: 310,
    },
    canManage: false,
    lastRun: {
      number: 2,
      status: 'completed',
      createdAt: '2026-12-01T01:00:00.000Z',
      startedAt: '2026-12-01T01:00:00.000Z',
      finishedAt: '2026-12-01T01:05:00.000Z',
    },
  }),
  approvedSchedule({
    scheduleId: '99999999-9999-4999-8999-999999999999',
    displayId: 'SCH-007',
    status: 'paused',
    enabled: false,
    frequency: 'monthly-day',
    weekdays: null,
    weekInterval: null,
    monthEdge: 'first',
    runTime: '06:00',
    startDate: '2026-09-01',
    pausedReason: 'permission-changed',
    nextRunAt: null,
    createdAt: '2026-09-01T10:00:00.000Z',
    changedAt: '2026-12-05T10:00:00.000Z',
    createdBy: lee,
    changedBy: lee,
    job: {
      displayId: 'EXP-031',
      action: 'export-devices',
      entityType: 'device',
      targetCount: 96,
    },
    canManage: false,
    lastRun: {
      number: 3,
      status: 'completed',
      createdAt: '2026-12-01T11:00:00.000Z',
      startedAt: '2026-12-01T11:00:00.000Z',
      finishedAt: '2026-12-01T11:01:00.000Z',
    },
  }),
  approvedSchedule({
    scheduleId: '12121212-1212-4121-8121-121212121212',
    displayId: 'SCH-008',
    status: 'ended',
    enabled: false,
    frequency: 'monthly-weekday',
    weekdays: null,
    weekInterval: null,
    monthWeekday: 3,
    monthWeekdayPosition: '2',
    startDate: '2026-08-01',
    endDate: '2026-11-30',
    nextRunAt: null,
    createdAt: '2026-08-01T10:00:00.000Z',
    changedAt: '2026-11-11T11:03:00.000Z',
    createdBy: morgan,
    changedBy: morgan,
    job: {
      displayId: 'CMD-102',
      action: 'reboot-devices',
      entityType: 'device',
      targetCount: 64,
    },
    canManage: false,
    lastRun: {
      number: 4,
      status: 'completed',
      createdAt: '2026-11-11T11:00:00.000Z',
      startedAt: '2026-11-11T11:00:00.000Z',
      finishedAt: '2026-11-11T11:03:00.000Z',
    },
  }),
];

const approvedProgress = (
  total: number | null,
  succeeded: number,
  failed = 0,
  pending: number | null = total === null
    ? null
    : Math.max(0, total - succeeded - failed),
) => ({
  total,
  succeeded,
  failed,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  pending,
});

const approvedJob = (fields: {
  displayId: string;
  jobId: string;
  revision: number;
  action: string;
  status: string;
  entityType: string;
  scope: { kind: string; deviceCount: number | null };
  requestedBy: { id: string; displayName: string };
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  progress: ReturnType<typeof approvedProgress>;
  scheduleDisplayId?: string;
}) => ({
  jobId: fields.jobId,
  displayId: fields.displayId,
  revision: fields.revision,
  action: fields.action,
  status: fields.status,
  entityType: fields.entityType,
  scope: fields.scope,
  ...(fields.scheduleDisplayId
    ? { schedule: { displayId: fields.scheduleDisplayId } }
    : {}),
  requestedBy: fields.requestedBy,
  createdAt: fields.createdAt,
  startedAt: fields.startedAt,
  finishedAt: fields.finishedAt,
  progress: fields.progress,
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
});

const approvedJobs = [
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000001',
    displayId: 'UPD-096',
    revision: 2,
    action: 'update-device-annotations',
    status: 'running',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 310 },
    requestedBy: priya,
    createdAt: '2026-12-13T14:40:00.000Z',
    startedAt: '2026-12-13T14:40:00.000Z',
    finishedAt: null,
    progress: approvedProgress(310, 120, 0),
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000002',
    displayId: 'REF-232',
    revision: 2,
    action: 'refresh-inventory',
    status: 'completed',
    entityType: 'user',
    scope: { kind: 'all-devices', deviceCount: null },
    requestedBy: commander,
    createdAt: '2026-12-13T08:00:00.000Z',
    startedAt: '2026-12-13T08:00:00.000Z',
    finishedAt: '2026-12-13T08:06:00.000Z',
    progress: approvedProgress(null, 12604),
    scheduleDisplayId: 'SCH-002',
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000003',
    displayId: 'REF-231',
    revision: 2,
    action: 'refresh-inventory',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'all-devices', deviceCount: null },
    requestedBy: commander,
    createdAt: '2026-12-13T07:00:00.000Z',
    startedAt: '2026-12-13T07:00:00.000Z',
    finishedAt: '2026-12-13T07:14:00.000Z',
    progress: approvedProgress(null, 48210),
    scheduleDisplayId: 'SCH-001',
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000004',
    displayId: 'CMD-121',
    revision: 2,
    action: 'reboot-devices',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 6 },
    requestedBy: dana,
    createdAt: '2026-12-12T21:05:00.000Z',
    startedAt: '2026-12-12T21:05:00.000Z',
    finishedAt: '2026-12-12T21:08:00.000Z',
    progress: approvedProgress(6, 6),
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000005',
    displayId: 'EXP-044',
    revision: 2,
    action: 'export-devices',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'rows', deviceCount: 1208 },
    requestedBy: morgan,
    createdAt: '2026-12-11T12:00:00.000Z',
    startedAt: '2026-12-11T12:00:00.000Z',
    finishedAt: '2026-12-11T12:01:00.000Z',
    progress: approvedProgress(1208, 1208),
    scheduleDisplayId: 'SCH-003',
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000006',
    displayId: 'CMD-118',
    revision: 2,
    action: 'reboot-devices',
    status: 'completed-with-errors',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 42 },
    requestedBy: dana,
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
    progress: approvedProgress(42, 40, 2),
    scheduleDisplayId: 'SCH-004',
  }),
  approvedJob({
    jobId: '10000000-0000-4000-8000-000000000007',
    displayId: 'UPD-095',
    revision: 2,
    action: 'update-device-annotations',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 18 },
    requestedBy: morgan,
    createdAt: '2026-12-10T18:22:00.000Z',
    startedAt: '2026-12-10T18:22:00.000Z',
    finishedAt: '2026-12-10T18:24:00.000Z',
    progress: approvedProgress(18, 18),
  }),
];

const approvedSerials = [
  'FX2A7KQ1',
  'FX2A8LM4',
  'FX2B0NP7',
  'FX2B3QR2',
  'FX2C1ST5',
];
const approvedTargets = Array.from({ length: 42 }, (_, index) => ({
  deviceId: `approved-device-${index + 1}`,
  serialNumber:
    approvedSerials[index] ?? `FX2D${String(index + 1).padStart(5, '0')}`,
  orgUnitPath: '/Students/Grade 4/Cart 3',
}));

async function mockApprovedFixture(
  page: Page,
  options: {
    viewer?: { id: string; displayName: string };
    grants?: Grant[];
    own?: boolean;
    permissions?: string[];
  } = {},
) {
  await installLiveStreams(page);
  const viewer = options.viewer ?? morgan;
  const viewerGrants = options.grants ?? platformAdminGrants;
  const viewerPermissions = options.permissions ?? ['diagnostics:read'];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    if (routePath === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: '0.9.0',
          build: '2026.12.13',
        },
      });
    if (routePath === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: viewer.id,
            displayName: viewer.displayName,
            permissionVersion: 1,
            permissions: viewerPermissions,
            grants: viewerGrants,
            assetCoverage: viewerGrants
              .filter((grant) =>
                [
                  'devices:read',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (routePath === '/api/diagnostics')
      return route.fulfill({
        json: {
          status: 'ready',
          observedAt: approvedObservedAt,
          checks: [{ name: 'PostgreSQL', status: 'ready' }],
        },
      });
    if (routePath === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
            customerId: approvedCustomerId,
            primaryDomain: 'lakeview.example.org',
            settings: { displayName: 'Lakeview Unified' },
            revision: 1,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: '2026-11-01T00:00:00.000Z',
              settingsConfirmedAt: null,
              lastGoogleObservationAt: '2026-11-01T00:00:00.000Z',
            },
          },
        },
      });
    if (routePath === '/api/customer/time-zone')
      return route.fulfill({
        json: {
          timeZone: {
            customerId: approvedCustomerId,
            timeZone: 'America/New_York',
            isDefault: true,
            revision: 0,
            lastRequestId: null,
            savedAt: null,
          },
        },
      });
    if (routePath === '/api/jobs/requesters')
      return route.fulfill({
        json: { requesters: [morgan, dana, priya, lee] },
      });
    if (routePath === '/api/jobs' && request.method() === 'GET') {
      const rows = options.own
        ? approvedJobs.filter((job) => job.requestedBy.id === viewer.id)
        : approvedJobs;
      return route.fulfill({
        json: {
          jobs: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt: approvedObservedAt,
        },
      });
    }
    if (routePath === '/api/job-schedules' && request.method() === 'GET') {
      let rows = approvedSchedules;
      if (options.own)
        rows = rows.filter((schedule) => schedule.createdBy.id === viewer.id);
      const status = url.searchParams.get('status');
      if (status)
        rows = rows.filter((schedule) =>
          status.split(',').includes(schedule.status),
        );
      const createdBy = url.searchParams.get('createdBy');
      if (createdBy)
        rows = rows.filter((schedule) => schedule.createdBy.id === createdBy);
      return route.fulfill({
        json: {
          schedules: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt: approvedObservedAt,
        },
      });
    }
    const scheduleMatch = /^\/api\/job-schedules\/(SCH-\d+)$/.exec(routePath);
    if (scheduleMatch && request.method() === 'GET') {
      const found = approvedSchedules.find(
        (schedule) => schedule.displayId === scheduleMatch[1],
      );
      return route.fulfill({
        status: found ? 200 : 404,
        json: found ? { schedule: found } : { error: 'schedule-not-found' },
      });
    }
    if (routePath === '/api/jobs/CMD-118/executions')
      return route.fulfill({
        json: {
          executions,
          matching: executions.length,
          nextCursor: null,
          observedAt: approvedObservedAt,
        },
      });
    if (routePath === '/api/jobs/CMD-118/targets') {
      const cursor = url.searchParams.get('cursor');
      const start = cursor === 'page-2' ? 5 : 0;
      const slice = approvedTargets.slice(start, start + 5);
      return route.fulfill({
        json: {
          targets: slice,
          matching: 42,
          nextCursor: start === 0 ? 'page-2' : null,
        },
      });
    }
    return route.fulfill({ json: {} });
  });
}

async function viewportShot(page: Page, name: string) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(evidenceDir, name),
    fullPage: false,
    animations: 'disabled',
    caret: 'hide',
  });
}

test.describe('Approved schedule fixtures at 1440x900', () => {
  test('04 Schedules tab full view with the approved Platform Admin persona', async ({
    page,
  }) => {
    await page.clock.setFixedTime(approvedClock);
    await mockApprovedFixture(page);
    await page.goto('/jobs?view=schedules');
    await expect(
      page.getByRole('heading', { name: 'Jobs', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.subtitle')).toHaveText(
      'District activity · Updates, commands, imports and exports',
    );
    await expect(
      page.getByText('Morgan Reyes', { exact: true }).first(),
    ).toBeVisible();
    await expect(page.locator('.customer-identity')).toContainText(
      'Lakeview Unified',
    );
    await expect(
      page.getByRole('link', { name: 'Platform access' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Diagnostics' })).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Access assignments' }),
    ).toBeVisible();
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(8);
    const expectations = [
      [
        'SCH-001',
        'Refresh inventory · All devices',
        'Every day at 2:00 AM Eastern',
        'Mon, Dec 14',
        'REF-231 · Dec 13',
        'Campus Commander',
        'Job settings',
      ],
      [
        'SCH-002',
        'Refresh inventory · All users',
        'Every day at 3:00 AM Eastern',
        'Mon, Dec 14',
        'REF-232 · Dec 13',
        'Campus Commander',
        'Job settings',
      ],
      [
        'SCH-003',
        'Export devices · 1,208 devices',
        'Every Friday at 7:00 AM Eastern',
        'Fri, Dec 18',
        'EXP-044 · Dec 11',
        'Morgan Reyes',
        'Active',
      ],
      [
        'SCH-004',
        'Reboot devices · 42 devices',
        'Every other Friday at 6:00 AM Eastern',
        'Fri, Dec 25',
        'CMD-118 · Dec 11',
        'Dana Whitfield',
        'Active',
      ],
      [
        'SCH-006',
        'Reboot devices · 18 devices',
        'Every 5th Sunday of the month at 5:00 AM Central',
        'Sun, Jan 31',
        'No runs yet',
        'Dana Whitfield',
        'Active',
      ],
      [
        'SCH-005',
        'Update device annotations · 310 devices',
        'On the last day of each month at 8:00 PM Eastern',
        'None',
        'UPD-090 · Nov 30',
        'Paused by Priya Nair, Dec 2',
        'Priya Nair',
      ],
      [
        'SCH-007',
        'Export devices · 96 devices',
        'On the first day of each month at 6:00 AM Eastern',
        'None',
        'EXP-031 · Dec 1',
        'Lee Okafor no longer has permission',
        'Lee Okafor',
      ],
      [
        'SCH-008',
        'Reboot devices · 64 devices',
        'Every 2nd Wednesday of the month at 6:00 AM Eastern',
        'None',
        'CMD-102 · Nov 11',
        'End date Nov 30, 2026',
        'Morgan Reyes',
      ],
    ];
    for (const [index, values] of expectations.entries()) {
      for (const value of values)
        await expect(rows.nth(index)).toContainText(value);
    }
    await expect(rows.nth(4)).toContainText('Starting Dec 7, 2026');
    await expect(rows.nth(7)).toContainText(
      'Starting Aug 1, 2026 · until Nov 30, 2026',
    );
    await expect(
      page.getByRole('button', { name: 'Add a filter' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '8 schedules',
    );
    await expect(page.locator('.grid-footer .footer-rows')).toHaveText(
      '1–8 of 8',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '04-schedules-tab-light.png');
    await setTheme(page, 'dark');
    await viewportShot(page, '04-schedules-tab-dark.png');
    await setTheme(page, 'light');
    await shot(page, '04-schedules-tab-light-scroll.png');
  });

  test('05 Schedules tab own view with the approved Devices reader persona', async ({
    page,
  }) => {
    await page.clock.setFixedTime(approvedClock);
    await mockApprovedFixture(page, {
      viewer: dana,
      grants: devicesReaderGrants,
      own: true,
      permissions: [],
    });
    await page.goto('/jobs?view=schedules');
    await expect(page.locator('.subtitle')).toHaveText(
      'Your activity · Jobs and schedules that you started',
    );
    await expect(
      page.getByText('Dana Whitfield', { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Fleet Status', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Jobs', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Your account', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Users', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: 'Platform access' }),
    ).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Diagnostics' })).toHaveCount(
      0,
    );
    const rows = page.locator('.schedules-table tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('SCH-004');
    await expect(rows.nth(0)).toContainText('Dana Whitfield');
    await expect(rows.nth(1)).toContainText('SCH-006');
    await expect(rows.nth(1)).toContainText('Dana Whitfield');
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '2 schedules',
    );
    await expect(page.locator('.grid-footer .footer-rows')).toHaveText(
      '1–2 of 2',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '05-schedules-tab-own-only-light.png');
  });

  test('06-08 schedule page, edit sheet, and delete dialog for the approved creator', async ({
    page,
  }) => {
    await page.clock.setFixedTime(approvedClock);
    await mockApprovedFixture(page, {
      viewer: dana,
      grants: devicesReaderGrants,
      permissions: [],
    });
    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(page.locator('.subtitle')).toHaveText(
      'Reboot devices · 42 devices',
    );
    await expect(page.locator('#schedule-summary-title')).toHaveText(
      'Every other Friday at 6:00 AM Eastern Time, starting Nov 27, 2026',
    );
    await expect(page.locator('.identity-meta')).toHaveText(
      'Created by Dana Whitfield, Nov 20, 2026 · No end date · Runs as Dana Whitfield',
    );
    await expect(page.locator('#schedule-toggle')).toContainText(
      'Pause schedule',
    );
    await expect(page.locator('#schedule-edit')).toContainText('Edit schedule');
    await expect(page.locator('#schedule-delete')).toContainText(
      'Delete schedule',
    );
    await expect(page.locator('.next-runs li > span:last-child')).toHaveText([
      'Fri, Dec 25, 2026 · 6:00 AM',
      'Fri, Jan 8, 2027 · 6:00 AM',
      'Fri, Jan 22, 2027 · 6:00 AM',
    ]);
    await expect(page.locator('.next-note')).toHaveText(
      'Each run checks these devices and the permissions of Dana Whitfield again before it starts.',
    );
    const targetRows = page.locator('.targets-table tbody tr');
    await expect(targetRows).toHaveCount(5);
    for (const serial of approvedSerials)
      await expect(page.locator('.targets-table')).toContainText(serial);
    await expect(page.locator('.targets-footer .range')).toHaveText(
      '1–5 of 42',
    );
    await expect(page.locator('.runs-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.runs-table tbody tr').first()).toContainText(
      'Run 2',
    );
    await expect(page.locator('.runs-table tbody tr').first()).toContainText(
      'CMD-118 · Reboot devices',
    );
    await expect(page.locator('.runs-table tbody tr').first()).toContainText(
      'Completed with errors',
    );
    await expect(page.locator('.runs-table tbody tr').first()).toContainText(
      '40 of 42 complete',
    );
    await expect(page.locator('.runs-section .footer-count')).toHaveText(
      '2 runs',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '06-schedule-page-light.png');
    await setTheme(page, 'dark');
    await viewportShot(page, '06-schedule-page-dark.png');
    await setTheme(page, 'light');
    await shot(page, '06-schedule-page-light-scroll.png');

    await page.locator('#schedule-edit').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole('heading', { name: 'Edit schedule' }),
    ).toBeVisible();
    await expect(sheet.locator('.subtitle')).toHaveText(
      'SCH-004 · Reboot devices · 42 devices',
    );
    await expect(sheet.locator('.intro')).toHaveText(
      'Change when this schedule runs. To change the devices or the command, delete this schedule and create a new one.',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '07-edit-schedule-light.png');
    await setTheme(page, 'dark');
    await viewportShot(page, '07-edit-schedule-dark.png');
    await setTheme(page, 'light');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toBeFocused();

    await page.locator('#schedule-delete').click();
    const dialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('Delete schedule SCH-004?');
    await expect(dialog).toContainText(
      'Every other Friday at 6:00 AM Eastern Time · Reboot 42 devices.',
    );
    await expect(dialog).toContainText(
      'Future runs stop. The job CMD-118 and its 2 runs stay on the Jobs page.',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '08-delete-schedule-light.png');
    await setTheme(page, 'dark');
    await viewportShot(page, '08-delete-schedule-dark.png');
    await setTheme(page, 'light');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  });

  test('03 Jobs tab approved job rows with the Requested by schedule line', async ({
    page,
  }) => {
    await page.clock.setFixedTime(approvedClock);
    await mockApprovedFixture(page);
    await page.goto('/jobs');
    await expect(page.locator('.subtitle')).toHaveText(
      'District activity · Updates, commands, imports and exports',
    );
    const rows = page.locator('.jobs-table tbody tr');
    await expect(rows).toHaveCount(7);
    const ordered = [
      'UPD-096',
      'REF-232',
      'REF-231',
      'CMD-121',
      'EXP-044',
      'CMD-118',
      'UPD-095',
    ];
    for (const [index, displayId] of ordered.entries()) {
      await expect(rows.nth(index)).toContainText(displayId);
    }
    const scheduled = rows.filter({ hasText: 'CMD-118' });
    await expect(scheduled).toContainText('Dana Whitfield');
    await expect(scheduled.locator('.schedule-line')).toContainText(
      'Schedule SCH-004',
    );
    await expect(scheduled.locator('.schedule-line a')).toHaveAttribute(
      'href',
      '/jobs/schedules/SCH-004',
    );
    await expect(
      scheduled.locator('.schedule-line .material-symbols-outlined'),
    ).toHaveText('event_repeat');
    for (const [displayId, scheduleId, requestedBy] of [
      ['REF-232', 'SCH-002', 'Campus Commander'],
      ['REF-231', 'SCH-001', 'Campus Commander'],
      ['EXP-044', 'SCH-003', 'Morgan Reyes'],
    ] as const) {
      const row = rows.filter({ hasText: displayId });
      await expect(row).toContainText(requestedBy);
      await expect(row.locator('.schedule-line a')).toHaveAttribute(
        'href',
        `/jobs/schedules/${scheduleId}`,
      );
    }
    await expect(
      rows.filter({ hasText: 'UPD-096' }).locator('.schedule-line'),
    ).toHaveCount(0);
    await expect(
      rows.filter({ hasText: 'UPD-095' }).locator('.schedule-line'),
    ).toHaveCount(0);
    await expect(page.locator('.grid-footer .footer-count')).toContainText(
      '7 jobs',
    );
    await expect(page.locator('.grid-footer .footer-rows')).toHaveText(
      'Rows 1–7 of 7',
    );
    await expectNoAxeViolations(page);
    await viewportShot(page, '03-jobs-tab-scheduled-run-light.png');
    await shot(page, '03-jobs-tab-scheduled-run-light-scroll.png');
  });
});
