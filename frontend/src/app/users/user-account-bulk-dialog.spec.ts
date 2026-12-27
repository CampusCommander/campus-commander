import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import {
  GOOGLE_HEALTH_RECOVERY,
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
  type JobAction,
  type JobStatus,
  type UserAccountPreview,
  type UserAccountTarget,
  type UserAccountValue,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { formatTimestamp } from '../jobs/job-fields';
import { UserAccountBulkDialog } from './user-account-bulk-dialog';
import {
  ACCOUNT_CONFIRMATION_PREFIX,
  UserAccountConfirmationStore,
} from './user-account-confirmation.store';
import { UserAccountDestinationStore } from './user-account-destination.store';
import { UserAccountOrgUnitTreeStore } from './user-account-org-unit-tree.store';
import {
  ACCOUNT_ACTIONS,
  type AccountBulkAction,
} from './user-account-messages';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
import { USER_ACCOUNT_ORG_UNIT_TREE_REFRESH } from './user-account-org-unit-tree.store';
import {
  ATTRIBUTE_OFFLINE_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';

const person = {
  id: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayName: 'Lee Tran',
};
const selection = {
  gridId: 'users' as const,
  tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
};
const digest = 'a'.repeat(64);
const minutes = (count: number) =>
  new Date(Date.now() + count * 60_000).toISOString();
const createdAt = minutes(-3);
const finishedAt = minutes(-1);

/** The job action and the two values of each account action. */
const jobActions: Record<
  AccountBulkAction,
  [JobAction, UserAccountValue, UserAccountValue]
> = {
  suspend: ['suspend-users', false, true],
  reactivate: ['reactivate-users', true, false],
  'move-org-unit': [
    'move-users',
    '/Students/Middle School',
    '/Students/High School',
  ],
  'sign-out': ['sign-out-users', null, null],
  'require-password-change': ['require-password-change', null, null],
};

/** The tree of state 06: Staff is outside the access, and the rest are inside. */
const orgUnits: DeviceOrgUnitTree['orgUnits'] = [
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
    orgUnitPath: '/Staff/High School',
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

/** Twenty proposed users and three excluded users. Two more users left the access. */
function reviewTargets(action: AccountBulkAction): UserAccountTarget[] {
  const [, currentValue, newValue] = jobActions[action];
  const target = (
    index: number,
    extra: Partial<UserAccountTarget> = {},
  ): UserAccountTarget => ({
    userId: `1100000000000000000${String(index).padStart(2, '0')}`,
    userName: `Person ${index}`,
    primaryEmail: `person${index}@example.org`,
    orgUnitPath: typeof currentValue === 'string' ? currentValue : '/Staff',
    googleRole: null,
    currentValue,
    newValue,
    reason: null,
    ...extra,
  });
  return [
    target(1, { googleRole: action === 'reactivate' ? null : 'super' }),
    target(2, { userName: null }),
    target(3, { reason: 'outside-write-scope' }),
    target(4, { reason: 'connection-account', googleRole: 'super' }),
    target(5, {
      reason:
        action === 'reactivate'
          ? 'already-active'
          : action === 'move-org-unit'
            ? 'already-in-org-unit'
            : 'already-suspended',
      currentValue: newValue,
    }),
    ...Array.from({ length: 18 }, (_, index) => target(index + 6)),
  ];
}

type Route = 'org-units' | 'prepare' | 'targets' | 'confirm' | 'job' | 'rows';

/** The account routes of the API. The merged contract parses each request and each answer. */
class Api {
  action: AccountBulkAction = 'suspend';
  destination: string | null = null;
  preview: Partial<UserAccountPreview> = {};
  targets: UserAccountTarget[] | null = null;
  outcomes: JobAccountOutcome[] = Array.from(
    { length: 20 },
    (_, index): JobAccountOutcome =>
      index === 1 ? 'failed' : index === 2 ? 'unknown' : 'succeeded',
  );
  status: JobStatus = 'needs-review';
  previews = 0;
  /** The next answer of one route in place of its normal answer. */
  readonly once: Partial<
    Record<Route, (() => Response | Promise<Response>)[]>
  > = {};
  /** Each answer of one route waits for this. */
  readonly held: Partial<Record<Route, Promise<void>>> = {};
  readonly calls: { route: Route; path: string; body: unknown }[] = [];
  /** The contract refused a request or an answer of this fixture. */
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
    await this.held[route];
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

  /** The counts of the preview follow its rows, so the two answers never disagree. */
  currentPreview(): UserAccountPreview {
    const targets = this.targets ?? reviewTargets(this.action);
    const proposed = targets.filter((target) => !target.reason);
    const outside = this.preview.outside ?? 2;
    const excluded = targets.length - proposed.length + outside;
    return userAccountPreviewSchema.parse({
      previewId: `2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9${String(this.previews).padStart(2, '0')}`,
      source: 'selection',
      action: this.action,
      destination: this.action === 'move-org-unit' ? this.destination : null,
      preparedAt: minutes(0),
      expiresAt: minutes(15),
      digest,
      selected: proposed.length + excluded,
      proposed: proposed.length,
      excluded,
      googleAdministrators: proposed.filter((target) => target.googleRole)
        .length,
      ...this.preview,
      outside,
    });
  }

  private answer(route: Route, query: URLSearchParams, body: unknown): unknown {
    if (route === 'org-units') {
      return deviceOrgUnitTreeSchema.parse(tree());
    }
    if (route === 'prepare') {
      const request = userAccountPreviewRequestSchema.parse(body);
      this.action = request.action as AccountBulkAction;
      this.destination = request.destination;
      this.previews += 1;
      return this.currentPreview();
    }
    if (route === 'confirm') {
      userAccountPreviewConfirmRequestSchema.parse(body);
      return userAccountJobReceiptSchema.parse({
        jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
        displayId: 'UAC-001',
      });
    }
    if (route === 'job') return this.job();
    const [view, start] = [query.get('view'), Number(query.get('cursor'))];
    const limit = Number(query.get('limit'));
    if (route === 'targets') {
      const rows = (this.targets ?? reviewTargets(this.action)).filter(
        (target) =>
          view === 'all' || (view === 'excluded') === (target.reason !== null),
      );
      return userAccountTargetsPageSchema.parse({
        targets: rows.slice(start, start + limit),
        nextCursor: rows.length > start + limit ? String(start + limit) : null,
      });
    }
    const [, currentValue, newValue] = jobActions[this.action];
    const rows = this.outcomes
      .map((outcome, index) => ({
        operation: index + 1,
        userId: `1100000000000000000${String(index + 1).padStart(2, '0')}`,
        userName: index === 3 ? null : `Person ${index + 1}`,
        primaryEmail: `person${index + 1}@example.org`,
        currentValue,
        newValue,
        outcome,
        failureText:
          outcome === 'failed'
            ? userAccountFailureText('request-failed')
            : outcome === 'unknown'
              ? userAccountFailureText('network-failure')
              : null,
      }))
      .filter((row) => view === 'all' || row.outcome === 'failed');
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
      nextCursor: rows.length > start + limit ? String(start + limit) : null,
    });
  }

  private count(...wanted: JobAccountOutcome[]): number {
    return this.outcomes.filter((outcome) => wanted.includes(outcome)).length;
  }

  /** The job answer counts an Unknown and a Cancelled user in `failed` (S4 design section 10). */
  private job() {
    return jobDetailSchema.parse({
      jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
      displayId: 'UAC-001',
      revision: 4,
      action: jobActions[this.action][0],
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

/** The page shows the dialog until the dialog closes. */
@Component({
  imports: [UserAccountBulkDialog],
  template: `@if (shown()) {
    <app-user-account-bulk-dialog
      [action]="action()"
      [selection]="selection"
      [selected]="selected()"
      (accepted)="accepted($event)"
      (closed)="closed()"
    />
  }`,
})
class Page {
  readonly shown = signal(true);
  readonly action = signal<AccountBulkAction>('suspend');
  readonly selected = signal(0);
  readonly selection = selection;
  readonly accepted = vi.fn();
  readonly closed = vi.fn(() => this.shown.set(false));
}

let api: Api;
function setup() {
  api = new Api();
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
  /** Open one dialog, as the page does. */
  const open = (action: AccountBulkAction, selected = 25) => {
    const fixture = TestBed.createComponent(Page);
    const page = fixture.componentInstance;
    page.action.set(action);
    page.selected.set(selected);
    fixture.detectChanges();
    return new View(fixture.nativeElement, fixture, page.accepted, page.closed);
  };
  return { api, open, session, interruptedPrincipalId, usersRefreshes };
}

/** What the person sees and does. */
class View {
  constructor(
    readonly root: HTMLElement,
    private readonly fixture: { detectChanges(): void },
    readonly accepted: ReturnType<typeof vi.fn>,
    readonly closed: ReturnType<typeof vi.fn>,
  ) {}

  /** The text without the icon names. A space stands for the gap between two elements. */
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

  /** A button or a link by its accessible name. */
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

  type(value: string): void {
    const field = this.root.querySelector('input')!;
    field.value = value;
    field.dispatchEvent(new Event('input'));
    this.fixture.detectChanges();
  }

  /** Wait for one state, with each change on the screen. */
  async until(check: () => void): Promise<void> {
    await vi.waitFor(() => {
      this.fixture.detectChanges();
      check();
    });
  }

  async heading(text: string): Promise<void> {
    await this.until(() => expect(this.texts('.step h3')).toContain(text));
  }

  /** Wait for the tree of the destination step. */
  async tree(): Promise<void> {
    await this.until(() =>
      expect(this.root.querySelectorAll('[role="treeitem"]')).toHaveLength(5),
    );
  }

  treeItem(id: string): HTMLElement {
    const item = this.root.querySelector<HTMLElement>(
      `[role="treeitem"][data-ou-id="${id}"]`,
    );
    if (!item) throw new Error(`No tree unit ${id}`);
    return item;
  }

  /** Choose a unit by a click or a key. */
  chooseUnit(id: string, key?: 'Enter' | ' '): void {
    const item = this.treeItem(id);
    if (key)
      item.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    else item.click();
    this.fixture.detectChanges();
  }

  review = () => this.heading('Review');
  results = () => this.heading('Results');
  /** The review of Suspend or Sign out, then its confirm step. */
  async confirmStep(heading: string): Promise<void> {
    await this.review();
    this.click('Continue to confirmation');
    await this.heading(heading);
  }

  /** The page took the dialog away. */
  gone = () =>
    this.until(() =>
      expect(this.root.querySelector('[role="dialog"]')).toBeNull(),
    );
}

const unclear =
  'Campus Commander did not confirm the job. The job may have started. Retry the confirmation to keep the same preview.';

/** The record that an earlier confirm of one person left in this tab. */
const keepFor = (owner: string, api: Api, displayId: string | null) =>
  sessionStorage.setItem(
    `${ACCOUNT_CONFIRMATION_PREFIX}${owner}`,
    JSON.stringify({
      preview: api.currentPreview(),
      typedPhrase: 'SUSPEND',
      displayId,
    }),
  );

/** Send the confirm of Suspend, and lose its answer. */
async function sendUnclear(api: Api, view: View) {
  api.once.confirm = [refusal(503, 'orchestration-unavailable')];
  await view.confirmStep('Suspend 20 users');
  view.type('SUSPEND');
  view.click('Suspend 20 users');
  await view.until(() => expect(view.text('.action-note')).toBe(unclear));
}

beforeEach(() => sessionStorage.clear());
afterEach(() => expect(api.faults).toEqual([]));

describe('the review', () => {
  it('opens no one-user record of the same person', async () => {
    const { api, open } = setup();
    const one = userAccountPreviewSchema.parse({
      ...api.currentPreview(),
      previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9f1',
      source: 'one-user',
      selected: 1,
      proposed: 1,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    });
    sessionStorage.setItem(
      `${ACCOUNT_CONFIRMATION_PREFIX}${person.id}.user.${encodeURIComponent('110000000000000000001')}`,
      JSON.stringify({
        userId: '110000000000000000001',
        preview: one,
        typedPhrase: null,
        displayId: null,
      }),
    );
    const view = open('suspend', 25);
    await view.review();
    expect(view.text('h2')).toBe('Suspend users');
    expect(view.root.querySelector('.action-note')).toBeNull();
    expect(api.of('confirm')).toEqual([]);
  });

  it('prepares the preview of the selection, then shows its counts and rows', async () => {
    const { api, open } = setup();
    const view = open('suspend', 24);
    expect(view.text('h2')).toBe('Suspend users');
    expect(view.text('.export-sub')).toBe('24 selected users');
    expect(view.texts('.step h3')).toEqual(['Preparing the preview…']);
    expect(view.root.querySelector('.export-dialog.is-wide')).toBeNull();
    await view.review();

    expect(api.of('prepare').map(({ path, body }) => [path, body])).toEqual([
      [
        '/api/users/account-previews',
        { ...selection, action: 'suspend', destination: null },
      ],
    ]);
    expect(api.of('targets').map(({ path }) => path)).toEqual([
      '/api/users/account-previews/2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a901/targets?view=all&limit=10',
    ]);
    expect(view.root.querySelector('.export-dialog.is-wide')).not.toBeNull();
    // The preview answers the count of the selection.
    expect(view.text('.export-sub')).toBe('25 selected users');
    expect(view.text('.count-equation')).toBe(
      '25 Users = 20 Proposed + 5 Excluded',
    );
    expect(view.texts('.report-tabs button')).toEqual([
      'All 25',
      'Proposed 20',
      'Excluded 5',
    ]);
    expect(view.text('.pager-text')).toBe('1–10 of 23 users');
    expect(view.root.querySelectorAll('tbody tr')).toHaveLength(10);
  });

  it.each([
    [
      'suspend',
      'Suspend users',
      ['Current status', 'New status'],
      '',
      'Continue to confirmation',
    ],
    [
      'reactivate',
      'Reactivate users',
      ['Current status', 'New status'],
      'These users can sign in to Google again.',
      'Reactivate 20 users',
    ],
    ['sign-out', 'Sign out users', [], '', 'Continue to confirmation'],
    [
      'require-password-change',
      'Require password change',
      ['Password now', 'At next sign-in'],
      'The present password works until the next sign-in. Then Google asks for a new password. Reset password is different. It replaces the password now, for one user.',
      'Require password change for 20 users',
    ],
  ] as const)(
    'shows the columns, the line, and the button of %s',
    async (action, title, columns, line, button) => {
      const { open } = setup();
      const view = open(action);
      await view.review();
      expect(view.text('h2')).toBe(title);
      expect(view.texts('thead th')).toEqual([
        'User',
        'Primary email',
        ...columns,
      ]);
      expect(view.text('.change-line')).toBe(line);
      expect(view.texts('.export-actions button')).toEqual(['Cancel', button]);
    },
  );

  it('names the role, the reason, and the values of each row', async () => {
    const { open } = setup();
    const view = open('suspend');
    await view.review();
    const cells = (row: number) => view.texts(`tbody tr:nth-child(${row}) td`);
    expect(cells(1)).toEqual([
      'Person 1 Super admin',
      'person1@example.org',
      'Active',
      'Suspended',
    ]);
    // A user without a name shows the email.
    expect(cells(2)[0]).toBe('person2@example.org');
    expect(cells(3)).toEqual([
      'Person 3 Excluded · Outside your access',
      'person3@example.org',
      'Active',
      'Not updated',
    ]);
    // An excluded administrator shows the reason in place of the role.
    expect(cells(4)[0]).toBe(
      'Person 4 Excluded · Used for the Google connection',
    );
    expect(cells(5)).toEqual([
      'Person 5 Excluded · Already suspended',
      'person5@example.org',
      'Suspended',
      'Not updated',
    ]);
    expect(view.root.querySelectorAll('.row-warning')).toHaveLength(1);
  });

  it('warns about the administrators and the users outside the access', async () => {
    const { api, open } = setup();
    const lines = async (googleAdministrators: number, outside: number) => {
      api.preview = { googleAdministrators, outside };
      const view = open('suspend');
      await view.review();
      const shown = view.texts('.meta-line');
      view.click('Cancel');
      return shown;
    };
    expect(await lines(1, 1)).toEqual([
      '1 proposed user is a Google administrator. Review this user before you continue.',
      '1 selected user is outside your access and is left out of the job. The list does not show this user.',
    ]);
    expect(await lines(2, 2)).toEqual([
      '2 proposed users are Google administrators. Review these users before you continue.',
      '2 selected users are outside your access and are left out of the job. The list does not show them.',
    ]);
    expect(await lines(0, 0)).toEqual([]);
  });

  it('leaves the Excluded count and tab out at 0', async () => {
    const { api, open } = setup();
    api.preview = { outside: 0 };
    api.targets = reviewTargets('suspend').filter((target) => !target.reason);
    const view = open('suspend');
    await view.review();
    expect(view.text('.count-equation')).toBe('20 Users = 20 Proposed');
    expect(view.texts('.report-tabs button')).toEqual([
      'All 20',
      'Proposed 20',
    ]);
  });

  it('reads each view and each page once', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await view.review();
    const pager = async (text: string) =>
      view.until(() => expect(view.text('.pager-text')).toBe(text));
    const back = () => view.control('Previous review page')!;
    const next = () => view.control('Next review page')!;
    expect(back().getAttribute('aria-disabled')).toBe('true');

    next().focus();
    view.click('Next review page');
    await pager('11–20 of 23 users');
    view.click('Next review page');
    await pager('21–23 of 23 users');
    // The button keeps the focus on the last page, and it does nothing there.
    expect(document.activeElement).toBe(next());
    expect(next().getAttribute('aria-disabled')).toBe('true');
    view.click('Next review page');
    view.click('Previous review page');
    await pager('11–20 of 23 users');

    view.click('Proposed 20');
    await pager('1–10 of 20 proposed changes');
    view.click('Excluded 5');
    await pager('1–3 rows · 5 excluded');
    // A click on the open tab reads nothing.
    view.click('Excluded 5');
    expect(
      api.of('targets').map(({ path }) => path.slice(path.indexOf('?') + 1)),
    ).toEqual([
      'view=all&limit=10',
      'view=all&limit=10&cursor=10',
      'view=all&limit=10&cursor=20',
      'view=all&limit=10&cursor=10',
      'view=proposed&limit=10',
      'view=excluded&limit=10',
    ]);
  });

  it('shows the rows of the newest view alone', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await view.review();
    let release: (answer: Response) => void = () => undefined;
    api.once.targets = [
      () => new Promise<Response>((resolve) => (release = resolve)),
    ];
    view.click('Proposed 20');
    expect(view.text('tbody')).toBe('Preparing the preview…');
    view.click('Excluded 5');
    await view.until(() =>
      expect(view.root.querySelectorAll('tbody tr')).toHaveLength(3),
    );
    release(Response.json({ targets: [], nextCursor: null }));
    await new Promise((resolve) => setTimeout(resolve));
    await view.until(() =>
      expect(view.root.querySelectorAll('tbody tr')).toHaveLength(3),
    );
  });

  it.each(['suspend', 'reactivate'] as const)(
    'offers nothing to confirm without a proposed user (%s)',
    async (action) => {
      const { api, open } = setup();
      api.targets = reviewTargets(action).filter((target) => target.reason);
      const view = open(action);
      await view.review();
      expect(view.text('.export-state')).toBe('No user needs this change.');
      const button = view.root.querySelector<HTMLButtonElement>(
        '.mat-mdc-unelevated-button',
      )!;
      expect(button.disabled).toBe(true);
      button.click();
      view.click('Proposed 0');
      await view.until(() =>
        expect(view.text('tbody')).toBe('No rows in this view.'),
      );
      expect(api.of('confirm')).toEqual([]);
    },
  );

  it('reads a failed page again, and confirms nothing without its rows', async () => {
    const { api, open } = setup();
    const view = open('reactivate');
    await view.review();
    api.once.targets = [() => new Response(null, { status: 503 })];
    view.click('Next review page');
    await view.until(() =>
      expect(view.text('.report-error p')).toBe(
        'Campus Commander could not read the preview. Select Retry.',
      ),
    );
    expect(view.text('.pager-text')).toBe('');
    expect(view.control('Reactivate 20 users')?.disabled).toBe(true);
    view.click('Retry');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('11–20 of 23 users'),
    );
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Preview rows table',
    );
    expect(view.control('Reactivate 20 users')?.disabled).toBe(false);
  });

  it('opens the help of the account actions', async () => {
    const { open } = setup();
    const view = open('suspend');
    await view.review();
    expect(view.root.querySelector('#account-help')).toBeNull();
    view.click('Help for account actions');
    expect(view.text('#account-help h3')).toBe('Account actions');
    expect(view.texts('#account-help li')).toHaveLength(6);
    expect(
      view.control('Help for account actions')?.getAttribute('aria-expanded'),
    ).toBe('true');
    view.click('Help for account actions');
    expect(view.root.querySelector('#account-help')).toBeNull();
  });
});

describe('the confirm step', () => {
  it('says what Suspend does, and asks for the word', async () => {
    const { open } = setup();
    const view = open('suspend');
    await view.confirmStep('Suspend 20 users');
    expect(view.texts('.confirm-text p')).toEqual([
      'Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data.',
      'Reactivate restores access.',
      '1 of these users is a Google administrator.',
      '5 excluded users stay out of the job.',
    ]);
    expect(view.text('mat-label')).toBe('Type SUSPEND to confirm');
    expect(view.texts('.export-actions button')).toEqual([
      'Back',
      'Suspend 20 users',
    ]);
    expect(view.control('Suspend 20 users')?.className).toContain(
      'destructive',
    );
    expect(view.root.querySelector('.export-dialog.is-wide')).toBeNull();
  });

  it('says what Sign out does, without the lines of a 0 count', async () => {
    const { api, open } = setup();
    api.preview = { outside: 0, googleAdministrators: 0 };
    api.targets = reviewTargets('sign-out').filter((target) => !target.reason);
    const view = open('sign-out');
    await view.confirmStep('Sign out 20 users');
    expect(view.texts('.confirm-text p')).toEqual([
      'Google signs these users out in every browser and on every device.',
      'Their password stays the same. They sign in again with it.',
    ]);
    expect(view.text('mat-label')).toBe('Type SIGN OUT to confirm');
    expect(view.control('Sign out 20 users')?.className).not.toContain(
      'destructive',
    );
  });

  it.each([
    ['suspend', 'Suspend 20 users', 'SUSPEND', 'SIGN OUT'],
    ['sign-out', 'Sign out 20 users', 'SIGN OUT', 'SUSPEND'],
  ] as const)(
    'takes the exact word of %s alone',
    async (action, button, word, otherWord) => {
      const { api, open } = setup();
      const view = open(action);
      await view.confirmStep(button);
      const error = () => view.text('#account-phrase-error');
      const field = () => view.root.querySelector('input')!;
      // An empty field is no mistake yet.
      expect(error()).toBe('');
      expect(view.control(button)?.disabled).toBe(true);
      for (const wrong of [
        word.toLowerCase(),
        word.slice(0, 4),
        `${word}S`,
        otherWord,
        ' ',
      ]) {
        view.type(wrong);
        expect(error()).toBe(`The phrase does not match. Type ${word}.`);
        expect(field().getAttribute('aria-describedby')).toContain(
          'account-phrase-error',
        );
        await view.until(() =>
          expect(field().getAttribute('aria-invalid')).toBe('true'),
        );
        expect(view.control(button)?.disabled).toBe(true);
        view.control(button)?.click();
      }
      expect(api.of('confirm')).toEqual([]);

      view.type(` ${word} `);
      expect(error()).toBe('');
      view.click(button);
      await view.results();
      expect(api.of('confirm').map(({ body }) => body)).toEqual([
        { digest, typedPhrase: word },
      ]);
    },
  );

  it('returns to the same preview with an empty field', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await view.review();
    view.click('Excluded 5');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('1–3 rows · 5 excluded'),
    );
    await view.confirmStep('Suspend 20 users');
    view.type('SUSPEND');
    view.click('Back');
    await view.review();
    // The review keeps its view and its rows.
    expect(view.text('.pager-text')).toBe('1–3 rows · 5 excluded');
    view.click('Continue to confirmation');
    await view.heading('Suspend 20 users');
    expect(view.root.querySelector('input')?.value).toBe('');
    expect(view.control('Suspend 20 users')?.disabled).toBe(true);
    expect(api.of('prepare')).toHaveLength(1);
  });

  it.each([
    ['reactivate', 'Reactivate 20 users'],
    ['require-password-change', 'Require password change for 20 users'],
  ] as const)(
    'confirms %s in the review, without a word',
    async (action, button) => {
      const { api, open } = setup();
      const view = open(action);
      await view.review();
      view.click(button);
      await view.results();
      expect(api.of('confirm').map(({ body }) => body)).toEqual([
        { digest, typedPhrase: null },
      ]);
    },
  );

  it('sends one confirm for a double click', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await view.confirmStep('Suspend 20 users');
    view.type('SUSPEND');
    const button = view.control('Suspend 20 users')!;
    button.click();
    button.click();
    await view.results();
    expect(api.of('confirm')).toHaveLength(1);
  });

  it('keeps a refused word in its step', async () => {
    const { api, open } = setup();
    api.once.confirm = [refusal(422, 'phrase-mismatch')];
    const view = open('suspend');
    await view.confirmStep('Suspend 20 users');
    view.type('SUSPEND');
    view.click('Suspend 20 users');
    await view.until(() =>
      expect(view.text('#account-phrase-error')).toBe(
        'The phrase does not match. Type SUSPEND.',
      ),
    );
    expect(view.control('Suspend 20 users')?.disabled).toBe(true);
    // The next edit is another answer to the same preview.
    view.type('SUSPEND ');
    view.click('Suspend 20 users');
    await view.results();
    expect(api.of('confirm')).toHaveLength(2);
    expect(api.of('prepare')).toHaveLength(1);
  });
});

