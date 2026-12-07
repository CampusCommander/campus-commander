/**
 * The Fleet Status steps of the review walk: FS-01 to FS-13.
 *
 * Each step is one Playwright test whose title starts with its ID, so `--grep FS-10` runs one
 * step on a running stack. Every expected count comes from an application read of the same step
 * or from the control API. No count of the walkthrough enters this file.
 */
import { expect, test, type Page } from '@playwright/test';
import { environment } from './lib/env';
import {
  appPost,
  connectGoogle,
  openByNavigation,
  signedInPage,
} from './lib/session';
import {
  refreshDevicesFromFleetStatus,
  refreshUsersFromFleetStatus,
  readSync,
  syncMark,
  waitForSync,
} from './lib/sync';
import {
  banners,
  countOf,
  headerLines,
  land,
  linkOf,
  openFleetStatus,
  pageHeight,
  readDevices,
  readUsers,
  section,
  sectionHeadings,
  sections,
  staleCount,
  treeBox,
} from './lib/fleet-status';
import {
  addFault,
  clearFaults,
  listFaults,
  readDomain,
  removeEntity,
  restoreEntity,
} from './lib/mock-control';
import {
  quotaWait,
  restoreQuotaWait,
  setMinimumQuotaWait,
} from './lib/job-settings';
import { shot } from './lib/shots';
import { focused, tabUntil } from './lib/keys';
import {
  cellText,
  chips,
  headerIds,
  headers,
  showColumn,
  statusCounts,
} from './lib/grid';
import {
  IDENTITY,
  acceptInvitation,
  confirmInvitation,
  createInvitation,
  navigationLinks,
  waitForInviterConfirmation,
} from './lib/people';

/** The seven sections of the overview, in the order of the walkthrough. */
const OVERVIEW = [
  'Devices status',
  'Devices by organization unit',
  'No recent contact',
  'Battery',
  'Auto-update expiration',
  'Users status',
  'Users by organization unit',
];

/** The date of the browser, in the zone of the configuration. */
async function today(page: Page): Promise<string> {
  return page.evaluate(() =>
    new Date().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'America/New_York',
    }),
  );
}

/** The same date, one year later, in the zone of the configuration. */
async function nextYear(page: Page): Promise<string> {
  return page.evaluate(() => {
    const now = new Date();
    const later = new Date(
      now.toLocaleString('en-US', { timeZone: 'America/New_York' }),
    );
    later.setFullYear(later.getFullYear() + 1);
    return later.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  });
}

/** Open the Fleet Status page and wait for its seven sections. */
async function openOverview(page: Page): Promise<void> {
  await openFleetStatus(page);
  await expect
    .poll(async () => (await sectionHeadings(page)).join(' | '), {
      timeout: 120_000,
    })
    .toBe(
      'Devices status | Devices by organization unit | No recent contact | Battery | Auto-update expiration | Users status | Users by organization unit',
    );
}

/** The unit count of one organization unit row, from the device answer. */
function unitsUnder(
  answer: { orgUnits?: { rows: { path: string }[] } },
  path: string,
): number {
  const rows = answer.orgUnits?.rows ?? [];
  return rows.filter(
    (row) => row.path === path || row.path.startsWith(`${path}/`),
  ).length;
}

