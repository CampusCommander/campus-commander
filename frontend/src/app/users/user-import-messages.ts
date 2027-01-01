import {
  USER_IMPORT_CONFIRM_PHRASE,
  USER_IMPORT_NOT_RUN_TEXTS,
  type JobOutcome,
  type JobSummary,
  type UserImportChange,
  type UserImportNotRunReason,
  type UserImportSummary,
} from '@campus/application-contracts';
import type { OutcomeTone } from '../jobs/job-detail-fields';
import type {
  ChangeRowTotals,
  EntityNoun,
  HelpBlock,
  HelpTopic,
  ImportView,
  ResultsTabKey,
} from '../devices/export-import-profile';
import { resultProgressText } from '../devices/device-import-results';
import type { ExportHelpTopic } from '../devices/device-export-messages';
import type {
  ImportFailureView,
  ReportChangeChip,
  ReportValue,
} from '../devices/device-import-messages';
import {
  executeFailureTextFor,
  importFailureViewFor,
  importStoppedReadsLineFor,
  importUploadFailureTextFor,
  reportOldestLineFor,
} from '../devices/device-import-messages';
import { userImportValueText } from '../jobs/job-result-fields';
import {
  ADMIN_ROLE_LABELS,
  STATUS_LABELS,
  attributeFor,
  type UserAttributeColumn,
} from './user-fields';

/** The noun of the Users grid. */
export const USER_NOUN: EntityNoun = Object.freeze({
  one: 'user',
  many: 'users',
});

export const USER_IMPORT_TITLE = 'Import users';
export const USER_IMPORT_PHASE_REFRESH = 'Refresh stale users';
export const USER_IMPORT_NEEDS_WRITE = 'Requires User Write';
export const USER_IMPORT_PERMISSION_DENIED_TEXT =
  'You do not have permission to import users.';
export const USER_IMPORT_SESSION_ENDED_TEXT =
  'Your session ended. Sign in again, then import.';
export const USER_IMPORT_OFFLINE_TEXT =
  'Import is unavailable while you are offline.';

export function userImportPermissionDeniedText(): string {
  return USER_IMPORT_PERMISSION_DENIED_TEXT;
}
export function userImportSessionEndedText(): string {
  return USER_IMPORT_SESSION_ENDED_TEXT;
}
export function userImportOfflineText(_kind?: string): string {
  return USER_IMPORT_OFFLINE_TEXT;
}

/** The proposed administrator line under the change line (state 13). */
export function userImportAdminNotice(count: number): string {
  return count === 1
    ? '1 proposed user is a Google administrator. Review this user before you continue.'
    : `${count.toLocaleString('en-US')} proposed users are Google administrators. Review these users before you continue.`;
}

export const USER_IMPORT_CONNECT_TEXT =
  'Connect Google Workspace before you import users.';
export const USER_IMPORT_UNCONFIRMED_UPLOAD_TEXT =
  'Campus Commander did not confirm the upload. Check Jobs before you import the file again.';
export const USER_IMPORT_CONNECTION_CHANGED_TEXT =
  'The Google connection changed. Import the file again.';
export const USER_IMPORT_REPORT_FORBIDDEN_TEXT =
  'You do not have permission to read this import.';
export const USER_IMPORT_REVALIDATE_RUNNING_TEXT =
  'The validation still runs. Wait until it ends.';
export const USER_IMPORT_SOURCE_EXPIRED_TEXT =
  'The uploaded file is no longer available. Import the file again.';
export const USER_IMPORT_CATEGORY_CHANGED_TEXT =
  'The attributes changed after this check. Check the file again.';
export const USER_IMPORT_TOO_LARGE_TEXT =
  'This plan is too large for one job. Split the file into smaller files, then import one of them.';
export const USER_IMPORT_UNCERTAIN_EXECUTE_TEXT =
  'Campus Commander did not confirm the execution. The plan may have run. Check this import before you execute again.';
export const USER_IMPORT_STATE_UNAVAILABLE_TEXT =
  'The import state is unavailable.';
export const USER_IMPORT_STATE_UNREACHABLE_TEXT =
  'Cannot reach Campus Commander. The import state may be out of date.';

