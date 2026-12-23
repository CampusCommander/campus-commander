import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import {
  ASSET_ACTIONS,
  devicePageSchema,
  userPageSchema,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
const now = Date.now();
const at = (minutesAgo: number) =>
  new Date(now - minutesAgo * 60_000).toISOString();
const observedAt = new Date(now).toISOString();
const maya = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Maya Chen',
};
const alex = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Alex Rivera',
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
  createdAt: at(30),
  startedAt: at(29),
  finishedAt: at(20),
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
  createdAt: at(10),
  startedAt: at(10),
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

const deviceRows = Array.from({ length: 2 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/School A',
  lastContact: at(2),
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: at(60),
  },
  lastEntitySync: observedAt,
  stale: false,
}));

const userRows = [
  {
    userId: '110000000000000000001',
    primaryEmail: 'aaliyah.brooks@example.org',
    orgUnitPath: '/Students/High School',
    givenName: 'Aaliyah',
    familyName: 'Brooks',
    fullName: 'Aaliyah Brooks',
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: at(60),
    creationTime: at(60 * 24 * 30),
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {
      Student: {
        grade_level: '11',
        homeroom: '118',
        programs: [{ value: 'Band' }],
      },
    },
    lastEntitySync: observedAt,
    stale: false,
    recordVersion: 1,
  },
];

function sessionBody(grants: string[]) {
  return {
    identity: {
      id: maya.id,
      displayName: 'District operator',
      permissionVersion: 1,
      permissions: [],
      grants: grants.map((action) =>
        (ASSET_ACTIONS as readonly string[]).includes(action)
          ? { action, scope: { kind: 'platform' as const } }
          : { action, scope: { kind: 'district' as const, customerId } },
      ),
      assetCoverage: grants
        .filter((action) =>
          [
            'devices:read',
            'devices:bulk-actions',
            'devices:write',
            'devices:commands',
            'devices:status',
            'devices:wipe',
            'devices:deprovision',
            'users:read',
            'jobs:read',
            'jobs:manage',
          ].includes(action),
        )
        .map((action) => ({ action, coverage: 'all' as const })),
      preferences: { theme: 'light', navigationCollapsed: false },
    },
    csrfToken: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

async function serveShell(route: Route, grants: string[]): Promise<boolean> {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  if (path === '/api/application') {
    await route.fulfill({
      json: {
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'client-review',
      },
    });
    return true;
  }
  if (path === '/api/auth/session') {
    await route.fulfill({ json: sessionBody(grants) });
    return true;
  }
  if (path === '/api/customer') {
    await route.fulfill({ json: { customer: null } });
    return true;
  }
  if (path === '/api/google-connection') {
    await route.fulfill({ json: { connection: null } });
    return true;
  }
  if (path === '/api/google-connection/health') {
    await route.fulfill({ json: { health: null } });
    return true;
  }
  if (path === '/api/jobs/activity') {
    await route.fulfill({ json: { summary: null } });
    return true;
  }
  if (path === '/api/diagnostics') {
    await route.fulfill({
      json: {
        status: 'ready',
        observedAt: new Date().toISOString(),
        checks: [],
      },
    });
    return true;
  }
  if (path === '/api/auth/preferences') {
    await route.fulfill({ json: request.postDataJSON() });
    return true;
  }
  return false;
}

async function signInJobs(page: Page) {
  await installLiveStreams(page);
  const grants = ['jobs:read', 'devices:read', 'devices:write'];
  await page.route('**/api/**', async (route) => {
    if (await serveShell(route, grants)) return;
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/jobs/requesters')
      return route.fulfill({ json: { requesters: [maya, alex] } });
    if (path === '/api/job-schedules')
      return route.fulfill({
        json: { schedules: [], matching: 0, nextCursor: null, observedAt },
      });
    if (path === '/api/jobs' && route.request().method() === 'GET') {
      const status = url.searchParams.get('status');
      const jobId = url.searchParams.get('jobId');
      const entityType = url.searchParams.get('entityType');
      const rows = [scheduledJob, plainJob].filter(
        (job) =>
          (!status || status.split(',').includes(job.status)) &&
          (!jobId || job.displayId === jobId) &&
          (!entityType || entityType.split(',').includes(job.entityType)),
      );
      return route.fulfill({
        json: {
          jobs: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt,
        },
      });
    }
    return route.fulfill({ json: {} });
  });
}

async function signInDevices(page: Page) {
  await installLiveStreams(page);
  const grants = [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'connection:diagnose',
  ];
  await page.route('**/api/**', async (route) => {
    if (await serveShell(route, grants)) return;
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: deviceRows.length,
            excluded: 0,
            selectedCount: deviceRows.length,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/devices/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt,
            deviceCount: deviceRows.length,
            failure: null,
            telemetryFailure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (path === '/api/devices/query')
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows: deviceRows,
            matching: deviceRows.length,
            total: deviceRows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({ json: { orgUnits: [] } });
    if (path === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: at(1),
        },
      });
    return route.fulfill({ status: 404, json: {} });
  });
}

