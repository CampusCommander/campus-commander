import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { jobDetailSchema } from '@campus/application-contracts';
import { mockApi } from './device-update-mock';
import {
  deniedOrgUnitTree,
  orgUnitTree,
  type SimulatedDevice,
} from './device-update-u6-simulator';
import { liveStreams } from './live-streams';

/**
 * STALE-01 on the Destination field of the device update sheet.
 *
 * The tree read answers a cached stale tree and one `orgUnitSync` job. The field shows the
 * ring and the shimmer, one accessible description, and the Material tooltip after 300 ms.
 * A terminal job event reloads the tree once. The approved screens live in
 * `docs/ui/designs/2026-12-12-stale-cell-marker-*.png`.
 */

const STALE_TEXT = 'Out of date. Updating now.';
const SOURCE = '/Chrome Devices/Lowell Academy/One to One';
const DESTINATION = '/Chrome Devices/Cart Devices';
/** The orgUnitSync job that the stale tree read names. */
const REFRESH_JOB_ID = '44444444-4444-4444-8444-444444444444';
const REFRESH_DISPLAY_ID = 'REF-001';
const OTHER_JOB_ID = '55555555-5555-4555-8555-555555555555';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const evidenceDir =
  process.env['ORG_UNIT_FIELD_SHOTS'] ??
  path.join(process.cwd(), 'dist/org-unit-field-stale-shots');

const serials = [
  '01P0T1V',
  '02A1MB6',
  '02QJANY',
  '04QVJBY',
  '04XTBHJ',
  '0727D2E',
];

function seedDevices(): SimulatedDevice[] {
  return serials.map((serialNumber) => ({
    serialNumber,
    annotatedLocation: 'Science wing',
    annotatedUser: 'luis.ortiz@example.org',
    notes: null,
    orgUnitPath: SOURCE,
  }));
}

const staleTree = (refreshJobId: string | null = REFRESH_JOB_ID) => ({
  ...orgUnitTree,
  stale: true,
  refreshJobId,
});

const freshTree = () => ({ ...orgUnitTree });

function orgUnitJob(
  status: 'accepted' | 'completed',
  jobId = REFRESH_JOB_ID,
  displayId = REFRESH_DISPLAY_ID,
) {
  const done = status === 'completed';
  const total = 6;
  return jobDetailSchema.parse({
    jobId,
    displayId,
    revision: done ? 2 : 1,
    action: 'update-device-annotations',
    status,
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: total },
    requestedBy: { id: principal, displayName: 'District operator' },
    createdAt: '2026-10-21T18:03:00.000Z',
    startedAt: '2026-10-21T18:03:01.000Z',
    finishedAt: done ? '2026-10-21T18:03:02.000Z' : null,
    progress: {
      total,
      succeeded: done ? total : 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: done ? 0 : total,
    },
    cancelRequest: null,
    failure: null,
    confirmedBy: { id: principal, displayName: 'District operator' },
    previewDisplayId: 'PV-009',
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: [],
    canCancel: false,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: '2026-10-21T18:03:01.000Z',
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
  });
}

async function screenshot(page: Page, name: string) {
  mkdirSync(evidenceDir, { recursive: true });
  await page.screenshot({ path: path.join(evidenceDir, name) });
}

async function openDevices(page: Page) {
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: serials[0]!, exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset['theme']))
    .toBe(theme);
}

async function openSheet(page: Page) {
  await page.getByRole('button', { name: 'Bulk Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Update device' }).click();
  const sheet = page.locator('app-device-update-sheet .bulk-sheet');
  await expect(sheet).toHaveClass(/is-open/);
  await expect(sheet).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  return sheet;
}

