/**
 * The Users step of the review walk: US-01.
 *
 * Every count comes from the application read of the same step or from the page itself.
 */
import { expect, test, type Page } from '@playwright/test';
import { environment } from './lib/env';
import { openByNavigation, signedInPage } from './lib/session';
import { refreshUsersFromFleetStatus, readSync } from './lib/sync';
import {
  addFilter,
  applyEditor,
  backToGrid,
  cellText,
  chips,
  clearFilters,
  closeColumnsPanel,
  headerIds,
  headers,
  nextDetail,
  openColumnsPanel,
  openDetails,
  rows,
  selectAll,
  showAllSelected,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import { openFleetStatus, readUsers } from './lib/fleet-status';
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

test.describe('Users walk', () => {
  test('US-01 browse, filter an attribute, select, refresh, and open a user', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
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
    const values = (
      await page
        .locator(`.ag-row .ag-cell[col-id="${header.colId}"]`)
        .allInnerTexts()
    ).map((value) => value.trim());
    const value = values.find(Boolean);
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
    const filtered = await statusCounts(page, 'users');
    expect(filtered.matching).toBeGreaterThan(0);
    expect(filtered.matching).toBeLessThanOrEqual(filtered.district);
    await shot(page, 'US-01', 'attribute-filter');
    await clearFilters(page);
    await expect
      .poll(async () => (await statusCounts(page, 'users')).matching, {
        timeout: 60_000,
      })
      .toBe(initial);

    // Select every user, then refresh the directory from Fleet Status.
    const selected = await selectAll(page);
    expect(selected).toBe(initial);
    await showAllSelected(page);
    await shot(page, 'US-01', 'selected');

    await openFleetStatus(page);
    const before = await readSync(page, 'users');
    const refreshed = await refreshUsersFromFleetStatus(page);
    expect(refreshed.status).toBe('ready');
    expect(refreshed.userCount).toBe(answer.users?.total);
    expect(before?.observedAt).not.toBe(refreshed.observedAt);
    await openUsers(page);
    await waitForRows(page, 'users');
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
