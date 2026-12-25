import * as z from 'zod';
import { csvTextBytes } from './csv';
import {
  DEPROVISION_REASON_LABELS,
  DEPROVISION_REASONS,
  DEVICE_UPDATE_FIELD_LABELS,
  deviceUpdateChangeSchema,
  type DeprovisionReason,
  type DeviceUpdateChange,
  type DeviceUpdateField,
} from './devices';
import {
  EDIT_CLEAR_TOKEN,
  EDIT_DROPPED_CHARACTER,
  EDIT_HYPHEN_LOOK_ALIKES,
  EDIT_IMPORT_MODE_DEFAULT,
  EDIT_MAX_CELL_BYTES,
  EDIT_READ_ONLY_TOKEN,
  editCanonicalText,
  editChecksumIsWellFormed,
  editLaterLines,
  editLineStart,
  editRowChecksum,
  editSplitRuns,
  editStartsFormula,
  FORMULA_START,
  isEditClearToken,
  isEditReadOnlyToken,
  matchEditHeaders,
  type EditHeaderMapping,
  type EditHeaderMatch,
  type EditHeaderMatchResult,
  type EditImportMode,
} from './edit-template-rules';

/**
 * The edit template of the batch update workflow
 * (`docs/research/batch-update-export-import-technical-design.md`, sections 6.4 and 7.1 to 8.5).
 * "The record" is `docs/research/user-file-spreadsheet-round-trip.md`.
 *
 * This module holds no I/O. It defines the columns, the status codes, the field cell intents, the
 * formula escape, and the values of the row checksum. The rules that the user file shares stand in
 * `edit-template-rules.ts`, and this module exports them under their device names. The export, the
 * import, and the validation job read these rules from here. No other module copies them.
 */

export {
  EDIT_CLEAR_TOKEN as DEVICE_EDIT_CLEAR_TOKEN,
  EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH as DEVICE_EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH,
  EDIT_IMPORT_MODE_DEFAULT as DEVICE_IMPORT_MODE_DEFAULT,
  EDIT_IMPORT_MODE_LABELS as DEVICE_IMPORT_MODE_LABELS,
  EDIT_IMPORT_MODES as DEVICE_IMPORT_MODES,
  EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH as DEVICE_EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH,
  editCanonicalText as deviceEditCanonicalValue,
  editImportModeSchema as deviceImportModeSchema,
  type EditImportMode as DeviceImportMode,
  type EditUnknownHeader as DeviceEditUnknownHeader,
} from './edit-template-rules';

/** The template schema version (section 8.1). A checksum cell carries it before the dot. */
export const DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION = 1;

/** The key of each template column, in template order (section 7.1). */
export const DEVICE_EDIT_TEMPLATE_COLUMN_KEYS = [
  'deviceId',
  'serialNumber',
  'model',
  'status',
  'annotatedAssetId',
  'annotatedLocation',
  'annotatedUser',
  'notes',
  'orgUnitPath',
  'checksum',
] as const;
export const deviceEditColumnKeySchema = z.enum(
  DEVICE_EDIT_TEMPLATE_COLUMN_KEYS,
);
export type DeviceEditColumnKey = z.infer<typeof deviceEditColumnKeySchema>;

/** The role of one template column (section 7.1). */
export const deviceEditColumnRoleSchema = z.enum([
  'identity',
  'context',
  'editable',
  'checksum',
]);
export type DeviceEditColumnRole = z.infer<typeof deviceEditColumnRoleSchema>;

/** One template column. */
export interface DeviceEditColumn {
  key: DeviceEditColumnKey;
  /** The header text of the template. */
  header: string;
  role: DeviceEditColumnRole;
  /** Whether the row checksum covers the column (section 7.1). */
  checksummed: boolean;
  /** The writable field of an editable field column. The Status column carries none. */
  field?: DeviceUpdateField;
}

/**
 * The ten columns of section 7.1, in template order. The five field headers are the labels of
 * `DEVICE_UPDATE_FIELD_LABELS`. The limits stay in `DEVICE_UPDATE_FIELD_LIMITS`.
 */
