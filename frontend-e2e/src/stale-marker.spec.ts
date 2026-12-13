import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  devicePageSchema,
  userPageSchema,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';

/**
 * STALE-01: the stale value marker on the details cells of the Devices and Users grids.
 *
 * The world holds cached rows that the server flags stale. A page read answers the rows at
 * once and the background sync job refreshes them over the stream. These tests prove the
 * marker, its tooltip, its focus state, the reduced-motion rule, the shared shimmer
 * timeline, the in-place refetch, and the DRAFT-02 precedence.
 *
 * The approved screens live in `docs/ui/designs/2026-12-12-stale-cell-marker-*.png`.
 */

const customerId = 'C0123456';
/** Monday, November 30, 2026, 9:25 AM Eastern. */
const frozenNow = '2026-11-30T14:25:00.000Z';
const observedAt = '2026-11-30T13:21:00.000Z';

/** The hand-off screenshots land here. The default keeps the files under the ignored dist folder. */
const shotsDir =
  process.env['STALE_MARKER_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'stale-marker-shots');

type Theme = 'light' | 'dark';

interface DeviceFixture {
  serial: string;
  model: string;
  asset: string;
  contactHours: number;
  stale: boolean;
}

const deviceFixtures: DeviceFixture[] = [
  {
    serial: 'FX4Q7TB2',
    model: 'Acme Chromebook 11 G4',
    asset: 'AT-10411',
    contactHours: 3,
    stale: false,
  },
  {
    serial: 'FX4Q8MC7',
    model: 'Acme Chromebook 11 G4',
    asset: 'AT-10412',
    contactHours: 48,
    stale: true,
  },
  {
    serial: 'FX5R2PL4',
    model: 'Northwind Flip 14',
    asset: 'AT-10439',
    contactHours: 5,
    stale: false,
  },
  {
    serial: 'FX6T0WQ1',
    model: 'Contoso Chromebook 315',
    asset: 'AT-10457',
    contactHours: 72,
    stale: true,
  },
  {
    serial: 'FX6T3ZN8',
    model: 'Contoso Chromebook 315',
    asset: 'AT-10458',
    contactHours: 1,
    stale: false,
  },
  {
    serial: 'FX7V9HJ3',
    model: 'Acme Chromebook 11 G4',
    asset: 'AT-10470',
    contactHours: 96,
    stale: true,
  },
  {
    serial: 'FX8B2YE6',
    model: 'Northwind Flip 14',
    asset: 'AT-10482',
    contactHours: 2,
    stale: false,
  },
  {
    serial: 'FX8B5GU0',
    model: 'Contoso Chromebook 315',
    asset: 'AT-10483',
    contactHours: 6,
    stale: false,
  },
];

const deviceRow = (fixture: DeviceFixture, stale = fixture.stale) => ({
  deviceId: `device-${fixture.serial}`,
  serialNumber: fixture.serial,
  model: fixture.model,
  assetTag: fixture.asset,
  orgUnitPath: '/Schools/Smith/Students',
  lastContact: new Date(
    Date.parse(frozenNow) - fixture.contactHours * 3_600_000,
  ).toISOString(),
  annotatedLocation: 'Room 104',
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: '2026-11-30T13:00:00.000Z',
  },
  lastEntitySync: observedAt,
  stale,
});

interface UserFixture {
  name: string;
  local: string;
  stale: boolean;
}

const userFixtures: UserFixture[] = [
  { name: 'Aaliyah Brooks', local: 'aaliyah.brooks', stale: false },
  { name: 'Aaron Whitfield', local: 'aaron.whitfield', stale: true },
  { name: 'Ben Carter', local: 'ben.carter', stale: false },
  { name: 'Chloe Nguyen', local: 'chloe.nguyen', stale: false },
  { name: 'Daniel Reyes', local: 'daniel.reyes', stale: false },
  { name: 'Elena Petrova', local: 'elena.petrova', stale: false },
];

const userRows = () =>
  userFixtures.map((fixture, index) => ({
    userId: `user-${index}`,
    primaryEmail: `${fixture.local}@example.org`,
    orgUnitPath: '/Students/High School',
    givenName: fixture.name.split(' ')[0],
    familyName: fixture.name.split(' ')[1],
    fullName: fixture.name,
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
    lastEntitySync: observedAt,
    stale: fixture.stale,
    recordVersion: 1,
  }));

