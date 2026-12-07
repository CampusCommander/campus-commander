/**
 * The Fleet Status page of the walk.
 *
 * Every count is read from the page or from the application read of the same step. No count of
 * the walkthrough enters a file.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { appGet } from './session';

/** One count row of one section. */
export interface FleetRow {
  label: string;
  count: number;
  /** The accessible name of the count link, or empty for a plain count. */
  aria: string;
  /** The link target of the count, or null for a plain count. */
  href: string | null;
  /** The organization unit path of a tree row, or null for another row. */
  path: string | null;
}

/** One section of the page. */
export interface FleetSection {
  heading: string;
  id: string;
  /** The meta line, such as `<count> devices · No data 0 · Observed Just now`. */
  meta: string;
  /** The height of the box in CSS pixels. */
  height: number;
  /** The offset of the section from the top of the document, so a row of the page is found. */
  top: number;
  /** The offset of the section from the left edge, so sections of one row are found. */
  left: number;
  /** The header row of a tree box stays at the top of the box. */
  rows: FleetRow[];
  stale: boolean;
  toggles: { label: string; open: boolean }[];
}

/** One freshness line of the header. */
export interface FleetHeaderLine {
  name: string;
  text: string;
  age: string;
  failed: boolean;
}

/** One banner of the page. */
export interface FleetBanner {
  title: string;
  body: string;
}

/** Answer the sections of the page, in draw order. */
export async function sections(page: Page): Promise<FleetSection[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('div.sections > section.sec')].map(
      (section) => {
        const text = (element: Element | null | undefined) =>
          (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
        return {
          heading: text(section.querySelector('h2')),
          id: section.getAttribute('aria-labelledby') ?? '',
          meta: text(section.querySelector('p.sec-meta')),
          height: Math.round(section.getBoundingClientRect().height),
          top: Math.round(section.getBoundingClientRect().top + window.scrollY),
          left: Math.round(section.getBoundingClientRect().left),
          stale: section.classList.contains('is-stale'),
          rows: [...section.querySelectorAll('tr.mat-mdc-row')].map((row) => {
            const cells = [...row.querySelectorAll('td')];
            const link = row.querySelector('a.count-link');
            const rawLabel = text(cells[0]);
            const aria = link?.getAttribute('aria-label') ?? '';
            const unit = /\b(?:devices?|users?) in (.*)$/.exec(aria);
            return {
              label: rawLabel
                .replace(
                  /^(expand_more|chevron_right|chevron_left|Expand|Collapse)\s*/,
                  '',
                )
                .trim(),
              count: Number(text(cells[1]).replace(/[^0-9]/g, '')),
              aria,
              href: link?.getAttribute('href') ?? null,
              path: unit
                ? unit[1] === 'all organization units'
                  ? '/'
                  : unit[1]!
                : null,
            };
          }),
          toggles: [...section.querySelectorAll('button.twist')].map(
            (toggle) => ({
              label: toggle.getAttribute('aria-label') ?? '',
              open: toggle.getAttribute('aria-expanded') === 'true',
            }),
          ),
        };
      },
    ),
  );
}

/** Answer one section by its heading. */
export async function section(
  page: Page,
  heading: string,
): Promise<FleetSection> {
  const found = (await sections(page)).find((item) => item.heading === heading);
  if (!found)
    throw new Error(`The Fleet Status page holds no section named ${heading}.`);
  return found;
}

/** Answer the headings of the page, in draw order. */
export async function sectionHeadings(page: Page): Promise<string[]> {
  return (await sections(page)).map((item) => item.heading);
}

/** Answer the freshness lines of the header. */
export async function headerLines(page: Page): Promise<FleetHeaderLine[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('p.fresh')].map((line) => {
      const text = (element: Element | null | undefined) =>
        (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        name: text(line.querySelector('.what')),
        text: text(line),
        age: text(line.querySelector('.age')),
        failed: !!line.querySelector('.failed'),
      };
    }),
  );
}

/** Answer the banners of the page. */
export async function banners(page: Page): Promise<FleetBanner[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('section.banner')].map((banner) => ({
      title: (banner.querySelector('h2')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
      body: (banner.querySelector('p')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    })),
  );
}

