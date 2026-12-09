/**
 * The Devices and Users grids of the walk.
 *
 * Roles and labels come first. A class selector appears only where the grid draws no role: the
 * row, the cell, the column menu button, and the header filter button. Those selectors are the
 * proven ones of `frontend-e2e/src/grid-column-filter.spec.ts` and
 * `frontend-e2e/src/device-grid-review.spec.ts`.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { displayOrder } from './order';
import { tabUntil } from './keys';

/** The entity of one grid. */
export type Entity = 'devices' | 'users';

/** The identity column of one entity. */
export function identityColumn(
  entity: Entity,
): 'serialNumber' | 'primaryEmail' {
  return entity === 'devices' ? 'serialNumber' : 'primaryEmail';
}

/** One count line of the status bar. */
export interface StatusCounts {
  matching: number;
  district: number;
  line: string;
}

/** Read one number of the application, so no count of the walkthrough enters a file. */
export function toNumber(text: string): number {
  return Number(text.replace(/[^0-9]/g, ''));
}

/** The grid row of one entity. A pinned row carries no identity cell. */
export function rows(page: Page, entity: Entity): Locator {
  return page.locator(
    `.ag-row:has([col-id="${identityColumn(entity)}"]):not(.ag-row-group-expanded):not(.ag-row-group-contracted)`,
  );
}

/** The first data row of the grid, once the grid answers. */
export async function waitForRows(page: Page, entity: Entity): Promise<void> {
  await expect(rows(page, entity).first()).toBeVisible({ timeout: 300_000 });
}

/**
 * Answer the `row-index` of one data row.
 *
 * A grid with pinned columns draws one row element for each viewport. The cell of a column
 * exists in one of those elements, so a cell lookup starts from this stable index.
 */
async function rowIndexOf(
  page: Page,
  entity: Entity,
  rowIndex: number,
): Promise<string> {
  const row = rows(page, entity).nth(rowIndex);
  const value = await row.getAttribute('row-index');
  if (value === null)
    throw new Error(`The ${entity} grid holds no row at index ${rowIndex}.`);
  return value;
}

/** The text of one cell of one row. */
export async function cellText(
  page: Page,
  entity: Entity,
  rowIndex: number,
  colId: string,
): Promise<string> {
  const index = await rowIndexOf(page, entity, rowIndex);
  const cell = page
    .locator(`.ag-row[row-index="${index}"] .ag-cell[col-id="${colId}"]`)
    .first();
  if (!(await cell.count())) return '';
  const value = cell.locator('.device-cell-value');
  if (await value.count()) return (await value.innerText()).trim();
  return (await cell.innerText()).trim();
}

/** The number of grid rows whose identity cell reads one value. */
export async function identityRows(
  page: Page,
  entity: Entity,
  value: string,
): Promise<number> {
  return page
    .locator(`.ag-row .ag-cell[col-id="${identityColumn(entity)}"]`)
    .evaluateAll(
      (cells, expected) =>
        cells.filter(
          (cell) =>
            (cell.textContent ?? '').replace(/\s+/g, ' ').trim() === expected,
        ).length,
      value,
    );
}

/**
 * The headers of the grid, in displayed order.
 *
 * The DOM order of a header cell can differ from the order on the screen, so each cell carries
 * its `aria-colindex` and its left edge. The displayed order decides every assertion.
 */
export async function headers(
  page: Page,
): Promise<{ colId: string; text: string }[]> {
  const cells = await page.evaluate(() =>
    [...document.querySelectorAll('.ag-header-cell')].map(
      (header, domIndex) => {
        const index = header.getAttribute('aria-colindex');
        return {
          colId: header.getAttribute('col-id') ?? '',
          text: (
            header.querySelector('.ag-header-cell-text')?.textContent ?? ''
          )
            .replace(/\s+/g, ' ')
            .trim(),
          ariaColIndex: index === null ? null : Number(index),
          left: Math.round(header.getBoundingClientRect().left),
          domIndex,
        };
      },
    ),
  );
  return displayOrder(cells).map(({ colId, text }) => ({ colId, text }));
}