export const DEVICE_EDIT_TEMPLATE_COLUMNS: readonly DeviceEditColumn[] =
  Object.freeze([
    {
      key: 'deviceId',
      header: 'Device ID',
      role: 'identity',
      checksummed: true,
    },
    {
      key: 'serialNumber',
      header: 'Serial number',
      role: 'context',
      checksummed: false,
    },
    {
      key: 'model',
      header: 'Model',
      role: 'context',
      checksummed: false,
    },
    { key: 'status', header: 'Status', role: 'editable', checksummed: true },
    {
      key: 'annotatedAssetId',
      header: DEVICE_UPDATE_FIELD_LABELS.annotatedAssetId,
      role: 'editable',
      checksummed: true,
      field: 'annotatedAssetId',
    },
    {
      key: 'annotatedLocation',
      header: DEVICE_UPDATE_FIELD_LABELS.annotatedLocation,
      role: 'editable',
      checksummed: true,
      field: 'annotatedLocation',
    },
    {
      key: 'annotatedUser',
      header: DEVICE_UPDATE_FIELD_LABELS.annotatedUser,
      role: 'editable',
      checksummed: true,
      field: 'annotatedUser',
    },
    {
      key: 'notes',
      header: DEVICE_UPDATE_FIELD_LABELS.notes,
      role: 'editable',
      checksummed: true,
      field: 'notes',
    },
    {
      key: 'orgUnitPath',
      header: DEVICE_UPDATE_FIELD_LABELS.orgUnitPath,
      role: 'editable',
      checksummed: true,
      field: 'orgUnitPath',
    },
    {
      key: 'checksum',
      header: 'Checksum',
      role: 'checksum',
      checksummed: false,
    },
  ]);

/** The header row of an edit export, in template order. */
export const DEVICE_EDIT_TEMPLATE_HEADERS: readonly string[] =
  DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => column.header);

const DEPROVISION_REASON_PREFIX = 'DEPROVISION_REASON_';

type WithoutDeprovisionReasonPrefix<Reason extends string> =
  Reason extends `${typeof DEPROVISION_REASON_PREFIX}${infer Code}`
    ? Code
    : never;

/** A reason code as the Status cell writes it: a Google reason without its prefix. */
export type DeviceDeprovisionReasonCode =
  WithoutDeprovisionReasonPrefix<DeprovisionReason>;

/** One reason code of the Status cell (section 7.5). */
export interface DeviceDeprovisionCode {
  /** The suffix of `DEPROVISION:<code>`. */
  code: DeviceDeprovisionReasonCode;
  /** Google's reason value. */
  reason: DeprovisionReason;
  /** The label of `DEPROVISION_REASON_LABELS`. */
  label: string;
}

/**
 * The four reason codes that a Status cell carries, in Google's order (section 7.5). Each code
 * derives from `DEPROVISION_REASONS`, so the list matches the status preview.
 */
export const DEVICE_DEPROVISION_CODES: readonly DeviceDeprovisionCode[] =
  Object.freeze(
    DEPROVISION_REASONS.map((reason) => ({
      code: reason.slice(
        DEPROVISION_REASON_PREFIX.length,
      ) as DeviceDeprovisionReasonCode,
      reason,
      label: DEPROVISION_REASON_LABELS[reason],
    })),
  );

/** The four reason codes, in Google's order (section 7.5). */
export const DEVICE_DEPROVISION_REASON_CODES: readonly DeviceDeprovisionReasonCode[] =
  Object.freeze(DEVICE_DEPROVISION_CODES.map((entry) => entry.code));

/** The Status cell codes of section 7.5. The import sheet lists them. */
export const DEVICE_STATUS_CELL_CODES = [
  'ACTIVE',
  'DISABLED',
  'DEPROVISION:<reason code>',
] as const;

/** The refusal of a Status cell that holds no code (section 7.5). It names the code list. */
export const DEVICE_STATUS_CELL_REFUSAL = `Status accepts ${DEVICE_STATUS_CELL_CODES.join(
  ', ',
)}. Reason codes: ${DEVICE_DEPROVISION_REASON_CODES.join(', ')}.`;

