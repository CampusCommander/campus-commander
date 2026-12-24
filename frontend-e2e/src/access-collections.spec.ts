import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { installLiveStreams } from './live-streams';
import {
  expectSidewaysTable,
  expectStickyHeader,
  overflowOf,
} from './ui-geometry';

/**
 * Card S1-F2: the OrgUnit collections page and the collection editor.
 *
 * The mocked API answers every access route. States 03, 04, 09, and 13 to 15 follow the
 * approved PNGs under `docs/ui/designs/`. B1 checks the focus return and the trap, B2 writes
 * the shots, B3 checks one request per write, and B4 checks the keyboard path.
 */

const scratch = process.env['ACCESS_SHOTS'] ?? 'dist/access-shots';
test.beforeAll(() => mkdirSync(scratch, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const uuid = (n: number | string) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const grants = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'platform' } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
  { action: 'platform-users:manage', scope: { kind: 'platform' } },
];

/** The hierarchy of the approved scenario (mockup :3148-3157), with the root path `/`. */
const UNITS = [
  ['ou-1', '/', 'All organization units', null],
  ['ou-2', '/District Office', 'District Office', 'ou-1'],
  ['ou-3', '/Schools', 'Schools', 'ou-1'],
  ['ou-4', '/Schools/Jones', 'Jones', 'ou-3'],
  ['ou-5', '/Schools/Jones/Students', 'Students', 'ou-4'],
  ['ou-6', '/Schools/Smith', 'Smith', 'ou-3'],
  ['ou-7', '/Schools/Smith/Staff', 'Staff', 'ou-6'],
  ['ou-8', '/Schools/Smith/Students', 'Students', 'ou-6'],
] as const;

const units = UNITS.map(([orgUnitId, orgUnitPath, name, parentOrgUnitId]) => ({
  orgUnitId,
  orgUnitPath,
  name,
  parentOrgUnitId,
}));

const READ_AT = '2026-11-30T13:21:00Z';

const hierarchy = {
  revision: 3,
  refreshedAt: READ_AT,
  unitCount: units.length,
  failure: null,
};

const NORTH_CLUSTER = uuid(22);
const JONES_MIDDLE = uuid(21);
const SMITH_ELEMENTARY = uuid(23);

interface EntryRow {
  orgUnitId: string;
  orgUnitPath: string | null;
  lastKnownPath: string | null;
  includeDescendants: boolean;
  missing: boolean;
  coveredUnitCount: number;
}

function entry(
  orgUnitId: string,
  orgUnitPath: string | null,
  includeDescendants: boolean,
  coveredUnitCount: number,
): EntryRow {
  return {
    orgUnitId,
    orgUnitPath,
    lastKnownPath: orgUnitPath,
    includeDescendants,
    missing: false,
    coveredUnitCount,
  };
}

function collectionRow(
  collectionId: string,
  name: string,
  entryCount: number,
  paths: string[],
  assignmentCount: number,
  missingCount = 0,
) {
  return {
    collectionId,
    name,
    entryCount,
    missingCount,
    paths,
    deviceCount: 455,
    assignmentCount,
    revision: 1,
  };
}

interface MockState {
  lists: ReturnType<typeof collectionRow>[];
  details: Record<string, Record<string, unknown>>;
  writes: { path: string; body: unknown }[];
  reads: string[];
  /** The answer of the manual refresh route. `hang` holds it until `release()`. */
  refresh: 'granted' | 'denied' | 'unavailable' | 'refuse-409' | 'unreadable';
  holdRefresh: boolean;
  release: () => void;
  /** The stored hierarchy failure of GET /api/access/org-units (E8). */
  storedFailure: string | null;
}

interface MockOptions {
  /** State 09 adds the missing entry `/Schools/Jones Annex` to Jones Middle. */
  missingEntry?: boolean;
  grants?: { action: string; scope: object }[];
  theme?: 'light' | 'dark';
  /** The hierarchy answer. The virtual keyboard check supplies 301 units. */
  units?: {
    orgUnitId: string;
    orgUnitPath: string;
    name: string;
    parentOrgUnitId: string | null;
  }[];
}