/** Answer the column IDs of the grid, in displayed order. */
export async function headerIds(page: Page): Promise<string[]> {
  return (await headers(page)).map((header) => header.colId);
}

/** Open the Columns side bar. */
export async function openColumnsPanel(page: Page): Promise<Locator> {
  const tab = page.getByRole('tab', { name: 'Columns', exact: true });
  const panel = page.locator('#lgr-side-bar-columns-panel');
  if (!(await panel.isVisible().catch(() => false))) await tab.click();
  await expect(panel).toBeVisible();
  return panel;
}

/** Close the Columns side bar. */
export async function closeColumnsPanel(page: Page): Promise<void> {
  const tab = page.getByRole('tab', { name: 'Columns', exact: true });
  const panel = page.locator('#lgr-side-bar-columns-panel');
  if (await panel.isVisible().catch(() => false)) await tab.click();
  await expect(panel).toBeHidden();
}

/** Show one optional column from the Columns side bar, then close the panel. */
export async function showColumn(page: Page, name: string): Promise<void> {
  const panel = await openColumnsPanel(page);
  const box = panel.getByRole('checkbox', { name: `Show ${name}` });
  if (!(await box.isChecked())) await box.check();
  await expect(box).toBeChecked();
  await closeColumnsPanel(page);
}

/** Hide one optional column from the Columns side bar, then close the panel. */
export async function hideColumn(page: Page, name: string): Promise<void> {
  const panel = await openColumnsPanel(page);
  const box = panel.getByRole('checkbox', { name: `Show ${name}` });
  if (await box.isChecked()) await box.uncheck();
  await expect(box).not.toBeChecked();
  await closeColumnsPanel(page);
}

/** Answer whether the Columns side bar lists a column as shown. */
export async function columnShown(page: Page, name: string): Promise<boolean> {
  const panel = await openColumnsPanel(page);
  const checked = await panel
    .getByRole('checkbox', { name: `Show ${name}` })
    .isChecked();
  await closeColumnsPanel(page);
  return checked;
}

/** Open the column menu (the three dots) of one column. */
export async function openColumnMenu(page: Page, colId: string): Promise<void> {
  await page
    .locator(`.ag-header-cell[col-id="${colId}"] .ag-header-cell-menu-button`)
    .dispatchEvent('click');
  await expect(page.getByRole('menuitem').first()).toBeVisible();
}

/** Choose one item of the open column menu. */
export async function chooseMenuItem(
  page: Page,
  name: string | RegExp,
): Promise<void> {
  await page.getByRole('menuitem', { name }).click();
}

/** Open the filter popup of one column through its column menu. */
export async function openFilterFromMenu(
  page: Page,
  colId: string,
): Promise<Locator> {
  await openColumnMenu(page, colId);
  await chooseMenuItem(page, 'Filter');
  return filterPopup(page);
}

/** Open the filter popup of one column through its header filter button. */
export async function openFilterFromHeader(
  page: Page,
  colId: string,
): Promise<Locator> {
  await page
    .locator(`.ag-header-cell[col-id="${colId}"] .ag-header-cell-filter-button`)
    .dispatchEvent('click');
  return filterPopup(page);
}

/** The filter popup of the grid. */
export function filterPopup(page: Page): Locator {
  return page.locator('.ag-menu.ag-filter-menu');
}

/** Choose one operator of the open filter popup. */
export async function chooseOperator(page: Page, label: string): Promise<void> {
  const popup = filterPopup(page);
  await popup.getByRole('combobox', { name: 'Filtering operator' }).click();
  await page.getByRole('option', { name: label, exact: true }).click();
}

