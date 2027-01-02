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
  deviceOrgUnitTreeSchema,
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
  type DeviceOrgUnitTree,
  type JobAccountOutcome,
  type UserAccountTarget,
  type UserRow,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { settle } from './page-actions';
import { textContrast } from './ui-contrast';
import {
  checkTableFocus,
  expectFocusIndicator,
  expectStackedDetailsFocus,
  expectStackedDetailsRows,
  focusResult,
} from './ui-focus';
import { textBox } from './ui-geometry';

/**
 * Card S4-F2: bulk Move to OU (states 01, 06, and 07, the tree states, and the results).
 *
 * The fixture answers the account routes as `api/src/app/users/user-account-previews.ts` does,
 * with the data of `docs/ui/designs/2026-12-23-user-account-actions-notes.md`. The merged
 * contracts parse every request and every answer.
 */

const shots = process.env['ACCOUNT_MOVE_SHOTS'] ?? 'dist/account-move-shots';
/** A module that exports `inspectState`, the collision check of the S4 spacing review. */
const collisionCheck = process.env['ACCOUNT_MOVE_COLLISION_CHECK'];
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

const HS = '/Students/High School';
const MS = '/Students/Middle School';
const STAFF_HIGH = '/Staff/High School';
const LONG_PATH =
  '/Students/SoutheasternSchoolDistrictStudentAccounts2026SecondaryPrograms';
const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const REFRESH_JOB_ID = '44444444-4444-4444-8444-444444444444';
const REFRESH_DISPLAY_ID = 'REF-001';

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
const OU: Record<string, string> = {
  'Aaron Whitfield': STAFF_HIGH,
  'Abdul Karim': MS,
  'Adam Novak': MS,
  'Ahmed Hassan': STAFF_HIGH,
  'Aiden Murphy': MS,
  'Alan Brennan': STAFF_HIGH,
  'Alice Thornton': MS,
};
/** The six selected users of states 06 and 07. */
const MOVE_NAMES = [
  'Abdul Karim',
  'Abigail Chen',
  'Adam Novak',
  'Adriana Flores',
  'Aiden Murphy',
  'Alice Thornton',
];
const idOf = (name: string) =>
  `1100000000000000000${String(people.indexOf(name) + 1).padStart(2, '0')}`;

const userRow = (name: string): UserRow =>
  userRowSchema.parse({
    userId: idOf(name),
    primaryEmail: `${name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    orgUnitPath: OU[name] ?? HS,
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

/** The five rows of state 06: Staff is outside the access and muted. */
const orgUnits = [
  {
    orgUnitId: 'ou-staff',
    name: 'Staff',
    orgUnitPath: '/Staff',
    parentOrgUnitId: null,
    writable: false,
  },
  {
    orgUnitId: 'ou-staff-high',
    name: 'High School',
    orgUnitPath: STAFF_HIGH,
    parentOrgUnitId: 'ou-staff',
    writable: true,
  },
  {
    orgUnitId: 'ou-students',
    name: 'Students',
    orgUnitPath: '/Students',
    parentOrgUnitId: null,
    writable: true,
  },
  {
    orgUnitId: 'ou-students-high',
    name: 'High School',
    orgUnitPath: HS,
    parentOrgUnitId: 'ou-students',
    writable: true,
  },
  {
    orgUnitId: 'ou-students-middle',
    name: 'Middle School',
    orgUnitPath: MS,
    parentOrgUnitId: 'ou-students',
    writable: true,
  },
];
const freshTree = (over: Partial<DeviceOrgUnitTree> = {}) =>
  deviceOrgUnitTreeSchema.parse({
    state: 'granted',
    scope,
    failure: null,
    orgUnits,
    observedAt: at(-30),
    stale: false,
    refreshJobId: null,
    ...over,
  });
const deniedTree = () =>
  deviceOrgUnitTreeSchema.parse({
    state: 'denied',
    scope,
    failure: 'delegation-not-authorized',
    orgUnits: null,
    observedAt: at(-30),
    stale: false,
    refreshJobId: null,
  });

const refreshJob = () =>
  jobDetailSchema.parse({
    jobId: REFRESH_JOB_ID,
    displayId: REFRESH_DISPLAY_ID,
    revision: 2,
    action: 'update-device-annotations',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 23 },
    requestedBy: lee,
    createdAt: at(-4),
    startedAt: at(-4),
    finishedAt: at(-3),
    progress: {
      total: 23,
      succeeded: 23,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    cancelRequest: null,
    failure: null,
    confirmedBy: lee,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: null,
    canCancel: false,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: at(-3),
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });

type AccountRoute =
  | 'org-units'
  | 'prepare'
  | 'targets'
  | 'confirm'
  | 'job'
  | 'rows';

interface KeptPreview {
  preview: ReturnType<typeof userAccountPreviewSchema.parse>;
  targets: UserAccountTarget[];
  job: string | null;
}

/** The part of the server that the Move to OU dialog uses. */
class MoveCampus {
  person = lee;
  permissionVersion = 1;
  grants = [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'users:export',
    'jobs:read',
  ];
  readonly users: UserRow[];
  selected = 0;
  outside: number;
  /** The administrator warning count of the next preview answer. */
  googleAdministrators = 0;
  /** The Google role warning of one user of the next preview answer. */
  targetRoles: Record<string, 'super' | 'delegated'> = {};
  /** The answer of each `GET /api/users/account-org-units`. */
  treeAnswer: (() => DeviceOrgUnitTree) | null = null;
  treeHold: Promise<void> | null = null;
  treeReads = 0;
  /** The answer of the next preview request in place of the normal answer. */
  prepareAnswer:
    | ((body: unknown) => Promise<[number, unknown]> | [number, unknown] | null)
    | null = null;
  jobReads = 0;
  running = false;
  readonly outcomes: Record<string, [JobAccountOutcome, string]> = {
    [idOf('Aiden Murphy')]: ['failed', 'permission-denied'],
  };
  readonly previews: KeptPreview[] = [];
  readonly jobs: { displayId: string; kept: KeptPreview; applied: boolean }[] =
    [];
  readonly calls: { route: AccountRoute; path: string; body: unknown }[] = [];

  constructor(names: string[] = people, outside = 2) {
    this.users = names.map(userRow);
    this.outside = outside;
  }

  of(route: AccountRoute) {
    return this.calls.filter((call) => call.route === route);
  }

  private prepare(body: unknown) {
    const request = userAccountPreviewRequestSchema.parse(body);
    if (request.action !== 'move-org-unit' || request.destination === null)
      throw new Error('The preview is not a move.');
    const destination = request.destination;
    const targets = this.users.map(
      (user): UserAccountTarget => ({
        userId: user.userId,
        userName: user.fullName || null,
        primaryEmail: user.primaryEmail,
        orgUnitPath: user.orgUnitPath,
        googleRole: this.targetRoles[user.fullName] ?? null,
        currentValue: user.orgUnitPath,
        newValue: user.orgUnitPath === destination ? null : destination,
        reason: user.orgUnitPath === destination ? 'already-in-org-unit' : null,
      }),
    );
    const proposed = targets.filter((target) => !target.reason);
    const preview = userAccountPreviewSchema.parse({
      previewId: `00000000-0000-4000-8000-${String(this.previews.length + 1).padStart(12, '0')}`,
      source: 'selection',
      action: 'move-org-unit',
      destination,
      preparedAt: at(0),
      expiresAt: at(15),
      digest: String(this.previews.length + 1).padStart(64, 'a'),
      selected: targets.length + this.outside,
      proposed: proposed.length,
      excluded: targets.length - proposed.length + this.outside,
      outside: this.outside,
      googleAdministrators: this.googleAdministrators,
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

  private confirm(path: string, body: unknown): [number, unknown] {
    const kept = this.kept(path);
    const { digest, typedPhrase } =
      userAccountPreviewConfirmRequestSchema.parse(body);
    const first = kept.job === null;
    if (first) {
      if (digest !== kept.preview.digest)
        return [409, { reason: 'preview-changed' }];
      if (typedPhrase !== null) return [422, { reason: 'phrase-mismatch' }];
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
    const rows = job.kept.targets
      .filter((target) => !target.reason)
      .map((target, index) => {
        const [outcome, failure] = this.running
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
    return { job, rows, count };
  }

  private job(displayId: string) {
    const { job, rows, count } = this.rowsOf(displayId);
    const problems = count('failed', 'unknown', 'cancelled');
    const running = this.running;
    if (!running && !job.applied) {
      job.applied = true;
      for (const row of rows)
        if (row.outcome === 'succeeded' && typeof row.newValue === 'string') {
          const user = this.users.find((entry) => entry.userId === row.userId)!;
          user.orgUnitPath = row.newValue;
          user.recordVersion += 1;
        }
    }
    return jobDetailSchema.parse({
      jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
      displayId,
      revision: running ? 1 : 2,
      action: 'move-users',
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

  private async answerAccount(route: Route, url: URL): Promise<void> {
    const body = route.request().postDataJSON() as unknown;
    const [name, work] = this.account(url, body);
    this.calls.push({ route: name, path: url.pathname + url.search, body });
    if (name === 'prepare' && this.prepareAnswer) {
      const answer = await this.prepareAnswer(body);
      if (answer) return route.fulfill({ status: answer[0], json: answer[1] });
    }
    const result = work();
    const [status, json] =
      name === 'confirm'
        ? (result as [number, unknown])
        : [name === 'prepare' ? 201 : 200, result];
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
    if (path === '/api/users/account-org-units') {
      this.treeReads += 1;
      this.calls.push({
        route: 'org-units',
        path,
        body: null,
      });
      if (this.treeHold) await this.treeHold;
      return json((this.treeAnswer ?? (() => freshTree()))());
    }
    if (path === `/api/jobs/${REFRESH_DISPLAY_ID}`) {
      this.jobReads += 1;
      return json(refreshJob());
    }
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
const menuItem = (menu: Locator, name: string) =>
  menu.getByRole('menuitem', { name, exact: true });
const treeItem = (dialog: Locator, id: string) =>
  dialog.locator(`[role="treeitem"][data-ou-id="${id}"]`);

async function openUsers(page: Page, campus: MoveCampus) {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => campus.answer(route));
  await page.goto('/users');
  await expect(
    page.getByRole('gridcell', {
      name: campus.users[0]!.fullName,
      exact: true,
    }),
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

/** Open Move to OU at the destination step with its tree on screen. */
async function openMove(
  page: Page,
  campus = new MoveCampus(MOVE_NAMES, 0),
  waitTree = true,
) {
  await openUsers(page, campus);
  const menu = await openMenu(page);
  await menuItem(menu, 'Move to OU').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  if (waitTree)
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
  return dialog;
}

/** Choose the destination unit of state 06. */
async function chooseHighSchool(dialog: Locator) {
  await treeItem(dialog, 'ou-students-high').click();
  await expect(dialog.locator('.selected-path')).toHaveText(`Selected: ${HS}`);
  await expect(button(dialog, 'Review')).toBeEnabled();
}

/** Review the chosen destination. */
async function reviewMove(dialog: Locator) {
  await button(dialog, 'Review').click();
  await expect(step(dialog, 'Review')).toBeFocused();
  await settle(dialog.page());
}

/** Open the review of the six selected users of the mockup. */
async function openReview(page: Page, campus = new MoveCampus(MOVE_NAMES, 0)) {
  const dialog = await openMove(page, campus);
  await chooseHighSchool(dialog);
  await reviewMove(dialog);
  return { campus, dialog };
}

/** Submit the move at once. */
async function confirmMove(dialog: Locator) {
  await button(dialog, 'Move 4 users').click();
  await expect(step(dialog, 'Results')).toBeFocused();
  await settle(dialog.page());
}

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
      // The dialog body scrolls vertically only: a long text must not widen it sideways.
      expect(
        await region.evaluate((root) => {
          const body = root.querySelector<HTMLElement>('.export-body');
          return body ? body.scrollWidth - body.clientWidth : 0;
        }),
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

/** The text of one line and the box around it: wrapped, and inside the dialog (S4-F2). */
const wrappedReport = (dialog: Locator) =>
  dialog.evaluate((root) => {
    const edge = root.getBoundingClientRect();
    const body = root.querySelector<HTMLElement>('.export-body')!;
    const measure = (selector: string, host: string) => {
      const node = root.querySelector<HTMLElement>(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      const bound = (
        node.closest<HTMLElement>(host) ?? node.parentElement!
      ).getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      return {
        overflow: node.scrollWidth - node.clientWidth,
        insideBox:
          text.left >= bound.left - 0.5 &&
          text.right <= bound.right + 0.5 &&
          box.left >= bound.left - 0.5 &&
          box.right <= bound.right + 0.5,
        insideDialog:
          text.left >= edge.left - 0.5 && text.right <= edge.right + 0.5,
      };
    };
    return {
      width: edge.width,
      bodyOverflow: body.scrollWidth - body.clientWidth,
      subtitle: measure('.export-sub', '.export-titles'),
      selected: measure('.selected-path', '.step'),
      change: measure('.change-line', '.report-counts'),
      note: measure('.action-note p', '.action-note'),
    };
  });

/** Check long text at 1440 and 320 pixels in both themes, and keep the step width. */
async function expectWrapped(
  page: Page,
  dialog: Locator,
  name: string,
  widths: [number, number],
) {
  for (const colorScheme of ['light', 'dark'] as const)
    for (const width of [1440, 320]) {
      const height = width === 320 ? 800 : 900;
      const state = `${name}-${colorScheme}-${width}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height });
      await settle(page);
      const report = await wrappedReport(dialog);
      expect(report.width, state).toBe(widths[width === 1440 ? 0 : 1]);
      expect(report.bodyOverflow, state).toBe(0);
      for (const key of ['subtitle', 'selected', 'change', 'note'] as const) {
        const item = report[key];
        if (!item) continue;
        expect(item.overflow, `${state} ${key}`).toBe(0);
        expect(item.insideBox, `${state} ${key}`).toBe(true);
        expect(item.insideDialog, `${state} ${key}`).toBe(true);
      }
    }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
}

