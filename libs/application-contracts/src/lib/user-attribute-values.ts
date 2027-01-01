import * as z from 'zod';
import {
  userAttributeRowValueSchema,
  USER_ATTRIBUTE_TEXT_MAX,
  USER_ATTRIBUTE_VALUES_LIMIT,
  type UserAttributeField,
  type UserAttributeFieldType,
  type UserAttributeRowValue,
  type UserAttributeValue,
  type UserCustomSchemas,
} from './users';

/**
 * The value rules of a user attribute. "B" is the custom attributes design
 * (`docs/research/custom-user-attributes-technical-design.md`).
 *
 * This module holds no I/O, no edit mode, and no HTTP status. The rules live here because a worker
 * cannot import the API. The value preview of the API reads them from here.
 */

/** The JSON safe range of a whole number (E10). */
const JSON_SAFE_INTEGER = 9_007_199_254_740_991;

/** A refused value. The message holds the label and the rule, and never the entered value. The
 * caller answers the refusal. */
export class UserAttributeValueError extends Error {
  readonly reason: 'invalid-value' | 'duplicate-value';
  constructor(reason: UserAttributeValueError['reason'], message: string) {
    super(message);
    this.name = 'UserAttributeValueError';
    this.reason = reason;
  }
}

/** Refuse with `invalid-value`, the label, and the rule of B section 8.1. */
function refusedValue(label: string, rule: string): never {
  throw new UserAttributeValueError('invalid-value', `${label} ${rule}.`);
}

function typeRule(fieldType: UserAttributeFieldType): string {
  if (fieldType === 'INT64') return 'holds a whole number';
  if (fieldType === 'DOUBLE') return 'holds a decimal number';
  if (fieldType === 'BOOL') return 'holds Yes or No';
  if (fieldType === 'DATE') return 'holds a date as YYYY-MM-DD';
  if (fieldType === 'EMAIL') return 'holds an email address';
  return 'holds 1 to 500 characters';
}

/** Refuse a value with the rule of the info type of its attribute. */
export function refuseUserAttributeType(field: UserAttributeField): never {
  refusedValue(field.displayName, typeRule(field.fieldType));
}

/** The range rule of E11, with the label and the bounds that the cache holds. */
function refuseRange(field: UserAttributeField, value: number): number {
  const range = field.numericIndexingSpec;
  if (!range) return value;
  if (range.minValue !== null && value < range.minValue)
    refusedValue(
      field.displayName,
      range.maxValue === null
        ? `holds a value of at least ${range.minValue}`
        : `holds a value from ${range.minValue} to ${range.maxValue}`,
    );
  if (range.maxValue !== null && value > range.maxValue)
    refusedValue(
      field.displayName,
      range.minValue === null
        ? `holds a value of at most ${range.maxValue}`
        : `holds a value from ${range.minValue} to ${range.maxValue}`,
    );
  return value;
}

/** Whether a date is a real calendar date of the form YYYY-MM-DD (B section 8.1). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Whether one text holds 1 to 500 code points and a visible character (B section 8.1, E10). */
export function isTextValue(value: string): boolean {
  // A 500-code-point text takes at most 1,000 UTF-16 units, so a longer text refuses without a
  // walk over every code point.
  if (value.length > 2 * USER_ATTRIBUTE_TEXT_MAX) return false;
  const length = [...value].length;
  return (
    length >= 1 && length <= USER_ATTRIBUTE_TEXT_MAX && value.trim().length > 0
  );
}

/** Refuse one computed final list outside Google's list rule (B section 3, B section 8.2). A list
 * takes 150 values of 100 characters or 50 of 500, so the count rule alone covers both shapes.
 */
export function checkUserAttributeListLength(
  field: UserAttributeField,
  values: readonly UserAttributeScalar[],
): void {
  if (values.length > USER_ATTRIBUTE_VALUES_LIMIT)
    refusedValue(
      field.displayName,
      `holds at most ${USER_ATTRIBUTE_VALUES_LIMIT} values`,
    );
}

/** One entered value, checked against the info type and the range of its attribute. */
export function checkUserAttributeValue(
  value: UserAttributeValue,
  field: UserAttributeField,
): string | number | boolean {
  const label = field.displayName;
  if (field.fieldType === 'BOOL') {
    if (typeof value !== 'boolean') refusedValue(label, typeRule('BOOL'));
    return value;
  }
  if (field.fieldType === 'INT64') {
    if (typeof value !== 'number' && typeof value !== 'string')
      refusedValue(label, typeRule('INT64'));
    if (typeof value === 'string' && !/^-?(?:0|[1-9][0-9]*)$/.test(value))
      refusedValue(label, typeRule('INT64'));
    const number = Number(value);
    if (
      !Number.isInteger(number) ||
      !Number.isSafeInteger(number) ||
      Math.abs(number) > JSON_SAFE_INTEGER
    )
      refusedValue(label, typeRule('INT64'));
    return refuseRange(field, number);
  }
  if (field.fieldType === 'DOUBLE') {
    if (typeof value !== 'number' && typeof value !== 'string')
      refusedValue(label, typeRule('DOUBLE'));
    if (
      typeof value === 'string' &&
      !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)
    )
      refusedValue(label, typeRule('DOUBLE'));
    const number = Number(value);
    if (!Number.isFinite(number)) refusedValue(label, typeRule('DOUBLE'));
    return refuseRange(field, number);
  }
  if (typeof value !== 'string') refusedValue(label, typeRule(field.fieldType));
  if (field.fieldType === 'EMAIL') {
    if (!z.email().max(254).safeParse(value).success)
      refusedValue(label, typeRule('EMAIL'));
    return value;
  }
  if (field.fieldType === 'DATE') {
    if (!isCalendarDate(value)) refusedValue(label, typeRule('DATE'));
    return value;
  }
  if (!isTextValue(value)) refusedValue(label, typeRule(field.fieldType));
  return value;
}

