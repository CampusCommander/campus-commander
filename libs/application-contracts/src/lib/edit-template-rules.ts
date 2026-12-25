import * as z from 'zod';
import { CSV_MAX_CELL_LENGTH } from './csv';

/**
 * The rules that the device file and the user file share
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, section 1). A section number
 * below names `docs/research/batch-update-export-import-technical-design.md`.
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

/** The characters that a spreadsheet reads as the start of a formula (section 6.4). */
export const FORMULA_START = /^[=+\-@\t\r]/;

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
  return { ok: true, match: { columns, unknown, warnings } };
}
