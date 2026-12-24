import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { installLiveStreams } from './live-streams';
import { headerGaps } from './ui-geometry';

const customerId = 'C0123456';
/** 8:21 AM Eastern, the device sync of state 16. */
const observedAt = '2026-11-30T13:21:00.000Z';
/** 8:12 AM Eastern, the user sync of state 16. */
const userObservedAt = '2026-11-30T13:12:00.000Z';
/** The scenario instant of the stored design: Monday, November 30, 2026, 9:25 AM Eastern. */
const frozenNow = '2026-11-30T14:25:00.000Z';
const readAt = '2026-11-30T14:25:00.000Z';

/** The shot folder of Scope item 14. A run passes SCOPED_SHOTS to keep the shots elsewhere. */
const shotsDir =
  process.env['SCOPED_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'scoped-shots');

type Grant = {
  action: string;
  scope: { kind: 'district'; customerId: string } | { kind: 'platform' };
};

/** The scoped person of notes `:106-124`: Building Technician at Smith Elementary. No grants. */
const scopedGrants: Grant[] = [];

/** The whole-domain administrator of B3. */
const fullGrants: Grant[] = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'devices:write', scope: { kind: 'platform' } },
  { action: 'devices:commands', scope: { kind: 'platform' } },
  { action: 'devices:status', scope: { kind: 'platform' } },
  { action: 'devices:bulk-actions', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
];

/** The actions of the scoped role, carried by coverage alone (S2-F1). */
const scopedCoverage = [
  { action: 'devices:read', coverage: 'scoped' },
  { action: 'devices:write', coverage: 'scoped' },
  { action: 'devices:commands', coverage: 'scoped' },
  { action: 'devices:status', coverage: 'scoped' },
  { action: 'devices:bulk-actions', coverage: 'scoped' },
  { action: 'users:read', coverage: 'scoped' },
  { action: 'jobs:read', coverage: 'scoped' },
];

const fullCoverage = [
  { action: 'devices:read', coverage: 'all' },
  { action: 'devices:write', coverage: 'all' },
  { action: 'devices:commands', coverage: 'all' },
  { action: 'devices:status', coverage: 'all' },
  { action: 'devices:bulk-actions', coverage: 'all' },
  { action: 'users:read', coverage: 'all' },
  { action: 'jobs:read', coverage: 'all' },
];

/** The units that the scoped read answers: Smith Elementary and its two units. */
const smithUnits = [
  { path: '/Schools/Smith/Staff', devices: 35 },
  { path: '/Schools/Smith/Students', devices: 420 },
];

/** The Users scenario of the design: 48 staff and 414 students in Smith Elementary. */
const userUnits = [
  { path: '/Schools/Smith/Staff', users: 48 },
  { path: '/Schools/Smith/Students', users: 414 },
];

/** The rows of the approved state 07 frame, in serial order (design notes `:106-124`). */
const frameDevices = [
  {
    serialNumber: '02F7KQ1',
    model: 'Dell Chromebook 3110',
    assetTag: 'SM-1042',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Normal',
    hoursAgo: 2,
  },
  {
    serialNumber: '02R9WD4',
    model: 'Dell Chromebook 3110',
    assetTag: 'SM-1047',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Normal',
    hoursAgo: 3,
  },
  {
    serialNumber: '03C1NV8',
    model: 'Dell Chromebook 3100',
    assetTag: 'SM-0981',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Replace soon',
    hoursAgo: 1,
  },
  {
    serialNumber: '03HT6ZP',
    model: 'Dell Chromebook 3110',
    assetTag: null,
    orgUnitPath: '/Schools/Smith/Staff',
    battery: 'Normal',
    hoursAgo: 5,
  },
  {
    serialNumber: '03M5LB2',
    model: 'Dell Chromebook 3100',
    assetTag: 'SM-0990',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'No battery report',
    hoursAgo: 2,
  },
  {
    serialNumber: '04B2XJ7',
    model: 'Dell Chromebook 3110',
    assetTag: 'SM-1051',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Normal',
    hoursAgo: 4,
  },
  {
    serialNumber: '04K8DS3',
    model: 'Dell Chromebook 11 (3180)',
    assetTag: 'SM-0712',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Replace now',
    hoursAgo: 6,
  },
  {
    serialNumber: '04TQ0RM',
    model: 'Dell Chromebook 3110',
    assetTag: 'SM-1055',
    orgUnitPath: '/Schools/Smith/Staff',
    battery: 'Normal',
    hoursAgo: 1,
  },
  {
    serialNumber: '05A6GH9',
    model: 'Dell Chromebook 3110',
    assetTag: 'SM-1060',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Normal',
    hoursAgo: 2,
  },
  {
    serialNumber: '05D3PW6',
    model: 'Dell Chromebook 3100',
    assetTag: 'SM-0995',
    orgUnitPath: '/Schools/Smith/Students',
    battery: 'Replace soon',
    hoursAgo: 3,
  },
] as const;

