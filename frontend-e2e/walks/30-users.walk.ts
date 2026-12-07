/**
 * The Users step of the review walk: US-01.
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
  backToGrid,
  cellText,
  chips,
  closeColumnsPanel,
  headerIds,
  headers,
  nextDetail,
  openColumnsPanel,
  openDetails,
  removeChip,
  rows,
  selectAll,
  selectedTotal,
  selectionScope,
  showAllRows,
  showAllSelected,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import { readUsers } from './lib/fleet-status';
import { prepareStep } from './lib/preconditions';
import { shot } from './lib/shots';

/** The Users columns that hold no custom attribute. */
const STATIC_COLUMNS = new Set([
  'Details',
  'Name',
  'Primary email',
  'Organization unit',
  'Status',
  'Admin role',
  'Last sign-in',
  '2-step verification',
  'Created',
]);

/** Open the Users page and wait for its rows. */
async function openUsers(page: Page): Promise<void> {
  await openByNavigation(page, 'Users');
  await waitForRows(page, 'users');
}

/** Answer one custom attribute column that the district lists at run time. */
async function customAttribute(page: Page): Promise<string> {
  const panel = await openColumnsPanel(page);
  const labels = await panel.getByRole('checkbox').evaluateAll((nodes) =>
    nodes
      .map((node) => node.getAttribute('aria-label') ?? '')
      .filter((label) => label.startsWith('Show '))
      .map((label) => label.slice('Show '.length)),
  );
  await closeColumnsPanel(page);
  const attributes = labels.filter((label) => !STATIC_COLUMNS.has(label));
  if (!attributes.length)
    throw new Error('The Users grid lists no custom attribute column.');
  return attributes[0]!;
}

/** Start Refresh Selected from the Users toolbar. */
async function refreshSelected(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Refresh Selected' }).click();
}

test.describe('Users walk', () => {
  test('US-01 browse, filter an attribute, select, refresh, and open a user', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openUsers(page);

    const answer = await readUsers(page);
    const counts = await statusCounts(page, 'users');
    expect(counts.district).toBe(answer.users?.total);
    const initial = counts.matching;
    expect((await headerIds(page)).slice(0, 3)).toEqual([
      'ag-Grid-SelectionColumn',
      'details',
      'fullName',
    ]);
    await shot(page, 'US-01', 'browse');

    // A custom attribute column, found at run time, with a filter on one of its values.
    const attribute = await customAttribute(page);
    await showColumn(page, attribute);
    await waitForRows(page, 'users');
    await expect
      .poll(
        async () =>
          (await headers(page)).some((item) => item.text === attribute),
        {
          timeout: 60_000,
        },
      )
      .toBe(true);
    const header = (await headers(page)).find(
      (item) => item.text === attribute,
    );
    if (!header)
      throw new Error(`The Users grid shows no column named ${attribute}.`);
    const value = (
      await page
        .locator(`.ag-row .ag-cell[col-id="${header.colId}"]`)
        .allInnerTexts()
    )
      .map((text) => text.replace(/\s+/g, ' ').trim())
      .find(Boolean);
    if (!value)
      throw new Error(
        `The attribute column ${attribute} holds no value on this page.`,
      );
    await shot(page, 'US-01', 'attribute-column');

    const editor = await addFilter(page, attribute);
    await editor.getByLabel('Value').fill(value);
    await applyEditor(page);
    await expect
      .poll(async () => (await chips(page)).join(' | '), { timeout: 120_000 })
      .toContain(attribute);
    // The footer keeps the previous query until the attribute query lands.
    await expect
      .poll(async () => (await statusCounts(page, 'users')).matching, {
        timeout: 120_000,
      })
      .not.toBe(initial);
    const filtered = await statusCounts(page, 'users');
    expect(filtered.matching).toBeGreaterThan(0);
    expect(filtered.matching).toBeLessThan(initial);
    const attributeCells = await page
      .locator(`.ag-row .ag-cell[col-id="${header.colId}"]`)
      .allInnerTexts();
    expect(attributeCells.length).toBeGreaterThan(0);
    for (const cell of attributeCells)
      expect(
        cell.replace(/\s+/g, ' ').trim(),
        `The ${attribute} query returned another value.`,
      ).toContain(value);
    await shot(page, 'US-01', 'attribute-filter');

    // Select every row of the attribute query, then refresh the selection from the grid.
    const selected = await selectAll(page, filtered.matching);
    expect(selected).toBe(filtered.matching);
    await refreshSelected(page);
    // The app acknowledges the selection refresh with the number of selected users. The full
    // sync projection does not move for a selection refresh, so its count is the app signal.
    await expect(
      page
        .getByText(
          new RegExp(
            `Refresh started for ${selected.toLocaleString('en-US')} users?\\. Rows update as Google answers\\.`,
          ),
        )
        .first(),
    ).toBeVisible({ timeout: 120_000 });
    expect(await selectedTotal(page)).toBe(selected);
    expect((await chips(page)).join(' | ')).toContain(attribute);
    await waitForRows(page, 'users');
    await shot(page, 'US-01', 'selected');
    await showAllSelected(page, selected);
    await waitForRows(page, 'users');
    expect(await selectionScope(page)).toContain(attribute);
    expect((await chips(page)).join(' | ')).toContain(attribute);
    const selectedCells = await rows(page, 'users')
      .locator(`.ag-cell[col-id="${header.colId}"]`)
      .allInnerTexts();
    expect(selectedCells.length).toBeGreaterThan(0);
    for (const cell of selectedCells)
      expect(cell.replace(/\s+/g, ' ').trim()).toContain(value);
    await showAllRows(page, 'users');
    expect(await selectedTotal(page)).toBe(selected);
    await removeChip(page, (await chips(page))[0]!);
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 60_000 })
      .toBe(0);
    await expect
      .poll(async () => (await statusCounts(page, 'users')).matching, {
        timeout: 60_000,
      })
      .toBe(initial);

    // Open the details of one user, step to the next, and return to the grid.
    const email = await openDetails(page, 'users', 0);
    await expect(
      page.getByRole('heading', { name: email, exact: true }),
    ).toBeVisible({
      timeout: 60_000,
    });
    await nextDetail(page, 'users');
    await backToGrid(page, 'users');
    await waitForRows(page, 'users');
    await expect
      .poll(async () => (await statusCounts(page, 'users')).matching, {
        timeout: 60_000,
      })
      .toBe(initial);
    expect(await cellText(page, 'users', 0, 'primaryEmail')).toContain('@');
    expect(await rows(page, 'users').count()).toBeGreaterThan(0);
    await shot(page, 'US-01', 'after-refresh');
  });
});