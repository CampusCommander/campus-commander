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
import {
  ASSET_ACTIONS,
  GOOGLE_HEALTH_CAPABILITY_IDS,
  customerTimeZoneWriteSchema,
  grantsForPreset,
  jobScheduleBodySchema,
  type CustomerTimeZoneState,
  type JobSchedule,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
const districtPersonId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const mockupNow = '2026-12-13T15:00:00.000Z';
const savedAt = '2026-12-12T15:00:00.000Z';
const evidenceDir =
  process.env['DEFAULT_TIME_ZONE_SHOTS'] ??
  path.join(process.cwd(), 'dist/e2e-evidence');

type ZoneSave = ReturnType<typeof customerTimeZoneWriteSchema.parse>;
type Persona = 'platform-admin' | 'district-admin';
type Answer =
  | { status: number; json?: unknown }
  | { abort: 'failed' | 'internetdisconnected' };

const customerState = {
  customerId,
  primaryDomain: 'lakeview.example.org',
  settings: { displayName: 'Lakeview Unified' },
  revision: 1,
  lastRequestId: null,
  onboarding: {
    customerConfirmedAt: '2026-09-16T10:00:00Z',
    settingsConfirmedAt: savedAt,
    lastGoogleObservationAt: savedAt,
  },
};

const savedZone = (
  overrides: Partial<CustomerTimeZoneState> = {},
): CustomerTimeZoneState => ({
  customerId,
  timeZone: 'America/New_York',
  isDefault: false,
  revision: 3,
  lastRequestId: '22222222-2222-4222-8222-222222222222',
  savedAt,
  ...overrides,
});

const unsetZone = (): CustomerTimeZoneState =>
  savedZone({
    timeZone: 'America/New_York',
    isDefault: true,
    revision: 0,
    lastRequestId: null,
    savedAt: null,
  });

const reservedPerson = {
  id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
  displayName: 'Campus Commander',
};

const syncDeviceSchedule = (): JobSchedule => ({
  scheduleId: '44444444-4444-4444-8444-444444444441',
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
  nextRunAt: '2026-12-14T07:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  changedAt: '2026-12-01T00:00:00.000Z',
  createdBy: reservedPerson,
  changedBy: reservedPerson,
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
    createdAt: '2026-12-13T07:00:00.000Z',
    startedAt: '2026-12-13T07:00:00.000Z',
    finishedAt: '2026-12-13T07:14:00.000Z',
  },
});

const syncUserSchedule = (): JobSchedule => ({
  ...syncDeviceSchedule(),
  scheduleId: '44444444-4444-4444-8444-444444444442',
  displayId: 'SCH-002',
  runTime: '03:00',
  nextRunAt: '2026-12-14T08:00:00.000Z',
  job: {
    displayId: 'REF-232',
    action: 'refresh-inventory',
    entityType: 'user',
    targetCount: null,
  },
  canManage: false,
  lastRun: {
    number: 12,
    status: 'completed',
    createdAt: '2026-12-13T08:00:00.000Z',
    startedAt: '2026-12-13T08:00:00.000Z',
    finishedAt: '2026-12-13T08:14:00.000Z',
  },
});

const jobSettingsState = {
  customerId,
  revision: 2,
  lastRequestId: null,
  settings: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  effective: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  installerBatchConcurrency: 4,
  lastChange: null,
};

const personOf = (persona: Persona) =>
  persona === 'platform-admin'
    ? {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Morgan Reyes',
        grants: grantsForPreset('platform-administrator', {
          kind: 'platform',
        }),
      }
    : {
        id: districtPersonId,
        displayName: 'Priya Nair',
        grants: [
          ...grantsForPreset('district-administrator', {
            kind: 'district',
            customerId,
          }),
          {
            action: 'devices:read' as const,
            scope: { kind: 'district' as const, customerId },
          },
          {
            action: 'users:read' as const,
            scope: { kind: 'district' as const, customerId },
          },
          {
            action: 'jobs:read' as const,
            scope: { kind: 'district' as const, customerId },
          },
          {
            action: 'job-settings:read' as const,
            scope: { kind: 'district' as const, customerId },
          },
          {
            action: 'platform-users:read' as const,
            scope: { kind: 'platform' as const },
          },
        ],
      };

const assetCoverageOf = (grants: readonly { action: string }[]) =>
  grants
    .map((grant) => grant.action)
    .filter((action): action is (typeof ASSET_ACTIONS)[number] =>
      (ASSET_ACTIONS as readonly string[]).includes(action),
    )
    .map((action) => ({ action, coverage: 'all' as const }));

const deviceRows = Array.from({ length: 6 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/School A',
  lastContact: '2026-12-13T14:50:00Z',
  annotatedLocation: 'Science wing',
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: '2026-12-13T14:00:00Z',
  },
  lastEntitySync: '2026-12-13T14:55:00.000Z',
  stale: false,
}));

