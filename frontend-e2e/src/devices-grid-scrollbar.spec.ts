import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { devicePageSchema } from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

/**
 * The Devices grid at 1440x900 with more rows than the viewport shows.
 *
 * A browser with overlay scrollbars puts AG Grid into its invisible-scrollbar mode. The
 * horizontal bar then sits at the bottom of the body viewport as an absolute 16 px band
 * and covers the bottom of the last visible row. The grid styles move that band 16 px
 * down into the status bar's top padding, so the last row keeps its checkbox whole
 * (UI-03, UI-09, GRID-01).
 *
 * The world repeats the state 17 scenario of `scoped-export.spec.ts`: the scoped person,
 * the Students chip, 420 matching devices, and the first 100 rows.
 */

const customerId = 'C0123456';
const observedAt = '2026-11-30T13:21:00.000Z';
/** Monday, November 30, 2026, 9:25 AM Eastern. */
const frozenNow = '2026-11-30T14:25:00.000Z';

/** The hand-off screenshots land here. The default keeps the files under the ignored dist folder. */
const shotsDir =
  process.env['GRID_CHROME_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'devices-grid-scrollbar-shots');

const scopedActions = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'devices:export',
  'users:read',
] as const;

const scopedCoverage = scopedActions.map((action) => ({
  action,
  coverage: 'scoped' as const,
}));

const pageRows = Array.from({ length: 100 }, (_, index) => {
  const serial = `02A${String(index + 1).padStart(4, '0')}`;
  return {
    serial,
    model: index % 3 === 0 ? 'Dell Chromebook 3100' : 'Dell Chromebook 3110',
    asset: `SM-${1000 + index}`,
    battery: index % 4 === 0 ? 'replace-soon' : 'normal',
  };
});

const pageDevices = pageRows.map((row, index) => ({
  deviceId: `device-${row.serial}`,
  serialNumber: row.serial,
  model: row.model,
  assetTag: row.asset,
  orgUnitPath: '/Schools/Smith/Students',
  lastContact: new Date(
    Date.parse(frozenNow) - (index + 1) * 3_600_000,
  ).toISOString(),
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: row.battery,
    capacityPercent: 91,
    reportedAt: '2026-11-30T13:00:00.000Z',
  },
  lastEntitySync: observedAt,
  stale: false,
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

/** The Students chip of the state 17 page. */
const studentsFilter = encodeURIComponent(
  JSON.stringify([
    {
      field: 'orgUnitPath',
      operator: 'in',
      values: ['/Schools/Smith/Students'],
    },
  ]),
);

type Theme = 'light' | 'dark';

/** The routes of the state 17 Devices page. No call reaches Google. */
async function world(page: Page, theme: Theme) {
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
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
            grants: [],
            assetCoverage: scopedCoverage,
            preferences: { theme, navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (path === '/api/access/me')
      return route.fulfill({
        json: {
          assetCoverage: scopedCoverage,
          scopeRevision: 1,
          assignments: [
            {
              roleName: 'Building Technician',
              collectionName: 'Smith Elementary',
            },
          ],
        },
      });
    if (path === '/api/devices/sync')
      return route.fulfill({ json: { sync: deviceSync } });
    if (path === '/api/devices/query') {
      const body = request.postDataJSON() as { offset: number; limit: number };
      // The first page answers 100 rows. A later page is empty.
      const rows = body.offset === 0 ? pageDevices.slice(0, body.limit) : [];
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows,
            matching: 420,
            total: 455,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({
        json: {
          orgUnits: [
            { path: '/Schools/Smith/Staff', devices: 35 },
            { path: '/Schools/Smith/Students', devices: 420 },
          ],
        },
      });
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
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: 122,
            excluded: 0,
            selectedCount: 122,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/selection/resolve') {
      const body = request.postDataJSON() as { rowIds?: string[] };
      const selected: Record<string, boolean> = {};
      for (const id of body.rowIds ?? []) selected[id] = true;
      return route.fulfill({ json: { selected } });
    }
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { jobs: [], seenAt: null } });
    if (path === '/api/jobs/activity/seen')
      return route.fulfill({ json: { seenAt: new Date().toISOString() } });
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** Open Devices with the Students chip and wait for its count line and its rows. */
async function openDevices(page: Page, theme: Theme) {
  await page.goto(`/devices?filters=${studentsFilter}`);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('420 matching devices · 455 in your access', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: '02A0001', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset['theme']))
    .toBe(theme);
  // The grid starts in its overlay-scrollbar mode and holds horizontal overflow.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const bar = document.querySelector('.ag-body-horizontal-scroll');
        const barViewport = document.querySelector<HTMLElement>(
          '.ag-body-horizontal-scroll-viewport',
        );
        return (
          bar !== null &&
          barViewport !== null &&
          bar.classList.contains('ag-scrollbar-invisible') &&
          barViewport.scrollWidth > barViewport.clientWidth
        );
      }),
    )
    .toBe(true);
  await page.evaluate(() => document.fonts.ready);
}

interface Geometry {
  viewport: { top: number; bottom: number; height: number };
  status: { top: number; bottom: number; height: number };
  bar: {
    top: number;
    bottom: number;
    height: number;
    invisible: boolean;
    scrollWidth: number;
    clientWidth: number;
    hit: boolean;
  };
  row: {
    index: number;
    top: number;
    bottom: number;
    height: number;
    checkboxBottom: number;
    checkboxTop: number;
    checkboxHit: string | null;
  };
  rowHeightToken: number;
}