/**
 * The row viewport below the sticky headings, and the reach of every row name and of
 * the first row role warning in a compact-height review (S4-F2). A row can be taller
 * than the viewport, so each box is tested at the table scroll position that brings it
 * into the open area below the sticky headings.
 */
const compactRows = (dialog: Locator) =>
  dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
    const body = root.querySelector<HTMLElement>('.export-body')!;
    const head = wrap.querySelector<HTMLElement>('thead tr')!;
    const rows = [...wrap.querySelectorAll<HTMLElement>('tbody tr')];
    const rangeBox = (element: HTMLElement) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    const reach = (element: HTMLElement) => {
      wrap.scrollTop = 0;
      const start = rangeBox(element);
      const headBox = head.getBoundingClientRect();
      const wrapBox = wrap.getBoundingClientRect();
      const bodyBox = body.getBoundingClientRect();
      const dialogBox = root.getBoundingClientRect();
      const limit = Math.min(wrapBox.bottom, bodyBox.bottom, dialogBox.bottom);
      const low = headBox.bottom + start.height / 2 + 0.5;
      const high = limit - start.height / 2 - 0.5;
      const center = start.top + start.height / 2;
      const target = Math.max(low, Math.min(high, center));
      const maxScroll = wrap.scrollHeight - wrap.clientHeight;
      wrap.scrollTop = Math.max(0, Math.min(maxScroll, center - target));
      const box = rangeBox(element);
      const hitX = box.left + box.width / 2;
      const hitY = box.top + box.height / 2;
      const targetElement = document.elementFromPoint(hitX, hitY);
      const result = {
        text: element.textContent?.trim() ?? '',
        fits: low <= high,
        visible:
          box.top >= headBox.bottom - 0.5 &&
          box.bottom <= limit + 0.5 &&
          box.left >= wrapBox.left - 0.5 &&
          box.right <= wrapBox.right + 0.5,
        hit:
          !!targetElement &&
          (targetElement === element || element.contains(targetElement)),
      };
      wrap.scrollTop = 0;
      return result;
    };
    const headBox = head.getBoundingClientRect();
    const names = rows.map((row) =>
      reach(row.querySelector<HTMLElement>('.user-text .nw')!),
    );
    const roleSpan = rows[0]!.querySelector<HTMLElement>(
      '.row-warning > span:last-child',
    )!;
    const role = reach(roleSpan);
    return {
      headHeight: headBox.height,
      rowViewport: wrap.clientHeight - headBox.height,
      rows: rows.length,
      bodyScrolls: body.scrollHeight > body.clientHeight,
      names,
      role,
    };
  });

/** A deep tree under /Students with a Terminal leaf, for the long-path layout checks. */
function deepCampus(segment: string, depth: number) {
  const campus = new MoveCampus(MOVE_NAMES, 0);
  let path = '/Students';
  let parent = 'ou-students';
  const tree: NonNullable<DeviceOrgUnitTree['orgUnits']> = [
    ...orgUnits.filter((unit) => unit.orgUnitId === 'ou-students'),
  ];
  let leafId = '';
  for (let i = 0; i < depth; i += 1) {
    const name = `${segment}${i === depth - 1 ? 'Terminal' : i}`;
    path += `/${name}`;
    const id = `ou-unit-${i}`;
    tree.push({
      orgUnitId: id,
      name,
      orgUnitPath: path,
      parentOrgUnitId: parent,
      writable: true,
    });
    parent = id;
    leafId = id;
  }
  campus.treeAnswer = () => freshTree({ orgUnits: tree });
  return { campus, path, leafId };
}

/**
 * The boxes, scroll reach, and hit tests of one long-path dialog step. It scrolls each path
 * line to its end, then the body and table to the last row, and restores every scroll.
 */
const deepLayout = (dialog: Locator) =>
  dialog.evaluate((root) => {
    const query = <T extends HTMLElement>(selector: string) =>
      root.querySelector<T>(selector);
    const tailLine = (element: HTMLElement) => {
      const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let last: Text | null = null;
      for (let node = walk.nextNode(); node; node = walk.nextNode())
        if (node.nodeValue?.trim()) last = node as Text;
      if (!last?.nodeValue) return null;
      const length = last.nodeValue.trimEnd().length;
      const range = document.createRange();
      range.setStart(last, Math.max(0, length - 1));
      range.setEnd(last, length);
      const line = range.getBoundingClientRect();
      return line.width > 0 ? line : null;
    };
    const tailInBox = (element: HTMLElement, box: DOMRect) => {
      const line = tailLine(element);
      return (
        !!line &&
        line.top >= box.top - 0.5 &&
        line.bottom <= box.bottom + 0.5 &&
        line.left >= box.left - 0.5 &&
        line.right <= box.right + 0.5
      );
    };
    const hit = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      const target = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      return !!target && (target === element || element.contains(target));
    };
    const boxIn = (inner: DOMRect, outer: DOMRect) =>
      inner.top >= outer.top - 0.5 &&
      inner.bottom <= outer.bottom + 0.5 &&
      inner.left >= outer.left - 0.5 &&
      inner.right <= outer.right + 0.5;

    const dialogBox = root.getBoundingClientRect();
    const title = query('h2')!;
    const sub = query<HTMLElement>('.export-sub')!;
    const body = query<HTMLElement>('.export-body')!;
    const actions = query<HTMLElement>('.export-actions')!;
    const change = query<HTMLElement>('.change-line');
    const wrap = query<HTMLElement>('.report-table-wrap');
    const selected = query<HTMLElement>('.selected-path');
    const note = query<HTMLElement>('.step .action-note p');
    const wait = query<HTMLElement>('.wait');

    const subBox = sub.getBoundingClientRect();
    const subStart = {
      clientHeight: sub.clientHeight,
      scrollHeight: sub.scrollHeight,
      overflowX: sub.scrollWidth - sub.clientWidth,
      box: boxIn(subBox, dialogBox),
      tail: tailInBox(sub, subBox),
    };
    sub.scrollTop = sub.scrollHeight;
    const subScrolled = sub.scrollTop;
    const subTail = tailInBox(sub, subBox);
    sub.scrollTop = 0;

    let changeReport = null;
    if (change) {
      const box = change.getBoundingClientRect();
      const values = {
        clientHeight: change.clientHeight,
        scrollHeight: change.scrollHeight,
        overflowX: change.scrollWidth - change.clientWidth,
        box: boxIn(box, dialogBox),
        tail: tailInBox(change, box),
      };
      change.scrollTop = change.scrollHeight;
      changeReport = {
        ...values,
        scrolled: change.scrollTop,
        tail: tailInBox(change, box),
      };
      change.scrollTop = 0;
    }

    const bodyBox = body.getBoundingClientRect();
    let lastReport = null;
    let tableReport = null;
    let selectedReport = null;
    if (wrap) {
      tableReport = {
        clientHeight: wrap.clientHeight,
        scrollHeight: wrap.scrollHeight,
      };
      body.scrollTop = body.scrollHeight;
      wrap.scrollTop = wrap.scrollHeight;
      wrap.scrollLeft = wrap.scrollWidth;
      // Scrolling the body moves the table wrap, so measure both after the scroll.
      const wrapBox = wrap.getBoundingClientRect();
      const bodyAfter = body.getBoundingClientRect();
      const last =
        root.querySelector<HTMLElement>(
          'tbody tr:last-child td:last-child .new-value',
        ) ?? root.querySelector<HTMLElement>('tbody tr:last-child');
      if (last) {
        const box = last.getBoundingClientRect();
        const top = Math.max(
          box.top,
          wrapBox.top,
          bodyAfter.top,
          dialogBox.top,
        );
        const bottom = Math.min(
          box.bottom,
          wrapBox.bottom,
          bodyAfter.bottom,
          dialogBox.bottom,
        );
        const visible = Math.max(0, bottom - top);
        const y = bottom - Math.min(5, Math.max(1, visible / 2));
        const owner = document.elementFromPoint(box.left + box.width / 2, y);
        lastReport = {
          visible,
          hit: !!owner && (owner === last || last.contains(owner)),
          text: last.textContent?.trim() ?? '',
        };
      }
    } else if (selected) {
      body.scrollTop = body.scrollHeight;
      const box = selected.getBoundingClientRect();
      const now = body.getBoundingClientRect();
      const line = tailLine(selected);
      selectedReport = {
        overflowX: selected.scrollWidth - selected.clientWidth,
        scrolled: body.scrollTop,
        tail:
          !!line &&
          line.top >= now.top - 0.5 &&
          line.bottom <= now.bottom + 0.5 &&
          line.top >= dialogBox.top - 0.5 &&
          line.bottom <= dialogBox.bottom + 0.5,
      };
    }
    // The footer stays reachable while the body and the table are at their end.
    const buttons = [...actions.querySelectorAll<HTMLElement>('button')].map(
      (button) => {
        const box = button.getBoundingClientRect();
        return {
          text: button.innerText.trim(),
          enabled: !(button as HTMLButtonElement).disabled,
          bottom: box.bottom,
          left: box.left,
          right: box.right,
          hit: hit(button),
        };
      },
    );
    if (wrap) {
      wrap.scrollLeft = 0;
      wrap.scrollTop = 0;
      body.scrollTop = 0;
    } else if (selected) {
      body.scrollTop = 0;
    }
    const actionBox = actions.getBoundingClientRect();
    const noteBox = note ? note.getBoundingClientRect() : null;
    const waitBox = wait ? wait.getBoundingClientRect() : null;
    const bodyNow = body.getBoundingClientRect();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      dialog: {
        width: dialogBox.width,
        top: dialogBox.top,
        bottom: dialogBox.bottom,
        overflowX: root.scrollWidth - root.clientWidth,
        scrollTop: root.scrollTop,
      },
      headHeight: query('.export-head')!.getBoundingClientRect().height,
      titleInside: boxIn(title.getBoundingClientRect(), dialogBox),
      sub: {
        ...subStart,
        scrolled: subScrolled,
        tail: subTail,
      },
      change: changeReport,
      body: {
        overflowX: body.scrollWidth - body.clientWidth,
        box: boxIn(bodyNow, dialogBox),
      },
      table: tableReport,
      last: lastReport,
      selected: selectedReport,
      actions: {
        contained:
          actionBox.top >= dialogBox.top - 0.5 &&
          actionBox.bottom <= dialogBox.bottom + 0.5 &&
          actionBox.bottom <= window.innerHeight + 0.5 &&
          actionBox.left >= dialogBox.left - 0.5 &&
          actionBox.right <= dialogBox.right + 0.5,
      },
      buttons,
      errorVisible: noteBox && note ? boxIn(noteBox, bodyNow) : null,
      waitVisible: waitBox && wait ? boxIn(waitBox, bodyNow) : null,
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });

