import * as z from 'zod';
import { CSV_MAX_CELL_LENGTH } from './csv';

/**
 * The rules that the device file and the user file share
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, section 1). A section number
 * below names `docs/research/batch-update-export-import-technical-design.md`. "The record" is
 * `docs/research/user-file-spreadsheet-round-trip.md`.
 *
 * This module holds no I/O and no column. Each template module passes its own version, columns,
 * and values.
 */

/** The two import modes of section 8.5, in sheet order. */
export const EDIT_IMPORT_MODES = ['sync-changes', 'sync-all-rows'] as const;
export const editImportModeSchema = z.enum(EDIT_IMPORT_MODES);
export type EditImportMode = z.infer<typeof editImportModeSchema>;

/** The label of each import mode. Sync changes starts selected (section 8.5). */
export const EDIT_IMPORT_MODE_LABELS: Readonly<Record<EditImportMode, string>> =
  Object.freeze({
    'sync-changes': 'Sync changes',
    'sync-all-rows': 'Sync all rows',
  });

/** The default import mode of the import sheet (section 8.5). */
export const EDIT_IMPORT_MODE_DEFAULT: EditImportMode = 'sync-changes';

/** The clear token of section 7.3, in the canonical form that a checksum hashes. */
export const EDIT_CLEAR_TOKEN = '[clear]';

/** Whether a cell holds the clear token, in any letter case and with outer spaces ignored. */
export function isEditClearToken(cell: string | null): boolean {
  return cellText(cell).trim().toLowerCase() === EDIT_CLEAR_TOKEN;
}

/** The cell of a stored value that the file cannot hold. The import keeps that value. */
export const EDIT_READ_ONLY_TOKEN = '[read only]';

/** Whether a cell holds the read-only token, in any letter case and with outer spaces ignored. */
export function isEditReadOnlyToken(cell: string): boolean {
  return cell.trim().toLowerCase() === EDIT_READ_ONLY_TOKEN;
}

/** The characters that a spreadsheet reads as the start of a formula (section 6.4). */
export const FORMULA_START = /^[=+\-@\t\r]/;

/** A phone number, or a number with a sign. A program can run each other text with such a start. */
const SIGNED_NUMBER = /^[+-](?:[\d\s().+/-]*|[\d.]+e[+-]?\d+)$/i;

/**
 * Whether a part of a cell starts a formula when a split puts it into a cell of its own. A program
 * can drop the spaces, tabs, and quotes before it.
 */