async function pickDestination(page: Page, sheet: ReturnType<Page['locator']>) {
  const orgBlock = sheet.locator('.field-block[data-field="orgUnitPath"]');
  await orgBlock.getByRole('combobox').click();
  await page
    .getByRole('option', {
      name: 'Move to an organization unit',
      exact: true,
    })
    .click();
  await expect(page.locator('.mat-mdc-select-panel')).toBeHidden();
  const dialog = page.locator('app-device-org-unit-picker [role="dialog"]');
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Expand Chrome Devices', exact: true })
    .click();
  await dialog
    .getByRole('treeitem', { name: 'Cart Devices', exact: true })
    .click();
  await dialog.getByRole('button', { name: 'Choose', exact: true }).click();
  await expect(dialog).toBeHidden();
  const destination = orgBlock.locator('mat-form-field').nth(1);
  await expect(destination).toBeVisible();
  return {
    orgBlock,
    modeField: orgBlock.locator('mat-form-field').nth(0),
    destination,
    textarea: destination.locator('textarea'),
    button: destination.getByRole('button', {
      name: 'Choose organization unit',
    }),
  };
}

/** Pause the field band at one phase so the screenshot matches the approved still. */
async function freezeFieldShimmer(page: Page, timeMs = 2200) {
  await page.evaluate((time) => {
    document
      .querySelectorAll<HTMLElement>('mat-form-field.cc-stale-field')
      .forEach((host) => {
        for (const animation of host.getAnimations({ subtree: true })) {
          const css = animation as CSSAnimation;
          if (css.animationName === 'cc-stale-shimmer') {
            animation.pause();
            animation.currentTime = time;
          }
        }
      });
  }, timeMs);
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

test('G4 G6 G7 G10: marks the stale Destination field and describes it', async ({
  page,
}) => {
  await mockApi(page, seedDevices(), { orgUnits: staleTree() });
  await openDevices(page);
  const sheet = await openSheet(page);
  const { orgBlock, modeField, destination, textarea, button } =
    await pickDestination(page, sheet);

  // Only the Destination field carries the marker; the mode select and grid cells do not.
  await expect(destination).toHaveClass(/cc-stale-field/);
  await expect(modeField).not.toHaveClass(/cc-stale-field/);
  await expect(page.locator('.cc-stale-field')).toHaveCount(1);
  await expect(page.locator('.ag-cell.cc-stale-field')).toHaveCount(0);

  const ring = await destination.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(ring).toContain('rgb(250, 188, 51)');
  // The Material control outline stays its base color under the stale ring.
  await expect(destination.locator('.mdc-notched-outline__leading')).toHaveCSS(
    'border-top-color',
    'rgb(128, 134, 139)',
  );

  // One description element; the textarea and its suffix button both point at it.
  await expect(orgBlock.locator('#orgUnitPath-stale')).toHaveText(STALE_TEXT);
  await expect(orgBlock.locator('#orgUnitPath-stale')).toHaveCount(1);
  await expect(textarea).toHaveAttribute(
    'aria-describedby',
    'orgUnitPath-stale',
  );
  await expect(button).toHaveAttribute('aria-describedby', 'orgUnitPath-stale');
  await expect(button).toHaveAttribute(
    'aria-label',
    'Choose organization unit',
  );
  await expect(orgBlock.locator('.visually-hidden')).toHaveText(STALE_TEXT);
  await expect(orgBlock.locator('.visually-hidden')).toHaveCount(1);

  // The shimmer runs on the shared timeline; the stills show the rest phase.
  const phase = await destination.evaluate((element) => {
    const before = getComputedStyle(element, '::before');
    return {
      name: before.animationName,
      image: before.backgroundImage,
      duration: before.animationDuration,
      phase: element.style.getPropertyValue('--cc-stale-phase'),
    };
  });
  expect(phase.name).toBe('cc-stale-shimmer');
  expect(phase.image).toContain('linear-gradient');
  expect(phase.duration).toBe('3.2s');
  expect(phase.phase).toMatch(/^\d+(\.\d+)?ms$/);
  await freezeFieldShimmer(page, 2200);
  await screenshot(page, 'org-unit-field-stale-light.png');

  // Pointer hover shows the tooltip only after the shared 300 ms delay.
  const tooltip = page.locator('.mat-mdc-tooltip');
  await destination.hover();
  await page.waitForTimeout(150);
  await expect(tooltip).not.toBeVisible();
  await expect(tooltip).toBeVisible({ timeout: 2000 });
  await expect(tooltip).toHaveText(STALE_TEXT);
  const surface = tooltip.locator('.mat-mdc-tooltip-surface');
  await expect(surface).toHaveCSS('background-color', 'rgb(32, 33, 36)');
  await expect(surface).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(surface).toHaveCSS('font-size', '12px');
  await expect(surface).toHaveCSS('line-height', '16px');
  await expect(surface).toHaveCSS('border-radius', '4px');
  await expect(surface).toHaveCSS('padding', '4px 8px');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // The pointer leaves; keyboard focus inside the field shows the same tooltip.
  await page.mouse.move(0, 0);
  await expect(tooltip).not.toBeVisible();
  await button.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(textarea).toBeFocused();
  await expect(tooltip).toBeVisible({ timeout: 2000 });
  await expect(tooltip).toHaveText(STALE_TEXT);

  // Shift the pointer back off the field so the sheet is left at rest.
  await page.mouse.move(0, 0);
});

test('G4 G6: draws the stale field and its dark tooltip in the dark theme', async ({
  page,
}) => {
  await mockApi(page, seedDevices(), { orgUnits: staleTree() });
  await openDevices(page);
  await setTheme(page, 'dark');
  const sheet = await openSheet(page);
  const { destination } = await pickDestination(page, sheet);

  await expect(destination).toHaveClass(/cc-stale-field/);
  const ring = await destination.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(ring).toContain('rgb(186, 159, 78)');
  await expect(destination.locator('.mdc-notched-outline__leading')).toHaveCSS(
    'border-top-color',
    'rgb(154, 160, 166)',
  );

  await freezeFieldShimmer(page, 2200);
  await screenshot(page, 'org-unit-field-stale-dark.png');

  await destination.hover();
  const tooltip = page.locator('.mat-mdc-tooltip');
  await expect(tooltip).toBeVisible({ timeout: 2000 });
  await expect(tooltip).toHaveText(STALE_TEXT);
  await page.waitForTimeout(200);
  await expect(tooltip.locator('.mat-mdc-tooltip-surface')).toHaveCSS(
    'background-color',
    'rgb(232, 234, 237)',
  );
  await expect(tooltip.locator('.mat-mdc-tooltip-surface')).toHaveCSS(
    'color',
    'rgb(30, 30, 30)',
  );
  await screenshot(page, 'org-unit-field-tooltip-dark.png');
});

test('G4 G6 G7: a current Destination field has no marker, description, or tooltip', async ({
  page,
}) => {
  await mockApi(page, seedDevices(), { orgUnits: freshTree() });
  await openDevices(page);
  const sheet = await openSheet(page);
  const { orgBlock, destination, textarea, button } = await pickDestination(
    page,
    sheet,
  );

  await expect(destination).not.toHaveClass(/cc-stale-field/);
  await expect(page.locator('.cc-stale-field')).toHaveCount(0);
  await expect(orgBlock.locator('#orgUnitPath-stale')).toHaveCount(0);
  await expect(textarea).not.toHaveAttribute(
    'aria-describedby',
    'orgUnitPath-stale',
  );
  await expect(button).not.toHaveAttribute(
    'aria-describedby',
    'orgUnitPath-stale',
  );
  const shadow = await destination.evaluate(
    (element) => getComputedStyle(element).boxShadow,
  );
  expect(shadow).toBe('none');

  await destination.hover();
  await page.waitForTimeout(1000);
  await expect(page.locator('.mat-mdc-tooltip')).toHaveCount(0);
  await button.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(textarea).toBeFocused();
  await page.waitForTimeout(500);
  await expect(page.locator('.mat-mdc-tooltip')).toHaveCount(0);

  await screenshot(page, 'org-unit-field-current-light.png');

  await setTheme(page, 'dark');
  await page.waitForTimeout(100);
  await expect(destination).not.toHaveClass(/cc-stale-field/);
  expect(
    await destination.evaluate(
      (element) => getComputedStyle(element).boxShadow,
    ),
  ).toBe('none');
  await screenshot(page, 'org-unit-field-current-dark.png');
});

test('G4 G5: the reduced-motion field keeps the ring and stops the band', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockApi(page, seedDevices(), { orgUnits: staleTree() });
  await openDevices(page);
  const sheet = await openSheet(page);
  const { destination } = await pickDestination(page, sheet);

  await expect(destination).toHaveClass(/cc-stale-field/);
  const styles = await destination.evaluate((element) => {
    const before = getComputedStyle(element, '::before');
    return {
      animationName: before.animationName,
      backgroundImage: before.backgroundImage,
      boxShadow: getComputedStyle(element).boxShadow,
    };
  });
  expect(styles.animationName).toBe('none');
  expect(styles.backgroundImage).toBe('none');
  expect(styles.boxShadow).toContain('rgb(250, 188, 51)');
  await screenshot(page, 'org-unit-field-reduced-motion-light.png');
});