/** Answer the number of sections that carry the stale mark. */
export async function staleCount(page: Page): Promise<number> {
  return page.locator('section.sec.is-stale').count();
}

/** Answer the box of one tree, so a step can measure it and scroll it. */
export function treeBox(page: Page, regionLabel: string): Locator {
  return page.getByRole('region', { name: regionLabel, exact: true });
}

/** Answer the page height in CSS pixels. */
export async function pageHeight(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
  );
}

/** The device Fleet Status answer of the application. */
export interface DeviceFleetAnswer {
  devices?: {
    active: number;
    disabled: number;
    deprovisioned: number;
    total: number;
    population: number;
  };
  orgUnits?: { rows: { path: string; total: number }[] };
  contact?: Record<string, number>;
  battery?: Record<string, number>;
  autoUpdate?: Record<string, number>;
}

/** The user Fleet Status answer of the application. */
export interface UserFleetAnswer {
  users?: {
    active: number;
    suspended: number;
    archived: number;
    total: number;
    admins: number;
    adminsWithoutTwoStep: number;
  };
  orgUnits?: { rows: { path: string; totalUsers: number }[] };
}

/** Read the device Fleet Status answer of the same step. */
export async function readDevices(
  page: Page,
  timeZone = 'America/New_York',
): Promise<DeviceFleetAnswer> {
  const answer = await appGet(
    page,
    `/api/devices/fleet-status?timeZone=${encodeURIComponent(timeZone)}`,
  );
  if (answer.status !== 200)
    throw new Error(`GET /api/devices/fleet-status answered ${answer.status}.`);
  return answer.body as DeviceFleetAnswer;
}

/** Read the user Fleet Status answer of the same step. */
export async function readUsers(page: Page): Promise<UserFleetAnswer> {
  const answer = await appGet(page, '/api/users/fleet-status');
  if (answer.status !== 200)
    throw new Error(`GET /api/users/fleet-status answered ${answer.status}.`);
  return answer.body as UserFleetAnswer;
}

/** Open the Fleet Status page from any page of the application. */
export async function openFleetStatus(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Fleet Status', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Fleet Status', level: 1 }),
  ).toBeVisible();
}

/** Find one row of a section by its label, its path label, or its name. */
function findRow(
  found: {
    rows: { label: string; count: number; aria: string; href: string | null }[];
  },
  label: string,
) {
  return found.rows.find(
    (item) =>
      item.label === label ||
      item.label === `/${label}` ||
      item.label.endsWith(` ${label}`),
  );
}

/** The count of one row of one section, read from the page. */
export async function countOf(
  page: Page,
  heading: string,
  label: string,
): Promise<number> {
  let count: number | null = null;
  await expect
    .poll(
      async () => {
        try {
          const found = await section(page, heading);
          count = findRow(found, label)?.count ?? null;
          return count;
        } catch {
          count = null;
          return null;
        }
      },
      { timeout: 120_000 },
    )
    .not.toBeNull();
  if (count === null)
    throw new Error(`The section ${heading} holds no row named ${label}.`);
  return count;
}

/** The link of one row of one section, read from the page. */
export async function linkOf(
  page: Page,
  heading: string,
  label: string,
): Promise<string> {
  const found = await section(page, heading);
  const row = findRow(found, label);
  if (!row?.href)
    throw new Error(`The row ${label} of ${heading} carries no link.`);
  return row.href;
}

/** Land on one drill-through and answer the count of its link. */
export async function land(
  page: Page,
  sectionName: string,
  label: string,
): Promise<number> {
  const found = await section(page, sectionName);
  const row = findRow(found, label);
  if (!row?.href || !row.aria)
    throw new Error(`The row ${label} of ${sectionName} carries no link.`);
  const target = row.href.split('?')[0]!;
  await page.getByRole('link', { name: row.aria, exact: true }).first().click();
  await expect
    .poll(async () => new URL(page.url()).pathname, { timeout: 120_000 })
    .toBe(target);
  return row.count;
}
