import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { devicePageSchema } from '@campus/application-contracts';
import AxeBuilder from '@axe-core/playwright';
import { installLiveStreams } from './live-streams';

/**
 * State 17: the export dialog of a scoped person after the export started, with the omitted
 * count line (S1-Q4 A, V2-1 A, choice 26).
 *
 * The routes answer the scenario of the v2 notes `:121-158`: Lee Tran holds Building Technician
 * at Smith Elementary, and the grid holds the move of two selected devices. The receipt answers
 * the omitted count, so the line needs no read.
 */

const customerId = 'C0123456';
/** 8:21 AM Eastern, the device sync of the scenario. */
const observedAt = '2026-11-30T13:21:00.000Z';
/** Monday, November 30, 2026, 9:25 AM Eastern. */
const frozenNow = '2026-11-30T14:25:00.000Z';
const jobId = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const displayId = 'EXP-012';
/** The kept devices of the receipt, and the omitted ones of the scenario. */
const keptRows = 120;
const omitted = 2;

/** The shot folder of Scope item 11. A run passes SCOPED_EXPORT_SHOTS to keep the shots elsewhere. */
const shotsDir =
  process.env['SCOPED_EXPORT_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'scoped-export-shots');

type Grant = {
  action: string;
  scope: { kind: 'district'; customerId: string } | { kind: 'platform' };
};

/** Building Technician: the permissions of `seed-access.mjs`, without a grant (state 17). */
const scopedActions = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'devices:export',
  'users:read',
] as const;

/** The scoped person holds coverage of every permission of the role and no grant. */
const scopedCoverage = [
  ...scopedActions.map((action) => ({ action, coverage: 'scoped' as const })),
];

/** The built administrator of B3: platform grants and whole-domain coverage. */
const fullGrants: Grant[] = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'devices:write', scope: { kind: 'platform' } },
  { action: 'devices:bulk-actions', scope: { kind: 'platform' } },
  { action: 'devices:commands', scope: { kind: 'platform' } },
  { action: 'devices:status', scope: { kind: 'platform' } },
  { action: 'devices:export', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
];

const fullCoverage = fullGrants.map((grant) => ({
  action: grant.action,
  coverage: 'all' as const,
}));

/** The units that the scoped read answers: Smith Elementary and its two units. */
const smithUnits = [
  { path: '/Schools/Smith/Staff', devices: 35 },
  { path: '/Schools/Smith/Students', devices: 420 },
];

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

/** The eight rows of the approved state 17 frame, in serial order (v2 notes `:148-158`). */
const frameRows = [
  {
    serial: '02F7KQ1',
    model: 'Dell Chromebook 3110',
    asset: 'SM-1042',
    battery: 'normal',
  },
  {
    serial: '02R9WD4',
    model: 'Dell Chromebook 3110',
    asset: 'SM-1047',
    battery: 'normal',
  },
  {
    serial: '03C1NV8',
    model: 'Dell Chromebook 3100',
    asset: 'SM-0981',
    battery: 'replace-soon',
  },
  {
    serial: '03M5LB2',
    model: 'Dell Chromebook 3100',
    asset: 'SM-0990',
    battery: 'no-report',
  },
  {
    serial: '04B2XJ7',
    model: 'Dell Chromebook 3110',
    asset: 'SM-1051',
    battery: 'normal',
  },
  {
    serial: '04K8DS3',
    model: 'Dell Chromebook 11 (3180)',
    asset: 'SM-0712',
    battery: 'replace-now',
  },
  {
    serial: '05A6GH9',
    model: 'Dell Chromebook 3110',
    asset: 'SM-1060',
    battery: 'normal',
  },
  {
    serial: '05D3PW6',
    model: 'Dell Chromebook 3100',
    asset: 'SM-0995',
    battery: 'replace-soon',
  },
] as const;

/**
 * The rest of page 1. The scenario selects the 100 rows of the page and 22 more (v2 notes
 * `:151`), so the built footer reads the approved count of the page. These rows sit below the
 * eight rows of the frame and the viewport.
 */
const pageFill = Array.from({ length: 100 - frameRows.length }, (_, index) => ({
  serial: `06A${String(index + 1).padStart(4, '0')}`,
  model: index % 3 === 0 ? 'Dell Chromebook 3100' : 'Dell Chromebook 3110',
  asset: `SM-${1100 + index}`,
  battery: index % 4 === 0 ? 'replace-soon' : 'normal',
}));

const pageRows = [...frameRows, ...pageFill];

/** The battery answer of a frame row: its class, or no report. */
function frameBattery(label: string) {
  if (label === 'no-report') return { status: 'no-report' };
  return {
    status: 'reported',
    health: label,
    capacityPercent: 91,
    reportedAt: '2026-11-30T13:00:00.000Z',
  };
}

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
  battery: frameBattery(row.battery),
  lastEntitySync: observedAt,
  stale: false,
}));