export function editStartsFormula(part: string): boolean {
  const text = part.replace(/^[\s"']+/, '');
  return FORMULA_START.test(text) && !SIGNED_NUMBER.test(text);
}

/**
 * A cell that ends with a `;`, or a last line that is empty or ends with a comma or a tab, with quotes
 * behind it. A split starts a new cell there, so the closing quote of the cell opens a quote. The next
 * cells of the row then stand outside their quotes. At `;`, Excel also reads the next rows into that
 * cell, and it cuts the cell (the record, "A long line at a semicolon").
 */
const OPENS_QUOTE = /(?:;|[\n\r](?:[^\n\r]*[,\t])?)"*$/;

/** A UTF-16 code unit that JavaScript reads as whitespace. */
function isWhitespaceCode(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** The last code point before `end`, as the `u` flag of a pattern reads it. */
function lastCodePointBefore(text: string, end: number): string {
  if (end <= 0) return '';
  const low = text.charCodeAt(end - 1);
  if (low >= 0xdc00 && low <= 0xdfff && end >= 2) {
    const high = text.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(end - 2, end);
  }
  return text.slice(end - 1, end);
}

/** A last code point that can complete a formula behind a sign. */
const RUNS_ON_END = /^[^\p{L}\p{M}\d).\s;]$/u;

/**
 * A last part that starts with a sign and ends with an operator. A split at `;` does not end a cell at
 * the comma, so the next cell of the row completes the formula: `x, y;+` and `&CONCAT(A:A);y, z` give
 * `+","&CONCAT(A:A)`. Behind a letter, a digit, or a bracket the quote of the cell ends each formula.
 *
 * The old backtracking pattern of this rule read a cell of line ends in quadratic time. This test
 * gives the same answer for every text and reads the cell a fixed number of times.
 */
export function editRunsOn(cell: string): boolean {
  let end = cell.length;
  while (end > 0 && isWhitespaceCode(cell.charCodeAt(end - 1))) end -= 1;
  let lastBad = -1;
  for (let index = end - 1; index >= 0; index -= 1) {
    const code = cell.charCodeAt(index);
    if (code === 0x3b || code === 0x0a || code === 0x0d) {
      lastBad = index;
      break;
    }
  }
  const lastChar = lastCodePointBefore(cell, end);
  const lastAccepted = lastChar !== '' && RUNS_ON_END.test(lastChar);
  let prefixReady = false;
  for (let index = 0; index < cell.length; index += 1) {
    const code = cell.charCodeAt(index);
    if (
      (code === 0x2b || code === 0x2d) &&
      prefixReady &&
      (end === index + 1 || (lastBad < index + 1 && lastAccepted))
    )
      return true;
    if (code === 0x3b || code === 0x0a || code === 0x0d) prefixReady = true;
    else if (code !== 0x22 && code !== 0x27 && !isWhitespaceCode(code))
      prefixReady = false;
  }
  return false;
}

/** A number with a space between two digits. No program reads it as the start of a formula. */
const SPACED_NUMBER = /^[\s"']*[+-][\d().+/-]*\d\s+\d/;

/**
 * The start of a later line up to its first `;`, or an empty text when it can start no formula. A split
 * at `;` starts a new row at each line end and keeps the commas, so `+5,5&A2` is one formula there.
 */
export function editLineStart(line: string): string {
  const [start] = line.split(';');
  return editStartsFormula(start) && !SPACED_NUMBER.test(start) ? start : '';
}

/**
 * Whether a split of the file runs a formula that stands in this cell, or in a cell behind it (the
 * record, "A formula behind a split"):
 *
 * - Excel splits a CSV file at `;` in a Windows region with that list separator. A guard stands at
 *   the start of the cell, so a formula behind a `;` has none.
 * - The last part of the cell starts a formula, and the next cell of the row completes it.
 * - The end of the cell opens a quote.
 */
export function editSplitRuns(cell: string): boolean {
  return (
    OPENS_QUOTE.test(cell) ||
    editRunsOn(cell) ||
    cell.split(';').slice(1).some(editStartsFormula)
  );
}

/**
 * A character that a program drops: a control character other than a tab and a line end, or one of
 * two codes that XML cannot hold. Excel and LibreOffice drop a NUL at each place of a cell, and an
 * `.ods` file drops the others (the record, "A dropped character"). The rest of the text can then
 * run as a formula, read as `[clear]`, or name another row.
 */
export const EDIT_DROPPED_CHARACTER = /(?![\t\n\r])[\p{Cc}\ufffe\uffff]/u;

/**
 * The most UTF-8 bytes of a cell that Excel keeps. It saves a longer cell blank. From 32,759 UTF-16
 * units it also starts a new row behind the cell, so the next cell can name another row (the
 * record, "A long cell").
 */
export const EDIT_MAX_CELL_BYTES = 32768;

/**
 * The signs that LibreOffice writes as a hyphen in an older character set, as the inside of a
 * character class. A bullet and a dash are two of them.
 */
export const EDIT_HYPHEN_LOOK_ALIKES =
  '\\u2010-\\u2015\\u2022-\\u2024\\u2027\\u2043';

const HYPHEN_BEHIND_ID = new RegExp(`(ID)[${EDIT_HYPHEN_LOOK_ALIKES}]`, 'gi');

/**
 * A text as LibreOffice writes it in an older character set, for example Windows-1252. A character
 * outside that set becomes the ASCII character that looks like it, for example a wide `I` or a line
 * separator. U+F100 becomes a NUL, and Excel drops that one (the record, "A look-alike character").
 *
 * Another hyphen counts in `ID-` only. A formula that starts with a minus sign never gives a User
 * ID, so a line that starts with a bullet or a dash stays editable. The device file reads each
 * hyphen and the other letters itself, because a Device ID can hold them at each place.
 */
function inOlderCharacterSet(text: string): string {
  return text
    .replace(/\uf100/g, '')
    .replace(/[\uf101-\uf17f]/g, (form) =>
      String.fromCharCode(form.charCodeAt(0) - 0xf100),
    )
    .replace(/[\uff00-\uff5e]/g, (form) =>
      String.fromCharCode(form.charCodeAt(0) - 0xfee0),
    )
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/\u201a/g, ',')
    .replace(/[\u2018\u2019\u201b-\u201f\u2032\u2033\u2035\u2036]/g, "'")
    .replace(/[\u2160\u2170]/g, 'I')
    .replace(/[\u216e\u217e]/g, 'D')
    .replace(HYPHEN_BEHIND_ID, '$1-');
}

/**
 * The lines of a cell that can start a row of their own. The text import of Excel starts a new row
 * at each line end of a cell, so a later line can stand in the first column and name another row
 * (the record, "A planted line"). The first line never starts a row.
 *
 * Both forms of a cell count, as it stands and with the look-alike characters in ASCII, because a
 * wide comma starts the next cell in the second form only.
 */
export function editLaterLines(cell: string): string[] {
  return [cell, inOlderCharacterSet(cell)].flatMap((text) =>
    text.split(/[\n\r]/).slice(1),
  );
}

/**
 * The text of one cell. A null cell is empty text (section 8.2), so a stored field that Google
 * leaves unset needs no conversion at the call site.
 */
function cellText(cell: string | null): string {
  return cell ?? '';
}

/**
 * The canonical text of one cell (section 8.2). A null cell, an empty cell, and a spaces-only
 * cell become empty text. CRLF and CR become LF. The text is NFC. Spaces inside a value stay.
 */
export function editCanonicalText(cell: string | null): string {
  const value = cellText(cell).replace(/\r\n?/g, '\n');
  return value.trim() === '' ? '' : value.normalize('NFC');
}

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Encode bytes as base64url without padding (RFC 4648 section 5). The module imports no Node
 * built-in, because the frontend bundles this library.
 */
function base64Url(bytes: Uint8Array): string {
  let text = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    text += BASE64URL_ALPHABET[first >> 2];
    text += BASE64URL_ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    if (second === undefined) break;
    text += BASE64URL_ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    if (third === undefined) break;
    text += BASE64URL_ALPHABET[third & 0x3f];
  }
  return text;
}

/**
 * The row checksum of section 8.1: the template version, a dot, and the first 16 digest bytes of
 * the values as 22 base64url characters. The first value is the version, so the hash covers it.
 * The digest needs no key. It detects edits.
 */
export async function editRowChecksum(
  values: readonly [version: number, ...rest: unknown[]],
): Promise<string> {
  const input = JSON.stringify(values);
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  );
  return `${values[0]}.${base64Url(new Uint8Array(digest).subarray(0, 16))}`;
}