describe('a refusal', () => {
  it.each([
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
    [
      403,
      'forbidden',
      'You do not have permission to change these accounts.',
      true,
    ],
    [
      409,
      'scope-changed',
      'Your access changed after this preview was prepared. Prepare a new preview.',
      true,
    ],
    [
      409,
      'connection-required',
      'Google Workspace is not connected. Open the Google connection and try again.',
      true,
    ],
    [
      503,
      'users-unavailable',
      'Campus Commander could not prepare the preview. Try again.',
      true,
    ],
  ])('of the preview: %i %s', async (status, reason, text, again) => {
    const { api, open } = setup();
    api.once.prepare = [refusal(status, reason)];
    const view = open('suspend');
    await view.until(() => expect(view.text('.action-note')).toBe(text));
    expect(view.text('.export-sub')).toBe('25 selected users');
    expect(view.texts('.export-actions button')).toEqual(
      again ? ['Cancel', 'Try again'] : ['Cancel'],
    );
    // The title takes the focus, because the error step has no heading.
    await view.until(() => expect(document.activeElement?.tagName).toBe('H2'));
    if (!again) return;
    view.click('Try again');
    expect(view.texts('.step h3')).toEqual(['Preparing the preview…']);
    await view.review();
    expect(api.of('prepare')).toHaveLength(2);
  });

  it('of a row page replaces the review', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await view.review();
    api.once.targets = [refusal(410, 'preview-expired')];
    view.click('Next review page');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'The preview expired. Prepare a new preview.',
      ),
    );
    view.click('Try again');
    await view.review();
    expect(view.text('.pager-text')).toBe('1–10 of 23 users');
    expect(api.of('prepare')).toHaveLength(2);
  });

  it('of the first rows opens no review', async () => {
    const { api, open } = setup();
    api.once.targets = [refusal(409, 'scope-changed')];
    const view = open('suspend');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Your access changed after this preview was prepared. Prepare a new preview.',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve));
    await view.until(() =>
      expect(view.root.querySelector('.action-note')).not.toBeNull(),
    );
  });

  it.each([
    [410, 'preview-expired', 'The preview expired. Prepare a new preview.'],
    [409, 'preview-changed', 'The preview changed. Prepare a new preview.'],
    [
      409,
      'connection-changed',
      'Google Workspace is not connected. Open the Google connection and try again.',
    ],
    [403, 'forbidden', 'You do not have permission to change these accounts.'],
    [422, 'nothing-to-update', 'No user needs this change.'],
  ])('of the confirm: %i %s', async (status, reason, text) => {
    const { api, open } = setup();
    api.once.confirm = [refusal(status, reason)];
    const view = open('reactivate');
    await view.review();
    view.click('Reactivate 20 users');
    await view.until(() => expect(view.text('.action-note')).toBe(text));
    expect(sessionStorage.length).toBe(0);
    // A new preview starts only when the person asks for it.
    expect(api.of('prepare')).toHaveLength(1);
    view.click('Try again');
    await view.review();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('confirm')).toHaveLength(1);
  });
});

