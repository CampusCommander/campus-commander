import {
  USER_EXPORT_USER_LIMIT,
  USER_REPORT_FIELD_LABELS,
  type JobExportPurpose,
  type JobFailure,
  type UserReportColumn,
  type UserReportFieldId,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import {
  EXPORT_ENTRY_LABEL,
  EXPORT_OFFLINE_TEXT,
  EXPORT_START_FAILED_TEXT,
  REPORT_ENTRY_LABEL,
  REPORT_OFFLINE_TEXT,
} from '../devices/device-export-messages';
import type { UpdateDeviceNote } from '../devices/device-update-messages';
import type { ExportHelpTopic } from '../devices/device-export-messages';
import type { HelpBlock, HelpTopic } from '../devices/export-import-profile';
import type { UserAttributeColumn } from './user-fields';
import {
  USER_IMPORT_IMPORT_TOPIC,
  USER_IMPORT_REVIEW_TOPIC,
} from './user-import-messages';

/** The menu label of the user Export entry (reuses the built label). */
export const USER_EXPORT_ENTRY_LABEL = EXPORT_ENTRY_LABEL;
/** The menu label of the user Reports entry (reuses the built label). */
export const USER_REPORT_ENTRY_LABEL = REPORT_ENTRY_LABEL;

/** The title of the user edit export setup and running dialog (approved 02). */
export const USER_EXPORT_TITLE = 'Export users';
/** The title of the user report setup and running dialog (approved 07). */
export const USER_REPORT_TITLE = 'Create a report';

/** The reason shown on both disabled entries without User Export (R6). */
export const USER_EXPORT_PERMISSION_TEXT = 'Requires User Export';

export const USER_EXPORT_PERSONAL_DATA_NOTE =
  'The file holds personal data: names, email addresses, and attribute values.';

export const USER_EXPORT_UNCONFIRMED_TEXT =
  'Campus Commander did not confirm the export. Check Jobs before you try again.';

export const USER_EXPORT_PERMISSION_DENIED_TEXT =
  'You do not have permission to export these users.';
export const USER_EXPORT_SESSION_ENDED_TEXT =
  'Your session ended. Sign in again, then export.';
export const USER_EXPORT_OFFLINE_EXPORT_TEXT = EXPORT_OFFLINE_TEXT;
export const USER_EXPORT_OFFLINE_REPORT_TEXT = REPORT_OFFLINE_TEXT;

export const USER_EXPORT_SELECTION_EXPIRED_TEXT =
  'Your selection expired. Select the users again.';
export const USER_EXPORT_NOTHING_SELECTED_TEXT =
  'The selection holds no users.';
export const USER_EXPORT_CATEGORY_CHANGED_TEXT =
  'The attribute columns changed. Reload the grid, then create the report again.';
export const USER_EXPORT_CONNECTION_CHANGED_TEXT =
  'The Google connection changed. Reload the grid, then select the users again.';
export const USER_EXPORT_CONNECTION_REQUIRED_TEXT =
  'Connect Google Workspace before you export users.';
export const USER_EXPORT_NOTHING_TO_EXPORT_TEXT =
  'None of the selected users are in your export access.';
export const USER_EXPORT_TOO_LARGE_TEXT =
  'The export is too large. Select fewer users, then export again.';

/** The over-limit note of the user edit export (state 03), with the real count. */
export function userExportLimitText(
  count: number,
  purpose: JobExportPurpose = 'edit',
): string {
  const limit = USER_EXPORT_USER_LIMIT.toLocaleString('en-US');
  const held = count.toLocaleString('en-US');
  const first =
    purpose === 'report'
      ? `A report holds at most ${limit} users.`
      : `An edit export holds at most ${limit} users.`;
  return `${first} This selection holds ${held}. Filter the grid to ${limit} users or fewer, then select them again.`;
}

/** The omitted-users line of a receipt, for either purpose. Zero gives no line. */
export function userExportOmittedText(
  count: number,
  purpose: JobExportPurpose = 'edit',
): string {
  if (count === 0) return '';
  const omitted = count.toLocaleString('en-US');
  const end = purpose === 'report' ? 'the report' : 'the export';
  return count === 1
    ? `${omitted} selected user is outside your access and is left out of ${end}.`
    : `${omitted} selected users are outside your access and are left out of ${end}.`;
}

/** The refusal of `POST /api/users/exports`, by status and reason (R44d). */
export function userExportRefusalText(
  status: number,
  reason: unknown,
  context?: { readonly purpose: JobExportPurpose; readonly count: number },
): string {
  const purpose = context?.purpose ?? 'edit';
  const count = context?.count ?? 0;
  switch (status) {
    case 401:
      return USER_EXPORT_SESSION_ENDED_TEXT;
    case 403:
      return USER_EXPORT_PERMISSION_DENIED_TEXT;
    case 409:
      if (reason === 'selection-expired')
        return USER_EXPORT_SELECTION_EXPIRED_TEXT;
      if (reason === 'category-changed')
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
      if (reason === 'connection-changed')
        return USER_EXPORT_CONNECTION_CHANGED_TEXT;
      if (reason === 'connection-required')
        return USER_EXPORT_CONNECTION_REQUIRED_TEXT;
      return EXPORT_START_FAILED_TEXT;
    case 422:
      if (reason === 'nothing-selected')
        return USER_EXPORT_NOTHING_SELECTED_TEXT;
      if (reason === 'selection-too-large')
        return userExportLimitText(count, purpose);
      if (reason === 'nothing-to-export')
        return USER_EXPORT_NOTHING_TO_EXPORT_TEXT;
      if (reason === 'export-too-large') return USER_EXPORT_TOO_LARGE_TEXT;
      return EXPORT_START_FAILED_TEXT;
    case 503:
      if (reason === 'storage-unavailable')
        return 'Campus Commander could not store the file. Export again.';
      if (reason === 'inventory-unavailable')
        return 'Campus Commander could not read the users. Export again.';
      if (reason === 'interrupted')
        return 'The export stopped before it finished. Export again.';
      return EXPORT_START_FAILED_TEXT;
    default:
      return EXPORT_START_FAILED_TEXT;
  }
}

/** The failure line of a user export job. Raw errors and values never appear here. */
export function userExportFailureText(failure: JobFailure | null): string {
  switch (failure) {
    case 'export-too-large':
      return USER_EXPORT_TOO_LARGE_TEXT;
    case 'storage-unavailable':
      return 'Campus Commander could not store the file. Export again.';
    case 'inventory-unavailable':
      return 'Campus Commander could not read the users. Export again.';
    case 'interrupted':
      return 'The export stopped before it finished. Export again.';
    case 'permission-changed':
      return 'Your permissions changed while the export ran. Reload the page, then export again.';
    case 'connection-changed':
      return 'The Google connection changed while the export ran. Export again.';
    default:
      return 'The export failed before it wrote a file. Export again.';
  }
}

/** The label of one report column chip: the grid label, including a duplicate's category. */
export function userReportColumnLabel(
  column: UserReportColumn,
  attributes: readonly UserAttributeColumn[],
): string {
  if (Object.hasOwn(USER_REPORT_FIELD_LABELS, column))
    return USER_REPORT_FIELD_LABELS[column as UserReportFieldId];
  return (
    attributes.find((attribute) => attribute.id === column)?.label ?? column
  );
}

export interface UserExportEntryAvailability {
  readonly entry: 'export' | 'report';
  readonly offline: boolean;
  readonly canRead: boolean;
  readonly canBulk: boolean;
  readonly canExport: boolean;
  readonly selectionCount: number;
}

/**
 * The reason that a user Bulk Actions export entry is disabled, in the built order:
 * connectivity, permissions, then the selection. An empty selection alone gives no note.
 */
export function userExportEntryNote(
  availability: UserExportEntryAvailability,
): UpdateDeviceNote | null {
  const offline =
    availability.entry === 'report'
      ? USER_EXPORT_OFFLINE_REPORT_TEXT
      : USER_EXPORT_OFFLINE_EXPORT_TEXT;
  if (availability.offline) return { text: offline, actions: [], error: false };
  if (!availability.canRead || !availability.canBulk || !availability.canExport)
    return { text: USER_EXPORT_PERMISSION_TEXT, actions: [], error: false };
  if (availability.selectionCount === 0)
    return { text: '', actions: [], error: false };
  return null;
}

const EXPORT_HELP_COLUMNS: readonly (readonly [string, string])[] =
  Object.freeze([
    ['User ID', 'Identifies the user. Keep it.'],
    ['Name', 'Read-only'],
    ['Primary email', 'Read-only'],
    ['Current status', 'Read-only'],
    ['New status', 'Blank. Editable with a status code'],
    ['Organization unit', 'Editable'],
    ['Custom attributes', 'Editable. One column for each attribute'],
    ['Checksum', 'Marks the rows that you edit. Keep it.'],
  ]);

const EXPORT_HELP_BLOCKS: readonly HelpBlock[] = Object.freeze([
  {
    kind: 'paragraph',
    text: 'Export writes one row per selected user. Edit the file, then import it.',
  },
  { kind: 'heading', text: 'Columns' },
  {
    kind: 'table',
    head: ['Column', 'Use'],
    rows: EXPORT_HELP_COLUMNS,
  },
  { kind: 'heading', text: 'Editing rules' },
  {
    kind: 'list',
    items: [
      'A blank cell keeps the current value.',
      '[clear] empties a custom attribute.',
      'New status and Organization unit cannot be cleared.',
      'A User ID starts with ID-. The prefix keeps every digit in a spreadsheet.',
      'The Import topic lists the status codes and the forms of the attribute cells.',
    ],
  },
  { kind: 'heading', text: 'Limits' },
  {
    kind: 'list',
    items: ['An edit export holds at most 50,000 users.'],
  },
]);

const REPORT_HELP_BLOCKS: readonly HelpBlock[] = Object.freeze([
  {
    kind: 'paragraph',
    text: 'Reports writes the visible grid columns of the selected users, in grid order.',
  },
  { kind: 'heading', text: 'Limits' },
  {
    kind: 'list',
    items: [
      'A report holds at most 50,000 users.',
      'A report cannot be imported.',
    ],
  },
]);

/** The two help topics of the user export dialog (approved 06 and report click path). */
export const USER_EXPORT_HELP_TOPICS: readonly HelpTopic[] = Object.freeze([
  {
    id: 'export' as ExportHelpTopic,
    label: USER_EXPORT_ENTRY_LABEL,
    blocks: EXPORT_HELP_BLOCKS,
  },
  {
    id: 'report' as ExportHelpTopic,
    label: USER_REPORT_ENTRY_LABEL,
    blocks: REPORT_HELP_BLOCKS,
  },
  USER_IMPORT_IMPORT_TOPIC,
  USER_IMPORT_REVIEW_TOPIC,
]);

/** The line about the selected users that the job leaves out, with a real count. */
export function userExportLeftOutText(
  count: number,
  purpose: JobExportPurpose,
): string {
  return userExportOmittedText(count, purpose);
}

/** The action label of the setup primary button: "Export 50 users" or "Create report". */
export function userExportActionLabel(count: number): string {
  return `Export ${countLabel(count, 'user', 'users')}`;
}
