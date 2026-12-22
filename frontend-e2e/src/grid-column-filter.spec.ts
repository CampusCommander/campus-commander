import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { userPageSchema } from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

/**
 * FSX1: the column menu `Filter` item opens the AG Grid filter popup. Its Apply and Reset
 * commit through the filter model that the grid turns into chips. The header filter button
 * keeps the same behavior.
 *
 * A rendered date is pinned to one zone, because CI runs UTC and this machine runs Eastern.
 */
test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
// The fixture clock of the rows, so a stored time never goes stale.
const now = Date.now();
const at = (hoursAgo: number) =>
  new Date(now - hoursAgo * 3_600_000).toISOString();
const observedAt = at(1);
// The hand-off screenshots land here. The default sits inside the ignored dist folder.
const shots = process.env['GRID_FILTER_SHOTS'] ?? 'dist/grid-column-filter';

const grants = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'devices:write', scope: { kind: 'district', customerId } },
  { action: 'devices:bulk-actions', scope: { kind: 'district', customerId } },
  { action: 'users:read', scope: { kind: 'district', customerId } },
  { action: 'users:write', scope: { kind: 'district', customerId } },
  { action: 'users:bulk-actions', scope: { kind: 'district', customerId } },
];

/** Six devices. The contact dates give the Between and Before-or-empty answers a count. */
const deviceContacts = [
  '2026-10-01T12:00:00.000Z',
  '2026-11-05T12:00:00.000Z',
  '2026-11-10T12:00:00.000Z',
  '2026-11-20T12:00:00.000Z',
  '2026-11-28T12:00:00.000Z',
  null,
];

const deviceRows = deviceContacts.map((lastContact, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/Students/High School',
  lastContact,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: { status: 'no-report' },
  lastEntitySync: observedAt,
  stale: false,
}));

/** The fixture clock of the user rows, so a stored time never goes stale. */
interface FixtureUser {
  name: string;
  local: string;
  orgUnitPath: string;
  suspended?: boolean;
  lastLoginTime: string | null;
  twoStep: boolean;
}

const people: FixtureUser[] = [
  {
    name: 'Aaliyah Brooks',
    local: 'aaliyah.brooks',
    orgUnitPath: '/Students/High School',
    lastLoginTime: at(1),
    twoStep: true,
  },
  {
    name: 'Aaron Whitfield',
    local: 'aaron.whitfield',
    orgUnitPath: '/Staff/High School',
    lastLoginTime: at(2),
    twoStep: true,
  },
  {
    name: 'Abdul Karim',
    local: 'abdul.karim',
    orgUnitPath: '/Students/Middle School',
    lastLoginTime: at(26),
    twoStep: false,
  },
  {
    name: 'Abigail Chen',
    local: 'abigail.chen',
    orgUnitPath: '/Students/High School',
    lastLoginTime: at(3),
    twoStep: true,
  },
  {
    name: 'Adam Novak',
    local: 'adam.novak',
    orgUnitPath: '/Students/Middle School',
    suspended: true,
    lastLoginTime: at(120),
    twoStep: false,
  },
  {
    name: 'Adriana Flores',
    local: 'adriana.flores',
    orgUnitPath: '/Students/High School',
    lastLoginTime: at(5),
    twoStep: false,
  },
];

const userRows = people.map((person, index) => ({
  userId: `11000000000000000000${index + 1}`,
  primaryEmail: `${person.local}@example.org`,
  orgUnitPath: person.orgUnitPath,
  givenName: person.name.split(' ')[0],
  familyName: person.name.split(' ')[1],
  fullName: person.name,
  suspended: !!person.suspended,
  suspensionReason: person.suspended ? 'ADMIN' : null,
  archived: false,
  lastLoginTime: person.lastLoginTime,
  creationTime: at(24 * 400),
  twoStepEnrolled: person.twoStep,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: observedAt,
  stale: false,
  recordVersion: 1,
}));

const categories = { categories: [] };

const sync = (count: number, device = false) => ({
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  ...(device
    ? { deviceCount: count, telemetryFailure: null }
    : { userCount: count }),
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
});

interface QueryPredicate {
  field: string;
  operator?: string;
  value?: string;
  after?: string;
  before?: string;
  values?: string[];
}

interface QueryBody {
  predicates?: QueryPredicate[];
  offset?: number;
  limit?: number;
}

const deviceQueries: QueryBody[] = [];
const userQueries: QueryBody[] = [];

