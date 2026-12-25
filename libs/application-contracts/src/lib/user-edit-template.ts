import { CSV_MAX_CELL_LENGTH } from './csv';
import {
  DEVICE_EDIT_CLEAR_REFUSALS,
  deviceEditCanonicalFieldValue,
  deviceEditCanonicalStatusCell,
} from './device-edit-template';
import {
  EDIT_DROPPED_CHARACTER,
  EDIT_IMPORT_MODE_DEFAULT,
  EDIT_MAX_CELL_BYTES,
  EDIT_READ_ONLY_TOKEN,
  editCanonicalText,
  editChecksumIsWellFormed,
  editLaterLines,
  editRowChecksum,
  FORMULA_START,
  isEditClearToken,
  isEditReadOnlyToken,
  matchEditHeaders,
  type EditHeaderMatch,
  type EditImportMode,
  type EditUnknownHeader,
} from './edit-template-rules';
import {
  checkUserAttributeListLength,
  checkUserAttributeValues,
  sameUserAttributeValues,
  userAttributeEntries,
  UserAttributeValueError,
  type UserAttributeScalar,
} from './user-attribute-values';
import {
  userAttributeKey,
  userAttributeKeySchema,
  type UserAttributeCategory,
  type UserAttributeField,
  type UserAttributeValue,
  type UserCustomSchemas,
  type UserRecord,
} from './users';

/**
 * The edit template of the user export and import
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 2, 3, 5, and 6).
 * "The record" is `docs/research/user-file-spreadsheet-round-trip.md`. It measured what Excel and
 * LibreOffice do to each cell form, and it wins over the design.
 *
 * This module holds no I/O. It defines the columns, the header match, the guard, the text and the
 * meaning of each cell, and the row checksum. Each other function takes and gives a cell without
 * its guard. `userEditGuardCell` writes the guard last, and `userEditUnguardCell` removes it first.
 */

/** The template version. A checksum cell carries it before the dot. */
export const USER_EDIT_TEMPLATE_VERSION = 1;

export { EDIT_READ_ONLY_TOKEN as USER_EDIT_READ_ONLY_TOKEN } from './edit-template-rules';

/** How the guard reads a cell. A report cell is `number` for a number attribute, else `text`. */
export type UserEditCellKind = 'user-id' | 'text' | 'number' | 'checksum';

/** One attribute of the category cache. */
export interface UserEditAttribute {
  /** The key of `userAttributeKey` without `attr:`, as the header brackets hold it. */
  key: string;
  schemaName: string;
  field: UserAttributeField;
}

/** One column of the user file. */
export interface UserEditColumn {
  /** The key of a fixed column, or the key of the attribute. */
  key: string;
  /** The header text. It holds no tab and no other sign at which LibreOffice splits a line. */
  header: string;
  kind: UserEditCellKind;
  /** The attribute of an attribute column, or null for a fixed column. */
  attribute: UserEditAttribute | null;
}

const LEADING_COLUMNS = [
  { key: 'userId', header: 'User ID', kind: 'user-id', attribute: null },
  { key: 'name', header: 'Name', kind: 'text', attribute: null },
  {
    key: 'primaryEmail',
    header: 'Primary email',
    kind: 'text',
    attribute: null,
  },
  {
    key: 'currentStatus',
    header: 'Current status',
    kind: 'text',
    attribute: null,
  },
  { key: 'newStatus', header: 'New status', kind: 'text', attribute: null },
  {
    key: 'orgUnitPath',
    header: 'Organization unit',
    kind: 'text',
    attribute: null,
  },
] as const satisfies readonly UserEditColumn[];
const CHECKSUM_COLUMN = {
  key: 'checksum',
  header: 'Checksum',
  kind: 'checksum',
  attribute: null,
} as const satisfies UserEditColumn;
const FIXED_COLUMNS = [...LEADING_COLUMNS, CHECKSUM_COLUMN];
export type UserEditFixedColumnKey = (typeof FIXED_COLUMNS)[number]['key'];

