/**
 * The scoped access steps of the review walk: SA-01 to SA-03.
 *
 * Each step opens a new browser context and signs in as the scoped person of the OU-scoped review
 * stack. Each step runs on a fresh `api-e2e:client-review-ou-access` stack only. No step changes
 * data, and no step answers a route. Every expected count comes from an administrator query of the
 * same predicate.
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
import { navigationLinks } from './lib/people';
import { countInContext } from './lib/scoped-admin-count';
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
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({
    timeout: 60_000,
  });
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

/** The count that an administrator reads for the scope of the scoped person. */
async function administratorCount(
  browser: Browser,
  kind: 'devices' | 'users',
): Promise<number> {
  return countInContext(browser, async (page) => {
    await signIn(page, environment());
    const predicate = { field: 'orgUnitPath', operator: 'within', path: SCOPE };
    return kind === 'devices'
      ? countDevices(page, [predicate])
      : countUsers(page, [predicate]);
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
    const count = await administratorCount(browser, 'devices');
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
    const count = await administratorCount(browser, 'devices');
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
    // The landing shows the same count and the expanded Smith subtree predicate.
    await expect(
      page.getByText(`${count} matching devices · ${count} in your access`, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: 'Organization unit · 3 units',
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
    const count = await administratorCount(browser, 'users');
    await openByNavigation(page, 'Users');
    await expect(page.locator('header .scope-line')).toContainText(
      `Your access: ${COLLECTION}`,
    );
    await expect(
      page.getByText(
        `${count.toLocaleString('en-US')} matching users · ${count.toLocaleString('en-US')} in your access`,
        { exact: true },
      ),
    ).toBeVisible();
    await shot(page, 'SA-03', 'users');
  } finally {
    await context.close();
  }
});
