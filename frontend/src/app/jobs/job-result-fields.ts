import type {
  JobAccountRow,
  JobAction,
  JobAttributeRow,
  JobAttributeRowView,
  JobCategoryRow,
} from '@campus/application-contracts';
import { attributeWireText } from '../users/user-attribute-value-rules';
import {
  CHANGE_SET_RANGE_LABEL,
  changeChip,
  deletesAttributeValuesText,
  NO_FAILED_CHANGES,
  NO_USER_VALUES_CHANGE,
  propertiesText,
  rangeText,
  typeLabel,
} from '../users/user-category-messages';
import { STATUS_LABELS } from '../users/user-fields';
import {
  NOT_SENT_NOTE,
  OUTCOME_LABELS,
  outcomeTone,
  pathParts,
  type OutcomeTone,
} from './job-detail-fields';

/** The table that a job page shows in place of the device operation table. */
export type JobResultKind = 'device' | 'category' | 'value' | 'account';

/**
 * The display ID names the job family before the first read (job-identifiers.ts).
 * A CAT job answers the category table, a UAT job answers the value table, and a UAC job
 * answers the account table.
 */
export function jobResultKind(displayId: string): JobResultKind {
  if (displayId.startsWith('CAT-')) return 'category';
  if (displayId.startsWith('UAT-')) return 'value';
  if (displayId.startsWith('UAC-')) return 'account';
  return 'device';
}

/** Rows per page of the category table. The built page shows six operations a page. */
export const CATEGORY_PAGE_SIZE = 6;
/** The ten rows of the approved value results page (UM state 10). */
export const VALUE_PAGE_SIZE = 10;

/** The All view of the value results (UM state 10). */
export const ALL_ROWS_LABEL = 'All';
/** The Failed view of the value results (UM state 10). */
export const FAILED_ROWS_LABEL = 'Failed';
/** The aria label of the two value result views (CA and UM notes). */
export const RESULTS_VIEW_LABEL = 'Results view';

/** The empty result of a category job. No approved screen draws it. */
export const NO_CATEGORY_CHANGES = 'No changes recorded for this job.';
/** The empty All view of a value job. No approved screen draws it. */
export const NO_VALUE_RESULTS = 'No results recorded for this job.';

/**
 * The identity of one rendered value row. J4 returns one row per user AND
 * attribute, so the attribute joins the operation number. The built Set
 * attributes results table uses the same rule
 * (`resultRowKey` in users/user-attribute-bulk-dialog.ts).
 */
export function valueRowKey(row: JobAttributeRow): string {
  return `${row.operation}:${row.attribute}`;
}

/**
 * A result page that holds more than one attribute shows each row's attribute.
 * The rule copies `resultShowsAttribute` in
 * users/user-attribute-bulk-dialog.ts, the built Set attributes results table.
 */
export function valueRowsShowAttribute(
  rows: readonly JobAttributeRow[],
): boolean {
  return new Set(rows.map((row) => row.attribute)).size > 1;
}

/** One rendered row of the state 07 table. */
export interface CategoryResultRow {
  key: string;
  /** The stored row, for a caller that needs the outcome. */
  row: JobCategoryRow;
  label: string;
  tone: OutcomeTone;
  attribute: string;
  effect: string;
  outcome: string;
  outcomeTone: OutcomeTone;
}

/** The attribute cell of a change. A row without an info type names the label alone. */
function attributeText(
  displayName: string,
  fieldType: JobCategoryRow['fieldType'],
): string {
  return fieldType === null
    ? displayName
    : `${displayName} (${typeLabel(fieldType)})`;
}

/**
 * A range change edits the number range alone (composition choice 8). The category
 * dialog classifies the row by its property list, so the job page reads the same
 * list. A mixed edit keeps the change chip and reports every changed property.
 */
function isRangeChange(row: JobCategoryRow): boolean {
  const properties = row.properties ?? [];
  return (
    row.change === 'changed' &&
    properties.length === 1 &&
    properties[0] === 'numericIndexingSpec'
  );
}

/** One row of the category result table (CA state 07). */
export function categoryResultRow(
  row: JobCategoryRow,
  index: number,
): CategoryResultRow {
  const key = `${index}-${row.change}-${row.displayName}`;
  const chip = isRangeChange(row)
    ? { label: CHANGE_SET_RANGE_LABEL, tone: 'info' as const }
    : changeChip(row.change);
  return {
    key,
    row,
    label: chip.label,
    tone: chip.tone,
    attribute:
      row.change === 'rename'
        ? `${row.previousName ?? ''} → ${row.displayName}`
        : isRangeChange(row)
          ? rangeText(row.displayName, row.range)
          : attributeText(row.displayName, row.fieldType),
    effect: categoryEffect(row),
    outcome: OUTCOME_LABELS[row.outcome],
    outcomeTone: outcomeTone(row.outcome),
  };
}