/** Type a value into the open filter popup. */
export async function typeFilterValue(
  page: Page,
  value: string,
): Promise<void> {
  const popup = filterPopup(page);
  const input = popup.getByRole('textbox').first();
  await input.fill(value);
}

/** Choose one value of an open set filter popup. */
export async function chooseSetValue(page: Page, label: string): Promise<void> {
  const popup = filterPopup(page);
  await popup.getByText(label, { exact: true }).click();
}

/** Apply the open filter popup. */
export async function applyFilterPopup(page: Page): Promise<void> {
  const popup = filterPopup(page);
  await popup.locator('.ag-filter-apply-panel-apply-button').click();
  await expect(popup).toBeHidden();
}

/** Reset the open filter popup and close it. */
export async function resetFilterPopup(page: Page): Promise<void> {
  const popup = filterPopup(page);
  await popup.getByRole('button', { name: 'Reset' }).click();
  if (await popup.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
  }
  await expect(popup).toBeHidden();
}

/** The chips above the grid, in order. */
export async function chips(page: Page): Promise<string[]> {
  return (await page.locator('.chip .chip-body').allInnerTexts()).map((text) =>
    text.replace(/\s+/g, ' ').trim(),
  );
}

/** Wait until the chips read exactly the expected labels. */
export async function expectChips(
  page: Page,
  expected: readonly string[],
): Promise<void> {
  await expect
    .poll(async () => (await chips(page)).join(' | '), { timeout: 60_000 })
    .toBe(expected.join(' | '));
}

/** Remove one chip by its label. */
export async function removeChip(page: Page, label: string): Promise<void> {
  await page
    .getByRole('button', { name: `Remove filter ${label}`, exact: true })
    .click();
}

/** Open the editor of one chip by its label. */
export async function openChip(page: Page, label: string): Promise<Locator> {
  await page.getByRole('button', { name: label, exact: true }).first().click();
  return filterEditor(page);
}

/** The chip editor of the page. */
export function filterEditor(page: Page): Locator {
  return page.locator(
    'app-device-filter [role="dialog"], app-user-filter [role="dialog"]',
  );
}

/** Open the chip editor from Add a filter, then choose one field. */
export async function addFilter(page: Page, field: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Add a filter' }).click();
  const combobox = page.getByRole('combobox', { name: 'Filter field' });
  await combobox.fill(field);
  await page.getByRole('option', { name: field, exact: true }).click();
  return filterEditor(page);
}

/** Apply the open chip editor. */
export async function applyEditor(page: Page): Promise<void> {
  const editor = filterEditor(page);
  await editor.getByRole('button', { name: 'Apply' }).click();
  await expect(editor).toBeHidden();
}

/** Cancel the open chip editor. */
export async function cancelEditor(page: Page): Promise<void> {
  const editor = filterEditor(page);
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toBeHidden();
}

/** Clear every filter of the grid. */
export async function clearFilters(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect.poll(async () => (await chips(page)).length).toBe(0);
}

/** Read the status bar counts of one entity. */
export async function statusCounts(
  page: Page,
  entity: Entity,
): Promise<StatusCounts> {
  const noun = entity === 'devices' ? 'devices?' : 'users?';
  const line = page
    .getByText(new RegExp(`matching ${noun} · [\\d,]+ in district`))
    .filter({ visible: true })
    .first();
  await expect(line).toBeVisible({ timeout: 120_000 });
  const text = (await line.innerText()).replace(/\s+/g, ' ').trim();
  const found = text.match(
    /([\d,]+) matching (?:device|devices|user|users) · ([\d,]+) in district/,
  );
  if (!found)
    throw new Error(`The status bar does not read its counts: ${text}`);
  return {
    matching: toNumber(found[1]!),
    district: toNumber(found[2]!),
    line: text,
  };
}

