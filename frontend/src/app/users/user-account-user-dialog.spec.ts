import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, vi } from 'vitest';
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
  type DeviceOrgUnitTree,
  type JobAccountOutcome,
  type JobStatus,
  type UserAccountPreview,
  type UserAccountTarget,
  type UserAccountValue,
  type UserDetail,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { AccountJobRun } from './user-account-flow';
import { UserAccountUserDialog } from './user-account-user-dialog';
import {
  ACCOUNT_CONFIRMATION_PREFIX,
  UserAccountConfirmationStore,
} from './user-account-confirmation.store';
import { USER_ACCOUNT_ORG_UNIT_TREE_REFRESH } from './user-account-org-unit-tree.store';
import type { AccountBulkAction } from './user-account-messages';

const person = {
  id: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayName: 'Lee Tran',
};
const USER_ID = '110000000000000000001';
const NAME = 'Amara Okafor';
const EMAIL = 'amara.okafor@example.org';
const digest = 'a'.repeat(64);
const minutes = (count: number) =>
  new Date(Date.now() + count * 60_000).toISOString();

const user = (extra: Partial<UserDetail> = {}): UserDetail => ({
  userId: USER_ID,
  primaryEmail: EMAIL,
  orgUnitPath: '/Students/High School',
  givenName: 'Amara',
  familyName: 'Okafor',
  fullName: NAME,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: minutes(-120),
  creationTime: minutes(-100000),
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: minutes(-3),
  stale: false,
  removedAt: null,
  recordVersion: 1,
  ...extra,
});

const jobActions: Record<
  AccountBulkAction,
  [string, UserAccountValue, UserAccountValue]
> = {
  suspend: ['suspend-users', false, true],
  reactivate: ['reactivate-users', true, false],
  'move-org-unit': [
    'move-users',
    '/Students/High School',
    '/Students/Middle School',
  ],
  'sign-out': ['sign-out-users', null, null],
  'require-password-change': ['require-password-change', null, null],
};

const orgUnits: DeviceOrgUnitTree['orgUnits'] = [
  {
    orgUnitId: 'ou-staff',
    name: 'Staff',
    orgUnitPath: '/Staff',
    parentOrgUnitId: null,
    writable: false,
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
    orgUnitPath: '/Students/High School',
    parentOrgUnitId: 'ou-students',
    writable: true,
  },
  {
    orgUnitId: 'ou-students-middle',
    name: 'Middle School',
    orgUnitPath: '/Students/Middle School',
    parentOrgUnitId: 'ou-students',
    writable: true,
  },
];

const tree = (over: Partial<DeviceOrgUnitTree> = {}): DeviceOrgUnitTree => ({
  state: 'granted',
  scope: 'https://www.googleapis.com/auth/admin.directory.orgunit.readonly',
  failure: null,
  orgUnits,
  observedAt: minutes(-1),
  stale: false,
  refreshJobId: null,
  ...over,
});

type Route = 'org-units' | 'prepare' | 'targets' | 'confirm' | 'job' | 'rows';

/** The account routes of the API. The merged contract parses each request and each answer. */
class Api {
  action: AccountBulkAction = 'suspend';
  destination: string | null = null;
  reason: UserAccountTarget['reason'] = null;
  outcomes: JobAccountOutcome[] = ['succeeded'];
  status: JobStatus = 'completed';
  /** A controlled job of another action, to prove the dialog never credits it. */
  jobAction: string | null = null;
  /** A controlled row value that differs from the requested change. */
  rowNewValue: UserAccountValue | undefined = undefined;
  previews = 0;
  confirmations = 0;
  readonly displayId = 'UAC-002';
  currentDisplayId = 'UAC-002';
  readonly jobId = '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1';
  readonly once: Partial<
    Record<Route, (() => Response | Promise<Response>)[]>
  > = {};
  readonly held: Partial<Record<Route, Promise<void>>> = {};
  /** The route call number from which the held answer waits (1 is the first). */
  readonly heldFrom: Partial<Record<Route, number>> = {};
  readonly calls: { route: Route; path: string; body: unknown }[] = [];
  readonly faults: unknown[] = [];

  readonly request = async (path: string, body?: unknown) => {
    const url = new URL(path, 'https://campus.example.org');
    const parts = url.pathname.split('/').slice(2);
    const route: Route =
      parts[0] === 'jobs'
        ? parts[2] === 'account-rows'
          ? 'rows'
          : 'job'
        : parts[1] === 'account-org-units'
          ? 'org-units'
          : parts.length === 2
            ? 'prepare'
            : (parts[3] as 'targets' | 'confirm');
    this.calls.push({ route, path, body });
    const routeCalls = this.of(route).length;
    if (routeCalls >= (this.heldFrom[route] ?? 1)) await this.held[route];
    const next = this.once[route]?.shift();
    if (next) return next();
    try {
      return Response.json(this.answer(route, url.searchParams, body));
    } catch (fault) {
      this.faults.push(fault);
      throw fault;
    }
  };

  of(route: Route) {
    return this.calls.filter((call) => call.route === route);
  }

  currentPreview(): UserAccountPreview {
    const proposed = this.reason === null ? 1 : 0;
    return userAccountPreviewSchema.parse({
      previewId: `2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9${String(this.previews).padStart(2, '0')}`,
      source: 'one-user',
      action: this.action,
      destination: this.action === 'move-org-unit' ? this.destination : null,
      preparedAt: minutes(0),
      expiresAt: minutes(15),
      digest,
      selected: 1,
      proposed,
      excluded: proposed ? 0 : 1,
      outside: 0,
      googleAdministrators: 0,
    });
  }

