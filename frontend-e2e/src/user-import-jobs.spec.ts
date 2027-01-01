import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  JOB_ACTION_LABELS,
  jobDetailSchema,
  jobEventSchema,
  jobListSchema,
  jobSummarySchema,
  userImportChangeRowsPageSchema,
  userImportChangeRowsQuerySchema,
  type JobDetail,
  type JobStatus,
  type JobSummary,
  type UserImportChange,
  type UserImportChangeRow,
  type UserImportChangeRowsPage,
  type UserImportChangeRowsQuery,
} from '@campus/application-contracts';
import { installLiveStreams, liveStreams } from './live-streams';
import { textContrast } from './ui-contrast';
import { contrast, expectFocusIndicator } from './ui-focus';
import { iconGap, expectSidewaysTable } from './ui-geometry';

/**
 * Card S5-F3b: import on the Jobs pages.
 *
 * The local double answers the Jobs routes as `api/src/app/jobs/jobs.ts` does for a
 * user validation job and a user change job, and parses each answer with its contract
 * schema. It also refuses a rows query that holds anything other than `view` and `page`.
 */

const shots =
  process.env['USER_IMPORT_JOBS_SHOTS'] ?? 'dist/user-import-jobs-shots';
test.beforeAll(() => mkdirSync(shots, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const now = '2026-12-24T15:00:00.000Z';
const at = (minutes: number) =>
  new Date(Date.parse(now) + minutes * 60_000).toISOString();
const admin = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};
const reader = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Maya Chen',
};
const globalReader = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  displayName: 'Jordan Lee',
};
const auditor = {
  id: 'dddddddd-dddd-4444-8ddd-dddddddddddd',
  displayName: 'Sam Patel',
};

const suspend: UserImportChange = {
  type: 'status',
  currentValue: 'active',
  newValue: 'suspended',
};
const reactivate: UserImportChange = {
  type: 'status',
  currentValue: 'suspended',
  newValue: 'active',
};
const move: UserImportChange = {
  type: 'org-unit',
  currentValue: '/Students/Middle School',
  newValue: '/Alumni',
};
const attribute = (
  key: string,
  label: string,
  currentValue: unknown,
  newValue: unknown,
): UserImportChange =>
  ({
    type: 'attribute',
    attribute: key,
    label,
    currentValue,
    newValue,
  }) as UserImportChange;

interface TestUser {
  row: number;
  userId: string;
  userName: string;
  primaryEmail: string;
  outcome: UserImportChangeRow['outcome'];
  failureText: string | null;
  changes: UserImportChange[];
}

const baseUsers: TestUser[] = [
  {
    row: 2,
    userId: 'synthetic-user-1',
    userName: 'Person 1',
    primaryEmail: 'person1@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [
      suspend,
      move,
      attribute('attr:school.locker', 'Locker', 'A1', 'B2'),
      attribute('attr:district.locker', 'Locker', 'C3', 'D4'),
    ],
  },
  {
    row: 3,
    userId: 'synthetic-user-2',
    userName: 'Person 2',
    primaryEmail: 'person2@example.org',
    outcome: 'failed',
    failureText: 'Google refused the change.',
    changes: [suspend, attribute('attr:school.bus', 'Bus', false, true)],
  },
  {
    row: 4,
    userId: 'synthetic-user-3',
    userName: 'Person 3',
    primaryEmail: 'person3@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [reactivate, attribute('attr:school.grade', 'Grade', 8, 9)],
  },
  {
    row: 5,
    userId: 'synthetic-user-4',
    userName: 'Person 4',
    primaryEmail: 'person4@example.org',
    outcome: 'unknown',
    failureText: null,
    changes: [attribute('attr:school.seat', 'Seat', null, '12')],
  },
  {
    row: 6,
    userId: 'synthetic-user-5',
    userName: 'Person 5',
    primaryEmail: 'person5@example.org',
    outcome: 'skipped',
    failureText: 'The permission changed before this user was changed.',
    changes: [
      attribute('attr:school.room', 'Room', '204', null),
      attribute(
        'attr:school.tags',
        'Tags',
        ['Band', { bad: 1 }, 3, true],
        ['Band'],
      ),
    ],
  },
  {
    row: 7,
    userId: 'synthetic-user-6',
    userName: 'Person 6',
    primaryEmail: 'person6@example.org',
    outcome: 'cancelled',
    failureText: null,
    changes: [suspend],
  },
  {
    row: 8,
    userId: 'synthetic-user-7',
    userName: 'Person 7',
    primaryEmail: 'person7@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [
      attribute('attr:school.meta', 'Meta', { nested: { a: 1 } }, 'clean'),
    ],
  },
  {
    row: 9,
    userId: 'synthetic-user-8',
    userName: 'Person 8',
    primaryEmail: 'person8@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [move],
  },
];

const outcomes = [
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'cancelled',
  'pending',
] as const;

const zeroTotals = (): UserImportChangeRowsPage['totals']['changes'] => ({
  all: 0,
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
});

interface HeldAnswer {
  query: string;
  release: () => void;
  released: boolean;
}

/** One job on the server double. A test changes a field, and the next read answers it. */
class UserImportJob {
  status: JobStatus;
  revision = 4;
  canCancel = false;
  cancelRequest: { at: string; by: typeof admin } | null = null;
  allPending = false;
  allSucceeded = false;
  namePrefix = '';
  sourceName = 'users.csv';
  importedDisplayId: string | null = 'IMP-001';
  userOverride: TestUser[] | null = null;
  planState: 'open' | 'executed' | 'cancelled' | 'expired' | null = 'executed';
  readonly requests: string[] = [];
  heldRows = false;
  readonly heldAnswers: HeldAnswer[] = [];
  readonly jobId: string;
  readonly displayId: string;

  constructor(
    readonly kind: 'validate' | 'change',
    displayId: string,
    jobId: string,
  ) {
    this.displayId = displayId;
    this.jobId = jobId;
    // A mixed user change has an unknown result, so the server answers needs-review.
    this.status = kind === 'validate' ? 'completed' : 'needs-review';
  }

  users(): TestUser[] {
    if (this.userOverride)
      return this.userOverride.map((user) => ({ ...user }));
    return baseUsers.map((user) => ({
      ...user,
      userName: `${this.namePrefix}${user.userName}`,
      outcome: this.allPending
        ? 'pending'
        : this.allSucceeded
          ? 'succeeded'
          : user.outcome,
      failureText:
        this.allPending || this.allSucceeded ? null : user.failureText,
    }));
  }

  totals(): UserImportChangeRowsPage['totals'] {
    const users = zeroTotals();
    const changes = zeroTotals();
    for (const user of this.users()) {
      users[user.outcome]++;
      users.all++;
      for (let index = 0; index < user.changes.length; index++) {
        changes[user.outcome]++;
        changes.all++;
      }
    }
    return { users, changes };
  }

  private get finished(): boolean {
    return (
      this.status !== 'queued' &&
      this.status !== 'running' &&
      this.status !== 'accepted' &&
      this.status !== 'held' &&
      this.status !== 'awaiting-devices'
    );
  }