/** Assert one long-path step: bounded title, complete path, contained actions, hit targets. */
async function expectDeepLayout(
  dialog: Locator,
  state: string,
  review: boolean,
) {
  const layout = await deepLayout(dialog);
  const wide = layout.viewport.width > 599;
  expect(layout.pageOverflow, state).toBe(0);
  expect(layout.dialog.overflowX, state).toBe(0);
  expect(layout.body.overflowX, state).toBe(0);
  expect(layout.dialog.top, state).toBeGreaterThanOrEqual(0);
  expect(layout.dialog.bottom, state).toBeLessThanOrEqual(
    layout.viewport.height + 0.5,
  );
  expect(layout.titleInside, state).toBe(true);
  expect(layout.sub.box, state).toBe(true);
  expect(layout.sub.overflowX, state).toBe(0);
  expect(layout.sub.clientHeight, state).toBeLessThanOrEqual(wide ? 80 : 64);
  // The complete destination is reachable by scrolling its line.
  expect(layout.sub.scrollHeight, state).toBeGreaterThan(
    layout.sub.clientHeight,
  );
  expect(layout.sub.scrolled, state).toBeGreaterThan(0);
  expect(layout.sub.tail, state).toBe(true);
  expect(layout.actions.contained, state).toBe(true);
  expect(layout.buttons.length, state).toBeGreaterThan(0);
  for (const button of layout.buttons) {
    expect(button.hit, `${state} ${button.text} hit`).toBe(true);
    expect(button.bottom, `${state} ${button.text} bottom`).toBeLessThanOrEqual(
      layout.dialog.bottom + 0.5,
    );
    expect(
      button.bottom,
      `${state} ${button.text} viewport`,
    ).toBeLessThanOrEqual(layout.viewport.height + 0.5);
    expect(button.left, `${state} ${button.text} left`).toBeGreaterThanOrEqual(
      0,
    );
    expect(button.right, `${state} ${button.text} right`).toBeLessThanOrEqual(
      layout.viewport.width,
    );
  }
  if (review) {
    expect(layout.table, `${state} table`).not.toBeNull();
    expect(layout.table!.clientHeight, `${state} table`).toBeGreaterThanOrEqual(
      150,
    );
    expect(layout.last, `${state} last row`).not.toBeNull();
    expect(layout.last!.visible, `${state} last row pixels`).toBeGreaterThan(0);
    expect(layout.last!.hit, `${state} last row hit`).toBe(true);
    expect(layout.last!.text, `${state} last row text`).toContain('Terminal');
    expect(layout.change, `${state} change line`).not.toBeNull();
    expect(layout.change!.box, `${state} change line box`).toBe(true);
    expect(layout.change!.overflowX, `${state} change line overflow`).toBe(0);
    expect(
      layout.change!.clientHeight,
      `${state} change line height`,
    ).toBeLessThanOrEqual(wide ? 80 : 72);
    expect(
      layout.change!.scrollHeight,
      `${state} change line scroll`,
    ).toBeGreaterThan(layout.change!.clientHeight);
    expect(
      layout.change!.scrolled,
      `${state} change line scrollTop`,
    ).toBeGreaterThan(0);
    expect(layout.change!.tail, `${state} change line tail`).toBe(true);
  }
  return layout;
}

/**
 * The column boxes and text of the move report table at its current scroll offset: each
 * heading, each cell, the sticky heading background, and the table and wrap measures
 * (S4-F2).
 */
const tableColumns = (dialog: Locator) =>
  dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
    const table = wrap.querySelector<HTMLElement>('table')!;
    const body = root.querySelector<HTMLElement>('.export-body')!;
    const wrapBox = wrap.getBoundingClientRect();
    const textBox = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const inside = (inner: DOMRect, outer: DOMRect) =>
      inner.left >= outer.left - 0.5 &&
      inner.right <= outer.right + 0.5 &&
      inner.top >= outer.top - 0.5 &&
      inner.bottom <= outer.bottom + 0.5;
    const opaque = (color: string) => {
      const channels = color.match(/^rgba?\(([^)]+)\)$/)?.[1]?.split(',');
      if (!channels) return false;
      return channels.length < 4 || Number(channels[3]) >= 1;
    };
    const flat = (text: string | null | undefined) =>
      (text ?? '').replace(/\s+/g, ' ').trim();
    const heads = [...wrap.querySelectorAll<HTMLElement>('thead th')].map(
      (th) => {
        const box = th.getBoundingClientRect();
        const style = getComputedStyle(th);
        return {
          text: flat(th.textContent),
          width: box.width,
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
          textInside: inside(textBox(th), box),
          sticky: style.position === 'sticky',
          opaque: opaque(style.backgroundColor),
        };
      },
    );
    const rows = [...wrap.querySelectorAll<HTMLElement>('tbody tr')].map(
      (row) =>
        [...row.querySelectorAll<HTMLElement>('td')].map((td) => {
          const box = td.getBoundingClientRect();
          const child = td.querySelector<HTMLElement>(
            '.new-value, .not-updated, .status-chip',
          );
          return {
            width: box.width,
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            text: flat(td.textContent),
            textInside: inside(textBox(td), box),
            child: child
              ? {
                  text: flat(child.textContent),
                  inside:
                    inside(child.getBoundingClientRect(), box) &&
                    inside(textBox(child), box),
                }
              : null,
          };
        }),
    );
    return {
      wrap: {
        width: wrap.clientWidth,
        height: wrap.clientHeight,
        scrollWidth: wrap.scrollWidth,
        left: wrapBox.left,
        right: wrapBox.right,
      },
      tableWidth: table.getBoundingClientRect().width,
      scrollLeft: wrap.scrollLeft,
      scrollTop: wrap.scrollTop,
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      bodyOverflowX: body.scrollWidth - body.clientWidth,
      heads,
      rows,
    };
  });

/** Scroll the report table fully right and down `down` pixels (S4-F2). */
const scrollTableEnd = (dialog: Locator, down: number) =>
  dialog.evaluate((root, pixels) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
    const maxLeft = wrap.scrollWidth - wrap.clientWidth;
    wrap.scrollLeft = maxLeft;
    wrap.scrollTop = pixels;
    return {
      maxLeft,
      maxTop: wrap.scrollHeight - wrap.clientHeight,
      scrollLeft: wrap.scrollLeft,
      scrollTop: wrap.scrollTop,
    };
  }, down);

/** Put the report table back at its start after a scroll check (S4-F2). */
const resetTableScroll = (dialog: Locator) =>
  dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
    wrap.scrollLeft = 0;
    wrap.scrollTop = 0;
  });

/**
 * Check the actual heading and cell widths and the text containment of the 768x650 move
 * table at rest and after scrolling it right and down 40 px (S4-F2, round 5). With
 * `down` the table must scroll vertically and pass a row under the sticky heading.
 */
