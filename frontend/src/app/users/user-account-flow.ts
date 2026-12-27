import { Injectable, inject } from '@angular/core';
import {
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userAccountActionsSchema,
  userAccountJobReceiptSchema,
  userAccountPreviewSchema,
  userAccountTargetsPageSchema,
  type JobAccountRowsPage,
  type JobAccountRowView,
  type JobAction,
  type JobDetail,
  type UserAccountActionEntry,
  type UserAccountPreview,
  type UserAccountValue,
  type UserAccountTargetsPage,
  type UserAccountTargetView,
  type UserSelectionKey,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  ACCOUNT_ACTIONS,
  type AccountBulkAction,
  type AccountRefusal,
} from './user-account-messages';
import { BULK_PAGE_SIZE } from './user-attribute-bulk-flow';
import {
  USER_JOB_FOLLOW_READS,
  UserAttributeEditFlow,
  isTerminalJobStatus,
} from './user-attribute-edit-flow';
import { ATTRIBUTE_UNSETTLED_TEXT } from './user-attribute-edit-messages';

/** One frozen preview of an account action, of a selection or of one user. */
export type AccountPreview = UserAccountPreview & { action: AccountBulkAction };

/** The target of one account preview: the selection, or one user of the details page. */
export type AccountTarget = UserSelectionKey | { userId: string };

/** The actions of one user, or the answer that shows no button or the Retry button. */
export type AccountActionsOutcome =
  | { state: 'entries'; actions: readonly UserAccountActionEntry[] }
  | { state: 'none' }
  | { state: 'failed' };

export type AccountAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; refusal: AccountRefusal; orgUnitPath?: string };

/**
 * The answer of one confirm. A null refusal is no clear answer, so a job can exist. A final
 * refusal proves that this preview holds no job, also after an earlier confirm without a clear
 * answer. `orgUnitPath` is the destination of a 400 destination-outside-scope answer.
 */
export type AccountConfirmAnswer =
  | { ok: true; displayId: string }
  | {
      ok: false;
      refusal: AccountRefusal | null;
      final: boolean;
      orgUnitPath?: string;
    };

/** The end of one followed job. */
export type AccountJobEnd = JobDetail | 'running' | 'unreadable';

/** The outcome of one user from the one row of the job. */
export type AccountUserOutcome = 'succeeded' | 'failed' | 'unknown';

/** What one shared observation of an accepted job says. */
export type AccountJobRunState =
  | { readonly phase: 'running' }
  | {
      readonly phase: 'ended';
      readonly job: JobDetail;
      readonly outcome: AccountUserOutcome;
      readonly failureText: string | null;
      readonly userName: string | null;
    }
  | { readonly phase: 'rows-unavailable'; readonly job: JobDetail }
  | { readonly phase: 'job-unreadable' };

export type AccountJobRunListener = (state: AccountJobRunState) => void;

/** The job action of each account action (`api/src/app/jobs/jobs.ts:287`). */
const JOB_ACTION_OF: Readonly<Record<AccountBulkAction, JobAction>> = {
  suspend: 'suspend-users',
  reactivate: 'reactivate-users',
  'move-org-unit': 'move-users',
  'sign-out': 'sign-out-users',
  'require-password-change': 'require-password-change',
};

/** Whether a successful row names the value that the requested action writes. */
function confirmsChange(
  action: AccountBulkAction,
  destination: string | null,
  newValue: UserAccountValue,
): boolean {
  if (action === 'suspend') return newValue === true;
  if (action === 'reactivate') return newValue === false;
  if (action === 'move-org-unit')
    return typeof newValue === 'string' && newValue === destination;
  return newValue === null;
}

/**
 * One observation of one accepted job. The dialog and the details page share one run, so each job
 * has one reader while the page owns its user. The run stops when its last listener leaves or the
 * page cancels it. A row of another user never answers this user's result, and the job and its
 * successful row must name the requested change (S4-F3).
 */
export class AccountJobRun {
  private readonly listeners = new Set<AccountJobRunListener>();
  private state: AccountJobRunState = { phase: 'running' };
  private started = false;
  private stopped = false;
  private wake: (() => void) | null = null;
  /** A manual read of the result rows that is still on the way. */
  private rowsRead: Promise<void> | null = null;

