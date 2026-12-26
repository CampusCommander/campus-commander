import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  DEVICE_EDIT_TEMPLATE_HEADERS,
  devicePageSchema,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';
import { textContrast } from './ui-contrast';
import { iconGap } from './ui-geometry';

/**
 * States 09 to 15 and 18 to 24 of the Import steps
 * (`docs/ui/designs/2026-10-28-device-export-import-*.png`) against a mocked API.
 */
const customerId = 'C0123456';
const observedAt = '2026-10-19T12:00:00.000Z';
const impJobId = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const expJobId = '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a11';
const planId = '9a1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District operator',
};
const grants = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'devices:write', scope: { kind: 'platform' } },
  { action: 'devices:bulk-actions', scope: { kind: 'platform' } },
  { action: 'devices:export', scope: { kind: 'platform' } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
];
/** The S2-F2 scoped person: the three coverages of Import and no grant. */
const scopedCoverage = [
  { action: 'devices:read', coverage: 'scoped' as const },
  { action: 'devices:write', coverage: 'scoped' as const },
  { action: 'devices:bulk-actions', coverage: 'scoped' as const },
];
const rows = Array.from({ length: 6 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/School A',
  lastContact: '2026-10-19T11:58:00Z',
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: '2026-10-19T11:00:00Z',
  },
  lastEntitySync: observedAt,
  stale: false,
}));

/** The header of the edit template, so the header check passes (state 09). */
const templateHeader = `${DEVICE_EDIT_TEMPLATE_HEADERS.join(',')}\r\n`;
const templateRow = `${DEVICE_EDIT_TEMPLATE_HEADERS.map((_, index) =>
  index === 0 ? 'C0A1-0001' : index === 1 ? 'C0A1-0001' : '',
).join(',')}\r\n`;
const goodCsv = `${templateHeader}${templateRow}`;
/** A file whose header lacks a column, so the check refuses it (state 10). */
const shortCsv = 'Device ID,Serial number\r\n';

const future = (days = 7) =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
const past = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();

const counts = {
  rows: 48,
  unchanged: 30,
  noChangeNeeded: 4,
  proposed: 12,
  rejected: 2,
};
const changes = {
  fieldChanges: 7,
  fieldChangeDevices: 6,
  disable: 1,
  reenable: 0,
  deprovision: [],
};
const refresh = { staleDevicesRead: 5, oldestObservedAt: past() };
const openPlan = {
  planId,
  revision: 1,
  state: 'open' as const,
  expiresAt: future(),
  changedBy: null,
  changedAt: null,
};