/** Select every row of the current query with the Select All button. */
export async function selectAll(page: Page, expected: number): Promise<number> {
  const button = page.getByRole('button', { name: /^Select All \([\d,]+\)$/ });
  // The button names the last loaded query. Wait for that query before its count is read, so the
  // selection lands on the rows of the filter rather than the rows of the page before it.
  await expect
    .poll(async () => toNumber(await button.innerText()), { timeout: 120_000 })
    .toBe(expected);
  const count = toNumber(await button.innerText());
  await button.click();
  await expect
    .poll(async () => selectedTotal(page), { timeout: 120_000 })
    .toBe(count);
  return count;
}

/** Answer the Total Selected count of the selection footer. */
export async function selectedTotal(page: Page): Promise<number> {
  const total = page
    .locator('.lgr-ssrm-selection-footer__total')
    .filter({ visible: true })
    .first();
  await expect(total).toContainText('Total Selected:', { timeout: 120_000 });
  return toNumber(await total.innerText());
}

/** Answer the selection scope line of the status bar. */
export async function selectionScope(page: Page): Promise<string> {
  const scope = page
    .locator('.status p')
    .filter({ hasText: 'Selected by filter:' })
    .first();
  return (await scope.innerText()).replace(/\s+/g, ' ').trim();
}

/**
 * Show only the selected rows, and wait for the footer to hold the selected count.
 *
 * The status bar keeps the count of the toolbar filter. The view answers the selected rows, so
 * the step proves the view through the footer, the scope line, and the visible rows.
 */
export async function showAllSelected(
  page: Page,
  expected: number,
): Promise<void> {
  await page
    .getByRole('button', { name: /^Show All Selected \([\d,]+\)$/ })
    .click();
  await expect(
    page.getByRole('button', { name: 'Show All Records', exact: true }),
  ).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(async () => selectedTotal(page), { timeout: 120_000 })
    .toBe(expected);
}

/** Turn Show All Selected off, and wait for the full query to return. */
export async function showAllRows(page: Page, entity: Entity): Promise<void> {
  const back = page.getByRole('button', {
    name: 'Show All Records',
    exact: true,
  });
  if (await back.isVisible().catch(() => false)) await back.click();
  await expect(
    page.getByRole('button', { name: /^Show All Selected \([\d,]+\)$/ }),
  ).toBeVisible({ timeout: 120_000 });
}

/** Clear the selection of the tab. */
export async function deselectAll(page: Page): Promise<void> {
  if ((await selectedTotal(page)) === 0) return;
  await page.getByRole('button', { name: 'Deselect All', exact: true }).click();
  await expect
    .poll(async () => selectedTotal(page), { timeout: 120_000 })
    .toBe(0);
}

/** Move the grid to the next page. */
export async function nextPage(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: 'Next Page', exact: true })
    .first()
    .click();
}

/** Answer the page number of the grid, in the form that its pager shows. */
export async function pageNumber(page: Page): Promise<string> {
  const field = page.locator('[aria-label^="Page number"]').first();
  const label = (await field.getAttribute('aria-label')) ?? '';
  return label.replace('Page number, ', '');
}

/** Open the details of one row through its details button. */
export async function openDetails(
  page: Page,
  entity: Entity,
  rowIndex = 0,
): Promise<string> {
  const index = await rowIndexOf(page, entity, rowIndex);
  const button = page
    .locator(
      `.ag-row[row-index="${index}"] button[aria-label^="Open details for "]`,
    )
    .first();
  const label = (await button.getAttribute('aria-label')) ?? '';
  await button.click();
  await expect
    .poll(async () => new URL(page.url()).pathname, { timeout: 60_000 })
    .toMatch(new RegExp(`^/${entity}/[^/]+$`));
  return label.replace('Open details for ', '');
}

/** Move to the next entity from a details page. */
export async function nextDetail(page: Page, entity: Entity): Promise<void> {
  await page
    .getByRole('button', {
      name: entity === 'devices' ? 'Next device' : 'Next user',
    })
    .click();
}