export const USER_IMPORT_CONFIRM_JOB_LINE =
  'Execute creates one job. It sends all changes of one user together.';
export const USER_IMPORT_EXECUTE_JOB_LINE = USER_IMPORT_CONFIRM_JOB_LINE;
export const USER_IMPORT_UPLOAD_REFUSAL_TEXT =
  'Campus Commander did not confirm the upload. Check Jobs before you import the file again.';
export const USER_IMPORT_SUSPEND_SENTENCE =
  'Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data.';
export const USER_IMPORT_NO_REFRESH_LINE = 'No user needed a refresh.';

export const USER_IMPORT_EDIT_MODES_LINE =
  'Checks every row and resets the users to the file. Ignores the Checksum column.';
export const USER_IMPORT_HELP_EXISTING_ONLY =
  'Import changes existing users only. Each row needs the User ID of the export.';
export const USER_IMPORT_HELP_BLANK_RULE =
  'A blank cell keeps the current value.';
export const USER_IMPORT_HELP_CLEAR_RULE =
  '[clear] empties a custom attribute.';
export const USER_IMPORT_HELP_REJECT_RULE =
  'One invalid cell rejects the whole row.';
export const USER_IMPORT_HELP_MISSING_ATTRIBUTE_RULE =
  'A file without an attribute column keeps that attribute.';
export const USER_IMPORT_HELP_ROW_LIMIT = 'A file holds at most 50,000 rows.';
export const USER_IMPORT_HELP_REVIEW_PARAGRAPH =
  'Validation checks the file against the current users and writes a plan. Nothing reaches Google before Execute.';
export const USER_IMPORT_HELP_REVIEW_WORD =
  'A plan that suspends a user needs the typed word SUSPEND.';
export const USER_IMPORT_EXPORT_HELP_LINE =
  'Export writes one row per selected user. Edit the file, then import it.';
export const USER_IMPORT_EXPORT_HELP_IMPORT_RULE =
  'The Import topic lists the status codes and the forms of the attribute cells.';

export const USER_IMPORT_STATUS_RULES: readonly (readonly [string, string])[] =
  [
    ['ACTIVE', 'Reactivates a suspended user'],
    ['SUSPENDED', 'Suspends an active user'],
  ];
export const USER_IMPORT_STATUS_RULE_NOTE = 'Codes match in upper case.';
export const USER_IMPORT_ATTRIBUTE_RULES: readonly (readonly [
  string,
  string,
])[] = [
  ['Text', '1 to 500 characters. Keep leading zeros.'],
  ['Whole number', 'Digits only'],
  ['Yes or no', 'Yes or No'],
  ['Date', 'YYYY-MM-DD'],
  ['Multiple values', 'One value on each line of the cell'],
];

export const USER_IMPORT_REJECTED_NOT_FOUND = 'Not found';
export const USER_IMPORT_REJECTED_NO_ID = 'No User ID';
export const USER_IMPORT_REJECTED_BLANK = 'Blank';
export const USER_IMPORT_HEADER_ROW_LABEL = 'Header row';

export const USER_IMPORT_REPORT_TABS: readonly {
  readonly view: ImportView;
  readonly label: string;
}[] = Object.freeze([
  { view: 'proposed', label: 'Proposed changes' },
  { view: 'rejected', label: 'Rejected rows' },
  { view: 'warnings', label: 'Warnings' },
]);

export const USER_IMPORT_RESULTS_TABS: readonly {
  readonly view: ResultsTabKey;
  readonly label: string;
}[] = Object.freeze([
  { view: 'proposed', label: 'All changes' },
  { view: 'failed', label: 'Failed' },
  { view: 'not-run', label: 'Not run' },
]);

/** The role chip under the name in Proposed changes and Warnings. */
export function userImportRoleLabel(
  role: 'super' | 'delegated' | null,
): string | null {
  return role === null ? null : ADMIN_ROLE_LABELS[role];
}

