import type {
  DeviceExportFormat,
  JobDisplayId,
  JobFailure,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import { formatTimestamp } from '../jobs/job-fields';
import type { UpdateDeviceNote } from './device-update-messages';
import type { EntityNoun } from './export-import-profile';

/**
 * The copy of the Export, Reports, and Import dialog (`docs/superpowers/specs/
 * 2026-10-28-device-export-import-design.md`, section 9, states 01 to 08).
 *
 * The owner approved the mockup of 2026-10-28. Every string here is drafted for this card or
 * taken from that mockup and its notes; the hand-off lists each drafted one.
 */

/** The export row limit of design section 5 and notes question 19. */
export const EXPORT_ROW_LIMIT = 50_000;

/**
 * The noun of the Devices grid. A text function with the suffix `For` takes the noun of any
 * grid, and the function without the suffix gives it this noun.
 */
export const DEVICE_NOUN: EntityNoun = { one: 'device', many: 'devices' };

/** One entry of the Bulk Actions menu below its divider (state 01). */
export type DeviceExportEntry = 'export' | 'report' | 'import';

export const EXPORT_PERMISSION_MESSAGE =
  'You need the devices:read, devices:export, and devices:bulk-actions permissions to export devices. Ask your administrator for access.';

export const REPORT_PERMISSION_MESSAGE =
  'You need the devices:read, devices:export, and devices:bulk-actions permissions to create a report. Ask your administrator for access.';

export const IMPORT_PERMISSION_MESSAGE =
  'You need the devices:read, devices:write, and devices:bulk-actions permissions to import devices. Ask your administrator for access.';

/** The dialog titles and the step context of the two export purposes (notes question 22). */
export const EXPORT_TITLE = 'Export devices';
export const REPORT_TITLE = 'Create a report';
export const IMPORT_TITLE = 'Import devices';

export const EXPORT_ENTRY_LABEL = 'Export';
export const REPORT_ENTRY_LABEL = 'Reports';
export const IMPORT_ENTRY_LABEL = 'Import';

/** The Format group of states 02, 03, and 07. */
export const FORMAT_LABEL = 'Format';
export const CSV_FORMAT_LABEL = 'CSV file';
export const SHEET_FORMAT_LABEL = 'Google Sheet';
export const SHEET_FORMAT_NOTE =
  'Google Drive is not available for your account.';
/** The line of an available Sheet card (state 01, `notes:528`). The owner approved it with the
 * Drive slice mockup of 2026-10-30. */
export const SHEET_SAVED_LINE = 'Saved in your Google Drive';
/** The note of a Sheet card that the delegation refuses (state 04, `notes:540`). */
export const SHEET_DELEGATION_NOTE =
  'Google denied Drive access. Add https://www.googleapis.com/auth/drive.file to the delegation client in the Google Admin Console.';
/** The export alert after a refused account (Drive slice card DF1). The failure line of a
 * `drive-unavailable` job repeats it. */
export const SHEET_ACCOUNT_ALERT =
  'Google refused Drive access for your account. Export a CSV file instead.';
/** The alert of a Sheet export whose Google access cannot be reached (Drive slice card DF1). */
export const SHEET_UNREACHABLE_ALERT =
  'Google Drive is not reachable. Try again, or export a CSV file.';
/** The primary action of a ready Sheet (state 03, `notes:536`). It opens a new tab. */
export const SHEET_OPEN_LABEL = 'Open in Google Sheets';
/** The report columns heading of state 07. */
export const REPORT_COLUMNS_LABEL = 'Visible grid columns';

/** The over-limit note of state 03. */
export function exportLimitTextFor(noun: EntityNoun, count: number): string {
  return `An edit export holds at most ${EXPORT_ROW_LIMIT.toLocaleString('en-US')} ${noun.many}. This selection holds ${count.toLocaleString('en-US')}. Filter the grid to ${EXPORT_ROW_LIMIT.toLocaleString('en-US')} ${noun.many} or fewer, then select them again.`;
}
export function exportLimitText(count: number): string {
  return exportLimitTextFor(DEVICE_NOUN, count);
}

/** The primary action names its count, as states 02 and 03 do. */
export function exportActionLabelFor(noun: EntityNoun, count: number): string {
  return `Export ${countLabel(count, noun.one, noun.many)}`;
}
export function exportActionLabel(count: number): string {
  return exportActionLabelFor(DEVICE_NOUN, count);
}

/**
 * The omitted line of the export dialog (S1-Q4 A, choice 26). The export receipt answers how
 * many selected devices its scope left out, so the line needs no read. Zero shows no line.
 */
export function exportOmittedTextFor(noun: EntityNoun, count: number): string {
  if (count === 0) return '';
  const omitted = count.toLocaleString('en-US');
  return count === 1
    ? `${omitted} selected ${noun.one} is outside your access and is left out of the export.`
    : `${omitted} selected ${noun.many} are outside your access and are left out of the export.`;
}
export function exportOmittedText(count: number): string {
  return exportOmittedTextFor(DEVICE_NOUN, count);
}

export const CREATE_REPORT_LABEL = 'Create report';
export const DOWNLOAD_CSV_LABEL = 'Download CSV';
export const START_VALIDATION_LABEL = 'Start validation';

export const EXPORT_DOWNLOAD_DAYS = 30;
export function exportScheduleRunNoteFor(
  noun: EntityNoun,
  count: number,
): string {
  return `Each run exports these ${countLabel(
    count,
    noun.one,
    noun.many,
  )} again. The download expires ${EXPORT_DOWNLOAD_DAYS} days after the export.`;
}
export function exportScheduleRunNote(count: number): string {
  return exportScheduleRunNoteFor(DEVICE_NOUN, count);
}
/** The phases of an export (design section 2, state 04). A Sheet export writes its Sheet last,
 * after the rows are staged (Drive slice design section 6). */
export const EXPORT_PHASE_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    'write-rows': 'Write rows',
    'create-sheet': 'Create Google Sheet',
    'prepare-download': 'Prepare download',
  });

