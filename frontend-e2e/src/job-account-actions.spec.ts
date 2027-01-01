import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  JOB_ACTION_LABELS,
  jobAccountRowsPageSchema,
  jobDetailSchema,
  jobEventSchema,
  jobListSchema,
  jobSummarySchema,
  userAccountFailureText,
  type JobAccountOutcome,
  type JobAccountRow,
  type JobAction,
  type JobStatus,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';
import { textContrast } from './ui-contrast';
import { expectSidewaysTable, iconGap } from './ui-geometry';

/**
 * Card S4-F5: the Jobs pages of the six account actions.
 *
 * No route creates an account job yet, so `AccountJob` answers the job routes as the API does,
 * and the merged contract parses each answer. The table follows
 * `docs/ui/designs/2026-12-23-user-account-actions-05-suspend-results.png`.
 */

const shots = process.env['ACCOUNT_JOB_SHOTS'] ?? 'dist/account-job-shots';
test.beforeAll(() => mkdirSync(shots, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const now = '2026-12-24T15:00:00.000Z';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};

const status = ['Current status', 'New status'];
const orgUnit = ['Current organization unit', 'New organization unit'];
const longPath =
  '/Schools/Lowell Academy of Arts and Sciences/Students/Grade 8/Homeroom 12';

/** The values that the API sends for each action, the columns, and the cell texts. */
const actions: {
  action: JobAction;
  columns: string[];
  values: [JobAccountRow['currentValue'], JobAccountRow['newValue']];
  texts: string[];
}[] = [
  {
    action: 'suspend-users',
    columns: status,
    values: [false, true],
    texts: ['Active', 'Suspended'],
  },
  {
    action: 'reactivate-users',
    columns: status,
    values: [true, false],
    texts: ['Suspended', 'Active'],
  },
  {
    action: 'move-users',
    columns: orgUnit,
    values: [longPath, '/Former students/2026'],
    texts: [longPath, '/Former students/2026'],
  },
  ...(
    ['sign-out-users', 'require-password-change', 'reset-password'] as const
  ).map((action) => ({
    action,
    columns: [],
    values: [null, null] as [null, null],
    texts: [],
  })),
];

/** The server text of each outcome that has one, from the contract. */
const failureTexts: Partial<Record<JobAccountOutcome, string | null>> = {
  failed: userAccountFailureText('request-failed'),
  unknown: userAccountFailureText('network-failure'),
  skipped: userAccountFailureText('permission-changed'),
};

/** 14 Succeeded, 1 Failed, 1 Unknown, 2 Skipped, and 2 Cancelled users on two pages. */
const mixed = Array.from({ length: 20 }, (_, index): JobAccountOutcome => {
  if (index === 1) return 'failed';
  if (index === 3) return 'unknown';
  if (index === 5 || index === 12) return 'skipped';
  return index === 7 || index === 14 ? 'cancelled' : 'succeeded';
});

/** One account job on the server. A test changes a field, and the next read answers it. */
class AccountJob {
  displayId = 'UAC-002';
  status: JobStatus = 'needs-review';
  revision = 4;
  grants = ['jobs:read', 'users:read'];
  /** The row answers wait for this promise. */
  held: Promise<void> | null = null;
  failRows = false;
  /** Each request of a job route, in order. */
  readonly requests: string[] = [];

  constructor(
    readonly action: JobAction,
    readonly values: [JobAccountRow['currentValue'], JobAccountRow['newValue']],
    public outcomes: JobAccountOutcome[] = mixed,
  ) {}

  private count(...wanted: JobAccountOutcome[]): number {
    return this.outcomes.filter((outcome) => wanted.includes(outcome)).length;
  }

  private get finished(): boolean {
    return this.status !== 'queued' && this.status !== 'running';
  }

  /** The job answer counts an Unknown and a Cancelled user in Failed (S4 design section 10). */
  summary() {
    return jobSummarySchema.parse({
      jobId: `00000000-0000-4000-8000-000000000${this.displayId.slice(-3)}`,
      displayId: this.displayId,
      revision: this.revision,
      action: this.action,
      status: this.status,
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: this.outcomes.length },
      requestedBy: person,
      createdAt: '2026-12-24T14:41:00.000Z',
      startedAt: this.status === 'queued' ? null : '2026-12-24T14:41:02.000Z',
      finishedAt: this.finished ? '2026-12-24T14:43:20.000Z' : null,
      progress: {
        total: this.outcomes.length,
        succeeded: this.count('succeeded'),
        failed: this.count('failed', 'unknown', 'cancelled'),
        unknown: 0,
        skipped: this.count('skipped'),
        expired: 0,
        cancelled: 0,
        pending: this.count('pending'),
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: null,
    });
  }

  detail() {
    const summary = this.summary();
    return jobDetailSchema.parse({
      ...summary,
      confirmedBy: person,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: null,
      canCancel: !this.finished,
      correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      latestActivity: {
        at: '2026-12-24T14:43:20.000Z',
        failed: { count: summary.progress.failed, operations: [] },
        unknown: { count: 0, operations: [] },
      },
      exportFile: null,
      importSource: null,
      plan: null,
      importDisplayId: null,
      planJobs: null,
      executionCounts: null,
    });
  }

  accountRows(query: URLSearchParams) {
    const after = Number(query.get('cursor') ?? 0);
    const limit = Number(query.get('limit'));
    const rest = this.outcomes
      .map((outcome, index) => ({
        operation: index + 1,
        userId: `synthetic-user-${index + 1}`,
        userName: index === 2 ? null : `Person ${index + 1}`,
        primaryEmail: `person${index + 1}@example.org`,
        currentValue: this.values[0],
        newValue: this.values[1],
        outcome,
        failureText: failureTexts[outcome] ?? null,
      }))
      .filter(
        (row) =>
          row.operation > after &&
          (query.get('view') === 'all' || row.outcome === 'failed'),
      );
    const rows = rest.slice(0, limit);
    return jobAccountRowsPageSchema.parse({
      rows,
      totals: {
        all: this.outcomes.length,
        succeeded: this.count('succeeded'),
        failed: this.count('failed'),
        unknown: this.count('unknown'),
        skipped: this.count('skipped'),
        cancelled: this.count('cancelled'),
        pending: this.count('pending'),
      },
      nextCursor:
        rest.length > limit ? String(rows[limit - 1].operation) : null,
    });
  }
}

const jobOf = (action: JobAction, outcomes?: JobAccountOutcome[]) =>
  new AccountJob(
    action,
    actions.find((entry) => entry.action === action)!.values,
    outcomes,
  );

/** Signs in a person with the grants of the first job and answers each job. */
async function signIn(page: Page, ...jobs: AccountJob[]) {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const answer = (json: unknown, code = 200) =>
      route.fulfill({ json, status: code });
    if (url.pathname === '/api/application')
      return answer({
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'client-review',
      });
    if (url.pathname === '/api/auth/session')
      return answer({
        identity: {
          ...person,
          permissionVersion: 1,
          permissions: [],
          grants: jobs[0].grants.map((action) => ({
            action,
            scope: { kind: 'platform' },
          })),
          assetCoverage: jobs[0].grants.map((action) => ({
            action,
            coverage: 'all',
          })),
          preferences: { theme: 'system', navigationCollapsed: false },
        },
        csrfToken: 'a'.repeat(64),
        expiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
      });
    if (url.pathname === '/api/jobs') {
      const wanted = url.searchParams.get('action');
      const rows = jobs
        .filter(({ action }) => !wanted || wanted === action)
        .map((job) => job.summary());
      return answer(
        jobListSchema.parse({
          jobs: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt: now,
        }),
      );
    }
    const [, displayId, part] =
      /^\/api\/jobs\/(UAC-\d+)(?:\/(.+))?$/.exec(url.pathname) ?? [];
    const job = jobs.find((entry) => entry.displayId === displayId);
    if (!job) return answer({});
    job.requests.push(`${part ?? 'job'}${url.search}`);
    if (!part) return answer(job.detail());
    if (part === 'cancel') return answer({});
    if (part !== 'account-rows')
      return answer({ reason: 'job-not-found' }, 404);
    await job.held;
    return job.failRows
      ? answer({ reason: 'job-store-unavailable' }, 503)
      : answer(job.accountRows(url.searchParams));
  });
}