describe('a confirm without a clear answer', () => {
  it('repeats the same request, and shows one job', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    expect(view.texts('.export-actions button')).toEqual(['Close', 'Retry']);
    const retry = view.control('Retry')!;
    retry.click();
    retry.click();
    await view.results();
    const [first, second, ...more] = api.of('confirm');
    expect(more).toEqual([]);
    expect(second).toEqual(first);
    expect(first.body).toEqual({ digest, typedPhrase: 'SUSPEND' });
    expect(api.of('prepare')).toHaveLength(1);
    expect(view.accepted.mock.calls).toEqual([['UAC-001']]);
    expect(sessionStorage.length).toBe(0);
  });

  it('opens first for any account action, and prepares no new preview', async () => {
    const { api, open } = setup();
    const first = open('suspend');
    await sendUnclear(api, first);
    first.click('Close');
    expect(first.closed).toHaveBeenCalledOnce();

    const view = open('reactivate', 3);
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    // The dialog names the action and the count of the kept preview.
    expect(view.text('h2')).toBe('Suspend users');
    expect(view.text('.export-sub')).toBe('25 selected users');
    expect(api.of('prepare')).toHaveLength(1);
    view.click('Retry');
    await view.results();
    expect(new Set(api.of('confirm').map(({ path }) => path)).size).toBe(1);

    // The job ended, so the next action prepares its own preview.
    view.click('Done');
    const next = open('reactivate');
    await next.review();
    expect(next.text('h2')).toBe('Reactivate users');
    expect(api.of('prepare')).toHaveLength(2);
  });

  it('opens first while its answer is on the way, and prepares no new preview', async () => {
    const { api, open } = setup();
    let answer: () => void = () => undefined;
    api.held.confirm = new Promise((resolve) => (answer = resolve));
    const first = open('reactivate');
    await first.review();
    first.click('Reactivate 20 users');
    await first.until(() => expect(api.of('confirm')).toHaveLength(1));
    first.click('Close');

    const view = open('suspend');
    await view.until(() =>
      expect(document.activeElement?.textContent?.trim()).toBe(
        'Creating the job…',
      ),
    );
    expect(view.text('h2')).toBe('Reactivate users');
    answer();
    await view.results();
    expect(view.accepted.mock.calls).toEqual([['UAC-001']]);
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('confirm')).toHaveLength(1);
  });

  it.each([
    [403, 'forbidden'],
    [404, 'preview-not-found'],
    [409, 'scope-changed'],
  ])('stays after %i %s', async (status, reason) => {
    const { api, open } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    api.once.confirm = [refusal(status, reason)];
    view.click('Retry');
    await view.until(() => {
      expect(api.of('confirm')).toHaveLength(2);
      expect(view.text('.action-note')).toBe(unclear);
    });
    expect(view.control('Retry')).toBeDefined();
  });

  it('shows the rows after Back in a dialog that opened with the kept word', async () => {
    const { api, open } = setup();
    const first = open('suspend');
    await sendUnclear(api, first);
    first.click('Close');

    const view = open('suspend');
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    api.once.confirm = [refusal(422, 'phrase-mismatch')];
    view.click('Retry');
    await view.until(() =>
      expect(view.text('#account-phrase-error')).toBe(
        'The phrase does not match. Type SUSPEND.',
      ),
    );
    view.click('Back');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('1–10 of 23 users'),
    );
    expect(api.of('prepare')).toHaveLength(1);
  });

  it('ends after a 410, because the API looked for the job first', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    api.once.confirm = [refusal(410, 'preview-expired')];
    view.click('Retry');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'The preview expired. Prepare a new preview.',
      ),
    );
    expect(sessionStorage.length).toBe(0);
    view.click('Try again');
    await view.review();
    expect(view.text('h2')).toBe('Suspend users');
  });

  it('shows a refusal that arrived after Close in the next dialog', async () => {
    const { api, open } = setup();
    let answer: (response: Response) => void = () => undefined;
    api.once.confirm = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    const first = open('reactivate');
    await first.review();
    first.click('Reactivate 20 users');
    await first.heading('Creating the job…');
    first.click('Close');
    answer(refusal(403, 'forbidden')());
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountConfirmationStore).pending()?.phase,
      ).toBe('refused'),
    );
    const view = open('suspend');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'You do not have permission to change these accounts.',
      ),
    );
    expect(view.text('h2')).toBe('Reactivate users');
    view.click('Cancel');
    // The person saw the refusal, so the next action starts at its own preview.
    const next = open('suspend');
    await next.review();
    expect(next.text('h2')).toBe('Suspend users');
  });
});