/** The quiet closing line of state 04. */
export const EXPORT_CLOSING_LINE =
  'Closing this dialog keeps the export running.';

/** The quiet state line of a stopped export. */
export const EXPORT_CANCELLED_LINE =
  'The export stopped before it finished. No file was written.';

/** The help pane. */
export const HELP_LABEL = 'Export and import help';
export const HELP_TITLE = 'Export and import help';

/** The refusal of the export route (design sections 1 and 5). */
export function exportRefusalTextFor(
  noun: EntityNoun,
  status: number,
  reason: unknown,
): string {
  switch (status) {
    case 409:
      return `The selection expired. Select the ${noun.many} again, then export.`;
    case 413:
      return `The selection holds too many ${noun.many} for one export.`;
    case 422:
      return `An edit export holds at most ${EXPORT_ROW_LIMIT.toLocaleString('en-US')} ${noun.many}. Filter the grid to fewer ${noun.many}, then select them again.`;
    case 403:
      return `You do not have permission to export these ${noun.many}.`;
    case 401:
      return 'Your session ended. Sign in again, then export.';
    default:
      return reason === 'nothing-selected'
        ? `The selection holds no ${noun.many}. Select the ${noun.many} again.`
        : EXPORT_START_FAILED_TEXT;
  }
}

/**
 * The failure of an export job (design section 5). `export-too-large` is the drafted code of
 * section 1: an edit file past the 1 GiB cap.
 */
