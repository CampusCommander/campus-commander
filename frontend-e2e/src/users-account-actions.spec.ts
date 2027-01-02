import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userAccountFailureText,
  userAccountJobReceiptSchema,
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  userAccountPreviewSchema,
  userAccountTargetsPageSchema,
  userPageSchema,
  userRowSchema,
  userSelectionSpecSchema,
  type JobAccountOutcome,
  type JobAction,
  type UserAccountExclusionReason,
  type UserAccountPreview,
  type UserAccountTarget,
  type UserRow,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { clickTwice, readSession, settle, takeOver } from './page-actions';
import { menuTextContrast, textContrast } from './ui-contrast';
import {
  checkTableFocus,
  expectStackedDetailsFocus,
  expectStackedDetailsRows,
} from './ui-focus';
import { textBox } from './ui-geometry';

/**
 * Card S4-F1: the bulk dialogs of Suspend, Reactivate, Sign out, and Require password change.
 *
 * `Campus` answers the account routes as `api/src/app/users/user-account-previews.ts` does. It
 * keeps one job for each preview, and the merged contract parses each request and each answer. The
 * scenario is the one of `docs/ui/designs/2026-12-23-user-account-actions-notes.md`.
 */

const shots =
  process.env['ACCOUNT_ACTION_SHOTS'] ?? 'dist/account-action-shots';
/** A module that exports `inspectState`, the collision check of the S4 spacing review. */
const collisionCheck = process.env['ACCOUNT_ACTION_COLLISION_CHECK'];
test.beforeAll(() => mkdirSync(shots, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const now = Date.parse('2026-11-01T14:42:00.000Z');
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const lee = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Lee Tran',
};
const kim = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Kim Ode',
};

type AccountAction =
  | 'suspend'
  | 'reactivate'
  | 'sign-out'
  | 'require-password-change';
const jobActions: Record<AccountAction, JobAction> = {
  suspend: 'suspend-users',
  reactivate: 'reactivate-users',
  'sign-out': 'sign-out-users',
  'require-password-change': 'require-password-change',
};

const people = [
  'Aaliyah Brooks',
  'Aaron Whitfield',
  'Abdul Karim',
  'Abigail Chen',
  'Adam Novak',
  'Adriana Flores',
  'Ahmed Hassan',
  'Aiden Murphy',
  'Aisha Rahman',
  'Alan Brennan',
  'Alejandro Ruiz',
  'Alice Thornton',
  'Amara Okafor',
  'Ana Sofia Reyes',
  'Andre Silva',
  'Anika Shah',
  'Antonio Bianchi',
  'Arjun Mehta',
  'Ava Lindqvist',
  'Benjamin Osei',
  'Bianca Rossi',
  'Brianna Walsh',
  'Caleb Nguyen',
];
const idOf = (name: string) =>
  `1100000000000000000${String(people.indexOf(name) + 1).padStart(2, '0')}`;