/** Read the last row that lies fully inside the body viewport and the bar that follows it. */
async function geometry(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const round = (value: number) => Math.round(value * 100) / 100;
    const viewport = document.querySelector<HTMLElement>('.ag-grid-viewport');
    const bar = document.querySelector<HTMLElement>(
      '.ag-body-horizontal-scroll',
    );
    const barViewport = document.querySelector<HTMLElement>(
      '.ag-body-horizontal-scroll-viewport',
    );
    const status = document.querySelector<HTMLElement>('.lgr-status-bar');
    if (!viewport || !bar || !barViewport || !status)
      throw new Error('The Devices grid is not rendered.');
    const viewportRect = viewport.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    const statusRect = status.getBoundingClientRect();
    // One element per row holds the selection checkbox: the pinned left cells.
    let last: {
      index: number;
      top: number;
      bottom: number;
      height: number;
      checkbox: HTMLInputElement;
    } | null = null;
    for (const row of document.querySelectorAll<HTMLElement>(
      '.ag-row[row-index]',
    )) {
      const checkbox = row.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      );
      if (!checkbox) continue;
      const rect = row.getBoundingClientRect();
      // The row lies fully inside the body viewport.
      if (rect.top < viewportRect.top || rect.bottom > viewportRect.bottom)
        continue;
      const index = Number(row.getAttribute('row-index'));
      if (last === null || index > last.index)
        last = {
          index,
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          checkbox,
        };
    }
    if (!last) throw new Error('No row lies fully inside the body viewport.');
    const checkboxRect = last.checkbox.getBoundingClientRect();
    const hit = document.elementFromPoint(
      checkboxRect.left + checkboxRect.width / 2,
      checkboxRect.bottom - 1,
    );
    const barHit = document.elementFromPoint(
      barRect.left + barRect.width / 2,
      barRect.top + barRect.height / 2,
    );
    const rowHeight = getComputedStyle(document.documentElement)
      .getPropertyValue('--cc-row-height-grid')
      .trim();
    const token = Number.parseFloat(rowHeight);
    return {
      viewport: {
        top: round(viewportRect.top),
        bottom: round(viewportRect.bottom),
        height: round(viewportRect.height),
      },
      status: {
        top: round(statusRect.top),
        bottom: round(statusRect.bottom),
        height: round(statusRect.height),
      },
      bar: {
        top: round(barRect.top),
        bottom: round(barRect.bottom),
        height: round(barRect.height),
        invisible: bar.classList.contains('ag-scrollbar-invisible'),
        scrollWidth: barViewport.scrollWidth,
        clientWidth: barViewport.clientWidth,
        hit: barHit?.closest('.ag-body-horizontal-scroll') === bar,
      },
      row: {
        index: last.index,
        top: round(last.top),
        bottom: round(last.bottom),
        height: round(last.height),
        checkboxTop: round(checkboxRect.top),
        checkboxBottom: round(checkboxRect.bottom),
        checkboxHit:
          hit === last.checkbox || last.checkbox.contains(hit)
            ? 'checkbox'
            : (hit?.className.toString() ?? null),
      },
      rowHeightToken: token,
    };
  });
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

/**
 * The status bar and row geometry at 165e9aba in this world. The layout token
 * `--cc-row-height-grid` is 32 px, but no bridge maps it to the AG Grid row height at that
 * commit, so the rendered row keeps the grid theme's 42 px. The fix must not move either.
 * The status bar sits 10 px higher than at 165e9aba, because the access caption above the
 * grid later moved up by 10 px (S2-V1 F1).
 */
const BASE_STATUS_TOP = 728.08;
const BASE_STATUS_HEIGHT = 108;
const BASE_ROW_HEIGHT = 42;

for (const theme of ['light', 'dark'] as const) {
  test(`keeps the last Devices row clear of the horizontal scrollbar in the ${theme} theme`, async ({
    page,
  }) => {
    await world(page, theme);
    await openDevices(page, theme);
    const measured = await geometry(page);
    // The hand-off reads these numbers.
    console.log(`G1 ${theme} geometry: ${JSON.stringify(measured)}`);

    // G2: the run proves nothing without horizontal overflow and a hit-testable bar.
    expect(measured.bar.invisible).toBe(true);
    expect(measured.bar.scrollWidth).toBeGreaterThan(measured.bar.clientWidth);
    expect(measured.bar.hit).toBe(true);

    // G1: the checkbox of the last full row ends at or above the bar, and it is the hit.
    expect(measured.row.checkboxBottom).toBeLessThanOrEqual(measured.bar.top);
    expect(measured.row.checkboxHit).toBe('checkbox');

    // G3: the fix keeps the layout token, the row height, and the status bar in place.
    expect(measured.rowHeightToken).toBe(32);
    expect(measured.row.height).toBe(BASE_ROW_HEIGHT);
    expect(measured.status.top).toBeCloseTo(BASE_STATUS_TOP, 0);
    expect(measured.status.height).toBeCloseTo(BASE_STATUS_HEIGHT, 0);
  });
}

/** The evidence pair of the hand-off: the last row in both themes. */
for (const theme of ['light', 'dark'] as const) {
  test(`captures the last Devices row in the ${theme} theme`, async ({
    page,
  }) => {
    mkdirSync(shotsDir, { recursive: true });
    await world(page, theme);
    await openDevices(page, theme);
    const measured = await geometry(page);
    expect(measured.row.index).toBeGreaterThan(0);
    await page.screenshot({
      path: path.join(shotsDir, `devices-last-row-${theme}.png`),
      animations: 'disabled',
      caret: 'hide',
    });
  });
}