function initial(options: MockOptions = {}): MockState {
  const jones = collectionRow(
    JONES_MIDDLE,
    'Jones Middle',
    options.missingEntry ? 2 : 1,
    ['/Schools/Jones'],
    0,
    options.missingEntry ? 1 : 0,
  );
  let release = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    lists: [
      jones,
      collectionRow(
        NORTH_CLUSTER,
        'North Cluster',
        2,
        ['/Schools/Smith', '/Schools/Jones'],
        1,
      ),
      collectionRow(
        SMITH_ELEMENTARY,
        'Smith Elementary',
        1,
        ['/Schools/Smith'],
        1,
      ),
    ],
    details: {
      [JONES_MIDDLE]: {
        collectionId: JONES_MIDDLE,
        name: 'Jones Middle',
        revision: 1,
        entries: options.missingEntry
          ? [
              entry('ou-4', '/Schools/Jones', true, 1),
              {
                orgUnitId: 'ou-9',
                orgUnitPath: null,
                lastKnownPath: '/Schools/Jones Annex',
                includeDescendants: false,
                missing: true,
                coveredUnitCount: 0,
              },
            ]
          : [entry('ou-4', '/Schools/Jones', true, 1)],
      },
      [NORTH_CLUSTER]: {
        collectionId: NORTH_CLUSTER,
        name: 'North Cluster',
        revision: 1,
        entries: [
          entry('ou-6', '/Schools/Smith', true, 2),
          entry('ou-4', '/Schools/Jones', true, 1),
        ],
      },
      [SMITH_ELEMENTARY]: {
        collectionId: SMITH_ELEMENTARY,
        name: 'Smith Elementary',
        revision: 1,
        entries: [entry('ou-6', '/Schools/Smith', true, 2)],
      },
    },
    writes: [],
    reads: [],
    refresh: 'granted',
    holdRefresh: false,
    release,
    storedFailure: null,
    gate,
  } as MockState & { gate: Promise<void> };
}