  summary(): JobSummary {
    if (this.kind === 'validate') {
      const running =
        this.status === 'running'
          ? {
              progress: {
                total: 12,
                succeeded: 4,
                failed: 0,
                unknown: 0,
                skipped: 0,
                expired: 0,
                cancelled: 0,
                pending: 8,
              },
              phase: { name: 'refresh' as const, done: 4, total: 12 },
              importSummary: {
                mode: 'sync-changes' as const,
                planState: null,
                proposed: 0,
                rejected: 0,
                refusal: null,
              },
            }
          : {
              progress: {
                total: 12,
                succeeded: 12,
                failed: 0,
                unknown: 0,
                skipped: 0,
                expired: 0,
                cancelled: 0,
                pending: 0,
              },
              phase: null,
              importSummary: {
                mode: 'sync-changes' as const,
                planState: this.planState,
                proposed: 4,
                rejected: 0,
                refusal: null,
              },
            };
      return jobSummarySchema.parse({
        jobId: this.jobId,
        displayId: this.displayId,
        revision: this.revision,
        action: 'validate-user-import',
        status: this.status,
        entityType: 'user',
        scope: { kind: 'rows', deviceCount: 12 },
        requestedBy: admin,
        createdAt: at(-20),
        startedAt: this.status === 'queued' ? null : at(-19),
        finishedAt: this.finished ? at(-1) : null,
        progress: running.progress,
        phase: running.phase,
        exportSummary: null,
        importSummary: running.importSummary,
        failure: null,
        cancelRequest: this.cancelRequest,
      });
    }
    const totals = {
      total: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    };
    for (const user of this.users()) {
      totals[user.outcome]++;
      totals.total++;
    }
    return jobSummarySchema.parse({
      jobId: this.jobId,
      displayId: this.displayId,
      revision: this.revision,
      action: 'apply-user-import',
      status: this.status,
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 8 },
      requestedBy: admin,
      createdAt: at(-20),
      startedAt: this.status === 'queued' ? null : at(-19),
      finishedAt: this.finished ? at(-1) : null,
      progress: totals,
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: this.cancelRequest,
    });
  }

  detail(): JobDetail {
    const summary = this.summary();
    if (this.kind === 'validate') {
      const running = this.status === 'running';
      const executed = this.planState === 'executed';
      return jobDetailSchema.parse({
        ...summary,
        confirmedBy: null,
        previewDisplayId: null,
        changes: null,
        commandType: null,
        statusAction: null,
        deprovisionReason: null,
        targetOrgUnitPaths: null,
        canCancel: this.canCancel,
        correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        latestActivity: {
          at: now,
          failed: { count: 0, operations: [] },
          unknown: { count: 0, operations: [] },
        },
        exportFile: null,
        importSource: {
          name: this.sourceName,
          sourceType: 'csv',
          sizeBytes: 1024,
          rowsRead: 12,
          candidateRows: 4,
          tabTitle: null,
          refusalText: 'Hidden E2E header cell marker',
        },
        plan:
          this.planState === null
            ? null
            : {
                planId: '11111111-1111-4111-8111-111111111111',
                revision: 1,
                state: this.planState,
                expiresAt: at(60),
                changedBy: executed ? admin : null,
                changedAt: executed ? at(0) : null,
              },
        importDisplayId: null,
        planJobs: executed
          ? [
              jobSummarySchema.parse({
                jobId: '22222222-2222-4222-8222-222222222222',
                displayId: 'CHG-001',
                revision: 1,
                action: 'apply-user-import',
                status: 'queued',
                entityType: 'user',
                scope: { kind: 'devices', deviceCount: 8 },
                requestedBy: admin,
                createdAt: at(0),
                startedAt: null,
                finishedAt: null,
                progress: {
                  total: 8,
                  succeeded: 0,
                  failed: 0,
                  unknown: 0,
                  skipped: 0,
                  expired: 0,
                  cancelled: 0,
                  pending: 8,
                },
                phase: null,
                exportSummary: null,
                importSummary: null,
                failure: null,
                cancelRequest: null,
              }),
            ]
          : null,
        executionCounts: executed
          ? {
              succeeded: 12,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
              notRun: 0,
            }
          : null,
        ...(running
          ? {
              phase: { name: 'refresh', done: 4, total: 12 },
              importSummary: {
                mode: 'sync-changes',
                planState: null,
                proposed: 0,
                rejected: 0,
                refusal: null,
              },
              plan: null,
              planJobs: null,
              executionCounts: null,
            }
          : {}),
      });
    }
    const changeUsers = this.users();
    const failedUsers = changeUsers.filter(
      (user) => user.outcome === 'failed',
    ).length;
    const unknownUsers = changeUsers.filter(
      (user) => user.outcome === 'unknown',
    ).length;
    return jobDetailSchema.parse({
      ...summary,
      confirmedBy: admin,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: ['/School A'],
      canCancel: this.canCancel,
      correlationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      latestActivity: {
        at: now,
        failed: { count: failedUsers, operations: [] },
        unknown: { count: unknownUsers, operations: [] },
      },
      exportFile: null,
      importSource: null,
      plan: null,
      importDisplayId: this.importedDisplayId,
      planJobs: null,
      executionCounts: null,
    });
  }

  rowsAnswer(query: UserImportChangeRowsQuery): UserImportChangeRowsPage {
    const totals = this.totals();
    const view = query.view;
    const eligible = this.users().filter(
      (user) =>
        view === 'all' ||
        user.outcome === 'failed' ||
        user.outcome === 'unknown',
    );
    const changes: Array<{ user: TestUser; change: UserImportChange }> = [];
    for (const user of eligible)
      for (const change of user.changes) changes.push({ user, change });
    const pageCount = Math.max(1, Math.ceil(changes.length / 10));
    const page = Math.min(query.page, pageCount - 1);
    const slice = changes.slice(page * 10, page * 10 + 10);
    const rows: UserImportChangeRow[] = [];
    for (const entry of slice) {
      const last = rows.at(-1);
      if (last && last.userId === entry.user.userId)
        last.changes.push(entry.change);
      else
        rows.push({
          row: entry.user.row,
          userId: entry.user.userId,
          userName: entry.user.userName,
          primaryEmail: entry.user.primaryEmail,
          outcome: entry.user.outcome,
          failureText: entry.user.failureText,
          changes: [entry.change],
        });
    }
    const total =
      view === 'all'
        ? totals.changes.all
        : totals.changes.failed + totals.changes.unknown;
    return userImportChangeRowsPageSchema.parse({
      view,
      page,
      pageCount,
      total,
      rows,
      totals,
    });
  }
}

const validationJob = (
  displayId = 'IMP-001',
  jobId = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a',
) => new UserImportJob('validate', displayId, jobId);
const changeJob = (
  displayId = 'CHG-001',
  jobId = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b',
) => new UserImportJob('change', displayId, jobId);

type Profile =
  | 'requester'
  | 'requester-no-user-read'
  | 'scoped'
  | 'global'
  | 'audit';

interface MockState {
  profile: Profile;
  requests: string[];
  listRequests: string[];
  jobs: Record<string, UserImportJob>;
  forbidden: string[];
}

function resetState(jobs: UserImportJob[]): MockState {
  return {
    profile: 'requester',
    requests: [],
    listRequests: [],
    jobs: Object.fromEntries(jobs.map((job) => [job.displayId, job])),
    forbidden: [],
  };
}

/** The session identity that `api/src/app/jobs/jobs.ts` admits for each person. */
function sessionIdentity(profile: Profile) {
  const platform = (actions: string[]) =>
    actions.map((action) => ({ action, scope: { kind: 'platform' as const } }));
  const preferences = { theme: 'system', navigationCollapsed: false };
  switch (profile) {
    case 'requester':
      return {
        ...admin,
        permissionVersion: 1,
        permissions: [],
        grants: platform(['jobs:read', 'jobs:manage', 'users:read']),
        assetCoverage: ['jobs:read', 'jobs:manage', 'users:read'].map(
          (action) => ({ action, coverage: 'all' as const }),
        ),
        preferences,
      };
    case 'requester-no-user-read':
      return {
        ...admin,
        permissionVersion: 1,
        permissions: [],
        grants: platform(['jobs:read', 'jobs:manage']),
        assetCoverage: ['jobs:read', 'jobs:manage'].map((action) => ({
          action,
          coverage: 'all' as const,
        })),
        preferences,
      };
    case 'scoped':
      // Coverage comes from a role assignment over the target unit; no platform grant.
      return {
        ...reader,
        permissionVersion: 1,
        permissions: [],
        grants: [],
        assetCoverage: [
          { action: 'jobs:read', coverage: 'scoped' as const },
          { action: 'users:read', coverage: 'scoped' as const },
        ],
        preferences,
      };
    case 'global':
      // A root assignment with descendants covers every unit through scoped coverage;
      // still no platform grant.
      return {
        ...globalReader,
        permissionVersion: 1,
        permissions: [],
        grants: [],
        assetCoverage: ['jobs:read', 'users:read'].map((action) => ({
          action,
          coverage: 'scoped' as const,
        })),
        preferences,
      };
    case 'audit':
      return {
        ...auditor,
        permissionVersion: 1,
        permissions: [],
        grants: platform(['audit:read']),
        assetCoverage: [],
        preferences,
      };
  }
}

