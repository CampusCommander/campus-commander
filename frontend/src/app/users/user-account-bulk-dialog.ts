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
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import type { ErrorStateMatcher } from '@angular/material/core';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTabsModule } from '@angular/material/tabs';
import { RouterLink } from '@angular/router';
import type {
  JobAccountRowsPage,
  JobAccountRowView,
  JobDetail,
  UserAccountTargetView,
  UserSelectionKey,
} from '@campus/application-contracts';
import { JOB_STATUS_LABELS, formatTimestamp } from '../jobs/job-fields';
import {
  ALL_ROWS_LABEL,
  FAILED_ROWS_LABEL,
  RESULTS_VIEW_LABEL,
  accountColumns,
  valueEmptyText,
  valueRowsFooter,
} from '../jobs/job-result-fields';
import {
  UserAccountConfirmationStore,
  type AccountConfirmation,
} from './user-account-confirmation.store';
import { UserAccountFlow, type AccountPreview } from './user-account-flow';
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_CONTINUE_LABEL,
  ACCOUNT_HELP_LABEL,
  ACCOUNT_HELP_LINES,
  ACCOUNT_HELP_TITLE,
  ACCOUNT_NOTHING_PROPOSED_TEXT,
  ACCOUNT_TRY_AGAIN_LABEL,
  ACCOUNT_UNCLEAR_TEXT,
  accountOutcomeRow,
  accountRefusal,
  accountReviewRow,
  accountSelectedText,
  administratorsText,
  confirmAdministratorsText,
  outsideText,
  resultTerms,
  reviewPagerText,
  reviewTerms,
  stayOutText,
  type AccountBulkAction,
  type AccountRefusal,
  type AccountTableRow,
} from './user-account-messages';
import { BULK_PAGE_SIZE } from './user-attribute-bulk-flow';
import {
  BULK_BACK_LABEL,
  BULK_CANCEL_LABEL,
  BULK_DONE_LABEL,
  BULK_EMAIL_COLUMN,
  BULK_EXECUTED_BY,
  BULK_FINISHED,
  BULK_JOB_PREFIX,
  BULK_JOB_UNREADABLE_TEXT,
  BULK_LOADING_RESULTS_TEXT,
  BULK_NO_REVIEW_ROWS,
  BULK_OUTCOME_COLUMN,
  BULK_REVIEW_LABEL,
  BULK_ROWS_UNAVAILABLE_TEXT,
  BULK_USER_COLUMN,
} from './user-attribute-bulk-messages';
import {
  ATTRIBUTE_CREATING_JOB_TEXT,
  ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT,
  ATTRIBUTE_NOT_UPDATED_TEXT,
  ATTRIBUTE_PREPARING_TEXT,
  ATTRIBUTE_RETRY_ROWS_LABEL,
  ATTRIBUTE_SAVING_TEXT,
  ATTRIBUTE_STATUS_EXCLUDED,
  ATTRIBUTE_STATUS_READY,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';
import {
  confirmPhraseLabel,
  phraseMismatchText,
} from './user-category-messages';

/** The steps of the dialog. S4-F2 adds the destination step of Move to OU before them. */
type AccountStep =
  | 'preparing'
  | 'review'
  | 'confirm'
  | 'progress'
  | 'results'
  | 'error';

/** What the error step says, and the one action that can help. */
interface AccountProblem {
  readonly text: string;
  readonly action: 'again' | 'retry' | 'job' | null;
}

type AccountView = UserAccountTargetView | JobAccountRowView;

/** The job of a confirmation that has its receipt, or null. */
const runningJob = (kept: AccountConfirmation | null): string | null =>
  kept?.phase === 'accepted' ? kept.displayId : null;

interface AccountPage {
  readonly rows: readonly AccountTableRow[];
  readonly nextCursor: string | null;
}

/**
 * One table of the dialog, ten rows a page. The rows stay until the next page arrives, so the
 * pager keeps its place under the pointer. Only the newest read publishes.
 */
class AccountTable {
  readonly view = signal<AccountView>('all');
  readonly rows = signal<readonly AccountTableRow[]>([]);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly pageIndex = computed(() => this.cursors().length - 1);
  readonly hasNext = computed(() => this.next() !== null);
  private readonly cursors = signal<readonly (string | null)[]>([null]);
  private readonly next = signal<string | null>(null);
  /** The page that the newest read asked for, so Retry asks for it again. */
  private asked: readonly (string | null)[] = [null];
  private reads = 0;

  constructor(
    private readonly read: (
      view: AccountView,
      cursor: string | null,
    ) => Promise<AccountPage | null>,
  ) {}

  /** Show the first page of one view. */
  open(view: AccountView): Promise<void> {
    this.view.set(view);
    this.rows.set([]);
    this.cursors.set([null]);
    this.next.set(null);
    return this.load([null]);
  }

  nextPage(): void {
    const next = this.next();
    if (next && !this.loading()) void this.load([...this.cursors(), next]);
  }

  previousPage(): void {
    if (this.pageIndex() > 0 && !this.loading())
      void this.load(this.cursors().slice(0, -1));
  }

  retry(): void {
    void this.load(this.asked);
  }

  private async load(cursors: readonly (string | null)[]): Promise<void> {
    const read = ++this.reads;
    this.asked = cursors;
    this.loading.set(true);
    this.failed.set(false);
    const page = await this.read(this.view(), cursors[cursors.length - 1]);
    if (read !== this.reads) return;
    this.loading.set(false);
    this.failed.set(page === null);
    if (!page) return;
    this.cursors.set(cursors);
    this.rows.set(page.rows);
    this.next.set(page.nextCursor);
  }
}

/**
 * The bulk dialog of Suspend, Reactivate, Sign out, and Require password change (S4 states 03 to
 * 05, 08, 09, and 20). It prepares the preview of the selection, shows its rows, and confirms one
 * job. The confirmation store sends the confirm and outlives this dialog. A confirm without a clear
 * answer therefore opens first, and no new preview starts (UI-07). A running job blocks nothing.
 */
@Component({
  selector: 'app-user-account-bulk-dialog',
  imports: [
    CdkTrapFocus,
    FormsModule,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    MatTabsModule,
    RouterLink,
  ],
  templateUrl: './user-account-bulk-dialog.html',
  styleUrls: [
    // The help pane comes first, so the dialog shell decides the host display.
    './user-attribute-help.css',
    '../devices/device-dialog.css',
    '../devices/device-export-import-dialog.css',
    '../devices/device-import-dialog.css',
    '../devices/device-results-dialog.css',
    './user-attribute-bulk-dialog.css',
    './user-account-bulk-dialog.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserAccountBulkDialog implements OnInit, OnDestroy {
  /** The chosen menu entry. A kept confirmation shows its own action. */
  readonly action = input.required<AccountBulkAction>();
  /** The grid key of the selection. No request names a user. */
  readonly selection = input.required<UserSelectionKey>();
  /** The count that the page holds, until the preview answers its own. */
  readonly selected = input.required<number>();

  readonly closed = output<void>();
  /** The job that this dialog follows. The page reads its rows again after that job. */
  readonly accepted = output<string>();

  private readonly flow = inject(UserAccountFlow);
  private readonly confirmations = inject(UserAccountConfirmationStore);
  private readonly injector = inject(Injector);

  /** The preview, rows, and job of this dialog belong to the person who opened it. */
  private readonly takenOver = this.confirmations.takeover();
  /** The job that already ran when this dialog opened. It belongs to an earlier action. */
  private readonly earlierJob = runningJob(this.confirmations.pending());
  /** The confirmation that this dialog shows. An earlier job blocks no other action (G17). */
  private readonly kept = computed(() => {
    const kept = this.confirmations.pending();
    const job = runningJob(kept);
    return job !== null && job === this.earlierJob ? null : kept;
  });

  private readonly dialogTitle =
    viewChild.required<ElementRef<HTMLElement>>('dialogTitle');
  private readonly stepHeading =
    viewChild<ElementRef<HTMLElement>>('stepHeading');
  private readonly rowsRegion =
    viewChild<ElementRef<HTMLElement>>('rowsRegion');

  protected readonly step = signal<AccountStep>('preparing');
  protected readonly helpOpen = signal(false);
  protected readonly preview = signal<AccountPreview | null>(null);
  protected readonly problem = signal<AccountProblem | null>(null);
  protected readonly displayId = signal<string | null>(null);
  protected readonly job = signal<JobDetail | null>(null);
  private readonly totals = signal<JobAccountRowsPage['totals'] | null>(null);
  private readonly shownAction = linkedSignal(() => this.action());
  protected readonly text = computed(() => ACCOUNT_ACTIONS[this.shownAction()]);

  protected readonly selectedText = computed(() =>
    accountSelectedText(this.preview()?.selected ?? this.selected()),
  );
  /** The status beside the job link. A job that this dialog cannot read has none. */
  protected readonly jobStatus = computed(() => {
    const job = this.job();
    if (job) return JOB_STATUS_LABELS[job.status];
    return this.problem()?.text === BULK_JOB_UNREADABLE_TEXT
      ? ''
      : JOB_STATUS_LABELS.running;
  });
  protected readonly waitText = computed(() => {
    if (this.step() === 'preparing') return ATTRIBUTE_PREPARING_TEXT;
    return this.displayId()
      ? ATTRIBUTE_SAVING_TEXT
      : ATTRIBUTE_CREATING_JOB_TEXT;
  });
  protected readonly submitLabel = computed(() =>
    this.text().submit(this.preview()?.proposed ?? 0),
  );

  /** The typed word of Suspend and Sign out. Case counts, and outer spaces do not (D8). */
  protected readonly phrase = signal('');
  /** The API refused the typed word. The next edit clears this. */
  private readonly phraseRefused = signal(false);
  private readonly phraseMatches = computed(
    () =>
      !this.phraseRefused() &&
      this.phrase().trim() === this.text().confirm?.phrase,
  );
  protected readonly phraseInvalid = computed(
    () =>
      this.phraseRefused() ||
      (this.phrase().length > 0 && !this.phraseMatches()),
  );
  protected readonly phraseMatcher: ErrorStateMatcher = {
    isErrorState: () => this.phraseInvalid(),
  };
  /** The review shows its rows, and the preview proposes at least one user. */
  protected readonly canContinue = computed(
    () => !!this.preview()?.proposed && !this.review.failed(),
  );
  protected readonly canSubmit = computed(
    () =>
      this.canContinue() &&
      (this.text().confirm === null || this.phraseMatches()),
  );

  private readonly review = new AccountTable(async (view, cursor) => {
    const preview = this.preview();
    if (!preview) return null;
    const answer = await this.flow.readTargets(
      preview.previewId,
      view as UserAccountTargetView,
      cursor,
    );
    if (answer?.ok)
      return {
        rows: answer.value.targets.map((target) =>
          accountReviewRow(preview.action, target),
        ),
        nextCursor: answer.value.nextCursor,
      };
    // A late row answer never replaces the answer of a confirm.
    if (answer && !this.done && !this.kept()) this.refuse(answer.refusal);
    return null;
  });
  private readonly results = new AccountTable(async (view, cursor) => {
    const displayId = this.displayId();
    const page =
      displayId &&
      (await this.flow.readRows(displayId, view as JobAccountRowView, cursor));
    if (!page) return null;
    this.totals.set(page.totals);
    return {
      rows: page.rows.map(accountOutcomeRow),
      nextCursor: page.nextCursor,
    };
  });
  /** The table of the review or of the results. */
  protected readonly table = computed(() =>
    this.step() === 'results' ? this.results : this.review,
  );
  protected readonly wide = computed(
    () => this.step() === 'review' || this.step() === 'results',
  );
  protected readonly columns = computed(() => {
    const job = this.job();
    return this.step() === 'results' && job
      ? accountColumns(job.action)
      : this.text().columns;
  });
  protected readonly terms = computed(() => {
    const [preview, totals] = [this.preview(), this.totals()];
    if (this.step() === 'results') return totals ? resultTerms(totals) : [];
    return preview ? reviewTerms(preview) : [];
  });
  protected readonly tabs = computed<
    { view: AccountView; label: string; count?: number; tone?: string }[]
  >(() => {
    const [preview, totals] = [this.preview(), this.totals()];
    if (this.step() === 'results')
      return [
        { view: 'all', label: ALL_ROWS_LABEL, count: totals?.all },
        {
          view: 'failed',
          label: FAILED_ROWS_LABEL,
          count: totals?.failed,
          tone: totals?.failed ? 'tone-error' : '',
        },
      ];
    const { selected, proposed, excluded } = preview ?? {};
    return [
      { view: 'all', label: ALL_ROWS_LABEL, count: selected },
      { view: 'proposed', label: ATTRIBUTE_STATUS_READY, count: proposed },
      // The Excluded tab shows only above 0, as in the built dialog.
      ...(excluded
        ? [
            {
              view: 'excluded' as const,
              label: ATTRIBUTE_STATUS_EXCLUDED,
              count: excluded,
            },
          ]
        : []),
    ];
  });
  protected readonly pagerText = computed(() => {
    const [table, preview, totals] = [
      this.table(),
      this.preview(),
      this.totals(),
    ];
    const [view, pageIndex, shown] = [
      table.view(),
      table.pageIndex(),
      table.rows().length,
    ];
    // An open read and a failed read know no range.
    if (table.failed() || (table.loading() && !shown)) return '';
    if (this.step() === 'results')
      return totals
        ? valueRowsFooter({
            pageIndex,
            pageSize: BULK_PAGE_SIZE,
            shown,
            total: view === 'failed' ? totals.failed : totals.all,
          })
        : '';
    return preview
      ? reviewPagerText(
          view as UserAccountTargetView,
          preview,
          pageIndex * BULK_PAGE_SIZE + 1,
          shown,
        )
      : '';
  });
  protected readonly emptyText = computed(() => {
    const table = this.table();
    if (this.step() === 'results')
      return table.loading()
        ? BULK_LOADING_RESULTS_TEXT
        : valueEmptyText(table.view() as JobAccountRowView);
    return table.loading() ? ATTRIBUTE_PREPARING_TEXT : BULK_NO_REVIEW_ROWS;
  });
  protected readonly finishedLine = computed(() => {
    const finished = this.job()?.finishedAt;
    return finished ? `${BULK_FINISHED} ${formatTimestamp(finished)}` : '';
  });
  protected readonly executedLine = computed(() => {
    const job = this.job();
    if (!job) return '';
    const person = job.confirmedBy ?? job.requestedBy;
    return `${BULK_EXECUTED_BY} ${person.displayName} · ${formatTimestamp(job.finishedAt ?? job.createdAt)}`;
  });

  private closing = false;
  /**
   * The dialog closed, or another person took the tab over. A late answer changes nothing here, and
   * a late click sends nothing. The session changes before the screen does, so this asks the store.
   */
  private get done(): boolean {
    return this.closing || this.takenOver();
  }

  constructor() {
    // The store sends the confirm, so each of its answers arrives here, also the answer to a
    // confirm that an earlier dialog sent. Another person never sees this dialog. The store keeps
    // the confirmation for its own person.
    effect(() => {
      const kept = this.kept();
      const takenOver = this.takenOver();
      untracked(() => (takenOver ? this.end() : this.track(kept)));
    });
  }

  ngOnInit(): void {
    if (!this.kept()) void this.prepare();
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

  /** Prepare the preview, and open the review with its first rows. */
  private async prepare(): Promise<void> {
    this.preview.set(null);
    const answer = await this.flow.prepare(
      this.selection(),
      this.shownAction(),
    );
    if (this.done) return;
    if (!answer.ok) {
      this.refuse(answer.refusal);
      return;
    }
    this.preview.set(answer.value);
    await this.review.open('all');
    // A refusal of the rows already opened the error step.
    if (!this.done && this.step() === 'preparing') this.show('review');
  }

  protected tryAgain(): void {
    if (this.step() !== 'error') return;
    this.show('preparing');
    void this.prepare();
  }

  /** The main button of the review. */
  protected proceed(): void {
    if (this.text().confirm) this.show('confirm');
    else this.submit();
  }

  /** Back to the same preview, with an empty field. */
  protected back(): void {
    this.setPhrase('');
    this.show('review');
    // A dialog that opened with a kept confirmation has not read the rows of its preview.
    if (!this.review.rows().length) void this.review.open('all');
  }

  protected setPhrase(value: string): void {
    this.phrase.set(value);
    this.phraseRefused.set(false);
  }

  /** Send one confirm. The store ignores a second click. */
  protected submit(): void {
    const preview = this.preview();
    if (this.done || !preview || !this.canSubmit()) return;
    void this.confirmations.confirm(
      preview,
      this.text().confirm && this.phrase().trim(),
    );
  }

  protected retry(): void {
    if (!this.done) void this.confirmations.retry();
  }

  protected openView(view: AccountView): void {
    if (view !== this.table().view()) void this.table().open(view);
  }

  /** Read a failed page again. Its button leaves, so the table takes the focus. */
  protected retryRows(): void {
    this.table().retry();
    this.focusAfterRender(() => this.rowsRegion());
  }

  /** Follow the kept confirmation from phase to phase. */
  private track(kept: AccountConfirmation | null): void {
    if (!kept) return;
    this.preview.set(kept.preview);
    this.shownAction.set(kept.preview.action);
    if (kept.phase === 'sending') this.show('progress');
    else if (kept.phase === 'unclear')
      this.fail({ text: ACCOUNT_UNCLEAR_TEXT, action: 'retry' });
    else if (kept.phase === 'accepted') void this.follow(kept.displayId);
    else {
      this.confirmations.dismissRefusal();
      this.refuse(kept.refusal);
    }
  }

  private async follow(displayId: string): Promise<void> {
    if (this.displayId() === displayId) return;
    this.displayId.set(displayId);
    if (this.step() !== 'progress') this.show('progress');
    this.accepted.emit(displayId);
    const end = await this.flow.follow(displayId, () => this.done);
    if (this.done) return;
    if (end === 'running') {
      this.fail({ text: ATTRIBUTE_UNSETTLED_TEXT, action: 'job' });
      return;
    }
    // The receipt proves the job, so an unreadable job leaves nothing to repeat either.
    this.confirmations.settle(displayId);
    if (end === 'unreadable') {
      this.fail({ text: BULK_JOB_UNREADABLE_TEXT, action: 'job' });
      return;
    }
    this.job.set(end);
    await this.results.open('all');
    if (!this.done) this.show('results');
  }

  private refuse(refusal: AccountRefusal): void {
    // The word belongs to the open preview, so its refusal stays in the confirm step.
    if (
      refusal === 'phrase-mismatch' &&
      this.text().confirm &&
      this.step() !== 'preparing'
    ) {
      this.phraseRefused.set(true);
      this.show('confirm');
      return;
    }
    const { text, again } = accountRefusal(refusal);
    this.fail({ text, action: again ? 'again' : null });
  }

  private fail(problem: AccountProblem): void {
    this.problem.set(problem);
    this.show('error');
  }

  /** Open one step. Its heading takes the focus, so the focus never falls to the page (UI-09). */
  private show(step: AccountStep): void {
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

  protected readonly administratorsText = administratorsText;
  protected readonly outsideText = outsideText;
  protected readonly confirmAdministratorsText = confirmAdministratorsText;
  protected readonly stayOutText = stayOutText;
  protected readonly confirmPhraseLabel = confirmPhraseLabel;
  protected readonly phraseMismatchText = phraseMismatchText;
  protected readonly ACCOUNT_CONTINUE_LABEL = ACCOUNT_CONTINUE_LABEL;
  protected readonly ACCOUNT_HELP_LABEL = ACCOUNT_HELP_LABEL;
  protected readonly ACCOUNT_HELP_LINES = ACCOUNT_HELP_LINES;
  protected readonly ACCOUNT_HELP_TITLE = ACCOUNT_HELP_TITLE;
  protected readonly ACCOUNT_NOTHING_PROPOSED_TEXT =
    ACCOUNT_NOTHING_PROPOSED_TEXT;
  protected readonly ACCOUNT_TRY_AGAIN_LABEL = ACCOUNT_TRY_AGAIN_LABEL;
  protected readonly ATTRIBUTE_NOT_UPDATED_TEXT = ATTRIBUTE_NOT_UPDATED_TEXT;
  protected readonly ATTRIBUTE_RETRY_ROWS_LABEL = ATTRIBUTE_RETRY_ROWS_LABEL;
  protected readonly ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT =
    ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT;
  protected readonly BULK_BACK_LABEL = BULK_BACK_LABEL;
  protected readonly BULK_CANCEL_LABEL = BULK_CANCEL_LABEL;
  protected readonly BULK_DONE_LABEL = BULK_DONE_LABEL;
  protected readonly BULK_EMAIL_COLUMN = BULK_EMAIL_COLUMN;
  protected readonly BULK_JOB_PREFIX = BULK_JOB_PREFIX;
  protected readonly BULK_OUTCOME_COLUMN = BULK_OUTCOME_COLUMN;
  protected readonly BULK_REVIEW_LABEL = BULK_REVIEW_LABEL;
  protected readonly BULK_ROWS_UNAVAILABLE_TEXT = BULK_ROWS_UNAVAILABLE_TEXT;
  protected readonly BULK_USER_COLUMN = BULK_USER_COLUMN;
  protected readonly RESULTS_VIEW_LABEL = RESULTS_VIEW_LABEL;
}
