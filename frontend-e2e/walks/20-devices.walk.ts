/**
 * The Devices steps of the review walk: DV-01 to DV-08.
 *
 * Every count comes from the application read of the same step or from the page itself.
 */
import { expect, test, type Page } from '@playwright/test';
import { environment } from './lib/env';
import { openByNavigation, signedInPage } from './lib/session';
import {
  addFilter,
  applyEditor,
  applyFilterPopup,
  backToGrid,
  cancelEditor,
  chips,
  chooseOperator,
  chooseSetValue,
  clearFilters,
  headerIds,
  hideColumn,
  nextDetail,
  nextPage,
  openDetails,
  openFilterFromHeader,
  openFilterFromMenu,
  pageNumber,
  removeChip,
  rows,
  showAllRows,
  showAllSelected,
  selectAll,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import { openFleetStatus, readDevices, section } from './lib/fleet-status';
import { shot } from './lib/shots';
import { tabUntil } from './lib/keys';

/** The optional columns of the Devices grid. */
const OPTIONAL = [
  'Status',
  'Auto-update expiration',
  'Annotated user',
  'Annotated location',
  'Notes',
];

/** Open the Devices page and wait for its rows. */
async function openDevices(page: Page): Promise<void> {
  await openByNavigation(page, 'Devices');
  await waitForRows(page, 'devices');
}

test.describe('Devices walk', () => {
  test('DV-01 optional columns and a header filter', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);

    for (const name of OPTIONAL) {
      await showColumn(page, name);
      expect(await headerIds(page)).toContain(
        name === 'Status'
          ? 'status'
          : name === 'Auto-update expiration'
            ? 'autoUpdateThrough'
            : name === 'Annotated user'
              ? 'annotatedUser'
              : name === 'Annotated location'
                ? 'annotatedLocation'
                : 'notes',
      );
      await hideColumn(page, name);
      expect(await headerIds(page)).not.toContain(
        name === 'Status'
          ? 'status'
          : name === 'Auto-update expiration'
            ? 'autoUpdateThrough'
            : name === 'Annotated user'
              ? 'annotatedUser'
              : name === 'Annotated location'
                ? 'annotatedLocation'
                : 'notes',
      );
    }
    await showColumn(page, 'Status');
    const before = await statusCounts(page, 'devices');
    await shot(page, 'DV-01', 'columns');

    const popup = await openFilterFromHeader(page, 'status');
    await chooseSetValue(page, 'Disabled');
    await applyFilterPopup(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(2);
    expect((await chips(page)).join(' | ')).toContain('Status · Disabled');
    expect((await statusCounts(page, 'devices')).matching).toBeLessThan(before.matching);
    await shot(page, 'DV-01', 'header-filter');
    await clearFilters(page);
  });

  test('DV-02 a filter of each field type, then Clear filters', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    await showColumn(page, 'Battery');
    await waitForRows(page, 'devices');
    const before = await statusCounts(page, 'devices');
    const firstSerial = (
      await rows(page, 'devices').first().locator('[col-id="serialNumber"]').innerText()
    ).trim();

    // Text.
    let editor = await addFilter(page, 'Serial');
    await editor.getByLabel('Value').fill(firstSerial);
    await applyEditor(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    await expect.poll(async () => (await statusCounts(page, 'devices')).matching).toBe(1);
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);

    // Set.
    editor = await addFilter(page, 'Battery');
    await editor.getByRole('checkbox', { name: 'Normal' }).check();
    await applyEditor(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    expect((await chips(page))[0]).toContain('Battery · ');
    const normal = (await statusCounts(page, 'devices')).matching;
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);

    // Date.
    await showColumn(page, 'Auto-update expiration');
    await waitForRows(page, 'devices');
    const popup = await openFilterFromMenu(page, 'autoUpdateThrough');
    await chooseOperator(page, 'Is empty');
    await applyFilterPopup(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    expect((await chips(page))[0]).toBe('Auto-update expiration is empty');
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);

    // Organization unit.
    editor = await addFilter(page, 'Organization unit');
    await editor.getByRole('checkbox', { name: '/Chrome Devices', exact: true }).check();
    await applyEditor(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    expect((await chips(page))[0]).toContain('Organization unit · ');
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);

    // Clear filters restores the in-district count.
    editor = await addFilter(page, 'Serial');
    await editor.getByLabel('Value').fill(firstSerial);
    await applyEditor(page);
    await expect.poll(async () => (await statusCounts(page, 'devices')).matching).toBe(1);
    await clearFilters(page);
    await expect.poll(async () => (await statusCounts(page, 'devices')).matching, {
      timeout: 60_000,
    }).toBe(before.district);
    expect(normal).toBeGreaterThan(0);
    await shot(page, 'DV-02', 'cleared');
  });

  test('DV-03 details under a filter, Next device, Back to devices', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await chooseOperator(page, 'Contains');
    await popup.getByRole('textbox').first().fill('C');
    await applyFilterPopup(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    const filtered = await statusCounts(page, 'devices');
    const serial = await openDetails(page, 'devices', 0);
    await expect(page.getByRole('heading', { name: serial, exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await nextDetail(page, 'devices');
    await expect(page.getByRole('heading', { name: serial, exact: true })).toHaveCount(0);
    await shot(page, 'DV-03', 'next-device');
    await backToGrid(page, 'devices');
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    expect((await statusCounts(page, 'devices')).matching).toBe(filtered.matching);
    await shot(page, 'DV-03', 'returned');
    await clearFilters(page);
  });

  test('DV-04 each battery class and a device without reports', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openFleetStatus(page);
    await expect(page.locator('div.sections > section.sec')).toHaveCount(7, {
      timeout: 120_000,
    });
    const battery = await section(page, 'Battery');
    await openDevices(page);
    await showColumn(page, 'Battery');
    await waitForRows(page, 'devices');

    for (const row of battery.rows.filter((item) => item.href)) {
      await clearFilters(page).catch(() => undefined);
      const popup = await openFilterFromMenu(page, 'battery');
      const option = row.label === 'No battery report' ? 'No battery report' : row.label;
      await chooseSetValue(page, option);
      await applyFilterPopup(page);
      await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(2);
      expect((await statusCounts(page, 'devices')).matching).toBe(row.count);
      await shot(
        page,
        'DV-04',
        row.label.replace(/[^A-Za-z0-9]+/g, '-'),
      );
    }
    await clearFilters(page).catch(() => undefined);
    // A device without a battery report: the class filter shows its rows.
    const popup = await openFilterFromMenu(page, 'battery');
    await chooseSetValue(page, 'No battery report');
    await applyFilterPopup(page);
    await expect.poll(async () => (await statusCounts(page, 'devices')).matching, {
      timeout: 60_000,
    }).toBe(battery.rows.find((item) => item.label === 'No battery report')!.count);
    await clearFilters(page);
    void popup;
  });

  test('DV-05 loading, no matches, and offline', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);

    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 3000,
      downloadThroughput: 20_000,
      uploadThroughput: 20_000,
    });
    await page
      .getByRole('button', { name: 'Refresh', exact: true })
      .click()
      .catch(() => undefined);
    await page.keyboard.press('Escape');
    await openByNavigation(page, 'Fleet Status');
    await expect(page.getByRole('status').first()).toBeVisible({ timeout: 60_000 });
    await shot(page, 'DV-05', 'loading');
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });

    await openByNavigation(page, 'Devices');
    await waitForRows(page, 'devices');
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await popup.getByRole('textbox').first().fill('no-such-serial-0000');
    await applyFilterPopup(page);
    await expect(
      page.getByRole('heading', { name: 'No devices match these filters' }),
    ).toBeVisible({ timeout: 120_000 });
    await shot(page, 'DV-05', 'no-matches');
    await clearFilters(page);

    await context.setOffline(true);
    await expect
      .poll(
        async () => page.getByText(/Connection unavailable|Cached inventory/).count(),
        { timeout: 120_000 },
      )
      .toBeGreaterThan(0);
    await shot(page, 'DV-05', 'offline');
    await context.setOffline(false);
  });

  test('DV-06 Select All under a filter, change filters, Show All Selected', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await popup.getByRole('textbox').first().fill('C');
    await applyFilterPopup(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    const filtered = await statusCounts(page, 'devices');

    const selected = await selectAll(page);
    expect(selected).toBe(filtered.matching);
    await showAllSelected(page);
    await expect.poll(async () => (await chips(page)).length).toBe(1);
    await showAllRows(page);
    await expect.poll(async () => (await statusCounts(page, 'devices')).matching, {
      timeout: 60_000,
    }).toBe(filtered.matching);
    await shot(page, 'DV-06', 'selection-kept');
    await clearFilters(page);
  });

  test('DV-07 a later page, a device, and the return', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    const first = await pageNumber(page);
    await nextPage(page);
    await expect.poll(async () => pageNumber(page), { timeout: 120_000 }).not.toBe(first);
    const later = await pageNumber(page);
    const serial = await openDetails(page, 'devices', 0);
    await expect(page.getByRole('heading', { name: serial, exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await backToGrid(page, 'devices');
    await expect.poll(async () => pageNumber(page), { timeout: 120_000 }).toBe(later);
    await shot(page, 'DV-07', 'page-kept');
  });

  test('DV-08 group by organization unit, model, and battery class', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    await showColumn(page, 'Battery');
    await waitForRows(page, 'devices');

    for (const [colId, label] of [
      ['orgUnitPath', 'Organization unit'],
      ['model', 'Model'],
      ['battery', 'Battery'],
    ] as const) {
      await page
        .locator(`.ag-header-cell[col-id="${colId}"] .ag-header-cell-menu-button`)
        .dispatchEvent('click');
      await page.getByRole('menuitem', { name: new RegExp(`Group by ${label}`) }).click();
      const groups = page.locator('.ag-row[row-id^="row-group"]');
      await expect(groups.first()).toBeVisible({ timeout: 120_000 });
      const texts = await groups.allInnerTexts();
      expect(texts.length).toBeGreaterThan(0);
      expect(texts.every((text) => /\(\d+\)/.test(text.replace(/\s+/g, ' ')))).toBe(true);
      await shot(page, 'DV-08', label.replace(/\s+/g, '-'));
      // Open the first group and use Next device inside it.
      const expander = groups.first().locator('.lgr-group-expanded, [aria-expanded="false"]');
      if (await expander.count()) await expander.first().click();
      await expect
        .poll(async () => rows(page, 'devices').count(), { timeout: 120_000 })
        .toBeGreaterThan(0);
      const serial = await openDetails(page, 'devices', 0);
      await expect(page.getByRole('heading', { name: serial, exact: true })).toBeVisible({
        timeout: 60_000,
      });
      await nextDetail(page, 'devices');
      await backToGrid(page, 'devices');
      await expect(groups.first()).toBeVisible({ timeout: 120_000 });
    }
  });
});

void cancelEditor;
void tabUntil;
void readDevices;
void applyEditor;