async function expectShortMoveColumns(
  dialog: Locator,
  state: string,
  headings: string[],
  down: boolean,
  shot?: string,
) {
  const near = (actual: number, expected: number, label: string) =>
    expect(Math.abs(actual - expected), label).toBeLessThanOrEqual(1);
  const checkCells = (
    columns: Awaited<ReturnType<typeof tableColumns>>,
    prefix: string,
  ) => {
    for (const [rowIndex, cells] of columns.rows.entries()) {
      expect(cells.length, `${prefix} row ${rowIndex} cells`).toBe(
        headings.length,
      );
      for (const [index, cell] of cells.entries()) {
        near(
          cell.width,
          columns.heads[index]!.width,
          `${prefix} row ${rowIndex} col ${index} width`,
        );
        expect(
          cell.textInside,
          `${prefix} row ${rowIndex} col ${index} ${cell.text}`,
        ).toBe(true);
        if (cell.child)
          expect(
            cell.child.inside,
            `${prefix} row ${rowIndex} col ${index} ${cell.child.text}`,
          ).toBe(true);
      }
      expect(
        cells.at(-1)!.width,
        `${prefix} row ${rowIndex} last cell width`,
      ).toBeGreaterThanOrEqual(250);
    }
  };

  const rest = await tableColumns(dialog);
  expect(
    rest.heads.map((head) => head.text),
    state,
  ).toEqual(headings);
  expect(rest.wrap.width, `${state} wrap`).toBe(686);
  expect(rest.tableWidth, `${state} table`).toBeGreaterThan(rest.wrap.width);
  expect(rest.wrap.scrollWidth, `${state} scroll width`).toBeGreaterThan(
    rest.wrap.width,
  );
  expect(rest.pageOverflow, `${state} page overflow`).toBe(0);
  expect(rest.bodyOverflowX, `${state} body overflow`).toBe(0);
  const lastHead = rest.heads.at(-1)!;
  expect(lastHead.width, `${state} last heading width`).toBeGreaterThanOrEqual(
    250,
  );
  for (const head of rest.heads) {
    expect(head.width, `${state} ${head.text} width`).toBeGreaterThan(0);
    expect(head.textInside, `${state} ${head.text} heading text`).toBe(true);
    expect(head.sticky, `${state} ${head.text} sticky`).toBe(true);
    expect(head.opaque, `${state} ${head.text} opaque`).toBe(true);
  }
  checkCells(rest, state);

  const moved = await scrollTableEnd(dialog, 40);
  const after = await tableColumns(dialog);
  if (shot)
    await dialog.page().screenshot({ path: join(shots, `${shot}.png`) });
  expect(moved.maxLeft, `${state} sideways range`).toBeGreaterThan(0);
  expect(after.scrollLeft, `${state} right edge`).toBe(moved.maxLeft);
  expect(moved.maxTop, `${state} vertical range`).toBeGreaterThanOrEqual(
    down ? 40 : 0,
  );
  expect(after.scrollTop, `${state} scrolled down`).toBe(
    Math.min(40, moved.maxTop),
  );
  expect(after.pageOverflow, `${state} scrolled page overflow`).toBe(0);
  expect(after.bodyOverflowX, `${state} scrolled body overflow`).toBe(0);
  const head = after.heads.at(-1)!;
  expect(head.width, `${state} scrolled heading width`).toBeGreaterThanOrEqual(
    250,
  );
  expect(head.left, `${state} heading left`).toBeGreaterThanOrEqual(
    after.wrap.left - 0.5,
  );
  expect(head.right, `${state} heading right`).toBeLessThanOrEqual(
    after.wrap.right + 0.5,
  );
  expect(head.textInside, `${state} scrolled heading text`).toBe(true);
  checkCells(after, `${state} scrolled`);
  // The rows that pass under the sticky heading share the heading's column span.
  const covered = after.rows.filter((cells) => {
    const last = cells.at(-1)!;
    return last.top < head.bottom - 0.5 && last.bottom > head.top + 0.5;
  });
  if (down)
    expect(covered.length, `${state} row under heading`).toBeGreaterThan(0);
  for (const [rowIndex, cells] of covered.entries()) {
    const last = cells.at(-1)!;
    near(last.left, head.left, `${state} covered ${rowIndex} left`);
    near(last.width, head.width, `${state} covered ${rowIndex} width`);
  }
  if (covered.length) {
    const owner = await dialog.evaluate((root) => {
      const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
      const last = [...wrap.querySelectorAll<HTMLElement>('thead th')].at(-1)!;
      const box = last.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      return !!hit && (hit === last || last.contains(hit));
    });
    expect(owner, `${state} heading on top`).toBe(true);
  }
  await resetTableScroll(dialog);
  return { rest, after, moved };
}

