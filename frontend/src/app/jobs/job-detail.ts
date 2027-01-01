import {
  Component,
  ElementRef,
  Injector,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatTabsModule } from '@angular/material/tabs';
import type {
  JobAttributeRowView,
  JobOperation,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { expiryClock } from '../expiry-clock';
import { devicesReadable } from '../devices/devices.store';
import { usersReadable } from '../users/users.store';
import {
  SHEET_OPEN_LABEL,
  SHEET_SAVED_LINE,
  exportExpiredText,
  exportFileFactList,
  exportFileHref,
} from '../devices/device-export-messages';
import {
  JOB_STATUS_LABELS,
  actionLabel,
  formatTimestamp,
  statusTone,
} from './job-fields';
import {
  attentionCount,
  beforeText,
  canReconcile,
  cancelBanner,
  cancelLine,
  cancelQuestion as buildCancelQuestion,
  cancelState,
  formatTime,
  identityLine,
  importPlanLine,
  isCommandOperation,
  isFinishedJob,
  jobCounters,
  latestActivityLine,
  openAccountCounters,
  openUserImportCounters,
  operationChip,
  operationLabel,
  operationNumber,
  operationsFooter,
  observedText,
  outcomeNotes,
  pathParts,
  reasonLine,
  requestedText,
  rowFailureText,
  scopeHeading,
  userImportPlanLine,
  userImportSourceLine,
  withAccountTotals,
  type CancelQuestion,
  type JobCounter,
} from './job-detail-fields';
import { JobDetailStore, OPERATIONS_PAGE_SIZE } from './job-detail.store';
import { userImportProgress } from './job-fields';
import {
  ALL_CHANGES_LABEL,
  ALL_ROWS_LABEL,
  CATEGORY_PAGE_SIZE,
  FAILED_ROWS_LABEL,
  LOADING_RESULTS,
  NO_CATEGORY_CHANGES,
  RESULTS_VIEW_LABEL,
  RESULT_ROWS_UNAVAILABLE,
  USER_IMPORT_PAGE_SIZE,
  VALUE_PAGE_SIZE,
  accountColumns,
  accountResultRow,
  categoryResultRow,
  categoryRowsFooter,
  userImportResultRows,
  valueEmptyText,
  valueResultRow,
  valueRowsFooter,
  valueRowsShowAttribute,
  type AccountResultRow,
  type CategoryResultRow,
  type UserImportResultRow,
  type ValueResultRow,
} from './job-result-fields';
import { JobCancelDialog } from './job-cancel-dialog';

/**
 * One job of design 2.5 (frames 104:209, 231:4707, and 228:4524).
 * The page reads the job, its Latest activity, and the visible operations page.
 */
@Component({
  selector: 'app-job-detail',
  imports: [RouterLink, MatButtonModule, MatTabsModule, JobCancelDialog],
  templateUrl: './job-detail.html',
  styleUrls: ['./job-detail.css', './job-result.css'],
})
export class JobDetailPage implements OnChanges, OnDestroy {
  readonly displayId = input.required<string>();
  protected readonly store = inject(JobDetailStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  /** The job and person whose data the open panel belongs to. */
  private shownJobId: string | null = null;
  private shownIdentity: string | null = null;
  /** The clock that flips a ready file or an open plan to Expired at its deadline (UI-08). */
  private readonly now = expiryClock(() => {
    const job = this.store.job();
    const fileExpiry = job?.exportFile?.expiresAt ?? null;
    if (fileExpiry) return fileExpiry;
    return job?.action === 'validate-user-import' && job.plan?.state === 'open'
      ? job.plan.expiresAt
      : null;
  });

  constructor() {
    // Another job or another person must not show the previous failure panel.
    effect(() => {
      const jobId = this.store.job()?.jobId ?? null;
      const identity = this.auth.session()?.identity.id ?? null;
      untracked(() => {
        if (jobId === this.shownJobId && identity === this.shownIdentity)
          return;
        this.shownJobId = jobId;
        this.shownIdentity = identity;
        this.inspecting.set(null);
      });
    });
    // A lost job clears the open question and moves focus to Back to jobs.
    effect(() => {
      const missing = this.store.missing();
      const job = this.store.job();
      if (!missing && job) return;
      untracked(() => {
        this.cancelOpen.set(false);
        if (!job) this.inspecting.set(null);
        if (missing) this.focusCancel();
      });
    });
    // A read that removes Cancel closes the open question with the built refusal.
    effect(() => {
      const job = this.store.job();
      if (!job || !this.cancelOpen() || job.canCancel) return;
      untracked(() => {
        this.cancelOpen.set(false);
        this.store.cancelError.set(
          'You do not have permission to cancel this job.',
        );
        this.focusCancel();
      });
    });
  }

  /** The failed operation whose evidence panel is open. */
  protected readonly inspecting = signal<JobOperation | null>(null);
  protected readonly canReconcile = computed(() => {
    const job = this.store.job();
    return job ? canReconcile(this.auth, job) : false;
  });
  /** The Reconcile grant of one unknown row. A row of an import job answers its own grant. */
  protected readonly canReconcileRow = (operation: JobOperation): boolean => {
    const job = this.store.job();
    return job ? canReconcile(this.auth, job, operation) : false;
  };
  protected readonly canOpenDevices = computed(() =>
    devicesReadable(this.auth),
  );
  /** The eye of a value row opens the user details page, as the users grid eye does. */
  protected readonly canOpenUsers = computed(() => usersReadable(this.auth));
  protected readonly statusLabel = (status: keyof typeof JOB_STATUS_LABELS) =>
    JOB_STATUS_LABELS[status];
  protected readonly statusTone = statusTone;
  protected readonly actionLabel = actionLabel;
  protected readonly formatTimestamp = formatTimestamp;
  protected readonly formatTime = formatTime;
  protected readonly operationLabel = operationLabel;
  protected readonly cancelBanner = cancelBanner;
  protected readonly operationChip = operationChip;
  protected readonly isCommandOperation = isCommandOperation;
  protected readonly beforeText = beforeText;
  protected readonly requestedText = requestedText;
  protected readonly observedText = observedText;
  protected readonly pathParts = pathParts;
  protected readonly rowFailureText = rowFailureText;
  protected readonly outcomeNotes = (
    operation: JobOperation,
  ): readonly string[] => {
    const job = this.store.job();
    return job ? outcomeNotes(job, operation) : [];
  };

  protected readonly heading = computed(() => {
    const job = this.store.job();
    return job ? actionLabel(job.action) : 'Job details';
  });
  protected readonly subtitle = computed(() => {
    const job = this.store.job();
    if (!job) return '';
    return `Job ${job.displayId} · ${JOB_STATUS_LABELS[job.status]}`;
  });
  protected readonly scope = computed(() => {
    const job = this.store.job();
    return job ? scopeHeading(job) : '';
  });
  protected readonly identity = computed(() => {
    const job = this.store.job();
    return job ? identityLine(job) : '';
  });
  /** The Deprovision reason line of the identity card (record D12). */
  protected readonly reason = computed(() => {
    const job = this.store.job();
    return job ? reasonLine(job) : null;
  });
  /**
   * The import line of a plan job: its import (behavior 10, G7 A).
   */
  protected readonly importPlan = computed(() => {
    const job = this.store.job();
    return job ? importPlanLine(job) : null;
  });
  /** The import line of a user change job: a link to its validation job (S5-F3b scope 6). */
  protected readonly importLink = computed(() => {
    const job = this.store.job();
    if (!job || job.action !== 'apply-user-import') return null;
    const label = importPlanLine(job);
    return job.importDisplayId && label
      ? { id: job.importDisplayId, label }
      : null;
  });
  /** The mode and file name line of a user validation identity card (S5-F3b scope 4). */
  protected readonly userImportSource = computed(() => {
    const job = this.store.job();
    return job ? userImportSourceLine(job) : null;
  });
  /** The plan line of a user validation identity card; an expired open plan reads Plan expired. */
  protected readonly userImportPlan = computed(() => {
    const job = this.store.job();
    return job ? userImportPlanLine(job, this.now()) : null;
  });
  /** The change job link of a user validation, from its planJobs (S5-F3b scope 4). */
  protected readonly userImportChanges = computed(() => {
    const job = this.store.job();
    if (!job || job.action !== 'validate-user-import') return null;
    const planJob = job.planJobs?.[0] ?? null;
    return planJob
      ? { id: planJob.displayId, label: `Changes ${planJob.displayId}` }
      : null;
  });
  protected readonly counters = computed<readonly JobCounter[]>(() => {
    const job = this.store.job();
    if (!job) return [];
    if (this.isUserImport() && !this.store.userImportTotals())
      return openUserImportCounters(job);
    const counted = this.countedJob();
    return counted ? jobCounters(counted) : openAccountCounters(job);
  });
  protected readonly attention = computed(() => {
    const job = this.store.job();
    return job ? attentionCount(job) : 0;
  });
  /** Whether the toolbar offers the cancel, shows it disabled, or hides it. */
  protected readonly cancelControl = computed(() => {
    const job = this.store.job();
    return job ? cancelState(job) : 'none';
  });
  /** The question of the open cancel dialog. */
  protected readonly cancelQuestion = computed<CancelQuestion | null>(() => {
    const job = this.countedJob() ?? this.store.job();
    return job ? buildCancelQuestion(job) : null;
  });
  /** The request line of the identity card. It stays after the job ends. */
  protected readonly cancelIdentity = computed(() => {
    const job = this.store.job();
    return job ? cancelLine(job) : null;
  });
  /** The banner shows until every operation settles (choice 9). */
  protected readonly showCancelBanner = computed(() => {
    const job = this.store.job();
    return !!job?.cancelRequest && !isFinishedJob(job.status);
  });
  protected readonly cancelOpen = signal(false);
  protected readonly isRefresh = computed(
    () => this.store.job()?.action === 'refresh-inventory',
  );
  /** An export hides the counters and operation results (behavior 9). */
  protected readonly isExport = computed(
    () => this.store.job()?.action === 'export-devices',
  );
  /** A user export also hides the counters and operation results (S5-F2). */
  protected readonly isUserExport = computed(
    () => this.store.job()?.action === 'export-users',
  );
  /**
   * An import validation of a user file hides the counters and the results table, as a device
   * validation does. A user change job shows the change table.
   */
  protected readonly isImport = computed(() => {
    const action = this.store.job()?.action;
    return (
      action === 'validate-device-import' || action === 'validate-user-import'
    );
  });
  /** A user import change job (S5-F3b). The action decides, never the CHG prefix. */
  protected readonly isUserImport = computed(
    () => this.store.job()?.action === 'apply-user-import',
  );
  /** The File card of a finished export, or the report download of a report job (Eng-lead ruling 1). */
  protected readonly SHEET_SAVED_LINE = SHEET_SAVED_LINE;
  protected readonly SHEET_OPEN_LABEL = SHEET_OPEN_LABEL;
  protected readonly exportFile = computed(() => {
    const job = this.store.job();
    if (!job) return null;
    if (job.action === 'report-changes') {
      const ready =
        job.status === 'completed' || job.status === 'completed-with-errors';
      return {
        name: `change-report-${job.displayId}.json`,
        glyph: 'description',
        sheet: false,
        sheetUrl: null,
        facts: '',
        expired: false,
        pending: !ready,
        line: ready ? '' : 'The report file is not ready yet.',
        href: `/api/audit/reports/${job.displayId}/file`,
        downloadLabel: 'Download report',
        canDownload: true,
        ready: true,
      };
    }
    const file = job.exportFile;
    if (!file) return null;
    const userExport = job.action === 'export-users';
    // A user export file is a ready CSV with no Sheet and no expiry (S5-F2). Any other
    // answer is invalid and gives no file link. A Sheet phase is never user work (F6).
    if (
      userExport &&
      job.status !== 'completed' &&
      job.status !== 'completed-with-errors'
    )
      return null;
    if (
      userExport &&
      (file.format !== 'csv' ||
        file.sheetUrl !== null ||
        file.expiresAt !== null ||
        file.sizeBytes === null ||
        job.phase?.name === 'create-sheet')
    )
      return null;
    // A retained user detail after a failed refresh permits no download until a current
    // valid answer arrives (S5-F2 F1). The facts and Ready label stay.
    const staleDecision =
      userExport && (this.store.stale() || this.store.offline());
    // A Sheet never expires, so it holds no expiry (Drive slice design section 1).
    const expiresAt = file.expiresAt;
    const expired = expiresAt !== null && Date.parse(expiresAt) <= this.now();
    const ready =
      job.status === 'completed' || job.status === 'completed-with-errors';
    return {
      name: file.name,
      glyph: file.format === 'sheet' ? 'table_chart' : 'csv',
      sheet: file.format === 'sheet',
      sheetUrl: file.sheetUrl,
      facts: exportFileFactList(file).join(' · '),
      expired,
      pending: false,
      ready,
      line:
        expiresAt === null
          ? file.format === 'sheet'
            ? SHEET_SAVED_LINE
            : ''
          : expired
            ? exportExpiredText(expiresAt)
            : `Available until ${formatTimestamp(expiresAt)}`,
      href: userExport
        ? `/api/users/exports/${encodeURIComponent(job.displayId)}/file`
        : exportFileHref(job.displayId),
      downloadLabel: 'Download CSV',
      // The server decides who gets the file. Without the right, the card shows no download.
      canDownload: staleDecision ? false : file.canDownload,
    };
  });
  protected readonly activity = computed(() => {
    const job = this.store.job();
    const counted = this.countedJob();
    if (!counted) return job ? this.accountWait() : '';
    // The plan line flips with the page clock, so Latest activity reads the same state.
    if (
      job?.action === 'validate-user-import' &&
      job.importSummary?.planState === 'open' &&
      this.userImportPlan() === 'Plan expired'
    ) {
      const [first] = userImportProgress(counted);
      return `${formatTime(counted.latestActivity.at)} · ${first}. Plan expired.`;
    }
    return latestActivityLine(counted);
  });
  protected readonly footer = computed(() => {
    const job = this.store.job();
    if (!job) return '';
    return operationsFooter(job, {
      attention: this.store.attention(),
      pageIndex: this.store.shownIndex(),
      pageSize: OPERATIONS_PAGE_SIZE,
      shown: this.store.operations().length,
      hasNext: !!this.store.nextCursor(),
    });
  });

  /** The table that the job page shows in place of the device operation table. */
  protected readonly resultKind = computed(() => this.store.resultKind());
  /** The noun of the paging labels: operations, changes, or results. */
  protected readonly pagingNoun = computed(() =>
    this.resultKind() === 'category'
      ? 'changes'
      : this.isValue() || this.isAccount() || this.isUserImport()
        ? 'results'
        : 'operations',
  );
  protected readonly isCategory = computed(
    () => this.resultKind() === 'category',
  );
  protected readonly isValue = computed(() => this.resultKind() === 'value');
  protected readonly isAccount = computed(
    () => this.resultKind() === 'account',
  );
  /**
   * The job with its true counts. An account job takes them from its row totals, so it
   * holds none before the first totals.
   */
  private readonly countedJob = computed(() => {
    const job = this.store.job();
    if (!job) return job;
    if (this.isAccount()) {
      const totals = this.store.accountTotals();
      return totals && withAccountTotals(job, totals);
    }
    if (this.isUserImport()) {
      const totals = this.store.userImportTotals();
      return totals && withAccountTotals(job, totals.users);
    }
    return job;
  });
  /** The category result table of CA state 07, with the built change chips. */
  protected readonly categoryRows = computed<readonly CategoryResultRow[]>(() =>
    this.store
      .categoryRows()
      .map((row, index) => categoryResultRow(row, index)),
  );
  protected readonly categoryEmpty = NO_CATEGORY_CHANGES;
  protected readonly categoryFooter = computed(() =>
    categoryRowsFooter({
      pageIndex: this.store.shownIndex(),
      pageSize: CATEGORY_PAGE_SIZE,
      shown: this.store.categoryRows().length,
      total: this.store.categoryTotal(),
    }),
  );
  /** The two views of the value, account, and user import results. */
  protected readonly views = computed(() => [
    {
      value: 'all' as const,
      label: this.isUserImport() ? ALL_CHANGES_LABEL : ALL_ROWS_LABEL,
    },
    { value: 'failed' as const, label: FAILED_ROWS_LABEL },
  ]);
  protected readonly resultsViewLabel = RESULTS_VIEW_LABEL;
  protected readonly attributeView = computed(() => this.store.attributeView());
  /** The server totals of both views, or null before the first rows of an account or user job. */
  protected readonly resultTotals = computed(() =>
    this.isAccount()
      ? this.store.accountTotals()
      : this.isValue()
        ? this.store.attributeTotals()
        : null,
  );
  /** The counts of the two tabs: changes of the user import, rows of the other tables. */
  protected readonly viewCounts = computed(() => {
    if (this.isUserImport()) {
      const totals = this.store.userImportTotals();
      return totals
        ? {
            all: totals.changes.all,
            failed: totals.changes.failed + totals.changes.unknown,
          }
        : null;
    }
    return this.resultTotals();
  });
  protected readonly resultFooter = computed(() => {
    if (this.isUserImport()) {
      const totals = this.viewCounts();
      if (!totals) return '';
      return valueRowsFooter({
        pageIndex: this.store.shownIndex(),
        pageSize: USER_IMPORT_PAGE_SIZE,
        shown: this.store
          .userImportRows()
          .reduce((sum, row) => sum + row.changes.length, 0),
        total: totals[this.store.attributeView()],
      });
    }
    const totals = this.resultTotals();
    if (!totals) return '';
    const rows = this.isAccount()
      ? this.store.accountRows()
      : this.store.attributeRows();
    return valueRowsFooter({
      pageIndex: this.store.shownIndex(),
      pageSize: VALUE_PAGE_SIZE,
      shown: rows.length,
      total: totals[this.store.attributeView()],
    });
  });
  /** The change lines of the user import result table (S5-F3b scope 6). */
  protected readonly userImportRows = computed<readonly UserImportResultRow[]>(
    () =>
      userImportResultRows(this.store.userImportRows(), {
        page: this.store.shownIndex(),
        pageCount: this.store.userImportPageCount(),
      }),
  );
  /** The value result table of UM state 10. */
  protected readonly valueRows = computed<readonly ValueResultRow[]>(() =>
    this.store.attributeRows().map((row) => valueResultRow(row)),
  );
  /** A loaded page of more than one attribute names each row's attribute (K27 rule). */
  protected readonly valueShowsAttribute = computed(() =>
    valueRowsShowAttribute(this.store.attributeRows()),
  );
  protected readonly valueEmpty = computed(() =>
    valueEmptyText(this.store.attributeView()),
  );
  /** The account result table of S4 state 05. Its action names the value columns. */
  protected readonly accountColumns = computed(() => {
    const job = this.store.job();
    return job && accountColumns(job.action);
  });
  protected readonly accountRows = computed<readonly AccountResultRow[]>(() =>
    this.store.accountRows().map(accountResultRow),
  );
  /** The line in place of counts or rows that no answer has given. */
  private readonly accountWait = computed(() =>
    this.store.operationsError() ? RESULT_ROWS_UNAVAILABLE : LOADING_RESULTS,
  );
  /** The line of an account table without rows. Only a server total of 0 calls a view empty. */
  protected readonly accountMessage = computed(() => {
    const view = this.store.attributeView();
    const count = this.isUserImport()
      ? this.viewCounts()?.[view]
      : this.store.accountTotals()?.[view];
    return count === 0 ? valueEmptyText(view) : this.accountWait();
  });

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['displayId']) void this.store.init(this.displayId());
  }

  ngOnDestroy(): void {
    this.store.leave();
  }

  protected refresh(): void {
    void this.store.refresh();
  }

  protected previous(): void {
    this.store.previous();
  }

  protected next(): void {
    this.store.next();
  }

  protected toggleAttention(): void {
    this.store.setAttention(!this.store.attention());
  }

  protected reconcile(operation: JobOperation): void {
    void this.store.reconcile(operation);
  }

  /** Read the chosen view of the value results from its first page. */
  protected setAttributeView(view: JobAttributeRowView): void {
    this.store.setAttributeView(view);
  }

  /** Open the question. A stored request, a held request, or a hidden control opens nothing. */
  protected requestCancel(): void {
    if (this.cancelControl() !== 'request' || this.store.cancelling()) return;
    this.cancelOpen.set(true);
  }

  /** "Keep job running" and Escape close the question and return focus (UI-09). */
  protected keepRunning(): void {
    this.cancelOpen.set(false);
    this.focusCancel();
  }

  /**
   * The request is not optimistic. The question stays open with its confirm disabled
   * until the answer, then focus returns to the control (UI-09).
   */
  protected async confirmCancel(): Promise<void> {
    await this.store.cancel();
    this.cancelOpen.set(false);
    this.focusCancel();
  }

  /**
   * Focus the cancel control after the question closes (UI-09). The control stays
   * focusable while disabled, and a job that disappeared focuses Back to jobs.
   */
  private focusCancel(): void {
    afterNextRender(
      () => {
        const host = this.host.nativeElement;
        const target =
          host.querySelector<HTMLElement>('#cancel-job') ??
          host.querySelector<HTMLElement>('#job-refresh') ??
          host.querySelector<HTMLElement>('#job-missing-back');
        target?.focus();
      },
      { injector: this.injector },
    );
  }

  protected counterText(counter: JobCounter): string {
    return counter.value === null ? '—' : counter.value.toLocaleString('en-US');
  }

  /**
   * One PATCH settles every field of an operation, so every row of that operation shares the
   * pending Reconcile state. A click marks one field row, and its siblings read the same mark.
   */
  protected isReconciling(operation: JobOperation): boolean {
    const marks = this.store.reconciling();
    if (marks.has(operation.operationId)) return true;
    const number = operationNumber(operation.operationId);
    if (number === null) return false;
    for (const operationId of marks)
      if (operationNumber(operationId) === number) return true;
    return false;
  }

  /** Inspect failure opens a panel inside the operations region (scope item 5). */
  protected inspect(operation: JobOperation): void {
    this.inspecting.set(operation);
    // The panel renders in the same change detection pass. Focus its Close control
    // after the DOM settles, so Escape and Tab continue from the panel (UI-09).
    afterNextRender(
      () =>
        setTimeout(() =>
          this.host.nativeElement
            .querySelector<HTMLButtonElement>('#failure-close')
            ?.focus(),
        ),
      { injector: this.injector },
    );
  }

  /** Closing returns focus to the Inspect failure control of the same row (UI-09). */
  protected closeInspect(): void {
    const operation = this.inspecting();
    this.inspecting.set(null);
    if (!operation) return;
    afterNextRender(
      () =>
        this.host.nativeElement
          .querySelector<HTMLElement>(
            `[data-operation="${operation.operationId}"]`,
          )
          ?.focus(),
      { injector: this.injector },
    );
  }
}