  private target(action: AccountBulkAction): UserAccountTarget {
    const [, currentValue, newValue] = jobActions[action];
    return {
      userId: USER_ID,
      userName: NAME,
      primaryEmail: EMAIL,
      orgUnitPath:
        typeof currentValue === 'string'
          ? currentValue
          : '/Students/High School',
      googleRole: null,
      currentValue,
      newValue:
        action === 'move-org-unit' ? (this.destination ?? newValue) : newValue,
      reason: this.reason,
    };
  }

  private answer(route: Route, query: URLSearchParams, body: unknown): unknown {
    if (route === 'org-units') return deviceOrgUnitTreeSchema.parse(tree());
    if (route === 'prepare') {
      const request = userAccountPreviewRequestSchema.parse(body);
      this.action = request.action as AccountBulkAction;
      this.destination = request.destination;
      this.previews += 1;
      return this.currentPreview();
    }
    if (route === 'confirm') {
      userAccountPreviewConfirmRequestSchema.parse(body);
      const displayId = `UAC-${String(2 + this.confirmations).padStart(3, '0')}`;
      this.confirmations += 1;
      this.currentDisplayId = displayId;
      return userAccountJobReceiptSchema.parse({
        jobId: this.jobId,
        displayId,
      });
    }
    if (route === 'job') return this.job();
    const start = Number(query.get('cursor'));
    const limit = Number(query.get('limit'));
    if (route === 'targets') {
      return userAccountTargetsPageSchema.parse({
        targets: [this.target(this.action)].slice(start, start + limit),
        nextCursor: null,
      });
    }
    const [action, currentValue, newValue] = jobActions[this.action];
    const rows = this.outcomes.map((outcome, index) => ({
      operation: index + 1,
      userId: USER_ID,
      userName: NAME,
      primaryEmail: EMAIL,
      currentValue,
      newValue:
        this.rowNewValue !== undefined
          ? this.rowNewValue
          : action === 'move-users'
            ? (this.destination ?? newValue)
            : newValue,
      outcome,
      failureText:
        outcome === 'succeeded'
          ? null
          : outcome === 'unknown'
            ? userAccountFailureText('network-failure')
            : outcome === 'failed'
              ? userAccountFailureText('request-failed')
              : userAccountFailureText('interrupted'),
    }));
    return jobAccountRowsPageSchema.parse({
      rows: rows.slice(start, start + limit),
      totals: {
        all: this.outcomes.length,
        succeeded: this.count('succeeded'),
        failed: this.count('failed'),
        unknown: this.count('unknown'),
        skipped: this.count('skipped'),
        cancelled: this.count('cancelled'),
        pending: this.count('pending'),
      },
      nextCursor: null,
    });
  }

  private count(...wanted: JobAccountOutcome[]): number {
    return this.outcomes.filter((outcome) => wanted.includes(outcome)).length;
  }

  private job() {
    const createdAt = minutes(-2);
    const finishedAt = minutes(-1);
    return jobDetailSchema.parse({
      jobId: this.jobId,
      displayId: this.currentDisplayId,
      revision: 2,
      action: this.jobAction ?? jobActions[this.action][0],
      status: this.status,
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: this.outcomes.length },
      requestedBy: person,
      confirmedBy: person,
      createdAt,
      startedAt: createdAt,
      finishedAt,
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
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: null,
      canCancel: false,
      correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      latestActivity: {
        at: finishedAt,
        failed: { count: this.count('failed'), operations: [] },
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
}

const refusal =
  (status: number, reason: string, extra: object = {}) =>
  () =>
    Response.json({ reason, ...extra }, { status });

/** The host page keeps the dialog until the dialog closes. */
@Component({
  imports: [UserAccountUserDialog],
  template: `@if (shown()) {
    <app-user-account-user-dialog
      [userId]="userId()"
      [user]="user()"
      [action]="action()"
      (accepted)="accepted($event)"
      (result)="result($event)"
      (closed)="closed()"
    />
  }`,
})
class Page {
  readonly shown = signal(true);
  readonly userId = signal(USER_ID);
  readonly user = signal(user());
  readonly action = signal<AccountBulkAction>('suspend');
  readonly accepted = vi.fn();
  readonly result = vi.fn();
  readonly closed = vi.fn(() => this.shown.set(false));
}

let activeApi: Api | undefined;
beforeEach(() => sessionStorage.clear());
afterEach(() => expect(activeApi?.faults ?? []).toEqual([]));

function setup(api = new Api()) {
  activeApi = api;
  const session = signal<{ identity: typeof person } | null>({
    identity: person,
  });
  const interruptedPrincipalId = signal<string | null>(null);
  const usersRefreshes = {
    follow: vi.fn<(jobId: string, onSettled: () => void) => void>(),
    stop: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: { session, interruptedPrincipalId, request: api.request },
      },
      {
        provide: USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
        useValue: usersRefreshes,
      },
    ],
  });
  const open = (
    action: AccountBulkAction,
    options: { userId?: string; user?: UserDetail } = {},
  ) => {
    const fixture = TestBed.createComponent(Page);
    const page = fixture.componentInstance;
    page.action.set(action);
    if (options.userId) page.userId.set(options.userId);
    if (options.user) page.user.set(options.user);
    fixture.detectChanges();
    return new View(fixture.nativeElement, fixture, page);
  };
  return { api, open, session, interruptedPrincipalId, usersRefreshes };
}

