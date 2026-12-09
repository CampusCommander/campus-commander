/**
 * The Devices steps of the review walk: DV-01 to DV-08.
 *
 * Every count comes from the application read of the same step or from the page itself.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './lib/walk-test';
import { environment } from './lib/env';
import { openByNavigation } from './lib/session';
import {
  addFilter,
  applyEditor,
  applyFilterPopup,
  backToGrid,
  cellText,
  chips,
  chooseMenuItem,
  chooseOperator,
  clearFilters,
  columnShown,
  deselectAll,
  groupBy,
  groupRowElements,
  groupRows,
  headerIds,
  headerWidth,
  hideColumn,
  identityValues,
  layoutEntry,
  layoutKeys,
  moveColumn,
  nextDetail,
  nextPage,
  openColumnMenu,
  openDetails,
  openFilterFromHeader,
  openFilterFromMenu,
  openGroup,
  pageNumber,
  removeChip,
  resizeColumn,
  rows,
  selectAll,
  selectGroup,
  selectedTotal,
  selectionScope,
  settleColumns,
  showAllRows,
  showAllSelected,
  showColumn,
  statusCounts,
  stopGrouping,
  waitForRows,
} from './lib/grid';
import {
  openFleetStatus,
  countOf,
  land,
  readDevices,
  section,
  sectionHeadings,
} from './lib/fleet-status';
import { prepareStep } from './lib/preconditions';
import { countDevices } from './lib/queries';
import { shot } from './lib/shots';

/** The optional columns of the Devices grid. */
const OPTIONAL = [
  'Status',
  'Auto-update expiration',
  'Annotated user',
  'Annotated location',
  'Notes',
];

/** The page label of each battery class. */
const BATTERY_CLASSES = [
  ['normal', 'Normal'],
  ['replaceSoon', 'Replace soon'],
  ['replaceNow', 'Replace now'],
  ['noReport', 'No battery report'],
  ['unavailable', 'Unavailable'],
] as const;