/** Signs in a person and answers each Jobs route as the API does. */
async function signIn(page: Page, jobs: UserImportJob[]): Promise<MockState> {
  await page.clock.setFixedTime(new Date(now));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await installLiveStreams(page);
  const state = resetState(jobs);
  currentState = state;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const requestLine = `${route.request().method()} ${path}${url.search}`;
    state.requests.push(requestLine);
    if (
      path.startsWith('/api/users/imports') ||
      path.includes('/operations') ||
      path.startsWith('/api/devices')
    )
      state.forbidden.push(requestLine);
    const answer = (json: unknown, code = 200) =>
      route.fulfill({ json, status: code });
    if (path === '/api/application')
      return answer({
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'client-review',
      });
    if (path === '/api/customer') return answer({ customer: null });
    if (path === '/api/auth/session') {
      return answer({
        identity: sessionIdentity(state.profile),
        csrfToken: 'a'.repeat(64),
        expiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
      });
    }
    if (path === '/api/jobs') {
      state.listRequests.push(url.search);
      const wanted = (url.searchParams.get('action') ?? '')
        .split(',')
        .filter(Boolean);
      const rows = jobs
        .filter(
          (job) => !wanted.length || wanted.includes(job.summary().action),
        )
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
    const match = /^\/api\/jobs\/([A-Z]+-\d+)(?:\/(.+))?$/.exec(path);
    if (!match) {
      if (path.startsWith('/api/jobs/')) return answer({}, 404);
      return answer({});
    }
    const [, displayId, part] = match;
    const job = state.jobs[displayId];
    if (!job) return answer({ reason: 'job-not-found' }, 404);
    job.requests.push(`${part ?? 'job'}${url.search}`);
    if (!part) {
      // The scoped person holds Job Read over the change job but not the validation.
      if (job.kind === 'validate' && state.profile === 'scoped')
        return answer({ reason: 'job-not-found' }, 404);
      const detail = { ...job.detail() };
      const identity = sessionIdentity(state.profile);
      if (job.kind === 'change' && state.profile === 'scoped')
        detail.importDisplayId = null;
      // The requester or matching Job Manage coverage alone opens cancel. A read-only
      // reader gets canCancel false while the job still has work to stop.
      const manages = identity.assetCoverage.some(
        (entry) => entry.action === 'jobs:manage',
      );
      if (detail.requestedBy.id !== identity.id && !manages)
        detail.canCancel = false;
      return answer(detail);
    }
    if (part === 'cancel') {
      job.cancelRequest = { at: now, by: admin };
      job.revision += 1;
      return answer({});
    }
    if (part !== 'user-import-rows')
      return answer({ reason: 'job-not-found' }, 404);
    // The route schema is strict: only view and page travel.
    const raw: Record<string, string> = {};
    for (const [key, value] of url.searchParams) raw[key] = value;
    const parsed = userImportChangeRowsQuerySchema.safeParse(raw);
    if (!parsed.success) return answer({ reason: 'invalid-query' }, 400);
    const snapshot = job.rowsAnswer({
      view: parsed.data.view,
      page: parsed.data.page,
    });
    if (job.heldRows) {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      const held: HeldAnswer = {
        query: url.search,
        release: () => {
          held.released = true;
          resolve();
        },
        released: false,
      };
      job.heldAnswers.push(held);
      await promise;
    }
    return answer(snapshot);
  });
  return state;
}

let currentState: MockState | null = null;
test.afterEach(() => {
  expect(currentState?.forbidden ?? []).toEqual([]);
  currentState = null;
});

const table = (page: Page) =>
  page.getByRole('region', { name: 'User import results table', exact: true });
const rowsOf = (page: Page) => table(page).locator('tbody tr');
const footer = (page: Page) => page.locator('.footer-count');
const activity = (page: Page) => page.locator('.activity p');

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

async function openChange(page: Page, job: UserImportJob) {
  const state = await signIn(page, [job]);
  await page.goto(`/jobs/${job.displayId}`);
  await expect(
    page.getByRole('heading', { name: 'Import changes', exact: true }),
  ).toBeVisible();
  await expect.poll(() => job.requests.length).toBe(4);
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  return state;
}

async function openValidation(page: Page, job: UserImportJob) {
  await signIn(page, [job]);
  await page.goto(`/jobs/${job.displayId}`);
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect.poll(() => job.requests.length).toBe(2);
}

async function twoFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

/** Tabs until the focused control matches, and returns its text and accessible name. */
async function tabUntil(
  page: Page,
  match: (control: {
    tag: string;
    text: string;
    aria: string;
    role: string;
  }) => boolean,
  limit = 120,
) {
  for (let index = 0; index < limit; index++) {
    await page.keyboard.press('Tab');
    const control = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (!active) return null;
      return {
        tag: active.tagName,
        text: (active.innerText ?? '').replace(/\s+/g, ' ').trim(),
        aria: active.getAttribute('aria-label') ?? '',
        role: active.getAttribute('role') ?? '',
      };
    });
    if (control && match(control)) return control;
  }
  throw new Error('Tab did not reach the expected control.');
}

function expectedTotals() {
  return {
    Succeeded: '4',
    Failed: '1',
    Unknown: '1',
    Expired: '0',
    Pending: '0',
    Skipped: '1',
    Cancelled: '1',
  };
}

test('lists the IMP and CHG rows and filters by both import labels on the option and the chip', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  const state = await signIn(page, [imp, chg]);
  await page.goto('/jobs');
  const rows = page.locator('.jobs-table tbody tr:not(.message-row)');
  await expect(rows).toHaveCount(2);
  const impRow = page.getByRole('row', { name: /IMP-001/ });
  await expect(impRow).toContainText('Validate user import');
  await expect(impRow).toContainText('12 rows checked');
  await expect(impRow).toContainText('Plan executed');
  const chgRow = page.getByRole('row', { name: /CHG-001/ });
  await expect(chgRow).toContainText('Import changes');
  await expect(chgRow).toContainText('Needs review');
  await expect(chgRow).toContainText('4 succeeded');
  await expect(chgRow).toContainText(
    '1 failed · 1 unknown · 1 skipped · 1 cancelled',
  );
  await expect(chgRow).not.toContainText('All updates confirmed');
  await expect(chgRow).toContainText('8 users');
  await expect(chgRow).not.toContainText('Import user changes');
  await expect(page.locator('.jobs-table')).not.toContainText(
    'Import device changes',
  );

  const openFilter = async () => {
    await page.getByRole('button', { name: 'Add a filter' }).click();
    await page.getByRole('option', { name: 'Action', exact: true }).click();
  };
  await openFilter();
  await expect(page.locator('.editor')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(24);
  const labels = await page.locator('.editor fieldset label').allInnerTexts();
  expect(labels).toContain('Import device changes');
  expect(labels).toContain('Import user changes');
  expect(labels).toContain('Validate user import');
  expect(labels.map((label) => label.trim())).not.toContain('Import changes');
  await expect(page.getByRole('checkbox')).toHaveCount(24);
  await page.keyboard.press('Escape');

  for (const [label, action, matches] of [
    ['Import device changes', 'apply-device-import', false],
    ['Import user changes', 'apply-user-import', true],
  ] as const) {
    await openFilter();
    await page.getByRole('checkbox', { name: label, exact: true }).check();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(
      page.getByRole('button', { name: `Action: ${label}`, exact: true }),
    ).toBeVisible();
    await expect(rows).toHaveCount(matches ? 1 : 0);
    if (matches) await expect(chgRow).toContainText('Import changes');
    expect(state.listRequests.at(-1)).toBe(`?action=${action}&limit=50`);
    await page
      .locator('.filter-row')
      .getByRole('button', { name: 'Clear filters' })
      .click();
    await expect(rows).toHaveCount(2);
    expect(state.listRequests.at(-1)).toBe('?limit=50');
  }
  expect(state.listRequests).toEqual([
    '?limit=50',
    '?limit=50',
    '?action=apply-device-import&limit=50',
    '?limit=50',
    '?action=apply-user-import&limit=50',
    '?limit=50',
  ]);
  expect(imp.requests).toEqual([]);
  expect(chg.requests).toEqual([]);
});

