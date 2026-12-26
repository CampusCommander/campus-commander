import { CdkTrapFocus } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterLink } from '@angular/router';
import type { JobDetail, UserDetail } from '@campus/application-contracts';
import { JOB_STATUS_LABELS } from '../jobs/job-fields';
import { updateDeviceOrgUnitNote } from '../devices/device-update-messages';
import { OuReferencePicker } from '../schools/ou-reference-picker';
import { adminRoleValue, userName } from './user-fields';
import {
  UserAccountConfirmationStore,
  type AccountConfirmation,
} from './user-account-confirmation.store';
import { UserAccountFlow, type AccountPreview } from './user-account-flow';
import { UserAccountOrgUnitTreeStore } from './user-account-org-unit-tree.store';
import {
  ACCOUNT_FIND_UNIT_LABEL,
  ACCOUNT_GOOGLE_ADMIN_WARNING,
  ACCOUNT_HELP_LABEL,
  ACCOUNT_HELP_LINES,
  ACCOUNT_HELP_TITLE,
  ACCOUNT_NOTHING_PROPOSED_TEXT,
  ACCOUNT_RESULT_UNCONFIRMED_TEXT,
  ACCOUNT_TRY_AGAIN_LABEL,
  ACCOUNT_UNCLEAR_TEXT,
  ACCOUNT_UNITS_LOADING_TEXT,
  ACCOUNT_USER_ACTIONS,
  accountExclusionText,
  accountMoveUserLine,
  accountRefusal,
  accountSelectedPathText,
  isDestinationRefusal,
  type AccountBulkAction,
  type AccountRefusal,
} from './user-account-messages';
import {
  BULK_CANCEL_LABEL,
  BULK_DONE_LABEL,
  BULK_JOB_PREFIX,
  BULK_JOB_UNREADABLE_TEXT,
  BULK_ROWS_UNAVAILABLE_TEXT,
} from './user-attribute-bulk-messages';
import {
  ATTRIBUTE_CREATING_JOB_TEXT,
  ATTRIBUTE_RETRY_ROWS_LABEL,
  ATTRIBUTE_SAVING_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';

/** The steps of the single-user dialog. Move to OU opens at its destination step. */
type AccountUserStep =
  | 'confirm'
  | 'destination'
  | 'progress'
  | 'result'
  | 'error';

/** The three outcomes that one user result shows. */
export type AccountUserOutcome = 'succeeded' | 'failed' | 'unknown';

/** The accepted job of this user. The page keeps following it after the dialog closes. */
export interface AccountUserAccepted {
  readonly userId: string;
  readonly displayId: string;
  readonly action: AccountBulkAction;
}

/** The settled outcome of the one row of this user's job. */
export interface AccountUserResult {
  readonly userId: string;
  readonly action: AccountBulkAction;
  readonly displayId: string;
  readonly outcome: AccountUserOutcome;
}

/** What the error step says, and the one action that can help. */
type AccountUserProblem =
  | { readonly kind: 'unclear' }
  | { readonly kind: 'refusal'; readonly text: string; readonly again: boolean }
  | {
      readonly kind: 'nothing-proposed';
      readonly reason: string | null;
    }
  | { readonly kind: 'targets-unavailable' }
  | { readonly kind: 'rows-unavailable' }
  | { readonly kind: 'job-unreadable' }
  | { readonly kind: 'still-running' };

interface AccountUserOutcomeView {
  readonly kind: AccountUserOutcome;
  readonly line: string;
  readonly note: string | null;
}

/**
 * One dialog of 480 pixels for Suspend, Reactivate, Move to OU, Sign out, and Require password
 * change on one user (S4-F3, states 10 and the click path). The confirmation store sends the
 * confirm and outlives this dialog, so a confirm without a clear answer opens first, for this
 * user alone. A running job of this user blocks no other action. The bulk dialog never opens this
 * record, and this dialog never opens the record of a selection.
 */
@Component({
  selector: 'app-user-account-user-dialog',
  imports: [
    CdkTrapFocus,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    OuReferencePicker,
    RouterLink,
  ],
  templateUrl: './user-account-user-dialog.html',
  styleUrls: [
    // The help pane comes first, so the dialog shell decides the host display.
    './user-attribute-help.css',
    '../devices/device-dialog.css',
    '../devices/device-export-import-dialog.css',
    '../devices/device-import-dialog.css',
    '../devices/device-results-dialog.css',
    './user-attribute-bulk-dialog.css',
    './user-account-bulk-dialog.css',
    './user-account-user-dialog.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserAccountUserDialog implements OnInit, OnDestroy {
  /** The user of the details page on screen. */
  readonly userId = input.required<string>();
  readonly user = input.required<UserDetail>();
  /** The chosen menu entry. A kept confirmation shows its own action. */
  readonly action = input.required<AccountBulkAction>();

  readonly closed = output<void>();
  /** The job that this dialog follows. The page takes it over after a close. */
  readonly accepted = output<AccountUserAccepted>();
  /** The outcome of the one row, so the Account card shows it also while open. */
  readonly result = output<AccountUserResult>();

  private readonly flow = inject(UserAccountFlow);
  private readonly confirmations = inject(UserAccountConfirmationStore);
  private readonly tree = inject(UserAccountOrgUnitTreeStore);
  private readonly injector = inject(Injector);

  /** The preview, rows, and job of this dialog belong to the person who opened it. */
  private readonly takenOver = this.confirmations.takeover();
  /** The job that already ran when this dialog opened. It belongs to an earlier action. */
  private readonly earlierJob = signal<string | null>(null);
  /** The confirmation of this user that this dialog shows. */
  private readonly kept = computed(() => {
    const kept = this.confirmations.pendingFor(this.userId());
    const job = kept?.phase === 'accepted' ? kept.displayId : null;
    return job !== null && job === this.earlierJob() ? null : kept;
  });

  private readonly dialogTitle =
    viewChild.required<ElementRef<HTMLElement>>('dialogTitle');
  private readonly stepHeading =
    viewChild<ElementRef<HTMLElement>>('stepHeading');

  protected readonly step = signal<AccountUserStep>('confirm');
  protected readonly helpOpen = signal(false);
  protected readonly preview = signal<AccountPreview | null>(null);
  protected readonly problem = signal<AccountUserProblem | null>(null);
  protected readonly displayId = signal<string | null>(null);
  private readonly job = signal<JobDetail | null>(null);
  protected readonly outcome = signal<AccountUserOutcomeView | null>(null);
  private readonly shownAction = linkedSignal(() => this.action());
  protected readonly text = computed(
    () => ACCOUNT_USER_ACTIONS[this.shownAction()],
  );
  protected readonly title = computed(() => this.text().title);
  protected readonly userSubtitle = computed(
    () => `${userName(this.user())} · ${this.user().primaryEmail}`,
  );
  protected readonly destructive = computed(() => this.text().destructive);
  /** Every action except Reactivate warns about a Google administrator. The line stops nothing. */
  protected readonly administratorWarning = computed(
    () =>
      this.shownAction() !== 'reactivate' &&
      adminRoleValue(this.user()) !== 'none',
  );
  protected readonly busy = signal(false);
  /** A manual read of the target row or the result row runs. */
  protected readonly checking = signal(false);

  /** The destination step of Move to OU: the query, the chosen unit, and its refusal. */
  protected readonly query = signal('');
  private readonly unitId = signal<string | null>(null);
  private readonly moveDestination = signal<string | null>(null);
  protected readonly destinationAlert = signal<string | null>(null);
  protected readonly units = computed(() => this.tree.units());
  /** Each unit without User Write stays visible and muted, and cannot be chosen. */
  protected readonly cannotChoose = computed(
    () =>
      new Set(
        (this.units() ?? [])
          .filter((unit) => !unit.writable)
          .map((unit) => unit.id),
      ),
  );
  protected readonly chosen = computed(() => {
    const id = this.unitId();
    return id
      ? (this.units()?.find((unit) => unit.id === id && unit.writable) ?? null)
      : null;
  });
  protected readonly moveReady = computed(
    () => this.chosen() !== null && !this.busy(),
  );
  /** The recovery note of the tree read: denied, unavailable, or a failed request. */
  protected readonly treeNote = computed(() =>
    updateDeviceOrgUnitNote(this.tree.tree(), this.tree.message()),
  );
  private readonly chosenPath = computed(() => this.chosen()?.path ?? null);
  /** The change line under the chosen path. */
  protected readonly moveLine = computed(() => {
    const path = this.chosenPath();
    return path ? accountMoveUserLine(path) : null;
  });

  /** The status beside the job link. A job that this dialog cannot read has none. */
  protected readonly jobStatus = computed(() => {
    const job = this.job();
    if (job) return JOB_STATUS_LABELS[job.status];
    return this.problem()?.kind === 'job-unreadable'
      ? ''
      : JOB_STATUS_LABELS.running;
  });
  protected readonly waitText = computed(() =>
    this.displayId() ? ATTRIBUTE_SAVING_TEXT : ATTRIBUTE_CREATING_JOB_TEXT,
  );
  protected readonly problemText = computed(() => {
    const problem = this.problem();
    if (!problem) return '';
    switch (problem.kind) {
      case 'unclear':
        return ACCOUNT_UNCLEAR_TEXT;
      case 'refusal':
        return problem.text;
      case 'nothing-proposed':
        return ACCOUNT_NOTHING_PROPOSED_TEXT;
      case 'targets-unavailable':
      case 'rows-unavailable':
        return BULK_ROWS_UNAVAILABLE_TEXT;
      case 'job-unreadable':
        return BULK_JOB_UNREADABLE_TEXT;
      case 'still-running':
        return ATTRIBUTE_UNSETTLED_TEXT;
    }
  });

  protected readonly outcomeKind = computed(() => this.outcome()?.kind ?? null);
  protected readonly problemKind = computed(() => this.problem()?.kind ?? null);
  protected readonly nothingReason = computed(() => {
    const problem = this.problem();
    return problem?.kind === 'nothing-proposed' ? problem.reason : null;
  });
  protected readonly canTryAgain = computed(() => {
    const problem = this.problem();
    return problem?.kind === 'refusal' && problem.again;
  });

  private ready = false;
  private closing = false;

  private get done(): boolean {
    return this.closing || this.takenOver();
  }

  constructor() {
    // The store sends the confirm, so each answer of this user arrives here. Another person never
    // sees this dialog, and a job of an earlier action never takes this dialog over.
    effect(() => {
      const kept = this.kept();
      const takenOver = this.takenOver();
      untracked(() => {
        if (takenOver) this.end();
        else this.track(kept);
      });
    });
    // The chosen unit stays chosen only while the new tree holds it with User Write.
    effect(() => {
      const units = this.units() ?? [];
      const id = untracked(this.unitId);
      if (id && !units.some((unit) => unit.id === id && unit.writable))
        untracked(() => this.unitId.set(null));
    });
  }

  ngOnInit(): void {
    if (this.done) return;
    const pending = this.confirmations.pendingFor(this.userId());
    this.earlierJob.set(
      pending?.phase === 'accepted' ? pending.displayId : null,
    );
    this.ready = true;
    const kept = this.kept();
    if (kept) this.track(kept);
    else if (this.action() === 'move-org-unit') this.openDestination();
  }

  ngOnDestroy(): void {
    this.closing = true;
  }

  /**
   * Close the dialog. A new step can put the scrim or another button under the pointer. The second
   * click of a double click was meant for the step before, so it closes nothing.
   */
  protected close(click?: MouseEvent): void {
    if ((click?.detail ?? 0) <= 1) this.end();
  }

  private end(): void {
    if (this.closing) return;
    this.closing = true;
    this.closed.emit();
  }

  /** Open the destination step and read its tree again (S4-F2). */
  private openDestination(): void {
    if (this.done) return;
    this.show('destination');
    void this.tree.load();
  }

  /** Choose a writable unit. An unavailable row never emits, and stays ignored here. */
  protected chooseUnit(id: string): void {
    if (this.done) return;
    const unit = this.units()?.find((entry) => entry.id === id);
    if (!unit?.writable) return;
    this.destinationAlert.set(null);
    this.unitId.set(id);
  }

  /** Read a failed tree again. Its Retry button leaves, so the title takes the focus. */
  protected reloadTree(): void {
    if (this.done) return;
    void this.tree.load();
    this.focusAfterRender(() => this.dialogTitle());
  }

  /** The final button sends one preview of this user, then its confirm without a typed word. */
  protected submit(): void {
    if (this.done || this.busy()) return;
    const action = this.shownAction();
    const destination = action === 'move-org-unit' ? this.chosenPath() : null;
    if (action === 'move-org-unit' && !destination) return;
    this.preview.set(null);
    void this.run(action, destination);
  }

  private async run(
    action: AccountBulkAction,
    destination: string | null,
  ): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.problem.set(null);
    try {
      const answer = await this.flow.prepare(
        { userId: this.userId() },
        action,
        destination,
      );
      if (this.done) return;
      if (!answer.ok) {
        this.refuse(answer.refusal, destination, answer.orgUnitPath);
        return;
      }
      const preview = answer.value;
      this.preview.set(preview);
      if (preview.action === 'move-org-unit')
        this.moveDestination.set(preview.destination);
      if (preview.proposed === 0) {
        await this.readZeroTargets(preview);
        return;
      }
      await this.confirmations.confirm(preview, null, this.userId());
    } finally {
      this.busy.set(false);
    }
  }

  /** With zero proposed users, send no confirm and show the reason of the one target row. */
  private async readZeroTargets(preview: AccountPreview): Promise<void> {
    if (this.checking()) return;
    this.checking.set(true);
    try {
      const answer = await this.flow.readTargets(
        preview.previewId,
        'all',
        null,
      );
      if (this.done) return;
      if (!answer) {
        this.fail({ kind: 'targets-unavailable' });
        return;
      }
      if (!answer.ok) {
        this.refuse(
          answer.refusal,
          preview.destination ?? this.moveDestination(),
          answer.orgUnitPath,
        );
        return;
      }
      const target =
        answer.value.targets.find((entry) => entry.userId === this.userId()) ??
        answer.value.targets[0] ??
        null;
      this.fail({
        kind: 'nothing-proposed',
        reason: accountExclusionText(target?.reason ?? null),
      });
    } finally {
      this.checking.set(false);
    }
  }

  /** Try again after a refusal that another preview can answer. */
  protected tryAgain(): void {
    if (this.done || this.busy()) return;
    const problem = this.problem();
    if (problem?.kind !== 'refusal' || !problem.again) return;
    const action = this.shownAction();
    this.problem.set(null);
    this.preview.set(null);
    if (action === 'move-org-unit') {
      if (!this.chosenPath()) {
        this.openDestination();
        return;
      }
      this.show('destination');
    } else {
      this.show('confirm');
    }
    this.submit();
  }

  /** Retry an unclear confirm, a failed target read, or a failed result read. */
  protected retry(): void {
    if (this.done) return;
    const problem = this.problem();
    if (problem?.kind === 'unclear') {
      void this.confirmations.retry(this.userId());
      return;
    }
    if (problem?.kind === 'targets-unavailable') {
      const preview = this.preview();
      if (preview) void this.readZeroTargets(preview);
      return;
    }
    if (problem?.kind === 'rows-unavailable') {
      const displayId = this.displayId();
      if (displayId) void this.readResultRows(this.shownAction(), displayId);
    }
  }

  /** Follow the kept confirmation of this user from phase to phase. */
  private track(kept: AccountConfirmation | null): void {
    if (!this.ready || !kept || this.done) return;
    this.preview.set(kept.preview);
    this.shownAction.set(kept.preview.action);
    // A restored move keeps the destination of its preview, so Try again resends that path.
    if (kept.preview.action === 'move-org-unit' && kept.preview.destination)
      this.moveDestination.set(kept.preview.destination);
    if (kept.phase === 'sending') {
      if (this.step() !== 'progress') this.show('progress');
    } else if (kept.phase === 'unclear') {
      this.fail({ kind: 'unclear' });
    } else if (kept.phase === 'accepted') {
      void this.follow(kept.displayId, kept.preview.action);
    } else {
      this.confirmations.dismissRefusal(this.userId());
      this.refuse(
        kept.refusal,
        kept.preview.destination,
        kept.orgUnitPath ?? null,
      );
    }
  }

  private async follow(
    displayId: string,
    action: AccountBulkAction,
  ): Promise<void> {
    if (this.displayId() === displayId) return;
    this.displayId.set(displayId);
    if (this.step() !== 'progress') this.show('progress');
    this.accepted.emit({ userId: this.userId(), displayId, action });
    const end = await this.flow.follow(displayId, () => this.done);
    if (this.done) return;
    if (end === 'running') {
      this.fail({ kind: 'still-running' });
      return;
    }
    // The receipt proves the job, so an unreadable job leaves nothing to repeat either.
    this.confirmations.settle(displayId, this.userId());
    if (end === 'unreadable') {
      this.fail({ kind: 'job-unreadable' });
      return;
    }
    this.job.set(end);
    await this.readResultRows(action, displayId);
  }

  /** Read the one row of the ended job and show its outcome. */
  private async readResultRows(
    action: AccountBulkAction,
    displayId: string,
  ): Promise<void> {
    if (this.checking()) return;
    this.checking.set(true);
    try {
      const page = await this.flow.readRows(displayId, 'all', null);
      if (this.done) return;
      const row =
        page?.rows.find((entry) => entry.userId === this.userId()) ??
        page?.rows[0] ??
        null;
      if (!row) {
        this.fail({ kind: 'rows-unavailable' });
        return;
      }
      const kind: AccountUserOutcome =
        row.outcome === 'succeeded'
          ? 'succeeded'
          : row.outcome === 'unknown' || row.outcome === 'pending'
            ? 'unknown'
            : 'failed';
      const name = row.userName || userName(this.user());
      const destination =
        this.preview()?.destination ??
        this.moveDestination() ??
        this.chosenPath();
      const line =
        kind === 'succeeded'
          ? ACCOUNT_USER_ACTIONS[action].success(name, destination)
          : kind === 'unknown'
            ? ACCOUNT_RESULT_UNCONFIRMED_TEXT
            : `${name} was not changed.`;
      this.outcome.set({
        kind,
        line,
        note: kind === 'succeeded' ? null : row.failureText,
      });
      this.show('result');
      this.result.emit({
        userId: this.userId(),
        action,
        displayId,
        outcome: kind,
      });
    } finally {
      this.checking.set(false);
    }
  }

  private refuse(
    refusal: AccountRefusal,
    destination: string | null = null,
    orgUnitPath: string | null = null,
  ): void {
    const dest =
      destination ??
      this.preview()?.destination ??
      this.moveDestination() ??
      '';
    if (isDestinationRefusal(refusal)) {
      this.refuseDestination(refusal, dest, orgUnitPath);
      return;
    }
    const { text, again } = accountRefusal(refusal);
    this.fail({ kind: 'refusal', text, again });
  }

  /**
   * A destination refusal returns to the destination step, clears the choice, shows its text above
   * the field, and reads the tree again. The preview is dead.
   */
  private refuseDestination(
    refusal: AccountRefusal,
    destination: string,
    orgUnitPath: string | null,
  ): void {
    this.preview.set(null);
    this.unitId.set(null);
    this.moveDestination.set(null);
    this.query.set('');
    // 400 names its orgUnitPath answer; 409 names the path of the request (S4-F2 section 6).
    const path =
      refusal === 'destination-outside-scope'
        ? (orgUnitPath ?? destination)
        : destination;
    this.destinationAlert.set(accountRefusal(refusal, path).text);
    this.openDestination();
  }

  private fail(problem: AccountUserProblem): void {
    const previous = this.problem();
    const same =
      this.step() === 'error' &&
      previous?.kind === problem.kind &&
      (problem.kind !== 'refusal' ||
        (previous.kind === 'refusal' &&
          previous.text === problem.text &&
          previous.again === problem.again)) &&
      (problem.kind !== 'nothing-proposed' ||
        (previous.kind === 'nothing-proposed' &&
          previous.reason === problem.reason));
    this.problem.set(problem);
    if (!same) this.show('error');
  }

  /** Open one step. Its heading takes the focus, so the focus never falls to the page (UI-09). */
  private show(step: AccountUserStep): void {
    this.step.set(step);
    this.focusAfterRender(() => this.stepHeading() ?? this.dialogTitle());
  }

  private focusAfterRender(
    target: () => ElementRef<HTMLElement> | undefined,
  ): void {
    afterNextRender(
      () => {
        if (!this.done) target()?.nativeElement.focus();
      },
      { injector: this.injector },
    );
  }

  protected readonly ACCOUNT_FIND_UNIT_LABEL = ACCOUNT_FIND_UNIT_LABEL;
  protected readonly ACCOUNT_GOOGLE_ADMIN_WARNING =
    ACCOUNT_GOOGLE_ADMIN_WARNING;
  protected readonly ACCOUNT_HELP_LABEL = ACCOUNT_HELP_LABEL;
  protected readonly ACCOUNT_HELP_LINES = ACCOUNT_HELP_LINES;
  protected readonly ACCOUNT_HELP_TITLE = ACCOUNT_HELP_TITLE;
  protected readonly ACCOUNT_NOTHING_PROPOSED_TEXT =
    ACCOUNT_NOTHING_PROPOSED_TEXT;
  protected readonly ACCOUNT_TRY_AGAIN_LABEL = ACCOUNT_TRY_AGAIN_LABEL;
  protected readonly ACCOUNT_UNITS_LOADING_TEXT = ACCOUNT_UNITS_LOADING_TEXT;
  protected readonly accountSelectedPathText = accountSelectedPathText;
  protected readonly ATTRIBUTE_RETRY_ROWS_LABEL = ATTRIBUTE_RETRY_ROWS_LABEL;
  protected readonly ATTRIBUTE_SAVING_TEXT = ATTRIBUTE_SAVING_TEXT;
  protected readonly BULK_CANCEL_LABEL = BULK_CANCEL_LABEL;
  protected readonly BULK_DONE_LABEL = BULK_DONE_LABEL;
  protected readonly BULK_JOB_PREFIX = BULK_JOB_PREFIX;
}
