import {
  deviceImportPlanCancelAnswerSchema,
  matchUserEditHeaders,
  userEditColumns,
  userImportChangeRowsPageSchema,
  userImportExecuteAnswerSchema,
  userImportReceiptSchema,
  userImportReportSchema,
  type JobSummary,
  type UserAttributeCategories,
  type UserImportChange,
  type UserImportChangeRowsPage,
  type UserImportReport,
  type UserImportReportRow,
} from '@campus/application-contracts';
import type { OutcomeTone } from '../jobs/job-detail-fields';
import { userImportResultRows } from '../jobs/job-result-fields';
import type {
  AnswerOutcome,
  AnswerReader,
  ImportLine,
  ImportPage,
  ImportProfile,
  ImportReport as PageReport,
  ImportResults,
  PlanLine,
  ReportContext,
} from '../devices/export-import-profile';
import type { ResultCellView } from '../devices/device-import-results';
import {
  USER_IMPORT_HEADER_ROW_LABEL,
  USER_IMPORT_IMPORT_TOPIC,
  USER_IMPORT_NO_ID,
  USER_IMPORT_NOT_FOUND,
  USER_IMPORT_REPORT_TABS,
  USER_IMPORT_RESULTS_TABS,
  USER_IMPORT_REVIEW_TOPIC,
  USER_IMPORT_TITLE,
  USER_IMPORT_PHASE_REFRESH,
  USER_IMPORT_UPLOAD_REFUSAL_TEXT,
  USER_IMPORT_STATE_UNAVAILABLE_TEXT,
  USER_IMPORT_STATE_UNREACHABLE_TEXT,
  USER_IMPORT_EXECUTE_JOB_LINE,
  USER_IMPORT_SUSPEND_SENTENCE,
  userImportAdminNotice,
  userImportAdministratorsLine,
  userImportBandPercent,
  userImportBandProgress,
  userImportChangeChip,
  userImportChangeLine,
  userImportChangeValues,
  userImportExecuteRefusal,
  userImportOldestLine,
  userImportPlanLines,
  userImportRefreshLine,
  userImportRejectBlank,
  userImportReportEmpty,
  userImportReportPager,
  userImportReportRefusal,
  userImportRevalidateRefusal,
  userImportResultsPager,
  userImportStoppedReads,
  userImportSuspendHeading,
  userImportUploadRefusal,
  userImportValidationFailure,
  userImportNotRunText,
  userImportRoleLabel,
  userImportOutcomeLabel,
  userImportOutcomeTone,
} from './user-import-messages';
import type { UserAttributeColumn } from './user-fields';
import type { UserExportTypes } from './user-export-profile';

/** One line of a user report, results page, or not-run page. */
export interface UserImportLine extends ImportLine {
  readonly row: number | null;
  readonly userId: string | null;
  readonly userName: string | null;
  readonly primaryEmail: string | null;
  readonly googleRoleLabel: string | null;
  readonly change: UserImportChange | null;
  /** The first line of a user (or row) on this page shows the row, name, and email. */
  readonly groupStart: boolean;
  /** The user holds a details page and the row is not `user-unknown`. */
  readonly hasLink: boolean;
  /** The row holds the code `user-unknown` (a hidden, unknown, or removed user). */
  readonly unknown: boolean;
  /** A warning line of the header row (state 15). */
  readonly headerRow: boolean;
  /** The results chips and note of an executed change (results view only). */
  readonly result: {
    readonly outcomeLabel: string;
    readonly outcomeTone: OutcomeTone;
    readonly note: string | null;
    readonly noteTone: OutcomeTone;
    readonly first: boolean;
  } | null;
}

function reportPageFrom(
  parsed: UserImportReport,
  view: UserImportReport['view'],
): ImportPage<UserExportTypes> {
  const lines: UserImportLine[] = [];
  for (const row of parsed.rows) lines.push(...reportRowLines(row, view));
  const entries = parsed.rows.reduce(
    (sum, row) => sum + entriesOfRow(row, view),
    0,
  );
  return {
    view,
    page: parsed.page,
    pageCount: parsed.pageCount,
    total: parsed.total,
    lines,
    entries,
  };
}

function entriesOfRow(
  row: UserImportReportRow,
  view: UserImportReport['view'],
): number {
  switch (view) {
    case 'proposed':
      return row.changes.length;
    case 'rejected':
      return row.reasons.length === 0 ? 0 : 1;
    case 'warnings':
      return row.warnings.length;
    case 'not-run':
      return row.notRun === null ? 0 : 1;
  }
}

