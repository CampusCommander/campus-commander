import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
const observedAt = '2026-12-13T14:55:00.000Z';
const personId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const commandPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const updatePreviewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const commandJobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const updateJobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const exportJobId = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const manifestDigest = 'a'.repeat(64);
const mockupClock = new Date('2026-12-13T15:00:00.000Z');
const evidenceDir =
  process.env['SCHEDULE_EVIDENCE_DIR'] ??
  path.join(process.cwd(), 'dist/e2e-evidence');
const person = { id: personId, displayName: 'District operator' };

const grants = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'devices:wipe',
  'devices:export',
  'users:read',
  'jobs:read',
  'jobs:manage',
].map((action) => ({ action, scope: { kind: 'district', customerId } }));

const rows = Array.from({ length: 6 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/School A',
  lastContact: '2026-12-13T14:50:00Z',
  annotatedLocation: 'Science wing',
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: '2026-12-13T14:00:00Z',
  },
  lastEntitySync: observedAt,
  stale: false,
}));

const commandPreview = {
  previewId: commandPreviewId,
  displayId: 'PV-002',
  action: 'reboot',
  commandType: 'REBOOT',
  statusAction: null,
  deprovisionReason: null,
  selected: 6,
  eligible: 6,
  excluded: 0,
  oldestObservedAt: '2026-12-13T14:00:00.000Z',
  stale: false,
  refreshJobId: null,
  preparedAt: '2026-12-13T15:00:00.000Z',
  expiresAt: '2026-12-13T15:15:00.000Z',
  manifestDigest,
};

const wipePreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac';
const powerwashPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad';

const commandPreviews = {
  REBOOT: {
    previewId: commandPreviewId,
    displayId: 'PV-002',
    action: 'reboot',
    commandType: 'REBOOT',
    statusAction: null,
    deprovisionReason: null,
    selected: 6,
    eligible: 6,
    excluded: 0,
    oldestObservedAt: '2026-12-13T14:00:00.000Z',
    stale: false,
    refreshJobId: null,
    preparedAt: '2026-12-13T15:00:00.000Z',
    expiresAt: '2026-12-13T15:15:00.000Z',
    manifestDigest,
  },
  WIPE_USERS: {
    previewId: wipePreviewId,
    displayId: 'PV-010',
    action: 'wipe-users',
    commandType: 'WIPE_USERS',
    statusAction: null,
    deprovisionReason: null,
    selected: 6,
    eligible: 6,
    excluded: 0,
    oldestObservedAt: '2026-12-13T14:00:00.000Z',
    stale: false,
    refreshJobId: null,
    preparedAt: '2026-12-13T15:00:00.000Z',
    expiresAt: '2026-12-13T15:15:00.000Z',
    manifestDigest,
  },
  REMOTE_POWERWASH: {
    previewId: powerwashPreviewId,
    displayId: 'PV-011',
    action: 'powerwash',
    commandType: 'REMOTE_POWERWASH',
    statusAction: null,
    deprovisionReason: null,
    selected: 6,
    eligible: 6,
    excluded: 0,
    oldestObservedAt: '2026-12-13T14:00:00.000Z',
    stale: false,
    refreshJobId: null,
    preparedAt: '2026-12-13T15:00:00.000Z',
    expiresAt: '2026-12-13T15:15:00.000Z',
    manifestDigest,
  },
} as const;

const commandTargets = rows.map((row) => ({
  deviceId: row.deviceId,
  serialNumber: row.serialNumber,
  orgUnitPath: row.orgUnitPath,
  observedStatus: 'ACTIVE',
  observedAt: '2026-12-13T14:50:00.000Z',
  disposition: 'eligible',
  exclusionReason: null,
}));

const statusPreviewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const statusPreview = {
  previewId: statusPreviewId,
  displayId: 'PV-003',
  action: 'disable',
  commandType: null,
  statusAction: 'disable',
  deprovisionReason: null,
  selected: 6,
  eligible: 6,
  excluded: 0,
  oldestObservedAt: '2026-12-13T14:00:00.000Z',
  stale: false,
  refreshJobId: null,
  preparedAt: '2026-12-13T15:00:00.000Z',
  expiresAt: '2026-12-13T15:15:00.000Z',
  manifestDigest,
};

const updatePreview = {
  previewId: updatePreviewId,
  displayId: 'PV-006',
  changes: [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ],
  fieldChanges: 6,
  selected: 6,
  eligible: 6,
  unchanged: 0,
  excluded: 0,
  conflicts: 0,
  oldestObservedAt: '2026-12-13T14:00:00.000Z',
  stale: false,
  refreshJobId: null,
  preparedAt: '2026-12-13T15:00:00.000Z',
  expiresAt: '2026-12-13T15:15:00.000Z',
  manifestDigest,
};

const updateTargets = rows.map((row) => ({
  deviceId: row.deviceId,
  serialNumber: row.serialNumber,
  field: 'annotatedLocation',
  observedValue: row.annotatedLocation,
  baselineValue: row.annotatedLocation,
  approvedValue: 'North lab',
  duplicateSerialNumber: null,
  duplicateOutsideAccess: false,
  disposition: 'eligible',
  exclusionReason: null,
}));