const proposedLines = [
  {
    row: 2,
    deviceId: 'C0A1-0001',
    serialNumber: 'C0A1-0001',
    change: {
      type: 'field' as const,
      field: 'orgUnitPath' as const,
      operation: 'move' as const,
      currentValue:
        '/Students/Lowell Academy/Grade 9/Advisory A/Homeroom 12/Section 3',
      newValue:
        '/Students/Lowell Academy/Grade 10/Advisory B/Homeroom 4/Section 7',
    },
    column: null,
    submittedValue: null,
    reason: null,
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
  {
    row: 3,
    deviceId: 'C0A1-0002',
    serialNumber: 'C0A1-0002',
    change: {
      type: 'field' as const,
      field: 'annotatedAssetId' as const,
      operation: 'replace' as const,
      currentValue: 'HS-0402',
      newValue: 'HS-0512',
    },
    column: null,
    submittedValue: null,
    reason: null,
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
  {
    row: 4,
    deviceId: 'C0A1-0003',
    serialNumber: 'C0A1-0003',
    change: {
      type: 'status' as const,
      action: 'disable' as const,
      reason: null,
      currentValue: 'ACTIVE',
      newValue: 'DISABLED',
    },
    column: null,
    submittedValue: null,
    reason: null,
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
];

const rejectedLines = [
  {
    row: 5,
    deviceId: 'C0A1-0004',
    serialNumber: 'C0A1-0004',
    change: null,
    column: 'Status',
    submittedValue: 'Gone',
    reason: 'The status "Gone" is not a Google status.',
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
  {
    row: 6,
    deviceId: null,
    serialNumber: null,
    change: null,
    column: 'Device ID',
    submittedValue: 'C0A9-9999',
    reason: 'The device is not in the inventory of this customer.',
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
];

const warningLines = [
  {
    row: null,
    deviceId: null,
    serialNumber: null,
    change: null,
    column: null,
    submittedValue: null,
    reason: 'The column "Grade" is unknown. It stays out of every write.',
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  },
];

type ImportCase =
  | 'running'
  | 'completed'
  | 'full-page'
  | 'sync-all-rows'
  | 'sync-all-rows-no-update'
  | 'expired'
  | 'cancelled-plan'
  | 'no-update'
  | 'rejected-only'
  | 'failed'
  | 'late-failure'
  | 'cancelled'
  | 'expiring';

/** One page of ten proposed changes, so the bounded page fills (R6, UI-03). */
const tenLines = Array.from({ length: 10 }, (_, index) => ({
  ...proposedLines[index % proposedLines.length],
  row: index + 2,
  deviceId: `C0A1-00${String(index + 1).padStart(2, '0')}`,
  serialNumber: `C0A1-00${String(index + 1).padStart(2, '0')}`,
}));

const noUpdateCase = (name: ImportCase) =>
  name === 'no-update' || name === 'sync-all-rows-no-update';

const importJob = (name: ImportCase) => ({
  jobId: impJobId,
  displayId: 'IMP-001',
  revision: 4,
  action: 'validate-device-import',
  status:
    name === 'running'
      ? 'running'
      : name === 'failed' || name === 'late-failure'
        ? 'failed'
        : name === 'cancelled'
          ? 'cancelled'
          : 'completed',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: person,
  createdAt: new Date(Date.now() - 120_000).toISOString(),
  startedAt: new Date(Date.now() - 110_000).toISOString(),
  finishedAt:
    name === 'running' ? null : new Date(Date.now() - 60_000).toISOString(),
  progress: {
    total: 48,
    succeeded: name === 'running' ? 0 : 48,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: name === 'cancelled' ? 48 : 0,
    pending: name === 'running' ? 48 : 0,
  },
  phase:
    name === 'running'
      ? { name: 'refresh', done: 5, total: 48 }
      : name === 'failed'
        ? { name: 'header-check', done: 0, total: null }
        : name === 'late-failure'
          ? { name: 'compare', done: 1000, total: 2000 }
          : name === 'cancelled'
            ? { name: 'refresh', done: 4, total: 12 }
            : { name: 'report', done: 48, total: 48 },
  exportSummary: null,
  exportFile: null,
  importSummary: {
    mode:
      name === 'sync-all-rows' || name === 'sync-all-rows-no-update'
        ? 'sync-all-rows'
        : 'sync-changes',
    planState:
      name === 'completed' ||
      name === 'full-page' ||
      name === 'sync-all-rows' ||
      name === 'expiring'
        ? 'open'
        : name === 'expired'
          ? 'expired'
          : name === 'cancelled-plan'
            ? 'cancelled'
            : null,
    proposed: name === 'rejected-only' || noUpdateCase(name) ? 0 : 12,
    rejected: name === 'rejected-only' ? 48 : noUpdateCase(name) ? 0 : 2,
    refusal: null,
  },
  cancelRequest: name === 'cancelled' ? { by: person, at: past() } : null,
  failure:
    name === 'failed'
      ? 'storage-unavailable'
      : name === 'late-failure'
        ? 'storage-unavailable'
        : null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  importSource: {
    name: 'devices.csv',
    sourceType: 'csv',
    sizeBytes: 7_936,
    rowsRead:
      name === 'running'
        ? 5
        : name === 'failed'
          ? 0
          : name === 'late-failure'
            ? 3000
            : 30,
    candidateRows: name === 'failed' ? 0 : 30,
    tabTitle: null,
    refusalText:
      name === 'failed'
        ? 'The file is not UTF-8 text. Save it as UTF-8 CSV and import it again.'
        : null,
  },
  plan:
    name === 'expired'
      ? { ...openPlan, state: 'open', expiresAt: past() }
      : name === 'expiring'
        ? {
            ...openPlan,
            expiresAt: new Date(Date.now() + 3000).toISOString(),
          }
        : name === 'cancelled-plan'
          ? {
              ...openPlan,
              state: 'cancelled',
              changedBy: person,
              changedAt: past(),
            }
          : name === 'completed' ||
              name === 'full-page' ||
              name === 'sync-all-rows'
            ? openPlan
            : null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: new Date().toISOString(),
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
});

/** A finished export of the same tab, so another flow's Done can release it (R3). */
const exportJob = {
  jobId: expJobId,
  displayId: 'EXP-001',
  revision: 4,
  action: 'export-devices',
  status: 'completed',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: rows.length },
  requestedBy: person,
  createdAt: new Date(Date.now() - 120_000).toISOString(),
  startedAt: new Date(Date.now() - 110_000).toISOString(),
  finishedAt: past(),
  progress: {
    total: rows.length,
    succeeded: rows.length,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  phase: null,
  exportSummary: { purpose: 'edit' },
  exportFile: {
    name: 'devices-for-editing-EXP-001.csv',
    format: 'csv',
    sizeBytes: 7_987,
    rows: rows.length,
    columns: 10,
    expiresAt: future(),
    sheetUrl: null,
    canDownload: true,
  },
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
    at: new Date().toISOString(),
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
};

const reportAnswer = (name: ImportCase, view: string, page: number) => {
  const noUpdate = noUpdateCase(name);
  const rejectedOnly = name === 'rejected-only';
  const fullPage = name === 'full-page';
  const viewCounts = noUpdate
    ? { rows: 48, unchanged: 48, noChangeNeeded: 0, proposed: 0, rejected: 0 }
    : rejectedOnly
      ? { rows: 48, unchanged: 0, noChangeNeeded: 0, proposed: 0, rejected: 48 }
      : counts;
  const lines =
    view === 'proposed'
      ? noUpdate || rejectedOnly
        ? []
        : fullPage
          ? tenLines
          : proposedLines
      : view === 'rejected'
        ? rejectedLines
        : view === 'warnings'
          ? warningLines
          : [];
  const total =
    view === 'proposed'
      ? fullPage
        ? 12
        : viewCounts.proposed
      : view === 'rejected'
        ? viewCounts.rejected
        : view === 'warnings'
          ? 1
          : 0;
  return {
    jobId: impJobId,
    displayId: 'IMP-001',
    view,
    page,
    pageCount: Math.max(1, Math.ceil(total / 10)),
    counts: viewCounts,
    refresh,
    changes:
      noUpdate || rejectedOnly
        ? { ...changes, fieldChanges: 0, fieldChangeDevices: 0, disable: 0 }
        : changes,
    lines: lines.filter(() => total > 0),
    total,
    plan:
      name === 'expired'
        ? { ...openPlan, state: 'open', expiresAt: past() }
        : name === 'expiring'
          ? {
              ...openPlan,
              expiresAt: new Date(Date.now() + 3000).toISOString(),
            }
          : name === 'cancelled-plan'
            ? {
                ...openPlan,
                state: 'cancelled',
                changedBy: person,
                changedAt: past(),
              }
            : name === 'completed' ||
                name === 'full-page' ||
                name === 'sync-all-rows'
              ? openPlan
              : null,
  };
};

/** A theme and one import answer set on every route that the dialog reads. */
async function signIn(
  page: Page,
  name: ImportCase = 'completed',
  theme: 'light' | 'dark' = 'light',
  session: 'district' | 'scoped' = 'district',
) {
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const view = new URL(request.url()).searchParams.get('view') ?? 'proposed';
    const pageIndex = Number(
      new URL(request.url()).searchParams.get('page') ?? '0',
    );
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
            ...person,
            permissionVersion: 1,
            permissions: [],
            grants: session === 'scoped' ? [] : grants,
            assetCoverage:
              session === 'scoped'
                ? scopedCoverage
                : grants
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
            preferences: { theme, navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: rows.length,
            excluded: 0,
            selectedCount: rows.length,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (path === '/api/devices/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt,
            deviceCount: rows.length,
            failure: null,
            telemetryFailure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (path === '/api/devices/query')
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows,
            matching: rows.length,
            total: rows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({ json: { orgUnits: [] } });
    if (path === '/api/google/drive')
      // This spec exercises the import dialog. The export dialog of its R3 case keeps the
      // unavailable Sheet card of the default look (Drive slice state 04).
      return route.fulfill({
        json: {
          sheetExport: { available: false, cause: 'account' },
          driveImport: { available: false, cause: 'delegation' },
        },
      });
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
    if (path === '/api/devices/imports' && request.method() === 'POST')
      return route.fulfill({
        status: 202,
        json: {
          jobId: impJobId,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'devices.csv',
          sizeBytes: 7_936,
        },
      });
    if (path === '/api/jobs/IMP-001')
      return route.fulfill({ json: importJob(name) });
    if (path === '/api/devices/exports' && request.method() === 'POST')
      return route.fulfill({
        status: 202,
        json: {
          jobId: expJobId,
          displayId: 'EXP-001',
          status: 'accepted',
          rows: rows.length,
        },
      });
    if (path === '/api/jobs/EXP-001') return route.fulfill({ json: exportJob });
    if (path === '/api/jobs/IMP-001/cancel')
      return route.fulfill({
        json: { cancelRequest: { by: person, at: past() } },
      });
    if (path === '/api/devices/imports/IMP-001/report')
      return route.fulfill({ json: reportAnswer(name, view, pageIndex) });
    if (path === '/api/devices/imports/IMP-001/rejected')
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/csv' },
        body: 'Row,Device ID,Reason\r\n5,C0A1-0004,The status "Gone" is not a Google status.\r\n',
      });
    if (path === '/api/devices/imports/IMP-001/cancel')
      return route.fulfill({
        json: {
          plan: {
            ...openPlan,
            revision: openPlan.revision + 1,
            state: 'cancelled',
            changedBy: person,
            changedAt: past(),
          },
        },
      });
    if (path === '/api/devices/imports/IMP-001/revalidate')
      return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });
}

async function openDevices(
  page: Page,
  name: ImportCase = 'completed',
  theme: 'light' | 'dark' = 'light',
  session: 'district' | 'scoped' = 'district',
) {
  await signIn(page, name, theme, session);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

const dialog = (page: Page) =>
  page.locator('section[role="dialog"][aria-labelledby="export-dialog-title"]');
/** The Close of the dialog header. Some steps also put a Close in the action bar. */
const closeDialog = (page: Page) =>
  dialog(page).locator('header.export-head button[aria-label="Close"]');
const bulk = (page: Page) =>
  page.getByRole('button', { name: 'Bulk Actions', exact: true });

async function openImport(page: Page) {
  await bulk(page).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}

async function chooseFile(page: Page, content: string, name = 'devices.csv') {
  await dialog(page)
    .locator('input[type="file"]')
    .setInputFiles({
      name,
      mimeType: 'text/csv',
      buffer: Buffer.from(content, 'utf8'),
    });
}

async function shot(page: Page, name: string) {
  // The pointer leaves the control that opened the step, so no hover state shows.
  await page.mouse.move(4, 4);
  // A tooltip hides after its delay, so the capture carries no hover text.
  await page.waitForTimeout(250);
  await page.evaluate(() => document.fonts.ready);
  const dir = 'dist/e2e-evidence/export-import';
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png` });
}

test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

test.describe('Import', () => {
  test('state 09: the import setup at 480 px', async ({ page }) => {
    await openDevices(page);
    await openImport(page);
    await expect(dialog(page)).toHaveCSS('width', '480px');
    // Opening focus lands on the title, so a screen reader reads the dialog name.
    await expect(dialog(page).locator('#export-dialog-title')).toBeFocused();
    for (const text of [
      'Import mode',
      'Sync changes',
      'Sync all rows',
      'Upload a CSV file',
      'Google Drive',
      'Google denied Drive access. Add https://www.googleapis.com/auth/drive.file to the delegation client in the Google Admin Console.',
      'Drop a CSV file here',
      'Choose CSV file',
    ])
      await expect(dialog(page)).toContainText(text);
    await expect(
      dialog(page).getByRole('button', { name: 'Start validation' }),
    ).toBeDisabled();
    // The approved drop zone is one compact row: the glyph, the label, and Browse (R7).
    const zone = dialog(page).locator('.drop-zone');
    const zoneBox = await zone.boundingBox();
    expect(zoneBox?.height).toBeLessThan(80);
    const labelBox = await zone.locator('.drop-text').boundingBox();
    const browseBox = await zone
      .getByRole('button', { name: 'Choose CSV file' })
      .boundingBox();
    expect(Math.abs((labelBox?.y ?? 0) - (browseBox?.y ?? 0))).toBeLessThan(40);
    await chooseFile(page, goodCsv);
    await expect(dialog(page)).toContainText('devices.csv');
    await expect(dialog(page)).toContainText('Header check passed.');
    await expect(
      dialog(page).getByRole('button', { name: 'Start validation' }),
    ).toBeEnabled();
    await shot(page, '09-import-dialog');
  });

  test('state 10: a refused header keeps the primary action disabled', async ({
    page,
  }) => {
    await openDevices(page);
    await openImport(page);
    await chooseFile(page, shortCsv, 'short.csv');
    await expect(dialog(page)).toContainText('The file is missing the');
    await expect(dialog(page)).toContainText(
      'Sync changes needs the Checksum column.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Start validation' }),
    ).toBeDisabled();
    await shot(page, '10-import-header-check');
  });

  test('state 11: the help docks beside the import setup', async ({ page }) => {
    await openDevices(page);
    await openImport(page);
    await chooseFile(page, goodCsv);
    await dialog(page)
      .getByRole('button', { name: 'Export and import help' })
      .click();
    const help = page.locator('app-device-export-help');
    await expect(help).toBeVisible();
    await expect(help).toContainText('Export and import help');
    await expect(help).toContainText('Import modes');
    await expect(help).toContainText('Sync all rows');
    await expect(help).toContainText('DEPROVISION:<reason code>');
    await expect(help).toContainText(
      'Codes match in upper case, for example DEPROVISION:RETIRING_DEVICE.',
    );
    // The approved Field limits table comes from the contract that enforces it (R12).
    await expect(help).toContainText('Field limits');
    await expect(help).toContainText('Annotated location');
    await expect(help).toContainText('200 characters');
    await expect(help).toContainText('Organization unit');
    await expect(help).toContainText('4,096 characters');
    await expect(dialog(page)).toHaveClass(/has-help/);
    // The complete topic fits the pane at 1440x900, down to the last reason code and its
    // instruction (R12).
    const helpBox = await help.evaluate((node) => ({
      client: node.clientHeight,
      scroll: node.scrollHeight,
    }));
    expect(helpBox.scroll).toBeLessThanOrEqual(helpBox.client + 1);
    const pane = await help.boundingBox();
    for (const text of [
      'UPGRADE_TRANSFER',
      'Codes match in upper case, for example DEPROVISION:RETIRING_DEVICE.',
    ]) {
      const box = await help.getByText(text, { exact: true }).boundingBox();
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
        (pane?.y ?? 0) + (pane?.height ?? 0) + 1,
      );
    }
    await shot(page, '11-import-help');
  });

  test('state 12: the validation runs with its phases and counters', async ({
    page,
  }) => {
    await openDevices(page, 'running');
    await openImport(page);
    await chooseFile(page, goodCsv);
    await dialog(page)
      .getByRole('button', { name: 'Start validation' })
      .click();
    await expect(dialog(page)).toContainText('Job IMP-001 · Running');
    await expect(dialog(page)).toContainText('Refresh stale devices');
    await expect(dialog(page)).toContainText('5 of 48');
    await expect(dialog(page)).toContainText('Rows read');
    await expect(dialog(page)).toContainText('Edited rows');
    await expect(dialog(page)).toContainText(
      'Closing this dialog keeps the validation running.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Stop validation' }),
    ).toBeVisible();
    await shot(page, '12-validation-running');
  });

  test('states 13, 14, and 15: the report tabs at 1120 px', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toHaveCSS('width', '1120px');
    await expect(dialog(page)).toContainText('Proposed changes:');
    await expect(dialog(page)).toContainText('7 field changes on 6 devices');
    await expect(dialog(page)).toContainText('Open');
    await expect(dialog(page)).toContainText('Cancel import');
    await expect(dialog(page)).toContainText('Execute 8 changes');
    await shot(page, '13-review-proposed');

    await dialog(page)
      .getByRole('tab', { name: /Rejected/ })
      .click();
    await expect(dialog(page)).toContainText(
      'The status "Gone" is not a Google status.',
    );
    const rejectedRow = dialog(page)
      .locator('.report-table tbody tr')
      .filter({ hasText: 'C0A1-0004' });
    await expect(rejectedRow.locator('.col-reason')).toContainText(
      'The status "Gone" is not a Google status.',
    );
    await expect(rejectedRow.locator('.col-reason')).not.toContainText(
      'Rejected',
    );
    await expect(dialog(page)).toContainText('Download rejected rows');
    await shot(page, '14-review-rejected');

    await dialog(page)
      .getByRole('tab', { name: /Warnings/ })
      .click();
    await expect(dialog(page)).toContainText(
      'The column "Grade" is unknown. It stays out of every write.',
    );
    // The approved warning row names the header row in the Device cell, not the Row cell.
    const warningRow = dialog(page).locator('.report-table tbody tr').first();
    await expect(warningRow.locator('.col-row')).toHaveText('');
    await expect(warningRow.locator('.col-device')).toHaveText('Header row');
    await shot(page, '15-review-warnings');
  });

  test('state 18: sync all rows names its own rule', async ({ page }) => {
    await openDevices(page, 'sync-all-rows');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(
      'Sync all rows checks every row, so no row counts as unchanged.',
    );
    await shot(page, '18-sync-all-rows-review');
  });

  test('state 19: the plan expires at its deadline', async ({ page }) => {
    await openDevices(page, 'expired');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('Expired');
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toBeEnabled();
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toBeDisabled();
    await shot(page, '19-plan-expired');
  });

  test('state 20: a cancelled plan offers Import again', async ({ page }) => {
    await openDevices(page, 'cancelled-plan');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('Cancelled');
    await expect(dialog(page)).toContainText('District operator');
    await expect(
      dialog(page).getByRole('button', { name: 'Import again' }),
    ).toBeVisible();
    // Done releases the entry, and the plan stays cancelled on the Devices page (R8).
    await expect(
      dialog(page).getByRole('button', { name: 'Done' }),
    ).toBeVisible();
    await shot(page, '20-plan-cancelled');
    await dialog(page).getByRole('button', { name: 'Done' }).click();
    await expect(dialog(page)).toBeHidden();
  });

  test('state 21: no row needs an update', async ({ page }) => {
    await openDevices(page, 'no-update');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('No changes');
    await expect(dialog(page)).toContainText(
      'Every row matches its export checksum. No update is needed.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Done' }),
    ).toBeVisible();
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toBeDisabled();
    await shot(page, '21-no-update-needed');
  });

  test('state 22: every row is rejected, so nothing can run', async ({
    page,
  }) => {
    await openDevices(page, 'rejected-only');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('No changes');
    await expect(dialog(page)).toContainText('48 rows are rejected.');
    await expect(
      dialog(page).getByRole('button', { name: 'Import again' }),
    ).toBeVisible();
    await shot(page, '22-rejected-only');
  });

  test('state 23: a refused file shows the reasons and no report', async ({
    page,
  }) => {
    await openDevices(page, 'failed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('No report');
    await expect(dialog(page)).toContainText('The file is not UTF-8 text.');
    await expect(
      dialog(page).getByRole('button', { name: 'Import again' }),
    ).toBeVisible();
    await shot(page, '23-validation-failed');
  });

  test('state 24: a stopped validation keeps its reads', async ({ page }) => {
    await openDevices(page, 'cancelled');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('No report');
    await expect(dialog(page)).toContainText('Cancelled');
    await expect(dialog(page)).toContainText('District operator');
    // The stored reads come from the refresh phase where the stop happened (R11).
    await expect(dialog(page)).toContainText(
      'The 4 device reads that finished before the stop stay stored.',
    );
    await shot(page, '24-validation-cancelled');
  });

  test('state 13: a full page of ten rows keeps the pager above the action bar (R6)', async ({
    page,
  }) => {
    await openDevices(page, 'full-page');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    const rows = dialog(page).locator('.report-table tbody tr');
    await expect(rows).toHaveCount(10);
    await expect(dialog(page)).toContainText('Rows 1–10 of 12');
    const pager = await dialog(page).locator('.report-pager').boundingBox();
    const actions = await dialog(page).locator('.export-actions').boundingBox();
    const wrap = await dialog(page).locator('.report-table-wrap').boundingBox();
    // The panel holds one page: the pager stays above the action bar, and the table ends in it.
    expect((pager?.y ?? 0) + (pager?.height ?? 0)).toBeLessThanOrEqual(
      (actions?.y ?? 0) + 1,
    );
    expect((wrap?.y ?? 0) + (wrap?.height ?? 0)).toBeLessThanOrEqual(
      (pager?.y ?? 0) + 1,
    );
    // Ten rows fit whole, so the page never scrolls inside the panel (UI-03).
    const box = await dialog(page)
      .locator('.report-table-wrap')
      .evaluate((node) => ({
        client: node.clientHeight,
        scroll: node.scrollHeight,
      }));
    expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
    await shot(page, '13-review-proposed-full-page');
  });

  test('state 13: the wide help lies over the body above the action bar (R6)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await dialog(page)
      .getByRole('button', { name: 'Export and import help' })
      .click();
    const help = page.locator('app-device-export-help');
    await expect(help).toBeVisible();
    const pane = await help.boundingBox();
    const sheet = await dialog(page).boundingBox();
    const actions = await dialog(page).locator('.export-actions').boundingBox();
    expect(Math.round(pane?.width ?? 0)).toBe(520);
    expect(Math.round((pane?.x ?? 0) + (pane?.width ?? 0))).toBe(
      Math.round((sheet?.x ?? 0) + (sheet?.width ?? 0)),
    );
    expect((pane?.y ?? 0) + (pane?.height ?? 0)).toBeLessThanOrEqual(
      (actions?.y ?? 0) + 1,
    );
    // The pane is opaque, so the report never shows through it.
    const background = await help.evaluate(
      (node) => getComputedStyle(node).backgroundColor,
    );
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    await shot(page, '13-review-proposed-help');
  });

  test('the complete Import help also fits the wide report pane (R12)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await dialog(page)
      .getByRole('button', { name: 'Export and import help' })
      .click();
    const help = page.locator('app-device-export-help');
    await expect(help).toBeVisible();
    // The wide step opens on Review; the Import topic must fit the same 520 px pane.
    await help.getByRole('radio', { name: 'Import', exact: true }).click();
    await expect(help).toContainText('Field limits');
    const sheet = await dialog(page).boundingBox();
    const pane = await help.boundingBox();
    expect(Math.round(sheet?.width ?? 0)).toBe(1120);
    expect(Math.round(pane?.width ?? 0)).toBe(520);
    const box = await help.evaluate((node) => ({
      client: node.clientHeight,
      scroll: node.scrollHeight,
    }));
    expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
    for (const text of [
      'UPGRADE_TRANSFER',
      'Codes match in upper case, for example DEPROVISION:RETIRING_DEVICE.',
    ]) {
      const line = await help.getByText(text, { exact: true }).boundingBox();
      expect((line?.y ?? 0) + (line?.height ?? 0)).toBeLessThanOrEqual(
        (pane?.y ?? 0) + (pane?.height ?? 0) + 1,
      );
    }
    await shot(page, '13-review-proposed-help-import');
  });

  test('state 23: a fault after the header check names its own reason (R10)', async ({
    page,
  }) => {
    await openDevices(page, 'late-failure');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(
      'Campus Commander could not store the validation report.',
    );
    await expect(dialog(page)).toContainText(
      'Validation stopped after it read 3,000 rows.',
    );
    await expect(dialog(page)).not.toContainText('before any row check');
    await shot(page, '23b-validation-failed-late');
  });

  test('state 21: a Sync all rows report names its own no-change line (R10)', async ({
    page,
  }) => {
    await openDevices(page, 'sync-all-rows-no-update');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(
      'Every row already matches the file. No update is needed.',
    );
    await shot(page, '21b-sync-all-rows-no-update');
  });

  test('the Devices page names the open plan of its import (R9)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    // Hold the report answer, so the shell renders before its facts. The header Close and the
    // Close of the validation action bar then both exist, as the strict-mode race needs.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      '**/api/devices/imports/IMP-001/report**',
      async (route) => {
        await held;
        const url = new URL(route.request().url());
        const view = url.searchParams.get('view') ?? 'proposed';
        const pageIndex = Number(url.searchParams.get('page') ?? '0');
        return route.fulfill({
          json: reportAnswer('completed', view, pageIndex),
        });
      },
    );
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).not.toContainText(
      '7 field changes on 6 devices',
    );
    release();
    // Wait for the report that the note describes, then use the intended Close control.
    await expect(dialog(page)).toContainText('7 field changes on 6 devices');
    await expect(dialog(page)).toContainText('Cancel import');
    await closeDialog(page).click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.locator('.action-note')).toContainText(
      'Import IMP-001 is validated and waits for Execute.',
    );
    await shot(page, '25-devices-open-plan-line');
  });

  test('a cancelled plan stops waiting for Execute on the Devices page (R9)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('button', { name: 'Cancel import' }).click();
    await expect(dialog(page)).toContainText('Cancelled');
    await expect(dialog(page)).toContainText('Nothing ran.');
    await closeDialog(page).click();
    await expect(dialog(page)).toBeHidden();
    // The job detail still carries the plan that the cancellation replaced (R9).
    await expect(page.locator('.action-note')).not.toContainText(
      'waits for Execute',
    );
  });

  test('an open plan note expires at its deadline with no job event (R9)', async ({
    page,
  }) => {
    await openDevices(page, 'expiring');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('Expires');
    await closeDialog(page).click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.locator('.action-note')).toContainText(
      'waits for Execute',
    );
    // No job event arrives; the grid clock alone drops the note at the deadline.
    await page.waitForTimeout(3500);
    await expect(page.locator('.action-note')).not.toContainText(
      'waits for Execute',
    );
  });

  test('state 13 in the dark theme', async ({ page }) => {
    await openDevices(page, 'completed', 'dark');
    await page.goto('/devices?job=IMP-001');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('Proposed changes:');
    await shot(page, '13-review-proposed-dark');
  });

  test('state 13: another flow Done restores the retained report (R3)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toContainText('Cancel import');
    await closeDialog(page).click();
    await expect(dialog(page)).toBeHidden();
    // Start and finish an export of the same dialog, then release it with Done.
    await bulk(page).click();
    await page
      .getByRole('menu')
      .getByRole('menuitem', { name: 'Export', exact: true })
      .click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page)
      .getByRole('button', { name: 'Export 6 devices' })
      .click();
    await expect(dialog(page)).toContainText('devices-for-editing-EXP-001.csv');
    await dialog(page).getByRole('button', { name: 'Done' }).click();
    await expect(dialog(page)).toBeHidden();
    // Import returns to its completed report, not to the validation body.
    await openImport(page);
    await expect(dialog(page)).toContainText('Open');
    await expect(dialog(page)).toContainText('Cancel import');
    await expect(dialog(page)).toContainText('7 field changes on 6 devices');
    await expect(dialog(page)).not.toContainText(
      'Closing this dialog keeps the validation running.',
    );
  });

  test('state 13: a cached view restores the facts of a failed page (R4)', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    // The proposed page fails while the listed views answer in full.
    await page.route(
      '**/api/devices/imports/IMP-001/report**',
      async (route) => {
        const url = new URL(route.request().url());
        const view = url.searchParams.get('view') ?? 'proposed';
        const pageIndex = Number(url.searchParams.get('page') ?? '0');
        if (view === 'proposed')
          return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: reportAnswer('completed', view, pageIndex),
        });
      },
    );
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(
      'The report is unavailable. Try again.',
    );
    await expect(dialog(page)).not.toContainText('Cancel import');
    // The tab total of Rejected rows already holds its whole first answer.
    const rejected = dialog(page).getByRole('tab', { name: /Rejected/ });
    await expect(rejected).toContainText('2');
    await rejected.click();
    await expect(dialog(page)).toContainText(
      'The status "Gone" is not a Google status.',
    );
    // The shown view owns the counts, the open plan, and the actions again.
    await expect(dialog(page)).not.toContainText(
      'The report is unavailable. Try again.',
    );
    await expect(dialog(page)).toContainText('Open');
    await expect(dialog(page)).toContainText('Cancel import');
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toBeEnabled();
    await dialog(page)
      .getByRole('tab', { name: /Warnings/ })
      .click();
    await expect(dialog(page)).toContainText(
      'The column "Grade" is unknown. It stays out of every write.',
    );
    await expect(dialog(page)).not.toContainText(
      'The report is unavailable. Try again.',
    );
    await expect(dialog(page)).toContainText('Cancel import');
  });

  test('the dialog opens one shared live feed and no second connection', async ({
    page,
  }) => {
    await openDevices(page, 'completed');
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    const streams = liveStreams(page);
    await streams.waitForOpen('/api/events');
    expect(await streams.openUrls()).toEqual(['/api/events']);
    expect(await streams.constructedCount('/api/events')).toBe(1);
  });
});

test.describe('S2-F2 import screens for a scoped person', () => {
  const s2f2Shot = async (page: Page, name: string) => {
    await page.mouse.move(4, 4);
    await page.evaluate(() => document.fonts.ready);
    const dir =
      process.env['S2F2_IMPORT_SHOTS'] ??
      path.join(process.cwd(), 'dist', 'e2e-evidence', 's2f2-import');
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, name), fullPage: false });
  };

  const openReview = async (
    page: Page,
    theme: 'light' | 'dark' = 'light',
    setup?: () => Promise<void>,
  ) => {
    await openDevices(page, 'completed', theme, 'scoped');
    if (setup) await setup();
    await page.goto('/devices?job=IMP-001');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('7 field changes on 6 devices');
  };

  const executeScopeChanged = async (page: Page) => {
    await page.route('**/api/devices/imports/IMP-001/execute', (route) =>
      route.fulfill({ status: 409, json: { reason: 'scope-changed' } }),
    );
  };

  const runExecute = async (page: Page) => {
    await dialog(page)
      .getByRole('button', { name: /^Execute/ })
      .click();
    await expect(
      dialog(page).getByRole('button', { name: 'Back to review' }),
    ).toBeVisible();
    await dialog(page)
      .getByRole('button', { name: /^Execute/ })
      .click();
  };

  test('the Import entry is enabled for a scoped person with three coverages and no grant (S2-F2)', async ({
    page,
  }) => {
    await openDevices(page, 'completed', 'light', 'scoped');
    await bulk(page).click();
    const item = page.getByRole('menuitem', {
      name: 'Import',
      exact: true,
    });
    await expect(item).toBeEnabled();
    await expect(item).not.toHaveAttribute('aria-describedby', /.+/);
    await item.click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText('Import mode');
    await expect(dialog(page)).not.toContainText(
      'You need the devices:read, devices:write, and devices:bulk-actions permissions to import devices. Ask your administrator for access.',
    );
  });

  test('a rejected row shows the server reason in the Reason cell (S2-F2)', async ({
    page,
  }) => {
    await openReview(page);
    await dialog(page)
      .getByRole('tab', { name: /Rejected/ })
      .click();
    const row = dialog(page)
      .locator('.report-table tbody tr')
      .filter({ hasText: 'C0A1-0004' });
    await expect(row.locator('.col-reason')).toContainText(
      'The status "Gone" is not a Google status.',
    );
    const second = dialog(page)
      .locator('.report-table tbody tr')
      .filter({ hasText: 'C0A9-9999' });
    await expect(second.locator('.col-reason')).toContainText(
      'The device is not in the inventory of this customer.',
    );
  });

  for (const [theme, primary] of [
    ['light', 'rgb(32, 33, 36)'],
    ['dark', 'rgb(232, 234, 237)'],
  ] as const)
    test(`the download link keeps its icon gap, and the info tone is readable in the ${theme} theme (S2-V1 F2, F7, F8)`, async ({
      page,
    }) => {
      await openReview(page, theme);
      const link = dialog(page).locator('a.download-rejected');
      const count = dialog(page).locator('.count-term.tone-info dd');
      const chip = dialog(page).locator('.status-chip.tone-info');
      await expect(count).toHaveText('12');
      await expect(chip).toHaveText('Open');
      for (const width of [1440, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await s2f2Shot(page, `F2-F7-F8-import-review-${theme}-${width}.png`);
        expect.soft(await iconGap(link), `${width}`).toBeCloseTo(4, 1);
        // The approved mockup: the primary text color, and a dot in the info color.
        for (const info of [count, chip]) {
          await expect.soft(info).toHaveCSS('color', primary);
          expect.soft(await textContrast(info)).toBeGreaterThanOrEqual(4.5);
        }
        await expect(chip.locator('.dot')).toHaveCSS(
          'background-color',
          'rgb(26, 115, 232)',
        );
      }
    });

  test('Execute scope-changed returns to the review with text 4 and Validate again (S2-F2)', async ({
    page,
  }) => {
    await openReview(page);
    await executeScopeChanged(page);
    await runExecute(page);
    await expect(dialog(page)).toContainText(
      'Your access changed after this check. Check the file again.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toBeEnabled();
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toBeDisabled();
    await expect(dialog(page)).not.toContainText('Cancel import');
    await expect(dialog(page)).not.toContainText(
      'Your access changed after this preview was prepared. Prepare a new preview.',
    );
  });

  test('Validate again without a server answer keeps the plan and shows the built sentence (S2-F2)', async ({
    page,
  }) => {
    await openReview(page);
    await executeScopeChanged(page);
    await runExecute(page);
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toBeVisible();
    await page.route('**/api/devices/imports/IMP-001/revalidate', (route) =>
      route.abort('failed'),
    );
    await dialog(page).getByRole('button', { name: 'Validate again' }).click();
    await expect(dialog(page)).toContainText(
      'Cannot reach Campus Commander. The plan stays open.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toBeEnabled();
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toBeDisabled();
  });

  test('Validate again in the scope-changed state starts a new validation (S2-F2)', async ({
    page,
  }) => {
    await openReview(page);
    await executeScopeChanged(page);
    await runExecute(page);
    await page.route('**/api/devices/imports/IMP-001/revalidate', (route) =>
      route.fulfill({
        status: 202,
        json: {
          jobId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          displayId: 'IMP-002',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'devices.csv',
          sizeBytes: 7936,
        },
      }),
    );
    await page.route('**/api/jobs/IMP-002', (route) =>
      route.fulfill({
        json: {
          ...importJob('running'),
          jobId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          displayId: 'IMP-002',
        },
      }),
    );
    await dialog(page).getByRole('button', { name: 'Validate again' }).click();
    await expect(dialog(page)).toContainText('Job IMP-002 · Running');
    await expect(dialog(page)).toContainText('Stop validation');
    await expect(dialog(page)).not.toContainText(
      'Your access changed after this check. Check the file again.',
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toHaveCount(0);
  });

  test('a replay Execute scope-changed opens the results of an executed plan with no Validate again (S2-F2)', async ({
    page,
  }) => {
    let executed = false;
    await openReview(page, 'light', async () => {
      await page.route('**/api/devices/imports/IMP-001/execute', (route) => {
        executed = true;
        return route.fulfill({
          status: 409,
          json: { reason: 'scope-changed' },
        });
      });
      await page.route('**/api/jobs/IMP-001', (route) => {
        if (!executed) return route.fulfill({ json: importJob('completed') });
        return route.fulfill({
          json: {
            ...importJob('completed'),
            plan: {
              ...openPlan,
              state: 'executed',
              changedBy: person,
              changedAt: past(),
            },
            executionCounts: {
              succeeded: 8,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
              notRun: 0,
            },
            planJobs: [],
            importSummary: {
              ...importJob('completed').importSummary,
              planState: 'executed',
            },
          },
        });
      });
    });
    await runExecute(page);
    await expect(dialog(page)).toContainText('Executed');
    await expect(
      dialog(page).getByRole('button', { name: 'Done' }),
    ).toBeVisible();
    await expect(
      dialog(page).getByRole('button', { name: 'Validate again' }),
    ).toHaveCount(0);
    await expect(
      dialog(page).getByRole('button', { name: /^Execute/ }),
    ).toHaveCount(0);
    await expect(dialog(page)).not.toContainText(
      'Your access changed after this check. Check the file again.',
    );
  });

  test('captures the import review with text 4 and with a rejected row in both themes (S2-F2)', async ({
    page,
  }) => {
    for (const theme of ['light', 'dark'] as const) {
      await openDevices(page, 'completed', theme, 'scoped');
      await page.goto('/devices?job=IMP-001');
      await expect(dialog(page)).toBeVisible();
      await dialog(page)
        .getByRole('tab', { name: /Rejected/ })
        .click();
      await expect(
        dialog(page).locator('.report-table tbody .col-reason').first(),
      ).toContainText('The status "Gone" is not a Google status.');
      for (const width of [1440, 320] as const) {
        await page.setViewportSize({
          width,
          height: width === 320 ? 800 : 900,
        });
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
        await s2f2Shot(page, `import-review-rejected-${theme}-${width}.png`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.unroute('**/api/**');
      await openDevices(page, 'completed', theme, 'scoped');
      await page.goto('/devices?job=IMP-001');
      await expect(dialog(page)).toBeVisible();
      await executeScopeChanged(page);
      await runExecute(page);
      await expect(dialog(page)).toContainText(
        'Your access changed after this check. Check the file again.',
      );
      for (const width of [1440, 320] as const) {
        await page.setViewportSize({
          width,
          height: width === 320 ? 800 : 900,
        });
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
        await s2f2Shot(
          page,
          `import-review-scope-changed-${theme}-${width}.png`,
        );
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.unroute('**/api/**');
    }
  });
});