const updatePreview = {
  previewId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  displayId: 'PV-006',
  changes: [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ],
  fieldChanges: 6,
  selected: 6,
  eligible: 6,
  unchanged: 0,
  excluded: 0,
  conflicts: 0,
  oldestObservedAt: '2026-12-13T14:00:00.000Z',
  stale: false,
  refreshJobId: null,
  preparedAt: mockupNow,
  expiresAt: '2026-12-13T15:15:00.000Z',
  manifestDigest: 'a'.repeat(64),
};

const updateTargets = deviceRows.map((row) => ({
  deviceId: row.deviceId,
  serialNumber: row.serialNumber,
  field: 'annotatedLocation',
  observedValue: row.annotatedLocation,
  baselineValue: row.annotatedLocation,
  approvedValue: 'North lab',
  duplicateSerialNumber: null,
  duplicateOutsideAccess: false,
  disposition: 'eligible',
  exclusionReason: null,
}));

interface Control {
  zone: CustomerTimeZoneState;
  zoneReads: number;
  writes: ZoneSave[];
  requests: string[];
  zoneRead: () => Answer;
  save: (input: ZoneSave) => Answer | Promise<Answer>;
  schedules: JobSchedule[];
  scheduleQueries: string[];
  scheduleWrites: { path: string; body: unknown }[];
  listAnswer: ((url: URL) => Answer | null) | null;
}

const commit = (control: Control, input: ZoneSave): Answer => {
  const revision = input.expectedRevision + 1;
  control.zone = {
    customerId,
    timeZone: input.timeZone,
    isDefault: false,
    revision,
    lastRequestId: input.requestId,
    savedAt: mockupNow,
  };
  return {
    status: 201,
    json: {
      requestId: input.requestId,
      customerId,
      revision,
      timeZone: input.timeZone,
      savedAt: mockupNow,
    },
  };
};

async function answer(route: Route, result: Answer) {
  if ('abort' in result) return route.abort(result.abort);
  return route.fulfill({ status: result.status, json: result.json ?? {} });
}