/** The status values of Google's `ChromeOsDevice.status`. */
export const GOOGLE_DEVICE_STATUSES = [
  'ACTIVE',
  'DELINQUENT',
  'PRE_PROVISIONED',
  'DEPROVISIONED',
  'DISABLED',
  'INACTIVE',
  'RETURN_ARRIVED',
  'RETURN_REQUESTED',
  'SHIPPED',
  'UNKNOWN',
] as const;
export const googleDeviceStatusSchema = z.enum(GOOGLE_DEVICE_STATUSES);
export type GoogleDeviceStatus = z.infer<typeof googleDeviceStatusSchema>;

/**
 * The effect of one Status cell (section 7.5). `none` carries no change: `status` is null for a
 * blank cell, and the export-only Google value otherwise.
 */
export type DeviceEditStatusCellIntent =
  | { intent: 'none'; status: GoogleDeviceStatus | null }
  | { intent: 'reenable' }
  | { intent: 'disable' }
  | { intent: 'deprovision'; reason: DeprovisionReason };

export type DeviceEditStatusCellResult =
  | { ok: true; intent: DeviceEditStatusCellIntent }
  | { ok: false; reason: string };

function isGoogleDeviceStatus(value: string): value is GoogleDeviceStatus {
  return GOOGLE_DEVICE_STATUSES.some((status) => status === value);
}

function deprovisionReasonForCode(code: string): DeprovisionReason | null {
  const entry = DEVICE_DEPROVISION_CODES.find((item) => item.code === code);
  return entry === undefined ? null : entry.reason;
}

/**
 * The intent of a Status cell whose text matches a code exactly, or null when no code matches.
 * A code matches in upper case only.
 */
function statusCellIntentForCode(
  value: string,
): DeviceEditStatusCellIntent | null {
  if (value === 'ACTIVE') return { intent: 'reenable' };
  if (value === 'DISABLED') return { intent: 'disable' };
  if (value.startsWith('DEPROVISION:')) {
    const reason = deprovisionReasonForCode(value.slice('DEPROVISION:'.length));
    return reason === null ? null : { intent: 'deprovision', reason };
  }
  if (isGoogleDeviceStatus(value)) return { intent: 'none', status: value };
  return null;
}

/**
 * The refusal of a Status cell (section 7.5). A cell that the upper case of the cell would match
 * leads with the upper-case code. A cell that holds DEPROVISION alone names the missing reason
 * code. Every other cell keeps the code list alone.
 */
function statusCellRefusal(value: string): string {
  const upper = value.toUpperCase();
  if (statusCellIntentForCode(upper) !== null)
    return `Status codes are upper case. Write ${upper}. ${DEVICE_STATUS_CELL_REFUSAL}`;
  if (upper === 'DEPROVISION' || upper === 'DEPROVISION:')
    return `DEPROVISION needs a reason code. ${DEVICE_STATUS_CELL_REFUSAL}`;
  return DEVICE_STATUS_CELL_REFUSAL;
}

/**
 * The effect of a Status cell (section 7.5). Outer spaces are ignored. A code matches exactly, in
 * upper case. `[read only]` asks for nothing, as a blank cell does. Device eligibility stays with
 * the validation job.
 */
export function deviceEditStatusCellIntent(
  cell: string,
): DeviceEditStatusCellResult {
  const value = cell.trim();
  if (value === '' || isEditReadOnlyToken(value))
    return { ok: true, intent: { intent: 'none', status: null } };
  const intent = statusCellIntentForCode(value);
  if (intent !== null) return { ok: true, intent };
  return { ok: false, reason: statusCellRefusal(value) };
}

/** The intent of one field cell (section 7.3). */
export type DeviceEditFieldCellIntent =
  | { intent: 'keep' }
  | { intent: 'clear' }
  | { intent: 'assign'; value: string };

/**
 * The intent of one field cell (section 7.3). An empty cell, or one that holds spaces only, keeps
 * the value, and so does `[read only]`. `[clear]` clears the field. Both tokens count in any letter
 * case, with outer spaces ignored. Any other cell assigns its value, with its spaces kept.
 */