/** Axe finds no violation inside the open dialog. */
async function expectNoAxe(page: Page, state: string) {
  const { violations } = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(
    violations.map((violation) => [
      violation.id,
      violation.nodes.map((node) => node.html),
    ]),
    state,
  ).toEqual([]);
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

/** The space between an icon and the text of one line, and the distance of their centers (R9). */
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

test.describe('the browser states of Move to OU', () => {
  test('state 01: the Bulk Actions menu holds the eight entries in order', async ({
    page,
  }) => {
    const campus = new MoveCampus();
    await openUsers(page, campus);
    const menu = await openMenu(page);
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
    // Opening the larger menu still prepares no move.
    await expect(campus.of('prepare')).toEqual([]);
    await inspect(page, 'menu', menu);
    for (const item of await menu.getByRole('menuitem').all())
      expect(await textContrast(item)).toBeGreaterThanOrEqual(4.5);
  });

  test('state 06: the destination step, with the muted Staff row', async ({
    page,
  }) => {
    const campus = new MoveCampus(MOVE_NAMES, 0);
    const dialog = await openMove(page, campus);
    await expect(
      dialog.getByRole('heading', { name: 'Move to OU', level: 2 }),
    ).toBeFocused();
    await expect(dialog.locator('.export-sub')).toHaveText('6 selected users');
    await expect(dialog.locator('mat-label')).toHaveText(
      'Find an organization unit',
    );
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await expect(button(dialog, 'Review')).toBeDisabled();
    // State 06 draws no help line above the tree, and screen readers keep it.
    const help = dialog.locator('.help');
    await expect(help).toHaveClass(/visually-hidden/);
    await expect(help).toHaveText(
      'Use arrow keys to navigate. Press Enter or Space to select an organizational unit.',
    );
    const staff = treeItem(dialog, 'ou-staff');
    await expect(staff).toHaveClass(/is-unavailable/);
    await expect(staff).toHaveAttribute('aria-disabled', 'true');
    await expect(staff).toHaveAttribute('aria-label', 'Staff');
    await expect(staff).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-disabled'),
    );
    // A click on the muted unit chooses nothing (force skips the pointer guard of aria-disabled).
    await staff.click({ force: true });
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await expect(button(dialog, 'Review')).toBeDisabled();
    await chooseHighSchool(dialog);
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${HS}`,
    );
    await expect(treeItem(dialog, 'ou-students-high')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(treeItem(dialog, 'ou-students-high')).toHaveCSS(
      'background-color',
      await tokenColor(page, '--cc-surface-selected'),
    );
    await expect(button(dialog, 'Cancel')).toBeEnabled();
    await inspect(page, 'move-picker', dialog);
  });

  test('state 07: the move review, with its columns and counts', async ({
    page,
  }) => {
    const { dialog } = await openReview(page);
    await expect(
      dialog.getByRole('heading', { name: 'Move to OU', level: 2 }),
    ).toBeVisible();
    await expect(dialog.locator('.export-sub')).toHaveText(
      `6 selected users · ${HS}`,
    );
    await expect(dialog.locator('.count-term dd')).toHaveText(['6', '4', '2']);
    await expect(dialog.locator('.count-term dt')).toHaveText([
      'Users',
      'Proposed',
      'Excluded',
    ]);
    await expect(dialog.locator('.count-sign')).toHaveText(['=', '+']);
    await expect(dialog.locator('.change-line')).toHaveText(
      `These users get the Google settings of ${HS}.`,
    );
    await expect(dialog.locator('.report-tabs button')).toHaveText([
      'All 6',
      'Proposed 4',
      'Excluded 2',
    ]);
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Current organization unit',
      'New organization unit',
    ]);
    await expect(dialog.locator('.pager-text')).toHaveText('1–6 of 6 users');
    const rows = dialog.locator('tbody tr');
    await expect(rows).toHaveCount(6);
    const abigail = rows.filter({ hasText: 'Abigail Chen' });
    await expect(abigail.locator('.row-excluded')).toHaveText(
      'Excluded · Already in this organization unit',
    );
    await expect(abigail.locator('.not-updated')).toHaveText('Not updated');
    await expect(abigail.locator('.current-value')).toHaveText(HS);
    const abdul = rows.filter({ hasText: 'Abdul Karim' });
    await expect(abdul.locator('.current-value')).toHaveText(MS);
    await expect(abdul.locator('.new-value')).toHaveText(HS);
    await expect(button(dialog, 'Back')).toBeVisible();
    await expect(button(dialog, 'Move 4 users')).toBeEnabled();
    await expect(dialog.locator('.phrase')).toHaveCount(0);
    // No typed word and no third step exist.
    await expect(dialog.locator('.action-note')).toHaveCount(0);
    // The long-path caps do not change the approved short-path header or lines.
    expect((await boxOf(dialog.locator('.export-head'))).height).toBe(88);
    expect((await boxOf(dialog.locator('.export-sub'))).height).toBe(20);
    expect((await boxOf(dialog.locator('.change-line'))).height).toBe(20);
    expect(
      await dialog.evaluate((root) => {
        const sub = root.querySelector<HTMLElement>('.export-sub')!;
        const change = root.querySelector<HTMLElement>('.change-line')!;
        return [
          sub.scrollHeight - sub.clientHeight,
          change.scrollHeight - change.clientHeight,
        ];
      }),
    ).toEqual([0, 0]);
    await inspect(page, 'move-review', dialog);
  });

  test('long organization unit paths stay inside their boxes at 1440 and 320 pixels', async ({
    page,
  }) => {
    const campus = new MoveCampus(MOVE_NAMES, 0);
    campus.treeAnswer = () =>
      freshTree({
        orgUnits: orgUnits.map((unit) =>
          unit.orgUnitId === 'ou-students-high'
            ? { ...unit, name: 'Secondary Programs', orgUnitPath: LONG_PATH }
            : unit,
        ),
      });
    await openUsers(page, campus);
    const menu = await openMenu(page);
    await menuItem(menu, 'Move to OU').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await treeItem(dialog, 'ou-students-high').click();
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${LONG_PATH}`,
    );
    await expectWrapped(page, dialog, 'move-long-selected', [480, 304]);
    await inspect(page, 'move-long-selected', dialog);

    await reviewMove(dialog);
    await expect(dialog.locator('.export-sub')).toHaveText(
      `6 selected users · ${LONG_PATH}`,
    );
    await expect(dialog.locator('.change-line')).toHaveText(
      `These users get the Google settings of ${LONG_PATH}.`,
    );
    await expectWrapped(page, dialog, 'move-long-review', [1120, 304]);
    await inspect(page, 'move-long-review', dialog);

    // The 409 note names the long request path and wraps inside its alert at both widths.
    await button(dialog, 'Back').click();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${LONG_PATH}`,
    );
    campus.prepareAnswer = () => [409, { reason: 'destination-not-found' }];
    await button(dialog, 'Review').click();
    await expect(dialog.locator('.move-step .action-note p')).toHaveText(
      `${LONG_PATH} is no longer in Google. Choose another organization unit.`,
    );
    await expectWrapped(page, dialog, 'move-long-refusal', [480, 304]);
    await inspect(page, 'move-long-refusal', dialog);
  });

  for (const deepCase of [
    {
      width: 1440,
      height: 900,
      segment:
        'SoutheasternSchoolDistrictStudentAccounts2026SecondaryPrograms-',
      depth: 16,
      length: 1061,
    },
    {
      width: 320,
      height: 800,
      segment:
        'NorthCentralDistrictMiddleAndHighSchoolInternationalBaccalaureateDiplomaProgramStudentsCampus',
      depth: 12,
      length: 1157,
    },
    {
      width: 320,
      height: 568,
      segment:
        'NorthCentralDistrictMiddleAndHighSchoolInternationalBaccalaureateDiplomaProgramStudentsCampus',
      depth: 12,
      length: 1157,
    },
  ])
    test(`deep destination paths keep the ${deepCase.width}x${deepCase.height} px dialog controls and rows in reach`, async ({
      page,
    }) => {
      const { width, height, segment, depth, length } = deepCase;
      const label = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      const { campus, path, leafId } = deepCampus(segment, depth);
      expect(path.length).toBe(length);
      let releaseError: (answer: [number, unknown]) => void = () => undefined;
      const held = new Promise<[number, unknown]>((resolve) => {
        releaseError = resolve;
      });
      campus.prepareAnswer = () => held;
      await openUsers(page, campus);
      const menu = await openMenu(page);
      await menuItem(menu, 'Move to OU').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.locator('[role="treeitem"]')).toHaveCount(2);
      await dialog.getByRole('searchbox').fill('Terminal');
      const leaf = treeItem(dialog, leafId);
      await leaf.click();
      await expect(dialog.locator('.selected-path')).toHaveText(
        `Selected: ${path}`,
      );
      await expect(button(dialog, 'Review')).toBeEnabled();

      // The destination step reaches the end of the chosen path and its controls.
      const destination = await deepLayout(dialog);
      expect(destination.selected, 'destination selected line').not.toBeNull();
      expect(
        destination.selected!.overflowX,
        'destination selected overflow',
      ).toBe(0);
      expect(destination.selected!.tail, 'destination selected tail').toBe(
        true,
      );
      expect(
        destination.actions.contained,
        'destination actions contained',
      ).toBe(true);
      expect(destination.pageOverflow, 'destination page overflow').toBe(0);
      expect(destination.dialog.overflowX, 'destination dialog overflow').toBe(
        0,
      );
      expect(destination.body.overflowX, 'destination body overflow').toBe(0);
      for (const control of destination.buttons) {
        expect(control.hit, `destination ${control.text} hit`).toBe(true);
        expect(
          control.bottom,
          `destination ${control.text} bottom`,
        ).toBeLessThanOrEqual(destination.dialog.bottom + 0.5);
        expect(
          control.left,
          `destination ${control.text} left`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          control.right,
          `destination ${control.text} right`,
        ).toBeLessThanOrEqual(width);
      }

      // Preparing, with the preview request held.
      await button(dialog, 'Review').click();
      await expect(dialog.locator('.wait')).toHaveText(
        'Preparing the preview…',
      );
      for (const colorScheme of ['light', 'dark'] as const) {
        const state = `move-deep-${label}-preparing-${colorScheme}`;
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        await page.screenshot({ path: join(shots, `${state}.png`) });
        const layout = await expectDeepLayout(dialog, state, false);
        expect(layout.waitVisible, `${state} wait visible`).toBe(true);
        expect(
          layout.buttons.map((entry) => entry.text),
          state,
        ).toEqual(['Cancel']);
        await expectNoAxe(page, state);
      }

      // A 503 orchestration-unavailable answer shows its message and both actions.
      releaseError([503, { reason: 'orchestration-unavailable' }]);
      await expect(button(dialog, 'Try again')).toBeVisible();
      for (const colorScheme of ['light', 'dark'] as const) {
        const state = `move-deep-${label}-error-${colorScheme}`;
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        await page.screenshot({ path: join(shots, `${state}.png`) });
        const layout = await expectDeepLayout(dialog, state, false);
        expect(layout.errorVisible, `${state} error visible`).toBe(true);
        expect(
          layout.buttons.map((entry) => entry.text),
          state,
        ).toEqual(['Cancel', 'Try again']);
        await expectNoAxe(page, state);
      }

      // Try again prepares the same path and opens the review.
      campus.prepareAnswer = null;
      await button(dialog, 'Try again').click();
      await expect(step(dialog, 'Review')).toBeFocused();
      await settle(page);
      expect(campus.of('prepare')).toHaveLength(2);
      expect(campus.of('prepare')[1]!.body).toMatchObject({
        action: 'move-org-unit',
        destination: path,
      });
      await expect(dialog.locator('tbody tr')).toHaveCount(6);
      await expect(dialog.locator('tbody .new-value')).toHaveText(
        Array(6).fill(path),
      );
      await expect(button(dialog, 'Move 6 users')).toBeEnabled();
      for (const colorScheme of ['light', 'dark'] as const) {
        const state = `move-deep-${label}-review-${colorScheme}`;
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        await page.screenshot({ path: join(shots, `${state}.png`) });
        await expectDeepLayout(dialog, state, true);
        await expectNoAxe(page, state);
      }
    });

  for (const compactCase of [
    {
      width: 768,
      height: 650,
      segment:
        'NorthCentralDistrictMiddleAndHighSchoolInternationalBaccalaureateDiplomaProgramStudentsCampus',
      depth: 2,
      length: 206,
    },
    {
      width: 1440,
      height: 641,
      segment:
        'NORTHWESTWASHINGTONMIDDLEANDHIGHSCHOOLWESTCAMPUSMATHEMATICSWORKSHOPWESTWING',
      depth: 3,
      length: 247,
    },
  ])
    test(`both move warning lines keep names, role, keyboard focus, and footer in reach at ${compactCase.width}x${compactCase.height}`, async ({
      page,
    }) => {
      const { width, height, segment, depth, length } = compactCase;
      const label = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      const { campus, path, leafId } = deepCampus(segment, depth);
      expect(path.length).toBe(length);
      // Eight selected users, six proposed, two unseen, and one administrator.
      campus.outside = 2;
      campus.googleAdministrators = 1;
      campus.targetRoles['Abdul Karim'] = 'super';
      await openUsers(page, campus);
      const menu = await openMenu(page);
      await menuItem(menu, 'Move to OU').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.locator('[role="treeitem"]')).toHaveCount(2);
      await dialog.getByRole('searchbox').fill('Terminal');
      await treeItem(dialog, leafId).click();
      await expect(dialog.locator('.selected-path')).toHaveText(
        `Selected: ${path}`,
      );
      await button(dialog, 'Review').click();
      await expect(step(dialog, 'Review')).toBeFocused();
      await settle(page);
      await expect(dialog.locator('.export-sub')).toHaveText(
        `8 selected users · ${path}`,
      );
      await expect(dialog.locator('.count-term dd')).toHaveText([
        '8',
        '6',
        '2',
      ]);
      await expect(dialog.locator('.report-tabs button')).toHaveText([
        'All 8',
        'Proposed 6',
        'Excluded 2',
      ]);
      const warnings = dialog.locator('.meta-line');
      await expect(warnings).toHaveCount(2);
      // The warning icon glyph sits inside the line, so read the text without icons.
      const warningText = await warnings.evaluateAll((lines) =>
        lines.map((line) => {
          const copy = line.cloneNode(true) as HTMLElement;
          copy
            .querySelectorAll('.material-symbols-outlined')
            .forEach((icon) => icon.remove());
          return copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
        }),
      );
      expect(warningText).toEqual([
        '1 proposed user is a Google administrator. Review this user before you continue.',
        '2 selected users are outside your access and are left out of the job. The list does not show them.',
      ]);
      await expect(warnings.nth(0)).toBeVisible();
      await expect(warnings.nth(1)).toBeVisible();
      await expect(dialog.locator('.row-warning > span:last-child')).toHaveText(
        ['Super admin'],
      );
      await expect(button(dialog, 'Move 6 users')).toBeEnabled();

      for (const colorScheme of ['light', 'dark'] as const) {
        const state = `move-compact-${label}-review-${colorScheme}`;
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        await page.screenshot({ path: join(shots, `${state}.png`) });

        // The rows keep a viewport below the sticky headings and the body scrolls.
        const rows = await compactRows(dialog);
        expect(rows.rows, `${state} row count`).toBe(6);
        expect(
          rows.rowViewport,
          `${state} row viewport`,
        ).toBeGreaterThanOrEqual(70);
        expect(rows.bodyScrolls, `${state} body scrolls`).toBe(true);
        expect(
          rows.names.map((entry) => entry.text).sort(),
          `${state} names`,
        ).toEqual([...MOVE_NAMES].sort());
        for (const name of rows.names) {
          expect(name.fits, `${state} ${name.text} fits`).toBe(true);
          expect(name.visible, `${state} ${name.text} visible`).toBe(true);
          expect(name.hit, `${state} ${name.text} hit`).toBe(true);
        }
        expect(rows.role.text, `${state} role`).toBe('Super admin');
        expect(rows.role.fits, `${state} role fits`).toBe(true);
        expect(rows.role.visible, `${state} role visible`).toBe(true);
        expect(rows.role.hit, `${state} role hit`).toBe(true);

        // Tab to the table, scroll it to the end, then Tab to the first details link.
        await dialog.locator('.report-tabs button').last().focus();
        await page.keyboard.press('Tab');
        await expect(dialog.locator('.report-table-wrap')).toBeFocused();
        await page.keyboard.press('End');
        await page.keyboard.press('Tab');
        const focus = await dialog.evaluate((root) => {
          const active = document.activeElement as HTMLElement | null;
          const wrap = root.querySelector<HTMLElement>('.report-table-wrap')!;
          const body = root.querySelector<HTMLElement>('.export-body')!;
          const head = wrap.querySelector<HTMLElement>('thead tr')!;
          const box = active?.getBoundingClientRect();
          const wrapBox = wrap.getBoundingClientRect();
          const bodyBox = body.getBoundingClientRect();
          const headBox = head.getBoundingClientRect();
          const center = box
            ? document.elementFromPoint(
                box.left + box.width / 2,
                box.top + box.height / 2,
              )
            : null;
          return {
            link: active?.matches('tbody tr:first-child .user-link') ?? false,
            label: active?.getAttribute('aria-label') ?? '',
            belowHead:
              !!box &&
              box.top >= headBox.bottom - 0.5 &&
              box.bottom <= wrapBox.bottom + 0.5 &&
              box.bottom <= bodyBox.bottom + 0.5,
            hit:
              !!active &&
              !!center &&
              (center === active || active.contains(center)),
          };
        });
        expect(focus.link, `${state} focus link`).toBe(true);
        expect(focus.label, `${state} focus label`).toBe(
          'Open details for Abdul Karim',
        );
        expect(focus.belowHead, `${state} focus below head`).toBe(true);
        expect(focus.hit, `${state} focus hit`).toBe(true);

        // Scrolling the body and table to the end reaches the last row and the footer.
        const layout = await deepLayout(dialog);
        expect(layout.pageOverflow, `${state} page overflow`).toBe(0);
        expect(layout.dialog.overflowX, `${state} dialog overflow`).toBe(0);
        expect(layout.body.overflowX, `${state} body overflow`).toBe(0);
        expect(layout.table, `${state} table`).not.toBeNull();
        expect(
          layout.table!.clientHeight,
          `${state} table viewport`,
        ).toBeGreaterThanOrEqual(130);
        expect(layout.last, `${state} last row`).not.toBeNull();
        expect(
          layout.last!.visible,
          `${state} last row pixels`,
        ).toBeGreaterThan(0);
        expect(layout.last!.hit, `${state} last row hit`).toBe(true);
        expect(layout.last!.text, `${state} last row text`).toContain(
          'Terminal',
        );
        expect(layout.actions.contained, `${state} actions`).toBe(true);
        expect(
          layout.buttons.map((entry) => entry.text),
          state,
        ).toEqual(['Back', 'Move 6 users']);
        for (const control of layout.buttons) {
          expect(control.hit, `${state} ${control.text} hit`).toBe(true);
          expect(
            control.bottom,
            `${state} ${control.text} bottom`,
          ).toBeLessThanOrEqual(layout.dialog.bottom + 0.5);
          expect(
            control.bottom,
            `${state} ${control.text} viewport`,
          ).toBeLessThanOrEqual(layout.viewport.height + 0.5);
          expect(
            control.left,
            `${state} ${control.text} left`,
          ).toBeGreaterThanOrEqual(0);
          expect(
            control.right,
            `${state} ${control.text} right`,
          ).toBeLessThanOrEqual(layout.viewport.width);
        }
        await expectNoAxe(page, state);
      }
    });

  test('short move paths keep the last column readable in review and results at 768x650', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 650 });
    const { dialog } = await openReview(page);
    for (const colorScheme of ['light', 'dark'] as const) {
      const state = `move-short-768x650-review-${colorScheme}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await settle(page);
      await page.screenshot({ path: join(shots, `${state}.png`) });
      const review = await expectShortMoveColumns(
        dialog,
        state,
        [
          'User',
          'Primary email',
          'Current organization unit',
          'New organization unit',
        ],
        true,
        `${state}-right`,
      );
      expect(review.rest.rows, state).toHaveLength(6);
      expect(
        review.rest.rows.map((cells) => cells.at(-1)!.child?.text),
        state,
      ).toEqual([HS, 'Not updated', HS, 'Not updated', HS, HS]);
      await expectNoAxe(page, state);
    }

    await button(dialog, 'Move 4 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await settle(page);
    for (const colorScheme of ['light', 'dark'] as const) {
      const state = `move-short-768x650-results-${colorScheme}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await settle(page);
      await page.screenshot({ path: join(shots, `${state}.png`) });
      const results = await expectShortMoveColumns(
        dialog,
        state,
        [
          'User',
          'Primary email',
          'Current organization unit',
          'New organization unit',
          'Outcome',
        ],
        false,
        `${state}-right`,
      );
      expect(results.rest.rows, state).toHaveLength(4);
      expect(
        results.rest.rows.map((cells) => cells.at(-1)!.child?.text),
        state,
      ).toEqual(['Succeeded', 'Succeeded', 'Failed', 'Succeeded']);
      expect(
        results.rest.rows.map((cells) => cells[3]!.child?.text),
        state,
      ).toEqual([HS, HS, HS, HS]);
      await expectNoAxe(page, state);
    }
  });

  test('a 12-user short-path move keeps the outcome chip inside its column after scrolling down at 768x650', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 650 });
    const campus = new MoveCampus(people.slice(0, 12), 0);
    for (const user of campus.users) user.orgUnitPath = MS;
    const dialog = await openMove(page, campus);
    await chooseHighSchool(dialog);
    await reviewMove(dialog);

    for (const colorScheme of ['light', 'dark'] as const) {
      const state = `move-short12-768x650-review-${colorScheme}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await settle(page);
      await page.screenshot({ path: join(shots, `${state}.png`) });
      const review = await expectShortMoveColumns(
        dialog,
        state,
        [
          'User',
          'Primary email',
          'Current organization unit',
          'New organization unit',
        ],
        true,
        `${state}-right`,
      );
      expect(review.rest.rows, state).toHaveLength(10);
      expect(
        review.rest.rows.map((cells) => cells.at(-1)!.child?.text),
        state,
      ).toEqual(Array<string>(10).fill(HS));
      await expect(dialog.locator('.pager-text')).toHaveText(
        '1–10 of 12 users',
      );
      await expectNoAxe(page, state);
    }

    await button(dialog, 'Move 12 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    await settle(page);
    for (const colorScheme of ['light', 'dark'] as const) {
      const state = `move-short12-768x650-results-${colorScheme}`;
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await settle(page);
      await page.screenshot({ path: join(shots, `${state}.png`) });
      const results = await expectShortMoveColumns(
        dialog,
        state,
        [
          'User',
          'Primary email',
          'Current organization unit',
          'New organization unit',
          'Outcome',
        ],
        true,
        `${state}-right`,
      );
      expect(results.rest.rows, state).toHaveLength(10);
      expect(
        results.rest.rows.map((cells) => cells.at(-1)!.child?.text),
        state,
      ).toEqual([
        'Succeeded',
        'Succeeded',
        'Succeeded',
        'Succeeded',
        'Succeeded',
        'Succeeded',
        'Succeeded',
        'Failed',
        'Succeeded',
        'Succeeded',
      ]);
      expect(
        results.rest.rows.map((cells) => cells[3]!.child?.text),
        state,
      ).toEqual(Array<string>(10).fill(HS));
      await expectNoAxe(page, state);
    }
  });

  test('a preview refusal that arrives after Close shows at the next destination step once', async ({
    page,
  }) => {
    const campus = new MoveCampus(MOVE_NAMES, 0);
    await openUsers(page, campus);
    const menu = await openMenu(page);
    await menuItem(menu, 'Move to OU').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await chooseHighSchool(dialog);

    /** Hold the next preview request until the test releases its answer. */
    const holdPreview = (status: number, body: unknown) => {
      let release: (() => void) | null = null;
      campus.prepareAnswer = (raw) => {
        userAccountPreviewRequestSchema.parse(raw);
        return new Promise((resolve) => {
          release = () => resolve([status, body]);
        });
      };
      return () => {
        if (!release) throw new Error('The preview request did not arrive.');
        release();
      };
    };
    const nextPreview = () =>
      page.waitForResponse(
        (response) =>
          response.url().includes('/api/users/account-previews') &&
          response.request().method() === 'POST',
      );

    // 400 destination-outside-scope after the header Close button.
    let release = holdPreview(400, {
      reason: 'destination-outside-scope',
      orgUnitPath: '/Staff',
    });
    await button(dialog, 'Review').click();
    await expect.poll(() => campus.of('prepare')).toHaveLength(1);
    const answer400 = nextPreview();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    release();
    await answer400;
    let menuNow = await openMenu(page);
    await menuItem(menuNow, 'Move to OU').click();
    await expect(dialog.locator('.move-step .action-note p')).toHaveText(
      'You cannot move users to /Staff. Choose an organization unit in your access.',
    );
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await expect(button(dialog, 'Review')).toBeDisabled();
    await expect(dialog.locator('.report-panel')).toHaveCount(0);
    await expect(dialog.locator('.export-actions button')).toHaveText([
      'Cancel',
      'Review',
    ]);
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(button(dialog, 'Retry')).toHaveCount(0);
    expect(campus.treeReads).toBe(2);
    expect(campus.of('prepare')).toHaveLength(1);
    await button(dialog, 'Cancel').click();
    await expect(dialog).toBeHidden();

    // The refusal shows once, and the next 409 refusal wraps the same path.
    menuNow = await openMenu(page);
    await menuItem(menuNow, 'Move to OU').click();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(dialog.locator('.action-note')).toHaveCount(0);
    await chooseHighSchool(dialog);
    release = holdPreview(409, { reason: 'destination-not-found' });
    await button(dialog, 'Review').click();
    await expect.poll(() => campus.of('prepare')).toHaveLength(2);
    const answer409 = nextPreview();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    release();
    await answer409;
    menuNow = await openMenu(page);
    await menuItem(menuNow, 'Move to OU').click();
    await expect(dialog.locator('.move-step .action-note p')).toHaveText(
      `${HS} is no longer in Google. Choose another organization unit.`,
    );
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await expect(button(dialog, 'Review')).toBeDisabled();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    expect(campus.treeReads).toBe(4);
    expect(campus.of('prepare')).toHaveLength(2);
    await button(dialog, 'Cancel').click();
    await expect(dialog).toBeHidden();

    menuNow = await openMenu(page);
    await menuItem(menuNow, 'Move to OU').click();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(dialog.locator('.action-note')).toHaveCount(0);
    expect(campus.treeReads).toBe(5);
    await button(dialog, 'Cancel').click();
  });

  test('results: one Failed user among the four changes', async ({ page }) => {
    const { dialog } = await openReview(page);
    await confirmMove(dialog);
    await expect(
      dialog.getByRole('heading', { name: 'Move to OU', level: 2 }),
    ).toBeVisible();
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'User',
      'Primary email',
      'Current organization unit',
      'New organization unit',
      'Outcome',
    ]);
    await expect(dialog.locator('.report-tabs button')).toHaveText([
      'All 4',
      'Failed 1',
    ]);
    const rows = dialog.locator('tbody tr');
    await expect(rows).toHaveCount(4);
    const failed = rows.filter({ hasText: 'Aiden Murphy' });
    await expect(failed.locator('.status-chip')).toHaveText('Failed');
    await expect(failed.locator('.outcome-reason')).toHaveText(
      'Google denied this change for the user.',
    );
    await expect(rows.filter({ hasText: 'Abdul Karim' })).toHaveCount(1);
    await inspect(page, 'move-results', dialog);

    // The Failed view holds the one failed row and its reason (58 px row).
    await dialog.getByRole('tab', { name: 'Failed 1' }).click();
    await expect(dialog.locator('tbody tr')).toHaveCount(1);
    await expect(dialog.locator('tbody tr')).toContainText('Aiden Murphy');
    await expect(dialog.locator('.pager-text')).toHaveText('1–1 of 1 change');
    await inspect(page, 'move-results-failed', dialog);
  });

  test('Back keeps the unit, and a second Review prepares a second preview', async ({
    page,
  }) => {
    const { campus, dialog } = await openReview(page);
    await button(dialog, 'Back').click();
    await expect(dialog.locator('.export-sub')).toHaveText('6 selected users');
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${HS}`,
    );
    await expect(button(dialog, 'Review')).toBeEnabled();
    expect(campus.treeReads).toBe(2);
    await treeItem(dialog, 'ou-staff-high').click();
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${STAFF_HIGH}`,
    );
    await reviewMove(dialog);
    expect(campus.of('prepare')).toHaveLength(2);
    expect(campus.of('prepare')[1]!.body).toMatchObject({
      action: 'move-org-unit',
      destination: STAFF_HIGH,
    });
    await button(dialog, 'Move 6 users').click();
    await expect(step(dialog, 'Results')).toBeFocused();
    expect(campus.of('confirm')).toHaveLength(1);
    expect(campus.of('confirm')[0]!.body).toEqual({
      digest: String(2).padStart(64, 'a'),
      typedPhrase: null,
    });
  });

  test('the tree loads slowly, is denied with Retry, and reads again when stale', async ({
    page,
  }) => {
    // Loading: the step shows its loading text until the tree answers.
    const loading = new MoveCampus(MOVE_NAMES, 0);
    let release: () => void = () => undefined;
    loading.treeHold = new Promise<void>((resolve) => (release = resolve));
    const loadingDialog = await openMove(page, loading, false);
    await expect(loadingDialog.locator('.units-loading')).toHaveText(
      'Loading organization units…',
    );
    await expect(loadingDialog.locator('[role="treeitem"]')).toHaveCount(0);
    await expect(button(loadingDialog, 'Review')).toBeDisabled();
    await inspect(page, 'move-loading', loadingDialog);
    release();
    await expect(loadingDialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(loadingDialog.locator('.units-loading')).toHaveCount(0);
    await button(loadingDialog, 'Cancel').click();
    await expect(loadingDialog).toBeHidden();

    // Denied: the recovery note names the missing access, and Retry reads again.
    const denied = new MoveCampus(MOVE_NAMES, 0);
    denied.treeAnswer = () => deniedTree();
    const deniedDialog = await openMove(page, denied, false);
    await expect(deniedDialog.locator('.action-note p')).toHaveText(
      'Google denied organization unit reads. Add https://www.googleapis.com/auth/admin.directory.orgunit.readonly to the delegation client in the Google Admin Console.',
    );
    await expect(deniedDialog.locator('[role="treeitem"]')).toHaveCount(0);
    await expect(button(deniedDialog, 'Retry')).toBeVisible();
    await expect(button(deniedDialog, 'Review')).toBeDisabled();
    await inspect(page, 'move-denied', deniedDialog);
    // The scope URL wraps inside its alert and the dialog body at both widths (S4-F2).
    await expectWrapped(page, deniedDialog, 'move-denied', [480, 304]);
    denied.treeAnswer = () => freshTree();
    await button(deniedDialog, 'Retry').click();
    await expect(deniedDialog.locator('[role="treeitem"]')).toHaveCount(5);
    await expect(deniedDialog.locator('.action-note')).toHaveCount(0);

    // Stale: the tree shows at once, a chosen unit stays, and the job settlement reads again.
    const stale = new MoveCampus(MOVE_NAMES, 0);
    stale.treeAnswer = () =>
      stale.treeReads === 1
        ? freshTree({ stale: true, refreshJobId: REFRESH_JOB_ID })
        : freshTree();
    await openUsers(page, stale);
    const menu = await openMenu(page);
    await menuItem(menu, 'Move to OU').click();
    const staleDialog = page.getByRole('dialog');
    await expect(staleDialog.locator('[role="treeitem"]')).toHaveCount(5);
    expect(stale.treeReads).toBe(1);
    await chooseHighSchool(staleDialog);
    const streams = liveStreams(page);
    await streams.waitForOpen('/api/events');
    await streams.send('/api/events', 'job-changed', {
      type: 'job-changed',
      jobId: REFRESH_JOB_ID,
      displayId: REFRESH_DISPLAY_ID,
      revision: 2,
      requestedBy: lee.id,
    });
    await expect.poll(() => stale.treeReads).toBe(2);
    expect(stale.jobReads).toBe(1);
    await expect(staleDialog.locator('.selected-path')).toHaveText(
      `Selected: ${HS}`,
    );
    await expect(button(staleDialog, 'Review')).toBeEnabled();
  });

  test('a search without a match empties the tree', async ({ page }) => {
    const dialog = await openMove(page);
    const search = dialog.getByRole('searchbox');
    await search.fill('zzzz');
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(0);
    await expect(dialog.locator('.tree-empty')).toHaveText(
      'No organization units match.',
    );
    await inspect(page, 'move-search-empty', dialog);
    await search.fill('');
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
  });

  test('the whole path runs with the keyboard alone', async ({ page }) => {
    const campus = new MoveCampus(MOVE_NAMES, 0);
    await openUsers(page, campus);
    await openMenu(page);
    await page.keyboard.press('Escape');
    await expect(bulkButton(page)).toBeFocused();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu');
    await settleMenu(menu);
    for (let press = 0; press < 6; press += 1) {
      if (
        await menuItem(menu, 'Move to OU').evaluate((el) =>
          el.matches(':focus'),
        )
      )
        break;
      await page.keyboard.press('ArrowDown');
    }
    await expect(menuItem(menu, 'Move to OU')).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: 'Move to OU', level: 2 }),
    ).toBeFocused();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);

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
      for (let press = 0; press < 60; press += 1) {
        if (await target.evaluate((element) => element.matches(':focus')))
          return;
        await page.keyboard.press('Tab');
      }
      throw new Error('Tab does not reach the control.');
    };

    await stays(8);
    await reach(dialog.getByRole('searchbox'));
    await page.keyboard.press('Tab');
    await expect(treeItem(dialog, 'ou-staff')).toBeFocused();
    // Staff is muted, but keeps focus and the arrow keys; Enter does not choose it.
    await page.keyboard.press('Enter');
    await expect(dialog.locator('.selected-path')).toHaveCount(0);
    await page.keyboard.press('ArrowDown');
    await expect(treeItem(dialog, 'ou-staff-high')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(treeItem(dialog, 'ou-students')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(treeItem(dialog, 'ou-students-high')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.locator('.selected-path')).toHaveText(
      `Selected: ${HS}`,
    );
    await expect(button(dialog, 'Review')).toBeEnabled();
    await stays(4);
    await reach(button(dialog, 'Review'));
    await page.keyboard.press('Enter');
    await expect(step(dialog, 'Review')).toBeFocused();
    await stays(12);
    await reach(button(dialog, 'Move 4 users'));
    await page.keyboard.press('Enter');
    await expect(step(dialog, 'Results')).toBeFocused();
    await stays(8);
    await reach(button(dialog, 'Done'));
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(bulkButton(page)).toBeFocused();
    expect(campus.of('prepare')).toHaveLength(1);
    expect(campus.of('confirm')[0]!.body).toEqual({
      digest: String(1).padStart(64, 'a'),
      typedPhrase: null,
    });
  });

  test('the text contrast of the dialog in both themes', async ({ page }) => {
    const { dialog } = await openReview(page);
    const texts = [
      'h2',
      '.export-sub',
      '.count-term dd',
      '.count-term dt',
      '.change-line',
      '.mdc-tab__text-label',
      '.tab-count',
      'th',
      '.nw',
      '.row-excluded',
      '.current-value',
      '.new-value',
      '.not-updated',
      '.status-chip',
      '.outcome-reason',
      '.pager-text',
      '.export-actions button:enabled .mdc-button__label',
    ];
    const expectContrast = async (target: Locator) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await settle(page);
        for (const selector of texts)
          for (const text of await target.locator(selector).all())
            if ((await text.textContent())?.trim())
              expect(
                await textContrast(text),
                `${colorScheme} ${selector}`,
              ).toBeGreaterThanOrEqual(4.5);
      }
    };
    await expectContrast(dialog);
    await button(dialog, 'Back').click();
    await expect(dialog.locator('[role="treeitem"]')).toHaveCount(5);
    const destination = [
      'h2',
      '.export-sub',
      'mat-label',
      '.selected-path',
      '.export-actions button:enabled .mdc-button__label',
    ];
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await settle(page);
      for (const selector of destination)
        for (const text of await dialog.locator(selector).all())
          if ((await text.textContent())?.trim())
            expect(
              await textContrast(text),
              `${colorScheme} ${selector}`,
            ).toBeGreaterThanOrEqual(4.5);
      for (const unit of await dialog
        .locator('[role="treeitem"]:not(.is-unavailable) .label')
        .all())
        expect(
          await textContrast(unit),
          `${colorScheme} tree label`,
        ).toBeGreaterThanOrEqual(4.5);
    }
    await chooseHighSchool(dialog);
    await reviewMove(dialog);
    await confirmMove(dialog);
    await expectContrast(dialog);
  });
});