function baseLine(
  row: UserImportReportRow,
  overrides: Partial<UserImportLine>,
): UserImportLine {
  return {
    row: row.row ?? 1,
    column: null,
    submittedValue: null,
    reason: null,
    change: null,
    userId: row.userId,
    userName: row.userName,
    primaryEmail: row.primaryEmail,
    googleRoleLabel: userImportRoleLabel(row.googleRole),
    groupStart: true,
    hasLink: row.userId !== null,
    unknown: false,
    headerRow: row.row === null,
    result: null,
    ...overrides,
  };
}

function reportRowLines(
  row: UserImportReportRow,
  view: UserImportReport['view'],
): UserImportLine[] {
  const unknown = row.reasons.some((reason) => reason.code === 'user-unknown');
  const hasLink = row.userId !== null && !unknown;
  switch (view) {
    case 'proposed':
      return row.changes.map((change, index) =>
        baseLine(row, {
          change,
          groupStart: index === 0,
          hasLink,
          unknown,
          googleRoleLabel:
            index === 0 ? userImportRoleLabel(row.googleRole) : null,
        }),
      );
    case 'rejected': {
      // R83: the reasons of one rejected row stand in one cell with one space between them.
      // The lines stay one per reason so the pager counts entries (rows) and not lines.
      const joined = row.reasons.map((reason) => reason.text).join(' ');
      return row.reasons.map((reason, index) =>
        baseLine(row, {
          column: reason.column,
          submittedValue: userImportRejectBlank(reason.submittedValue),
          reason: index === 0 ? joined : reason.text,
          groupStart: index === 0,
          hasLink,
          unknown,
          googleRoleLabel: null,
        }),
      );
    }
    case 'warnings':
      return row.warnings.map((warning, index) =>
        baseLine(row, {
          reason: warning,
          groupStart: index === 0,
          hasLink,
          unknown,
          googleRoleLabel:
            index === 0 ? userImportRoleLabel(row.googleRole) : null,
        }),
      );
    case 'not-run': {
      const notRun = row.notRun;
      if (notRun === null) return [];
      return [
        baseLine(row, {
          reason: userImportNotRunText(notRun.reason),
          hasLink,
          unknown,
          googleRoleLabel: null,
        }),
      ];
    }
  }
}

function outcomeMeta(
  outcome: UserImportChangeRowsPage['rows'][number]['outcome'],
): { label: string; tone: OutcomeTone } {
  return {
    label: userImportOutcomeLabel(outcome),
    tone: userImportOutcomeTone(outcome),
  };
}

/** Reads `GET /api/users/imports/IMP-001/report` with the requested ID and view. */
export function readUserImportReport(
  answer: unknown,
  context: ReportContext,
): AnswerOutcome<PageReport<UserExportTypes>> {
  if (context.results) return { success: false };
  const parsed = userImportReportSchema.safeParse(answer);
  if (!parsed.success) return { success: false };
  const report = parsed.data;
  if (report.displayId !== context.displayId) return { success: false };
  if (report.view !== context.view) return { success: false };
  const page = reportPageFrom(report, report.view);
  return {
    success: true,
    data: {
      ...page,
      counts: report.counts,
      refresh: report.refresh,
      changes: report.summary,
      plan: report.plan,
    },
  };
}

/** Reads one results page and tests the requested view (`all` or `failed`). */
export function readUserImportResults(
  answer: unknown,
  context: ReportContext,
): AnswerOutcome<ImportResults<UserExportTypes>> {
  if (!context.results) return { success: false };
  const parsed = userImportChangeRowsPageSchema.safeParse(answer);
  if (!parsed.success) return { success: false };
  const page = parsed.data;
  const wanted = context.view === 'failed' ? 'failed' : 'all';
  if (page.view !== wanted) return { success: false };
  const rows = userImportResultRows(page.rows, {
    page: page.page,
    pageCount: page.pageCount,
  });
  const lines: UserImportLine[] = rows.map((result) => {
    const parts = result.key.split('-');
    const changeIndex = Number(parts[parts.length - 1] ?? '0');
    const change = result.row.changes[changeIndex] ?? result.row.changes[0]!;
    const outcome = outcomeMeta(result.row.outcome);
    return {
      row: result.row.row,
      column: null,
      submittedValue: null,
      reason: null,
      change,
      userId: result.row.userId,
      userName: result.user,
      primaryEmail: result.row.primaryEmail,
      googleRoleLabel: null,
      groupStart: result.first,
      hasLink: result.row.userId !== null,
      unknown: false,
      headerRow: false,
      result: {
        outcomeLabel: outcome.label,
        outcomeTone: outcome.tone,
        note: result.first ? result.note : null,
        noteTone: result.noteTone,
        first: result.first,
      },
    };
  });
  return {
    success: true,
    data: {
      view: context.view === 'failed' ? 'failed' : 'proposed',
      page: page.page,
      pageCount: page.pageCount,
      total: page.total,
      lines,
      entries: lines.length,
      users: page.totals.users,
    },
  };
}