/** The payload length of a checksum cell: 16 digest bytes as 22 base64url characters. */
const CHECKSUM_PAYLOAD_LENGTH = 22;

/**
 * Section 8.3: a malformed checksum cell makes its row a candidate row. The cell carries the
 * template version, a dot, and 22 base64url characters.
 */
export function editChecksumIsWellFormed(
  version: number,
  cell: string,
): boolean {
  const prefix = `${version}.`;
  if (!cell.startsWith(prefix)) return false;
  const payload = cell.slice(prefix.length);
  return (
    payload.length === CHECKSUM_PAYLOAD_LENGTH &&
    [...payload].every((character) => BASE64URL_ALPHABET.includes(character))
  );
}

/** One template column and its index in the file header row. */
export interface EditHeaderMapping<Key extends string> {
  key: Key;
  /** The header text of the template column. */
  header: string;
  /** The 0-based index of the column in the file header row. */
  index: number;
}

/** One file header that matches no template column. */
export interface EditUnknownHeader {
  header: string;
  index: number;
}

/** The header mapping of one file (section 7.2). */
export interface EditHeaderMatch<Key extends string> {
  /** Each template column and its file index, in template order. */
  columns: readonly EditHeaderMapping<Key>[];
  /** Each file header that matches no template column. */
  unknown: readonly EditUnknownHeader[];
  /** One warning for each unknown column, in the order of `unknown`. The report lists them. */
  warnings: readonly string[];
}

export type EditHeaderMatchResult<Key extends string> =
  | { ok: true; match: EditHeaderMatch<Key> }
  | { ok: false; reason: string };

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase();
}