async function signIn(page: Page, options: MockOptions = {}) {
  await installLiveStreams(page);
  const state = initial(options) as MockState & { gate: Promise<void> };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body = method === 'POST' ? request.postDataJSON() : null;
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
            id: uuid(99),
            displayName: 'Review administrator',
            permissionVersion: 1,
            permissions: ['diagnostics:read'],
            grants: options.grants ?? grants,
            // The merged readers gate navigation on coverage, not grants (S1 design :206).
            assetCoverage: [
              { action: 'devices:read', coverage: 'all' },
              { action: 'users:read', coverage: 'all' },
            ],
            preferences: {
              theme: options.theme ?? 'light',
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: body ?? {} });
    if (path === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
            customerId: 'C0123456',
            primaryDomain: 'example.org',
            settings: { displayName: 'example.org' },
            revision: 0,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: '2026-11-30T14:00:00Z',
              settingsConfirmedAt: '2026-11-30T14:00:00Z',
              lastGoogleObservationAt: '2026-11-30T14:00:00Z',
            },
          },
        },
      });
    if (path === '/api/diagnostics' && method === 'GET')
      return route.fulfill({
        json: {
          status: 'ready',
          observedAt: '2026-11-30T14:46:00Z',
          checks: [],
        },
      });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    if (path === '/api/access/collections' && method === 'GET') {
      state.reads.push(path);
      return route.fulfill({ json: { items: state.lists } });
    }
    if (path === '/api/access/collections' && method === 'POST') {
      state.writes.push({ path, body });
      const created = {
        collectionId: uuid(31),
        name: body.name,
        entryCount: body.entries.length,
        missingCount: 0,
        paths: body.entries.map(
          (item: { orgUnitId: string }) =>
            units.find((unit) => unit.orgUnitId === item.orgUnitId)
              ?.orgUnitPath ?? '',
        ),
        deviceCount: 455,
        assignmentCount: 0,
        revision: 1,
      };
      state.lists = [...state.lists, created].sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      state.details[created.collectionId] = {
        collectionId: created.collectionId,
        name: created.name,
        revision: 1,
        entries: body.entries.map(
          (item: { orgUnitId: string; includeDescendants: boolean }) =>
            entry(
              item.orgUnitId,
              units.find((unit) => unit.orgUnitId === item.orgUnitId)
                ?.orgUnitPath ?? null,
              item.includeDescendants,
              0,
            ),
        ),
      };
      return route.fulfill({
        status: 201,
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          collection: {
            collectionId: created.collectionId,
            name: created.name,
            revision: 1,
            entries: body.entries.map(
              (item: { orgUnitId: string; includeDescendants: boolean }) => ({
                orgUnitId: item.orgUnitId,
                includeDescendants: item.includeDescendants,
                lastKnownPath:
                  units.find((unit) => unit.orgUnitId === item.orgUnitId)
                    ?.orgUnitPath ?? null,
              }),
            ),
          },
          affectedPrincipals: 0,
        },
      });
    }
    const detailMatch = path.match(/^\/api\/access\/collections\/([^/]+)$/);
    if (detailMatch && method === 'GET') {
      state.reads.push(path);
      const detail = state.details[detailMatch[1]];
      return detail
        ? route.fulfill({ json: detail })
        : route.fulfill({ status: 404, json: {} });
    }
    if (detailMatch && method === 'POST') {
      state.writes.push({ path, body });
      const row = state.lists.find(
        (item) => item.collectionId === detailMatch[1],
      );
      if (!row) return route.fulfill({ status: 404, json: {} });
      row.name = body.name;
      row.entryCount = body.entries.length;
      row.paths = body.entries.map(
        (item: { orgUnitId: string }) =>
          units.find((unit) => unit.orgUnitId === item.orgUnitId)
            ?.orgUnitPath ?? '',
      );
      row.revision += 1;
      state.details[row.collectionId] = {
        collectionId: row.collectionId,
        name: row.name,
        revision: row.revision,
        entries: body.entries.map(
          (item: { orgUnitId: string; includeDescendants: boolean }) =>
            entry(
              item.orgUnitId,
              units.find((unit) => unit.orgUnitId === item.orgUnitId)
                ?.orgUnitPath ?? null,
              item.includeDescendants,
              0,
            ),
        ),
      };
      return route.fulfill({
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          collection: {
            collectionId: row.collectionId,
            name: row.name,
            revision: row.revision,
            entries: body.entries.map(
              (item: { orgUnitId: string; includeDescendants: boolean }) => ({
                orgUnitId: item.orgUnitId,
                includeDescendants: item.includeDescendants,
                lastKnownPath:
                  units.find((unit) => unit.orgUnitId === item.orgUnitId)
                    ?.orgUnitPath ?? null,
              }),
            ),
          },
          affectedPrincipals: 1,
        },
      });
    }
    const deleteMatch = path.match(
      /^\/api\/access\/collections\/([^/]+)\/delete$/,
    );
    if (deleteMatch && method === 'POST') {
      state.writes.push({ path, body });
      state.lists = state.lists.filter(
        (item) => item.collectionId !== deleteMatch[1],
      );
      return route.fulfill({
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          affectedPrincipals: 1,
        },
      });
    }
    if (path === '/api/access/org-units' && method === 'GET') {
      state.reads.push(path);
      return route.fulfill({
        json: {
          hierarchy: { ...hierarchy, failure: state.storedFailure },
          units: options.units ?? units,
        },
      });
    }
    if (path === '/api/access/org-units/refresh' && method === 'POST') {
      state.writes.push({ path, body });
      if (state.holdRefresh) await state.gate;
      if (state.refresh === 'refuse-409')
        return route.fulfill({ status: 409, json: { reason: 'in-use' } });
      if (state.refresh === 'unreadable')
        return route.fulfill({ status: 200, json: { state: 'granted' } });
      return route.fulfill({
        json: {
          hierarchy: {
            ...hierarchy,
            refreshedAt: '2026-11-30T15:04:00Z',
            failure:
              state.refresh === 'granted' ? null : 'directory-unavailable',
          },
          units: options.units ?? units,
          state: state.refresh,
        },
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

async function openCollections(page: Page, options: MockOptions = {}) {
  const state = await signIn(page, options);
  await page.clock.setFixedTime(new Date('2026-11-30T14:46:00Z'));
  await page.goto('/access/collections');
  await expect(
    page.getByRole('heading', { name: 'OrgUnit collections', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('table', { name: 'OrgUnit collections', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return state;
}

async function shot(page: Page, name: string) {
  await page.mouse.move(8, 892);
  await page.waitForTimeout(300);
  await page.screenshot({
    path: `${scratch}/${name}.png`,
    animations: 'disabled',
    caret: 'hide',
  });
}

const dialog = (page: Page) => page.getByRole('dialog');

async function openNorthCluster(page: Page) {
  await page
    .getByRole('button', { name: 'Open collection North Cluster' })
    .click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByLabel('Collection name')).toHaveValue(
    'North Cluster',
  );
  await expect(
    dialog(page).getByRole('treeitem', { name: 'Smith', exact: true }),
  ).toBeVisible();
}

test('B2 state 03: the collections list', async ({ page }) => {
  await openCollections(page);
  const table = page.getByRole('table', {
    name: 'OrgUnit collections',
    exact: true,
  });
  await expect(table.getByRole('row')).toHaveCount(4);
  await expect(table.getByRole('row', { name: /North Cluster/ })).toContainText(
    '/Schools/Smith, /Schools/Jones',
  );
  await shot(page, '03-collections-list');
});

test('B2 state 04: the collection editor', async ({ page }) => {
  await openCollections(page);
  await openNorthCluster(page);
  await expect(
    dialog(page).getByRole('button', { name: 'Save collection' }),
  ).toBeDisabled();
  await expect(
    dialog(page).getByRole('button', { name: 'Delete collection' }),
  ).toBeDisabled();
  await expect(dialog(page)).toContainText(
    '1 access assignment uses this collection',
  );
  await shot(page, '04-collection-editor');
});

test('B2 state 09: the missing OrgUnit', async ({ page }) => {
  await openCollections(page, { missingEntry: true });
  await page
    .getByRole('button', { name: 'Open collection Jones Middle' })
    .click();
  await expect(dialog(page)).toBeVisible();
  const row = dialog(page).getByRole('row', { name: /Schools\/Jones Annex/ });
  await expect(row).toContainText('This OrgUnit no longer exists in Google');
  await expect(
    row.getByRole('checkbox', {
      name: 'Include descendants of /Schools/Jones Annex',
    }),
  ).toBeDisabled();
  await expect(
    row.getByRole('button', { name: 'Remove /Schools/Jones Annex' }),
  ).toBeEnabled();
  await expect(
    dialog(page).getByRole('button', { name: 'Delete collection' }),
  ).toBeEnabled();
  await page.locator('#collection-editor-title').click();
  await shot(page, '09-collection-missing-ou');
});

test('B2 state 13: the refresh control with keyboard focus', async ({
  page,
}) => {
  await openCollections(page);
  await openNorthCluster(page);
  const refresh = dialog(page).getByRole('button', {
    name: 'Refresh Google OrgUnits',
  });
  // The refresh button follows the name field in the tab order.
  await dialog(page).getByLabel('Collection name').focus();
  await page.keyboard.press('Tab');
  await expect(refresh).toBeFocused();
  const tooltip = page.locator('.mat-mdc-tooltip');
  await expect(tooltip).toHaveCount(1);
  await expect(tooltip).toHaveText('Refresh Google OrgUnits');
  await expect
    .poll(async () => tooltip.evaluate((el) => getComputedStyle(el).opacity))
    .toBe('1');
  await shot(page, '13-collection-refresh');
});

test('B2 state 14: the refresh in progress', async ({ page }) => {
  const state = await openCollections(page);
  await openNorthCluster(page);
  state.holdRefresh = true;
  void dialog(page)
    .getByRole('button', { name: 'Refresh Google OrgUnits' })
    .click();
  const bar = dialog(page).getByRole('progressbar', {
    name: 'Reading OrgUnits from Google',
  });
  await expect(bar).toBeVisible();
  await expect(
    dialog(page).getByRole('button', { name: 'Refresh Google OrgUnits' }),
  ).toHaveAttribute('aria-disabled', 'true');
  await page.locator('#collection-editor-title').click();
  await shot(page, '14-collection-refreshing');
  state.holdRefresh = false;
  state.release();
  await expect(bar).toHaveCount(0);
});

test('B2 state 15: the refresh failure', async ({ page }) => {
  const state = await openCollections(page);
  await openNorthCluster(page);
  state.refresh = 'denied';
  await dialog(page)
    .getByRole('button', { name: 'Refresh Google OrgUnits' })
    .click();
  await expect(dialog(page).getByRole('alert')).toContainText(
    'Reading the OrgUnits from Google failed. The last read stays in use.',
  );
  // The read time keeps the last read (Scope item 7).
  await expect(dialog(page)).toContainText('Read Nov 30, 8:21 AM');
  await page.locator('#collection-editor-title').click();
  await shot(page, '15-collection-refresh-failed');
});

test('B2 dark theme: the collections list and the editor', async ({ page }) => {
  await openCollections(page, { theme: 'dark' });
  await shot(page, '03-collections-list-dark');
  await openNorthCluster(page);
  await shot(page, '04-collection-editor-dark');
});

for (const theme of ['light', 'dark'] as const)
  test(`S2-V1 F4: the collections table scrolls sideways at 320 px in the ${theme} theme`, async ({
    page,
  }) => {
    const state = await signIn(page, { theme });
    const [first] = state.lists;
    state.lists = Array.from({ length: 40 }, (_, index) => ({
      ...first,
      collectionId: uuid(100 + index),
    }));
    await page.goto('/access/collections');
    const region = page.locator('.list-region');
    await expect(region.getByRole('row')).toHaveCount(41);
    await shot(page, `F4-collections-${theme}-1440`);
    expect((await overflowOf(region)).x).toBe(0);
    await expectSidewaysTable(
      page,
      'OrgUnit collections',
      region.getByRole('columnheader', { name: 'Access assignments' }),
      (step) => shot(page, `F4-collections-${theme}-320-${step}`),
    );
    await expectStickyHeader(region);
  });

test('B1 the dialog closes on Cancel, Escape, the scrim, and the close button', async ({
  page,
}) => {
  await openCollections(page);
  const opener = page.getByRole('button', {
    name: 'Open collection North Cluster',
  });
  for (const close of ['Cancel', 'Escape', 'Close', 'scrim']) {
    await opener.click();
    await expect(dialog(page)).toBeVisible();
    if (close === 'Escape') await page.keyboard.press('Escape');
    else if (close === 'scrim')
      await page.locator('.picker-scrim').dispatchEvent('click');
    else await dialog(page).getByRole('button', { name: close }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(opener).toBeFocused();
    // No write leaves the dialog on a close.
    await expect(dialog(page)).toHaveCount(0);
  }
});

test('B1 a save returns focus to the opening control', async ({ page }) => {
  const state = await openCollections(page);
  const opener = page.getByRole('button', {
    name: 'Open collection North Cluster',
  });
  await opener.click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByLabel('Collection name').fill('North Cluster North');
  await dialog(page).getByRole('button', { name: 'Save collection' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(1);
  await expect(
    page.getByRole('button', { name: 'Open collection North Cluster North' }),
  ).toBeFocused();
});

test('B1 a delete returns focus to the page', async ({ page }) => {
  const state = await openCollections(page, { missingEntry: true });
  await page
    .getByRole('button', { name: 'Open collection Jones Middle' })
    .click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Delete collection' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(1);
  await expect(
    page.getByRole('button', { name: 'Create OrgUnit collection' }),
  ).toBeFocused();
});

test('B1 focus stays inside the open dialog on Tab', async ({ page }) => {
  await openCollections(page);
  await openNorthCluster(page);
  // The last tabbable of the open dialog wraps to the first.
  await dialog(page).getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Tab');
  await expect(
    dialog(page).getByRole('button', { name: 'OrgUnit collections help' }),
  ).toBeFocused();
  for (let index = 0; index < 12; index += 1) {
    await page.keyboard.press('Tab');
    expect(
      await page.evaluate(
        () => document.activeElement?.closest('[role="dialog"]') !== null,
      ),
    ).toBe(true);
  }
});

test('B1 focus stays on the refresh button through a refresh', async ({
  page,
}) => {
  const state = await openCollections(page);
  await openNorthCluster(page);
  const refresh = dialog(page).getByRole('button', {
    name: 'Refresh Google OrgUnits',
  });
  await dialog(page).getByLabel('Collection name').focus();
  await page.keyboard.press('Tab');
  await expect(refresh).toBeFocused();
  state.holdRefresh = true;
  await refresh.press('Enter');
  await expect(
    dialog(page).getByRole('progressbar', {
      name: 'Reading OrgUnits from Google',
    }),
  ).toBeVisible();
  await expect(refresh).toBeFocused();
  state.holdRefresh = false;
  state.release();
  await expect(
    dialog(page).getByRole('progressbar', {
      name: 'Reading OrgUnits from Google',
    }),
  ).toHaveCount(0);
  await expect(refresh).toBeFocused();
});

test('B3 a create sends one request with its body', async ({ page }) => {
  const state = await openCollections(page);
  await page.getByRole('button', { name: 'Create OrgUnit collection' }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText('Create OrgUnit collection');
  await expect(
    dialog(page).getByRole('button', { name: 'Delete collection' }),
  ).toHaveCount(0);
  await expect(dialog(page)).not.toContainText(
    'No access assignment uses this collection',
  );
  await dialog(page).getByLabel('Collection name').fill('Walk Cluster');
  await dialog(page)
    .getByRole('checkbox', { name: '/Schools/Jones/Students' })
    .click();
  await expect(
    dialog(page).getByRole('button', { name: 'Save collection' }),
  ).toBeEnabled();
  await dialog(page).getByRole('button', { name: 'Save collection' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]).toEqual({
    path: '/api/access/collections',
    body: {
      name: 'Walk Cluster',
      entries: [{ orgUnitId: 'ou-5', includeDescendants: false }],
    },
  });
  const row = page
    .getByRole('table', { name: 'OrgUnit collections', exact: true })
    .getByRole('row', { name: /Walk Cluster/ });
  await expect(row).toContainText('/Schools/Jones/Students');
  await expect(row).toContainText('1');
});

test('B3 a save sends the opened revision and every entry in table order', async ({
  page,
}) => {
  const state = await openCollections(page);
  await openNorthCluster(page);
  await dialog(page)
    .getByRole('checkbox', { name: 'Include descendants of /Schools/Smith' })
    .click();
  await expect(
    dialog(page).getByRole('button', { name: 'Save collection' }),
  ).toBeEnabled();
  await dialog(page).getByRole('button', { name: 'Save collection' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]).toEqual({
    path: `/api/access/collections/${NORTH_CLUSTER}`,
    body: {
      expectedRevision: 1,
      name: 'North Cluster',
      entries: [
        { orgUnitId: 'ou-6', includeDescendants: false },
        { orgUnitId: 'ou-4', includeDescendants: true },
      ],
    },
  });
});

test('B3 a delete sends one request with the opened revision', async ({
  page,
}) => {
  const state = await openCollections(page, { missingEntry: true });
  await page
    .getByRole('button', { name: 'Open collection Jones Middle' })
    .click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Delete collection' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]).toEqual({
    path: `/api/access/collections/${JONES_MIDDLE}/delete`,
    body: { expectedRevision: 1 },
  });
  await expect(page.getByRole('row', { name: /Jones Middle/ })).toHaveCount(0);
});

test('B3 a refresh sends one request with an empty body', async ({ page }) => {
  const state = await openCollections(page);
  await openNorthCluster(page);
  await dialog(page)
    .getByRole('button', { name: 'Refresh Google OrgUnits' })
    .click();
  await expect
    .poll(
      () =>
        state.writes.filter((write) => write.path.endsWith('/refresh')).length,
    )
    .toBe(1);
  expect(state.writes).toEqual([
    { path: '/api/access/org-units/refresh', body: {} },
  ]);
  await expect(dialog(page)).toContainText('Read Nov 30, 10:04 AM');
  await expect(dialog(page).getByRole('alert')).toHaveCount(0);
});

test('B4 Space on a tree checkbox adds and removes an entry', async ({
  page,
}) => {
  await openCollections(page);
  await openNorthCluster(page);
  const box = dialog(page).getByRole('checkbox', { name: '/District Office' });
  await box.focus();
  await page.keyboard.press('Space');
  const row = dialog(page).getByRole('row', {
    name: /Schools\/Smith/,
  });
  await expect(row).toHaveCount(1);
  await expect(
    dialog(page).getByRole('row', { name: '/District Office' }),
  ).toHaveCount(1);
  await expect(dialog(page)).toContainText('3 OrgUnits');
  await page.keyboard.press('Space');
  await expect(
    dialog(page).getByRole('row', { name: '/District Office' }),
  ).toHaveCount(0);
  await expect(dialog(page)).toContainText('2 OrgUnits');
});

test('B4 End moves keyboard focus to the last row of a virtual hierarchy', async ({
  page,
}) => {
  // 301 units cross the 200-row threshold, so the tree draws in the virtual viewport.
  const large = [
    {
      orgUnitId: 'ou-root',
      orgUnitPath: '/',
      name: 'All organization units',
      parentOrgUnitId: null,
    },
    ...Array.from({ length: 300 }, (_, index) => ({
      orgUnitId: `ou-${index + 2}`,
      orgUnitPath: `/Unit ${String(index + 1).padStart(3, '0')}`,
      name: `Unit ${String(index + 1).padStart(3, '0')}`,
      parentOrgUnitId: 'ou-root',
    })),
  ];
  await openCollections(page, { units: large });
  await page.getByRole('button', { name: 'Create OrgUnit collection' }).click();
  const viewport = dialog(page).locator('cdk-virtual-scroll-viewport');
  await expect(viewport).toBeVisible();
  const root = dialog(page).getByRole('checkbox', {
    name: 'All organization units',
  });
  await root.focus();
  await page.keyboard.press('End');
  const last = dialog(page).getByRole('checkbox', { name: '/Unit 300' });
  await expect(last).toBeFocused();
  await expect
    .poll(() => viewport.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
});

test('B4 the keyboard path reaches each control of the page', async ({
  page,
}) => {
  await openCollections(page);
  await page
    .getByRole('button', { name: 'Open collection North Cluster' })
    .focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  // A covered unit is announced with its path and its Included note.
  await expect(
    dialog(page).getByRole('treeitem', { name: 'Students', exact: true }),
  ).toHaveCount(2);
  await expect(
    dialog(page).getByRole('checkbox', { name: '/Schools/Smith/Staff' }),
  ).toBeDisabled();
  await expect(
    dialog(page).getByRole('checkbox', { name: '/Schools/Jones', exact: true }),
  ).toBeEnabled();
});
