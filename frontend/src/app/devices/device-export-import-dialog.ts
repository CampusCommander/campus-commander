import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatRadioModule } from '@angular/material/radio';
import { MatSelectModule } from '@angular/material/select';
import { MatTabsModule } from '@angular/material/tabs';
import { MatTooltipModule } from '@angular/material/tooltip';
import {
  DEVICE_IMPORT_MODE_LABELS,
  DEVICE_IMPORT_MODES,
  DEVICE_IMPORT_REPORT_PAGE_SIZE,
  type DeviceExportFormat,
  type DeviceExportRequest,
  type DeviceImportCounts,
  type DeviceImportMode,
  type DeviceImportReportView,
  type JobPhase,
  type JobScheduleBody,
} from '@campus/application-contracts';
import {
  JOB_STATUS_LABELS,
  exportRows,
  formatTimestamp,
} from '../jobs/job-fields';
import {
  SCHEDULE_RECEIPT_HEADING,
  scheduleReceiptLine,
} from '../jobs/job-receipt-messages';
import type { ScheduleFormState } from '../jobs/schedule-text';
import { WhenToRun, type WhenChoice } from '../jobs/when-to-run';
import { expiryClock } from '../expiry-clock';
import type { DeviceExportImportTypes } from './device-export-import-profile';
import {
  DeviceExportImportStore,
  ExportImportStore,
  type DeviceExportDialogStep,
} from './device-export-import.store';
import type { ChangeOf, ExportImportTypes } from './export-import-profile';
import { DeviceExportHelp } from './device-export-help';
import {
  CREATE_REPORT_LABEL,
  CSV_FORMAT_LABEL,
  DOWNLOAD_CSV_LABEL,
  EXPORT_CANCELLED_LINE,
  EXPORT_CLOSING_LINE,
  EXPORT_PHASE_LABELS,
  FORMAT_LABEL,
  HELP_LABEL,
  REPORT_COLUMNS_LABEL,
  SHEET_DELEGATION_NOTE,
  SHEET_FORMAT_LABEL,
  SHEET_FORMAT_NOTE,
  SHEET_OPEN_LABEL,
  SHEET_SAVED_LINE,
  exportActionLabelFor,
  exportExpiredText,
  exportFileFactList,
  exportScheduleRunNoteFor,
} from './device-export-messages';
import {
  CANCEL_IMPORT_LABEL,
  DOWNLOAD_REJECTED_LABEL,
  IMPORT_DRIVE_CHECKING_LINE,
  IMPORT_DRIVE_CHOOSE_LABEL,
  IMPORT_DRIVE_TAB_LABEL,
  IMPORT_DRIVE_ZONE_TEXT,
  driveFileFactList,
  driveNamedSentence,
  type DriveNamedSentence,
  IMPORT_AGAIN_LABEL,
  IMPORT_BROWSE_LABEL,
  IMPORT_DROP_LABEL,
  IMPORT_DRIVE_ACCOUNT_NOTE,
  IMPORT_DRIVE_DELEGATION_NOTE,
  IMPORT_DRIVE_SETUP_NOTE,
  IMPORT_DRIVE_SUBMITTED_LINE,
  IMPORT_HEADER_PASSED_LINE,
  IMPORT_MODE_LABEL,
  IMPORT_SELECTED_FILE_LABEL,
  IMPORT_SOURCE_DRIVE_LABEL,
  IMPORT_SOURCE_LABEL,
  IMPORT_SOURCE_UPLOAD_LABEL,
  IMPORT_SUBMITTED_LINE,
  NO_REPORT_LABEL,
  NO_UPDATE_LINE,
  NO_UPDATE_VIEW_LINE,
  PLAN_CANCELLED_LABEL,
  PLAN_EXPIRED_LABEL,
  PLAN_NO_CHANGE_LABEL,
  PLAN_OPEN_LABEL,
  REPORT_EMPTY_LINES,
  REPORT_SYNC_ALL_ROWS_LINE,
  REPORT_TABS,
  REPORT_TAB_LABELS,
  STOP_VALIDATION_LABEL,
  SYNC_ALL_ROWS_NO_UPDATE_LINE,
  VALIDATE_AGAIN_LABEL,
  VALIDATION_CLOSING_LINE,
  VALIDATION_FAILED_LINE,
  VALIDATION_STOPPED_LINE,
  executeActionLabel,
  executeConfirmTitleFor,
  executeStaysOutLine,
  formatBytes,
  importColumnCountText,
  importCounterRows,
  importPhasesFor,
  nothingCanRunText,
  planCancelledText,
  planExpiredText,
  planExpiresText,
  reportCountTerms,
  reportPagerText,
} from './device-import-messages';
import {
  NOT_RUN_LABEL,
  RESULTS_TABS,
  RESULTS_TAB_LABELS,
  isFinal,
  planExecutedLine,
  resultChangeUnit,
  resultCountSum,
  resultEndLine,
  resultJobViews,
  resultPagerText,
  type ResultCellView,
} from './device-import-results';
import type { ReportChangeChip, ReportValue } from './device-import-messages';

/** One dot of the export phase list (state 04). */
export interface ExportPhaseView {
  name: string;
  label: string;
  detail: string;
  state: 'done' | 'current' | 'later' | 'failed' | 'stopped';
  /** The determinate bar of the current phase, or null when the phase has no total. */
  percent: number | null;
}

/** One tab of the report (states 13 to 15). */
export interface ReportTabView {
  view: DeviceImportReportView;
  label: string;
  count: string;
}

const thousands = (value: number) => value.toLocaleString('en-US');

/** The import-only view fallbacks of an export-only profile. They render in no export step. */
const EMPTY_REPORT_VALUE: ReportValue = {
  text: '',
  full: '',
  clear: false,
  code: false,
  path: false,
};
const EMPTY_REPORT_CHIP: ReportChangeChip = { label: '', tone: 'neutral' };
const EMPTY_RESULT_CELL: ResultCellView = {
  chip: { label: '', tone: 'neutral' },
  failure: '',
  notes: [],
};

/**
 * The one dialog of Export, Reports, and Import of a grid (design section 9).
 * It reuses the built device dialog shell: the scrim, cdkTrapFocus, and the 28 px surface of
 * `device-dialog.css`. States 02 to 05, 07 to 10, 12, 23, and 24 take 480 px; the docked help of
 * states 06 and 11 makes 1000 px; states 13 to 22 take 1120 px with the help over the body.
 *
 * Each grid has a thin wrapper, which provides the store of the grid as `ExportImportStore`. The
 * profile of that store names each text, route, and rule that differs between the grids.
 */