/** The battery answer of a frame row: its class, or no report. */
function frameBattery(label: string) {
  if (label === 'No battery report') return { status: 'no-report' };
  const health =
    label === 'Replace now'
      ? 'replace-now'
      : label === 'Replace soon'
        ? 'replace-soon'
        : 'normal';
  return {
    status: 'reported',
    health,
    capacityPercent: 91,
    reportedAt: '2026-11-30T13:00:00.000Z',
  };
}

/** The device rows of page 1: the frame rows first, then a generated tail of the scenario. */
const deviceRow = (index: number) => {
  const frame = frameDevices[index];
  const serialNumber =
    frame?.serialNumber ?? `MA-${String(index + 1).padStart(5, '0')}`;
  const hoursAgo = frame?.hoursAgo ?? 1;
  return {
    deviceId: `device-${serialNumber}`,
    serialNumber,
    model: frame?.model ?? 'Dell Chromebook 3110',
    assetTag: frame ? frame.assetTag : `SM-${1000 + index}`,
    orgUnitPath: frame?.orgUnitPath ?? '/Schools/Smith/Students',
    lastContact: new Date(
      Date.parse(frozenNow) - hoursAgo * 3_600_000,
    ).toISOString(),
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: frameBattery(frame?.battery ?? 'Normal'),
    lastEntitySync: observedAt,
    stale: false,
  };
};

const userRow = (index: number) => ({
  userId: `1100000000000000000${index + 1}`,
  primaryEmail: `person${index + 1}@example.org`,
  orgUnitPath: '/Schools/Smith/Students',
  givenName: 'Sam',
  familyName: `Student ${index + 1}`,
  fullName: `Sam Student ${index + 1}`,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: '2026-11-30T12:00:00.000Z',
  creationTime: '2025-08-20T12:00:00.000Z',
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: userObservedAt,
  stale: false,
  recordVersion: 1,
});

const deviceSync = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  deviceCount: 455,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

const userSync = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt: userObservedAt,
  userCount: 462,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

const deviceFleet = {
  sync: deviceSync,
  readAt,
  timeZone: 'America/New_York',
  cutoffs: {
    contact7: '2026-11-23T05:00:00.000Z',
    contact28: '2026-11-02T05:00:00.000Z',
    contact90: '2026-09-01T04:00:00.000Z',
    today: '2026-11-30',
    expirationLater: '2027-11-30',
  },
  devices: {
    population: 455,
    total: 455,
    active: 449,
    disabled: 6,
    deprovisioned: 0,
    otherStatus: 0,
  },
  orgUnits: {
    rows: [
      { path: '/Schools/Smith', own: 0, total: 455 },
      { path: '/Schools/Smith/Staff', own: 35, total: 35 },
      { path: '/Schools/Smith/Students', own: 420, total: 420 },
    ],
    truncated: false,
  },
  contact: {
    days0to7: 371,
    days8to28: 52,
    days29to90: 21,
    over90: 8,
    never: 3,
    noRecentContact: 32,
  },
  battery: {
    normal: 318,
    replaceSoon: 61,
    replaceNow: 27,
    noReport: 45,
    unavailable: 4,
  },
  autoUpdate: {
    expired: 38,
    within12Months: 71,
    later: 336,
    noData: 10,
  },
};