/** The job detail of the running export: Write rows 0 of 120. */
const runningDetail = {
  jobId,
  displayId,
  revision: 3,
  action: 'export-devices',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: keptRows },
  requestedBy: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Lee Tran',
  },
  createdAt: '2026-11-30T14:24:00.000Z',
  startedAt: '2026-11-30T14:24:30.000Z',
  finishedAt: null,
  progress: {
    total: keptRows,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: keptRows,
  },
  phase: { name: 'write-rows', done: 0, total: keptRows },
  exportSummary: { purpose: 'edit' },
  exportFile: null,
  importSummary: null,
  cancelRequest: null,
  failure: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: '2026-11-30T14:24:31.000Z',
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
};

/** The same job after it finished, with its CSV file (the file step of choice 26). */
const finishedDetail = {
  ...runningDetail,
  revision: 9,
  status: 'completed',
  finishedAt: '2026-11-30T14:25:00.000Z',
  progress: {
    total: keptRows,
    succeeded: keptRows,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  phase: null,
  exportFile: {
    name: `devices-for-editing-${displayId}.csv`,
    format: 'csv',
    sizeBytes: 7987,
    rows: keptRows,
    columns: 10,
    expiresAt: '2026-12-30T14:25:00.000Z',
    sheetUrl: null,
    canDownload: true,
  },
};

interface World {
  /** The session shape: the scoped person of state 17, or the built administrator of B3. */
  scoped?: boolean;
  /** The theme preference of the person. */
  theme?: 'light' | 'dark';
  /** The count that the export receipt answers. Null answers a receipt without the key. */
  omittedCount?: number | null;
  /** The job detail that the job read answers: the running export, or its finished file. */
  detail?: 'running' | 'file';
}

/**
 * The routes of the scenario. Every read answers from the stored data, and the export answers
 * one receipt. No call reaches Google: the Drive access answer is a local object.
 */
async function world(page: Page, options: World) {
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
            grants: options.scoped === false ? fullGrants : [],
            assetCoverage:
              options.scoped === false ? fullCoverage : scopedCoverage,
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
    if (path === '/api/access/me')
      return route.fulfill({
        json: {
          assetCoverage:
            options.scoped === false ? fullCoverage : scopedCoverage,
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
      const body = request.postDataJSON() as {
        offset: number;
        limit: number;
        selection?: unknown;
      };
      // The frame rows answer the first page; a later page is empty.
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
        json: { orgUnits: options.scoped === false ? smithUnits : smithUnits },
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
    if (path === '/api/google/drive')
      return route.fulfill({
        json: {
          sheetExport: { available: true },
          driveImport: { available: true },
        },
      });
    if (path === '/api/devices/exports' && request.method() === 'POST') {
      return route.fulfill({
        status: 202,
        json: {
          jobId,
          displayId,
          status: 'accepted',
          rows: keptRows,
          ...(options.omittedCount === null
            ? {}
            : { omittedCount: options.omittedCount ?? omitted }),
        },
      });
    }
    if (path === `/api/jobs/${displayId}`)
      return route.fulfill({
        json: options.detail === 'file' ? finishedDetail : runningDetail,
      });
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

/** Writes one viewport shot into the folder of Scope item 11. */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: path.join(shotsDir, `${name}.png`),
    animations: 'disabled',
    caret: 'hide',
  });
}

/** The chip of the Students unit, as the approved frame draws it. */
const studentsFilter = encodeURIComponent(
  JSON.stringify([
    {
      field: 'orgUnitPath',
      operator: 'in',
      values: ['/Schools/Smith/Students'],
    },
  ]),
);

/** Open Devices with the Students chip and wait for its count line. */
async function openDevices(page: Page, scoped = true) {
  await page.goto(`/devices?filters=${studentsFilter}`);
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      scoped
        ? '420 matching devices · 455 in your access'
        : '420 matching devices · 455 in district',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: 'Organization unit · /Schools/Smith/Students',
      exact: true,
    }),
  ).toBeVisible();
}

/** Start the export through Bulk Actions and wait for its monitor step. */
async function startExport(page: Page) {
  await page.getByRole('button', { name: 'Bulk Actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Export' })).toBeEnabled();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Export devices' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Export 122 devices' }).click();
  const subtitle = dialog.locator('#export-dialog-sub');
  await expect(subtitle).toBeVisible();
  await expect(subtitle).toContainText(`Job ${displayId}`);
  return dialog;
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

