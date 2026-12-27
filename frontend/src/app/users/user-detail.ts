import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatMenuModule, MatMenuTrigger } from '@angular/material/menu';
import type {
  UserAccountActionEntry,
  UserDetail,
} from '@campus/application-contracts';
import { covered } from '../access-scope/asset-coverage';
import { AuthStore } from '../auth.store';
import { EntityJobHistory } from '../audit/entity-job-history';
import { auditReadable } from '../audit/audit-fields';
import { UsersStore } from './users.store';
import {
  ADMIN_ROLE_LABELS,
  STATUS_LABELS,
  TWO_STEP_LABELS,
  adminRoleValue,
  statusValue,
  suspensionReasonText,
  twoStepValue,
  userName,
} from './user-fields';
import {
  rawAttributeSections,
  userAttributeSections,
} from './user-attribute-sections';
import {
  ATTRIBUTE_EDIT_LABEL,
  ATTRIBUTE_FAILED_TEXT,
  ATTRIBUTE_JOB_SEPARATOR,
  ATTRIBUTE_PARTIAL_TEXT,
  ATTRIBUTE_REVIEW_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
  attributeSavedText,
} from './user-attribute-edit-messages';
import {
  UserAttributeEditor,
  type UserAttributeSaveResult,
} from './user-attribute-editor';
import { UserAttributeConfirmationStore } from './user-attribute-confirmation';
import {
  UserAttributeEditFlow,
  attributeJobOutcome,
  isTerminalJobStatus,
  type AttributeSaveOutcome,
} from './user-attribute-edit-flow';
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_ACTIONS_FAILED_TEXT,
  ACCOUNT_ACTIONS_LABEL,
  ACCOUNT_USER_ACTIONS,
  accountEntryReason,
  accountSavedText,
  type AccountBulkAction,
} from './user-account-messages';
import {
  UserAccountFlow,
  type AccountJobRun,
  type AccountUserOutcome,
} from './user-account-flow';
import { UserAccountConfirmationStore } from './user-account-confirmation.store';
import {
  UserAccountUserDialog,
  type AccountUserAccepted,
  type AccountUserResult,
} from './user-account-user-dialog';
import { UserPasswordResetDialog } from './user-password-reset-dialog';
import {
  RESET_PASSWORD_ENTRY_LABEL,
  RESET_PASSWORD_ENTRY_SUPPORT,
} from './user-password-reset-messages';

/** What the page shows, from the directory status and the record read (A section 11). */
type DetailView =
  | 'loading'
  | 'error'
  | 'connection'
  | 'offline'
  | 'denied'
  | 'failed'
  | 'missing'
  | 'ready';

/** The record read, from the directory status and the last answer. */
type DetailStatus =
  | 'loading'
  | 'ready'
  | 'missing'
  | 'offline'
  | 'denied'
  | 'failed';

