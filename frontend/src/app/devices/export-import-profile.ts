import type {
  DeviceExportFormat,
  DeviceImportCounts,
  DeviceImportMode,
  DeviceImportReportView,
  JobAction,
  JobDetail,
  JobExportPurpose,
  JobFailure,
  JobImportPlan,
  JobOperation,
  JobSchedule,
  JobScheduleBody,
  JobSummary,
} from '@campus/application-contracts';
import type { ExportHelpTopic } from './device-export-messages';
import type { OutcomeTone } from '../jobs/job-detail-fields';
import type {
  ImportFailureView,
  ReportChangeChip,
  ReportValue,
} from './device-import-messages';
import type { ResultCellView } from './device-import-results';

/**
 * The points where the export and the import of one grid differ from those of another grid
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, section 1).
 *
 * `ExportImportStore` and `ExportImportDialog` hold everything that the grids share. Each grid
 * gives them one profile. A grid that exports only gives no `imports` member, so a fake import
 * parser or an unreachable device route cannot satisfy an import type.
 */

/** The noun of one grid, such as `device` and `devices`. */
export interface EntityNoun {
  readonly one: string;
  readonly many: string;
}

/** The fields of a report line that the shared table reads. The profile reads the others. */
export interface ImportLine {
  /** The source row number. Null names the header row. */
  readonly row: number | null;
  readonly column: string | null;
  readonly submittedValue: string | null;
  readonly reason: string | null;
  readonly change: unknown;
  /** The result chip and note of a results line (a grid may narrow this shape). */
  readonly result?: ResultLineView | null;
  /** The first line of a record on this page; other lines leave its identity cells blank. */
  readonly groupStart?: boolean;
}

/** The results cell facts that a profile keeps on its line type. */
export interface ResultLineView {
  readonly outcomeLabel: string;
  readonly outcomeTone: OutcomeTone;
  readonly note: string | null;
  readonly noteTone: OutcomeTone;
  readonly first: boolean;
}

/** The user totals of a change rows page (the band counts users from them). */
export interface ChangeRowTotals {
  readonly all: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly unknown: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly pending: number;
}

/** The types that one grid gives to the shared store and the shared dialog. */
export interface ExportImportTypes {
  /** What the page hands to the dialog for an export: the selection key and the grid sort. */
  readonly source: {
    readonly gridId: string;
    readonly tabId: string;
    readonly sort: {
      readonly field: string;
      readonly direction: 'asc' | 'desc';
    };
  };
  /** The body of the export route. A grid without Google Sheets sends no format. */
  readonly request: {
    readonly purpose: JobExportPurpose;
    readonly format?: DeviceExportFormat;
  };
  /** One column of a report. */
  readonly column: unknown;
  /** The counts of a plan, by kind of change. */
  readonly changes: unknown;
  /** The refresh facts of a validation. */
  readonly refresh: { readonly oldestObservedAt: string | null };
  /** One line of a report page or of a results page. */
  readonly line: ImportLine;
}

/** One proposed change of a line. */
export type ChangeOf<T extends ExportImportTypes> = NonNullable<
  T['line']['change']
>;

/** A reader of one API answer. A contract schema is such a reader. */
export interface AnswerReader<A> {
  safeParse(
    body: unknown,
  ): { readonly success: true; readonly data: A } | { readonly success: false };
}

/** The facts that the dialog keeps of an export receipt. */
export interface ExportReceipt {
  readonly displayId: string;
  readonly omittedCount: number;
  readonly schedule?: JobSchedule;
}

/** The facts that the dialog keeps of an upload receipt. */
export interface ImportReceipt {
  readonly displayId: string;
  readonly mode: DeviceImportMode;
  readonly name: string;
}

/** The answer of a plan route. */
export interface PlanAnswer {
  readonly plan: JobImportPlan;
}

/** A report view name: the four built views and the user report's `not-run` view. */
export type ImportView = DeviceImportReportView | 'not-run';

/** The views of the results table: All changes, Failed, and the optional Not run tab. */
export type ResultsTabKey = 'proposed' | 'failed' | 'not-run';

/** The answer facts that a profile reader tests before a value reaches the screen. */
export interface ReportContext {
  readonly displayId: string;
  readonly view: ImportView;
  readonly page: number;
  readonly results: boolean;
  readonly jobs: readonly JobSummary[];
}

