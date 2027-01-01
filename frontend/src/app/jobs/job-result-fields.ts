import type {
  JobAccountRow,
  JobAction,
  JobAttributeRow,
  JobAttributeRowView,
  JobCategoryRow,
  UserImportChange,
  UserImportChangeRow,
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
export type JobResultKind =
  | 'device'
  | 'category'
  | 'value'
  | 'account'
  | 'user-import';

/**
 * The display ID names the job family before the first read (job-identifiers.ts).
 * A CAT job answers the category table, a UAT job answers the value table, and a UAC job
 * answers the account table. An IMP or a CHG display ID names a device job too, so the
 * user import tables wait for the action of the job answer.
 */
export function jobResultKind(displayId: string): JobResultKind {
  if (displayId.startsWith('CAT-')) return 'category';
  if (displayId.startsWith('UAT-')) return 'value';
  if (displayId.startsWith('UAC-')) return 'account';
  return 'device';
}

/** The two user import actions decide the change table, never the IMP or CHG prefix. */
export function isUserImportAction(
  action: JobAction | null | undefined,
): boolean {
  return action === 'validate-user-import' || action === 'apply-user-import';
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

/** Changes per page of the user import change table. One page holds at most ten changes. */
export const USER_IMPORT_PAGE_SIZE = 10;

/** The All view of the user import change table. */
export const ALL_CHANGES_LABEL = 'All';

/** The note of an Unknown change without a server text (R87 e). */
export const UNKNOWN_CHANGE_NOTE = 'Google did not confirm this change.';

/** The cell text of one value that the change page cannot read. */
export const UNREADABLE_VALUE = 'Unreadable value';

/** One entry of a list value, or the value itself, in its readable text. */
function readableValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return UNREADABLE_VALUE;
}

/**
 * The text of any stored attribute value (S5-F3b scope 7). Statuses read as words elsewhere,
 * booleans read Yes and No, and a list joins its entries with commas. An entry that is not
 * text, a number, or a boolean, including an object inside a list, reads Unreadable value.
 * A null value reads Not set; the caller decides the italic cell for another null label.
 */
export function userImportValueText(value: unknown): string {
  if (value === null) return 'Not set';
  if (Array.isArray(value)) return value.map(readableValue).join(', ');
  return readableValue(value);
}

/** One rendered change line of the user import result table (S5-F3b scope 6 and 7). */
export interface UserImportResultRow {
  key: string;
  /** The stored user row, for the link and the email. */
  row: UserImportChangeRow;
  /** The first change of the user on this page carries the user, the email, and the eye link. */
  first: boolean;
  user: string;
  label: string;
  /** The tone of the change chip; every change is neutral except status changes. */
  tone: OutcomeTone;
  /** The category part of an attribute key, shown only when two labels of one user match. */
  attributeKey: string | null;
  current: readonly string[];
  currentUnset: boolean;
  next: readonly string[];
  nextUnset: boolean;
  outcome: string;
  outcomeTone: OutcomeTone;
  /** The line under the outcome chip, shown once under the first line of the user. */
  note: string | null;
  noteTone: OutcomeTone;
}

/** The category part of an attribute key: `attr:school.locker` gives `school`. */
function attributeCategory(key: string): string {
  const body = key.startsWith('attr:') ? key.slice(5) : key;
  const dot = body.indexOf('.');
  return dot < 0 ? body : body.slice(0, dot);
}

/** The chip of one change. Two attributes of one user with one label carry their category. */
function userImportChip(
  change: UserImportChange,
  labels: ReadonlyMap<string, number>,
  keepCategory: boolean,
): { label: string; tone: OutcomeTone; hint: string | null } {
  switch (change.type) {
    case 'status':
      return change.newValue === 'suspended'
        ? { label: 'Suspend', tone: 'warning', hint: null }
        : { label: 'Reactivate', tone: 'success', hint: null };
    case 'org-unit':
      return { label: 'Move', tone: 'neutral', hint: null };
    case 'attribute':
      return {
        label: change.label,
        tone: 'neutral',
        hint:
          keepCategory || (labels.get(change.label) ?? 0) > 1
            ? attributeCategory(change.attribute)
            : null,
      };
  }
}

/** The current and new value cells of one change. */
function userImportValues(change: UserImportChange): {
  current: { parts: readonly string[]; unset: boolean };
  next: { parts: readonly string[]; unset: boolean };
} {
  switch (change.type) {
    case 'status':
      return {
        current: {
          parts: [STATUS_LABELS[change.currentValue]],
          unset: false,
        },
        next: { parts: [STATUS_LABELS[change.newValue]], unset: false },
      };
    case 'org-unit':
      return {
        current: { parts: pathParts(change.currentValue), unset: false },
        next: { parts: pathParts(change.newValue), unset: false },
      };
    case 'attribute': {
      const currentUnset = change.currentValue === null;
      const nextUnset = change.newValue === null;
      return {
        current: {
          parts: [
            currentUnset ? 'Not set' : userImportValueText(change.currentValue),
          ],
          unset: currentUnset,
        },
        next: {
          parts: [
            nextUnset ? 'Clear value' : userImportValueText(change.newValue),
          ],
          unset: nextUnset,
        },
      };
    }
  }
}

/** The text under the outcome chip of one user row. */
function userImportNote(row: UserImportChangeRow): string | null {
  if (row.outcome === 'cancelled') return NOT_SENT_NOTE;
  if (row.outcome === 'unknown') return row.failureText ?? UNKNOWN_CHANGE_NOTE;
  if (row.outcome === 'failed' || row.outcome === 'skipped')
    return row.failureText;
  return null;
}

/** The position of a page in its answer. A page edge may continue the same user. */
export interface UserImportPagePosition {
  page: number;
  pageCount: number;
}

/**
 * One page of user import change rows, flattened to one line per change of a user.
 * A user whose changes cross a page edge keeps the category of every attribute change on
 * both sides of the edge, because the matching label may sit on the other page.
 */
export function userImportResultRows(
  rows: readonly UserImportChangeRow[],
  position?: UserImportPagePosition,
): readonly UserImportResultRow[] {
  const result: UserImportResultRow[] = [];
  rows.forEach((row, rowIndex) => {
    const attributeLabels = new Map<string, number>();
    for (const change of row.changes)
      if (change.type === 'attribute')
        attributeLabels.set(
          change.label,
          (attributeLabels.get(change.label) ?? 0) + 1,
        );
    const atEdge =
      position !== undefined &&
      ((position.page > 0 && rowIndex === 0) ||
        (position.page + 1 < position.pageCount &&
          rowIndex === rows.length - 1));
    const outcomeLabel = OUTCOME_LABELS[row.outcome];
    const tone = outcomeTone(row.outcome);
    const note = userImportNote(row);
    row.changes.forEach((change, changeIndex) => {
      const chip = userImportChip(change, attributeLabels, atEdge);
      const values = userImportValues(change);
      result.push({
        key: `${rowIndex}-${row.row}-${changeIndex}`,
        row,
        first: changeIndex === 0,
        user: row.userName ?? row.primaryEmail,
        label: chip.label,
        tone: chip.tone,
        attributeKey: chip.hint,
        current: values.current.parts,
        currentUnset: values.current.unset,
        next: values.next.parts,
        nextUnset: values.next.unset,
        outcome: outcomeLabel,
        outcomeTone: tone,
        note: changeIndex === 0 ? note : null,
        noteTone: tone,
      });
    });
  });
  return result;
}