/** The stale flag that the by-ids answer holds, per entity ID. */
let staleById = new Map<string, boolean>();
/** The page reads that these tests count. */
let queryReads = 0;

const scopedCoverage = [
  { action: 'devices:read', coverage: 'scoped' as const },
  { action: 'devices:write', coverage: 'scoped' as const },
  { action: 'devices:bulk-actions', coverage: 'scoped' as const },
  { action: 'users:read', coverage: 'scoped' as const },
  { action: 'users:write', coverage: 'scoped' as const },
];

/** The write grant lets the grid stage a draft edit on a visible data cell. */
const grants = scopedCoverage.map((entry) => ({
  action: entry.action,
  scope: { kind: 'district' as const, customerId },
}));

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

const userSyncState = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: userFixtures.length,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

/** The routes of the stub API. No call reaches Google. */
async function world(page: Page, theme: Theme): Promise<void> {
  staleById = new Map(
    deviceFixtures.map((fixture) => [
      `device-${fixture.serial}`,
      fixture.stale,
    ]),
  );
  queryReads = 0;
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    if (routePath === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (routePath === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            displayName: 'Lee Tran',
            permissionVersion: 1,
            permissions: [],
            grants,
            assetCoverage: scopedCoverage,
            preferences: { theme, navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (routePath === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (routePath === '/api/access/me')
      return route.fulfill({
        json: {
          assetCoverage: scopedCoverage,
          scopeRevision: 1,
          assignments: [],
        },
      });
    if (routePath === '/api/diagnostics')
      return route.fulfill({
        json: {
          status: 'ready',
          observedAt: new Date().toISOString(),
          checks: [],
        },
      });
    if (routePath === '/api/devices/sync')
      return route.fulfill({ json: { sync: deviceSync } });
    if (routePath === '/api/devices/query') {
      queryReads += 1;
      const rows = deviceFixtures.map((fixture) =>
        deviceRow(fixture, staleById.get(`device-${fixture.serial}`)),
      );
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows,
            matching: rows.length,
            total: 455,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (routePath === '/api/devices/by-ids') {
      const body = request.postDataJSON() as { deviceIds?: string[] };
      const wanted = new Set(body.deviceIds ?? []);
      const rows = deviceFixtures
        .filter((fixture) => wanted.has(`device-${fixture.serial}`))
        .map((fixture) =>
          deviceRow(fixture, staleById.get(`device-${fixture.serial}`)),
        );
      return route.fulfill({ json: { rows } });
    }
    if (routePath === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (routePath === '/api/devices/org-units')
      return route.fulfill({
        json: {
          orgUnits: [{ path: '/Schools/Smith/Students', devices: 455 }],
        },
      });
    if (routePath === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: '2026-11-30T13:00:00.000Z',
        },
      });
    if (routePath === '/api/devices/selection')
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
    if (routePath === '/api/devices/selection/resolve') {
      const body = request.postDataJSON() as { rowIds?: string[] };
      const selected: Record<string, boolean> = {};
      for (const id of body.rowIds ?? []) selected[id] = false;
      return route.fulfill({ json: { selected } });
    }
    if (routePath === '/api/users/sync')
      return route.fulfill({ json: { sync: userSyncState } });
    if (routePath === '/api/users/attribute-categories')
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
    if (routePath === '/api/users/org-units')
      return route.fulfill({
        json: { orgUnits: [{ path: '/Students/High School', users: 6 }] },
      });
    if (routePath === '/api/users/query') {
      queryReads += 1;
      const rows = userRows();
      return route.fulfill({
        json: {
          page: userPageSchema.parse({
            rows,
            matching: rows.length,
            total: rows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (routePath === '/api/users/by-ids') {
      const body = request.postDataJSON() as { userIds?: string[] };
      const wanted = new Set(body.userIds ?? []);
      const rows = userRows().filter((row) => wanted.has(row.userId));
      return route.fulfill({ json: { rows } });
    }
    if (routePath === '/api/users/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (routePath === '/api/users/selection')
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
    if (routePath === '/api/users/selection/resolve') {
      const body = request.postDataJSON() as { rowIds?: string[] };
      const selected: Record<string, boolean> = {};
      for (const id of body.rowIds ?? []) selected[id] = false;
      return route.fulfill({ json: { selected } });
    }
    if (routePath === '/api/jobs/activity')
      return route.fulfill({ json: { jobs: [], seenAt: null } });
    if (routePath === '/api/jobs/activity/seen')
      return route.fulfill({ json: { seenAt: new Date().toISOString() } });
    if (routePath === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (routePath === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (routePath === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** The details cell of a Devices row with one serial. */
function deviceDetails(page: Page, serial: string) {
  return page
    .locator('.ag-row', {
      has: page.getByRole('gridcell', { name: serial, exact: true }),
    })
    .locator('.ag-cell[col-id="details"]');
}

function deviceCell(page: Page, serial: string, colId: string) {
  return page
    .locator('.ag-row', {
      has: page.getByRole('gridcell', { name: serial, exact: true }),
    })
    .locator(`.ag-cell[col-id="${colId}"]`);
}

/** The details cell of a Users row with one name. */
function userDetails(page: Page, name: string) {
  return page
    .locator('.ag-row', {
      has: page.getByRole('gridcell', { name, exact: true }),
    })
    .locator('.ag-cell[col-id="details"]');
}

async function openDevices(page: Page, theme: Theme): Promise<void> {
  await world(page, theme);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'FX4Q7TB2', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset['theme']))
    .toBe(theme);
  await page.evaluate(() => document.fonts.ready);
}

async function openUsers(page: Page, theme: Theme): Promise<void> {
  await world(page, theme);
  await page.goto('/users');
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset['theme']))
    .toBe(theme);
  await page.evaluate(() => document.fonts.ready);
}

function shots(name: string): string {
  mkdirSync(shotsDir, { recursive: true });
  return path.join(shotsDir, name);
}

/** A 2x context for the detail crops that the approved PNGs draw at 2x. */
async function hiDpi(
  browser: Browser,
  run: (page: Page) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    timezoneId: 'America/New_York',
  });
  const page = await context.newPage();
  try {
    await run(page);
  } finally {
    await context.close();
  }
}

type Pixel = readonly [number, number, number, number];

interface PngImage {
  readonly width: number;
  readonly height: number;
  at(x: number, y: number): Pixel;
}

/**
 * Decode the 8-bit non-interlaced PNG of a Chromium screenshot. The focus-gap guard
 * reads real pixels: two declarations can each be correct while the ring still sits
 * against the focus border.
 */
function decodePng(buffer: Buffer): PngImage {
  if (buffer.readUInt32BE(0) !== 0x89504e47)
    throw new Error('The screenshot is not a PNG.');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const parts: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('An interlaced PNG is unsupported.');
    } else if (type === 'IDAT') {
      parts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (bitDepth !== 8 || channels === 0)
    throw new Error(`Unsupported PNG: depth ${bitDepth}, type ${colorType}.`);
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[source];
    source += 1;
    const row = raw.subarray(source, source + stride);
    source += stride;
    const target = pixels.subarray(y * stride, (y + 1) * stride);
    const above = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? target[x - channels] : 0;
      const up = above ? above[x] : 0;
      const corner = above && x >= channels ? above[x - channels] : 0;
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const prediction = left + up - corner;
        const toLeft = Math.abs(prediction - left);
        const toUp = Math.abs(prediction - up);
        const toCorner = Math.abs(prediction - corner);
        value +=
          toLeft <= toUp && toLeft <= toCorner
            ? left
            : toUp <= toCorner
              ? up
              : corner;
      } else if (filter !== 0) {
        throw new Error(`Unknown PNG filter ${filter}.`);
      }
      target[x] = value & 0xff;
    }
  }
  return {
    width,
    height,
    at(x, y) {
      const index = y * stride + x * channels;
      return [
        pixels[index],
        pixels[index + 1],
        pixels[index + 2],
        channels === 4 ? pixels[index + 3] : 255,
      ];
    },
  };
}

/** The focus border of the grid theme is the accent color. */
const FOCUS_BLUE: readonly [number, number, number] = [26, 115, 232];
const STALE_RING: Readonly<Record<Theme, readonly [number, number, number]>> = {
  light: [250, 188, 51],
  dark: [186, 159, 78],
};

function near(pixel: Pixel, color: readonly [number, number, number]): boolean {
  return (
    pixel[3] === 255 &&
    Math.abs(pixel[0] - color[0]) <= 12 &&
    Math.abs(pixel[1] - color[1]) <= 12 &&
    Math.abs(pixel[2] - color[2]) <= 12
  );
}

function edgePixels(
  image: PngImage,
  edge: 'left' | 'right' | 'top' | 'bottom',
  count = 12,
): Pixel[] {
  const x = Math.floor(image.width / 2);
  const y = Math.floor(image.height / 2);
  return Array.from({ length: count }, (_, index) => {
    if (edge === 'left') return image.at(index, y);
    if (edge === 'right') return image.at(image.width - 1 - index, y);
    if (edge === 'top') return image.at(x, index);
    return image.at(x, image.height - 1 - index);
  });
}

/**
 * STALE-01 and PNG 04: the focused cell shows the focus border, a 1 px gap of composed
 * row surface, then the 1 px ring. Computed declarations cannot tell blue next to
 * yellow from blue, surface, yellow, so this guard reads the rendered pixels at 2x.
 */
function expectFocusGap(
  image: Buffer,
  label: string,
  ring: readonly [number, number, number],
): Pixel[] {
  const png = decodePng(image);
  const gaps: Pixel[] = [];
  for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
    const band = edgePixels(png, edge);
    const shown = band
      .map(([r, g, b, a]) => `rgba(${r},${g},${b},${a})`)
      .join(' ');
    // The bottom edge of a row can carry the row border outside the focus border.
    const borderStart = band.findIndex((pixel) => near(pixel, FOCUS_BLUE));
    expect(
      borderStart,
      `${label} ${edge}: the focus border is present. ${shown}`,
    ).toBeGreaterThan(-1);
    expect(
      band.slice(0, borderStart).some((pixel) => near(pixel, ring)),
      `${label} ${edge}: the ring never sits outside the focus border. ${shown}`,
    ).toBe(false);
    const ringStart = band.findIndex(
      (pixel, index) => index > borderStart && near(pixel, ring),
    );
    expect(
      ringStart,
      `${label} ${edge}: the ring is inside the border. ${shown}`,
    ).toBeGreaterThan(-1);
    let borderEnd = borderStart;
    for (let index = borderStart; index < ringStart; index += 1)
      if (near(band[index], FOCUS_BLUE)) borderEnd = index;
    expect(
      ringStart - borderEnd - 1,
      `${label} ${edge}: one surface pixel separates the border from the ring. ${shown}`,
    ).toBeGreaterThanOrEqual(2);
    for (let index = borderEnd + 1; index < ringStart; index += 1) {
      expect(
        near(band[index], FOCUS_BLUE) || near(band[index], ring),
        `${label} ${edge}: the gap holds row surface. ${shown}`,
      ).toBe(false);
    }
    gaps.push(band[borderEnd + 1]);
  }
  return gaps;
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

test('marks the details cell of a stale Devices row in the light theme', async ({
  page,
}) => {
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  await expect(stale).toHaveClass(/cc-stale-cell/);
  await expect(stale.locator('.material-symbols-outlined')).toHaveText('sync');
  await expect(stale.getByRole('button')).toHaveAttribute(
    'aria-label',
    'Open details for FX4Q8MC7. Out of date. Updating now.',
  );
  await expect(stale.getByRole('button')).not.toHaveAttribute('title', /.+/);
  const ring = await stale.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(ring).toContain('rgb(250, 188, 51)');

  const current = deviceDetails(page, 'FX4Q7TB2');
  await expect(current).not.toHaveClass(/cc-stale-cell/);
  await expect(current.locator('.material-symbols-outlined')).toHaveText(
    'visibility',
  );
  const currentShadow = await current.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(currentShadow).not.toContain('rgb(250, 188, 51)');

  // The hand-off screen: the light grid with one hovered stale row.
  await stale.hover();
  const tooltip = page.locator('.mat-mdc-tooltip');
  await expect(tooltip).toBeVisible();
  // The tooltip fades in over 150 ms; the screenshot waits for the end state.
  await page.waitForTimeout(200);
  const surface = tooltip.locator('.mat-mdc-tooltip-surface');
  await expect(surface).toHaveCSS('background-color', 'rgb(32, 33, 36)');
  await expect(surface).toHaveCSS('color', 'rgb(255, 255, 255)');
  // README tooltip table: caption 12/16, 4 px radius, 4 x 8 px padding.
  await expect(surface).toHaveCSS('font-size', '12px');
  await expect(surface).toHaveCSS('line-height', '16px');
  await expect(surface).toHaveCSS('border-radius', '4px');
  await expect(surface).toHaveCSS('padding', '4px 8px');
  await page.screenshot({ path: shots('devices-light-hovered-stale.png') });
  // The marker and its open tooltip keep the page free of accessibility violations.
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Device contact of a stale row reads as an ordinary value (UI-06, UI-08).
  await page.mouse.move(0, 0);
  const contact = deviceCell(page, 'FX4Q8MC7', 'lastContact');
  await expect(contact).toHaveCSS('color', 'rgb(32, 33, 36)');
  await expect(contact).not.toHaveClass(/device-stale/);
  await contact.hover();
  await page.waitForTimeout(1000);
  await expect(page.locator('.mat-mdc-tooltip')).toHaveCount(0);
});

test('marks the details cell of a stale Devices row in the dark theme', async ({
  page,
}) => {
  await openDevices(page, 'dark');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  await expect(stale).toHaveClass(/cc-stale-cell/);
  const ring = await stale.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(ring).toContain('rgb(186, 159, 78)');
  await stale.hover();
  const tooltip = page.locator('.mat-mdc-tooltip');
  await expect(tooltip).toBeVisible();
  // The tooltip fades in over 150 ms; the screenshot waits for the end state.
  await page.waitForTimeout(200);
  await expect(tooltip.locator('.mat-mdc-tooltip-surface')).toHaveCSS(
    'background-color',
    'rgb(232, 234, 237)',
  );
  await page.screenshot({ path: shots('devices-dark-hovered-stale.png') });
  const contact = deviceCell(page, 'FX4Q8MC7', 'lastContact');
  await expect(contact).toHaveCSS('color', 'rgb(232, 234, 237)');
});

test('shows the stale tooltip on hover and on keyboard focus', async ({
  page,
}) => {
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  const box = await stale.boundingBox();
  if (!box) throw new Error('The stale details cell has no box.');
  // 3 px inside the cell corner, outside the 24 x 24 px button.
  await page.mouse.move(box.x + 3, box.y + 3);
  const tooltip = page.locator('.mat-mdc-tooltip');
  await page.waitForTimeout(150);
  await expect(tooltip).not.toBeVisible();
  await expect(tooltip).toBeVisible({ timeout: 2000 });
  await expect(tooltip).toHaveText('Out of date. Updating now.');
  const tooltipBox = await tooltip.boundingBox();
  if (!tooltipBox) throw new Error('The tooltip has no box.');
  expect(tooltipBox.y - (box.y + box.height)).toBeGreaterThanOrEqual(4);
  expect(tooltipBox.y - (box.y + box.height)).toBeLessThanOrEqual(8);

  // The pointer leaves and an arrow key focuses the same cell.
  await page.mouse.move(0, 0);
  await expect(tooltip).not.toBeVisible();
  await page
    .getByRole('row', { name: /FX4Q8MC7/ })
    .locator('.ag-cell[col-id="serialNumber"]')
    .click();
  await page.keyboard.press('ArrowLeft');
  await expect(tooltip).toBeVisible({ timeout: 2000 });
  await expect(tooltip).toHaveText('Out of date. Updating now.');
  await page.screenshot({ path: shots('devices-tooltip-keyboard-focus.png') });
  await page.keyboard.press('ArrowRight');
  await expect(tooltip).not.toBeVisible();
});

test('crops the hover tooltip at 2x', async ({ browser }) => {
  await hiDpi(browser, async (page) => {
    await openDevices(page, 'light');
    const stale = deviceDetails(page, 'FX4Q8MC7');
    const box = await stale.boundingBox();
    if (!box) throw new Error('The stale details cell has no box.');
    await page.mouse.move(box.x + 3, box.y + 3);
    const tooltip = page.locator('.mat-mdc-tooltip');
    await expect(tooltip).toBeVisible({ timeout: 2000 });
    // The tooltip fades in over 150 ms; the crop shows the end state.
    await page.waitForTimeout(200);
    const tooltipBox = await tooltip.boundingBox();
    if (!tooltipBox) throw new Error('The tooltip has no box.');
    const left = Math.min(box.x, tooltipBox.x) - 8;
    const top = box.y - 8;
    const right =
      Math.max(box.x + box.width, tooltipBox.x + tooltipBox.width) + 8;
    const bottom = tooltipBox.y + tooltipBox.height + 8;
    await page.screenshot({
      path: shots('devices-tooltip-crop-2x.png'),
      clip: {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
      },
    });
  });
});

test('shows the focus border, the gap, and the ring on a selected stale row', async ({
  page,
}) => {
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX6T0WQ1');
  await page
    .getByRole('row', { name: /FX6T0WQ1/ })
    .locator('input[type="checkbox"]')
    .check();
  const box = await stale.boundingBox();
  if (!box) throw new Error('The stale details cell has no box.');
  await page.mouse.click(box.x + 3, box.y + 3);
  await expect(stale).toHaveClass(/cc-stale-cell/);
  await expect(stale).toHaveClass(/ag-cell-focus/);
  const focus = await stale.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outline: style.outlineColor,
      offset: style.outlineOffset,
      shadow: style.boxShadow,
      focus: element.classList.contains('ag-cell-focus'),
    };
  });
  expect(focus.focus).toBe(true);
  expect(focus.outline).toBe('rgb(250, 188, 51)');
  expect(focus.offset).toBe('-3px');
  expect(focus.shadow).toBe('none');
  await expect(stale.locator('.material-symbols-outlined')).toHaveText('sync');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: shots('devices-selected-focused-light.png') });
});

test('crops the selected and focused stale row at 2x in both themes', async ({
  browser,
}) => {
  for (const theme of ['light', 'dark'] as const) {
    await hiDpi(browser, async (page) => {
      await openDevices(page, theme);
      const stale = deviceDetails(page, 'FX6T0WQ1');
      await page
        .getByRole('row', { name: /FX6T0WQ1/ })
        .locator('input[type="checkbox"]')
        .check();
      const box = await stale.boundingBox();
      if (!box) throw new Error('The stale details cell has no box.');
      await page.mouse.click(box.x + 3, box.y + 3);
      await page.mouse.move(0, 0);
      const row = page.getByRole('row', { name: /FX6T0WQ1/ });
      const rowBox = await row.boundingBox();
      if (!rowBox) throw new Error('The stale row has no box.');
      await page.screenshot({
        path: shots(`devices-selected-focused-${theme}-2x.png`),
        clip: {
          x: rowBox.x,
          y: rowBox.y - 42,
          width: 620,
          height: 126,
        },
      });
    });
  }
});

test('stops the shimmer band under reduced motion and keeps the ring', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  const before = await stale.evaluate(
    (element) => getComputedStyle(element, '::before').animationName,
  );
  expect(before).toBe('none');
  const ring = await stale.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(ring).toContain('rgb(250, 188, 51)');
  await expect(stale.locator('.material-symbols-outlined')).toHaveText('sync');
  await page.screenshot({ path: shots('devices-reduced-motion-light.png') });
});