/** The outcome of a contract parse and profile transform. */
export type AnswerOutcome<A> =
  | { readonly success: true; readonly data: A }
  | { readonly success: false };

/** One page of lines. */
export interface ImportPage<T extends ExportImportTypes> {
  readonly view: ImportView;
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
  readonly lines: readonly T['line'][];
  /** The entries of the page (not its lines) that the pager counts. */
  readonly entries?: number;
  /** The user totals of a change rows page (user import results band). */
  readonly users?: ChangeRowTotals;
}

/** One page of the report, with the facts of the validation that produced its lines. */
export interface ImportReport<T extends ExportImportTypes>
  extends ImportPage<T> {
  readonly counts: DeviceImportCounts;
  readonly refresh: T['refresh'];
  readonly changes: T['changes'];
  readonly plan: JobImportPlan | null;
}

/** One page of the results. A route apart from the report names no facts of the validation. */
export type ImportResults<T extends ExportImportTypes> =
  | ImportPage<T>
  | ImportReport<T>;

/** The choices of the configure step. */
export interface ExportChoice<TColumn> {
  readonly purpose: JobExportPurpose;
  readonly format: DeviceExportFormat;
  readonly columns: readonly TColumn[];
  readonly schedule: JobScheduleBody | null;
}

/** The facts that one refusal of an export start uses to pick its sentence. */
export interface ExportRefusalContext {
  readonly purpose: JobExportPurpose;
  readonly count: number;
}

/** One line of the job that Execute creates, in the confirm step. */
export interface PlanLine {
  readonly key: string;
  readonly action: string;
  readonly line: string;
  readonly scope: string;
}

/** The warning about a change that Campus Commander cannot take back. */
export interface OneWayWarning {
  readonly key: string;
  readonly action: string;
  readonly scope: string;
  readonly reason: string;
  readonly paragraphs: readonly string[];
}

/** A key and its text, or the two column titles of a table. */
export type HelpRow = readonly [string, string];