class View {
  constructor(
    readonly root: HTMLElement,
    private readonly fixture: { detectChanges(): void },
    readonly page: Page,
  ) {}

  private clean(element: Element | null | undefined): string {
    if (!element) return '';
    const parts: string[] = [];
    const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walk.nextNode())
      if (
        !walk.currentNode.parentElement?.closest('.material-symbols-outlined')
      )
        parts.push(walk.currentNode.textContent ?? '');
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  text(selector: string): string {
    return this.clean(this.root.querySelector(selector));
  }

  texts(selector: string): string[] {
    return [...this.root.querySelectorAll(selector)].map((element) =>
      this.clean(element),
    );
  }

  control(name: string): HTMLButtonElement | undefined {
    return [...this.root.querySelectorAll<HTMLButtonElement>('button, a')].find(
      (element) =>
        (element.getAttribute('aria-label') ?? this.clean(element)) === name,
    );
  }

  click(name: string): void {
    const control = this.control(name);
    if (!control) throw new Error(`No control ${name}`);
    control.click();
    this.fixture.detectChanges();
  }

  async until(check: () => void): Promise<void> {
    await vi.waitFor(() => {
      this.fixture.detectChanges();
      check();
    });
  }

  async tree(): Promise<void> {
    await this.until(() =>
      expect(this.root.querySelectorAll('[role="treeitem"]')).toHaveLength(4),
    );
  }

  chooseUnit(id: string): void {
    const item = this.root.querySelector<HTMLElement>(
      `[role="treeitem"][data-ou-id="${id}"]`,
    );
    if (!item) throw new Error(`No tree unit ${id}`);
    item.click();
    this.fixture.detectChanges();
  }

  async result(): Promise<void> {
    await this.until(() =>
      expect(this.root.querySelector('.result-step')).not.toBeNull(),
    );
  }

  async progress(): Promise<void> {
    await this.until(() =>
      expect(this.root.querySelector('mat-progress-bar')).not.toBeNull(),
    );
  }

  async gone(): Promise<void> {
    await this.until(() =>
      expect(this.root.querySelector('[role="dialog"]')).toBeNull(),
    );
  }
}

const UNCLEAR =
  'Campus Commander did not confirm the job. The job may have started. Retry the confirmation to keep the same preview.';

/** Send the confirm and lose its answer. */
async function confirmUnclear(api: Api, view: View) {
  api.once.confirm = [refusal(503, 'orchestration-unavailable')];
  view.click('Suspend user');
  await view.until(() => expect(view.text('.action-note')).toBe(UNCLEAR));
}

describe('the single-user dialog', () => {
  it('shows the user in the subtitle, the approved title, body, and destructive button', async () => {
    const { open } = setup();
    const view = open('suspend');
    expect(view.text('h2')).toBe('Suspend user');
    expect(view.text('#account-sub')).toBe(`${NAME} · ${EMAIL}`);
    expect(view.texts('.confirm-text p')).toEqual([
      'This user cannot sign in to Google, and new email does not reach the user. Google does not delete the data.',
      'Reactivate restores access.',
    ]);
    expect(
      view.control('Suspend user')?.classList.contains('destructive'),
    ).toBe(true);
    expect(view.control('Cancel')).toBeDefined();
  });

  it('uses the primary button for the four other actions', async () => {
    const { open } = setup();
    for (const action of [
      'reactivate',
      'move-org-unit',
      'sign-out',
      'require-password-change',
    ] as const) {
      const view = open(action);
      const title =
        action === 'move-org-unit'
          ? 'Move to OU'
          : action === 'sign-out'
            ? 'Sign out user'
            : action === 'reactivate'
              ? 'Reactivate user'
              : 'Require password change';
      expect(view.text('h2')).toBe(title);
      const submit = view.control(
        action === 'move-org-unit' ? 'Move user' : title,
      )!;
      expect(submit.classList.contains('destructive')).toBe(false);
    }
  });

  it.each([
    ['suspend', 'Suspend user'],
    ['move-org-unit', 'Move to OU'],
    ['sign-out', 'Sign out user'],
    ['require-password-change', 'Require password change'],
  ] as const)(
    'shows the administrator warning for %s on both roles',
    async (action, title) => {
      for (const flags of [
        { isAdmin: true, isDelegatedAdmin: false },
        { isAdmin: false, isDelegatedAdmin: true },
      ]) {
        TestBed.resetTestingModule();
        const { open } = setup();
        const view = open(action, { user: user(flags) });
        if (action === 'move-org-unit') await view.tree();
        expect(view.text('.meta-line.warn')).toContain(
          'This user is a Google administrator.',
        );
        expect(
          view.control(action === 'move-org-unit' ? 'Move user' : title),
        ).toBeDefined();
      }
    },
  );

  it('shows no administrator warning for Reactivate', async () => {
    const { open } = setup();
    const view = open('reactivate', {
      user: user({ isAdmin: true, isDelegatedAdmin: true }),
    });
    expect(view.text('.meta-line.warn')).toBe('');
  });

  it('opens the help list of S4-F1 from the info button', async () => {
    const { open } = setup();
    const view = open('suspend');
    view.click('Help for account actions');
    expect(view.text('#account-help h3')).toBe('Account actions');
    expect(view.texts('#account-help li')).toContain(
      'Suspend blocks sign-in to Google. Google does not delete the data.',
    );
  });

  it('shows the Require password change body and support text', async () => {
    const { open } = setup();
    const view = open('require-password-change');
    expect(view.texts('.confirm-text p')).toEqual([
      'The present password works until the next sign-in. Then Google asks for a new password.',
      'Reset password is different. It replaces the password now, for one user.',
    ]);
  });

  it('shows the Sign out and Reactivate bodies', async () => {
    const { open } = setup();
    const signOut = open('sign-out');
    expect(signOut.texts('.confirm-text p')).toEqual([
      'Google signs this user out in every browser and on every device.',
      'The password stays the same. The user signs in again with it.',
    ]);
    const reactivate = open('reactivate');
    expect(reactivate.texts('.confirm-text p')).toEqual([
      'This user can sign in to Google again.',
    ]);
  });
});