function contactMatches(lastContact: string | null, predicate: QueryPredicate) {
  const contact = lastContact ? Date.parse(lastContact) : null;
  switch (predicate.operator) {
    case 'between': {
      const after = Date.parse(predicate.after ?? '');
      const before = Date.parse(predicate.before ?? '') + 86_400_000;
      return contact !== null && contact >= after && contact < before;
    }
    case 'beforeOrEmpty':
      return contact === null || contact < Date.parse(predicate.value ?? '');
    case 'before':
      return contact !== null && contact < Date.parse(predicate.value ?? '');
    case 'after':
      return contact !== null && contact >= Date.parse(predicate.value ?? '');
    case 'isEmpty':
      return contact === null;
    default:
      return true;
  }
}

function userMatches(
  row: (typeof userRows)[number],
  predicate: QueryPredicate,
) {
  switch (predicate.field) {
    case 'fullName':
      return (row.fullName ?? '')
        .toLowerCase()
        .includes((predicate.value ?? '').toLowerCase());
    case 'lastLoginTime': {
      const time = row.lastLoginTime ? Date.parse(row.lastLoginTime) : null;
      if (predicate.operator === 'before')
        return time !== null && time < Date.parse(predicate.value ?? '');
      return time !== null && time >= Date.parse(predicate.value ?? '');
    }
    default:
      return true;
  }
}

/** Answer the session, the shell, and both entity routes with a small fixture. */
async function signIn(page: Page) {
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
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
            displayName: 'District operator',
            permissionVersion: 1,
            permissions: [],
            grants,
            assetCoverage: grants
              .filter((grant) =>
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
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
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
    if (path === '/api/devices/sync')
      return route.fulfill({ json: { sync: sync(deviceRows.length, true) } });
    if (path === '/api/devices/query') {
      const body = route.request().postDataJSON() as QueryBody;
      deviceQueries.push(body);
      const contact = body.predicates?.find(
        (predicate) => predicate.field === 'lastContact',
      );
      const matched = contact
        ? deviceRows.filter((row) => contactMatches(row.lastContact, contact))
        : deviceRows;
      const offset = body.offset ?? 0;
      const limit = body.limit ?? 100;
      return route.fulfill({
        json: {
          page: {
            rows: matched.slice(offset, offset + limit),
            matching: matched.length,
            total: deviceRows.length,
            observedAt,
            refreshJobId: null,
          },
        },
      });
    }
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
          checkedAt: observedAt,
        },
      });
    if (path === '/api/users/sync')
      return route.fulfill({ json: { sync: sync(userRows.length) } });
    if (path === '/api/users/attribute-categories')
      return route.fulfill({ json: categories });
    if (path === '/api/users/org-units')
      return route.fulfill({
        json: {
          orgUnits: [
            { path: '/Students/High School', users: 3 },
            { path: '/Students/Middle School', users: 2 },
            { path: '/Staff/High School', users: 1 },
          ],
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
    if (path === '/api/users/query') {
      const body = route.request().postDataJSON() as QueryBody;
      userQueries.push(body);
      const predicates = body.predicates ?? [];
      const matched = predicates.length
        ? userRows.filter((row) =>
            predicates.every((predicate) => userMatches(row, predicate)),
          )
        : userRows;
      const offset = body.offset ?? 0;
      const limit = body.limit ?? 100;
      return route.fulfill({
        json: {
          page: userPageSchema.parse({
            rows: matched.slice(offset, offset + limit),
            matching: matched.length,
            total: userRows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { activity: { busy: false, jobs: [] } } });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: route.request().postDataJSON() });
    return route.fulfill({ status: 404, json: {} });
  });
}

const filterPopup = (page: Page) => page.locator('.ag-menu.ag-filter-menu');

const DEVICE_GRID = 'app-device-grid';
const USER_GRID = 'app-user-grid';

const columnHeader = (page: Page, colId: string) =>
  page.locator(`.ag-header-cell[col-id="${colId}"]`);

/**
 * Scroll the column into the header viewport. AG Grid renders only the visible header
 * cells, so a column far to the right has no element until the grid scrolls to it.
 */
async function ensureColumnVisible(page: Page, host: string, colId: string) {
  await page.evaluate(
    ({ host, colId }) => {
      const ng = (
        window as unknown as {
          ng?: {
            getComponent: (element: Element) => {
              api?: { ensureColumnVisible: (id: string) => void };
            };
          };
        }
      ).ng;
      ng?.getComponent(document.querySelector(host)!)?.api?.ensureColumnVisible(
        colId,
      );
    },
    { host, colId },
  );
  await columnHeader(page, colId).waitFor({ state: 'attached' });
}

/** Open the column menu of one column and choose its Filter item. */
async function openColumnFilter(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
  const header = columnHeader(page, colId);
  await header.locator('.ag-header-cell-menu-button').dispatchEvent('click');
  await page.getByRole('menuitem', { name: 'Filter', exact: true }).click();
  await expect(filterPopup(page)).toBeVisible();
  // Every filter popup takes focus, so Escape reaches it.
  await waitForPopupFocus(page);
}

/** Open the column menu of one column and put focus on its Filter item. */
async function focusColumnFilterItem(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
  await columnHeader(page, colId)
    .locator('.ag-header-cell-menu-button')
    .dispatchEvent('click');
  const item = page.getByRole('menuitem', { name: 'Filter', exact: true });
  await item.waitFor();
  await item.focus();
}

/** Open the filter popup from the header filter button (the funnel icon). It takes focus. */
async function openHeaderFilter(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
  const header = columnHeader(page, colId);
  await header.locator('.ag-header-cell-filter-button').dispatchEvent('click');
  await expect(filterPopup(page)).toBeVisible();
  // The grid moves focus into the popup, so Escape reaches it (FSFOC).
  await waitForPopupFocus(page);
}

/** The popup focuses its first control after it opens. A keyboard close needs that focus. */
async function waitForPopupFocus(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => !!document.activeElement?.closest('.ag-menu.ag-filter-menu'),
      ),
    )
    .toBe(true);
}