test('runs one shimmer timeline on every stale cell', async ({ page }) => {
  await openDevices(page, 'light');
  const first = deviceDetails(page, 'FX4Q8MC7');
  const second = deviceDetails(page, 'FX7V9HJ3');
  const motion = await first.evaluate((element) => {
    const style = getComputedStyle(element, '::before');
    return {
      name: style.animationName,
      duration: style.animationDuration,
      delay: style.animationDelay,
    };
  });
  expect(motion.name).toBe('cc-stale-shimmer');
  expect(motion.duration).toBe('3.2s');
  // The second marker renders at least 500 ms after the first.
  await page.waitForTimeout(600);
  const streams = liveStreams(page);
  staleById.set('device-FX8B5GU0', true);
  await streams.send('/api/events', 'entity-batch', {
    type: 'entity-batch',
    entityType: 'device',
    ids: ['device-FX8B5GU0'],
    removedIds: [],
  });
  const later = deviceDetails(page, 'FX8B5GU0');
  await expect(later).toHaveClass(/cc-stale-cell/, { timeout: 5000 });
  // The marker aligns its band on the next frame. Both animations then share one start.
  await expect
    .poll(
      async () => {
        const starts = await Promise.all(
          [first, later].map((cell) =>
            cell.evaluate((element) => {
              const animation = element
                .getAnimations({ subtree: true })
                .find(
                  (candidate) =>
                    (candidate as CSSAnimation).animationName ===
                    'cc-stale-shimmer',
                );
              return animation?.startTime ?? null;
            }),
          ),
        );
        return starts[0] !== null && starts[0] === starts[1];
      },
      { timeout: 5000 },
    )
    .toBe(true);
  // Both values are read in the same task, so one frame apart cannot skew them.
  const sample = async (): Promise<[string, string]> => {
    const handles = await Promise.all([
      first.elementHandle(),
      later.elementHandle(),
    ]);
    if (!handles[0] || !handles[1])
      throw new Error('A stale cell left the DOM.');
    return page.evaluate((elements) => {
      const [firstCell, laterCell] = elements as HTMLElement[];
      return [
        getComputedStyle(firstCell, '::before').backgroundPosition,
        getComputedStyle(laterCell, '::before').backgroundPosition,
      ] as [string, string];
    }, handles);
  };
  const bands: [string, string][] = [];
  for (let index = 0; index < 8; index += 1) {
    bands.push(await sample());
    await page.waitForTimeout(400);
  }
  for (const [firstBand, laterBand] of bands) expect(laterBand).toBe(firstBand);
});

