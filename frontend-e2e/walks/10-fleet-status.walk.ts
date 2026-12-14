/**
 * The Fleet Status steps of the review walk: FS-01 to FS-13.
 *
 * Each step is one Playwright test whose title starts with its ID, so `--grep FS-10` runs one
 * step on a running stack. Every expected count comes from an application read of the same step
 * or from the control API. No count of the walkthrough enters this file.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './lib/walk-test';
import { environment } from './lib/env';
import { appPost, openByNavigation } from './lib/session';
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
  type DeviceFleetAnswer,
  type FleetSection,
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
  rows,
  showColumn,
  statusCounts,
  waitForRows,
} from './lib/grid';
import {
  IDENTITY,
  acceptInvitation,
  assertWalkGrantsAbsent,
  confirmInvitation,
  createInvitation,
  grantRead,
  navigationLinks,
  revokeReads,
  waitForInviterConfirmation,
  waitForNavigation,
} from './lib/people';
import { prepareStep } from './lib/preconditions';
import { cleanupAll, runStep } from './lib/cleanup';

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

/** The page label of each contact band. */
const CONTACT_ROWS: [
  keyof NonNullable<DeviceFleetAnswer['contact']>,
  string,
][] = [
  ['days0to7', '0 to 7 days'],
  ['days8to28', '8 to 28 days'],
  ['days29to90', '29 to 90 days'],
  ['over90', 'Over 90 days'],
  ['never', 'Never'],
  ['noRecentContact', 'No recent contact'],
];

/** The page label of each battery class. */
const BATTERY_ROWS: [
  keyof NonNullable<DeviceFleetAnswer['battery']>,
  string,
][] = [
  ['normal', 'Normal'],
  ['replaceSoon', 'Replace soon'],
  ['replaceNow', 'Replace now'],
  ['noReport', 'No battery report'],
  ['unavailable', 'Unavailable'],
];

/** The page label of each auto-update band. */
const AUTO_UPDATE_ROWS: [
  keyof NonNullable<DeviceFleetAnswer['autoUpdate']>,
  string,
][] = [
  ['expired', 'Expired'],
  ['within12Months', 'Within 12 months'],
  ['later', 'Later'],
  ['noData', 'No data'],
];

/** Answer one row count of a section, or null when the row is absent. */
function pageCount(found: FleetSection, label: string): number | null {
  return found.rows.find((row) => row.label === label)?.count ?? null;
}

/** Compare every displayed row of a section with its application count. */
function compareRows(
  found: FleetSection,
  expected: readonly (readonly [string, number])[],
  sectionName: string,
): void {
  for (const [label, count] of expected) {
    expect(pageCount(found, label), `${sectionName} row ${label}`).toBe(count);
  }
}

/** Answer a section as `label=count` pairs, so a whole section compares in one poll. */
function pairs(found: FleetSection): string {
  return found.rows.map((row) => `${row.label}=${row.count}`).join(' | ');
}

/** The five sections that hold device counts. */
const DEVICE_SECTIONS = [
  'Devices status',
  'Devices by organization unit',
  'No recent contact',
  'Battery',
  'Auto-update expiration',
];

/** Answer the counts of every device section, so a user change cannot hide behind one section. */
async function deviceCounts(page: Page): Promise<string> {
  const found = await sections(page);
  return DEVICE_SECTIONS.map((heading) => {
    const part = found.find((item) => item.heading === heading);
    if (!part)
      throw new Error(
        `The Fleet Status page holds no section named ${heading}.`,
      );
    return `${heading}: ${pairs(part)}`;
  }).join(' || ');
}

/** Wait until one section reads exactly the expected pairs. */
async function expectPairs(
  page: Page,
  heading: string,
  expected: string,
): Promise<void> {
  await expect
    .poll(async () => pairs(await section(page, heading)), { timeout: 300_000 })
    .toBe(expected);
}

/** Answer whether the sync header line of one entity shows `Failed`. */
async function headerFailed(page: Page, name: string): Promise<boolean> {
  return (
    (await headerLines(page)).find((line) => line.name === name)?.failed ===
    true
  );
}