function listNames(names: readonly string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

/**
 * The longest warning that an unknown file column produces. The warning repeats the whole header
 * cell, which the CSV reader limits to `CSV_MAX_CELL_LENGTH` code points. The fixed words add 54
 * characters.
 */
export const EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH =
  'The column "" is unknown. It stays out of every write.'.length +
  CSV_MAX_CELL_LENGTH;

/**
 * The longest refusal that a duplicate file header produces. The refusal repeats the whole label
 * of the first column and both 1-based positions. Each position holds 10 digits at most, the
 * length of the largest JavaScript array index.
 */
export const EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH =
  'The file holds two "" columns, at positions  and . Remove one.'.length +
  CSV_MAX_CELL_LENGTH +
  20;

function duplicateHeaderReason(
  label: string,
  first: number,
  second: number,
): string {
  return `The file holds two "${label}" columns, at positions ${first + 1} and ${
    second + 1
  }. Remove one.`;
}

/**
 * Match the headers of a file to the template columns (section 7.2). Matching ignores outer
 * spaces and letter case. A missing column refuses the file and names the column. A duplicate
 * header refuses the file, whether it names a template column or an unknown one. An unknown
 * column stays out of the mapping and returns a warning. Checksum is optional in Sync all rows
 * only.
 *
 * The first template column names the row, so it stands first in the file too, and each other
 * column can move. When it stands behind another column, a split can put a planted value with one
 * line into it (the record, "A planted line").
 *
 * `nameOf` gives a header its own name, for example the fixed key of an attribute. Two headers
 * with one name are duplicates. A null answer leaves the header to the common rule.
 */
export function matchEditHeaders<Key extends string>(
  headers: readonly string[],
  templateColumns: readonly { key: Key; header: string }[],
  mode: EditImportMode,
  nameOf: (header: string) => string | null = () => null,
): EditHeaderMatchResult<Key> {
  const columnsByHeader = new Map<string, { key: Key; header: string }>();
  for (const column of templateColumns)
    columnsByHeader.set(normalizeHeader(column.header), column);
  const indexes = new Map<Key, number>();
  const unknown: EditUnknownHeader[] = [];
  const warnings: string[] = [];
  // Duplicate detection covers every header name, known or unknown, before the unknown branch.
  const seenHeaders = new Map<string, { index: number; label: string }>();
  for (const [index, header] of headers.entries()) {
    const name = nameOf(header) ?? normalizeHeader(header);
    const seen = seenHeaders.get(name);
    if (seen !== undefined)
      return {
        ok: false,
        reason: duplicateHeaderReason(seen.label, seen.index, index),
      };
    const column = columnsByHeader.get(name);
    seenHeaders.set(name, {
      index,
      label: column === undefined ? header.trim() : column.header,
    });
    if (column === undefined) {
      unknown.push({ header, index });
      warnings.push(
        `The column "${header}" is unknown. It stays out of every write.`,
      );
      continue;
    }
    indexes.set(column.key, index);
  }
  const required = templateColumns.filter(
    (column) => mode !== 'sync-all-rows' || column.key !== 'checksum',
  );
  const missing = required.filter((column) => !indexes.has(column.key));
  if (missing.length > 0) {
    const names = listNames(missing.map((column) => column.header));
    const missingColumns =
      missing.length === 1
        ? `The file is missing the ${names} column.`
        : `The file is missing the ${names} columns.`;
    // Sync changes reads every row checksum, so a missing Checksum column names that mode. Sync
    // all rows ignores the column, so its file never reaches this branch.
    const checksumNote = missing.some((column) => column.key === 'checksum')
      ? ' Sync changes needs the Checksum column. Sync all rows ignores it.'
      : '';
    return { ok: false, reason: `${missingColumns}${checksumNote}` };
  }
  const columns: EditHeaderMapping<Key>[] = [];
  for (const column of templateColumns) {
    const index = indexes.get(column.key);
    if (index === undefined) continue;
    columns.push({ key: column.key, header: column.header, index });
  }
  const [{ header, index }] = columns;
  if (index !== 0)
    return {
      ok: false,
      reason: `The ${header} column must be the first column of the file.`,
    };
  return { ok: true, match: { columns, unknown, warnings } };
}