/** The refresh line of the report. Zero stale users answers no line (state 13). */
export function userImportRefreshLine(refresh: {
  readonly staleUsersRead: number;
  readonly oldestObservedAt: string | null;
}): string {
  if (refresh.staleUsersRead === 0) return USER_IMPORT_NO_REFRESH_LINE;
  return `Validation refreshed ${refresh.staleUsersRead.toLocaleString('en-US')} stale ${
    refresh.staleUsersRead === 1 ? 'user' : 'users'
  } from Google before the comparison.`;
}

export function userImportOldestLine(oldestObservedAt: string | null): string {
  return reportOldestLineFor(USER_NOUN, oldestObservedAt);
}

export function userImportStoppedReads(reads: number): string {
  return importStoppedReadsLineFor(USER_NOUN, reads);
}

/** The refusal of an upload: the reason first, because 410 has two reasons. */
export function userImportUploadRefusal(
  status: number,
  reason: string | null,
): string {
  if (reason === 'connection-required') return USER_IMPORT_CONNECT_TEXT;
  if (reason === 'connection-changed')
    return USER_IMPORT_CONNECTION_CHANGED_TEXT;
  if (reason === 'source-expired') return USER_IMPORT_SOURCE_EXPIRED_TEXT;
  return importUploadFailureTextFor(USER_NOUN, status, reason);
}

export function userImportReportRefusal(
  status: number,
  reason: string | null,
): string | null {
  if (status === 403) return USER_IMPORT_REPORT_FORBIDDEN_TEXT;
  // The report is not ready while validation still runs (409 report-not-ready).
  if (status === 409 && reason === 'report-not-ready')
    return 'The report is unavailable. Try again.';
  return null;
}

/** Validate again: the reason before the status (409 validation-running, 410 expired). */
export function userImportRevalidateRefusal(
  status: number,
  reason: string | null,
): string | null {
  if (reason === 'validation-running')
    return USER_IMPORT_REVALIDATE_RUNNING_TEXT;
  if (reason === 'source-expired' || status === 410)
    return USER_IMPORT_SOURCE_EXPIRED_TEXT;
  return null;
}

/** The refusal of Execute: the reason before the status, as the merged routes answer it. */
export function userImportExecuteRefusal(
  status: number,
  reason: string | null,
): string {
  if (reason === 'nothing-to-run')
    return 'Nothing is left to run. The plan stays open.';
  if (reason === 'category-changed') return USER_IMPORT_CATEGORY_CHANGED_TEXT;
  if (status === 413) return USER_IMPORT_TOO_LARGE_TEXT;
  if (status >= 500) return USER_IMPORT_UNCERTAIN_EXECUTE_TEXT;
  if (reason === 'plan-expired' && status === 410)
    return executeFailureTextFor(USER_IMPORT_CONFIRM_PHRASE, status, reason);
  return executeFailureTextFor(USER_IMPORT_CONFIRM_PHRASE, status, reason);
}

export function userImportValidationFailure(
  job: Parameters<typeof importFailureViewFor>[1],
): ImportFailureView {
  return importFailureViewFor(USER_NOUN, job);
}

export function userImportFailureText(
  job: Parameters<typeof importFailureViewFor>[1],
): string {
  return importFailureViewFor(USER_NOUN, job).paragraphs.join(' ');
}

export function userImportChangeChip(
  change: UserImportChange,
  attributes: readonly UserAttributeColumn[],
): ReportChangeChip {
  switch (change.type) {
    case 'status':
      return change.newValue === 'suspended'
        ? { label: 'Suspend', tone: 'warning' }
        : { label: 'Reactivate', tone: 'success' };
    case 'org-unit':
      return { label: 'Move', tone: 'neutral' };
    case 'attribute': {
      const column = attributeFor(attributes, change.attribute);
      return {
        label: column ? column.label : change.label,
        tone: 'neutral',
      };
    }
  }
}

function valueOf(text: string, clear: boolean, path = false): ReportValue {
  return { text, full: text, clear, code: false, path };
}