  constructor(
    private readonly flow: UserAccountFlow,
    readonly userId: string,
    readonly displayId: string,
    readonly action: AccountBulkAction,
    /** The chosen destination of Move to OU, so a row of another unit never passes. */
    readonly destination: string | null = null,
    private readonly onStop: () => void = () => undefined,
  ) {}

  /** Whether a manual read of the result rows is still on the way. */
  get rowsPending(): boolean {
    return this.rowsRead !== null;
  }

  current(): AccountJobRunState {
    return this.state;
  }

  subscribe(listener: AccountJobRunListener): () => void {
    this.listeners.add(listener);
    if (this.state.phase !== 'running') listener(this.state);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.cancel();
    };
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.loop();
  }

  cancel(): void {
    if (!this.stopped) this.onStop();
    this.stopped = true;
    this.wake?.();
  }

  /** Read the row of the ended job again after a failed result read. */
  async retryRows(): Promise<void> {
    if (
      this.state.phase !== 'rows-unavailable' ||
      this.stopped ||
      this.rowsRead
    )
      return;
    const pending = this.readRows(this.state.job);
    this.rowsRead = pending;
    try {
      await pending;
    } finally {
      if (this.rowsRead === pending) this.rowsRead = null;
    }
  }

  private publish(state: AccountJobRunState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const answer = await this.flow.readAccountJob(this.displayId);
      if (this.stopped) return;
      if (answer === 'unreadable') {
        this.publish({ phase: 'job-unreadable' });
        return;
      }
      if (answer !== 'retry' && isTerminalJobStatus(answer.job.status)) {
        // A job of another action never declares this action's outcome.
        if (answer.job.action !== JOB_ACTION_OF[this.action]) {
          this.publish({ phase: 'job-unreadable' });
          return;
        }
        await this.readRows(answer.job);
        return;
      }
      await this.wait();
    }
  }

  private async readRows(job: JobDetail): Promise<void> {
    const page = await this.flow.readRows(this.displayId, 'all', null);
    if (this.stopped) return;
    const row =
      page?.rows.find((entry) => entry.userId === this.userId) ?? null;
    if (!row) {
      this.publish({ phase: 'rows-unavailable', job });
      return;
    }
    const outcome: AccountUserOutcome =
      row.outcome === 'succeeded'
        ? 'succeeded'
        : row.outcome === 'unknown' || row.outcome === 'pending'
          ? 'unknown'
          : 'failed';
    // A successful row must name the change that was requested. A row of another value or unit
    // is not a confirmation, so it reads as unconfirmed and sends nothing (S4-F3).
    const confirmed =
      outcome !== 'succeeded' ||
      confirmsChange(this.action, this.destination, row.newValue);
    this.publish({
      phase: 'ended',
      job,
      outcome: confirmed ? outcome : 'unknown',
      failureText: confirmed ? row.failureText : null,
      userName: row.userName || null,
    });
  }

  private wait(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, 1000);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }
}

/** The reasons of a 409 and a 422 answer (`api/src/app/users/user-account-previews.ts`). */
const REFUSALS = new Map<unknown, AccountRefusal>([
  ['selection-expired', 'selection-expired'],
  ['nothing-selected', 'nothing-selected'],
  ['selection-too-large', 'selection-too-large'],
  ['scope-changed', 'scope-changed'],
  // The session guard answers this before the route runs, when the new access did not load.
  ['access-reloaded', 'scope-changed'],
  // The destination refusals of Move to OU. The API answers them before the general 409 and 422 rules.
  ['destination-outside-scope', 'destination-outside-scope'],
  ['destination-not-found', 'destination-not-found'],
  ['preview-changed', 'preview-changed'],
  ['connection-required', 'not-connected'],
  ['connection-changed', 'not-connected'],
  ['phrase-mismatch', 'phrase-mismatch'],
  ['nothing-to-update', 'nothing-to-update'],
]);

/** The 409 reasons that the API answers only after it found no job of the preview. */
const NO_JOB_REASONS: ReadonlySet<unknown> = new Set([
  'preview-changed',
  'connection-changed',
  'destination-not-found',
]);

interface RawAnswer {
  /** The HTTP status, or 0 when no answer arrived. */
  status: number;
  body: unknown;
}

const reasonOf = ({ body }: RawAnswer): unknown =>
  (body as { reason?: unknown } | null)?.reason;