async function signIn(
  page: Page,
  options: {
    persona?: Persona;
    zone?: CustomerTimeZoneState;
    theme?: 'light' | 'dark';
  } = {},
): Promise<Control> {
  await page.clock.setFixedTime(new Date(mockupNow));
  await installLiveStreams(page);
  const person = personOf(options.persona ?? 'platform-admin');
  const control: Control = {
    zone: options.zone ?? savedZone(),
    zoneReads: 0,
    writes: [],
    requests: [],
    zoneRead: () => ({ status: 200, json: { timeZone: control.zone } }),
    save: (input) => commit(control, input),
    schedules: [syncDeviceSchedule(), syncUserSchedule()],
    scheduleQueries: [],
    scheduleWrites: [],
    listAnswer: null,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    const method = request.method();
    control.requests.push(`${method} ${routePath}`);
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
            id: person.id,
            displayName: person.displayName,
            permissionVersion: 1,
            permissions: ['diagnostics:read'],
            grants: person.grants,
            assetCoverage: assetCoverageOf(person.grants),
            preferences: {
              theme: options.theme ?? 'light',
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (routePath === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (routePath === '/api/customer')
      return route.fulfill({ json: { customer: customerState } });
    if (routePath === '/api/customer/time-zone' && method === 'GET') {
      control.zoneReads += 1;
      return answer(route, control.zoneRead());
    }
    if (routePath === '/api/customer/time-zone' && method === 'POST') {
      const input = customerTimeZoneWriteSchema.parse(request.postDataJSON());
      control.writes.push(input);
      return answer(route, await control.save(input));
    }
    if (routePath === '/api/job-settings' && method === 'GET')
      return route.fulfill({ json: jobSettingsState });
    if (routePath === '/api/job-schedules' && method === 'GET') {
      control.scheduleQueries.push(url.search);
      const override = control.listAnswer?.(url);
      if (override) return answer(route, override);
      const system = url.searchParams.get('system');
      const rows = control.schedules.filter(
        (schedule) => system !== 'true' || schedule.system,
      );
      return route.fulfill({
        json: {
          schedules: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt: mockupNow,
        },
      });
    }
    const changeMatch = /^\/api\/jobs\/([^/]+)\/schedule\/change$/.exec(
      routePath,
    );
    if (changeMatch && method === 'POST') {
      const body = jobScheduleBodySchema.parse(request.postDataJSON());
      control.scheduleWrites.push({ path: routePath, body });
      const schedule = control.schedules.find(
        (row) => row.job.displayId === changeMatch[1],
      );
      if (!schedule)
        return route.fulfill({
          status: 404,
          json: { reason: 'job-not-found' },
        });
      schedule.frequency = body.frequency;
      schedule.runTime = body.runTime;
      if (body.timeZone) schedule.timeZone = body.timeZone;
      schedule.startDate = body.startDate;
      schedule.endDate = body.endDate ?? null;
      schedule.weekdays = body.weekdays ?? null;
      schedule.weekInterval = body.weekInterval ?? null;
      schedule.monthEdge = body.monthEdge ?? null;
      schedule.monthWeekday = body.monthWeekday ?? null;
      schedule.monthWeekdayPosition = body.monthWeekdayPosition ?? null;
      schedule.changedAt = mockupNow;
      schedule.changedBy = {
        id: person.id,
        displayName: person.displayName,
      };
      const [hours, minutes] = schedule.runTime.split(':').map(Number);
      schedule.nextRunAt = new Date(
        Date.UTC(2026, 11, 14, hours + 5, minutes),
      ).toISOString();
      return route.fulfill({ json: { schedule } });
    }
    if (routePath === '/api/google-connection')
      return route.fulfill({
        json: {
          connection: {
            customerId,
            generation: 1,
            observation: {
              customerId,
              primaryDomain: 'lakeview.example.org',
              domains: [
                {
                  name: 'lakeview.example.org',
                  primary: true,
                  verified: true,
                  aliases: [],
                },
              ],
            },
            observedAt: savedAt,
            confirmedAt: savedAt,
            clientId: '100000000000000000001',
            subject: 'admin@lakeview.example.org',
          },
        },
      });
    if (routePath === '/api/google-connection/health')
      return route.fulfill({
        json: {
          health: {
            connectionState: 'active',
            customerId,
            generation: 1,
            observedAt: savedAt,
            backgroundFailure: null,
            check: null,
            capabilities: GOOGLE_HEALTH_CAPABILITY_IDS.map((capability) => ({
              capability,
              scopeVerified: true,
              failure: null,
              checkedAt: savedAt,
              lastSucceededAt: savedAt,
              correlationId: null,
            })),
          },
        },
      });
    if (routePath === '/api/diagnostics')
      return route.fulfill({
        json: { status: 'ready', observedAt: mockupNow, checks: [] },
      });
    if (routePath === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    if (routePath === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: 6,
            excluded: 0,
            selectedCount: 6,
            expiredAt: null,
          },
        },
      });
    if (routePath === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (routePath === '/api/devices/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt: '2026-12-13T14:55:00.000Z',
            deviceCount: 6,
            failure: null,
            telemetryFailure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (routePath === '/api/devices/query')
      return route.fulfill({
        json: {
          page: {
            rows: deviceRows,
            matching: 6,
            total: 6,
            observedAt: '2026-12-13T14:55:00.000Z',
            refreshJobId: null,
          },
        },
      });
    if (routePath === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (routePath === '/api/devices/org-units')
      return route.fulfill({ json: { orgUnits: [] } });
    if (routePath === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: '2026-12-13T14:00:00.000Z',
        },
      });
    if (routePath === '/api/devices/updates/previews' && method === 'POST')
      return route.fulfill({ status: 201, json: updatePreview });
    if (
      method === 'GET' &&
      routePath === `/api/devices/updates/previews/${updatePreview.previewId}`
    )
      return route.fulfill({ json: updatePreview });
    if (method === 'GET' && routePath.endsWith('/targets'))
      return route.fulfill({
        json: { targets: updateTargets, nextCursor: null },
      });
    return route.fulfill({ status: 404, json: {} });
  });
  return control;
}

async function openSettings(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/customer-settings');
  await expect(
    page.getByRole('heading', { name: 'Customer settings', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Customer display name')).toHaveValue(
    'Lakeview Unified',
  );
}

async function openJobSettings(page: Page, view?: 'sync') {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    view === 'sync' ? '/job-settings?view=sync' : '/job-settings',
  );
  await expect(
    page.getByRole('heading', { name: 'Job settings', exact: true }),
  ).toBeVisible();
}

async function commitField(input: Locator, value: string) {
  await input.fill(value);
  await input.press('Tab');
}

const zoneInput = (page: Page) =>
  page.getByRole('combobox', { name: 'Default time zone' });
const zoneCard = (page: Page) =>
  page.locator('section.card', {
    has: page.getByRole('heading', { name: 'Default time zone' }),
  });

async function openZoneList(page: Page, query: string) {
  const input = zoneInput(page);
  await input.click();
  await input.fill(query);
  await expect(page.getByRole('listbox', { name: 'Time zones' })).toBeVisible();
  await expect(page.getByRole('option').first()).toBeVisible();
}

async function chooseZone(page: Page, query: string, zoneId: string) {
  await openZoneList(page, query);
  await page.getByRole('option').filter({ hasText: zoneId }).first().click();
  await expect(page.getByRole('listbox', { name: 'Time zones' })).toHaveCount(
    0,
  );
}

async function screenshot(page: Page, name: string, fullPage = false) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  if (fullPage) await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: path.join(evidenceDir, name),
    fullPage,
    animations: 'disabled',
    caret: 'hide',
  });
}

