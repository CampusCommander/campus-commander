import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { installLiveStreams } from './live-streams';

/**
 * B1, B2, B3 of the column-settings card (E1 to E9): the Devices and Users grids save
 * their column layout to localStorage and restore it after a reload.
 *
 * B1: hide, move, and widen on Devices, reload, then Reset Columns.
 * B2: the same on Users with one attribute column, plus a rename-proof order check.
 * B3: one default first-load screenshot of each grid for the visual evidence.
 *
 * The clock is fixed, so a dated cell and the freshness line are the same on every run.
 */

const FIXED = new Date('2026-12-08T15:00:00Z');
test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_GRID = 'app-device-grid';
const USER_GRID = 'app-user-grid';
const DEVICE_KEY = `cc.grid-layout.devices.${principal}`;
const USER_KEY = `cc.grid-layout.users.${principal}`;
const ATTRIBUTE = 'attr:Student.grade_level';
/** The service columns and the fixed details column hold no saved layout (E1, E5). */
const FIXED_COLUMNS = new Set(['details']);
const shots = process.env['GRID_LAYOUT_SHOTS'] ?? 'dist/grid-column-layout';

test.beforeAll(() => mkdirSync(shots, { recursive: true }));

const at = (hoursAgo: number) =>
  new Date(FIXED.getTime() - hoursAgo * 3_600_000).toISOString();
const observedAt = at(1);

const grants = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'devices:write', scope: { kind: 'district', customerId } },
  { action: 'devices:commands', scope: { kind: 'district', customerId } },
  { action: 'devices:status', scope: { kind: 'district', customerId } },
  { action: 'devices:export', scope: { kind: 'district', customerId } },
  { action: 'devices:bulk-actions', scope: { kind: 'district', customerId } },
  { action: 'users:read', scope: { kind: 'district', customerId } },
  { action: 'users:write', scope: { kind: 'district', customerId } },
  { action: 'users:bulk-actions', scope: { kind: 'district', customerId } },
];

const deviceRows = ['C0A1-0001', 'C0A1-0002', 'C0A1-0003'].map(
  (serialNumber, index) => ({
    deviceId: `synthetic-device-${index + 1}`,
    serialNumber,
    model: 'Lenovo 100e Gen 4',
    assetTag: `HS-040${index + 1}`,
    orgUnitPath: '/Students/High School',
    lastContact: at(index + 1),
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: { status: 'no-report' },
    lastEntitySync: observedAt,
    stale: false,
  }),
);

const people = [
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
];

