import { mkdirSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  GOOGLE_HEALTH_CAPABILITY_IDS,
  userFleetStatusLink,
  userFleetStatusSchema,
  userPageSchema,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
// The hand-off screenshots land here. The default keeps the file inside the ignored dist folder.
const scratch = process.env['UM_SHOTS'] ?? 'dist/users-drill-through-shots';
test.beforeAll(() => mkdirSync(scratch, { recursive: true }));

const frozenNow = '2026-11-30T13:08:00.000Z';
const now = Date.parse(frozenNow);
const at = (hoursAgo: number) =>
  new Date(now - hoursAgo * 3_600_000).toISOString();
const observedAt = at(2);
/** A health check older than GOOGLE_HEALTH_FRESH_SECONDS, as frame 04 shows. */
const staleCheckAt = at(48);

test.use({ timezoneId: 'America/New_York' });

/** The Platform Admin persona of the stored frames 01 to 08. */
const grants = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'users:write', scope: { kind: 'platform' } },
  { action: 'users:bulk-actions', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'district', customerId } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
  { action: 'job-settings:read', scope: { kind: 'platform' } },
];

/**
 * The Platform Admin navigation of stored frames 01 to 08, in order. Job settings
 * sits between Customer settings and Your account (frames 11 and 12).
 */
const approvedNavigation = [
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
];

const sync = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 6240,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

/** The eight suspended users of frame 04, at the paths that frame draws. */
const people = [
  ['Adam Novak', '/Students/Middle School'],
  ['Alana Pierce', '/Students/High School'],
  ['Brandon Lee', '/Staff'],
  ['Carmen Ortiz', '/Students/High School'],
  ['Dmitri Volkov', '/Students/High School'],
  ['Elise Martin', '/Students/Middle School'],
  ['Felix Grant', '/Staff'],
  ['Grace Kim', '/Students/High School'],
];