describe('a running job of an earlier action', () => {
  it.each([
    'suspend',
    'reactivate',
    'sign-out',
    'require-password-change',
  ] as const)(
    'starts a new preview while an earlier job runs (%s)',
    async (action) => {
      const { api, open } = setup();
      keepFor(person.id, api, 'UAC-009');
      const view = open(action);
      await view.review();
      const { title, confirm, submit } = ACCOUNT_ACTIONS[action];
      expect(view.text('h2')).toBe(title);
      expect(api.of('prepare')).toMatchObject([{ body: { action } }]);

      // The new action gets its own confirm and its own job.
      if (confirm) {
        view.click('Continue to confirmation');
        await view.heading(submit(20));
        view.type(confirm.phrase);
      }
      view.click(submit(20));
      await view.results();
      expect(api.of('confirm')).toHaveLength(1);
      expect(api.of('confirm')[0].path).toContain(
        api.currentPreview().previewId,
      );
      expect(new Set(api.of('job').map(({ path }) => path))).toEqual(
        new Set(['/api/jobs/UAC-001']),
      );
      expect(view.accepted.mock.calls).toEqual([['UAC-001']]);
    },
  );

  it('shows a refused row page while an earlier job runs', async () => {
    const { api, open } = setup();
    keepFor(person.id, api, 'UAC-009');
    const view = open('suspend');
    await view.review();
    api.once.targets = [refusal(410, 'preview-expired')];
    view.click('Next review page');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'The preview expired. Prepare a new preview.',
      ),
    );
  });
});

describe('the job', () => {
  it('shows the running job with its link', async () => {
    const { api, open } = setup();
    let answer: () => void = () => undefined;
    const job = new Promise<void>((resolve) => (answer = resolve));
    api.once.job = [
      async () => {
        await job;
        return api.request('/api/jobs/UAC-001');
      },
    ];
    const view = open('reactivate');
    await view.review();
    view.click('Reactivate 20 users');
    await view.heading('Saving to Google…');
    expect(view.text('.export-sub')).toBe('Job UAC-001 · Running');
    expect(view.control('UAC-001')?.getAttribute('href')).toBe('/jobs/UAC-001');
    expect(view.root.querySelector('mat-progress-bar')).not.toBeNull();
    expect(view.root.querySelector('.export-dialog.is-wide')).toBeNull();
    expect(view.texts('.export-actions button')).toEqual(['Close']);
    expect(view.accepted.mock.calls).toEqual([['UAC-001']]);
    answer();
    await view.results();
    expect(view.text('.export-sub')).toBe('Job UAC-001 · Needs review');
    expect(view.root.querySelector('.export-dialog.is-wide')).not.toBeNull();
  });

  it('counts from the totals of the rows, never from the job', async () => {
    const { api, open } = setup();
    const view = open('reactivate');
    await view.review();
    view.click('Reactivate 20 users');
    await view.results();
    const job = await (await api.request('/api/jobs/UAC-001')).json();
    expect(job.progress).toMatchObject({ failed: 2, unknown: 0 });
    expect(view.text('.count-equation')).toBe(
      '20 changes = 18 Succeeded + 1 Failed + 1 Unknown',
    );
    expect(view.texts('.report-tabs button')).toEqual(['All 20', 'Failed 1']);
    expect(view.text('.rs-ended')).toBe(
      `Finished ${formatTimestamp(finishedAt)}`,
    );
    expect(view.text('.export-state')).toBe(
      `Executed by Lee Tran · ${formatTimestamp(finishedAt)}`,
    );

    const cells = (row: number) => view.texts(`tbody tr:nth-child(${row}) td`);
    expect(cells(1)).toEqual([
      'Person 1',
      'person1@example.org',
      'Suspended',
      'Active',
      'Succeeded',
    ]);
    expect(cells(3)[4]).toBe(
      'Unknown The network failed before Google answered.',
    );
    const reason = (row: number) =>
      view.root.querySelector(`tbody tr:nth-child(${row}) .outcome-reason`);
    expect(reason(1)).toBeNull();
    expect(reason(2)?.className).toContain('tone-error');
    expect(reason(3)?.className).toContain('tone-warning');
    expect(cells(4)[0]).toBe('person4@example.org');

    view.click('Failed 1');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('1–1 of 1 change'),
    );
    expect(view.texts('tbody tr')).toHaveLength(1);
    view.click('All 20');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('1–10 of 20 changes'),
    );
    view.click('Next results page');
    await view.until(() =>
      expect(view.text('.pager-text')).toBe('11–20 of 20 changes'),
    );
    view.click('Done');
    expect(view.closed).toHaveBeenCalledOnce();
  });

  it.each([
    ['reactivate', 'Reactivate 20 users', ['Current status', 'New status']],
    [
      'require-password-change',
      'Require password change for 20 users',
      [] as string[],
    ],
  ] as const)(
    'shows the result columns of %s',
    async (action, button, columns) => {
      const { api, open } = setup();
      api.outcomes = ['succeeded'];
      api.status = 'completed';
      const view = open(action);
      await view.review();
      view.click(button);
      await view.results();
      expect(view.texts('thead th')).toEqual([
        'User',
        'Primary email',
        ...columns,
        'Outcome',
      ]);
      expect(view.text('.count-equation')).toBe(
        '1 change = 1 Succeeded + 0 Failed',
      );
      expect(view.texts('.report-tabs button')).toEqual(['All 1', 'Failed 0']);
      view.click('Failed 0');
      await view.until(() =>
        expect(view.text('tbody')).toBe('No failed changes.'),
      );
    },
  );

  it('reads the results again after a failed read', async () => {
    const { api, open } = setup();
    api.once.rows = [() => new Response(null, { status: 503 })];
    const view = open('reactivate');
    await view.review();
    view.click('Reactivate 20 users');
    await view.results();
    expect(view.text('.report-error p')).toBe(
      'Campus Commander could not read the results. Retry.',
    );
    // Without the totals of the rows, the dialog claims no count.
    expect(view.root.querySelector('.count-equation')).toBeNull();
    expect(view.texts('.report-tabs button')).toEqual(['All', 'Failed']);
    view.click('Retry');
    await view.until(() =>
      expect(view.text('.count-equation')).toBe(
        '20 changes = 18 Succeeded + 1 Failed + 1 Unknown',
      ),
    );
  });

  it.each([
    [
      ATTRIBUTE_UNSETTLED_TEXT,
      'The job is still running.',
      'Job UAC-001 · Running',
      'accepted',
    ],
    [
      ATTRIBUTE_OFFLINE_TEXT,
      'Campus Commander could not read the job. The job continues. Open the job to follow it.',
      'Job UAC-001',
      undefined,
    ],
  ])(
    'links a job that it cannot follow (%s)',
    async (message, text, subtitle, kept) => {
      const { open } = setup();
      vi.spyOn(
        TestBed.inject(UserAttributeEditFlow),
        'waitForJob',
      ).mockResolvedValue({ ok: false, message });
      const view = open('reactivate');
      await view.review();
      view.click('Reactivate 20 users');
      await view.until(() => expect(view.text('.action-note')).toBe(text));
      expect(view.text('.export-sub')).toBe(subtitle);
      expect(view.control('View job')?.getAttribute('href')).toBe(
        '/jobs/UAC-001',
      );
      expect(view.control('Done')).toBeDefined();
      // A running job stays first. An unreadable job never blocks the next action.
      expect(
        TestBed.inject(UserAccountConfirmationStore).pending()?.phase,
      ).toBe(kept);
    },
  );
});