const userRows = people.map((person, index) => ({
  userId: `11000000000000000000${index + 1}`,
  primaryEmail: `${person.local}@example.org`,
  orgUnitPath: person.orgUnitPath,
  givenName: person.name.split(' ')[0],
  familyName: person.name.split(' ')[1],
  fullName: person.name,
  suspended: false,
  suspensionReason: null,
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

const categories = {
  categories: [
    {
      schemaId: 'schema-student',
      schemaName: 'Student',
      displayName: 'Student information',
      etag: '"student-etag"',
      fields: [
        {
          fieldId: 'Student.grade_level',
          fieldName: 'grade_level',
          displayName: 'Grade level',
          fieldType: 'INT64',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: { minValue: 0, maxValue: 13 },
          holders: 2,
        },
        {
          fieldId: 'Student.homeroom',
          fieldName: 'homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 2,
        },
      ],
      holders: 2,
      readAt: observedAt,
    },
  ],
  limits: {
    categories: 1,
    categoryLimit: 100,
    attributes: 2,
    attributeLimit: 100,
  },
  observedAt,
};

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
            id: principal,
            displayName: 'District operator',
            permissionVersion: 1,
            permissions: [],
            grants,
            assetCoverage: grants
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
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(FIXED.getTime() + 3_600_000).toISOString(),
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
    if (path === '/api/devices/query')
      return route.fulfill({
        json: {
          page: {
            rows: deviceRows,
            matching: deviceRows.length,
            total: deviceRows.length,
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
            { path: '/Students/High School', users: 2 },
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
    if (path === '/api/users/query')
      return route.fulfill({
        json: {
          page: {
            rows: userRows,
            matching: userRows.length,
            total: userRows.length,
            observedAt,
            refreshJobId: null,
          },
        },
      });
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

/** The order of the columns in the grid state, as a started grid reports it. */
async function columnOrder(page: Page, host: string): Promise<string[]> {
  return page.evaluate((host) => {
    const ng = (
      window as unknown as {
        ng?: {
          getComponent: (element: Element) => {
            api?: { getColumnState: () => { colId: string }[] };
          };
        };
      }
    ).ng;
    const api = ng?.getComponent(document.querySelector(host)!)?.api;
    return api ? api.getColumnState().map((column) => column.colId) : [];
  }, host);
}

/** The saved data columns in grid order, without the service and fixed columns. */
async function layoutOrder(page: Page, host: string): Promise<string[]> {
  const order = await columnOrder(page, host);
  return order.filter(
    (colId) => !colId.startsWith('ag-Grid-') && !FIXED_COLUMNS.has(colId),
  );
}

/** The rendered header cells from left to right, without the grid service columns. */
async function renderedHeaders(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const cells = Array.from(
      document.querySelectorAll<HTMLElement>('.ag-header-cell[col-id]'),
    );
    return cells
      .map((cell) => ({
        colId: cell.getAttribute('col-id') ?? '',
        x: cell.getBoundingClientRect().x,
      }))
      .filter(({ colId }) => colId && !colId.startsWith('ag-Grid-'))
      .sort((left, right) => left.x - right.x)
      .map(({ colId }) => colId);
  });
}

/** Scroll the column into the header viewport, so its header cell renders. */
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
  await page.locator(`.ag-header-cell[col-id="${colId}"]`).waitFor();
}

async function headerWidth(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
  const box = await page
    .locator(`.ag-header-cell[col-id="${colId}"]`)
    .boundingBox();
  if (!box) throw new Error(`No header box for ${colId}`);
  return Math.round(box.width);
}

async function openColumnsPanel(page: Page) {
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  await expect(page.locator('.lgr-columns-tool-panel')).toBeVisible();
}

async function closeColumnsPanel(page: Page) {
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  await expect(page.locator('.lgr-columns-tool-panel')).toHaveCount(0);
}

async function setVisible(page: Page, label: string, show: boolean) {
  await openColumnsPanel(page);
  const box = page.getByRole('checkbox', { name: `Show ${label}` });
  if (show) await box.check();
  else await box.uncheck();
  await closeColumnsPanel(page);
}

/** Move one column with the panel button that the keyboard reaches. */
async function moveColumn(page: Page, label: string, direction: 'up' | 'down') {
  await openColumnsPanel(page);
  await page.getByRole('searchbox', { name: 'Search columns' }).focus();
  const move = page.getByRole('button', {
    name: `Move ${label} ${direction}`,
    exact: true,
  });
  for (let press = 0; press < 160; press += 1) {
    if (await move.evaluate((element) => element === document.activeElement))
      break;
    await page.keyboard.press('Tab');
  }
  await expect(move).toBeFocused();
  await move.press('Enter');
  await closeColumnsPanel(page);
}

/** Widen or narrow one column with a drag of its header resize handle. */
async function resizeColumn(
  page: Page,
  host: string,
  colId: string,
  delta: number,
) {
  await ensureColumnVisible(page, host, colId);
  const handle = page.locator(
    `.ag-header-cell[col-id="${colId}"] .ag-header-cell-resize`,
  );
  const box = await handle.boundingBox();
  if (!box) throw new Error(`No resize handle for ${colId}`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 8 });
  await page.mouse.up();
}

/** Reset one column menu's Reset Columns item, which clears the saved layout. */
async function resetColumns(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
  await page
    .locator(`.ag-header-cell[col-id="${colId}"] .ag-header-cell-menu-button`)
    .dispatchEvent('click');
  await page
    .getByRole('menuitem', { name: 'Reset Columns', exact: true })
    .click();
}

/** The stored entry, read as the browser holds it. */
async function storedEntry(page: Page, key: string) {
  return page.evaluate((key) => {
    const value = window.localStorage.getItem(key);
    return value ? (JSON.parse(value) as unknown) : null;
  }, key);
}

interface StoredColumn {
  colId: string;
  hide: boolean;
  width: number;
  pinned: string | null;
}

/** The stored columns of one entry, or an empty list before the first write. */
async function storedColumns(page: Page, key: string): Promise<StoredColumn[]> {
  const entry = (await storedEntry(page, key)) as {
    columns?: StoredColumn[];
  } | null;
  return entry?.columns ?? [];
}

/** Put the horizontal scroll at the first center column, so a shot shows the left edge. */
async function scrollGridToStart(page: Page, host: string, colId: string) {
  await ensureColumnVisible(page, host, colId);
}

/** The x position of each header cell, for a settle check. */
async function headerPositions(page: Page): Promise<string> {
  return page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>('.ag-header-cell[col-id]'),
    )
      .map(
        (cell) =>
          `${cell.getAttribute('col-id')}:${Math.round(cell.getBoundingClientRect().x)}`,
      )
      .sort()
      .join('|'),
  );
}

/** Wait until a column move animation stops, so a shot never catches it mid-move. */
async function settleGrid(page: Page) {
  await expect
    .poll(async () => {
      const first = await headerPositions(page);
      await page.waitForTimeout(60);
      return first === (await headerPositions(page));
    })
    .toBe(true);
}

async function screenshot(page: Page, name: string) {
  mkdirSync(shots, { recursive: true });
  await page.screenshot({
    path: `${shots}/${name}`,
    fullPage: false,
    animations: 'disabled',
    caret: 'hide',
  });
}

async function openDevices(page: Page) {
  await page.clock.setFixedTime(FIXED);
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();
}

async function openUsers(page: Page) {
  await page.clock.setFixedTime(FIXED);
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/users');
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
}

test.describe('B1 Devices column layout', () => {
  test('B1 Devices keeps the hidden, moved, and widened columns after a reload', async ({
    page,
  }) => {
    await openDevices(page);
    const defaultOrder = await layoutOrder(page, DEVICE_GRID);
    expect(defaultOrder).toContain('assetTag');
    expect(defaultOrder).toContain('model');
    const defaultWidth = await headerWidth(page, DEVICE_GRID, 'model');

    // Hide one shown column and move another one above its left neighbor.
    await setVisible(page, 'Device contact', false);
    await moveColumn(page, 'Battery', 'up');
    await resizeColumn(page, DEVICE_GRID, 'model', 40);

    const changedOrder = await layoutOrder(page, DEVICE_GRID);
    expect(changedOrder.indexOf('battery')).toBeLessThan(
      changedOrder.indexOf('orgUnitPath'),
    );
    const changedWidth = await headerWidth(page, DEVICE_GRID, 'model');
    expect(changedWidth).toBeGreaterThan(defaultWidth);

    // E4, E5: one entry holds the four settings of each column, with no row data.
    await expect
      .poll(async () => {
        const columns = await storedColumns(page, DEVICE_KEY);
        const model = columns.find((column) => column.colId === 'model');
        return `${columns.map((column) => column.colId).join(',')}|${model?.width ?? ''}`;
      })
      .toBe(`${changedOrder.join(',')}|${changedWidth}`);
    const entry = (await storedEntry(page, DEVICE_KEY)) as {
      version: number;
      columns: StoredColumn[];
    };
    expect(entry.version).toBe(1);
    expect(entry.columns.map((column) => column.colId)).toEqual(changedOrder);
    expect(
      entry.columns.find((column) => column.colId === 'lastContact')!.hide,
    ).toBe(true);
    expect(
      entry.columns.find((column) => column.colId === 'model'),
    ).toMatchObject({ hide: false, width: changedWidth });
    for (const column of entry.columns)
      expect(Object.keys(column).sort()).toEqual([
        'colId',
        'hide',
        'pinned',
        'width',
      ]);

    await settleGrid(page);
    await scrollGridToStart(page, DEVICE_GRID, 'serialNumber');
    await screenshot(page, 'b1-devices-before-reload.png');

    // E3, E6: the saved layout applies before the first row read.
    await page.reload();
    await expect(
      page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
    ).toBeVisible();
    await expect(
      page.locator('.ag-header-cell[col-id="lastContact"]'),
    ).toHaveCount(0);
    expect(await layoutOrder(page, DEVICE_GRID)).toEqual(changedOrder);
    expect(await headerWidth(page, DEVICE_GRID, 'model')).toBe(changedWidth);
    const headers = await renderedHeaders(page);
    expect(headers.indexOf('battery')).toBeLessThan(
      headers.indexOf('orgUnitPath'),
    );
    await settleGrid(page);
    await scrollGridToStart(page, DEVICE_GRID, 'serialNumber');
    await screenshot(page, 'b1-devices-after-reload.png');

    // E7: Reset Columns returns the defaults and removes the entry.
    await resetColumns(page, DEVICE_GRID, 'model');
    await expect.poll(() => storedEntry(page, DEVICE_KEY)).toBeNull();
    expect(await layoutOrder(page, DEVICE_GRID)).toEqual(defaultOrder);
    await expect
      .poll(() => headerWidth(page, DEVICE_GRID, 'model'))
      .toBe(defaultWidth);
    await expect(
      page.locator('.ag-header-cell[col-id="lastContact"]'),
    ).toHaveCount(1);
    await settleGrid(page);
    await scrollGridToStart(page, DEVICE_GRID, 'serialNumber');
    await screenshot(page, 'b1-devices-reset.png');

    // The default layout stays away across another reload.
    await page.reload();
    await expect(
      page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
    ).toBeVisible();
    expect(await layoutOrder(page, DEVICE_GRID)).toEqual(defaultOrder);
    expect(await storedEntry(page, DEVICE_KEY)).toBeNull();
  });
});

test.describe('B2 Users column layout', () => {
  test('B2 Users keeps a shown attribute column, its position, and its width after a reload', async ({
    page,
  }) => {
    await openUsers(page);
    const defaultOrder = await layoutOrder(page, USER_GRID);
    await expect(
      page.locator(`.ag-header-cell[col-id="${ATTRIBUTE}"]`),
    ).toHaveCount(0);

    // Show both attribute columns, hide one shown column, and move the second attribute
    // column above the first one from the keyboard. The moved columns stay visible.
    await openColumnsPanel(page);
    await page.getByRole('checkbox', { name: 'Show Grade level' }).check();
    await page.getByRole('checkbox', { name: 'Show Homeroom' }).check();
    await closeColumnsPanel(page);
    await expect(
      page.locator(`.ag-header-cell[col-id="${ATTRIBUTE}"]`),
    ).toHaveCount(1);
    await ensureColumnVisible(page, USER_GRID, 'attr:Student.homeroom');
    await expect(
      page.locator('.ag-header-cell[col-id="attr:Student.homeroom"]'),
    ).toHaveCount(1);

    await setVisible(page, 'Organization unit', false);
    await moveColumn(page, 'Homeroom', 'up');
    await resizeColumn(page, USER_GRID, 'status', 40);

    const changedOrder = await layoutOrder(page, USER_GRID);
    expect(changedOrder.indexOf('attr:Student.homeroom')).toBeLessThan(
      changedOrder.indexOf(ATTRIBUTE),
    );
    const changedWidth = await headerWidth(page, USER_GRID, 'status');
    expect(changedWidth).toBeGreaterThan(130);

    await expect
      .poll(async () => {
        const stored = (await storedColumns(page, USER_KEY)).find(
          (column) => column.colId === 'status',
        );
        return stored ? `${stored.hide}:${stored.width}` : '';
      })
      .toBe(`false:${changedWidth}`);
    const entry = (await storedEntry(page, USER_KEY)) as {
      version: number;
      columns: StoredColumn[];
    };
    expect(entry.version).toBe(1);
    expect(
      entry.columns.find((column) => column.colId === 'status'),
    ).toMatchObject({ hide: false, width: changedWidth });
    expect(
      entry.columns.find((column) => column.colId === 'attr:Student.homeroom'),
    ).toMatchObject({ hide: false });
    expect(
      entry.columns.find((column) => column.colId === 'orgUnitPath')!.hide,
    ).toBe(true);

    await settleGrid(page);
    await ensureColumnVisible(page, USER_GRID, ATTRIBUTE);
    await screenshot(page, 'b2-users-before-reload.png');

    // E6: the attribute set arrives after the grid starts, and its saved part applies.
    await page.reload();
    await expect(
      page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
    ).toBeVisible();
    await ensureColumnVisible(page, USER_GRID, 'attr:Student.homeroom');
    await expect(
      page.locator('.ag-header-cell[col-id="attr:Student.homeroom"]'),
    ).toHaveCount(1);
    expect(await layoutOrder(page, USER_GRID)).toEqual(changedOrder);
    expect(await headerWidth(page, USER_GRID, 'status')).toBe(changedWidth);
    await expect(
      page.locator('.ag-header-cell[col-id="orgUnitPath"]'),
    ).toHaveCount(0);
    const headers = await renderedHeaders(page);
    expect(headers.indexOf('attr:Student.homeroom')).toBeLessThan(
      headers.indexOf(ATTRIBUTE),
    );
    await settleGrid(page);
    await ensureColumnVisible(page, USER_GRID, ATTRIBUTE);
    await screenshot(page, 'b2-users-after-reload.png');

    // E7: Reset Columns returns the defaults, the hidden attribute included.
    await resetColumns(page, USER_GRID, 'status');
    await expect.poll(() => storedEntry(page, USER_KEY)).toBeNull();
    expect(await layoutOrder(page, USER_GRID)).toEqual(defaultOrder);
    await expect
      .poll(() =>
        page.locator(`.ag-header-cell[col-id="${ATTRIBUTE}"]`).count(),
      )
      .toBe(0);
    await expect(
      page.locator('.ag-header-cell[col-id="orgUnitPath"]'),
    ).toHaveCount(1);
    await settleGrid(page);
    await ensureColumnVisible(page, USER_GRID, 'status');
    await screenshot(page, 'b2-users-reset.png');

    await page.reload();
    await expect(
      page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
    ).toBeVisible();
    expect(await layoutOrder(page, USER_GRID)).toEqual(defaultOrder);
    expect(await storedEntry(page, USER_KEY)).toBeNull();
  });
});

test.describe('B3 default first load', () => {
  test('B3 Devices default first load', async ({ page }) => {
    await openDevices(page);
    await expect(page.locator('.lgr-columns-tool-panel')).toHaveCount(0);
    expect(await storedEntry(page, DEVICE_KEY)).toBeNull();
    await scrollGridToStart(page, DEVICE_GRID, 'serialNumber');
    await screenshot(page, 'b3-devices-default.png');
  });

  test('B3 Users default first load', async ({ page }) => {
    await openUsers(page);
    expect(await storedEntry(page, USER_KEY)).toBeNull();
    await scrollGridToStart(page, USER_GRID, 'primaryEmail');
    await screenshot(page, 'b3-users-default.png');
  });
});