/** Return to the grid from a details page. */
export async function backToGrid(page: Page, entity: Entity): Promise<void> {
  await page
    .getByRole('link', {
      name: entity === 'devices' ? 'Back to devices' : 'Back to users',
    })
    .click();
}

/** Group the grid by one field through the column menu. */
export async function groupBy(
  page: Page,
  colId: string,
  label: string,
): Promise<void> {
  await openColumnMenu(page, colId);
  await page
    .getByRole('menuitem', { name: new RegExp(`Group by ${label}`) })
    .click();
}

/**
 * Stop grouping one column, and wait for its group rows to leave.
 */
export async function stopGrouping(
  page: Page,
  colId: string,
  label: string,
): Promise<void> {
  await openColumnMenu(page, colId);
  await page
    .getByRole('menuitem', { name: `Stop grouping by ${label}` })
    .click();
  await expect
    .poll(async () => groupRowElements(page).count(), { timeout: 120_000 })
    .toBe(0);
}

/** The group rows of the grid, in draw order. */
export function groupRowElements(page: Page): Locator {
  return page.locator(
    '.ag-row.ag-row-group-expanded, .ag-row.ag-row-group-contracted',
  );
}

/** One group row: its label and the device count that the server gave it. */
export interface GroupRow {
  label: string;
  count: number;
}

/** Answer the group rows of the grid, in draw order. */
export async function groupRows(page: Page): Promise<GroupRow[]> {
  const cells = await groupRowElements(page)
    .locator('[role="button"][aria-expanded]')
    .allInnerTexts();
  return cells.map((text) => {
    const value = text.replace(/\s+/g, ' ').trim();
    const found = /^(.*) \(([\d,]+)\)$/.exec(value);
    if (!found)
      throw new Error(`The group row reads no label and count: ${value}`);
    return { label: found[1]!.trim(), count: toNumber(found[2]!) };
  });
}

/** Open one group row, so its devices load. */
export async function openGroup(page: Page, index: number): Promise<void> {
  const row = groupRowElements(page).nth(index);
  const cell = row.locator('[role="button"][aria-expanded]').first();
  await expect(cell).toHaveAttribute('aria-expanded', 'false');
  // The disclosure icon holds the click handler; the group cell itself expands on a double
  // click or Enter only.
  await row.locator('.lgr-group-cell-toggle').first().click();
  await expect(cell).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(async () => rows(page, 'devices').count(), { timeout: 120_000 })
    .toBeGreaterThan(0);
}

/** The identity values of the visible rows, in draw order. */
export async function identityValues(
  page: Page,
  entity: Entity,
): Promise<string[]> {
  const values = await rows(page, entity)
    .locator(`[col-id="${identityColumn(entity)}"]`)
    .allInnerTexts();
  return values.map((value) => value.replace(/\s+/g, ' ').trim());
}

/** Select one group row, and wait for the footer to hold its selected count. */
export async function selectGroup(
  page: Page,
  index: number,
  expected: number,
): Promise<number> {
  const group = groupRowElements(page).nth(index);
  const box = group.getByRole('checkbox').first();
  await expect(
    box,
    `The group row ${index} carries no selection checkbox.`,
  ).toHaveCount(1);
  await box.check();
  await expect
    .poll(async () => selectedTotal(page), { timeout: 120_000 })
    .toBe(expected);
  return expected;
}

/** The saved column layout keys in this browser (card E2). */
export async function layoutKeys(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Object.keys(window.localStorage).filter((key) =>
      key.startsWith('cc.grid-layout.'),
    ),
  );
}

/** The saved layout of one grid, read from this browser. */
export async function layoutEntry(
  page: Page,
  entity: Entity,
): Promise<{
  version: number;
  columns: {
    colId: string;
    hide: boolean;
    width: number;
    pinned: string | null;
  }[];
} | null> {
  return page.evaluate((gridId) => {
    const key = Object.keys(window.localStorage).find((candidate) =>
      candidate.startsWith(`cc.grid-layout.${gridId}.`),
    );
    const value = key ? window.localStorage.getItem(key) : null;
    return value
      ? (JSON.parse(value) as {
          version: number;
          columns: {
            colId: string;
            hide: boolean;
            width: number;
            pinned: string | null;
          }[];
        })
      : null;
  }, entity);
}