function categoryEffect(row: JobCategoryRow): string {
  if (row.change === 'removed')
    return deletesAttributeValuesText(row.holders ?? 0);
  if (row.change === 'changed') {
    if (isRangeChange(row)) return NO_USER_VALUES_CHANGE;
    const properties = row.properties ?? [];
    return properties.length
      ? propertiesText(properties)
      : NO_USER_VALUES_CHANGE;
  }
  return NO_USER_VALUES_CHANGE;
}

/** One rendered row of the state 10 table. */
export interface ValueResultRow {
  key: string;
  /** The stored row, for the user link. */
  row: JobAttributeRow;
  user: string;
  /** The attribute display name, shown under the user name when the page holds several. */
  attribute: string;
  current: string;
  /** The current value is absent, so the cell reads its muted italic form. */
  currentUnset: boolean;
  next: string;
  /** The new value is absent, so the cell reads its muted italic form. */
  nextUnset: boolean;
  label: string;
  tone: OutcomeTone;
  failureText: string | null;
  skipped: boolean;
}

/** One row of the value result table (UM state 10). */
export function valueResultRow(row: JobAttributeRow): ValueResultRow {
  return {
    key: valueRowKey(row),
    row,
    user: row.userName ?? row.primaryEmail,
    attribute: row.displayName,
    current: attributeWireText(row.currentValue),
    currentUnset: row.currentValue === null,
    next: attributeWireText(row.newValue),
    nextUnset: row.newValue === null,
    label: OUTCOME_LABELS[row.outcome],
    tone: outcomeTone(row.outcome),
    failureText:
      row.outcome === 'failed' || row.outcome === 'skipped'
        ? row.failureText
        : null,
    skipped: row.outcome === 'skipped',
  };
}

/** The two value columns of an account table, or null for an action without a value. */
export function accountColumns(
  action: JobAction,
): { current: string; next: string } | null {
  switch (action) {
    case 'suspend-users':
    case 'reactivate-users':
      return { current: 'Current status', next: 'New status' };
    case 'move-users':
      return {
        current: 'Current organization unit',
        next: 'New organization unit',
      };
    default:
      return null;
  }
}

/** One rendered row of the account table (S4 state 05). */
export interface AccountResultRow {
  /** The stored row, for the user link and the email. */
  row: JobAccountRow;
  user: string;
  /** The parts of each value. A path wraps between its parts. */
  current: readonly string[];
  next: readonly string[];
  label: string;
  /** The tone of the chip and of the line under it. */
  tone: OutcomeTone;
  /** The server text of the outcome, or the note of a user that was never sent. */
  note: string | null;
}

/** A status in words, or a path that breaks after each slash. */
function accountValueParts(value: JobAccountRow['newValue']): string[] {
  if (value === null) return [];
  return typeof value === 'boolean'
    ? [STATUS_LABELS[value ? 'suspended' : 'active']]
    : pathParts(value);
}

/** One row of the account result table (S4 state 05). */
export function accountResultRow(row: JobAccountRow): AccountResultRow {
  return {
    row,
    user: row.userName ?? row.primaryEmail,
    current: accountValueParts(row.currentValue),
    next: accountValueParts(row.newValue),
    label: OUTCOME_LABELS[row.outcome],
    tone: outcomeTone(row.outcome),
    note: row.outcome === 'cancelled' ? NOT_SENT_NOTE : row.failureText,
  };
}

/** The empty line of one value or account view. */
export function valueEmptyText(view: JobAttributeRowView): string {
  return view === 'failed' ? NO_FAILED_CHANGES : NO_VALUE_RESULTS;
}

/** The wait of an account page for its first rows. */
export const LOADING_RESULTS = 'Loading results…';
/** The row read of an account page failed, so the page claims no count and no empty view. */
export const RESULT_ROWS_UNAVAILABLE = 'Result rows are unavailable.';

const count = (value: number) => value.toLocaleString('en-US');

/** One page of a result table: its position and its shown rows. */
export interface ResultPage {
  pageIndex: number;
  pageSize: number;
  shown: number;
  total: number;
}

const changeNoun = (total: number) => (total === 1 ? 'change' : 'changes');

/**
 * The footer of the category table, in the line of UM state 10: "1–10 of 18 changes".
 * A page beyond a single page keeps its position through the row range.
 */
export function categoryRowsFooter(page: ResultPage): string {
  const total = count(page.total);
  if (!page.shown)
    return page.total === 0
      ? `0 ${changeNoun(page.total)}`
      : `0 of ${total} ${changeNoun(page.total)}`;
  const start = page.pageIndex * page.pageSize + 1;
  const end = start + page.shown - 1;
  return `${count(start)}–${count(end)} of ${total} ${changeNoun(page.total)}`;
}

/** The footer of the value and account tables, in the line of UM state 10: "1–10 of 18 changes". */
export function valueRowsFooter(page: ResultPage): string {
  const total = count(page.total);
  if (!page.shown)
    return page.total === 0
      ? `0 ${changeNoun(page.total)}`
      : `0 of ${total} ${changeNoun(page.total)}`;
  const start = page.pageIndex * page.pageSize + 1;
  const end = start + page.shown - 1;
  return `${count(start)}–${count(end)} of ${total} ${changeNoun(page.total)}`;
}