function rowOf(
  name: string,
  orgUnitPath: string,
  index: number,
  /** The admin rows of frames 11 and 12 differ from the suspended rows in these facts. */
  overrides: {
    suspended?: boolean;
    suspensionReason?: string | null;
    twoStepEnrolled?: boolean;
    isAdmin?: boolean;
    isDelegatedAdmin?: boolean;
  } = {},
) {
  const [givenName, familyName] = name.split(' ');
  return {
    userId: `1100000000000000${String(index + 1).padStart(4, '0')}`,
    primaryEmail: `${name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    orgUnitPath,
    givenName,
    familyName,
    fullName: name,
    suspended: true,
    suspensionReason: 'ADMIN',
    archived: false,
    lastLoginTime: at(120 + index),
    creationTime: at(24 * 400),
    twoStepEnrolled: index % 3 === 0,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {},
    lastEntitySync: observedAt,
    stale: false,
    recordVersion: 1,
    ...overrides,
  };
}

/** The 112 suspended users that the count link promises. The first eight are the frame rows. */
const pageRows = Array.from({ length: 112 }, (_, index) => {
  const person = people[index];
  if (person) return rowOf(person[0], person[1], index);
  return rowOf(
    `Suspended User ${index + 1}`,
    index % 2 === 0 ? '/Students/High School' : '/Staff',
    index,
  );
});

/**
 * The nine admins of frames 11 and 12: one Super admin and eight Delegated admins in `/Staff`,
 * all active, and none enrolled in 2-step verification (notes, Scenario and data).
 */
const adminRows = [
  'Andrea Walsh',
  'Ben Okafor',
  'Chris Delgado',
  'Diane Foster',
  'Eric Lindqvist',
  'Hannah Cole',
  'Marcus Reid',
  'Priya Nair',
  'Tom Becker',
].map((name, index) =>
  rowOf(name, '/Staff', index, {
    suspended: false,
    suspensionReason: null,
    twoStepEnrolled: false,
    isAdmin: name === 'Chris Delgado',
    isDelegatedAdmin: name !== 'Chris Delgado',
  }),
);

/** The user count answer that a `/Students` landing expands. */
const fleetAnswer = {
  sync,
  readAt: observedAt,
  users: {
    total: 6240,
    active: 5986,
    suspended: 112,
    archived: 142,
    admins: 48,
    adminsWithoutTwoStep: 9,
  },
  orgUnits: {
    rows: [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 6240,
      },
      {
        path: '/Students',
        ownUsers: 0,
        totalUsers: 3415,
      },
      {
        path: '/Students/High School',
        ownUsers: 1904,
        totalUsers: 1904,
      },
      {
        path: '/Students/Middle School',
        ownUsers: 1511,
        totalUsers: 1511,
      },
      {
        path: '/Staff',
        ownUsers: 2825,
        totalUsers: 2825,
      },
    ],
    truncated: false,
  },
};

interface SignInOptions {
  /** The count answer stays held until the test releases it, so the test can read the query order. */
  holdCount?: Promise<void>;
  /** The rows that the users query answers. The default is the 112 suspended users. */
  rows?: readonly unknown[];
  /** The count of matching users in the query answer. */
  matching?: number;
}

async function signIn(page: Page, options: SignInOptions = {}) {
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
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
            displayName: 'Review administrator',
            permissionVersion: 1,
            permissions: ['diagnostics:read'],
            grants,
            assetCoverage: grants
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
          expiresAt: new Date(now + 3_600_000).toISOString(),
        },
      });
    if (path === '/api/users/sync') {
      return route.fulfill({ json: { sync } });
    }
    if (path === '/api/users/fleet-status') {
      // The count answer answers after the status read, so the test checks the query order.
      await options.holdCount;
      return route.fulfill({ json: fleetAnswer });
    }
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
        json: {
          orgUnits: [
            { path: '/Students/High School', users: 1904 },
            { path: '/Students/Middle School', users: 1511 },
            { path: '/Staff', users: 2825 },
          ],
        },
      });
    if (path === '/api/users/query') {
      const body = request.postDataJSON() as {
        offset?: number;
        limit?: number;
      };
      const offset = body?.offset ?? 0;
      const limit = body?.limit ?? 100;
      return route.fulfill({
        json: {
          page: userPageSchema.parse({
            rows: (options.rows ?? pageRows).slice(offset, offset + limit),
            matching: options.matching ?? 112,
            total: 6240,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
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
    // The grid's selection footer appears after its first resolve answer.
    if (path === '/api/users/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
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
          connection: {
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
          health: {
            connectionState: 'active',
            customerId,
            generation: 1,
            observedAt,
            backgroundFailure: null,
            check: null,
            capabilities: GOOGLE_HEALTH_CAPABILITY_IDS.map((capability) => ({
              capability,
              scopeVerified: true,
              failure: null,
              checkedAt: staleCheckAt,
              lastSucceededAt: staleCheckAt,
              correlationId: null,
            })),
          },
        },
      });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    // The review build header of the frames shows Services ready for a Platform Admin. The
    // footer reads an observation older than 60 s as unavailable, so this one stays fresh.
    if (path === '/api/diagnostics')
      return route.fulfill({
        json: {
          status: 'ready',
          observedAt: new Date(now).toISOString(),
          checks: [],
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** The encoded `?filters=` value of one user drill-through link. */
const filtersUrl = (entries: unknown[]) =>
  '/users?filters=' + encodeURIComponent(JSON.stringify(entries));

async function shot(page: Page, name: string, fullPage = false) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${scratch}/${name}.png`, fullPage });
}

/** The approved frames are light. The dark run proves the tokens hold (acceptance 6). */
async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);
}

/**
 * The state 11 and 12 landing: the Admins without 2-step verification link of the count answer,
 * as the Fleet Status page builds it (V3-6 A).
 */
function adminsWithoutTwoStepLink(): string {
  const link = userFleetStatusLink(userFleetStatusSchema.parse(fleetAnswer), {
    section: 'users',
    key: 'adminsWithoutTwoStep',
  });
  if (!link) throw new Error('The count answer builds no admin link');
  return link;
}

