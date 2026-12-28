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
import { updateDeviceOrgUnitNote } from '../devices/device-update-messages';
import { OuReferencePicker } from '../schools/ou-reference-picker';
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
import {
  UserAccountDestinationStore,
  type MoveDestinationRefusal,
} from './user-account-destination.store';
import { UserAccountFlow, type AccountPreview } from './user-account-flow';
import { UserAccountOrgUnitTreeStore } from './user-account-org-unit-tree.store';
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_CONTINUE_LABEL,
  ACCOUNT_FIND_UNIT_LABEL,
  ACCOUNT_HELP_LABEL,
  ACCOUNT_HELP_LINES,
  ACCOUNT_HELP_TITLE,
  ACCOUNT_NOTHING_PROPOSED_TEXT,
  ACCOUNT_TRY_AGAIN_LABEL,
  ACCOUNT_UNCLEAR_TEXT,
  ACCOUNT_UNITS_LOADING_TEXT,
  accountOutcomeRow,
  accountRefusal,
  accountReviewRow,
  accountSelectedPathText,
  accountSubtitleText,
  administratorsText,
  confirmAdministratorsText,
  isDestinationRefusal,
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

/** The steps of the dialog. Move to OU opens at its destination step before the others. */
type AccountStep =
  | 'destination'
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
    OuReferencePicker,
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
  private readonly destinations = inject(UserAccountDestinationStore);
  private readonly tree = inject(UserAccountOrgUnitTreeStore);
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
  private pendingTableFocus: HTMLElement | null = null;
  private tableFocusTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly step = signal<AccountStep>('preparing');
  protected readonly helpOpen = signal(false);
  protected readonly preview = signal<AccountPreview | null>(null);
  protected readonly problem = signal<AccountProblem | null>(null);
  protected readonly displayId = signal<string | null>(null);
  protected readonly job = signal<JobDetail | null>(null);
  private readonly totals = signal<JobAccountRowsPage['totals'] | null>(null);
  private readonly shownAction = linkedSignal(() => this.action());
  protected readonly text = computed(() => ACCOUNT_ACTIONS[this.shownAction()]);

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
  protected readonly canReview = computed(() => this.chosen() !== null);
  /** The recovery note of the tree read: denied, unavailable, or a failed request. */
  protected readonly treeNote = computed(() =>
    updateDeviceOrgUnitNote(this.tree.tree(), this.tree.message()),
  );
  /** The path of the chosen unit, or null until the person chooses one. */
  private readonly chosenPath = computed(() => this.chosen()?.path ?? null);

  protected readonly subtitle = computed(() => {
    const destination =
      this.shownAction() === 'move-org-unit' && this.step() !== 'destination'
        ? (this.preview()?.destination ?? this.chosenPath())
        : null;
    return accountSubtitleText(
      this.preview()?.selected ?? this.selected(),
      destination,
    );
  });
  /** The line above the tabs of the review. A move names its destination. */
  protected readonly changeLine = computed(() => {
    const line = this.text().line;
    if (!line) return null;
    if (typeof line === 'string') return line;
    const destination = this.preview()?.destination ?? this.chosenPath();
    return destination ? line(destination) : null;
  });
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
    // The chosen unit stays chosen only while the new tree holds it with User Write.
    effect(() => {
      const units = this.units() ?? [];
      const id = untracked(this.unitId);
      if (id && !units.some((unit) => unit.id === id && unit.writable))
        untracked(() => this.unitId.set(null));
    });
    // A destination refusal that arrived after the previous dialog closed shows once here.
    effect(() => {
      const pending = this.destinations.pending();
      const step = this.step();
      if (!pending || step !== 'destination') return;
      untracked(() => {
        if (!this.done) this.showLateDestinationRefusal(pending);
      });
    });
  }

  ngOnInit(): void {
    if (this.kept()) return;
    if (this.action() === 'move-org-unit') this.openDestination();
    else void this.prepare();
  }

  ngOnDestroy(): void {
    this.closing = true;
    if (this.tableFocusTimer !== null) clearTimeout(this.tableFocusTimer);
  }

  /**
   * Keep a focused row link and its 3 px ring clear of the sticky heading and scroll edge
   * after a browser scroll animation ends (UI-09, S4 F1). The reveal runs once per focus
   * after the table stops scrolling.
   */
  protected onTableFocusIn(event: FocusEvent): void {
    const link = (event.target as Element | null)?.closest<HTMLElement>(
      'a.user-link',
    );
    if (!link) return;
    this.pendingTableFocus = link;
    this.queueTableReveal();
  }

  protected onTableScroll(): void {
    if (this.pendingTableFocus) this.queueTableReveal();
  }

  protected onTableScrollEnd(): void {
    if (!this.pendingTableFocus) return;
    if (this.tableFocusTimer !== null) {
      clearTimeout(this.tableFocusTimer);
      this.tableFocusTimer = null;
    }
    this.revealTableFocus();
  }

  private queueTableReveal(): void {
    if (this.tableFocusTimer !== null) clearTimeout(this.tableFocusTimer);
    this.tableFocusTimer = setTimeout(() => {
      this.tableFocusTimer = null;
      this.revealTableFocus();
    }, 80);
  }

  private revealTableFocus(): void {
    const link = this.pendingTableFocus;
    this.pendingTableFocus = null;
    const wrap = link?.closest<HTMLElement>('.report-table-wrap');
    if (!link || !wrap || document.activeElement !== link) return;
    const style = getComputedStyle(link);
    const ring =
      style.outlineStyle === 'none'
        ? 0
        : parseFloat(style.outlineWidth) +
          Math.max(0, parseFloat(style.outlineOffset));
    const head = wrap.querySelector<HTMLElement>('thead th');
    const headHeight =
      head && getComputedStyle(head).position === 'sticky'
        ? head.getBoundingClientRect().height
        : 0;
    const topInset = Math.max(
      parseFloat(style.scrollMarginTop) || 0,
      headHeight + ring,
    );
    const bottomInset = parseFloat(style.scrollMarginBottom) || 0;
    const leftInset = parseFloat(style.scrollMarginLeft) || 0;
    const rightInset = parseFloat(style.scrollMarginRight) || 0;
    const wr = wrap.getBoundingClientRect();
    const lr = link.getBoundingClientRect();
    const viewTop = wr.top + wrap.clientTop;
    const viewLeft = wr.left + wrap.clientLeft;
    let top = wrap.scrollTop;
    let left = wrap.scrollLeft;
    const above = lr.top - ring - (viewTop + topInset);
    if (above < -0.5) top += above;
    const below =
      lr.bottom + ring - (viewTop + wrap.clientHeight - bottomInset);
    if (below > 0.5) top += below;
    const before = viewLeft + leftInset - (lr.left - ring);
    if (before > 0.5) left -= before;
    const after = lr.right + ring - (viewLeft + wrap.clientWidth - rightInset);
    if (after > 0.5) left += after;
    top = Math.max(0, Math.min(wrap.scrollHeight - wrap.clientHeight, top));
    left = Math.max(0, Math.min(wrap.scrollWidth - wrap.clientWidth, left));
    if (Math.abs(top - wrap.scrollTop) > 0.5) wrap.scrollTop = top;
    if (Math.abs(left - wrap.scrollLeft) > 0.5) wrap.scrollLeft = left;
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
    this.show('destination');
    void this.tree.load();
  }

  /** Choose a writable unit. An unavailable row never emits, and stays ignored here. */
  protected chooseUnit(id: string): void {
    const unit = this.units()?.find((entry) => entry.id === id);
    if (!unit?.writable) return;
    this.destinationAlert.set(null);
    this.unitId.set(id);
  }

  /** Read a failed tree again. Its Retry button leaves, so the title takes the focus. */
  protected reloadTree(): void {
    void this.tree.load();
    this.focusAfterRender(() => this.dialogTitle());
  }

  /** Send the move preview of the chosen destination. */
  protected reviewMove(): void {
    const destination = this.chosenPath();
    if (this.done || !destination) return;
    this.destinationAlert.set(null);
    this.moveDestination.set(destination);
    this.show('preparing');
    void this.prepare();
  }

  /** Prepare the preview, and open the review with its first rows. */
  private async prepare(): Promise<void> {
    const move = this.shownAction() === 'move-org-unit';
    // Try again resends the path of its attempt, also after the tree renamed that unit.
    const destination = move
      ? (this.moveDestination() ?? this.chosenPath())
      : null;
    if (move && !destination) {
      this.openDestination();
      return;
    }
    this.preview.set(null);
    const attempt = move ? this.destinations.beginPreview() : null;
    const answer = await this.flow.prepare(
      this.selection(),
      this.shownAction(),
      destination,
    );
    if (this.done) {
      // A refusal after Close waits for the next dialog of its owner (S4-F2 section 6).
      if (move && destination && !answer.ok)
        this.destinations.keep(
          attempt,
          answer.refusal,
          destination,
          answer.orgUnitPath ?? null,
        );
      return;
    }
    if (!answer.ok) {
      this.refuse(answer.refusal, destination, answer.orgUnitPath);
      return;
    }
    this.preview.set(answer.value);
    if (move) this.moveDestination.set(answer.value.destination);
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

  /** Back to the same preview, with an empty field. A move goes to its destination step. */
  protected back(): void {
    if (this.shownAction() === 'move-org-unit' && this.step() === 'review') {
      this.preview.set(null);
      this.openDestination();
      return;
    }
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
    if (
      this.done ||
      !preview ||
      preview.source !== 'selection' ||
      !this.canSubmit()
    )
      return;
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
    if (!kept || kept.preview.source !== 'selection') return;
    this.preview.set(kept.preview);
    this.shownAction.set(kept.preview.action);
    // A restored move keeps the destination of its preview, so Try again resends that path.
    if (kept.preview.action === 'move-org-unit' && kept.preview.destination)
      this.moveDestination.set(kept.preview.destination);
    if (kept.phase === 'sending') this.show('progress');
    else if (kept.phase === 'unclear')
      this.fail({ text: ACCOUNT_UNCLEAR_TEXT, action: 'retry' });
    else if (kept.phase === 'accepted') void this.follow(kept.displayId);
    else {
      this.confirmations.dismissRefusal();
      this.refuse(kept.refusal, kept.preview.destination, kept.orgUnitPath);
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

  private refuse(
    refusal: AccountRefusal,
    destination: string | null = null,
    orgUnitPath: string | null = null,
  ): void {
    if (isDestinationRefusal(refusal)) {
      this.refuseDestination(
        refusal,
        destination ?? this.preview()?.destination ?? '',
        orgUnitPath,
      );
      return;
    }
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

  /**
   * A destination refusal returns to the destination step, keeps the grid selection, clears
   * the choice, shows its text above the field, and reads the tree again. The preview is dead.
   */
  private refuseDestination(
    refusal: AccountRefusal,
    destination: string,
    orgUnitPath: string | null = null,
  ): void {
    this.preview.set(null);
    this.unitId.set(null);
    this.moveDestination.set(null);
    this.query.set('');
    this.destinationAlert.set(
      this.destinationRefusalText(refusal, destination, orgUnitPath),
    );
    this.openDestination();
  }

  /** Show the refusal that waited for this person's next destination step, and clear it. */
  private showLateDestinationRefusal(refusal: MoveDestinationRefusal): void {
    this.unitId.set(null);
    this.query.set('');
    this.destinationAlert.set(
      this.destinationRefusalText(
        refusal.refusal,
        refusal.destination,
        refusal.orgUnitPath ?? null,
      ),
    );
    this.destinations.take();
  }

  private destinationRefusalText(
    refusal: AccountRefusal,
    destination: string,
    orgUnitPath: string | null,
  ): string {
    // 400 names its orgUnitPath answer; 409 names the path of the request (S4-F2 section 6).
    const path =
      refusal === 'destination-outside-scope'
        ? (orgUnitPath ?? destination)
        : destination;
    return accountRefusal(refusal, path).text;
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
  protected readonly ACCOUNT_FIND_UNIT_LABEL = ACCOUNT_FIND_UNIT_LABEL;
  protected readonly ACCOUNT_UNITS_LOADING_TEXT = ACCOUNT_UNITS_LOADING_TEXT;
  protected readonly accountSelectedPathText = accountSelectedPathText;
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
