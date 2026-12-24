import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { devicePageSchema } from '@campus/application-contracts';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams } from './live-streams';
import { textContrast } from './ui-contrast';
import { textBox } from './ui-geometry';

/**
 * OU access S2-F1: the device screens of a scoped person.
 *
 * The signed-in person is tech.lee (`tech.lee@example.org`, shown as Lee Tran): Building
 * Technician with Smith Elementary and coverage of the role actions, and no grants. Every read
 * answers from the stored scenario; no live Google call runs.
 */

const customerId = 'C0123456';
const devId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const preview08Id = '11111111-1111-4111-8111-111111111111';
const previewOutsideId = '22222222-2222-4222-8222-222222222222';
const previewCommandId = '33333333-3333-4333-8333-333333333333';
const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const writeScope =
  'https://www.googleapis.com/auth/admin.directory.device.chromeos';

const now = Date.now();
const observedAt = new Date(now - 4 * 60_000).toISOString();
const preparedAt = new Date(now - 60_000).toISOString();
const expiresAt = new Date(now + 14 * 60_000).toISOString();
const roleCoverage = [
  { action: 'devices:read', coverage: 'scoped' },
  { action: 'devices:write', coverage: 'scoped' },
  { action: 'devices:commands', coverage: 'scoped' },
  { action: 'devices:status', coverage: 'scoped' },
  { action: 'devices:bulk-actions', coverage: 'scoped' },
];

/** The scoped person holds no grants: every enabled device control reads coverage. */
const scopedGrants: never[] = [];

/** 100 rows of page 1, with the two devices that left the read access in the grid. */
const serials = [
  '02F7KQ1',
  '02R9WD4',
  '03C1NV8',
  '03M5LB2',
  '04B2XJ7',
  '04K8DS3',
  '05A6GH9',
  '05D3PW6',
  ...Array.from(
    { length: 92 },
    (_, index) => `06A${String(index + 1).padStart(4, '0')}`,
  ),
];