/** Press Tab until the control holds focus, as a keyboard user reaches it (UI-09). */
async function tabTo(page: Page, target: Locator, limit = 80): Promise<void> {
  for (let index = 0; index < limit; index++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab did not reach the control');
}

/** UI-09: the page has no axe violation in either state. */
async function axe(page: Page): Promise<void> {
  // A Material ripple shades its button while it runs. Let it settle before the contrast check.
  await page.waitForTimeout(500);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

/**
 * The frame persona keeps every Platform Admin navigation row. Job settings is the
 * row between Customer settings and Your account (frames 11 and 12).
 */
async function expectApprovedNavigation(page: Page): Promise<void> {
  const labels = await page
    .getByRole('navigation')
    .getByRole('link')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(labels).toEqual(approvedNavigation);
}

test('lands the Suspended 112 link with one chip, no note box, and no filters', async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    filtersUrl([{ field: 'status', operator: 'is', values: ['suspended'] }]),
  );
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText('Status · Suspended');
  await expect(
    page.getByText('112 matching users · 6,240 in district'),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Adam Novak', exact: true }),
  ).toBeVisible();
  // The footer's selection controls arrive after the grid's selection read.
  await expect(page.getByText('Selected on current page: 0')).toBeVisible();
  // N1 A and N2 A: the Users page shows no selection note box.
  await expect(
    page.getByText('Select one or more users to set attributes.'),
  ).toHaveCount(0);
  await expect(page).not.toHaveURL(/filters=/);
  await shot(page, '04-drill-suspended');
});

test('lands the /Students subtree after one count read with every answer path', async ({
  page,
}) => {
  let releaseCount!: () => void;
  const holdCount = new Promise<void>((resolve) => (releaseCount = resolve));
  const countReads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/fleet-status')
      countReads.push(request.url());
  });
  const queries: unknown[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/query')
      queries.push(request.postDataJSON());
  });
  await signIn(page, { holdCount });
  await page.setViewportSize({ width: 1440, height: 900 });
  const syncAnswer = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/users/sync',
  );
  await page.goto(
    filtersUrl([
      { field: 'orgUnitPath', operator: 'within', path: '/Students' },
    ]),
  );
  // The status read answers while the count read stays held. The grid must not query the
  // old chips before the subtree expands (acceptance 2).
  await syncAnswer;
  await expect(page.getByText('Loading users…', { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  expect(countReads).toHaveLength(1);
  expect(queries).toHaveLength(0);
  releaseCount();
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText(
    '/Students, /Students/High School, /Students/Middle School',
  );
  await expect(
    page.getByRole('gridcell', { name: 'Adam Novak', exact: true }),
  ).toBeVisible();
  expect(countReads).toHaveLength(1);
  expect(queries).toHaveLength(1);
  const predicates = (
    queries[0] as {
      predicates?: {
        field?: string;
        operator?: string;
        values?: string[];
      }[];
    }
  ).predicates;
  const orgUnit = predicates?.find(
    (predicate) => predicate.field === 'orgUnitPath',
  );
  expect(orgUnit?.operator).toBe('in');
  expect(orgUnit?.values).toEqual([
    '/Students',
    '/Students/High School',
    '/Students/Middle School',
  ]);
  await expect(page).not.toHaveURL(/filters=/);
});

test('opens the page that the person presses while the count read runs', async ({
  page,
}) => {
  let releaseCount!: () => void;
  const holdCount = new Promise<void>((resolve) => (releaseCount = resolve));
  let releaseScripts!: () => void;
  const holdScripts = new Promise<void>(
    (resolve) => (releaseScripts = resolve),
  );
  await signIn(page, { holdCount });
  await page.goto(
    filtersUrl([
      { field: 'orgUnitPath', operator: 'within', path: '/Students' },
    ]),
  );
  await expect(page.getByText('Loading users…', { exact: true })).toBeVisible();
  // The script of the Devices page loads slowly, so its navigation is on the way when the
  // count answers.
  const script = page.waitForRequest((request) =>
    new URL(request.url()).pathname.endsWith('.js'),
  );
  await page.route('**/*.js', async (route) => {
    await holdScripts;
    return route.continue();
  });
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Devices', exact: true })
    .click();
  await script;
  releaseCount();
  await expect(page.locator('.chip-body')).toHaveCount(1);
  releaseScripts();
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/devices$/);
});