const userFleet = {
  sync: userSync,
  readAt,
  users: {
    total: 462,
    active: 451,
    suspended: 7,
    archived: 4,
    admins: 2,
    adminsWithoutTwoStep: 1,
  },
  orgUnits: {
    rows: [
      { path: '/Schools/Smith', ownUsers: 0, totalUsers: 462 },
      { path: '/Schools/Smith/Staff', ownUsers: 48, totalUsers: 48 },
      { path: '/Schools/Smith/Students', ownUsers: 414, totalUsers: 414 },
    ],
    truncated: false,
  },
};

/** The device answer of a whole-domain administrator, for B3. */
const fullDeviceFleet = {
  ...deviceFleet,
  devices: {
    population: 4849,
    total: 4849,
    active: 4771,
    disabled: 41,
    deprovisioned: 37,
    otherStatus: 0,
  },
  orgUnits: {
    rows: [
      { path: '/', own: 0, total: 4849 },
      { path: '/Schools', own: 0, total: 4849 },
      { path: '/Schools/Smith', own: 455, total: 455 },
    ],
    truncated: false,
  },
};

interface World {
  /** The coverage answer of the session. */
  scoped: boolean;
  /** The theme preference of the person. */
  theme?: 'light' | 'dark';
  /** Answer the sync reads with no Google connection, so each page draws its first-run card. */
  noSync?: boolean;
  /** Answer the freshness reads with stale rows, so each page draws its stale banner. */
  stale?: boolean;
}

/**
 * The routes of notes `:106-124` and v2 notes `:121-146`. Every read answers from the stored
 * scenario, and each request is counted so a check can prove that no full sync runs.
 */
async function world(page: Page, options: World) {
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
  const reads = { me: 0, deviceSync: 0, userSync: 0 };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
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
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            displayName: 'Lee Tran',
            permissionVersion: 1,
            permissions: [],
            grants: options.scoped ? scopedGrants : fullGrants,
            assetCoverage: options.scoped ? scopedCoverage : fullCoverage,
            preferences: {
              theme: options.theme ?? 'light',
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (path === '/api/access/me') {
      reads.me += 1;
      return route.fulfill({
        json: {
          assetCoverage: options.scoped ? scopedCoverage : fullCoverage,
          scopeRevision: 1,
          assignments: [
            {
              roleName: 'Building Technician',
              collectionName: 'Smith Elementary',
            },
          ],
        },
      });
    }
    if (path === '/api/devices/sync')
      return route.fulfill({
        json: { sync: options.noSync ? null : deviceSync },
      });
    if (path === '/api/devices/query') {
      const body = request.postDataJSON() as { offset: number; limit: number };
      const rows = Array.from(
        { length: Math.min(body.limit, 455 - body.offset) },
        (_, index) => deviceRow(body.offset + index),
      );
      return route.fulfill({
        json: {
          page: {
            rows,
            matching: 455,
            total: 455,
            observedAt,
            refreshJobId: null,
          },
        },
      });
    }
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: {
          freshness: { stale: options.stale ? 3 : 0, refreshing: false },
        },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({
        json: {
          orgUnits: options.scoped
            ? smithUnits
            : [{ path: '/Schools/Smith', devices: 455 }, ...smithUnits],
        },
      });
    if (path === '/api/devices/fleet-status')
      return route.fulfill({
        json: options.scoped ? deviceFleet : fullDeviceFleet,
      });
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: 0,
            excluded: 0,
            selectedCount: 0,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/devices/domain/refresh') {
      reads.deviceSync += 1;
      return route.fulfill({
        status: 201,
        json: {
          refresh: {
            sync: { ...deviceSync, status: 'running', startedAt: readAt },
            domain: { status: 'refreshed', reason: null },
          },
        },
      });
    }
    if (path === '/api/devices/selection/refresh') {
      reads.deviceSync += 1;
      return route.fulfill({
        status: 201,
        json: {
          refresh: {
            jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            selected: 6,
          },
        },
      });
    }
    if (path === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: '2026-11-30T13:00:00.000Z',
        },
      });
    if (path === '/api/users/sync')
      return route.fulfill({
        json: { sync: options.noSync ? null : userSync },
      });
    if (path === '/api/users/query') {
      const body = request.postDataJSON() as { offset: number; limit: number };
      const rows = Array.from(
        { length: Math.min(body.limit, 462 - body.offset) },
        (_, index) => userRow(body.offset + index),
      );
      return route.fulfill({
        json: {
          page: {
            rows,
            matching: 462,
            total: 462,
            observedAt: userObservedAt,
            refreshJobId: null,
          },
        },
      });
    }
    if (path === '/api/users/freshness')
      return route.fulfill({
        json: {
          freshness: { stale: options.stale ? 3 : 0, refreshing: false },
        },
      });
    if (path === '/api/users/org-units')
      return route.fulfill({
        json: {
          orgUnits: options.scoped
            ? userUnits
            : [{ path: '/Schools/Smith', users: 462 }, ...userUnits],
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
          observedAt: null,
        },
      });
    if (path === '/api/users/fleet-status')
      return route.fulfill({ json: userFleet });
    if (path === '/api/users/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: 0,
            excluded: 0,
            selectedCount: 0,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/users/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/users/domain/refresh') {
      reads.userSync += 1;
      return route.fulfill({
        status: 201,
        json: {
          refresh: {
            sync: { ...userSync, status: 'running', startedAt: readAt },
            domain: { status: 'refreshed', reason: null },
          },
        },
      });
    }
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    return route.fulfill({ status: 404, json: {} });
  });
  return reads;
}