describe('the confirm of one user', () => {
  const expectedSuccess: Record<AccountBulkAction, string> = {
    suspend: `${NAME} is suspended.`,
    reactivate: `${NAME} is active.`,
    'move-org-unit': `${NAME} is in /Students/Middle School.`,
    'sign-out': `Google signed ${NAME} out.`,
    'require-password-change': `Google asks ${NAME} for a new password at the next sign-in.`,
  };

  it.each([
    'suspend',
    'reactivate',
    'move-org-unit',
    'sign-out',
    'require-password-change',
  ] as const)(
    'sends one preview with the user ID and one confirm without a typed phrase for %s',
    async (action) => {
      const { api, open } = setup();
      const view = open(action);
      if (action === 'move-org-unit') {
        await view.tree();
        view.chooseUnit('ou-students-middle');
        await view.until(() =>
          expect(view.text('.change-line')).toBe(
            'This user gets the Google settings of /Students/Middle School.',
          ),
        );
        view.click('Move user');
      } else {
        view.click(
          action === 'sign-out'
            ? 'Sign out user'
            : action === 'require-password-change'
              ? 'Require password change'
              : action === 'reactivate'
                ? 'Reactivate user'
                : 'Suspend user',
        );
      }
      await view.result();
      expect(api.of('prepare')).toHaveLength(1);
      expect(api.of('prepare')[0].body).toEqual({
        userId: USER_ID,
        action,
        destination:
          action === 'move-org-unit' ? '/Students/Middle School' : null,
      });
      expect(api.of('confirm')).toHaveLength(1);
      expect(api.of('confirm')[0].body).toEqual({
        digest,
        typedPhrase: null,
      });
      expect(view.text('.result-line')).toBe(expectedSuccess[action]);
      expect(api.of('job')).toHaveLength(1);
      expect(api.of('rows')).toHaveLength(1);
    },
  );

  it('disables the confirm button while the preview runs, and sends one confirm on a double click', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held.prepare = new Promise((resolve) => (release = resolve));
    const view = open('suspend');
    const button = view.control('Suspend user')!;
    button.click();
    button.click();
    await vi.waitFor(() =>
      expect(view.control('Suspend user')?.disabled).toBe(true),
    );
    release();
    await view.result();
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('confirm')).toHaveLength(1);
  });

  it('shows the progress subtitle, link, and Saving text while the job runs', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held.job = new Promise((resolve) => (release = resolve));
    const view = open('suspend');
    view.click('Suspend user');
    await view.progress();
    expect(view.text('h2')).toBe('Suspend user');
    expect(view.text('#account-sub')).toBe('Job UAC-002 · Running');
    expect(
      view.root.querySelector('#account-sub a')?.getAttribute('href'),
    ).toBe('/jobs/UAC-002');
    expect(view.text('.step h3')).toBe('Saving to Google…');
    expect(view.texts('.export-actions button')).toEqual(['Close']);
    expect(api.of('confirm')).toHaveLength(1);
    release();
    await view.result();
  });

  it.each([
    {
      outcome: 'succeeded',
      status: 'completed',
      line: `${NAME} is suspended.`,
      note: null,
      tone: 'succeeded',
    },
    {
      outcome: 'failed',
      status: 'completed',
      line: `${NAME} was not changed.`,
      note: 'Google refused the change.',
      tone: 'error',
    },
    {
      outcome: 'skipped',
      status: 'completed',
      line: `${NAME} was not changed.`,
      note: 'The job stopped before it wrote this user.',
      tone: 'error',
    },
    {
      outcome: 'cancelled',
      status: 'completed',
      line: `${NAME} was not changed.`,
      note: 'The job stopped before it wrote this user.',
      tone: 'error',
    },
    {
      outcome: 'unknown',
      status: 'needs-review',
      line: 'The result is not confirmed.',
      note: 'The network failed before Google answered.',
      tone: 'warning',
    },
  ] as {
    outcome: JobAccountOutcome;
    status: JobStatus;
    line: string;
    note: string | null;
    tone: 'succeeded' | 'error' | 'warning';
  }[])(
    'shows the $outcome result line and failure text with its tone',
    async (item) => {
      const api = new Api();
      api.outcomes = [item.outcome];
      api.status = item.status;
      const { open } = setup(api);
      const view = open('suspend');
      view.click('Suspend user');
      await view.result();
      expect(view.text('.result-line')).toBe(item.line);
      expect(view.text('.result-note')).toBe(item.note ?? '');
      const block = view.root.querySelector('.result-block')!;
      expect(block.classList.contains('is-error')).toBe(item.tone === 'error');
      expect(block.classList.contains('is-warning')).toBe(
        item.tone === 'warning',
      );
      expect(view.page.result).toHaveBeenCalledWith({
        userId: USER_ID,
        action: 'suspend',
        displayId: 'UAC-002',
        outcome:
          item.tone === 'warning'
            ? 'unknown'
            : item.tone === 'error'
              ? 'failed'
              : 'succeeded',
      });
    },
  );

  it.each([
    ['suspend', 'already-suspended', 'Excluded · Already suspended'],
    ['reactivate', 'already-active', 'Excluded · Already active'],
    [
      'move-org-unit',
      'already-in-org-unit',
      'Excluded · Already in this organization unit',
    ],
    [
      'suspend',
      'connection-account',
      'Excluded · Used for the Google connection',
    ],
    [
      'reactivate',
      'connection-account',
      'Excluded · Used for the Google connection',
    ],
    [
      'move-org-unit',
      'connection-account',
      'Excluded · Used for the Google connection',
    ],
    [
      'sign-out',
      'connection-account',
      'Excluded · Used for the Google connection',
    ],
    [
      'require-password-change',
      'connection-account',
      'Excluded · Used for the Google connection',
    ],
    ['suspend', 'outside-write-scope', 'Excluded · Outside your access'],
    ['reactivate', 'outside-write-scope', 'Excluded · Outside your access'],
    ['move-org-unit', 'outside-write-scope', 'Excluded · Outside your access'],
    ['sign-out', 'outside-write-scope', 'Excluded · Outside your access'],
    [
      'require-password-change',
      'outside-write-scope',
      'Excluded · Outside your access',
    ],
  ] as const)(
    'sends no confirm with 0 proposed users for %s and reason %s',
    async (action, reason, text) => {
      const api = new Api();
      api.reason = reason;
      const { open } = setup(api);
      const view = open(action);
      if (action === 'move-org-unit') {
        await view.tree();
        view.chooseUnit('ou-students-middle');
      }
      view.click(
        action === 'move-org-unit'
          ? 'Move user'
          : action === 'reactivate'
            ? 'Reactivate user'
            : action === 'sign-out'
              ? 'Sign out user'
              : action === 'require-password-change'
                ? 'Require password change'
                : 'Suspend user',
      );
      await view.until(() => expect(view.text('.action-note')).toContain(text));
      expect(view.text('.action-note')).toContain('No user needs this change.');
      expect(api.of('confirm')).toEqual([]);
      expect(api.of('targets')).toHaveLength(1);
      expect(view.root.querySelector('.result-step')).toBeNull();
    },
  );

  it('shows the target read Retry when the one target row cannot be read', async () => {
    const api = new Api();
    api.reason = 'already-suspended';
    api.once.targets = [refusal(503, 'users-unavailable')];
    const { open } = setup(api);
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Campus Commander could not read the results. Retry.',
      ),
    );
    view.click('Retry');
    await view.until(() =>
      expect(view.text('.action-note')).toContain('No user needs this change.'),
    );
    expect(api.of('confirm')).toEqual([]);
  });
  it('never uses the row of another user as the result, and Retry reads again', async () => {
    const api = new Api();
    api.once.rows = [
      () =>
        Response.json(
          jobAccountRowsPageSchema.parse({
            rows: [
              {
                operation: 1,
                userId: '110000000000000000099',
                userName: 'Other Person',
                primaryEmail: 'other@example.org',
                currentValue: false,
                newValue: true,
                outcome: 'succeeded',
                failureText: null,
              },
            ],
            totals: {
              all: 1,
              succeeded: 1,
              failed: 0,
              unknown: 0,
              skipped: 0,
              cancelled: 0,
              pending: 0,
            },
            nextCursor: null,
          }),
        ),
    ];
    const { open } = setup(api);
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Campus Commander could not read the results. Retry.',
      ),
    );
    expect(view.root.textContent).not.toContain('Other Person');
    expect(view.root.textContent).not.toContain(`${NAME} is suspended.`);
    expect(view.root.querySelector('.result-step')).toBeNull();
    expect(view.page.result).not.toHaveBeenCalled();
    expect(api.of('rows')).toHaveLength(1);
    view.click('Retry');
    await view.result();
    expect(view.text('.result-line')).toContain(`${NAME} is suspended.`);
  });

  it('never uses the reason of another user target when 0 proposed users', async () => {
    const api = new Api();
    api.reason = 'connection-account';
    api.once.targets = [
      () =>
        Response.json(
          userAccountTargetsPageSchema.parse({
            targets: [
              {
                userId: '110000000000000000099',
                userName: 'Other Person',
                primaryEmail: 'other@example.org',
                orgUnitPath: '/Students/High School',
                googleRole: null,
                currentValue: false,
                newValue: true,
                reason: 'already-suspended',
              },
            ],
            nextCursor: null,
          }),
        ),
    ];
    const { open } = setup(api);
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Campus Commander could not read the results. Retry.',
      ),
    );
    expect(view.root.textContent).not.toContain('Other Person');
    expect(view.root.textContent).not.toContain('Already suspended');
    expect(view.root.textContent).not.toContain('No user needs this change.');
    expect(api.of('confirm')).toEqual([]);
    view.click('Retry');
    await view.until(() =>
      expect(view.text('.action-note')).toContain(
        'Excluded · Used for the Google connection',
      ),
    );
    expect(api.of('confirm')).toEqual([]);
  });

  it('ignores the second click of a double click on Try again after a fast refusal', async () => {
    const { api, open } = setup();
    api.once.prepare = [refusal(409, 'scope-changed')];
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() => expect(view.control('Try again')).toBeDefined());
    const again = view.control('Try again')!;
    again.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('confirm')).toEqual([]);
    again.dispatchEvent(new MouseEvent('click', { detail: 1 }));
    await view.result();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('confirm')).toHaveLength(1);
  });

  it('ignores the second click of a double click on Retry after a fast unclear answer', async () => {
    const { api, open } = setup();
    api.once.confirm = [refusal(503, 'orchestration-unavailable')];
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() => expect(view.control('Retry')).toBeDefined());
    const retry = view.control('Retry')!;
    retry.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.of('confirm')).toHaveLength(1);
    expect(view.control('Retry')).toBeDefined();
    retry.dispatchEvent(new MouseEvent('click', { detail: 1 }));
    await view.result();
    expect(api.of('confirm')).toHaveLength(2);
  });

  it('sends nothing on the second click of a double click on the submit button', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    const submit = view.control('Suspend user')!;
    submit.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.of('prepare')).toEqual([]);
    submit.dispatchEvent(new MouseEvent('click', { detail: 1 }));
    await view.result();
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('confirm')).toHaveLength(1);
  });
});