/**
 * Close the popup with Escape. The popup holds focus, so the grid closes it and returns
 * focus to the same column's header cell.
 */
async function closeFilterPopup(page: Page) {
  await page.keyboard.press('Escape');
  await expect(filterPopup(page)).toHaveCount(0);
}

async function chooseOperator(page: Page, name: string) {
  await filterPopup(page)
    .getByRole('combobox', { name: 'Filtering operator' })
    .click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function applyBetween(page: Page, from: string, to: string) {
  await chooseOperator(page, 'Between');
  const inputs = filterPopup(page).locator('input[type="date"]');
  await inputs.nth(0).fill(from);
  await inputs.nth(1).fill(to);
  await filterPopup(page)
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
}

async function openDevices(page: Page) {
  await signIn(page);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function openUsers(page: Page) {
  await signIn(page);
  await page.goto('/users');
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Show every optional column, so the check covers every filterable column. */
async function showOptionalColumns(page: Page, labels: string[]) {
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  for (const label of labels)
    await page.getByRole('checkbox', { name: `Show ${label}` }).check();
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
}

async function screenshot(page: Page, name: string) {
  mkdirSync(shots, { recursive: true });
  await page.screenshot({
    path: path.join(shots, name),
    fullPage: false,
  });
}

test('opens Apply and Reset from the column menu of every filterable device column', async ({
  page,
}) => {
  await openDevices(page);
  await showOptionalColumns(page, [
    'Status',
    'Annotated user',
    'Annotated location',
    'Notes',
  ]);
  const columns = [
    'serialNumber',
    'status',
    'model',
    'assetTag',
    'annotatedUser',
    'orgUnitPath',
    'battery',
    'lastContact',
    'annotatedLocation',
    'notes',
  ];

  for (const colId of columns) {
    await openColumnFilter(page, DEVICE_GRID, colId);
    await expect(
      filterPopup(page).getByRole('button', { name: 'Apply', exact: true }),
    ).toBeVisible();
    await expect(
      filterPopup(page).getByRole('button', { name: 'Reset', exact: true }),
    ).toBeVisible();
    await closeFilterPopup(page);
  }
});

test('applies Between and Before or empty from the Device contact column menu', async ({
  page,
}) => {
  await openDevices(page);

  // Between Nov 3 and Nov 24, through the column menu Filter item.
  const before = deviceQueries.length;
  await openColumnFilter(page, DEVICE_GRID, 'lastContact');
  await applyBetween(page, '2026-11-03', '2026-11-24');
  await expect(
    page.getByRole('button', {
      name: 'Device contact between: Nov 3, 2026 and Nov 24, 2026',
      exact: true,
    }),
  ).toBeVisible();
  // The mocked answer holds the three devices that contacted in the range.
  await expect(
    page.getByText('3 matching devices · 6 in district'),
  ).toBeVisible();
  expect(deviceQueries.length).toBe(before + 1);
  expect(deviceQueries.at(-1)?.predicates).toContainEqual({
    field: 'lastContact',
    operator: 'between',
    after: '2026-11-03T05:00:00.000Z',
    before: '2026-11-24T05:00:00.000Z',
  });

  // Before or empty Nov 3, through the same item.
  await openColumnFilter(page, DEVICE_GRID, 'lastContact');
  await chooseOperator(page, 'Before or empty');
  await filterPopup(page)
    .locator('input[type="date"]')
    .nth(0)
    .fill('2026-11-03');
  await filterPopup(page)
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await expect(
    page.getByRole('button', {
      name: 'Device contact before or empty: Nov 3, 2026',
      exact: true,
    }),
  ).toBeVisible();
  // The October device and the device that never contacted.
  await expect(
    page.getByText('2 matching devices · 6 in district'),
  ).toBeVisible();
  expect(deviceQueries.at(-1)?.predicates).toContainEqual({
    field: 'lastContact',
    operator: 'beforeOrEmpty',
    value: '2026-11-03T05:00:00.000Z',
  });

  // Reset removes the column filter and its chip.
  await openColumnFilter(page, DEVICE_GRID, 'lastContact');
  await filterPopup(page)
    .getByRole('button', { name: 'Reset', exact: true })
    .click();
  await expect(page.locator('.chip-body')).toHaveCount(0);
  await expect(
    page.getByText('6 matching devices · 6 in district'),
  ).toBeVisible();
  const last = deviceQueries.at(-1)?.predicates ?? [];
  expect(last.some((predicate) => predicate.field === 'lastContact')).toBe(
    false,
  );
});

test('applies the Device contact filter from the header filter button', async ({
  page,
}) => {
  await openDevices(page);
  await openHeaderFilter(page, DEVICE_GRID, 'lastContact');
  await applyBetween(page, '2026-11-03', '2026-11-24');
  await expect(
    page.getByRole('button', {
      name: 'Device contact between: Nov 3, 2026 and Nov 24, 2026',
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText('3 matching devices · 6 in district'),
  ).toBeVisible();
  expect(deviceQueries.at(-1)?.predicates).toContainEqual({
    field: 'lastContact',
    operator: 'between',
    after: '2026-11-03T05:00:00.000Z',
    before: '2026-11-24T05:00:00.000Z',
  });
});

test('focuses the set filter popup of every device set-filter column from the header button', async ({
  page,
}) => {
  await openDevices(page);
  await showOptionalColumns(page, ['Status']);

  for (const colId of ['battery', 'status', 'orgUnitPath']) {
    await openHeaderFilter(page, DEVICE_GRID, colId);
    // The set filter takes no focus on its own. The grid moves it into the search box.
    await expect(
      filterPopup(page).getByRole('searchbox', {
        name: 'Search filter values',
      }),
    ).toBeFocused();
    await closeFilterPopup(page);
    // D24: Escape leaves focus on the header cell of the same column.
    await expect(columnHeader(page, colId)).toBeFocused();
  }
});

test('applies and resets the Battery set filter from the header filter button with the keyboard', async ({
  page,
}) => {
  await openDevices(page);
  await openHeaderFilter(page, DEVICE_GRID, 'battery');
  // Select all is checked when no model exists. The keyboard clears it, then checks one value.
  const selectAll = filterPopup(page).getByRole('checkbox', {
    name: 'Select all filtered values',
  });
  await page.keyboard.press('Tab');
  await expect(selectAll).toBeFocused();
  await page.keyboard.press('Space');
  const value = filterPopup(page).getByRole('checkbox', { name: 'Normal' });
  await expect(value).not.toBeChecked();
  // The set filter rebuilds its list after a change and drops focus. Focus the
  // rebuilt control, choose the value, and press Apply, all through the keyboard.
  await value.focus();
  await page.keyboard.press('Space');
  await expect(value).toBeChecked();
  const apply = filterPopup(page).getByRole('button', {
    name: 'Apply',
    exact: true,
  });
  await apply.focus();
  const beforeApply = deviceQueries.length;
  await page.keyboard.press('Enter');
  await expect(filterPopup(page)).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: 'Battery · Normal',
      exact: true,
    }),
  ).toBeVisible();
  // One model change sends one query.
  expect(deviceQueries.length).toBe(beforeApply + 1);
  await expect(
    page.getByText('6 matching devices · 6 in district'),
  ).toBeVisible();
  expect(deviceQueries.at(-1)?.predicates).toContainEqual({
    field: 'battery',
    operator: 'is',
    values: ['normal'],
  });

  // Reset removes the chip and the predicate.
  await openHeaderFilter(page, DEVICE_GRID, 'battery');
  await filterPopup(page)
    .getByRole('button', { name: 'Reset', exact: true })
    .click();
  await expect(page.locator('.chip-body')).toHaveCount(0);
  await expect(
    page.getByText('6 matching devices · 6 in district'),
  ).toBeVisible();
  const predicates = deviceQueries.at(-1)?.predicates ?? [];
  expect(predicates.some((predicate) => predicate.field === 'battery')).toBe(
    false,
  );
});

test('keeps the focus of the Device contact date input from the header filter button', async ({
  page,
}) => {
  await openDevices(page);
  await openHeaderFilter(page, DEVICE_GRID, 'lastContact');
  await expect(
    filterPopup(page).locator('input[type="date"]').first(),
  ).toBeFocused();
});

test('closes the Device contact popup with Escape and returns focus to the header cell', async ({
  page,
}) => {
  await openDevices(page);
  await openColumnFilter(page, DEVICE_GRID, 'lastContact');
  await waitForPopupFocus(page);
  await page.keyboard.press('Escape');
  await expect(filterPopup(page)).toHaveCount(0);
  // The header cell is the tabbable control that owns the header filter button.
  const header = columnHeader(page, 'lastContact');
  await expect(header).toBeFocused();
  await expect(header.locator('.ag-header-cell-filter-button')).toHaveCount(1);
});

test('closes the Last sign-in popup with Escape and returns focus to the header cell', async ({
  page,
}) => {
  await openUsers(page);
  await openColumnFilter(page, USER_GRID, 'lastLoginTime');
  await waitForPopupFocus(page);
  await page.keyboard.press('Escape');
  await expect(filterPopup(page)).toHaveCount(0);
  const header = columnHeader(page, 'lastLoginTime');
  await expect(header).toBeFocused();
  await expect(header.locator('.ag-header-cell-filter-button')).toHaveCount(1);
});

test('opens the Battery set filter from the keyboard and closes it with Escape', async ({
  page,
}) => {
  await openDevices(page);
  await focusColumnFilterItem(page, DEVICE_GRID, 'battery');
  await page.keyboard.press('Enter');
  await expect(filterPopup(page)).toBeVisible();
  // The set filter takes no focus on its own. The column menu item moves it in.
  const search = filterPopup(page).getByRole('searchbox', {
    name: 'Search filter values',
  });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(filterPopup(page)).toHaveCount(0);
  await expect(columnHeader(page, 'battery')).toBeFocused();
});

test('opens Apply and Reset from the column menu of every filterable user column', async ({
  page,
}) => {
  await openUsers(page);
  await showOptionalColumns(page, ['Created', 'Department', 'Title']);
  const columns = [
    'fullName',
    'primaryEmail',
    'orgUnitPath',
    'status',
    'lastLoginTime',
    'twoStep',
    'creationTime',
    'department',
    'title',
  ];

  for (const colId of columns) {
    await openColumnFilter(page, USER_GRID, colId);
    await expect(
      filterPopup(page).getByRole('button', { name: 'Apply', exact: true }),
    ).toBeVisible();
    await expect(
      filterPopup(page).getByRole('button', { name: 'Reset', exact: true }),
    ).toBeVisible();
    await closeFilterPopup(page);
  }
});

test('opens the Two-step verification set filter from the keyboard and closes it with Escape', async ({
  page,
}) => {
  await openUsers(page);
  await focusColumnFilterItem(page, USER_GRID, 'twoStep');
  await page.keyboard.press('Enter');
  await expect(filterPopup(page)).toBeVisible();
  const search = filterPopup(page).getByRole('searchbox', {
    name: 'Search filter values',
  });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(filterPopup(page)).toHaveCount(0);
  await expect(columnHeader(page, 'twoStep')).toBeFocused();
});

test('focuses the set filter popup of every user set-filter column from the header button', async ({
  page,
}) => {
  await openUsers(page);

  for (const colId of ['status', 'orgUnitPath', 'twoStep']) {
    await openHeaderFilter(page, USER_GRID, colId);
    await expect(
      filterPopup(page).getByRole('searchbox', {
        name: 'Search filter values',
      }),
    ).toBeFocused();
    await closeFilterPopup(page);
    // D24: Escape leaves focus on the header cell of the same column.
    await expect(columnHeader(page, colId)).toBeFocused();
  }
});

test('applies and resets the Status set filter from the header filter button with the keyboard', async ({
  page,
}) => {
  await openUsers(page);
  await openHeaderFilter(page, USER_GRID, 'status');
  // Select all is checked when no model exists. The keyboard clears it, then checks one value.
  const selectAll = filterPopup(page).getByRole('checkbox', {
    name: 'Select all filtered values',
  });
  await page.keyboard.press('Tab');
  await expect(selectAll).toBeFocused();
  await page.keyboard.press('Space');
  const value = filterPopup(page).getByRole('checkbox', { name: 'Active' });
  await expect(value).not.toBeChecked();
  // The set filter rebuilds its list after a change and drops focus. Focus the
  // rebuilt control, choose the value, and press Apply, all through the keyboard.
  await value.focus();
  await page.keyboard.press('Space');
  await expect(value).toBeChecked();
  const apply = filterPopup(page).getByRole('button', {
    name: 'Apply',
    exact: true,
  });
  await apply.focus();
  const beforeApply = userQueries.length;
  await page.keyboard.press('Enter');
  await expect(filterPopup(page)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Status · Active', exact: true }),
  ).toBeVisible();
  // One model change sends one query.
  expect(userQueries.length).toBe(beforeApply + 1);
  expect(userQueries.at(-1)?.predicates).toContainEqual({
    field: 'status',
    operator: 'is',
    values: ['active'],
  });

  // Reset removes the chip and the predicate.
  await openHeaderFilter(page, USER_GRID, 'status');
  await filterPopup(page)
    .getByRole('button', { name: 'Reset', exact: true })
    .click();
  await expect(page.locator('.chip-body')).toHaveCount(0);
  const predicates = userQueries.at(-1)?.predicates ?? [];
  expect(predicates.some((predicate) => predicate.field === 'status')).toBe(
    false,
  );
});

test('applies a text filter and a date filter from a user column menu', async ({
  page,
}) => {
  await openUsers(page);

  // A text filter on Name.
  await openColumnFilter(page, USER_GRID, 'fullName');
  await filterPopup(page)
    .getByRole('textbox', { name: 'Filter Value' })
    .fill('Aaliyah');
  await filterPopup(page)
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Name contains: Aaliyah', exact: true }),
  ).toBeVisible();
  expect(userQueries.at(-1)?.predicates).toContainEqual({
    field: 'fullName',
    operator: 'contains',
    value: 'Aaliyah',
  });
  await expect(page.getByText('1 matching user · 6 in district')).toBeVisible();

  // A date filter on Last sign-in. The day follows the test clock.
  const day = new Date(now - 10 * 86_400_000);
  const inputDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
  }).format(day);
  const chipDay = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(day);
  await openColumnFilter(page, USER_GRID, 'lastLoginTime');
  await chooseOperator(page, 'On or after');
  await filterPopup(page).locator('input[type="date"]').nth(0).fill(inputDay);
  await filterPopup(page)
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await expect(
    page.getByRole('button', {
      name: `Last sign-in on or after: ${chipDay}`,
      exact: true,
    }),
  ).toBeVisible();
  const [chips] = await page.locator('.chip-body').allTextContents();
  expect(chips?.trim()).toContain('Name contains: Aaliyah');
});

test('captures the Device contact filter popup in both themes', async ({
  page,
}, testInfo) => {
  await openDevices(page);
  await openColumnFilter(page, DEVICE_GRID, 'lastContact');
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'light';
  });
  await page.evaluate(() => document.fonts.ready);
  await screenshot(page, 'device-contact-column-filter-light.png');
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
  await page.evaluate(() => document.fonts.ready);
  await screenshot(page, 'device-contact-column-filter-dark.png');
});

test('captures the Battery header filter popup with focus in both themes', async ({
  page,
}) => {
  await openDevices(page);
  await openHeaderFilter(page, DEVICE_GRID, 'battery');
  const search = filterPopup(page).getByRole('searchbox', {
    name: 'Search filter values',
  });
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'light';
  });
  await page.evaluate(() => document.fonts.ready);
  await expect(search).toBeFocused();
  await screenshot(page, 'battery-header-filter-light.png');
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
  await page.evaluate(() => document.fonts.ready);
  await expect(search).toBeFocused();
  await screenshot(page, 'battery-header-filter-dark.png');
});