async function signInUsers(page: Page) {
  await installLiveStreams(page);
  const grants = [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'devices:read',
    'connection:diagnose',
  ];
  await page.route('**/api/**', async (route) => {
    if (await serveShell(route, grants)) return;
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/users/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt,
            userCount: userRows.length,
            failure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (path === '/api/users/attribute-categories')
      return route.fulfill({
        json: {
          categories: [],
          limits: {
            categories: 0,
            categoryLimit: 100,
            attributes: 0,
            attributeLimit: 100,
          },
          observedAt,
        },
      });
    if (path === '/api/users/org-units')
      return route.fulfill({
        json: { orgUnits: [{ path: '/Students/High School', users: 1 }] },
      });
    if (path === '/api/users/query')
      return route.fulfill({
        json: {
          page: userPageSchema.parse({
            rows: userRows,
            matching: userRows.length,
            total: userRows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    if (path === '/api/users/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/users/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            added: 0,
            excluded: 0,
            selectedCount: 0,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/users/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/users/selection/ops')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            added: 0,
            excluded: 0,
            selectedCount: 0,
            expiredAt: null,
          },
        },
      });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** Reads the icon rotation in degrees from its computed transform. */
function rotation(icon: Locator) {
  return icon.evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    const degrees = (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI;
    return Math.round(((degrees % 360) + 360) % 360);
  });
}

async function expectRobotoLabel(locator: Locator) {
  const styles = await locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      family: style.fontFamily,
      size: style.fontSize,
      lineHeight: style.lineHeight,
    };
  });
  expect(styles.family.split(',')[0].replace(/["']/g, '').trim()).toBe(
    'Roboto',
  );
  expect(styles.size).toBe('14px');
  expect(styles.lineHeight).toBe('20px');
}

async function expectOneFilterRowLine(page: Page) {
  const filterRow = page.locator('.filter-row');
  const rowBox = await filterRow.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(rowBox!.height).toBeCloseTo(40, 0);
  const filters = page.locator('.filter-row .filters');
  const actions = page.locator('.filter-row .actions');
  const filtersBox = await filters.boundingBox();
  const actionsBox = await actions.boundingBox();
  expect(filtersBox).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  expect(Math.abs(actionsBox!.y - filtersBox!.y)).toBeLessThanOrEqual(1);
  expect(
    await filterRow.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
}

async function expectChipMetrics(page: Page) {
  const chipBox = await page.locator('.chip').first().boundingBox();
  expect(chipBox).not.toBeNull();
  expect(chipBox!.height).toBeCloseTo(34, 0);
  await expectRobotoLabel(page.locator('.chip-body').first());
  await expectRobotoLabel(page.locator('.chip-remove').first());
  await expectRobotoLabel(
    page.getByRole('button', { name: 'Add a filter', exact: true }),
  );
  await expectOneFilterRowLine(page);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('keeps the Jobs grid schedule, sort, details, and filter spacing (R1-R4)', async ({
  page,
}) => {
  await signInJobs(page);
  await page.goto('/jobs');
  await expect(
    page.getByRole('heading', { name: 'Jobs', exact: true }),
  ).toBeVisible();
  const row = page.getByRole('row', { name: /CMD-118/ });
  await expect(row).toBeVisible();

  // R1: the schedule line is inline-flex with a 16 px icon, 4 px gap, and 65 px row.
  const scheduleLine = row.locator('.line.schedule-line');
  await expect(scheduleLine).toBeVisible();
  const lineStyle = await scheduleLine.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      display: style.display,
      alignItems: style.alignItems,
      columnGap: style.columnGap,
    };
  });
  expect(lineStyle.display).toBe('inline-flex');
  expect(lineStyle.alignItems).toBe('center');
  expect(lineStyle.columnGap).toBe('4px');
  const scheduleIcon = scheduleLine.locator('.material-symbols-outlined');
  const iconBox = await scheduleIcon.boundingBox();
  expect(iconBox).not.toBeNull();
  expect(iconBox!.width).toBeCloseTo(16, 0);
  expect(iconBox!.height).toBeCloseTo(16, 0);
  const scheduleLink = scheduleLine.getByRole('link', {
    name: 'Schedule SCH-004',
  });
  const linkBox = await scheduleLink.boundingBox();
  expect(linkBox).not.toBeNull();
  expect(linkBox!.x - (iconBox!.x + iconBox!.width)).toBeCloseTo(4, 0);
  expect(
    Math.abs(
      iconBox!.y + iconBox!.height / 2 - (linkBox!.y + linkBox!.height / 2),
    ),
  ).toBeLessThanOrEqual(1);
  const rowBox = await row.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(Math.round(rowBox!.height)).toBe(65);

  // R2: a descending header shows a down arrow; an ascending header keeps the up arrow.
  const createdHeader = page.getByRole('columnheader', { name: /Created/ });
  await expect(createdHeader).toHaveAttribute('aria-sort', 'descending');
  const sortIcon = createdHeader.locator('.sort-icon');
  const descendingBox = await sortIcon.boundingBox();
  expect(descendingBox).not.toBeNull();
  expect(descendingBox!.width).toBeCloseTo(14, 0);
  expect(descendingBox!.height).toBeCloseTo(14, 0);
  expect(
    await sortIcon.evaluate((el) => getComputedStyle(el).marginInlineStart),
  ).toBe('4px');
  expect(await rotation(sortIcon)).toBe(180);

  await page.goto('/jobs?view=schedules');
  const nextRunHeader = page.getByRole('columnheader', { name: /Next run/ });
  await expect(nextRunHeader).toHaveAttribute('aria-sort', 'ascending');
  const ascendingIcon = nextRunHeader.locator('.sort-icon');
  const ascendingBox = await ascendingIcon.boundingBox();
  expect(ascendingBox).not.toBeNull();
  expect(ascendingBox!.width).toBeCloseTo(14, 0);
  expect(ascendingBox!.height).toBeCloseTo(14, 0);
  expect(
    await ascendingIcon.evaluate(
      (el) => getComputedStyle(el).marginInlineStart,
    ),
  ).toBe('4px');
  expect(await rotation(ascendingIcon)).toBe(0);

  // R3: the details eye link has no underline and keeps its 40 x 40 px target.
  await page.goto('/jobs');
  const jobsRow = page.getByRole('row', { name: /CMD-118/ });
  const details = jobsRow.getByRole('link', {
    name: 'Open details for job CMD-118',
  });
  await expect(details).toBeVisible();
  expect(
    await details.evaluate((el) => getComputedStyle(el).textDecorationLine),
  ).toBe('none');
  const detailsBox = await details.boundingBox();
  expect(detailsBox).not.toBeNull();
  expect(detailsBox!.width).toBeCloseTo(40, 0);
  expect(detailsBox!.height).toBeCloseTo(40, 0);
  const eyeBox = await details
    .locator('.material-symbols-outlined')
    .boundingBox();
  expect(eyeBox).not.toBeNull();
  expect(eyeBox!.width).toBeCloseTo(24, 0);
  expect(eyeBox!.height).toBeCloseTo(24, 0);
  expect(
    await jobsRow
      .locator('.job-cell')
      .evaluate((el) => getComputedStyle(el).columnGap),
  ).toBe('12px');

  // R4: the chip, remove, Add a filter, and page buttons use the Roboto 14 / 20 body style.
  await page.getByRole('button', { name: 'Add a filter' }).click();
  await page.getByRole('option', { name: 'Status', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Completed', exact: true }).check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(
    page.getByRole('button', { name: 'Status: Completed', exact: true }),
  ).toBeVisible();
  await expectChipMetrics(page);
  await expectRobotoLabel(page.locator('.page-button').first());
});

test('uses the Roboto body font on the Devices filter row chip and labels (R4)', async ({
  page,
}) => {
  await signInDevices(page);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Add a filter' }).click();
  await page.getByRole('combobox', { name: 'Filter field' }).fill('Serial');
  await page.getByRole('option', { name: 'Serial', exact: true }).click();
  await page.getByLabel('Value').fill('C0A1-0001');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.locator('.chip-body')).toContainText(
    'Serial contains: C0A1-0001',
  );

  await expectChipMetrics(page);
});

test('uses the Roboto body font on the Users filter row chip and labels (R4)', async ({
  page,
}) => {
  await signInUsers(page);
  await page.goto('/users');
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Add a filter' }).click();
  await page.getByRole('combobox', { name: 'Filter field' }).fill('Alias');
  await page
    .getByRole('option', { name: 'Alias', exact: true })
    .first()
    .click();
  const editor = page.getByRole('dialog', { name: 'Alias' });
  await expect(editor).toBeVisible();
  await editor.getByLabel('Value').fill('a.brooks');
  await editor.getByRole('button', { name: 'Apply' }).click();
  await expect(editor).toBeHidden();
  await expect(page.locator('.chip-body')).toContainText(
    'Alias contains: a.brooks',
  );

  await expectChipMetrics(page);
});