function isNumberField(field: UserAttributeField): boolean {
  return field.fieldType === 'INT64' || field.fieldType === 'DOUBLE';
}

function attributeKind(field: UserAttributeField): UserEditCellKind {
  return isNumberField(field) ? 'number' : 'text';
}

/** The columns of the user file, with each attribute of the category cache in cache order. */
export function userEditColumns(
  categories: readonly UserAttributeCategory[],
): UserEditColumn[] {
  const attributes = categories.flatMap(({ schemaName, fields }) =>
    fields.map((field): UserEditColumn => {
      const key = userAttributeKey(schemaName, field.fieldName).slice(
        'attr:'.length,
      );
      return {
        key,
        header: attributeHeader(field.displayName, key),
        kind: attributeKind(field),
        attribute: { key, schemaName, field },
      };
    }),
  );
  return [...LEADING_COLUMNS, ...attributes, CHECKSUM_COLUMN];
}

/**
 * A sign at which LibreOffice splits a line, or a line end. LibreOffice splits a file at each sign
 * that stands equally often in every line, the header line too (the record, "A sign in every
 * line"). A unit path holds `/`, so one label with `/` can move each later value by one column.
 */
const HEADER_SPLIT = /[\t;:|\\/\n\r]/;

/**
 * The directive `sep=`. Excel reads it at the start of the first header, and it ignores spaces and
 * letter case there. It then splits a report at the tabs and not at the commas, so each guard is gone
 * (the record, "A sign in every line").
 */
const SEPARATOR_DIRECTIVE = /^ *s *e *p *=/i;

/**
 * Whether a header can hold a label. A header takes no guard, so a label has no safe form when it
 * starts a formula or a directive, or when it holds a sign at which a line splits or a character that
 * a program drops. The edit file and the report then write the key of the attribute instead.
 */
export function userEditLabelIsSafe(label: string): boolean {
  return !(
    isConvertedStart(label) ||
    SEPARATOR_DIRECTIVE.test(label) ||
    HEADER_SPLIT.test(label) ||
    EDIT_DROPPED_CHARACTER.test(label)
  );
}

/** The header of an attribute: its label and its key, or the key alone. */
function attributeHeader(label: string, key: string): string {
  return userEditLabelIsSafe(label) ? `${label} [${key}]` : `[${key}]`;
}

/** Whether a program converts a text because of its first character (the record, answer 5). */
function isConvertedStart(text: string): boolean {
  return FORMULA_START.test(text) || text.startsWith('#');
}

/** A text with a digit, or a text that a program writes as `TRUE` or `FALSE`. */
const CONVERTED_TEXT = /\p{Nd}|^(?:true|false)$/iu;

/** A number without an extra zero, an exponent, and a sign. */
const PLAIN_NUMBER = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

/** Excel damages a number from this length. The design says 15 digits, and the record wins. */
const DAMAGED_NUMBER_LENGTH = 12;

/**
 * The guard rule of the record. It covers each text that Excel or LibreOffice changed in the
 * measurement. A well-formed user ID, a well-formed checksum, and a short plain number hold a digit
 * and stay the same, so they take no guard in their own columns. A text behind spaces follows the
 * same rule, so the reader never takes a space of the value as its guard.
 */
function needsGuard(cell: string, kind: UserEditCellKind): boolean {
  if (kind === 'user-id' && USER_ID_CELL.test(cell)) return false;
  if (kind === 'checksum' && userEditChecksumIsWellFormed(cell)) return false;
  if (
    kind === 'number' &&
    cell.length < DAMAGED_NUMBER_LENGTH &&
    PLAIN_NUMBER.test(cell)
  )
    return false;
  const text = cell.replace(/^ +/, '');
  return isConvertedStart(text) || CONVERTED_TEXT.test(text);
}

/** A phone number, or a number with a sign. A program can run each other text with such a start. */
const SIGNED_NUMBER = /^[+-](?:[\d\s().+/-]*|[\d.]+e[+-]?\d+)$/i;