async function scrollCardToTop(page: Page) {
  await page.evaluate(() => {
    const heading = [...document.querySelectorAll('h2')].find(
      (node) => node.textContent?.trim() === 'Default time zone',
    );
    const card = heading?.closest('section.card');
    if (!card) return;
    const top = card.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 24));
  });
}

async function expectNoAxeViolations(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
}

test.use({ timezoneId: 'America/New_York' });

test.describe('default time zone in Customer settings', () => {
  test('saves the approved default time zone screenshots', async ({ page }) => {
    await signIn(page);
    await openSettings(page);
    await openZoneList(page, 'Central');
    await scrollCardToTop(page);
    await screenshot(page, '09-default-time-zone-admin-light.png');
    await screenshot(page, '09-default-time-zone-admin-light-full.png', true);
    await expectNoAxeViolations(page);

    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await scrollCardToTop(page);
    await screenshot(page, '09-default-time-zone-admin-dark.png');
    await screenshot(page, '09-default-time-zone-admin-dark-full.png', true);
    await expectNoAxeViolations(page);
  });

  test('shows the read-only default time zone to a district administrator (G1)', async ({
    page,
  }) => {
    await signIn(page, { persona: 'district-admin' });
    await openSettings(page);
    // R3: the read-only comparison fixture shows the navigation depicted in PNG 10.
    const labels = await page
      .locator('nav[aria-label="Application navigation"] a[aria-label]')
      .evaluateAll((links) =>
        links.map((link) => link.getAttribute('aria-label') ?? ''),
      );
    expect(labels.filter((label) => label !== 'OrgUnit collections')).toEqual([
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
      'Access assignments',
    ]);

    const card = zoneCard(page);
    await expect(
      card.getByRole('heading', { name: 'Default time zone' }),
    ).toBeVisible();
    await expect(card.locator('dl dt')).toHaveText('Default time zone');
    await expect(card.locator('dl dd')).toHaveText('Eastern Time — New York');
    await expect(
      card.getByText(
        'Only platform administrators can change the default time zone.',
      ),
    ).toBeVisible();
    await expect(
      page.getByRole('combobox', { name: 'Default time zone' }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Save time zone' }),
    ).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await screenshot(page, '10-default-time-zone-read-only-light.png');
    await screenshot(
      page,
      '10-default-time-zone-read-only-light-full.png',
      true,
    );
    await expectNoAxeViolations(page);
  });

  test('shows the built-in default to a platform administrator before any save', async ({
    page,
  }) => {
    await signIn(page, { zone: unsetZone() });
    await openSettings(page);
    await expect(zoneCard(page)).toContainText(
      'No default time zone is saved. New schedules start with Eastern Time — New York (America/New_York, UTC−05:00).',
    );
    await expect(zoneInput(page)).toHaveValue('Eastern Time');
    await expect(
      page.getByRole('button', { name: 'Save time zone' }),
    ).toBeDisabled();
    await scrollCardToTop(page);
    await screenshot(page, '09-default-time-zone-unset-admin-light.png');
    await screenshot(
      page,
      '09-default-time-zone-unset-admin-light-full.png',
      true,
    );
  });

  test('shows the built-in default to a district administrator before any save', async ({
    page,
  }) => {
    await signIn(page, { persona: 'district-admin', zone: unsetZone() });
    await openSettings(page);
    await expect(zoneCard(page).locator('dl dd')).toHaveText(
      'Eastern Time — New York',
    );
    await expect(zoneCard(page)).not.toContainText(
      'No default time zone is saved.',
    );
    await scrollCardToTop(page);
    await screenshot(page, '10-default-time-zone-unset-read-only-light.png');
    await screenshot(
      page,
      '10-default-time-zone-unset-read-only-light-full.png',
      true,
    );
  });

  test('keeps the pending record and resends the same request after a lost answer (G2)', async ({
    page,
  }) => {
    const control = await signIn(page);
    let posts = 0;
    control.save = (input) => {
      posts += 1;
      if (posts === 1) return { abort: 'failed' };
      return commit(control, input);
    };
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    await page.getByRole('button', { name: 'Save time zone' }).click();

    await expect(
      page.getByRole('heading', { name: 'Save not confirmed' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Retry save' }),
    ).toBeVisible();
    expect(control.writes).toHaveLength(1);
    const pendingKey = `cc.customer-time-zone.pending.${'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}`;

    await page.reload();
    await expect(page.getByLabel('Customer display name')).toHaveValue(
      'Lakeview Unified',
    );
    await expect(
      page.getByRole('heading', { name: 'Save not confirmed' }),
    ).toBeVisible();
    const retry = page.getByRole('button', { name: 'Retry save' });
    await expect(retry).toBeVisible();
    await expect(zoneInput(page)).toHaveValue('Central Time');
    await retry.click();

    await expect(page.locator('#settings-status')).toHaveText(
      'Default time zone saved.',
    );
    await expect(
      page.getByRole('heading', { name: 'Save not confirmed' }),
    ).toHaveCount(0);
    expect(control.writes).toHaveLength(2);
    expect(control.writes[1]).toEqual(control.writes[0]);
    expect(control.writes[1].expectedRevision).toBe(3);
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Central Time — Chicago (America/Chicago, UTC−06:00).',
    );
    await expect(
      page.getByRole('heading', { name: 'Default time zone' }),
    ).toBeVisible();
    await expect(page.locator('#settings-status')).toBeFocused();
    expect(
      await page.evaluate((key) => sessionStorage.getItem(key), pendingKey),
    ).toBeNull();
  });

  test('shows the stale message on 409, keeps the choice, and sends no second write (G3)', async ({
    page,
  }) => {
    const control = await signIn(page);
    let attempts = 0;
    control.save = (input) => {
      attempts += 1;
      if (attempts === 1) {
        control.zone = savedZone({
          timeZone: 'America/Denver',
          revision: 4,
          lastRequestId: '33333333-3333-4333-8333-333333333333',
        });
        return {
          status: 409,
          json: {
            error: 'revision-conflict',
            expectedRevision: input.expectedRevision,
          },
        };
      }
      return commit(control, input);
    };
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    await page.getByRole('button', { name: 'Save time zone' }).click();

    await expect(page.locator('#zone-error')).toHaveText(
      'The default time zone changed. Refresh saved settings, then choose again.',
    );
    await expect(zoneInput(page)).toHaveValue('Central Time');
    await expect(
      page.getByRole('button', { name: 'Save time zone' }),
    ).toBeDisabled();
    expect(control.writes).toHaveLength(1);
    await page.waitForTimeout(300);
    expect(control.writes).toHaveLength(1);

    const readsBefore = control.zoneReads;
    await page.getByRole('button', { name: 'Refresh saved settings' }).click();
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Mountain Time — Denver (America/Denver, UTC−07:00).',
    );
    expect(control.zoneReads).toBeGreaterThan(readsBefore);
    await expect(page.locator('#zone-error')).toHaveCount(0);
    await expect(zoneInput(page)).toHaveValue('Central Time');
    await expect(
      page.getByRole('button', { name: 'Save time zone' }),
    ).toBeEnabled();

    await page.getByRole('button', { name: 'Save time zone' }).click();
    await expect(page.locator('#settings-status')).toHaveText(
      'Default time zone saved.',
    );
    expect(control.writes).toHaveLength(2);
    expect(control.writes[1]).toMatchObject({
      expectedRevision: 4,
      timeZone: 'America/Chicago',
    });
    expect(control.writes[1].requestId).not.toBe(control.writes[0].requestId);
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Central Time — Chicago (America/Chicago, UTC−06:00).',
    );
  });

  test('shows the permission message when the server refuses the save with 403', async ({
    page,
  }) => {
    const control = await signIn(page);
    control.save = () => ({ status: 403, json: { error: 'forbidden' } });
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    await page.getByRole('button', { name: 'Save time zone' }).click();

    await expect(page.locator('#zone-error')).toHaveText(
      'Only platform administrators can change the default time zone.',
    );
    expect(control.writes).toHaveLength(1);
    await expect(zoneInput(page)).toHaveValue('Central Time');
    await expect(
      page.getByRole('heading', { name: 'Save not confirmed' }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith('cc.customer-time-zone'),
        ),
      ),
    ).toEqual([]);
  });

  test('discards the chosen zone and returns the field to the saved zone', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openSettings(page);
    const save = page.getByRole('button', { name: 'Save time zone' });
    await expect(save).toBeDisabled();
    await chooseZone(page, 'Central', 'America/Chicago');
    await expect(zoneInput(page)).toHaveValue('Central Time');
    await expect(save).toBeEnabled();
    await page
      .getByRole('button', { name: 'Discard edits', exact: true })
      .click();
    await expect(zoneInput(page)).toHaveValue('Eastern Time');
    await expect(save).toBeDisabled();
    await expect(
      page.getByRole('button', { name: 'Discard edits', exact: true }),
    ).toBeFocused();
    expect(control.writes).toHaveLength(0);
  });

  test('sends no schedule request and refreshes the default for the Update devices schedule form (G4, G5)', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    await page.getByRole('button', { name: 'Save time zone' }).click();
    await expect(page.locator('#settings-status')).toHaveText(
      'Default time zone saved.',
    );
    expect(control.writes).toHaveLength(1);
    const scheduleRequests = control.requests.filter((line) =>
      /\s\/api\/(job-schedules|jobs\/[^/]+\/schedule|schedules)/.test(line),
    );
    expect(scheduleRequests).toEqual([]);

    await page.getByRole('link', { name: 'Devices', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Bulk Actions', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Update device' }).click();
    const sheet = page.locator('app-device-update-sheet .bulk-sheet');
    await expect(sheet).toHaveClass(/is-open/);
    const field = sheet.locator('.field-block[data-field="annotatedLocation"]');
    await field.getByRole('combobox').click();
    await page
      .getByRole('option', { name: 'Update · Replace the existing value' })
      .click();
    await field.getByLabel('New value').fill('North lab');
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Review 6 device updates' }),
    ).toBeVisible();
    await sheet
      .getByRole('button', { name: 'Continue to confirmation' })
      .click();
    await expect(
      sheet.getByRole('heading', { name: 'Confirm 6 device updates' }),
    ).toBeVisible();
    const when = sheet.locator('app-when-to-run');
    await when
      .locator('mat-radio-button.option-card')
      .filter({ hasText: 'Repeat on a schedule' })
      .locator('input')
      .check();
    const form = when.locator('app-schedule-form');
    await expect(form).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Time zone' })).toHaveValue(
      'Central Time',
    );
    await expect(
      form.getByText('Chicago · organization default'),
    ).toBeVisible();
  });

  test('keeps the confirmed default when an older refresh answer arrives last (R1)', async ({
    page,
  }) => {
    const control = await signIn(page);
    let releaseOlder: (() => void) | null = null;
    let holdOlder = false;
    await page.route('**/api/customer/time-zone', async (route) => {
      if (route.request().method() !== 'GET' || !holdOlder) {
        return route.fallback();
      }
      holdOlder = false;
      const older = control.zone;
      await new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      return route.fulfill({ status: 200, json: { timeZone: older } });
    });
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    let finishSave!: (answer: Answer) => void;
    control.save = () =>
      new Promise<Answer>((resolve) => {
        finishSave = resolve;
      });
    await page.getByRole('button', { name: 'Save time zone' }).click();
    await expect.poll(() => control.writes.length).toBe(1);

    holdOlder = true;
    await page.getByRole('button', { name: 'Refresh saved settings' }).click();
    await expect.poll(() => releaseOlder !== null).toBe(true);

    finishSave(commit(control, control.writes[0]));
    await expect(page.locator('#settings-status')).toHaveText(
      'Default time zone saved.',
      { timeout: 3000 },
    );
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Central Time — Chicago (America/Chicago, UTC−06:00).',
    );
    releaseOlder!();
    await page.waitForTimeout(150);
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Central Time — Chicago (America/Chicago, UTC−06:00).',
    );
    await expect(zoneInput(page)).toHaveValue('Central Time');
  });

  test('keeps the confirmed default for new schedule forms when the reread fails (R1)', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openSettings(page);
    await chooseZone(page, 'Central', 'America/Chicago');
    control.zoneRead = () => ({
      status: 503,
      json: { error: 'time-zone-store-unavailable' },
    });
    await page.getByRole('button', { name: 'Save time zone' }).click();

    await expect(page.locator('#settings-status')).toHaveText(
      'Default time zone saved.',
    );
    await expect(zoneCard(page)).toContainText(
      'Saved time zone: Central Time — Chicago (America/Chicago, UTC−06:00).',
    );
    await expect(zoneCard(page)).toContainText(
      'The saved default time zone could not be refreshed. Check your connection and access, then refresh.',
    );
    expect(control.zoneReads).toBe(2);

    await page.getByRole('link', { name: 'Devices', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Bulk Actions', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Update device' }).click();
    const sheet = page.locator('app-device-update-sheet .bulk-sheet');
    await expect(sheet).toHaveClass(/is-open/);
    const field = sheet.locator('.field-block[data-field="annotatedLocation"]');
    await field.getByRole('combobox').click();
    await page
      .getByRole('option', { name: 'Update · Replace the existing value' })
      .click();
    await field.getByLabel('New value').fill('North lab');
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Review 6 device updates' }),
    ).toBeVisible();
    await sheet
      .getByRole('button', { name: 'Continue to confirmation' })
      .click();
    await expect(
      sheet.getByRole('heading', { name: 'Confirm 6 device updates' }),
    ).toBeVisible();
    const when = sheet.locator('app-when-to-run');
    await when
      .locator('mat-radio-button.option-card')
      .filter({ hasText: 'Repeat on a schedule' })
      .locator('input')
      .check();
    const form = when.locator('app-schedule-form');
    await expect(form).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Time zone' })).toHaveValue(
      'Central Time',
    );
    await expect(
      form.getByText('Chicago · organization default'),
    ).toBeVisible();
  });

  test('shows the time zone read failure and recovers on Refresh saved settings', async ({
    page,
  }) => {
    const control = await signIn(page);
    control.zoneRead = () =>
      control.zoneReads === 1
        ? { status: 503, json: { error: 'time-zone-store-unavailable' } }
        : { status: 200, json: { timeZone: control.zone } };
    await openSettings(page);

    const card = zoneCard(page);
    await expect(card).toContainText(
      'The default time zone is unavailable. Check your connection and access, then refresh.',
    );
    await expect(zoneInput(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Refresh saved settings' }).click();
    await expect(card).toContainText(
      'Saved time zone: Eastern Time — New York (America/New_York, UTC−05:00).',
    );
    await expect(zoneInput(page)).toHaveValue('Eastern Time');
    expect(control.zoneReads).toBeGreaterThanOrEqual(2);
  });

  test('keeps the admin card inside a 320 px viewport with the list open', async ({
    page,
  }) => {
    await signIn(page);
    await openSettings(page);
    await page.setViewportSize({ width: 320, height: 900 });
    await openZoneList(page, 'Central');
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    await expect(zoneCard(page)).toBeVisible();
  });
});