for (const way of ['a link', 'a link and reloads', 'browser Back'] as const)
  test(`keeps the cleared filters when the person leaves by ${way} and returns`, async ({
    page,
  }) => {
    let releaseCount!: () => void;
    const holdCount = new Promise<void>((resolve) => (releaseCount = resolve));
    let releaseScripts!: () => void;
    const holdScripts = new Promise<void>(
      (resolve) => (releaseScripts = resolve),
    );
    const counts: string[] = [];
    const queries: unknown[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname === '/api/users/fleet-status') counts.push(request.url());
      if (pathname === '/api/users/query') queries.push(request.postDataJSON());
    });
    const account = page.getByRole('heading', { name: 'Your account' });
    const chips = page.locator('.chip-body');
    await signIn(page, { holdCount });
    // The link is the next history entry of the account page. After the reload the script of
    // that page is not loaded, so browser Back opens it slowly too.
    await page.goto('/account');
    await expect(account).toBeVisible();
    await page.evaluate(
      (url) => history.pushState(null, '', url),
      filtersUrl([
        { field: 'orgUnitPath', operator: 'within', path: '/Students' },
      ]),
    );
    await page.reload();
    await expect(
      page.getByText('Loading users…', { exact: true }),
    ).toBeVisible();
    const script = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('.js'),
    );
    await page.route('**/*.js', async (route) => {
      await holdScripts;
      return route.continue();
    });
    if (way === 'browser Back') await page.goBack();
    else
      await page
        .getByRole('navigation')
        .getByRole('link', { name: 'Your account', exact: true })
        .click();
    await script;
    releaseCount();
    await expect(chips).toHaveCount(1);
    await page
      .getByRole('button', { name: 'Clear filters', exact: true })
      .click();
    await expect(chips).toHaveCount(0);
    releaseScripts();
    await expect(account).toBeVisible();
    await expect(page).toHaveURL(/\/account$/);
    if (way === 'a link and reloads') {
      await page.reload();
      await expect(account).toBeVisible();
    }
    if (way === 'browser Back') await page.goForward();
    else await page.goBack();
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/users$/);
    // The grid reads the users again, and no filter hides a row.
    await expect(
      page.getByRole('gridcell', { name: 'Adam Novak', exact: true }),
    ).toBeVisible();
    expect(queries.at(-1)).toMatchObject({ predicates: [] });
    await expect(chips).toHaveCount(0);
    expect(counts).toHaveLength(1);
  });