const userRow = (name: string): UserRow =>
  userRowSchema.parse({
    userId: idOf(name),
    primaryEmail: `${name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    orgUnitPath: '/Students/High School',
    givenName: name.split(' ')[0],
    familyName: name.split(' ').at(-1),
    fullName: name,
    suspended: ['Adam Novak', 'Bianca Rossi'].includes(name),
    suspensionReason: null,
    archived: false,
    lastLoginTime: at(-900),
    creationTime: at(-500_000),
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: name === 'Aaron Whitfield',
    department: null,
    title: null,
    aliases: [],
    customSchemas: {},
    lastEntitySync: at(-30),
    stale: false,
    recordVersion: 1,
  });

type AccountRoute = 'prepare' | 'targets' | 'confirm' | 'job' | 'rows';
/** A refusal, a held answer, or an answer that the browser cannot read after the job started. */
type Fault =
  | [status: number, reason: string]
  | { after: 'drop' | 'broken' | number }
  | { until: Promise<void> };

interface KeptPreview {
  preview: UserAccountPreview;
  targets: UserAccountTarget[];
  job: string | null;
}

/** The part of the server that these dialogs use. A test changes a field before a request. */
class Campus {
  person = lee;
  permissionVersion = 1;
  grants = [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'users:export',
    'jobs:read',
  ];
  readonly users = people.map(userRow);
  selected = 0;
  /** The selected users that left the read access of the person. */
  outside = 2;
  /** The users outside the write access of the person. */
  readonly unwritable = new Set<string>();
  readonly roles: Record<string, 'super' | 'delegated'> = {
    [idOf('Aaron Whitfield')]: 'delegated',
    [idOf('Alan Brennan')]: 'super',
  };
  outcomes: Record<string, [JobAccountOutcome, string]> = {
    [idOf('Aiden Murphy')]: ['failed', 'permission-denied'],
    [idOf('Alejandro Ruiz')]: ['unknown', 'network-failure'],
  };
  /** The jobs run until a test ends them, all together or one job by its ID. */
  running = false;
  readonly ended = new Set<string>();
  readonly faults: Partial<Record<AccountRoute, Fault[]>> = {};
  readonly previews: KeptPreview[] = [];
  readonly jobs: { displayId: string; kept: KeptPreview; applied: boolean }[] =
    [];
  readonly calls: { route: AccountRoute; path: string; body: unknown }[] = [];

  of(route: AccountRoute) {
    return this.calls.filter((call) => call.route === route);
  }

  /** The exclusion reason of one user, in the order of the API. */
  private reason(
    action: AccountAction,
    user: UserRow,
  ): UserAccountExclusionReason | null {
    if (this.unwritable.has(user.userId)) return 'outside-write-scope';
    if (user.fullName === 'Alan Brennan') return 'connection-account';
    if (action === 'suspend' && user.suspended) return 'already-suspended';
    if (action === 'reactivate' && !user.suspended) return 'already-active';
    return null;
  }

  private prepare(body: unknown): UserAccountPreview {
    const request = userAccountPreviewRequestSchema.parse(body);
    const action = request.action as AccountAction;
    const status = action === 'suspend' || action === 'reactivate';
    const targets = this.users.map(
      (user): UserAccountTarget => ({
        userId: user.userId,
        userName: user.fullName || null,
        primaryEmail: user.primaryEmail,
        orgUnitPath: user.orgUnitPath,
        googleRole:
          action === 'reactivate' ? null : (this.roles[user.userId] ?? null),
        currentValue: status ? user.suspended : null,
        newValue: status ? action === 'suspend' : null,
        reason: this.reason(action, user),
      }),
    );
    const proposed = targets.filter((target) => !target.reason);
    const preview = userAccountPreviewSchema.parse({
      previewId: `00000000-0000-4000-8000-${String(this.previews.length + 1).padStart(12, '0')}`,
      source: 'selection',
      action,
      destination: null,
      preparedAt: at(0),
      expiresAt: at(15),
      digest: String(this.previews.length + 1).padStart(64, 'a'),
      selected: targets.length + this.outside,
      proposed: proposed.length,
      excluded: targets.length - proposed.length + this.outside,
      outside: this.outside,
      googleAdministrators: proposed.filter((target) => target.googleRole)
        .length,
    });
    this.previews.push({ preview, targets, job: null });
    return preview;
  }

  private kept(path: string): KeptPreview {
    const id = path.split('/')[4];
    const kept = this.previews.find((entry) => entry.preview.previewId === id);
    if (!kept) throw new Error(`No preview ${id}`);
    return kept;
  }

  private targets(path: string, query: URLSearchParams) {
    const { targets } = this.kept(path);
    const view = query.get('view');
    const [start, limit] = [
      Number(query.get('cursor')),
      Number(query.get('limit')),
    ];
    const rows = targets.filter(
      (target) =>
        view === 'all' || (view === 'excluded') === (target.reason !== null),
    );
    return userAccountTargetsPageSchema.parse({
      targets: rows.slice(start, start + limit),
      nextCursor: rows.length > start + limit ? String(start + limit) : null,
    });
  }

  /** The first confirm of a preview starts its job. Each other confirm answers the same job. */
  private confirm(path: string, body: unknown): [number, unknown] {
    const kept = this.kept(path);
    const { digest, typedPhrase } =
      userAccountPreviewConfirmRequestSchema.parse(body);
    const first = kept.job === null;
    if (first) {
      const { action } = kept.preview;
      const word =
        action === 'suspend' || action === 'sign-out'
          ? USER_ACCOUNT_CONFIRM_PHRASES[action]
          : null;
      if (digest !== kept.preview.digest)
        return [409, { reason: 'preview-changed' }];
      if (typedPhrase !== word) return [422, { reason: 'phrase-mismatch' }];
      if (!kept.preview.proposed) return [422, { reason: 'nothing-to-update' }];
      kept.job = `UAC-${String(this.jobs.length + 1).padStart(3, '0')}`;
      this.jobs.push({ displayId: kept.job, kept, applied: false });
    }
    return [
      first ? 201 : 200,
      userAccountJobReceiptSchema.parse({
        jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
        displayId: kept.job,
      }),
    ];
  }

  private rowsOf(displayId: string) {
    const job = this.jobs.find((entry) => entry.displayId === displayId);
    if (!job) throw new Error(`No job ${displayId}`);
    const running = this.running && !this.ended.has(displayId);
    const rows = job.kept.targets
      .filter((target) => !target.reason)
      .map((target, index) => {
        const [outcome, failure] = running
          ? (['pending', ''] as const)
          : (this.outcomes[target.userId] ?? (['succeeded', ''] as const));
        return {
          operation: index + 1,
          userId: target.userId,
          userName: target.userName,
          primaryEmail: target.primaryEmail,
          currentValue: target.currentValue,
          newValue: target.newValue,
          outcome,
          failureText: failure ? userAccountFailureText(failure) : null,
        };
      });
    const count = (...wanted: JobAccountOutcome[]) =>
      rows.filter((row) => wanted.includes(row.outcome)).length;
    return { job, running, rows, count };
  }

  /** The job answer counts an Unknown and a Cancelled user in `failed` (S4 design section 10). */
  private job(displayId: string) {
    const { job, running, rows, count } = this.rowsOf(displayId);
    const problems = count('failed', 'unknown', 'cancelled');
    if (!running && !job.applied) {
      job.applied = true;
      for (const row of rows)
        if (row.outcome === 'succeeded' && typeof row.newValue === 'boolean') {
          const user = this.users.find((entry) => entry.userId === row.userId)!;
          user.suspended = row.newValue;
          user.recordVersion += 1;
        }
    }
    return jobDetailSchema.parse({
      jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
      displayId,
      revision: running ? 1 : 2,
      action: jobActions[job.kept.preview.action as AccountAction],
      status: running ? 'running' : problems ? 'needs-review' : 'completed',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: rows.length },
      requestedBy: this.person,
      confirmedBy: this.person,
      createdAt: at(-3),
      startedAt: at(-3),
      finishedAt: running ? null : at(-1),
      progress: {
        total: rows.length,
        succeeded: count('succeeded'),
        failed: problems,
        unknown: 0,
        skipped: count('skipped'),
        expired: 0,
        cancelled: 0,
        pending: count('pending'),
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: null,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: null,
      canCancel: running,
      correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      latestActivity: {
        at: at(-1),
        failed: { count: problems, operations: [] },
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

  private accountRows(displayId: string, query: URLSearchParams) {
    const { rows, count } = this.rowsOf(displayId);
    const [start, limit] = [
      Number(query.get('cursor')),
      Number(query.get('limit')),
    ];
    const shown = rows.filter(
      (row) => query.get('view') === 'all' || row.outcome === 'failed',
    );
    return jobAccountRowsPageSchema.parse({
      rows: shown.slice(start, start + limit),
      totals: {
        all: rows.length,
        succeeded: count('succeeded'),
        failed: count('failed'),
        unknown: count('unknown'),
        skipped: count('skipped'),
        cancelled: count('cancelled'),
        pending: count('pending'),
      },
      nextCursor: shown.length > start + limit ? String(start + limit) : null,
    });
  }

  private account(url: URL, body: unknown): [AccountRoute, () => unknown] {
    const parts = url.pathname.split('/').slice(2);
    if (parts[0] === 'jobs')
      return parts[2] === 'account-rows'
        ? ['rows', () => this.accountRows(parts[1], url.searchParams)]
        : ['job', () => this.job(parts[1])];
    if (parts[3] === 'targets')
      return ['targets', () => this.targets(url.pathname, url.searchParams)];
    if (parts[3] === 'confirm')
      return ['confirm', () => this.confirm(url.pathname, body)];
    return ['prepare', () => this.prepare(body)];
  }

  /** Answer one account request, or the fault that the test put before it. */
  private async answerAccount(route: Route, url: URL): Promise<void> {
    const body = route.request().postDataJSON() as unknown;
    const [name, work] = this.account(url, body);
    this.calls.push({ route: name, path: url.pathname + url.search, body });
    const fault = this.faults[name]?.shift();
    if (Array.isArray(fault))
      return route.fulfill({ status: fault[0], json: { reason: fault[1] } });
    if (fault && 'until' in fault) await fault.until;
    const result = work();
    const [status, json] =
      name === 'confirm'
        ? (result as [number, unknown])
        : [name === 'prepare' ? 201 : 200, result];
    if (fault && 'after' in fault) {
      // The job started, and the browser does not learn that.
      if (fault.after === 'drop') return route.abort('connectionreset');
      if (fault.after === 'broken')
        return route.fulfill({
          status,
          contentType: 'application/json',
          body: '{"jobId":',
        });
      return route.fulfill({
        status: fault.after,
        json: { reason: 'orchestration-unavailable' },
      });
    }
    return route.fulfill({ status, json });
  }

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (
      path.startsWith('/api/users/account-previews') ||
      path.startsWith('/api/jobs/UAC-')
    )
      return this.answerAccount(route, url);
    if (path === '/api/application')
      return json({
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'client-review',
      });
    if (path === '/api/auth/session')
      return json({
        identity: {
          ...this.person,
          permissionVersion: this.permissionVersion,
          permissions: [],
          grants: this.grants.map((action) => ({
            action,
            scope: { kind: 'platform' },
          })),
          assetCoverage: this.grants.map((action) => ({
            action,
            coverage: 'all',
          })),
          preferences: { theme: 'system', navigationCollapsed: false },
        },
        csrfToken: 'a'.repeat(64),
        expiresAt: at(60),
      });
    if (path === '/api/users/sync')
      return json({
        sync: {
          customerId: 'C0123456',
          generation: 1,
          status: 'ready',
          observedAt: at(-30),
          userCount: this.users.length,
          failure: null,
          startedAt: null,
          checkedAt: null,
          stale: false,
        },
      });
    if (path === '/api/users/attribute-categories')
      return json({
        categories: [],
        limits: {
          categories: 0,
          categoryLimit: 100,
          attributes: 0,
          attributeLimit: 100,
        },
        observedAt: at(-30),
      });
    if (path === '/api/users/org-units') return json({ orgUnits: [] });
    if (path === '/api/users/query')
      return json({
        page: userPageSchema.parse({
          rows: this.users,
          matching: this.users.length,
          total: this.users.length,
          observedAt: at(-30),
          refreshJobId: null,
        }),
      });
    if (path === '/api/users/by-ids') {
      const wanted = (request.postDataJSON() as { userIds: string[] }).userIds;
      return json({
        rows: this.users.filter((user) => wanted.includes(user.userId)),
      });
    }
    if (path === '/api/users/freshness')
      return json({ freshness: { stale: 0, refreshing: false } });
    if (path === '/api/users/selection/resolve') {
      const { rowIds } = request.postDataJSON() as { rowIds: string[] };
      return json({
        selected: Object.fromEntries(
          this.selected ? rowIds.map((id) => [id, true]) : [],
        ),
      });
    }
    if (path.startsWith('/api/users/selection')) {
      if (path.endsWith('/ops'))
        this.selected = this.users.length + this.outside;
      return json({
        selection: userSelectionSpecSchema.parse({
          terms: this.selected ? [{ type: 'all', predicates: [] }] : [],
          added: 0,
          excluded: 0,
          selectedCount: this.selected,
          expiredAt: null,
        }),
      });
    }
    if (path === '/api/customer') return json({ customer: null });
    if (path === '/api/google-connection') return json({ connection: null });
    if (path === '/api/google-connection/health') return json({ health: null });
    if (path === '/api/jobs/activity') return json({ summary: null });
    return route.fulfill({ status: 404, json: {} });
  }
}

const bulkButton = (page: Page) =>
  page.getByRole('button', { name: 'Bulk Actions', exact: true });
const button = (dialog: Locator, name: string) =>
  dialog.getByRole('button', { name, exact: true });
const step = (dialog: Locator, name: string) =>
  dialog.getByRole('heading', { name, exact: true, level: 3 });
const counts = (dialog: Locator) => dialog.locator('.count-equation');
const pager = (dialog: Locator) => dialog.locator('.pager-text');
const problem = (dialog: Locator) => dialog.locator('.action-note');

/** Open the Users page of a new campus with every user selected. */
async function openUsers(page: Page, campus = new Campus()): Promise<Campus> {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await loadUsers(page);
  return campus;
}

async function loadUsers(page: Page) {
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', { name: 'Aaliyah Brooks', exact: true }),
  ).toBeVisible();
}

async function openMenu(page: Page, select = true): Promise<Locator> {
  if (select) {
    const all = page.locator('.lgr-ssrm-selection-footer__select-all');
    const toggle = page.locator('.lgr-ssrm-selection-footer__view-toggle');
    if ((await toggle.count()) > 0 && (await toggle.isDisabled())) {
      await all.click();
      await expect(toggle).toBeEnabled();
    }
  }
  await expect(bulkButton(page)).toBeEnabled();
  await bulkButton(page).click();
  const menu = page.getByRole('menu');
  await settleMenu(menu);
  return menu;
}

/** Choose one entry of Bulk Actions. */
async function choose(page: Page, name: string): Promise<Locator> {
  const menu = await openMenu(page);
  await menu.getByRole('menuitem', { name, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Open the review of one action. */
async function review(page: Page, name: string): Promise<Locator> {
  const dialog = await choose(page, name);
  await expect(step(dialog, 'Review')).toBeFocused();
  await settle(page);
  return dialog;
}

/** Type the word of Suspend or Sign out in the confirm step. */
async function confirmWith(dialog: Locator, word: string) {
  await button(dialog, 'Continue to confirmation').click();
  await dialog.getByRole('textbox').fill(word);
}

const statusCell = (page: Page, name: string) =>
  page
    .getByRole('row', { name: new RegExp(name) })
    .locator('[col-id="status"]');

/** The cell texts of one row, without the icon names. */
const cells = (dialog: Locator, name: string) =>
  dialog
    .locator('tbody tr', { hasText: name })
    .locator('td')
    .evaluateAll((all) =>
      all.map((cell) => {
        const copy = cell.cloneNode(true) as HTMLElement;
        copy
          .querySelectorAll('.material-symbols-outlined')
          .forEach((icon) => icon.remove());
        return [...copy.querySelectorAll('span')]
          .filter(
            (part) => !part.childElementCount || part.matches('.status-chip'),
          )
          .map((part) => part.textContent?.trim())
          .filter(Boolean);
      }),
    );

test.describe('the four actions', () => {
  test('hold the approved places of Bulk Actions (state 01)', async ({
    page,
  }) => {
    await openUsers(page);
    // An empty selection opens the menu with every entry disabled (S5-F2).
    await expect(bulkButton(page)).toBeEnabled();
    const menu = await openMenu(page, false);
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Set attributes',
      'Suspend',
      'Reactivate',
      'Move to OU',
      'Sign out',
      'Require password change',
      'Export',
      'Reports',
      'ImportConnect Google Workspace before you import users.',
    ]);
    for (const item of await menu.getByRole('menuitem').all())
      await expect(item).toBeDisabled();
  });

  test('keep Export and Reports disabled without users:export, and hide them without users:bulk-actions', async ({
    page,
  }) => {
    const campus = new Campus();
    campus.grants = ['users:read', 'users:bulk-actions'];
    await openUsers(page, campus);
    await expect(bulkButton(page)).toBeEnabled();
    const menu = await openMenu(page, true);
    await expect(menu.getByRole('menuitem')).toHaveText([
      'ExportRequires User Export',
      'ReportsRequires User Export',
      'ImportRequires User Write',
    ]);
    for (const item of await menu.getByRole('menuitem').all()) {
      await expect(item).toBeDisabled();
      await expect(item).toHaveAttribute(
        'aria-describedby',
        /bulk-(export|report|import)-reason/,
      );
    }

    const noBulk = new Campus();
    noBulk.grants = noBulk.grants.filter(
      (action) => action !== 'users:bulk-actions',
    );
    await openUsers(page, noBulk);
    await expect(bulkButton(page)).toHaveCount(0);
  });

  test('Suspend goes from the menu to its results (states 03, 04, and 05)', async ({
    page,
  }) => {
    const campus = await openUsers(page);
    campus.running = true;
    const dialog = await review(page, 'Suspend');
    await expect(
      dialog.getByRole('heading', { name: 'Suspend users', level: 2 }),
    ).toBeVisible();
    await expect(dialog.getByText('25 selected users')).toBeVisible();
    await expect(counts(dialog)).toHaveText(
      /25\s*Users\s*=\s*20\s*Proposed\s*\+\s*5\s*Excluded/,
    );
    await expect(dialog.locator('.meta-line')).toHaveText([
      /1 proposed user is a Google administrator\. Review this user before you continue\.$/,
      '2 selected users are outside your access and are left out of the job. The list does not show them.',
    ]);
    await expect(dialog.getByRole('tab')).toHaveText([
      /^\s*All\s*25\s*$/,
      /^\s*Proposed\s*20\s*$/,
      /^\s*Excluded\s*5\s*$/,
    ]);
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Current status',
      'New status',
    ]);
    expect(await cells(dialog, 'Aaliyah Brooks')).toEqual([
      ['Aaliyah Brooks'],
      ['aaliyah.brooks@example.org'],
      ['Active'],
      ['Suspended'],
    ]);
    expect(await cells(dialog, 'Aaron Whitfield')).toEqual([
      ['Aaron Whitfield', 'Delegated admin'],
      ['aaron.whitfield@example.org'],
      ['Active'],
      ['Suspended'],
    ]);
    expect(await cells(dialog, 'Adam Novak')).toEqual([
      ['Adam Novak', 'Excluded · Already suspended'],
      ['adam.novak@example.org'],
      ['Suspended'],
      ['Not updated'],
    ]);
    // The connection account is a super admin too. Its reason stands in place of the role.
    expect((await cells(dialog, 'Alan Brennan'))[0]).toEqual([
      'Alan Brennan',
      'Excluded · Used for the Google connection',
    ]);

    // Each tab and each page reads its own rows.
    await expect(pager(dialog)).toHaveText('1–10 of 23 users');
    await button(dialog, 'Next review page').click();
    await expect(pager(dialog)).toHaveText('11–20 of 23 users');
    await button(dialog, 'Next review page').click();
    await expect(pager(dialog)).toHaveText('21–23 of 23 users');
    await expect(button(dialog, 'Next review page')).toBeDisabled();
    await expect(button(dialog, 'Next review page')).toBeFocused();
    await dialog.getByRole('tab', { name: 'Proposed 20' }).click();
    await expect(pager(dialog)).toHaveText('1–10 of 20 proposed changes');
    await dialog.getByRole('tab', { name: 'Excluded 5' }).click();
    await expect(pager(dialog)).toHaveText('1–3 rows · 5 excluded');
    await expect(dialog.locator('tbody tr')).toHaveCount(3);

    await button(dialog, 'Continue to confirmation').click();
    await expect(step(dialog, 'Suspend 20 users')).toBeFocused();
    await expect(dialog.locator('.confirm-text p')).toHaveText([
      'Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data.',
      'Reactivate restores access.',
      /1 of these users is a Google administrator\.$/,
      '5 excluded users stay out of the job.',
    ]);
    await dialog.getByLabel('Type SUSPEND to confirm').fill('SUSPEND');
    await button(dialog, 'Suspend 20 users').click();

    await expect(step(dialog, 'Saving to Google…')).toBeFocused();
    await expect(dialog.locator('#account-sub')).toHaveText(
      'Job UAC-001 · Running',
    );
    await expect(dialog.getByRole('link', { name: 'UAC-001' })).toHaveAttribute(
      'href',
      '/jobs/UAC-001',
    );
    await expect(dialog.getByRole('progressbar')).toBeVisible();

    campus.running = false;
    await expect(step(dialog, 'Results')).toBeFocused();
    await expect(dialog.locator('#account-sub')).toHaveText(
      'Job UAC-001 · Needs review',
    );
    await expect(dialog.getByText('Finished Nov 1, 9:41 AM')).toBeVisible();
    await expect(
      dialog.getByText('Executed by Lee Tran · Nov 1, 9:41 AM'),
    ).toBeVisible();
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Current status',
      'New status',
      'Outcome',
    ]);
    await expect(pager(dialog)).toHaveText('1–10 of 20 changes');
    await button(dialog, 'Next results page').click();
    await expect(pager(dialog)).toHaveText('11–20 of 20 changes');

    // The grid behind the dialog has the new status, and the selection stays.
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
    await expect(statusCell(page, 'Aiden Murphy')).toHaveText('Active');
    await button(dialog, 'Done').click();
    await expect(dialog).toHaveCount(0);
    await expect(bulkButton(page)).toBeFocused();
    await expect(page.getByText('Total Selected: 25')).toBeVisible();
    expect(campus.of('prepare').map(({ body }) => body)).toEqual([
      {
        gridId: 'users',
        tabId: expect.any(String),
        action: 'suspend',
        destination: null,
      },
    ]);
    expect(JSON.stringify(campus.of('confirm'))).not.toContain(idOf(people[0]));
  });

  test('Reactivate confirms in its review', async ({ page }) => {
    const campus = await openUsers(page);
    const dialog = await review(page, 'Reactivate');
    await expect(
      dialog.getByText('These users can sign in to Google again.'),
    ).toBeVisible();
    await expect(counts(dialog)).toHaveText(
      /25\s*Users\s*=\s*2\s*Proposed\s*\+\s*23\s*Excluded/,
    );
    expect(await cells(dialog, 'Adam Novak')).toEqual([
      ['Adam Novak'],
      ['adam.novak@example.org'],
      ['Suspended'],
      ['Active'],
    ]);
    expect((await cells(dialog, 'Aaliyah Brooks'))[0]).toEqual([
      'Aaliyah Brooks',
      'Excluded · Already active',
    ]);
    await button(dialog, 'Reactivate 2 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await expect(counts(dialog)).toHaveText(
      /2\s*changes\s*=\s*2\s*Succeeded\s*\+\s*0\s*Failed$/,
    );
    await expect(statusCell(page, 'Adam Novak')).toHaveText('Active');
    expect(campus.of('confirm')[0].body).toMatchObject({ typedPhrase: null });
  });

  test('Sign out has no value columns (state 08)', async ({ page }) => {
    const campus = await openUsers(page);
    const dialog = await review(page, 'Sign out');
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
    ]);
    await button(dialog, 'Continue to confirmation').click();
    await expect(step(dialog, 'Sign out 22 users')).toBeFocused();
    await expect(dialog.locator('.confirm-text p')).toHaveText([
      'Google signs these users out in every browser and on every device.',
      'Their password stays the same. They sign in again with it.',
      /1 of these users is a Google administrator\.$/,
      '3 excluded users stay out of the job.',
    ]);
    await dialog.getByLabel('Type SIGN OUT to confirm').fill('SIGN OUT');
    await button(dialog, 'Sign out 22 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Outcome',
    ]);
    expect(campus.of('confirm')[0].body).toMatchObject({
      typedPhrase: 'SIGN OUT',
    });
  });

  test('Require password change names what happens to the password (state 09)', async ({
    page,
  }) => {
    await openUsers(page);
    const dialog = await review(page, 'Require password change');
    await expect(dialog.locator('.change-line')).toHaveText(
      'The present password works until the next sign-in. Then Google asks for a new password. Reset password is different. It replaces the password now, for one user.',
    );
    expect(await cells(dialog, 'Aaliyah Brooks')).toEqual([
      ['Aaliyah Brooks'],
      ['aaliyah.brooks@example.org'],
      ['Stays the same'],
      ['New password required'],
    ]);
    await button(dialog, 'Require password change for 22 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Outcome',
    ]);
  });
});

test.describe('the review', () => {
  test('names a user outside the write access, two administrators, and a user without a name', async ({
    page,
  }) => {
    const campus = new Campus();
    campus.outside = 1;
    campus.unwritable.add(idOf('Abdul Karim'));
    campus.roles[idOf('Aaliyah Brooks')] = 'super';
    campus.users[3].fullName = '';
    await openUsers(page, campus);
    const dialog = await review(page, 'Suspend');
    await expect(dialog.locator('.meta-line')).toHaveText([
      /2 proposed users are Google administrators\. Review these users before you continue\.$/,
      '1 selected user is outside your access and is left out of the job. The list does not show this user.',
    ]);
    expect((await cells(dialog, 'Aaliyah Brooks'))[0]).toEqual([
      'Aaliyah Brooks',
      'Super admin',
    ]);
    expect((await cells(dialog, 'Abdul Karim'))[0]).toEqual([
      'Abdul Karim',
      'Excluded · Outside your access',
    ]);
    expect((await cells(dialog, 'abigail.chen'))[0]).toEqual([
      'abigail.chen@example.org',
    ]);
  });

  test('offers nothing to confirm without a proposed user', async ({
    page,
  }) => {
    const campus = new Campus();
    for (const user of campus.users) user.suspended = false;
    await openUsers(page, campus);
    const dialog = await review(page, 'Reactivate');
    await expect(dialog.getByText('No user needs this change.')).toBeVisible();
    await expect(button(dialog, 'Reactivate 0 users')).toBeDisabled();
    await dialog.getByRole('tab', { name: 'Proposed 0' }).click();
    await expect(dialog.getByText('No rows in this view.')).toBeVisible();
    await inspect(page, 'review-nothing-proposed', dialog);
    await button(dialog, 'Cancel').click();
    await expect(bulkButton(page)).toBeFocused();
    expect(campus.of('confirm')).toEqual([]);
  });
});

test.describe('the typed word', () => {
  test('must be the exact word, and Back clears it', async ({ page }) => {
    const campus = await openUsers(page);
    const dialog = await review(page, 'Suspend');
    await button(dialog, 'Continue to confirmation').click();
    const field = dialog.getByLabel('Type SUSPEND to confirm');
    const submit = button(dialog, 'Suspend 20 users');
    await expect(submit).toBeDisabled();
    for (const wrong of ['suspend', 'SUSP', 'SIGN OUT']) {
      await field.fill(wrong);
      await expect(
        dialog.getByText('The phrase does not match. Type SUSPEND.'),
      ).toBeVisible();
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(submit).toBeDisabled();
      // The field is no form, so Enter sends nothing.
      await field.press('Enter');
    }
    await field.fill('SUSPEND');
    await expect(submit).toBeEnabled();
    await button(dialog, 'Back').click();
    await expect(step(dialog, 'Review')).toBeFocused();
    await button(dialog, 'Continue to confirmation').click();
    await expect(field).toHaveValue('');
    await expect(submit).toBeDisabled();
    await field.fill('  SUSPEND ');
    await submit.click();
    await expect(step(dialog, 'Results')).toBeFocused();
    expect(campus.of('prepare')).toHaveLength(1);
    expect(campus.of('confirm')).toHaveLength(1);
    expect(campus.of('confirm')[0].body).toMatchObject({
      typedPhrase: 'SUSPEND',
    });
  });

  test('stays in its step when the API refuses it', async ({ page }) => {
    const campus = await openUsers(page);
    campus.faults.confirm = [[422, 'phrase-mismatch']];
    const dialog = await review(page, 'Sign out');
    await confirmWith(dialog, 'SIGN OUT');
    await button(dialog, 'Sign out 22 users').click();
    await expect(
      dialog.getByText('The phrase does not match. Type SIGN OUT.'),
    ).toBeVisible();
    await expect(button(dialog, 'Sign out 22 users')).toBeDisabled();
  });
});

test.describe('a refusal', () => {
  const connection =
    'Google Workspace is not connected. Open the Google connection and try again.';
  const unavailable =
    'Campus Commander could not prepare the preview. Try again.';
  const scope =
    'Your access changed after this preview was prepared. Prepare a new preview.';
  const permission = 'You do not have permission to change these accounts.';

  for (const [status, reason, text, again] of [
    [
      409,
      'selection-expired',
      'Your selection expired. Select the users again.',
      false,
    ],
    [422, 'nothing-selected', 'The selection holds no users.', false],
    [
      422,
      'selection-too-large',
      'The selection holds more than 100,000 users. Select fewer users.',
      false,
    ],
    [403, 'forbidden', permission, true],
    [409, 'scope-changed', scope, true],
    [409, 'connection-required', connection, true],
    [503, 'users-unavailable', unavailable, true],
  ] as const)
    test(`of the preview reads its text: ${status} ${reason}`, async ({
      page,
    }) => {
      const campus = await openUsers(page);
      campus.faults.prepare = [[status, reason]];
      const dialog = await choose(page, 'Suspend');
      await expect(problem(dialog)).toHaveText(text);
      await expect(button(dialog, 'Try again')).toHaveCount(again ? 1 : 0);
      if (again) {
        await button(dialog, 'Try again').click();
        await expect(step(dialog, 'Review')).toBeFocused();
      }
      expect(campus.of('prepare')).toHaveLength(again ? 2 : 1);
      await button(dialog, 'Cancel').click();
      await expect(bulkButton(page)).toBeFocused();
    });

  for (const [status, reason, text] of [
    [403, 'forbidden', permission],
    [409, 'scope-changed', scope],
    [410, 'preview-expired', 'The preview expired. Prepare a new preview.'],
    [409, 'preview-changed', 'The preview changed. Prepare a new preview.'],
    [409, 'connection-changed', connection],
  ] as const)
    test(`of the confirm reads its text: ${status} ${reason}`, async ({
      page,
    }) => {
      const campus = await openUsers(page);
      campus.faults.confirm = [[status, reason]];
      const dialog = await review(page, 'Reactivate');
      await button(dialog, 'Reactivate 2 users').click();
      await expect(problem(dialog)).toHaveText(text);
      await button(dialog, 'Try again').click();
      await expect(step(dialog, 'Review')).toBeFocused();
      expect(campus.previews).toHaveLength(2);
      expect(campus.jobs).toHaveLength(0);
    });

  test('of an ended session reads its text', async ({ page }) => {
    const campus = await openUsers(page);
    campus.faults.prepare = [[401, 'session-required']];
    const dialog = await choose(page, 'Suspend');
    await expect(problem(dialog)).toHaveText(permission);
  });
});

test.describe('one job', () => {
  const unclear =
    'Campus Commander did not confirm the job. The job may have started. Retry the confirmation to keep the same preview.';

  /** The two requests are equal, and the campus holds one preview and one job. */
  function expectOneJob(campus: Campus) {
    const [first, second, ...more] = campus.of('confirm');
    expect(more).toEqual([]);
    expect(second).toEqual(first);
    expect(first.body).toEqual({
      digest: campus.previews[0].preview.digest,
      typedPhrase: 'SUSPEND',
    });
    expect(campus.previews).toHaveLength(1);
    expect(campus.jobs.map((job) => job.displayId)).toEqual(['UAC-001']);
  }

  test('comes from a double click', async ({ page }) => {
    const campus = await openUsers(page);
    const dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').dblclick();
    await expect(step(dialog, 'Results')).toBeFocused();
    expect(campus.of('confirm')).toHaveLength(1);
    expect(campus.jobs).toHaveLength(1);
  });

  for (const width of [1440, 320])
    for (const [name, submit, word] of [
      ['Suspend', 'Suspend 20 users', 'SUSPEND'],
      ['Reactivate', 'Reactivate 2 users', null],
      ['Sign out', 'Sign out 22 users', 'SIGN OUT'],
      ['Require password change', 'Require password change for 22 users', null],
    ] as const)
      test(`stays on screen after slow double clicks: ${name} at ${width}`, async ({
        page,
      }) => {
        const campus = await openUsers(page);
        campus.running = true;
        await page.setViewportSize({ width, height: 800 });
        const dialog = await review(page, name);
        if (word) {
          await clickTwice(
            page,
            button(dialog, 'Continue to confirmation'),
            () => expect(step(dialog, submit)).toBeFocused(),
          );
          await dialog.getByRole('textbox').fill(word);
        }
        await clickTwice(page, button(dialog, submit), () =>
          expect(step(dialog, 'Saving to Google…')).toBeFocused(),
        );
        campus.running = false;
        await expect(step(dialog, 'Results')).toBeFocused();
        expect(campus.of('confirm')).toHaveLength(1);
        expect(campus.jobs).toHaveLength(1);
      });

  for (const after of [503, 'drop', 'broken'] as const)
    test(`comes from Retry after an unclear answer (${after})`, async ({
      page,
    }) => {
      const campus = await openUsers(page);
      campus.faults.confirm = [{ after }];
      const dialog = await review(page, 'Suspend');
      await confirmWith(dialog, 'SUSPEND');
      await button(dialog, 'Suspend 20 users').click();
      await expect(problem(dialog)).toHaveText(unclear);
      await button(dialog, 'Retry').dblclick();
      await expect(step(dialog, 'Results')).toBeFocused();
      await expect(dialog.locator('#account-sub')).toContainText('UAC-001');
      expectOneJob(campus);
    });

  test('comes from Retry after Close, and any account action opens it first', async ({
    page,
  }) => {
    const campus = await openUsers(page);
    campus.faults.confirm = [{ after: 503 }];
    let dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(problem(dialog)).toHaveText(unclear);
    await button(dialog, 'Close').last().click();
    await expect(bulkButton(page)).toBeFocused();

    dialog = await choose(page, 'Require password change');
    await expect(
      dialog.getByRole('heading', { name: 'Suspend users', level: 2 }),
    ).toBeVisible();
    await expect(problem(dialog)).toHaveText(unclear);
    await button(dialog, 'Retry').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    expectOneJob(campus);

    // The job ended, so the next action prepares its own preview.
    await button(dialog, 'Done').click();
    await review(page, 'Require password change');
    expect(campus.previews).toHaveLength(2);
  });

  test('comes from Retry after a reload, and another person sees nothing', async ({
    page,
  }) => {
    const campus = await openUsers(page);
    campus.faults.confirm = [{ after: 503 }];
    let dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(problem(dialog)).toHaveText(unclear);

    campus.person = kim;
    await loadUsers(page);
    dialog = await review(page, 'Sign out');
    await expect(
      dialog.getByRole('heading', { name: 'Sign out users', level: 2 }),
    ).toBeVisible();
    // Kim prepared this preview. The kept one of Lee stays alone below.
    campus.previews.pop();

    campus.person = lee;
    await loadUsers(page);
    dialog = await choose(page, 'Reactivate');
    await expect(problem(dialog)).toHaveText(unclear);
    await button(dialog, 'Retry').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    expectOneJob(campus);
  });

  test.describe('while the tab stays open', () => {
    /** Send the confirm of Suspend, and lose its answer. */
    async function loseAnswer(page: Page, campus: Campus): Promise<Locator> {
      campus.faults.confirm = [{ after: 503 }];
      const dialog = await review(page, 'Suspend');
      await confirmWith(dialog, 'SUSPEND');
      await button(dialog, 'Suspend 20 users').click();
      await expect(problem(dialog)).toHaveText(unclear);
      return dialog;
    }

    test('another person sees nothing of an unclear confirm, and its person finds it again', async ({
      page,
    }) => {
      const campus = await openUsers(page);
      let dialog = await loseAnswer(page, campus);
      await takeOver(page, campus, kim);
      await expect(dialog).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Users', exact: true, level: 1 }),
      ).toBeFocused();
      await expect(statusCell(page, 'Aaliyah Brooks')).toBeVisible();
      await page.screenshot({ path: join(shots, 'another-person.png') });

      // Kim gets a preview of her own, and her open dialog closes for Lee too.
      dialog = await review(page, 'Sign out');
      await expect(
        dialog.getByRole('heading', { name: 'Sign out users', level: 2 }),
      ).toBeVisible();
      await takeOver(page, campus, lee);
      await expect(dialog).toHaveCount(0);

      dialog = await choose(page, 'Reactivate');
      await expect(problem(dialog)).toHaveText(unclear);
      await button(dialog, 'Retry').click();
      await expect(step(dialog, 'Results')).toBeFocused();
      const [first, second, ...more] = campus.of('confirm');
      expect(more).toEqual([]);
      expect(second).toEqual(first);
      expect(campus.of('prepare')).toHaveLength(2);
      expect(campus.jobs).toHaveLength(1);
    });

    test('another person never gets the rows that arrive late', async ({
      page,
    }) => {
      const campus = await openUsers(page);
      let release: () => void = () => undefined;
      campus.faults.targets = [
        { until: new Promise<void>((resolve) => (release = resolve)) },
      ];
      const dialog = await choose(page, 'Suspend');
      await expect.poll(() => campus.of('targets').length).toBe(1);
      await takeOver(page, campus, kim);
      await expect(dialog).toHaveCount(0);

      // Kim works on the page when the rows of Lee arrive.
      const tab = page.getByRole('tab', { name: 'Users', exact: true });
      await tab.focus();
      const rows = page.waitForResponse(/\/targets\?/);
      release();
      await (await rows).finished();
      await settle(page);
      await expect(dialog).toHaveCount(0);
      await expect(tab).toBeFocused();
      expect(campus.of('prepare')).toHaveLength(1);
      expect(campus.of('targets')).toHaveLength(1);
    });

    test('another person does not follow the job', async ({ page }) => {
      const campus = await openUsers(page);
      campus.running = true;
      let dialog = await review(page, 'Suspend');
      await confirmWith(dialog, 'SUSPEND');
      await button(dialog, 'Suspend 20 users').click();
      await expect(step(dialog, 'Saving to Google…')).toBeFocused();
      await takeOver(page, campus, kim);
      await expect(dialog).toHaveCount(0);
      // The dialog and the page each read the job once a second. Both stop at their next turn.
      await page.waitForTimeout(1200);
      const reads = campus.of('job').length;
      await page.waitForTimeout(2200);
      expect(campus.of('job')).toHaveLength(reads);

      // Lee follows the job again, and the grid shows its values.
      await takeOver(page, campus, lee);
      await expect.poll(() => campus.of('job').length).toBeGreaterThan(reads);
      dialog = await review(page, 'Reactivate');
      await expect(
        dialog.getByRole('heading', { name: 'Reactivate users', level: 2 }),
      ).toBeVisible();
      expect(campus.of('prepare')).toHaveLength(2);
      campus.running = false;
      await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
      expect(campus.jobs).toHaveLength(1);
    });

    test('the same person keeps the dialog with a new access', async ({
      page,
    }) => {
      const campus = await openUsers(page);
      const dialog = await loseAnswer(page, campus);
      campus.permissionVersion += 1;
      await readSession(page);
      await expect(problem(dialog)).toHaveText(unclear);
      await expect(
        dialog.getByRole('heading', { name: 'Suspend users', level: 2 }),
      ).toBeFocused();
      await button(dialog, 'Retry').click();
      await expect(step(dialog, 'Results')).toBeFocused();
      expectOneJob(campus);
    });
  });

  test('changes the grid after Escape during the confirm', async ({ page }) => {
    const campus = await openUsers(page);
    let release: () => void = () => undefined;
    campus.faults.confirm = [
      { until: new Promise<void>((resolve) => (release = resolve)) },
    ];
    const dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(step(dialog, 'Creating the job…')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(bulkButton(page)).toBeFocused();
    release();
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
    await expect(page.getByText('Total Selected: 25')).toBeVisible();
    expect(campus.jobs).toHaveLength(1);
  });

  test('blocks no other action while it runs, also after Close and a reload', async ({
    page,
  }) => {
    const campus = await openUsers(page);
    campus.running = true;
    let dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(step(dialog, 'Saving to Google…')).toBeFocused();
    await button(dialog, 'Close').last().click();
    await loadUsers(page);
    dialog = await review(page, 'Reactivate');
    await expect(
      dialog.getByRole('heading', { name: 'Reactivate users', level: 2 }),
    ).toBeVisible();
    await button(dialog, 'Close').click();
    campus.running = false;
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
    await review(page, 'Reactivate');
    expect(campus.jobs).toHaveLength(1);
  });

  test('runs beside a second job, and the grid shows both results', async ({
    page,
  }) => {
    const campus = await openUsers(page);
    campus.running = true;
    let dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(dialog.locator('#account-sub')).toHaveText(
      'Job UAC-001 · Running',
    );
    await button(dialog, 'Close').last().click();

    dialog = await review(page, 'Reactivate');
    await button(dialog, 'Reactivate 2 users').click();
    await expect(dialog.locator('#account-sub')).toHaveText(
      'Job UAC-002 · Running',
    );
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Active');
    await expect(statusCell(page, 'Adam Novak')).toHaveText('Suspended');
    await page.screenshot({ path: join(shots, 'two-jobs-running.png') });

    // The first job ends. The dialog and the page still follow the second one.
    campus.ended.add('UAC-001');
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
    await expect(statusCell(page, 'Adam Novak')).toHaveText('Suspended');
    await expect(step(dialog, 'Saving to Google…')).toBeVisible();
    await button(dialog, 'Close').last().click();
    // After a reload the page follows the job of the last confirm.
    await loadUsers(page);
    await expect(statusCell(page, 'Adam Novak')).toHaveText('Suspended');
    campus.ended.add('UAC-002');
    await expect(statusCell(page, 'Adam Novak')).toHaveText('Active');
    await expect(statusCell(page, 'Aaliyah Brooks')).toHaveText('Suspended');
    await page.screenshot({ path: join(shots, 'two-jobs-ended.png') });
    expect(campus.of('confirm')).toHaveLength(2);
    expect(campus.jobs).toHaveLength(2);
  });
});

test('counts the results from the totals of the rows', async ({ page }) => {
  const campus = await openUsers(page);
  const dialog = await review(page, 'Suspend');
  await confirmWith(dialog, 'SUSPEND');
  await button(dialog, 'Suspend 20 users').click();
  await expect(step(dialog, 'Results')).toBeFocused();
  // The job itself counts the Unknown user in `failed`.
  const job = await page.evaluate(async () =>
    (await fetch('/api/jobs/UAC-001')).json(),
  );
  expect(job.progress).toMatchObject({ failed: 2, unknown: 0 });
  await expect(counts(dialog)).toHaveText(
    /20\s*changes\s*=\s*18\s*Succeeded\s*\+\s*1\s*Failed\s*\+\s*1\s*Unknown/,
  );
  await expect(dialog.getByRole('tab')).toHaveText([
    /^\s*All\s*20\s*$/,
    /^\s*Failed\s*1\s*$/,
  ]);
  const reason = (name: string) =>
    dialog.locator('tbody tr', { hasText: name }).locator('.outcome-reason');
  await expect(reason('Alejandro Ruiz')).toHaveText(
    'The network failed before Google answered.',
  );
  await expect(reason('Alejandro Ruiz')).toHaveCSS(
    'color',
    await tokenColor(page, '--cc-status-warning-text'),
  );
  await expect(reason('Aiden Murphy')).toHaveCSS(
    'color',
    await tokenColor(page, '--cc-status-error-text'),
  );
  await dialog.getByRole('tab', { name: 'Failed 1' }).click();
  await expect(pager(dialog)).toHaveText('1–1 of 1 change');
  await expect(dialog.locator('tbody tr')).toHaveCount(1);
  await expect(dialog.locator('tbody tr')).toContainText('Aiden Murphy');
  expect(campus.jobs).toHaveLength(1);
});

test('the keyboard alone suspends the selection', async ({ page }) => {
  const campus = await openUsers(page);
  let release: () => void = () => undefined;
  campus.faults.prepare = [
    { until: new Promise<void>((resolve) => (release = resolve)) },
  ];
  await openMenu(page);
  await page.keyboard.press('Escape');
  await expect(bulkButton(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await settleMenu(page.getByRole('menu'));
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Suspend' })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Suspend users', level: 2 }),
  ).toBeFocused();

  /** Tab goes around inside the dialog in both directions. */
  const stays = async (presses: number) => {
    for (const key of ['Tab', 'Shift+Tab'])
      for (let press = 0; press < presses; press += 1) {
        await page.keyboard.press(key);
        expect(
          await dialog.evaluate((element) =>
            element.contains(document.activeElement),
          ),
        ).toBe(true);
      }
  };
  /** Tab to one control. */
  const reach = async (target: Locator) => {
    for (let press = 0; press < 40; press += 1) {
      if (await target.evaluate((element) => element.matches(':focus'))) return;
      await page.keyboard.press('Tab');
    }
    throw new Error('Tab does not reach the control.');
  };

  await stays(6);
  release();
  await expect(step(dialog, 'Review')).toBeFocused();
  await stays(25);
  await reach(button(dialog, 'Continue to confirmation'));
  await page.keyboard.press('Enter');
  await expect(step(dialog, 'Suspend 20 users')).toBeFocused();
  await stays(8);
  await reach(dialog.getByRole('textbox'));
  await page.keyboard.type('SUSPEND');
  await reach(button(dialog, 'Suspend 20 users'));
  let start: () => void = () => undefined;
  campus.faults.confirm = [
    { until: new Promise<void>((resolve) => (start = resolve)) },
  ];
  campus.running = true;
  await page.keyboard.press('Enter');
  await expect(step(dialog, 'Creating the job…')).toBeFocused();
  await stays(6);
  start();
  await expect(step(dialog, 'Saving to Google…')).toBeVisible();
  campus.running = false;
  await expect(step(dialog, 'Results')).toBeFocused();
  await reach(button(dialog, 'Done'));
  await page.keyboard.press('Enter');
  await expect(bulkButton(page)).toBeFocused();
  expect(campus.jobs).toHaveLength(1);
});

/** The computed color of one design token in the current theme. */
const tokenColor = (page: Page, name: string) =>
  page.evaluate((property) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = `var(${property})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);

/** The texts that their own box or a box around them cuts. A scroll area cuts nothing. */
const cutTexts = (region: Locator) =>
  region.evaluate((root) => {
    const cut: string[] = [];
    for (const element of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
      const text = [...element.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.trim())
        .join('');
      if (
        !text ||
        element.closest('.visually-hidden, .material-symbols-outlined')
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(element);
      const box = range.getBoundingClientRect();
      if (!box.width) continue;
      for (
        let around: Element | null = element;
        around && around !== document.body;
        around = around.parentElement
      ) {
        const style = getComputedStyle(around);
        if (style.overflowX === 'visible' && style.overflowY === 'visible')
          continue;
        if (/auto|scroll/.test(style.overflowX + style.overflowY)) break;
        const edge = around.getBoundingClientRect();
        // The stacked table keeps its header for a screen reader in a box of one pixel.
        if (edge.width <= 1) break;
        if (
          box.left < edge.left - 0.5 ||
          box.right > edge.right + 0.5 ||
          box.top < edge.top - 0.5 ||
          box.bottom > edge.bottom + 0.5
        )
          cut.push(text);
      }
    }
    return cut;
  });

/**
 * Check one step in both themes at 1440 and at 320 pixels: a screenshot, no cut text, no
 * sideways scroll of the page, the whole dialog in the window, and an axe check without a finding.
 */
async function inspect(page: Page, name: string, region: Locator) {
  const report: Record<string, unknown> = {};
  for (const colorScheme of ['light', 'dark'] as const)
    for (const width of [1440, 320]) {
      const height = width === 320 ? 800 : 900;
      const state = `${name}-${colorScheme}-${width}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height });
      await page.mouse.move(width - 2, height - 2);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await settle(page);
      await page.screenshot({ path: join(shots, `${state}.png`) });
      expect(await cutTexts(region), state).toEqual([]);
      const box = (await region.boundingBox())!;
      expect(box.x, state).toBeGreaterThanOrEqual(0);
      expect(box.y, state).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, state).toBeLessThanOrEqual(width);
      expect(box.y + box.height, state).toBeLessThanOrEqual(height);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
        state,
      ).toBe(0);
      const role = await region.getAttribute('role');
      const { violations } = await new AxeBuilder({ page })
        .include(`[role="${role}"]`)
        .analyze();
      expect(
        violations.map((violation) => [
          violation.id,
          violation.nodes.map((node) => node.html),
        ]),
        state,
      ).toEqual([]);
      if (!collisionCheck) continue;
      const { inspectState } = await import(pathToFileURL(collisionCheck).href);
      const result = (await page.evaluate(inspectState, {
        rootsSelector: `[role="${role}"]`,
      })) as {
        overlaps: unknown[];
        tightPairs: unknown[];
        clipped: { container: string }[];
      };
      report[state] = result;
      expect(result.overlaps, state).toEqual([]);
      expect(result.tightPairs, state).toEqual([]);
      // At 320 pixels the column labels stand in the rows, and the header is for a screen reader.
      expect(
        result.clipped.filter((item) => item.container !== 'thead'),
        state,
      ).toEqual([]);
    }
  if (collisionCheck)
    writeFileSync(
      join(shots, `${name}-collisions.json`),
      JSON.stringify(report, null, 2),
    );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** The computed styles of the first match, as one object. */
const styles = (target: Locator, ...names: string[]) =>
  target.first().evaluate((element, wanted) => {
    const style = getComputedStyle(element);
    return Object.fromEntries(
      wanted.map((name) => [name, style.getPropertyValue(name)]),
    );
  }, names);

/** The type of a text: its size, its line height, and its weight. */
const type = async (target: Locator) =>
  Object.values(
    await styles(target, 'font-size', 'line-height', 'font-weight'),
  ).join(' ');

const boxOf = async (target: Locator) => {
  const box = await target.first().boundingBox();
  if (!box) throw new Error('The element has no layout box.');
  return { ...box, right: box.x + box.width, bottom: box.y + box.height };
};

/**
 * The space between the icon and the text of one line, and the distance between their two centers
 * (R9). The icon box of the arrow and of the warning is as wide as its glyph size.
 */
const iconLine = (line: Locator) =>
  line.first().evaluate((element) => {
    const icon = element.querySelector('.material-symbols-outlined')!;
    const glyph = icon.getBoundingClientRect();
    const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (!node.textContent?.trim() || icon.contains(node)) continue;
      const range = document.createRange();
      range.setStart(node, node.textContent.search(/\S/));
      range.setEnd(node, node.textContent.trimEnd().length);
      const text = range.getBoundingClientRect();
      const gap =
        text.left > glyph.left
          ? text.left - glyph.right
          : glyph.left - text.right;
      return {
        size: glyph.width,
        gap: Math.round(gap * 10) / 10,
        offset: Math.abs(
          glyph.top + glyph.height / 2 - (text.top + text.height / 2),
        ),
      };
    }
    throw new Error('The line holds no text.');
  });

test.describe('the measures of the spacing review', () => {
  test('of the toolbar and the menu (R9, R10)', async ({ page }) => {
    await openUsers(page);
    const menu = await openMenu(page);
    const bulk = await boxOf(bulkButton(page));
    const refresh = await boxOf(page.getByRole('button', { name: 'Refresh' }));
    expect([refresh.height, bulk.height]).toEqual([40, 40]);
    expect(bulk.x - refresh.right).toBe(8);
    const arrow = await iconLine(bulkButton(page));
    expect(arrow).toMatchObject({ size: 24, gap: 4 });
    expect(arrow.offset).toBeLessThanOrEqual(1);

    const panel = await boxOf(menu);
    expect(panel.y - bulk.bottom).toBe(4);
    expect(panel.right).toBeCloseTo(bulk.right, 0);
    const items = await menu.getByRole('menuitem').all();
    const boxes = await Promise.all(items.map(boxOf));
    expect(boxes.map(({ height }) => height)).toEqual([
      48, 48, 48, 48, 48, 48, 48, 48, 65.5,
    ]);
    expect(boxes[0].y - panel.y).toBe(8);
    expect(panel.bottom - boxes[8].bottom).toBe(8);
    const labels = await Promise.all(
      items.map((item) => boxOf(item.locator('.mat-mdc-menu-item-text'))),
    );
    for (const [index, label] of labels.entries())
      expect(label.x - boxes[index].x).toBe(12);
    // The menu is as wide as its longest label with 12 pixels at each side.
    expect(panel.width).toBeCloseTo(
      Math.max(...labels.map(({ width }) => width)) + 24,
      0,
    );
    const label = items[1].locator('.mat-mdc-menu-item-text');
    expect(await type(label)).toBe('12.25px 17.5px 500');
    expect((await styles(label, 'font-family'))['font-family']).toMatch(
      /^"?Roboto/,
    );
  });

  test('of the dialog, the counts, and the review table (R9, R11 to R13)', async ({
    page,
  }) => {
    await openUsers(page);
    const dialog = await review(page, 'Require password change');
    const at = (selector: string) => dialog.locator(selector);
    // R11.
    const frame = await boxOf(dialog);
    expect(frame.width).toBe(1120);
    const head = await boxOf(at('.export-head'));
    expect(head.height).toBe(88);
    expect(await styles(at('.export-head'), 'padding', 'column-gap')).toEqual({
      padding: '16px 16px 16px 24px',
      'column-gap': '16px',
    });
    const title = dialog.getByRole('heading', { level: 2 });
    expect(await type(title)).toMatch(/^24px 32px/);
    expect(await type(at('.export-sub'))).toMatch(/^14px 20px/);
    expect(
      (await boxOf(at('.export-sub'))).y - (await boxOf(title)).bottom,
    ).toBe(4);
    for (const tool of await at('.export-tools button').all()) {
      expect(await boxOf(tool)).toMatchObject({ width: 40, height: 40 });
      expect(
        await styles(tool.locator('.material-symbols-outlined'), 'font-size'),
      ).toEqual({ 'font-size': '24px' });
    }
    expect(await styles(at('.export-body'), 'padding')).toEqual({
      padding: '0px 24px 24px',
    });
    const actions = await boxOf(at('.export-actions'));
    expect(actions.height).toBeGreaterThanOrEqual(72);
    expect(
      await styles(at('.export-actions'), 'padding', 'column-gap'),
    ).toEqual({ padding: '16px 24px', 'column-gap': '8px' });
    const [cancel, submit] = await Promise.all(
      (await at('.export-actions button').all()).map(boxOf),
    );
    expect([cancel.height, submit.height]).toEqual([40, 40]);
    expect(submit.x - cancel.right).toBe(8);
    expect(frame.right - submit.right).toBe(24);

    // R13.
    expect(await type(at('.count-term dd'))).toMatch(/^20px 28px/);
    expect(await type(at('.count-term dt'))).toMatch(/^14px 20px/);
    await expect(at('.count-term dt').first()).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-secondary'),
    );
    const term = await boxOf(at('.count-term'));
    const sign = await boxOf(at('.count-sign'));
    const value = await boxOf(at('.count-term dd'));
    expect((await boxOf(at('.count-term dt'))).x - value.right).toBeCloseTo(4);
    expect(sign.x - term.right).toBeCloseTo(12);
    const block = await boxOf(at('.count-equation'));
    expect(block.height).toBe(28);
    const change = at('.change-line');
    expect(await type(change)).toBe('14px 20px 500');
    expect((await boxOf(change)).y - block.bottom).toBe(4);
    await expect(change.locator('.aside')).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-secondary'),
    );
    const [warning, outside] = await at('.meta-line').all();
    for (const line of [warning, outside])
      expect(await type(line)).toMatch(/^12px 16px/);
    expect((await boxOf(warning)).y - (await boxOf(change)).bottom).toBe(4);
    expect((await boxOf(outside)).y - (await boxOf(warning)).bottom).toBe(4);
    const lines = await iconLine(warning);
    expect(lines).toMatchObject({ size: 16, gap: 4 });
    expect(lines.offset).toBeLessThanOrEqual(1);
    const panel = await boxOf(at('.report-panel'));
    expect(panel.y - (await boxOf(outside)).bottom).toBe(16);
    const tab = dialog.getByRole('tab').first();
    expect((await boxOf(tab)).height).toBe(44);
    expect(await styles(tab, 'padding-left', 'padding-right')).toEqual({
      'padding-left': '16px',
      'padding-right': '16px',
    });
    // The tab link holds the type. The label inside it has the line height 1 of Material.
    expect(await type(tab)).toBe('12.25px 17.5px 500');
    const chip = tab.locator('.tab-count');
    expect((await boxOf(chip)).height).toBe(20);
    expect((await boxOf(chip)).width).toBeGreaterThanOrEqual(24);
    expect(await type(chip)).toMatch(/^12px 16px/);
    expect(await styles(chip, 'padding', 'border-radius')).toEqual({
      padding: '0px 6px',
      'border-radius': '999px',
    });
    const all = await textBox(tab);
    expect(all.left - (await boxOf(tab)).x).toBeCloseTo(16, 0);

    // R12.
    expect(
      await styles(at('.report-panel'), 'border-width', 'border-radius'),
    ).toEqual({ 'border-width': '1px', 'border-radius': '4px' });
    const header = dialog.getByRole('columnheader').first();
    expect((await boxOf(header)).height).toBe(36);
    expect(await type(header)).toBe('12px 16px 500');
    expect(
      await styles(header, 'position', 'padding-left', 'padding-right'),
    ).toEqual({
      position: 'sticky',
      'padding-left': '12px',
      'padding-right': '12px',
    });
    const row = (name: string) => at('tbody tr').filter({ hasText: name });
    expect((await boxOf(row('Aaliyah Brooks'))).height).toBe(35);
    expect((await boxOf(row('Aaron Whitfield'))).height).toBe(43);
    expect(
      await styles(
        row('Aaliyah Brooks').locator('td'),
        'padding',
        'vertical-align',
      ),
    ).toEqual({ padding: '7px 12px', 'vertical-align': 'middle' });
    // R9: the second line starts at the line box of the name, with no margin.
    for (const [name, second] of [
      ['Aaron Whitfield', '.row-warning'],
      ['Alan Brennan', '.row-excluded'],
    ]) {
      const first = await boxOf(row(name).locator('.nw'));
      const line = await boxOf(row(name).locator(second));
      expect(line.x).toBe(first.x);
      expect(line.y).toBe(first.bottom);
    }
    const role = await iconLine(row('Aaron Whitfield').locator('.row-warning'));
    expect(role).toMatchObject({ size: 16, gap: 4 });
    expect(role.offset).toBeLessThanOrEqual(1);
    const next = await iconLine(row('Aaliyah Brooks').locator('.val-new'));
    expect(next).toMatchObject({ size: 16, gap: 4 });
    expect(next.offset).toBeLessThanOrEqual(1);
    const eye = await iconLine(row('Aaliyah Brooks').locator('.user-cell'));
    expect(eye).toMatchObject({ size: 18, gap: 7 });
    expect(eye.offset).toBeLessThanOrEqual(1);
    expect(await boxOf(at('.user-link'))).toMatchObject({
      width: 24,
      height: 24,
    });
    // The cells of a row share one middle line.
    for (const name of ['Aaliyah Brooks', 'Aaron Whitfield', 'Alan Brennan']) {
      const centers = await row(name)
        .locator('td')
        .evaluateAll((all) =>
          all.map((cell) => {
            const box = cell.firstElementChild!.getBoundingClientRect();
            return box.top + box.height / 2;
          }),
        );
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(
        0.5,
      );
    }
    const footer = at('.report-pager');
    expect((await boxOf(footer)).height).toBeGreaterThanOrEqual(48);
    expect(await styles(footer, 'padding', 'column-gap')).toEqual({
      padding: '4px 12px 4px 16px',
      'column-gap': '8px',
    });
    const [back, forward] = await footer.getByRole('button').all();
    const [left, right] = [await boxOf(back), await boxOf(forward)];
    expect([left.width, left.height, right.x - left.right]).toEqual([
      32, 32, 8,
    ]);
    const chevron = await boxOf(back.locator('.material-symbols-outlined'));
    expect(chevron.width).toBe(20);
    expect(chevron.x - left.x).toBe(6);
    expect(chevron.y - left.y).toBeCloseTo(6, 0);
    // The first page has no page before it.
    await expect(back).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-disabled'),
    );
    await expect(forward).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-primary'),
    );
  });

  test('of the counts and the excluded rows of state 03 (R12, R13)', async ({
    page,
  }) => {
    await openUsers(page);
    const dialog = await review(page, 'Suspend');
    // 28 pixels for the counts, and 20 for each of the two lines.
    expect((await boxOf(dialog.locator('.report-counts'))).height).toBe(68);
    const excluded = dialog.locator('tbody tr', { hasText: 'Adam Novak' });
    expect((await boxOf(excluded)).height).toBe(43);
  });

  test('of the confirm step (R9, R14)', async ({ page }) => {
    await openUsers(page);
    const dialog = await review(page, 'Suspend');
    await button(dialog, 'Continue to confirmation').click();
    await expect(step(dialog, 'Suspend 20 users')).toBeFocused();
    await settle(page);
    const at = (selector: string) => dialog.locator(selector);
    expect((await boxOf(dialog)).width).toBe(480);
    expect(await styles(at('.step'), 'padding-top', 'row-gap')).toEqual({
      'padding-top': '8px',
      'row-gap': '16px',
    });
    expect(await styles(at('.confirm-text'), 'row-gap')).toEqual({
      'row-gap': '8px',
    });
    for (const line of await at('.confirm-text p').all())
      expect(await styles(line, 'margin')).toEqual({ margin: '0px' });
    const warning = await iconLine(at('.meta-line.warn'));
    expect(warning).toMatchObject({ size: 16, gap: 4 });
    expect(warning.offset).toBeLessThanOrEqual(1);

    const field = dialog.getByRole('textbox');
    await field.fill('suspend');
    // `fill` returns before the app draws the error and floats the label.
    await expect(at('#account-phrase-error')).toBeVisible();
    await settle(page);
    const outline = await boxOf(at('.mat-mdc-text-field-wrapper'));
    expect([outline.width, outline.height]).toEqual([432, 56]);
    expect(await type(field)).toMatch(/^14px 21px/);
    expect((await boxOf(field)).x - outline.x).toBe(16);
    const label = at('label');
    const floating = await label.evaluate((element) => {
      const { fontSize, transform } = getComputedStyle(element);
      return parseFloat(fontSize) * new DOMMatrix(transform).a;
    });
    expect(floating).toBeCloseTo(10.5);
    const error = at('#account-phrase-error');
    expect(await type(error)).toMatch(/^12px 16px/);
    expect((await boxOf(error)).y - outline.bottom).toBe(4);
    const errorColor = await tokenColor(page, '--cc-status-error-text');
    await expect(error).toHaveCSS('color', errorColor);
    await expect(label).toHaveCSS('color', errorColor);
    await field.fill('SUSPEND');
    await expect(field).toBeFocused();
    await expect(label).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-secondary'),
    );
  });

  test('of the results (R12)', async ({ page }) => {
    await openUsers(page);
    const dialog = await review(page, 'Suspend');
    await confirmWith(dialog, 'SUSPEND');
    await button(dialog, 'Suspend 20 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await settle(page);
    const row = (name: string) =>
      dialog.locator('tbody tr').filter({ hasText: name });
    expect((await boxOf(row('Aaliyah Brooks'))).height).toBe(36);
    expect((await boxOf(row('Aiden Murphy'))).height).toBe(58);
    expect((await boxOf(row('Alejandro Ruiz'))).height).toBe(58);
    const chip = row('Aiden Murphy').locator('.status-chip');
    expect((await boxOf(chip)).height).toBe(24);
    expect(
      await styles(chip, 'padding-left', 'padding-right', 'margin-top', 'gap'),
    ).toEqual({
      'padding-left': '12px',
      'padding-right': '12px',
      'margin-top': '-2px',
      gap: '8px',
    });
    expect(await boxOf(chip.locator('.dot'))).toMatchObject({
      width: 8,
      height: 8,
    });
    const reason = row('Aiden Murphy').locator('.outcome-reason');
    expect(await type(reason)).toMatch(/^12px 16px/);
    expect(await styles(reason, 'margin-top')).toEqual({ 'margin-top': '4px' });
  });

  test('of the text contrast in both themes', async ({ page }) => {
    const campus = await openUsers(page);
    const texts = [
      'h2',
      'h3:not(.visually-hidden)',
      '.export-sub',
      '.export-sub a',
      '.count-term dd',
      '.count-term dt',
      '.change-line',
      '.change-line .aside',
      '.meta-line',
      '.mdc-tab__text-label',
      '.tab-count',
      'th',
      '.nw',
      '.row-warning',
      '.row-excluded',
      '.current-value',
      '.new-value',
      '.not-updated',
      '.status-chip',
      '.outcome-reason',
      '.rs-ended',
      '.export-state',
      '.pager-text',
      '.confirm-text p',
      'label',
      '#account-phrase-error',
      '.action-note p',
      '.export-actions button:enabled .mdc-button__label',
    ];
    /** The lowest contrast of each text in one step. */
    const expectContrast = async (dialog: Locator, name: string) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        for (const selector of texts)
          for (const text of await dialog.locator(selector).all())
            if ((await text.textContent())?.trim())
              expect(
                await textContrast(text),
                `${name} ${colorScheme} ${selector}`,
              ).toBeGreaterThanOrEqual(4.5);
      }
    };
    let dialog = await review(page, 'Require password change');
    await expectContrast(dialog, 'review');
    await button(dialog, 'Cancel').click();
    dialog = await review(page, 'Suspend');
    await button(dialog, 'Continue to confirmation').click();
    await expect(step(dialog, 'Suspend 20 users')).toBeFocused();
    await expectContrast(dialog, 'confirm');
    await dialog.getByRole('textbox').fill('suspend');
    await expectContrast(dialog, 'wrong word');
    await dialog.getByRole('textbox').fill('SUSPEND');
    await expectContrast(dialog, 'word');
    campus.faults.confirm = [{ after: 503 }];
    await button(dialog, 'Suspend 20 users').click();
    await expect(problem(dialog)).toBeVisible();
    await expectContrast(dialog, 'unclear');
    await button(dialog, 'Retry').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await expectContrast(dialog, 'results');
  });
});

test.describe('both themes at 1440 and at 320 pixels', () => {
  // One test looks at up to eight steps, each four times with an axe check.
  test.describe.configure({ timeout: 180_000 });

  test('the menu (state 01)', async ({ page }) => {
    await openUsers(page);
    const menu = await openMenu(page);
    await inspect(page, 'menu', menu);
    for (const item of await menu.getByRole('menuitem').all())
      expect(await menuTextContrast(item)).toBeGreaterThanOrEqual(4.5);
  });

  test('Suspend (states 03, 04, 05, and 20)', async ({ page }) => {
    const campus = await openUsers(page);
    let release: () => void = () => undefined;
    campus.faults.prepare = [
      { until: new Promise<void>((resolve) => (release = resolve)) },
    ];
    campus.running = true;
    const dialog = await choose(page, 'Suspend');
    await expect(step(dialog, 'Preparing the preview…')).toBeVisible();
    await inspect(page, 'suspend-preparing', dialog);
    release();
    await expect(step(dialog, 'Review')).toBeFocused();
    await inspect(page, 'suspend-review', dialog);
    await button(dialog, 'Help for account actions').click();
    await expect(dialog.getByRole('listitem')).toHaveCount(6);
    await inspect(page, 'suspend-help', dialog);
    await button(dialog, 'Help for account actions').click();
    await button(dialog, 'Continue to confirmation').click();
    await inspect(page, 'suspend-confirm', dialog);
    await dialog.getByRole('textbox').fill('suspend');
    await inspect(page, 'suspend-confirm-wrong-word', dialog);
    await dialog.getByRole('textbox').fill('SUSPEND');
    await inspect(page, 'suspend-confirm-word', dialog);
    await button(dialog, 'Suspend 20 users').click();
    await expect(step(dialog, 'Saving to Google…')).toBeVisible();
    await inspect(page, 'suspend-progress', dialog);
    campus.running = false;
    await expect(step(dialog, 'Results')).toBeFocused();
    await inspect(page, 'suspend-results', dialog);
  });

  test('Reactivate', async ({ page }) => {
    await openUsers(page);
    const dialog = await review(page, 'Reactivate');
    await inspect(page, 'reactivate-review', dialog);
    await button(dialog, 'Reactivate 2 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await inspect(page, 'reactivate-results', dialog);
  });

  test('Sign out (state 08)', async ({ page }) => {
    await openUsers(page);
    const dialog = await review(page, 'Sign out');
    await inspect(page, 'sign-out-review', dialog);
    await confirmWith(dialog, 'SIGN OUT');
    await inspect(page, 'sign-out-confirm', dialog);
    await button(dialog, 'Sign out 22 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await inspect(page, 'sign-out-results', dialog);
  });

  test('Require password change (state 09)', async ({ page }) => {
    await openUsers(page);
    const dialog = await review(page, 'Require password change');
    await inspect(page, 'require-change-review', dialog);
    await button(dialog, 'Require password change for 22 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await inspect(page, 'require-change-results', dialog);
  });

  test('a narrow window reaches the pager of the longest review', async ({
    page,
  }) => {
    await openUsers(page);
    await page.setViewportSize({ width: 320, height: 800 });
    const dialog = await review(page, 'Require password change');
    // The rows scroll inside their panel, and the dialog body scrolls to the pager under them.
    const rows = dialog.getByRole('region', { name: 'Preview rows table' });
    expect(
      await rows.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    ).toBeGreaterThan(0);
    const next = button(dialog, 'Next review page');
    await next.click();
    await expect(pager(dialog)).toHaveText('11–20 of 23 users');
    await expect(next).toBeInViewport({ ratio: 1 });
    await expect(
      button(dialog, 'Require password change for 22 users'),
    ).toBeInViewport({ ratio: 1 });
  });

  test('the error step', async ({ page }) => {
    const campus = await openUsers(page);
    campus.faults.prepare = [[409, 'connection-required']];
    campus.faults.confirm = [{ after: 503 }];
    campus.faults.targets = [[503, 'users-unavailable']];
    const dialog = await choose(page, 'Reactivate');
    await expect(problem(dialog)).toBeVisible();
    await inspect(page, 'error-refusal', dialog);
    await button(dialog, 'Try again').click();
    await expect(dialog.getByText(/could not read the preview/)).toBeVisible();
    for (const name of ['Previous review page', 'Next review page'])
      await expect(button(dialog, name)).toHaveCSS(
        'color',
        await tokenColor(page, '--cc-text-disabled'),
      );
    await inspect(page, 'review-rows-failed', dialog);
    await button(dialog, 'Retry').click();
    await button(dialog, 'Reactivate 2 users').click();
    await expect(problem(dialog)).toBeVisible();
    await inspect(page, 'error-unclear', dialog);
  });
});

/** Change theme and viewport after the page has opened. */
async function setView(
  page: Page,
  width: number,
  height: number,
  theme: 'light' | 'dark',
): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await settle(page);
}

test.describe('S4-V1 F1 focus stays visible in the scrolling tables', () => {
  test.describe.configure({ timeout: 120_000 });
  const cases = [
    { state: '03 Suspend review', action: 'Suspend', results: false },
    { state: '05 Suspend results', action: 'Suspend', results: true },
    {
      state: '09 Require password change review',
      action: 'Require password change',
      results: false,
    },
  ] as const;
  const sizes = [
    { width: 768, height: 650 },
    { width: 1440, height: 500 },
  ];
  const themes = ['light', 'dark'] as const;

  for (const entry of cases)
    for (const size of sizes)
      for (const theme of themes)
        test(`F1 ${entry.state} at ${size.width}x${size.height} ${theme}`, async ({
          page,
        }) => {
          await openUsers(page);
          await setView(page, size.width, size.height, theme);
          let dialog = await review(page, entry.action);
          if (entry.results) {
            await confirmWith(dialog, 'SUSPEND');
            await button(dialog, 'Suspend 20 users').click();
            await expect(step(dialog, 'Results')).toBeVisible();
            await settle(page);
            dialog = page.getByRole('dialog');
          }
          await checkTableFocus(
            page,
            dialog,
            `${entry.state} ${size.width}x${size.height} ${theme}`,
            /^Previous (review|results) page$/,
          );
        });
});

test.describe('S4-V1 F4 details eye centers in stacked rows', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of ['light', 'dark'] as const)
    test(`F4 stacked rows at 320x800 and wide alignment in ${theme}`, async ({
      page,
    }) => {
      await openUsers(page);
      await setView(page, 1440, 900, theme);
      let dialog = await review(page, 'Suspend');
      await expectStackedDetailsRows(dialog, `1440 Suspend review ${theme}`);

      await setView(page, 320, 800, theme);
      await expectStackedDetailsRows(dialog, `320 Suspend review ${theme}`);
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Suspend review ${theme}`,
      );

      await confirmWith(dialog, 'SUSPEND');
      await button(dialog, 'Suspend 20 users').click();
      await expect(step(dialog, 'Results')).toBeVisible();
      await settle(page);
      dialog = page.getByRole('dialog');
      await expectStackedDetailsRows(
        dialog,
        `320 Suspend results ${theme}`,
        'some',
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Suspend results ${theme}`,
        'some',
      );
      await button(dialog, 'Done').click();
      await expect(dialog).toBeHidden();

      await openUsers(page);
      await setView(page, 320, 800, theme);
      dialog = await review(page, 'Require password change');
      await expectStackedDetailsRows(
        dialog,
        `320 Require password change review ${theme}`,
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Require password change review ${theme}`,
      );
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      await openUsers(page);
      await setView(page, 320, 800, theme);
      dialog = await review(page, 'Sign out');
      await expectStackedDetailsRows(dialog, `320 Sign out review ${theme}`);
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Sign out review ${theme}`,
      );
      await confirmWith(dialog, 'SIGN OUT');
      await button(dialog, 'Sign out 22 users').click();
      await expect(step(dialog, 'Results')).toBeVisible();
      await settle(page);
      dialog = page.getByRole('dialog');
      await expectStackedDetailsRows(
        dialog,
        `320 Sign out results ${theme}`,
        'some',
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Sign out results ${theme}`,
        'some',
      );
    });
});