test.describe('Fleet Status walk', () => {
  test('FS-01 first run before any refresh', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await connectGoogle(page, env);

    const devices = await readSync(page, 'devices');
    const users = await readSync(page, 'users');
    if (devices?.observedAt || users?.observedAt)
      throw new Error(
        'This stack already holds an inventory. Restart it with npm exec -- nx run api-e2e:client-review-mock and run the walk again.',
      );

    await openFleetStatus(page);
    await expect(
      page.getByRole('heading', { name: 'No inventory yet' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh Devices' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Refresh Users' }),
    ).toBeVisible();
    await expect(page.locator('div.sections > section.sec')).toHaveCount(0);
    await expect(page.locator('p.fresh')).toHaveCount(0);
    await shot(page, 'FS-01', 'fleet-status-first-run');

    await openByNavigation(page, 'Devices');
    await expect(
      page.getByRole('heading', { name: 'No device inventory yet' }),
    ).toBeVisible();
    await shot(page, 'FS-01', 'devices-first-run');

    await openByNavigation(page, 'Users');
    await expect(
      page.getByRole('heading', { name: 'No user directory yet' }),
    ).toBeVisible();
    await shot(page, 'FS-01', 'users-first-run');
  });

  test('FS-02 users first, then devices', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openFleetStatus(page);

    const users = await refreshUsersFromFleetStatus(page);
    expect(users.status).toBe('ready');
    await expect(page.locator('div.sections > section.sec')).toHaveCount(2, {
      timeout: 120_000,
    });
    const afterUsers = await headerLines(page);
    expect(afterUsers.find((line) => line.name === 'Devices')?.age).toBe(
      'Not read yet',
    );
    expect(afterUsers.find((line) => line.name === 'Users')?.age).toContain(
      'Last full sync',
    );
    await shot(page, 'FS-02', 'users-only');

    const devices = await refreshDevicesFromFleetStatus(page);
    expect(devices.status).toBe('ready');
    await expect(page.locator('div.sections > section.sec')).toHaveCount(7, {
      timeout: 300_000,
    });
    await shot(page, 'FS-02', 'both-synced');
  });

  test('FS-03 overview in light and dark', async ({ page, context }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);

    expect(await sectionHeadings(page)).toEqual(OVERVIEW);
    const all = await sections(page);
    const rows = [...new Set(all.map((item) => item.top))];
    expect(rows).toHaveLength(3);
    expect(
      all.filter((item) => item.top === rows[0]).map((item) => item.heading),
    ).toEqual([
      'Devices status',
      'Devices by organization unit',
      'No recent contact',
    ]);
    expect(
      all.filter((item) => item.top === rows[1]).map((item) => item.heading),
    ).toEqual(['Battery', 'Auto-update expiration', 'Users status']);
    expect(
      all.filter((item) => item.top === rows[2]).map((item) => item.heading),
    ).toEqual(['Users by organization unit']);

    const deviceAnswer = await readDevices(page);
    const userAnswer = await readUsers(page);
    const pageDevices = await section(page, 'Devices status');
    const pageUsers = await section(page, 'Users status');

    const deviceCount = (label: string) =>
      pageDevices.rows.find((row) => row.label === label)?.count;
    const userCount = (label: string) =>
      pageUsers.rows.find((row) => row.label === label)?.count;

    expect(deviceCount('Active')).toBe(deviceAnswer.devices?.active);
    expect(deviceCount('Disabled')).toBe(deviceAnswer.devices?.disabled);
    expect(deviceCount('Deprovisioned')).toBe(
      deviceAnswer.devices?.deprovisioned,
    );
    expect(deviceCount('In district')).toBe(deviceAnswer.devices?.total);
    expect(
      deviceCount('Active')! +
        deviceCount('Disabled')! +
        deviceCount('Deprovisioned')!,
    ).toBe(deviceCount('In district'));

    expect(userCount('Active')).toBe(userAnswer.users?.active);
    expect(userCount('Suspended')).toBe(userAnswer.users?.suspended);
    expect(userCount('Archived')).toBe(userAnswer.users?.archived);
    expect(userCount('In district')).toBe(userAnswer.users?.total);
    expect(
      userCount('Active')! + userCount('Suspended')! + userCount('Archived')!,
    ).toBe(userCount('In district'));
    expect(userCount('Admins')).toBe(userAnswer.users?.admins);
    expect(userCount('Admins without 2-step verification')).toBe(
      userAnswer.users?.adminsWithoutTwoStep,
    );
    expect(userCount('Admins without 2-step verification')!).toBeGreaterThan(0);
    expect(
      userCount('Admins without 2-step verification')!,
    ).toBeLessThanOrEqual(userCount('Admins')!);

    const sum = (values: (number | undefined)[]) =>
      values.reduce<number>((total, value) => total + (value ?? 0), 0);

    const contact = await section(page, 'No recent contact');
    expect(
      sum(
        contact.rows
          .filter((row) => row.label !== 'No recent contact')
          .map((row) => row.count),
      ),
    ).toBe(deviceAnswer.devices?.population);
    const battery = await section(page, 'Battery');
    expect(sum(battery.rows.map((row) => row.count))).toBe(
      deviceAnswer.devices?.population,
    );
    const autoUpdate = await section(page, 'Auto-update expiration');
    expect(sum(autoUpdate.rows.map((row) => row.count))).toBe(
      deviceAnswer.devices?.population,
    );

    const domain = await readDomain({ port: env.controlPort });
    expect(deviceCount('In district')).toBe(domain.counts.devices);
    expect(userCount('In district')).toBe(domain.counts.users);

    expect(await sectionHeadings(page)).not.toContain('Suspended users');
    await expect(page.getByText('2-step verification off')).toHaveCount(0);
    await shot(page, 'FS-03', 'overview-light');

    const lightHeight = await pageHeight(page);
    await page.getByRole('button', { name: 'Choose theme' }).click();
    await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark', {
      timeout: 30_000,
    });
    await expect.poll(async () => pageHeight(page)).toBe(lightHeight);
    await shot(page, 'FS-03', 'overview-dark');

    await page.getByRole('button', { name: 'Choose theme' }).click();
    await page.getByRole('menuitem', { name: 'Use light theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light', {
      timeout: 30_000,
    });
  });

  test('FS-04 device tree with the mouse, user tree from the keyboard', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const heightBefore = await pageHeight(page);

    const deviceRegion = treeBox(page, 'Devices by organization unit rows');
    await deviceRegion
      .getByRole('button', { name: 'Expand /Chrome Devices' })
      .click();
    await deviceRegion
      .getByRole('button', { name: 'Expand /Student Accounts' })
      .click();
    const deviceBox = await deviceRegion.boundingBox();
    expect(deviceBox!.height).toBeLessThanOrEqual(239);
    expect(await pageHeight(page)).toBe(heightBefore);

    await deviceRegion.scrollIntoViewIfNeeded();
    await deviceRegion.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await shot(page, 'FS-04', 'device-tree-open');

    const userRegion = treeBox(page, 'Users by organization unit rows');
    const userBoxBefore = await userRegion.boundingBox();
    const toggle = await tabUntil(
      page,
      (info) => info.ariaLabel === 'Expand /Employees',
    );
    expect(toggle.ariaLabel).toBe('Expand /Employees');
    await page.keyboard.press('Enter');
    await expect(
      userRegion.getByRole('button', { name: 'Collapse /Employees' }),
    ).toBeVisible();
    const afterEnter = await focused(page);
    expect(afterEnter.ariaLabel).toBe('Collapse /Employees');
    await shot(page, 'FS-04', 'user-tree-keyboard');

    const student = await tabUntil(
      page,
      (info) => info.ariaLabel === 'Expand /Student Accounts',
    );
    expect(student.ariaLabel).toBe('Expand /Student Accounts');
    await page.keyboard.press('Enter');
    const userBox = await userRegion.boundingBox();
    expect(Math.round(userBox!.height)).toBe(Math.round(userBoxBefore!.height));
    expect(userBox!.height).toBeLessThanOrEqual(239);
    expect(await pageHeight(page)).toBe(heightBefore);

    const link = await tabUntil(page, (info) => {
      const label = info.ariaLabel ?? info.text;
      return /users? in \//.test(label) && info.tag === 'a';
    });
    expect(link.text.length).toBeGreaterThan(0);
    const box = await userRegion
      .locator('a.count-link', { hasText: link.text })
      .first()
      .boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(userBox!.y);
    await shot(page, 'FS-04', 'user-tree-scrolled');
  });

  test('FS-05 each count link of the walkthrough', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const deviceAnswer = await readDevices(page);
    const userAnswer = await readUsers(page);
    const day = await today(page);
    const later = await nextYear(page);
    const deviceUnits = unitsUnder(deviceAnswer, '/Chrome Devices');
    const userUnits = unitsUnder(
      {
        orgUnits: {
          rows: (userAnswer.orgUnits?.rows ?? []).map((row) => ({
            path: row.path,
          })),
        },
      },
      '/Employees',
    );

    const cases: {
      section: string;
      label: string;
      chips: string[];
      units?: number;
    }[] = [
      {
        section: 'Devices status',
        label: 'Disabled',
        chips: ['Status · Disabled'],
      },
      { section: 'Devices status', label: 'In district', chips: [] },
      {
        section: 'Users status',
        label: 'Suspended',
        chips: ['Status · Suspended'],
      },
      { section: 'Users status', label: 'In district', chips: [] },
      {
        section: 'Users status',
        label: 'Admins',
        chips: ['Status · Active', 'Admin role · Super admin, Delegated admin'],
      },
      {
        section: 'Auto-update expiration',
        label: 'Expired',
        chips: [
          'Status · Active, Disabled',
          `Auto-update expiration before: ${day}`,
        ],
      },
      {
        section: 'Auto-update expiration',
        label: 'Within 12 months',
        chips: [
          'Status · Active, Disabled',
          `Auto-update expiration between: ${day} and ${later}`,
        ],
      },
      {
        section: 'Auto-update expiration',
        label: 'Later',
        chips: [
          'Status · Active, Disabled',
          `Auto-update expiration on or after: ${later}`,
        ],
      },
      {
        section: 'Auto-update expiration',
        label: 'No data',
        chips: ['Status · Active, Disabled', 'Auto-update expiration is empty'],
      },
      {
        section: 'Devices by organization unit',
        label: 'Chrome Devices',
        chips: [
          'Status · Active, Disabled',
          `Organization unit · ${deviceUnits} units`,
        ],
      },
      {
        section: 'Users by organization unit',
        label: 'Employees',
        chips: [`Organization unit · ${userUnits} units`],
      },
    ];

    for (const item of cases) {
      await openOverview(page);
      const count = await countOf(page, item.section, item.label);
      await land(page, item.section, item.label);
      const entity = item.section.startsWith('Users') ? 'users' : 'devices';
      await expect
        .poll(async () => (await chips(page)).length, { timeout: 120_000 })
        .toBe(item.chips.length);
      expect(await chips(page)).toEqual(item.chips);
      await expect
        .poll(async () => (await statusCounts(page, entity)).matching, {
          timeout: 120_000,
        })
        .toBe(count);
      await expect(page.locator('.grid-message')).toHaveCount(0);
      await expect(page.locator('.action-note')).toHaveCount(0);
      await shot(
        page,
        'FS-05',
        `${item.section}-${item.label}`.replace(/[^A-Za-z0-9]+/g, '-'),
      );
    }
  });

  test('FS-06 Admins without 2-step verification from the keyboard', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);

    const count = await countOf(
      page,
      'Users status',
      'Admins without 2-step verification',
    );
    const pressed = await tabUntil(page, (info) => {
      const label = info.ariaLabel ?? '';
      return (
        info.tag === 'a' && /admins without 2-step verification/.test(label)
      );
    });
    expect(pressed.tag).toBe('a');
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('heading', { name: 'Users', level: 1 }),
    ).toBeVisible();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(3);
    expect(await chips(page)).toEqual([
      'Status · Active',
      'Admin role · Super admin, Delegated admin',
      '2-step verification · Not enrolled',
    ]);
    const counts = await statusCounts(page, 'users');
    expect(counts.matching).toBe(count);
    expect(await headerIds(page)).not.toContain('adminRole');
    await shot(page, 'FS-06', 'landing-no-column');

    await showColumn(page, 'Admin role');
    const displayed = await headers(page);
    const names = displayed.map((header) => header.text);
    expect(names.indexOf('Admin role')).toBe(names.indexOf('Status') + 1);
    const ids = await headerIds(page);
    expect(ids.indexOf('adminRole')).toBe(ids.indexOf('status') + 1);
    const header = page.locator('.ag-header-cell[col-id="adminRole"]');
    await expect(header.locator('.ag-header-cell-menu-button')).toHaveCount(1);
    const sortBefore = await header.getAttribute('aria-sort');
    await header.locator('.ag-header-cell-text').click();
    await expect
      .poll(async () => header.getAttribute('aria-sort'))
      .toBe(sortBefore);
    await expect
      .poll(async () => (await chips(page)).join(' | '))
      .toContain('Admin role');
    expect((await statusCounts(page, 'users')).matching).toBe(count);
    await shot(page, 'FS-06', 'admin-role-column');

    await openFleetStatus(page);
    const again = await countOf(
      page,
      'Users status',
      'Admins without 2-step verification',
    );
    await page
      .getByRole('link', { name: /admins without 2-step verification/ })
      .first()
      .click();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(3);
    expect((await statusCounts(page, 'users')).matching).toBe(again);
    expect(await headerIds(page)).toContain('adminRole');
    await shot(page, 'FS-06', 'column-kept-after-return');
  });

  test('FS-07 the Admin role editor, with a user who holds both flags', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const count = await countOf(
      page,
      'Users status',
      'Admins without 2-step verification',
    );
    await page
      .getByRole('link', { name: /admins without 2-step verification/ })
      .first()
      .click();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(3);

    const label = 'Admin role · Super admin, Delegated admin';
    await page.getByRole('button', { name: label, exact: true }).click();
    const editor = page.locator('app-user-filter [role="dialog"]');
    await expect(
      editor.getByRole('heading', { name: 'Admin role' }),
    ).toBeVisible();
    await expect(
      editor.getByRole('checkbox', { name: 'Super admin' }),
    ).toBeChecked();
    await expect(
      editor.getByRole('checkbox', { name: 'Delegated admin' }),
    ).toBeChecked();
    await expect(
      editor.getByRole('checkbox', { name: 'Not an admin' }),
    ).not.toBeChecked();
    await shot(page, 'FS-07', 'editor-mouse');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await expect
      .poll(async () => (await focused(page)).text)
      .toContain('Admin role');
    await shot(page, 'FS-07', 'focus-returned');

    await page.keyboard.press('Enter');
    await expect(editor).toBeVisible();
    await tabUntil(page, (info) => info.text === 'Cancel');
    await page.keyboard.press('Enter');
    await expect(editor).toBeHidden();
    expect((await focused(page)).text).toContain('Admin role');

    const query = await appPost(page, '/api/users/query', {
      predicates: [
        { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
      ],
      limit: 500,
    });
    expect(query.status).toBe(200);
    const pageAnswer = query.body as {
      page: {
        rows: {
          primaryEmail: string;
          isAdmin: boolean;
          isDelegatedAdmin: boolean;
        }[];
      };
    };
    const both = pageAnswer.page.rows.find(
      (row) => row.isAdmin && row.isDelegatedAdmin,
    );
    if (!both) throw new Error('The mock holds no user with both admin flags.');
    const email = both.primaryEmail;

    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect.poll(async () => (await chips(page)).length).toBe(0);
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page
      .getByRole('combobox', { name: 'Filter field' })
      .fill('Primary email');
    await page
      .getByRole('option', { name: 'Primary email', exact: true })
      .click();
    const emailEditor = page.locator('app-user-filter [role="dialog"]');
    await expect(
      emailEditor.getByRole('heading', { name: 'Primary email' }),
    ).toBeVisible();
    await emailEditor.getByLabel('Value').fill(email);
    await emailEditor.getByRole('button', { name: 'Apply' }).click();
    await expect
      .poll(async () => (await statusCounts(page, 'users')).matching, {
        timeout: 120_000,
      })
      .toBe(1);
    await showColumn(page, 'Admin role');
    const cell = page
      .locator(
        '.ag-row:has([col-id="primaryEmail"]) .ag-cell[col-id="adminRole"]',
      )
      .first();
    await expect(cell).toContainText('Super admin');
    await shot(page, 'FS-07', 'both-flags-user');
    expect(count).toBeGreaterThan(0);
  });

  test('FS-08 Auto-update expiration, its operators, Is empty, and Reset', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const expired = await countOf(page, 'Auto-update expiration', 'Expired');
    const noData = await countOf(page, 'Auto-update expiration', 'No data');

    await page
      .getByRole('link', { name: /auto-update Expired/ })
      .first()
      .click();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(2);
    expect((await statusCounts(page, 'devices')).matching).toBe(expired);

    await showColumn(page, 'Auto-update expiration');
    const ids = await headerIds(page);
    expect(ids.indexOf('autoUpdateThrough')).toBe(ids.indexOf('model') + 1);
    const values = (
      await page
        .locator(
          '.ag-row:has([col-id="serialNumber"]) .ag-cell[col-id="autoUpdateThrough"]',
        )
        .allInnerTexts()
    ).map((value) => value.trim());
    expect(values.length).toBeGreaterThan(0);
    const beforeToday = await page.evaluate((texts) => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return texts.every(
        (text) => text.length > 0 && new Date(text).getTime() < start.getTime(),
      );
    }, values);
    expect(beforeToday).toBe(true);
    await shot(page, 'FS-08', 'expiration-column');

    const popup = await (async () => {
      await page
        .locator('.ag-header-cell[col-id="autoUpdateThrough"]')
        .scrollIntoViewIfNeeded();
      await page
        .locator(
          '.ag-header-cell[col-id="autoUpdateThrough"] .ag-header-cell-menu-button',
        )
        .dispatchEvent('click');
      await page.getByRole('menuitem', { name: 'Filter', exact: true }).click();
      return page.locator('.ag-menu.ag-filter-menu');
    })();
    await expect(popup).toBeVisible();
    await popup.getByRole('combobox', { name: 'Filtering operator' }).click();
    const operators = await page.getByRole('option').allInnerTexts();
    expect(operators.map((text) => text.trim())).toEqual([
      'Before',
      'On or after',
      'Between',
      'Is empty',
    ]);
    await page.getByRole('option', { name: 'Is empty', exact: true }).click();
    await popup.locator('.ag-filter-apply-panel-apply-button').click();
    await expect(popup).toBeHidden();
    await expect
      .poll(async () => (await chips(page)).join(' | '), {
        timeout: 120_000,
      })
      .toBe('Status · Active, Disabled | Auto-update expiration is empty');
    await expect
      .poll(async () => (await statusCounts(page, 'devices')).matching, {
        timeout: 120_000,
      })
      .toBe(noData);
    expect(await chips(page)).toContain('Status · Active, Disabled');
    await shot(page, 'FS-08', 'is-empty');

    await page
      .locator(
        '.ag-header-cell[col-id="autoUpdateThrough"] .ag-header-cell-filter-button',
      )
      .dispatchEvent('click');
    await expect(popup).toBeVisible();
    await popup.getByRole('button', { name: 'Reset' }).click();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(1);
    expect(await chips(page)).toEqual(['Status · Active, Disabled']);
    const inDistrict = (await readDevices(page)).devices?.total;
    expect((await statusCounts(page, 'devices')).district).toBe(inDistrict);
    await shot(page, 'FS-08', 'reset');
  });

  test('FS-09 one Read permission each, in its own context', async ({
    page,
    context,
    browser,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await expect
      .poll(async () => (await readSync(page, 'devices'))?.status)
      .toBe('ready');
    await expect
      .poll(async () => (await readSync(page, 'users'))?.status)
      .toBe('ready');

    const usersLink = await createInvitation(
      page,
      env,
      IDENTITY.usersReader,
      'View users',
    );
    const usersPerson = await acceptInvitation(
      browser,
      env,
      usersLink,
      IDENTITY.usersReader.button,
    );
    await confirmInvitation(page, IDENTITY.usersReader);
    await waitForInviterConfirmation(usersPerson.page);
    await usersPerson.page
      .getByRole('link', { name: 'Sign in to Campus Commander' })
      .click();
    await usersPerson.page
      .getByRole('button', { name: IDENTITY.usersReader.button })
      .click();
    await expect(
      usersPerson.page.getByRole('heading', {
        name: 'Your account',
        exact: true,
      }),
    ).toBeVisible({ timeout: 120_000 });
    const usersNav = await navigationLinks(usersPerson.page);
    expect(usersNav).toEqual(expect.arrayContaining(['Users', 'Fleet Status']));
    expect(usersNav).not.toContain('Devices');
    await openFleetStatus(usersPerson.page);
    await expect
      .poll(async () => (await sectionHeadings(usersPerson.page)).join(' | '), {
        timeout: 120_000,
      })
      .toBe('Users status | Users by organization unit');
    await expect(
      usersPerson.page.getByRole('button', { name: 'Refresh Users' }),
    ).toBeVisible();
    await expect(
      usersPerson.page.getByRole('button', { name: 'Refresh Devices' }),
    ).toHaveCount(0);
    await shot(usersPerson.page, 'FS-09', 'users-only-person');
    const usersCount = await countOf(
      usersPerson.page,
      'Users status',
      'Admins without 2-step verification',
    );
    await usersPerson.page
      .getByRole('link', { name: /admins without 2-step verification/ })
      .first()
      .click();
    await expect
      .poll(async () => (await chips(usersPerson.page)).length, {
        timeout: 120_000,
      })
      .toBe(3);
    expect((await statusCounts(usersPerson.page, 'users')).matching).toBe(
      usersCount,
    );
    await shot(usersPerson.page, 'FS-09', 'users-only-landing');
    await usersPerson.context.close();

    const devicesLink = await createInvitation(
      page,
      env,
      IDENTITY.devicesReader,
      'View devices',
    );
    const devicesPerson = await acceptInvitation(
      browser,
      env,
      devicesLink,
      IDENTITY.devicesReader.button,
    );
    await confirmInvitation(page, IDENTITY.devicesReader);
    await waitForInviterConfirmation(devicesPerson.page);
    await devicesPerson.page
      .getByRole('link', { name: 'Sign in to Campus Commander' })
      .click();
    await devicesPerson.page
      .getByRole('button', { name: IDENTITY.devicesReader.button })
      .click();
    await expect(
      devicesPerson.page.getByRole('heading', {
        name: 'Your account',
        exact: true,
      }),
    ).toBeVisible({ timeout: 120_000 });
    const devicesNav = await navigationLinks(devicesPerson.page);
    expect(devicesNav).toEqual(
      expect.arrayContaining(['Devices', 'Fleet Status', 'Jobs']),
    );
    expect(devicesNav).not.toContain('Users');
    await openFleetStatus(devicesPerson.page);
    await expect
      .poll(
        async () => (await sectionHeadings(devicesPerson.page)).join(' | '),
        {
          timeout: 120_000,
        },
      )
      .toBe(
        'Devices status | Devices by organization unit | No recent contact | Battery | Auto-update expiration',
      );
    await expect(
      devicesPerson.page.getByRole('button', { name: 'Refresh Devices' }),
    ).toBeVisible();
    await expect(
      devicesPerson.page.getByRole('button', { name: 'Refresh Users' }),
    ).toHaveCount(0);
    await shot(devicesPerson.page, 'FS-09', 'devices-only-person');
    await devicesPerson.context.close();
  });

  test('FS-10 a quota failure at the one-minute limit', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const before = await quotaWait(page);
    try {
      await setMinimumQuotaWait(page);
      expect(await quotaWait(page)).toBe(60);
      await clearFaults({ port: env.controlPort });
      await addFault(
        { port: env.controlPort },
        {
          kind: 'status',
          method: 'directory.chromeosdevices.list',
          status: 429,
          reason: 'rateLimitExceeded',
          count: 500,
        },
      );
      const countsBefore = await section(page, 'Devices status');
      const mark = await syncMark(page, 'devices');
      await page.getByRole('button', { name: 'Refresh Devices' }).click();
      const sync = await waitForSync(page, 'devices', mark);
      expect(sync.status).toBe('failed');
      await expect
        .poll(async () => (await readSync(page, 'devices'))?.failure ?? '', {
          timeout: 300_000,
        })
        .not.toBe('');
      await expect(page.getByText('Failed').first()).toBeVisible({
        timeout: 120_000,
      });
      const stale = await banners(page);
      expect(stale.map((banner) => banner.title)).toContain(
        'Inventory observation is stale',
      );
      expect(stale.map((banner) => banner.body).join(' ')).toContain(
        'Google limited the requests. Refresh again later. Current data stays visible during refresh.',
      );
      expect(await staleCount(page)).toBe(5);
      const countsAfter = await section(page, 'Devices status');
      expect(countsAfter.rows.map((row) => row.count)).toEqual(
        countsBefore.rows.map((row) => row.count),
      );
      expect(await sectionHeadings(page)).toContain('Users status');
      await shot(page, 'FS-10', 'failed-stale');
      for (const name of [
        'Devices status',
        'Devices by organization unit',
        'No recent contact',
        'Battery',
        'Auto-update expiration',
      ])
        expect((await section(page, name)).stale).toBe(true);

      await clearFaults({ port: env.controlPort });
      await refreshDevicesFromFleetStatus(page);
      await expect
        .poll(async () => staleCount(page), { timeout: 300_000 })
        .toBe(0);
      expect(await banners(page)).toEqual([]);
      await shot(page, 'FS-10', 'recovered');
    } finally {
      await clearFaults({ port: env.controlPort });
      await restoreQuotaWait(page, before);
    }
    expect(await listFaults({ port: env.controlPort })).toEqual([]);
    expect(await quotaWait(page)).toBe(before);
  });

  test('FS-11 Battery data unavailable, then the classes return', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const deviceCounts = await section(page, 'Devices status');
    const autoUpdate = await section(page, 'Auto-update expiration');
    const batteryBefore = await section(page, 'Battery');
    try {
      await clearFaults({ port: env.controlPort });
      await addFault(
        { port: env.controlPort },
        {
          kind: 'status',
          method: 'chrome.telemetry.devices.list',
          status: 500,
          reason: 'backendError',
          count: 500,
        },
      );
      const sync = await refreshDevicesFromFleetStatus(page);
      expect(sync.status).toBe('ready');
      await expect(page.getByText('Failed')).toHaveCount(0);
      const battery = await section(page, 'Battery');
      await expect(page.getByText('Battery data is unavailable')).toBeVisible({
        timeout: 120_000,
      });
      expect(battery.meta).toContain('No data');
      await expect(
        page.getByText(
          'Campus Commander could not read battery telemetry during the last refresh.',
        ),
      ).toBeVisible();
      expect(
        battery.rows
          .filter((row) => row.label !== 'Unavailable')
          .every((row) => row.count === 0),
      ).toBe(true);
      const unavailable = battery.rows.find(
        (row) => row.label === 'Unavailable',
      );
      expect(unavailable?.count).toBeGreaterThan(0);
      expect(unavailable?.href).toContain('battery');
      expect(
        (await section(page, 'Devices status')).rows.map((row) => row.count),
      ).toEqual(deviceCounts.rows.map((row) => row.count));
      expect(
        (await section(page, 'Auto-update expiration')).rows.map(
          (row) => row.count,
        ),
      ).toEqual(autoUpdate.rows.map((row) => row.count));
      await shot(page, 'FS-11', 'battery-unavailable');

      await clearFaults({ port: env.controlPort });
      await refreshDevicesFromFleetStatus(page);
      await expect
        .poll(
          async () =>
            (await section(page, 'Battery')).rows
              .map((row) => row.count)
              .join(','),
          {
            timeout: 300_000,
          },
        )
        .toBe(batteryBefore.rows.map((row) => row.count).join(','));
      await expect(page.getByText('Battery data is unavailable')).toHaveCount(
        0,
      );
      await shot(page, 'FS-11', 'battery-restored');
    } finally {
      await clearFaults({ port: env.controlPort });
      // Restore the battery data for the steps that follow, even when this step fails.
      await refreshDevicesFromFleetStatus(page).catch(() => undefined);
    }
    expect(await listFaults({ port: env.controlPort })).toEqual([]);
  });

  test('FS-12 a user leaves and returns without a reload', async ({
    page,
    context,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const devicesBefore = await section(page, 'Devices status');
    const usersBefore = await section(page, 'Users status');
    const unitsBefore = await section(page, 'Users by organization unit');

    await page
      .getByRole('link', { name: /admins without 2-step verification/ })
      .first()
      .click();
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(3);
    await page
      .locator('.ag-row:has([col-id="primaryEmail"])')
      .first()
      .waitFor();
    const orgUnit = await cellText(page, 'users', 0, 'orgUnitPath');
    const firstLevel = orgUnit.split('/').filter(Boolean)[0];
    if (!firstLevel)
      throw new Error(
        `The first user of the landing holds no organization unit: ${orgUnit}`,
      );
    const unitRow = (rows: { label: string; count: number }[]) =>
      rows.find(
        (row) =>
          row.label === firstLevel ||
          row.label === `/${firstLevel}` ||
          row.label.includes(`/${firstLevel} `) ||
          row.label.endsWith(` ${firstLevel}`),
      );
    const unitBefore = unitRow(unitsBefore.rows);
    if (!unitBefore)
      throw new Error(
        `Users by organization unit holds no row for ${firstLevel}: ${unitsBefore.rows
          .map((row) => row.label)
          .join(' | ')}`,
      );
    const first = page
      .getByRole('button', { name: /^Open details for / })
      .first();
    await first.click();
    await expect
      .poll(async () => new URL(page.url()).pathname, { timeout: 60_000 })
      .toMatch(/^\/users\/[^/]+$/);
    const userId = new URL(page.url()).pathname.split('/').pop() ?? '';
    expect(userId.length).toBeGreaterThan(0);
    await page.getByRole('link', { name: 'Fleet Status' }).click();
    await expect(page.locator('div.sections > section.sec')).toHaveCount(7, {
      timeout: 120_000,
    });
    await page.evaluate(() => {
      (window as { __walkMarker?: number }).__walkMarker = 1;
      (window as { __walkNavs?: number }).__walkNavs =
        performance.getEntriesByType('navigation').length;
    });
    try {
      await removeEntity({ port: env.controlPort }, userId);
      await expect
        .poll(async () => (await readSync(page, 'users'))?.status)
        .toBeDefined();
      await tabUntil(page, (info) => info.text === 'Refresh Users');
      const mark = await syncMark(page, 'users');
      await page.keyboard.press('Enter');
      const sync = await waitForSync(page, 'users', mark);
      expect(sync.status).toBe('ready');

      for (const label of [
        'Active',
        'In district',
        'Admins',
        'Admins without 2-step verification',
      ]) {
        const expected =
          usersBefore.rows.find((row) => row.label === label)!.count - 1;
        await expect
          .poll(
            async () =>
              (await section(page, 'Users status')).rows.find(
                (row) => row.label === label,
              )?.count,
            { timeout: 300_000 },
          )
          .toBe(expected);
      }
      await expect
        .poll(
          async () =>
            unitRow((await section(page, 'Users by organization unit')).rows)
              ?.count,
          { timeout: 300_000 },
        )
        .toBe(unitBefore.count - 1);
      await expect
        .poll(
          async () =>
            (await section(page, 'Devices status')).rows
              .map((row) => row.count)
              .join(','),
          { timeout: 300_000 },
        )
        .toBe(devicesBefore.rows.map((row) => row.count).join(','));
      const marker = await page.evaluate(() => ({
        marker: (window as { __walkMarker?: number }).__walkMarker,
        navsBefore: (window as { __walkNavs?: number }).__walkNavs,
        navsAfter: performance.getEntriesByType('navigation').length,
      }));
      expect(marker.marker).toBe(1);
      expect(marker.navsAfter).toBe(marker.navsBefore);
      await shot(page, 'FS-12', 'counts-drop');

      await restoreEntity({ port: env.controlPort });
      const restoreMark = await syncMark(page, 'users');
      await page.getByRole('button', { name: 'Refresh Users' }).click();
      await waitForSync(page, 'users', restoreMark);
      await expect
        .poll(
          async () =>
            (await section(page, 'Users status')).rows.find(
              (row) => row.label === 'Admins without 2-step verification',
            )?.count,
          { timeout: 300_000 },
        )
        .toBe(
          usersBefore.rows.find(
            (row) => row.label === 'Admins without 2-step verification',
          )!.count,
        );
      for (const label of [
        'Active',
        'In district',
        'Admins',
        'Admins without 2-step verification',
      ])
        await expect
          .poll(
            async () =>
              (await section(page, 'Users status')).rows.find(
                (row) => row.label === label,
              )?.count,
            { timeout: 300_000 },
          )
          .toBe(usersBefore.rows.find((row) => row.label === label)!.count);
      for (const label of ['All organization units', firstLevel])
        await expect
          .poll(
            async () =>
              (await section(page, 'Users by organization unit')).rows.find(
                (row) => row.label === label,
              )?.count,
            { timeout: 300_000 },
          )
          .toBe(unitsBefore.rows.find((row) => row.label === label)!.count);
      await expect
        .poll(
          async () =>
            (await section(page, 'Devices status')).rows
              .map((row) => row.count)
              .join(','),
          { timeout: 300_000 },
        )
        .toBe(devicesBefore.rows.map((row) => row.count).join(','));
      await shot(page, 'FS-12', 'counts-returned');
    } finally {
      await restoreEntity({ port: env.controlPort }).catch(() => undefined);
    }
    expect(await listFaults({ port: env.controlPort })).toEqual([]);
  });

  test('FS-13 direct loads answer the page', async ({
    page,
    context,
    browser,
  }) => {
    const env = environment();
    await signedInPage(page, context, env);
    await openOverview(page);
    const link = await linkOf(
      page,
      'Users status',
      'Admins without 2-step verification',
    );
    const state = await context.storageState();

    for (const path of ['/fleet-status', '/devices', '/users']) {
      const fresh = await browser.newContext({
        baseURL: env.reviewUrl,
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 900 },
        timezoneId: 'America/New_York',
        locale: 'en-US',
        storageState: state,
      });
      const freshPage = await fresh.newPage();
      await freshPage.goto(new URL(path, `${env.reviewUrl}/`).toString());
      await expect(freshPage.getByRole('heading', { level: 1 })).toBeVisible({
        timeout: 120_000,
      });
      await expect(freshPage.getByText('Route unavailable.')).toHaveCount(0);
      await shot(freshPage, 'FS-13', path.replace(/\//g, '-'));
      await fresh.close();
    }

    await page.goto(new URL('/fleet-status', `${env.reviewUrl}/`).toString());
    await expect(page.locator('div.sections > section.sec')).toHaveCount(7, {
      timeout: 120_000,
    });
    await page.reload();
    await expect(page.locator('div.sections > section.sec')).toHaveCount(7, {
      timeout: 120_000,
    });
    await page.goto(new URL(link, `${env.reviewUrl}/`).toString());
    await expect(
      page.getByRole('heading', { name: 'Users', level: 1 }),
    ).toBeVisible({
      timeout: 120_000,
    });
    await expect
      .poll(async () => (await chips(page)).length, { timeout: 120_000 })
      .toBe(3);
    expect(await chips(page)).toEqual([
      'Status · Active',
      'Admin role · Super admin, Delegated admin',
      '2-step verification · Not enrolled',
    ]);
    expect(await headerIds(page)).not.toContain('adminRole');
    await expect(page.getByText('Route unavailable.')).toHaveCount(0);
    await shot(page, 'FS-13', 'direct-link-landing');
  });
});