/** Scroll one column into the header viewport, so its header cell renders. */
export async function ensureColumnVisible(
  page: Page,
  entity: Entity,
  colId: string,
): Promise<void> {
  const host = entity === 'devices' ? 'app-device-grid' : 'app-user-grid';
  await page.evaluate(
    ({ host, colId }) => {
      const ng = (
        window as unknown as {
          ng?: {
            getComponent: (element: Element) => {
              api?: { ensureColumnVisible: (id: string) => void };
            };
          };
        }
      ).ng;
      ng?.getComponent(
        document.querySelector(host) ?? document.body,
      )?.api?.ensureColumnVisible(colId);
    },
    { host, colId },
  );
  await expect(page.locator(`.ag-header-cell[col-id="${colId}"]`)).toHaveCount(
    1,
  );
}

/** The width of one rendered header cell. */
export async function headerWidth(
  page: Page,
  entity: Entity,
  colId: string,
): Promise<number> {
  await ensureColumnVisible(page, entity, colId);
  const box = await page
    .locator(`.ag-header-cell[col-id="${colId}"]`)
    .boundingBox();
  if (!box) throw new Error(`The ${entity} grid draws no header for ${colId}.`);
  return Math.round(box.width);
}

/** Move one column with the keyboard, from the Columns side bar. */
export async function moveColumn(
  page: Page,
  name: string,
  direction: 'up' | 'down',
): Promise<void> {
  const panel = await openColumnsPanel(page);
  await panel.getByRole('searchbox', { name: 'Search columns' }).focus();
  await tabUntil(
    page,
    (info) => info.ariaLabel === `Move ${name} ${direction}`,
  );
  const control = page.getByRole('button', {
    name: `Move ${name} ${direction}`,
    exact: true,
  });
  await expect(control).toBeFocused();
  await control.press('Enter');
  await closeColumnsPanel(page);
}

/**
 * Wait until the rendered box of one header stops moving and resizing.
 *
 * A column change and the closing Columns side bar move the headers.
 * A drag that starts before the box settles lands on a stale edge.
 */
async function settleHeader(
  page: Page,
  entity: Entity,
  colId: string,
): Promise<void> {
  await ensureColumnVisible(page, entity, colId);
  const handle = page.locator(
    `.ag-header-cell[col-id="${colId}"] .ag-header-cell-resize`,
  );
  let previous = '';
  await expect
    .poll(
      async () => {
        const box = await handle.boundingBox();
        if (!box) return false;
        const current = [box.x, box.y, box.width, box.height]
          .map((value) => value.toFixed(2))
          .join(':');
        const settled = current === previous;
        previous = current;
        return settled;
      },
      { timeout: 60_000, intervals: [100, 100, 100, 250, 500] },
    )
    .toBe(true);
}

/** Widen one column by a drag of its header edge. */
export async function resizeColumn(
  page: Page,
  entity: Entity,
  colId: string,
  delta: number,
): Promise<void> {
  await ensureColumnVisible(page, entity, colId);
  await settleColumns(page);
  await settleHeader(page, entity, colId);
  const handle = page.locator(
    `.ag-header-cell[col-id="${colId}"] .ag-header-cell-resize`,
  );
  const box = await handle.boundingBox();
  if (!box)
    throw new Error(`The ${entity} grid draws no resize handle for ${colId}.`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 8 });
  await page.mouse.up();
}

/** Wait until a column move animation stops. */
export async function settleColumns(page: Page): Promise<void> {
  await expect(page.locator('.ag-column-moving')).toHaveCount(0);
}