export function deviceEditFieldCellIntent(
  cell: string,
): DeviceEditFieldCellIntent {
  if (cell.trim() === '' || isEditReadOnlyToken(cell))
    return { intent: 'keep' };
  if (isEditClearToken(cell)) return { intent: 'clear' };
  return { intent: 'assign', value: cell };
}

export type DeviceEditFieldCellResult =
  | { ok: true; change: DeviceUpdateChange | null }
  | { ok: false; reason: string };

/**
 * The refusal of a clear of Asset tag or Organization unit (section 7.3). The schema refuses both
 * clears, so the module names what the person writes instead. Every other field keeps the schema
 * message. The user template refuses a clear of its Organization unit with the same text.
 */
export const DEVICE_EDIT_CLEAR_REFUSALS: Readonly<
  Record<'annotatedAssetId' | 'orgUnitPath', string> &
    Partial<Record<DeviceUpdateField, string>>
> = Object.freeze({
  annotatedAssetId:
    'Asset tag cannot be cleared. Write a new tag, or leave the cell blank to keep the current tag.',
  orgUnitPath:
    'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
});

/**
 * The change of one field cell (sections 7.3 and 7.4), or the reason that the cell rejects. A
 * blank cell answers no change. The change runs through `deviceUpdateChangeSchema`, so the field
 * rules and the limits stay in `devices.ts`. An Organization unit assign is a move. A clear of
 * Asset tag or Organization unit rejects with the reason of `DEVICE_EDIT_CLEAR_REFUSALS`.
 */
export function deviceEditFieldChange(
  field: DeviceUpdateField,
  cell: string,
): DeviceEditFieldCellResult {
  const cellIntent = deviceEditFieldCellIntent(cell);
  if (cellIntent.intent === 'keep') return { ok: true, change: null };
  const change =
    cellIntent.intent === 'clear'
      ? { field, mode: 'clear' as const }
      : {
          field,
          mode:
            field === 'orgUnitPath' ? ('move' as const) : ('replace' as const),
          value: cellIntent.value,
        };
  const parsed = deviceUpdateChangeSchema.safeParse(change);
  if (parsed.success) return { ok: true, change: parsed.data };
  if (cellIntent.intent === 'clear') {
    const clearRefusal = DEVICE_EDIT_CLEAR_REFUSALS[field];
    if (clearRefusal !== undefined) return { ok: false, reason: clearRefusal };
  }
  const message =
    parsed.error.issues[0]?.message ?? 'The field rule refused this value.';
  const label = DEVICE_UPDATE_FIELD_LABELS[field];
  return {
    ok: false,
    reason:
      cellIntent.intent === 'clear'
        ? `${label} cannot be cleared. ${message}`
        : message,
  };
}

/**
 * The characters of a Device ID, and those that LibreOffice writes as such a character in an older
 * character set: another hyphen, a middle dot, and a Roman numeral (the record, "A look-alike
 * character"). `editLaterLines` turns the wide letters into ASCII.
 */
const ID_CHARACTERS = `\\w\\-${EDIT_HYPHEN_LOOK_ALIKES}\\u00b7\\u2160\\u2164\\u2169\\u216c-\\u2170\\u2174\\u2179\\u217c-\\u217f`;

/**
 * A later line of a cell that can name a device when it starts a row. A program can drop the
 * spaces, tabs, and quotes around the first cell of that row, and separators before it. When a
 * person picks the apostrophe as the quote sign, `'dev'ice-1` can become `device-1` too. The line
 * counts in two cases:
 *
 * - **The first cell is a Device ID.** The import takes each word as an ID, for example `Repaired`.
 *   The cell also ends at a semicolon or a tab, because the text import can split there too.
 * - **The first cell is a formula that can give a text**, for example `=A2`, `+A2`, or `@CHAR(50)`.
 *   A formula with a minus sign gives a number, a truth value, or an error, unless `&` joins a text
 *   to it. So a list line such as `- charger missing` stays editable. An apostrophe before the minus
 *   sign counts without `&`. As the quote sign, it joins the next cells of the row to the formula,
 *   and this rule reads one cell.
 *
 * The other cells of the line do not count, because the header match keeps Device ID in the first
 * column. The Checksum cell plays no part, because a planted line can carry one. The match takes
 * linear time, also in a long cell of an uploaded file.
 */