test('restores the eye and drops the marker when the refetch clears the stale flag', async ({
  page,
}) => {
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  await expect(stale).toHaveClass(/cc-stale-cell/);
  const readsBefore = queryReads;
  const streams = liveStreams(page);
  staleById.set('device-FX4Q8MC7', false);
  const byIds = page.waitForRequest(
    (request) =>
      request.url().includes('/api/devices/by-ids') &&
      request.method() === 'POST',
  );
  await streams.send('/api/events', 'entity-batch', {
    type: 'entity-batch',
    entityType: 'device',
    ids: ['device-FX4Q8MC7'],
    removedIds: [],
  });
  await byIds;
  await expect(stale).not.toHaveClass(/cc-stale-cell/, { timeout: 5000 });
  await expect(stale.locator('.material-symbols-outlined')).toHaveText(
    'visibility',
  );
  await expect(stale.getByRole('button')).toHaveAttribute(
    'aria-label',
    'Open details for FX4Q8MC7',
  );
  await expect(stale.getByRole('button')).toHaveAttribute(
    'title',
    'Open details for FX4Q8MC7',
  );
  expect(queryReads).toBe(readsBefore);
  await page.mouse.move(0, 0);
  const box = await stale.boundingBox();
  if (!box) throw new Error('The details cell has no box.');
  await page.mouse.move(box.x + 3, box.y + 3);
  await page.waitForTimeout(1000);
  await expect(page.locator('.mat-mdc-tooltip')).toHaveCount(0);
});