describe('a confirm without a clear answer', () => {
  it('shows the S4-F1 unclear text and Retry, and repeats the same preview ID and digest', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await confirmUnclear(api, view);
    expect(view.texts('.export-actions button')).toEqual(['Close', 'Retry']);
    const retry = view.control('Retry')!;
    retry.click();
    retry.click();
    await view.result();
    const [first, second, ...more] = api.of('confirm');
    expect(more).toEqual([]);
    expect(second).toEqual(first);
    expect(first.body).toEqual({ digest, typedPhrase: null });
    expect(api.of('prepare')).toHaveLength(1);
    expect(view.page.accepted).toHaveBeenCalledWith({
      userId: USER_ID,
      displayId: 'UAC-002',
      action: 'suspend',
      run: expect.any(AccountJobRun),
    });
    expect(sessionStorage.length).toBe(0);
  });

  it('opens first for any action after Close, with the same preview', async () => {
    const { api, open } = setup();
    const first = open('suspend');
    await confirmUnclear(api, first);
    first.click('Close');
    expect(first.page.closed).toHaveBeenCalledOnce();

    const view = open('reactivate');
    await view.until(() => expect(view.text('.action-note')).toBe(UNCLEAR));
    expect(view.text('h2')).toBe('Suspend user');
    expect(api.of('prepare')).toHaveLength(1);
    view.click('Retry');
    await view.result();
    expect(new Set(api.of('confirm').map(({ path }) => path)).size).toBe(1);
  });

  it('opens first after a reload, and Retry repeats its preview ID and digest', async () => {
    const first = setup();
    const view = first.open('suspend');
    await confirmUnclear(first.api, view);
    view.click('Close');

    // The reload reads the record of this user from the tab storage.
    TestBed.resetTestingModule();
    const stored = JSON.parse(
      sessionStorage.getItem(
        `${ACCOUNT_CONFIRMATION_PREFIX}${person.id}.user.${encodeURIComponent(USER_ID)}`,
      )!,
    ) as { userId: string; preview: UserAccountPreview };
    expect(stored.userId).toBe(USER_ID);
    const second = setup();
    const reopened = second.open('suspend');
    await reopened.until(() =>
      expect(reopened.text('.action-note')).toBe(UNCLEAR),
    );
    expect(reopened.text('h2')).toBe('Suspend user');
    expect(second.api.of('prepare')).toEqual([]);
    reopened.click('Retry');
    await reopened.result();
    const confirm = second.api.of('confirm');
    expect(confirm).toHaveLength(1);
    expect(confirm[0].path).toContain(`/${stored.preview.previewId}/confirm`);
    expect(confirm[0].body).toEqual({ digest, typedPhrase: null });
  });

  it('keeps an unclear confirm of a selection and one of this user side by side', async () => {
    const { api, open } = setup();
    const selection = {
      previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9f1',
      source: 'selection' as const,
      action: 'suspend' as const,
      destination: null,
      preparedAt: minutes(0),
      expiresAt: minutes(15),
      digest,
      selected: 2,
      proposed: 2,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    };
    sessionStorage.setItem(
      `${ACCOUNT_CONFIRMATION_PREFIX}${person.id}`,
      JSON.stringify({
        preview: selection,
        typedPhrase: 'SUSPEND',
        displayId: null,
      }),
    );
    const view = open('suspend');
    // The selection record does not open in the one-user dialog.
    expect(view.text('h2')).toBe('Suspend user');
    expect(view.root.querySelector('.action-note')).toBeNull();

    const userPreview = api.currentPreview();
    sessionStorage.setItem(
      `${ACCOUNT_CONFIRMATION_PREFIX}${person.id}.user.${encodeURIComponent(USER_ID)}`,
      JSON.stringify({
        userId: USER_ID,
        preview: userPreview,
        typedPhrase: null,
        displayId: null,
      }),
    );
    TestBed.resetTestingModule();
    const again = setup();
    const store = TestBed.inject(UserAccountConfirmationStore);
    expect(store.pending()).toMatchObject({
      phase: 'unclear',
      preview: { previewId: selection.previewId, source: 'selection' },
    });
    expect(store.pendingFor(USER_ID)).toMatchObject({
      phase: 'unclear',
      userId: USER_ID,
      preview: { previewId: userPreview.previewId, source: 'one-user' },
    });
    const userView = again.open('reactivate');
    await userView.until(() =>
      expect(userView.text('.action-note')).toBe(UNCLEAR),
    );
    expect(userView.text('h2')).toBe('Suspend user');
  });

  it('starts a second action while the first job of this user runs', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held.job = new Promise((resolve) => (release = resolve));
    const first = open('suspend');
    first.click('Suspend user');
    await first.progress();
    first.click('Close');

    api.once.confirm = [];
    const second = open('sign-out');
    expect(second.text('h2')).toBe('Sign out user');
    api.held.job = undefined;
    second.click('Sign out user');
    await second.result();
    // The second action sent its own preview and confirm; the first job still exists.
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('confirm')).toHaveLength(2);
    release();
  });

  it('shows Try again after a released refusal and prepares a new preview', async () => {
    const { api, open } = setup();
    api.once.confirm = [refusal(403, 'forbidden')];
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'You do not have permission to change these accounts.',
      ),
    );
    expect(view.control('Try again')).toBeDefined();
    expect(sessionStorage.length).toBe(0);
    view.click('Try again');
    await view.result();
    expect(api.of('prepare')).toHaveLength(2);
  });

  it('shows a scope change refusal without a second job', async () => {
    const { api, open } = setup();
    api.once.prepare = [refusal(409, 'scope-changed')];
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Your access changed after this preview was prepared. Prepare a new preview.',
      ),
    );
    expect(view.control('Try again')).toBeDefined();
    expect(api.of('confirm')).toEqual([]);
  });

  it('closes nothing on the second click of a double click', async () => {
    const { open } = setup();
    const view = open('suspend');
    const cancel = view.control('Cancel')!;
    cancel.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    expect(view.page.closed).not.toHaveBeenCalled();
    cancel.dispatchEvent(new MouseEvent('click', { detail: 1 }));
    expect(view.page.closed).toHaveBeenCalledOnce();
  });

  it('stops a late answer and a late click when another person takes the tab', async () => {
    const { api, open, session } = setup();
    let release: () => void = () => undefined;
    api.held.prepare = new Promise((resolve) => (release = resolve));
    const view = open('suspend');
    view.click('Suspend user');
    await vi.waitFor(() => expect(api.of('prepare')).toHaveLength(1));
    session.set({
      identity: {
        id: '9a1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a11',
        displayName: 'Kim Ode',
      },
    });
    await view.gone();
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(api.of('confirm')).toEqual([]);
    expect(view.page.closed).toHaveBeenCalledOnce();
    expect(view.page.accepted).not.toHaveBeenCalled();
  });

  it('shows a late refusal after Close in the next dialog, then releases it', async () => {
    const { api, open } = setup();
    let answer: (response: Response) => void = () => undefined;
    api.once.confirm = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    const first = open('reactivate');
    first.click('Reactivate user');
    await first.progress();
    first.click('Close');
    answer(refusal(403, 'forbidden')());
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountConfirmationStore).pendingFor(USER_ID)?.phase,
      ).toBe('refused'),
    );
    const view = open('suspend');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'You do not have permission to change these accounts.',
      ),
    );
    expect(view.text('h2')).toBe('Reactivate user');
    view.click('Cancel');
    const next = open('suspend');
    expect(next.text('h2')).toBe('Suspend user');
    expect(next.root.querySelector('.action-note')).toBeNull();
  });

  it('shows the progress of a confirm still on the way in a dialog opened after Close', async () => {
    const { api, open } = setup();
    let answer: () => void = () => undefined;
    api.held.confirm = new Promise((resolve) => (answer = resolve));
    const first = open('suspend');
    first.click('Suspend user');
    await vi.waitFor(() => expect(api.of('confirm')).toHaveLength(1));
    first.click('Close');

    const view = open('sign-out');
    await view.progress();
    expect(view.text('h2')).toBe('Suspend user');
    expect(view.text('.step h3')).toBe('Creating the job…');
    expect(view.text('#account-sub')).toBe(`${NAME} · ${EMAIL}`);
    answer();
    await view.result();
    expect(view.page.accepted).toHaveBeenCalledWith({
      userId: USER_ID,
      displayId: 'UAC-002',
      action: 'suspend',
      run: expect.any(AccountJobRun),
    });
    expect(api.of('prepare')).toHaveLength(1);
  });

  it('opens first while a job of this user runs, so another action can start', async () => {
    const { api } = setup();
    const earlier = api.currentPreview();
    sessionStorage.setItem(
      `${ACCOUNT_CONFIRMATION_PREFIX}${person.id}.user.${encodeURIComponent(USER_ID)}`,
      JSON.stringify({
        userId: USER_ID,
        preview: earlier,
        typedPhrase: null,
        displayId: 'UAC-001',
      }),
    );
    TestBed.resetTestingModule();
    const again = setup();
    const view = again.open('sign-out');
    expect(view.text('h2')).toBe('Sign out user');
    expect(view.root.querySelector('.action-note')).toBeNull();
    view.click('Sign out user');
    await view.result();
    expect(again.api.of('prepare')).toHaveLength(1);
    expect(again.api.of('prepare')[0].body).toEqual({
      userId: USER_ID,
      action: 'sign-out',
      destination: null,
    });
    expect(again.api.of('confirm')).toHaveLength(1);
  });

  it('keeps the running job line and follows it after Close', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held.job = new Promise((resolve) => (release = resolve));
    const view = open('suspend');
    view.click('Suspend user');
    await view.progress();
    view.click('Close');
    expect(view.page.accepted).toHaveBeenCalledWith({
      userId: USER_ID,
      displayId: 'UAC-002',
      action: 'suspend',
      run: expect.any(AccountJobRun),
    });
    release();
    await view.until(() => expect(api.of('job')).toHaveLength(1));
  });

  it('rejects a job of another action and never declares success', async () => {
    const api = new Api();
    api.jobAction = 'sign-out-users';
    const { open } = setup(api);
    const view = open('suspend');
    view.click('Suspend user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Campus Commander could not read the job. The job continues. Open the job to follow it.',
      ),
    );
    expect(view.root.querySelector('.result-step')).toBeNull();
    expect(view.root.textContent).not.toContain(`${NAME} is suspended.`);
    expect(view.page.result).not.toHaveBeenCalled();
    expect(api.of('rows')).toEqual([]);
    expect(api.of('confirm')).toHaveLength(1);
    expect(view.control('View job')?.getAttribute('href')).toBe(
      '/jobs/UAC-002',
    );
    view.click('Done');
    expect(view.page.closed).toHaveBeenCalled();
  });

  it('treats a successful row of another Move destination as unconfirmed', async () => {
    const api = new Api();
    api.rowNewValue = '/Students';
    const { open } = setup(api);
    const view = open('move-org-unit');
    await view.tree();
    view.chooseUnit('ou-students-middle');
    view.click('Move user');
    await view.result();
    expect(view.text('.result-line')).toBe('The result is not confirmed.');
    expect(view.text('.result-note')).toBe('');
    const block = view.root.querySelector('.result-block')!;
    expect(block.classList.contains('is-warning')).toBe(true);
    expect(block.classList.contains('is-error')).toBe(false);
    expect(view.root.textContent).not.toContain(
      `${NAME} is in /Students/Middle School.`,
    );
    expect(view.page.result).toHaveBeenCalledWith({
      userId: USER_ID,
      action: 'move-org-unit',
      displayId: 'UAC-002',
      outcome: 'unknown',
    });
    expect(api.of('confirm')).toHaveLength(1);
  });

  it('treats a successful Suspend row of another value as unconfirmed', async () => {
    const api = new Api();
    api.rowNewValue = false;
    const { open } = setup(api);
    const view = open('suspend');
    view.click('Suspend user');
    await view.result();
    expect(view.text('.result-line')).toBe('The result is not confirmed.');
    expect(view.root.textContent).not.toContain(`${NAME} is suspended.`);
    expect(view.page.result).toHaveBeenCalledWith({
      userId: USER_ID,
      action: 'suspend',
      displayId: 'UAC-002',
      outcome: 'unknown',
    });
  });
});