const NAMES_DEVICE = new RegExp(
  `^(?:[\\s",;]*'[\\s"']*[\\-${EDIT_HYPHEN_LOOK_ALIKES}]|[\\s"',;]*(?:[=+@]|[\\-${EDIT_HYPHEN_LOOK_ALIKES}].*&|[${ID_CHARACTERS}][${ID_CHARACTERS}"']*(?:\\s[\\s"']*)?(?:[,;\\t]|$)))`,
);

/**
 * A part of a line that starts with a minus sign and holds words, for example `- charger missing`.
 * Excel reads the words as names and shows `#NAME?`. A cell name has a letter before a digit, and a
 * function, another sheet, and a program need a sign that is not in this form. An apostrophe stands
 * behind a letter or a digit only, because another one opens the name of a sheet.
 */
const DASH_WORDS =
  /^[\s"']*-(?!.*\p{L}\d)(?:[\p{L}\p{M}\d\s.,/-]|(?<=[\p{L}\p{M}\d])')*$/u;

/** The later lines of a value. A look-alike line end can also stand inside a formula. */
function laterLines(value: string): string[] {
  return [value, value.replace(/[\u2028\u2029\uf10a\uf10d]/g, ' ')].flatMap(
    editLaterLines,
  );
}

/**
 * The value that a device report holds for a stored value: the value itself, or `[read only]` when a
 * split of the row runs a formula in it (the record, "A formula behind a split"). The text import of
 * Excel starts a new row at each line end of a cell, so each cell of a later line counts. A list
 * line with words stays, because it reads no cell and calls no function.
 */
export function deviceReportFileValue(value: string): string {
  return editSplitRuns(value) ||
    laterLines(value)
      .flatMap((line) => [...line.split(/[,;\t]/), editLineStart(line)])
      .some((part) => editStartsFormula(part) && !DASH_WORDS.test(part))
    ? EDIT_READ_ONLY_TOKEN
    : value;
}

/**
 * The value that a device file holds for a stored value: the value itself, or `[read only]`. The
 * import keeps the stored value of a `[read only]` cell. A value leaves as `[read only]` in four
 * cases:
 *
 * - A split of the row runs a formula in it. A report holds `[read only]` for such a value too.
 * - A split of the row can name another device. The text import of Excel starts a new row at each
 *   line end of a cell, and a person who can edit one device can plant such a line (the record, "A
 *   planted line").
 * - A program drops one of the characters (the record, "A dropped character").
 * - Excel drops the whole cell, because it is too long with its guard (the record, "A long cell").
 *
 * The cost: the file does not show such a value. A report shows a value that names a device, because
 * a report has no Device ID column and no import reads it.
 */
export function deviceEditFileValue(value: string): string {
  return EDIT_DROPPED_CHARACTER.test(value) ||
    laterLines(value).some((line) => NAMES_DEVICE.test(line)) ||
    csvTextBytes(deviceEditEscapeCell(value)) > EDIT_MAX_CELL_BYTES
    ? EDIT_READ_ONLY_TOKEN
    : deviceReportFileValue(value);
}

/** Whether a value starts a formula. A value behind spaces follows the same rule. */
function needsGuard(value: string): boolean {
  return FORMULA_START.test(value.replace(/^ +/, ''));
}

/**
 * The cell that the export writes (section 6.4). A value that starts a formula gets one leading
 * tab, so the spreadsheet stores text. The row checksum covers the value without that tab.
 */
export function deviceEditEscapeCell(value: string): string {
  return needsGuard(value) ? `\t${value}` : value;
}

/**
 * The value of a cell that the import reads (section 6.4). The import removes exactly the tab that
 * the export added, which stands before a value that needs it. A value that a person starts with a
 * tab and another character stays unchanged.
 *
 * Excel reads each tab of an `.ods` file as a space, so one leading space counts as the guard too
 * (the record, "A guard that becomes a space"). The cost: a space that a person types before a
 * formula sign drops out.
 */
export function deviceEditUnescapeCell(cell: string): string {
  const rest = cell.slice(1);
  return /^[\t ]/.test(cell) && needsGuard(rest) ? rest : cell;
}

/**
 * The canonical Status cell (section 8.2). Outer spaces are removed and the letter case stays.
 * The clear token has no meaning in this column, so its text stays.
 */
export function deviceEditCanonicalStatusCell(cell: string | null): string {
  return editCanonicalText(cell).trim();
}

/**
 * The canonical value of one field cell (section 8.2). A clear token hashes as the token text, so
 * a clear differs from a blank. A null cell is a blank. An Organization unit path compares
 * without case.
 */
export function deviceEditCanonicalFieldValue(
  field: DeviceUpdateField,
  cell: string | null,
): string {
  if (isEditClearToken(cell)) return EDIT_CLEAR_TOKEN;
  const value = editCanonicalText(cell);
  return field === 'orgUnitPath' ? value.toLowerCase() : value;
}

/**
 * The eight values of one row checksum (section 8.1), in template order: the schema version, the
 * device ID, the Status cell, and the five canonical field values.
 */
export type DeviceEditRowChecksumValues = readonly [
  schemaVersion: number,
  deviceId: string,
  status: string,
  annotatedAssetId: string,
  annotatedLocation: string,
  annotatedUser: string,
  notes: string,
  orgUnitPath: string,
];

/** The cells that a row checksum covers, without the formula escape. A null cell is blank. */
export interface DeviceEditRowCells {
  /** Google's `deviceId`. */
  deviceId: string;
  /** The Status cell. */
  status: string | null;
  annotatedAssetId: string | null;
  annotatedLocation: string | null;
  annotatedUser: string | null;
  notes: string | null;
  orgUnitPath: string | null;
}

/** The canonical values that the row checksum digests (sections 8.1 and 8.2). */
export function deviceEditRowChecksumValues(
  row: DeviceEditRowCells,
): DeviceEditRowChecksumValues {
  return [
    DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION,
    editCanonicalText(row.deviceId),
    deviceEditCanonicalStatusCell(row.status),
    deviceEditCanonicalFieldValue('annotatedAssetId', row.annotatedAssetId),
    deviceEditCanonicalFieldValue('annotatedLocation', row.annotatedLocation),
    deviceEditCanonicalFieldValue('annotatedUser', row.annotatedUser),
    deviceEditCanonicalFieldValue('notes', row.notes),
    deviceEditCanonicalFieldValue('orgUnitPath', row.orgUnitPath),
  ];
}

/**
 * The row checksum of section 8.1: the schema version, a dot, and the first 16 digest bytes of the
 * canonical values as 22 base64url characters. The digest needs no key. It detects edits.
 */
export async function deviceEditRowChecksum(
  row: DeviceEditRowCells,
): Promise<string> {
  return await editRowChecksum(deviceEditRowChecksumValues(row));
}

/**
 * Section 8.3: a malformed checksum cell makes its row a candidate row. The cell carries the
 * schema version, a dot, and 22 base64url characters.
 */
export function deviceEditChecksumIsWellFormed(cell: string): boolean {
  return editChecksumIsWellFormed(DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION, cell);
}

/** One template column and its index in the file header row. */
export type DeviceEditHeaderMapping = EditHeaderMapping<DeviceEditColumnKey>;

/** The header mapping of one file (section 7.2). */
export type DeviceEditHeaderMatch = EditHeaderMatch<DeviceEditColumnKey>;

export type DeviceEditHeaderMatchResult =
  EditHeaderMatchResult<DeviceEditColumnKey>;

/**
 * Match the headers of a file to the template columns (section 7.2). The rules stand at
 * `matchEditHeaders`.
 */
export function matchDeviceEditHeaders(
  headers: readonly string[],
  mode: EditImportMode = EDIT_IMPORT_MODE_DEFAULT,
): DeviceEditHeaderMatchResult {
  return matchEditHeaders(headers, DEVICE_EDIT_TEMPLATE_COLUMNS, mode);
}