export function exportFailureText(failure: JobFailure | null): string {
  return exportFailureTextFor(DEVICE_NOUN, failure);
}
export function exportFailureTextFor(
  noun: EntityNoun,
  failure: JobFailure | null,
): string {
  switch (failure) {
    case 'export-too-large':
      return `The file passed the 1 GiB limit. Filter the grid to fewer ${noun.many}, then export again.`;
    case 'storage-unavailable':
      return 'Campus Commander could not store the file. Export again.';
    case 'inventory-unavailable':
      return `Campus Commander could not read the ${noun.many}. Export again.`;
    case 'interrupted':
      return 'The export stopped before it finished. Export again.';
    case 'permission-changed':
      return 'Your permissions changed while the export ran. Reload the page, then export again.';
    case 'connection-changed':
      return 'The Google connection changed while the export ran. Export again.';
    // A Sheet export that Google refused or that Sheets stopped (Drive slice design section 6).
    case 'drive-unavailable':
      return SHEET_ACCOUNT_ALERT;
    case 'sheet-write-failed':
      return 'Google Sheets stopped the export. The Sheet in your Google Drive is incomplete. Export again.';
    default:
      return 'The export failed before it wrote a file. Export again.';
  }
}

/** The facts of a ready export file. A Sheet holds no byte size, so it names none (Drive slice
 * design section 1). */
export function exportFileFactList(file: {
  format: DeviceExportFormat;
  sizeBytes: number | null;
  rows: number;
  columns: number;
}): readonly string[] {
  return [
    file.format === 'sheet' ? SHEET_FORMAT_LABEL : CSV_FORMAT_LABEL,
    ...(file.sizeBytes === null ? [] : [fileSizeText(file.sizeBytes)]),
    `${file.rows.toLocaleString('en-US')} ${file.rows === 1 ? 'row' : 'rows'}`,
    `${file.columns.toLocaleString('en-US')} ${
      file.columns === 1 ? 'column' : 'columns'
    }`,
  ];
}

export function exportFileFacts(file: {
  format: DeviceExportFormat;
  sizeBytes: number | null;
  rows: number;
  columns: number;
}): string {
  return exportFileFactList(file).join(' · ');
}

/** A file size in the mockup style: "7.8 KB". */
export function fileSizeText(sizeBytes: number): string {
  if (sizeBytes < 1024) return countLabel(sizeBytes, 'byte', 'bytes');
  const kilobytes = sizeBytes / 1024;
  if (kilobytes < 1024)
    return `${kilobytes.toLocaleString('en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    })} KB`;
  return `${(kilobytes / 1024).toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })} MB`;
}

/** "Available until Nov 27, 10:31 AM" (state 05). */
export function exportAvailableText(
  expiresAt: string,
  now = new Date(),
): string {
  return `Available until ${formatTimestamp(expiresAt, now)}`;
}

/** The expired file of state 05: the route answers 410 after the expiry. */
export function exportExpiredText(expiresAt: string, now = new Date()): string {
  return `The file expired ${formatTimestamp(expiresAt, now)}. Export again for a new file.`;
}

/** The file route of an export (design sections 1 and 4). */
export function exportFileHref(displayId: JobDisplayId): string {
  return `/api/devices/exports/${encodeURIComponent(displayId)}/file`;
}

/** The label of a row in the help pane's column table (state 06). */
export interface ExportHelpColumn {
  column: string;
  use: string;
}

export const EXPORT_HELP_COLUMNS: readonly ExportHelpColumn[] = Object.freeze([
  { column: 'Device ID', use: 'Identifies the device. Keep it.' },
  { column: 'Serial number', use: 'Read-only' },
  { column: 'Model', use: 'Read-only' },
  { column: 'Status', use: 'Editable with a status code' },
  { column: 'Asset tag', use: 'Editable' },
  { column: 'Annotated location', use: 'Editable' },
  { column: 'Annotated user', use: 'Editable' },
  { column: 'Notes', use: 'Editable' },
  { column: 'Organization unit', use: 'Editable' },
  { column: 'Checksum', use: 'Marks the rows that you edit. Keep it.' },
]);

export const EXPORT_HELP_INTRO =
  'Export writes one row per selected device. Edit the file, then import it.';