test.describe('Fleet Status walk', () => {
  test('FS-01 first run before any refresh', async ({ page, context }) => {
    const env = environment();
    await prepareStep(page, context, env, 'empty');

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
    await prepareStep(page, context, env, 'unread-devices');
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
    await prepareStep(page, context, env);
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
    compareRows(
      contact,
      CONTACT_ROWS.map(([key, label]) => [
        label,
        deviceAnswer.contact?.[key] ?? 0,
      ]),
      'No recent contact',
    );
    expect(pageCount(contact, 'No recent contact')).toBe(
      deviceAnswer.contact?.['noRecentContact'],
    );
    expect(
      sum(
        contact.rows
          .filter((row) => row.label !== 'No recent contact')
          .map((row) => row.count),
      ),
    ).toBe(deviceAnswer.devices?.population);

    const battery = await section(page, 'Battery');
    compareRows(
      battery,
      BATTERY_ROWS.map(([key, label]) => [
        label,
        deviceAnswer.battery?.[key] ?? 0,
      ]),
      'Battery',
    );
    expect(sum(battery.rows.map((row) => row.count))).toBe(
      deviceAnswer.devices?.population,
    );

    const autoUpdate = await section(page, 'Auto-update expiration');
    compareRows(
      autoUpdate,
      AUTO_UPDATE_ROWS.map(([key, label]) => [
        label,
        deviceAnswer.autoUpdate?.[key] ?? 0,
      ]),
      'Auto-update expiration',
    );
    expect(sum(autoUpdate.rows.map((row) => row.count))).toBe(
      deviceAnswer.devices?.population,
    );

    // Every displayed organization unit row equals its application count. The last row,
    // Deprovisioned, belongs to the status counts and is not a unit.
    const deviceUnits = await section(page, 'Devices by organization unit');
    for (const row of deviceUnits.rows) {
      if (row.path === null) {
        expect(row.label, 'The extra tree row').toBe('Deprovisioned');
        expect(row.count, 'The Deprovisioned row').toBe(
          deviceAnswer.devices?.deprovisioned,
        );
        continue;
      }
      const expected =
        row.path === '/'
          ? deviceAnswer.devices?.population
          : deviceAnswer.orgUnits?.rows.find((unit) => unit.path === row.path)
              ?.total;
      expect(
        row.count,
        `The unit ${row.path} does not equal its application count.`,
      ).toBe(expected);
    }

    const userUnits = await section(page, 'Users by organization unit');
    for (const row of userUnits.rows) {
      const expected =
        row.path === '/'
          ? userAnswer.users?.total
          : userAnswer.orgUnits?.rows.find((unit) => unit.path === row.path)
              ?.totalUsers;
      expect(
        row.count,
        `The unit ${row.path} does not equal its application count.`,
      ).toBe(expected);
    }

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
    await prepareStep(page, context, env);
    await openOverview(page);
    const heightBefore = await pageHeight(page);

    const deviceRegion = treeBox(page, 'Devices by organization unit rows');
    const chrome = deviceRegion.getByRole('button', {
      name: 'Expand /Chrome Devices',
    });
    await expect(chrome).toHaveAttribute('aria-expanded', 'false');
    await chrome.click();
    await expect(
      deviceRegion.getByRole('button', { name: 'Collapse /Chrome Devices' }),
    ).toHaveAttribute('aria-expanded', 'true');
    const students = deviceRegion.getByRole('button', {
      name: 'Expand /Student Accounts',
    });
    await expect(students).toHaveAttribute('aria-expanded', 'false');
    await students.click();
    await expect(
      deviceRegion.getByRole('button', { name: 'Collapse /Student Accounts' }),
    ).toHaveAttribute('aria-expanded', 'true');
    const deviceBox = await deviceRegion.boundingBox();
    expect(deviceBox!.height).toBeLessThanOrEqual(239);
    expect(await pageHeight(page)).toBe(heightBefore);

    // The header row stays at the top of the box after the rows scroll inside it.
    await deviceRegion.scrollIntoViewIfNeeded();
    const headerCell = deviceRegion
      .locator('th', { hasText: 'Organization unit' })
      .first();
    const headerBefore = await headerCell.boundingBox();
    await deviceRegion.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect
      .poll(async () => Math.round((await headerCell.boundingBox())!.y), {
        timeout: 30_000,
      })
      .toBe(Math.round(headerBefore!.y));
    const regionAfter = await deviceRegion.boundingBox();
    const headerAfter = await headerCell.boundingBox();
    expect(headerAfter!.y).toBeGreaterThanOrEqual(regionAfter!.y - 1);
    expect(headerAfter!.y).toBeLessThanOrEqual(regionAfter!.y + 1);
    expect(headerAfter!.y + headerAfter!.height).toBeLessThanOrEqual(
      regionAfter!.y + regionAfter!.height,
    );
    await shot(page, 'FS-04', 'device-tree-open');

    const userRegion = treeBox(page, 'Users by organization unit rows');
    const userBoxBefore = await userRegion.boundingBox();
    const toggle = await tabUntil(
      page,
      (info) => info.ariaLabel === 'Expand /Employees',
    );
    expect(toggle.ariaLabel).toBe('Expand /Employees');
    await page.keyboard.press('Enter');
    const collapse = userRegion.getByRole('button', {
      name: 'Collapse /Employees',
    });
    await expect(collapse).toBeVisible();
    await expect(collapse).toHaveAttribute('aria-expanded', 'true');
    const afterEnter = await focused(page);
    expect(afterEnter.ariaLabel).toBe('Collapse /Employees');
    await shot(page, 'FS-04', 'user-tree-keyboard');

    const student = await tabUntil(
      page,
      (info) => info.ariaLabel === 'Expand /Student Accounts',
    );
    expect(student.ariaLabel).toBe('Expand /Student Accounts');
    await page.keyboard.press('Enter');
    await expect(
      userRegion.getByRole('button', { name: 'Collapse /Student Accounts' }),
    ).toHaveAttribute('aria-expanded', 'true');
    const userBox = await userRegion.boundingBox();
    expect(Math.round(userBox!.height)).toBe(Math.round(userBoxBefore!.height));
    expect(userBox!.height).toBeLessThanOrEqual(239);
    expect(await pageHeight(page)).toBe(heightBefore);

    // The focused count link sits below the sticky header and inside the box.
    const link = await tabUntil(page, (info) => {
      const label = info.ariaLabel ?? info.text;
      return /users? in \//.test(label) && info.tag === 'a';
    });
    expect(link.text.length).toBeGreaterThan(0);
    const bounds = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element) return null;
      const region = element.closest('.tree-scroll');
      const table = element.closest('table');
      if (!region || !table) return null;
      const row = table.querySelector('tr.mat-mdc-header-row');
      if (!row) return null;
      const linkBox = element.getBoundingClientRect();
      const regionBox = region.getBoundingClientRect();
      const headerBox = row.getBoundingClientRect();
      return {
        text: (element.textContent ?? '').replace(/\s+/g, ' ').trim(),
        top: linkBox.top,
        bottom: linkBox.bottom,
        headerBottom: headerBox.bottom,
        regionTop: regionBox.top,
        regionBottom: regionBox.bottom,
      };
    });
    expect(bounds).not.toBeNull();
    expect(bounds!.text).toBe(link.text);
    expect(bounds!.top).toBeGreaterThanOrEqual(bounds!.headerBottom - 1);
    expect(bounds!.bottom).toBeLessThanOrEqual(bounds!.regionBottom + 1);
    expect(bounds!.top).toBeGreaterThanOrEqual(bounds!.regionTop - 1);
    await shot(page, 'FS-04', 'user-tree-scrolled');
  });

  test('FS-05 each count link of the walkthrough', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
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
      // The page expands the filter from the address on arrival and removes it there.
      await expect
        .poll(() => new URL(page.url()).searchParams.has('filters'), {
          timeout: 60_000,
        })
        .toBe(false);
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
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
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
    await prepareStep(page, context, env);
    await expect
      .poll(async () => (await readSync(page, 'devices'))?.status)
      .toBe('ready');
    await expect
      .poll(async () => (await readSync(page, 'users'))?.status)
      .toBe('ready');
    await assertWalkGrantsAbsent(page);
    let failure: unknown = null;
    try {
      const usersLink = await createInvitation(page, env, IDENTITY.usersReader);
      const usersPerson = await acceptInvitation(
        browser,
        env,
        usersLink,
        IDENTITY.usersReader.button,
      );
      await confirmInvitation(page, IDENTITY.usersReader);
      // S1 design 3.7: the read comes from one access assignment on the root OrgUnit.
      await grantRead(page, IDENTITY.usersReader, 'users');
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
      await waitForNavigation(usersPerson.page);
      const usersNav = await navigationLinks(usersPerson.page);
      expect(usersNav).toEqual([
        'Users',
        'Fleet Status',
        'Jobs',
        'Your account',
      ]);
      await openFleetStatus(usersPerson.page);
      await expect(
        usersPerson.page.locator('header .scope-line'),
      ).toContainText('Your access: Walk Domain');
      await expect
        .poll(
          async () => (await sectionHeadings(usersPerson.page)).join(' | '),
          {
            timeout: 120_000,
          },
        )
        .toBe('Users status | Users by organization unit');
      expect(
        (await headerLines(usersPerson.page)).map((line) => line.name),
      ).toEqual(['Users']);
      expect(await headerFailed(usersPerson.page, 'Users')).toBe(false);
      // State 16 hides both Refresh buttons for a scoped person.
      await expect(
        usersPerson.page.getByRole('button', {
          name: 'Refresh Users',
          exact: true,
        }),
      ).toHaveCount(0);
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
      expect(await chips(usersPerson.page)).toEqual([
        'Status · Active',
        'Admin role · Super admin, Delegated admin',
        '2-step verification · Not enrolled',
      ]);
      const scopedLine = usersPerson.page
        .getByText(/matching users? · [\d,]+ in your access/)
        .filter({ visible: true })
        .first();
      await expect(scopedLine).toBeVisible({ timeout: 120_000 });
      const scopedText = (await scopedLine.innerText())
        .replace(/\s+/g, ' ')
        .trim();
      const matching = Number(
        scopedText.match(/([\d,]+) matching users?/)![1]!.replaceAll(',', ''),
      );
      expect(matching).toBe(usersCount);
      expect(await headerIds(usersPerson.page)).not.toContain('adminRole');
      await shot(usersPerson.page, 'FS-09', 'users-only-landing');
      await usersPerson.context.close();

      const devicesLink = await createInvitation(
        page,
        env,
        IDENTITY.devicesReader,
      );
      const devicesPerson = await acceptInvitation(
        browser,
        env,
        devicesLink,
        IDENTITY.devicesReader.button,
      );
      await confirmInvitation(page, IDENTITY.devicesReader);
      await grantRead(page, IDENTITY.devicesReader, 'devices');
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
      await waitForNavigation(devicesPerson.page);
      const devicesNav = await navigationLinks(devicesPerson.page);
      expect(devicesNav).toEqual([
        'Devices',
        'Fleet Status',
        'Jobs',
        'Your account',
      ]);
      await openFleetStatus(devicesPerson.page);
      await expect(
        devicesPerson.page.locator('header .scope-line'),
      ).toContainText('Your access: Walk Domain');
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
      expect(
        (await headerLines(devicesPerson.page)).map((line) => line.name),
      ).toEqual(['Devices']);
      expect(await headerFailed(devicesPerson.page, 'Devices')).toBe(false);
      await expect(
        devicesPerson.page.getByRole('button', {
          name: 'Refresh Devices',
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        devicesPerson.page.getByRole('button', { name: 'Refresh Users' }),
      ).toHaveCount(0);
      await shot(devicesPerson.page, 'FS-09', 'devices-only-person');
      await devicesPerson.context.close();
    } catch (error) {
      failure = error;
    }
    // Remove each grant even when the other removal fails. A restoration failure propagates
    // through the cleanup pattern of the walk.
    const cleanupErrors = await cleanupAll([
      [
        'Users reader read grant',
        () =>
          revokeReads(page, [
            { person: IDENTITY.usersReader, entity: 'users' },
          ]),
      ],
      [
        'Devices reader read grant',
        () =>
          revokeReads(page, [
            { person: IDENTITY.devicesReader, entity: 'devices' },
          ]),
      ],
    ]);
    if (failure && cleanupErrors.length)
      throw new AggregateError(
        [failure, ...cleanupErrors],
        'The FS-09 step and a read grant restore failed.',
      );
    if (failure) throw failure;
    if (cleanupErrors.length) throw cleanupErrors[0];
  });

  test('FS-10 a quota failure at the one-minute limit', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openOverview(page);

    // The grid before the failure. Its data counts and its first device cross the stale state.
    await openByNavigation(page, 'Devices');
    await waitForRows(page, 'devices');
    const gridBefore = await statusCounts(page, 'devices');
    const firstSerial = await cellText(page, 'devices', 0, 'serialNumber');
    await openFleetStatus(page);
    await expect
      .poll(async () => (await sectionHeadings(page)).length, {
        timeout: 120_000,
      })
      .toBe(7);

    const deviceSections = [
      'Devices status',
      'Devices by organization unit',
      'No recent contact',
      'Battery',
      'Auto-update expiration',
    ];
    const userSections = ['Users status', 'Users by organization unit'];
    const deviceBefore = new Map<string, string>();
    for (const name of deviceSections)
      deviceBefore.set(name, pairs(await section(page, name)));
    const userBefore = new Map<string, string>();
    for (const name of userSections)
      userBefore.set(name, pairs(await section(page, name)));

    const before = await quotaWait(page);
    await runStep(async () => {
      await setMinimumQuotaWait(page);
      expect(await quotaWait(page)).toBe(60);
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
      const mark = await syncMark(page, 'devices');
      await page.getByRole('button', { name: 'Refresh Devices' }).click();
      const sync = await waitForSync(page, 'devices', mark);
      expect(sync.status).toBe('failed');
      await expect
        .poll(async () => (await readSync(page, 'devices'))?.failure ?? '', {
          timeout: 300_000,
        })
        .not.toBe('');
      expect(await headerFailed(page, 'Devices')).toBe(true);
      expect(await headerFailed(page, 'Users')).toBe(false);
      const stale = await banners(page);
      expect(stale.map((banner) => banner.title)).toContain(
        'Inventory observation is stale',
      );
      expect(stale.map((banner) => banner.body).join(' ')).toContain(
        'Google limited the requests. Refresh again later. Current data stays visible during refresh.',
      );
      expect(await staleCount(page)).toBe(deviceSections.length);
      for (const name of deviceSections) {
        const found = await section(page, name);
        expect(found.stale, `${name} stale mark`).toBe(true);
        expect(pairs(found), `${name} counts`).toBe(deviceBefore.get(name));
      }
      for (const name of userSections) {
        const found = await section(page, name);
        expect(found.stale, `${name} stale mark`).toBe(false);
        expect(pairs(found), `${name} counts`).toBe(userBefore.get(name));
      }
      await shot(page, 'FS-10', 'failed-stale');

      // The Devices grid keeps every row and shows the stale state.
      await openByNavigation(page, 'Devices');
      await waitForRows(page, 'devices');
      await expect(
        page.getByText(/Stale inventory · Last complete observation/).first(),
      ).toBeVisible({ timeout: 120_000 });
      const gridNow = await statusCounts(page, 'devices');
      expect(gridNow.matching, 'The stale grid matching count').toBe(
        gridBefore.matching,
      );
      expect(gridNow.district, 'The stale grid district count').toBe(
        gridBefore.district,
      );
      expect(await rows(page, 'devices').count()).toBeGreaterThan(0);
      expect(await cellText(page, 'devices', 0, 'serialNumber')).toBe(
        firstSerial,
      );
      await shot(page, 'FS-10', 'grid-stale');
      await openFleetStatus(page);

      await clearFaults({ port: env.controlPort });
      await refreshDevicesFromFleetStatus(page);
      await expect
        .poll(async () => staleCount(page), { timeout: 300_000 })
        .toBe(0);
      expect(await banners(page)).toEqual([]);
      expect(await headerFailed(page, 'Devices')).toBe(false);
      expect(await headerFailed(page, 'Users')).toBe(false);
      for (const [name, expected] of deviceBefore)
        await expectPairs(page, name, expected);
      for (const [name, expected] of userBefore)
        await expectPairs(page, name, expected);
      await shot(page, 'FS-10', 'recovered');
    }, [
      ['fault rules', () => clearFaults({ port: env.controlPort })],
      ['Quota wait limit', () => restoreQuotaWait(page, before)],
      [
        'fault list',
        async () => {
          expect(await listFaults({ port: env.controlPort })).toEqual([]);
        },
      ],
    ]);
    expect(await quotaWait(page)).toBe(before);
  });

  test('FS-11 Battery data unavailable, then the classes return', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openOverview(page);
    const deviceCounts = await section(page, 'Devices status');
    const autoUpdate = await section(page, 'Auto-update expiration');
    const batteryBefore = await section(page, 'Battery');
    const answer = await readDevices(page);
    const population = answer.devices?.population ?? 0;
    expect(population).toBeGreaterThan(0);
    const populationText = population.toLocaleString('en-US');
    let restored = true;

    await runStep(async () => {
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
      restored = false;
      const sync = await refreshDevicesFromFleetStatus(page);
      expect(sync.status).toBe('ready');
      expect(await headerFailed(page, 'Devices')).toBe(false);
      await expect(page.getByText('Battery data is unavailable')).toBeVisible({
        timeout: 120_000,
      });
      await expect
        .poll(async () => pairs(await section(page, 'Battery')), {
          timeout: 300_000,
        })
        .toBe(
          [
            'Normal=0',
            'Replace soon=0',
            'Replace now=0',
            'No battery report=0',
            `Unavailable=${population}`,
          ].join(' | '),
        );
      const battery = await section(page, 'Battery');
      expect(battery.meta).toContain(`No data ${populationText}`);
      await expect(
        page.getByText(
          'Campus Commander could not read battery telemetry during the last refresh.',
        ),
      ).toBeVisible();
      const unavailable = battery.rows.find(
        (row) => row.label === 'Unavailable',
      );
      expect(unavailable?.href).toContain('battery');
      for (const row of battery.rows.filter(
        (item) => item.label !== 'Unavailable',
      )) {
        expect(row.count, `${row.label} count`).toBe(0);
        expect(row.href, `${row.label} link`).toBeNull();
      }
      expect(pairs(await section(page, 'Devices status'))).toBe(
        pairs(deviceCounts),
      );
      expect(pairs(await section(page, 'Auto-update expiration'))).toBe(
        pairs(autoUpdate),
      );
      await shot(page, 'FS-11', 'battery-unavailable');

      await clearFaults({ port: env.controlPort });
      await refreshDevicesFromFleetStatus(page);
      await expect
        .poll(async () => pairs(await section(page, 'Battery')), {
          timeout: 300_000,
        })
        .toBe(pairs(batteryBefore));
      await expect(page.getByText('Battery data is unavailable')).toHaveCount(
        0,
      );
      restored = true;
      await shot(page, 'FS-11', 'battery-restored');
    }, [
      ['fault rules', () => clearFaults({ port: env.controlPort })],
      [
        'battery data',
        async () => {
          if (!restored) await refreshDevicesFromFleetStatus(page);
        },
      ],
      [
        'fault list',
        async () => {
          expect(await listFaults({ port: env.controlPort })).toEqual([]);
        },
      ],
    ]);
  });

  test('FS-12 a user leaves and returns without a reload', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openOverview(page);
    const devicesBefore = await deviceCounts(page);
    const usersStatus = await section(page, 'Users status');
    const usersBefore = pairs(usersStatus);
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
    const unitBefore = unitsBefore.rows.find(
      (row) => row.path === `/${firstLevel}`,
    );
    if (!unitBefore)
      throw new Error(
        `Users by organization unit holds no row for /${firstLevel}: ${unitsBefore.rows
          .map((row) => `${row.path ?? row.label}`)
          .join(' | ')}`,
      );
    const rootCount = (found: FleetSection) =>
      found.rows.find((row) => row.path === '/')?.count;
    const unitCount = (found: FleetSection) =>
      found.rows.find((row) => row.path === unitBefore.path)?.count;
    // The removed user holds one status, so only that row and the total rows drop by one.
    const statusBefore = await cellText(page, 'users', 0, 'status');
    const droppedRows = new Set([
      statusBefore,
      'In district',
      'Admins',
      'Admins without 2-step verification',
    ]);
    const usersAfter = usersStatus.rows
      .map(
        (row) =>
          `${row.label}=${row.count - (droppedRows.has(row.label) ? 1 : 0)}`,
      )
      .join(' | ');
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
    let restored = true;
    await runStep(async () => {
      await removeEntity({ port: env.controlPort }, userId);
      restored = false;
      await expect
        .poll(async () => (await readSync(page, 'users'))?.status)
        .toBeDefined();
      await tabUntil(page, (info) => info.text === 'Refresh Users');
      const mark = await syncMark(page, 'users');
      await page.keyboard.press('Enter');
      const sync = await waitForSync(page, 'users', mark);
      expect(sync.status).toBe('ready');

      await expect
        .poll(async () => pairs(await section(page, 'Users status')), {
          timeout: 300_000,
        })
        .toBe(usersAfter);
      const unitsNow = await section(page, 'Users by organization unit');
      expect(rootCount(unitsNow)).toBe(rootCount(unitsBefore)! - 1);
      expect(unitCount(unitsNow)).toBe(unitBefore.count - 1);
      expect(await deviceCounts(page)).toBe(devicesBefore);
      const marker = await page.evaluate(() => ({
        marker: (window as { __walkMarker?: number }).__walkMarker,
        navsBefore: (window as { __walkNavs?: number }).__walkNavs,
        navsAfter: performance.getEntriesByType('navigation').length,
      }));
      expect(marker.marker).toBe(1);
      expect(marker.navsAfter).toBe(marker.navsBefore);
      await shot(page, 'FS-12', 'counts-drop');

      await restoreEntity({ port: env.controlPort });
      await refreshUsersFromFleetStatus(page);
      await expect
        .poll(async () => pairs(await section(page, 'Users status')), {
          timeout: 300_000,
        })
        .toBe(usersBefore);
      const unitsBack = await section(page, 'Users by organization unit');
      expect(rootCount(unitsBack)).toBe(rootCount(unitsBefore));
      expect(unitCount(unitsBack)).toBe(unitBefore.count);
      expect(await deviceCounts(page)).toBe(devicesBefore);
      restored = true;
      await shot(page, 'FS-12', 'counts-returned');
    }, [
      [
        'user entity',
        async () => {
          if (!restored) await restoreEntity({ port: env.controlPort });
        },
      ],
      [
        'user data',
        async () => {
          if (!restored) await refreshUsersFromFleetStatus(page);
        },
      ],
      [
        'fault list',
        async () => {
          expect(await listFaults({ port: env.controlPort })).toEqual([]);
        },
      ],
    ]);
  });

  test('FS-13 direct loads answer the page', async ({
    page,
    context,
    browser,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await openOverview(page);
    const link = await linkOf(
      page,
      'Users status',
      'Admins without 2-step verification',
    );
    const state = await context.storageState();

    const targets = [
      {
        path: '/fleet-status',
        heading: 'Fleet Status',
        sections: 7,
        rows: null as 'devices' | 'users' | null,
      },
      {
        path: '/devices',
        heading: 'Devices',
        sections: 0,
        rows: 'devices' as const,
      },
      { path: '/users', heading: 'Users', sections: 0, rows: 'users' as const },
    ];

    for (const target of targets) {
      const fresh = await browser.newContext({
        baseURL: env.reviewUrl,
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 900 },
        timezoneId: 'America/New_York',
        locale: 'en-US',
        storageState: state,
      });
      const freshPage = await fresh.newPage();
      await freshPage.goto(
        new URL(target.path, `${env.reviewUrl}/`).toString(),
      );
      // The loading shell holds one heading and no navigation. The destination must answer.
      await expect(
        freshPage.getByRole('heading', { level: 1, name: target.heading }),
      ).toBeVisible({ timeout: 120_000 });
      await expect(freshPage.getByText('Loading the application.')).toHaveCount(
        0,
      );
      await expect(
        freshPage.getByRole('link', { name: 'Fleet Status', exact: true }),
      ).toBeVisible({ timeout: 120_000 });
      if (target.sections)
        await expect(
          freshPage.locator('div.sections > section.sec'),
        ).toHaveCount(target.sections, { timeout: 120_000 });
      if (target.rows) await waitForRows(freshPage, target.rows);
      await expect(freshPage.getByText('Route unavailable.')).toHaveCount(0);
      await shot(freshPage, 'FS-13', target.path.replace(/\//g, '-'));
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

    // The same filtered address in a fresh context must answer the same landing.
    const linked = await browser.newContext({
      baseURL: env.reviewUrl,
      ignoreHTTPSErrors: true,
      viewport: { width: 1440, height: 900 },
      timezoneId: 'America/New_York',
      locale: 'en-US',
      storageState: state,
    });
    const linkedPage = await linked.newPage();
    await linkedPage.goto(new URL(link, `${env.reviewUrl}/`).toString());
    await expect(
      linkedPage.getByRole('heading', { name: 'Users', level: 1 }),
    ).toBeVisible({ timeout: 120_000 });
    await expect
      .poll(async () => (await chips(linkedPage)).join(' | '), {
        timeout: 120_000,
      })
      .toBe(
        'Status · Active | Admin role · Super admin, Delegated admin | 2-step verification · Not enrolled',
      );
    expect(await headerIds(linkedPage)).not.toContain('adminRole');
    await expect(linkedPage.getByText('Route unavailable.')).toHaveCount(0);
    await shot(linkedPage, 'FS-13', 'direct-link-fresh');
    await linked.close();
  });
});