/**
 * Whether a split of the row can name another user. The text import of Excel starts a new row at
 * each line end of a cell, so a later line can stand in the User ID column (the record, "A planted
 * line"). A person who can edit one user can plant such a line in a value or in a name.
 *
 * A comma starts the next cell of a line. A cell names a user with `ID-`, or with a formula: Excel
 * turned `=2:2` into the User ID of row 2. A program can drop the spaces, tabs, and quotes before
 * it.
 *
 * The first line of a cell stays editable, because it never starts a row. A split puts it into the
 * User ID column only when a person moved that column, and the header match refuses such a file.
 */
function canNameAnotherUser(cell: string): boolean {
  return editLaterLines(cell)
    .flatMap((line) => line.split(','))
    .map((part) => part.replace(/^[\s"']+/, ''))
    .some(
      (part) =>
        part.toUpperCase().startsWith(USER_ID_PREFIX) ||
        (FORMULA_START.test(part) && !SIGNED_NUMBER.test(part)),
    );
}

/**
 * Write the guard of one cell: a leading tab that makes a spreadsheet store the cell as text. A
 * cell leaves as `[read only]` instead when a program drops one of its characters, or when it can
 * name another user after a split. This covers each cell of a file, also a name and an
 * organization unit.
 */
export function userEditGuardCell(
  cell: string,
  kind: UserEditCellKind = 'text',
): string {
  if (EDIT_DROPPED_CHARACTER.test(cell) || canNameAnotherUser(cell))
    return EDIT_READ_ONLY_TOKEN;
  return needsGuard(cell, kind) ? `\t${cell}` : cell;
}

/**
 * Remove the guard of one cell or one header: one leading tab, or one leading space when the rest of
 * the cell needs the guard. Excel reads each tab of an `.ods` file as a space (the record, "A guard
 * that becomes a space"). A value that starts with a tab has two tabs in the file, so it returns
 * unchanged.
 *
 * Call this function once for each cell, with the kind of its column. A column of a removed
 * attribute is `text`. The cost: a space that a person types before such a text drops out.
 */
export function userEditUnguardCell(
  cell: string,
  kind: UserEditCellKind,
): string {
  const rest = cell.slice(1);
  return cell.startsWith('\t') ||
    (cell.startsWith(' ') && needsGuard(rest, kind))
    ? rest
    : cell;
}

/** One key column of a file. */
export interface UserEditAttributeMapping {
  key: string;
  /** The 0-based index of the column in the file header row. */
  index: number;
  /** The attribute, or null when the cache holds none. Such a column changes nothing. */
  attribute: UserEditAttribute | null;
}

/** The header mapping of one user file. `columns` holds the fixed columns. */
export interface UserEditHeaderMatch
  extends EditHeaderMatch<UserEditFixedColumnKey> {
  /**
   * Each key column, in file order. A column of a removed attribute stays, because the checksum
   * covers its cells.
   */
  attributes: readonly UserEditAttributeMapping[];
  /** One warning for each unknown column and each removed attribute, in file order. */
  warnings: readonly string[];
}

export type UserEditHeaderMatchResult =
  | { ok: true; match: UserEditHeaderMatch }
  | { ok: false; reason: string };

/** The key in the last bracket of a header, or null when that bracket holds no key. */
function headerKey(header: string): string | null {
  const start = header.lastIndexOf('[');
  const end = header.indexOf(']', start);
  if (start === -1 || end === -1) return null;
  const key = header.slice(start + 1, end);
  return userAttributeKeySchema.safeParse(`attr:${key}`).success ? key : null;
}

/**
 * Match the headers of a file to the columns of `userEditColumns`. A fixed header matches as on
 * Devices. An attribute header matches by the key in its last bracket alone, in the exact letter
 * case. Two columns with one key refuse the file. A missing attribute column is no fault. User ID
 * stands first, as in an export, and each other column can move.
 */
export function matchUserEditHeaders(
  headers: readonly string[],
  columns: readonly UserEditColumn[],
  mode: EditImportMode = EDIT_IMPORT_MODE_DEFAULT,
): UserEditHeaderMatchResult {
  const result = matchEditHeaders(
    headers.map((header) => userEditUnguardCell(header, 'text')),
    FIXED_COLUMNS,
    mode,
    (header) => {
      const key = headerKey(header);
      return key === null ? null : `[${key}]`;
    },
  );
  if (!result.ok) return result;
  const cached = new Map(columns.map(({ key, attribute }) => [key, attribute]));
  const attributes: UserEditAttributeMapping[] = [];
  const unknown: EditUnknownHeader[] = [];
  const warnings: string[] = [];
  for (const [position, column] of result.match.unknown.entries()) {
    const key = headerKey(column.header);
    if (key === null) {
      unknown.push(column);
      warnings.push(result.match.warnings[position]);
      continue;
    }
    const attribute = cached.get(key) ?? null;
    attributes.push({ key, index: column.index, attribute });
    if (attribute === null)
      warnings.push(
        `The attribute of the column "${column.header}" no longer exists. The column changes nothing.`,
      );
  }
  return {
    ok: true,
    match: { columns: result.match.columns, attributes, unknown, warnings },
  };
}

/** The refusals of one cell. */
export const USER_EDIT_REFUSAL_CODES = [
  'user-id-missing',
  'user-id-malformed',
  'status-invalid',
  'clear-refused',
  'value-invalid',
  'value-damaged',
] as const;
export type UserEditRefusalCode = (typeof USER_EDIT_REFUSAL_CODES)[number];

/** A refused cell: its code and the text that the report shows. */
export interface UserEditRefusal {
  answer: 'refused';
  code: UserEditRefusalCode;
  reason: string;
}

function refused(code: UserEditRefusalCode, reason: string): UserEditRefusal {
  return { answer: 'refused', code, reason };
}

/** What a cell asks for: no change, a new value, or a refusal of its row. */
export type UserEditAnswer<Value> =
  | { answer: 'keep' }
  | { answer: 'assign'; value: Value }
  | UserEditRefusal;

const USER_ID_PREFIX = 'ID-';
const USER_ID_CELL = /^ID-[A-Za-z0-9_-]{1,128}$/;

/** The User ID cell. The prefix keeps every digit of the ID in a spreadsheet (the record). */
export function userEditUserIdCell(userId: string): string {
  return `${USER_ID_PREFIX}${userId}`;
}

/** The user ID of a User ID cell. A program can damage an ID without its prefix. */
export function userEditUserIdAnswer(
  cell: string,
): { answer: 'user'; userId: string } | UserEditRefusal {
  if (cell.trim() === '')
    return refused(
      'user-id-missing',
      'This row has no User ID. Import changes existing users only.',
    );
  if (!USER_ID_CELL.test(cell))
    return refused(
      'user-id-malformed',
      'The User ID starts with ID- and holds 1 to 128 letters, digits, hyphens, or underscores after it.',
    );
  return { answer: 'user', userId: cell.slice(USER_ID_PREFIX.length) };
}

/** The Current status cell, in the precedence of the grid. The import never reads it. */
export function userEditCurrentStatusCell(
  user: Pick<UserRecord, 'suspended' | 'archived'>,
): 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED' {
  if (user.archived) return 'ARCHIVED';
  return user.suspended ? 'SUSPENDED' : 'ACTIVE';
}

/** The meaning of a New status cell. An export leaves the cell blank. */
export function userEditNewStatusAnswer(
  cell: string,
): UserEditAnswer<'ACTIVE' | 'SUSPENDED'> {
  const status = cell.trim();
  if (status === '') return { answer: 'keep' };
  if (status === 'ACTIVE' || status === 'SUSPENDED')
    return { answer: 'assign', value: status };
  if (isEditClearToken(cell))
    return refused(
      'clear-refused',
      'New status cannot be cleared. Leave the cell blank to keep the current status.',
    );
  return refused(
    'status-invalid',
    'New status accepts ACTIVE and SUSPENDED. Write the word in upper case.',
  );
}

/** The text by which two organization unit paths compare, as on Devices: without letter case. */
export function userEditCanonicalPath(path: string): string {
  return deviceEditCanonicalFieldValue('orgUnitPath', path);
}

/**
 * The meaning of an Organization unit cell beside the fresh path of the user. The guard writes
 * `[read only]` for a path that can name another user after a split. A split leaves the first line
 * of each other path with a line end, so that line keeps the unit.
 */
export function userEditOrgUnitAnswer(
  cell: string,
  freshPath: string,
): UserEditAnswer<string> {
  const path = userEditCanonicalPath(cell);
  if (
    path === '' ||
    isEditReadOnlyToken(cell) ||
    `${userEditCanonicalPath(freshPath)}\n`.startsWith(`${path}\n`)
  )
    return { answer: 'keep' };
  if (isEditClearToken(cell))
    return refused('clear-refused', DEVICE_EDIT_CLEAR_REFUSALS.orgUnitPath);
  return { answer: 'assign', value: cell };
}

function valueText(value: UserAttributeScalar): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

/** The stored value of one attribute, as the text of each value. */
interface StoredTexts {
  texts: string[];
  /** Whether the attribute can read each stored entry. */
  readable: boolean;
}

/**
 * Read own properties only. A category and an attribute can have the name `__proto__`,
 * `constructor`, or `toString`.
 */
function storedTexts(
  schemas: UserCustomSchemas,
  { schemaName, field }: UserEditAttribute,
): StoredTexts {
  const category = Object.hasOwn(schemas, schemaName)
    ? schemas[schemaName]
    : undefined;
  const raw: unknown =
    category && Object.hasOwn(category, field.fieldName)
      ? category[field.fieldName]
      : undefined;
  const texts = userAttributeEntries(raw, field).map((entry) =>
    valueText(entry.canonical),
  );
  const held = Array.isArray(raw)
    ? raw.length
    : raw === undefined || raw === null
      ? 0
      : 1;
  return {
    texts,
    readable: texts.length === held && (field.multiValued || held < 2),
  };
}

/** Whether a cell can hold one stored text, so that the person sees it and an edit keeps it. */
function cellHoldsText(text: string, field: UserAttributeField): boolean {
  return (
    text.trim() !== '' &&
    // A split row leaves one line of a text in the cell, so no line reads as a token.
    !text
      .split('\n')
      .some((line) => isEditClearToken(line) || isEditReadOnlyToken(line)) &&
    // The record measured no carriage return. LibreOffice drops a line feed at the end of a cell.
    !(field.multiValued ? /[\n\r]/ : /\r|\n$/).test(text)
  );
}

/**
 * The most UTF-16 units of a line that LibreOffice keeps in a cell with two or more lines. It
 * breaks a longer line into two in each save. A cell with one line has no such limit.
 */
const LIBREOFFICE_MAX_LINE_LENGTH = 16367;

/**
 * Whether the reader and both programs keep an attribute cell of this size, with its guard. A cell
 * within these limits never holds the units from which Excel starts a new row. A name and a unit
 * path never reach a limit.
 */
function isWithinCellLimits(guarded: string): boolean {
  const lines = guarded.split('\n');
  return (
    [...guarded].length <= CSV_MAX_CELL_LENGTH &&
    new TextEncoder().encode(guarded).length <= EDIT_MAX_CELL_BYTES &&
    (lines.length === 1 ||
      lines.every((line) => line.length <= LIBREOFFICE_MAX_LINE_LENGTH))
  );
}

function storedCell(
  { texts, readable }: StoredTexts,
  field: UserAttributeField,
): string {
  const cell = texts.join('\n');
  const guarded = userEditGuardCell(cell, attributeKind(field));
  return readable &&
    texts.every((text) => cellHoldsText(text, field)) &&
    guarded !== EDIT_READ_ONLY_TOKEN &&
    isWithinCellLimits(guarded)
    ? cell
    : EDIT_READ_ONLY_TOKEN;
}

/**
 * The export cell of one attribute. A list gives one value on each line. No value gives an empty
 * cell. `[read only]` stands for a value that a cell cannot hold: it reads blank, a line reads as a
 * token, an entry is unreadable, a line end breaks its form, a program drops one of its characters,
 * or the guarded cell is above a cell limit. It also stands for a value with a later line that can
 * name another user. The cost: a person cannot edit a list with such a line through the file.
 */
export function userEditAttributeCell(
  schemas: UserCustomSchemas,
  attribute: UserEditAttribute,
): string {
  return storedCell(storedTexts(schemas, attribute), attribute.field);
}

/** The short number form that both programs write, for example `2.0045E+13` or `1E+016`. */
const SHORT_NUMBER = /^-?\d(?:[.,]\d+)?E[+-]\d{2,}$/i;

/**
 * The refusal of a number that a spreadsheet damaged, or null. `text` is the one value of a cell.
 *
 * The guard protects each other text. After a loss of the guard, a program writes `MAR1` as
 * `1-Mar` and `=1+1` as `2`. A person can type the same texts, so they read as new values.
 */
function damagedNumber(
  text: string,
  field: UserAttributeField,
  stored: StoredTexts,
): string | null {
  const isText = field.fieldType === 'STRING' || field.fieldType === 'PHONE';
  if (isText) {
    const lost = stored.texts.find(
      (digits) =>
        /^0\d+$/.test(digits) && digits.replace(/^0+(?=\d)/, '') === text,
    );
    if (lost !== undefined)
      return `The cell lost its leading zeros. Google holds ${lost}.`;
  }
  return (isText || isNumberField(field)) && SHORT_NUMBER.test(text)
    ? 'The spreadsheet shortened this number. Write all its digits.'
    : null;
}

/**
 * Whether a text is a stored one that lost letters: `?` stands for one or more characters outside
 * ASCII, and the rest is equal. A program writes `?` when its format does not hold a character.
 * Excel writes two for an emoji, and LibreOffice writes one (the record, answer 3).
 */
function lostLetters(text: string, stored: string): boolean {
  return ['?', '??'].some((emoji) => {
    let index = 0;
    let lost = false;
    for (const character of stored) {
      let written = character;
      if (character > '\x7f' && !text.startsWith(character, index)) {
        written = character.length === 1 ? '?' : emoji;
        lost = true;
      }
      if (!text.startsWith(written, index)) return false;
      index += written.length;
    }
    return lost && index === text.length;
  });
}

/**
 * Whether a text holds the UTF-8 bytes of a stored one, read as Windows-1252. Excel reads a CSV
 * file without a byte order mark in this way (the record, answer 3).
 */
function misreadLetters(text: string, stored: string): boolean {
  return (
    text !== stored &&
    text ===
      new TextDecoder('windows-1252').decode(new TextEncoder().encode(stored))
  );
}

/** One line of a cell, as the value checks take it. */
function enteredValue(
  text: string,
  field: UserAttributeField,
): UserAttributeValue {
  if (field.fieldType !== 'BOOL') return text;
  const word = text.toLowerCase();
  return word === 'yes' ? true : word === 'no' ? false : text;
}

export type UserEditAttributeAnswer =
  | UserEditAnswer<UserAttributeScalar[]>
  | { answer: 'clear' };

/**
 * The meaning of an attribute cell beside the fresh values of the user. The first match decides,
 * so a cell that nobody edited stays, also when its value breaks a rule of the value editor.
 *
 * `blankChecksum` is true when the file has a Checksum column and the cell of this row is blank.
 * The text import of Excel splits a row at each line end. The cell then holds its first line only,
 * and each later column of the row is blank. An export writes Checksum last, so its blank cell is
 * the sign. There is no such sign in a file without that column, or with that column before the
 * list. Its split list cell reads as a shorter list.
 */
export function userEditAttributeAnswer(
  cell: string,
  attribute: UserEditAttribute,
  fresh: UserCustomSchemas,
  blankChecksum: boolean,
): UserEditAttributeAnswer {
  const { field } = attribute;
  const text = editCanonicalText(cell);
  if (text === '' || isEditReadOnlyToken(text)) return { answer: 'keep' };
  const stored = storedTexts(fresh, attribute);
  const freshText = editCanonicalText(storedCell(stored, field));
  if (text === freshText) return { answer: 'keep' };
  if (isEditClearToken(text))
    return { answer: freshText === '' ? 'keep' : 'clear' };
  const lines = field.multiValued
    ? cell.split(/\r\n?|\n/).filter((line) => line.trim() !== '')
    : [cell];
  const damage =
    lines.length === 1 ? damagedNumber(lines[0], field, stored) : null;
  if (damage !== null) return refused('value-damaged', damage);
  if (
    lines.some((line) =>
      stored.texts.some(
        (entry) => lostLetters(line, entry) || misreadLetters(line, entry),
      ),
    )
  )
    return refused(
      'value-damaged',
      'The spreadsheet changed letters of this value. Write them again and save the file as CSV UTF-8.',
    );
  let value: UserAttributeScalar[];
  try {
    value = checkUserAttributeValues(
      lines.map((line) => enteredValue(line, field)),
      field,
    );
    checkUserAttributeListLength(field, value);
  } catch (error) {
    if (!(error instanceof UserAttributeValueError)) throw error;
    return refused('value-invalid', error.message);
  }
  const same = sameUserAttributeValues(
    value.map((entry) => editCanonicalText(valueText(entry))),
    stored.texts.map(editCanonicalText),
  );
  if (same && stored.readable) return { answer: 'keep' };
  // A text with a line end loses its later lines in the same way as a list.
  if (blankChecksum && (field.multiValued || freshText.includes('\n')))
    return refused(
      'value-damaged',
      'The spreadsheet split this row. Open the CSV file itself and save it as CSV UTF-8.',
    );
  return { answer: 'assign', value };
}

/** The cells that a row checksum covers, without their guard. */
export interface UserEditRowCells {
  /** The User ID cell with its prefix. A blank cell counts as each other text. */
  userId: string;
  newStatus: string;
  orgUnitPath: string;
  /** The key and the cell of each key column of the file, in any order. */
  attributes: readonly (readonly [key: string, cell: string])[];
}

/**
 * The row checksum. The hash covers the version, the word `user`, and the canonical cells. Each
 * attribute stands beside its key, in the code unit order of the keys, so the column order and the
 * labels play no part. The path counts as the file holds it, so a path that the guard replaced
 * hashes as `[read only]`. LibreOffice drops a line feed at the end of a cell, so the line feeds at
 * the end of the path play no part. The checksum marks an edited row. It proves nothing about a
 * permission.
 */
export async function userEditRowChecksum(
  row: UserEditRowCells,
): Promise<string> {
  const pairs = row.attributes
    .map(([key, cell]) => [key, editCanonicalText(cell)] as const)
    .sort(([left], [right]) => (left < right ? -1 : 1));
  const path = userEditCanonicalPath(
    userEditUnguardCell(userEditGuardCell(row.orgUnitPath), 'text'),
  );
  return await editRowChecksum([
    USER_EDIT_TEMPLATE_VERSION,
    'user',
    editCanonicalText(row.userId),
    deviceEditCanonicalStatusCell(row.newStatus),
    // The lookbehind keeps the match fast in a cell with thousands of line feeds.
    path.replace(/(?<!\n)\n+$/, ''),
    ...pairs,
  ]);
}

/** Whether a Checksum cell has its form: the version, a dot, and 22 characters. */
export function userEditChecksumIsWellFormed(cell: string): boolean {
  return editChecksumIsWellFormed(USER_EDIT_TEMPLATE_VERSION, cell);
}