/**
 * Opens the job page. The first open of the event stream repeats the read, and paging waits
 * for a read, so a test starts after both reads.
 */
async function openJob(page: Page, job: AccountJob) {
  await signIn(page, job);
  await page.goto(`/jobs/${job.displayId}`);
  await expect(
    page.getByRole('heading', { name: JOB_ACTION_LABELS[job.action] }),
  ).toBeVisible();
  if (job.held) return;
  await expect.poll(() => job.requests.length).toBe(4);
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
}

const table = (page: Page) =>
  page.getByRole('region', { name: 'Account results table', exact: true });
const rowsOf = (page: Page) => table(page).locator('tbody tr');
const footer = (page: Page) => page.locator('.footer-count');
const activity = (page: Page) => page.locator('.activity p');

/** The counters in the order of the page. */
const counters = (page: Page) =>
  page
    .locator('.counter')
    .evaluateAll((all) =>
      Object.fromEntries(
        all.map((counter) => [
          counter.querySelector('dt')?.textContent?.trim(),
          counter.querySelector('dd')?.textContent?.trim(),
        ]),
      ),
    );

/** The computed color of one design token in the current theme. */
const tokenColor = (page: Page, name: string) =>
  page.evaluate((property) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = `var(${property})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);

async function expectAccessible(page: Page) {
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

/**
 * Saves the page in both themes at both widths. A narrow table also shows its end. Each theme
 * gets one axe check. A measured page gets one at each width, with the rules of the table.
 */
async function capture(page: Page, name: string, measured = false) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const [width, height] of [
      [1440, 900],
      [320, 800],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready);
      // A scrolled page shows the skip link, which waits above the window, in a full-page shot.
      await page.evaluate(() => window.scrollTo(0, 0));
      const shot = (step = '') =>
        page.screenshot({
          path: join(shots, `${name}${step}-${colorScheme}-${width}.png`),
          fullPage: true,
          animations: 'disabled',
        });
      await shot();
      if (measured) await expectReadable(page);
      if (measured || width === 320) await expectAccessible(page);
      if (width === 320 && (await table(page).count())) {
        const slide = (end: boolean) =>
          table(page).evaluate((element, toEnd) => {
            element.scrollLeft = toEnd ? element.scrollWidth : 0;
          }, end);
        await slide(true);
        await shot('-end');
        await slide(false);
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** The measured rules of the table: contrast, icon gaps, one middle line, no cut and no overlap. */
async function expectReadable(page: Page) {
  const region = page.locator('.result-region');
  // One text of each kind, and the chip and the line of every outcome.
  const texts = await region.locator('.status-chip, .outcome-note').all();
  for (const kind of [
    'th',
    '.user-text',
    'tbody td:nth-child(2)',
    '.val-current',
    '.val-new > span:last-child',
    '.tab-count',
    '.footer-count',
  ])
    texts.push(...(await region.locator(kind).all()).slice(0, 1));
  for (const text of texts)
    expect(await textContrast(text)).toBeGreaterThanOrEqual(4.5);
  const icons = await region.locator('.user-cell, .val-new').all();
  for (const cell of icons.slice(0, 6))
    expect(await iconGap(cell)).toBeGreaterThanOrEqual(4);

  const measured = await region.evaluate((element) => {
    const middle = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { top, bottom } = range.getBoundingClientRect();
      return (top + bottom) / 2;
    };
    const rows = [...element.querySelectorAll('tbody tr')].map((row) => {
      const middles = [...row.querySelectorAll('td')].map(middle);
      return Math.max(...middles) - Math.min(...middles);
    });
    const cut = [...element.querySelectorAll('th, td, td *, .footer-count')]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .filter((node) => getComputedStyle(node).display !== 'inline')
      .map((node) => node.textContent?.trim());
    /** The texts of one cell whose boxes share an area. A parent and its child never count. */
    const overlapsIn = (cell: Element) => {
      const holders = [...cell.querySelectorAll('*')].filter((node) =>
        [...node.childNodes].some(
          (child) =>
            child.nodeType === Node.TEXT_NODE && child.nodeValue?.trim(),
        ),
      );
      return holders.flatMap((one, index) =>
        holders
          .slice(index + 1)
          .filter((two) => {
            if (one.contains(two)) return false;
            const [a, b] = [
              one.getBoundingClientRect(),
              two.getBoundingClientRect(),
            ];
            return (
              Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5
            );
          })
          .map((two) => `${one.textContent} × ${two.textContent}`),
      );
    };
    return {
      offset: Math.max(0, ...rows),
      cut,
      overlaps: [...element.querySelectorAll('td')].flatMap(overlapsIn),
      sideways:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });
  expect(measured.offset).toBeLessThanOrEqual(1);
  expect(measured.cut).toEqual([]);
  expect(measured.overlaps).toEqual([]);
  expect(measured.sideways).toBe(0);
}

test('filters the Jobs list by each of the six account actions', async ({
  page,
}) => {
  const jobs = actions.map(({ action }, index) => {
    const job = jobOf(action);
    job.displayId = `UAC-00${index + 1}`;
    return job;
  });
  await signIn(page, ...jobs);
  await page.goto('/jobs');
  const rows = page.locator('.jobs-table tbody tr');
  await expect(rows).toHaveCount(6);
  const openFilter = async () => {
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page.getByRole('option', { name: 'Action', exact: true }).click();
  };

  await openFilter();
  const labels = [
    'Suspend users',
    'Reactivate users',
    'Move users',
    'Sign out users',
    'Require password change',
    'Reset password',
  ];
  const boxes = page.getByRole('checkbox');
  await expect(boxes).toHaveCount(24);
  await expect(boxes.nth(14)).toHaveAccessibleName('Set attributes');
  for (const [index, label] of labels.entries())
    await expect(boxes.nth(15 + index)).toHaveAccessibleName(label);
  await expect(boxes.nth(21)).toHaveAccessibleName('Export users');
  await expect(boxes.nth(22)).toHaveAccessibleName('Validate user import');
  await expect(boxes.last()).toHaveAccessibleName('Import user changes');
  await boxes.last().scrollIntoViewIfNeeded();
  await capture(page, 'jobs-filter');
  await page.keyboard.press('Escape');

  for (const [index, label] of labels.entries()) {
    await openFilter();
    await page.getByRole('checkbox', { name: label, exact: true }).check();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(
      page.getByRole('button', { name: `Action: ${label}`, exact: true }),
    ).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(`UAC-00${index + 1}`);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(rows).toHaveCount(6);
  }
});

test('opens an account job from its row on the Jobs list', async ({ page }) => {
  const job = jobOf('suspend-users');
  await signIn(page, job);
  await page.goto('/jobs');
  const row = page.getByRole('row', { name: /UAC-002/ });
  await expect(row).toContainText('Suspend users');
  await expect(row).toContainText('20 users');
  await capture(page, 'jobs-list');
  await row
    .getByRole('link', { name: 'Open details for job UAC-002' })
    .press('Enter');
  await expect(page).toHaveURL(/\/jobs\/UAC-002$/);
  await expect(
    page.getByRole('heading', { name: 'UAC-002 · 20 users', exact: true }),
  ).toBeVisible();
  await expect(rowsOf(page)).toHaveCount(10);
});

for (const { action, columns, texts } of actions)
  test(`shows the job page of ${JOB_ACTION_LABELS[action]}`, async ({
    page,
  }) => {
    const job = jobOf(action);
    await openJob(page, job);
    await expect(page.getByText('Job UAC-002 · Needs review')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Results', exact: true }),
    ).toBeVisible();
    await expect(table(page).locator('th')).toHaveText([
      'User',
      'Primary email',
      ...columns,
      'Outcome',
    ]);
    const first = rowsOf(page).first();
    await expect(first.locator('td')).toHaveText([
      /Person 1$/,
      'person1@example.org',
      ...texts.map((text) => new RegExp(`${text}$`)),
      'Succeeded',
    ]);
    await expect(
      first.getByRole('link', { name: 'Open details for Person 1' }),
    ).toHaveAttribute('href', '/users/synthetic-user-1');
    // A user without a recorded name shows the email in the User column.
    await expect(rowsOf(page).nth(2).locator('.user-text')).toHaveText(
      'person3@example.org',
    );
    await expect(table(page)).not.toContainText(/true|false/);
    await expect(page.locator('app-job-detail')).not.toContainText(
      /device|reconcil/i,
    );
    // Two reads, and no request to another row route.
    const read = ['job', 'account-rows?view=all&limit=10'];
    expect(job.requests).toEqual([...read, ...read]);
    // Suspend, Move, and Sign out are the three layouts of the table.
    const layouts = ['suspend-users', 'move-users', 'sign-out-users'];
    await capture(page, `job-${action}`, layouts.includes(action));
  });

test('shows every outcome of a mixed job once in the counters, the tabs, and the rows', async ({
  page,
}) => {
  const job = jobOf('suspend-users');
  await openJob(page, job);
  await expect(footer(page)).toHaveText('1–10 of 20 changes');
  expect(job.detail().progress).toMatchObject({
    failed: 4,
    unknown: 0,
    skipped: 2,
    cancelled: 0,
  });
  expect(await counters(page)).toEqual({
    Succeeded: '14',
    Failed: '1',
    Unknown: '1',
    Expired: '0',
    Pending: '0',
    Skipped: '2',
    Cancelled: '2',
  });
  await expect(activity(page)).toHaveText(
    /· 1 operation failed\. 1 operation has an unknown outcome\.$/,
  );
  await expect(page.getByRole('tab')).toHaveText(['All 20', 'Failed 1']);
  await expect(
    page.getByRole('button', { name: /Reconcile|needing attention/ }),
  ).toHaveCount(0);

  const outcome = async (index: number, chip: string, note: string) => {
    const cell = rowsOf(page).nth(index).locator('.outcome-cell');
    await expect(cell.locator('.status-chip')).toHaveText(chip);
    await expect(cell.locator('.outcome-note')).toHaveText(note);
    return cell
      .locator('.outcome-note')
      .evaluate((element) => getComputedStyle(element).color);
  };
  const secondary = await tokenColor(page, '--cc-text-secondary');
  expect(await outcome(1, 'Failed', 'Google refused the change.')).toBe(
    await tokenColor(page, '--cc-status-error-text'),
  );
  expect(
    await outcome(3, 'Unknown', 'The network failed before Google answered.'),
  ).toBe(await tokenColor(page, '--cc-status-warning-text'));
  expect(
    await outcome(
      5,
      'Skipped',
      'The permission for this action changed before this user was changed.',
    ),
  ).toBe(secondary);
  expect(await outcome(7, 'Cancelled', 'Not sent to Google')).toBe(secondary);

  // The rows of both pages add up to the counters.
  const chips = rowsOf(page).locator('.status-chip');
  const outcomes = await chips.allInnerTexts();
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–20 of 20 changes');
  outcomes.push(...(await chips.allInnerTexts()));
  for (const [label, value] of Object.entries(await counters(page)))
    expect(
      outcomes.filter((text) => text.trim() === label),
      `${label} rows`,
    ).toHaveLength(Number(value));
});

test('pages the results and reads Failed from its first page', async ({
  page,
}) => {
  const job = jobOf('move-users');
  await openJob(page, job);
  await expect(footer(page)).toHaveText('1–10 of 20 changes');
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–20 of 20 changes');
  await expect(rowsOf(page)).toHaveCount(10);
  await expect(rowsOf(page).first()).toContainText('Person 11');
  await expect(
    page.getByRole('button', { name: 'Next results page' }),
  ).toBeDisabled();
  await capture(page, 'job-second-page');

  await page.getByRole('tab', { name: /^Failed/ }).click();
  await expect(footer(page)).toHaveText('1–1 of 1 change');
  await expect(rowsOf(page)).toHaveCount(1);
  await expect(rowsOf(page)).toContainText('Person 2');
  await expect(rowsOf(page)).toContainText('Google refused the change.');
  expect((await counters(page))['Unknown']).toBe('1');
  await capture(page, 'job-failed-view');
  expect([...new Set(job.requests)]).toEqual([
    'job',
    'account-rows?view=all&limit=10',
    'account-rows?view=all&cursor=10&limit=10',
    'account-rows?view=failed&limit=10',
  ]);
});

test('shows no wrong count while the rows load and after their read fails', async ({
  page,
}) => {
  const open = {
    Succeeded: '14',
    Failed: '—',
    Unknown: '—',
    Expired: '0',
    Pending: '0',
    Skipped: '2',
    Cancelled: '—',
  };
  const job = jobOf('suspend-users');
  let release: () => void = () => undefined;
  job.held = new Promise((resolve) => (release = resolve));
  await openJob(page, job);
  await expect(activity(page)).toHaveText('Loading results…');
  await expect(rowsOf(page)).toHaveText('Loading results…');
  await expect(page.getByRole('tab')).toHaveText(['All —', 'Failed —']);
  await expect(footer(page)).toHaveText('');
  expect(await counters(page)).toEqual(open);
  await capture(page, 'job-loading');

  job.failRows = true;
  job.held = null;
  release();
  await expect(page.getByRole('alert')).toContainText(
    'Result rows are unavailable.',
  );
  await expect(activity(page)).toHaveText('Result rows are unavailable.');
  await expect(rowsOf(page)).toHaveText('Result rows are unavailable.');
  await expect(page.getByRole('tab')).toHaveText(['All —', 'Failed —']);
  await expect(footer(page)).toHaveText('');
  expect(await counters(page)).toEqual(open);
  await capture(page, 'job-rows-failed');

  job.failRows = false;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(footer(page)).toHaveText('1–10 of 20 changes');
  expect(await counters(page)).toMatchObject({ Failed: '1', Unknown: '1' });
});

test('refreshes a running job after a job-changed event and keeps the page', async ({
  page,
}) => {
  const pending = mixed.map((outcome, index) =>
    index < 8 ? outcome : 'pending',
  );
  const job = jobOf('sign-out-users', pending);
  job.status = 'running';
  await openJob(page, job);
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–20 of 20 changes');
  expect(await counters(page)).toMatchObject({ Succeeded: '4', Pending: '12' });
  await expect(rowsOf(page).nth(2)).toContainText('Pending');
  // The information tone keeps primary text, and only its dot holds the information color.
  const chip = page.locator('.identity .status-chip');
  await expect(chip).toHaveText('Running');
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(chip).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-primary'),
    );
    await expect(chip.locator('.dot')).toHaveCSS(
      'background-color',
      await tokenColor(page, '--cc-status-info'),
    );
  }
  await capture(page, 'job-running');

  job.outcomes = mixed;
  job.status = 'needs-review';
  job.revision += 1;
  await liveStreams(page).waitForOpen('/api/events');
  await liveStreams(page).send(
    '/api/events',
    'job-changed',
    jobEventSchema.parse({
      type: 'job-changed',
      jobId: job.summary().jobId,
      displayId: job.displayId,
      revision: job.revision,
      requestedBy: person.id,
    }),
  );
  await expect(rowsOf(page).nth(2)).toContainText('Skipped');
  await expect(chip).toHaveText('Needs review');
  await expect(footer(page)).toHaveText('11–20 of 20 changes');
  expect(await counters(page)).toMatchObject({
    Succeeded: '14',
    Failed: '1',
    Unknown: '1',
    Pending: '0',
    Cancelled: '2',
  });
  expect(job.requests.at(-1)).toBe('account-rows?view=all&cursor=10&limit=10');
});

/** Opens the cancel question. No text of the page or the question names a device or a reconcile. */
async function askToCancel(page: Page, job: AccountJob, texts: string[]) {
  await openJob(page, job);
  await page
    .getByRole('button', { name: 'Cancel pending work', exact: true })
    .click();
  const question = page.getByRole('alertdialog');
  await expect(question.locator('p')).toHaveText(texts);
  for (const scope of [page.locator('app-job-detail'), question])
    await expect(scope).not.toContainText(/device|reconcil/i);
  return question;
}

test('asks before it cancels a waiting job', async ({ page }) => {
  const job = jobOf(
    'suspend-users',
    mixed.map(() => 'pending'),
  );
  job.status = 'queued';
  const question = await askToCancel(page, job, [
    'No operation has started. All 20 operations end Cancelled.',
    'No request reaches Google. No user changes.',
  ]);
  await capture(page, 'job-cancel-queued');
  await question.getByRole('button', { name: 'Keep job waiting' }).click();
  await expect(question).toHaveCount(0);
  expect(job.requests).not.toContain('cancel');
});

test('asks before it cancels a running job', async ({ page }) => {
  const job = jobOf(
    'suspend-users',
    mixed.map((_, index) => (index < 8 ? 'succeeded' : 'pending')),
  );
  job.status = 'running';
  const question = await askToCancel(page, job, [
    '12 of 20 operations are pending. Those that have not reached Google end Cancelled and never run.',
    'Requests already sent to Google finish and keep their results. The 8 confirmed changes stay. Nothing rolls back.',
  ]);
  await expect(activity(page)).toHaveText(
    /· 8 changes confirmed\. Twelve operations remain pending\.$/,
  );
  await capture(page, 'job-cancel-running');
  await question.getByRole('button', { name: 'Cancel pending work' }).click();
  await expect(question).toHaveCount(0);
  expect(job.requests).toContain('cancel');
});

test('shows an empty job', async ({ page }) => {
  // Until S4-R2 the API answers an empty page for a password reset.
  await openJob(page, jobOf('reset-password', []));
  await expect(rowsOf(page)).toHaveText('No results recorded for this job.');
  await expect(footer(page)).toHaveText('0 changes');
  await capture(page, 'job-empty');
  await page.getByRole('tab', { name: /^Failed/ }).click();
  await expect(rowsOf(page)).toHaveText('No failed changes.');
});

test('shows one user without a link to a person who cannot read users', async ({
  page,
}) => {
  const job = jobOf('require-password-change', ['succeeded']);
  job.displayId = 'UAC-007';
  job.status = 'completed';
  job.grants = ['jobs:read'];
  await openJob(page, job);
  await expect(footer(page)).toHaveText('1–1 of 1 change');
  await expect(activity(page)).toHaveText(
    /· 1 change confirmed\. No operations remain pending\.$/,
  );
  await expect(rowsOf(page).first().locator('td').first()).toHaveText(
    'Person 1',
  );
  await expect(table(page).getByRole('link')).toHaveCount(0);
  await capture(page, 'job-one-user');
});

for (const action of ['move-users', 'sign-out-users'] as const)
  test(`brings the last column of ${JOB_ACTION_LABELS[action]} into a 320 px view by keyboard`, async ({
    page,
  }) => {
    await openJob(page, jobOf(action));
    await expect(rowsOf(page)).toHaveCount(10);
    await expectSidewaysTable(
      page,
      'Account results table',
      rowsOf(page).first().locator('td').last(),
      async () => undefined,
      page.getByRole('tab', { name: /^All/ }),
    );
  });