/** Reads the Not run view of the validation report once `notRun > 0`. */
export function readUserImportNotRun(
  answer: unknown,
  context: ReportContext,
): AnswerOutcome<ImportResults<UserExportTypes>> {
  if (!context.results || context.view !== 'not-run') return { success: false };
  const parsed = userImportReportSchema.safeParse(answer);
  if (!parsed.success) return { success: false };
  const report = parsed.data;
  if (report.displayId !== context.displayId) return { success: false };
  if (report.view !== 'not-run') return { success: false };
  return { success: true, data: reportPageFrom(report, 'not-run') };
}

/** The results cell of one line: the outcome chip and the note under the first line. */
function userResultCell(line: UserImportLine): ResultCellView {
  if (line.result === null) {
    if (line.reason !== null)
      return {
        chip: { label: 'Not run', tone: 'neutral' },
        failure: line.groupStart ? line.reason : '',
        notes: [],
      };
    return {
      chip: { label: '', tone: 'neutral' },
      failure: '',
      notes: [],
    };
  }
  return {
    chip: { label: line.result.outcomeLabel, tone: line.result.outcomeTone },
    failure: line.result.note ?? '',
    failureTone: line.result.noteTone === 'warning' ? 'warning' : undefined,
    notes: [],
  };
}

/** The plan job of an executed plan: the change job of the plan. */
function planJobDisplayId(jobs: readonly JobSummary[]): string {
  return (
    jobs.find((job) => job.action === 'apply-user-import')?.displayId ?? ''
  );
}

const userImportAnswers = {
  importReceipt: userImportReceiptSchema,
  report: {
    safeParse: (body: unknown): AnswerOutcome<PageReport<UserExportTypes>> => {
      const parsed = userImportReportSchema.safeParse(body);
      if (!parsed.success) return { success: false };
      const report = parsed.data;
      const page = reportPageFrom(report, report.view);
      return {
        success: true,
        data: {
          ...page,
          counts: report.counts,
          refresh: report.refresh,
          changes: report.summary,
          plan: report.plan,
        },
      };
    },
  } satisfies AnswerReader<PageReport<UserExportTypes>>,
  cancel: deviceImportPlanCancelAnswerSchema,
  execute: userImportExecuteAnswerSchema,
};

