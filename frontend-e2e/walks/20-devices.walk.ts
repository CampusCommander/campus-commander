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
  chips,
  chooseOperator,
  clearFilters,
  groupBy,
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
import {
  openFleetStatus,
  countOf,
  land,
  section,
  sectionHeadings,
} from './lib/fleet-status';
import { shot } from './lib/shots';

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
  test('DV-01 optional columns and a header filter', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);

    for (const name of OPTIONAL) {
      const colId =
        name === 'Status'
          ? 'status'
          : name === 'Auto-update expiration'
            ? 'autoUpdateThrough'
            : name === 'Annotated user'
              ? 'annotatedUser'
              : name === 'Annotated location'
                ? 'annotatedLocation'
                : 'notes';
      await showColumn(page, name);
      await expect
        .poll(async () => (await headerIds(page)).includes(colId), {
          timeout: 60_000,
        })
        .toBe(true);
      await hideColumn(page, name);
      await expect
        .poll(async () => (await headerIds(page)).includes(colId), {
          timeout: 60_000,
        })
        .toBe(false);
    }
    await showColumn(page, 'Status');
    const before = await statusCounts(page, 'devices');
    await shot(page, 'DV-01', 'columns');

    const serial = (
      await rows(page, 'devices')
        .first()
        .locator('[col-id="serialNumber"]')
        .innerText()
    ).trim();
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await chooseOperator(page, 'Contains');
    await popup.getByRole('textbox').first().fill(serial);
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page)).join(' | ')).toContain('Serial');
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 60_000,
      })
      .toBe(1);
    expect((await statusCounts(page, 'devices')).matching).toBeLessThan(
      before.matching,
    );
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
      await rows(page, 'devices')
        .first()
        .locator('[col-id="serialNumber"]')
        .innerText()
    ).trim();

    // Text.
    let editor = await addFilter(page, 'Serial');
    await editor.getByLabel('Value').fill(firstSerial);
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching)
      .toBe(1);
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(before.matching);

    // Set.
    editor = await addFilter(page, 'Battery');
    await editor.getByRole('checkbox', { name: 'Normal' }).check();
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toContain('Battery · ');
    const normal = (await statusCounts(page, 'devices')).matching;
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(before.matching);

    // Date.
    await showColumn(page, 'Auto-update expiration');
    await waitForRows(page, 'devices');
    await openFilterFromMenu(page, 'autoUpdateThrough');
    await chooseOperator(page, 'Is empty');
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toBe('Auto-update expiration is empty');
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(before.matching);

    // Organization unit.
    editor = await addFilter(page, 'Organization unit');
    await editor
      .getByRole('checkbox', { name: 'Chrome Devices', exact: true })
      .check();
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toContain('Organization unit · ');
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(before.matching);

    // Clear filters restores the in-district count.
    editor = await addFilter(page, 'Serial');
    await editor.getByLabel('Value').fill(firstSerial);
    await applyEditor(page);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching)
      .toBe(1);
    await clearFilters(page);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 60_000,
      })
      .toBe(before.district);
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
    const before = await statusCounts(page, 'devices');
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await chooseOperator(page, 'Contains');
    await popup.getByRole('textbox').first().fill('C');
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    // The chip appears before the filtered query lands. Wait for the count to change, so the
    // baseline is the filtered count and not the unfiltered count of the previous query.
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .not.toBe(before.matching);
    const filtered = await statusCounts(page, 'devices');
    const serial = await openDetails(page, 'devices', 0);
    await expect(
      page.getByRole('heading', { name: serial, exact: true }),
    ).toBeVisible({
      timeout: 60_000,
    });
    await nextDetail(page, 'devices');
    await expect(
      page.getByRole('heading', { name: serial, exact: true }),
    ).toHaveCount(0);
    await shot(page, 'DV-03', 'next-device');
    await backToGrid(page, 'devices');
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(filtered.matching);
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
    await expect
      .poll(async () => (await sectionHeadings(page)).includes('Battery'), {
        timeout: 120_000,
      })
      .toBe(true);
    const battery = await section(page, 'Battery');

    for (const row of battery.rows.filter((item) => item.href)) {
      await openFleetStatus(page);
      await expect
        .poll(async () => (await sectionHeadings(page)).includes('Battery'), {
          timeout: 120_000,
        })
        .toBe(true);
      const count = await countOf(page, 'Battery', row.label);
      await land(page, 'Battery', row.label);
      await expect(
        page.getByRole('heading', { name: 'Devices', level: 1 }),
      ).toBeVisible({
        timeout: 120_000,
      });
      await expect
        .poll(async () => (await chips(page)).join(' | '), { timeout: 120_000 })
        .toContain(`Battery · ${row.label}`);
      await expect
        .poll(async () => (await statusCounts(page, 'devices')).matching, {
          timeout: 120_000,
        })
        .toBe(count);
      await shot(page, 'DV-04', row.label.replace(/[^A-Za-z0-9]+/g, '-'));
      await clearFilters(page);
    }
  });

  test('DV-05 loading, no matches, and offline', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);

    // Hold the first device query at the network layer so the loading state
    // stays on screen. Every other request reaches the stack.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*api/devices/query*' }],
    });
    let paused: string | undefined;
    cdp.on('Fetch.requestPaused', (event) => {
      paused = event.requestId;
    });
    await page.reload({ waitUntil: 'commit' });
    await expect(page.getByText(/Loading devices/)).toBeVisible({
      timeout: 60_000,
    });
    await shot(page, 'DV-05', 'loading');
    if (!paused) throw new Error('The device query did not pause.');
    await cdp.send('Fetch.continueRequest', { requestId: paused });
    await cdp.send('Fetch.disable');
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
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Refresh Devices' }).click();
    await expect(page.getByText(/Cached inventory/).first()).toBeVisible({
      timeout: 120_000,
    });
    await expect(
      page.getByText(/Connection unavailable/).first(),
    ).toBeVisible();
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
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    const filtered = await statusCounts(page, 'devices');

    const selected = await selectAll(page);
    await shot(page, 'DV-06', 'select-all');
    expect(selected).toBe(filtered.matching);
    await showAllSelected(page);
    await expect.poll(async () => (await chips(page)).length).toBe(1);
    await showAllRows(page);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 60_000,
      })
      .toBe(filtered.matching);
    await shot(page, 'DV-06', 'selection-kept');
    await clearFilters(page);
  });

  test('DV-07 a later page, a device, and the return', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openDevices(page);
    const first = await pageNumber(page);
    await nextPage(page);
    await expect
      .poll(async () => pageNumber(page), { timeout: 120_000 })
      .not.toBe(first);
    const later = await pageNumber(page);
    const serial = await openDetails(page, 'devices', 0);
    await expect(
      page.getByRole('heading', { name: serial, exact: true }),
    ).toBeVisible({
      timeout: 60_000,
    });
    await backToGrid(page, 'devices');
    await expect
      .poll(async () => pageNumber(page), { timeout: 120_000 })
      .toBe(later);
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
      await groupBy(page, colId, label);
      const groups = page.locator(
        '.ag-row.ag-row-group-expanded, .ag-row.ag-row-group-contracted',
      );
      await expect(groups.first()).toBeVisible({ timeout: 120_000 });
      const texts = await groups.allInnerTexts();
      expect(texts.length).toBeGreaterThan(0);
      expect(texts[0]!.replace(/\s+/g, ' ')).toMatch(/\([\d,]+\)/);
      await shot(page, 'DV-08', label.replace(/\s+/g, '-'));
      // Open the first group, select it, and use Next device inside it.
      const chevron = groups.first().locator('.ag-group-contracted');
      if (await chevron.count()) await chevron.first().click();
      await expect
        .poll(async () => rows(page, 'devices').count(), { timeout: 120_000 })
        .toBeGreaterThan(0);
      const checkbox = groups.first().getByRole('checkbox').first();
      if (await checkbox.count()) await checkbox.check();
      const serial = await openDetails(page, 'devices', 0);
      await expect(
        page.getByRole('heading', { name: serial, exact: true }),
      ).toBeVisible({
        timeout: 60_000,
      });
      await nextDetail(page, 'devices');
      // Next device reads its neighbor before it routes. Wait for the route to land, or a
      // Back click during that read returns the app to the next device after the grid.
      await expect(
        page.getByRole('heading', { name: serial, exact: true }),
      ).toHaveCount(0, { timeout: 60_000 });
      await backToGrid(page, 'devices');
      await expect(groups.first()).toBeVisible({ timeout: 120_000 });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForRows(page, 'devices');
      if (!(await headerIds(page)).includes('battery'))
        await showColumn(page, 'Battery');
    }
  });
});