test('shows a completed user change only when every update succeeded', async ({
  page,
}) => {
  const chg = changeJob();
  chg.status = 'completed';
  chg.allSucceeded = true;
  const state = await signIn(page, [chg]);
  await page.goto('/jobs');
  const row = page.getByRole('row', { name: /CHG-001/ });
  await expect(row).toContainText('Completed');
  await expect(row).toContainText('8 of 8 complete');
  await expect(row).toContainText('All updates confirmed');
  await expect(row).not.toContainText('failed');
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByText('Job CHG-001 · Completed')).toBeVisible();
  expect(await counters(page)).toEqual({
    Succeeded: '8',
    Failed: '0',
    Unknown: '0',
    Expired: '0',
    Pending: '0',
    Skipped: '0',
    Cancelled: '0',
  });
  await expect(page.getByRole('tab')).toHaveText(['All 14', 'Failed 0']);
  expect(state.requests.filter((line) => line.includes('/operations'))).toEqual(
    [],
  );
});

test('shows the IMP page with its three identity lines, contract label, and no table or counters', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  const state = await signIn(page, [imp, chg]);
  await page.goto('/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect.poll(() => imp.requests.length).toBe(2);
  expect(imp.requests).toEqual(['job', 'job']);
  await expect(page.getByText('Job IMP-001 · Completed')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'IMP-001 · 12 users', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Sync changes · users.csv')).toBeVisible();
  await expect(page.getByText('Plan executed', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Changes CHG-001', exact: true }),
  ).toHaveAttribute('href', '/jobs/CHG-001');
  await expect(page.locator('app-job-detail')).not.toContainText(
    'Hidden E2E header cell marker',
  );
  await expect(page.locator('.counters-section')).toHaveCount(0);
  await expect(page.locator('.result-region')).toHaveCount(0);
  await expect(page.locator('.operations')).toHaveCount(0);
  await expect(activity(page)).toHaveText(
    /10:00 AM · 12 rows checked\. Plan executed\.$/,
  );
  expect(imp.requests).toEqual(['job', 'job']);
  expect(chg.requests).toEqual([]);
  expect(state.requests.filter((line) => line.includes('/operations'))).toEqual(
    [],
  );
});

test('shows both pages with the answers the API gives each of the four persons', async ({
  page,
}) => {
  const imp = validationJob();
  imp.status = 'running';
  imp.startedAt = at(-5);
  imp.planState = null;
  imp.canCancel = true;
  const chg = changeJob();
  chg.status = 'running';
  chg.canCancel = true;
  chg.allPending = true;
  const state = await signIn(page, [imp, chg]);

  // The requester with User Read: both pages, the change link, the eye, and cancel.
  state.profile = 'requester';
  await page.goto('/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toBeVisible();
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(
    page.getByRole('link', { name: 'Import IMP-001', exact: true }),
  ).toHaveAttribute('href', '/jobs/IMP-001');
  await expect(
    page.getByRole('link', { name: 'Open details for Person 1' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toBeVisible();

  // The requester without User Read keeps the link and cancel, and loses the eye.
  state.profile = 'requester-no-user-read';
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(
    page.getByRole('link', { name: 'Import IMP-001', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Open details for Person 1' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toBeVisible();

  // Job Read over each target unit: the IMP is 404, the CHG has no link; the eye
  // stays, and a read-only reader has no cancel while work remains.
  state.profile = 'scoped';
  await page.goto('/jobs/IMP-001');
  await expect(page.getByText('Job not found', { exact: true })).toBeVisible();
  await expect(
    page.getByText('This job does not exist or was removed.', { exact: true }),
  ).toBeVisible();
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('app-job-detail')).not.toContainText('IMP-001');
  await expect(page.locator('app-job-detail')).not.toContainText(/validation/i);
  await expect(
    page.getByRole('link', { name: 'Open details for Person 1' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toHaveCount(0);

  // Job Read from a root assignment covering every unit: both pages and the link,
  // the eye, and no cancel without Job Manage while work remains.
  state.profile = 'global';
  await page.goto('/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toHaveCount(0);
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(
    page.getByRole('link', { name: 'Import IMP-001', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Open details for Person 1' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toHaveCount(0);

  // Audit alone: both pages and the link, never the cancel, and never the eye.
  state.profile = 'audit';
  await page.goto('/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toHaveCount(0);
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(
    page.getByRole('link', { name: 'Import IMP-001', exact: true }),
  ).toHaveAttribute('href', '/jobs/IMP-001');
  await expect(
    page.getByRole('link', { name: 'Open details for Person 1' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Cancel pending work', exact: true }),
  ).toHaveCount(0);
});

test('keeps the category on both sides of a page break and on return', async ({
  page,
}) => {
  const chg = changeJob();
  chg.userOverride = [
    {
      row: 2,
      userId: 'synthetic-user-1',
      userName: 'Person 1',
      primaryEmail: 'person1@example.org',
      outcome: 'succeeded',
      failureText: null,
      changes: [
        suspend,
        move,
        attribute('attr:school.bus', 'Bus', false, true),
        attribute('attr:school.grade', 'Grade', 8, 9),
        attribute('attr:school.seat', 'Seat', null, '12'),
      ],
    },
    {
      row: 3,
      userId: 'synthetic-user-2',
      userName: 'Person 2',
      primaryEmail: 'person2@example.org',
      outcome: 'succeeded',
      failureText: null,
      changes: [
        attribute('attr:school.room', 'Room', '1', '2'),
        attribute('attr:school.tags', 'Tags', ['Band'], ['Band', 'Robotics']),
        attribute('attr:school.meta', 'Meta', 'a', 'b'),
        attribute('attr:school.club', 'Club', 'x', 'y'),
      ],
    },
    {
      row: 4,
      userId: 'synthetic-user-3',
      userName: 'Person 3',
      primaryEmail: 'person3@example.org',
      outcome: 'succeeded',
      failureText: null,
      changes: [
        attribute('attr:school.room', 'Room', '204', null),
        attribute('attr:district.room', 'Room', 'A', 'B'),
      ],
    },
  ];
  await signIn(page, [chg]);
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(footer(page)).toHaveText('1–10 of 11 changes');
  const pageOneChips = await rowsOf(page)
    .locator('.change-chip')
    .allInnerTexts();
  expect(pageOneChips.at(-1)?.replace(/\s+/g, ' ').trim()).toBe('Room school');
  await expect.poll(() => chg.requests.length).toBe(4);
  expect(chg.requests).toEqual([
    'job',
    'user-import-rows?view=all&page=0',
    'job',
    'user-import-rows?view=all&page=0',
  ]);

  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–11 of 11 changes');
  await expect(rowsOf(page)).toHaveCount(1);
  await expect(rowsOf(page).first().locator('td').nth(0)).toContainText(
    'Person 3',
  );
  const pageTwoChip = rowsOf(page).locator('.change-chip').first();
  await expect(pageTwoChip).toContainText('Room');
  await expect(pageTwoChip.locator('.change-key')).toHaveText('district');
  expect(chg.requests.slice(4)).toEqual([
    'job',
    'user-import-rows?view=all&page=1',
  ]);

  await page.getByRole('button', { name: 'Previous results page' }).click();
  await expect(footer(page)).toHaveText('1–10 of 11 changes');
  const returnedChips = await rowsOf(page)
    .locator('.change-chip')
    .allInnerTexts();
  expect(returnedChips.at(-1)?.replace(/\s+/g, ' ').trim()).toBe('Room school');
  expect(chg.requests.slice(6)).toEqual([
    'job',
    'user-import-rows?view=all&page=0',
  ]);
});

test('shows the CHG page with its counters, tabs, footer, rows, and both pages', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  await signIn(page, [imp, chg]);
  await page.goto('/jobs/CHG-001');
  await expect(
    page.getByRole('heading', { name: 'Import changes', exact: true }),
  ).toBeVisible();
  await expect.poll(() => chg.requests.length).toBe(4);
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  expect(chg.requests).toEqual([
    'job',
    'user-import-rows?view=all&page=0',
    'job',
    'user-import-rows?view=all&page=0',
  ]);
  await expect(
    page.getByRole('link', { name: 'Import IMP-001', exact: true }),
  ).toHaveAttribute('href', '/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Results', exact: true }),
  ).toBeVisible();
  expect(await counters(page)).toEqual(expectedTotals());
  await expect(page.getByRole('tab')).toHaveText(['All 14', 'Failed 3']);
  await expect(footer(page)).toHaveText('1–10 of 14 changes');
  await expect(table(page).locator('th')).toHaveText([
    'User',
    'Primary email',
    'Change',
    'Current value',
    'New value',
    'Outcome',
  ]);
  await expect(rowsOf(page)).toHaveCount(10);
  const first = rowsOf(page).first();
  await expect(first.locator('td').nth(0)).toContainText('Person 1');
  await expect(first.locator('td').nth(1)).toHaveText('person1@example.org');
  await expect(first.locator('td').nth(2)).toContainText('Suspend');
  await expect(first.locator('td').nth(3)).toHaveText('Active');
  await expect(first.locator('td').nth(4)).toContainText('Suspended');
  await expect(first.locator('td').nth(5)).toContainText('Succeeded');
  await expect(
    first.getByRole('link', { name: 'Open details for Person 1' }),
  ).toHaveAttribute('href', '/users/synthetic-user-1');
  const chips = rowsOf(page).locator('.change-chip');
  await expect(chips).toHaveCount(10);
  const chipTexts = await chips.allInnerTexts();
  expect(chipTexts.map((text) => text.replace(/\s+/g, ' ').trim())).toEqual([
    'Suspend',
    'Move',
    'Locker school',
    'Locker district',
    'Suspend',
    'Bus',
    'Reactivate',
    'Grade',
    'Seat',
    'Room school',
  ]);
  await expect(rowsOf(page).nth(4)).toContainText('Google refused the change.');
  await expect(rowsOf(page).nth(8)).toContainText(
    'Google did not confirm this change.',
  );
  await expect(rowsOf(page).nth(9)).toContainText(
    'The permission changed before this user was changed.',
  );
  await expect(page.locator('app-job-detail')).not.toContainText(
    'Hidden E2E header cell marker',
  );
  await expect(page.locator('app-job-detail')).not.toContainText(
    /reconcil|needing attention|device/i,
  );

  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–14 of 14 changes');
  await expect(rowsOf(page)).toHaveCount(4);
  const nextFirst = rowsOf(page).first();
  await expect(
    nextFirst.getByRole('link', { name: 'Open details for Person 5' }),
  ).toHaveAttribute('href', '/users/synthetic-user-5');
  await expect(nextFirst.locator('td').nth(1)).toHaveText(
    'person5@example.org',
  );
  await expect(nextFirst.locator('td').nth(3)).toHaveText(
    'Band, Unreadable value, 3, Yes',
  );
  await expect(nextFirst).toContainText(
    'The permission changed before this user was changed.',
  );
  await expect(rowsOf(page).nth(1)).toContainText('Not sent to Google');
  await expect(
    page.getByRole('button', { name: 'Next results page' }),
  ).toBeDisabled();
  expect(chg.requests.at(-1)).toBe('user-import-rows?view=all&page=1');

  await page.getByRole('tab', { name: /^Failed/ }).click();
  await expect(footer(page)).toHaveText('1–3 of 3 changes');
  await expect(rowsOf(page)).toHaveCount(3);
  await expect(rowsOf(page).first()).toContainText('Person 2');
  await expect(rowsOf(page).first()).toContainText(
    'Google refused the change.',
  );
  await expect(rowsOf(page).last()).toContainText(
    'Google did not confirm this change.',
  );
  await expect(page.getByRole('tab')).toHaveText(['All 14', 'Failed 3']);
  expect(chg.requests).toEqual([
    'job',
    'user-import-rows?view=all&page=0',
    'job',
    'user-import-rows?view=all&page=0',
    'job',
    'user-import-rows?view=all&page=1',
    'job',
    'user-import-rows?view=failed&page=0',
  ]);
  await capture(page, 'chg-results');
});

test('a job event keeps the view and the page', async ({ page }) => {
  const chg = changeJob();
  await openChange(page, chg);
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect(footer(page)).toHaveText('11–14 of 14 changes');
  const readsBefore = chg.requests.length;
  chg.revision += 1;
  await liveStreams(page).waitForOpen('/api/events');
  await liveStreams(page).send(
    '/api/events',
    'job-changed',
    jobEventSchema.parse({
      type: 'job-changed',
      jobId: chg.summary().jobId,
      displayId: chg.displayId,
      revision: chg.revision,
      requestedBy: admin.id,
    }),
  );
  await expect
    .poll(() => chg.requests.length)
    .toBeGreaterThanOrEqual(readsBefore + 1);
  await expect
    .poll(() => chg.requests.at(-1))
    .toBe('user-import-rows?view=all&page=1');
  expect(chg.requests.slice(readsBefore)).toEqual([
    'job',
    'user-import-rows?view=all&page=1',
  ]);
  await expect(footer(page)).toHaveText('11–14 of 14 changes');
  await expect(rowsOf(page)).toHaveCount(4);
  await expect(rowsOf(page).first()).toContainText('Person 5');
});

test('Back and Forward return between the list and both job pages', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  await signIn(page, [imp, chg]);
  await page.goto('/jobs');
  await expect(page.locator('.jobs-table tbody tr')).toHaveCount(2);
  await page
    .getByRole('row', { name: /CHG-001/ })
    .getByRole('link', { name: /CHG-001/ })
    .click();
  await expect(page).toHaveURL(/\/jobs\/CHG-001$/);
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(footer(page)).toHaveText('1–10 of 14 changes');
  const chgFirst = chg.requests.length;
  expect(chgFirst).toBeGreaterThan(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/jobs$/);
  await expect(page.locator('.jobs-table tbody tr')).toHaveCount(2);
  await page.goForward();
  await expect(page).toHaveURL(/\/jobs\/CHG-001$/);
  await expect.poll(() => chg.requests.length).toBeGreaterThan(chgFirst);
  await expect(footer(page)).toHaveText('1–10 of 14 changes');

  await page.goBack();
  await expect(page.locator('.jobs-table tbody tr')).toHaveCount(2);
  await page
    .getByRole('row', { name: /IMP-001/ })
    .getByRole('link', { name: /IMP-001/ })
    .click();
  await expect(page).toHaveURL(/\/jobs\/IMP-001$/);
  await expect(page.getByText('Sync changes · users.csv')).toBeVisible();
  await expect.poll(() => imp.requests.length).toBeGreaterThan(0);
  const impFirst = imp.requests.length;
  await page.goBack();
  await expect(page).toHaveURL(/\/jobs$/);
  await page.goForward();
  await expect(page).toHaveURL(/\/jobs\/IMP-001$/);
  await expect.poll(() => imp.requests.length).toBeGreaterThan(impFirst);
  await expect(page.getByText('Sync changes · users.csv')).toBeVisible();
});

test('a held rows answer does not paint over a new view', async ({ page }) => {
  const chg = changeJob();
  await openChange(page, chg);
  chg.heldRows = true;
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect.poll(() => chg.heldAnswers.length).toBe(1);
  expect(chg.heldAnswers[0].query).toBe('?view=all&page=1');
  // While page 1 is held, switch to the Failed view.
  await page.getByRole('tab', { name: /^Failed/ }).click();
  await expect(footer(page)).toHaveText('0 of 3 changes');
  expect(chg.heldAnswers.length).toBe(1);
  // Release the old All view answer first; it queues the Failed view read.
  chg.heldAnswers[0].release();
  await expect.poll(() => chg.heldAnswers.length).toBe(2);
  expect(chg.heldAnswers[1].query).toBe('?view=failed&page=0');
  // Nothing from the held All page paints over the Failed view.
  await twoFrames(page);
  await expect(footer(page)).toHaveText('0 of 3 changes');
  await expect(rowsOf(page).locator('.user-text')).toHaveCount(0);
  chg.heldRows = false;
  chg.heldAnswers[1].release();
  await expect(footer(page)).toHaveText('1–3 of 3 changes');
  await expect(rowsOf(page).first()).toContainText('Person 2');
  await expect(page.getByRole('tab')).toHaveText(['All 14', 'Failed 3']);
  expect(chg.requests.slice(4)).toEqual([
    'job',
    'user-import-rows?view=all&page=1',
    'job',
    'user-import-rows?view=failed&page=0',
  ]);
});

test('a held rows answer does not paint over another person', async ({
  page,
}) => {
  const chg = changeJob();
  const state = await openChange(page, chg);
  chg.namePrefix = 'Old ';
  chg.heldRows = true;
  await page.getByRole('button', { name: 'Next results page' }).click();
  await expect.poll(() => chg.heldAnswers.length).toBe(1);
  // Only the old person's answer is held; the next person's reads answer normally.
  chg.heldRows = false;
  await expect.poll(() => chg.heldAnswers.length).toBe(1);
  // Another person signs in.
  state.profile = 'scoped';
  chg.namePrefix = 'New ';
  await page
    .getByRole('button', { name: 'District Admin', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(
    page.getByRole('heading', { name: 'Sign in', exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/jobs\/CHG-001$/);
  await expect(
    page.getByRole('heading', { name: 'Job details', exact: true }),
  ).toBeVisible();
  // The new person's read waits behind the old held answer.
  const oldResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/user-import-rows?view=all&page=1') &&
      response.status() === 200,
  );
  chg.heldAnswers[0].release();
  await oldResponse;
  await expect(
    page.getByRole('heading', { name: 'Import changes', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('New Person 1', { exact: true })).toBeVisible();
  await twoFrames(page);
  await expect(page.getByText('New Person 1', { exact: true })).toBeVisible();
  await expect(page.locator('app-job-detail')).not.toContainText('Old Person');
  await expect(footer(page)).toHaveText('1–10 of 14 changes');
  await expect(page.getByRole('tab')).toHaveText(['All 14', 'Failed 3']);
});

test('cancels a running validation and a waiting user change through their questions', async ({
  page,
}) => {
  const imp = validationJob();
  imp.status = 'running';
  imp.canCancel = true;
  imp.planState = null;
  await openValidation(page, imp);
  await page
    .getByRole('button', { name: 'Cancel pending work', exact: true })
    .click();
  const impQuestion = page.getByRole('alertdialog');
  await expect(impQuestion.locator('p')).toHaveText([
    'The validation stops at its next batch.',
    'No plan is written. No user changes.',
  ]);
  await expect(impQuestion).not.toContainText(/device/i);
  await capture(page, 'imp-cancel-running');
  await impQuestion.getByRole('button', { name: 'Stop validation' }).click();
  await expect
    .poll(() => imp.requests.filter((request) => request === 'cancel').length)
    .toBe(1);
  await expect(
    page.getByRole('button', { name: 'Cancellation requested', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText('Cancellation requested · The job stops within 30 seconds'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'The validation writes no report and no plan. No user changes.',
    ),
  ).toBeVisible();
  expect(
    imp.requests.filter((request) => request.startsWith('user-import-rows')),
  ).toEqual([]);
  expect(imp.requests.at(0)).toBe('job');
  expect(imp.requests.at(1)).toBe('job');
  expect(imp.requests.at(-2)).toBe('cancel');
  expect(imp.requests.at(-1)).toBe('job');

  const chg = changeJob();
  chg.status = 'queued';
  chg.startedAt = null;
  chg.canCancel = true;
  chg.allPending = true;
  await signIn(page, [chg]);
  await page.goto('/jobs/CHG-001');
  await expect(
    page.getByRole('heading', { name: 'Import changes', exact: true }),
  ).toBeVisible();
  await expect.poll(() => chg.requests.length).toBe(4);
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await page
    .getByRole('button', { name: 'Cancel pending work', exact: true })
    .click();
  const chgQuestion = page.getByRole('alertdialog');
  await expect(chgQuestion.locator('p')).toHaveText([
    'No operation has started. All 8 operations end Cancelled.',
    'No request reaches Google. No user changes.',
  ]);
  await expect(chgQuestion).not.toContainText(/device/i);
  await expect(chgQuestion).toContainText('Cancel pending work on CHG-001?');
  await capture(page, 'chg-cancel-waiting');
  await chgQuestion
    .getByRole('button', { name: 'Cancel pending work' })
    .click();
  await expect
    .poll(() => chg.requests.filter((request) => request === 'cancel').length)
    .toBe(1);
  await expect(
    page.getByRole('button', { name: 'Cancellation requested', exact: true }),
  ).toBeDisabled();
  await expect(page.locator('.banner').first()).toContainText(
    'Cancellation requested',
  );
});

test('both pages are operable by keyboard alone', async ({ page }) => {
  const imp = validationJob();
  const chg = changeJob();
  await signIn(page, [imp, chg]);
  await page.goto('/jobs/IMP-001');
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect.poll(() => imp.requests.length).toBe(2);
  await tabUntil(page, (control) => control.text.includes('Changes CHG-001'));
  await expectFocusIndicator(page);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/jobs\/CHG-001$/);
  await expect(
    page.getByRole('heading', { name: 'Import changes', exact: true }),
  ).toBeVisible();
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await tabUntil(
    page,
    (control) => control.role === 'tab' && control.text.startsWith('All'),
  );
  await expectFocusIndicator(page);
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(() =>
      page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.innerText?.trim(),
      ),
    )
    .toMatch(/^Failed/);
  await expectFocusIndicator(page);
  await page.keyboard.press('Enter');
  await expect(footer(page)).toHaveText('1–3 of 3 changes');
  await tabUntil(
    page,
    (control) =>
      control.aria.startsWith('Open details for Person 2') ||
      control.text.startsWith('Open details for Person 2'),
  );
  await expectFocusIndicator(page);
  // Return to the Failed tab, then move to All by arrow key, and page forward.
  for (let index = 0; index < 6; index++) {
    const atTab = await page.evaluate(
      () =>
        (document.activeElement as HTMLElement | null)?.getAttribute('role') ===
        'tab',
    );
    if (atTab) break;
    await page.keyboard.press('Shift+Tab');
  }
  expect(
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.innerText?.trim(),
    ),
  ).toMatch(/^Failed/);
  await page.keyboard.press('ArrowLeft');
  await expect
    .poll(() =>
      page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.innerText?.trim(),
      ),
    )
    .toMatch(/^All/);
  await page.keyboard.press('Enter');
  await expect(footer(page)).toHaveText('1–10 of 14 changes');
  await tabUntil(page, (control) => control.aria === 'Next results page');
  await expectFocusIndicator(page);
  await page.keyboard.press('Enter');
  await expect(footer(page)).toHaveText('11–14 of 14 changes');
  await expect(rowsOf(page).first()).toContainText('Person 5');
});

test('counts each request and calls no closed route', async ({ page }) => {
  const imp = validationJob();
  const chg = changeJob();
  const state = await signIn(page, [imp, chg]);
  await page.goto('/jobs');
  await expect(page.locator('.jobs-table tbody tr')).toHaveCount(2);
  await page
    .getByRole('row', { name: /IMP-001/ })
    .getByRole('link', { name: /IMP-001/ })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Validate user import', exact: true }),
  ).toBeVisible();
  await expect.poll(() => imp.requests.length).toBe(1);
  expect(imp.requests).toEqual(['job']);
  await page
    .getByRole('link', { name: 'Changes CHG-001', exact: true })
    .click();
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expect(footer(page)).toHaveText('1–10 of 14 changes');
  await expect
    .poll(() => chg.requests.at(-1))
    .toBe('user-import-rows?view=all&page=0');
  expect(chg.requests.slice(0, 2)).toEqual([
    'job',
    'user-import-rows?view=all&page=0',
  ]);
  await page.getByRole('tab', { name: /^Failed/ }).click();
  await expect(footer(page)).toHaveText('1–3 of 3 changes');
  await expect(
    page.getByRole('button', { name: 'Next results page' }),
  ).toBeDisabled();
  expect(state.forbidden).toEqual([]);
  expect(
    state.requests.some((line) => line.startsWith('GET /api/users/imports')),
  ).toBe(false);
  expect(
    state.requests.some(
      (line) => line.includes('/operations') || line.includes('/device'),
    ),
  ).toBe(false);
  const paths = [...new Set(state.requests.map((line) => line.split(' ')[1]))];
  for (const path of paths)
    expect(path).toMatch(
      /^\/api\/(application|customer|auth\/session|jobs(?:\/activity|\/[A-Z]+-\d+(?:\/user-import-rows|\/cancel)?)?)(\?.*)?$/,
    );
});

test('spacing and contrast hold on the list row, filter, and both pages in light and dark at three sizes', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  await signIn(page, [imp, chg]);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    for (const [width, height] of [
      [1440, 900],
      [320, 800],
      [1440, 500],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto('/jobs');
      await expect(page.locator('.jobs-table tbody tr')).toHaveCount(2);
      await expectEffectiveTheme(page, colorScheme);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(shots, `list-${colorScheme}-${width}x${height}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      await expectSurfaceLayout(page, page.locator('.jobs'));
      await expectTextContrast(page, [
        page.locator('.jobs-table tbody td').first(),
        page.locator('.jobs-table tbody td').nth(1),
        page.locator('.jobs-table tbody tr').first().locator('.status-chip'),
      ]);
      const edge = await page
        .locator('.add-filter')
        .evaluate((element) => getComputedStyle(element).borderTopColor);
      const surface = await page.locator('.filter-row').evaluate((element) => {
        for (
          let node: Element | null = element;
          node;
          node = node.parentElement
        ) {
          const color = getComputedStyle(node).backgroundColor;
          if (
            color &&
            color !== 'transparent' &&
            !color.startsWith('rgba(0, 0, 0, 0)')
          )
            return color;
        }
        return 'rgb(255, 255, 255)';
      });
      expect(contrast(edge, surface)).toBeGreaterThanOrEqual(3);
      await page.getByRole('button', { name: 'Add a filter' }).click();
      await page.getByRole('option', { name: 'Action', exact: true }).click();
      await expect(page.locator('.editor')).toBeVisible();
      await page.screenshot({
        path: join(shots, `filter-${colorScheme}-${width}x${height}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      // The base Jobs filter panel keeps a 320 px min-width at a narrow window; the
      // card scope forbids job-filter.css. Measure its labels and contrast at 320 px
      // and record the base page overflow in the hand-off.
      await expectSurfaceLayout(page, page.locator('.editor'), {
        checkOverflow: width !== 320,
      });
      await expectTextContrast(page, [
        page.locator('.editor h2'),
        page.locator('.editor label').first(),
        page.locator('.editor label').last(),
      ]);
      await page.keyboard.press('Escape');

      await page.goto('/jobs/IMP-001');
      await expect(
        page.getByRole('heading', {
          name: 'Validate user import',
          exact: true,
        }),
      ).toBeVisible();
      await expect.poll(() => imp.requests.length).toBeGreaterThanOrEqual(2);
      await expectEffectiveTheme(page, colorScheme);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(shots, `imp-${colorScheme}-${width}x${height}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      await expectSurfaceLayout(page, page.locator('app-job-detail'));
      await expectTextContrast(page, [
        page.locator('.page-header h1'),
        page.locator('.identity-meta'),
        page.locator('.activity p'),
      ]);

      await page.goto('/jobs/CHG-001');
      await expect(table(page)).toHaveAttribute('aria-busy', 'false');
      await expectEffectiveTheme(page, colorScheme);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(shots, `chg-${colorScheme}-${width}x${height}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      await expectSurfaceLayout(page, page.locator('app-job-detail'));
      await expectTextContrast(page, [
        page.locator('.page-header h1'),
        page.locator('.status-chip').first(),
        page.locator('.outcome-note').first(),
        page.locator('.user-text').first(),
        page.locator('.val-current').first(),
        page.locator('.val-new > span:last-child').first(),
        page.locator('.tab-count').first(),
        page.locator('.footer-count'),
      ]);
      const region = table(page);
      expect(
        await region.evaluate((el) => getComputedStyle(el).overflowX),
      ).toMatch(/auto|scroll/);
      const icons = await rowsOf(page)
        .first()
        .locator('.user-cell, .val-new')
        .all();
      for (const cell of icons.slice(0, 4))
        expect(await iconGap(cell)).toBeGreaterThanOrEqual(4);
    }
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/jobs/CHG-001');
  await expect(table(page)).toHaveAttribute('aria-busy', 'false');
  await expectEffectiveTheme(page, 'light');
  await expectSidewaysTable(
    page,
    'User import results table',
    rowsOf(page).first().locator('td').last(),
    async () => undefined,
    page.getByRole('tab', { name: /^All/ }),
  );
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.getByRole('tab', { name: /^Failed/ }).focus();
    await expectEffectiveTheme(page, colorScheme);
    await expectFocusIndicator(page);
  }
});

test('long source names and long attribute categories stay inside their containers', async ({
  page,
}) => {
  const imp = validationJob();
  const chg = changeJob();
  chg.userOverride = [
    {
      row: 2,
      userId: 'synthetic-user-1',
      userName: 'Person 1',
      primaryEmail: 'person1@example.org',
      outcome: 'succeeded',
      failureText: null,
      changes: [
        attribute(
          'attr:SchoolTransportationAssignments.locker',
          'Locker',
          'A1',
          'B2',
        ),
        attribute(
          'attr:DistrictTransportationAssignments.locker',
          'Locker',
          'C3',
          'D4',
        ),
      ],
    },
  ];
  await signIn(page, [imp, chg]);
  const longName = `${'f'.repeat(251)}.csv`;
  const shortName =
    'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff.csv';
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    for (const [width, height] of [
      [1440, 900],
      [320, 800],
      [1440, 500],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto('/jobs/CHG-001');
      await expect(table(page)).toHaveAttribute('aria-busy', 'false');
      await expectEffectiveTheme(page, colorScheme);
      await page.evaluate(() => document.fonts.ready);
      await expectSurfaceLayout(page, page.locator('app-job-detail'));
      const categoryBoxes = await page
        .locator('.user-import-table .change-chip .change-key')
        .evaluateAll((keys) =>
          keys.map((key) => {
            const box = key.getBoundingClientRect();
            const cell = key.closest('td')!.getBoundingClientRect();
            return {
              text: key.textContent?.trim() ?? '',
              inside: box.left >= cell.left - 1 && box.right <= cell.right + 1,
            };
          }),
        );
      expect(categoryBoxes).toHaveLength(2);
      for (const entry of categoryBoxes)
        expect(entry.inside, entry.text).toBe(true);
      await page.screenshot({
        path: join(
          shots,
          `long-category-${colorScheme}-${width}x${height}.png`,
        ),
        fullPage: true,
        animations: 'disabled',
      });

      for (const [label, name] of [
        ['255', longName],
        ['64', shortName],
      ] as const) {
        imp.sourceName = name;
        await page.goto('/jobs/IMP-001');
        await expect(
          page.getByRole('heading', {
            name: 'Validate user import',
            exact: true,
          }),
        ).toBeVisible();
        await expectEffectiveTheme(page, colorScheme);
        await page.evaluate(() => document.fonts.ready);
        await expectSurfaceLayout(page, page.locator('app-job-detail'));
        const inside = await page
          .locator('.user-import-source')
          .evaluate((source) => {
            const box = source.getBoundingClientRect();
            const card = source
              .closest('.identity.card')!
              .getBoundingClientRect();
            return {
              right: card.right - box.right,
              scroll: source.scrollWidth - source.clientWidth,
            };
          });
        expect(inside.right, `${label} name card edge`).toBeGreaterThanOrEqual(
          0,
        );
        expect(inside.scroll, `${label} name overflow`).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: join(
            shots,
            `long-name-${label}-${colorScheme}-${width}x${height}.png`,
          ),
          fullPage: true,
          animations: 'disabled',
        });
      }
    }
  }
});

async function expectEffectiveTheme(
  page: Page,
  scheme: 'light' | 'dark',
): Promise<void> {
  const palette =
    scheme === 'dark'
      ? { token: '#1e1e1e', app: 'rgb(18, 18, 18)', card: 'rgb(30, 30, 30)' }
      : {
          token: '#ffffff',
          app: 'rgb(248, 250, 252)',
          card: 'rgb(255, 255, 255)',
        };
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.dataset['theme'] ?? ''),
    )
    .toBe('system');
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--cc-surface-card')
          .trim(),
      ),
    )
    .toBe(palette.token);
  await expect
    .poll(() =>
      page.evaluate(
        () => getComputedStyle(document.documentElement).backgroundColor,
      ),
    )
    .toBe(palette.app);
  const card = page.locator('.card').first();
  if (await card.count())
    await expect
      .poll(() => card.evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe(palette.card);
}

async function capture(page: Page, name: string) {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await expectEffectiveTheme(page, 'light');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(shots, `${name}-light.png`),
    fullPage: true,
    animations: 'disabled',
  });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expectEffectiveTheme(page, 'dark');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(shots, `${name}-dark.png`),
    fullPage: true,
    animations: 'disabled',
  });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await expectEffectiveTheme(page, 'light');
}

async function expectSurfaceLayout(
  page: Page,
  root: Locator,
  options: { checkOverflow?: boolean } = {},
) {
  const report = await root.evaluate((rootElement) => {
    const visible = (node: Element) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return (
        box.width > 0 &&
        box.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none'
      );
    };
    const clippedBox = (node: Element) => {
      const box = node.getBoundingClientRect();
      let left = box.left;
      let top = box.top;
      let right = box.right;
      let bottom = box.bottom;
      for (
        let parent = node.parentElement;
        parent;
        parent = parent.parentElement
      ) {
        const style = getComputedStyle(parent);
        if (style.overflowX === 'visible' && style.overflowY === 'visible')
          continue;
        const clip = parent.getBoundingClientRect();
        left = Math.max(left, clip.left);
        top = Math.max(top, clip.top);
        right = Math.min(right, clip.right);
        bottom = Math.min(bottom, clip.bottom);
        if (right <= left || bottom <= top) return null;
      }
      return { left, top, right, bottom };
    };
    const textHolders = [...rootElement.querySelectorAll('*')]
      .filter(
        (node) =>
          visible(node) &&
          [...node.childNodes].some(
            (child) =>
              child.nodeType === Node.TEXT_NODE && child.nodeValue?.trim(),
          ),
      )
      .map((node) => ({ node, box: clippedBox(node) }))
      .filter((entry) => entry.box !== null)
      .map((entry) => ({ node: entry.node, box: entry.box! }));
    const overlaps: string[] = [];
    for (let index = 0; index < textHolders.length; index++) {
      const one = textHolders[index]!;
      const a = one.box;
      for (let next = index + 1; next < textHolders.length; next++) {
        const two = textHolders[next]!;
        if (one.node.contains(two.node) || two.node.contains(one.node))
          continue;
        const b = two.box;
        if (
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5
        )
          overlaps.push(
            `${one.node.textContent?.trim().slice(0, 30)} × ${two.node.textContent?.trim().slice(0, 30)}`,
          );
      }
    }
    const clipped = [
      ...rootElement.querySelectorAll(
        'h1, h2, h3, p, span, small, strong, dt, dd, th, td, label, button, a, legend, li',
      ),
    ]
      .filter(visible)
      .map((node) => ({
        node,
        text: (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
      }))
      .filter(({ text }) => text.length > 0)
      .filter(({ node }) => {
        const style = getComputedStyle(node);
        if (
          style.overflowX === 'auto' ||
          style.overflowX === 'scroll' ||
          style.display === 'inline'
        )
          return false;
        if (node.classList.contains('visually-hidden')) return false;
        return node.scrollWidth > node.clientWidth + 1;
      })
      .map(({ text }) => text.slice(0, 60));
    const scrollRegions = [...rootElement.querySelectorAll('.table-scroll')];
    const unreachable = [
      ...rootElement.querySelectorAll(
        'button, a[href], input, [role="tab"], [role="button"]',
      ),
    ]
      .filter(visible)
      .filter((node) => {
        if (scrollRegions.some((region) => region.contains(node))) return false;
        const box = node.getBoundingClientRect();
        return box.left < -1 || box.right > window.innerWidth + 1;
      })
      .map((node) =>
        (node.textContent ?? node.getAttribute('aria-label') ?? '').trim(),
      );
    return {
      overlaps,
      clipped,
      unreachable,
      overflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });
  expect(report.overlaps, 'text overlaps').toEqual([]);
  expect(report.clipped, 'clipped labels').toEqual([]);
  expect(report.unreachable, 'unreachable controls').toEqual([]);
  if (options.checkOverflow !== false)
    expect(report.overflow, 'page overflow').toBe(0);
}

async function expectTextContrast(page: Page, targets: Locator[]) {
  for (const target of targets) {
    const count = await target.count();
    if (!count) continue;
    await expect(target.first()).toBeVisible();
    expect(await textContrast(target.first())).toBeGreaterThanOrEqual(4.5);
  }
}
