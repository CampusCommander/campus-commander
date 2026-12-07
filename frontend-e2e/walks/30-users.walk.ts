/**
 * The Users steps of the review walk: US-01 and US-02.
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
  chips,
  clearFilters,
  columnShown,
  headerIds,
  nextDetail,
  openColumnsPanel,
  openDetails,
  pageNumber,
  removeChip,
  rows,
  selectAll,
  showAllSelected,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import { openFleetStatus, readUsers } from './lib/fleet-status';
import { shot } from './lib/shots';

/** The columns of the Users grid that hold no custom attribute. */
const BASE = [
  'details',
  'fullName',
  'primaryEmail',
  'orgUnitPath',
  'status',
  'lastLoginTime',
  'twoStep',
  'adminRole',
];

/** Open the Users page and wait for its rows. */
async function openUsers(page: Page): Promise<void> {
  await openByNavigation(page, 'Users');
  await waitForRows(page, 'users');
}

test.describe('Users walk', () => {
  test('US-01 browse, filter, select, refresh, and open a user', async ({
    page,
    context,
  }) => {
    test.setTimeout(600_000);
    const env = environment();
    await signedInPage(page, context, env);
    await openUsers(page);

    const answer = await readUsers(page);
    const counts = await statusCounts(page, 'users');
    expect(counts.district).toBe(answer.users?.total);
    expect((await headerIds(page)).slice(0, 3)).toEqual([
      'ag-Grid-SelectionColumn',
      'details',
      'fullName',
    ]);
    await shot(page, 'US-01', 'browse');

    // A set filter on the status column.
    const editor = await addFilter(page, 'Status');
    await editor.getByRole('checkbox', { name: 'Suspended' }).check();
    await applyEditor(page);
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    expect((await chips(page))[0]).toBe('Status · Suspended');
    expect((await statusCounts(page, 'users')).matching).toBe(answer.users?.suspended);
    await removeChip(page, (await chips(page))[0]!);
    await expect.poll(async () => (await chips(page)).length).toBe(0);

    // A text filter on the primary email.
    const first = (await rows(page, 'users').first().getByRole('cell').nth(2).innerText()).trim();
    expect(first).toContain('@');
    const email = await addFilter(page, 'Primary email');
    await email.getByLabel('Value').fill(first);
    await applyEditor(page);
    await expect.poll(async () => (await statusCounts(page, 'users')).matching, {
      timeout: 60_000,
    }).toBe(1);
    await shot(page, 'US-01', 'email-filter');

    // Open the details of the one match, then step to the next user.
    const email2 = await openDetails(page, 'users', 0);
    expect(email2).toBe(first);
    await expect(page.getByRole('heading', { name: first, exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await nextDetail(page, 'users');
    await backToGrid(page, 'users');
    await expect.poll(async () => (await chips(page)).length, { timeout: 60_000 }).toBe(1);
    await clearFilters(page);
    await expect.poll(async () => (await statusCounts(page, 'users')).matching, {
      timeout: 60_000,
    }).toBe(answer.users?.total);

    // Select every row, then refresh the directory.
    const selected = await selectAll(page);
    expect(selected).toBe(answer.users?.total);
    await showAllSelected(page);
    await openFleetStatus(page);
    const before = await readSync(page, 'users');
    const refreshed = await refreshUsersFromFleetStatus(page);
    expect(refreshed.status).toBe('ready');
    expect(refreshed.userCount).toBe(answer.users?.total);
    expect(before?.observedAt).not.toBe(refreshed.observedAt);
    await openUsers(page);
    await waitForRows(page, 'users');
    await expect.poll(async () => (await statusCounts(page, 'users')).matching, {
      timeout: 60_000,
    }).toBe(answer.users?.total);
    await shot(page, 'US-01', 'after-refresh');
  });

  test('US-02 a custom attribute column and its filter', async ({ page, context }) => {
    test.setTimeout(600_000);
    const env = environment();
    await signedInPage(page, context, env);
    await openUsers(page);

    const page1 = await pageNumber(page);
    expect(page1).toContain('of');

    // The attribute columns are the columns of the district beyond the base set.
    const panel = await openColumnsPanel(page);
    const labels = await panel.getByRole('checkbox').evaluateAll((nodes) =>
      nodes
        .map((node) => node.getAttribute('aria-label') ?? '')
        .filter((label) => label.startsWith('Show '))
        .map((label) => label.slice('Show '.length)),
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    const attributes = labels.filter((label) => !BASE.includes(label));
    expect(attributes.length).toBeGreaterThan(0);
    const attribute = attributes[0]!;

    await showColumn(page, attribute);
    expect(await columnShown(page, attribute)).toBe(true);
    await waitForRows(page, 'users');
    await shot(page, 'US-02', 'attribute-column');

    // The column holds a value on the first row.
    const column = await page.locator('.ag-header-cell', { hasText: attribute }).first();
    const colId = await column.getAttribute('col-id');
    expect(colId).not.toBeNull();
    const value = (
      await rows(page, 'users')
        .first()
        .locator(`.ag-cell[col-id="${colId}"]`)
        .innerText()
    ).trim();
    expect(value.length).toBeGreaterThan(0);

    const editor = await addFilter(page, attribute);
    await editor.getByLabel('Value').fill(value);
    await applyEditor(page);
    await expect.poll(async () => (await chips(page)).join(' | '), { timeout: 120_000 }).toContain(
      attribute,
    );
    const filtered = await statusCounts(page, 'users');
    expect(filtered.matching).toBeGreaterThan(0);
    expect(filtered.matching).toBeLessThanOrEqual(filtered.district);
    await shot(page, 'US-02', 'attribute-filter');
    await clearFilters(page);
  });
});