describe('the destination step of Move to OU', () => {
  it('shows the tree, disables the button until a writable unit is chosen, and has no second step', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held.job = new Promise((resolve) => (release = resolve));
    const view = open('move-org-unit');
    expect(view.text('h2')).toBe('Move to OU');
    await view.tree();
    expect(view.control('Move user')?.disabled).toBe(true);
    view.chooseUnit('ou-students-middle');
    expect(view.control('Move user')?.disabled).toBe(false);
    expect(view.text('.change-line')).toBe(
      'This user gets the Google settings of /Students/Middle School.',
    );
    view.click('Move user');
    await view.progress();
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('prepare')[0].body).toEqual({
      userId: USER_ID,
      action: 'move-org-unit',
      destination: '/Students/Middle School',
    });
    expect(api.of('confirm')).toHaveLength(1);
    release();
    await view.result();
    expect(view.text('.result-line')).toBe(
      `${NAME} is in /Students/Middle School.`,
    );
  });

  it('ignores an unavailable unit', async () => {
    const { open } = setup();
    const view = open('move-org-unit');
    await view.tree();
    view.chooseUnit('ou-staff');
    expect(view.control('Move user')?.disabled).toBe(true);
    expect(view.text('.change-line')).toBe('');
  });

  it('returns to the tree with the text of destination-outside-scope', async () => {
    const { api, open } = setup();
    api.once.prepare = [
      refusal(400, 'destination-outside-scope', { orgUnitPath: '/Staff' }),
    ];
    const view = open('move-org-unit');
    await view.tree();
    view.chooseUnit('ou-students-middle');
    view.click('Move user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'You cannot move users to /Staff. Choose an organization unit in your access.',
      ),
    );
    expect(view.root.querySelector('input[type="search"]')).not.toBeNull();
    expect(view.text('.change-line')).toBe('');
    expect(view.control('Move user')?.disabled).toBe(true);
    expect(api.of('confirm')).toEqual([]);
  });

  it('returns to the tree with the text of destination-not-found', async () => {
    const { api, open } = setup();
    api.once.confirm = [refusal(409, 'destination-not-found')];
    const view = open('move-org-unit');
    await view.tree();
    view.chooseUnit('ou-students-middle');
    view.click('Move user');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        '/Students/Middle School is no longer in Google. Choose another organization unit.',
      ),
    );
    expect(view.root.querySelector('input[type="search"]')).not.toBeNull();
    expect(view.text('.change-line')).toBe('');
    expect(view.control('Move user')?.disabled).toBe(true);
  });
});