describe('a change of the person without a reload', () => {
  const kim = {
    id: '9a1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a11',
    displayName: 'Kim Ode',
  };

  /** The dialog of Lee waits for the answer of one route. */
  async function waiting(route: Route) {
    const tab = setup();
    let release: () => void = () => undefined;
    tab.api.held[route] = new Promise((resolve) => (release = resolve));
    const view = tab.open('reactivate');
    if (route !== 'prepare' && route !== 'targets') {
      await view.review();
      view.click('Reactivate 20 users');
    }
    await view.until(() => expect(tab.api.of(route)).toHaveLength(1));
    return { ...tab, view, release };
  }

  /** The record that a confirm of Kim left in this tab. */
  const keepForKim = (api: Api, displayId: string | null) =>
    keepFor(kim.id, api, displayId);

  it.each(['prepare', 'targets', 'confirm', 'job', 'rows'] as const)(
    'closes the dialog, and ignores its late %s answer',
    async (route) => {
      const { api, session, view, release } = await waiting(route);
      const accepted = view.accepted.mock.calls.length;
      session.set({ identity: kim });
      await view.gone();
      expect(view.closed).toHaveBeenCalledOnce();

      // Kim works on the page when the answer for Lee arrives.
      const field = document.body.appendChild(document.createElement('input'));
      field.focus();
      const calls = api.calls.length;
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(api.calls).toHaveLength(calls);
      expect(view.accepted.mock.calls).toHaveLength(accepted);
      expect(document.activeElement).toBe(field);
      await view.gone();
      field.remove();
    },
  );

  it('asks for no rows when the person changes with the preview answer', async () => {
    const { api, open, session } = setup();
    api.once.prepare = [
      () => {
        session.set({ identity: kim });
        return Response.json(api.currentPreview());
      },
    ];
    const view = open('suspend');
    await view.gone();
    expect(api.calls.map(({ route }) => route)).toEqual(['prepare']);
  });

  it('keeps an unclear confirm for the person who sent it', async () => {
    const { api, open, session } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    session.set({ identity: kim });
    await view.gone();

    const other = open('sign-out');
    await other.review();
    expect(other.text('h2')).toBe('Sign out users');
    other.click('Cancel');

    session.set({ identity: person });
    const next = open('reactivate');
    await next.until(() => expect(next.text('.action-note')).toBe(unclear));
    expect(next.text('h2')).toBe('Suspend users');
    next.click('Retry');
    await next.results();
    const [first, second, ...more] = api.of('confirm');
    expect(more).toEqual([]);
    expect(second).toEqual(first);
  });

  it.each(['confirm', 'job'] as const)(
    'gives the job back to its person after a change during the %s answer',
    async (route) => {
      const { api, open, session, view, release } = await waiting(route);
      session.set({ identity: kim });
      await view.gone();
      release();
      const store = TestBed.inject(UserAccountConfirmationStore);
      expect(store.pending()).toBeNull();

      session.set({ identity: person });
      await vi.waitFor(() =>
        expect(store.pending()).toMatchObject({
          phase: 'accepted',
          displayId: 'UAC-001',
        }),
      );
      // The page follows that job. It blocks no new action.
      const next = open('suspend');
      await next.review();
      expect(next.text('h2')).toBe('Suspend users');
      expect(api.of('prepare')).toHaveLength(2);
      expect(api.of('confirm')).toHaveLength(1);
    },
  );

  // The session changes some milliseconds before the screen follows it.
  it('confirms nothing for a click that meets the new person', async () => {
    const { api, open, session } = setup();
    const view = open('suspend');
    await view.confirmStep('Suspend 20 users');
    view.type('SUSPEND');
    const submit = view.control('Suspend 20 users')!;
    session.set({ identity: kim });
    submit.click();
    await view.gone();
    expect(api.of('confirm')).toEqual([]);
  });

  it('repeats no confirm of the new person for a click on Retry', async () => {
    const { api, open, session } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    keepForKim(api, null);
    const retry = view.control('Retry')!;
    session.set({ identity: kim });
    retry.click();
    await view.gone();
    expect(api.of('confirm')).toHaveLength(1);
  });

  it('does not follow the job of the new person', async () => {
    const { api, open, session } = setup();
    const view = open('suspend');
    await view.review();
    keepForKim(api, 'UAC-009');
    session.set({ identity: kim });
    await view.gone();
    expect(view.accepted).not.toHaveBeenCalled();
    expect(api.of('job')).toEqual([]);

    const own = open('sign-out');
    await own.review();
    expect(own.text('h2')).toBe('Sign out users');
    expect(own.accepted).not.toHaveBeenCalled();
    expect(api.of('job')).toEqual([]);
  });

  it('stays open when the same person gets a new access', async () => {
    const { api, session, view, release } = await waiting('targets');
    session.set({ identity: { ...person } });
    release();
    await view.review();
    expect(view.closed).not.toHaveBeenCalled();
    expect(api.of('prepare')).toHaveLength(1);
  });

  it.each([
    ['an ended session', person.id],
    ['a failed session read', null],
  ])('stays open through %s', async (_, interrupted) => {
    const { api, open, session, interruptedPrincipalId } = setup();
    const view = open('suspend');
    await sendUnclear(api, view);
    session.set(null);
    interruptedPrincipalId.set(interrupted);
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    interruptedPrincipalId.set(null);
    session.set({ identity: person });
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    expect(view.closed).not.toHaveBeenCalled();
    view.click('Retry');
    await view.results();
    expect(api.of('confirm')).toHaveLength(2);
  });
});

describe('the keyboard', () => {
  it('moves the focus to the heading of each new step', async () => {
    const { api, open } = setup();
    const view = open('suspend');
    const focused = async (text: string) =>
      view.until(() =>
        expect(document.activeElement?.textContent?.trim()).toBe(text),
      );
    await focused('Review');
    view.click('Continue to confirmation');
    await focused('Suspend 20 users');
    view.click('Back');
    await focused('Review');
    view.click('Continue to confirmation');
    await focused('Suspend 20 users');
    let answer: (response: Response) => void = () => undefined;
    api.once.confirm = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    view.type('SUSPEND');
    view.click('Suspend 20 users');
    // The pressed button left, and the request still runs.
    await focused('Creating the job…');
    answer(refusal(503, 'orchestration-unavailable')());
    await focused('Suspend users');
    view.click('Retry');
    await focused('Results');
    view.click('Done');
  });

  it('closes once with Escape', async () => {
    const { open } = setup();
    const view = open('suspend');
    await view.review();
    const escape = () =>
      view.root
        .querySelector('.export-dialog')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    escape();
    escape();
    expect(view.closed).toHaveBeenCalledOnce();
  });
});

it.each([
  ['the scrim', '.picker-scrim'],
  ['the head button', '.export-tools button:last-child'],
  ['the button of the step', '.export-actions button'],
])(
  'closes on a click on %s, and not on the second click of a double click',
  async (_, selector) => {
    const { open } = setup();
    const view = open('suspend');
    await view.review();
    const click = (detail: number) =>
      view.root
        .querySelector(selector)!
        .dispatchEvent(new MouseEvent('click', { detail }));
    click(2);
    expect(view.closed).not.toHaveBeenCalled();
    click(1);
    expect(view.closed).toHaveBeenCalledOnce();
  },
);