test('G7: the denied field keeps its note reference and adds no stale marker', async ({
  page,
}) => {
  await mockApi(page, seedDevices(), { orgUnits: deniedOrgUnitTree });
  await openDevices(page);
  const sheet = await openSheet(page);
  const orgBlock = sheet.locator('.field-block[data-field="orgUnitPath"]');
  await expect(orgBlock.locator('#orgUnitPath-note')).toBeVisible();
  await expect(orgBlock.getByRole('combobox')).toHaveAttribute(
    'aria-describedby',
    'orgUnitPath-note',
  );
  await expect(page.locator('.cc-stale-field')).toHaveCount(0);
  await expect(orgBlock.locator('#orgUnitPath-stale')).toHaveCount(0);
});

test('G8: one terminal job event reloads the tree once and clears the marker', async ({
  page,
}) => {
  let treeReads = 0;
  let jobReads = 0;
  await mockApi(page, seedDevices(), {
    orgUnitsAnswer: () => {
      treeReads += 1;
      return treeReads === 1 ? staleTree() : freshTree();
    },
  });
  await page.route('**/api/jobs/REF-001', async (route) => {
    jobReads += 1;
    await route.fulfill({ json: orgUnitJob('completed') });
  });
  // Another job would settle too if the helper read its frame.
  await page.route('**/api/jobs/REF-002', async (route) => {
    await route.fulfill({
      json: orgUnitJob('completed', OTHER_JOB_ID, 'REF-002'),
    });
  });
  await openDevices(page);
  const sheet = await openSheet(page);
  const { destination } = await pickDestination(page, sheet);
  await expect(destination).toHaveClass(/cc-stale-field/);
  await expect.poll(() => treeReads).toBe(1);
  const streams = liveStreams(page);
  await streams.waitForOpen('/api/events');

  // Another job's frame changes nothing.
  await streams.send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: OTHER_JOB_ID,
    displayId: 'REF-002',
    revision: 2,
    requestedBy: principal,
  });
  await page.waitForTimeout(300);
  expect(treeReads).toBe(1);
  expect(jobReads).toBe(0);
  await expect(destination).toHaveClass(/cc-stale-field/);

  // The followed job settles: one job read and one replacement tree read.
  await streams.send('/api/events', 'job-changed', {
    type: 'job-changed',
    jobId: REFRESH_JOB_ID,
    displayId: REFRESH_DISPLAY_ID,
    revision: 2,
    requestedBy: principal,
  });
  await expect.poll(() => treeReads).toBe(2);
  expect(jobReads).toBe(1);
  await expect(destination).not.toHaveClass(/cc-stale-field/);
  await expect(page.locator('.cc-stale-field')).toHaveCount(0);
  await expect(page.locator('#orgUnitPath-stale')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(treeReads).toBe(2);
  expect(jobReads).toBe(1);
});