test.describe('sync schedules tab in Job settings', () => {
  test('shows the Sync schedules tab at full width and captures light and dark (G9)', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openJobSettings(page);

    const tabs = page.locator('button[mat-tab-link]');
    await expect(tabs).toHaveText(['Job limits', 'Sync schedules']);
    await expect(page.locator('#job-limits-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const formBox = await page.locator('.settings-form').boundingBox();
    expect(Math.round(formBox!.width)).toBe(720);

    await page.locator('#sync-schedules-tab').click();
    await expect(page).toHaveURL(/view=sync/);
    await expect(page.locator('#sync-schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.sync-intro')).toHaveText(
      'Campus Commander reads every device and every user from Google on these schedules. The Refresh menus still read on demand.',
    );
    const gridBox = await page.locator('.sync-grid').boundingBox();
    expect(gridBox!.width).toBeGreaterThan(720);
    await expect(page.locator('.sync-table thead th')).toHaveText([
      'Sync',
      'Repeats',
      'Next run',
      'Last run',
      'Status',
      'Actions',
    ]);
    const rows = page.locator('.sync-table tbody tr');
    await expect(rows).toHaveCount(2);
    const deviceCells = rows.nth(0).locator('td');
    await expect(deviceCells.nth(0)).toContainText('Full device sync');
    await expect(deviceCells.nth(0)).toContainText(
      'SCH-001 · Refresh inventory',
    );
    await expect(deviceCells.nth(1)).toHaveText('Every day at 2:00 AM Eastern');
    await expect(deviceCells.nth(2)).toContainText('Mon, Dec 14');
    await expect(deviceCells.nth(2)).toContainText('2:00 AM');
    await expect(deviceCells.nth(3)).toContainText('Completed');
    await expect(deviceCells.nth(3)).toContainText('REF-231 · Dec 13');
    await expect(deviceCells.nth(4)).toContainText('Active');
    const userCells = rows.nth(1).locator('td');
    await expect(userCells.nth(0)).toContainText('Full user sync');
    await expect(userCells.nth(0)).toContainText('SCH-002 · Refresh inventory');
    await expect(userCells.nth(1)).toHaveText('Every day at 3:00 AM Eastern');
    await expect(userCells.nth(2)).toContainText('Mon, Dec 14');
    await expect(userCells.nth(2)).toContainText('3:00 AM');
    await expect(userCells.nth(3)).toContainText('REF-232 · Dec 13');
    await expect(userCells.nth(4)).toContainText('Active');
    await expect(page.locator('.sync-grid .footer-count')).toHaveText(
      '2 sync schedules',
    );
    await expect(page.locator('#edit-schedule-SCH-001')).toHaveText(
      'Edit schedule',
    );
    await expect(page.locator('#edit-schedule-SCH-002')).toHaveText(
      'Edit schedule',
    );
    await expect(
      page.locator('.sync-grid').getByRole('button', { name: /Delete/ }),
    ).toHaveCount(0);
    await expect(
      rows.nth(0).getByRole('link', {
        name: 'Open details for schedule SCH-001',
      }),
    ).toHaveAttribute('href', '/jobs/schedules/SCH-001');
    expect(control.scheduleQueries).toEqual(['?system=true&limit=50']);

    await page.mouse.move(700, 860);
    await page.waitForTimeout(500);
    await screenshot(page, '11-sync-schedules-job-settings-light.png');
    await expectNoAxeViolations(page);
    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await screenshot(page, '11-sync-schedules-job-settings-dark.png');
    await expectNoAxeViolations(page);
  });

  test('captures the sync edit sheet light and dark and returns focus on Cancel', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openJobSettings(page, 'sync');
    await expect(page.locator('#sync-schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);
    const edit = page.locator('#edit-schedule-SCH-001');
    await edit.click();

    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole('heading', { name: 'Edit schedule' }),
    ).toBeVisible();
    await expect(sheet.locator('.subtitle')).toHaveText(
      'SCH-001 · Full device sync · All devices',
    );
    await expect(sheet).toContainText(
      'Change when Campus Commander reads every device from Google.',
    );
    await expect(sheet).toContainText('Every day');
    await expect(
      sheet.getByRole('combobox', { name: 'Time', exact: true }),
    ).toHaveValue('2:00 AM');
    await expect(
      sheet.getByRole('combobox', { name: 'Time zone', exact: true }),
    ).toHaveValue('Eastern Time');
    await expect(
      sheet.getByText('New York · organization default'),
    ).toBeVisible();
    await expect(sheet).not.toContainText('End date');
    await expect(sheet.getByRole('button', { name: /Delete/ })).toHaveCount(0);

    await page.mouse.move(700, 860);
    await screenshot(page, '12-sync-schedule-edit-light.png');
    await expectNoAxeViolations(page);
    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await screenshot(page, '12-sync-schedule-edit-dark.png');

    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(edit).toBeFocused();
    expect(control.scheduleWrites).toEqual([]);
  });

  test('saves a sync schedule change, rereads both rows, and returns focus (Scope 5)', async ({
    page,
  }) => {
    const control = await signIn(page);
    await openJobSettings(page, 'sync');
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);
    const readsBeforeSave = control.scheduleQueries.length;
    expect(readsBeforeSave).toBeGreaterThanOrEqual(1);

    await page.locator('#edit-schedule-SCH-001').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    const time = sheet.getByRole('combobox', { name: 'Time', exact: true });
    await commitField(time, '4:00 AM');
    await sheet.getByRole('button', { name: 'Save schedule' }).click();
    await expect(sheet).toHaveCount(0);

    expect(control.scheduleWrites).toEqual([
      {
        path: '/api/jobs/REF-231/schedule/change',
        body: {
          frequency: 'daily',
          runTime: '04:00',
          timeZone: 'America/New_York',
          startDate: '2026-12-01',
        },
      },
    ]);
    await expect
      .poll(() => control.scheduleQueries.length)
      .toBeGreaterThan(readsBeforeSave);
    expect(
      control.scheduleQueries.every((query) => query.includes('system=true')),
    ).toBe(true);
    const row = page.locator('.sync-table tbody tr').nth(0);
    await expect(row).toContainText('Every day at 4:00 AM Eastern');
    await expect(row.locator('td').nth(2)).toContainText('4:00 AM');
    await expect(page.locator('#edit-schedule-SCH-001')).toBeFocused();

    await page.locator('#edit-schedule-SCH-001').click();
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('#edit-schedule-SCH-001')).toBeFocused();
    expect(control.scheduleWrites).toHaveLength(1);

    await page.reload();
    await expect(page.locator('#sync-schedules-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.sync-table tbody tr').nth(0)).toContainText(
      'Every day at 4:00 AM Eastern',
    );
  });

  test('shows the loading state and the unavailable answer of the Sync grid', async ({
    page,
  }) => {
    const control = await signIn(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = true;
    await page.route('**/api/job-schedules**', async (route) => {
      if (hold) await held;
      return route.fallback();
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/job-settings?view=sync');
    await expect(
      page.getByRole('heading', { name: 'Loading schedules' }),
    ).toBeVisible();
    await expect(
      page.getByText('Retrieving schedules and their next runs.'),
    ).toBeVisible();
    release();
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);

    hold = false;
    control.listAnswer = () => ({
      status: 503,
      json: { error: 'unavailable' },
    });
    await page.reload();
    await expect(page.getByRole('alert')).toHaveText(
      'Schedule state is unavailable.',
    );
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(0);
    await expect(page.locator('.sync-grid .footer-count')).toHaveText(
      'Sync schedules unavailable',
    );
    await expect(page.locator('.sync-grid')).not.toContainText(
      '0 sync schedules',
    );

    control.listAnswer = null;
    await page.reload();
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.sync-grid .footer-count')).toHaveText(
      '2 sync schedules',
    );
    control.listAnswer = () => ({
      status: 503,
      json: { error: 'unavailable' },
    });
    const streams = await installLiveStreams(page);
    await streams.waitForOpen('/api/events');
    await streams.send('/api/events', 'job-changed', {
      type: 'job-changed',
      jobId: '44444444-4444-4444-8444-444444444441',
      displayId: 'REF-231',
      revision: 9999999999999,
      requestedBy: reservedPerson.id,
    });
    await expect(page.getByText('Schedule state is stale')).toBeVisible();
    await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.sync-grid .footer-count')).toHaveText(
      '2 sync schedules',
    );
  });
});