export const EXPORT_HELP_COLUMNS_HEAD = 'Columns';
export const EXPORT_HELP_RULES_HEAD = 'Editing rules';
export const EXPORT_HELP_LIMITS_HEAD = 'Limits';

export const EXPORT_HELP_RULES: readonly string[] = Object.freeze([
  'A blank cell keeps the current value.',
  '[clear] empties Annotated location, Annotated user, or Notes.',
  'Asset tag and Organization unit cannot be cleared.',
  'A status code in the Status cell changes the status. The Import topic lists the codes.',
]);

export const EXPORT_HELP_LIMITS: readonly string[] = Object.freeze([
  'An edit export holds at most 50,000 devices.',
  `The download expires ${EXPORT_DOWNLOAD_DAYS} days after the export.`,
]);

export const REPORT_HELP_INTRO =
  'Reports writes the visible grid columns of the selected devices, in grid order.';

export const REPORT_HELP_LIMITS: readonly string[] = Object.freeze([
  'A report holds at most 50,000 devices.',
  `The download expires ${EXPORT_DOWNLOAD_DAYS} days after the export.`,
]);

/** The help topics that this dialog builds (states 06, 07, 11, and 13 to 15). */
export const EXPORT_HELP_TOPICS = [
  'export',
  'report',
  'import',
  'review',
  'drive',
] as const;
export type ExportHelpTopic = (typeof EXPORT_HELP_TOPICS)[number];
export const EXPORT_HELP_TOPIC_LABELS: Readonly<
  Record<ExportHelpTopic, string>
> = Object.freeze({
  export: 'Export',
  report: 'Reports',
  import: 'Import',
  review: 'Review',
  drive: 'Google Drive',
});

export const EXPORT_OFFLINE_TEXT =
  'Export is unavailable while you are offline.';
export const REPORT_OFFLINE_TEXT =
  'Reports are unavailable while you are offline.';
export const EXPORT_START_FAILED_TEXT =
  'Campus Commander could not start the export. Try again.';

/** The copy of one Bulk Actions entry, in the order of the built notes. */
interface EntryCopy {
  offline: string;
  permission: string;
  /** True when the entry needs a selection. Import needs none. */
  needsSelection: boolean;
}

const ENTRY_COPY: Readonly<Record<DeviceExportEntry, EntryCopy>> =
  Object.freeze({
    export: {
      offline: EXPORT_OFFLINE_TEXT,
      permission: EXPORT_PERMISSION_MESSAGE,
      needsSelection: true,
    },
    report: {
      offline: REPORT_OFFLINE_TEXT,
      permission: REPORT_PERMISSION_MESSAGE,
      needsSelection: true,
    },
    import: {
      offline: 'Import is unavailable while you are offline.',
      permission: IMPORT_PERMISSION_MESSAGE,
      needsSelection: false,
    },
  });

export interface ExportEntryAvailability {
  entry: DeviceExportEntry;
  offline: boolean;
  canRead: boolean;
  canBulk: boolean;
  /** `devices:export` for Export and Reports, and `devices:write` for Import. */
  canEntry: boolean;
  selectionCount: number;
}

/**
 * The reason that a Bulk Actions entry of the divider group is disabled, in the order of the
 * built notes: connectivity, permissions, then the selection. Null means the entry is enabled.
 * An empty selection disables an entry that needs one without a note (owner, 2026-11-30).
 */
export function exportEntryNote(
  availability: ExportEntryAvailability,
): UpdateDeviceNote | null {
  const copy = ENTRY_COPY[availability.entry];
  if (availability.offline)
    return { text: copy.offline, actions: [], error: false };
  if (!availability.canRead || !availability.canBulk || !availability.canEntry)
    return { text: copy.permission, actions: [], error: false };
  // An empty selection disables the entry without a note (owner, 2026-11-30).
  if (copy.needsSelection && availability.selectionCount === 0)
    return { text: '', actions: [], error: false };
  return null;
}