@Component({
  selector: 'app-export-import-dialog',
  imports: [
    CdkTrapFocus,
    RouterLink,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    MatRadioModule,
    MatSelectModule,
    MatTabsModule,
    MatTooltipModule,
    DeviceExportHelp,
    WhenToRun,
  ],
  templateUrl: './device-export-import-dialog.html',
  styleUrls: [
    './device-dialog.css',
    './device-value-token.css',
    './option-cards.css',
    './device-export-import-dialog.css',
    './device-import-dialog.css',
    './device-results-dialog.css',
    '../users/user-import-dialog.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExportImportDialog {
  protected readonly store = inject<ExportImportStore>(ExportImportStore);
  protected readonly profile = this.store.profile;
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly when = signal<WhenChoice>('now');
  protected readonly scheduleState = signal<ScheduleFormState | null>(null);
  protected readonly scheduleBody = signal<JobScheduleBody | null>(null);
  /**
   * An entry that enters the confirm step puts focus on the question, never on Execute. A held
   * key or a double click on the review button therefore cannot run the plan (scope 2).
   */
  private confirmFocusPending = false;
  private lastOpen = false;
  private lastStep: DeviceExportDialogStep | null = null;
  constructor() {
    effect(() => {
      const open = this.store.open();
      const step = this.store.step();
      untracked(() => {
        if (!open) {
          this.lastOpen = false;
          this.lastStep = null;
          return;
        }
        const entered =
          !this.lastOpen ||
          (step === 'configure' && this.lastStep !== 'configure');
        if (open && step === 'confirm' && this.lastStep !== 'confirm') {
          this.confirmFocusPending = true;
        }
        this.lastOpen = open;
        this.lastStep = step;
        if (entered) {
          this.when.set('now');
          this.scheduleState.set(null);
          this.scheduleBody.set(null);
        }
      });
    });
    // A transition that replaces the focused action (start, Ready) keeps focus in the dialog
    // so Escape and Tab still reach its controls (S5-F2 F7).
    afterRenderEffect(() => {
      if (!this.store.open()) return;
      // Re-read every transition that replaces the action bar.
      void this.store.step();
      void this.store.submitting();
      void this.store.job()?.status;
      void this.store.helpTopic();
      if (this.confirmFocusPending) {
        this.confirmFocusPending = false;
        this.host.nativeElement
          .querySelector<HTMLElement>('#confirm-title')
          ?.focus();
      }
      this.keepDialogFocus();
    });
  }

  /** Keep keyboard focus inside the dialog when a step change removes the focused action. */
  private keepDialogFocus(): void {
    const root =
      this.host.nativeElement.querySelector<HTMLElement>('.export-dialog');
    if (!root) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.contains(active)) return;
    if (this.store.step() === 'confirm') {
      root.querySelector<HTMLElement>('#confirm-title')?.focus();
      return;
    }
    const actions = Array.from(
      root.querySelectorAll<HTMLElement>(
        '.export-actions button:not([disabled]), .export-actions a.mdc-button',
      ),
    );
    const target =
      actions.at(-1) ?? root.querySelector<HTMLElement>('#export-dialog-title');
    target?.focus();
  }
  /** The clock that flips a ready file to Expired at its deadline (UI-08). */
  private readonly now = expiryClock(() =>
    this.profile.fileExpires
      ? (this.store.job()?.exportFile?.expiresAt ?? null)
      : null,
  );
  /** The clock that flips an open plan to Expired at its deadline (state 19). */
  private readonly planNow = expiryClock(() => {
    const plan = this.store.plan();
    return plan?.state === 'open' ? plan.expiresAt : null;
  });
  /** The selection key and the grid sort of the export request (design section 1). */
  readonly source = input.required<ExportImportTypes['source']>();
  /** The dialog closed. The page returns focus to the Bulk Actions control (UI-09). */
  readonly closed = output<void>();

  protected readonly HELP_LABEL = HELP_LABEL;
  protected readonly FORMAT_LABEL = FORMAT_LABEL;
  protected readonly CSV_FORMAT_LABEL = CSV_FORMAT_LABEL;
  protected readonly SHEET_FORMAT_LABEL = SHEET_FORMAT_LABEL;
  protected readonly SHEET_FORMAT_NOTE = SHEET_FORMAT_NOTE;
  protected readonly SHEET_SAVED_LINE = SHEET_SAVED_LINE;
  protected readonly SHEET_OPEN_LABEL = SHEET_OPEN_LABEL;
  /** The Format choice and the access read of the Sheet card (states 01 and 04). */
  protected readonly format = this.store.format;
  protected readonly sheetAvailable = this.store.sheetAvailable;
  protected readonly driveAlert = this.store.driveAlert;
  /** Reports offers a CSV file only, so it hides the Sheet card (ruling 1). */
  protected readonly showSheetFormat = computed(
    () => this.profile.sheet && this.store.purpose() === 'edit',
  );
  /** The line under the Sheet label: the cause note, or the saved line (states 01 and 04). */
  protected readonly sheetNote = computed(() => {
    const access = this.store.driveAccess();
    if (access === null || access.available) return '';
    return access.cause === 'delegation'
      ? SHEET_DELEGATION_NOTE
      : SHEET_FORMAT_NOTE;
  });
  protected readonly REPORT_COLUMNS_LABEL = REPORT_COLUMNS_LABEL;
  protected readonly CREATE_REPORT_LABEL = CREATE_REPORT_LABEL;
  protected readonly DOWNLOAD_CSV_LABEL = DOWNLOAD_CSV_LABEL;
  protected readonly EXPORT_CLOSING_LINE = EXPORT_CLOSING_LINE;
  protected readonly EXPORT_CANCELLED_LINE = EXPORT_CANCELLED_LINE;
  /** A plain CSV file item instead of the two format cards. */
  protected readonly plainFormat = this.profile.plainFormat;
  /** The file link expires; an export-only profile has no expiry line or clock. */
  protected readonly fileExpires = this.profile.fileExpires;
  /** The personal data note above the actions, or the empty string. */
  protected readonly personalDataNote =
    this.profile.texts.personalDataNote ?? '';

  /**
   * The omitted line of the started export (V2-1 A, choice 26). The count comes from the export
   * receipt, and the empty string renders no line.
   */
  protected readonly omittedLine = computed(() =>
    this.profile.texts.leftOut(this.store.omittedCount(), this.store.purpose()),
  );

  protected readonly step = this.store.step;
  protected readonly title = computed(() => {
    const step = this.store.step();
    if (step === 'schedule') return SCHEDULE_RECEIPT_HEADING;
    if (
      step === 'import' ||
      step === 'validation' ||
      step === 'report' ||
      step === 'confirm' ||
      step === 'results'
    )
      return this.profile.imports?.texts.importTitle ?? '';
    return this.store.purpose() === 'report'
      ? this.profile.texts.reportTitle
      : this.profile.texts.exportTitle;
  });
  protected readonly scheduleReceiptLine = computed(() => {
    const schedule = this.store.scheduleReceipt();
    return schedule ? scheduleReceiptLine(schedule) : '';
  });
  protected readonly scheduleRunNote = computed(() =>
    exportScheduleRunNoteFor(this.profile.texts.noun, this.store.count()),
  );
  /** The job ID of the subtitle, which links to the job page (states 04, 05, and 12). */
  protected readonly subtitleJob = computed(() => {
    const job = this.store.job();
    return job
      ? (this.store.displayId() ?? job.displayId)
      : this.store.displayId();
  });
  protected readonly subtitleStatus = computed(() => {
    const job = this.store.job();
    if (job) return JOB_STATUS_LABELS[job.status];
    return this.isImport() ? 'Reading the job' : 'Reading the job';
  });
  /** The selection line of a step that has no job yet (states 02, 07, and 09). */
  protected readonly subtitleText = computed(() => {
    if (this.store.step() === 'schedule') return '';
    if (this.store.step() === 'import')
      return this.store.importSource() === 'drive'
        ? IMPORT_DRIVE_SUBMITTED_LINE
        : IMPORT_SUBMITTED_LINE;
    const count = this.store.count();
    const noun = this.profile.texts.noun;
    return `${thousands(count)} selected ${count === 1 ? noun.one : noun.many} · Not submitted`;
  });
  /**
   * The import line of the subtitle: the mode and the file (states 12, 19, and 23). A 480 px step
   * shows it on a second line, and the report joins it to one line. Each item is its own value
   * token, so a long Sheet, tab, or file name never breaks inside itself (choice 12, B5).
   */
  protected readonly importLineParts = computed<{
    mode: string;
    name: string;
    tab: string;
  } | null>(() => {
    if (!this.isImport()) return null;
    const source = this.store.job()?.importSource;
    return {
      mode: DEVICE_IMPORT_MODE_LABELS[this.store.mode()],
      name: source?.name ?? this.store.importName(),
      tab: source?.tabTitle ?? '',
    };
  });
  private readonly isImport = computed(() => {
    const step = this.store.step();
    return (
      step === 'import' ||
      step === 'validation' ||
      step === 'report' ||
      step === 'confirm' ||
      step === 'results'
    );
  });
  /** The 1120 px steps: the report (13 to 15 and 18 to 22) and the results (16, 17, and 17b). */
  protected readonly wide = computed(
    () =>
      this.store.step() === 'report' ||
      this.store.step() === 'confirm' ||
      this.store.step() === 'results',
  );
  protected readonly overLimit = this.store.overLimit;
  protected readonly limitText = computed(() =>
    this.profile.texts.limit(this.store.count(), this.store.purpose()),
  );
  protected readonly actionLabel = computed(() => {
    if (this.when() === 'schedule') return 'Create schedule';
    return this.store.purpose() === 'report'
      ? CREATE_REPORT_LABEL
      : exportActionLabelFor(this.profile.texts.noun, this.store.count());
  });
  protected readonly busyLabel = computed(() => {
    if (this.when() === 'schedule') return 'Creating the schedule…';
    return 'Starting the export…';
  });
  protected readonly primaryDisabled = computed(
    () =>
      this.store.overLimit() ||
      this.store.submitting() ||
      this.store.count() === 0 ||
      (this.store.purpose() === 'report' &&
        this.store.columns().length === 0) ||
      (this.when() === 'schedule' && this.scheduleBody() === null),
  );
  protected readonly submitting = this.store.submitting;
  protected readonly submitError = this.store.submitError;
  protected readonly loadError = this.store.error;
  protected readonly helpOpen = computed(() => this.store.helpTopic() !== null);
  protected readonly helpTopic = computed(
    () => this.store.helpTopic() ?? 'export',
  );
  /** The Google Drive topic explains the Sheet export and the Drive import. */
  protected readonly helpTopics = this.profile.help.filter(
    ({ id }) => id !== 'drive' || this.profile.sheet || this.profile.drive,
  );
  protected readonly reportColumns = computed(() =>
    this.store.columns().map((column) => this.profile.columnLabel(column)),
  );
  protected readonly jobFailed = computed(() => {
    const job = this.store.job();
    return job?.status === 'failed' || job?.status === 'needs-review';
  });
  protected readonly jobCancelled = computed(
    () => this.store.job()?.status === 'cancelled',
  );
  /** A finished job without a file releases its entry with Done (R4). */
  protected readonly jobFinished = this.store.jobFinished;
  protected readonly showFailure = computed(
    () => this.jobFailed() && !!this.store.job(),
  );
  protected readonly statusLabel = computed(() => {
    const job = this.store.job();
    return job ? JOB_STATUS_LABELS[job.status] : '';
  });
  /** The live status of the dialog, for the progress and completion announcements (F7). */
  protected readonly statusAnnouncement = computed(() => {
    if (!this.store.open()) return '';
    if (this.store.submitting()) return this.busyLabel();
    const step = this.store.step();
    if (step === 'configure') return '';
    if (step === 'schedule') return this.scheduleReceiptLine();
    const job = this.store.job();
    const displayId = this.store.displayId() ?? job?.displayId ?? '';
    if (!job) return displayId ? `Job ${displayId} · Reading the job` : '';
    const base = `Job ${displayId} · ${JOB_STATUS_LABELS[job.status]}`;
    if (step === 'file') {
      const file = this.file();
      const state = file ? (file.expired ? 'Expired' : 'Ready') : '';
      return state ? `${base} · ${state}` : base;
    }
    if (step === 'monitor') {
      const phase = this.phases().find((item) => item.state === 'current');
      const detail = phase
        ? [phase.label, phase.detail].filter(Boolean).join(' ')
        : '';
      const outcome =
        this.jobFailed() || this.jobCancelled()
          ? this.jobCancelled()
            ? EXPORT_CANCELLED_LINE
            : this.failureText()
          : '';
      return [base, detail, outcome].filter(Boolean).join('. ');
    }
    return base;
  });
  protected readonly failureText = computed(() =>
    this.profile.texts.exportFailure(this.store.job()?.failure ?? null),
  );
  protected readonly file = computed(() => {
    const job = this.store.job();
    const file = job?.exportFile ?? null;
    if (!file) return null;
    // A grid whose file does not expire keeps no expiry line and no clock (S5-F2).
    const expiresAt = this.profile.fileExpires ? file.expiresAt : null;
    const expired = expiresAt !== null && Date.parse(expiresAt) <= this.now();
    const sheet = this.profile.sheet && file.format === 'sheet';
    const ready =
      job?.status === 'completed' || job?.status === 'completed-with-errors';
    return {
      ...file,
      sheet,
      ready,
      expired,
      facts: exportFileFactList(
        sheet || file.format === 'csv' ? file : { ...file, format: 'csv' },
      ),
      until:
        expiresAt === null
          ? ''
          : expired
            ? exportExpiredText(expiresAt)
            : `Available until ${formatTimestamp(expiresAt)}`,
    };
  });
  protected readonly fileHref = computed(() => {
    const displayId = this.store.displayId();
    return displayId
      ? `${this.profile.routes.exports}/${encodeURIComponent(displayId)}/file`
      : '';
  });
  /** The export writes a Google Sheet, so its last phase is Create Google Sheet (state 02). */
  protected readonly sheetExport = computed(() => {
    // A grid that exports CSV only never shows a Sheet phase (S5-F2 F6).
    if (!this.profile.sheet) return false;
    const job = this.store.job();
    if (!job) return this.store.format() === 'sheet';
    if (job.exportFile?.format === 'sheet') return true;
    if (job.phase?.name === 'create-sheet') return true;
    const active = this.store.activeJobs()[this.store.purpose()];
    return (
      active?.displayId === this.store.displayId() && active.format === 'sheet'
    );
  });

  /** The dotted phases of an export, with the bar under the current one (states 02 and 04). */
  protected readonly phases = computed<readonly ExportPhaseView[]>(() => {
    const job = this.store.job();
    const phase = job?.phase ?? null;
    const outcome = {
      failed: job?.status === 'failed' || job?.status === 'needs-review',
      cancelled: job?.status === 'cancelled',
      completed: job?.status === 'completed',
    };
    const rows = job ? exportRows(job) : { written: 0, total: null };
    const names = this.sheetExport() ? SHEET_EXPORT_PHASES : CSV_EXPORT_PHASES;
    const [write, last] = names;
    const writeState = phaseState(names, phase, write, outcome);
    return [
      {
        name: write,
        label: EXPORT_PHASE_LABELS[write],
        detail:
          rows.total === null
            ? ''
            : `${thousands(rows.written)} of ${thousands(rows.total)}`,
        state: writeState,
        percent:
          writeState === 'current' && rows.total !== null && rows.total > 0
            ? Math.min(100, Math.round((rows.written / rows.total) * 100))
            : null,
      },
      {
        name: last,
        label: EXPORT_PHASE_LABELS[last],
        detail: '',
        state: phaseState(names, phase, last, outcome),
        percent: null,
      },
    ];
  });

  /** The setup step of states 09 and 10. */
  protected readonly MODE_LABEL = IMPORT_MODE_LABEL;
  protected readonly SOURCE_LABEL = IMPORT_SOURCE_LABEL;
  protected readonly UPLOAD_SOURCE_LABEL = IMPORT_SOURCE_UPLOAD_LABEL;
  protected readonly DRIVE_SOURCE_LABEL = IMPORT_SOURCE_DRIVE_LABEL;
  protected readonly DROP_LABEL = IMPORT_DROP_LABEL;
  protected readonly BROWSE_LABEL = IMPORT_BROWSE_LABEL;
  protected readonly SELECTED_FILE_LABEL = IMPORT_SELECTED_FILE_LABEL;
  protected readonly HEADER_PASSED_LINE = IMPORT_HEADER_PASSED_LINE;
  protected readonly START_VALIDATION_LABEL = 'Start validation';
  protected readonly modes = DEVICE_IMPORT_MODES.map((mode) => ({
    mode,
    label: DEVICE_IMPORT_MODE_LABELS[mode],
  }));
  /** The reason of a blocked send: person, rights, offline, connection, or null. */
  protected readonly uploadBlocked = computed(() =>
    this.store.importBlocked('upload'),
  );
  protected readonly cancelBlocked = computed(() =>
    this.store.importBlocked('cancel'),
  );
  protected readonly revalidateBlocked = computed(() =>
    this.store.importBlocked('revalidate'),
  );
  protected readonly executeBlocked = computed(() =>
    this.store.importBlocked('execute'),
  );
  /** The reason shown beside the report actions when a lost right or offline blocks them. */
  protected readonly reportBlocked = computed(
    () => this.cancelBlocked() ?? this.executeBlocked(),
  );
  /** A read or a request in flight keeps every report action disabled. */
  protected readonly reportBusy = computed(
    () =>
      this.store.loading() ||
      this.store.importReading() ||
      this.store.detailRefreshing() ||
      this.store.reportLoading() ||
      this.store.resultsLoading() ||
      this.store.actionBusy() ||
      this.store.executeBusy(),
  );
  protected readonly canCancelImport = computed(
    () =>
      this.store.detailFresh() &&
      !this.reportBusy() &&
      this.cancelBlocked() === null,
  );
  protected readonly canOpenConfirm = computed(
    () =>
      this.store.detailFresh() &&
      !this.store.executeUncertain() &&
      !this.store.executeOutcomePending() &&
      !this.reportBusy() &&
      this.executeBlocked() === null,
  );
  protected readonly canRevalidate = computed(
    () =>
      this.store.detailFresh() &&
      !this.reportBusy() &&
      this.revalidateBlocked() === null,
  );
  protected readonly mode = this.store.mode;
  protected readonly importFile = this.store.importFile;
  protected readonly importReady = this.store.importReady;
  protected readonly importError = this.store.importError;
  protected readonly uploadError = this.store.uploadError;
  protected readonly readingFile = this.store.readingFile;
  protected readonly uploading = this.store.uploading;
  protected readonly actionError = this.store.actionError;
  protected readonly actionBusy = this.store.actionBusy;
  /** The facts of a chosen file: the size and the columns of its header (states 09 and 10). */
  protected readonly importFacts = computed(() => {
    const file = this.store.importFile();
    if (!file) return [];
    return [formatBytes(file.sizeBytes), importColumnCountText(file.columns)];
  });

  /* The Drive source of states 05 to 13. */
  protected readonly importSource = this.store.importSource;
  protected readonly driveFile = this.store.driveFile;
  protected readonly driveAvailable = this.store.driveImportAvailable;
  protected readonly importDriveAlert = this.store.importDriveAlert;
  protected readonly DRIVE_ZONE_TEXT = IMPORT_DRIVE_ZONE_TEXT;
  protected readonly DRIVE_CHOOSE_LABEL = IMPORT_DRIVE_CHOOSE_LABEL;
  protected readonly DRIVE_TAB_LABEL = IMPORT_DRIVE_TAB_LABEL;
  protected readonly DRIVE_CHECKING_LINE = IMPORT_DRIVE_CHECKING_LINE;
  /** The facts of the chosen Drive file (states 07 and 08). */
  protected readonly driveFacts = computed(() => {
    const file = this.store.driveFile();
    if (!file) return [];
    return driveFileFactList({
      kind: file.kind,
      tabCount: file.tabs.length,
      sizeBytes: file.sizeBytes,
      columns: file.columns,
      lastEditedUtc: file.lastEditedUtc,
    });
  });
  /** The note under the disabled Drive card, by cause (states 11 and 12). */
  protected readonly driveSourceNote = computed(() => {
    const access = this.store.driveImportAccess();
    if (access === null || access.available) return '';
    if (access.cause === 'setup') return IMPORT_DRIVE_SETUP_NOTE;
    if (access.cause === 'delegation') return IMPORT_DRIVE_DELEGATION_NOTE;
    return IMPORT_DRIVE_ACCOUNT_NOTE;
  });
  /** The chosen tab title, so the Tab field can show a cut name whole in its tooltip (B5). */
  protected readonly driveTabTitle = computed(() => {
    const file = this.store.driveFile();
    if (file?.kind !== 'sheet') return '';
    return file.tabs.find((tab) => tab.tabId === file.tabId)?.title ?? '';
  });
  /**
   * The parts of a failure paragraph that names the Drive source (state 13). The template keeps the
   * file name whole and shows it in a tooltip when the sentence cuts it (choice 12, B5).
   */
  protected namedParts(paragraph: string): DriveNamedSentence | null {
    return driveNamedSentence(
      paragraph,
      this.store.job()?.importSource?.name ?? '',
    );
  }
  /** The refusal under the zone, with the Drive file name as its own value token (B5). */
  protected readonly uploadErrorParts = computed(() => {
    const text = this.store.uploadError();
    if (!text) return null;
    const name =
      this.store.importSource() === 'drive'
        ? (this.store.driveFile()?.name ?? '')
        : '';
    return (
      driveNamedSentence(text, name) ?? { before: text, name: '', after: '' }
    );
  });

  /** The validation step of states 12, 23, and 24. */
  protected readonly importPhases = computed(() =>
    importPhasesFor(
      this.profile.imports?.texts.refreshPhase ?? '',
      this.store.job(),
    ),
  );
  protected readonly importCounters = computed(() => {
    const job = this.store.job();
    // A run that stopped at the header check read no row, so it shows no counter (state 23).
    if (job?.importSource?.refusalText) return [];
    // In Users, `rowsRead` of 0 means unknown, so both counters stay hidden (states 12, 26).
    if (
      this.profile.imports?.rowsReadZeroUnknown &&
      (job?.importSource?.rowsRead ?? 0) === 0
    )
      return [];
    return importCounterRows(job);
  });
  protected readonly validationRunning = computed(() => {
    const job = this.store.job();
    return !job || (!this.validationEnded() && !this.store.uploading());
  });
  protected readonly validationEnded = computed(() => {
    const job = this.store.job();
    return (
      job?.status === 'completed' ||
      job?.status === 'completed-with-errors' ||
      job?.status === 'failed' ||
      job?.status === 'needs-review' ||
      job?.status === 'cancelled'
    );
  });
  protected readonly validationFailed = computed(
    () => this.jobFailed() && !this.store.job()?.plan,
  );
  protected readonly validationCancelled = computed(
    () => this.jobCancelled() && !this.store.job()?.plan,
  );
  protected readonly STOP_VALIDATION_LABEL = STOP_VALIDATION_LABEL;
  protected readonly VALIDATION_CLOSING_LINE = VALIDATION_CLOSING_LINE;
  protected readonly VALIDATION_STOPPED_LINE = VALIDATION_STOPPED_LINE;
  protected readonly VALIDATION_FAILED_LINE = VALIDATION_FAILED_LINE;
  protected readonly NO_REPORT_LABEL = NO_REPORT_LABEL;
  protected readonly IMPORT_AGAIN_LABEL = IMPORT_AGAIN_LABEL;
  /** The reason and the note of a failed validation (states 23 and 26). */
  protected readonly failureView = computed(() => {
    if (!this.jobFailed()) return null;
    return (
      this.profile.imports?.texts.validationFailure(this.store.job()) ?? null
    );
  });
  /** The cancel request of a stopped validation, and the reads that stay stored (state 24). */
  protected readonly cancelledLine = computed(() => {
    const request = this.store.job()?.cancelRequest;
    if (!request) return '';
    return `Cancellation requested by ${request.by.displayName} · ${formatTimestamp(
      request.at,
    )}`;
  });
  /** The stored reads of a stopped validation, from the refresh phase that it stopped in (state 24). */
  protected readonly stoppedReads = computed(() => {
    const job = this.store.job();
    if (job?.status !== 'cancelled') return '';
    const phase = job.phase;
    if (phase?.name !== 'refresh' || phase.done <= 0) return '';
    const imports = this.profile.imports;
    return imports ? imports.texts.stoppedReads(phase.done) : '';
  });

  /** The report step of states 13 to 15 and 18 to 22. */
  protected readonly counts = this.store.reportCounts;
  protected readonly countTerms = computed(() => {
    const counts = this.store.reportCounts();
    return counts ? reportCountTerms(counts) : [];
  });
  protected readonly changeLine = computed(() => {
    const changes = this.store.reportChanges();
    return changes ? (this.profile.imports?.plan.summary(changes) ?? '') : '';
  });
  protected readonly adminNotice = computed(() => {
    const changes = this.store.reportChanges();
    return changes ? (this.profile.imports?.plan.notice?.(changes) ?? '') : '';
  });
  protected readonly refreshLine = computed(() => {
    const refresh = this.store.reportRefresh();
    return refresh ? (this.profile.imports?.texts.refresh(refresh) ?? '') : '';
  });
  protected readonly oldestLine = computed(() => {
    const refresh = this.store.reportRefresh();
    if (
      this.profile.imports &&
      refresh &&
      'staleUsersRead' in refresh &&
      refresh.staleUsersRead === 0
    )
      return '';
    return (
      this.profile.imports?.texts.oldest(refresh?.oldestObservedAt ?? null) ??
      ''
    );
  });
  /** The meta line of the report: the mode note, the refresh, and the oldest observation. */
  protected readonly metaLine = computed(() =>
    [
      this.syncAllRows() ? REPORT_SYNC_ALL_ROWS_LINE : '',
      this.refreshLine(),
      this.oldestLine(),
    ]
      .filter((part) => part !== '')
      .join('\u00a0\u00a0\u00a0'),
  );
  protected readonly syncAllRows = computed(
    () => this.store.mode() === 'sync-all-rows',
  );
  protected readonly SYNC_ALL_ROWS_LINE = REPORT_SYNC_ALL_ROWS_LINE;
  protected readonly DOWNLOAD_REJECTED_LABEL = DOWNLOAD_REJECTED_LABEL;
  protected readonly CANCEL_IMPORT_LABEL = CANCEL_IMPORT_LABEL;
  protected readonly VALIDATE_AGAIN_LABEL = VALIDATE_AGAIN_LABEL;
  protected readonly view = this.store.reportView;
  protected readonly lines = this.store.reportLines;
  protected readonly pagerText = computed(() => {
    const view = this.store.reportView();
    const state = this.store.reportState();
    const total = this.store.reportTotals()[view];
    // A failed or refused read is never a zero pager (R93, finding 3315).
    if (total === null || total === undefined) return '';
    if (state === 'refused' || state === 'reading') return '';
    if (state === 'failed' && this.store.reportEntries() === 0) return '';
    const page = this.store.reportPage();
    const shown = this.store.reportEntries();
    const custom = this.profile.imports?.reportPager;
    return custom
      ? custom(view, page, shown, total)
      : reportPagerText(view as DeviceImportReportView, page, shown, total);
  });
  protected readonly reportEmpty = computed(
    () =>
      this.profile.imports?.reportEmpty?.(this.store.reportView()) ??
      REPORT_EMPTY_LINES[this.store.reportView() as DeviceImportReportView] ??
      '',
  );
  protected readonly tabs = computed<readonly ReportTabView[]>(() => {
    const totals = this.store.reportTotals();
    const counts = this.store.reportCounts();
    const custom = this.profile.imports?.reportTabs;
    const views = custom ? custom.map((tab) => tab.view) : REPORT_TABS;
    return views.map((view) => {
      const total =
        totals[view] ?? (view === 'rejected' ? counts?.rejected : null);
      const label = custom
        ? (custom.find((tab) => tab.view === view)?.label ?? '')
        : REPORT_TAB_LABELS[view as DeviceImportReportView];
      return {
        view: view as DeviceImportReportView,
        label,
        // A missing count is not a count of zero (R4).
        count: total === null || total === undefined ? '' : thousands(total),
      };
    });
  });
  protected readonly canPageBack = computed(() => this.store.reportPage() > 0);
  protected readonly canPageForward = computed(
    () =>
      this.store.reportPage() + 1 <
      this.store.reportPages()[this.store.reportView()],
  );
  protected readonly reportLoading = this.store.reportLoading;
  protected readonly reportError = this.store.reportError;
  /** A report refusal cleared the table; no row, count or tab is usable until a fresh read. */
  protected readonly reportUnavailable = this.store.reportUnavailable;
  /** Only a successful read with zero rows shows an empty sentence (R93, finding 3315). */
  protected readonly reportReady = computed(
    () => this.store.reportState() === 'ready',
  );
  protected readonly reportState = this.store.reportState;
  protected readonly reportActionError = this.store.actionError;
  protected readonly rejectedHref = this.store.rejectedHref;
  protected readonly detailFresh = this.store.detailFresh;
  /** One current notice of the report step, derived from the current read state (R93). */
  protected readonly reportNotice = computed(() => {
    const state = this.store.reportState();
    const readError = this.store.reportError();
    const totalsError = this.store.reportTotalsError();
    const detailError = this.store.error();
    if (state === 'failed' || state === 'refused')
      return (
        readError ||
        totalsError ||
        detailError ||
        this.store.actionError() ||
        this.store.executeError()
      );
    const action = this.store.actionError() || this.store.executeError();
    if (detailError !== '') return detailError;
    if (readError !== '') return readError;
    if (totalsError !== '') return totalsError;
    if (action !== '') return action;
    const planState = this.planView().state;
    if (
      (this.store.executeScopeChanged() ||
        planState === 'open' ||
        planState === 'expired' ||
        planState === 'source-expired') &&
      this.reportBlocked() !== null
    )
      return this.reportBlocked() ?? '';
    return '';
  });
  /** One current notice of the results step, derived from the current read state (R93). */
  protected readonly resultsNotice = computed(() => {
    const state = this.store.reportState();
    const readError = this.store.reportError();
    const totalsError = this.store.reportTotalsError();
    const detailError = this.store.error();
    const opsError = this.store.resultsError();
    if (state === 'failed' || state === 'refused')
      return readError || totalsError || detailError || opsError;
    if (detailError !== '') return detailError;
    if (readError !== '') return readError;
    if (totalsError !== '') return totalsError;
    return opsError;
  });
  /** A reopened Users import shows only the reading state until its current job read passes. */
  protected readonly readingImport = computed(
    () =>
      this.profile.imports?.requiresFreshDetail === true &&
      this.store.importReading(),
  );
  /** The download link needs rows, a ready read, and a current job read (scope 3, 5, R93). */
  protected readonly hasRejected = computed(
    () =>
      this.store.detailFresh() &&
      this.store.reportState() === 'ready' &&
      !this.store.reportLoading() &&
      this.store.reportTotalsError() === '' &&
      !this.store.scopeRefused() &&
      (this.store.reportCounts()?.rejected ?? 0) > 0,
  );
  protected readonly canDownloadRejected = computed(
    () => this.hasRejected() && this.store.detailFresh(),
  );
  /** The plan state of the action bar, with the expiry read from the clock (states 13 and 19). */
  protected readonly planView = computed(() => {
    const plan = this.store.plan();
    const counts = this.store.reportCounts();
    const now = this.planNow();
    const expired =
      !!plan && plan.state === 'open' && Date.parse(plan.expiresAt) <= now;
    // Missing report facts are not a successful No changes result (R4).
    const sourceExpired = this.store.sourceExpired();
    const state = sourceExpired
      ? 'source-expired'
      : !plan
        ? counts
          ? 'no-change'
          : 'unread'
        : expired
          ? 'expired'
          : plan.state;
    return {
      state,
      chip:
        state === 'open'
          ? PLAN_OPEN_LABEL
          : state === 'expired' || state === 'source-expired'
            ? PLAN_EXPIRED_LABEL
            : state === 'cancelled'
              ? PLAN_CANCELLED_LABEL
              : state === 'no-change'
                ? PLAN_NO_CHANGE_LABEL
                : '',
      tone:
        state === 'open'
          ? 'tone-info'
          : state === 'expired' || state === 'source-expired'
            ? 'tone-warning'
            : state === 'cancelled'
              ? 'tone-neutral'
              : counts?.rejected
                ? 'tone-error'
                : 'tone-neutral',
      line:
        state === 'open' && plan
          ? planExpiresText(plan.expiresAt)
          : state === 'expired' && plan
            ? planExpiredText(plan.expiresAt)
            : state === 'source-expired' && plan
              ? planExpiredText(plan.expiresAt)
              : state === 'cancelled' && plan
                ? planCancelledText(plan)
                : state === 'unread'
                  ? ''
                  : counts?.rejected
                    ? nothingCanRunText(counts.rejected)
                    : this.syncAllRows()
                      ? SYNC_ALL_ROWS_NO_UPDATE_LINE
                      : counts
                        ? noChangeText(counts)
                        : '',
    };
  });
  protected readonly executeLabel = computed(() =>
    executeActionLabel(this.executeCount()),
  );
  /** The complete change total of the plan (R2). */
  protected readonly executeCount = this.store.planChanges;
  protected readonly NO_UPDATE_VIEW_LINE = NO_UPDATE_VIEW_LINE;
  /** The empty line of the shown view (states 14 and 15). */
  protected readonly emptyViewLine = computed(
    () =>
      this.profile.imports?.reportEmpty?.(this.view()) ??
      REPORT_EMPTY_LINES[this.view() as DeviceImportReportView] ??
      '',
  );
  protected readonly pageSize = DEVICE_IMPORT_REPORT_PAGE_SIZE;

  /* ---------- State 16: the Execute confirmation (design section 7) ---------- */

  protected readonly executeError = this.store.executeError;
  /** An Execute answered scope-changed: the review offers Validate again and disabled Execute. */
  protected readonly executeScopeChanged = this.store.executeScopeChanged;
  protected readonly executeBusy = this.store.executeBusy;
  protected readonly thousands = thousands;
  protected readonly typedPhrase = this.store.typedPhrase;
  protected readonly needsPhrase = this.store.needsTypedWord;
  protected readonly PHRASE_LABEL = this.profile.imports?.typedWord.label ?? '';
  /** A typed phrase that is not empty and does not match shows the error of the built sheet. */
  protected readonly phraseInvalid = computed(
    () =>
      this.needsPhrase() &&
      this.store.typedPhrase().trim().length > 0 &&
      !this.phraseOk(),
  );
  protected readonly phraseError = this.profile.imports?.typedWord.error ?? '';
  /** The typed phrase matches the API's case-sensitive, trimmed comparison (R3). */
  protected readonly phraseOk = computed(
    () =>
      this.profile.imports?.typedWord.matches(this.store.typedPhrase()) ??
      false,
  );
  /** The question, the job that Execute creates, and the rows that stay out (state 16). */
  protected readonly confirmView = computed(() => {
    const changes = this.store.reportChanges();
    const counts = this.store.reportCounts();
    const rejected = counts?.rejected ?? 0;
    return {
      title: executeConfirmTitleFor(
        this.profile.texts.noun,
        this.executeCount(),
        this.store.planRecords(),
      ),
      jobs: changes ? (this.profile.imports?.plan.job(changes) ?? '') : '',
      staysOut: rejected > 0 ? executeStaysOutLine(rejected) : '',
    };
  });
  /** Execute waits for the typed phrase when the plan holds a one-way change (section 7). */
  protected readonly executeReady = computed(() => {
    const plan = this.store.plan();
    const fresh = this.store.detailFresh();
    const unexpired =
      !!plan &&
      plan.state === 'open' &&
      Date.parse(plan.expiresAt) > this.planNow();
    return (
      fresh &&
      !this.reportBusy() &&
      !this.store.sourceExpired() &&
      !this.store.executeBusy() &&
      !this.store.executeUncertain() &&
      !this.store.executeOutcomePending() &&
      this.executeBlocked() === null &&
      unexpired &&
      (!this.needsPhrase() || this.phraseOk())
    );
  });

  /* ---------- States 17 and 17b: the execution results (design section 8) ---------- */

  protected readonly planJobs = this.store.planJobs;
  protected readonly executionCounts = this.store.executionCounts;
  protected readonly resultsLoading = this.store.resultsLoading;
  protected readonly resultsError = this.store.resultsError;
  protected readonly resultsView = this.store.resultsView;
  /** The count sum of the results: `11 changes = 10 Succeeded + 1 Failed` (states 17, 17b). */
  protected readonly resultSum = computed(() => {
    const counts = this.store.executionCounts();
    return counts ? resultCountSum(counts) : null;
  });
  protected readonly changeUnit = computed(() =>
    resultChangeUnit(this.resultSum()?.total ?? 0),
  );
  /** The jobs band of the results (states 17 and 17b). */
  protected readonly resultJobs = computed(() => {
    const jobs = this.store.planJobs();
    const views = resultJobViews(jobs);
    const users = this.store.resultUsers();
    const progress = this.profile.imports?.results.bandProgress;
    const percent = this.profile.imports?.results.bandPercent;
    if (!progress && !percent) return views;
    return views.map((view, index) => {
      const job = jobs[index];
      if (!job) return view;
      return {
        ...view,
        action: view.action,
        progress: progress ? progress(job, users) : view.progress,
        percent: percent ? percent(job, users) : view.percent,
      };
    });
  });
  /** The live line of state 17, and `Finished <time>` when every job is final (state 17b). */
  protected readonly resultStatus = computed(() =>
    resultEndLine(this.store.planJobs()),
  );
  protected readonly liveRunning = computed(() =>
    this.store.planJobs().some((job) => !isFinal(job.status)),
  );
  protected readonly executedLine = computed(() =>
    planExecutedLine(this.store.plan(), this.planNow()),
  );
  /** The two tabs of the results, each with its count pill (design section 8, ruling 4). */
  protected readonly resultTabs = computed<readonly ReportTabView[]>(() => {
    const totals = this.store.reportTotals();
    const custom = this.profile.imports?.results.tabs;
    const specs = custom
      ? custom.map((tab) => ({
          view: tab.view,
          label: tab.label,
          labelDefault: '',
          total: totals[tab.view] ?? null,
        }))
      : RESULTS_TABS.map((view) => ({
          view: view as string,
          label: RESULTS_TAB_LABELS[view],
          labelDefault: '',
          total: totals[view] ?? null,
        }));
    return specs
      .filter(
        (spec) =>
          spec.view !== 'not-run' || (spec.total !== null && spec.total > 0),
      )
      .map((spec) => ({
        view: spec.view as DeviceImportReportView,
        label: spec.label,
        // A missing count is not a count of zero (R4).
        count: spec.total === null ? '' : thousands(spec.total),
      }));
  });
  protected readonly resultPagerText = computed(() => {
    const view = this.store.reportView();
    const state = this.store.reportState();
    const total = this.store.reportTotals()[view];
    // A failed or refused read is never a zero pager (R93, finding 3315).
    if (total === null || total === undefined) return '';
    if (state === 'refused' || state === 'reading') return '';
    if (state === 'failed' && this.store.reportEntries() === 0) return '';
    const page = this.store.reportPage();
    const shown = this.store.reportEntries();
    const custom = this.profile.imports?.results.pager;
    return custom
      ? custom(view as 'proposed' | 'failed' | 'not-run', page, shown, total)
      : resultPagerText(page, shown, total);
  });
  protected readonly resultEmptyLine = computed(() =>
    this.store.resultsView() === 'failed'
      ? REPORT_EMPTY_LINES.failed
      : NO_UPDATE_VIEW_LINE,
  );
  /** The Result cell of one change: the chip, the failure text, and the notes (section 8). */
  protected resultCell(line: ExportImportTypes['line']): ResultCellView {
    return (
      this.profile.imports?.results.cell(
        line,
        this.store.planJobs(),
        this.store.resultOps(),
      ) ?? EMPTY_RESULT_CELL
    );
  }
  protected readonly NOT_RUN_LABEL = NOT_RUN_LABEL;

  protected openConfirm(): void {
    this.store.openConfirm();
  }

  protected backToReview(): void {
    this.store.backToReview();
  }

  protected execute(event?: Event): void {
    if (event instanceof MouseEvent && event.detail > 1) return;
    if (!this.executeReady()) return;
    void this.store.execute();
  }

  /** The role chip of a proposed or warning line (under the name). */
  protected roleText(line: ExportImportTypes['line']): string {
    return this.profile.imports?.identity.role?.(line) ?? '';
  }
  /** The email under the name on a narrow screen, when the view shows it. */
  protected emailUnderName(line: ExportImportTypes['line']): string {
    const views = this.profile.imports?.identity.emailViews ?? ['proposed'];
    if (!views.includes(this.view())) return '';
    return this.profile.imports?.identity.email?.(line) ?? '';
  }
  protected readonly hasEmailColumn = computed(
    () => !!this.profile.imports?.identity.emailColumn,
  );
  protected readonly emailColumnLabel = computed(
    () => this.profile.imports?.identity.emailColumn ?? '',
  );

  /** The typed phrase field of state 16. */
  protected typed(event: Event): void {
    this.store.typedPhrase.set((event.target as HTMLInputElement).value);
  }

  protected readonly BACK_TO_REVIEW_LABEL = 'Back to review';
  /**
   * The lines of the one numbered step of state 16 (G4 A). They all belong to the one import job
   * that Execute creates.
   */
  protected readonly planJobLines = computed(() => {
    const changes = this.store.reportChanges();
    return changes ? (this.profile.imports?.plan.lines(changes) ?? []) : [];
  });
  /** The one-way warnings of the plan (state 16). */
  protected readonly oneWay = computed(() => {
    const changes = this.store.reportChanges();
    return changes
      ? (this.profile.imports?.plan.oneWay(changes, this.store.reportLines()) ??
          [])
      : [];
  });

  protected close(): void {
    this.store.close();
    this.closed.emit();
  }

  protected done(): void {
    this.store.done();
    this.closed.emit();
  }

  protected viewScheduleJob(): void {
    const displayId = this.store.scheduleReceipt()?.displayId;
    if (!displayId) return;
    this.store.done();
    this.closed.emit();
    void this.router.navigate(['/jobs/schedules', displayId]);
  }

  protected submit(): void {
    if (this.primaryDisabled()) return;
    const schedule = this.when() === 'schedule' ? this.scheduleBody() : null;
    if (this.when() === 'schedule' && !schedule) return;
    void this.store.submit(
      this.profile.exportRequest(this.source(), {
        purpose: this.store.purpose(),
        format: this.store.format(),
        columns: this.store.columns(),
        schedule,
      }),
    );
  }

  /** The Format choice of the configure step (state 01). */
  protected chooseFormat(format: DeviceExportFormat): void {
    this.store.setFormat(format);
  }

  /** The mode card of state 09 rechecks the chosen file with the mode's Checksum rule. */
  protected chooseMode(mode: DeviceImportMode): void {
    this.store.setImportMode(mode);
  }

  /** The Source card of the import (state 05). */
  protected chooseSource(source: unknown): void {
    if (source === 'upload' || source === 'drive')
      this.store.setImportSource(source);
  }

  /** The Picker of states 06 to 08, with the session token and the saved key. */
  protected chooseFromDrive(): void {
    void this.store.openDrivePicker();
  }

  /** Another tab of the chosen Sheet (state 07). */
  protected chooseTab(tabId: number): void {
    void this.store.chooseDriveTab(tabId);
  }

  /** Choose CSV file opens the native picker, and a drop reads the dropped file. */
  protected picked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void this.store.chooseImportFile(file);
  }

  protected dropped(event: DragEvent): void {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.store.chooseImportFile(file);
  }

  protected dragOver(event: DragEvent): void {
    event.preventDefault();
  }

  protected startValidation(): void {
    void this.store.startValidation();
  }

  protected stopValidation(): void {
    void this.store.stopValidation();
  }

  protected importAgain(): void {
    this.store.importAgain();
  }

  protected setView(view: import('./export-import-profile').ImportView): void {
    // A refused report shows no usable tab until a fresh current read recovers it.
    if (this.reportUnavailable()) return;
    void this.store.setReportView(view);
  }

  protected nextPage(): void {
    if (this.reportUnavailable()) return;
    void this.store.nextReportPage();
  }

  protected previousPage(): void {
    if (this.reportUnavailable()) return;
    void this.store.previousReportPage();
  }

  protected cancelImport(): void {
    void this.store.cancelImport();
  }

  protected revalidate(): void {
    void this.store.revalidate();
  }

  /** The cells of one report line (states 13 and 18). */
  protected values(change: ChangeOf<ExportImportTypes>) {
    return (
      this.profile.imports?.change.values(change) ?? {
        current: EMPTY_REPORT_VALUE,
        next: EMPTY_REPORT_VALUE,
        note: '',
      }
    );
  }
  protected chip(change: ChangeOf<ExportImportTypes>): ReportChangeChip {
    return this.profile.imports?.change.chip(change) ?? EMPTY_REPORT_CHIP;
  }
  protected cellText(value: ReportValue): string {
    return this.profile.imports?.change.cellText(value) ?? '';
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }
}