const rows = serials.map((serial, index) => ({
  deviceId: `device-${serial}`,
  serialNumber: serial,
  model: index % 3 === 0 ? 'Dell Chromebook 3100' : 'Dell Chromebook 3110',
  assetTag: `SM-${1100 + index}`,
  orgUnitPath: '/Schools/Smith/Students',
  lastContact: new Date(now - (index + 1) * 3_600_000).toISOString(),
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: new Date(now - 3_600_000).toISOString(),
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

const smithUnits = [
  { path: '/Schools/Smith', devices: 455 },
  { path: '/Schools/Smith/Staff', devices: 35 },
  { path: '/Schools/Smith/Students', devices: 420 },
];

/** The readable tree of tech.lee: Library is read-only, and Jones is absent. */
const pickerTree = {
  state: 'granted',
  scope,
  failure: null,
  orgUnits: [
    {
      orgUnitId: 'ou-root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
      writable: true,
    },
    {
      orgUnitId: 'ou-smith',
      name: 'Smith',
      orgUnitPath: '/Schools/Smith',
      parentOrgUnitId: 'ou-root',
      writable: true,
    },
    {
      orgUnitId: 'ou-staff',
      name: 'Staff',
      orgUnitPath: '/Schools/Smith/Staff',
      parentOrgUnitId: 'ou-smith',
      writable: true,
    },
    {
      orgUnitId: 'ou-students',
      name: 'Students',
      orgUnitPath: '/Schools/Smith/Students',
      parentOrgUnitId: 'ou-smith',
      writable: true,
    },
    {
      orgUnitId: 'ou-library',
      name: 'Library',
      orgUnitPath: '/Schools/Smith/Library',
      parentOrgUnitId: 'ou-smith',
      writable: false,
    },
  ],
  observedAt,
  stale: false,
  refreshJobId: null,
};

const updateChanges = [
  { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
];

const preview08 = {
  previewId: preview08Id,
  displayId: 'PV-008',
  changes: updateChanges,
  fieldChanges: 120,
  selected: 122,
  eligible: 120,
  unchanged: 0,
  excluded: 2,
  conflicts: 0,
  oldestObservedAt: observedAt,
  stale: false,
  refreshJobId: null,
  preparedAt,
  expiresAt,
  manifestDigest: 'a'.repeat(64),
};

/** 120 devices of the read access; the two devices outside it hold no row. */
const targets08 = Array.from({ length: 120 }, (_, index) => ({
  deviceId: `device-kept-${index + 1}`,
  serialNumber: `SM-${String(1000 + index).padStart(4, '0')}`,
  field: 'annotatedLocation',
  observedValue: 'Students wing',
  baselineValue: 'Students wing',
  approvedValue: 'North lab',
  duplicateSerialNumber: null,
  duplicateOutsideAccess: false,
  disposition: 'eligible',
  exclusionReason: null,
}));

const previewOutside = {
  previewId: previewOutsideId,
  displayId: 'PV-009',
  changes: updateChanges,
  fieldChanges: 2,
  selected: 3,
  eligible: 2,
  unchanged: 0,
  excluded: 1,
  conflicts: 0,
  oldestObservedAt: observedAt,
  stale: false,
  refreshJobId: null,
  preparedAt,
  expiresAt,
  manifestDigest: 'b'.repeat(64),
};

const target = (
  deviceId: string,
  serialNumber: string,
  orgUnitPath: string,
  observedValue: string,
  approvedValue: string,
) => ({
  deviceId,
  serialNumber,
  field: 'annotatedLocation',
  observedValue,
  baselineValue: observedValue,
  approvedValue,
  duplicateSerialNumber: null,
  duplicateOutsideAccess: false,
  disposition: 'eligible',
  exclusionReason: null,
});

const targetsOutside = [
  {
    ...target(
      'device-sm-2001',
      'SM-2001',
      '/Schools/Smith/Students',
      'Students wing',
      'SM-9000',
    ),
    field: 'annotatedAssetId',
    duplicateOutsideAccess: true,
  },
  target(
    'device-sm-2002',
    'SM-2002',
    '/Schools/Smith/Students',
    'Students wing',
    'North lab',
  ),
  {
    ...target(
      'device-lib-0001',
      'LIB-0001',
      '/Schools/Smith/Library',
      'Library desk',
      'North lab',
    ),
    disposition: 'excluded' as const,
    exclusionReason: 'outside-write-scope' as const,
  },
];

const previewCommand = {
  previewId: previewCommandId,
  displayId: 'PV-010',
  action: 'reboot',
  commandType: 'REBOOT',
  statusAction: null,
  deprovisionReason: null,
  selected: 2,
  eligible: 1,
  excluded: 1,
  oldestObservedAt: observedAt,
  stale: false,
  refreshJobId: null,
  preparedAt,
  expiresAt,
  manifestDigest: 'c'.repeat(64),
};

const commandTargets = [
  {
    deviceId: 'device-sm-3001',
    serialNumber: 'SM-3001',
    orgUnitPath: '/Schools/Smith/Students',
    observedStatus: 'ACTIVE',
    observedAt: observedAt,
    disposition: 'eligible',
    exclusionReason: null,
  },
  {
    deviceId: 'device-lib-0002',
    serialNumber: 'LIB-0002',
    orgUnitPath: '/Schools/Smith/Library',
    observedStatus: 'ACTIVE',
    observedAt: observedAt,
    disposition: 'excluded',
    exclusionReason: 'outside-write-scope',
  },
];

type Mode =
  | 'state08'
  | 'update-outside'
  | 'command-outside'
  | 'picker-answers'
  | 'scope-changed'
  | 'grid-destination';

interface World {
  mode: Mode;
  theme?: 'light' | 'dark';
}

async function world(page: Page, options: World) {
  await installLiveStreams(page);
  const counts = { orgUnitReads: 0, updatePreviews: 0 };
  let updatePreviewPosts = 0;
  let scopeChangedTargets = options.mode === 'scope-changed';
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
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
            id: devId,
            displayName: 'Lee Tran',
            permissionVersion: 1,
            permissions: [],
            grants: scopedGrants,
            assetCoverage: roleCoverage,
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
      return route.fulfill({ json: request.postDataJSON() });
    if (path === '/api/access/me')
      return route.fulfill({
        json: {
          assetCoverage: roleCoverage,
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
      };
      const pageRows = body.offset === 0 ? rows.slice(0, body.limit) : [];
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows: pageRows,
            matching: 455,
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
      return route.fulfill({ json: { orgUnits: smithUnits } });
    if (path === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope: writeScope,
          failure: null,
          checkedAt: observedAt,
        },
      });
    if (path === '/api/devices/updates/org-units') {
      counts.orgUnitReads++;
      return route.fulfill({ json: pickerTree });
    }
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: options.mode === 'state08' ? 122 : 2,
            excluded: 0,
            selectedCount: options.mode === 'state08' ? 122 : 2,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (method === 'POST' && path === '/api/devices/updates/previews') {
      counts.updatePreviews++;
      updatePreviewPosts++;
      if (options.mode === 'picker-answers') {
        if (updatePreviewPosts !== 2) {
          const body = request.postDataJSON() as {
            changes?: { field: string; value?: string }[];
          };
          const destination =
            body.changes?.find((change) => change.field === 'orgUnitPath')
              ?.value ?? '/Schools/Smith/Students';
          return route.fulfill({
            status: 400,
            json: {
              reason: 'destination-outside-scope',
              orgUnitPath: destination,
            },
          });
        }
        // The new preview is stored; its stored targets answer 409 scope-changed.
        scopeChangedTargets = true;
        return route.fulfill({ status: 201, json: previewOutside });
      }
      return route.fulfill({
        status: 201,
        json: options.mode === 'state08' ? preview08 : previewOutside,
      });
    }
    if (
      method === 'GET' &&
      path === `/api/devices/updates/previews/${preview08Id}`
    )
      return route.fulfill({ json: preview08 });
    if (
      method === 'GET' &&
      path === `/api/devices/updates/previews/${previewOutsideId}`
    )
      return route.fulfill({ json: previewOutside });
    if (method === 'GET' && path.endsWith('/targets')) {
      if (path.includes(preview08Id))
        return route.fulfill({
          json: { targets: targets08, nextCursor: null },
        });
      if (path.includes(previewOutsideId)) {
        if (scopeChangedTargets)
          return route.fulfill({
            status: 409,
            json: { reason: 'scope-changed' },
          });
        return route.fulfill({
          json: { targets: targetsOutside, nextCursor: null },
        });
      }
      if (path.includes(previewCommandId))
        return route.fulfill({
          json: { targets: commandTargets, nextCursor: null },
        });
      return route.fulfill({ json: { targets: [], nextCursor: null } });
    }
    if (method === 'POST' && path === '/api/devices/updates/edit-previews')
      return route.fulfill({
        status: 400,
        json: {
          reason: 'destination-outside-scope',
          orgUnitPath: '/Schools/Smith/Staff',
        },
      });
    if (method === 'POST' && path === '/api/devices/commands/previews')
      return route.fulfill({ status: 201, json: previewCommand });
    if (
      method === 'GET' &&
      path === `/api/devices/commands/previews/${previewCommandId}`
    )
      return route.fulfill({ json: previewCommand });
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
    if (path === '/api/google/drive')
      return route.fulfill({
        json: {
          sheetExport: { available: true },
          driveImport: { available: true },
        },
      });
    return route.fulfill({ status: 404, json: {} });
  });
  return counts;
}

async function openDevices(page: Page) {
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('455 matching devices · 455 in your access', {
      exact: true,
    }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function openUpdateSheet(page: Page) {
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Update device' }).click();
  const sheet = page.locator('app-device-update-sheet .bulk-sheet');
  await expect(sheet).toHaveClass(/is-open/);
  await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  return sheet;
}

async function fillLocation(page: Page, value = 'North lab') {
  const sheet = page.locator('app-device-update-sheet .bulk-sheet');
  await sheet
    .locator('.field-block[data-field="annotatedLocation"]')
    .getByRole('combobox')
    .click();
  await page
    .getByRole('option', { name: 'Update · Replace the existing value' })
    .click();
  await sheet
    .locator('.field-block[data-field="annotatedLocation"]')
    .getByLabel('New value')
    .fill(value);
}

function picker(page: Page) {
  return page.locator('app-device-org-unit-picker [role="dialog"]');
}

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .exclude('.cdk-overlay-container')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  expect(results.violations).toEqual([]);
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
});

test.describe('the device screens of a scoped person', () => {
  test('renders state 08 Review with the M2 count, 120 device groups, and no outside serial (S2-F1)', async ({
    page,
  }) => {
    await world(page, { mode: 'state08' });
    await openDevices(page);
    const sheet = await openUpdateSheet(page);
    await fillLocation(page);
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Review 120 device updates' }),
    ).toBeVisible();
    await expect(
      sheet.getByText('122 devices · 120 field changes · 2 excluded', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(sheet.locator('.targets tbody')).toHaveCount(120);
    const text = await sheet.innerText();
    expect(text).not.toContain('02R9WD4');
    expect(text).not.toContain('03M5LB2');
    expect(text).not.toContain('device-kept');
    await expectNoAxeViolations(page);
  });

  test('shows the readable-only exclusion and the duplicate tag line in an update (S2-F1)', async ({
    page,
  }) => {
    await world(page, { mode: 'update-outside' });
    await openDevices(page);
    const sheet = await openUpdateSheet(page);
    await fillLocation(page);
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Review 2 device updates' }),
    ).toBeVisible();
    await expect(
      sheet.getByText('3 devices · 2 field changes · 1 excluded', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        /SM-2001 · A device outside your access already holds SM-9000$/,
      ),
    ).toBeVisible();
    const excluded = sheet
      .locator('.targets tbody')
      .filter({ hasText: 'LIB-0001' });
    await expect(excluded.locator('.device-row')).toContainText(
      'Excluded · Outside your access',
    );
    await expect(excluded.locator('td.not-updated')).toHaveCount(1);
    await expectNoAxeViolations(page);
  });

  test('shows the readable-only exclusion in a command Review (S2-F1)', async ({
    page,
  }) => {
    await world(page, { mode: 'command-outside' });
    await openDevices(page);
    await page
      .getByRole('button', { name: 'Bulk Actions', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Send command' }).click();
    const sheet = page.locator(
      'app-device-action-sheet[family="command"] .bulk-sheet',
    );
    await expect(sheet).toHaveClass(/is-open/);
    await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    // Both devices are active. The first step states no status count (rehearsal fault 3).
    await expect(
      sheet.getByText('1 of 2 selected devices can take this action.', {
        exact: true,
      }),
    ).toBeVisible();
    await sheet.getByRole('button', { name: 'Review Reboot' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Review 1 Reboot command' }),
    ).toBeVisible();
    await expect(
      sheet.getByText('2 devices · 1 command · 1 excluded', {
        exact: true,
      }),
    ).toBeVisible();
    const row = sheet
      .locator('.targets tbody tr')
      .filter({ hasText: 'LIB-0002' });
    await expect(row).toContainText('Excluded · Outside your access');
    await expectNoAxeViolations(page);
  });

  test('shows the picker with a disabled unit and no Jones unit, then the new answers with their texts (S2-F1)', async ({
    page,
  }) => {
    const counts = await world(page, { mode: 'picker-answers' });
    await openDevices(page);
    const sheet = await openUpdateSheet(page);
    await sheet
      .locator('.field-block[data-field="orgUnitPath"]')
      .getByRole('combobox')
      .click();
    await page
      .getByRole('option', {
        name: 'Move to an organization unit',
        exact: true,
      })
      .click();
    await expect(page.locator('.mat-mdc-select-panel')).toBeHidden();
    const dialog = picker(page);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('treeitem', { name: 'Jones Middle', exact: true }),
    ).toHaveCount(0);
    await dialog
      .getByRole('button', { name: 'Expand Smith', exact: true })
      .click();
    const library = dialog.getByRole('treeitem', {
      name: 'Library',
      exact: true,
    });
    await expect(library).toBeVisible();
    await expect(library).toHaveAttribute('aria-disabled', 'true');
    await expect(library).toHaveClass(/is-unavailable/);
    await expectNoAxeViolations(page);
    // A click on the readable-only unit does not choose it, so Choose stays disabled.
    await library.click({ force: true });
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await expect(
      dialog.getByRole('button', { name: 'Choose', exact: true }),
    ).toBeDisabled();
    await dialog
      .getByRole('treeitem', { name: 'Students', exact: true })
      .click();
    await expect(
      dialog.getByText('Selected: /Schools/Smith/Students', { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Choose', exact: true }),
    ).toBeEnabled();
    await dialog.getByRole('button', { name: 'Choose', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(
      sheet
        .locator('.field-block[data-field="orgUnitPath"]')
        .getByLabel('Destination'),
    ).toHaveValue('/Schools/Smith/Students');

    // A selection save answers 400 destination-outside-scope: the sheet returns to Edit,
    // keeps the draft, reads the tree again, and shows text 3 with the draft destination.
    const readsBefore = counts.orgUnitReads;
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(sheet.getByRole('alert')).toHaveText(
      'You cannot move devices to /Schools/Smith/Students. Choose an organization unit in your access.',
    );
    await expect(
      sheet
        .locator('.field-block[data-field="orgUnitPath"]')
        .getByLabel('Destination'),
    ).toHaveValue('/Schools/Smith/Students');
    expect(counts.orgUnitReads).toBeGreaterThan(readsBefore);

    // The next save prepares a stored preview whose stored target read answers 409
    // scope-changed: the problem card shows text 2.
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Your access changed' }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        'Your access changed after this preview was prepared. Prepare a new preview.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Prepare new preview' }),
    ).toBeVisible();

    // Prepare new preview answers 400 destination-outside-scope again: the sheet keeps
    // the draft on Edit and names the destination, as the first Save and preview did.
    const readsBeforeRetry = counts.orgUnitReads;
    await sheet.getByRole('button', { name: 'Prepare new preview' }).click();
    await expect(sheet.getByRole('alert')).toHaveText(
      'You cannot move devices to /Schools/Smith/Students. Choose an organization unit in your access.',
    );
    await expect(
      sheet
        .locator('.field-block[data-field="orgUnitPath"]')
        .getByLabel('Destination'),
    ).toHaveValue('/Schools/Smith/Students');
    await expect(
      sheet.getByRole('button', { name: 'Save and preview', exact: true }),
    ).toBeVisible();
    expect(counts.orgUnitReads).toBeGreaterThan(readsBeforeRetry);
  });

  test('shows scope-changed from the first preview answer with text 2 (S2-F1)', async ({
    page,
  }) => {
    await world(page, { mode: 'scope-changed' });
    await openDevices(page);
    const sheet = await openUpdateSheet(page);
    await fillLocation(page);
    await sheet.getByRole('button', { name: 'Save and preview' }).click();
    await expect(
      sheet.getByRole('heading', { name: 'Your access changed' }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        'Your access changed after this preview was prepared. Prepare a new preview.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Back to devices' }),
    ).toHaveCount(0);
    await expect(
      sheet.getByRole('button', { name: 'Return to draft' }),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Prepare new preview' }),
    ).toBeVisible();
  });

  test('shows the destination-outside-scope problem card on a grid save with Back to devices (S2-F1)', async ({
    page,
  }) => {
    await world(page, { mode: 'grid-destination' });
    await openDevices(page);
    const unitCell = page
      .locator('.ag-row', {
        has: page.getByRole('gridcell', { name: '02F7KQ1', exact: true }),
      })
      .locator('.ag-cell[col-id="orgUnitPath"]');
    await expect(unitCell).toBeVisible();
    await unitCell.click();
    await page.keyboard.press('Enter');
    const dialog = picker(page);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('treeitem', { name: 'Library', exact: true }),
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(
      dialog.getByRole('treeitem', { name: 'Students', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await dialog.getByRole('treeitem', { name: 'Staff', exact: true }).click();
    await dialog
      .getByRole('button', { name: 'Stage change', exact: true })
      .click();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Save changes', exact: true }),
    ).toBeEnabled();
    await page
      .getByRole('button', { name: 'Save changes', exact: true })
      .click();
    const sheet = page.locator('app-device-update-sheet .bulk-sheet');
    await expect(
      sheet.getByRole('heading', { name: 'The preview is unavailable' }),
    ).toBeVisible();
    await expect(sheet.getByText('Choose organization unit')).toBeVisible();
    await expect(
      sheet.getByText(
        'You cannot move devices to /Schools/Smith/Staff. Choose an organization unit in your access.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Back to devices' }),
    ).toBeVisible();
  });

  const shotsDir =
    process.env['SCOPED_WRITES_SHOTS'] ??
    path.join(process.cwd(), 'dist', 'scoped-writes-shots');

  /** Opens the Review step of one sheet. */
  const openReview = async (
    page: Page,
    name: 'Send command' | 'Update device',
    theme: 'light' | 'dark',
  ) => {
    const update = name === 'Update device';
    await world(page, {
      mode: update ? 'update-outside' : 'command-outside',
      theme,
    });
    await openDevices(page);
    await page
      .getByRole('button', { name: 'Bulk Actions', exact: true })
      .click();
    await page.getByRole('menuitem', { name }).click();
    const sheet = page.locator('.bulk-sheet.is-open');
    await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    if (update) await fillLocation(page);
    await sheet
      .getByRole('button', { name: /^(Save and preview|Review Reboot)$/ })
      .click();
    await expect(sheet.locator('.targets')).toBeVisible();
    return sheet;
  };

  /** The step row of a sheet: its overflow, and the space around each connector line. */
  const stepRow = (sheet: Locator) =>
    sheet.evaluate((element) => {
      const boxes = (selector: string) =>
        [...element.querySelectorAll(selector)].map((node) =>
          node.getBoundingClientRect(),
        );
      const labels = boxes('.step .label');
      const dots = boxes('.step .dot');
      return {
        overflow: element.scrollWidth - element.clientWidth,
        room: element.getBoundingClientRect().right - labels[2].right,
        lines: boxes('.connector').map((line, index) => ({
          before: Math.round(line.left - labels[index].right),
          width: line.width,
          after: Math.round(dots[index + 1].left - line.right),
        })),
      };
    });

  for (const theme of ['light', 'dark'] as const) {
    for (const [name, first] of [
      ['Send command', 'Choose'],
      ['Update device', 'Edit'],
    ] as const)
      test(`the step row of ${name} fits 320 px with readable numbers in the ${theme} theme (S2-V1 F3, F6)`, async ({
        page,
      }) => {
        const sheet = await openReview(page, name, theme);
        await expect(sheet.locator('.step .label')).toHaveText([
          first,
          'Review',
          'Confirm',
        ]);
        // The sheet is 400 px wide in the first two windows, and its row does not change there.
        for (const [width, gap] of [
          [1440, 16],
          [400, 16],
          [320, 4],
        ]) {
          await page.setViewportSize({ width, height: 900 });
          const file = `F3-F6-${name.replace(' ', '-')}-${theme}-${width}.png`;
          await page.screenshot({ path: path.join(shotsDir, file) });
          const row = await stepRow(sheet);
          expect.soft(row.overflow, `${width} overflow`).toBe(0);
          expect.soft(row.room, `${width} room`).toBeGreaterThanOrEqual(16);
          for (const line of row.lines) {
            expect.soft(line).toMatchObject({ before: gap, after: gap });
            expect.soft(line.width).toBeGreaterThanOrEqual(8);
          }
        }
        expect(
          await textContrast(sheet.locator('.step .num').last()),
        ).toBeGreaterThanOrEqual(4.5);
        // The active step and the done step keep their colors.
        for (const state of ['active', 'done']) {
          const dot = sheet.locator(`.step.is-${state} .dot`);
          await expect(dot).toHaveCSS('color', 'rgb(255, 255, 255)');
          await expect(dot).toHaveCSS('background-color', 'rgb(26, 115, 232)');
        }
      });

    test(`the arrow of the Update device preview is centered on a one-line value in the ${theme} theme (S2-V1 F9)`, async ({
      page,
    }) => {
      const sheet = await openReview(page, 'Update device', theme);
      // The row keeps the height that it had before the arrow moved.
      for (const [width, rowHeight] of [
        [1440, 40],
        [320, 48],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const row = sheet
          .locator('.targets tbody', { hasText: 'SM-2001' })
          .locator('tr:not(.device-row)');
        await row.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: path.join(shotsDir, `F9-arrow-${theme}-${width}.png`),
        });
        const arrow = await row.locator('.arrow-cell span').boundingBox();
        const value = await textBox(row.locator('td.approved'));
        expect.soft(value.height, 'one line').toBeLessThan(16);
        expect
          .soft(
            Math.abs((arrow?.y ?? 0) + (arrow?.height ?? 0) / 2 - value.center),
          )
          .toBeLessThanOrEqual(0.5);
        expect.soft((await row.boundingBox())?.height).toBe(rowHeight);
      }
    });
  }

  test('evidence: layout checks and screenshots across states, themes, and viewports', async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    mkdirSync(shotsDir, { recursive: true });
    const states = [
      'review',
      'picker',
      'scope',
      'destination',
      'recovered',
    ] as const;
    const themes = ['light', 'dark'] as const;
    const viewports = [
      { width: 1440, height: 900 },
      { width: 320, height: 800 },
    ];
    const report: unknown[] = [];
    for (const theme of themes) {
      for (const viewport of viewports) {
        for (const state of states) {
          const context = await browser.newContext({
            viewport:
              state === 'destination' ? { width: 1440, height: 900 } : viewport,
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
          if (state === 'review') {
            await world(page, { mode: 'state08', theme });
            await openDevices(page);
            const sheet = await openUpdateSheet(page);
            await fillLocation(page);
            await sheet
              .getByRole('button', { name: 'Save and preview' })
              .click();
            await expect(
              sheet.getByRole('heading', { name: 'Review 120 device updates' }),
            ).toBeVisible();
          } else if (state === 'picker') {
            await world(page, { mode: 'picker-answers', theme });
            await openDevices(page);
            const sheet = await openUpdateSheet(page);
            await sheet
              .locator('.field-block[data-field="orgUnitPath"]')
              .getByRole('combobox')
              .click();
            await page
              .getByRole('option', {
                name: 'Move to an organization unit',
                exact: true,
              })
              .click();
            await expect(page.locator('.mat-mdc-select-panel')).toBeHidden();
            const dialog = picker(page);
            await expect(dialog).toBeVisible();
            const expand = dialog.getByRole('button', {
              name: 'Expand Smith',
              exact: true,
            });
            if ((await expand.count()) > 0) await expand.click();
            await expect(
              dialog.getByRole('treeitem', { name: 'Library', exact: true }),
            ).toBeVisible();
          } else if (state === 'scope') {
            await world(page, { mode: 'scope-changed', theme });
            await openDevices(page);
            const sheet = await openUpdateSheet(page);
            await fillLocation(page);
            await sheet
              .getByRole('button', { name: 'Save and preview' })
              .click();
            await expect(
              sheet.getByRole('heading', { name: 'Your access changed' }),
            ).toBeVisible();
          } else if (state === 'recovered') {
            // scope-changed, then Prepare new preview answers destination-outside-scope:
            // the sheet returns to Edit with the draft and text 3 named in the alert.
            await world(page, { mode: 'picker-answers', theme });
            await openDevices(page);
            const sheet = await openUpdateSheet(page);
            await sheet
              .locator('.field-block[data-field="orgUnitPath"]')
              .getByRole('combobox')
              .click();
            await page
              .getByRole('option', {
                name: 'Move to an organization unit',
                exact: true,
              })
              .click();
            await expect(page.locator('.mat-mdc-select-panel')).toBeHidden();
            const dialog = picker(page);
            await expect(dialog).toBeVisible();
            const expand = dialog.getByRole('button', {
              name: 'Expand Smith',
              exact: true,
            });
            if ((await expand.count()) > 0) await expand.click();
            await dialog
              .getByRole('treeitem', { name: 'Students', exact: true })
              .click();
            await dialog
              .getByRole('button', { name: 'Choose', exact: true })
              .click();
            await expect(dialog).toBeHidden();
            await sheet
              .getByRole('button', { name: 'Save and preview' })
              .click();
            await expect(sheet.getByRole('alert')).toBeVisible();
            await sheet
              .getByRole('button', { name: 'Save and preview' })
              .click();
            await expect(
              sheet.getByRole('heading', { name: 'Your access changed' }),
            ).toBeVisible();
            await sheet
              .getByRole('button', { name: 'Prepare new preview' })
              .click();
            await expect(sheet.getByRole('alert')).toHaveText(
              'You cannot move devices to /Schools/Smith/Students. Choose an organization unit in your access.',
            );
          } else {
            await world(page, { mode: 'grid-destination', theme });
            await openDevices(page);
            const unitCell = page
              .locator('.ag-row', {
                has: page.getByRole('gridcell', {
                  name: '02F7KQ1',
                  exact: true,
                }),
              })
              .locator('.ag-cell[col-id="orgUnitPath"]');
            await unitCell.click();
            await page.keyboard.press('Enter');
            const dialog = picker(page);
            await expect(dialog).toBeVisible();
            await dialog
              .getByRole('treeitem', { name: 'Staff', exact: true })
              .click();
            await dialog
              .getByRole('button', { name: 'Stage change', exact: true })
              .click();
            await expect(dialog).toBeHidden();
            await page
              .getByRole('button', { name: 'Save changes', exact: true })
              .click();
            const sheet = page.locator('app-device-update-sheet .bulk-sheet');
            await expect(
              sheet.getByRole('heading', {
                name: 'The preview is unavailable',
              }),
            ).toBeVisible();
            if (viewport.width !== 1440) await page.setViewportSize(viewport);
          }
          await page.waitForTimeout(450);
          const audit = await page.evaluate(() => {
            const surface =
              document.querySelector<HTMLElement>(
                'app-device-org-unit-picker [role="dialog"]',
              ) ??
              document.querySelector<HTMLElement>(
                'app-device-update-sheet .bulk-sheet',
              ) ??
              document.body;
            const sr = surface.getBoundingClientRect();
            const visible = (el: Element) => {
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return (
                r.width > 1 &&
                r.height > 1 &&
                s.display !== 'none' &&
                s.visibility !== 'hidden' &&
                Number(s.opacity) > 0 &&
                !el.classList.contains('visually-hidden')
              );
            };
            const leaves = [
              ...surface.querySelectorAll<HTMLElement>(
                'mat-icon, h1, h2, h3, p, th, td, .label, .device-row, button > .mdc-button__label, .selected-path',
              ),
            ].filter((el) => visible(el) && el.textContent?.trim());
            const rects = leaves.map((el) => ({
              el,
              r: el.getBoundingClientRect(),
            }));
            const overlaps: string[] = [];
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i]!;
                const b = rects[j]!;
                if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
                const x =
                  Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
                const y =
                  Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
                if (x > 2 && y > 2)
                  overlaps.push(
                    `${a.el.tagName}:${(a.el.textContent ?? '').trim().slice(0, 24)} <-> ${b.el.tagName}:${(b.el.textContent ?? '').trim().slice(0, 24)} (${x.toFixed(1)}x${y.toFixed(1)})`,
                  );
              }
            }
            const clipped = leaves
              .filter((el) => {
                const s = getComputedStyle(el);
                return (
                  (el.scrollWidth > el.clientWidth + 2 &&
                    ['hidden', 'clip'].includes(s.overflowX)) ||
                  (el.scrollHeight > el.clientHeight + 2 &&
                    ['hidden', 'clip'].includes(s.overflowY))
                );
              })
              .map(
                (el) =>
                  `${el.tagName}:${(el.textContent ?? '').trim().slice(0, 30)}`,
              );
            const outOfBounds = leaves
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return (
                  r.left < -1 ||
                  r.right > window.innerWidth + 1 ||
                  r.left < sr.left - 1 ||
                  r.right > sr.right + 1
                );
              })
              .map(
                (el) =>
                  `${el.tagName}:${(el.textContent ?? '').trim().slice(0, 30)}`,
              );
            return {
              pageScrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              surface: {
                left: sr.left,
                right: sr.right,
                width: sr.width,
                scrollWidth: surface.scrollWidth,
                clientWidth: surface.clientWidth,
              },
              leaves: leaves.length,
              overlaps: overlaps.slice(0, 12),
              clipped: clipped.slice(0, 12),
              outOfBounds: outOfBounds.slice(0, 12),
            };
          });
          const name = `${state}-${theme}-${viewport.width}x${viewport.height}.png`;
          await page.screenshot({
            path: path.join(shotsDir, name),
            animations: 'disabled',
            caret: 'hide',
          });
          report.push({ state, theme, viewport, name, audit });
          await context.close();
        }
      }
    }
    console.log(JSON.stringify(report, null, 2));
    for (const item of report as {
      section?: string;
      audit: {
        pageScrollWidth: number;
        innerWidth: number;
        overlaps: string[];
        clipped: string[];
        outOfBounds: string[];
      };
      state: string;
      theme: string;
      viewport: { width: number };
    }[])
      expect(
        item.audit.pageScrollWidth,
        `${item.state}-${item.theme}-${item.viewport.width} horizontal scroll`,
      ).toBeLessThanOrEqual(item.audit.innerWidth + 1);
  });
});
