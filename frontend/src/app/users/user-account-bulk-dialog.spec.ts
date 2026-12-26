import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import {
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userAccountFailureText,
  userAccountJobReceiptSchema,
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  userAccountPreviewSchema,
  userAccountTargetsPageSchema,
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
import {
  ACCOUNT_ACTIONS,
  type AccountBulkAction,
} from './user-account-messages';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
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
  'sign-out': ['sign-out-users', null, null],
  'require-password-change': ['require-password-change', null, null],
};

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
    orgUnitPath: '/Staff',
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
      reason: action === 'reactivate' ? 'already-active' : 'already-suspended',
      currentValue: newValue,
    }),
    ...Array.from({ length: 18 }, (_, index) => target(index + 6)),
  ];
}

type Route = 'prepare' | 'targets' | 'confirm' | 'job' | 'rows';

/** The account routes of the API. The merged contract parses each request and each answer. */
class Api {
  action: AccountBulkAction = 'suspend';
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
      destination: null,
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
    if (route === 'prepare') {
      const request = userAccountPreviewRequestSchema.parse(body);
      this.action = request.action as AccountBulkAction;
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
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: { session, interruptedPrincipalId, request: api.request },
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
  return { api, open, session, interruptedPrincipalId };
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
