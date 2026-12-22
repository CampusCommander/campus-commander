import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams } from './live-streams';

/**
 * FS2a: the optional Auto-update expiration column of the Devices grid (mockup frame 05).
 * The column sits after Model, shows a calendar date without a time, and takes the four
 * date operators of design section 8.3. A date filter travels as `YYYY-MM-DD`, so no time
 * zone moves a device to another day.
 */
test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
const now = Date.now();
const at = (hoursAgo: number) =>
  new Date(now - hoursAgo * 3_600_000).toISOString();
const observedAt = at(1);
const shots =
  process.env['DEVICE_AUTO_UPDATE_SHOTS'] ?? 'dist/device-auto-update';

const grants = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'devices:write', scope: { kind: 'district', customerId } },
  { action: 'devices:bulk-actions', scope: { kind: 'district', customerId } },
  { action: 'devices:commands', scope: { kind: 'district', customerId } },
  { action: 'devices:status', scope: { kind: 'district', customerId } },
  { action: 'devices:export', scope: { kind: 'district', customerId } },
];

/** Five devices. Two dates prove the leap day and the empty cell of accepted default 6. */
const expirationDates: (string | null)[] = [
  '2030-06-30',
  '2030-06-30',
  '2028-02-29',
  null,
  '2026-06-30',
];

const deviceRows = expirationDates.map((autoUpdateThrough, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Dell Chromebook 3110',
  assetTag: `CB401${index + 1}`,
  orgUnitPath: '/Students/High School',
  lastContact: at(index + 1),
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  autoUpdateThrough,
  battery: { status: 'no-report' },
  lastEntitySync: observedAt,
  stale: false,
}));