/** Writes one state shot into the folder of Scope item 14. */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(shotsDir, `${name}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
}

/** The caption of a page header, read by its text. The glyph is decoration. */
function caption(page: Page) {
  return page.locator('header .scope-line');
}

/** The collection names of the caption line. */
function captionNames(page: Page) {
  return caption(page).locator('strong');
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

test.describe('scoped views', () => {
  test('renders state 07 and state 16 and the scoped Users page', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped` of devices:read and users:read, and the scenario routes.
    await world(page, { scoped: true });

    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toContainText('Your access:');
    await expect(captionNames(page)).toHaveText('Smith Elementary');
    await expect(
      page.getByText('455 matching devices · 455 in your access', {
        exact: true,
      }),
    ).toBeVisible();

    await page.goto('/fleet-status');
    await expect(
      page.getByRole('heading', { name: 'Fleet Status', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toContainText('Your access:');
    await expect(captionNames(page)).toHaveText('Smith Elementary');
    await expect(
      page.getByRole('button', { name: 'Refresh Devices', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Refresh Users', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: '455 devices in your access' }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: '462 users in your access' }),
    ).toBeVisible();
    await shot(page, '16-scoped-fleet-status');

    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toContainText('Your access:');
    await expect(captionNames(page)).toHaveText('Smith Elementary');
    await expect(
      page.getByText('462 matching users · 462 in your access', {
        exact: true,
      }),
    ).toBeVisible();
    await shot(page, '22-scoped-users');
  });

  test('lists Smith, Staff, and Students as the only unit options', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped` of devices:read, and the Smith Elementary units.
    await world(page, { scoped: true });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Add a filter' }).click();
    const field = page.getByRole('combobox', { name: 'Filter field' });
    await field.fill('organization');
    await page.getByRole('option', { name: 'Organization unit' }).click();
    const units = page.getByRole('group', { name: 'Organization units' });
    await expect(units.getByRole('checkbox')).toHaveCount(3);
    for (const label of ['Smith', 'Staff', 'Students'])
      await expect(
        units.getByRole('checkbox', { name: label, exact: true }),
      ).toBeVisible();
    await expect(
      units.getByRole('checkbox', { name: 'All organization units' }),
    ).toHaveCount(0);
    // The approved frame of state 07 draws this editor open over the grid.
    await shot(page, '07-scoped-devices');
  });

  test('leaves Refresh Selected alone in the Refresh menu', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped` of devices:read and users:read.
    await world(page, { scoped: true });
    await page.goto('/devices');
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitem')).toHaveCount(1);
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Selected' }),
    ).toBeVisible();

    await page.goto('/users');
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitem')).toHaveCount(1);
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Selected' }),
    ).toBeVisible();
  });

  test('keeps the whole-domain pages unchanged for coverage all', async ({
    page,
  }) => {
    // Preconditions: coverage `all` of devices:read and users:read.
    const reads = await world(page, { scoped: false });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toHaveCount(0);
    await expect(
      page.getByText(/matching devices · \d+ in district/),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Devices' }),
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Domain' }),
    ).toBeVisible();

    await page.goto('/fleet-status');
    await expect(
      page.getByRole('heading', { name: 'Fleet Status', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Refresh Devices', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh Users', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('In district', { exact: true }).first(),
    ).toBeVisible();

    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toHaveCount(0);
    await expect(
      page.getByText(/matching users · \d+ in district/),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Users' }),
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Domain' }),
    ).toBeVisible();

    // No me read runs for a whole-domain person.
    expect(reads.me).toBe(0);
  });

  test('draws the scoped states in the dark theme', async ({ page }) => {
    // Preconditions: coverage `scoped` and the dark preference. No PNG exists for the dark theme.
    await world(page, { scoped: true, theme: 'dark' });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toBeVisible();
    await shot(page, '07-scoped-devices-dark');
    await page.goto('/fleet-status');
    await expect(
      page.getByRole('heading', { name: 'Fleet Status', exact: true }),
    ).toBeVisible();
    await expect(caption(page)).toBeVisible();
    await shot(page, '16-scoped-fleet-status-dark');
  });

  test('leaves the first-run cards without a full sync control', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped` of devices:read and users:read, and no Google connection.
    await world(page, { scoped: true, noSync: true });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh inventory', exact: true }),
    ).toHaveCount(0);

    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh users', exact: true }),
    ).toHaveCount(0);

    await page.goto('/fleet-status');
    await expect(
      page.getByRole('heading', { name: 'Fleet Status', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh Devices', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Refresh Users', exact: true }),
    ).toHaveCount(0);
  });

  test('hides the stale banner full sync control from a scoped person', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped` and stale rows in both entities.
    await world(page, { scoped: true, stale: true });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Inventory observation is stale' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh inventory', exact: true }),
    ).toHaveCount(0);

    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Directory observation is stale' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh users', exact: true }),
    ).toHaveCount(0);
  });

  test('shows the stale banner full sync control for coverage all', async ({
    page,
  }) => {
    // Preconditions: coverage `all` and stale rows in both entities.
    await world(page, { scoped: false, stale: true });
    await page.goto('/devices');
    await expect(
      page.getByRole('heading', { name: 'Inventory observation is stale' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh inventory', exact: true }),
    ).toBeVisible();

    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Directory observation is stale' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh users', exact: true }),
    ).toBeVisible();
  });

  for (const theme of ['light', 'dark'] as const)
    for (const { title, name, captions, gaps } of [
      {
        title: 'sets the caption 4 px under the subtitle',
        name: 'caption',
        captions: 1,
        gaps: { caption: 4, body: 12 },
      },
      {
        title: 'keeps the page body in place without a caption',
        name: 'no-caption',
        captions: 0,
        gaps: { caption: null, body: 26 },
      },
    ])
      test(`${title} in the ${theme} theme (S2-V1 F1)`, async ({ page }) => {
        // Preconditions: coverage `scoped` shows the caption, and coverage `all` shows none.
        await world(page, { scoped: captions === 1, theme });
        for (const route of ['devices', 'users', 'fleet-status']) {
          await page.goto(`/${route}`);
          await expect(
            page.locator('.page-header + .filter-row, .page-header + .tabs'),
          ).toBeVisible();
          await expect(caption(page)).toHaveCount(captions);
          for (const width of [320, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await shot(page, `F1-${route}-${name}-${theme}-${width}`);
            expect
              .soft(await headerGaps(page), `${route} at ${width} px`)
              .toEqual(gaps);
          }
        }
      });

  test('holds the accessibility bar on the scoped Devices and Fleet Status pages', async ({
    page,
  }) => {
    // Preconditions: coverage `scoped`, the scenario routes, and each page settled.
    await world(page, { scoped: true });
    await page.goto('/devices');
    await expect(caption(page)).toBeVisible();
    const devices = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(devices.violations).toEqual([]);
    await page.goto('/fleet-status');
    await expect(caption(page)).toBeVisible();
    const fleet = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(fleet.violations).toEqual([]);
  });
});