test.describe('the measures of the spacing review in Move to OU', () => {
  test('the menu and picker gaps (R9, R11, R15)', async ({ page }) => {
    const campus = new MoveCampus(MOVE_NAMES, 0);
    await openUsers(page, campus);
    const menu = await openMenu(page);
    // R9: the dropdown arrow is 4 px from its label and centered on it.
    const arrow = await iconLine(bulkButton(page));
    expect(arrow).toMatchObject({ size: 24, gap: 4 });
    expect(arrow.offset).toBeLessThanOrEqual(1);
    const panel = await boxOf(menu);
    const bulk = await boxOf(bulkButton(page));
    expect(panel.y - bulk.bottom).toBe(4);
    const items = await menu.getByRole('menuitem').all();
    expect(items).toHaveLength(9);
    const boxes = await Promise.all(items.map(boxOf));
    expect(boxes.map(({ height }) => height)).toEqual([
      48, 48, 48, 48, 48, 48, 48, 48, 65.5,
    ]);
    expect(panel.bottom - boxes[8]!.bottom).toBe(8);
    await page.keyboard.press('Escape');
    await expect(bulkButton(page)).toBeFocused();

    await bulkButton(page).click();
    const menu2 = page.getByRole('menu');
    await settleMenu(menu2);
    await menuItem(menu2, 'Move to OU').click();
    const pickerDialog = page.getByRole('dialog');
    await expect(pickerDialog.locator('[role="treeitem"]')).toHaveCount(5);
    await chooseHighSchool(pickerDialog);
    await settle(page);

    // R11: the built 480 px dialog shell.
    const frame = await boxOf(pickerDialog);
    expect(frame.width).toBe(480);
    expect((await boxOf(pickerDialog.locator('.export-head'))).height).toBe(88);
    expect(
      await styles(pickerDialog.locator('.export-body'), 'padding'),
    ).toEqual({ padding: '0px 24px 24px' });
    const actions = await boxOf(pickerDialog.locator('.export-actions'));
    expect(actions.height).toBeGreaterThanOrEqual(72);
    expect(
      await styles(
        pickerDialog.locator('.export-actions'),
        'padding',
        'column-gap',
      ),
    ).toEqual({ padding: '16px 24px', 'column-gap': '8px' });

    // R15: the 432 x 162 tree with five 32 px rows.
    const tree = await boxOf(pickerDialog.locator('[role="tree"]'));
    expect([tree.width, tree.height]).toEqual([432, 162]);
    expect(
      await styles(
        pickerDialog.locator('[role="tree"]'),
        'border-width',
        'border-radius',
      ),
    ).toEqual({ 'border-width': '1px', 'border-radius': '4px' });
    const rows = await pickerDialog.locator('[role="treeitem"]').all();
    for (const row of rows) {
      expect((await boxOf(row)).height).toBe(32);
      expect(await styles(row, 'padding-right')).toEqual({
        'padding-right': '8px',
      });
    }
    const staffRow = treeItem(pickerDialog, 'ou-staff');
    const childRow = treeItem(pickerDialog, 'ou-staff-high');
    expect(await styles(staffRow, 'padding-inline-start')).toEqual({
      'padding-inline-start': '0px',
    });
    expect(await styles(childRow, 'padding-inline-start')).toEqual({
      'padding-inline-start': '16px',
    });
    expect(
      (await boxOf(childRow.locator('.label'))).x -
        (await boxOf(staffRow.locator('.label'))).x,
    ).toBe(16);
    const expand = await boxOf(staffRow.locator('button.expand'));
    expect([expand.width, expand.height]).toEqual([32, 32]);
    const expandIcon = await boxOf(
      staffRow.locator('button.expand .material-symbols-outlined'),
    );
    expect([expandIcon.width, expandIcon.height]).toEqual([24, 24]);
    const expandLine = await iconLine(staffRow);
    expect(expandLine).toMatchObject({ size: 24, gap: 4 });
    expect(expandLine.offset).toBeLessThanOrEqual(1);
    // 16 px between the field, the tree, and the selected path line.
    const field = await boxOf(pickerDialog.locator('mat-form-field'));
    const selected = await boxOf(pickerDialog.locator('.selected-path'));
    expect(tree.y - field.bottom).toBe(16);
    expect(selected.y - tree.bottom).toBe(16);
    const pathText = await textBox(pickerDialog.locator('.selected-path'));
    expect(await type(pickerDialog.locator('.selected-path'))).toMatch(
      /^14px 20px/,
    );
    expect(pathText.left).toBe(
      (await boxOf(pickerDialog.locator('.selected-path'))).x,
    );
    await expect(staffRow).toHaveCSS(
      'color',
      await tokenColor(page, '--cc-text-disabled'),
    );
  });

  test('the review rows, centers, and the Failed row (R9, R12)', async ({
    page,
  }) => {
    const { dialog } = await openReview(page);
    // R12: panel, tabs, sticky header, cell padding, row heights, centers.
    expect((await boxOf(dialog)).width).toBe(1120);
    const panel = dialog.locator('.report-panel');
    expect(await styles(panel, 'border-width', 'border-radius')).toEqual({
      'border-width': '1px',
      'border-radius': '4px',
    });
    const tab = dialog.getByRole('tab').first();
    expect((await boxOf(tab)).height).toBe(44);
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
    const row = (name: string) =>
      dialog.locator('tbody tr').filter({ hasText: name });
    expect((await boxOf(row('Abdul Karim'))).height).toBe(35);
    expect((await boxOf(row('Abigail Chen'))).height).toBe(43);
    expect(
      await styles(
        row('Abdul Karim').locator('td'),
        'padding',
        'vertical-align',
      ),
    ).toEqual({ padding: '7px 12px', 'vertical-align': 'middle' });
    for (const name of ['Abdul Karim', 'Abigail Chen']) {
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
    // R9: second line at the name line box, the eye 7 px, and the arrow 4 px.
    const abigail = row('Abigail Chen');
    const first = await boxOf(abigail.locator('.nw'));
    const second = await boxOf(abigail.locator('.row-excluded'));
    expect(second.x).toBe(first.x);
    expect(second.y).toBe(first.bottom);
    const eye = await iconLine(abigail.locator('.user-cell'));
    expect(eye).toMatchObject({ size: 18, gap: 7 });
    expect(eye.offset).toBeLessThanOrEqual(1);
    expect(await boxOf(abigail.locator('.user-link'))).toMatchObject({
      width: 24,
      height: 24,
    });
    const next = await iconLine(row('Abdul Karim').locator('.val-new'));
    expect(next).toMatchObject({ size: 16, gap: 4 });
    expect(next.offset).toBeLessThanOrEqual(1);
    // The pager: 48 px high, 32 px buttons with 20 px icons.
    const footer = dialog.locator('.report-pager');
    expect((await boxOf(footer)).height).toBeGreaterThanOrEqual(48);
    expect(await styles(footer, 'padding', 'column-gap')).toEqual({
      padding: '4px 12px 4px 16px',
      'column-gap': '8px',
    });
    const [back, forward] = await footer.getByRole('button').all();
    const [left, right] = [await boxOf(back!), await boxOf(forward!)];
    expect([left.width, left.height, right.x - left.right]).toEqual([
      32, 32, 8,
    ]);
    expect(
      (await boxOf(back!.locator('.material-symbols-outlined'))).width,
    ).toBe(20);

    // Results: 36 px one-line rows, 58 px failed rows, and the 24 px chip.
    await confirmMove(dialog);
    expect((await boxOf(row('Abdul Karim'))).height).toBe(36);
    expect((await boxOf(row('Aiden Murphy'))).height).toBe(58);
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
    for (const name of ['Abdul Karim', 'Aiden Murphy']) {
      // The outcome cell of a failed row stacks its reason under the chip; the other cells
      // share the row center (R12). The chip and reason take their own measures above.
      const centers = await row(name)
        .locator('td')
        .evaluateAll((all) =>
          all
            .filter((cell) => !cell.querySelector('.outcome-reason'))
            .map((cell) => {
              const box = cell.firstElementChild!.getBoundingClientRect();
              return box.top + box.height / 2;
            }),
        );
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(
        0.5,
      );
    }
  });
});

async function setMoveView(
  page: Page,
  width: number,
  height: number,
  theme: 'light' | 'dark',
): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await settle(page);
}