describe('the destination step of Move to OU (S4-F2)', () => {
  const usersJobId = '44444444-4444-4444-8444-444444444444';
  const kimPerson = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Kim Patel',
  };
  const path = '/Students/High School';
  const outsideRefusal =
    'You cannot move users to /Students/High School. Choose an organization unit in your access.';
  const notFoundRefusal =
    '/Students/High School is no longer in Google. Choose another organization unit.';

  /** One row of a move preview. */
  const moveTarget = (
    index: number,
    extra: Partial<UserAccountTarget> = {},
  ): UserAccountTarget => ({
    userId: `1100000000000000000${String(index).padStart(2, '0')}`,
    userName: `Person ${index}`,
    primaryEmail: `person${index}@example.org`,
    orgUnitPath: '/Students/Middle School',
    googleRole: null,
    currentValue: '/Students/Middle School',
    newValue: path,
    reason: null,
    ...extra,
  });

  /** Four proposed users and two excluded users, as state 07 counts them. */
  const sixTargets = (): UserAccountTarget[] => [
    moveTarget(1),
    moveTarget(2),
    moveTarget(3),
    moveTarget(4),
    moveTarget(5, { reason: 'outside-write-scope', newValue: null }),
    moveTarget(6, {
      reason: 'already-in-org-unit',
      orgUnitPath: path,
      currentValue: path,
      newValue: null,
    }),
  ];

  /** Open Move to OU and wait for the tree of state 06. */
  const openMove = async () => {
    const context = setup();
    const view = context.open('move-org-unit', 6);
    await view.tree();
    return { ...context, view };
  };

  it('opens at the destination step and prepares nothing before Review', async () => {
    const { api, open } = setup();
    const view = open('move-org-unit', 6);
    expect(view.text('h2')).toBe('Move to OU');
    expect(view.text('.export-sub')).toBe('6 selected users');
    expect(view.texts('.step h3')).toEqual([]);
    expect(api.of('prepare')).toEqual([]);
    expect(api.of('org-units').map(({ path }) => path)).toEqual([
      '/api/users/account-org-units',
    ]);
    await view.tree();
    expect(view.text('mat-label')).toBe('Find an organization unit');
    expect(view.text('.selected-path')).toBe('');
    expect(view.control('Review')!.disabled).toBe(true);
    expect(view.texts('.export-actions button')).toEqual(['Cancel', 'Review']);
    // State 06 draws no help line, so the picker keeps it for screen readers alone.
    const help = view.root.querySelector('.help');
    expect(help?.classList.contains('visually-hidden')).toBe(true);
    expect(help?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Use arrow keys to navigate. Press Enter or Space to select an organizational unit.',
    );
  });

  it.each([
    'suspend',
    'reactivate',
    'sign-out',
    'require-password-change',
  ] as const)('%s keeps its first step and reads no tree', async (action) => {
    const { api, open } = setup();
    const view = open(action);
    expect(api.of('org-units')).toEqual([]);
    expect(view.root.querySelector('[role="treeitem"]')).toBeNull();
    await view.review();
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('prepare')[0]!.body).toMatchObject({
      action,
      destination: null,
    });
  });

  it('opens a kept unclear confirm before the destination step', async () => {
    const { api, open } = setup();
    const first = open('suspend');
    await sendUnclear(api, first);
    first.click('Close');
    expect(first.closed).toHaveBeenCalledOnce();

    const view = open('move-org-unit', 6);
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    expect(view.text('h2')).toBe('Suspend users');
    expect(view.texts('.export-actions button')).toEqual(['Close', 'Retry']);
    expect(api.of('org-units')).toEqual([]);
    expect(api.of('prepare')).toHaveLength(1);
    expect(view.root.querySelector('[role="treeitem"]')).toBeNull();
    expect(view.root.querySelector('input[type="search"]')).toBeNull();
  });

  it('keeps an unavailable unit visible and muted, and never chooses it', async () => {
    const view = setup().open('move-org-unit', 6);
    await view.tree();
    const staff = view.treeItem('ou-staff');
    expect(staff.classList.contains('is-unavailable')).toBe(true);
    expect(staff.getAttribute('aria-disabled')).toBe('true');
    expect(staff.getAttribute('aria-label')).toBe('Staff');
    // The row keeps the roving tab stop and its expand button.
    expect(staff.tabIndex).toBe(0);
    expect(
      staff
        .querySelector<HTMLButtonElement>('button.expand')
        ?.getAttribute('aria-label'),
    ).toBe('Collapse Staff');
    for (const key of [undefined, 'Enter', ' '] as const) {
      view.chooseUnit('ou-staff', key);
      expect(view.root.querySelector('.selected-path')).toBeNull();
      expect(view.control('Review')!.disabled).toBe(true);
      expect(staff.getAttribute('aria-selected')).toBe('false');
    }
    // A writable unit is chosen by a click, Enter, or Space.
    view.chooseUnit('ou-students-high');
    expect(view.text('.selected-path')).toBe(`Selected: ${path}`);
    expect(view.control('Review')!.disabled).toBe(false);
    expect(
      view.treeItem('ou-students-high').getAttribute('aria-selected'),
    ).toBe('true');
    view.chooseUnit('ou-students-middle', 'Enter');
    expect(view.text('.selected-path')).toBe(
      'Selected: /Students/Middle School',
    );
    view.chooseUnit('ou-students', ' ');
    expect(view.text('.selected-path')).toBe('Selected: /Students');
  });

  it('sends the grid key and the chosen path, and shows state 07', async () => {
    const { api, view } = await openMove();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    expect(api.of('prepare').map(({ body }) => body)).toEqual([
      { ...selection, action: 'move-org-unit', destination: path },
    ]);
    // The browser sends no user list.
    expect(Object.keys(api.of('prepare')[0]!.body as object).sort()).toEqual([
      'action',
      'destination',
      'gridId',
      'tabId',
    ]);
    expect(view.text('h2')).toBe('Move to OU');
    expect(view.text('.export-sub')).toBe(`6 selected users · ${path}`);
    expect(view.text('.count-equation')).toBe(
      '6 Users = 4 Proposed + 2 Excluded',
    );
    expect(view.text('.change-line')).toBe(
      `These users get the Google settings of ${path}.`,
    );
    expect(view.texts('.report-tabs button')).toEqual([
      'All 6',
      'Proposed 4',
      'Excluded 2',
    ]);
    expect(view.texts('thead th')).toEqual([
      'User',
      'Primary email',
      'Current organization unit',
      'New organization unit',
    ]);
    expect(view.text('.pager-text')).toBe('1–6 of 6 users');
    const rows = [...view.root.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(6);
    // An excluded row names its reason under the name and Not updated at the end.
    expect(rows[4]!.querySelector('.row-excluded')?.textContent?.trim()).toBe(
      'Excluded · Outside your access',
    );
    expect(rows[4]!.querySelector('.not-updated')?.textContent?.trim()).toBe(
      'Not updated',
    );
    expect(rows[5]!.querySelector('.row-excluded')?.textContent?.trim()).toBe(
      'Excluded · Already in this organization unit',
    );
    expect(rows[5]!.querySelector('.not-updated')?.textContent?.trim()).toBe(
      'Not updated',
    );
    expect(rows[5]!.querySelector('.current-value')?.textContent?.trim()).toBe(
      path,
    );
    // A proposed row shows the current path and the arrow to the new path.
    expect(rows[0]!.querySelector('.current-value')?.textContent?.trim()).toBe(
      '/Students/Middle School',
    );
    expect(rows[0]!.querySelector('.new-value')?.textContent?.trim()).toBe(
      path,
    );
    expect(view.texts('.export-actions button')).toEqual([
      'Back',
      'Move 4 users',
    ]);
    // No typed word and no third step exist.
    expect(view.root.querySelector('.phrase')).toBeNull();
  });

  it('shows the administrator warning and the outside line for a move', async () => {
    const { api, view } = await openMove();
    api.targets = sixTargets();
    api.targets[0] = moveTarget(1, { googleRole: 'super' });
    api.preview = { outside: 2 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    expect(view.texts('.meta-line')).toEqual([
      '1 proposed user is a Google administrator. Review this user before you continue.',
      '2 selected users are outside your access and are left out of the job. The list does not show them.',
    ]);
    expect(view.texts('.row-warning')).toEqual(['Super admin']);
  });

  it('confirms at once with the digest and no typed word, then shows the results', async () => {
    const { api, view } = await openMove();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    const move = view.control('Move 4 users')!;
    move.click();
    move.click();
    await view.results();
    expect(api.of('confirm')).toHaveLength(1);
    expect(api.of('confirm')[0]!.body).toEqual({
      digest,
      typedPhrase: null,
    });
    expect(api.of('confirm')[0]!.path).toContain(
      '/api/users/account-previews/2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a901/confirm',
    );
    expect(view.texts('thead th')).toEqual([
      'User',
      'Primary email',
      'Current organization unit',
      'New organization unit',
      'Outcome',
    ]);
    const row = view.root.querySelector('tbody tr')!;
    expect(row.querySelector('.current-value')?.textContent?.trim()).toBe(
      '/Students/Middle School',
    );
    expect(row.querySelector('.new-value')?.textContent?.trim()).toBe(path);
    expect(view.accepted.mock.calls).toEqual([['UAC-001']]);
  });

  it('disables the move button at 0 proposed users', async () => {
    const { api, view } = await openMove();
    api.targets = [
      moveTarget(1, {
        reason: 'already-in-org-unit',
        orgUnitPath: path,
        currentValue: path,
        newValue: null,
      }),
    ];
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    const buttons = [...view.root.querySelectorAll('.export-actions button')];
    expect(
      buttons.map((button) =>
        (button.textContent ?? '').replace(/\s+/g, ' ').trim(),
      ),
    ).toEqual(['Back', 'Move 0 users']);
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
  });

  it('returns to the destination with the unit chosen, and sends a new preview on Review', async () => {
    const { api, view } = await openMove();
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    expect(api.of('prepare')).toHaveLength(1);
    view.click('Back');
    await view.until(() => expect(api.of('org-units')).toHaveLength(2));
    await view.tree();
    // The step reads the tree again and keeps the chosen writable unit.
    expect(view.texts('.step h3')).toEqual([]);
    expect(view.text('.selected-path')).toBe(`Selected: ${path}`);
    expect(view.control('Review')!.disabled).toBe(false);
    expect(
      view.treeItem('ou-students-high').getAttribute('aria-selected'),
    ).toBe('true');
    api.targets = sixTargets();
    api.preview = { outside: 0, digest: 'b'.repeat(64) };
    view.click('Review');
    await view.review();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('prepare')[1]!.body).toEqual({
      ...selection,
      action: 'move-org-unit',
      destination: path,
    });
    view.click('Move 4 users');
    await view.results();
    expect(api.of('confirm')[0]!.body).toEqual({
      digest: 'b'.repeat(64),
      typedPhrase: null,
    });
  });

  it.each([
    [
      'no longer holds the chosen unit',
      (units: DeviceOrgUnitTree['orgUnits']) =>
        units?.filter((unit) => unit.orgUnitId !== 'ou-students-high') ?? null,
    ],
    [
      'now marks the chosen unit without User Write',
      (units: DeviceOrgUnitTree['orgUnits']) =>
        units?.map((unit) =>
          unit.orgUnitId === 'ou-students-high'
            ? { ...unit, writable: false }
            : unit,
        ) ?? null,
    ],
  ] as const)(
    'clears the choice when the new tree %s',
    async (_name, change) => {
      const { api, view } = await openMove();
      view.chooseUnit('ou-students-high');
      view.click('Review');
      await view.review();
      api.once['org-units'] = [
        () => Response.json(tree({ orgUnits: change(orgUnits) })),
      ];
      view.click('Back');
      await view.until(() => expect(api.of('org-units')).toHaveLength(2));
      await view.until(() =>
        expect(view.root.querySelector('.selected-path')).toBeNull(),
      );
      expect(view.control('Review')!.disabled).toBe(true);
    },
  );

  it('shows the loading text until the tree answers', async () => {
    const { api, open } = setup();
    let release: () => void = () => undefined;
    api.held['org-units'] = new Promise<void>((resolve) => (release = resolve));
    const view = open('move-org-unit', 6);
    await view.until(() =>
      expect(view.text('.units-loading')).toBe('Loading organization units…'),
    );
    expect(view.root.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
    release();
    await view.tree();
    expect(view.text('.units-loading')).toBe('');
  });

  it.each([
    [
      'denied',
      () =>
        Response.json(
          tree({
            state: 'denied',
            orgUnits: null,
            failure: 'delegation-not-authorized',
          }),
        ),
      'Google denied organization unit reads. Add https://www.googleapis.com/auth/admin.directory.orgunit.readonly to the delegation client in the Google Admin Console.',
    ],
    [
      'unavailable',
      () =>
        Response.json(
          tree({
            state: 'unavailable',
            orgUnits: null,
            failure: 'provider-unavailable',
          }),
        ),
      `${GOOGLE_HEALTH_RECOVERY['provider-unavailable'].label}. ${GOOGLE_HEALTH_RECOVERY['provider-unavailable'].recovery}`,
    ],
    [
      'a failed request',
      () => Response.json({ reason: 'unavailable' }, { status: 503 }),
      'Google organization unit reads are unavailable.',
    ],
  ] as const)(
    'shows the recovery note and Retry for %s, then reads again',
    async (_name, response, note) => {
      const { api, open } = setup();
      api.once['org-units'] = [response];
      const view = open('move-org-unit', 6);
      await view.until(() =>
        expect(view.text('.move-step .action-note p')).toBe(note),
      );
      expect(view.root.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
      expect(view.control('Retry')).toBeDefined();
      view.click('Retry');
      await view.tree();
      expect(view.text('.move-step .action-note p')).toBe('');
      expect(api.of('org-units')).toHaveLength(2);
    },
  );

  it('shows a stale tree at once, then reads again when its refresh job ends, keeping the chosen unit', async () => {
    const { api, open, usersRefreshes } = setup();
    api.once['org-units'] = [
      () => Response.json(tree({ stale: true, refreshJobId: usersJobId })),
    ];
    const view = open('move-org-unit', 6);
    await view.tree();
    expect(usersRefreshes.follow).toHaveBeenCalledWith(
      usersJobId,
      expect.any(Function),
    );
    view.chooseUnit('ou-students-high');
    expect(view.text('.selected-path')).toBe(`Selected: ${path}`);
    const settled = usersRefreshes.follow.mock.calls[0]?.[1];
    settled?.();
    await view.until(() => expect(api.of('org-units')).toHaveLength(2));
    await view.until(() =>
      expect(view.text('.selected-path')).toBe(`Selected: ${path}`),
    );
    expect(view.control('Review')!.disabled).toBe(false);
  });

  it.each([
    [
      'outside the access',
      400,
      { reason: 'destination-outside-scope', orgUnitPath: path },
      outsideRefusal,
    ],
    ['not found', 409, { reason: 'destination-not-found' }, notFoundRefusal],
  ] as const)(
    'returns to the destination for a preview refusal that is %s',
    async (_name, status, body, text) => {
      const { api, view } = await openMove();
      view.chooseUnit('ou-students-high');
      api.once.prepare = [() => Response.json(body, { status })];
      view.click('Review');
      await view.until(() =>
        expect(view.text('.move-step .action-note p')).toBe(text),
      );
      expect(view.root.querySelector('[role="alert"]')?.textContent).toContain(
        text,
      );
      // The choice clears, the tree reads again, and the selection stays.
      expect(view.root.querySelector('.selected-path')).toBeNull();
      expect(view.control('Review')!.disabled).toBe(true);
      expect(api.of('org-units')).toHaveLength(2);
      expect(view.texts('.export-actions button')).toEqual([
        'Cancel',
        'Review',
      ]);
      expect(view.text('.export-sub')).toBe('6 selected users');
      expect(view.root.querySelector('.step .phrase')).toBeNull();
      expect(view.texts('.step h3')).toEqual([]);
      expect(view.control('Retry')).toBeUndefined();
      expect(sessionStorage.length).toBe(0);
      expect(TestBed.inject(UserAccountConfirmationStore).pending()).toBeNull();
    },
  );

  it.each([
    [
      'outside the access',
      400,
      { reason: 'destination-outside-scope', orgUnitPath: path },
      outsideRefusal,
    ],
    ['not found', 409, { reason: 'destination-not-found' }, notFoundRefusal],
  ] as const)(
    'returns to the destination for a confirm refusal that is %s, and keeps no record',
    async (_name, status, body, text) => {
      const { api, view } = await openMove();
      api.targets = sixTargets();
      api.preview = { outside: 0 };
      view.chooseUnit('ou-students-high');
      view.click('Review');
      await view.review();
      api.once.confirm = [() => Response.json(body, { status })];
      view.click('Move 4 users');
      await view.until(() =>
        expect(view.text('.move-step .action-note p')).toBe(text),
      );
      expect(view.root.querySelector('.selected-path')).toBeNull();
      expect(view.control('Review')!.disabled).toBe(true);
      expect(api.of('org-units')).toHaveLength(2);
      expect(view.texts('.export-actions button')).toEqual([
        'Cancel',
        'Review',
      ]);
      expect(view.control('Retry')).toBeUndefined();
      expect(sessionStorage.length).toBe(0);
      expect(TestBed.inject(UserAccountConfirmationStore).pending()).toBeNull();
      // No preview is alive: a new Review sends a new preview.
      view.chooseUnit('ou-students-high');
      view.click('Review');
      await view.review();
      expect(api.of('prepare')).toHaveLength(2);
    },
  );

  it('names the orgUnitPath of a 400 preview refusal', async () => {
    const { api, view } = await openMove();
    view.chooseUnit('ou-students-high');
    api.once.prepare = [
      () =>
        Response.json(
          { reason: 'destination-outside-scope', orgUnitPath: '/Staff' },
          { status: 400 },
        ),
    ];
    view.click('Review');
    await view.until(() =>
      expect(view.text('.move-step .action-note p')).toBe(
        'You cannot move users to /Staff. Choose an organization unit in your access.',
      ),
    );
    expect(view.root.querySelector('.selected-path')).toBeNull();
    expect(view.control('Review')!.disabled).toBe(true);
    expect(api.of('org-units')).toHaveLength(2);
  });

  it('shows a destination refusal that arrived after Close at this step in the next dialog', async () => {
    const { api, open } = setup();
    const view = open('move-org-unit', 6);
    await view.tree();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    let answer: ((response: Response) => void) | null = null;
    api.once.confirm = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    view.click('Move 4 users');
    await vi.waitFor(() => expect(answer).not.toBeNull());
    view.click('Close');
    expect(view.closed).toHaveBeenCalledOnce();
    answer!(
      Response.json(
        { reason: 'destination-outside-scope', orgUnitPath: '/Staff' },
        { status: 400 },
      ),
    );
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountConfirmationStore).pending(),
      ).toMatchObject({
        phase: 'refused',
        refusal: 'destination-outside-scope',
        orgUnitPath: '/Staff',
      }),
    );
    const next = open('move-org-unit', 6);
    await next.until(() =>
      expect(next.text('.move-step .action-note p')).toBe(
        'You cannot move users to /Staff. Choose an organization unit in your access.',
      ),
    );
    expect(next.root.querySelector('.selected-path')).toBeNull();
    expect(next.control('Review')!.disabled).toBe(true);
    expect(next.texts('.export-actions button')).toEqual(['Cancel', 'Review']);
    expect(next.text('.export-sub')).toBe('6 selected users');
    expect(api.of('prepare')).toHaveLength(1);
    expect(api.of('org-units')).toHaveLength(2);
    expect(sessionStorage.length).toBe(0);
    expect(TestBed.inject(UserAccountConfirmationStore).pending()).toBeNull();
  });

  it('opens first for an unclear move confirm, and repeats it with Retry', async () => {
    const { api, view } = await openMove();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    api.once.confirm = [refusal(503, 'orchestration-unavailable')];
    view.click('Move 4 users');
    await view.until(() => expect(view.text('.action-note')).toBe(unclear));
    expect(view.text('h2')).toBe('Move to OU');
    expect(api.of('prepare')).toHaveLength(1);
    expect(view.texts('.export-actions button')).toEqual(['Close', 'Retry']);
    view.click('Retry');
    await view.results();
    expect(api.of('confirm')).toHaveLength(2);
  });

  it('closes when another person takes the tab at the destination step, and never shows the former tree', async () => {
    const { api, open, session } = setup();
    const view = open('move-org-unit', 6);
    await view.tree();
    session.set({ identity: kimPerson });
    await view.gone();
    expect(view.closed).toHaveBeenCalledOnce();
    expect(api.of('prepare')).toEqual([]);
    // The next person's dialog reads its own tree and waits for it.
    let release: () => void = () => undefined;
    api.held['org-units'] = new Promise<void>((resolve) => (release = resolve));
    const next = open('move-org-unit', 6);
    await next.until(() =>
      expect(next.text('.units-loading')).toBe('Loading organization units…'),
    );
    expect(next.root.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
    expect(next.root.querySelector('.selected-path')).toBeNull();
    expect(next.control('Review')!.disabled).toBe(true);
    release();
    await next.tree();
    expect(api.of('org-units')).toHaveLength(2);
  });

  it('closes once on Cancel, and not on the second click of a double click', async () => {
    const { view } = await openMove();
    const cancel = view.control('Cancel')!;
    cancel.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    expect(view.closed).not.toHaveBeenCalled();
    cancel.dispatchEvent(new MouseEvent('click', { detail: 1 }));
    expect(view.closed).toHaveBeenCalledOnce();
  });

  it('sends the attempted path on Try again after the tree renamed the chosen unit', async () => {
    const { api, open, usersRefreshes } = setup();
    const renamed = orgUnits.map((unit) =>
      unit.orgUnitId === 'ou-students-high'
        ? { ...unit, name: 'Renamed', orgUnitPath: '/Students/Renamed' }
        : unit,
    );
    api.once['org-units'] = [
      () => Response.json(tree({ stale: true, refreshJobId: usersJobId })),
    ];
    const view = open('move-org-unit', 6);
    await view.tree();
    view.chooseUnit('ou-students-high');
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    api.once.prepare = [refusal(503, 'orchestration-unavailable')];
    view.click('Review');
    await view.until(() =>
      expect(view.text('.action-note')).toBe(
        'Campus Commander could not prepare the preview. Try again.',
      ),
    );
    expect(view.texts('.export-actions button')).toEqual([
      'Cancel',
      'Try again',
    ]);
    // The stale refresh settles with the same writable id under a new path.
    api.once['org-units'] = [() => Response.json(tree({ orgUnits: renamed }))];
    usersRefreshes.follow.mock.calls[0]?.[1]?.();
    await view.until(() => expect(api.of('org-units')).toHaveLength(2));
    await view.until(() =>
      expect(
        TestBed.inject(UserAccountOrgUnitTreeStore)
          .units()
          ?.find((unit) => unit.id === 'ou-students-high')?.path,
      ).toBe('/Students/Renamed'),
    );
    view.click('Try again');
    await view.review();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('prepare')[1]!.body).toEqual({
      ...selection,
      action: 'move-org-unit',
      destination: path,
    });
  });

  it('sends the attempted path on Try again after a restored preview-expired confirmation', async () => {
    const { api, open } = setup();
    const view = open('move-org-unit', 6);
    await view.tree();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    let answer: ((response: Response) => void) | null = null;
    api.once.confirm = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    view.click('Move 4 users');
    await vi.waitFor(() => expect(answer).not.toBeNull());
    view.click('Close');
    expect(view.closed).toHaveBeenCalledOnce();
    answer!(Response.json({ reason: 'preview-expired' }, { status: 410 }));
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountConfirmationStore).pending(),
      ).toMatchObject({ phase: 'refused', refusal: 'preview-expired' }),
    );
    const next = open('move-org-unit', 6);
    await next.until(() =>
      expect(next.text('.action-note')).toBe(
        'The preview expired. Prepare a new preview.',
      ),
    );
    expect(next.texts('.export-actions button')).toEqual([
      'Cancel',
      'Try again',
    ]);
    expect(next.root.querySelector('[role="treeitem"]')).toBeNull();
    expect(api.of('org-units')).toHaveLength(1);
    next.click('Try again');
    await next.review();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('prepare')[1]!.body).toEqual({
      ...selection,
      action: 'move-org-unit',
      destination: path,
    });
  });

  it('keeps the new path and its digest after Back, another unit, and Review', async () => {
    const { api, view } = await openMove();
    api.targets = sixTargets();
    api.preview = { outside: 0 };
    view.chooseUnit('ou-students-high');
    view.click('Review');
    await view.review();
    view.click('Back');
    await view.until(() => expect(api.of('org-units')).toHaveLength(2));
    await view.tree();
    view.chooseUnit('ou-staff-high');
    expect(view.text('.selected-path')).toBe('Selected: /Staff/High School');
    api.preview = { outside: 0, digest: 'b'.repeat(64) };
    view.click('Review');
    await view.review();
    expect(api.of('prepare')).toHaveLength(2);
    expect(api.of('prepare')[1]!.body).toEqual({
      ...selection,
      action: 'move-org-unit',
      destination: '/Staff/High School',
    });
    view.click('Move 4 users');
    await view.results();
    expect(api.of('confirm')[0]!.body).toEqual({
      digest: 'b'.repeat(64),
      typedPhrase: null,
    });
  });

  it.each([
    [
      'outside the access',
      400,
      { reason: 'destination-outside-scope', orgUnitPath: '/Staff' },
      'You cannot move users to /Staff. Choose an organization unit in your access.',
      'destination-outside-scope',
    ],
    [
      'not found',
      409,
      { reason: 'destination-not-found' },
      `${path} is no longer in Google. Choose another organization unit.`,
      'destination-not-found',
    ],
  ] as const)(
    'shows a preview refusal that is %s after Close at the destination step in the next dialog, once',
    async (_name, status, body, text, reason) => {
      const { api, open } = setup();
      const view = open('move-org-unit', 6);
      await view.tree();
      view.chooseUnit('ou-students-high');
      let answer: ((response: Response) => void) | null = null;
      api.once.prepare = [
        () => new Promise<Response>((resolve) => (answer = resolve)),
      ];
      view.click('Review');
      await vi.waitFor(() => expect(answer).not.toBeNull());
      view.click('Close');
      expect(view.closed).toHaveBeenCalledOnce();
      answer!(Response.json(body, { status }));
      await vi.waitFor(() =>
        expect(
          TestBed.inject(UserAccountDestinationStore).pending(),
        ).toMatchObject({ refusal: reason }),
      );
      const next = open('move-org-unit', 6);
      await next.until(() =>
        expect(next.text('.move-step .action-note p')).toBe(text),
      );
      // The dead preview is not revived, the choice is cleared, and no Retry appears.
      expect(next.root.querySelector('.selected-path')).toBeNull();
      expect(next.control('Review')!.disabled).toBe(true);
      expect(next.texts('.export-actions button')).toEqual([
        'Cancel',
        'Review',
      ]);
      expect(next.text('.export-sub')).toBe('6 selected users');
      expect(next.texts('.step h3')).toEqual([]);
      expect(next.root.querySelector('.report-panel')).toBeNull();
      expect(next.control('Retry')).toBeUndefined();
      expect(api.of('prepare')).toHaveLength(1);
      expect(api.of('org-units')).toHaveLength(2);
      expect(sessionStorage.length).toBe(0);
      expect(TestBed.inject(UserAccountConfirmationStore).pending()).toBeNull();
      // Wait for the tree read of this dialog before the next open starts its own.
      await next.until(() =>
        expect(TestBed.inject(UserAccountOrgUnitTreeStore).loading()).toBe(
          false,
        ),
      );
      // The refusal shows once: the next open starts clean.
      const again = open('move-org-unit', 6);
      await again.until(() => expect(api.of('org-units')).toHaveLength(3));
      await again.until(() =>
        expect(TestBed.inject(UserAccountOrgUnitTreeStore).loading()).toBe(
          false,
        ),
      );
      await again.tree();
      expect(again.text('.move-step .action-note p')).toBe('');
      expect(again.root.querySelectorAll('[role="treeitem"]')).toHaveLength(5);
      expect(api.of('prepare')).toHaveLength(1);
    },
  );

  it('keeps a late preview refusal away from another person of the tab, and returns it to its owner', async () => {
    const { api, open, session } = setup();
    const view = open('move-org-unit', 6);
    await view.tree();
    view.chooseUnit('ou-students-high');
    let answer: ((response: Response) => void) | null = null;
    api.once.prepare = [
      () => new Promise<Response>((resolve) => (answer = resolve)),
    ];
    view.click('Review');
    await vi.waitFor(() => expect(answer).not.toBeNull());
    view.click('Close');
    // The answer arrives after another person took the tab over.
    session.set({ identity: kimPerson });
    answer!(
      Response.json(
        { reason: 'destination-outside-scope', orgUnitPath: '/Staff' },
        { status: 400 },
      ),
    );
    const kim = open('move-org-unit', 6);
    await kim.tree();
    expect(kim.text('.move-step .action-note p')).toBe('');
    expect(kim.root.querySelector('.selected-path')).toBeNull();
    session.set({ identity: person });
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountDestinationStore).pending(),
      ).not.toBeNull(),
    );
    const own = open('move-org-unit', 6);
    await own.until(() =>
      expect(own.text('.move-step .action-note p')).toBe(
        'You cannot move users to /Staff. Choose an organization unit in your access.',
      ),
    );
    expect(api.of('prepare')).toHaveLength(1);
  });

  it('drops a late preview refusal after a newer preview of the same person started', async () => {
    const { api, open } = setup();
    const first = open('move-org-unit', 6);
    await first.tree();
    first.chooseUnit('ou-students-high');
    let oldAnswer: ((response: Response) => void) | null = null;
    api.once.prepare = [
      () => new Promise<Response>((resolve) => (oldAnswer = resolve)),
    ];
    first.click('Review');
    await vi.waitFor(() => expect(oldAnswer).not.toBeNull());
    first.click('Close');
    expect(first.closed).toHaveBeenCalledOnce();

    const next = open('move-org-unit', 6);
    await next.tree();
    next.chooseUnit('ou-students-high');
    let newAnswer: ((response: Response) => void) | null = null;
    api.once.prepare = [
      () => new Promise<Response>((resolve) => (newAnswer = resolve)),
    ];
    next.click('Review');
    await vi.waitFor(() => expect(newAnswer).not.toBeNull());
    // The older preview refuses while the newer preview is in flight.
    oldAnswer!(
      Response.json(
        { reason: 'destination-outside-scope', orgUnitPath: '/Staff' },
        { status: 400 },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(next.text('.wait')).toBe('Preparing the preview…');
    // The newer preview succeeds; Back to the destination shows no stale alert.
    api.action = 'move-org-unit';
    api.destination = path;
    api.previews += 1;
    newAnswer!(Response.json(api.currentPreview()));
    await next.review();
    next.click('Back');
    await next.until(() => expect(api.of('org-units')).toHaveLength(3));
    await next.until(() =>
      expect(next.text('.move-step .action-note p')).toBe(''),
    );
    expect(next.text('.selected-path')).toBe(`Selected: ${path}`);
    expect(TestBed.inject(UserAccountDestinationStore).pending()).toBeNull();
  });
});