/** One entered list, each value once (B section 8.2). */
export function checkUserAttributeValues(
  values: readonly UserAttributeValue[],
  field: UserAttributeField,
): (string | number | boolean)[] {
  const checked = values.map((value) => checkUserAttributeValue(value, field));
  const seen = new Set<string>();
  for (const value of checked) {
    const key = `${typeof value}:${String(value)}`;
    if (seen.has(key))
      throw new UserAttributeValueError(
        'duplicate-value',
        `${field.displayName} holds each value once.`,
      );
    seen.add(key);
  }
  return checked;
}

/** One value in the JavaScript type of its info type. */
export type UserAttributeScalar = string | number | boolean;

/** One stored value, as its canonical value and as Google holds it. */
export interface UserAttributeEntry {
  canonical: UserAttributeScalar;
  /** The entry in the Google form, so a kept multi-value entry keeps type and customType. */
  raw: unknown;
}

function scalarOf(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.hasOwn(value, 'value')
  )
    return (value as Record<string, unknown>)['value'];
  return value;
}

/** The canonical value of one stored value. Undefined means that the info type cannot read it. */
export function userAttributeScalar(
  value: unknown,
  field: UserAttributeField,
): UserAttributeScalar | undefined {
  if (field.fieldType === 'INT64') {
    const number =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value)
          : Number.NaN;
    return Number.isSafeInteger(number) ? number : undefined;
  }
  if (field.fieldType === 'DOUBLE') {
    const number =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value)
          : Number.NaN;
    return Number.isFinite(number) ? number : undefined;
  }
  if (field.fieldType === 'BOOL') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return undefined;
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return undefined;
}

/** The cached value of one attribute, in order, with the raw entry of each value (B section 8.2). */
export function userAttributeEntries(
  raw: unknown,
  field: UserAttributeField,
): UserAttributeEntry[] {
  const list =
    raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  const entries: UserAttributeEntry[] = [];
  for (const entry of list) {
    const canonical = userAttributeScalar(scalarOf(entry), field);
    if (canonical === undefined) continue;
    entries.push({ canonical, raw: entry });
  }
  return entries;
}

/** Whether two lists hold the same canonical values in the same order. */
export function sameUserAttributeValues(
  left: readonly UserAttributeScalar[],
  right: readonly UserAttributeScalar[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/** The Google form of one list of values: a scalar for one value, a list for many. */
export function userAttributeGoogleForm(
  value: UserAttributeScalar[],
  field: UserAttributeField,
): unknown {
  if (value.length === 0) return null;
  if (!field.multiValued && value.length === 1) return value[0];
  return value;
}

/** The wire form of one stored Google value (B section 8.2). */
export function userAttributeWireValue(
  raw: unknown,
): UserAttributeRowValue | null {
  if (raw === null || raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const values = list.map(scalarOf);
  const wire = Array.isArray(raw) ? values : values[0];
  return userAttributeRowValueSchema.parse(wire);
}

/**
 * The wire form of one stored Google value for a row that can hold a value outside the editor
 * rules. A stored value that breaks a rule is shown as JSON as Google holds it beside the wrapper,
 * and no schema refuses the row (card S5-B8 scope 5).
 */
export function userAttributeStoredValue(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map(scalarOf);
  return scalarOf(raw);
}

/**
 * The current value of one attribute in the form of the import validation: a canonical scalar, a
 * list of canonical values, or null. An entry that the info type cannot read stays as Google holds
 * it, so the compare refuses the row instead of dropping the value (worker and API share this
 * function, card S5-B8 scope 3).
 */
export function currentAttributeValue(
  raw: unknown,
  field: UserAttributeField,
): unknown {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const values = list.map((entry) => {
    const readable = userAttributeEntries([entry], field);
    return readable.length === 1 ? readable[0].canonical : entry;
  });
  return Array.isArray(raw) ? values : values[0];
}

/**
 * The stored value of one attribute, with own-property reads only (worker and API share this
 * function, card S5-B8 scope 3).
 */
export function storedAttributeRaw(
  customSchemas: UserCustomSchemas,
  attribute: { schemaName: string; field: UserAttributeField },
): unknown {
  if (!Object.hasOwn(customSchemas, attribute.schemaName)) return undefined;
  const category = customSchemas[attribute.schemaName];
  if (
    category === null ||
    typeof category !== 'object' ||
    Array.isArray(category)
  )
    return undefined;
  if (!Object.hasOwn(category, attribute.field.fieldName)) return undefined;
  return (category as Record<string, unknown>)[attribute.field.fieldName];
}