test.describe('S4-V1 F1 Move review keeps focused links visible', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const size of [
    { width: 768, height: 650 },
    { width: 1440, height: 500 },
    { width: 320, height: 800 },
  ])
    for (const theme of ['light', 'dark'] as const)
      test(`F1 Move review at ${size.width}x${size.height} ${theme}`, async ({
        page,
      }) => {
        const { dialog } = await openReview(page);
        await setMoveView(page, size.width, size.height, theme);
        await checkTableFocus(
          page,
          dialog,
          `07 Move review ${size.width}x${size.height} ${theme}`,
          /^Previous review page$/,
        );
      });
});

test.describe('S4-V1 F4 Move stacked rows center the details eye', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of ['light', 'dark'] as const)
    test(`F4 Move stacked rows at 320x800 and wide alignment in ${theme}`, async ({
      page,
    }) => {
      const { dialog } = await openReview(page);
      await setMoveView(page, 1440, 900, theme);
      await expectStackedDetailsRows(
        dialog,
        `1440 Move review ${theme}`,
        'both',
      );
      await setMoveView(page, 320, 800, theme);
      await expectStackedDetailsRows(
        dialog,
        `320 Move review ${theme}`,
        'both',
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Move review ${theme}`,
        'both',
      );
      await confirmMove(dialog);
      await expectStackedDetailsRows(
        dialog,
        `320 Move results ${theme}`,
        'some',
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 Move results ${theme}`,
        'some',
      );
    });

  for (const theme of ['light', 'dark'] as const)
    test(`F4 long Move review keeps the eye and focused ring clear at 320x800 ${theme}`, async ({
      page,
    }) => {
      const campus = new MoveCampus(MOVE_NAMES, 0);
      campus.treeAnswer = () =>
        freshTree({
          orgUnits: orgUnits.map((unit) =>
            unit.orgUnitId === 'ou-students-high'
              ? { ...unit, name: 'Secondary Programs', orgUnitPath: LONG_PATH }
              : unit,
          ),
        });
      const dialog = await openMove(page, campus);
      await treeItem(dialog, 'ou-students-high').click();
      await reviewMove(dialog);
      await setMoveView(page, 320, 800, theme);
      await expect(dialog.locator('.new-value').first()).toContainText(
        LONG_PATH,
      );
      await expectStackedDetailsFocus(
        page,
        dialog,
        `320 long Move review ${theme}`,
        'some',
      );
    });
});

