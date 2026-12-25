import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  GOOGLE_HEALTH_CAPABILITY_IDS,
  deviceFleetStatusLink,
  userFleetStatusLink,
  userPageSchema,
  type DeviceFleetStatus,
  type UserFleetStatus,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';

const customerId = 'C0123456';
const observedAt = '2026-11-30T12:12:00.000Z';
/** The scenario instant of the stored design: Monday, November 30, 2026, 9:15 AM Eastern. */
const frozenNow = '2026-11-30T14:15:00.000Z';
const readAt = '2026-11-30T14:15:00.000Z';
/** A health check older than GOOGLE_HEALTH_FRESH_SECONDS, against the frozen clock. */
const staleCheckAt = '2026-11-29T14:00:00.000Z';

type Grant = {
  action: string;
  scope: { kind: 'district'; customerId: string } | { kind: 'platform' };
};

/** The Platform Admin persona of the stored frames 01 to 08. */
const grants: Grant[] = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'devices:write', scope: { kind: 'platform' } },
  { action: 'devices:commands', scope: { kind: 'platform' } },
  { action: 'devices:status', scope: { kind: 'platform' } },
  { action: 'devices:export', scope: { kind: 'platform' } },
  {
    action: 'devices:bulk-actions',
    scope: { kind: 'platform' },
  },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
  { action: 'job-settings:read', scope: { kind: 'platform' } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'district', customerId } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
];
/** The device-only person of frame 09: Device Read and Job Read, without User Read. */
const devicesOnlyGrants: Grant[] = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
];
/** The user-only person of frame 06: User Read without Device Read or Job Read. */
const usersOnlyGrants: Grant[] = [
  { action: 'users:read', scope: { kind: 'platform' } },
];

const sync = (overrides: Record<string, unknown> = {}) => ({
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  deviceCount: 4812,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...overrides,
});

const cutoffs = {
  contact7: '2026-11-23T05:00:00.000Z',
  // Local midnight after the daylight-saving change in America/New_York.
  contact28: '2026-11-02T05:00:00.000Z',
  contact90: '2026-09-01T04:00:00.000Z',
  today: '2026-11-30',
  expirationLater: '2027-11-30',
};

const orgUnits = [
  { path: '/', own: 0, total: 4812 },
  { path: '/Carts', own: 0, total: 775 },
  { path: '/Carts/Library', own: 775, total: 775 },
  { path: '/Staff', own: 622, total: 622 },
  { path: '/Students', own: 0, total: 3415 },
  { path: '/Students/High School', own: 1904, total: 1904 },
  { path: '/Students/Middle School', own: 1511, total: 1511 },
];

const answer = (overrides: Record<string, unknown> = {}) => ({
  sync: sync(),
  readAt,
  timeZone: 'America/New_York',
  cutoffs,
  devices: {
    population: 4812,
    total: 4849,
    active: 4771,
    disabled: 41,
    deprovisioned: 37,
    otherStatus: 0,
  },
  orgUnits: { rows: orgUnits, truncated: false },
  contact: {
    days0to7: 3960,
    days8to28: 488,
    days29to90: 241,
    over90: 96,
    never: 27,
    noRecentContact: 364,
  },
  battery: {
    normal: 3702,
    replaceSoon: 418,
    replaceNow: 205,
    noReport: 451,
    unavailable: 36,
  },
  autoUpdate: {
    expired: 312,
    within12Months: 640,
    later: 3801,
    noData: 59,
  },
  ...overrides,
});

/** The user half of the stored scenario: 6,240 users, 3 hours before the frozen instant. */
const userObservedAt = '2026-11-30T11:08:00.000Z';

const userSync = (overrides: Record<string, unknown> = {}) => ({
  customerId,
  generation: 1,
  status: 'ready',
  observedAt: userObservedAt,
  userCount: 6240,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...overrides,
});

const userOrgUnits = [
  {
    path: '/',
    ownUsers: 0,
    totalUsers: 6240,
  },
  {
    path: '/Staff',
    ownUsers: 850,
    totalUsers: 850,
  },
  {
    path: '/Students',
    ownUsers: 0,
    totalUsers: 5390,
  },
  {
    path: '/Students/High School',
    ownUsers: 2980,
    totalUsers: 2980,
  },
  {
    path: '/Students/Middle School',
    ownUsers: 2410,
    totalUsers: 2410,
  },
];

const userAnswer = (overrides: Record<string, unknown> = {}) => ({
  sync: userSync(),
  readAt,
  users: {
    total: 6240,
    active: 6070,
    suspended: 112,
    archived: 58,
    admins: 48,
    adminsWithoutTwoStep: 9,
  },
  orgUnits: { rows: userOrgUnits, truncated: false },
  ...overrides,
});

