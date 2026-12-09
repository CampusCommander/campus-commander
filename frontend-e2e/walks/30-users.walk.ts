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
  chooseMenuItem,
  closeColumnsPanel,
  columnShown,
  headerIds,
  headers,
  headerWidth,
  hideColumn,
  layoutEntry,
  layoutKeys,
  nextDetail,
  openColumnMenu,
  openColumnsPanel,
  openDetails,
  removeChip,
  resizeColumn,
  rows,
  selectAll,
  selectedTotal,
  selectionScope,
  settleColumns,
  showAllRows,
  showAllSelected,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import { readUsers } from './lib/fleet-status';
import { refreshUsersFromGrid } from './lib/sync';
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

/**
 * A custom attribute column, proved by the `attr:` ID that the Columns panel holds for it.
 * The category read arrives after the grid starts, so the step waits for the panel rows.
 */
async function realAttribute(
  page: Page,
): Promise<{ label: string; colId: string }> {
  const panel = await openColumnsPanel(page);
  const found: { value: { label: string; colId: string } | null } = {
    value: null,
  };
  await expect
    .poll(
      async () => {
        const rows = await panel
          .locator('.lgr-columns-row')
          .evaluateAll((nodes) =>
            nodes.map((node) => ({
              colId: node.getAttribute('data-column-id') ?? '',
              label: (
                node
                  .querySelector('input[type="checkbox"]')
                  ?.getAttribute('aria-label') ?? ''
              ).replace(/^Show /, ''),
            })),
          );
        found.value = rows.find((row) => row.colId.startsWith('attr:')) ?? null;
        return found.value?.colId ?? '';
      },
      { timeout: 60_000 },
    )
    .not.toBe('');
  await closeColumnsPanel(page);
  if (!found.value)
    throw new Error('The Users grid lists no custom attribute column.');
  const attribute = found.value;
  await showColumn(page, attribute.label);
  await waitForRows(page, 'users');
  return attribute;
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

    // Select every row of the attribute query, then run Refresh Users from the grid. The full
    // refresh reads the directory again, and the selection keeps its filter scope and count.
    const selected = await selectAll(page, filtered.matching);
    expect(selected).toBe(filtered.matching);
    const sync = await refreshUsersFromGrid(page);
    expect(sync.status).toBe('ready');
    await expect
      .poll(async () => selectedTotal(page), { timeout: 120_000 })
      .toBe(selected);
    await expect
      .poll(async () => selectionScope(page), { timeout: 120_000 })
      .toContain(attribute);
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

  test('US-02 column settings survive a reload, and Reset Columns clears them', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openUsers(page);
    expect(
      await layoutKeys(page),
      'This stack holds a saved grid layout. Restart the mock stack for US-02.',
    ).toEqual([]);

    try {
      // The first load draws the definition layout.
      expect(await columnShown(page, 'Organization unit')).toBe(true);
      // R5: the step binds to a column whose header ID names a custom attribute.
      const attribute = await realAttribute(page);

      // Hide one shown column, keep the attribute column shown, and widen Status.
      // The eng-lead accepted that this step moves no column. B2 covers the attribute move
      // with distinct attribute IDs.
      await hideColumn(page, 'Organization unit');
      await waitForRows(page, 'users');
      // Let the header after the hide settle; a drag that starts mid-move lands on a stale box.
      await settleColumns(page);
      await page.waitForTimeout(300);
      const definitionWidth = await headerWidth(page, 'users', 'status');

      await resizeColumn(page, 'users', 'status', 40);
      await expect
        .poll(
          async () =>
            (await headerWidth(page, 'users', 'status')) - definitionWidth,
          {
            timeout: 60_000,
          },
        )
        .toBeGreaterThan(0);
      const changedWidth = await headerWidth(page, 'users', 'status');

      // The entry holds the four changes, after the 300 ms save.
      await expect
        .poll(
          async () => {
            const stored = await layoutEntry(page, 'users');
            const status = stored?.columns.find(
              (column) => column.colId === 'status',
            );
            const hidden = stored?.columns.find(
              (column) => column.colId === 'orgUnitPath',
            );
            const shown = stored?.columns.find(
              (column) => column.colId === attribute.colId,
            );
            return `${status?.hide}:${status?.width}:${hidden?.hide}:${shown?.hide}`;
          },
          {
            timeout: 60_000,
          },
        )
        .toBe(`false:${changedWidth}:true:false`);
      const saved = await layoutEntry(page, 'users');
      expect(saved?.version).toBe(1);
      expect(
        saved?.columns.find((column) => column.colId === 'orgUnitPath'),
      ).toMatchObject({ hide: true });
      expect(
        saved?.columns.find((column) => column.colId === 'status'),
      ).toMatchObject({ hide: false, width: changedWidth });
      // The stored item of the attribute column is shown, under its own ID.
      expect(
        saved?.columns.find((column) => column.colId === attribute.colId),
      ).toMatchObject({ colId: attribute.colId, hide: false });

      // The reload draws the saved layout.
      await page.reload();
      await waitForRows(page, 'users');
      expect(await columnShown(page, 'Organization unit')).toBe(false);
      expect(await columnShown(page, attribute.label)).toBe(true);
      expect(await headerWidth(page, 'users', 'status')).toBe(changedWidth);
      await shot(page, 'US-02', 'reloaded');

      // Reset Columns returns the definition layout and removes the entry.
      await openColumnMenu(page, 'status');
      await chooseMenuItem(page, 'Reset Columns');
      await expect
        .poll(async () => layoutEntry(page, 'users'), { timeout: 60_000 })
        .toBeNull();
      await settleColumns(page);
      expect(await columnShown(page, 'Organization unit')).toBe(true);
      expect(await columnShown(page, attribute.label)).toBe(false);

      await page.reload();
      await waitForRows(page, 'users');
      expect(await layoutEntry(page, 'users')).toBeNull();
      expect(await columnShown(page, 'Organization unit')).toBe(true);
      expect(await columnShown(page, attribute.label)).toBe(false);
      await shot(page, 'US-02', 'reset');
    } finally {
      // The next step opens with this browser profile.
      if (await layoutEntry(page, 'users')) {
        await openColumnMenu(page, 'status');
        await chooseMenuItem(page, 'Reset Columns');
        await expect
          .poll(async () => layoutEntry(page, 'users'), { timeout: 60_000 })
          .toBeNull();
      }
      expect(
        await layoutKeys(page),
        'US-02 left a saved layout in this browser profile.',
      ).toEqual([]);
    }
  });
});