/** The destination of a 400 destination-outside-scope answer, when the body names one. */
const orgUnitPathOf = ({ body }: RawAnswer): string | undefined => {
  const value = (body as { orgUnitPath?: unknown } | null)?.orgUnitPath;
  return typeof value === 'string' && value.trim() ? value : undefined;
};

/** The refusal that one answer names, or null for an answer that names none. */
function refusalOf(answer: RawAnswer): AccountRefusal | null {
  const { status } = answer;
  // The destination refusals come before the general status rules.
  if (status === 400)
    return reasonOf(answer) === 'destination-outside-scope'
      ? 'destination-outside-scope'
      : null;
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 404) return 'unavailable';
  if (status === 410) return 'preview-expired';
  if (status !== 409 && status !== 422) return null;
  return (
    REFUSALS.get(reasonOf(answer)) ?? (status === 422 ? 'unavailable' : null)
  );
}

/** Whether one preview belongs to an account action that this app can show. */
export function isAccountPreview(
  preview: UserAccountPreview,
): preview is AccountPreview {
  return (
    (preview.source === 'selection' || preview.source === 'one-user') &&
    preview.action in ACCOUNT_ACTIONS
  );
}

/**
 * The requests of the bulk account actions (S4 design section 2). A preview request carries the
 * grid key of the selection, never a user ID.
 */
@Injectable({ providedIn: 'root' })
export class UserAccountFlow {
  private readonly auth = inject(AuthStore);
  private readonly jobs = inject(UserAttributeEditFlow);
  /** The one live observation of each accepted job, by user and display ID (S4-F3). */
  private readonly accountRuns = new Map<string, AccountJobRun>();

  /**
   * `GET /api/users/:userId/account-actions`. An empty list, a 403, or a 404 shows no button.
   * Any other failure shows the failed answer with its Retry button.
   */
  async actions(userId: string): Promise<AccountActionsOutcome> {
    const answer = await this.call(
      `/api/users/${encodeURIComponent(userId)}/account-actions`,
    );
    if (answer.status === 403 || answer.status === 404)
      return { state: 'none' };
    if (!ok(answer)) return { state: 'failed' };
    const parsed = userAccountActionsSchema.safeParse(answer.body);
    if (!parsed.success) return { state: 'failed' };
    if (parsed.data.actions.length === 0) return { state: 'none' };
    return { state: 'entries', actions: parsed.data.actions };
  }

  /**
   * `POST /api/users/account-previews`. A selection carries its grid key, never a user ID. One user
   * carries its user ID, never a grid key. A move carries the path of its chosen destination.
   */
  async prepare(
    target: AccountTarget,
    action: AccountBulkAction,
    destination: string | null = null,
  ): Promise<AccountAnswer<AccountPreview>> {
    const one = 'userId' in target;
    const answer = await this.call(
      '/api/users/account-previews',
      one
        ? {
            userId: target.userId,
            action,
            destination: action === 'move-org-unit' ? destination : null,
          }
        : {
            gridId: target.gridId,
            tabId: target.tabId,
            action,
            destination: action === 'move-org-unit' ? destination : null,
          },
    );
    const preview = ok(answer)
      ? userAccountPreviewSchema.safeParse(answer.body)
      : null;
    // A preview of another source or action never reaches the next step. A move answers the
    // destination that was asked for, never another one.
    const source = one ? 'one-user' : 'selection';
    const wanted = action === 'move-org-unit' ? destination : null;
    if (
      preview?.success &&
      isAccountPreview(preview.data) &&
      preview.data.source === source &&
      preview.data.action === action &&
      preview.data.destination === wanted
    )
      return { ok: true, value: preview.data };
    const refusal = refusalOf(answer) ?? 'unavailable';
    const orgUnitPath =
      refusal === 'destination-outside-scope'
        ? orgUnitPathOf(answer)
        : undefined;
    return {
      ok: false,
      refusal,
      ...(orgUnitPath ? { orgUnitPath } : {}),
    };
  }

  /** One page of the frozen rows of a preview. */
  async readTargets(
    previewId: string,
    view: UserAccountTargetView,
    cursor: string | null,
  ): Promise<AccountAnswer<UserAccountTargetsPage> | null> {
    const answer = await this.call(
      `/api/users/account-previews/${encodeURIComponent(previewId)}/targets?${pageQuery(view, cursor)}`,
    );
    const page = ok(answer)
      ? userAccountTargetsPageSchema.safeParse(answer.body)
      : null;
    if (page?.success) return { ok: true, value: page.data };
    const refusal = refusalOf(answer);
    // Null is a read that can succeed again. The preview stays.
    return refusal && { ok: false, refusal };
  }