/** The user rows that the Users grid answers after a drill-through. */
const rows = Array.from({ length: 100 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-${String(index + 1).padStart(4, '0')}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-${String(401 + index).padStart(4, '0')}`,
  orgUnitPath: '/Students/High School',
  lastContact: '2026-11-30T12:00:00.000Z',
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'replace-now',
    capacityPercent: 31,
    reportedAt: '2026-11-30T11:00:00.000Z',
  },
  lastEntitySync: observedAt,
  stale: false,
}));

interface Options {
  /** The grant set of the signed-in person. */
  grants?: typeof grants;
  /** The answer of the count route. A function answers per request. */
  fleet?: Record<string, unknown> | (() => Record<string, unknown>);
  /** The status of the count route. */
  fleetStatus?: number;
  /** Holds one count read until the test releases it. The argument is the read number. */
  fleetWait?: (read: number) => Promise<void> | void;
  /** The body of the full sync route. */
  syncAnswer?: Record<string, unknown>;
  /** The theme preference of the person. */
  theme?: 'light' | 'dark';
  /** The matching count of the row query. */
  matching?: number;
  /** The display name of the signed-in person. */
  displayName?: string;
  /** The paths that `GET /api/devices/org-units` answers. */
  orgUnitList?: { path: string; devices: number }[];
  /** The device-only persona of frame 09, without the Platform Admin shell data. */
  scoped?: boolean;
  /** The answer of the user count route. A function answers per request. */
  userFleet?: Record<string, unknown> | (() => Record<string, unknown>);
  /** Holds one user count read until the test releases it. The argument is the read number. */
  userFleetWait?: (read: number) => Promise<void> | void;
  /** The status of the user count route. */
  userFleetStatus?: number;
  /** The body of the user full sync route. */
  userSyncAnswer?: Record<string, unknown>;
}

/** The session, the count route, and every route that the Devices page needs. */
async function signIn(page: Page, options: Options = {}) {
  // The stored design is a fixed scenario. Freezing the page clock keeps every age in it
  // relative to that scenario, as the approved frames draw them.
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
  let fleetReads = 0;
  let userFleetReads = 0;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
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
            displayName: options.displayName ?? 'Review administrator',
            permissionVersion: 1,
            permissions: options.scoped ? [] : ['diagnostics:read'],
            grants: options.grants ?? grants,
            assetCoverage: (options.grants ?? grants)
              .filter((grant) =>
                [
                  'devices:read',
                  'devices:bulk-actions',
                  'devices:export',
                  'devices:write',
                  'devices:commands',
                  'devices:status',
                  'devices:wipe',
                  'devices:deprovision',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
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
    if (path === '/api/devices/fleet-status') {
      if (options.fleetStatus)
        return route.fulfill({ status: options.fleetStatus, json: {} });
      const read = ++fleetReads;
      await options.fleetWait?.(read);
      const body =
        typeof options.fleet === 'function' ? options.fleet() : options.fleet;
      return route.fulfill({ json: body ?? answer() });
    }
    if (path === '/api/devices/sync')
      return route.fulfill({ json: { sync: options.syncAnswer ?? sync() } });
    if (path === '/api/users/fleet-status') {
      if (options.userFleetStatus)
        return route.fulfill({ status: options.userFleetStatus, json: {} });
      const read = ++userFleetReads;
      await options.userFleetWait?.(read);
      const body =
        typeof options.userFleet === 'function'
          ? options.userFleet()
          : options.userFleet;
      return route.fulfill({ json: body ?? userAnswer() });
    }
    if (path === '/api/users/sync')
      return route.fulfill({
        status: 201,
        json: {
          sync:
            options.userSyncAnswer ??
            userSync({
              status: 'running',
              startedAt: readAt,
              checkedAt: readAt,
            }),
        },
      });
    if (path === '/api/devices/query')
      return route.fulfill({
        json: {
          page: {
            rows,
            matching: options.matching ?? rows.length,
            total: 4849,
            observedAt,
            refreshJobId: null,
          },
        },
      });
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({
        json: {
          orgUnits:
            options.orgUnitList ??
            orgUnits.map((unit) => ({
              path: unit.path,
              devices: unit.own,
            })),
        },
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
    if (path === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: observedAt,
        },
      });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    if (path === '/api/customer')
      return route.fulfill({
        json: {
          customer: options.scoped
            ? null
            : {
                customerId,
                primaryDomain: 'example.org',
                settings: { displayName: 'example.org' },
                revision: 1,
                lastRequestId: null,
                onboarding: {
                  customerConfirmedAt: observedAt,
                  settingsConfirmedAt: null,
                  lastGoogleObservationAt: observedAt,
                },
              },
        },
      });
    if (path === '/api/google-connection')
      return route.fulfill({
        json: {
          connection: options.scoped
            ? null
            : {
                customerId,
                generation: 1,
                observation: {
                  customerId,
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
                observedAt,
                confirmedAt: observedAt,
                clientId: '100000000000000000001',
                subject: 'admin@example.org',
              },
        },
      });
    if (path === '/api/google-connection/health')
      return route.fulfill({
        json: {
          health: options.scoped
            ? null
            : {
                connectionState: 'active',
                customerId,
                generation: 1,
                observedAt: readAt,
                backgroundFailure: null,
                check: null,
                capabilities: GOOGLE_HEALTH_CAPABILITY_IDS.map(
                  (capability) => ({
                    capability,
                    scopeVerified: true,
                    failure: null,
                    checkedAt: staleCheckAt,
                    lastSucceededAt: staleCheckAt,
                    correlationId: null,
                  }),
                ),
              },
        },
      });
    if (path === '/api/diagnostics')
      return route.fulfill({
        json: { status: 'ready', observedAt: readAt, checks: [] },
      });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** The evidence directory of the run, so a later step can attach every image. */
function shotPath(testInfo: TestInfo, name: string): string {
  const root = process.env['FLEET_STATUS_SHOTS'];
  return root ? `${root}/${name}.png` : testInfo.outputPath(`${name}.png`);
}

async function shot(
  page: Page,
  testInfo: TestInfo,
  name: string,
  target?: Locator,
) {
  await page.evaluate(() => document.fonts.ready);
  if (target) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error('The screenshot target is not visible.');
    await page.screenshot({
      path: shotPath(testInfo, name),
      clip: {
        x: Math.max(0, box.x - 16),
        y: Math.max(0, box.y - 16),
        width: box.width + 32,
        height: box.height + 32,
      },
    });
    return;
  }
  // A full-page capture paints fixed shell elements at the current scroll offset. Start at the
  // top, so the hidden skip link and the fixed shell chrome stay outside the frame.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: shotPath(testInfo, name), fullPage: true });
}

async function openFleetStatus(page: Page) {
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Battery', exact: true }),
  ).toBeVisible();
}

test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

test('draws the overview and places the navigation item after Users', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  const order = await page
    .locator('nav a[aria-label]')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(order.indexOf('Fleet Status')).toBe(order.indexOf('Users') + 1);
  expect(order.indexOf('Jobs')).toBe(order.indexOf('Fleet Status') + 1);

  await page.getByRole('link', { name: 'Fleet Status', exact: true }).click();
  await expect(page).toHaveURL(/\/fleet-status$/);
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'No recent contact' }),
  ).toBeVisible();
  await expect(page.locator('section.sec h2')).toHaveText([
    'Devices status',
    'Devices by organization unit',
    'No recent contact',
    'Battery',
    'Auto-update expiration',
    'Users status',
    'Users by organization unit',
  ]);
  await expect(page.locator('section.sec')).toHaveCount(7);
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await expect(page.getByText('2-step verification off')).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '4,771 devices, active' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '41 devices, disabled' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '37 devices, deprovisioned' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '4,849 devices in district' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', {
      name: '312 devices, auto-update Expired',
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '6,070 users, active' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '112 users, suspended' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '58 users, archived' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '6,240 users in district' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '48 users, admins' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', {
      name: '9 users, admins without 2-step verification',
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '205 devices, battery Replace now' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '364 devices with no recent contact' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '6,240 users in all organization units' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '850 users in /Staff' }),
  ).toBeVisible();
  // The Users line follows the Devices line, with its own full sync age.
  await expect(page.locator('.fresh .what')).toHaveText(['Devices', 'Users']);
  await expect(page.locator('.fresh .age')).toHaveText([
    'Last full sync 2 hours ago',
    'Last full sync 3 hours ago',
  ]);
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  // The filled app shell of the stored Platform Admin frames, not an empty district persona.
  await expect(page.locator('.customer-identity')).toContainText('example.org');
  await expect(page.locator('.customer-identity')).toContainText(customerId);
  const navLabels = await page
    .locator('nav a[aria-label]')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(navLabels).toEqual([
    'Devices',
    'Users',
    'Fleet Status',
    'Jobs',
    'Google connection',
    'Customer settings',
    'Job settings',
    'Your account',
    'Diagnostics',
    'Schools',
    'Platform access',
    'Platform invitations',
    'Roles',
    'OrgUnit collections',
    'Access assignments',
  ]);
  await expect(
    page.locator('footer a', { hasText: 'Services ready' }),
  ).toBeVisible();
  await expect(
    page.locator('footer a', { hasText: 'Google results are out of date' }),
  ).toBeVisible();
  // Ordinary Contact and Battery rows align with their column headings: no tree-toggle spacer.
  for (const name of ['No recent contact', 'Battery']) {
    const section = page.locator('section.sec').filter({
      has: page.getByRole('heading', { name, exact: true }),
    });
    const headingX = await section
      .locator('th.mat-mdc-header-cell')
      .first()
      .evaluate((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getBoundingClientRect().x;
      });
    const label = await section
      .locator('td.mat-mdc-cell')
      .first()
      .locator('span')
      .first()
      .boundingBox();
    expect(Math.abs((label?.x ?? -1) - headingX)).toBeLessThanOrEqual(1);
  }
  // The active navigation item marks the page.
  await expect(page.locator('nav a.active')).toHaveAttribute(
    'aria-label',
    'Fleet Status',
  );
  await shot(page, testInfo, '01-overview');

  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('opens /Students from its toggle and keeps focus', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await openFleetStatus(page);
  const tree = page.getByRole('table', {
    name: 'Devices by organization unit',
  });
  const toggle = tree.getByRole('button', { name: 'Expand /Students' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  const open = tree.getByRole('button', { name: 'Collapse /Students' });
  await expect(open).toHaveAttribute('aria-expanded', 'true');
  await expect(open).toBeFocused();
  // The user tree keeps its own rows closed.
  await expect(
    page
      .getByRole('table', { name: 'Users by organization unit' })
      .getByRole('button', { name: 'Expand /Students' }),
  ).toHaveAttribute('aria-expanded', 'false');
  // The children have no units inside them, so they show no toggle.
  await expect(
    page.getByRole('link', { name: '1,904 devices in /Students/High School' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', {
      name: '1,511 devices in /Students/Middle School',
    }),
  ).toBeVisible();
  await shot(page, testInfo, '02-ou-tree-expanded');
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  await expect(
    page.getByRole('link', { name: '1,904 devices in /Students/High School' }),
  ).toHaveCount(0);
});

test('bounds an open tree at 5.5 rows without growing the page', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await openFleetStatus(page);
  const section = page.locator('section.sec').filter({
    has: page.getByRole('heading', { name: 'Devices by organization unit' }),
  });
  const box = section.locator('.tree-scroll');
  const before = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  await section.getByRole('button', { name: 'Expand /Carts' }).click();
  await section.getByRole('button', { name: 'Expand /Students' }).click();
  await expect(section.locator('tr.mat-mdc-row')).toHaveCount(8);
  const frame = await box.boundingBox();
  expect(Math.abs((frame?.height ?? 0) - 239)).toBeLessThanOrEqual(1);
  const metrics = await box.evaluate((element) => ({
    client: element.clientHeight,
    scroll: element.scrollHeight,
  }));
  expect(metrics.scroll).toBeGreaterThan(metrics.client);
  await shot(page, testInfo, '05-tree-bound');
  // The page keeps its height: the box takes the extra rows, not the document.
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    before,
  );
  // The box takes keyboard focus, scrolls with the keyboard, and the header stays put.
  await box.focus();
  await expect(box).toBeFocused();
  await page.keyboard.press('End');
  await expect
    .poll(() => box.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const scrolledFrame = await box.boundingBox();
  const header = await section.getByRole('columnheader').first().boundingBox();
  expect(
    Math.abs((header?.y ?? 0) - (scrolledFrame?.y ?? 0)),
  ).toBeLessThanOrEqual(2);
  await shot(page, testInfo, '05-tree-bound-keyboard');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('keeps the page height when the users tree opens', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await openFleetStatus(page);
  const section = page.locator('section.sec').filter({
    has: page.getByRole('heading', {
      name: 'Users by organization unit',
      exact: true,
    }),
  });
  const box = section.locator('.tree-scroll');
  const before = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  const boxBefore = await box.boundingBox();
  await section.getByRole('button', { name: 'Expand /Students' }).click();
  await expect(
    section.getByRole('link', { name: '2,980 users in /Students/High School' }),
  ).toBeVisible();
  // The open rows scroll inside the box; the box and the document keep their height.
  const boxAfter = await box.boundingBox();
  expect(
    Math.abs((boxAfter?.height ?? 0) - (boxBefore?.height ?? 0)),
  ).toBeLessThanOrEqual(1);
  const metrics = await box.evaluate((element) => ({
    client: element.clientHeight,
    scroll: element.scrollHeight,
  }));
  expect(metrics.scroll).toBeGreaterThan(metrics.client);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    before,
  );
  // The box keeps its keyboard path and its sticky header while it scrolls.
  await box.focus();
  await expect(box).toBeFocused();
  await page.keyboard.press('End');
  await expect
    .poll(() => box.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const header = await section.getByRole('columnheader').first().boundingBox();
  const frame = await box.boundingBox();
  expect(Math.abs((header?.y ?? 0) - (frame?.y ?? 0))).toBeLessThanOrEqual(2);
  await shot(page, testInfo, '25-users-tree-stable');
});

test('keeps the page height when either tree opens in one column', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await signIn(page);
  await openFleetStatus(page);
  const section = (name: string) =>
    page.locator('section.sec').filter({
      has: page.getByRole('heading', { name, exact: true }),
    });
  const devices = section('Devices by organization unit');
  const users = section('Users by organization unit');
  const deviceBox = devices.locator('.tree-scroll');
  const userBox = users.locator('.tree-scroll');
  const before = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  const deviceBefore = await deviceBox.boundingBox();
  const userBefore = await userBox.boundingBox();
  await devices.getByRole('button', { name: 'Expand /Carts' }).click();
  await devices.getByRole('button', { name: 'Expand /Students' }).click();
  await users.getByRole('button', { name: 'Expand /Students' }).click();
  await expect(
    devices.getByRole('link', {
      name: '1,904 devices in /Students/High School',
    }),
  ).toBeVisible();
  await expect(
    users.getByRole('link', { name: '2,980 users in /Students/High School' }),
  ).toBeVisible();
  for (const [box, height] of [
    [deviceBox, deviceBefore?.height ?? 0],
    [userBox, userBefore?.height ?? 0],
  ] as const) {
    const frame = await box.boundingBox();
    expect(Math.abs((frame?.height ?? 0) - height)).toBeLessThanOrEqual(1);
    const metrics = await box.evaluate((element) => ({
      client: element.clientHeight,
      scroll: element.scrollHeight,
    }));
    expect(metrics.scroll).toBeGreaterThan(metrics.client);
  }
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    before,
  );
  // The single-column device tree keeps its sticky header while the box scrolls.
  await deviceBox.focus();
  await page.keyboard.press('End');
  await expect
    .poll(() => deviceBox.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const header = await devices.getByRole('columnheader').first().boundingBox();
  const frame = await deviceBox.boundingBox();
  expect(Math.abs((header?.y ?? 0) - (frame?.y ?? 0))).toBeLessThanOrEqual(2);
  await shot(page, testInfo, '26-tree-stable-one-column');
});

/** Compares a rendered count link with its builder output by pathname and decoded filters. */
async function expectLinkTarget(
  link: Locator,
  expected: string | null,
  name: string,
) {
  expect(expected, name).not.toBeNull();
  const rendered = new URL(
    (await link.getAttribute('href')) ?? '',
    'http://rendered',
  );
  const built = new URL(expected ?? '', 'http://built');
  expect(rendered.pathname, name).toBe(built.pathname);
  // URLSearchParams decodes the JSON value, so equivalent percent encoding still matches.
  expect(rendered.searchParams.get('filters'), name).toBe(
    built.searchParams.get('filters'),
  );
}

interface RenderedLinkCheck {
  section: string;
  name: string;
  link: string | null;
}

test('renders every count link from its link function', async ({ page }) => {
  await signIn(page);
  await openFleetStatus(page);
  const device = answer() as unknown as DeviceFleetStatus;
  const user = userAnswer() as unknown as UserFleetStatus;
  const checks: RenderedLinkCheck[] = [
    {
      section: 'Devices status',
      name: '4,771 devices, active',
      link: deviceFleetStatusLink(device, {
        section: 'devices',
        key: 'active',
      }),
    },
    {
      section: 'Devices status',
      name: '41 devices, disabled',
      link: deviceFleetStatusLink(device, {
        section: 'devices',
        key: 'disabled',
      }),
    },
    {
      section: 'Devices status',
      name: '37 devices, deprovisioned',
      link: deviceFleetStatusLink(device, {
        section: 'devices',
        key: 'deprovisioned',
      }),
    },
    {
      section: 'Devices status',
      name: '4,849 devices in district',
      link: deviceFleetStatusLink(device, { section: 'devices', key: 'total' }),
    },
    {
      section: 'Devices by organization unit',
      name: '4,812 devices in all organization units',
      link: deviceFleetStatusLink(device, { section: 'orgUnits', path: '/' }),
    },
    {
      section: 'Devices by organization unit',
      name: '775 devices in /Carts',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Carts',
      }),
    },
    {
      section: 'Devices by organization unit',
      name: '622 devices in /Staff',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Staff',
      }),
    },
    {
      section: 'Devices by organization unit',
      name: '3,415 devices in /Students',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Students',
      }),
    },
    {
      section: 'Devices by organization unit',
      name: '37 deprovisioned devices',
      link: deviceFleetStatusLink(device, {
        section: 'devices',
        key: 'deprovisioned',
      }),
    },
    {
      section: 'No recent contact',
      name: '3,960 devices, last contact 0 to 7 days',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'days0to7',
      }),
    },
    {
      section: 'No recent contact',
      name: '488 devices, last contact 8 to 28 days',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'days8to28',
      }),
    },
    {
      section: 'No recent contact',
      name: '241 devices, last contact 29 to 90 days',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'days29to90',
      }),
    },
    {
      section: 'No recent contact',
      name: '96 devices, last contact Over 90 days',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'over90',
      }),
    },
    {
      section: 'No recent contact',
      name: '27 devices, last contact Never',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'never',
      }),
    },
    {
      section: 'No recent contact',
      name: '364 devices with no recent contact',
      link: deviceFleetStatusLink(device, {
        section: 'contact',
        key: 'noRecentContact',
      }),
    },
    {
      section: 'Battery',
      name: '3,702 devices, battery Normal',
      link: deviceFleetStatusLink(device, {
        section: 'battery',
        key: 'normal',
      }),
    },
    {
      section: 'Battery',
      name: '418 devices, battery Replace soon',
      link: deviceFleetStatusLink(device, {
        section: 'battery',
        key: 'replaceSoon',
      }),
    },
    {
      section: 'Battery',
      name: '205 devices, battery Replace now',
      link: deviceFleetStatusLink(device, {
        section: 'battery',
        key: 'replaceNow',
      }),
    },
    {
      section: 'Battery',
      name: '451 devices, battery No battery report',
      link: deviceFleetStatusLink(device, {
        section: 'battery',
        key: 'noReport',
      }),
    },
    {
      section: 'Battery',
      name: '36 devices, battery Unavailable',
      link: deviceFleetStatusLink(device, {
        section: 'battery',
        key: 'unavailable',
      }),
    },
    {
      section: 'Auto-update expiration',
      name: '312 devices, auto-update Expired',
      link: deviceFleetStatusLink(device, {
        section: 'autoUpdate',
        key: 'expired',
      }),
    },
    {
      section: 'Auto-update expiration',
      name: '640 devices, auto-update Within 12 months',
      link: deviceFleetStatusLink(device, {
        section: 'autoUpdate',
        key: 'within12Months',
      }),
    },
    {
      section: 'Auto-update expiration',
      name: '3,801 devices, auto-update Later',
      link: deviceFleetStatusLink(device, {
        section: 'autoUpdate',
        key: 'later',
      }),
    },
    {
      section: 'Auto-update expiration',
      name: '59 devices, auto-update No data',
      link: deviceFleetStatusLink(device, {
        section: 'autoUpdate',
        key: 'noData',
      }),
    },
    {
      section: 'Users status',
      name: '6,070 users, active',
      link: userFleetStatusLink(user, { section: 'users', key: 'active' }),
    },
    {
      section: 'Users status',
      name: '112 users, suspended',
      link: userFleetStatusLink(user, { section: 'users', key: 'suspended' }),
    },
    {
      section: 'Users status',
      name: '58 users, archived',
      link: userFleetStatusLink(user, { section: 'users', key: 'archived' }),
    },
    {
      section: 'Users status',
      name: '6,240 users in district',
      link: userFleetStatusLink(user, { section: 'users', key: 'total' }),
    },
    {
      section: 'Users status',
      name: '48 users, admins',
      link: userFleetStatusLink(user, { section: 'users', key: 'admins' }),
    },
    {
      section: 'Users status',
      name: '9 users, admins without 2-step verification',
      link: userFleetStatusLink(user, {
        section: 'users',
        key: 'adminsWithoutTwoStep',
      }),
    },
    {
      section: 'Users by organization unit',
      name: '6,240 users in all organization units',
      link: userFleetStatusLink(user, { section: 'orgUnits', path: '/' }),
    },
    {
      section: 'Users by organization unit',
      name: '850 users in /Staff',
      link: userFleetStatusLink(user, { section: 'orgUnits', path: '/Staff' }),
    },
    {
      section: 'Users by organization unit',
      name: '5,390 users in /Students',
      link: userFleetStatusLink(user, {
        section: 'orgUnits',
        path: '/Students',
      }),
    },
  ];
  const compare = async (group: RenderedLinkCheck[]) => {
    for (const check of group) {
      const section = page.locator('section.sec').filter({
        has: page.getByRole('heading', {
          name: check.section,
          exact: true,
        }),
      });
      const link = section.getByRole('link', {
        name: check.name,
        exact: true,
      });
      await expect(link, check.name).toHaveCount(1);
      await expectLinkTarget(link, check.link, check.name);
    }
  };
  await compare(checks);
  // The reachable child rows of both trees also keep their builder targets.
  const deviceTree = page.getByRole('table', {
    name: 'Devices by organization unit',
  });
  await deviceTree.getByRole('button', { name: 'Expand /Carts' }).click();
  await deviceTree.getByRole('button', { name: 'Expand /Students' }).click();
  const userTree = page.getByRole('table', {
    name: 'Users by organization unit',
  });
  await userTree.getByRole('button', { name: 'Expand /Students' }).click();
  await compare([
    {
      section: 'Devices by organization unit',
      name: '775 devices in /Carts/Library',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Carts/Library',
      }),
    },
    {
      section: 'Devices by organization unit',
      name: '1,904 devices in /Students/High School',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Students/High School',
      }),
    },
    {
      section: 'Devices by organization unit',
      name: '1,511 devices in /Students/Middle School',
      link: deviceFleetStatusLink(device, {
        section: 'orgUnits',
        path: '/Students/Middle School',
      }),
    },
    {
      section: 'Users by organization unit',
      name: '2,980 users in /Students/High School',
      link: userFleetStatusLink(user, {
        section: 'orgUnits',
        path: '/Students/High School',
      }),
    },
    {
      section: 'Users by organization unit',
      name: '2,410 users in /Students/Middle School',
      link: userFleetStatusLink(user, {
        section: 'orgUnits',
        path: '/Students/Middle School',
      }),
    },
  ]);
  // The two admin links are asserted by URL only; fsv3b owns their landing.
});

test('renders a zero count and Other status as plain text', async ({
  page,
}) => {
  await signIn(page, {
    fleet: answer({
      devices: {
        population: 4812,
        total: 4849,
        active: 4771,
        disabled: 41,
        deprovisioned: 37,
        otherStatus: 3,
      },
    }),
    userFleet: userAnswer({
      users: {
        total: 6240,
        active: 6070,
        suspended: 112,
        archived: 0,
        admins: 48,
        adminsWithoutTwoStep: 9,
      },
    }),
  });
  await openFleetStatus(page);
  const otherRow = page
    .locator('section.sec')
    .filter({
      has: page.getByRole('heading', { name: 'Devices status', exact: true }),
    })
    .locator('tr')
    .filter({ hasText: 'Other status' });
  await expect(otherRow.locator('.zero')).toHaveText('3');
  await expect(otherRow.locator('a.count-link')).toHaveCount(0);
  const archivedRow = page
    .locator('section.sec')
    .filter({
      has: page.getByRole('heading', { name: 'Users status', exact: true }),
    })
    .locator('tr')
    .filter({ hasText: 'Archived' });
  await expect(archivedRow.locator('.zero')).toHaveText('0');
  await expect(archivedRow.locator('a.count-link')).toHaveCount(0);
  // The builder agrees: neither count has a target.
  const device = answer() as unknown as DeviceFleetStatus;
  const user = userAnswer() as unknown as UserFleetStatus;
  expect(
    deviceFleetStatusLink(device, { section: 'devices', key: 'otherStatus' }),
  ).toBeNull();
  expect(
    userFleetStatusLink(user, { section: 'users', key: 'archived' }),
  ).not.toBeNull();
  expect(
    userFleetStatusLink(
      userAnswer({
        users: {
          total: 6240,
          active: 6070,
          suspended: 112,
          archived: 0,
          admins: 48,
          adminsWithoutTwoStep: 9,
        },
      }) as unknown as UserFleetStatus,
      { section: 'users', key: 'archived' },
    ),
  ).toBeNull();
});

test('lands the Devices page with the count filters and drops the parameter', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  // A count link works from the keyboard, as every link on the page does.
  await page.getByRole('link', { name: '3,415 devices in /Students' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/devices$/);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText('Status');
  await expect(chips.nth(0)).toContainText('Active');
  await expect(chips.nth(1)).toContainText('Organization unit');
  await expect(chips.nth(1)).toContainText('/Students/High School');
  await expect(chips.nth(1)).toContainText('/Students/Middle School');
  // The subtree expanded before the row query, so the chip holds every unit path.
  await expect
    .poll(() =>
      queries.some((body) => body.includes('"/Students/Middle School"')),
    )
    .toBe(true);
  await expect(
    page.getByRole('link', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  await shot(page, testInfo, '27-drill-organization-unit');
});

test('lands /Students from the answer when the OU list omits a unit', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    // The built list drops the path that the Active devices hold.
    orgUnitList: orgUnits
      .filter((unit) => unit.path !== '/Students/High School')
      .map((unit) => ({ path: unit.path, devices: unit.own })),
  });
  const fleetReads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/fleet-status')
      fleetReads.push(request.url());
  });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  expect(fleetReads).toHaveLength(1);
  await page.getByRole('link', { name: '3,415 devices in /Students' }).click();
  await expect(page).toHaveURL(/\/devices$/);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toContainText(
    '/Students, /Students/High School, /Students/Middle School',
  );
  // The landing expanded from the count answer, so it reads no second answer.
  expect(fleetReads).toHaveLength(1);
  await expect
    .poll(() =>
      queries.some(
        (body) =>
          body.includes('"/Students"') &&
          body.includes('"/Students/High School"') &&
          body.includes('"/Students/Middle School"'),
      ),
    )
    .toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: shotPath(testInfo, '11-devices-students-landing'),
  });
});

test('lands the /Students link URL directly on Devices', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const fleetReads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/fleet-status')
      fleetReads.push(request.url());
  });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  const filters = encodeURIComponent(
    JSON.stringify([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'orgUnitPath', operator: 'within', path: '/Students' },
    ]),
  );
  await page.goto(`/devices?filters=${filters}`);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toContainText(
    '/Students, /Students/High School, /Students/Middle School',
  );
  await expect(page).toHaveURL(/\/devices$/);
  // One answer read fills the empty store, and the landing spends the parameter.
  expect(fleetReads).toHaveLength(1);
  await expect
    .poll(() =>
      queries.some(
        (body) =>
          body.includes('"/Students"') &&
          body.includes('"/Students/High School"') &&
          body.includes('"/Students/Middle School"'),
      ),
    )
    .toBe(true);
  await shot(page, testInfo, '11-direct-drill-answer-paths');
});

test('keeps the direct link filters when the count route fails', async ({
  page,
}) => {
  await signIn(page, { fleetStatus: 503 });
  const filters = encodeURIComponent(
    JSON.stringify([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'orgUnitPath', operator: 'within', path: '/Students' },
    ]),
  );
  await page.goto(`/devices?filters=${filters}`);
  await expect(
    page.getByText(
      'This Fleet Status link is not valid. The filters did not change.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/filters=/);
  await expect(page.locator('.chip-body')).toHaveCount(0);
});

/** A gate that the test opens when a held count read may answer. */
function heldGate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

const studentsLink = encodeURIComponent(
  JSON.stringify([
    { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
    { field: 'orgUnitPath', operator: 'within', path: '/Students' },
  ]),
);

test('keeps the Fleet Status answer when an older landing read answers last', async ({
  page,
}) => {
  const landing = heldGate();
  const current = heldGate();
  await signIn(page, {
    fleetWait: async (read) => {
      if (read === 1) await landing.promise;
      if (read === 2) await current.promise;
    },
  });
  await page.goto(`/devices?filters=${studentsLink}`);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  // The direct link holds its count read. The page then takes the same root store.
  await page.getByRole('link', { name: 'Fleet Status', exact: true }).click();
  await expect(page).toHaveURL(/\/fleet-status$/);
  await expect(
    page.getByRole('heading', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Loading device inventory…')).toBeVisible();
  // The obsolete landing answers first. Its cleanup must not release the current page.
  landing.open();
  await page.waitForTimeout(250);
  current.open();
  await expect(
    page.getByRole('heading', { name: 'Battery', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Loading device inventory…')).toHaveCount(0);
});

for (const way of ['a link', 'browser Back'] as const)
  test(`keeps the cleared filters when the person leaves Devices by ${way} and returns`, async ({
    page,
  }) => {
    const count = heldGate();
    const scripts = heldGate();
    const account = page.getByRole('heading', { name: 'Your account' });
    const devices = page.getByRole('heading', { name: 'Devices', exact: true });
    const chips = page.locator('.chip-body');
    await signIn(page, { fleetWait: () => count.promise });
    // The link is the next history entry of the account page. After the reload the script of
    // that page is not loaded, so browser Back opens it slowly too.
    await page.goto('/account');
    await expect(account).toBeVisible();
    await page.evaluate(
      (url) => history.pushState(null, '', url),
      `/devices?filters=${studentsLink}`,
    );
    await page.reload();
    await expect(devices).toBeVisible();
    const script = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('.js'),
    );
    await page.route('**/*.js', async (route) => {
      await scripts.promise;
      return route.continue();
    });
    if (way === 'browser Back') await page.goBack();
    else
      await page
        .getByRole('navigation')
        .getByRole('link', { name: 'Your account', exact: true })
        .click();
    await script;
    count.open();
    await expect(chips).toHaveCount(2);
    await page
      .getByRole('button', { name: 'Clear filters', exact: true })
      .click();
    await expect(chips).toHaveCount(0);
    scripts.open();
    await expect(account).toBeVisible();
    await expect(page).toHaveURL(/\/account$/);
    if (way === 'browser Back') await page.goForward();
    else await page.goBack();
    await expect(devices).toBeVisible();
    await expect(page).toHaveURL(/\/devices$/);
    await expect(
      page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
    ).toBeVisible();
    await expect(chips).toHaveCount(0);
  });

test('keeps following full syncs after an obsolete landing read answers', async ({
  page,
}) => {
  const landing = heldGate();
  await signIn(page, {
    fleetWait: async (read) => {
      if (read === 1) await landing.promise;
    },
  });
  const reads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/fleet-status')
      reads.push(request.url());
  });
  await page.goto(`/devices?filters=${studentsLink}`);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Fleet Status', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Battery', exact: true }),
  ).toBeVisible();
  await liveStreams(page).waitForOpen('/api/events');
  expect(reads).toHaveLength(2);
  // A full sync reloads the current counts.
  await liveStreams(page).send('/api/events', 'full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: sync(),
  });
  await expect.poll(() => reads.length).toBe(3);
  // The obsolete landing answers after the current page settled.
  landing.open();
  await page.waitForTimeout(150);
  // The current page still follows its stream, so a second full sync reads again.
  await liveStreams(page).send('/api/events', 'full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: sync(),
  });
  await expect.poll(() => reads.length).toBe(4);
});

test('renders the device part while the user count read is held', async ({
  page,
}, testInfo) => {
  const held = heldGate();
  await signIn(page, {
    userFleetWait: async () => held.promise,
  });
  await page.goto('/fleet-status');
  // The device answer settled first: its header and all five sections render at once.
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'No recent contact' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Battery' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Auto-update expiration' }),
  ).toBeVisible();
  await expect(page.locator('.fresh .what')).toHaveText(['Devices']);
  await expect(page.getByText('Loading user counts…')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Users status' })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toHaveCount(0);
  await shot(page, testInfo, '22-device-ready-user-held');
  held.open();
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toBeVisible();
  await expect(page.getByText('Loading user counts…')).toHaveCount(0);
  await expect(page.locator('.fresh .what')).toHaveText(['Devices', 'Users']);
});

test('renders the user part while the device count read is held', async ({
  page,
}, testInfo) => {
  const held = heldGate();
  await signIn(page, {
    fleetWait: async () => held.promise,
  });
  await page.goto('/fleet-status');
  // The user answer settled first: the Users line and both user sections render at once.
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Users status' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toBeVisible();
  await expect(page.locator('.fresh .what')).toHaveText(['Users']);
  await expect(page.getByText('Loading device inventory…')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toHaveCount(0);
  await shot(page, testInfo, '23-user-ready-device-held');
  held.open();
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toBeVisible();
  await expect(page.getByText('Loading device inventory…')).toHaveCount(0);
  await expect(page.locator('.fresh .what')).toHaveText(['Devices', 'Users']);
});

test('shows the failed sync with the stale banner and Stale sections', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    fleet: answer({
      sync: sync({ status: 'failed', failure: 'quota', stale: true }),
    }),
  });
  await openFleetStatus(page);
  await expect(page.getByText('Failed', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Inventory observation is stale' }),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Google limited the requests. Refresh again later. Current data stays visible during refresh.',
    ),
  ).toBeVisible();
  await expect(page.locator('section.sec.is-stale')).toHaveCount(5);
  await expect(page.locator('section.sec .stale')).toHaveCount(5);
  await expect(
    page.getByRole('link', { name: '205 devices, battery Replace now' }),
  ).toBeVisible();
  // The approved stale banner keeps the paragraph margin: 104 px high.
  const banner = await page.locator('section.banner').boundingBox();
  expect(Math.abs((banner?.height ?? 0) - 104)).toBeLessThanOrEqual(2);
  await shot(page, testInfo, '09-stale-failed');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('shows the first-run card and starts a refresh', async ({
  page,
}, testInfo) => {
  let starts = 0;
  await signIn(page, {
    fleet: answer({
      sync: sync({
        status: 'never',
        observedAt: null,
        deviceCount: 0,
      }),
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
    userFleet: userAnswer({
      sync: userSync({ status: 'never', observedAt: null, userCount: 0 }),
      users: null,
      orgUnits: null,
    }),
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/sync') starts += 1;
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Campus Commander has not read devices or users from Google Workspace.',
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Fleet Status help' }),
  ).toBeVisible();
  await expect(page.locator('section.sec')).toHaveCount(0);
  // The approved first-run geometry: a 24 px head and a 142 px card.
  const head = await page.locator('.empty-head').boundingBox();
  const card = await page.locator('section.empty-card').boundingBox();
  expect(Math.abs((head?.height ?? 0) - 24)).toBeLessThanOrEqual(1);
  expect(Math.abs((card?.height ?? 0) - 142)).toBeLessThanOrEqual(2);
  await shot(page, testInfo, '08-first-run');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
  await page.getByRole('button', { name: 'Refresh Devices' }).click();
  await expect.poll(() => starts).toBeGreaterThan(0);
});

test('starts the user sync from the first-run card', async ({
  page,
}, testInfo) => {
  let userStarts = 0;
  await signIn(page, {
    fleet: answer({
      sync: sync({ status: 'never', observedAt: null, deviceCount: 0 }),
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
    userFleet: userAnswer({
      sync: userSync({ status: 'never', observedAt: null, userCount: 0 }),
      users: null,
      orgUnits: null,
    }),
    userSyncAnswer: userSync({
      status: 'running',
      observedAt: null,
      userCount: 0,
      startedAt: readAt,
      checkedAt: readAt,
    }),
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/sync') userStarts += 1;
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh Users' });
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => userStarts).toBeGreaterThan(0);
  // The first user sync runs, so the card stays and the button holds focus.
  await expect(page.getByRole('button', { name: 'Refreshing…' })).toBeFocused();
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toBeVisible();
  await expect(
    page.getByText('Reading users from Google Workspace'),
  ).toBeVisible();
  await expect(page.locator('section.sec')).toHaveCount(0);
  await shot(page, testInfo, '08-first-run-users-running');
});

test('shows the battery telemetry state inside the battery section', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    fleet: answer({
      sync: sync({ telemetryFailure: 'network-failure' }),
      battery: {
        normal: 0,
        replaceSoon: 0,
        replaceNow: 0,
        noReport: 0,
        unavailable: 4812,
      },
    }),
  });
  await openFleetStatus(page);
  const battery = page.locator('section.sec', { hasText: 'Battery' });
  await expect(
    battery.getByRole('heading', { name: 'Battery data is unavailable' }),
  ).toBeVisible();
  await expect(
    battery.getByText(
      'Campus Commander could not read battery telemetry during the last refresh.',
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'No recent contact' }),
  ).toBeVisible();
  await expect(page.locator('section.sec .sec-note')).toHaveCount(1);
  await shot(page, testInfo, '10-telemetry-unavailable');
});

test('shows the exact age on hover and on keyboard focus', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await openFleetStatus(page);
  const time = page.locator('.fresh').first().locator('.time');
  const exact = await time.getAttribute('title');
  expect(exact).toMatch(/\d/);
  await expect(time.locator('.exact')).toBeHidden();
  await time.focus();
  await expect(time.locator('.exact')).toBeVisible();
  await expect(time).toBeFocused();
  await shot(
    page,
    testInfo,
    'freshness-exact-time',
    page.locator('.filter-row'),
  );
  await page.keyboard.press('Escape');
  await time.hover();
  await expect(time.locator('.exact')).toBeVisible();
  // The Users line carries its own exact time.
  const usersTime = page.locator('.fresh').nth(1).locator('.time');
  await usersTime.focus();
  await expect(usersTime.locator('.exact')).toBeVisible();
  await expect(usersTime).not.toHaveAttribute('title', exact ?? '');
});

test('keeps the seven sections readable in a narrow window', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signIn(page);
  await openFleetStatus(page);
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByRole('heading', { name: 'Battery' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Users status' }),
  ).toBeVisible();
  await expect(page.locator('section.sec')).toHaveCount(7);
  await expect(
    page
      .getByRole('table', { name: 'Devices by organization unit' })
      .getByRole('button', { name: 'Expand /Students' }),
  ).toBeVisible();
  await shot(page, testInfo, '10-narrow-320');
  // A 200 percent zoom keeps the layout inside the viewport.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    document.body.style.zoom = '2';
  });
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
});

test('sends a person with neither Device Read nor User Read to the account page', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
  });
  await page.goto('/fleet-status');
  await expect(page).toHaveURL(/\/account/);
  await expect(
    page.getByRole('link', { name: 'Fleet Status', exact: true }),
  ).toHaveCount(0);
  await shot(page, testInfo, '20-navigation-hidden');
});

test('shows the route failure without zero counts and retries', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    fleetStatus: 503,
  });
  await page.goto('/fleet-status');
  await expect(page.getByText('The device counts did not load.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Battery' })).toHaveCount(0);
  // The user half answers, so its line and both sections stay.
  await expect(page.getByText('Last full sync 3 hours ago')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Users status' }),
  ).toBeVisible();
  await shot(page, testInfo, '16-device-route-failure');
});

test('hides the device sections when the count route answers 403', async ({
  page,
}, testInfo) => {
  await signIn(page, { fleetStatus: 403 });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  // The user half answers, so its two sections stay.
  await expect(page.locator('section.sec')).toHaveCount(2);
  await expect(
    page.getByRole('heading', { name: 'Users status' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Battery' })).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toHaveCount(0);
  await expect(page.getByText('The device counts did not load.')).toHaveCount(
    0,
  );
  await shot(page, testInfo, '17-device-403');
});

test('drills Replace now to the grid with both chips and no note box', async ({
  page,
}, testInfo) => {
  await signIn(page, { matching: 205 });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  await page
    .getByRole('link', { name: '205 devices, battery Replace now' })
    .click();
  await expect(page).toHaveURL(/\/devices$/);
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText('Status');
  await expect(chips.nth(0)).toContainText('Active');
  await expect(chips.nth(0)).toContainText('Disabled');
  await expect(chips.nth(1)).toContainText('Battery');
  await expect(chips.nth(1)).toContainText('Replace now');
  await expect
    .poll(() => queries.some((value) => value.includes('"battery"')))
    .toBe(true);
  const body = queries.find((value) => value.includes('"battery"')) ?? '';
  expect(body).toContain('"replace-now"');
  expect(body).toContain('"ACTIVE"');
  expect(body).toContain('"DISABLED"');
  // N1 A leaves the selection note out. With every device action granted, no note line shows.
  const notes = await page.locator('.action-note p').allTextContents();
  expect(notes).toEqual([]);
  await expect(
    page.getByText('205 matching devices · 4,849 in district'),
  ).toBeVisible();
  await expect(page.getByText('1 to 100 of 205. Page 1 of 3')).toBeVisible();
  await shot(page, testInfo, '26-drill-battery');
});

test('drills Disabled to the grid with one Status chip', async ({
  page,
}, testInfo) => {
  await signIn(page, { matching: 41 });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  await page.getByRole('link', { name: '41 devices, disabled' }).click();
  await expect(page).toHaveURL(/\/devices$/);
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText('Status');
  await expect(chips.first()).toContainText('Disabled');
  await expect
    .poll(() => queries.some((value) => value.includes('"DISABLED"')))
    .toBe(true);
  const body = queries.find((value) => value.includes('"DISABLED"')) ?? '';
  expect(body).not.toContain('"ACTIVE"');
  await expect(
    page.getByText('41 matching devices · 4,849 in district'),
  ).toBeVisible();
  await shot(page, testInfo, '04-drill-device-disabled');
});

test('lands Devices In district with no chip', async ({ page }, testInfo) => {
  await signIn(page, { matching: 4849 });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  await page.getByRole('link', { name: '4,849 devices in district' }).click();
  await expect(page).toHaveURL(/\/devices$/);
  await expect(page.locator('.chip-body')).toHaveCount(0);
  await expect.poll(() => queries.length).toBeGreaterThan(0);
  await expect(
    page.getByText('4,849 matching devices · 4,849 in district'),
  ).toBeVisible();
  await shot(page, testInfo, '29-drill-devices-in-district');
});

test('drills Expired auto-update to the grid with both chips', async ({
  page,
}, testInfo) => {
  await signIn(page, { matching: 312 });
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/devices/query')
      queries.push(request.postData() ?? '');
  });
  await openFleetStatus(page);
  await page
    .getByRole('link', { name: '312 devices, auto-update Expired' })
    .click();
  await expect(page).toHaveURL(/\/devices$/);
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText('Status');
  await expect(chips.nth(0)).toContainText('Active');
  await expect(chips.nth(0)).toContainText('Disabled');
  await expect(chips.nth(1)).toContainText('Auto-update expiration');
  await expect(chips.nth(1)).toContainText('Nov 30, 2026');
  await expect
    .poll(() => queries.some((value) => value.includes('"autoUpdateThrough"')))
    .toBe(true);
  const body =
    queries.find((value) => value.includes('"autoUpdateThrough"')) ?? '';
  expect(body).toContain('"before"');
  expect(body).toContain('2026-11-30');
  await expect(
    page.getByText('312 matching devices · 4,849 in district'),
  ).toBeVisible();
  await shot(page, testInfo, '28-drill-auto-update');
});

test('shows the state line for an invalid filters value and keeps the URL', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/devices?filters=not-json');
  await expect(
    page.getByText(
      'This Fleet Status link is not valid. The filters did not change.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/filters=not-json/);
  await expect(page.locator('.chip-body')).toHaveCount(0);
});

test('keeps the chips when an invalid filters value lands in place', async ({
  page,
}) => {
  await signIn(page);
  // The valid landing applies one chip and drops the parameter.
  await page.goto(
    '/devices?filters=' +
      encodeURIComponent(
        JSON.stringify([
          {
            field: 'status',
            operator: 'is',
            values: ['ACTIVE', 'DISABLED'],
          },
        ]),
      ),
  );
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.nth(0)).toContainText('Status');
  // A later link changes only the parameter, as the router reads it.
  await page.evaluate(() => {
    history.pushState({}, '', '/devices?filters=not-json');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(
    page.getByText(
      'This Fleet Status link is not valid. The filters did not change.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/filters=not-json/);
  await expect(chips).toHaveCount(1);
  await expect(chips.nth(0)).toContainText('Status');
});

test('opens the headline link with the before-or-empty contact chip', async ({
  page,
}) => {
  await signIn(page, { matching: 364 });
  await openFleetStatus(page);
  // The headline works from the keyboard, as every count link does.
  await page
    .getByRole('link', { name: '364 devices with no recent contact' })
    .focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/devices$/);
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText('Status');
  await expect(chips.nth(0)).toContainText('Active');
  await expect(chips.nth(0)).toContainText('Disabled');
  await expect(chips.nth(1)).toContainText(
    'Device contact before or empty: Nov 2, 2026',
  );
  await expect(page.getByText(/364 matching devices/)).toBeVisible();
});

test('reloads the counts when the stream connection is replaced', async ({
  page,
}) => {
  let reads = 0;
  await signIn(page, {
    fleet: () => {
      reads += 1;
      return answer();
    },
  });
  await openFleetStatus(page);
  await liveStreams(page).waitForOpen('/api/events');
  expect(reads).toBe(1);
  // A hidden tab closes the stream, and a visible tab opens a replacement.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => liveStreams(page).openCount('/api/events')).toBe(0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => reads).toBe(2);
  expect(await liveStreams(page).constructedCount('/api/events')).toBe(2);
});

test('sends no count read on an entity-batch event', async ({ page }) => {
  let reads = 0;
  await signIn(page, {
    fleet: () => {
      reads += 1;
      return answer();
    },
  });
  await openFleetStatus(page);
  await liveStreams(page).waitForOpen('/api/events');
  expect(reads).toBe(1);
  await liveStreams(page).send('/api/events', 'entity-batch', {
    type: 'entity-batch',
    entityType: 'device',
    ids: ['synthetic-device-1'],
    removedIds: [],
  });
  await page.waitForTimeout(750);
  expect(reads).toBe(1);
});

test('reloads the counts on a full-sync event', async ({ page }) => {
  let observed = observedAt;
  await signIn(page, {
    fleet: () => answer({ sync: sync({ observedAt: observed }) }),
  });
  await openFleetStatus(page);
  const time = page.locator('.fresh').first().locator('.time');
  const before = await time.getAttribute('title');
  observed = '2020-01-01T00:00:00.000Z';
  await liveStreams(page).send('/api/events', 'full-sync', {
    type: 'full-sync',
    entityType: 'device',
    sync: sync({ observedAt: observed }),
  });
  await expect(page.locator('.fresh').first().locator('.age')).toHaveText(
    /Last full sync [\d,]+ days ago/,
  );
  await expect(time).not.toHaveAttribute('title', before ?? '');
});

test('keeps focus on Refresh Devices after the sync starts', async ({
  page,
}) => {
  await signIn(page, {
    syncAnswer: sync({
      status: 'running',
      startedAt: readAt,
      checkedAt: readAt,
    }),
  });
  await openFleetStatus(page);
  const refresh = page.getByRole('button', { name: 'Refresh Devices' });
  await refresh.focus();
  await page.keyboard.press('Enter');
  const running = page.getByRole('button', { name: 'Refreshing…' });
  await expect(running).toBeFocused();
  await expect(running).toHaveAttribute('aria-disabled', 'true');
  await expect(
    page.getByRole('link', { name: '205 devices, battery Replace now' }),
  ).toBeVisible();
});

test('draws the overview in the dark theme', async ({ page }, testInfo) => {
  await signIn(page, { theme: 'dark' });
  await openFleetStatus(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
  await shot(page, testInfo, '01-overview-dark');
});

test('shows Fleet Status to a person without User Read', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    grants: devicesOnlyGrants,
    displayName: 'Sam Ruiz',
    scoped: true,
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('link', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Users', exact: true }),
  ).toHaveCount(0);
  // Frame 07: the Device Read only navigation keeps Devices, Fleet Status, and Jobs.
  const navLabels = await page
    .locator('nav a[aria-label]')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(navLabels).toEqual([
    'Devices',
    'Fleet Status',
    'Jobs',
    'Your account',
  ]);
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toBeVisible();
  // No user part for this person (frame 09).
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await expect(page.locator('.fresh .what')).toHaveText(['Devices']);
  await expect(page.locator('section.sec h2')).toHaveText([
    'Devices status',
    'Devices by organization unit',
    'No recent contact',
    'Battery',
    'Auto-update expiration',
  ]);
  await expect(page.locator('section.sec')).toHaveCount(5);
  await expect(page.getByRole('button', { name: 'Refresh Users' })).toHaveCount(
    0,
  );
  await shot(page, testInfo, '07-devices-only');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('shows the user part alone to a person without Device Read', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    grants: usersOnlyGrants,
    displayName: 'Dana Park',
    scoped: true,
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('link', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  // Frame 06: User Read alone keeps Users, Fleet Status, Jobs, and Your account.
  // The owner approved the Jobs menu entry for this person on 2026-12-14.
  const navLabels = await page
    .locator('nav a[aria-label]')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(navLabels).toEqual(['Users', 'Fleet Status', 'Jobs', 'Your account']);
  const headings = page.locator('section.sec h2');
  await expect(headings).toHaveText([
    'Users status',
    'Users by organization unit',
  ]);
  await expect(page.locator('.fresh .what')).toHaveText(['Users']);
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '1,904 devices in /Students/High School' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '5,390 users in /Students' }),
  ).toBeVisible();
  await shot(page, testInfo, '06-users-only');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('keeps the device part in the mixed first run when users are not read', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    userFleet: userAnswer({
      sync: userSync({ status: 'never', observedAt: null, userCount: 0 }),
      users: null,
      orgUnits: null,
    }),
  });
  await page.goto('/fleet-status');
  // One entity has data and the other does not, so the card gives way to the header.
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toHaveCount(0);
  await expect(page.locator('.fresh .what')).toHaveText(['Devices', 'Users']);
  await expect(page.locator('.fresh .age')).toHaveText([
    'Last full sync 2 hours ago',
    'Not read yet',
  ]);
  // The unread entity keeps its refresh button in the header.
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(page.locator('section.sec h2')).toHaveText([
    'Devices status',
    'Devices by organization unit',
    'No recent contact',
    'Battery',
    'Auto-update expiration',
  ]);
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await shot(page, testInfo, '14-mixed-first-run-devices');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('keeps the user part in the mixed first run when devices are not read', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    fleet: answer({
      sync: sync({ status: 'never', observedAt: null, deviceCount: 0 }),
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toHaveCount(0);
  await expect(page.locator('.fresh .what')).toHaveText(['Devices', 'Users']);
  await expect(page.locator('.fresh .age')).toHaveText([
    'Not read yet',
    'Last full sync 3 hours ago',
  ]);
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(page.locator('section.sec h2')).toHaveText([
    'Users status',
    'Users by organization unit',
  ]);
  await expect(
    page.getByRole('heading', { name: 'Devices by organization unit' }),
  ).toHaveCount(0);
  await shot(page, testInfo, '15-mixed-first-run-users');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('opens a user organization unit from its own toggle and keeps focus', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await openFleetStatus(page);
  const tree = page.getByRole('table', { name: 'Users by organization unit' });
  const toggle = tree.getByRole('button', { name: 'Expand /Students' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  const open = tree.getByRole('button', { name: 'Collapse /Students' });
  await expect(open).toHaveAttribute('aria-expanded', 'true');
  await expect(open).toBeFocused();
  await expect(
    tree.getByRole('link', { name: '2,980 users in /Students/High School' }),
  ).toBeVisible();
  await expect(
    tree.getByRole('link', { name: '2,410 users in /Students/Middle School' }),
  ).toBeVisible();
  await shot(page, testInfo, '12-user-tree-expanded');
  // The device tree stays closed.
  await expect(
    page
      .getByRole('table', { name: 'Devices by organization unit' })
      .getByRole('button', { name: 'Expand /Students' }),
  ).toHaveAttribute('aria-expanded', 'false');
});

/** The 100 users of the first grid page behind the /Staff count. */
const staffUsers = Array.from({ length: 100 }, (_, index) => ({
  userId: `11000000000000${String(index + 1).padStart(6, '0')}`,
  primaryEmail: `staff.member.${index + 1}@example.org`,
  orgUnitPath: '/Staff',
  givenName: 'Staff',
  familyName: `Member ${index + 1}`,
  fullName: `Staff Member ${index + 1}`,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: '2026-11-30T09:00:00.000Z',
  creationTime: '2026-01-05T09:00:00.000Z',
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
}));

/**
 * The Users page routes that a settled drill-through reads: its rows, its counts, its
 * selection, and the filter lists. Every other route falls back to the shared answer.
 */
async function mockUsersGrid(page: Page) {
  await page.route('**/api/users/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/users/query') {
      // The landing count follows the chip: Suspended 112, Archived 58, Admins 48.
      const body = route.request().postDataJSON() as {
        predicates?: unknown;
      } | null;
      const filters = JSON.stringify(body?.predicates ?? []);
      const matching = filters.includes('"suspended"')
        ? 112
        : filters.includes('"archived"')
          ? 58
          : filters.includes('"adminRole"')
            ? 48
            : 850;
      return route.fulfill({
        json: {
          page: userPageSchema.parse({
            rows: staffUsers,
            matching,
            total: 6240,
            observedAt: userObservedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (path === '/api/users/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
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
          observedAt: userObservedAt,
        },
      });
    if (path === '/api/users/org-units')
      return route.fulfill({
        json: { orgUnits: [{ path: '/Staff', users: 850 }] },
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
    return route.fallback();
  });
}

test('drills a user count to the Users page with the built filters', async ({
  page,
}, testInfo) => {
  await signIn(page);
  // The route event carries the built filters. The page then clears the parameter, so the
  // test never reads the transient URL.
  const landings: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    if (url.pathname === '/users') landings.push(url.search);
  });
  // The landing reads the user count to expand /Staff. This read proves the filters arrived.
  const countReads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/fleet-status')
      countReads.push(request.url());
  });
  await mockUsersGrid(page);
  await openFleetStatus(page);
  const readsBefore = countReads.length;
  await page.getByRole('link', { name: '850 users in /Staff' }).click();
  await expect.poll(() => countReads.length - readsBefore).toBe(1);
  await expect
    .poll(() => landings.find((search) => search.includes('filters=')) ?? '')
    .toContain('filters=');
  const landing = landings.find((search) => search.includes('filters=')) ?? '';
  expect(
    JSON.parse(new URLSearchParams(landing).get('filters') ?? '[]'),
  ).toEqual([{ field: 'orgUnitPath', operator: 'within', path: '/Staff' }]);
  // The settled state that the page promises: one chip, the counts, and the grid.
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toHaveText('Organization unit · /Staff');
  await expect(
    page.getByText('850 matching users · 6,240 in district'),
  ).toBeVisible();
  await expect(page.getByText('1 to 100 of 850. Page 1 of 9')).toBeVisible();
  // The page applies the filters, then clears the parameter from the URL by design.
  await expect(page).toHaveURL(/\/users$/);
  await shot(page, testInfo, '20-user-drill');
});

test('drills Suspended to the Users page with one Status chip', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const landings: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    if (url.pathname === '/users') landings.push(url.search);
  });
  await mockUsersGrid(page);
  await openFleetStatus(page);
  await page.getByRole('link', { name: '112 users, suspended' }).click();
  await expect(page).toHaveURL(/\/users$/);
  await expect
    .poll(() => landings.find((search) => search.includes('filters=')) ?? '')
    .toContain('filters=');
  const landing = landings.find((search) => search.includes('filters=')) ?? '';
  expect(
    JSON.parse(new URLSearchParams(landing).get('filters') ?? '[]'),
  ).toEqual([{ field: 'status', operator: 'is', values: ['suspended'] }]);
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toHaveText('Status · Suspended');
  await expect(
    page.getByText('112 matching users · 6,240 in district'),
  ).toBeVisible();
  await expect(page.getByText('1 to 100 of 112. Page 1 of 2')).toBeVisible();
  await shot(page, testInfo, '03-drill-users-suspended');
});

test('shows the user route failure without zero counts and retries', async ({
  page,
}, testInfo) => {
  let reads = 0;
  await signIn(page, {
    userFleetStatus: 503,
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/fleet-status')
      reads += 1;
  });
  await page.goto('/fleet-status');
  await expect(page.getByText('The user counts did not load.')).toBeVisible();
  // The device half answers, so its five sections stay.
  await expect(page.locator('section.sec')).toHaveCount(5);
  await expect(page.getByRole('heading', { name: 'Battery' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Auto-update expiration' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Suspended users' }),
  ).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Users status' })).toHaveCount(
    0,
  );
  await page
    .getByRole('button', { name: 'Try again for the user counts' })
    .click();
  await expect.poll(() => reads).toBeGreaterThan(1);
  await shot(page, testInfo, '18-user-route-failure');
});

test('hides the user sections when the user count route answers 403', async ({
  page,
}, testInfo) => {
  await signIn(page, { userFleetStatus: 403 });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'Fleet Status', exact: true }),
  ).toBeVisible();
  await expect(page.locator('section.sec')).toHaveCount(5);
  await expect(
    page.getByRole('heading', { name: 'Users by organization unit' }),
  ).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Users status' })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Refresh Users' })).toHaveCount(
    0,
  );
  await expect(page.getByText('The user counts did not load.')).toHaveCount(0);
  await shot(page, testInfo, '19-user-403');
});

test('marks a failed user sync Failed and keeps the device sections', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    userFleet: userAnswer({
      sync: userSync({ status: 'failed', failure: 'quota', stale: true }),
    }),
  });
  await openFleetStatus(page);
  // One Failed mark, on the Users line: the device half is healthy.
  await expect(page.getByText('Failed', { exact: true })).toHaveCount(1);
  await expect(page.locator('.fresh').nth(1).locator('.failed')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Directory observation is stale' }),
  ).toBeVisible();
  // The built user failure text projects into the banner (design section 10.5, UI-08).
  await expect(
    page.getByText(
      'Google limited the requests. Refresh again later. Current data stays visible during refresh.',
    ),
  ).toBeVisible();
  await expect(page.locator('section.sec.is-stale')).toHaveCount(2);
  await expect(page.locator('section.sec .stale')).toHaveCount(2);
  // The device sections keep their counts and their freshness.
  await expect(
    page.getByRole('link', { name: '205 devices, battery Replace now' }),
  ).toBeVisible();
  await expect(page.locator('.fresh').first().locator('.failed')).toHaveCount(
    0,
  );
  await shot(page, testInfo, '13-user-stale-failed');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('shows the user failure in the shared first-run card', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    fleet: answer({
      sync: sync({ status: 'never', observedAt: null, deviceCount: 0 }),
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
    userFleet: userAnswer({
      sync: userSync({
        status: 'failed',
        failure: 'quota',
        observedAt: null,
        userCount: 0,
      }),
      users: null,
      orgUnits: null,
    }),
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toBeVisible();
  // The card reports the failed user sync and its built reason (UI-05, UI-08).
  await expect(
    page.getByText('Google limited the requests. Refresh again later.'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Campus Commander has not read devices or users from Google Workspace.',
    ),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(page.locator('section.sec')).toHaveCount(0);
  await shot(page, testInfo, '24-first-run-user-failure');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('shows the user failure in the user-only first-run card', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    grants: usersOnlyGrants,
    displayName: 'Sam Ruiz',
    scoped: true,
    userFleet: userAnswer({
      sync: userSync({
        status: 'failed',
        failure: 'quota',
        observedAt: null,
        userCount: 0,
      }),
      users: null,
      orgUnits: null,
    }),
  });
  await page.goto('/fleet-status');
  await expect(
    page.getByRole('heading', { name: 'No inventory yet' }),
  ).toBeVisible();
  await expect(
    page.getByText('Google limited the requests. Refresh again later.'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Users' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh Devices' }),
  ).toHaveCount(0);
  await expect(page.locator('section.sec')).toHaveCount(0);
  await shot(page, testInfo, '25-users-only-first-run-failure');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('reloads only the user counts on a user full sync event', async ({
  page,
}) => {
  let deviceReads = 0;
  let userReads = 0;
  await signIn(page, {
    fleet: () => {
      deviceReads += 1;
      return answer();
    },
    userFleet: () => {
      userReads += 1;
      return userAnswer();
    },
  });
  await openFleetStatus(page);
  await liveStreams(page).waitForOpen('/api/events');
  expect(deviceReads).toBe(1);
  expect(userReads).toBe(1);
  await liveStreams(page).send('/api/events', 'full-sync', {
    type: 'full-sync',
    entityType: 'user',
    sync: userSync({ observedAt: '2020-01-01T00:00:00.000Z' }),
  });
  await expect.poll(() => userReads).toBe(2);
  expect(deviceReads).toBe(1);
});

test('keeps focus on Refresh Users after the sync starts', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    userSyncAnswer: userSync({
      status: 'running',
      startedAt: readAt,
      checkedAt: readAt,
    }),
  });
  await openFleetStatus(page);
  const refresh = page.getByRole('button', { name: 'Refresh Users' });
  await refresh.focus();
  await page.keyboard.press('Enter');
  const running = page.getByRole('button', { name: 'Refreshing…' });
  await expect(running).toBeFocused();
  await expect(running).toHaveAttribute('aria-disabled', 'true');
  await expect(
    page.getByRole('link', { name: '112 users, suspended' }),
  ).toBeVisible();
  await shot(page, testInfo, '21-users-refreshing');
});