test('keeps the filters and shows the line for an invalid link', async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/users?filters=not-json');
  await expect(
    page.getByText(
      'This Fleet Status link is not valid. The filters did not change.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/filters=not-json/);
  await expect(page.locator('.chip-body')).toHaveCount(0);
  await expect(page.getByText('Selected on current page: 0')).toBeVisible();
  await shot(page, 'invalid-link');
});

test('lands the Admins without 2-step verification link without the Admin role column', async ({
  page,
}) => {
  const queries: {
    predicates?: { field?: string; operator?: string; values?: string[] }[];
  }[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/users/query')
      queries.push(request.postDataJSON());
  });
  await signIn(page, { rows: adminRows, matching: 9 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(adminsWithoutTwoStepLink());
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expectApprovedNavigation(page);
  // V3-5 A: the chips follow column order, Status, Admin role, 2-step verification.
  const chips = page.locator('.chip-body');
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toHaveText('Status · Active');
  await expect(chips.nth(1)).toHaveText(
    'Admin role · Super admin, Delegated admin',
  );
  await expect(chips.nth(2)).toHaveText('2-step verification · Not enrolled');
  // The drill-through count equals the card count, and the grid holds 9 rows.
  await expect(
    page.getByText('9 matching users · 6,240 in district'),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Chris Delgado', exact: true }),
  ).toBeVisible();
  // V3-6 A: a count link sets filters only and never shows the Admin role column.
  await expect(
    page.getByRole('columnheader', { name: 'Admin role', exact: true }),
  ).toHaveCount(0);
  await expect(page).not.toHaveURL(/filters=/);
  // The link's three predicates reach the users query in chip order.
  const landed = queries.filter((query) => query.predicates?.length === 3);
  expect(landed.length).toBeGreaterThan(0);
  expect(
    landed[0].predicates?.map((predicate) => [
      predicate.field,
      predicate.operator,
      predicate.values,
    ]),
  ).toEqual([
    ['status', 'is', ['active']],
    ['adminRole', 'is', ['super', 'delegated']],
    ['twoStep', 'is', ['not-enrolled']],
  ]);
  await shot(page, '11-landing-admin-link-no-column', true);
});

test('reproduces states 11 and 12: the Admin role column and its chip editor by keyboard', async ({
  page,
}) => {
  await signIn(page, { rows: adminRows, matching: 9 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(adminsWithoutTwoStepLink());
  await expect(page.locator('.chip-body')).toHaveCount(3);
  await expect(
    page.getByRole('gridcell', { name: 'Chris Delgado', exact: true }),
  ).toBeVisible();

  // State 11: the person shows the Admin role column in the Columns panel, by keyboard.
  const columnsTab = page.getByRole('tab', { name: 'Columns', exact: true });
  await columnsTab.focus();
  await page.keyboard.press('Enter');
  const panel = page.locator('.lgr-columns-tool-panel');
  await expect(panel).toBeVisible();
  const show = page.locator(
    '.lgr-columns-tool-panel .lgr-columns-row[data-column-id="adminRole"] input[type="checkbox"]',
  );
  // The column starts hidden, so the panel lists Admin role unchecked.
  await expect(show).not.toBeChecked();
  await tabTo(page, show);
  await page.keyboard.press('Space');
  await expect(show).toBeChecked();
  // The picker lists Admin role right after Status (V3-5 A).
  const picked = await page
    .locator('.lgr-columns-row')
    .evaluateAll((list) =>
      list.map((row) => row.getAttribute('data-column-id')),
    );
  expect(picked[picked.indexOf('status') + 1]).toBe('adminRole');
  // The Columns tab closes the panel again, by keyboard.
  await columnsTab.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeHidden();

  // The column sits beside Status, shows the role as text, and offers no sort.
  const header = page.locator('.ag-header-cell[col-id="adminRole"]').first();
  await expect(header).toBeVisible();
  await expect(header.getByText('Admin role', { exact: true })).toBeVisible();
  const columnIndex = async (id: string) =>
    Number(
      await page
        .locator(`.ag-header-cell[col-id="${id}"]`)
        .first()
        .getAttribute('aria-colindex'),
    );
  expect(await columnIndex('adminRole')).toBe(
    (await columnIndex('status')) + 1,
  );
  await expect(header).not.toHaveAttribute('aria-sort', /./);
  // The rows read Super admin for the user with the admin flag, and Delegated admin otherwise.
  await expect(
    page.getByRole('gridcell', { name: 'Super admin', exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole('gridcell', { name: 'Delegated admin', exact: true }),
  ).toHaveCount(8);
  // The grid settles the column run after the panel closes: Admin role takes its
  // 165 px default and the next column starts after it, with no overlap.
  const headerLeft = (id: string) =>
    page
      .locator(`.ag-header-cell[col-id="${id}"]`)
      .first()
      .evaluate((element) => element.getBoundingClientRect().left);
  await expect
    .poll(async () =>
      Math.round(
        (await headerLeft('lastLoginTime')) - (await headerLeft('adminRole')),
      ),
    )
    .toBe(165);

  // R2: the approved footer draws a 48 px paging panel. The horizontal scrollbar
  // sits below the ninth row, so Tom Becker's name and selection checkbox stay
  // readable and clickable. The bar keeps its horizontal control and overflow.
  await expectApprovedNavigation(page);
  const footer = await page.evaluate(() => {
    const round = (value: number) => Math.round(value * 100) / 100;
    const paging = document.querySelector('.ag-paging-panel');
    const scroll = document.querySelector('.ag-body-horizontal-scroll');
    const scrollViewport = document.querySelector(
      '.ag-body-horizontal-scroll-viewport',
    );
    const lastRow = document.querySelector('[row-index="8"]');
    const name = lastRow?.querySelector('[col-id="fullName"] a');
    const checkbox = lastRow?.querySelector('input[type="checkbox"]');
    const nameRect = name?.getBoundingClientRect();
    const checkboxRect = checkbox?.getBoundingClientRect();
    const scrollRect = scroll?.getBoundingClientRect();
    const nameHit =
      nameRect === undefined
        ? null
        : document.elementFromPoint(nameRect.left + 8, nameRect.bottom - 2);
    const scrollHit =
      scrollRect === undefined
        ? null
        : document.elementFromPoint(
            scrollRect.left + 8,
            scrollRect.top + scrollRect.height / 2,
          );
    return {
      pagingHeight: paging ? round(paging.getBoundingClientRect().height) : 0,
      nameBottom: nameRect ? round(nameRect.bottom) : Number.POSITIVE_INFINITY,
      checkboxBottom: checkboxRect
        ? round(checkboxRect.bottom)
        : Number.POSITIVE_INFINITY,
      scrollTop: scrollRect ? round(scrollRect.top) : 0,
      nameHit: nameHit?.closest('[col-id="fullName"]') ? 'name' : null,
      scrollHit: scrollHit?.closest('.ag-body-horizontal-scroll')
        ? true
        : false,
      scrollWidth: scrollViewport?.scrollWidth ?? 0,
      clientWidth: scrollViewport?.clientWidth ?? 0,
    };
  });
  expect(footer.pagingHeight).toBe(48);
  expect(footer.nameBottom).toBeLessThanOrEqual(footer.scrollTop);
  expect(footer.checkboxBottom).toBeLessThanOrEqual(footer.scrollTop);
  expect(footer.nameHit).toBe('name');
  expect(footer.scrollHit).toBe(true);
  expect(footer.scrollWidth).toBeGreaterThan(footer.clientWidth);

  await shot(page, '11-drill-users-admins-no-2sv', true);
  await axe(page);
  await setTheme(page, 'dark');
  await shot(page, '11-drill-users-admins-no-2sv-dark', true);
  await axe(page);
  await setTheme(page, 'light');

  // State 12: the Admin role chip opens its editor after the chips, by keyboard.
  const chip = page.getByRole('button', {
    name: 'Admin role · Super admin, Delegated admin',
    exact: true,
  });
  await chip.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: 'Admin role', exact: true }),
  ).toBeVisible();
  await expect(dialog.locator('legend')).toHaveText('Admin role');
  const labels = dialog.locator('label.check');
  await expect(labels).toHaveCount(3);
  expect((await labels.allTextContents()).map((text) => text.trim())).toEqual([
    'Super admin',
    'Delegated admin',
    'Not an admin',
  ]);
  const options = dialog.locator('input[type="checkbox"]');
  await expect(options.nth(0)).toBeChecked();
  await expect(options.nth(1)).toBeChecked();
  await expect(options.nth(2)).not.toBeChecked();
  await shot(page, '12-users-admin-role-filter', true);
  await axe(page);
  await setTheme(page, 'dark');
  await shot(page, '12-users-admin-role-filter-dark', true);
  await axe(page);
  await setTheme(page, 'light');

  // Cancel keeps the chip and returns focus to it (UI-09).
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  await tabTo(page, cancel);
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(chip).toBeFocused();
  await expect(page.locator('.chip-body')).toHaveCount(3);
});