function jobDetail(options: {
  jobId: string;
  displayId: string;
  action: 'reboot-devices' | 'update-device-annotations' | 'export-devices';
  commandType: 'REBOOT' | null;
  changes: unknown;
  previewDisplayId: string | null;
}) {
  return {
    jobId: options.jobId,
    displayId: options.displayId,
    revision: 1,
    action: options.action,
    status: 'running',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 6 },
    requestedBy: person,
    createdAt: '2026-12-13T14:55:00.000Z',
    startedAt: '2026-12-13T14:56:00.000Z',
    finishedAt: null,
    progress: {
      total: 6,
      succeeded: 1,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 5,
    },
    cancelRequest: null,
    failure: null,
    confirmedBy: person,
    previewDisplayId: options.previewDisplayId,
    changes: options.changes,
    commandType: options.commandType,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: ['/School A'],
    canCancel: false,
    correlationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    latestActivity: {
      at: '2026-12-13T14:56:00.000Z',
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  };
}

const commandJob = jobDetail({
  jobId: commandJobId,
  displayId: 'CMD-001',
  action: 'reboot-devices',
  commandType: 'REBOOT',
  changes: null,
  previewDisplayId: 'PV-002',
});

const updateJob = jobDetail({
  jobId: updateJobId,
  displayId: 'UPD-006',
  action: 'update-device-annotations',
  commandType: null,
  changes: [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ],
  previewDisplayId: 'PV-006',
});

interface ScheduleBody {
  frequency: 'daily' | 'weekly' | 'monthly-day' | 'monthly-weekday';
  weekdays?: number[];
  weekInterval?: number;
  monthEdge?: 'first' | 'last';
  monthWeekday?: number;
  monthWeekdayPosition?: '1' | '2' | '3' | '4' | '5' | 'last';
  runTime: string;
  timeZone: string;
  startDate: string;
  endDate?: string;
}

function scheduleAnswer(
  body: ScheduleBody,
  job: { displayId: string; action: string },
  displayId: string,
) {
  return {
    scheduleId: '11111111-1111-4111-8111-111111111111',
    frequency: body.frequency,
    weekdays: body.weekdays ?? null,
    weekInterval: body.weekInterval ?? null,
    monthEdge: body.monthEdge ?? null,
    monthWeekday: body.monthWeekday ?? null,
    monthWeekdayPosition: body.monthWeekdayPosition ?? null,
    runTime: body.runTime,
    timeZone: body.timeZone,
    startDate: body.startDate,
    endDate: body.endDate ?? null,
    enabled: true,
    pausedReason: null,
    lastSkip: null,
    createdAt: mockupClock.toISOString(),
    changedAt: mockupClock.toISOString(),
    nextRunAt: '2026-12-14T11:00:00.000Z',
    displayId,
    system: false,
    status: 'active',
    job: {
      displayId: job.displayId,
      action: job.action,
      entityType: 'device',
      targetCount: 6,
    },
    createdBy: person,
    changedBy: null,
    pausedBy: null,
    pausedAt: null,
    canManage: false,
    lastRun: null,
  };
}

const defaultScheduleBody = (): ScheduleBody => ({
  frequency: 'weekly',
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-14',
  weekdays: [1],
  weekInterval: 1,
});

interface ConfirmCall {
  path: string;
  body: Record<string, unknown>;
}

interface MockOptions {
  loseFirstCommandConfirm?: boolean;
}