test('keeps the DRAFT-02 marker on a pending cell of a stale row', async ({
  page,
}) => {
  await openDevices(page, 'light');
  // A visible, editable data cell of the same stale row (GRID-05).
  const asset = deviceCell(page, 'FX7V9HJ3', 'assetTag');
  await asset.dblclick();
  const input = asset.locator('input');
  await expect(input).toBeVisible();
  await input.fill('C0A1-0007');
  await input.press('Enter');
  await expect(asset.locator('input')).toHaveCount(0);
  await expect(asset).toHaveClass(/device-draft-pending/);
  await expect(asset).not.toHaveClass(/cc-stale-cell/);
  const details = deviceDetails(page, 'FX7V9HJ3');
  await expect(details).toHaveClass(/cc-stale-cell/);
});

test('opens the device details from the keyboard on a stale row', async ({
  page,
}) => {
  await openDevices(page, 'light');
  const stale = deviceDetails(page, 'FX4Q8MC7');
  const box = await stale.boundingBox();
  if (!box) throw new Error('The stale details cell has no box.');
  await page.mouse.click(box.x + 3, box.y + 3);
  await expect(stale).toHaveClass(/ag-cell-focus/);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/devices\/device-FX4Q8MC7$/);
});

test('marks the Users details cell in both themes', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await openUsers(page, theme);
    const stale = userDetails(page, 'Aaron Whitfield');
    await expect(stale).toHaveClass(/cc-stale-cell/);
    const paths = await stale
      .locator('svg path')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('d')));
    expect(paths).toContain('M4.5 12a7.5 7.5 0 0 1 12.8-5.3L19.5 9');
    await expect(stale.getByRole('button')).toHaveAttribute(
      'aria-label',
      'Open details for Aaron Whitfield. Out of date. Updating now.',
    );
    const ring = await stale.evaluate(
      (element) => getComputedStyle(element).boxShadow,
    );
    expect(ring).toContain(
      theme === 'light' ? 'rgb(250, 188, 51)' : 'rgb(186, 159, 78)',
    );
    const current = userDetails(page, 'Aaliyah Brooks');
    await expect(current).not.toHaveClass(/cc-stale-cell/);
    await expect(current.locator('svg circle')).not.toHaveCount(0);
    const name = page
      .getByRole('row', { name: /Aaliyah Brooks/ })
      .locator('.ag-cell[col-id="fullName"]');
    await expect(name).toHaveCSS(
      'color',
      theme === 'light' ? 'rgb(32, 33, 36)' : 'rgb(232, 234, 237)',
    );
    await page.screenshot({
      path: shots(`users-${theme}-stale-row.png`),
    });
  }
});

