/**
 * The scoped access steps of the review walk: SA-01 to SA-04.
 *
 * Each step opens a new browser context and signs in as the scoped person of the OU-scoped review
 * stack. Each step runs on a fresh `api-e2e:client-review-ou-access` stack only. No step changes
 * data, and no step answers a route. Every expected count comes from an administrator query of the
 * same predicate, and the subtree comes from the administrator Fleet Status answer of the step.
 */
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { environment } from './lib/env';
import { appGet, appUrl, openByNavigation, signIn } from './lib/session';
import { countDevices, countUsers } from './lib/queries';
import { navigationLinks, waitForNavigation } from './lib/people';
import { countInContext } from './lib/scoped-admin-count';
import { readDevices } from './lib/fleet-status';
import { orgUnitChipLabel, subtreePaths } from './lib/scope-subtree';
import { deselectAll, selectAll } from './lib/grid';
import { shot } from './lib/shots';
import { test } from './lib/walk-test';

/** The collection of the scoped person, and the predicate of its administrator count. */
const SCOPE = '/Schools/Smith';
const PERSON = 'Lee Tran';
const ROLE = 'Building Technician';
const COLLECTION = 'Smith Elementary';
const STACK_MESSAGE =
  'Start the OU-scoped review stack: npm exec -- nx run api-e2e:client-review-ou-access.';

interface ScopedContext {
  context: BrowserContext;
  page: Page;
}

/** Sign in as the scoped person in a new context, and answer the me read of that person. */
async function scopedPerson(browser: Browser): Promise<ScopedContext> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(appUrl(environment(), '/api/auth/login'));
  await page.getByRole('button', { name: `Sign in as ${PERSON}` }).click();
  // The redirect renders the page before the application shell. Wait for the navigation and its
  // links, so the navigation read of a step sees the signed-in shell.
  await waitForNavigation(page);
  const answer = await appGet(page, '/api/access/me');
  if (answer.status !== 200)
    throw new Error(
      `${STACK_MESSAGE} /api/access/me answered ${answer.status}.`,
    );
  const body = answer.body as {
    assignments?: { roleName: string; collectionName: string | null }[];
  };
  const held = body.assignments ?? [];
  if (
    !held.some(
      (entry) => entry.roleName === ROLE && entry.collectionName === COLLECTION,
    )
  )
    throw new Error(
      `${STACK_MESSAGE} ${PERSON} holds ${JSON.stringify(held)}.`,
    );
  return { context, page };
}

/** What an administrator reads for the scope of the scoped person. */
interface ScopeRead {
  /** The unit paths at or below the scope, from the administrator Fleet Status answer. */
  subtree: string[];
  /** The count of the entity kind that the same scope holds. */
  count: number;
}

/**
 * The subtree and the count that an administrator reads for the scope of the scoped person.
 *
 * The answer holds the `in` predicate of the subtree, which is the predicate that the Devices
 * drill-through expands from `within` (`expandDeviceDrillThrough`). The subtree comes from the
 * administrator read of the same step, so neither the paths nor the count are fixed values.
 */
async function administratorRead(
  browser: Browser,
  kind: 'devices' | 'users',
): Promise<ScopeRead> {
  return countInContext(browser, async (page) => {
    await signIn(page, environment());
    const fleet = await readDevices(page);
    const subtree = subtreePaths(fleet.orgUnits?.rows ?? [], SCOPE);
    if (subtree.length === 0)
      throw new Error(
        `${STACK_MESSAGE} The administrator Fleet Status answer holds no organization unit under ${SCOPE}.`,
      );
    const predicate = { field: 'orgUnitPath', operator: 'in', values: subtree };
    const count =
      kind === 'devices'
        ? await countDevices(page, [predicate])
        : await countUsers(page, [predicate]);
    return { subtree, count };
  });
}