/** One part of a help topic, in reading order. */
export type HelpBlock =
  | { readonly kind: 'heading' | 'paragraph'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | { readonly kind: 'terms'; readonly rows: readonly HelpRow[] }
  | {
      readonly kind: 'table';
      readonly head: HelpRow;
      readonly rows: readonly HelpRow[];
      /** The first column holds a code that a person types into the file. */
      readonly code?: boolean;
    };

export interface HelpTopic {
  readonly id: ExportHelpTopic;
  readonly label: string;
  readonly blocks: readonly HelpBlock[];
}

/**
 * The import steps of one grid: upload and Drive sources, the report, the Execute confirmation
 * and the results. A grid that exports only gives no such member.
 */
export interface ImportProfile<
  T extends ExportImportTypes = ExportImportTypes,
> {
  readonly routes: {
    /**
     * `POST` takes an upload, and `/drive` takes a Google Drive file. `/{displayId}` leads to
     * `report`, `rejected`, `cancel`, `revalidate`, and `execute`.
     */
    readonly imports: string;
  };
  /** The job action that opens a validation step. */
  readonly actions: {
    readonly validate: JobAction;
  };
  readonly answers: {
    readonly importReceipt: AnswerReader<ImportReceipt>;
    readonly report: AnswerReader<ImportReport<T>>;
    readonly cancel: AnswerReader<PlanAnswer>;
    readonly execute: AnswerReader<PlanAnswer>;
  };
  /** The check of a file header in the browser, before the upload. */
  readonly matchHeaders: (
    header: readonly string[],
    mode: DeviceImportMode,
  ) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** Whether the setup labels the upload drop zone Source without the Drive cards. */
  readonly sourceLabel?: boolean;

  readonly texts: {
    readonly importTitle: string;
    /** The label of the refresh phase. */
    readonly refreshPhase: string;
    readonly refresh: (refresh: T['refresh']) => string;
    readonly oldest: (oldestObservedAt: string | null) => string;
    /** The reads that a stopped validation keeps. */
    readonly stoppedReads: (reads: number) => string;
    readonly uploadRefusal: (status: number, reason: string | null) => string;
    readonly validationFailure: (job: JobDetail | null) => ImportFailureView;
    readonly executeRefusal: (status: number, reason: string | null) => string;
    /** An upload answer that is lost or does not parse. */
    readonly uploadUnconfirmed?: string;
    /** A refused report read, or null for the built sentence. */
    readonly reportRefusal?: (
      status: number,
      reason: string | null,
    ) => string | null;
    /** A refused Validate again, or null for the built sentence. */
    readonly revalidateRefusal?: (
      status: number,
      reason: string | null,
    ) => string | null;
    /** The failed job read sentence of a grid (default: the export one). */
    readonly stateUnavailable?: string;
    /** The network fault sentence of a job read of a grid. */
    readonly stateUnreachable?: string;
  };

  /** A reader that also tests the requested display ID and view. */
  readonly readReport?: (
    answer: unknown,
    context: ReportContext,
  ) => AnswerOutcome<ImportReport<T>>;
  /** A reader of a results page that also tests the requested view. */
  readonly readResults?: (
    answer: unknown,
    context: ReportContext,
  ) => AnswerOutcome<ImportResults<T>>;
  /** A grid that shows nothing of an earlier read until its current read passes. */
  readonly requiresFreshDetail?: boolean;
  /** A grid where `rowsRead` of 0 means unknown, so both validation counters stay hidden. */
  readonly rowsReadZeroUnknown?: boolean;
  /** The window of one click that sends one import request, in milliseconds. */
  readonly sendFenceMs?: number;
  /** A grid whose lost, invalid, or 5xx Execute blocks another Execute until a read passes. */
  readonly uncertainExecute?: boolean;
  /** The tabs of the report step, in order. Defaults to the device tabs. */
  readonly reportTabs?: readonly {
    readonly view: ImportView;
    readonly label: string;
  }[];
  /** The pager text of the report step. Defaults to the device pager. */
  readonly reportPager?: (
    view: ImportView,
    page: number,
    shown: number,
    total: number,
  ) => string;
  /** The empty line of a report view. Defaults to the device line. */
  readonly reportEmpty?: (view: ImportView) => string;

  /** The record cell of a line: its title, its link, and its name. */
  readonly identity: {
    readonly column: string;
    /** The details page. The record ID follows it. */
    readonly route: string;
    /** Null when the line names no stored record. */
    readonly id: (line: T['line']) => string | null;
    readonly linkLabel: (line: T['line']) => string;
    readonly name: (line: T['line']) => string;
    /** The text of a line without a stored record. */
    readonly missing: (line: T['line']) => string;
    /** The email cell of the proposed changes table, when the grid shows one. */
    readonly emailColumn?: string;
    /** The email of a line, shown beside the name on a narrow screen. */
    readonly email?: (line: T['line']) => string;
    /** The grid email column views. Defaults to `proposed`. */
    readonly emailViews?: readonly ImportView[];
    /** The role chip under the name in Proposed changes and Warnings. */
    readonly role?: (line: T['line']) => string;
  };
  readonly change: {
    readonly chip: (change: ChangeOf<T>) => ReportChangeChip;
    readonly values: (change: ChangeOf<T>) => {
      readonly current: ReportValue;
      readonly next: ReportValue;
      readonly note: string;
    };
    readonly cellText: (value: ReportValue) => string;
  };
  readonly plan: {
    /** The number of changes that Execute runs. */
    readonly changes: (changes: T['changes']) => number;
    /** The number of records that Execute changes. */
    readonly records: (counts: DeviceImportCounts) => number;
    /** The line under the row counts of the report. */
    readonly summary: (changes: T['changes']) => string;
    /** The sentence about the job that Execute creates. */
    readonly job: (changes: T['changes']) => string;
    /** The warning line under the change line (state 13), or the empty string. */
    readonly notice?: (changes: T['changes']) => string;
    readonly lines: (changes: T['changes']) => readonly PlanLine[];
    readonly oneWay: (
      changes: T['changes'],
      lines: readonly T['line'][],
    ) => readonly OneWayWarning[];
    /** One bordered list of change kinds, without a numbered dot. */
    readonly flatList?: boolean;
    /** The warning block layout of the user confirm step. */
    readonly blockOneWay?: boolean;
  };
  /** The word that a person types before Execute runs a plan with a one-way change. */
  readonly typedWord: {
    readonly needed: (changes: T['changes']) => boolean;
    readonly label: string;
    readonly error: string;
    readonly matches: (typed: string) => boolean;
  };
  readonly results: {
    /** One page of the changes of an executed plan. `jobs` holds the job that runs them. */
    readonly path: (page: {
      readonly displayId: string;
      readonly jobs: readonly JobSummary[];
      readonly view: ImportView;
      readonly page: number;
    }) => string;
    /** The fallback reader of a grid whose `readResults` tests the view. */
    readonly answer?: AnswerReader<ImportResults<T>>;
    /** The job operation that holds the outcome facts of a line, or null when no read follows. */
    readonly operation: (
      line: T['line'],
    ) => { readonly job: string; readonly number: number } | null;
    readonly cell: (
      line: T['line'],
      jobs: readonly JobSummary[],
      operations: ReadonlyMap<string, JobOperation>,
    ) => ResultCellView;
    /** The tabs of the results table, in order. Defaults to All changes and Failed. */
    readonly tabs?: readonly {
      readonly view: ResultsTabKey;
      readonly label: string;
    }[];
    /** The grid has a Not run tab, read from the validation report when notRun > 0. */
    readonly hasNotRun?: boolean;
    /** The Not run view: its path and its answer reader. */
    readonly notRun?: {
      readonly path: (page: {
        readonly displayId: string;
        readonly jobs: readonly JobSummary[];
        readonly page: number;
      }) => string;
      readonly answer: (
        answer: unknown,
        context: ReportContext,
      ) => AnswerOutcome<ImportResults<T>>;
    };
    /** The pager text of the results table. Defaults to the device pager. */
    readonly pager?: (
      view: ResultsTabKey,
      page: number,
      shown: number,
      total: number,
    ) => string;
    /** The band row progress text, for a grid whose band counts another unit. */
    readonly bandProgress?: (
      job: JobSummary,
      users: ChangeRowTotals | null,
    ) => string;
    /** The band row percent, for a grid whose band counts another unit. */
    readonly bandPercent?: (
      job: JobSummary,
      users: ChangeRowTotals | null,
    ) => number | null;
    /** A grid that stops an Execute check after category-changed like scope-changed. */
    readonly checkAgainOnCategoryChanged?: boolean;
  };
}

export interface ExportImportProfile<
  T extends ExportImportTypes = ExportImportTypes,
> {
  /** Import from Google Drive: the source cards, the Drive zone, and their Google reads. */
  readonly drive: boolean;
  /** Export into a Google Sheet: the Sheet card and the read of its access. */
  readonly sheet: boolean;
  /** Export on a schedule: When to run. */
  readonly schedule: boolean;
  /** The CSV format reads as a plain file item, not a pair of format cards. */
  readonly plainFormat: boolean;
  /** The file download link expires after the configured days. */
  readonly fileExpires: boolean;

  readonly routes: {
    /** `POST` starts an export, and `/{displayId}/file` answers its file. */
    readonly exports: string;
  };
  /** The job action that opens the export steps. */
  readonly actions: {
    readonly export: JobAction;
  };
  readonly answers: {
    readonly exportReceipt: AnswerReader<ExportReceipt>;
  };
  readonly exportRequest: (
    source: T['source'],
    choice: ExportChoice<T['column']>,
  ) => T['request'];

  readonly texts: {
    readonly noun: EntityNoun;
    readonly exportTitle: string;
    readonly reportTitle: string;
    /** The selection is above the row limit. */
    readonly limit: (count: number, purpose?: JobExportPurpose) => string;
    /** The selected records that the job left out. Zero answers an empty text. */
    readonly leftOut: (count: number, purpose: JobExportPurpose) => string;
    readonly exportRefusal: (
      status: number,
      reason: unknown,
      context?: ExportRefusalContext,
    ) => string;
    readonly exportFailure: (failure: JobFailure | null) => string;
    /** An accepted receipt that does not parse. */
    readonly exportReceiptUnexpected: string;
    /** A start that never reached the server. */
    readonly exportUnreachable: string;
    /** The note about personal data, last above the actions. */
    readonly personalDataNote?: string;
  };
  readonly columnLabel: (column: T['column']) => string;

  /** The topics of the help pane, in the order of their buttons. */
  readonly help: readonly HelpTopic[];

  /** Import steps and their texts. Absent for an export-only grid. */
  readonly imports?: ImportProfile<T>;
}
