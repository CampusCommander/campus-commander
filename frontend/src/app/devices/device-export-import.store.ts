import {
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  CsvError,
  createCsvReader,
  deviceImportRefusalText,
  googleDriveAccessSchema,
  googleDriveCauseSchema,
  googleDriveImportReceiptSchema,
  googleDriveSessionSchema,
  googleDriveTabListSchema,
  jobDetailSchema,
  jobEventSchema,
  jobImportPlanSchema,
  jobOperationsPageSchema,
  DEVICE_IMPORT_MODE_DEFAULT,
  type DeviceExportFormat,
  type DeviceImportCounts,
  type DeviceImportMode,
  type DeviceImportReportView,
  type GoogleDriveAccess,
  type GoogleDriveCause,
  type GoogleDriveImportAccess,
  type GoogleDriveSession,
  type GoogleDriveTab,
  type JobDetail,
  type JobExecutionCounts,
  type JobExportPurpose,
  type JobImportPlan,
  type JobOperation,
  type JobSchedule,
  type JobSummary,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { JobReader, type JobRevisions } from '../jobs/job-reader';
import { LiveFeeds, type LiveFeedSubscription } from '../jobs/live-feeds';
import type { JobEventSource } from '../jobs/job-stream';
import { operationNumber } from '../jobs/job-detail-fields';
import {
  DEVICE_EXPORT_IMPORT_PROFILE,
  type DeviceExportImportTypes,
} from './device-export-import-profile';
import {
  EXPORT_ROW_LIMIT,
  SHEET_ACCOUNT_ALERT,
  SHEET_UNREACHABLE_ALERT,
  type ExportHelpTopic,
} from './device-export-messages';
import {
  DRIVE_SESSION_RENEW_MS,
  IMPORT_DRIVE_ACCOUNT_ALERT,
  IMPORT_DRIVE_TABS_ALERT,
  IMPORT_DRIVE_UNREACHABLE_ALERT,
  IMPORT_DRIVE_WRONG_TYPE_ALERT,
  IMPORT_EMPTY_FILE_REFUSAL,
  IMPORT_FILE_LIMIT_BYTES,
  IMPORT_HEADER_SAMPLE_BYTES,
  IMPORT_NOT_UTF8_REFUSAL,
  IMPORT_PICKER_FAILED_ALERT,
  IMPORT_READ_FAILURE,
  importDriveFailureTextFor,
  importReportPath,
  importSizeRefusal,
  importUploadPathFor,
} from './device-import-messages';
import type {
  ExportImportProfile,
  ExportImportTypes,
  ImportProfile,
  ImportReceipt,
  ImportReport,
  ImportResults,
  ImportView,
  ChangeRowTotals,
  ReportContext,
  ResultsTabKey,
} from './export-import-profile';
import {
  GoogleDrivePicker,
  type GooglePickerDocument,
} from './google-drive-picker';
import { GoogleDriveRead } from './google-drive-read';
import { REPORT_TABS } from './device-import-messages';

/** The surfaces of one dialog, in the order of design section 9 (states 02 to 24). */
export type DeviceExportDialogStep =
  | 'configure'
  | 'monitor'
  | 'file'
  | 'schedule'
  | 'import'
  | 'validation'
  | 'report'
  | 'confirm'
  | 'results';

/** The header check of a chosen file (states 09 and 10). */
export interface ImportFileState {
  readonly file: File;
  readonly name: string;
  readonly sizeBytes: number;
  /** A file above the cap never uploads (design section 4). */
  readonly check: 'passed' | 'refused' | 'too-large';
  /** The header refusal, one sentence per paragraph (states 10 and 23). */
  readonly refusal: string;
  /** The columns of the file header, for the file facts. */
  readonly columns: number;
}

/** The two Source cards of the import (states 05 to 13). */
export type ImportSource = 'upload' | 'drive';

/** The Drive file that the Picker returned, and the state of its header check (states 07 and 08). */
export interface DriveFileChoice {
  readonly fileId: string;
  readonly name: string;
  readonly kind: 'sheet' | 'csv';
  readonly sizeBytes: number | null;
  readonly lastEditedUtc: number | null;
  /** The tabs of a Sheet, in the order of the tab answer. Empty for a CSV file. */
  readonly tabs: readonly GoogleDriveTab[];
  /** The chosen tab of a Sheet. A CSV file carries null. */
  readonly tabId: number | null;
  /** `reading` keeps Start validation disabled until the header answer arrives. */
  readonly check: 'reading' | 'passed' | 'refused';
  /** The header refusal or the file note, one sentence per paragraph. */
  readonly refusal: string;
  /** The columns of the checked header, for the file facts. */
  readonly columns: number;
}

/** The job that the browser tab returns to after the dialog closes (design section 9, behavior 6). */
export interface ActiveExportJob {
  displayId: string;
  purpose: JobExportPurpose;
  /** The format of the job, so its phase list names the right last phase (states 02 and 03). */
  format: DeviceExportFormat;
  /** The selected records that the export scope left out, from the receipt (S1-B8, E12). */
  omittedCount: number;
}

/** One read of the report: the answer, or the sentence that replaced it (R4). */
interface ReportRead<T extends ExportImportTypes> {
  readonly report: ImportResults<T> | null;
  readonly error: string;
  /** The read proved the rows gone or unreadable, so the rows must leave the screen. */
  readonly clearRows?: boolean;
  /** A 409 scope-changed of a report read asks for Validate again. */
  readonly scopeChanged?: boolean;
}

/** The state of the current report or results read (R93). */
export type ImportReadState = 'reading' | 'ready' | 'failed' | 'refused';

/** The plan that needs a new validation before Execute, bound to its ID and revision (R93). */
export interface ImportRevalidation {
  readonly displayId: string;
  readonly planId: string | null;
  readonly revision: number | null;
  readonly accessScope: boolean;
  readonly message: string;
}

/** An import action answer that only a detail read begun after it can reconcile. */
interface ImportOutcomeGate {
  readonly displayId: string;
  readonly entry: number;
  readonly afterSeq: number;
  /** The report refusal count when this outcome was recorded; a later refusal wins. */
  readonly refusedAt: number;
  readonly kind: 'execute' | 'cancel' | 'revalidate';
  /** The plan that the answer returned, applied to the active import. */
  readonly plan: JobImportPlan | null;
  /** Validate again proved the stored source file gone. */
  readonly sourceExpired: boolean;
  /** Execute answered scope-changed or category-changed. */
  readonly scopeChanged: boolean;
  /** The refusal named the access scope, not the attributes. */
  readonly accessScope?: boolean;
  /** An Execute answer that proves nothing: Execute waits for a current read. */
  readonly uncertain: boolean;
  /** The review step shows the refusal after the action answer. */
  readonly toReport: boolean;
  /** Execute succeeded outside the view that sent it, so its plan waits for the read. */
  readonly deferPlan: boolean;
  /** The refusal sentence of the report action bar. */
  readonly actionError: string;
  /** The Execute sentence that stays after an uncertain answer. */
  readonly executeError: string;
}

/** The plan stays open when the scope of Execute changes before a new validation. */
const PLAN_STAYS_OPEN_TEXT =
  'Cannot reach Campus Commander. The plan stays open.';

/**
 * The state of the Export, Reports, and Import dialog of one grid (design section 9).
 *
 * The store lives for the browser tab, so the Bulk Actions entry returns to the person's running
 * or finished export after the dialog closes. Done releases that job.
 *
 * Each grid has one subclass, and each subclass is one instance with its own state. The subclass
 * names its profile and nothing else. The wrapper of the grid provides the subclass under this
 * class, so the shared dialog reads the store of its own grid.
 */
export abstract class ExportImportStore<
  T extends ExportImportTypes = ExportImportTypes,
> {
  /**
   * The values of the grid. An accessor answers at every time. A field of the subclass would not
   * exist yet while the field initializers of this class run (ES2022).
   */
  abstract get profile(): ExportImportProfile<T>;

  /** The import part of this grid, or null for a grid that exports only. */
  protected imports(): ImportProfile<T> | null {
    return this.profile.imports ?? null;
  }

  /**
   * A grid refuses a start before it sends. Null lets the request through, and '' refuses with
   * no visible sentence. The refusal never touches the network.
   */
  protected beforeSubmit(_request: T['request']): string | null {
    return null;
  }

  /**
   * A job detail is checked before it reaches the screen. A grid with its own job rules answers
   * false for a detail of another person, action, or purpose.
   */
  protected acceptDetail(_detail: JobDetail, _displayId: string): boolean {
    return true;
  }

  /** A check that `acceptDetail` refused leaves no stale detail or link on the screen. */
  protected refuseDetail(): void {
    this.failed(false);
  }

  /**
   * Whether a job link opens the dialog while its detail read runs. A grid with its own
   * landing rules returns false, so no dialog shows before the detail passes its check.
   */
  protected opensWhileReading(): boolean {
    return true;
  }

  /** The session, person, or permission version reset every held answer and the dialog. */
  protected afterReset(): void {
    // Device exports keep the shared reset behavior.
  }

  /**
   * An invalid receipt or a lost answer leaves the start unconfirmed. A grid that never
   * repeats an unconfirmed start blocks another send until a new setup opens.
   */
  protected onUncertainStart(): void {
    // Device exports keep the shared start flow.
  }

  /** Whether a reopened setup resumes a held start of the same person and purpose (S5-F2 F4). */
  protected reconcilesPendingStart(): boolean {
    return false;
  }

  /** Whether a failed detail refresh drops the shown job and its file link (S5-F2 F1). */
  protected discardsDetailOnReadFailure(): boolean {
    return false;
  }

  /**
   * A grid checks the person, the permission version, the rights, the online state, and the
   * connection with its generation before an import request. Null lets it through.
   */
  protected beforeImportSend(
    _kind: 'upload' | 'cancel' | 'revalidate' | 'execute',
  ): string | null {
    return null;
  }

  /** The current reason that a send is blocked, with no side effect (a grid hook). */
  importBlocked(
    kind: 'upload' | 'cancel' | 'revalidate' | 'execute',
  ): string | null {
    return this.beforeImportSend(kind);
  }

  /** A refused detail read of an import leaves no rows, link, or plan button. */
  protected importDetailRefused(
    _status: number | null,
    _reason: string | null,
  ): void {
    // Device exports keep the shared refusal.
  }

  /** Clears the shown rows and facts of a reopened import while keeping its selected tab and page. */
  protected hideImportView(): void {
    this.detailFresh.set(false);
    this.reportClearSeq++;
    this.reportState.set('reading');
    this.reportError.set('');
    this.clearReportTotalsError();
    this.reportLines.set([]);
    this.reportEntries.set(0);
    this.reportCounts.set(null);
    this.plan.set(null);
    this.acceptedPlan = null;
    this.reportRefresh.set(null);
    this.reportChanges.set(null);
    this.stopResults();
    this.reportTotals.set({
      proposed: null,
      rejected: null,
      warnings: null,
      failed: null,
      'not-run': null,
    });
    this.reportPages.set({
      proposed: 1,
      rejected: 1,
      warnings: 1,
      failed: 1,
      'not-run': 1,
    });
    this.resultUsers.set(null);
  }

  /** A failed import detail read removes the rows, the link, and the plan buttons. */
  protected clearImportView(): void {
    this.detailFresh.set(false);
    this.reportClearSeq++;
    this.reportState.set('refused');
    this.reportError.set('');
    this.clearReportTotalsError();
    this.resultsError.set('');
    this.actionError.set('');
    this.reportLines.set([]);
    this.reportEntries.set(0);
    this.reportCounts.set(null);
    this.plan.set(null);
    this.acceptedPlan = null;
    // The report of the closed view is stale too: drop its facts, cached pages, and totals.
    this.reportJob = null;
    this.reportRevision = null;
    this.reportRefresh.set(null);
    this.reportChanges.set(null);
    this.stopResults();
    this.reportTotals.set({
      proposed: null,
      rejected: null,
      warnings: null,
      failed: null,
      'not-run': null,
    });
    this.reportPages.set({
      proposed: 1,
      rejected: 1,
      warnings: 1,
      failed: 1,
      'not-run': 1,
    });
    this.reportView.set('proposed');
    this.reportPage.set(0);
    this.resultUsers.set(null);
  }

  /** The send times of the click fence of one import request per click. */
  private readonly sendTimes = new Map<string, number>();

  /** True when another press of the same send falls inside its one-click window. */
  private fenced(kind: string): boolean {
    const window = this.imports()?.sendFenceMs ?? 0;
    if (window <= 0) return false;
    const now = Date.now();
    const last = this.sendTimes.get(kind) ?? 0;
    if (last !== 0 && now - last < window) return true;
    this.sendTimes.set(kind, now);
    return false;
  }

  private clearFence(): void {
    this.sendTimes.clear();
  }

  private readonly auth = inject(AuthStore);
  /** The root injector's lifetime: its destroy clears the monitor wait, reader, and feed. */
  private readonly destroyRef = inject(DestroyRef);
  /** The Google Picker and the browser header reads of the Drive import (states 05 to 08). */
  private readonly picker = inject(GoogleDrivePicker);
  private readonly driveReader = inject(GoogleDriveRead);
  /** Opens the one live stream of the tab. Tests replace it. */
  eventSource: (url: string) => JobEventSource = (url) => new EventSource(url);

  readonly open = signal(false);
  readonly purpose = signal<JobExportPurpose>('edit');
  readonly step = signal<DeviceExportDialogStep>('configure');
  readonly scheduleReceipt = signal<JobSchedule | null>(null);
  /** The selected count of the configure step (states 02 and 07). */
  readonly count = signal(0);
  /** The displayed grid columns of a report, in grid order (state 07). */
  readonly columns = signal<readonly T['column'][]>([]);
  /** The help pane's topic, or null while the pane is closed (state 06). */
  readonly helpTopic = signal<ExportHelpTopic | null>(null);
  readonly displayId = signal<string | null>(null);
  readonly job = signal<JobDetail | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly submitting = signal(false);
  readonly submitError = signal('');
  /** The chosen Format of the configure step (state 01). Reports keeps CSV (ruling 1). */
  readonly format = signal<DeviceExportFormat>('csv');
  /** The Sheet export access that `GET /api/google/drive` answers (states 01 and 04). */
  readonly driveAccess = signal<GoogleDriveAccess['sheetExport'] | null>(null);
  /** The access read of the open configure step. The card stays disabled until it answers. */
  readonly driveReading = signal(false);
  /** The alert of a refused or an unreachable Sheet access (states 04 and 12). */
  readonly driveAlert = signal('');
  /** The access read count, so a late answer cannot replace the answer of a newer open. */
  private driveRead = 0;
  /** The jobs that the Bulk Actions entries return to until Done releases them (behavior 6). */
  readonly activeJobs = signal<
    Readonly<Record<JobExportPurpose, ActiveExportJob | null>>
  >({ edit: null, report: null });
  /**
   * The omitted count of the export that the dialog shows. Only the receipt holds the count, so
   * it answers for the retained job of this purpose while its display ID is the shown one
   * (V2-1 A, choice 26). Done, a new identity, and a new configure step answer 0.
   */
  readonly omittedCount = computed(() => {
    const active = this.activeJobs()[this.purpose()];
    return active?.displayId === this.displayId() ? active.omittedCount : 0;
  });
  /** The tab's own import, so Import returns to a running validation or an open plan. */
  readonly activeImport = signal<string | null>(null);

  /** The Source group of the import (states 05 to 13). Upload is the first card. */
  readonly importSource = signal<ImportSource>('upload');
  /** The file that the Picker returned, with its checked tab (states 07 and 08). */
  readonly driveFile = signal<DriveFileChoice | null>(null);
  /** The Drive access that `GET /api/google/drive` answers (states 05, 11, and 12). */
  readonly driveImportAccess = signal<GoogleDriveImportAccess | null>(null);
  /** The alert of a refused or an unreachable Drive (states 12 and 13). */
  readonly importDriveAlert = signal('');
  /** The tab read or the header check of a chosen Drive file runs. */
  readonly driveBusy = signal(false);
  /**
   * The last Drive session, bound to the person who minted it. The browser sends its token to the
   * Picker and to Google, so another person never receives it (B1).
   */
  private driveSession: {
    readonly principal: string | null;
    readonly session: GoogleDriveSession;
    readonly expiresAt: number;
  } | null = null;
  /** The one session mint of this person and entry. A late answer of another one is dropped. */
  private driveMint: {
    readonly principal: string | null;
    readonly epoch: number;
    readonly entry: number;
    readonly promise: Promise<GoogleDriveSession | null>;
  } | null = null;
  /** The chosen Drive file's read count, so a late read cannot replace a newer choice. */
  private driveChoice = 0;
  /** The open Picker. A callback of an earlier open never chooses a file. */
  private driveOpen = 0;

  /** The setup step of the import (states 09 and 10). */
  readonly mode = signal<DeviceImportMode>(DEVICE_IMPORT_MODE_DEFAULT);
  readonly importFile = signal<ImportFileState | null>(null);
  readonly importError = signal('');
  readonly readingFile = signal(false);
  /** The upload of states 09 and 12. */
  readonly uploading = signal(false);
  readonly uploadError = signal('');
  /**
   * The person asked to stop the validation of this entry (design section 9, td:760). The wish
   * waits while the job has no execution and sends the cancel again on a job read (R97).
   */
  readonly stopRequested = signal(false);
  /** The mode and file name of the job, for the subtitle of a 480 px step (state 12). */
  readonly importName = signal('');

  /** The report step of states 13 to 15 and 18 to 22. */
  readonly reportCounts = signal<DeviceImportCounts | null>(null);
  readonly reportRefresh = signal<T['refresh'] | null>(null);
  readonly reportChanges = signal<T['changes'] | null>(null);
  readonly plan = signal<JobImportPlan | null>(null);
  readonly reportView = signal<ImportView>('proposed');
  readonly reportPage = signal(0);
  readonly reportLines = signal<readonly T['line'][]>([]);
  /** The entries of the page that the pager counts, which is not its line count. */
  readonly reportEntries = signal(0);
  readonly reportTotals = signal<Readonly<Record<ImportView, number | null>>>({
    proposed: null,
    rejected: null,
    warnings: null,
    failed: null,
    'not-run': null,
  });
  readonly reportPages = signal<Readonly<Record<ImportView, number>>>({
    proposed: 1,
    rejected: 1,
    warnings: 1,
    failed: 1,
    'not-run': 1,
  });
  /** The user totals of the newest results page (user import band). */
  readonly resultUsers = signal<ChangeRowTotals | null>(null);
  /** A current job read has passed for this open dialog. */
  readonly detailFresh = signal(true);
  /** An import opened on a retained job reads its detail before any prior screen shows. */
  readonly importReading = signal(false);
  /** Detail reads in flight and a job-changed event whose read has not finished. */
  private readonly detailReads = signal(0);
  private readonly detailStale = signal(false);
  readonly detailRefreshing = computed(
    () => this.detailReads() > 0 || this.detailStale(),
  );
  /** An Execute outcome of the active import whose post-outcome read has not passed. */
  private readonly outcomePendingId = signal<string | null>(null);
  readonly executeOutcomePending = computed(() => {
    const id = this.outcomePendingId();
    return id !== null && id === this.displayId();
  });
  private outcomeGate: ImportOutcomeGate | null = null;
  /** A reopened confirmation keeps its step once the fresh report facts name the open plan. */
  private reopenConfirm: {
    readonly displayId: string;
    readonly entry: number;
  } | null = null;
  /** Bumped when a report refusal clears the report, so older answers may not paint. */
  private reportClearSeq = 0;
  /** The state of the current report or results read (R93, findings 3315 to 3317). */
  readonly reportState = signal<ImportReadState>('reading');
  /** A refused read clears the table, so no row, count, or tab is usable until a read passes. */
  readonly reportUnavailable = computed(() => this.reportState() === 'refused');
  /**
   * The need to validate again before Execute (R93). It binds to the plan ID and revision,
   * and only a new validation or an executed plan clears it.
   */
  readonly revalidation = signal<ImportRevalidation | null>(null);
  /** A scope-changed refusal hides the rejected-row download until a new validation. */
  readonly scopeRefused = computed(
    () => this.revalidation()?.accessScope === true,
  );
  /** Counts report refusals, so an outcome recorded before a refusal cannot restore it. */
  private reportRefusalSeq = 0;
  private detailReadSeq = 0;
  private detailEventSeq = 0;
  /** Validate again found the uploaded file gone; the review offers Import again. */
  readonly sourceExpired = signal(false);
  readonly reportLoading = signal(false);
  readonly reportError = signal('');
  /** The failed tab count read of the current cycle; a count that failed is never current. */
  readonly reportTotalsError = signal('');
  /** The view whose tab count read failed, so that view's recovery clears the error (3317). */
  private reportTotalsErrorView: ImportView | null = null;
  /** The plan cancel and Validate again requests (states 19 and 20). */
  readonly actionBusy = signal(false);
  readonly actionError = signal('');
  /**
   * An Execute answered `scope-changed` or `category-changed`. The review shows Validate
   * again and the disabled Execute until a new validation or an executed plan ends it (R93).
   */
  readonly executeScopeChanged = computed(() => this.revalidation() !== null);
  /** An Execute answer proved nothing: Execute waits for a current job read. */
  readonly executeUncertain = signal(false);

  /** The Execute confirmation of state 16: the typed phrase and its request. */
  readonly typedPhrase = signal('');
  readonly executeBusy = signal(false);
  readonly executeError = signal('');
  /** The jobs of an executed plan and the changes by outcome (design section 8). */
  readonly planJobs = signal<readonly JobSummary[]>([]);
  readonly executionCounts = signal<JobExecutionCounts | null>(null);
  /** The operations of the changes on the shown results page, by `<displayId>-<number>`. */
  readonly resultOps = signal<ReadonlyMap<string, JobOperation>>(new Map());
  readonly resultsLoading = signal(false);
  readonly resultsError = signal('');

  /** The plan holds a one-way change, so Execute needs the typed word (section 7, step 2). */
  readonly needsTypedWord = computed(() => {
    const changes = this.reportChanges();
    return (
      changes !== null && (this.imports()?.typedWord.needed(changes) ?? false)
    );
  });
  /** The complete change total of the plan (state 16 and the All changes pill of section 8). */
  readonly planChanges = computed(() => {
    const changes = this.reportChanges();
    return changes === null ? 0 : (this.imports()?.plan.changes(changes) ?? 0);
  });
  /** The records that the plan changes. A record with two changes counts once (R2). */
  readonly planRecords = computed(() => {
    const counts = this.reportCounts();
    return counts === null ? 0 : (this.imports()?.plan.records(counts) ?? 0);
  });
  /** The views of the results table: All changes, Failed, and the optional Not run tab. */
  readonly resultsView = computed<ResultsTabKey>(() =>
    this.reportView() === 'failed'
      ? 'failed'
      : this.reportView() === 'not-run'
        ? 'not-run'
        : 'proposed',
  );
  /** The display IDs of the plan jobs, so an event of any of them refreshes the results. */
  readonly planJobIds = computed(() =>
    this.planJobs().map((job) => job.displayId),
  );

  /** The header check refuses a file, so the primary action stays disabled (state 10). */
  readonly importReady = computed(() => {
    if (this.importSource() === 'drive') {
      const file = this.driveFile();
      return (
        file?.check === 'passed' &&
        !this.uploading() &&
        !this.driveBusy() &&
        !this.submitting()
      );
    }
    const file = this.importFile();
    return (
      file?.check === 'passed' &&
      !this.uploading() &&
      !this.readingFile() &&
      !this.uploadPending
    );
  });
  /** The Drive card is enabled only when the access answer allows it (states 05 and 11). */
  readonly driveImportAvailable = computed(
    () => this.driveImportAccess()?.available === true,
  );
  /** A running validation can be stopped, and closing the dialog keeps it running. */
  readonly validating = computed(() => {
    const job = this.job();
    return (
      this.uploading() ||
      (this.step() === 'validation' && !!job && !finished(job))
    );
  });
  /** The changes of the current report page (states 13 to 15). */
  readonly reportShown = computed(() => this.reportLines().length);
  /** The job on screen holds a page of its shown view. A reset clears each total (R4). */
  private readonly pageShown = computed(
    () => this.reportTotals()[this.reportView()] !== null,
  );
  /**
   * The current accepted plan of this tab's import (design section 9, behavior 7). Once the
   * report holds facts for this import, its plan owns the note, so a cancelled plan or an
   * expired plan never reads as an open plan from the older job detail.
   */
  readonly importPlan = computed<JobImportPlan | null>(() => {
    const displayId = this.activeImport();
    if (!displayId) return null;
    if (this.reportJob === displayId && this.reportCounts() !== null)
      return this.plan();
    const job = this.job();
    return job?.displayId === displayId ? job.plan : null;
  });

  /** The export request may start: the selection fits the row limit. */
  readonly overLimit = computed(() => this.count() > EXPORT_ROW_LIMIT);
  readonly canExport = computed(
    () => this.count() > 0 && !this.overLimit() && !this.submitting(),
  );
  /** A running export can be closed, and the job keeps running (state 04). */
  readonly running = computed(() => {
    const job = this.job();
    return !!job && !finished(job);
  });
  /** A finished job releases its entry through Done when it has no file (R4). */
  readonly jobFinished = computed(() => {
    const job = this.job();
    return !!job && finished(job);
  });

  private readonly reader = new JobReader(() => this.read());
  private readonly feeds = inject(LiveFeeds);
  /** The one shared connection of `/api/events` in this tab (finding 7). */
  private subscription: LiveFeedSubscription | null = null;
  /**
   * The read that follows a monitor which waits for its file. A `job-changed` message can
   * be lost, so the monitor reads the job's own state until its file arrives (design 8,
   * live updates).
   */
  private monitorRead: ReturnType<typeof setTimeout> | undefined;
  /** The root injector was destroyed, so a late continuation arms no timer or feed. */
  private destroyed = false;
  /** The header check of the last chosen file, so a mode change rechecks the same file. */
  private chosenFile: File | null = null;
  /** Each file choice invalidates the header check of the earlier one. */
  private fileCheck = 0;
  /**
   * The pages that this dialog already read, by job, view, and page. A page keeps the answer
   * that produced it, so showing it again restores the report facts that answer carried (R4).
   */
  private readonly cache = new Map<
    string,
    Map<ImportView, Map<number, ImportResults<T>>>
  >();
  /**
   * The arrival order of accepted report and result pages of a job (R93, findings 3332 and
   * 3333). A cached page older than a newer answer is read again, and an older page never
   * restores older job-wide user totals.
   */
  private pageSeq = 0;
  private readonly answerSeq = new WeakMap<object, number>();
  private readonly newestPageSeq = new Map<string, number>();
  /** Increments on another person. A late answer is dropped. */
  private epoch = 0;
  private identity: string | null = null;
  /** The first effect run records the starting person without clearing fresh store state. */
  private identitySet = false;
  /**
   * The open attempt of the dialog. A new open, close, or Done increments it, so a held answer
   * of an earlier attempt never paints the new view (F2).
   */
  private attempt = 0;
  /** The view lifetime: close, a new import, and a new job end every view update of the old one. */
  private viewToken = 0;
  /** The one live submit. A late answer of an earlier request never touches this one. */
  private nextRequest = 0;
  private activeRequest: number | null = null;
  /** The job whose execution the kept stop waits for; null before its upload receipt. */
  private stopJob: string | null = null;
  /** The kept stop asked the reader for one debounced read after a nothing-to-stop refusal (R97, R98). */
  private stopRefusalRead = false;
  /** The held start of this person and purpose, so a reopened setup resumes it (F4). */
  private pendingStart: {
    readonly requestId: number;
    readonly epoch: number;
    readonly identity: string | null;
    readonly purpose: JobExportPurpose;
    attempt: number;
  } | null = null;
  /** The import entry on screen. A late answer of an earlier entry is dropped. */
  private importEntry = 0;
  /** The one upload before its receipt. A late receipt of an earlier upload is dropped. */
  private uploadToken = 0;
  private uploadPending = false;
  /** The one plan or stop action. Only its own request clears its busy state. */
  private actionRequest = 0;
  /** The job whose report facts the signals hold, and the revision that they reflect. */
  private reportJob: string | null = null;
  private reportRevision: number | null = null;
  /** The page and tab-total reads that may still write (R4). */
  private reportPageRequest = 0;
  private reportTotalsRequest = 0;
  /** The one results read of the page and its operations. Only its own answer writes. */
  private resultsRequest = 0;
  /** One complete results cycle runs at a time, and a request during it coalesces (R4). */
  private resultsBusy = false;
  private resultsQueued = false;
  private resultsFresh = false;
  private resultsWait: Promise<void> = Promise.resolve();
  /** Resolves the wait of the running cycle when that cycle releases the slot (R4). */
  private resultsDone: (() => void) | null = null;
  /**
   * The page and tab that the results must show. A person's choice owns it until a read shows
   * that page, and a background reconcile re-reads it without replacing it (R4).
   */
  private resultsDesired: { page: number; view: ResultsTabKey } | null = null;
  /** The request count of the running cycle, so a stopped cycle cannot clear a newer one. */
  private resultsCycle = 0;
  /** A feed open, a job reentry, or a child revision requires a results reconcile (R5). */
  private resultsReconcile = false;
  /** An event of a plan job reached the dialog, so the results read again (section 8). */
  private planEventPending = false;
  /** The plan revision that the report already accepted, so an older page cannot replace it. */
  private acceptedPlan: { planId: string; revision: number } | null = null;

  constructor() {
    // The root injector owns the monitor wait, the reader, and the feed of this tab.
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.stop();
    });
    effect(() => {
      const session = this.auth.session();
      const identity = session
        ? `${session.identity.id}:${session.identity.permissionVersion}`
        : null;
      const interrupted = this.auth.interrupted?.() ?? false;
      untracked(() => {
        // The first run only records the starting person. Later runs clear the dialog, the
        // retained jobs, and every held answer when the person, the permission version, the
        // session, or its interruption changes (F2, S5-F2).
        if (this.identitySet && (identity !== this.identity || interrupted))
          this.reset();
        this.identity = identity;
        this.identitySet = true;
      });
    });
  }

  /** Export opens the configure step, or the tab's own job while it exists (behavior 6). */
  openExport(count: number, columns: readonly T['column'][] = []): void {
    this.purpose.set('edit');
    this.openFor('edit', count, columns);
  }

  /** Reports opens the configure step with the displayed grid columns (state 07). */
  openReport(count: number, columns: readonly T['column'][]): void {
    this.purpose.set('report');
    this.openFor('report', count, columns);
  }

  /**
   * The Format choice of the configure step (state 01). A Sheet stays unavailable while the
   * access read refuses it, so the step never offers a format that cannot run.
   */
  setFormat(format: DeviceExportFormat): void {
    if (format === 'sheet' && !this.sheetAvailable()) return;
    this.format.set(format);
    this.submitError.set('');
  }

  /** The Sheet export is available when the access read answers at all (state 01). */
  readonly sheetAvailable = computed(
    () => this.driveAccess()?.available === true,
  );

  /**
   * Read the Sheet export access of `GET /api/google/drive` (states 01 and 04). The read calls no
   * Google API, and a failed read names the reachability alert instead of a cause.
   */
  async readDriveAccess(): Promise<void> {
    const read = ++this.driveRead;
    this.driveReading.set(true);
    this.driveAlert.set('');
    this.importDriveAlert.set('');
    this.driveAccess.set(null);
    this.driveImportAccess.set(null);
    try {
      const response = await this.auth.request('/api/google/drive');
      if (read !== this.driveRead) return;
      if (!response.ok) {
        this.driveAlert.set(SHEET_UNREACHABLE_ALERT);
        this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
        return;
      }
      const answer = googleDriveAccessSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (read !== this.driveRead) return;
      if (!answer.success) {
        this.driveAlert.set(SHEET_UNREACHABLE_ALERT);
        this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
        return;
      }
      this.driveAccess.set(answer.data.sheetExport);
      this.driveImportAccess.set(answer.data.driveImport);
    } catch {
      if (read === this.driveRead) {
        this.driveAlert.set(SHEET_UNREACHABLE_ALERT);
        this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
      }
    } finally {
      if (read === this.driveRead) this.driveReading.set(false);
    }
  }

  /** A new configure step starts on CSV and reads the access again. */
  private resetDriveAccess(): void {
    this.driveRead++;
    this.format.set('csv');
    this.driveAccess.set(null);
    this.driveImportAccess.set(null);
    this.driveAlert.set('');
    this.importDriveAlert.set('');
    this.driveReading.set(false);
  }

  /** The Source card of the import. A disabled Drive card never takes the source (state 11). */
  setImportSource(source: ImportSource): void {
    if (source === 'drive' && !this.driveImportAvailable()) return;
    if (this.importSource() === source) return;
    this.importSource.set(source);
    this.importError.set('');
    this.uploadError.set('');
    this.importDriveAlert.set('');
  }

  /**
   * Open the Google Picker with a session token, the saved API key, and the project number
   * (design section 5). Cancel answers null and keeps state 05 unchanged. A Picker of an earlier
   * entry, person, or open never chooses a file (B2).
   */
  async openDrivePicker(): Promise<void> {
    const open = ++this.driveOpen;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const principal = this.identity;
    /** The dialog still shows this Picker open, for the same person and entry. */
    const current = () =>
      open === this.driveOpen &&
      entry === this.importEntry &&
      epoch === this.epoch &&
      principal === this.identity &&
      this.importSource() === 'drive';
    const session = await this.driveToken();
    if (session === null || !current()) return;
    this.importDriveAlert.set('');
    let document: GooglePickerDocument | null;
    try {
      document = await this.picker.open(
        session.accessToken,
        session.apiKey,
        session.appId,
      );
    } catch {
      if (current()) this.importDriveAlert.set(IMPORT_PICKER_FAILED_ALERT);
      return;
    }
    if (!current() || document === null) return;
    await this.chooseDriveFile(document, current);
  }

  /** Read the tabs of a Sheet and check the first tab (state 07). A CSV file needs no tab. */
  private async chooseDriveFile(
    document: GooglePickerDocument,
    before: () => boolean,
  ): Promise<void> {
    const choice = ++this.driveChoice;
    const entry = this.importEntry;
    const fence = this.driveFence(entry, choice);
    /** The answer belongs to the current Picker open, person, entry, and file choice. */
    const current = () => before() && fence();
    const refused = (refusal: string): void => {
      this.driveFile.set({
        fileId: document.fileId,
        name: document.name,
        kind: document.mimeType === 'text/csv' ? 'csv' : 'sheet',
        sizeBytes: document.sizeBytes,
        lastEditedUtc: document.lastEditedUtc,
        tabs: [],
        tabId: null,
        check: 'refused',
        refusal,
        columns: 0,
      });
    };
    const spreadsheet = 'application/vnd.google-apps.spreadsheet';
    if (document.mimeType !== spreadsheet && document.mimeType !== 'text/csv') {
      this.driveFile.set({
        fileId: document.fileId,
        name: document.name,
        kind: 'csv',
        sizeBytes: null,
        lastEditedUtc: document.lastEditedUtc,
        tabs: [],
        tabId: null,
        check: 'refused',
        refusal: IMPORT_DRIVE_WRONG_TYPE_ALERT,
        columns: 0,
      });
      return;
    }
    if (document.mimeType === 'text/csv') {
      const base: DriveFileChoice = {
        fileId: document.fileId,
        name: document.name,
        kind: 'csv',
        sizeBytes: document.sizeBytes,
        lastEditedUtc: document.lastEditedUtc,
        tabs: [],
        tabId: null,
        check: 'reading',
        refusal: '',
        columns: 0,
      };
      if (
        document.sizeBytes !== null &&
        document.sizeBytes > IMPORT_FILE_LIMIT_BYTES
      ) {
        this.driveFile.set({
          ...base,
          check: 'refused',
          refusal: importSizeRefusal(document.sizeBytes),
        });
        return;
      }
      this.driveFile.set(base);
      this.driveBusy.set(true);
      try {
        // A Picker may stay open past the token window, so the header read asks for a current
        // token of this person and entry (B6).
        const session = await this.driveToken();
        if (!current()) return;
        if (session === null) {
          this.driveFile.set({
            ...base,
            check: 'refused',
            refusal: IMPORT_READ_FAILURE,
          });
          return;
        }
        const bytes = await this.driveReader.fileHead(
          session.accessToken,
          document.fileId,
        );
        if (!current()) return;
        this.checkDriveCsv(base, bytes);
      } catch {
        if (current()) {
          this.driveFile.set({
            ...base,
            check: 'refused',
            refusal: IMPORT_READ_FAILURE,
          });
        }
      } finally {
        if (current()) this.driveBusy.set(false);
      }
      return;
    }
    this.driveFile.set({
      fileId: document.fileId,
      name: document.name,
      kind: 'sheet',
      sizeBytes: null,
      lastEditedUtc: document.lastEditedUtc,
      tabs: [],
      tabId: null,
      check: 'reading',
      refusal: '',
      columns: 0,
    });
    this.driveBusy.set(true);
    try {
      let response: Response;
      try {
        response = await this.auth.request(
          `/api/google/drive/files/${encodeURIComponent(document.fileId)}/tabs`,
        );
      } catch {
        // A transport failure is the drafted tab read refusal, not an unhandled rejection (B3).
        if (current()) refused(IMPORT_DRIVE_TABS_ALERT);
        return;
      }
      if (!current()) return;
      const answer = response.ok
        ? googleDriveTabListSchema.safeParse(
            await response.json().catch(() => null),
          )
        : null;
      // The body wait can outlive this entry or file choice, so the write waits for the fence.
      if (!current()) return;
      if (answer === null || !answer.success) {
        refused(IMPORT_DRIVE_TABS_ALERT);
        return;
      }
      const first = answer.data.tabs[0];
      const base: DriveFileChoice = {
        fileId: document.fileId,
        name: document.name,
        kind: 'sheet',
        sizeBytes: null,
        lastEditedUtc: document.lastEditedUtc,
        tabs: answer.data.tabs,
        tabId: first.tabId,
        check: 'reading',
        refusal: '',
        columns: 0,
      };
      this.driveFile.set(base);
      const session = await this.driveToken();
      if (!current()) return;
      if (session === null) {
        this.driveFile.set({
          ...base,
          check: 'refused',
          refusal: IMPORT_DRIVE_TABS_ALERT,
        });
        return;
      }
      await this.checkDriveSheet(base, first.title, session);
    } finally {
      if (current()) this.driveBusy.set(false);
    }
  }

  /** Another tab of the chosen Sheet (state 07). The header check follows the tab. */
  async chooseDriveTab(tabId: number): Promise<void> {
    const file = this.driveFile();
    if (file?.kind !== 'sheet' || file.tabId === tabId) return;
    const tab = file.tabs.find((candidate) => candidate.tabId === tabId);
    if (!tab) return;
    // The tab choice owns the busy slot and the fence before the token wait (B2).
    const choice = ++this.driveChoice;
    const entry = this.importEntry;
    const current = this.driveFence(entry, choice);
    const base: DriveFileChoice = {
      ...file,
      tabId,
      check: 'reading',
      refusal: '',
    };
    this.driveFile.set(base);
    this.driveBusy.set(true);
    try {
      const session = await this.driveToken();
      if (!current()) return;
      if (session === null) {
        this.driveFile.set({
          ...base,
          check: 'refused',
          refusal: IMPORT_DRIVE_TABS_ALERT,
        });
        return;
      }
      await this.checkDriveSheet(base, tab.title, session);
    } finally {
      if (current()) this.driveBusy.set(false);
    }
  }

  /** A mode change rechecks the header of the chosen Drive file (states 07 and 08). */
  private async recheckDriveFile(): Promise<void> {
    const file = this.driveFile();
    if (!file || file.check === 'reading' || this.driveBusy()) return;
    // The recheck owns the busy slot and the fence before the token wait (B2).
    const choice = ++this.driveChoice;
    const entry = this.importEntry;
    const current = this.driveFence(entry, choice);
    const base: DriveFileChoice = { ...file, check: 'reading', refusal: '' };
    this.driveFile.set(base);
    this.driveBusy.set(true);
    try {
      const session = await this.driveToken();
      if (!current()) return;
      if (session === null) {
        this.driveFile.set({
          ...base,
          check: 'refused',
          refusal:
            file.kind === 'sheet'
              ? IMPORT_DRIVE_TABS_ALERT
              : IMPORT_READ_FAILURE,
        });
        return;
      }
      if (file.kind === 'sheet') {
        const tab = file.tabs.find(
          (candidate) => candidate.tabId === file.tabId,
        );
        if (tab === undefined) return;
        await this.checkDriveSheet(base, tab.title, session);
      } else {
        const bytes = await this.driveReader.fileHead(
          session.accessToken,
          file.fileId,
        );
        if (!current()) return;
        this.checkDriveCsv(base, bytes);
      }
    } catch {
      if (current())
        this.driveFile.set({
          ...base,
          check: 'refused',
          refusal:
            file.kind === 'sheet'
              ? IMPORT_DRIVE_TABS_ALERT
              : IMPORT_READ_FAILURE,
        });
    } finally {
      if (current()) this.driveBusy.set(false);
    }
  }

  /** Check the header of one Sheet tab with the browser read (ruling 2). */
  private async checkDriveSheet(
    file: DriveFileChoice,
    tabTitle: string,
    session: GoogleDriveSession,
  ): Promise<void> {
    const current = this.driveFence(this.importEntry, this.driveChoice);
    let header: readonly string[];
    try {
      const rows = await this.driveReader.sheetRows(
        session.accessToken,
        file.fileId,
        tabTitle,
      );
      header = rows[0] ?? [];
    } catch {
      if (current())
        this.driveFile.set({
          ...file,
          check: 'refused',
          refusal: IMPORT_DRIVE_TABS_ALERT,
        });
      return;
    }
    if (!current()) return;
    this.applyDriveHeader(file, header);
  }

  /** The header facts of a Drive CSV, from its first 64 KiB (ruling 2). */
  private checkDriveCsv(file: DriveFileChoice, bytes: Uint8Array): void {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
        stream: true,
      });
    } catch {
      this.driveFile.set({
        ...file,
        check: 'refused',
        refusal: IMPORT_NOT_UTF8_REFUSAL,
      });
      return;
    }
    let header: readonly string[];
    try {
      const records = createCsvReader().push(text);
      header = records.length > 0 ? records[0].cells : [];
    } catch (error) {
      this.driveFile.set({
        ...file,
        check: 'refused',
        refusal: csvReadRefusal(error),
      });
      return;
    }
    this.applyDriveHeader(file, header);
  }

  /** The shared header verdict of a Sheet tab and a Drive CSV file. */
  private applyDriveHeader(
    file: DriveFileChoice,
    header: readonly string[],
  ): void {
    const imports = this.imports();
    if (!imports) return;
    this.driveFile.set(
      header.length === 0
        ? {
            ...file,
            check: 'refused',
            refusal: IMPORT_EMPTY_FILE_REFUSAL,
            columns: 0,
          }
        : (() => {
            const match = imports.matchHeaders(header, this.mode());
            return match.ok
              ? { ...file, check: 'passed' as const, columns: header.length }
              : {
                  ...file,
                  check: 'refused' as const,
                  refusal: match.reason,
                  columns: header.length,
                };
          })(),
    );
  }

  /**
   * The fence of one Drive read: its person, entry, and file choice. A late answer of an earlier
   * person, entry, or choice never touches the current one (B2).
   */
  private driveFence(entry: number, choice: number): () => boolean {
    const epoch = this.epoch;
    const principal = this.identity;
    return () =>
      choice === this.driveChoice &&
      entry === this.importEntry &&
      epoch === this.epoch &&
      principal === this.identity;
  }

  /**
   * The session token of the Picker and the browser reads. It renews before it expires, it belongs
   * to the signed-in person, and one mint serves the callers of this entry (B1, B2, B6).
   */
  private async driveToken(): Promise<GoogleDriveSession | null> {
    const principal = this.identity;
    const epoch = this.epoch;
    const entry = this.importEntry;
    /** The answer belongs to this person, epoch, and import entry. */
    const current = () =>
      principal === this.identity &&
      epoch === this.epoch &&
      entry === this.importEntry;
    const held = this.driveSession;
    if (
      held &&
      held.principal === principal &&
      held.expiresAt - Date.now() > DRIVE_SESSION_RENEW_MS
    )
      return held.session;
    if (held && held.principal !== principal) this.driveSession = null;
    const pending = this.driveMint;
    if (
      pending &&
      pending.principal === principal &&
      pending.epoch === epoch &&
      pending.entry === entry
    ) {
      const session = await pending.promise;
      return session !== null && current() ? session : null;
    }
    const promise = this.mintDriveSession(principal, current);
    this.driveMint = { principal, epoch, entry, promise };
    try {
      const session = await promise;
      return session !== null && current() ? session : null;
    } finally {
      if (this.driveMint?.promise === promise) this.driveMint = null;
    }
  }

  /** One mint of the session route, cached only for the person and entry that asked (B1). */
  private async mintDriveSession(
    principal: string | null,
    current: () => boolean,
  ): Promise<GoogleDriveSession | null> {
    try {
      const response = await this.auth.request('/api/google/drive/session', {});
      if (!current()) return null;
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        if (!current()) return null;
        const reason = (body as { reason?: unknown } | null)?.reason;
        const cause = googleDriveCauseSchema.safeParse(
          (body as { cause?: unknown } | null)?.cause,
        );
        this.refuseDriveSession(
          typeof reason === 'string' ? reason : null,
          cause.success ? cause.data : null,
        );
        return null;
      }
      const answer = googleDriveSessionSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!current()) return null;
      if (!answer.success) {
        this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
        return null;
      }
      this.driveSession = {
        principal,
        session: answer.data,
        expiresAt: Date.parse(answer.data.expiresAt),
      };
      return answer.data;
    } catch {
      if (current()) this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
      return null;
    }
  }

  /** A refused session leaves Upload as the source (state 12). */
  private refuseDriveSession(
    reason: string | null,
    cause: GoogleDriveCause | null,
  ): void {
    this.driveSession = null;
    if (reason === 'drive-unavailable' && cause !== null) {
      this.driveImportAccess.set({ available: false, cause });
      if (cause === 'account')
        this.importDriveAlert.set(IMPORT_DRIVE_ACCOUNT_ALERT);
      // The card is now disabled, so Upload takes over and Start stays disabled until a file.
      this.importSource.set('upload');
      this.driveBusy.set(false);
      return;
    }
    this.importDriveAlert.set(IMPORT_DRIVE_UNREACHABLE_ALERT);
  }

  /** The dialog is open on the active import of this display ID, in any view lifetime. */
  private showsImport(displayId: string): boolean {
    return (
      this.open() && this.displayId() === displayId && this.purpose() === 'edit'
    );
  }

  /**
   * Record an import action answer and hold every plan action until a detail read that
   * begins after it passes. The answer paints only into an open view of the same import.
   */
  private recordImportOutcome(
    gate: Omit<ImportOutcomeGate, 'entry' | 'afterSeq' | 'refusedAt'>,
  ): void {
    const recorded: ImportOutcomeGate = {
      ...gate,
      entry: this.importEntry,
      afterSeq: this.detailReadSeq,
      refusedAt: this.reportRefusalSeq,
    };
    this.outcomeGate = recorded;
    if (gate.kind === 'execute') this.outcomePendingId.set(gate.displayId);
    if (this.displayId() === gate.displayId) this.detailFresh.set(false);
    if (!this.showsImport(gate.displayId)) return;
    this.applyOutcome(recorded, false);
    this.requestRead();
  }

  /** Apply the settled fields of one import action answer to the view of its own import. */
  private applyOutcome(gate: ImportOutcomeGate, settling: boolean): void {
    if (this.displayId() !== gate.displayId) return;
    if (this.step() === 'results') return;
    // A report refusal recorded after this outcome is newer and owns the screen (finding 1).
    if (settling && this.reportRefusalSeq !== gate.refusedAt) return;
    if (gate.plan && (!gate.deferPlan || settling))
      this.applyReturnedPlan(gate.plan);
    if (gate.executeError !== '') this.executeError.set(gate.executeError);
    if (gate.uncertain && !settling) this.executeUncertain.set(true);
    if (gate.sourceExpired) this.sourceExpired.set(true);
    if (gate.scopeChanged) {
      const existing = this.revalidation();
      if (existing === null || existing.displayId !== gate.displayId)
        this.requireRevalidation(
          this.plan(),
          gate.accessScope === true,
          gate.actionError,
        );
    }
    if (gate.actionError !== '') this.actionError.set(gate.actionError);
    if (gate.toReport) {
      this.step.set('report');
      this.helpTopic.set(null);
    }
  }

  /** Apply a plan returned by an action answer; a newer plan of the same identity stays. */
  private applyReturnedPlan(plan: JobImportPlan): void {
    const current = this.plan();
    if (
      current !== null &&
      current.planId === plan.planId &&
      current.revision > plan.revision
    )
      return;
    this.plan.set(plan);
    this.acceptedPlan = { planId: plan.planId, revision: plan.revision };
  }

  /** Records that this plan needs a new validation before Execute, bound to its identity (R93). */
  private requireRevalidation(
    plan: JobImportPlan | null,
    accessScope: boolean,
    message: string,
  ): void {
    const displayId = this.displayId();
    if (!displayId) return;
    this.revalidation.set({
      displayId,
      planId: plan?.planId ?? null,
      revision: plan?.revision ?? null,
      accessScope,
      message,
    });
    if (message !== '') this.actionError.set(message);
  }

  /** A new validation or an executed plan clears the need to validate again (R93). */
  private clearRevalidation(): void {
    const record = this.revalidation();
    if (record === null) return;
    this.revalidation.set(null);
    if (this.actionError() === record.message) this.actionError.set('');
  }

  /**
   * Applies the recorded need to validate again to the readable facts of the shown plan (R93).
   * The same plan keeps it and restores its notice. Another plan is a new validation and ends
   * it. A later readable report never clears the same plan's requirement.
   */
  private settleRevalidation(plan: JobImportPlan | null): void {
    const record = this.revalidation();
    if (record === null) return;
    if (record.displayId !== this.displayId()) {
      this.clearRevalidation();
      return;
    }
    if (
      plan === null ||
      plan.state === 'executed' ||
      plan.state === 'cancelled'
    ) {
      this.clearRevalidation();
      return;
    }
    if (record.planId === null) {
      this.revalidation.set({
        ...record,
        planId: plan.planId,
        revision: plan.revision,
      });
    } else if (
      plan.planId !== record.planId ||
      plan.revision !== record.revision
    ) {
      this.clearRevalidation();
      return;
    }
    const settled = this.revalidation();
    if (settled !== null && settled.message !== '')
      this.actionError.set(settled.message);
  }

  /** While a read is not ready, the read error owns the one notice (R93). */
  private clearRequirementNotice(): void {
    const record = this.revalidation();
    if (record !== null && this.actionError() === record.message)
      this.actionError.set('');
  }

  /**
   * A report read refused the rows of the current report. Every cached and pending page of
   * that report leaves, the read state is refused, and one current notice stays (R93, guard 10).
   */
  private applyReportRefusal(outcome: ReportRead<T>, displayId: string): void {
    const priorPlan = this.plan();
    this.reportClearSeq++;
    this.reportPageRequest++;
    this.reportTotalsRequest++;
    this.reportRefusalSeq++;
    this.reportState.set('refused');
    this.clearReportTotalsError();
    // The latest refusal owns the screen: earlier action notices and recovery states leave.
    this.sourceExpired.set(false);
    this.cache.delete(displayId);
    this.reportLoading.set(false);
    this.reportLines.set([]);
    this.reportEntries.set(0);
    // The review facts leave with a refused report; an executed plan stays for its results.
    // The job-wide user totals stay for the results band, which counts users in each state.
    if (this.step() !== 'results') {
      this.reportCounts.set(null);
      this.reportRefresh.set(null);
      this.reportChanges.set(null);
      this.plan.set(null);
      this.acceptedPlan = null;
      this.resultUsers.set(null);
    }
    this.reportRevision = null;
    this.stopResults();
    this.resultOps.set(new Map());
    this.resultsLoading.set(false);
    this.reportTotals.set({
      proposed: null,
      rejected: null,
      warnings: null,
      failed: null,
      'not-run': null,
    });
    this.reportPages.set({
      proposed: 1,
      rejected: 1,
      warnings: 1,
      failed: 1,
      'not-run': 1,
    });
    if (outcome.scopeChanged && this.step() !== 'results') {
      this.reportError.set('');
      this.requireRevalidation(
        priorPlan,
        true,
        this.imports()?.texts.executeRefusal(409, 'scope-changed') ?? '',
      );
    } else {
      if (this.step() === 'results') this.clearRevalidation();
      this.actionError.set('');
      this.reportError.set(
        outcome.error !== ''
          ? outcome.error
          : (this.imports()?.texts.stateUnavailable ??
              'This import is unavailable.'),
      );
    }
  }

  /**
   * Import opens its setup step, or the tab's own import while its validation runs or its plan
   * stays open (notes choice 14, eng-lead answer 3). A pending upload returns with its Stop
   * intent, so closing the dialog never starts a second upload (R3).
   */
  openImport(): void {
    if (!this.imports()) return;
    this.viewToken++;
    this.purpose.set('edit');
    this.open.set(true);
    this.helpTopic.set(null);
    this.submitError.set('');
    this.error.set('');
    const active = this.activeImport();
    if (active) {
      // The retained report or results of this import own its screen. Another flow's Done
      // resets the shared step, so reentry restores the step from its own facts (R3).
      const keepConfirm = this.step() === 'confirm';
      const results = this.reportJob === active && this.step() === 'results';
      const report = this.reportJob === active && this.reportCounts() !== null;
      this.step.set(
        results
          ? 'results'
          : keepConfirm
            ? 'confirm'
            : report || this.step() === 'report'
              ? 'report'
              : 'validation',
      );
      this.reopenConfirm = keepConfirm
        ? { displayId: active, entry: this.importEntry }
        : null;
      this.openJob(active);
      return;
    }
    this.reopenConfirm = null;
    if (this.uploadPending || this.uploadError()) {
      // The upload that this tab started is still the one on screen. Its Stop intent stays.
      this.step.set(this.uploadPending ? 'validation' : 'import');
      this.startFeed();
      return;
    }
    // A fresh setup shows no earlier job, so a held read of that job cannot change this step (R5).
    this.detachImport();
    this.resetImport();
    this.step.set('import');
    this.resetDriveAccess();
    if (this.profile.drive) void this.readDriveAccess();
  }

  /** The Activity row of an export or an import opens the dialog at the job's step (behavior 5). */
  openJob(displayId: string): void {
    // A stop wish bound to one job ends when the dialog opens another job (R97). An unbound
    // wish still waits for the receipt of its pending upload (R3).
    if (
      this.stopRequested() &&
      this.stopJob !== null &&
      this.stopJob !== displayId
    )
      this.clearStop();
    this.attempt++;
    this.viewToken++;
    const deferred = !this.open() && !this.opensWhileReading();
    if (!deferred) {
      this.open.set(true);
      // An import step stays on its own step until the read names the job's step.
      if (!this.isImportStep()) this.step.set('monitor');
      this.helpTopic.set(null);
    }
    this.submitError.set('');
    this.job.set(null);
    this.error.set('');
    this.displayId.set(displayId);
    if (this.imports()?.requiresFreshDetail) {
      this.detailFresh.set(false);
      this.importReading.set(true);
    }
    this.loading.set(true);
    // A reentry reconciles the retained results page, even without an IMP revision change (R5).
    this.resultsReconcile = true;
    this.startFeed();
    this.requestRead();
  }

  /** Closing keeps the job for the Bulk Actions entry (behavior 6). */
  close(): void {
    this.attempt++;
    this.viewToken++;
    this.open.set(false);
    this.helpTopic.set(null);
    this.importReading.set(false);
    this.stop();
    this.stopResults();
  }

  /** Done releases the current entry's job, so its next entry starts a new export (behavior 6). */
  done(): void {
    if (this.step() === 'report' || this.step() === 'results') {
      // Done belongs to this import: release it and clear the import entry.
      this.activeImport.set(null);
      this.resetImport();
    } else {
      // Done belongs to an export or a Reports entry. A pending import of this tab keeps
      // its receipt and its Stop intent, so this Done never resets the import state (R3).
      this.releaseActive(this.purpose());
    }
    this.close();
    this.step.set('configure');
    this.displayId.set(null);
    this.job.set(null);
    this.scheduleReceipt.set(null);
    this.count.set(0);
    this.columns.set([]);
  }

  /** Import again starts a new import and releases the finished one (states 19 to 24). */
  importAgain(): void {
    // Import again keeps the Source card of the failed run, with no file chosen (state 13).
    const source = this.importSource();
    this.viewToken++;
    this.attempt++;
    this.activeImport.set(null);
    this.reader.stop();
    this.stopFeed();
    this.resetImport();
    this.importSource.set(
      source === 'drive' && this.driveImportAvailable() ? 'drive' : 'upload',
    );
    this.displayId.set(null);
    this.job.set(null);
    this.loading.set(false);
    this.error.set('');
    this.clearFence();
    this.step.set('import');
  }

  toggleHelp(topic?: ExportHelpTopic): void {
    if (this.helpTopic() !== null) {
      this.helpTopic.set(null);
      return;
    }
    this.helpTopic.set(topic ?? this.defaultHelpTopic());
  }

  setHelpTopic(topic: ExportHelpTopic): void {
    this.helpTopic.set(topic);
  }

  /** The help opens on the topic of the current step (composition choice 5). */
  private defaultHelpTopic(): ExportHelpTopic {
    const step = this.step();
    if (step === 'import' || step === 'validation') return 'import';
    if (step === 'report' || step === 'confirm' || step === 'results')
      return 'review';
    return this.purpose() === 'report' ? 'report' : 'export';
  }

  /**
   * Submit the export route (design sections 1 and 5). The dialog follows the job by its
   * display ID as soon as the receipt arrives.
   */
  async submit(request: T['request']): Promise<boolean> {
    if (this.submitting()) return false;
    const blocked = this.beforeSubmit(request);
    if (blocked !== null) {
      if (blocked) this.submitError.set(blocked);
      return false;
    }
    const requestId = ++this.nextRequest;
    const epoch = this.epoch;
    const identity = this.identity;
    const attempt = this.attempt;
    this.activeRequest = requestId;
    this.pendingStart = {
      requestId,
      epoch,
      identity,
      purpose: request.purpose,
      attempt,
    };
    this.submitting.set(true);
    this.submitError.set('');
    /** The answer belongs to the current principal and the current request. */
    const owned = () => epoch === this.epoch && identity === this.identity;
    /** The dialog attempt still owns this start, including a reopened setup (F4). */
    const attemptCurrent = () => this.currentStartAttempt(requestId);
    /** The dialog still shows the entry that sent this request. */
    const sameEntry = () =>
      owned() &&
      attemptCurrent() &&
      this.activeRequest === requestId &&
      this.open() &&
      this.step() === 'configure' &&
      this.purpose() === request.purpose;
    try {
      const response = await this.auth.request(
        this.profile.routes.exports,
        request,
      );
      if (!owned()) return false;
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        if (!owned()) return false;
        // A Sheet export that Google refused names its cause, and CSV stays available
        // (states 04 and 12, Drive slice design sections 1 and 6). The answer of an entry
        // that the dialog left changes no visible state: another flow may own the screen.
        const cause = driveRefusal(body);
        if (request.format === 'sheet' && cause !== null) {
          if (sameEntry()) {
            this.driveAccess.set({ available: false, cause });
            this.format.set('csv');
            if (cause === 'account') this.driveAlert.set(SHEET_ACCOUNT_ALERT);
          }
          return false;
        }
        // A Sheet export that Google could not reach keeps CSV available (section 6). Its
        // alert and format stay with the entry that submitted, like the refusal above.
        if (
          request.format === 'sheet' &&
          response.status === 503 &&
          reasonOf(body) === 'google-unavailable'
        ) {
          if (sameEntry()) {
            this.driveAlert.set(SHEET_UNREACHABLE_ALERT);
            this.format.set('csv');
          }
          return false;
        }
        const message = this.profile.texts.exportRefusal(
          response.status,
          reasonOf(body),
          { purpose: request.purpose, count: this.count() },
        );
        if (!owned()) return false;
        if (sameEntry()) this.submitError.set(message);
        return false;
      }
      const receipt = this.profile.answers.exportReceipt.safeParse(
        await response.json().catch(() => null),
      );
      if (!owned()) return false;
      if (!receipt.success) {
        if (owned() && attemptCurrent()) this.onUncertainStart();
        if (sameEntry())
          this.submitError.set(this.profile.texts.exportReceiptUnexpected);
        return false;
      }
      // The accepted job belongs to its entry, even after the dialog moved on.
      if (receipt.data.schedule) {
        if (!sameEntry()) return true;
        this.scheduleReceipt.set(receipt.data.schedule);
        this.step.set('schedule');
        this.job.set(null);
        this.error.set('');
        return true;
      }
      this.retain({
        displayId: receipt.data.displayId,
        purpose: request.purpose,
        // A grid without Google Sheets sends no format, and its file is a CSV file.
        format: request.format ?? 'csv',
        // Only the receipt holds the count (S1-B8, choice 26).
        omittedCount: receipt.data.omittedCount,
      });
      if (!sameEntry()) return true;
      this.step.set('monitor');
      this.displayId.set(receipt.data.displayId);
      this.job.set(null);
      this.error.set('');
      this.startFeed();
      this.requestRead();
      return true;
    } catch {
      if (owned() && attemptCurrent()) this.onUncertainStart();
      if (sameEntry())
        this.submitError.set(this.profile.texts.exportUnreachable);
      return false;
    } finally {
      // Only the owning request clears the fence of its successor.
      if (this.activeRequest === requestId) {
        this.activeRequest = null;
        this.pendingStart = null;
        this.submitting.set(false);
      }
    }
  }

  /**
   * The mode choice of state 09. The header check follows the mode: Sync changes needs the
   * Checksum column, and Sync all rows ignores it.
   */
  setImportMode(mode: DeviceImportMode): void {
    if (this.mode() === mode) return;
    this.mode.set(mode);
    if (this.importSource() === 'drive') {
      void this.recheckDriveFile();
      return;
    }
    if (this.chosenFile) void this.chooseImportFile(this.chosenFile);
  }

  /**
   * Read the first 64 KiB of the chosen file and check its header (states 09 and 10). A file
   * above 1 GiB refuses here and never reaches the upload (design section 4).
   */
  async chooseImportFile(file: File): Promise<void> {
    const imports = this.imports();
    if (!imports) return;
    const check = ++this.fileCheck;
    const entry = this.importEntry;
    /** The answer belongs to the current entry and the current file choice. */
    const current = () =>
      check === this.fileCheck && entry === this.importEntry;
    this.chosenFile = file;
    this.importError.set('');
    this.uploadError.set('');
    this.clearStop();
    this.readingFile.set(true);
    const base: ImportFileState = {
      file,
      name: file.name,
      sizeBytes: file.size,
      check: 'passed',
      refusal: '',
      columns: 0,
    };
    try {
      if (file.size > IMPORT_FILE_LIMIT_BYTES) {
        if (current())
          this.importFile.set({
            ...base,
            check: 'too-large',
            refusal: importSizeRefusal(file.size),
          });
        return;
      }
      const header = await readFileHeader(file);
      if (!current()) return;
      if (header === null) {
        this.importFile.set({
          ...base,
          check: 'refused',
          refusal: IMPORT_NOT_UTF8_REFUSAL,
        });
        return;
      }
      if (header.length === 0) {
        this.importFile.set({
          ...base,
          check: 'refused',
          refusal: IMPORT_EMPTY_FILE_REFUSAL,
        });
        return;
      }
      const match = imports.matchHeaders(header, this.mode());
      this.importFile.set(
        match.ok
          ? { ...base, columns: header.length }
          : {
              ...base,
              check: 'refused',
              refusal: match.reason,
              columns: header.length,
            },
      );
    } catch (error) {
      if (current())
        this.importFile.set({
          ...base,
          check: 'refused',
          refusal: csvReadRefusal(error),
        });
    } finally {
      if (current()) this.readingFile.set(false);
    }
  }

  /**
   * Upload the raw file as `text/csv` (design sections 1 and 4). The validation step follows the
   * receipt, and a stop that arrived first cancels the job as soon as its ID exists.
   */
  async startValidation(): Promise<boolean> {
    const imports = this.imports();
    if (!imports) return false;
    if (this.importSource() === 'drive') return this.startDriveValidation();
    const chosen = this.importFile();
    if (!chosen || !this.importReady() || this.uploadPending) return false;
    const blocked = this.beforeImportSend('upload');
    if (blocked !== null) {
      this.uploadError.set(blocked);
      return false;
    }
    if (this.fenced('upload')) return false;
    const requestId = ++this.nextRequest;
    const token = ++this.uploadToken;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    /** The answer belongs to the current principal, entry, and upload. */
    const owned = () => epoch === this.epoch && identity === this.identity;
    const sameUpload = () =>
      owned() && token === this.uploadToken && entry === this.importEntry;
    /** The dialog shows this upload, including its reopened instance after Close. */
    const showing = () =>
      sameUpload() &&
      this.open() &&
      this.purpose() === 'edit' &&
      (this.step() === 'validation' || this.step() === 'import');
    this.uploadPending = true;
    this.activeRequest = requestId;
    this.uploading.set(true);
    this.uploadError.set('');
    this.clearStop();
    this.actionError.set('');
    this.displayId.set(null);
    this.job.set(null);
    this.loading.set(false);
    this.error.set('');
    this.importName.set(chosen.name);
    this.step.set('validation');
    // The report of the entry before this upload is not this upload's report (R4).
    this.resetReportFacts();
    this.clearRevalidation();
    try {
      const response = await this.auth.request(
        importUploadPathFor(imports.routes.imports, this.mode(), chosen.name),
        undefined,
        {
          raw: chosen.file,
          contentType: 'text/csv',
          timeoutMs: UPLOAD_TIMEOUT_MS,
        },
      );
      if (!sameUpload()) return false;
      if (!response.ok) {
        const reason = await refusalReason(response);
        if (!sameUpload()) return false;
        this.uploadPending = false;
        // The owning upload always releases its busy state, even when another entry shows (R3).
        this.uploading.set(false);
        this.uploadError.set(
          imports.texts.uploadRefusal(response.status, reason),
        );
        if (showing()) this.step.set('import');
        return false;
      }
      const receipt = imports.answers.importReceipt.safeParse(
        await response.json().catch(() => null),
      );
      if (!sameUpload()) return false;
      if (!receipt.success) {
        this.uploadPending = false;
        this.uploading.set(false);
        this.uploadError.set(
          imports.texts.uploadUnconfirmed ??
            'Campus Commander answered an unexpected import receipt. Try again.',
        );
        if (showing()) this.step.set('import');
        return false;
      }
      this.accepted(receipt.data, showing());
      return true;
    } catch {
      if (sameUpload()) {
        this.uploadPending = false;
        this.uploading.set(false);
        this.uploadError.set(
          imports.texts.uploadUnconfirmed ??
            'Cannot reach Campus Commander. The file did not upload.',
        );
        if (showing()) this.step.set('import');
      }
      return false;
    } finally {
      if (this.activeRequest === requestId) this.activeRequest = null;
    }
  }

  /**
   * Submit the Drive file by its ID and tab (design section 1). The API reads its own facts, so
   * the browser sends no name and no size.
   */
  private async startDriveValidation(): Promise<boolean> {
    const imports = this.imports();
    if (!imports) return false;
    const file = this.driveFile();
    if (!file || !this.importReady() || this.uploadPending) return false;
    const requestId = ++this.nextRequest;
    const token = ++this.uploadToken;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    /** The answer belongs to the current principal, entry, and submit. */
    const owned = () => epoch === this.epoch && identity === this.identity;
    const sameSubmit = () =>
      owned() && token === this.uploadToken && entry === this.importEntry;
    /** The dialog shows this submit, including its reopened instance after Close. */
    const showing = () =>
      sameSubmit() &&
      this.open() &&
      this.purpose() === 'edit' &&
      (this.step() === 'validation' || this.step() === 'import');
    // The submit reserves its busy slot before the token wait, so a second Start never sends a
    // second import and a late answer never adopts a successor entry (B2).
    this.uploadPending = true;
    this.activeRequest = requestId;
    this.uploading.set(true);
    this.uploadError.set('');
    this.clearStop();
    this.actionError.set('');
    this.displayId.set(null);
    this.job.set(null);
    this.loading.set(false);
    this.error.set('');
    this.importName.set(file.name);
    this.step.set('validation');
    // The report of the entry before this submit is not this submit's report (R4).
    this.resetReportFacts();
    this.clearRevalidation();
    try {
      const session = await this.driveToken();
      if (!sameSubmit()) return false;
      if (session === null) {
        // The session answer already names its cause and, for a refused account, selects Upload.
        this.uploadPending = false;
        this.uploading.set(false);
        if (showing()) this.step.set('import');
        return false;
      }
      const response = await this.auth.request(
        `${imports.routes.imports}/drive`,
        {
          mode: this.mode(),
          fileId: file.fileId,
          tabId: file.kind === 'sheet' ? file.tabId : null,
        },
      );
      if (!sameSubmit()) return false;
      if (!response.ok) {
        const reason = await refusalReason(response);
        if (!sameSubmit()) return false;
        this.uploadPending = false;
        this.uploading.set(false);
        this.uploadError.set(
          importDriveFailureTextFor(
            this.profile.texts.noun,
            response.status,
            reason,
            file.name,
          ),
        );
        if (showing()) this.step.set('import');
        return false;
      }
      const receipt = googleDriveImportReceiptSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!sameSubmit()) return false;
      if (!receipt.success) {
        this.uploadPending = false;
        this.uploading.set(false);
        this.uploadError.set(
          imports.texts.uploadUnconfirmed ??
            'Campus Commander answered an unexpected import receipt. Try again.',
        );
        if (showing()) this.step.set('import');
        return false;
      }
      this.accepted(receipt.data, showing());
      return true;
    } catch {
      if (sameSubmit()) {
        this.uploadPending = false;
        this.uploading.set(false);
        this.uploadError.set(
          'Cannot reach Campus Commander. The file did not upload.',
        );
        if (showing()) this.step.set('import');
      }
      return false;
    } finally {
      if (this.activeRequest === requestId) this.activeRequest = null;
    }
  }

  /**
   * Stop validation sends `POST /api/jobs/{displayId}/cancel` (design section 9). A stop before
   * the receipt cancels the job when its ID arrives, and a stop that meets a job without an
   * execution waits for the next job read (design section 9, td:760, R97).
   */
  async stopValidation(): Promise<boolean> {
    if (this.stopRequested()) return false;
    this.stopRequested.set(true);
    this.stopJob = this.displayId();
    this.stopRefusalRead = false;
    if (!this.displayId()) return true;
    return this.cancelJob();
  }

  /** Ends a stop wish, its target job included. */
  private clearStop(): void {
    this.stopRequested.set(false);
    this.stopJob = null;
    this.stopRefusalRead = false;
  }

  /** One read of each view and page that the report shows (states 13 to 15 and 18 to 22). */
  async openImportReport(): Promise<void> {
    const displayId = this.displayId();
    const job = this.job();
    if (!displayId || !job) return;
    // A report belongs to one job. Another job replaces every fact and every cached page (R4).
    this.step.set('report');
    this.helpTopic.set(null);
    this.resetReportFacts();
    this.reportJob = displayId;
    this.reportRevision = job.revision;
    this.cache.delete(displayId);
    // A file whose every row was rejected opens on its rejected rows (state 22).
    const summary = job.importSummary;
    const first: DeviceImportReportView =
      summary && summary.proposed === 0 && summary.rejected > 0
        ? 'rejected'
        : 'proposed';
    await Promise.all([
      this.showReportPage(first, 0),
      this.readTabTotals(displayId),
    ]);
  }

  /**
   * Behavior 5: the Activity row of an executed import opens its results (design section 8).
   * The IMP detail supplies the jobs and the counts, and one page of the report route supplies
   * the changes.
   */
  private async openResults(
    displayId: string,
    detail: JobDetail,
  ): Promise<void> {
    this.step.set('results');
    this.helpTopic.set(null);
    this.resetReportFacts();
    this.clearRevalidation();
    this.reportJob = displayId;
    this.reportRevision = detail.revision;
    // The executed plan names the results line even when the first page read fails.
    if (detail.plan) {
      this.plan.set(detail.plan);
      this.acceptedPlan = {
        planId: detail.plan.planId,
        revision: detail.plan.revision,
      };
    }
    this.cache.delete(displayId);
    // The first results read owns the whole cycle, so the read that opened it waits (R4).
    await this.requestResults('proposed', 0, true, true);
  }

  /** A tab of the report step or of the results table (states 14, 15, and 17b). */
  async setReportView(view: ImportView): Promise<void> {
    if (this.reportUnavailable()) return;
    if (view === this.reportView()) return;
    const imports = this.imports();
    if (this.step() === 'results') {
      // The results table holds the views of the profile, and each tab starts on
      // the first page. A read in flight coalesces this tab into the next cycle (R4).
      const tabs: readonly ResultsTabKey[] = imports?.results.tabs?.map(
        (tab) => tab.view,
      ) ?? ['proposed', 'failed'];
      if (!tabs.includes(view as ResultsTabKey)) return;
      await this.requestResults(view as ResultsTabKey, 0, false, true);
      return;
    }
    if (view === 'not-run') return;
    const reportViews: readonly ImportView[] =
      imports?.reportTabs?.map((tab) => tab.view) ?? REPORT_TABS;
    if (imports?.reportTabs && !reportViews.includes(view)) return;
    await this.showReportPage(view, 0);
  }

  async nextReportPage(): Promise<void> {
    if (this.reportUnavailable()) return;
    const pages = this.reportPages()[this.reportView()];
    if (this.reportPage() + 1 >= pages) return;
    if (this.step() === 'results') {
      await this.requestResults(
        this.resultsView(),
        this.reportPage() + 1,
        false,
        true,
      );
      return;
    }
    await this.showReportPage(this.reportView(), this.reportPage() + 1);
  }

  async previousReportPage(): Promise<void> {
    if (this.reportUnavailable()) return;
    if (this.reportPage() === 0) return;
    if (this.step() === 'results') {
      await this.requestResults(
        this.resultsView(),
        this.reportPage() - 1,
        false,
        true,
      );
      return;
    }
    await this.showReportPage(this.reportView(), this.reportPage() - 1);
  }

  /** Cancel import cancels the open plan (state 20). Nothing runs, and the report stays. */
  async cancelImport(): Promise<boolean> {
    const imports = this.imports();
    if (!imports) return false;
    const plan = this.plan();
    const displayId = this.displayId();
    if (
      !plan ||
      !displayId ||
      plan.state !== 'open' ||
      !this.detailFresh() ||
      this.detailRefreshing() ||
      this.executeOutcomePending() ||
      this.actionBusy()
    )
      return false;
    const blocked = this.beforeImportSend('cancel');
    if (blocked !== null) {
      this.actionError.set(blocked);
      return false;
    }
    if (this.fenced(`cancel-${displayId}`)) return false;
    const requestId = ++this.actionRequest;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    /** The answer belongs to the current principal, entry, and active import. */
    const owned = () =>
      epoch === this.epoch &&
      identity === this.identity &&
      entry === this.importEntry &&
      (this.activeImport() === displayId || this.displayId() === displayId);
    this.actionBusy.set(true);
    this.actionError.set('');
    try {
      const response = await this.auth.request(
        `${this.importPath(displayId)}/cancel`,
        { planId: plan.planId, planRevision: plan.revision },
      );
      if (!owned()) return false;
      if (!response.ok) {
        const refused = await refusalBody(response);
        if (!owned()) return false;
        const reason = refused.reason;
        const message = importActionFailureTextFor(response.status, reason);
        if (reason === 'plan-conflict' || reason === 'plan-expired') {
          const returned = jobImportPlanSchema.safeParse(
            (refused.body as { plan?: unknown } | null)?.plan,
          );
          const returnedPlan = returned.success ? returned.data : null;
          this.activeImport.set(displayId);
          if (returnedPlan) this.cache.delete(displayId);
          this.recordImportOutcome({
            displayId,
            kind: 'cancel',
            plan: returnedPlan,
            sourceExpired: false,
            scopeChanged: false,
            uncertain: false,
            toReport: true,
            deferPlan: false,
            actionError: message,
            executeError: '',
          });
          if (
            returnedPlan !== null &&
            returnedPlan.state !== 'open' &&
            returnedPlan.state !== 'executed' &&
            this.showsImport(displayId) &&
            this.reportJob === displayId
          ) {
            this.reportPageRequest++;
            this.reportTotalsRequest++;
            void this.refreshReportFacts();
          }
          return false;
        }
        if (this.showsImport(displayId)) this.actionError.set(message);
        return false;
      }
      const answer = imports.answers.cancel.safeParse(
        await response.json().catch(() => null),
      );
      if (!owned()) return false;
      if (!answer.success) {
        if (this.showsImport(displayId))
          this.actionError.set(
            'Campus Commander answered an unexpected plan. Try again.',
          );
        return false;
      }
      this.activeImport.set(displayId);
      this.cache.delete(displayId);
      this.recordImportOutcome({
        displayId,
        kind: 'cancel',
        plan: answer.data.plan,
        sourceExpired: false,
        scopeChanged: false,
        uncertain: false,
        toReport: true,
        deferPlan: false,
        actionError: '',
        executeError: '',
      });
      // A page that left before this answer carries the older plan. Drop it, and read the
      // shown page again from the cancelled plan (R4).
      if (
        answer.data.plan.state !== 'open' &&
        answer.data.plan.state !== 'executed' &&
        this.showsImport(displayId) &&
        this.reportJob === displayId
      ) {
        this.reportPageRequest++;
        this.reportTotalsRequest++;
        void this.refreshReportFacts();
      }
      return true;
    } catch {
      if (owned() && this.showsImport(displayId))
        this.actionError.set(PLAN_STAYS_OPEN_TEXT);
      return false;
    } finally {
      // Only the owning request clears its own busy state, never a successor's (R1).
      if (this.actionRequest === requestId) this.actionBusy.set(false);
    }
  }

  /** Validate again starts a new validation from the stored file (state 19). */
  async revalidate(): Promise<boolean> {
    const imports = this.imports();
    if (!imports) return false;
    const displayId = this.displayId();
    if (
      !displayId ||
      this.executeOutcomePending() ||
      this.actionBusy() ||
      // A cancelled plan offers no Validate again in the dialog. Its post-outcome read can
      // still run while a caller starts the next validation directly.
      (this.plan()?.state !== 'cancelled' &&
        (!this.detailFresh() || this.detailRefreshing()))
    )
      return false;
    const blocked = this.beforeImportSend('revalidate');
    if (blocked !== null) {
      this.actionError.set(blocked);
      return false;
    }
    if (this.fenced(`revalidate-${displayId}`)) return false;
    const requestId = ++this.actionRequest;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    /** The principal, entry, and import of the request; another import never paints. */
    const owned = () =>
      epoch === this.epoch &&
      identity === this.identity &&
      entry === this.importEntry &&
      this.displayId() === displayId;
    this.actionBusy.set(true);
    this.actionError.set('');
    try {
      const response = await this.auth.request(
        `${this.importPath(displayId)}/revalidate`,
        {},
      );
      if (!owned()) return false;
      if (!response.ok) {
        const reason = await refusalReason(response);
        if (!owned()) return false;
        const message =
          imports.texts.revalidateRefusal?.(response.status, reason) ??
          importActionFailureTextFor(response.status, reason);
        if (reason === 'source-expired' || response.status === 410) {
          this.activeImport.set(displayId);
          this.recordImportOutcome({
            displayId,
            kind: 'revalidate',
            plan: null,
            sourceExpired: true,
            scopeChanged: false,
            uncertain: false,
            toReport: true,
            deferPlan: false,
            actionError: message,
            executeError: '',
          });
        } else if (this.showsImport(displayId)) {
          this.actionError.set(message);
        }
        return false;
      }
      const receipt = imports.answers.importReceipt.safeParse(
        await response.json().catch(() => null),
      );
      if (!owned()) return false;
      if (!receipt.success) {
        if (this.showsImport(displayId))
          this.actionError.set(
            'Campus Commander answered an unexpected import receipt. Try again.',
          );
        return false;
      }
      // The new validation belongs to the tab even when the view is closed. Reentry reads it.
      this.activeImport.set(receipt.data.displayId);
      this.clearRevalidation();
      if (!this.showsImport(displayId)) return true;
      this.resetReportFacts();
      this.sourceExpired.set(false);
      this.accepted(receipt.data, true);
      return true;
    } catch {
      if (owned() && this.showsImport(displayId))
        this.actionError.set(
          this.executeScopeChanged()
            ? PLAN_STAYS_OPEN_TEXT
            : 'Cannot reach Campus Commander. The plan stays expired.',
        );
      return false;
    } finally {
      if (this.actionRequest === requestId) this.actionBusy.set(false);
    }
  }

  /** The rejected rows download (design section 1). */
  readonly rejectedHref = computed(() => {
    const displayId = this.displayId();
    if (!displayId || !this.imports()) return '';
    return `${this.importPath(displayId)}/rejected`;
  });

  /** The routes of one import (design section 1). */
  private importPath(displayId: string): string {
    return `${this.imports()?.routes.imports ?? ''}/${encodeURIComponent(displayId)}`;
  }

  /* ---------- State 16: the Execute confirmation (design section 7) ---------- */

  /** Execute opens the confirmation of state 16. Only an open plan can run. */
  openConfirm(): void {
    const plan = this.plan();
    if (
      !this.imports() ||
      plan?.state !== 'open' ||
      this.sourceExpired() ||
      Date.parse(plan.expiresAt) <= Date.now() ||
      this.executeUncertain() ||
      this.executeOutcomePending() ||
      !this.detailFresh() ||
      this.detailRefreshing() ||
      this.actionBusy() ||
      this.executeBusy()
    )
      return;
    this.executeError.set('');
    this.typedPhrase.set('');
    this.step.set('confirm');
  }

  /** Back to review returns to the report that the confirmation came from (state 16). */
  backToReview(): void {
    this.executeError.set('');
    this.step.set('report');
  }

  /**
   * Execute runs the plan (design section 7). The route rechecks the permissions and the plan
   * lock, so its refusal names the check that stopped the plan. The answer is the executed plan;
   * the dialog then reads the IMP detail for the jobs and the counts of section 8.
   */
  async execute(): Promise<boolean> {
    const imports = this.imports();
    if (!imports) return false;
    const plan = this.plan();
    const displayId = this.displayId();
    if (
      !plan ||
      !displayId ||
      plan.state !== 'open' ||
      this.sourceExpired() ||
      this.executeBusy() ||
      this.executeUncertain() ||
      this.executeOutcomePending() ||
      !this.detailFresh() ||
      this.detailRefreshing()
    )
      return false;
    if (Date.parse(plan.expiresAt) <= Date.now()) {
      this.executeError.set('The plan expired. Validate again.');
      return false;
    }
    if (
      this.needsTypedWord() &&
      !imports.typedWord.matches(this.typedPhrase())
    ) {
      this.executeError.set(imports.typedWord.error);
      return false;
    }
    const blocked = this.beforeImportSend('execute');
    if (blocked !== null) {
      this.executeError.set(blocked);
      return false;
    }
    if (this.fenced(`execute-${displayId}`)) return false;
    const requestId = ++this.actionRequest;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    const view = this.viewToken;
    /** The answer belongs to the current principal, entry, and active import. */
    const owned = () =>
      epoch === this.epoch &&
      identity === this.identity &&
      entry === this.importEntry &&
      (this.activeImport() === displayId || this.displayId() === displayId);
    /** The open view shows this import and is still the lifetime that sent this Execute. */
    const viewCurrent = () =>
      owned() &&
      view === this.viewToken &&
      this.open() &&
      this.displayId() === displayId &&
      this.purpose() === 'edit';
    this.executeBusy.set(true);
    this.executeError.set('');
    try {
      const response = await this.auth.request(
        `${this.importPath(displayId)}/execute`,
        {
          planId: plan.planId,
          planRevision: plan.revision,
          typedPhrase: this.needsTypedWord() ? this.typedPhrase().trim() : null,
        },
      );
      if (!owned()) return false;
      if (!response.ok) {
        const refused = await refusalBody(response);
        if (!owned()) return false;
        const reason = refused.reason;
        if (imports.uncertainExecute && response.status >= 500) {
          // A server fault proves nothing: the plan can be executed. Read the job again and
          // keep Execute disabled until a current read passes. The notice and check survive
          // Back, Forward, Close and reopen of this active import.
          const text = imports.texts.executeRefusal(response.status, reason);
          this.activeImport.set(displayId);
          this.executeError.set(text);
          this.recordImportOutcome({
            displayId,
            kind: 'execute',
            plan: null,
            sourceExpired: false,
            scopeChanged: false,
            uncertain: true,
            toReport: false,
            deferPlan: false,
            actionError: '',
            executeError: text,
          });
          return false;
        }
        if (
          response.status === 409 &&
          (reason === 'scope-changed' ||
            (reason === 'category-changed' &&
              imports.results.checkAgainOnCategoryChanged === true))
        ) {
          // A post-outcome read first: a lost answer of an earlier Execute can have run the
          // plan, and an executed plan opens its results without Validate again.
          const text = imports.texts.executeRefusal(response.status, reason);
          this.activeImport.set(displayId);
          this.executeError.set('');
          this.requireRevalidation(plan, reason === 'scope-changed', text);
          this.recordImportOutcome({
            displayId,
            kind: 'execute',
            plan: null,
            sourceExpired: false,
            scopeChanged: true,
            accessScope: reason === 'scope-changed',
            uncertain: false,
            toReport: true,
            deferPlan: false,
            actionError: text,
            executeError: '',
          });
          return false;
        }
        if (reason === 'plan-conflict' || reason === 'plan-expired') {
          const text = imports.texts.executeRefusal(response.status, reason);
          const returned = jobImportPlanSchema.safeParse(
            (refused.body as { plan?: unknown } | null)?.plan,
          );
          const returnedPlan = returned.success ? returned.data : null;
          this.activeImport.set(displayId);
          this.executeError.set('');
          if (returnedPlan) this.cache.delete(displayId);
          this.recordImportOutcome({
            displayId,
            kind: 'execute',
            plan: returnedPlan,
            sourceExpired: false,
            scopeChanged: false,
            uncertain: false,
            toReport: true,
            deferPlan: false,
            actionError: text,
            executeError: '',
          });
          return false;
        }
        if (this.showsImport(displayId)) {
          this.executeError.set(
            imports.texts.executeRefusal(response.status, reason),
          );
        }
        return false;
      }
      const body: unknown = await response.json().catch(() => null);
      const answer = imports.answers.execute.safeParse(body);
      if (!owned()) return false;
      if (!answer.success) {
        if (imports.uncertainExecute) {
          const text = imports.texts.executeRefusal(503, null);
          this.activeImport.set(displayId);
          this.executeError.set(text);
          this.recordImportOutcome({
            displayId,
            kind: 'execute',
            plan: null,
            sourceExpired: false,
            scopeChanged: false,
            uncertain: true,
            toReport: false,
            deferPlan: false,
            actionError: '',
            executeError: text,
          });
          return false;
        }
        if (!viewCurrent()) return false;
        this.executeError.set(
          'Campus Commander answered an unexpected execution. Try again.',
        );
        return false;
      }
      // The executed plan belongs to the tab even when the view closed while it waited.
      this.activeImport.set(displayId);
      this.clearRevalidation();
      if (viewCurrent()) {
        this.executeUncertain.set(false);
        this.plan.set(answer.data.plan);
        this.step.set('results');
        this.helpTopic.set(null);
        this.resetReportFacts();
        this.reportJob = displayId;
        this.reportRevision = this.job()?.revision ?? null;
        this.acceptedPlan = {
          planId: answer.data.plan.planId,
          revision: answer.data.plan.revision,
        };
        this.cache.delete(displayId);
        this.reportView.set('proposed');
        this.reportPage.set(0);
        this.typedPhrase.set('');
      }
      // The jobs and the counts of the executed plan come with the next detail read.
      // A read that began before this answer cannot resolve the outcome.
      this.recordImportOutcome({
        displayId,
        kind: 'execute',
        plan: answer.data.plan,
        sourceExpired: false,
        scopeChanged: false,
        uncertain: false,
        toReport: false,
        deferPlan: !viewCurrent(),
        actionError: '',
        executeError: '',
      });
      return true;
    } catch {
      if (owned()) {
        if (imports.uncertainExecute) {
          const text = imports.texts.executeRefusal(503, null);
          this.activeImport.set(displayId);
          this.executeError.set(text);
          this.recordImportOutcome({
            displayId,
            kind: 'execute',
            plan: null,
            sourceExpired: false,
            scopeChanged: false,
            uncertain: true,
            toReport: false,
            deferPlan: false,
            actionError: '',
            executeError: text,
          });
        } else if (viewCurrent()) {
          // A lost answer does not establish that the plan did not run. Keep the plan identity,
          // say that the outcome is unconfirmed, and read the durable job (R6).
          this.executeError.set(
            'Cannot reach Campus Commander. The plan may have run. Check this import before you execute again.',
          );
          this.requestRead();
        }
      }
      return false;
    } finally {
      if (this.actionRequest === requestId) this.executeBusy.set(false);
    }
  }

  /* ---------- States 17 and 17b: the execution results (design section 8) ---------- */

  /**
   * A results request. One complete cycle runs at a time, and a request that arrives during
   * a cycle coalesces into one later read of the desired page and tab (R4). A navigation
   * request sets that page and tab. A background reconcile re-reads it, and never replaces
   * it with the last page that a read showed.
   */
  private requestResults(
    view: ResultsTabKey,
    page: number,
    fresh: boolean,
    navigation: boolean,
  ): Promise<void> {
    if (navigation) this.resultsDesired = { page, view };
    else if (this.resultsDesired === null) this.resultsDesired = { page, view };
    if (this.resultsBusy) {
      // A request during any cycle, a held detail read included, joins one later read (R4).
      this.resultsQueued = true;
      this.resultsFresh = this.resultsFresh || fresh;
      return this.resultsWait;
    }
    return this.startResultsCycle(fresh);
  }

  /** Claims the one results slot and runs one complete cycle of the page and its operations. */
  private startResultsCycle(fresh: boolean): Promise<void> {
    this.resultsBusy = true;
    this.resultsQueued = false;
    this.resultsFresh = fresh;
    const cycle = ++this.resultsCycle;
    this.holdResultsCycle();
    return this.runResults(cycle);
  }

  /**
   * A detail read of the results screen claims the one results slot before its IMP request.
   * A tab or pager choice during the held detail then queues behind the whole cycle (R4).
   * Returns the cycle that the read owns, or null when another cycle or screen owns it.
   */
  private claimDetailResults(): number | null {
    if (this.step() !== 'results') return null;
    if (this.reportJob === null) return null;
    if (this.resultsBusy) return null;
    this.resultsBusy = true;
    this.resultsQueued = false;
    this.resultsFresh = false;
    const cycle = ++this.resultsCycle;
    this.holdResultsCycle();
    return cycle;
  }

  /**
   * The page and operations phase of a cycle that a detail read owns. The read advances into
   * the same cycle, so it never waits on the slot that it holds (R4).
   */
  private async runOwnedResults(cycle: number): Promise<void> {
    if (cycle !== this.resultsCycle || !this.resultsBusy) {
      // A newer cycle replaced this read's claim, so the ordinary path owns the read (R4).
      await this.refreshResults();
      return;
    }
    this.resultsFresh = true;
    if (this.resultsDesired === null)
      this.resultsDesired = {
        page: this.reportPage(),
        view: this.resultsView(),
      };
    await this.runResults(cycle);
  }

  /**
   * Ends the slot that a detail read held. A navigation that arrived during the held detail
   * still runs, also when the detail itself asked for no read (R4).
   */
  private finishDetailResults(cycle: number): void {
    if (cycle !== this.resultsCycle || !this.resultsBusy) return;
    const queued = this.resultsQueued;
    const fresh = this.resultsFresh;
    this.endResultsCycle(cycle);
    if (queued && this.step() === 'results')
      void this.requestResults(
        this.resultsView(),
        this.reportPage(),
        fresh,
        false,
      );
  }

  /**
   * Ends the slot that a detail read held for a screen that another job replaces. The queued
   * choice of the old screen leaves with it, and the new job's first cycle owns its read (R4).
   */
  private releaseDetailResults(cycle: number): void {
    if (cycle !== this.resultsCycle || !this.resultsBusy) return;
    this.endResultsCycle(cycle);
  }

  /** The one loop of a results cycle: its page, its tab total, and its operations. */
  private async runResults(cycle: number): Promise<void> {
    try {
      do {
        const target = this.resultsDesired;
        const fresh = this.resultsFresh;
        this.resultsQueued = false;
        this.resultsFresh = false;
        if (!target) break;
        if (fresh) {
          const displayId = this.reportJob;
          if (displayId) this.cache.delete(displayId);
        }
        await this.readResults(target.view, target.page);
      } while (
        this.resultsQueued &&
        this.step() === 'results' &&
        cycle === this.resultsCycle
      );
    } finally {
      this.endResultsCycle(cycle);
    }
  }

  /** Releases the one results slot and resolves every request that waits on it (R4). */
  private endResultsCycle(cycle: number): void {
    if (cycle !== this.resultsCycle) return;
    this.resultsBusy = false;
    this.resultsQueued = false;
    this.resultsFresh = false;
    const done = this.resultsDone;
    this.resultsDone = null;
    this.resultsWait = Promise.resolve();
    done?.();
  }

  /** The wait of a cycle that a successor request can join. */
  private holdResultsCycle(): void {
    this.resultsWait = new Promise<void>((resolve) => {
      this.resultsDone = resolve;
    });
  }

  /** One read of the shown results page: its lines, its tab counts, and its operations. */
  private async readResults(view: ResultsTabKey, page: number): Promise<void> {
    if (this.step() !== 'results') return;
    const displayId = this.reportJob;
    if (!displayId || displayId !== this.displayId()) return;
    const viewToken = this.viewToken;
    const token = ++this.resultsRequest;
    this.resultsError.set('');
    // A fresh cycle may retry a refused results page: the read state is reading, and only a
    // successful answer returns it to ready (R93, finding 3315).
    this.reportState.set('reading');
    this.reportError.set('');
    this.clearReportTotalsError();
    this.clearRevalidation();
    await this.showReportPage(view, page, true);
    if (token !== this.resultsRequest || viewToken !== this.viewToken) return;
    await this.readTabTotals(displayId, true);
    if (token !== this.resultsRequest || viewToken !== this.viewToken) return;
    await this.readPageOperations(displayId, token);
  }

  /** A newer revision of the plan refreshes the page and the operations on screen. */
  private refreshResults(): Promise<void> {
    // A background reconcile re-reads the chosen page and tab. It never replaces them with
    // the last page that a read showed (R4).
    return this.requestResults(
      this.resultsView(),
      this.reportPage(),
      true,
      false,
    );
  }

  /** A new import entry drops the cycle in flight and keeps its late answer out (R4). */
  private stopResults(): void {
    this.resultsCycle++;
    this.resultsRequest++;
    this.resultsBusy = false;
    this.resultsQueued = false;
    this.resultsFresh = false;
    this.resultsDesired = null;
    const done = this.resultsDone;
    this.resultsDone = null;
    this.resultsWait = Promise.resolve();
    done?.();
  }

  /**
   * The operations of the changes on one page: one call per plan job of the page (design
   * section 8). An executed plan holds one import job, so a page needs one call. A grid whose
   * lines name no operation sends none. A late answer of an earlier page is dropped.
   */
  private async readPageOperations(
    displayId: string,
    token: number,
  ): Promise<void> {
    const imports = this.imports();
    if (!imports) {
      this.resultOps.set(new Map());
      return;
    }
    const groups = new Map<string, Set<number>>();
    for (const line of this.reportLines()) {
      const operation = imports.results.operation(line);
      if (operation === null) continue;
      const numbers = groups.get(operation.job) ?? new Set<number>();
      numbers.add(operation.number);
      groups.set(operation.job, numbers);
    }
    if (groups.size === 0) {
      this.resultOps.set(new Map());
      return;
    }
    this.resultsLoading.set(true);
    const found = new Map<string, JobOperation>();
    let failed = false;
    const view = this.viewToken;
    const current = () =>
      token === this.resultsRequest &&
      view === this.viewToken &&
      displayId === this.reportJob &&
      displayId === this.displayId();
    await Promise.all(
      [...groups].map(async ([job, numbers]) => {
        const params = new URLSearchParams();
        params.set('number', [...numbers].sort((a, b) => a - b).join(','));
        params.set('limit', '1000');
        try {
          const response = await this.auth.request(
            `/api/jobs/${encodeURIComponent(job)}/operations?${params.toString()}`,
          );
          if (!current()) return;
          if (!response.ok) {
            failed = true;
            return;
          }
          const page = jobOperationsPageSchema.safeParse(
            await response.json().catch(() => null),
          );
          if (!current()) return;
          if (!page.success) {
            failed = true;
            return;
          }
          for (const operation of page.data.operations) {
            const number = operationNumber(operation.operationId);
            if (number !== null) found.set(`${job}-${number}`, operation);
          }
        } catch {
          if (current()) failed = true;
        }
      }),
    );
    if (!current()) return;
    this.resultOps.set(found);
    this.resultsLoading.set(false);
    if (failed)
      this.resultsError.set(
        'The result of each change is unavailable. Try again.',
      );
  }

  /**
   * A receipt accepted the upload. The job belongs to the tab's Import entry even when the dialog
   * moved to another entry, but only its own entry changes step (R3).
   */
  private accepted(receipt: ImportReceipt, apply: boolean): void {
    this.uploadPending = false;
    // The owning upload ends here, whether or not the dialog still shows its entry (R3).
    this.uploading.set(false);
    this.activeImport.set(receipt.displayId);
    if (apply) {
      this.uploadError.set('');
      this.sourceExpired.set(false);
      this.mode.set(receipt.mode);
      this.importName.set(receipt.name);
      this.displayId.set(receipt.displayId);
      this.job.set(null);
      this.error.set('');
      this.loading.set(false);
      this.step.set('validation');
      this.startFeed();
      this.requestRead();
    }
    // The person asked to stop before the job existed (design section 9, td:760). The intent
    // survives a close, so the job that this upload created is the one that it cancels.
    if (this.stopRequested()) {
      this.stopJob = receipt.displayId;
      void this.cancelJob(receipt.displayId);
    }
  }

  /**
   * A kept stop sends the cancel again when a job read shows that the execution exists (R97).
   * One debounced job read follows each nothing-to-stop refusal; no timer polls (R98).
   * A finished job or another job ends the wish.
   */
  private resumeStop(job: JobDetail): void {
    if (!this.stopRequested() || this.stopJob !== job.displayId) return;
    if (job.displayId !== this.displayId()) return;
    if (finished(job)) {
      this.clearStop();
      return;
    }
    if (job.action !== this.imports()?.actions.validate) return;
    // A job with status accepted holds no execution row yet (R97).
    if (job.status === 'accepted') return;
    if (this.actionBusy()) return;
    void this.cancelJob(job.displayId);
  }

  private async cancelJob(displayId = this.displayId()): Promise<boolean> {
    if (!displayId || this.actionBusy()) return false;
    const requestId = ++this.actionRequest;
    const entry = this.importEntry;
    const epoch = this.epoch;
    const identity = this.identity;
    const view = this.viewToken;
    /** The answer belongs to the current principal, view and the import entry that asked. */
    const owned = () =>
      epoch === this.epoch &&
      identity === this.identity &&
      entry === this.importEntry;
    /** The dialog still shows the import of this stop request. */
    const showing = () =>
      owned() &&
      view === this.viewToken &&
      this.open() &&
      this.displayId() === displayId;
    this.actionBusy.set(true);
    this.actionError.set('');
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(displayId)}/cancel`,
        {},
      );
      if (!owned()) return false;
      if (!response.ok) {
        const reason = await refusalReason(response);
        if (!owned()) return false;
        // A job without an execution keeps the wish, shows no error, and waits for a job read
        // that shows the execution (R97). The receipt read clears the stream-open invalidation,
        // so ask the reader for one debounced read after this refusal (R98). A read that still
        // shows accepted sends no cancel and asks for no further read.
        if (reason === 'nothing-to-stop') {
          if (this.stopJob === displayId && !this.stopRefusalRead) {
            this.stopRefusalRead = true;
            this.reader.invalidate();
          }
          return false;
        }
        // Another refusal ends the wish and shows its present sentence.
        if (this.stopJob === displayId) this.clearStop();
        if (showing())
          this.actionError.set(
            importActionFailureTextFor(response.status, reason),
          );
        return false;
      }
      if (this.stopJob === displayId) this.clearStop();
      if (showing()) this.requestRead();
      return true;
    } catch {
      if (showing())
        this.actionError.set(
          'Cannot reach Campus Commander. The validation keeps running.',
        );
      return false;
    } finally {
      if (this.actionRequest === requestId) this.actionBusy.set(false);
    }
  }

  /** Shows one page of the report, or one page of the results of an executed plan. */
  private async showReportPage(
    view: ImportView,
    page: number,
    results = false,
  ): Promise<void> {
    const displayId = this.reportJob;
    if (!displayId || displayId !== this.displayId()) return;
    const requestId = ++this.reportPageRequest;
    const viewLifetime = this.viewToken;
    const clearSeq = this.reportClearSeq;
    /** The answer may still write: same job, same view, same request (R4). */
    const current = () =>
      requestId === this.reportPageRequest &&
      viewLifetime === this.viewToken &&
      displayId === this.reportJob &&
      displayId === this.displayId() &&
      clearSeq === this.reportClearSeq &&
      this.reportState() !== 'refused';
    this.reportState.set('reading');
    this.reportLoading.set(true);
    try {
      const cached = this.cache.get(displayId)?.get(view)?.get(page);
      const cachedStale =
        cached !== undefined &&
        this.step() === 'results' &&
        (this.answerSeq.get(cached) ?? 0) <
          (this.newestPageSeq.get(displayId) ?? 0);
      if (cached && !cachedStale) {
        if (!current()) return;
        // A cached page owns the facts of its own answer. Showing it again restores the counts,
        // the change line, the plan, and the pager, and clears the error of the page that it
        // replaces (R4). The accepted-plan fence still rejects an older plan (R4).
        this.reportError.set('');
        if (this.reportJob === displayId && this.job()?.displayId === displayId)
          this.reportRevision = this.job()!.revision;
        this.applyReport(cached, true, true);
        return;
      }
      const outcome = await this.fetchReport(displayId, view, page, results);
      if (!current()) return;
      if (outcome.error !== '') {
        if (outcome.clearRows) {
          this.applyReportRefusal(outcome, displayId);
          return;
        }
        this.failReportRead(outcome, displayId, view, page);
        return;
      }
      if (!outcome.report) return;
      if (this.reportState() === 'refused') return;
      // A page past the last page moves to the last page (design section 8). The report step
      // keeps its own answer instead, so a stale pager never reads a different page.
      const last = outcome.report.pageCount - 1;
      if (this.step() === 'results' && page > last) {
        await this.showReportPage(view, last, results);
        return;
      }
      this.reportError.set('');
      // A successful page restores the revision that its facts reflect.
      if (this.reportJob === displayId && this.job()?.displayId === displayId)
        this.reportRevision = this.job()!.revision;
      this.applyReport(outcome.report, true);
    } finally {
      if (requestId === this.reportPageRequest) this.reportLoading.set(false);
    }
  }

  /**
   * A failed read shows its one current sentence and is never a successful empty page (R93,
   * finding 3315). A network fault keeps the rows that were readable. When the shown page is
   * the one that failed, its count and user band leave too: an older count is never current
   * beside a newer failure (finding 3325).
   */
  private failReportRead(
    outcome: ReportRead<T>,
    displayId: string,
    view: ImportView,
    page: number,
  ): void {
    // The failed revision is not one that a successor read may trust, so a reentry or
    // a reconnect reads the shown page again (R4).
    if (this.reportJob === displayId) this.reportRevision = null;
    if (view === this.reportView() && page === this.reportPage()) {
      this.reportTotals.update((totals) => ({ ...totals, [view]: null }));
      this.resultUsers.set(null);
    }
    this.clearRequirementNotice();
    this.reportState.set('failed');
    this.reportError.set(outcome.error);
  }

  /**
   * The count pills of the report step or of the results tabs (states 13 to 15, 17b, and 18 to
   * 22). A results read asks for the Failed pill, and for the All changes pill when its count
   * is missing, so a recovery on another tab restores it (R97).
   */
  private async readTabTotals(
    displayId: string,
    results = false,
  ): Promise<void> {
    const requestId = ++this.reportTotalsRequest;
    const view = this.viewToken;
    const clearSeq = this.reportClearSeq;
    const profile = this.imports();
    if (
      this.reportState() === 'refused' ||
      displayId !== this.reportJob ||
      displayId !== this.displayId()
    )
      return;
    const views: ImportView[] = results ? ['failed'] : ['rejected', 'warnings'];
    if (results && this.reportTotals().proposed === null)
      views.push('proposed');
    if (
      results &&
      profile?.results.hasNotRun &&
      (this.executionCounts()?.notRun ?? 0) > 0 &&
      this.reportTotals()['not-run'] === null
    )
      views.push('not-run');
    for (const requested of views) {
      const outcome = await this.fetchReport(displayId, requested, 0, results);
      if (
        requestId !== this.reportTotalsRequest ||
        view !== this.viewToken ||
        clearSeq !== this.reportClearSeq
      )
        return;
      if (displayId !== this.reportJob || displayId !== this.displayId())
        return;
      if (this.reportState() === 'refused') return;
      if (outcome.error !== '') {
        // A refusal clears the whole current report, including its shown page and pending
        // pages. A failed count leaves the view's old count off screen and keeps readable rows
        // (finding 3325). A missing report never reads as a successful result.
        if (outcome.clearRows) {
          this.applyReportRefusal(outcome, displayId);
          return;
        }
        this.failTotalsRead(outcome, requested, results);
        continue;
      }
      if (outcome.report && this.reportState() !== 'refused')
        this.applyReport(outcome.report, false);
    }
  }

  /** Clears the one failed tab count notice and the view that produced it. */
  private clearReportTotalsError(): void {
    this.reportTotalsError.set('');
    this.reportTotalsErrorView = null;
  }

  /**
   * A tab count read failed (finding 3325). Its view's count is unknown, so the old count
   * leaves. For the shown results page that read is the page's own read: its count and user
   * band leave too, the readable rows stay, and the failed state shows the one notice. A count
   * beside another readable page keeps that page ready and shows the notice while it lasts.
   */
  private failTotalsRead(
    outcome: ReportRead<T>,
    view: ImportView,
    results: boolean,
  ): void {
    this.reportTotals.update((totals) => ({ ...totals, [view]: null }));
    if (results && view === this.reportView() && this.reportPage() === 0) {
      this.resultUsers.set(null);
      this.clearRequirementNotice();
      this.reportState.set('failed');
      if (this.reportError() === '') this.reportError.set(outcome.error);
      return;
    }
    // Not run holds no job-wide user totals, so a failed Failed count read leaves none current.
    if (results && view === 'failed' && this.reportView() === 'not-run')
      this.resultUsers.set(null);
    if (this.reportTotalsError() === '' && this.reportError() === '') {
      this.reportTotalsError.set(outcome.error);
      this.reportTotalsErrorView = view;
    }
  }

  /** A newer revision of the same job refreshes the facts of the page on screen (R4). */
  private async refreshReportFacts(): Promise<void> {
    const displayId = this.reportJob;
    if (!displayId || displayId !== this.displayId()) return;
    // The uploaded file is gone; Import again is the only recovery, so no report read replaces it.
    if (this.sourceExpired()) return;
    // A fresh cycle reads the shown page and tabs again; the state is reading until an
    // answer arrives, so no refusal or stale page carries into it (R93).
    this.reportState.set('reading');
    this.reportError.set('');
    this.clearReportTotalsError();
    const view = this.reportView();
    const page = this.reportPage();
    this.cache.delete(displayId);
    await Promise.all([
      this.showReportPage(view, page),
      this.readTabTotals(displayId),
    ]);
  }

  private async fetchReport(
    displayId: string,
    view: ImportView,
    page: number,
    results: boolean,
  ): Promise<ReportRead<T>> {
    const profile = this.imports();
    const empty: ReportRead<T> = { report: null, error: '' };
    if (!profile) return empty;
    const epoch = this.epoch;
    const entry = this.importEntry;
    const viewToken = this.viewToken;
    /** A late page of another job, entry, view, or principal is dropped. */
    const current = () =>
      epoch === this.epoch &&
      entry === this.importEntry &&
      viewToken === this.viewToken &&
      displayId === this.reportJob &&
      displayId === this.displayId();
    const path = results
      ? view === 'not-run'
        ? (profile.results.notRun?.path({
            displayId,
            jobs: this.planJobs(),
            page,
          }) ?? '')
        : profile.results.path({
            displayId,
            jobs: this.planJobs(),
            view,
            page,
          })
      : importReportPath(profile.routes.imports, displayId, view, page);
    // Without a plan job, or without a Not run reader, the results send no request.
    if (path === '') return empty;
    try {
      const response = await this.auth.request(path);
      if (!current()) return empty;
      if (response.status === 404)
        return {
          report: null,
          error:
            profile.texts.stateUnavailable ?? 'This import no longer exists.',
          clearRows: true,
        };
      if (!response.ok) {
        const reason = await refusalReason(response);
        if (!current()) return empty;
        if (response.status === 409 && reason === 'scope-changed')
          return {
            report: null,
            error:
              profile.texts.executeRefusal(409, reason) ??
              'The report is unavailable. Try again.',
            clearRows: true,
            scopeChanged: true,
          };
        if (response.status === 403)
          return {
            report: null,
            error:
              profile.texts.reportRefusal?.(403, reason) ??
              'The report is unavailable. Try again.',
            clearRows: profile.texts.reportRefusal !== undefined,
          };
        if (profile.texts.reportRefusal) {
          const message = profile.texts.reportRefusal(response.status, reason);
          if (message !== null)
            return { report: null, error: message, clearRows: false };
        }
        return { report: null, error: 'The report is unavailable. Try again.' };
      }
      const body: unknown = await response.json().catch(() => null);
      if (!current()) return empty;
      const context: ReportContext = {
        displayId,
        view,
        page,
        results,
        jobs: this.planJobs(),
      };
      let outcome;
      if (results && view === 'not-run') {
        outcome = profile.results.notRun
          ? profile.results.notRun.answer(body, context)
          : { success: false as const };
      } else if (results) {
        outcome = profile.readResults
          ? profile.readResults(body, context)
          : profile.results.answer
            ? wrapAnswer(profile.results.answer.safeParse(body))
            : { success: false as const };
      } else {
        outcome = profile.readReport
          ? profile.readReport(body, context)
          : wrapAnswer(profile.answers.report.safeParse(body));
      }
      if (!outcome.success)
        return {
          report: null,
          error: 'Campus Commander answered an unexpected report. Try again.',
        };
      return { report: outcome.data, error: '' };
    } catch {
      return current()
        ? {
            report: null,
            error:
              profile.texts.stateUnreachable ??
              'Cannot reach Campus Commander. The report may be out of date.',
          }
        : empty;
    }
  }

  private applyReport(
    answer: ImportResults<T>,
    show: boolean,
    cached = false,
  ): void {
    const displayId = this.reportJob;
    if (!displayId || displayId !== this.displayId()) return;
    // A refused report stays cleared for the rest of its cycle (R93).
    if (this.reportState() === 'refused') return;
    if (!cached) {
      // A fresh answer is the newest current response of this job. Its job-wide user totals
      // apply whichever tab is shown and whether or not this answer paints a page (finding
      // 3332). A cached page never restores older totals (finding 3333).
      const seq = ++this.pageSeq;
      this.answerSeq.set(answer, seq);
      this.newestPageSeq.set(displayId, seq);
      if (answer.users !== undefined) this.resultUsers.set(answer.users);
      // A recovered tab count read clears the error of that view (finding 3317).
      if (this.reportTotalsErrorView === answer.view)
        this.clearReportTotalsError();
    }
    const pages =
      this.cache.get(displayId) ??
      new Map<ImportView, Map<number, ImportResults<T>>>();
    const views = pages.get(answer.view) ?? new Map<number, ImportResults<T>>();
    views.set(answer.page, answer);
    pages.set(answer.view, views);
    this.cache.set(displayId, pages);
    this.reportTotals.update((totals) => ({
      ...totals,
      [answer.view]: answer.total,
    }));
    this.reportPages.update((counts) => ({
      ...counts,
      [answer.view]: answer.pageCount,
    }));
    if (!show) {
      // A tab count read of the shown view and page is the latest applicable answer for that
      // page: keep the shown rows, count, pager and user band consistent with it (finding 3324).
      if (
        answer.view !== this.reportView() ||
        answer.page !== this.reportPage()
      )
        return;
    }
    // The shown page is a successful read, so its rows, pager, tabs, and Download derive
    // from the ready state (R93).
    this.reportState.set('ready');
    this.reportError.set('');
    // Only the shown page names the report facts, so a tab total read never replaces them.
    // A results page of a route apart from the report names none. Its plan is that of the job.
    if ('counts' in answer) this.applyFacts(answer);
    else this.plan.set(this.job()?.plan ?? this.plan());
    this.reportView.set(answer.view);
    this.reportPage.set(answer.page);
    this.reportLines.set(answer.lines);
    this.reportEntries.set(answer.entries ?? answer.lines.length);
    // The shown answer becomes the desired page, unless a newer choice is already queued (R4).
    if (this.step() === 'results' && !this.resultsQueued) {
      this.resultsDesired = {
        page: answer.page,
        view:
          answer.view === 'failed'
            ? 'failed'
            : answer.view === 'not-run'
              ? 'not-run'
              : 'proposed',
      };
    }
  }

  private applyFacts(answer: ImportReport<T>): void {
    // An answer that predates the accepted plan keeps that plan (R4).
    const incoming = answer.plan;
    const accepted = this.acceptedPlan;
    const stalePlan =
      accepted !== null &&
      (incoming === null ||
        (incoming.planId === accepted.planId &&
          incoming.revision < accepted.revision));
    this.reportCounts.set(answer.counts);
    this.reportRefresh.set(answer.refresh);
    this.reportChanges.set(answer.changes);
    if (!stalePlan) {
      this.plan.set(incoming);
      this.acceptedPlan = incoming
        ? { planId: incoming.planId, revision: incoming.revision }
        : null;
    }
    // A readable report of the same plan keeps (and never clears) the need to validate
    // again; its notice returns now that the read is ready (R93, finding 3316).
    if (this.step() !== 'results') this.settleRevalidation(this.plan());
  }

  private resetImport(): void {
    // Every import state reset invalidates the reads and actions of the entry before it (R2, R3).
    this.importEntry++;
    this.viewToken++;
    this.attempt++;
    this.fileCheck++;
    this.uploadToken++;
    this.actionRequest++;
    this.reportPageRequest++;
    this.reportTotalsRequest++;
    this.uploadPending = false;
    this.importReading.set(false);
    this.sourceExpired.set(false);
    this.mode.set(DEVICE_IMPORT_MODE_DEFAULT);
    this.importSource.set('upload');
    this.importFile.set(null);
    this.driveFile.set(null);
    this.driveChoice++;
    this.driveOpen++;
    // A mint that the entry before this reset started answers that entry, not this one (B2).
    this.driveMint = null;
    this.driveBusy.set(false);
    this.importDriveAlert.set('');
    this.chosenFile = null;
    this.importError.set('');
    this.readingFile.set(false);
    this.uploading.set(false);
    this.uploadError.set('');
    this.clearStop();
    this.importName.set('');
    this.typedPhrase.set('');
    this.executeBusy.set(false);
    this.executeError.set('');
    this.clearRevalidation();
    this.executeUncertain.set(false);
    this.outcomeGate = null;
    this.outcomePendingId.set(null);
    this.reopenConfirm = null;
    this.reportClearSeq++;
    this.detailStale.set(false);
    this.planJobs.set([]);
    this.executionCounts.set(null);
    this.resultUsers.set(null);
    this.detailFresh.set(true);
    this.clearFence();
    this.resultsRequest++;
    this.planEventPending = false;
    this.resetReportFacts();
    this.actionBusy.set(false);
    this.actionError.set('');
    this.cache.clear();
    this.newestPageSeq.clear();
  }

  /** The facts and the page of a report, without touching the job that owns them. */
  private resetReportFacts(): void {
    if (this.reportJob !== null) this.newestPageSeq.delete(this.reportJob);
    this.reportJob = null;
    this.reportRevision = null;
    this.acceptedPlan = null;
    this.reportClearSeq++;
    this.reportState.set('reading');
    this.reportCounts.set(null);
    this.reportRefresh.set(null);
    this.reportChanges.set(null);
    this.plan.set(null);
    this.reportView.set('proposed');
    this.reportPage.set(0);
    this.reportLines.set([]);
    this.reportEntries.set(0);
    this.resultUsers.set(null);
    this.stopResults();
    this.resultsReconcile = false;
    this.resultOps.set(new Map());
    this.resultsLoading.set(false);
    this.resultsError.set('');
    this.reportTotals.set({
      proposed: null,
      rejected: null,
      warnings: null,
      failed: null,
      'not-run': null,
    });
    this.reportPages.set({
      proposed: 1,
      rejected: 1,
      warnings: 1,
      failed: 1,
      'not-run': 1,
    });
    this.executeUncertain.set(false);
    this.reportLoading.set(false);
    this.reportError.set('');
    this.clearReportTotalsError();
  }

  /** Drop the job and its reads when fresh Import setup replaces them (R5). */
  private detachImport(): void {
    this.reader.stop();
    this.stopFeed();
    this.displayId.set(null);
    this.job.set(null);
    this.loading.set(false);
  }

  private currentStartAttempt(requestId: number): boolean {
    return (
      this.pendingStart?.requestId === requestId &&
      this.pendingStart.attempt === this.attempt
    );
  }

  private openFor(
    purpose: JobExportPurpose,
    count: number,
    columns: readonly T['column'][],
  ): void {
    const pending = this.pendingStart;
    if (
      this.reconcilesPendingStart() &&
      pending !== null &&
      this.submitting() &&
      this.activeRequest === pending.requestId &&
      pending.epoch === this.epoch &&
      pending.identity === this.identity &&
      pending.purpose === purpose
    ) {
      // A reopened setup resumes its held start and enables no second one (S5-F2 F4).
      this.count.set(count);
      this.columns.set(columns);
      this.submitError.set('');
      this.helpTopic.set(null);
      this.scheduleReceipt.set(null);
      this.purpose.set(purpose);
      this.open.set(true);
      this.step.set('configure');
      this.attempt++;
      pending.attempt = this.attempt;
      this.displayId.set(null);
      this.job.set(null);
      this.error.set('');
      this.loading.set(false);
      this.stop();
      return;
    }
    this.count.set(count);
    this.columns.set(columns);
    this.submitError.set('');
    this.helpTopic.set(null);
    this.scheduleReceipt.set(null);
    this.open.set(true);
    const active = this.activeJobs()[purpose];
    if (active) {
      // The entry returns to the running or finished job of this tab and purpose.
      this.openJob(active.displayId);
      this.purpose.set(purpose);
      return;
    }
    this.step.set('configure');
    this.attempt++;
    this.displayId.set(null);
    this.job.set(null);
    this.error.set('');
    this.loading.set(false);
    this.stop();
    // A fresh configure step starts on CSV. An export reads the Sheet access (state 01); Reports
    // offers no Sheet at all (ruling 1).
    this.resetDriveAccess();
    if (purpose === 'edit' && this.profile.sheet) void this.readDriveAccess();
  }

  /** A job remains the entry's own until Done releases it (behavior 6). */
  private retain(job: ActiveExportJob): void {
    this.activeJobs.update((jobs) => ({ ...jobs, [job.purpose]: job }));
  }

  private releaseActive(purpose: JobExportPurpose): void {
    this.activeJobs.update((jobs) => ({ ...jobs, [purpose]: null }));
  }

  private stop(): void {
    this.loading.set(false);
    this.detailStale.set(false);
    this.reader.stop();
    this.stopFeed();
    this.clearMonitorRead();
  }

  /** Starts a read unless the root injector is destroyed. A late receipt starts no retry. */
  private requestRead(): void {
    if (this.destroyed) return;
    void this.reader.request();
  }

  /**
   * A monitor that waits for its file reads the job again after 5 s, the wait of a failed
   * read. A lost `job-changed` message must not leave the running snapshot on screen after
   * the job finished (design 8, live updates).
   */
  private armMonitorRead(): void {
    this.clearMonitorRead();
    if (this.destroyed || !this.monitorWaiting()) return;
    this.monitorRead = setTimeout(() => {
      this.monitorRead = undefined;
      this.requestRead();
    }, MONITOR_READ_MS);
  }

  private clearMonitorRead(): void {
    if (this.monitorRead !== undefined) clearTimeout(this.monitorRead);
    this.monitorRead = undefined;
  }

  /** The monitor step holds a job that has not published its file yet. */
  private monitorWaiting(): boolean {
    if (!this.open() || this.step() !== 'monitor') return false;
    const job = this.job();
    if (job === null || job.exportFile !== null) return false;
    // A completed job without a file still prepares its Sheet, and its file follows.
    return !finished(job) || job.status === 'completed';
  }

  /** The one shared feed of this tab. The dialog opens no connection of its own (finding 7). */
  private startFeed(): void {
    if (this.destroyed || this.subscription) return;
    this.subscription = this.feeds.subscribe('/api/events', {
      open: () => this.eventSource('/api/events'),
      events: ['job-changed'],
      opened: () => {
        if (this.destroyed) return;
        // Every open, first or after a reconnect, reconciles the retained results page (R5).
        this.resultsReconcile = true;
        this.reader.opened();
      },
      changed: (data) => this.onEvent(data),
    });
  }

  private stopFeed(): void {
    this.subscription?.close();
    this.subscription = null;
  }

  private isImportStep(): boolean {
    const step = this.step();
    return (
      step === 'import' ||
      step === 'validation' ||
      step === 'report' ||
      step === 'confirm' ||
      step === 'results'
    );
  }

  private reset(): void {
    this.epoch++;
    this.attempt++;
    // The credential belongs to the person who minted it, so another person never receives it (B1).
    this.driveSession = null;
    this.driveMint = null;
    this.driveOpen++;
    this.activeRequest = null;
    this.pendingStart = null;
    this.activeJobs.set({ edit: null, report: null });
    this.activeImport.set(null);
    this.resetImport();
    this.reader.clear();
    this.stopFeed();
    this.open.set(false);
    this.purpose.set('edit');
    this.step.set('configure');
    this.count.set(0);
    this.columns.set([]);
    this.helpTopic.set(null);
    this.displayId.set(null);
    this.job.set(null);
    this.loading.set(false);
    this.error.set('');
    this.submitting.set(false);
    this.submitError.set('');
    this.scheduleReceipt.set(null);
    this.resetDriveAccess();
    this.afterReset();
  }

  /** One read of the open job (design section 9, states 04, 05, and 08). */
  private async read(): Promise<JobRevisions | null> {
    // A results cycle owns the IMP screen while it runs. A detail read waits for the whole
    // cycle, so no detail read starts during a held page or operations read (R4).
    while (this.resultsBusy) await this.resultsWait;
    // A detail read of the retained results claims the same slot before its IMP request, so a
    // tab or pager choice during the held detail queues behind the whole cycle (R4).
    const owned = this.claimDetailResults();
    try {
      return await this.readDetail(owned);
    } finally {
      // The read ends its own slot. A navigation that arrived during it still runs (R4).
      if (owned !== null) this.finishDetailResults(owned);
    }
  }

  /** The `GET /api/jobs/{displayId}` read that names the step and the facts of the job. */
  private async readDetail(owned: number | null): Promise<JobRevisions | null> {
    const displayId = this.displayId();
    if (!displayId) return [];
    const epoch = this.epoch;
    const attempt = this.attempt;
    const readSeq = ++this.detailReadSeq;
    const eventStamp = this.detailEventSeq;
    this.detailReads.update((n) => n + 1);
    const path = `/api/jobs/${encodeURIComponent(displayId)}`;
    const current = () =>
      epoch === this.epoch &&
      attempt === this.attempt &&
      this.displayId() === displayId;
    try {
      const response = await this.auth.request(path);
      if (!current()) return [];
      if (response.status === 404) {
        this.importReading.set(false);
        if (this.imports()?.requiresFreshDetail) {
          this.missing();
          this.importDetailRefused(404, null);
        } else this.missing();
        return [];
      }
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const reason = reasonOf(body);
        const reasonText = typeof reason === 'string' ? reason : null;
        if (!current()) return [];
        this.importReading.set(false);
        this.failed(false);
        this.importDetailRefused(response.status, reasonText);
        return null;
      }
      const detail = jobDetailSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!current()) return [];
      if (!detail.success) {
        this.importReading.set(false);
        this.failed(false);
        this.importDetailRefused(200, null);
        return null;
      }
      const gate = this.outcomeGate;
      const gateApplies =
        gate !== null &&
        gate.displayId === displayId &&
        gate.entry === this.importEntry;
      if (gateApplies && readSeq <= gate.afterSeq) {
        // This read began before the import action outcome and cannot resolve it. Queue a
        // post-outcome read; the outcome check stays until that read passes.
        this.requestRead();
        return [];
      }
      if (!this.acceptDetail(detail.data, displayId)) {
        this.importReading.set(false);
        this.refuseDetail();
        return [];
      }
      this.importReading.set(false);
      this.detailFresh.set(true);
      this.executeUncertain.set(false);
      if (!this.open() && !this.opensWhileReading()) {
        this.open.set(true);
        if (!this.isImportStep()) this.step.set('monitor');
      }
      this.job.set(detail.data);
      this.resumeStop(detail.data);
      this.loading.set(false);
      this.error.set('');
      if (!this.executeScopeChanged() && !gateApplies) this.actionError.set('');
      if (detail.data.exportSummary) {
        this.purpose.set(detail.data.exportSummary.purpose);
        // An export opened from Activity stays the entry's own until Done releases it.
        if (detail.data.action === this.profile.actions.export) {
          const purpose = detail.data.exportSummary.purpose;
          const known = this.activeJobs()[purpose];
          this.retain({
            displayId: detail.data.displayId,
            purpose,
            // A running job names no format until its Sheet phase or its file exists (section 6),
            // so the format of this tab's own export stands.
            format:
              known?.displayId === detail.data.displayId
                ? known.format
                : exportFormatOf(detail.data),
            // Only the receipt holds the count, so a job of another display ID answers 0.
            omittedCount:
              known?.displayId === detail.data.displayId
                ? known.omittedCount
                : 0,
          });
        }
      }
      // The job names its own step: a published file opens the file card (behavior 5). An
      // import row opens the validation or the report of that job (behavior 5).
      if (this.open()) {
        if (detail.data.action === this.imports()?.actions.validate) {
          this.activeImport.set(detail.data.displayId);
          this.importName.set(
            detail.data.importSource?.name ?? this.importName(),
          );
          // The job names its own mode, so a report opened from Activity reads its own line.
          if (detail.data.importSummary)
            this.mode.set(detail.data.importSummary.mode);
          const report =
            detail.data.status === 'completed' ||
            detail.data.status === 'completed-with-errors';
          // The executed plan of an import owns the results of states 17 and 17b, and the jobs
          // and counts of section 8 come from this detail answer.
          this.planJobs.set(detail.data.planJobs ?? []);
          this.executionCounts.set(detail.data.executionCounts ?? null);
          const executed =
            detail.data.plan?.state === 'executed' ||
            (detail.data.planJobs?.length ?? 0) > 0;
          const priorStep = this.step();
          if (executed) {
            // The results step carries its own facts; a report refusal or plan notice of the
            // review step must not linger there.
            this.actionError.set('');
            this.clearRevalidation();
            if (
              this.reportJob !== detail.data.displayId ||
              priorStep !== 'results'
            ) {
              // The results start from the plan job's current pages, never review lines,
              // whichever step or refusal preceded the executed detail (finding 2).
              if (owned !== null) this.releaseDetailResults(owned);
              await this.openResults(detail.data.displayId, detail.data);
            } else {
              // The retained results own this job's screen, even when their facts need no read.
              this.step.set('results');
              // A child job can change without a change of the IMP revision, and a reopen of
              // the feed or a reentry leaves the shown page stale until it reads again (R5).
              const childChanged = (detail.data.planJobs ?? []).some(
                (job) => job.revision > this.reader.revision(job.jobId),
              );
              const changed =
                this.reportRevision !== detail.data.revision ||
                this.planEventPending ||
                this.resultsReconcile ||
                childChanged ||
                priorStep !== 'results';
              this.reportRevision = detail.data.revision;
              this.planEventPending = false;
              this.resultsReconcile = false;
              if (changed || !this.pageShown()) {
                // A newer revision may change a line, so the shown page reads again (section 8).
                // The read advances into the cycle that it owns, so it never waits on it (R4).
                if (owned !== null) await this.runOwnedResults(owned);
                else await this.refreshResults();
              }
            }
          } else if (report) {
            if (this.reportJob !== detail.data.displayId) {
              // The report belongs to this job, not to the one that the dialog showed before.
              await this.openImportReport();
            } else if (
              priorStep === 'confirm' &&
              sameOpenPlan(this.plan(), detail.data.plan)
            ) {
              // The same frozen plan remains valid, so the confirmation and its typed phrase
              // stay. A late initial-open read or a reconnect never dismisses them (R1).
              this.reportRevision = detail.data.revision;
              if (this.reportCounts() === null && !this.reportLoading()) {
                await this.openImportReport();
              }
            } else {
              // The retained report owns this job's screen, even when its facts need no
              // read. Another flow's Done resets the shared step, so restore it here (R3).
              this.step.set('report');
              const planChanged = !samePlan(this.plan(), detail.data.plan);
              if (this.reportRevision !== detail.data.revision || planChanged) {
                // A newer revision or another plan may change the screen, so the shown page
                // reads again (R4).
                this.reportRevision = detail.data.revision;
                await this.refreshReportFacts();
              } else if (
                this.reportCounts() === null &&
                !this.reportLoading()
              ) {
                // A report that never loaded is read again on reentry. The selected tab and
                // page of the retained report stay (R5).
                await this.refreshReportFacts();
              }
            }
          } else {
            // A running, failed, or cancelled successor is not the report that the dialog
            // showed before. Its facts leave with the job that produced them (R4), and a new
            // validation ends the need to validate the earlier plan again (R93).
            this.clearRevalidation();
            if (this.reportJob !== null || this.step() === 'report')
              this.resetReportFacts();
            this.step.set('validation');
          }
          if (
            this.reopenConfirm !== null &&
            this.reopenConfirm.displayId === detail.data.displayId &&
            this.reopenConfirm.entry === this.importEntry
          ) {
            this.reopenConfirm = null;
            if (
              this.step() === 'report' &&
              sameOpenPlan(this.plan(), detail.data.plan)
            )
              this.step.set('confirm');
          }
        } else if (detail.data.action === this.profile.actions.export) {
          this.step.set(detail.data.exportFile ? 'file' : 'monitor');
          // The monitor reads the job again, so a lost message cannot hold a snapshot.
          this.armMonitorRead();
        }
      }
      if (
        gate !== null &&
        gateApplies &&
        readSeq > gate.afterSeq &&
        current()
      ) {
        if (this.outcomeGate === gate) this.outcomeGate = null;
        if (
          gate.kind === 'execute' &&
          this.outcomePendingId() === gate.displayId
        )
          this.outcomePendingId.set(null);
        this.applyOutcome(gate, true);
      }
      return [
        { jobId: detail.data.jobId, revision: detail.data.revision },
        ...this.planJobs().map((job) => ({
          jobId: job.jobId,
          revision: job.revision,
        })),
      ];
    } catch {
      if (!current()) return [];
      this.importReading.set(false);
      this.failed(true);
      this.importDetailRefused(null, null);
      return null;
    } finally {
      this.detailReads.update((n) => Math.max(0, n - 1));
      if (eventStamp === this.detailEventSeq) this.detailStale.set(false);
    }
  }

  private missing(): void {
    this.loading.set(false);
    this.job.set(null);
    this.error.set(
      this.isImportStep()
        ? (this.imports()?.texts.stateUnavailable ??
            'This import no longer exists.')
        : 'This export no longer exists.',
    );
    if (this.imports()?.requiresFreshDetail) this.detailFresh.set(false);
  }

  private failed(offline: boolean): void {
    this.loading.set(false);
    const noun = this.isImportStep() ? 'import' : 'export';
    this.error.set(
      this.isImportStep() && offline && this.imports()?.texts.stateUnreachable
        ? this.imports()!.texts.stateUnreachable!
        : this.isImportStep() &&
            !offline &&
            this.imports()?.texts.stateUnavailable
          ? this.imports()!.texts.stateUnavailable!
          : offline
            ? `Cannot reach Campus Commander. The ${noun} state may be out of date.`
            : `The ${noun} state is unavailable.`,
    );
    if (this.imports()?.requiresFreshDetail) this.detailFresh.set(false);
    if (this.discardsDetailOnReadFailure()) {
      // A refused, incomplete, or interrupted refresh clears the shown file and its link (F1).
      this.job.set(null);
      if (this.step() === 'file') this.step.set('monitor');
    }
  }

  private onEvent(data: string): void {
    if (this.destroyed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const result = jobEventSchema.safeParse(parsed);
    if (!result.success) return;
    const event = result.data;
    const current = this.job();
    const own = current
      ? event.jobId === current.jobId
      : event.displayId === this.displayId();
    // The results of an executed plan follow every job of the plan, not only the IMP job.
    const plan =
      event.displayId === this.displayId() ||
      this.planJobIds().includes(event.displayId);
    if (!own && !plan) return;
    // A duplicate or older event names no newer revision; ignore it in both places so no
    // stale flag strands the disabled controls until an unrelated read (finding 4).
    if (event.revision <= this.reader.revision(event.jobId)) return;
    if (plan) this.planEventPending = true;
    this.detailEventSeq++;
    this.detailStale.set(true);
    this.reader.changed(event);
  }
}

/** The Export, Reports, and Import state of the Devices grid. */
@Injectable({ providedIn: 'root' })
export class DeviceExportImportStore extends ExportImportStore<DeviceExportImportTypes> {
  override get profile() {
    return DEVICE_EXPORT_IMPORT_PROFILE;
  }
}

function finished(job: JobDetail): boolean {
  return (
    job.status === 'completed' ||
    job.status === 'completed-with-errors' ||
    job.status === 'failed' ||
    job.status === 'cancelled' ||
    job.status === 'needs-review'
  );
}

/** The same plan identity: its ID, its revision, and its state (R1). */
function samePlan(
  current: JobImportPlan | null,
  reread: JobImportPlan | null,
): boolean {
  if (current === null || reread === null) return current === reread;
  return (
    current.planId === reread.planId &&
    current.revision === reread.revision &&
    current.state === reread.state
  );
}

/** The same frozen plan, still open: the confirmation that it produced stays valid (R1). */
function sameOpenPlan(
  current: JobImportPlan | null,
  reread: JobImportPlan | null,
): boolean {
  return (
    current !== null &&
    reread !== null &&
    current.state === 'open' &&
    reread.state === 'open' &&
    samePlan(current, reread)
  );
}

/** The browser gives the upload the deadline of the edge path (design section 4). */
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The wait before a monitor reads its job again. It matches the 5 s that a failed read waits
 * and the 5 s that the publish relay holds a status change (finding 7).
 */
const MONITOR_READ_MS = 5000;

/**
 * A CSV fault of the header sample answers its refusal sentence. A genuine read or decode fault
 * keeps the generic read refusal and stays distinct from it.
 */
function csvReadRefusal(error: unknown): string {
  return error instanceof CsvError
    ? deviceImportRefusalText(error.code)
    : IMPORT_READ_FAILURE;
}

/**
 * The header row of the first 64 KiB of a file (design section 9, states 09 and 10). The sample
 * may end inside a quoted cell, so the record is taken from `push` and the reader is not closed.
 * A byte order mark is dropped by the reader. Null means the bytes are not UTF-8 text.
 */
async function readFileHeader(file: File): Promise<string[] | null> {
  const bytes = new Uint8Array(
    await file.slice(0, IMPORT_HEADER_SAMPLE_BYTES).arrayBuffer(),
  );
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
      stream: true,
    });
  } catch {
    return null;
  }
  const records = createCsvReader().push(text);
  return records.length > 0 ? records[0].cells : [];
}

/** The reason of a JSON refusal, for the upload and the plan routes. */
async function refusalReason(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null);
  const reason = (body as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' ? reason : null;
}

/** The reason and the raw body of one JSON refusal, so a plan route can reconcile its plan. */
async function refusalBody(
  response: Response,
): Promise<{ readonly reason: string | null; readonly body: unknown }> {
  const body: unknown = await response.json().catch(() => null);
  const reason = reasonOf(body);
  return { reason: typeof reason === 'string' ? reason : null, body };
}

/**
 * The refusal sentence of a stop, a plan cancel, or Validate again (design sections 6 and 7), by
 * status and reason, with no response left to read. The route answers one of the four cancel
 * refusals, or the plan refusals of Execute.
 */
function importActionFailureTextFor(
  status: number,
  reason: string | null,
): string {
  switch (reason) {
    case 'job-finished':
      return 'The validation already ended. Reload the page.';
    case 'nothing-to-stop':
      return 'The validation has nothing to stop. Reload the page.';
    case 'cancel-not-permitted':
      return 'You do not have permission to stop this validation.';
    case 'job-not-found':
      return 'This import no longer exists.';
    case 'plan-not-open':
      return 'The plan already ended. Reload the page.';
    case 'plan-expired':
      return 'The plan expired. Validate again.';
    case 'plan-revision':
      return 'The plan changed. Reload the page.';
    default:
      if (status === 401)
        return 'Your session ended. Sign in again, then import.';
      if (status === 403)
        return 'You do not have permission to change this import.';
      if (status === 410) return 'The plan expired. Validate again.';
      if (status === 409) return 'The plan changed. Reload the page.';
      return 'Campus Commander could not change this import. Try again.';
  }
}

/** The stored reason of a refusal body. */
function reasonOf(body: unknown): unknown {
  return (body as { reason?: unknown } | null)?.reason;
}

/** The cause of a `drive-unavailable` refusal (Drive slice design section 1). An export opens
 * no Picker, so `setup` never names its refusal. */
function driveRefusal(body: unknown): 'delegation' | 'account' | null {
  if (reasonOf(body) !== 'drive-unavailable') return null;
  const parsed = googleDriveCauseSchema.safeParse(
    (body as { cause?: unknown } | null)?.cause,
  );
  return parsed.success && parsed.data !== 'setup' ? parsed.data : null;
}

/** Wraps a contract parse as a profile answer outcome. */
function wrapAnswer<A>(
  parsed:
    | { readonly success: true; readonly data: A }
    | { readonly success: false },
): { readonly success: true; readonly data: A } | { readonly success: false } {
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false };
}

/**
 * The format of an export job that this tab did not submit. A Sheet ends in the `create-sheet`
 * phase and carries its file link, and a CSV file carries neither (Drive slice design section 6).
 */
function exportFormatOf(job: JobDetail): DeviceExportFormat {
  return job.exportFile?.format === 'sheet' ||
    job.phase?.name === 'create-sheet'
    ? 'sheet'
    : 'csv';
}