async function mockApi(page: Page, options: MockOptions = {}) {
  await installLiveStreams(page);
  const confirmCalls: ConfirmCall[] = [];
  const previewPosts = {
    commands: 0,
    updates: 0,
    exports: 0,
  };
  let commandConfirms = 0;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    const method = request.method();

    if (method === 'POST' && routePath === '/api/devices/commands/previews') {
      previewPosts.commands++;
      const body = request.postDataJSON() as { commandType?: string };
      const type = (body.commandType ??
        'REBOOT') as keyof typeof commandPreviews;
      return route.fulfill({
        status: 201,
        json: commandPreviews[type] ?? commandPreview,
      });
    }
    if (
      method === 'GET' &&
      routePath.startsWith('/api/devices/commands/previews/') &&
      !routePath.endsWith('/targets')
    ) {
      const id = routePath.slice('/api/devices/commands/previews/'.length);
      const preview = Object.values(commandPreviews).find(
        (candidate) => candidate.previewId === id,
      );
      if (preview) return route.fulfill({ json: preview });
    }
    if (method === 'GET' && routePath.endsWith('/targets')) {
      if (
        routePath.includes('/commands/previews/') ||
        routePath.includes('/status-changes/previews/')
      )
        return route.fulfill({
          json: { targets: commandTargets, nextCursor: null },
        });
      return route.fulfill({
        json: { targets: updateTargets, nextCursor: null },
      });
    }
    if (
      method === 'POST' &&
      routePath === '/api/devices/status-changes/previews'
    )
      return route.fulfill({ status: 201, json: statusPreview });
    if (
      method === 'GET' &&
      routePath === `/api/devices/status-changes/previews/${statusPreviewId}`
    )
      return route.fulfill({ json: statusPreview });
    if (
      method === 'POST' &&
      routePath.startsWith('/api/devices/commands/previews/') &&
      routePath.endsWith('/confirm')
    ) {
      const body = request.postDataJSON() as Record<string, unknown>;
      confirmCalls.push({ path: routePath, body });
      commandConfirms++;
      if (options.loseFirstCommandConfirm && commandConfirms === 1)
        return route.abort('failed');
      const schedule = body['schedule'] as ScheduleBody | undefined;
      return route.fulfill({
        status: 201,
        json: {
          jobId: commandJobId,
          displayId: 'CMD-001',
          status: 'accepted',
          deviceCount: 6,
          updateCount: 6,
          ...(schedule
            ? {
                schedule: scheduleAnswer(
                  schedule,
                  { displayId: 'CMD-001', action: 'reboot-devices' },
                  'SCH-004',
                ),
              }
            : {}),
        },
      });
    }
    if (method === 'POST' && routePath === '/api/devices/updates/previews') {
      previewPosts.updates++;
      return route.fulfill({ status: 201, json: updatePreview });
    }
    if (
      method === 'GET' &&
      routePath === `/api/devices/updates/previews/${updatePreviewId}`
    )
      return route.fulfill({ json: updatePreview });
    if (
      method === 'POST' &&
      routePath === `/api/devices/updates/previews/${updatePreviewId}/confirm`
    ) {
      const body = request.postDataJSON() as Record<string, unknown>;
      confirmCalls.push({ path: routePath, body });
      const schedule = body['schedule'] as ScheduleBody | undefined;
      return route.fulfill({
        status: 201,
        json: {
          jobId: updateJobId,
          displayId: 'UPD-006',
          status: 'accepted',
          deviceCount: 6,
          updateCount: 6,
          ...(schedule
            ? {
                schedule: scheduleAnswer(
                  schedule,
                  { displayId: 'UPD-006', action: 'update-device-annotations' },
                  'SCH-006',
                ),
              }
            : {}),
        },
      });
    }
    if (method === 'POST' && routePath === '/api/devices/exports') {
      const body = request.postDataJSON() as Record<string, unknown>;
      previewPosts.exports++;
      confirmCalls.push({ path: routePath, body });
      const schedule = body['schedule'] as ScheduleBody | undefined;
      return route.fulfill({
        status: 202,
        json: {
          jobId: exportJobId,
          displayId: 'EXP-001',
          status: 'accepted',
          rows: 6,
          omittedCount: 0,
          ...(schedule
            ? {
                schedule: scheduleAnswer(
                  schedule,
                  { displayId: 'EXP-001', action: 'export-devices' },
                  'SCH-010',
                ),
              }
            : {}),
        },
      });
    }
    if (routePath === '/api/jobs/CMD-001')
      return route.fulfill({ json: commandJob });
    if (routePath === '/api/jobs/UPD-006')
      return route.fulfill({ json: updateJob });
    if (routePath === '/api/customer/time-zone')
      return route.fulfill({
        json: {
          timeZone: {
            customerId,
            timeZone: 'America/New_York',
            isDefault: true,
            revision: 0,
            lastRequestId: null,
            savedAt: null,
          },
        },
      });
    if (routePath === '/api/google/drive')
      return route.fulfill({
        json: {
          sheetExport: { available: true },
          driveImport: { available: true },
        },
      });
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
            id: personId,
            displayName: person.displayName,
            permissionVersion: 1,
            permissions: [],
            grants,
            assetCoverage: grants.map((grant) => ({
              action: grant.action,
              coverage: 'all' as const,
            })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (routePath === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: 6,
            excluded: 0,
            selectedCount: 6,
            expiredAt: null,
          },
        },
      });
    if (routePath === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (routePath === '/api/devices/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt,
            deviceCount: 6,
            failure: null,
            telemetryFailure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (routePath === '/api/devices/query')
      return route.fulfill({
        json: {
          page: {
            rows,
            matching: 6,
            total: 6,
            observedAt,
            refreshJobId: null,
          },
        },
      });
    if (routePath === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (routePath === '/api/devices/org-units')
      return route.fulfill({ json: { orgUnits: [] } });
    if (routePath === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: '2026-10-21T12:00:00.000Z',
        },
      });
    if (routePath === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (routePath === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (routePath === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (routePath === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (routePath === '/api/jobs/activity')
      return route.fulfill({ json: { jobs: [], seenAt: null } });
    if (routePath === '/api/jobs/activity/seen')
      return route.fulfill({ json: { seenAt: new Date().toISOString() } });
    return route.fulfill({ status: 404, json: {} });
  });
  return { confirmCalls, previewPosts };
}

async function openDevices(page: Page, theme: 'light' | 'dark' = 'light') {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(mockupClock);
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await expect(
    page.getByRole('menu').getByRole('menuitem', { name: 'Send command' }),
  ).toBeVisible();
  // Close the menu before the caller opens the flow.
  await page.keyboard.press('Escape');
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);
  await page.evaluate(() => document.fonts.ready);
}

const commandSheet = (page: Page) =>
  page.locator('app-device-action-sheet[family="command"] .bulk-sheet');
const updateSheet = (page: Page) =>
  page.locator('app-device-update-sheet .bulk-sheet');

async function openCommand(page: Page) {
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Send command' }).click();
  const sheet = commandSheet(page);
  await expect(sheet).toHaveClass(/is-open/);
  await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  return sheet;
}

async function reachRebootConfirm(page: Page, sheet: Locator) {
  await sheet.getByRole('radio', { name: /Reboot/ }).check();
  await sheet.getByRole('button', { name: 'Review Reboot' }).click();
  await sheet.getByRole('button', { name: 'Continue to confirmation' }).click();
  await expect(
    sheet.getByRole('heading', { name: /Reboot interrupts active sessions/ }),
  ).toBeVisible();
}

async function openUpdate(page: Page) {
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Update device' }).click();
  const sheet = updateSheet(page);
  await expect(sheet).toHaveClass(/is-open/);
  await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  return sheet;
}

async function reachUpdateConfirm(
  page: Page,
  sheet: Locator,
  theme: 'light' | 'dark' = 'light',
) {
  const field = sheet.locator('.field-block[data-field="annotatedLocation"]');
  await field.getByRole('combobox').click();
  await page
    .getByRole('option', { name: 'Update · Replace the existing value' })
    .click();
  await field.getByLabel('New value').fill('North lab');
  await sheet.getByRole('button', { name: 'Save and preview' }).click();
  await expect(
    sheet.getByRole('heading', { name: 'Review 6 device updates' }),
  ).toBeVisible();
  await sheet.getByRole('button', { name: 'Continue to confirmation' }).click();
  await expect(
    sheet.getByRole('heading', { name: 'Confirm 6 device updates' }),
  ).toBeVisible();
  if (theme === 'dark') {
    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });
  }
}