  /** `POST .../{previewId}/confirm` with the digest and the typed word. */
  async confirm(
    { previewId, digest }: AccountPreview,
    typedPhrase: string | null,
  ): Promise<AccountConfirmAnswer> {
    const answer = await this.call(
      `/api/users/account-previews/${encodeURIComponent(previewId)}/confirm`,
      { digest, typedPhrase },
    );
    if (ok(answer)) {
      const receipt = userAccountJobReceiptSchema.safeParse(answer.body);
      return receipt.success
        ? { ok: true, displayId: receipt.data.displayId }
        : { ok: false, refusal: null, final: false };
    }
    // The API looks for the job of this preview before it answers one of these.
    const refusal = refusalOf(answer);
    const final =
      refusal === 'destination-outside-scope' ||
      answer.status === 410 ||
      answer.status === 422 ||
      (answer.status === 409 && NO_JOB_REASONS.has(reasonOf(answer)));
    const orgUnitPath =
      refusal === 'destination-outside-scope'
        ? orgUnitPathOf(answer)
        : undefined;
    return {
      ok: false,
      refusal,
      final,
      ...(orgUnitPath ? { orgUnitPath } : {}),
    };
  }

  /** One page of the job rows, or null when the read failed. */
  async readRows(
    displayId: string,
    view: JobAccountRowView,
    cursor: string | null,
  ): Promise<JobAccountRowsPage | null> {
    const answer = await this.call(
      `/api/jobs/${encodeURIComponent(displayId)}/account-rows?${pageQuery(view, cursor)}`,
    );
    const page = ok(answer)
      ? jobAccountRowsPageSchema.safeParse(answer.body)
      : null;
    return page?.success ? page.data : null;
  }

  /** Create or reuse the one shared observation of an accepted job of one user. */
  runAccountJob(
    userId: string,
    displayId: string,
    action: AccountBulkAction,
    destination: string | null = null,
  ): AccountJobRun {
    const key = `${userId}:${action}:${destination ?? ''}:${displayId}`;
    const existing = this.accountRuns.get(key);
    if (existing && existing.action === action) return existing;
    const run = new AccountJobRun(
      this,
      userId,
      displayId,
      action,
      destination,
      () => {
        if (this.accountRuns.get(key) === run) this.accountRuns.delete(key);
      },
    );
    this.accountRuns.set(key, run);
    return run;
  }

  /** `GET /api/jobs/{displayId}` for one followed account job. */
  async readAccountJob(
    displayId: string,
  ): Promise<{ readonly job: JobDetail } | 'retry' | 'unreadable'> {
    const answer = await this.call(
      `/api/jobs/${encodeURIComponent(displayId)}`,
    );
    if (answer.status === 0 || answer.status >= 500) return 'retry';
    if (answer.status < 200 || answer.status >= 300) return 'unreadable';
    const job = jobDetailSchema.safeParse(answer.body);
    return job.success ? { job: job.data } : 'unreadable';
  }

  /** Follow one job to its end, in the shared poll of each user write job. */
  async follow(
    displayId: string,
    cancelled: () => boolean,
  ): Promise<AccountJobEnd> {
    const job = await this.jobs.waitForJob(
      displayId,
      USER_JOB_FOLLOW_READS,
      1000,
      cancelled,
      'grid',
    );
    if (job.ok) return job.value;
    return job.message === ATTRIBUTE_UNSETTLED_TEXT ? 'running' : 'unreadable';
  }

  private async call(path: string, body?: unknown): Promise<RawAnswer> {
    try {
      const response = await this.auth.request(path, body);
      return {
        status: response.status,
        body: await response.json().catch(() => null),
      };
    } catch {
      return { status: 0, body: null };
    }
  }
}

const ok = ({ status }: RawAnswer) => status >= 200 && status < 300;

function pageQuery(view: string, cursor: string | null): URLSearchParams {
  const query = new URLSearchParams({ view, limit: String(BULK_PAGE_SIZE) });
  if (cursor) query.set('cursor', cursor);
  return query;
}