test('SA-01 scoped Devices', async ({ browser }) => {
  const { context, page } = await scopedPerson(browser);
  try {
    expect(await navigationLinks(page)).toEqual([
      'Devices',
      'Users',
      'Fleet Status',
      'Jobs',
      'Your account',
    ]);
    const { count } = await administratorRead(browser, 'devices');
    await openByNavigation(page, 'Devices');
    await expect(page.locator('header .scope-line')).toContainText(
      `Your access: ${COLLECTION}`,
    );
    await expect(
      page.getByText(
        `${count.toLocaleString('en-US')} matching devices · ${count.toLocaleString('en-US')} in your access`,
        { exact: true },
      ),
    ).toBeVisible();
    await shot(page, 'SA-01', 'devices');

    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .getByRole('combobox', { name: 'Filter field' })
      .fill('organization');
    await page.getByRole('option', { name: 'Organization unit' }).click();
    const units = page.getByRole('group', { name: 'Organization units' });
    for (const label of ['Smith', 'Staff', 'Students'])
      await expect(
        units.getByRole('checkbox', { name: label, exact: true }),
      ).toBeVisible();
    await expect(units.getByRole('checkbox')).toHaveCount(3);
    await shot(page, 'SA-01', 'filter');
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByRole('menuitem')).toHaveCount(1);
    await expect(
      page.getByRole('menuitem', { name: 'Refresh Selected' }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test('SA-02 scoped Fleet Status', async ({ browser }) => {
  const { context, page } = await scopedPerson(browser);
  try {
    const { count, subtree } = await administratorRead(browser, 'devices');
    await openByNavigation(page, 'Fleet Status');
    await expect(page.locator('header .scope-line')).toContainText(
      `Your access: ${COLLECTION}`,
    );
    // Neither full sync control shows for a scoped person (Scope item 15).
    await expect(
      page.getByRole('button', { name: 'Refresh Devices', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Refresh Users', exact: true }),
    ).toHaveCount(0);
    const total = page.getByRole('link', {
      name: `${count} devices in your access`,
    });
    await expect(total).toBeVisible();
    // The device tree starts at its scoped root, inside its own named table.
    const deviceTree = page.locator(
      'table[aria-label="Devices by organization unit"]',
    );
    const smith = deviceTree.getByRole('link', {
      name: `${count} devices in ${SCOPE}`,
    });
    await expect(smith).toBeVisible();
    const labels = await deviceTree.locator('.tree-label').allTextContents();
    expect(labels[0]).toBe('Smith');
    expect(labels).not.toContain('All organization units');
    expect(labels).not.toContain('Schools');
    await shot(page, 'SA-02', 'fleet-status');
    await smith.click();
    // The landing shows the same count and the chip names the expanded Smith subtree.
    await expect(
      page.getByText(`${count} matching devices · ${count} in your access`, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: orgUnitChipLabel(subtree),
        exact: true,
      }),
    ).toBeVisible();
    expect(new URL(page.url()).searchParams.has('filters')).toBe(false);
  } finally {
    await context.close();
  }
});

test('SA-03 scoped Users', async ({ browser }) => {
  const { context, page } = await scopedPerson(browser);
  try {
    const { count } = await administratorRead(browser, 'users');
    await openByNavigation(page, 'Users');
    await expect(page.locator('header .scope-line')).toContainText(
      `Your access: ${COLLECTION}`,
    );
    await expect(
      page.getByRole('heading', { name: 'Users', level: 1, exact: true }),
    ).toBeVisible();
    // The review fixture holds no user in Lee Tran's scope, so the administrator read answers
    // zero and the page shows the scoped empty directory in place of the grid status line.
    expect(count).toBe(0);
    await expect(
      page.getByRole('heading', {
        name: 'No users in your assigned organization units.',
      }),
    ).toBeVisible();
    await expect(
      page.getByText('Google Workspace returned no users for this customer.', {
        exact: true,
      }),
    ).toHaveCount(0);
    await shot(page, 'SA-03', 'users');
  } finally {
    await context.close();
  }
});

test('SA-04 scoped Export entry', async ({ browser }) => {
  const { context, page } = await scopedPerson(browser);
  /** Every API request of the step, so the step proves that it starts no export. */
  const requests: { method: string; path: string }[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/'))
      requests.push({ method: request.method(), path });
  });
  try {
    // Precondition: the me read lists coverage of the two entries of this step.
    const answer = await appGet(page, '/api/access/me');
    if (answer.status !== 200)
      throw new Error(
        `${STACK_MESSAGE} /api/access/me answered ${answer.status}.`,
      );
    const coverage =
      (
        answer.body as {
          assetCoverage?: { action: string; coverage: string }[];
        }
      ).assetCoverage ?? [];
    for (const action of ['devices:export', 'devices:bulk-actions'])
      if (!coverage.some((entry) => entry.action === action))
        throw new Error(
          `${STACK_MESSAGE} /api/access/me lists ${JSON.stringify(coverage)}.`,
        );

    const { count } = await administratorRead(browser, 'devices');
    await openByNavigation(page, 'Devices');
    const selected = await selectAll(page, count);
    // State 17 draws no permission note box above the grid.
    await expect(page.locator('.action-note')).toHaveCount(0);

    await page.getByRole('button', { name: 'Bulk Actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Export' })).toBeEnabled();
    await expect(page.getByRole('menuitem', { name: 'Reports' })).toBeEnabled();
    await shot(page, 'SA-04', 'menu');

    await page.getByRole('menuitem', { name: 'Export' }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: 'Export devices' }),
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', {
        name: `Export ${selected.toLocaleString('en-US')} devices`,
      }),
    ).toBeVisible();
    await shot(page, 'SA-04', 'export');

    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // Closing the dialog returns focus to the Bulk Actions button (UI-09).
    await expect(
      page.getByRole('button', { name: 'Bulk Actions' }),
    ).toBeFocused();

    // The step starts no export: no request writes an export job.
    expect(
      requests.filter(
        (request) =>
          request.method === 'POST' && request.path === '/api/devices/exports',
      ),
    ).toEqual([]);
  } finally {
    try {
      await deselectAll(page);
    } finally {
      await context.close();
    }
  }
});