async function openExportDialog(page: Page, theme: 'light' | 'dark' = 'light') {
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.locator('section.export-dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Export devices' }),
  ).toBeVisible();
  if (theme === 'dark') {
    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });
  }
  return dialog;
}

async function screenshot(page: Page, name: string) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(evidenceDir, name),
    animations: 'disabled',
    caret: 'hide',
  });
}

async function screenshotFormCard(page: Page, form: Locator, name: string) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await form.evaluate((element) => {
    const scroller = element.closest('.sheet-body, .export-body');
    if (!scroller) return;
    // Leave 10 px above the form so the floating label over the first field stays visible.
    const offset =
      element.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top -
      10;
    scroller.scrollTop += offset;
  });
  const box = await form.boundingBox();
  if (!box) throw new Error('The schedule form is not visible.');
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('The page has no viewport.');
  const x = Math.max(0, Math.floor(box.x - 16));
  const y = Math.max(0, Math.floor(box.y - 10));
  await page.screenshot({
    path: path.join(evidenceDir, name),
    clip: {
      x,
      y,
      width: Math.min(viewport.width - x, Math.ceil(box.width + 32)),
      height: Math.min(viewport.height - y, Math.ceil(box.height + 16)),
    },
    animations: 'disabled',
    caret: 'hide',
  });
}

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .exclude('.cdk-overlay-container')
    .analyze();
  expect(results.violations).toEqual([]);
}

async function chooseSchedule(page: Page, block: Locator) {
  await block
    .locator('mat-radio-button.option-card')
    .filter({ hasText: 'Repeat on a schedule' })
    .locator('input')
    .check();
  await expect(block.locator('app-schedule-form')).toBeVisible();
}

async function commitField(input: Locator, value: string) {
  await input.fill(value);
  await input.press('Tab');
}

async function setTime(form: Locator, value: string) {
  const input = form.getByRole('combobox', { name: 'Time', exact: true });
  await commitField(input, value);
  await expect(input).toHaveValue(value);
}

async function setDate(form: Locator, label: string, value: string) {
  const input = form.getByRole('textbox', { name: label, exact: true });
  await commitField(input, value);
  await expect(input).toHaveValue(value);
}

async function chooseZone(page: Page, form: Locator, query: string) {
  const input = form.getByRole('combobox', { name: 'Time zone' });
  await input.click();
  await input.fill(query);
  await page
    .getByRole('option')
    .filter({ hasText: 'America/Chicago' })
    .first()
    .click();
}

test.use({ timezoneId: 'America/New_York' });