/** The dialog of the Devices grid: the shared dialog with the store of that grid. */
@Component({
  selector: 'app-device-export-import-dialog',
  imports: [ExportImportDialog],
  template: `<app-export-import-dialog
    [source]="source()"
    (closed)="closed.emit()"
  />`,
  providers: [
    { provide: ExportImportStore, useExisting: DeviceExportImportStore },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeviceExportImportDialog {
  /** The grid that the selection belongs to, and its tab (design section 1). */
  readonly gridId = input<DeviceExportRequest['gridId']>('devices');
  readonly tabId = input.required<string>();
  /** The grid sort of the export request (design section 1). */
  readonly sort = input<DeviceExportRequest['sort']>({
    field: 'serialNumber',
    direction: 'asc',
  });
  /** The dialog closed. The page returns focus to the Bulk Actions control (UI-09). */
  readonly closed = output<void>();

  protected readonly source = computed<DeviceExportImportTypes['source']>(
    () => ({ gridId: this.gridId(), tabId: this.tabId(), sort: this.sort() }),
  );
}

/** The phase order of a CSV export (design section 2). */
const CSV_EXPORT_PHASES = ['write-rows', 'prepare-download'] as const;

/** The phase order of a Sheet export: the Sheet write follows the row write (Drive slice
 * design section 6, state 02). */
const SHEET_EXPORT_PHASES = ['write-rows', 'create-sheet'] as const;

/**
 * The no-change line that the counts support (R10, state 21). Only a file whose every row is
 * unchanged matches its export checksum. Edited rows that already match the current values
 * take the approved generic sentence.
 */
function noChangeText(counts: DeviceImportCounts): string {
  return counts.rows > 0 && counts.unchanged === counts.rows
    ? NO_UPDATE_LINE
    : NO_UPDATE_VIEW_LINE;
}

/**
 * The state of one phase dot, from the job's stored phase and status.
 * A terminal job marks the phases before its stopping phase Done, the stopping phase
 * Failed or Stopped, and the phases after it untouched (R7).
 */
function phaseState(
  phases: readonly string[],
  phase: JobPhase | null,
  name: string,
  outcome: { failed: boolean; cancelled: boolean; completed: boolean },
): ExportPhaseView['state'] {
  const index = phases.indexOf(name);
  const reached = phase ? phases.indexOf(phase.name) : -1;
  if (outcome.failed || outcome.cancelled) {
    // A job without a phase never reached a phase: it stopped before writing a row.
    const stopping = reached >= 0 ? reached : 0;
    if (index < stopping) return 'done';
    if (index === stopping) return outcome.failed ? 'failed' : 'stopped';
    return 'later';
  }
  if (outcome.completed) return 'done';
  if (reached < 0) return index === 0 ? 'current' : 'later';
  if (index < reached) return 'done';
  if (index === reached) return 'current';
  return 'later';
}