export function userImportProfile(
  attributes: () => readonly UserAttributeColumn[],
  categories: () => UserAttributeCategories | null,
): ImportProfile<UserExportTypes> {
  return {
    routes: { imports: '/api/users/imports' },
    actions: { validate: 'validate-user-import' },
    sourceLabel: true,
    answers: userImportAnswers,
    matchHeaders: (header, mode) =>
      matchUserEditHeaders(
        header,
        userEditColumns(categories()?.categories ?? []),
        mode,
      ) as
        | { readonly ok: true }
        | { readonly ok: false; readonly reason: string },
    texts: {
      importTitle: USER_IMPORT_TITLE,
      refreshPhase: USER_IMPORT_PHASE_REFRESH,
      refresh: userImportRefreshLine,
      oldest: userImportOldestLine,
      stoppedReads: userImportStoppedReads,
      uploadRefusal: userImportUploadRefusal,
      validationFailure: userImportValidationFailure,
      executeRefusal: userImportExecuteRefusal,
      uploadUnconfirmed: USER_IMPORT_UPLOAD_REFUSAL_TEXT,
      stateUnavailable: USER_IMPORT_STATE_UNAVAILABLE_TEXT,
      stateUnreachable: USER_IMPORT_STATE_UNREACHABLE_TEXT,
      reportRefusal: userImportReportRefusal,
      revalidateRefusal: userImportRevalidateRefusal,
    },
    readReport: readUserImportReport,
    readResults: readUserImportResults,
    requiresFreshDetail: true,
    sendFenceMs: 700,
    uncertainExecute: true,
    reportTabs: USER_IMPORT_REPORT_TABS,
    reportPager: userImportReportPager,
    reportEmpty: userImportReportEmpty,
    identity: {
      column: 'User',
      route: '/users',
      id: (line) => {
        const user = line as UserImportLine;
        return user.hasLink && user.userId !== null ? user.userId : null;
      },
      linkLabel: (line) => `Open user ${(line as UserImportLine).userId ?? ''}`,
      name: (line) => {
        const user = line as UserImportLine;
        if (user.headerRow) return USER_IMPORT_HEADER_ROW_LABEL;
        return user.userName || user.primaryEmail || '';
      },
      missing: (line) => {
        const user = line as UserImportLine;
        if (user.headerRow) return USER_IMPORT_HEADER_ROW_LABEL;
        // R: the code `user-unknown` reads Not found with or without an ID, so a hidden,
        // an unknown and a removed user stay equal in the cell text.
        if (user.unknown) return USER_IMPORT_NOT_FOUND;
        if (user.userId === null) return USER_IMPORT_NO_ID;
        if (!user.hasLink) return USER_IMPORT_NOT_FOUND;
        return user.userName || user.primaryEmail || '';
      },
      emailColumn: 'Primary email',
      email: (line) => {
        const user = line as UserImportLine;
        return user.headerRow ? '' : (user.primaryEmail ?? '');
      },
      emailViews: ['proposed', 'rejected', 'warnings'],
      role: (line) => {
        const user = line as UserImportLine;
        return user.googleRoleLabel ?? '';
      },
    },
    change: {
      chip: (change) => userImportChangeChip(change, attributes()),
      values: (change) => userImportChangeValues(change),
      cellText: (value) => value.text,
    },
    plan: {
      changes: (changes) => changes.changes,
      records: (counts) => counts.proposed,
      summary: userImportChangeLine,
      job: () => USER_IMPORT_EXECUTE_JOB_LINE,
      notice: (changes) =>
        changes.googleAdministrators > 0
          ? userImportAdminNotice(changes.googleAdministrators)
          : '',
      lines: (changes) => userImportPlanLines(changes) as readonly PlanLine[],
      oneWay: (changes) => {
        if (changes.suspensions === 0) return [];
        const paragraphs = [USER_IMPORT_SUSPEND_SENTENCE];
        const admins = userImportAdministratorsLine(
          changes.suspendedAdministrators,
        );
        if (admins !== '') paragraphs.push(admins);
        return [
          {
            key: 'suspend',
            action: userImportSuspendHeading(changes),
            scope: '',
            reason: '',
            paragraphs,
          },
        ];
      },
      flatList: true,
      blockOneWay: true,
    },
    typedWord: {
      needed: (changes) => changes.suspensions > 0,
      label: 'Type SUSPEND to confirm',
      error: 'Type SUSPEND in upper case.',
      matches: (typed) => typed.trim() === 'SUSPEND',
    },
    results: {
      path: ({ jobs, view, page }) => {
        const displayId = planJobDisplayId(jobs);
        if (displayId === '') return '';
        const query = view === 'failed' ? 'failed' : 'all';
        return `/api/jobs/${encodeURIComponent(displayId)}/user-import-rows?view=${query}&page=${page}`;
      },
      answer: userImportAnswers.report as unknown as AnswerReader<
        ImportResults<UserExportTypes>
      >,
      operation: () => null,
      cell: (line) => userResultCell(line as UserImportLine),
      tabs: USER_IMPORT_RESULTS_TABS,
      hasNotRun: true,
      notRun: {
        path: ({ displayId, page }) =>
          `/api/users/imports/${encodeURIComponent(displayId)}/report?view=not-run&page=${page}`,
        answer: readUserImportNotRun,
      },
      pager: userImportResultsPager,
      bandProgress: userImportBandProgress,
      bandPercent: userImportBandPercent,
      checkAgainOnCategoryChanged: true,
    },
  };
}

export { USER_IMPORT_IMPORT_TOPIC, USER_IMPORT_REVIEW_TOPIC };