export function userImportChangeValues(change: UserImportChange): {
  readonly current: ReportValue;
  readonly next: ReportValue;
  readonly note: string;
} {
  switch (change.type) {
    case 'status':
      return {
        current: valueOf(STATUS_LABELS[change.currentValue], false),
        next: valueOf(STATUS_LABELS[change.newValue], false),
        note: '',
      };
    case 'org-unit':
      return {
        current: valueOf(change.currentValue, false, true),
        next: valueOf(change.newValue, false, true),
        note: '',
      };
    case 'attribute': {
      const currentUnset = change.currentValue === null;
      const nextUnset = change.newValue === null;
      return {
        current: valueOf(
          currentUnset ? 'Not set' : valueText(change.currentValue),
          currentUnset,
        ),
        next: valueOf(
          nextUnset ? 'Clear value' : valueText(change.newValue),
          nextUnset,
        ),
        note: '',
      };
    }
  }
}

/** Uses the S5-F3b value text function; never shows `[object Object]`. */
function valueText(value: unknown): string {
  return userImportValueText(value);
}

export const USER_IMPORT_NO_ID = USER_IMPORT_REJECTED_NO_ID;
export const USER_IMPORT_NOT_FOUND = USER_IMPORT_REJECTED_NOT_FOUND;

/** An empty submitted value of a rejected row reads Blank. */
export function userImportRejectBlank(value: string | null): string {
  return value === null || value === '' ? USER_IMPORT_REJECTED_BLANK : value;
}

export const USER_IMPORT_HELP_ATTRIBUTE_RULES = USER_IMPORT_ATTRIBUTE_RULES;
export const USER_IMPORT_HELP_ATTRIBUTE_RULES_NOTE = 'Info type';
export const USER_IMPORT_HELP_MODES_LINE = USER_IMPORT_EDIT_MODES_LINE;

export const USER_IMPORT_HELP_MODES: readonly (readonly [string, string])[] =
  Object.freeze([
    [
      'Sync changes',
      'Checks the rows that changed since the export. Needs the Checksum column.',
    ],
    [
      'Sync all rows',
      'Checks every row and resets the users to the file. Ignores the Checksum column.',
    ],
  ]);

/** The Import help topic (approved 11). */
export const USER_IMPORT_IMPORT_TOPIC: HelpTopic = Object.freeze({
  id: 'import' as ExportHelpTopic,
  label: 'Import',
  blocks: [
    { kind: 'heading', text: 'Import modes' },
    {
      kind: 'terms',
      rows: USER_IMPORT_HELP_MODES,
    },
    { kind: 'heading', text: 'Rules' },
    {
      kind: 'list',
      items: [
        USER_IMPORT_HELP_EXISTING_ONLY,
        USER_IMPORT_HELP_BLANK_RULE,
        USER_IMPORT_HELP_CLEAR_RULE,
        USER_IMPORT_HELP_REJECT_RULE,
        USER_IMPORT_HELP_MISSING_ATTRIBUTE_RULE,
        USER_IMPORT_HELP_ROW_LIMIT,
      ],
    },
    { kind: 'heading', text: 'Status codes' },
    {
      kind: 'table',
      head: ['New status cell', 'Effect'],
      rows: USER_IMPORT_STATUS_RULES,
      code: true,
    },
    { kind: 'paragraph', text: USER_IMPORT_STATUS_RULE_NOTE },
    { kind: 'heading', text: 'Attribute cells' },
    {
      kind: 'table',
      head: ['Info type', 'Form'],
      rows: USER_IMPORT_ATTRIBUTE_RULES,
    },
  ] satisfies readonly HelpBlock[],
} as HelpTopic);

/** The Review help topic (click path of 13). */
export const USER_IMPORT_REVIEW_TOPIC: HelpTopic = Object.freeze({
  id: 'review' as ExportHelpTopic,
  label: 'Review',
  blocks: [
    { kind: 'paragraph', text: USER_IMPORT_HELP_REVIEW_PARAGRAPH },
    {
      kind: 'heading',
      text: 'Plan',
    },
    {
      kind: 'list',
      items: [
        'A validated plan expires 1 hour after validation. Validate the file again after that.',
        'Cancel import cancels the plan. Closing the dialog keeps the plan open until it expires.',
      ],
    },
    { kind: 'heading', text: 'Execute' },
    {
      kind: 'list',
      items: [
        'Execute runs the valid rows only. Rejected rows never run.',
        USER_IMPORT_CONFIRM_JOB_LINE,
        USER_IMPORT_HELP_REVIEW_WORD,
      ],
    },
    { kind: 'heading', text: 'Rejected rows and warnings' },
    {
      kind: 'list',
      items: [
        'Download rejected rows gives the rejected rows with their reasons. Correct them in the file, then import it again.',
        'A warning does not block Execute.',
      ],
    },
  ] satisfies readonly HelpBlock[],
} as HelpTopic);