/** The application count of one group key, or null for a key with no predicate. */
async function groupCount(
  page: Page,
  colId: string,
  label: string,
): Promise<number | null> {
  if (colId === 'orgUnitPath' && label.startsWith('/'))
    return countDevices(page, [
      { field: 'orgUnitPath', operator: 'in', values: [label] },
    ]);
  if (colId === 'model')
    return countDevices(page, [
      { field: 'model', operator: 'equals', value: label },
    ]);
  if (colId === 'battery') {
    const entry = BATTERY_CLASSES.find(([, name]) => name === label);
    if (entry)
      return countDevices(page, [
        { field: 'battery', operator: 'is', values: [entry[0]] },
      ]);
  }
  // A blank key has no predicate of its own. The selection count still proves its count.
  return null;
}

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
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
    await openDevices(page);
    await showColumn(page, 'Battery');
    await waitForRows(page, 'devices');
    const before = await statusCounts(page, 'devices');
    const answer = await readDevices(page);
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
    await removeChipAndWait(page, before.matching);

    // Set. The expected count is the application count of the class.
    editor = await addFilter(page, 'Battery');
    await editor.getByRole('checkbox', { name: 'Normal' }).check();
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toContain('Battery · ');
    const normal = answer.battery?.['normal'] ?? 0;
    expect(normal).toBeGreaterThan(0);
    const batteryQuery = await countDevices(page, [
      { field: 'battery', operator: 'is', values: ['normal'] },
    ]);
    expect(batteryQuery).toBeGreaterThan(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(batteryQuery);
    await removeChipAndWait(page, before.matching);

    // Date. Is empty answers the class without an expiration.
    await showColumn(page, 'Auto-update expiration');
    await waitForRows(page, 'devices');
    await openFilterFromMenu(page, 'autoUpdateThrough');
    await chooseOperator(page, 'Is empty');
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toBe('Auto-update expiration is empty');
    const noData = await countDevices(page, [
      { field: 'autoUpdateThrough', operator: 'isEmpty' },
    ]);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(noData);
    await removeChipAndWait(page, before.matching);

    // Organization unit. The expected count is the application count of the unit.
    editor = await addFilter(page, 'Organization unit');
    await editor
      .getByRole('checkbox', { name: 'Chrome Devices', exact: true })
      .check();
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await chips(page))[0]).toContain('Organization unit · ');
    const unitPaths = (answer.orgUnits?.rows ?? [])
      .map((row) => row.path)
      .filter(
        (path) =>
          path === '/Chrome Devices' || path.startsWith('/Chrome Devices/'),
      );
    expect(unitPaths.length).toBeGreaterThan(0);
    // The chip names the units that the filter query covers; the answer is a count, not a list.
    expect((await chips(page))[0]).toMatch(
      /^Organization unit · [\d,]+ units$/,
    );
    // The filter applies one path per unit of the subtree; the answer is that same query.
    const unitQuery = await countDevices(page, [
      { field: 'orgUnitPath', operator: 'in', values: unitPaths },
    ]);
    expect(unitQuery).toBeGreaterThan(0);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(unitQuery);
    await removeChipAndWait(page, before.matching);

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
    await shot(page, 'DV-02', 'cleared');
  });

  test('DV-03 details under a filter, Next device, Back to devices', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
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
    const chip = (await chips(page))[0]!;

    // A later page is the nondefault position that the return must keep.
    const first = await pageNumber(page);
    await nextPage(page);
    await expect
      .poll(async () => pageNumber(page), { timeout: 120_000 })
      .not.toBe(first);
    const position = await pageNumber(page);
    const anchor = await cellText(page, 'devices', 0, 'serialNumber');
    const serial = await openDetails(page, 'devices', 0);
    expect(serial).toBe(anchor);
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
      .poll(async () => (await chips(page)).join(' | '), { timeout: 60_000 })
      .toBe(chip);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(filtered.matching);
    await expect
      .poll(async () => pageNumber(page), { timeout: 120_000 })
      .toBe(position);
    await expect
      .poll(async () => cellText(page, 'devices', 0, 'serialNumber'), {
        timeout: 120_000,
      })
      .toBe(anchor);
    await shot(page, 'DV-03', 'returned');
    await clearFilters(page);
  });

  test('DV-04 each battery class and a device without reports', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openFleetStatus(page);
    await expect
      .poll(async () => (await sectionHeadings(page)).includes('Battery'), {
        timeout: 120_000,
      })
      .toBe(true);
    const answer = await readDevices(page);
    const battery = await section(page, 'Battery');
    await shot(page, 'DV-04', 'battery-section');

    for (const [key, label] of BATTERY_CLASSES) {
      const expected = answer.battery?.[key] ?? 0;
      const row = battery.rows.find((item) => item.label === label);
      expect(row, `The Battery section holds no ${label} row.`).toBeDefined();
      expect(row!.count, `${label} count`).toBe(expected);
      if (expected === 0) {
        expect(row!.href, `${label} link of a zero row`).toBeNull();
        continue;
      }
      await openFleetStatus(page);
      await expect
        .poll(async () => (await sectionHeadings(page)).includes('Battery'), {
          timeout: 120_000,
        })
        .toBe(true);
      const count = await countOf(page, 'Battery', label);
      await land(page, 'Battery', label);
      await expect(
        page.getByRole('heading', { name: 'Devices', level: 1 }),
      ).toBeVisible({
        timeout: 120_000,
      });
      await expect
        .poll(async () => (await chips(page)).join(' | '), { timeout: 120_000 })
        .toContain(`Battery · ${label}`);
      await expect
        .poll(async () => (await statusCounts(page, 'devices')).matching, {
          timeout: 120_000,
        })
        .toBe(count);
      // Every row that answers the filter carries the class in its Battery cell.
      await showColumn(page, 'Battery');
      const cells = await page
        .locator('.ag-row .ag-cell[col-id="battery"]')
        .allInnerTexts();
      expect(cells.length).toBeGreaterThan(0);
      for (const cell of cells)
        expect(
          cell.replace(/\s+/g, ' ').trim(),
          `A ${label} landing holds another class.`,
        ).toBe(label);
      if (label === 'No battery report') {
        await openDetails(page, 'devices', 0);
        await expect(
          page.getByRole('heading', { name: 'No battery report' }),
        ).toBeVisible({ timeout: 60_000 });
        await expect(
          page.getByText(
            'Google has not reported battery data for this device.',
          ),
        ).toBeVisible();
        await backToGrid(page, 'devices');
        await waitForRows(page, 'devices');
      }
      await shot(page, 'DV-04', label.replace(/[^A-Za-z0-9]+/g, '-'));
      await clearFilters(page);
    }
  });

  test('DV-05 loading, no matches, and offline', async ({ page, context }) => {
    const env = environment();
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
    await openDevices(page);
    const before = await statusCounts(page, 'devices');
    const popup = await openFilterFromHeader(page, 'serialNumber');
    await popup.getByRole('textbox').first().fill('C');
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    // The footer keeps the previous query until the filtered one lands.
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .not.toBe(before.matching);
    const filtered = await statusCounts(page, 'devices');

    // Select All applies to the query on screen.
    const selected = await selectAll(page, filtered.matching);
    expect(selected).toBe(filtered.matching);
    await shot(page, 'DV-06', 'select-all');

    // The filter moves to another letter after the selection is made.
    await removeChip(page, (await chips(page))[0]!);
    const again = await openFilterFromHeader(page, 'serialNumber');
    await chooseOperator(page, 'Contains');
    await again.getByRole('textbox').first().fill('A');
    await applyFilterPopup(page);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(1);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .not.toBe(filtered.matching);
    expect(await selectedTotal(page)).toBe(selected);
    await expect(
      page.getByRole('button', { name: `Show All Selected (${selected})` }),
    ).toBeVisible();
    await showAllSelected(page, selected);
    // The view answers the selected rows while the toolbar keeps the later filter.
    await waitForRows(page, 'devices');
    expect(await selectionScope(page)).toContain('Serial contains: C');
    expect((await chips(page)).join(' | ')).toContain('A');
    const shown = await rows(page, 'devices')
      .locator('.ag-cell[col-id="serialNumber"]')
      .allInnerTexts();
    expect(shown.length).toBeGreaterThan(0);
    for (const serial of shown) expect(serial.toUpperCase()).toContain('C');
    await shot(page, 'DV-06', 'selection-kept');
    await showAllRows(page, 'devices');
    expect(await selectedTotal(page)).toBe(selected);
    await clearFilters(page);
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 60_000,
      })
      .toBe(before.matching);
  });

  test('DV-07 a later page, a device, and the return', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
    await openDevices(page);
    await showColumn(page, 'Battery');
    await waitForRows(page, 'devices');

    for (const [colId, label] of [
      ['orgUnitPath', 'Organization unit'],
      ['model', 'Model'],
      ['battery', 'Battery'],
    ] as const) {
      await groupBy(page, colId, label);
      await expect
        .poll(async () => (await groupRows(page)).length, { timeout: 120_000 })
        .toBeGreaterThan(0);
      const groups = await groupRows(page);
      for (const group of groups)
        expect(
          group.count,
          `The group ${group.label} holds no count.`,
        ).toBeGreaterThan(0);
      // The first group count equals the application count of the same key.
      const first = groups[0]!;
      const expected = await groupCount(page, colId, first.label);
      if (expected !== null)
        expect(
          first.count,
          `The ${label} group ${first.label} does not equal its application count.`,
        ).toBe(expected);
      await shot(page, 'DV-08', label.replace(/\s+/g, '-'));

      // Open the first group, select it, and step to its second device.
      await openGroup(page, 0);
      const selected = await selectGroup(page, 0, first.count);
      expect(selected, `The ${label} group selection count`).toBe(first.count);
      const identities = await identityValues(page, 'devices');
      expect(identities.length).toBeGreaterThan(1);
      const serial = await openDetails(page, 'devices', 0);
      expect(serial).toBe(identities[0]);
      await expect(
        page.getByRole('heading', { name: serial, exact: true }),
      ).toBeVisible({
        timeout: 60_000,
      });
      await nextDetail(page, 'devices');
      await expect(
        page.getByRole('heading', { name: identities[1]!, exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await backToGrid(page, 'devices');
      await expect
        .poll(async () => groupRowElements(page).count(), { timeout: 120_000 })
        .toBeGreaterThan(0);
      await deselectAll(page);
      await stopGrouping(page, colId, label);
    }
  });
  test('DV-09 column settings survive a reload, and Reset Columns clears them', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openDevices(page);
    expect(
      await layoutKeys(page),
      'This stack holds a saved grid layout. Restart the mock stack for DV-09.',
    ).toEqual([]);

    try {
      // The first load draws the definition layout.
      expect(await columnShown(page, 'Battery')).toBe(true);
      expect(await columnShown(page, 'Auto-update expiration')).toBe(false);

      // Hide one shown column, show one optional column, move it, and widen it.
      await hideColumn(page, 'Battery');
      await showColumn(page, 'Auto-update expiration');
      const definitionWidth = await headerWidth(
        page,
        'devices',
        'autoUpdateThrough',
      );
      await moveColumn(page, 'Auto-update expiration', 'up');
      await settleColumns(page);
      await resizeColumn(page, 'devices', 'autoUpdateThrough', 40);
      await expect
        .poll(async () => headerWidth(page, 'devices', 'autoUpdateThrough'), {
          timeout: 60_000,
        })
        .toBeGreaterThan(definitionWidth);
      const changedWidth = await headerWidth(
        page,
        'devices',
        'autoUpdateThrough',
      );

      // The entry holds the four changes, after the 300 ms save.
      await expect
        .poll(
          async () => {
            const stored = await layoutEntry(page, 'devices');
            const moved = stored?.columns.find(
              (column) => column.colId === 'autoUpdateThrough',
            );
            const hidden = stored?.columns.find(
              (column) => column.colId === 'battery',
            );
            return `${moved?.hide}:${moved?.width}:${hidden?.hide}`;
          },
          {
            timeout: 60_000,
          },
        )
        .toBe(`false:${changedWidth}:true`);
      const saved = await layoutEntry(page, 'devices');
      expect(saved?.version).toBe(1);
      expect(
        saved?.columns.find((column) => column.colId === 'battery'),
      ).toMatchObject({ hide: true });
      expect(
        saved?.columns.find((column) => column.colId === 'autoUpdateThrough'),
      ).toMatchObject({ hide: false, width: changedWidth });
      const changedOrder = await headerIds(page);
      expect(changedOrder.indexOf('autoUpdateThrough')).toBeGreaterThanOrEqual(
        0,
      );
      expect(changedOrder.indexOf('autoUpdateThrough')).toBeLessThan(
        changedOrder.indexOf('model'),
      );

      // The reload draws the saved layout.
      await page.reload();
      await waitForRows(page, 'devices');
      expect(await columnShown(page, 'Battery')).toBe(false);
      expect(await columnShown(page, 'Auto-update expiration')).toBe(true);
      expect(await headerWidth(page, 'devices', 'autoUpdateThrough')).toBe(
        changedWidth,
      );
      const reloadedOrder = await headerIds(page);
      expect(reloadedOrder.indexOf('autoUpdateThrough')).toBeGreaterThanOrEqual(
        0,
      );
      expect(reloadedOrder.indexOf('autoUpdateThrough')).toBeLessThan(
        reloadedOrder.indexOf('model'),
      );
      await shot(page, 'DV-09', 'reloaded');

      // Reset Columns returns the definition layout and removes the entry.
      await openColumnMenu(page, 'model');
      await chooseMenuItem(page, 'Reset Columns');
      await expect
        .poll(async () => layoutEntry(page, 'devices'), { timeout: 60_000 })
        .toBeNull();
      await settleColumns(page);
      expect(await columnShown(page, 'Battery')).toBe(true);
      expect(await columnShown(page, 'Auto-update expiration')).toBe(false);

      // The next load draws the definition layout.
      await page.reload();
      await waitForRows(page, 'devices');
      expect(await layoutEntry(page, 'devices')).toBeNull();
      expect(await columnShown(page, 'Battery')).toBe(true);
      await shot(page, 'DV-09', 'reset');
    } finally {
      // The next step opens with this browser profile.
      if (await layoutEntry(page, 'devices')) {
        await openColumnMenu(page, 'model');
        await chooseMenuItem(page, 'Reset Columns');
        await expect
          .poll(async () => layoutEntry(page, 'devices'), { timeout: 60_000 })
          .toBeNull();
      }
      expect(
        await layoutKeys(page),
        'DV-09 left a saved layout in this browser profile.',
      ).toEqual([]);
    }
  });
});

/** Remove one chip and wait for the unfiltered count. */
async function removeChipAndWait(page: Page, expected: number): Promise<void> {
  const chip = (await chips(page))[0];
  if (!chip) throw new Error('The filter bar holds no chip to remove.');
  await removeChip(page, chip);
  await expect.poll(async () => (await chips(page)).length).toBe(0);
  await expect
    .poll(async () => (await statusCounts(page, 'devices')).matching, {
      timeout: 120_000,
    })
    .toBe(expected);
}