test('draws the focus border, a 1 px surface gap, and the ring in both themes and row states', async ({
  browser,
}) => {
  for (const theme of ['light', 'dark'] as const) {
    await hiDpi(browser, async (page) => {
      // The band does not change the geometry; a still frame keeps the pixels stable.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await openDevices(page, theme);
      const stale = deviceDetails(page, 'FX6T0WQ1');
      await page
        .getByRole('row', { name: /FX6T0WQ1/ })
        .locator('input[type="checkbox"]')
        .check();
      const box = await stale.boundingBox();
      if (!box) throw new Error('The stale details cell has no box.');
      await page.mouse.click(box.x + 3, box.y + 3);
      await expect(stale).toHaveClass(/ag-cell-focus/);
      await page.mouse.move(0, 0);
      const selected = expectFocusGap(
        await stale.screenshot(),
        `${theme} selected`,
        STALE_RING[theme],
      );
      // The pointer over the cell composes the hover surface behind the same gap.
      const hoverBox = await stale.boundingBox();
      if (!hoverBox) throw new Error('The stale details cell has no box.');
      await page.mouse.move(hoverBox.x + 3, hoverBox.y + 3);
      const hovered = expectFocusGap(
        await stale.screenshot(),
        `${theme} hovered`,
        STALE_RING[theme],
      );
      // A painted gap would keep one color. The approved PNGs show the row surface.
      expect(hovered[0]).not.toEqual(selected[0]);
    });
  }
});