export function userImportCount(noun: EntityNoun, count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? noun.one : noun.many}`;
}

/** The change line under the report counts: only terms above zero. */
export function userImportChangeLine(summary: UserImportSummary): string {
  if (summary.changes === 0) return '';
  const terms: string[] = [];
  if (summary.attributeChanges > 0)
    terms.push(
      `${summary.attributeChanges.toLocaleString('en-US')} attribute ${
        summary.attributeChanges === 1 ? 'change' : 'changes'
      } on ${userImportCount(USER_NOUN, summary.attributeUsers)}`,
    );
  if (summary.moves > 0)
    terms.push(`Move ${userImportCount(USER_NOUN, summary.moves)}`);
  if (summary.reactivations > 0)
    terms.push(
      `Reactivate ${userImportCount(USER_NOUN, summary.reactivations)}`,
    );
  if (summary.suspensions > 0)
    terms.push(`Suspend ${userImportCount(USER_NOUN, summary.suspensions)}`);
  return terms.join(' · ');
}

/** "Suspend 2 users: Aaron Whitfield, Aiden Murphy and 3 more" (R15). */
export function userImportSuspendHeading(summary: UserImportSummary): string {
  const total = summary.suspensions;
  if (total === 0) return '';
  const names = summary.suspendedNames.slice(0, 2);
  let listed = names.join(', ');
  const more = total - names.length;
  if (more > 0)
    listed +=
      names.length > 0
        ? ` and ${more.toLocaleString('en-US')} more`
        : `${more.toLocaleString('en-US')} more`;
  return `Suspend ${userImportCount(USER_NOUN, total)}: ${listed}`;
}

export function userImportAdministratorsLine(administrators: number): string {
  if (administrators <= 0) return '';
  return administrators === 1
    ? '1 of these users is a Google administrator.'
    : `${administrators.toLocaleString('en-US')} of these users are Google administrators.`;
}

export function userImportPlanLines(summary: UserImportSummary): readonly {
  readonly key: string;
  readonly action: string;
  readonly line: string;
  readonly scope: string;
}[] {
  const rows: { key: string; action: string; line: string; scope: string }[] =
    [];
  const pair = (changes: number, users: number) =>
    `${changes.toLocaleString('en-US')} ${changes === 1 ? 'change' : 'changes'} · ${userImportCount(USER_NOUN, users)}`;
  if (summary.attributeChanges > 0)
    rows.push({
      key: 'attributes',
      action: 'Set attributes',
      line: '',
      scope: pair(summary.attributeChanges, summary.attributeUsers),
    });
  if (summary.moves > 0)
    rows.push({
      key: 'move',
      action: 'Move to OU',
      line: '',
      scope: pair(summary.moves, summary.moves),
    });
  if (summary.reactivations > 0)
    rows.push({
      key: 'reactivate',
      action: 'Reactivate',
      line: '',
      scope: pair(summary.reactivations, summary.reactivations),
    });
  if (summary.suspensions > 0)
    rows.push({
      key: 'suspend',
      action: 'Suspend',
      line: '',
      scope: pair(summary.suspensions, summary.suspensions),
    });
  return rows;
}

/** The six report views' pager units. */
const USER_REPORT_UNITS: Readonly<
  Record<ImportView, readonly [string, string]>
> = Object.freeze({
  proposed: ['proposed change', 'proposed changes'],
  rejected: ['rejected row', 'rejected rows'],
  warnings: ['warning', 'warnings'],
  failed: ['failed change', 'failed changes'],
  'not-run': ['row', 'rows'],
});

export function userImportReportPager(
  view: ImportView,
  page: number,
  shown: number,
  total: number,
): string {
  const [one, many] = USER_REPORT_UNITS[view];
  const unit = total === 1 ? one : many;
  if (total === 0) return `0 ${many}`;
  const start = page * 10 + 1;
  const end = start + Math.max(0, shown - 1);
  return `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${unit}`;
}

/** The results pager: changes for All changes and Failed, rows for Not run. */
export function userImportResultsPager(
  view: ResultsTabKey,
  page: number,
  shown: number,
  total: number,
): string {
  const unit =
    view === 'not-run'
      ? total === 1
        ? 'row'
        : 'rows'
      : total === 1
        ? 'change'
        : 'changes';
  if (total === 0) return view === 'not-run' ? '0 rows' : '0 changes';
  const start = page * 10 + 1;
  const end = start + Math.max(0, shown - 1);
  return `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${unit}`;
}

/** The report empty line for a view. */
export function userImportReportEmpty(view: ImportView): string {
  switch (view) {
    case 'proposed':
      return 'No user needs an update.';
    case 'rejected':
      return 'No row was rejected.';
    case 'warnings':
      return 'No warnings.';
    case 'not-run':
      return 'No row was left out.';
    default:
      return 'No change failed.';
  }
}

/** The band line of the change job counts users from the newest page totals. */
export function userImportBandProgress(
  job: JobSummary,
  users: ChangeRowTotals | null,
): string {
  if (users === null) return resultProgressText(job);
  const all = users.all;
  const finished =
    job.status === 'completed' ||
    job.status === 'completed-with-errors' ||
    job.status === 'failed' ||
    job.status === 'cancelled' ||
    job.status === 'needs-review';
  if (finished) {
    const terms: string[] = [];
    const add = (count: number, label: string) => {
      if (count > 0) terms.push(`${count.toLocaleString('en-US')} ${label}`);
    };
    add(users.succeeded, 'succeeded');
    add(users.failed, 'failed');
    add(users.unknown, 'unknown');
    add(users.skipped, 'skipped');
    add(users.cancelled, 'cancelled');
    add(users.pending, 'pending');
    if (terms.length === 0) return `${userImportCount(USER_NOUN, all)}`;
    return `${userImportCount(USER_NOUN, all)}: ${terms.join(' · ')}`;
  }
  const settled = Math.max(0, all - users.pending);
  const terms: string[] = [
    `${settled.toLocaleString('en-US')} of ${all.toLocaleString('en-US')} users complete`,
  ];
  if (users.pending > 0)
    terms.push(`${users.pending.toLocaleString('en-US')} pending`);
  if (users.failed > 0)
    terms.push(`${users.failed.toLocaleString('en-US')} failed`);
  if (users.unknown > 0)
    terms.push(`${users.unknown.toLocaleString('en-US')} unknown`);
  return terms.join(' · ');
}

export function userImportBandPercent(
  job: JobSummary,
  users: ChangeRowTotals | null,
): number | null {
  if (users === null) return null;
  const finished =
    job.status === 'completed' ||
    job.status === 'completed-with-errors' ||
    job.status === 'failed' ||
    job.status === 'cancelled' ||
    job.status === 'needs-review';
  if (finished) return 100;
  if (users.all === 0) return 0;
  const settled = users.all - users.pending;
  return Math.round((Math.max(0, settled) / users.all) * 100);
}

/** The reason text of a not-run row (the contract texts). */
export function userImportNotRunText(reason: UserImportNotRunReason): string {
  return USER_IMPORT_NOT_RUN_TEXTS[reason];
}

export function userImportOutcomeLabel(outcome: JobOutcome): string {
  switch (outcome) {
    case 'pending':
      return 'Pending';
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'unknown':
      return 'Unknown';
    case 'skipped':
      return 'Skipped';
    case 'expired':
      return 'Expired';
    case 'cancelled':
      return 'Cancelled';
  }
}

export function userImportOutcomeTone(outcome: JobOutcome): OutcomeTone {
  switch (outcome) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'error';
    case 'unknown':
    case 'expired':
      return 'warning';
    default:
      return 'neutral';
  }
}