/** The age of one observation, for the stale and removed states (UI-06). */
export function readAge(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** One entry of the Actions menu. The server answer decides its presence, order, and refusal. */
type AccountMenuAction = AccountBulkAction | 'reset-password';

interface AccountMenuEntry {
  readonly action: AccountMenuAction;
  readonly label: string;
  /** The support line of Require password change or Reset password, or the reason of a refused entry. */
  readonly support: string | null;
  readonly disabled: boolean;
}

/** The account actions answer of the user of the route. */
type AccountActionsState =
  | {
      readonly userId: string;
      readonly kind: 'entries';
      readonly entries: readonly UserAccountActionEntry[];
    }
  | { readonly userId: string; readonly kind: 'none' }
  | { readonly userId: string; readonly kind: 'failed' };

type AccountSavedOutcome = AccountUserOutcome | 'running';

/** The saved line of the Account card, for one user and one job. */
interface AccountSavedState {
  readonly userId: string;
  readonly action: AccountBulkAction;
  readonly displayId: string;
  readonly outcome: AccountSavedOutcome;
}

/** The user dialog that the page renders for the user on screen. */
interface AccountDialogTarget {
  readonly userId: string;
  readonly action: AccountBulkAction;
}

/** The observations of one opened account action. */
interface AccountContext {
  readonly seq: number;
  readonly userId: string;
  readonly takeover: () => boolean;
}

/** One accepted account job that the page follows. The dialog shares its one reader. */
interface AccountJobRecord {
  readonly userId: string;
  readonly action: AccountBulkAction;
  readonly displayId: string;
  readonly seq: number;
  readonly run: AccountJobRun;
  readonly epoch: number;
  unsubscribe: () => void;
  finished: boolean;
}

/**
 * The user details page (A section 9). It reads the cached record, shows the Account,
 * Organization, and read-only Custom attributes cards, and walks the filtered order
 * with Next user (A section 4).
 */
@Component({
  selector: 'app-user-detail',
  imports: [
    DatePipe,
    RouterLink,
    MatButtonModule,
    MatMenuModule,
    UserAttributeEditor,
    EntityJobHistory,
    UserAccountUserDialog,
    UserPasswordResetDialog,
  ],
  templateUrl: './user-detail.html',
  styleUrl: './user-detail.css',
})
export class UserDetailPage {
  readonly userId = input.required<string>();
  protected readonly store = inject(UsersStore);
  private readonly router = inject(Router);
  protected readonly user = signal<UserDetail | null>(null);
  /** The user of the record on screen. A replacement read keeps the previous record visible. */
  protected readonly displayedUserId = computed(
    () => this.user()?.userId ?? null,
  );
  protected readonly busy = signal(false);
  private readonly status = signal<DetailStatus>('loading');
  protected readonly view = computed<DetailView>(() => {
    if (this.store.statusError()) return 'error';
    if (!this.store.syncLoaded()) return 'loading';
    if (!this.store.sync()) return 'connection';
    return this.status();
  });
  /** Next user walks the cursor of the filtered order, not the return anchor (A section 4). */
  protected readonly hasNext = computed(() => {
    const cursor = this.store.cursor();
    const matching = this.store.page()?.matching ?? null;
    return (
      cursor !== null &&
      cursor.userId === this.userId() &&
      matching !== null &&
      cursor.index + 1 < matching
    );
  });
  /**
   * The card sections. A failed category read shows the raw category and attribute
   * keys beside the scope message (A section 11, "Missing Google scope").
   */
  protected readonly sections = computed(() => {
    const current = this.user();
    if (!current) return [];
    const categories = this.store.categories();
    return categories
      ? userAttributeSections(categories.categories, current.customSchemas)
      : rawAttributeSections(current.customSchemas);
  });
  protected readonly relative = readAge;
  /** The one Edit control and the saved-line separator of the card (compositions 4 and 13). */
  protected readonly editLabel = ATTRIBUTE_EDIT_LABEL;
  protected readonly jobSeparator = ATTRIBUTE_JOB_SEPARATOR;
  protected readonly ACCOUNT_ACTIONS_LABEL = ACCOUNT_ACTIONS_LABEL;
  protected readonly ACCOUNT_ACTIONS_FAILED_TEXT = ACCOUNT_ACTIONS_FAILED_TEXT;
  private readonly auth = inject(AuthStore);
  /** The card form edits every attribute of this user at once, and one save makes one job. */
  protected readonly editing = signal(false);
  /** The user whose card opened the form. A route change closes the form (R1-A). */
  protected readonly editingUserId = signal<string | null>(null);
  /**
   * The form is open on the card that is on screen and on the current route. A replacement
   * read keeps the previous record visible, so the route alone cannot name the owner (R2-A).
   */
  protected readonly editingThisCard = computed(
    () =>
      this.editing() &&
      this.editingUserId() !== null &&
      this.editingUserId() === this.displayedUserId() &&
      this.editingUserId() === this.userId(),
  );
  protected readonly saved = signal<UserAttributeSaveResult | null>(null);
  private readonly savedUserId = signal<string | null>(null);
  private readonly editFlow = inject(UserAttributeEditFlow);
  private readonly confirmations = inject(UserAttributeConfirmationStore);
  /** The account action list, saved line, and dialog of the user of the route. */
  private readonly accountFlow = inject(UserAccountFlow);
  private readonly accountConfirmations = inject(UserAccountConfirmationStore);
  protected readonly accountMenuOpen = signal(false);
  protected readonly accountDialog = signal<AccountDialogTarget | null>(null);
  /** The reset password dialog of one user (S4-F4). It holds its password only in its own component. */
  protected readonly resetDialog = signal<{ readonly userId: string } | null>(
    null,
  );
  private readonly actionsButton = viewChild('actionsButton', {
    read: ElementRef,
  });
  private readonly actionsTrigger = viewChild<MatMenuTrigger>('actionsTrigger');
  private readonly accountActions = signal<AccountActionsState | null>(null);
  /** Bumps per actions read, so only the newest answer publishes. */
  private accountActionsReads = 0;
  private readonly accountSaved = signal<AccountSavedState | null>(null);
  /** The opened action whose job the page can follow after the dialog closes. */
  private readonly accountContext = signal<AccountContext | null>(null);
  private accountSequence = 0;
  /** The sequence that owns the saved line. A job of an older action never replaces it. */
  private savedLineSeq = 0;
  /** Bumps when the user, the person, or the page ends. Answers of an older epoch change nothing. */
  private accountEpoch = 0;
  /** The one observation of each accepted job of the user on screen, by display ID. */
  private readonly accountJobs = new Map<string, AccountJobRecord>();
  /** The job whose dialog is open now. The dialog shows its own failures and Retry. */
  private dialogRun: AccountJobRun | null = null;
  private accountPerson: string | null = null;
  /** Focus returns to Actions when the record comes back after a failed read hid the dialog. */
  private readonly refocusActions = signal(false);
  /** Bumps per record read, so an older record answer never replaces a newer one. */
  private detailReads = 0;
  /** The Actions menu of the server answer, with Reset password last (S4-F4). */
  protected readonly accountMenuEntries = computed<readonly AccountMenuEntry[]>(
    () => {
      const state = this.accountActions();
      if (
        state?.kind !== 'entries' ||
        state.userId !== this.userId() ||
        state.userId !== this.displayedUserId()
      )
        return [];
      const entries: AccountMenuEntry[] = [];
      for (const entry of state.entries) {
        const action: AccountMenuAction = entry.action;
        const refusal = entry.refusal;
        const label =
          action === 'reset-password'
            ? RESET_PASSWORD_ENTRY_LABEL
            : ACCOUNT_ACTIONS[action].label;
        const support = refusal
          ? accountEntryReason(refusal)
          : action === 'reset-password'
            ? RESET_PASSWORD_ENTRY_SUPPORT
            : ACCOUNT_USER_ACTIONS[action].support;
        entries.push({
          action,
          label,
          support,
          disabled: refusal !== null,
        });
      }
      return entries;
    },
  );
  /** The actions list failed in a way that the Retry button can answer. */
  protected readonly accountActionsFailed = computed(() => {
    const state = this.accountActions();
    return (
      state?.kind === 'failed' &&
      state.userId === this.userId() &&
      state.userId === this.displayedUserId()
    );
  });
  /** The saved line of the Account card, with the job link and its tone. */
  protected readonly accountSavedLine = computed(() => {
    const saved = this.accountSaved();
    if (
      !saved ||
      saved.userId !== this.userId() ||
      saved.userId !== this.displayedUserId()
    )
      return null;
    return {
      outcome: saved.outcome,
      text: accountSavedText(saved.action, saved.outcome),
      displayId: saved.displayId,
      icon:
        saved.outcome === 'succeeded'
          ? 'check_circle'
          : saved.outcome === 'unknown'
            ? 'info'
            : 'error',
      tone:
        saved.outcome === 'succeeded'
          ? 'success'
          : saved.outcome === 'unknown'
            ? 'warning'
            : 'error',
    };
  });
  /**
   * The accepted receipts whose job reads continue after the editor closed (R2-C, R4-A).
   * A token lets one owner take observation over from another without two readers.
   */
  private readonly following = new Map<
    string,
    { result: UserAttributeSaveResult; token: number }
  >();
  private followSequence = 0;
  protected readonly categories = computed(
    () => this.store.categories()?.categories ?? [],
  );
  /** A person without coverage of `users:write` sees no Edit button (design K25, S2-F2). */
  protected readonly canEdit = computed(() => {
    const sync = this.store.sync();
    return (
      sync !== null &&
      this.store.categories() !== null &&
      // The card on screen must be the user of the route, so a held replacement read never
      // opens a form whose target differs from the heading (R2-A).
      this.displayedUserId() === this.userId() &&
      covered(this.auth, 'users:write')
    );
  });
  /** The Job history section needs `audit:read` at platform scope (card 16, Build ruling 1). */
  protected readonly auditReadable = computed(() => auditReadable(this.auth));
  /** The saved line of composition 13, with the job ID as a secondary link. */
  protected readonly savedLine = computed(() => {
    const result = this.saved();
    if (
      !result ||
      this.savedUserId() !== this.userId() ||
      this.savedUserId() !== this.displayedUserId()
    )
      return null;
    const text =
      result.outcome === 'saved'
        ? attributeSavedText(result.attributeNames)
        : result.outcome === 'partial'
          ? ATTRIBUTE_PARTIAL_TEXT
          : result.outcome === 'unknown'
            ? ATTRIBUTE_REVIEW_TEXT
            : result.outcome === 'unsettled'
              ? ATTRIBUTE_UNSETTLED_TEXT
              : ATTRIBUTE_FAILED_TEXT;
    return { outcome: result.outcome, text, displayId: result.displayId };
  });
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly editButton = viewChild('editButton', { read: ElementRef });
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  /** The page starts focus at its heading once, when the first state replaces the skeleton. */
  private placed = false;
  /** Bumps per Next user request, so only the last request may navigate (R2). */
  private nextSequence = 0;
  /** The page ended. A read or a neighbor answer that lands later changes nothing. */
  private leaving = false;

  constructor() {
    this.accountPerson = this.accountConfirmations.person();
    effect(() => {
      const id = this.userId();
      untracked(() => {
        // A draft, a result, and a pending callback belong to the user whose card opened
        // them. A route change closes the form instead of moving its state (R1-A).
        if (this.editingUserId() !== id) {
          this.editing.set(false);
          this.editingUserId.set(null);
        }
        if (this.savedUserId() !== id) this.saved.set(null);
        // The account dialog, its result, and its job reads belong to the user of the route.
        this.actionsTrigger()?.closeMenu();
        this.accountMenuOpen.set(false);
        this.accountDialog.set(null);
        this.resetDialog.set(null);
        this.accountContext.set(null);
        this.accountSaved.set(null);
        this.dialogRun = null;
        this.accountEpoch++;
        this.accountSequence++;
        this.savedLineSeq = 0;
        this.stopAccountJobs();
        void this.load(id);
      });
    });
    // A replacement read keeps the previous record visible. A form for that record closes
    // when another record takes its place, so the editor owner and the heading stay aligned
    // (R2-A).
    effect(() => {
      const displayed = this.displayedUserId();
      untracked(() => {
        const owner = this.editingUserId();
        if (
          this.editing() &&
          owner !== null &&
          displayed !== null &&
          owner !== displayed
        ) {
          this.editing.set(false);
          this.editingUserId.set(null);
        }
      });
    });
    // The grid hands over with a link that leaves the page, so focus continues at the
    // heading of the state that replaces the skeleton (UI-09).
    effect(() => {
      const view = this.view();
      this.user();
      if (this.placed || view === 'loading') return;
      this.placed = true;
      afterNextRender(() => this.heading()?.nativeElement.focus(), {
        injector: this.injector,
      });
    });
    // A person who takes this tab over without a reload sees none of the account action state
    // of the former person. The open dialog closes, and the list is read for the new person.
    effect(() => {
      const person = this.accountConfirmations.person();
      untracked(() => {
        if (person === this.accountPerson) return;
        const hadDialog =
          this.accountDialog() !== null || this.resetDialog() !== null;
        this.abandonAccountOwner(hadDialog);
      });
    });
    // The dialog can no longer show over a record that left the screen. When the record returns,
    // the focused Actions button carries the dialog's result (UI-09, S4-F3).
    effect(() => {
      const view = this.view();
      const displayed = this.displayedUserId();
      const userId = this.userId();
      if (!this.refocusActions()) return;
      if (view !== 'ready' || displayed !== userId) return;
      untracked(() => {
        this.refocusActions.set(false);
        this.focusAccountActions();
      });
    });
    // A confirm that had no clear answer can become accepted after the dialog closed. The page
    // then names the running job and follows it, also for this user alone.
    effect(() => {
      const userId = this.userId();
      const record = this.accountConfirmations.pendingFor(userId);
      const dialogOpen =
        this.accountDialog() !== null || this.resetDialog() !== null;
      const displayed = this.displayedUserId();
      untracked(() => {
        if (dialogOpen || this.leaving || displayed !== userId) return;
        if (record?.phase !== 'accepted') return;
        if (
          this.accountJobs.has(
            this.jobKey(record.preview.action, record.displayId),
          )
        )
          return;
        const seq = ++this.accountSequence;
        this.savedLineSeq = seq;
        // The page took the accepted job over after Close. The card names the running job at
        // once, then shows its outcome when the job ends (S4-F3).
        this.accountSaved.set({
          userId,
          action: record.preview.action,
          displayId: record.displayId,
          outcome: 'running',
        });
        this.watchAccountJob(
          userId,
          record.displayId,
          record.preview.action,
          seq,
          this.accountFlow.runAccountJob(
            userId,
            record.displayId,
            record.preview.action,
            record.preview.destination ?? null,
          ),
        );
      });
    });
    // A menu whose entries leave (another route, a failed list read) closes at once.
    effect(() => {
      const entries = this.accountMenuEntries();
      untracked(() => {
        if (!entries.length && this.accountMenuOpen()) {
          this.actionsTrigger()?.closeMenu();
          this.accountMenuOpen.set(false);
        }
      });
    });
    // Back to users, browser Back, and shell navigation all end this page. A deferred
    // Next answer must not navigate after that (R2).
    this.destroyRef.onDestroy(() => {
      this.leaving = true;
      this.nextSequence++;
      this.accountSequence++;
      this.accountEpoch++;
      this.accountContext.set(null);
      this.dialogRun = null;
      this.stopAccountJobs();
      this.accountDialog.set(null);
      this.resetDialog.set(null);
    });
  }

  private async load(id: string): Promise<void> {
    // A direct link opens without the Users page, so the status and the categories read here.
    if (!this.store.sync() && !this.store.syncLoaded())
      void this.store.loadSync();
    if (!this.store.categories() && !this.store.categoriesError())
      void this.store.loadCategories();
    // The Actions menu comes from the same read of the record (S4-F3).
    void this.loadActions(id);
    // Keep the current user visible while the next one loads, so focus stays on Next user.
    if (!this.user()) this.status.set('loading');
    this.busy.set(true);
    const read = ++this.detailReads;
    const answer = await this.store.user(id);
    // A later route owns the page, a newer read supersedes this answer, or the answer belongs
    // to the person who left (R1). An old answer never replaces a newer card (S4-F3).
    if (this.userId() !== id || answer.kind === 'stale') return;
    if (read !== this.detailReads) return;
    this.busy.set(false);
    if (answer.kind === 'user') {
      this.user.set(answer.user);
      this.status.set('ready');
      return;
    }
    // A failed read is not a missing record. Each answer keeps its own state (R5).
    this.user.set(null);
    this.status.set(answer.kind);
    // The dialog can no longer name the card on screen. Its target leaves, and the page keeps
    // following any accepted job alone so the result returns with the record (S4-F3).
    this.dismissAccountDialogForLostView(id);
  }

  /**
   * The record of its user left the card after a read failed. The dialog target leaves with the
   * card, while the page keeps the one reader of an unfinished job and names the running job. On
   * return the card shows the running line or the outcome, never a fresh confirm (S4-F3).
   */
  private dismissAccountDialogForLostView(id: string): void {
    const reset = this.resetDialog();
    if (reset && reset.userId === id && reset.userId === this.userId()) {
      this.resetDialog.set(null);
      this.refocusActions.set(true);
    }
    const target = this.accountDialog();
    if (!target || target.userId !== id || target.userId !== this.userId())
      return;
    const run = this.dialogRun;
    this.accountDialog.set(null);
    this.dialogRun = null;
    this.refocusActions.set(true);
    const record = run
      ? (this.accountJobs.get(this.jobKey(run.action, run.displayId)) ?? null)
      : null;
    if (!record || record.finished || !this.ownsAccountRecord(record)) return;
    const state = record.run.current();
    if (
      state.phase === 'running' ||
      (state.phase === 'rows-unavailable' && record.run.rowsPending)
    ) {
      if (record.seq >= this.savedLineSeq) {
        this.savedLineSeq = record.seq;
        this.accountSaved.set({
          userId: record.userId,
          action: record.action,
          displayId: record.displayId,
          outcome: 'running',
        });
      }
      return;
    }
    if (state.phase === 'ended') {
      this.finishAccountJob(record, state.outcome);
      return;
    }
    this.accountConfirmations.settle(record.displayId, record.userId);
    this.finishAccountJob(record, 'unknown');
  }

  protected retry(): void {
    void this.load(this.userId());
  }

  /** A failed status read retries through the store, then the page reads its record again. */
  protected retryStatus(): void {
    void this.store.loadSync().then(() => this.load(this.userId()));
  }

  /** Read the Actions menu of one user. An answer for an earlier user changes nothing. */
  private async loadActions(id: string): Promise<void> {
    const read = ++this.accountActionsReads;
    const answer = await this.accountFlow.actions(id);
    if (this.leaving || read !== this.accountActionsReads) return;
    if (this.userId() !== id) return;
    if (answer.state === 'entries')
      this.accountActions.set({
        userId: id,
        kind: 'entries',
        entries: answer.actions,
      });
    else this.accountActions.set({ userId: id, kind: answer.state });
  }

  /** Read a failed Actions list again. */
  protected retryActions(): void {
    if (this.leaving) return;
    void this.loadActions(this.userId());
  }

  /** Open the dialog of one entry for the user on screen. */
  protected openAccountAction(action: AccountMenuAction): void {
    const current = this.user();
    if (
      !current ||
      current.userId !== this.userId() ||
      current.userId !== this.displayedUserId()
    )
      return;
    this.accountMenuOpen.set(false);
    // A settled job of an earlier action keeps nothing to follow.
    this.releaseFinishedAccountJobs();
    this.accountSequence++;
    // The saved line leaves with the next action. A job of an earlier action never replaces it.
    this.savedLineSeq = this.accountSequence;
    this.accountSaved.set(null);
    if (action === 'reset-password') {
      this.accountDialog.set(null);
      this.accountContext.set(null);
      this.dialogRun = null;
      this.resetDialog.set({ userId: current.userId });
      return;
    }
    this.resetDialog.set(null);
    this.accountContext.set({
      seq: this.accountSequence,
      userId: current.userId,
      takeover: this.accountConfirmations.takeover(),
    });
    this.accountDialog.set({ userId: current.userId, action });
  }

  /** The reset dialog closed. Its own component has already cleared the password. */
  protected resetDialogClosed(): void {
    const target = this.resetDialog();
    if (!target) return;
    this.resetDialog.set(null);
    if (this.leaving || this.userId() !== target.userId) return;
    if (this.accountConfirmations.person() !== this.accountPerson) {
      this.abandonAccountOwner(true);
      return;
    }
    if (!this.auth.interrupted()) void this.loadActions(target.userId);
    this.focusAccountActions();
  }

  /** The dialog follows a job of this user. The page shares its one reader. */
  protected accountAccepted(event: AccountUserAccepted): void {
    const context = this.accountContext();
    if (
      !context ||
      context.userId !== event.userId ||
      context.takeover() ||
      event.run.userId !== event.userId ||
      event.run.displayId !== event.displayId ||
      event.run.action !== event.action ||
      this.userId() !== event.userId ||
      this.displayedUserId() !== event.userId ||
      this.leaving
    )
      return;
    this.dialogRun = event.run;
    const existing = this.accountJobs.get(
      this.jobKey(event.action, event.displayId),
    );
    if (existing?.run === event.run && !existing.finished) return;
    if (existing) this.releaseAccountJob(existing);
    this.watchAccountJob(
      event.userId,
      event.displayId,
      event.action,
      context.seq,
      event.run,
    );
  }

  /** The one row of the job ended. The card shows its saved line and reads the record again. */
  protected accountResult(event: AccountUserResult): void {
    const record = this.accountJobs.get(
      this.jobKey(event.action, event.displayId),
    );
    if (
      !record ||
      record.userId !== event.userId ||
      record.action !== event.action
    )
      return;
    this.finishAccountJob(record, event.outcome);
  }

  /** The dialog closed. Focus returns to Actions, and a running job moves to the page. */
  protected accountDialogClosed(): void {
    const target = this.accountDialog();
    if (!target) return;
    const context = this.accountContext();
    this.accountDialog.set(null);
    // A route change owns its cleanup, and a person change closes without focusing for the
    // former person's dialog.
    if (this.leaving || this.userId() !== target.userId) return;
    if (
      context?.takeover() ||
      this.accountConfirmations.person() !== this.accountPerson
    ) {
      this.abandonAccountOwner(true);
      return;
    }
    const run = this.dialogRun;
    this.dialogRun = null;
    const record = run
      ? (this.accountJobs.get(this.jobKey(run.action, run.displayId)) ?? null)
      : null;
    if (record && !record.finished && this.ownsAccountRecord(record)) {
      const state = record.run.current();
      if (
        state.phase === 'running' ||
        (state.phase === 'rows-unavailable' && record.run.rowsPending)
      ) {
        if (record.seq >= this.savedLineSeq) {
          this.savedLineSeq = record.seq;
          this.accountSaved.set({
            userId: record.userId,
            action: record.action,
            displayId: record.displayId,
            outcome: 'running',
          });
        }
      } else if (state.phase === 'ended') {
        this.finishAccountJob(record, state.outcome);
      } else {
        this.accountConfirmations.settle(record.displayId, record.userId);
        this.finishAccountJob(record, 'unknown');
      }
    }
    void this.loadActions(target.userId);
    this.focusAccountActions();
  }

  /**
   * Another person took the tab over without a reload. The dialog closes, the former person's
   * job reads stop, and the new person gets a fresh list. The former person's confirmation
   * stays in the store for that person.
   */
  private abandonAccountOwner(focus: boolean): void {
    this.actionsTrigger()?.closeMenu();
    this.accountMenuOpen.set(false);
    this.accountDialog.set(null);
    this.resetDialog.set(null);
    this.accountContext.set(null);
    this.accountSaved.set(null);
    this.accountActions.set(null);
    this.dialogRun = null;
    this.accountSequence++;
    this.savedLineSeq = 0;
    this.accountEpoch++;
    this.stopAccountJobs();
    this.accountPerson = this.accountConfirmations.person();
    if (this.leaving) return;
    // The former person's record and Actions leave the screen before the replacement reads
    // render. While the new person's answers are pending, the page shows no prior record or
    // menu. The load that follows supersedes any earlier detail and Actions read.
    this.user.set(null);
    this.status.set('loading');
    // The new person reads the record, its Actions, and a status or categories that the
    // directory store reset for the new person (S4-F3).
    void this.load(this.userId());
    if (focus) this.focusAccountActions();
  }

  /** Whether this page still owns the job: same user, same person, and the page is open. */
  private ownsAccountRecord(record: AccountJobRecord): boolean {
    return (
      !this.leaving &&
      record.epoch === this.accountEpoch &&
      this.userId() === record.userId
    );
  }

  /** Stop every job reader of this page. The dialog shares the same runs. */
  private stopAccountJobs(): void {
    for (const record of this.accountJobs.values()) {
      record.unsubscribe();
      record.run.cancel();
    }
    this.accountJobs.clear();
  }

  /** Stop one job reader and forget it. */
  private releaseAccountJob(record: AccountJobRecord): void {
    record.unsubscribe();
    record.run.cancel();
    this.accountJobs.delete(this.jobKey(record.action, record.displayId));
  }

  /** Stop the readers of the jobs that already ended. A new action starts fresh readers. */
  private releaseFinishedAccountJobs(): void {
    for (const record of [...this.accountJobs.values()]) {
      if (record.finished) this.releaseAccountJob(record);
    }
  }

  /** The map key of one action's job. The display ID alone is not unique in fixtures. */
  private jobKey(action: AccountBulkAction, displayId: string): string {
    return `${action}:${displayId}`;
  }

  /** Attach the page as a listener of one job run. The run has one reader for all listeners. */
  private watchAccountJob(
    userId: string,
    displayId: string,
    action: AccountBulkAction,
    seq: number,
    run: AccountJobRun,
  ): AccountJobRecord {
    const record: AccountJobRecord = {
      userId,
      action,
      displayId,
      seq,
      run,
      epoch: this.accountEpoch,
      unsubscribe: () => undefined,
      finished: false,
    };
    record.unsubscribe = run.subscribe((state) =>
      this.accountRunState(record, state),
    );
    this.accountJobs.set(this.jobKey(action, displayId), record);
    run.start();
    return record;
  }

  /** Handle the shared job state while the dialog is closed or after it closes. */
  private accountRunState(
    record: AccountJobRecord,
    state: ReturnType<AccountJobRun['current']>,
  ): void {
    if (!this.ownsAccountRecord(record)) return;
    if (state.phase === 'running') return;
    // The receipt proves the job, so the store drops it before the result of the row.
    this.accountConfirmations.settle(record.displayId, record.userId);
    if (state.phase === 'ended') {
      this.finishAccountJob(record, state.outcome);
      return;
    }
    // The open dialog shows its own failure and Retry. After it closes, an unreadable result
    // stays unconfirmed: the job exists, but this page never saw its row (S4-F3).
    if (this.dialogRun === record.run && this.accountDialog() !== null) return;
    this.finishAccountJob(record, 'unknown');
  }

  private finishAccountJob(
    record: AccountJobRecord,
    outcome: AccountUserOutcome,
  ): void {
    if (record.finished) return;
    if (!this.ownsAccountRecord(record)) return;
    record.finished = true;
    if (record.seq >= this.savedLineSeq) {
      this.savedLineSeq = record.seq;
      this.accountSaved.set({
        userId: record.userId,
        action: record.action,
        displayId: record.displayId,
        outcome,
      });
    }
    void this.load(record.userId);
  }

  private focusAccountActions(): void {
    afterNextRender(
      () => {
        if (!this.leaving) this.actionsButton()?.nativeElement.focus();
      },
      { injector: this.injector },
    );
  }

  /**
   * Next user follows the filtered order of the grid that opened this page. The page
   * moves the cursor and leaves the return anchor in place (A section 4). A neighbor
   * answer that lands after the page ended, after another navigation, or after a later
   * Next must not navigate (R2).
   */
  protected async next(): Promise<void> {
    const cursor = this.store.cursor();
    if (!cursor || cursor.userId !== this.userId()) return;
    const sequence = ++this.nextSequence;
    const from = cursor.userId;
    const row = await this.store.neighbor(cursor.index + 1);
    if (this.leaving || sequence !== this.nextSequence) return;
    if (this.userId() !== from) return;
    const current = this.store.cursor();
    if (!current || current.userId !== from) return;
    if (!row) return;
    this.store.cursor.set({ index: cursor.index + 1, userId: row.userId });
    await this.router.navigate(['/users', row.userId]);
  }

  protected startEdit(): void {
    const displayed = this.user();
    // Only the card on screen opens a form, and its record must be the user of the route.
    // A held replacement read can show another record, so the heading and the write target
    // never separate (R2-A).
    if (!displayed || displayed.userId !== this.userId()) return;
    // The form takes over observation of this card's accepted receipt, so one job has one
    // reader. The store keeps the receipt if the form closes again (R4-A).
    this.stopFollowing(displayed.userId);
    this.saved.set(null);
    this.savedUserId.set(null);
    this.editingUserId.set(displayed.userId);
    this.editing.set(true);
  }

  /** Cancel and a finished save both return focus to the Edit button (UI-09). */
  protected cancelEdit(): void {
    const userId = this.editingUserId();
    this.editing.set(false);
    this.editingUserId.set(null);
    // The form may have closed while it observed an accepted receipt. The card resumes the
    // same observation, and the store keeps the receipt for the next Edit (R4-A).
    if (userId) this.resumeRetained(userId);
    this.focusEdit();
  }

  protected finishEdit(result: UserAttributeSaveResult): void {
    // The save belongs to the card that started it. A later route never shows its result.
    if (
      result.userId !== this.userId() ||
      result.userId !== this.displayedUserId()
    )
      return;
    this.editing.set(false);
    this.editingUserId.set(null);
    this.savedUserId.set(result.userId);
    this.saved.set(result);
    this.focusEdit();
    // A settled job reads the new values from the directory. A job that did not settle keeps
    // its accepted receipt under observation until it answers (R2-C).
    if (result.outcome === 'unsettled') this.followJob(result);
    else void this.load(result.userId);
  }

  /** Keep reading the accepted receipt after the editor closed, and refresh on settlement. */
  private followJob(result: UserAttributeSaveResult): void {
    if (this.following.has(result.displayId)) return;
    const token = ++this.followSequence;
    this.following.set(result.displayId, { result, token });
    void this.observeJob(result, token);
  }

  /** The form of this card now observes the receipt, so the card stops its own reads. */
  private stopFollowing(userId: string): void {
    for (const [displayId, entry] of this.following)
      if (entry.result.userId === userId) this.following.delete(displayId);
  }

  /** Resume observation of a receipt that a closed form left in the store (R4-A). */
  private resumeRetained(userId: string): void {
    const entry = this.confirmations.pending(userId);
    if (!entry || entry.phase !== 'accepted' || !entry.displayId) return;
    this.followJob({
      outcome: 'unsettled',
      userId: entry.userId,
      displayId: entry.displayId,
      attributeNames: [...entry.attributeNames],
    });
  }

  private async observeJob(
    result: UserAttributeSaveResult,
    token: number,
  ): Promise<void> {
    const active = () =>
      !this.leaving && this.following.get(result.displayId)?.token === token;
    while (active()) {
      const job = await this.editFlow.readJob(result.displayId);
      if (!active()) return;
      if (job.ok && isTerminalJobStatus(job.value.status)) {
        this.following.delete(result.displayId);
        // The save settled, so its retained identity may release (R4-A).
        this.confirmations.resolveReceipt(result.displayId);
        this.settleJob(result, attributeJobOutcome(job.value.status));
        return;
      }
      // A transient read keeps the same receipt, and the next read tries again.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  private settleJob(
    result: UserAttributeSaveResult,
    outcome: AttributeSaveOutcome,
  ): void {
    if (
      this.savedUserId() === result.userId &&
      this.saved()?.displayId === result.displayId
    )
      this.saved.set({ ...result, outcome });
    if (this.userId() === result.userId) void this.load(result.userId);
  }

  private focusEdit(): void {
    afterNextRender(() => this.editButton()?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  /** The Admin role row of the Account card. A user without a role has no row. */
  protected adminRole(current: UserDetail): string | null {
    const role = adminRoleValue(current);
    return role === 'none' ? null : ADMIN_ROLE_LABELS[role];
  }

  /** The readable suspension reason (UX-7). An empty value has no row. */
  protected suspensionReason(current: UserDetail): string | null {
    return suspensionReasonText(current.suspensionReason);
  }

  protected title(current: UserDetail): string {
    return userName(current);
  }

  protected statusLabel(current: UserDetail): string {
    return STATUS_LABELS[statusValue(current)];
  }

  protected twoStepLabel(current: UserDetail): string {
    return TWO_STEP_LABELS[twoStepValue(current)];
  }

  protected lastSignIn(current: UserDetail): string {
    return current.lastLoginTime
      ? new Date(current.lastLoginTime).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : 'Never';
  }

  protected created(current: UserDetail): string {
    return current.creationTime
      ? new Date(current.creationTime).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : 'Not set';
  }
}