test('keeps the approved centered details button in both grids', async ({
  page,
}) => {
  await openDevices(page, 'light');
  for (const serial of ['FX4Q7TB2', 'FX4Q8MC7']) {
    const details = deviceDetails(page, serial);
    const cell = await details.boundingBox();
    const button = await details.getByRole('button').boundingBox();
    if (!cell || !button)
      throw new Error(
        `The Devices details cell or button of ${serial} has no box.`,
      );
    // G11 and R2: the approved screens center a 24 x 24 px button in the cell.
    expect(button.width).toBe(24);
    expect(button.height).toBe(24);
    expect(
      Math.abs(button.x + button.width / 2 - (cell.x + cell.width / 2)),
    ).toBeLessThanOrEqual(0.51);
    expect(
      Math.abs(button.y + button.height / 2 - (cell.y + cell.height / 2)),
    ).toBeLessThanOrEqual(0.51);
  }
  await openUsers(page, 'light');
  for (const name of ['Aaliyah Brooks', 'Aaron Whitfield']) {
    const details = userDetails(page, name);
    const cell = await details.boundingBox();
    const button = await details.getByRole('button').boundingBox();
    if (!cell || !button)
      throw new Error(
        `The Users details cell or button of ${name} has no box.`,
      );
    expect(button.width).toBe(24);
    expect(button.height).toBe(24);
    expect(
      Math.abs(button.x + button.width / 2 - (cell.x + cell.width / 2)),
    ).toBeLessThanOrEqual(0.51);
    expect(
      Math.abs(button.y + button.height / 2 - (cell.y + cell.height / 2)),
    ).toBeLessThanOrEqual(0.51);
  }
});

test('crops the two stale glyphs at 2x', async ({ browser }) => {
  await hiDpi(browser, async (page) => {
    await openDevices(page, 'light');
    const device = await deviceDetails(page, 'FX4Q8MC7').boundingBox();
    if (!device) throw new Error('The stale Devices cell has no box.');
    await page.screenshot({
      path: shots('glyph-devices-2x.png'),
      clip: {
        x: device.x - 4,
        y: device.y - 4,
        width: device.width + 8,
        height: device.height + 8,
      },
    });
    await openUsers(page, 'light');
    const user = await userDetails(page, 'Aaron Whitfield').boundingBox();
    if (!user) throw new Error('The stale Users cell has no box.');
    await page.screenshot({
      path: shots('glyph-users-2x.png'),
      clip: {
        x: user.x - 4,
        y: user.y - 4,
        width: user.width + 8,
        height: user.height + 8,
      },
    });
  });
});