test.describe('the export omitted line', () => {
  test('B1 renders state 17 with the omitted line under the phases', async ({
    page,
  }) => {
    // Preconditions: coverage scoped of the role permissions and no grant, the Students chip,
    // 420 matching and 455 total devices, and a receipt that answers an omitted count of 2.
    await world(page, { scoped: true, omittedCount: 2 });
    await openDevices(page);
    // The page holds 100 selected rows, so the built footer reads the approved count.
    await expect(
      page.getByText('Selected on current page: 100', { exact: true }),
    ).toBeVisible();

    const dialog = await startExport(page);
    const step = dialog.locator('.step');
    const phases = step.locator('section.group');
    const note = phases.locator('xpath=following-sibling::p[1]');
    await expect(note).toHaveAttribute('class', 'note');
    await expect(note).toHaveText(
      '2 selected devices are outside your access and are left out of the export.',
    );
    // One plain paragraph: no icon, box, or link.
    await expect(note.locator('*')).toHaveCount(0);
    await expect(step.getByText('Write rows')).toBeVisible();
    await expect(step.getByText('0 of 120')).toBeVisible();
    // The state draws no permission note box above the grid.
    await expect(page.locator('.action-note')).toHaveCount(0);
    await shot(page, '17-scoped-export-omitted');
  });

  test('Import is enabled for a scoped person with its three coverages and no grant', async ({
    page,
  }) => {
    await world(page, { scoped: true, omittedCount: 2 });
    await openDevices(page);
    await expect(page.locator('.action-note')).toHaveCount(0);
    await page.getByRole('button', { name: 'Bulk Actions' }).click();
    const item = page.getByRole('menuitem', { name: 'Import', exact: true });
    await expect(item).toBeEnabled();
    await expect(item).not.toHaveAttribute('aria-describedby', /.+/);
    await page.keyboard.press('Escape');
  });

  test('B2 renders no line for a receipt without the key and for a count of 0', async ({
    page,
  }) => {
    // Preconditions: the same scoped session, and a receipt that answers no count key.
    await world(page, { scoped: true, omittedCount: null });
    await openDevices(page);
    const dialog = await startExport(page);
    await expect(dialog.locator('.note')).toHaveCount(0);

    // The same flow with an explicit count of 0 renders no line either.
    await page.unroute('**/api/**');
    await world(page, { scoped: true, omittedCount: 0 });
    await openDevices(page);
    const zero = await startExport(page);
    await expect(zero.locator('.note')).toHaveCount(0);
  });

  test('B3 keeps the administrator unchanged', async ({ page }) => {
    // Preconditions: coverage all of the three actions and the built platform grants.
    await world(page, { scoped: false, omittedCount: 0 });
    await openDevices(page, false);
    await page.getByRole('button', { name: 'Bulk Actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Export' })).toBeEnabled();
    await expect(page.getByRole('menuitem', { name: 'Reports' })).toBeEnabled();
    await page.getByRole('menuitem', { name: 'Export' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Export 122 devices' }).click();
    const subtitle = dialog.locator('#export-dialog-sub');
    await expect(subtitle).toBeVisible();
    await expect(subtitle).toContainText(`Job ${displayId}`);
    await expect(dialog.locator('.note')).toHaveCount(0);
  });

  test('captures the file step line, the singular line, and the dark state', async ({
    page,
  }) => {
    // The file step: the same count of 2, and a job that finished with its CSV file.
    await world(page, { scoped: true, omittedCount: 2, detail: 'file' });
    await openDevices(page);
    const fileDialog = await startExport(page);
    await expect(fileDialog.locator('.file-card')).toBeVisible();
    const fileNote = fileDialog
      .locator('.file-card')
      .locator('xpath=following-sibling::p[1]');
    await expect(fileNote).toHaveAttribute('class', 'note');
    await expect(fileNote).toHaveText(
      '2 selected devices are outside your access and are left out of the export.',
    );
    await shot(page, '17-scoped-export-file');
    const fileAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(fileAxe.violations).toEqual([]);

    // The singular line: a receipt that answers one device.
    await page.unroute('**/api/**');
    await world(page, { scoped: true, omittedCount: 1 });
    await openDevices(page);
    const singular = await startExport(page);
    await expect(
      singular.getByText(
        '1 selected device is outside your access and is left out of the export.',
        { exact: true },
      ),
    ).toBeVisible();
    await shot(page, '17-scoped-export-singular');

    // The dark theme of the same state. No PNG draws it, so the shot proves the tokens hold.
    await page.unroute('**/api/**');
    await world(page, { scoped: true, theme: 'dark', omittedCount: 2 });
    await openDevices(page);
    const dark = await startExport(page);
    await expect(
      dark.getByText(
        '2 selected devices are outside your access and are left out of the export.',
        { exact: true },
      ),
    ).toBeVisible();
    await shot(page, '17-scoped-export-omitted-dark');
    const darkAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(darkAxe.violations).toEqual([]);
  });
});
