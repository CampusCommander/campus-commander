import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
  GOOGLE_HEALTH_CAPABILITY_IDS,
  userPageSchema,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
// The hand-off screenshots land here. The default keeps the file inside the ignored dist folder.
const scratch = process.env['UM_SHOTS'] ?? 'dist/users-drill-through-shots';
test.beforeAll(() => mkdirSync(scratch, { recursive: true }));

const now = Date.now();
const at = (hoursAgo: number) =>
  new Date(now - hoursAgo * 3_600_000).toISOString();
const observedAt = at(2);
/** A health check older than GOOGLE_HEALTH_FRESH_SECONDS, as frame 04 shows. */
const staleCheckAt = at(48);

/** The Platform Admin persona of the stored frames 01 to 08. */
const grants = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'users:read', scope: { kind: 'district', customerId } },
  { action: 'users:write', scope: { kind: 'district', customerId } },
  { action: 'users:bulk-actions', scope: { kind: 'district', customerId } },
  { action: 'jobs:read', scope: { kind: 'district', customerId } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'district', customerId } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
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

function rowOf(name: string, orgUnitPath: string, index: number) {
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
        ownSuspended: 0,
        totalSuspended: 112,
      },
      {
        path: '/Students',
        ownUsers: 0,
        totalUsers: 3415,
        ownSuspended: 0,
        totalSuspended: 60,
      },
      {
        path: '/Students/High School',
        ownUsers: 1904,
        totalUsers: 1904,
        ownSuspended: 34,
        totalSuspended: 34,
      },
      {
        path: '/Students/Middle School',
        ownUsers: 1511,
        totalUsers: 1511,
        ownSuspended: 26,
        totalSuspended: 26,
      },
      {
        path: '/Staff',
        ownUsers: 2825,
        totalUsers: 2825,
        ownSuspended: 52,
        totalSuspended: 52,
      },
    ],
    truncated: false,
  },
};

interface SignInOptions {
  /** The count answer stays held until the test releases it, so the test can read the query order. */
  holdCount?: Promise<void>;
}

async function signIn(page: Page, options: SignInOptions = {}) {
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
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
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
            rows: pageRows.slice(offset, offset + limit),
            matching: 112,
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
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** The encoded `?filters=` value of one user drill-through link. */
const filtersUrl = (entries: unknown[]) =>
  '/users?filters=' + encodeURIComponent(JSON.stringify(entries));

async function shot(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${scratch}/${name}.png` });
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