test.describe('job schedule start flows', () => {
  test('G2 Run now sends the built Reboot confirmation with no schedule key', async ({
    page,
  }) => {
    const { confirmCalls, previewPosts } = await mockApi(page);
    await openDevices(page);
    const sheet = await openCommand(page);
    await reachRebootConfirm(page, sheet);

    await expect(sheet.getByText('When to run')).toBeVisible();
    await expect(sheet.getByRole('radio', { name: /Run now/ })).toBeChecked();
    const send = sheet.getByRole('button', {
      name: 'Send Reboot to 6 devices',
    });
    await expect(send).toBeDisabled();
    await sheet.getByRole('checkbox').check();
    await expect(send).toBeEnabled();
    await send.click();

    await expect(
      sheet.getByRole('heading', { level: 1, name: 'Command job created' }),
    ).toBeVisible();
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].body).toEqual({
      manifestDigest,
      acknowledged: true,
    });
    expect(confirmCalls[0].body).not.toHaveProperty('schedule');
    expect(previewPosts.commands).toBeGreaterThan(0);
    await expectNoAxeViolations(page);
  });

  test('G8 and G10 block Create schedule for Reboot until acknowledged and valid', async ({
    page,
  }) => {
    await mockApi(page);
    await openDevices(page);
    const sheet = await openCommand(page);
    await reachRebootConfirm(page, sheet);
    await chooseSchedule(page, sheet.locator('app-when-to-run'));

    const create = sheet.getByRole('button', { name: 'Create schedule' });
    await expect(create).toBeDisabled();
    await expect(
      sheet.getByRole('button', { name: 'Send Reboot to 6 devices' }),
    ).toHaveCount(0);
    await expect(
      sheet.getByText(
        'Each run checks these 6 devices and your permissions again before it starts.',
      ),
    ).toBeVisible();

    // G10: an empty weekday list disables the button and shows the field error.
    const chosenDay = sheet.locator(
      'app-schedule-form .days .day[aria-pressed="true"]',
    );
    await chosenDay.click();
    await expect(sheet.getByText('Select at least one weekday.')).toBeVisible();
    await expect(create).toBeDisabled();
    await sheet.locator('app-schedule-form .days .day').nth(1).click();
    await expect(
      sheet.locator('app-schedule-form .field-error[role="alert"]'),
    ).toHaveCount(0);

    // G8: the acknowledgment still gates Create schedule.
    await expect(create).toBeDisabled();
    await sheet.getByRole('checkbox').check();
    await expect(create).toBeEnabled();
    await chosenDay.click();
    await expect(sheet.getByText('Select at least one weekday.')).toBeVisible();
    await expect(create).toBeDisabled();
    await sheet.locator('app-schedule-form .days .day').nth(1).click();
    await expect(
      sheet.locator('app-schedule-form .field-error[role="alert"]'),
    ).toHaveCount(0);
    await expect(create).toBeEnabled();
    await expectNoAxeViolations(page);
  });

  test('creates a scheduled Reboot through the confirm route and shows Schedule created', async ({
    page,
  }) => {
    const { confirmCalls } = await mockApi(page);
    await openDevices(page);
    const sheet = await openCommand(page);
    await reachRebootConfirm(page, sheet);
    await chooseSchedule(page, sheet.locator('app-when-to-run'));
    await expect(sheet.locator('.sched-summary .sum')).toContainText(
      'Every Monday at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    await sheet.getByRole('checkbox').check();
    await sheet.getByRole('button', { name: 'Create schedule' }).click();

    await expect(
      sheet.getByRole('heading', { level: 2, name: 'Schedule created' }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        'SCH-004 · Every Monday at 6:00 AM Eastern Time, starting Dec 14, 2026',
      ),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'View schedule' }),
    ).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Done' })).toBeVisible();
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].body).toEqual({
      manifestDigest,
      acknowledged: true,
      schedule: defaultScheduleBody(),
    });
    await expectNoAxeViolations(page);
  });

  test('G7 reload replays one identical scheduled Reboot confirm without a second preview', async ({
    page,
  }) => {
    const { confirmCalls, previewPosts } = await mockApi(page, {
      loseFirstCommandConfirm: true,
    });
    await openDevices(page);
    let sheet = await openCommand(page);
    await reachRebootConfirm(page, sheet);
    await chooseSchedule(page, sheet.locator('app-when-to-run'));
    await sheet.getByRole('checkbox').check();
    await sheet.getByRole('button', { name: 'Create schedule' }).click();
    await expect(
      sheet.getByRole('heading', {
        level: 1,
        name: 'The confirmation did not finish',
      }),
    ).toBeVisible();
    expect(confirmCalls).toHaveLength(1);
    const previewsBeforeReload = previewPosts.commands;
    expect(previewsBeforeReload).toBeGreaterThan(0);
    expect(confirmCalls[0].body).toHaveProperty('schedule');

    await page.reload();
    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Bulk Actions', exact: true }),
    ).toBeVisible();
    sheet = await openCommand(page);
    await expect(
      sheet.getByRole('heading', { level: 1, name: 'Command job created' }),
    ).toBeVisible();
    await expect(
      sheet.getByRole('heading', { level: 2, name: 'Schedule created' }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        'SCH-004 · Every Monday at 6:00 AM Eastern Time, starting Dec 14, 2026',
      ),
    ).toBeVisible();
    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls[1].path).toBe(confirmCalls[0].path);
    expect(confirmCalls[1].body).toEqual(confirmCalls[0].body);
    expect(confirmCalls[1].body).toHaveProperty('schedule');
    expect(previewPosts.commands).toBe(previewsBeforeReload);
  });

  test('R2 keeps invalid Start date and End date text through Back to preview', async ({
    page,
  }) => {
    await mockApi(page);
    await openDevices(page);
    const sheet = await openCommand(page);
    await reachRebootConfirm(page, sheet);
    await chooseSchedule(page, sheet.locator('app-when-to-run'));

    const form = () => sheet.locator('app-schedule-form');
    const start = () =>
      form().getByRole('textbox', { name: 'Start date', exact: true });
    const end = () =>
      form().getByRole('textbox', { name: 'End date', exact: true });
    const create = () => sheet.getByRole('button', { name: 'Create schedule' });
    const backToPreview = async () => {
      await sheet.getByRole('button', { name: 'Back to preview' }).click();
      await expect(
        sheet.getByRole('button', { name: 'Continue to confirmation' }),
      ).toBeVisible();
    };
    const continueToConfirm = async () => {
      await sheet
        .getByRole('button', { name: 'Continue to confirmation' })
        .click();
      await expect(
        sheet.getByRole('heading', {
          name: /Reboot interrupts active sessions/,
        }),
      ).toBeVisible();
    };
    const checkAcknowledgment = async () => {
      const box = sheet.getByRole('checkbox');
      if (!(await box.isChecked())) await box.check();
    };

    // The valid-input control: a valid Start date survives the round trip.
    await checkAcknowledgment();
    await setDate(form(), 'Start date', 'Jan 8, 2027');
    await expect(form().locator('.sched-summary .sum')).toContainText(
      'starting Jan 8, 2027',
    );
    await expect(create()).toBeEnabled();
    await backToPreview();
    await continueToConfirm();
    await checkAcknowledgment();
    await expect(start()).toHaveValue('Jan 8, 2027');
    await expect(form().locator('.sched-summary .sum')).toContainText(
      'starting Jan 8, 2027',
    );
    await expect(create()).toBeEnabled();

    // An invalid Start date keeps its raw text, its error, and the disabled button.
    await start().fill('invalid date');
    await expect(form().getByText('Choose a start date.')).toBeVisible();
    await expect(create()).toBeDisabled();
    await backToPreview();
    await continueToConfirm();
    await checkAcknowledgment();
    await expect(start()).toHaveValue('invalid date');
    await expect(form().getByText('Choose a start date.')).toBeVisible();
    await expect(create()).toBeDisabled();
    await expect(form().locator('.sched-summary')).toHaveCount(0);

    // A corrected Start date restores the body and the button.
    await start().fill('Jan 8, 2027');
    await start().press('Tab');
    await expect(form().getByText('Choose a start date.')).toHaveCount(0);
    await expect(create()).toBeEnabled();

    // A valid End date survives the round trip.
    await setDate(form(), 'End date', 'Jun 18, 2027');
    await expect(form().locator('.sched-summary .sum')).toContainText(
      'until Jun 18, 2027',
    );
    await backToPreview();
    await continueToConfirm();
    await checkAcknowledgment();
    await expect(end()).toHaveValue('Jun 18, 2027');

    // An invalid End date keeps its raw text, its error, and the disabled button.
    await end().fill('invalid date');
    await expect(
      form().getByText('Choose an end date or leave it empty.'),
    ).toBeVisible();
    await expect(create()).toBeDisabled();
    await backToPreview();
    await continueToConfirm();
    await checkAcknowledgment();
    await expect(end()).toHaveValue('invalid date');
    await expect(
      form().getByText('Choose an end date or leave it empty.'),
    ).toBeVisible();
    await expect(create()).toBeDisabled();
    await expect(form().locator('.sched-summary')).toHaveCount(0);
  });

  test('G1 shows no schedule block for Wipe user data, Powerwash, or Change status', async ({
    page,
  }) => {
    await mockApi(page);
    await openDevices(page);
    const sheet = await openCommand(page);
    for (const name of ['Wipe user data', 'Powerwash']) {
      await sheet.getByRole('radio', { name: new RegExp(name) }).check();
      await sheet.getByRole('button', { name: `Review ${name}` }).click();
      await sheet
        .getByRole('button', { name: 'Continue to confirmation' })
        .click();
      await expect(sheet.locator('app-when-to-run')).toHaveCount(0);
      await expect(sheet.getByText('When to run')).toHaveCount(0);
      await sheet.getByRole('button', { name: 'Back to preview' }).click();
      await sheet.getByRole('button', { name: 'Back to command' }).click();
      await expect(sheet.getByRole('radio', { name: /Reboot/ })).toBeVisible();
    }
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(sheet).not.toHaveClass(/is-open/);

    await page
      .getByRole('button', { name: 'Bulk Actions', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Change status' }).click();
    const status = page.locator(
      'app-device-action-sheet[family="status"] .bulk-sheet',
    );
    await expect(status).toHaveClass(/is-open/);
    await status.getByRole('radio', { name: /Disable/ }).check();
    await status.getByRole('button', { name: 'Review Disable' }).click();
    await status
      .getByRole('button', { name: 'Continue to confirmation' })
      .click();
    await expect(status.locator('app-when-to-run')).toHaveCount(0);
    await expect(status.getByText('When to run')).toHaveCount(0);
  });

  test('creates a scheduled Update devices job and shows Schedule created', async ({
    page,
  }) => {
    const { confirmCalls } = await mockApi(page);
    await openDevices(page);
    const sheet = await openUpdate(page);
    await reachUpdateConfirm(page, sheet);

    await expect(sheet.locator('app-when-to-run')).toBeVisible();
    await expect(sheet.getByText('When to run')).toBeVisible();
    await chooseSchedule(page, sheet.locator('app-when-to-run'));
    const create = sheet.getByRole('button', { name: 'Create schedule' });
    await expect(create).toBeDisabled();
    await expect(
      sheet.getByRole('button', { name: 'Create update job' }),
    ).toHaveCount(0);
    await sheet.getByRole('checkbox').check();
    await expect(create).toBeEnabled();
    await expect(
      sheet.getByText(
        'Each run checks these 6 devices and your permissions again before it starts.',
      ),
    ).toBeVisible();
    await sheet.locator('.sheet-body').evaluate((element) => {
      element.scrollTop = 0;
    });
    await screenshot(page, 'update-devices-confirm-schedule-light.png');
    await sheet.locator('.sheet-body').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await screenshot(page, 'update-devices-confirm-schedule-light-lower.png');
    await create.click();

    await expect(
      sheet.getByRole('heading', { level: 2, name: 'Schedule created' }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        'SCH-006 · Every Monday at 6:00 AM Eastern Time, starting Dec 14, 2026',
      ),
    ).toBeVisible();
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].body).toEqual({
      manifestDigest,
      acknowledged: true,
      schedule: defaultScheduleBody(),
    });
    await expectNoAxeViolations(page);
  });

  test('G2 Export Run now sends no schedule key and keeps its built label', async ({
    page,
  }) => {
    const { confirmCalls } = await mockApi(page);
    await openDevices(page);
    const dialog = await openExportDialog(page);
    const primary = dialog.locator('.export-actions button[mat-flat-button]');
    await expect(primary).toHaveText('Export 6 devices');
    await expect(dialog.locator('app-when-to-run')).toBeVisible();
    await expect(dialog.locator('app-when-to-run input').first()).toBeChecked();
    await primary.click();
    await expect.poll(() => confirmCalls.length).toBe(1);
    expect(confirmCalls[0].body).not.toHaveProperty('schedule');
    expect(confirmCalls[0].body).toMatchObject({
      purpose: 'edit',
      format: 'csv',
      columns: [],
    });
  });

  test('creates a scheduled Export and shows the Schedule created receipt', async ({
    page,
  }) => {
    const { confirmCalls } = await mockApi(page);
    await openDevices(page);
    const dialog = await openExportDialog(page);
    await chooseSchedule(page, dialog.locator('app-when-to-run'));
    const form = dialog.locator('app-schedule-form');
    // The Friday example of the approved PNG 13.
    await form.locator('.days .day').filter({ hasText: 'Mon' }).click();
    await form.locator('.days .day').filter({ hasText: 'Fri' }).click();
    await setTime(form, '7:00 AM');
    await setDate(form, 'Start date', 'Dec 18, 2026');
    await expect(dialog.locator('.sched-summary .sum')).toContainText(
      'Every Friday at 7:00 AM Eastern Time, starting Dec 18, 2026',
    );
    await expect(
      dialog.getByText(
        'Each run exports these 6 devices again. The download expires 30 days after the export.',
      ),
    ).toBeVisible();
    const primary = dialog.locator('.export-actions button[mat-flat-button]');
    await expect(primary).toHaveText('Create schedule');
    mkdirSync(evidenceDir, { recursive: true });
    await dialog.locator('.export-body').evaluate((element) => {
      element.scrollTop = 0;
    });
    await screenshot(page, '13-export-dialog-schedule-light.png');
    await dialog.locator('.export-body').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await screenshot(page, '13-export-dialog-schedule-light-lower.png');
    await primary.click();

    await expect(
      dialog.getByRole('heading', { name: 'Schedule created' }),
    ).toBeVisible();
    await expect(dialog.locator('.schedule-receipt')).toHaveText(
      'SCH-010 · Every Friday at 7:00 AM Eastern Time, starting Dec 18, 2026',
    );
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'View schedule' }),
    ).toBeVisible();
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].body).toMatchObject({
      gridId: 'devices',
      purpose: 'edit',
      format: 'csv',
      sort: { field: 'serialNumber', direction: 'asc' },
      columns: [],
      schedule: {
        frequency: 'weekly',
        runTime: '07:00',
        timeZone: 'America/New_York',
        startDate: '2026-12-18',
        weekdays: [5],
        weekInterval: 1,
      },
    });
    expect(typeof confirmCalls[0].body['tabId']).toBe('string');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`saves the approved schedule screenshots in the ${theme} theme`, async ({
      page,
    }) => {
      await mockApi(page);
      await openDevices(page, theme);
      const sheet = await openCommand(page);
      await reachRebootConfirm(page, sheet);
      const when = sheet.locator('app-when-to-run');
      await chooseSchedule(page, when);
      const form = sheet.locator('app-schedule-form');
      // The other-Friday example of the approved PNG 01.
      const interval = form
        .getByRole('spinbutton')
        .or(form.locator('input[type="number"]'))
        .first();
      await interval.fill('2');
      await interval.blur();
      // Monday is the starting weekday; choose Friday only.
      await form.locator('.days .day').filter({ hasText: 'Mon' }).click();
      await form.locator('.days .day').filter({ hasText: 'Fri' }).click();
      await setDate(form, 'Start date', 'Jan 8, 2027');
      await expect(sheet.locator('.sched-summary .sum')).toContainText(
        'Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027',
      );
      await sheet.getByRole('checkbox').check();
      await sheet.locator('.sheet-body').evaluate((element) => {
        element.scrollTop = 0;
      });
      await screenshot(page, `01-start-flow-schedule-${theme}.png`);
      await sheet.locator('.sheet-body').evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await screenshot(page, `01-start-flow-schedule-${theme}-lower.png`);
      await sheet.locator('.sheet-body').evaluate((element) => {
        element.scrollTop = 0;
      });

      const chooseRepeats = async (label: string) => {
        await form.getByRole('combobox', { name: 'Repeats' }).click();
        await page.getByRole('option', { name: label }).click();
      };
      const chooseMonthField = async (name: string, option: string) => {
        await form.getByRole('combobox', { name }).click();
        await page.getByRole('option', { name: option }).click();
      };
      const chooseDay = async (label: string) => {
        await form.locator('.days .day').filter({ hasText: label }).click();
      };

      // The six rule-kind states of PNG 02, light and dark.
      const states: { name: string; setUp: () => Promise<void> }[] = [
        {
          name: '01-every-day',
          setUp: async () => {
            await chooseRepeats('Every day');
            await setTime(form, '2:00 AM');
            await setDate(form, 'Start date', 'Dec 14, 2026');
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'Every day at 2:00 AM Eastern Time, starting Dec 14, 2026',
            );
          },
        },
        {
          name: '02-every-week-chosen-days',
          setUp: async () => {
            await chooseRepeats('Every week');
            const every = form
              .getByRole('spinbutton')
              .or(form.locator('input[type="number"]'))
              .first();
            await every.fill('1');
            await every.blur();
            // Friday was selected for PNG 01; choose Monday and Thursday.
            await chooseDay('Fri');
            await chooseDay('Mon');
            await chooseDay('Thu');
            await setTime(form, '7:30 AM');
            await setDate(form, 'Start date', 'Dec 14, 2026');
            await setDate(form, 'End date', 'Jun 18, 2027');
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'Every Monday and Thursday at 7:30 AM Eastern Time, starting Dec 14, 2026, until Jun 18, 2027',
            );
          },
        },
        {
          name: '03-first-day-of-month',
          setUp: async () => {
            await chooseRepeats('First day of the month');
            await setTime(form, '6:00 AM');
            await setDate(form, 'Start date', 'Jan 1, 2027');
            await setDate(form, 'End date', '');
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'On the first day of each month at 6:00 AM Eastern Time, starting Jan 1, 2027',
            );
          },
        },
        {
          name: '04-last-day-of-month',
          setUp: async () => {
            await chooseRepeats('Last day of the month');
            await setTime(form, '8:00 PM');
            await setDate(form, 'Start date', 'Dec 14, 2026');
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'On the last day of each month at 8:00 PM Eastern Time, starting Dec 14, 2026',
            );
          },
        },
        {
          name: '05-second-wednesday',
          setUp: async () => {
            await chooseRepeats('A weekday of the month');
            await chooseMonthField('Which', 'Second');
            await chooseMonthField('Day', 'Wednesday');
            await setTime(form, '6:00 AM');
            await setDate(form, 'Start date', 'Jan 6, 2027');
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'Every 2nd Wednesday of the month at 6:00 AM Eastern Time, starting Jan 6, 2027',
            );
          },
        },
        {
          name: '06-fifth-sunday',
          setUp: async () => {
            await chooseMonthField('Which', 'Fifth');
            await chooseMonthField('Day', 'Sunday');
            await setTime(form, '5:00 AM');
            await setDate(form, 'Start date', 'Dec 14, 2026');
            await chooseZone(page, form, 'Chicago');
            await expect(
              form.getByText('Chicago · not the organization default'),
            ).toBeVisible();
            await expect(sheet.locator('.sched-summary .sum')).toContainText(
              'Every 5th Sunday of the month at 5:00 AM Central Time, starting Dec 14, 2026',
            );
          },
        },
      ];
      for (const state of states) {
        await state.setUp();
        await expect(form).toBeVisible();
        // Crop the form card, which includes the summary, next runs, and skip note.
        await screenshotFormCard(
          page,
          form,
          `02-rule-kinds-${state.name}-${theme}.png`,
        );
      }
    });
  }
});