const sync = (count: number) => ({
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  deviceCount: count,
  telemetryFailure: null,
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

/** A calendar date compares as a string, because `YYYY-MM-DD` sorts by day. */
function autoUpdateMatches(
  value: string | null,
  predicate: QueryPredicate,
): boolean {
  switch (predicate.operator) {
    case 'before':
      return value !== null && value < (predicate.value ?? '');
    case 'after':
      return value !== null && value >= (predicate.value ?? '');
    case 'between':
      return (
        value !== null &&
        value >= (predicate.after ?? '') &&
        value < (predicate.before ?? '')
      );
    case 'isEmpty':
      return value === null;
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
      return route.fulfill({ json: { sync: sync(deviceRows.length) } });
    if (path === '/api/devices/query') {
      const body = route.request().postDataJSON() as QueryBody;
      deviceQueries.push(body);
      const date = body.predicates?.find(
        (predicate) => predicate.field === 'autoUpdateThrough',
      );
      const matched = date
        ? deviceRows.filter((row) =>
            autoUpdateMatches(row.autoUpdateThrough, date),
          )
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

const columnHeader = (page: Page, colId: string) =>
  page.locator(`.ag-header-cell[col-id="${colId}"]`);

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

/** Show the optional column from the Columns tool panel. */
async function showAutoUpdateColumn(page: Page) {
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  await page
    .getByRole('checkbox', { name: 'Show Auto-update expiration' })
    .check();
  await page.getByRole('tab', { name: 'Columns', exact: true }).click();
  await expect(columnHeader(page, 'autoUpdateThrough')).toBeVisible();
}

/**
 * The grid slides the following columns into place after a reveal. Wait for the neighbor to
 * touch the new column's right edge, so a measurement never catches the slide mid-way.
 */
async function settleReveal(page: Page) {
  const column = columnHeader(page, 'autoUpdateThrough');
  await expect(column).toBeVisible();
  await expect
    .poll(async () => {
      const [columnBox, assetBox] = await Promise.all([
        column.boundingBox(),
        columnHeader(page, 'assetTag').boundingBox(),
      ]);
      if (!columnBox || !assetBox) return null;
      return Math.round(assetBox.x - (columnBox.x + columnBox.width));
    })
    .toBe(0);
}

async function screenshot(page: Page, name: string) {
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, name), fullPage: false });
}

test('shows Auto-update expiration after Model and writes a calendar date without a shift', async ({
  page,
}) => {
  await openDevices(page);
  await showAutoUpdateColumn(page);

  // The field definitions put the column directly after Model. The Columns panel reveals a
  // hidden column at the end of the rendered set, so the live definitions are the proof.
  const definitionIds = await page.evaluate(() => {
    const ng = (
      window as unknown as {
        ng?: {
          getComponent: (element: Element) => {
            options?: { columnDefs?: { colId?: string }[] };
          };
        };
      }
    ).ng;
    const grid = ng?.getComponent(document.querySelector('app-device-grid')!);
    return (grid?.options?.columnDefs ?? []).map(
      (definition) => definition.colId,
    );
  });
  expect(definitionIds.indexOf('autoUpdateThrough')).toBe(
    definitionIds.indexOf('model') + 1,
  );
  await expect(columnHeader(page, 'autoUpdateThrough')).toContainText(
    'Auto-update expiration',
  );
  await settleReveal(page);
  const actualWidth = await page.evaluate(() => {
    const ng = (
      window as unknown as {
        ng?: {
          getComponent: (element: Element) => {
            api?: {
              getColumn: (id: string) => { getActualWidth: () => number };
            };
          };
        };
      }
    ).ng;
    const grid = ng?.getComponent(document.querySelector('app-device-grid')!);
    return grid?.api?.getColumn('autoUpdateThrough').getActualWidth();
  });
  expect(actualWidth).toBe(230);

  // The leap day stays Feb 29 in an Eastern browser.
  await expect(
    page.getByRole('gridcell', { name: 'Feb 29, 2028', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Jun 30, 2030', exact: true }).first(),
  ).toBeVisible();

  // A device without a date shows an empty cell (accepted default 6).
  const emptyCell = page
    .getByRole('row', { name: /C0A1-0004/ })
    .locator('[col-id="autoUpdateThrough"]');
  await expect(emptyCell).toBeVisible();
  await expect(emptyCell).toHaveText('');
  await screenshot(page, 'device-auto-update-column.png');
});

test('opens the Before editor with 11/30/2026 and filters by calendar date', async ({
  page,
}) => {
  await openDevices(page);
  await showAutoUpdateColumn(page);
  await settleReveal(page);

  await page.getByRole('button', { name: 'Add a filter' }).click();
  const entry = page.getByRole('combobox', { name: 'Filter field' });
  await entry.fill('Auto-update');
  await page
    .getByRole('option', { name: 'Auto-update expiration', exact: true })
    .click();

  const editor = page.getByRole('dialog');
  await expect(
    editor.getByRole('heading', { name: 'Auto-update expiration' }),
  ).toBeVisible();
  const operator = editor.getByLabel('Operator');
  await operator.selectOption('Before');
  await editor.getByLabel('Date').fill('2026-11-30');

  // The browser writes the chosen day as 11/30/2026, as frame 05 shows.
  await expect(editor.locator('input[type="date"]')).toHaveValue('2026-11-30');
  await screenshot(page, 'device-auto-update-before.png');

  await editor.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(
    page.getByRole('button', {
      name: 'Auto-update expiration before: Nov 30, 2026',
      exact: true,
    }),
  ).toBeVisible();

  // The predicate carries the calendar date itself, with no time zone shift.
  await expect
    .poll(() => deviceQueries.at(-1)?.predicates ?? [])
    .toContainEqual({
      field: 'autoUpdateThrough',
      operator: 'before',
      value: '2026-11-30',
    });
  await expect(
    page.getByRole('gridcell', { name: 'Jun 30, 2030', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('gridcell', { name: 'Jun 30, 2026', exact: true }),
  ).toHaveCount(1);
});

test('captures frame 05 and the editor of each new operator', async ({
  page,
}) => {
  await openDevices(page);
  await showAutoUpdateColumn(page);
  await settleReveal(page);

  const chooseField = async () => {
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .getByRole('combobox', { name: 'Filter field' })
      .fill('Auto-update');
    await page
      .getByRole('option', { name: 'Auto-update expiration', exact: true })
      .click();
    return page.getByRole('dialog');
  };

  // The frame 05 state in both themes: Before with 11/30/2026.
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      document.documentElement.dataset['theme'] = value;
    }, theme);
    const editor = await chooseField();
    await editor.getByLabel('Operator').selectOption('Before');
    await editor.getByLabel('Date').fill('2026-11-30');
    await screenshot(page, `device-auto-update-frame-05-${theme}.png`);
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'light';
  });

  for (const [operator, dates] of [
    ['after', ['2027-11-30']],
    ['between', ['2026-11-30', '2028-02-29']],
    ['isEmpty', []],
  ] as const) {
    const editor = await chooseField();
    await editor.getByLabel('Operator').selectOption(operator);
    const inputs = editor.locator('input[type="date"]');
    for (const [index, value] of dates.entries())
      await inputs.nth(index).fill(value);
    await screenshot(page, `device-auto-update-editor-${operator}.png`);
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  }

  // Each chip form shows the sentence grammar of the notes (line 233). A second filter
  // replaces the field's first chip, so each capture clears the filter before the next.
  for (const [name, operator, dates, chip] of [
    [
      'before',
      'before',
      ['2026-11-30'],
      'Auto-update expiration before: Nov 30, 2026',
    ],
    [
      'after',
      'after',
      ['2027-11-30'],
      'Auto-update expiration on or after: Nov 30, 2027',
    ],
    [
      'between',
      'between',
      ['2026-11-30', '2028-02-29'],
      'Auto-update expiration between: Nov 30, 2026 and Feb 29, 2028',
    ],
    ['isEmpty', 'isEmpty', [], 'Auto-update expiration is empty'],
  ] as const) {
    const editor = await chooseField();
    await editor.getByLabel('Operator').selectOption(operator);
    const inputs = editor.locator('input[type="date"]');
    for (const [index, value] of dates.entries())
      await inputs.nth(index).fill(value);
    await editor.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(
      page.getByRole('button', { name: chip, exact: true }),
    ).toBeVisible();
    await screenshot(page, `device-auto-update-chip-${name}.png`);
    await page
      .getByRole('button', { name: 'Clear filters', exact: true })
      .first()
      .click();
    await expect(
      page.getByRole('button', { name: 'Add a filter' }),
    ).toBeVisible();
  }
});

test('reopens the Auto-update expiration chip with Before and its date', async ({
  page,
}) => {
  await openDevices(page);
  await showAutoUpdateColumn(page);
  await settleReveal(page);

  await page.getByRole('button', { name: 'Add a filter' }).click();
  await page
    .getByRole('combobox', { name: 'Filter field' })
    .fill('Auto-update');
  await page
    .getByRole('option', { name: 'Auto-update expiration', exact: true })
    .click();
  let editor = page.getByRole('dialog');
  await editor.getByLabel('Operator').selectOption('Before');
  await editor.getByLabel('Date').fill('2026-11-30');
  await editor.getByRole('button', { name: 'Apply', exact: true }).click();

  await page
    .getByRole('button', {
      name: 'Auto-update expiration before: Nov 30, 2026',
      exact: true,
    })
    .click();
  editor = page.getByRole('dialog');
  await expect(editor.getByLabel('Operator')).toHaveValue('before');
  await expect(editor.getByLabel('Date')).toHaveValue('2026-11-30');
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