test.describe('S4-V1 F5 Move focus rings and labels', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of ['light', 'dark'] as const)
    test(`F5 Move 06 controls at 1440x900 ${theme}`, async ({ page }) => {
      const dialog = await openMove(page);
      await setMoveView(page, 1440, 900, theme);
      await chooseHighSchool(dialog);
      await dialog.locator('#account-title').focus();
      const seen: { kind: string; name: string; disabled: boolean }[] = [];
      for (let press = 0; press < 30; press += 1) {
        await page.keyboard.press('Tab');
        const active = await page.evaluate(() => {
          const element = document.activeElement as HTMLElement | null;
          return element
            ? {
                tag: element.tagName,
                name:
                  element.getAttribute('aria-label') ??
                  (element.innerText ?? '').replace(/\s+/g, ' ').trim(),
              }
            : { tag: '', name: '' };
        });
        if (active.tag === 'INPUT') continue;
        const result = await expectFocusIndicator(page);
        seen.push({
          kind: result.kind,
          name: result.name,
          disabled: result.disabled,
        });
        if (result.name === 'Review') {
          expect(result.disabled, 'Review enabled').toBe(false);
          break;
        }
      }
      for (const required of [
        'Help for account actions',
        'Close',
        'Cancel',
        'Review',
      ])
        expect(
          seen.some((entry) => entry.name === required),
          `Move ${theme} focus reaches ${required}`,
        ).toBe(true);
      // Control: restoring the Material focus layer to 0.12 lightens the filled action to
      // 3.72:1 behind its label. The settled read must fail on label contrast, not its ring.
      await page.addStyleTag({
        content:
          '.export-dialog .mat-mdc-unelevated-button { --mat-button-filled-focus-state-layer-opacity: 0.12 !important; }',
      });
      const layered = await focusResult(page);
      expect(layered.name, 'Move control focused action').toBe('Review');
      expect(layered.ring.style, 'Move control ring style').toBe('solid');
      expect(
        layered.ring.contrast,
        'Move control ring contrast',
      ).toBeGreaterThanOrEqual(3);
      expect(
        layered.label?.contrast ?? 99,
        'Move control label contrast against the lightened fill',
      ).toBeLessThan(4.5);
      let rejected = '';
      try {
        await expectFocusIndicator(page);
      } catch (error) {
        rejected = error instanceof Error ? error.message : String(error);
      }
      expect(
        rejected,
        'Move control rejected for its label contrast',
      ).toContain('label contrast');
    });
});
