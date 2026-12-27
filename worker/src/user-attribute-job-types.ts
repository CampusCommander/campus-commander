import {
  userCustomSchemasSchema,
  type UserCustomSchemas,
  type UserObservation,
} from '@campus/application-contracts';
import type {
  CredentialCipher,
  GoogleUserWriter,
} from '@campus/google-connection';
import type { EntityCache } from './entity-cache';
import type { JobItem, JobTypeDefinition } from './job-types';
import {
  changedUsers,
  entityIdOf,
  userWriteFailure,
  userWriteSteps,
  type UserWriteDatabase,
  type UserWriteOperation,
  type UserWriteResult,
} from './user-write-steps';

/**
 * The value write job type of the job execution design (sections 2.3, 4.6, 5.5, 6.2, 7.1 to 7.3,
 * 8, 10, and 14 slice 8b). The family has one type, `userAttributeUpdate`, and runs the steps
 * `updateApiData`, `verifyApiData`, and `updateEntityCache` in that order (Ruling 2).
 *
 * `updateApiData` sends one Google value write per round and never writes the EntityCache.
 * `verifyApiData` reads each written user back, because an answer alone proves no value (Users
 * S4-W4). Only `updateEntityCache` calls `cc.apply_user_attribute_job_values` (decision E, guard
 * G1), and it moves the user query generation and publishes one user `entity-batch` event after
 * that call commits.
 */

/** The type key of the value job (design 7.2, Ruling 1). */
export const USER_ATTRIBUTE_UPDATE_TYPE = 'userAttributeUpdate';

const attributeName = /^[A-Za-z0-9_-]{1,200}$/;
const userIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** The Google calls and the cache of the value family. Tests pass doubles. */
export interface UserAttributeJobDependencies {
  readonly database: UserWriteDatabase;
  readonly credential: Pick<CredentialCipher, 'open'>;
  readonly writer: Pick<GoogleUserWriter, 'writeValues'>;
  readonly reader: Pick<GoogleUserWriter, 'valueReads'>;
  readonly cache: Pick<EntityCache, 'increment' | 'publish'>;
  readonly now?: () => Date;
  readonly writeTimeoutMilliseconds?: number;
  readonly readTimeoutMilliseconds?: number;
}

/** One changed attribute of the preview. The type comes from the category cache (B section 8.1). */
export interface WorkField {
  schemaName: string;
  fieldName: string;
  fieldType: string | null;
  multiValued: boolean;
}

/** One eligible user of the preview, as one write part and one read part. */
export interface WorkUser {
  ordinal: number;
  userId: string;
  primaryEmail: string;
  customSchemas: UserCustomSchemas;
}

/** The value job options of one job (B1; `rowCount` feeds card 8c). */
interface UserAttributeJobOptions {
  readonly source: 'selection' | 'edit-list';
  readonly changes: readonly unknown[];
  readonly etags: readonly { schemaName: string; etag: string }[];
  readonly fields: readonly WorkField[];
  readonly roundSize: number;
  readonly rowCount: number;
}

/** One item of a value job: `{ "<userId>": { primaryEmail, rows } }`. */
interface ValueJobRow {
  readonly schemaName: string;
  readonly fieldName: string;
  readonly before: unknown;
  readonly requested: unknown;
}

interface ValueJobItem {
  readonly userId: string;
  readonly primaryEmail: string;
  readonly rows: readonly ValueJobRow[];
}

/** One user settlement of one read-back (B section 7.3). */
export type UserValueResult = Omit<UserWriteResult, 'observed'> & {
  observed: UserCustomSchemas | null;
};

/** The item actions of `userAttributeUpdate` (design section 3.6). */
function userAttributeItemActions(
  _item: JobItem,
  options: Readonly<Record<string, unknown>>,
) {
  return {
    entity: 'user' as const,
    actions:
      options['source'] === 'selection'
        ? ['users:write', 'users:bulk-actions']
        : ['users:write'],
  };
}

/** The value write job type definition (B1, Ruling 2). */
export function userAttributeJobTypes(
  dependencies: UserAttributeJobDependencies,
): JobTypeDefinition[] {
  const operation: UserWriteOperation<
    WorkUser,
    UserAttributeJobOptions,
    UserObservation,
    UserCustomSchemas
  > = {
    options: userAttributeOptions,
    request: (item, ordinal) => workUserOf(itemOf(item), ordinal),
    // Without `answerProves`, this family compares reads only. A read holds the custom schemas.
    compare: (user, observed, options) =>
      compareUser(user, observed as UserCustomSchemas, options.fields),
    cacheWrite: async (success, context) => {
      const options = userAttributeOptions(context.options);
      const covered = [
        ...new Set(options.fields.map((field) => field.schemaName)),
      ].sort();
      const entities = success.map((entry) => {
        const userId = entityIdOf(entry);
        const value = entry[userId] ?? {};
        const observed = value['observed'];
        if (
          observed === null ||
          typeof observed !== 'object' ||
          Array.isArray(observed)
        )
          throw new Error('The value job cache entry holds no observation.');
        const observedAt = value['observedAt'];
        const at =
          typeof observedAt === 'string' &&
          Number.isFinite(Date.parse(observedAt))
            ? observedAt
            : (dependencies.now?.() ?? new Date()).toISOString();
        return {
          userId,
          observed,
          observedAt: at,
          covered,
        };
      });
      const answer = await dependencies.database.query(
        'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          context.customerId,
          context.executionId,
          context.batch,
          JSON.stringify(entities),
        ],
      );
      return changedUsers(answer, entities.length);
    },
  };
  const steps = userWriteSteps(
    {
      database: dependencies.database,
      credential: dependencies.credential,
      writer: {
        send: (credential, requests, signal, beforeSend, onResponse) =>
          dependencies.writer.writeValues(
            credential,
            requests.map((user) => ({
              userId: user.userId,
              customSchemas: user.customSchemas,
            })),
            signal,
            undefined,
            beforeSend,
            onResponse,
          ),
      },
      reader: {
        mask: (options) =>
          [...new Set(options.fields.map((field) => field.schemaName))].sort(),
        read: (credential, userIds, mask, signal) =>
          dependencies.reader.valueReads(credential, userIds, mask, signal),
      },
      cache: dependencies.cache,
      now: dependencies.now,
      writeTimeoutMilliseconds: dependencies.writeTimeoutMilliseconds,
      readTimeoutMilliseconds: dependencies.readTimeoutMilliseconds,
    },
    operation,
  );
  const update = steps.updateApiData;
  const verify = steps.verifyApiData;
  const cache = steps.updateEntityCache;
  return [
    {
      type: USER_ATTRIBUTE_UPDATE_TYPE,
      entityIndex: {},
      dataKey: 'users',
      itemActions: userAttributeItemActions,
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      pollStep: 'verifyApiData',
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      userWrite: true,
      handlers: {
        updateApiData: update,
        verifyApiData: verify,
        updateEntityCache: cache,
      },
      executionFailure: userWriteFailure,
    },
  ];
}

/** Parse the job options that the value job needs (B1). */
function userAttributeOptions(
  options: Readonly<Record<string, unknown>>,
): UserAttributeJobOptions {
  const source = options['source'];
  if (source !== 'selection' && source !== 'edit-list')
    throw new Error('The value job source is invalid.');
  const roundSize = options['roundSize'];
  if (
    typeof roundSize !== 'number' ||
    !Number.isInteger(roundSize) ||
    roundSize < 1 ||
    roundSize > 250
  )
    throw new Error('The value job round size is invalid.');
  const rowCount = options['rowCount'];
  if (
    typeof rowCount !== 'number' ||
    !Number.isInteger(rowCount) ||
    rowCount < 0
  )
    throw new Error('The value job row count is invalid.');
  const changes = options['changes'];
  if (!Array.isArray(changes))
    throw new Error('The value job changes are invalid.');
  const rawFields = options['fields'];
  if (
    !Array.isArray(rawFields) ||
    rawFields.length === 0 ||
    rawFields.length > 100
  )
    throw new Error('The value job fields are invalid.');
  const fields: WorkField[] = [];
  const seenFields = new Set<string>();
  for (const raw of rawFields) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('The value job field is invalid.');
    const field = raw as Record<string, unknown>;
    const schemaName = field['schemaName'];
    const fieldName = field['fieldName'];
    const fieldType = field['fieldType'];
    const multiValued = field['multiValued'];
    if (
      typeof schemaName !== 'string' ||
      !attributeName.test(schemaName) ||
      typeof fieldName !== 'string' ||
      !attributeName.test(fieldName) ||
      (fieldType !== null &&
        (typeof fieldType !== 'string' || fieldType.length > 64)) ||
      typeof multiValued !== 'boolean'
    )
      throw new Error('The value job field is invalid.');
    const key = `${schemaName}\u0000${fieldName}`;
    if (seenFields.has(key))
      throw new Error('The value job field occurs twice.');
    seenFields.add(key);
    fields.push({ schemaName, fieldName, fieldType, multiValued });
  }
  const rawEtags = options['etags'];
  if (!Array.isArray(rawEtags) || rawEtags.length > 100)
    throw new Error('The value job category etags are invalid.');
  const etags: { schemaName: string; etag: string }[] = [];
  const seenSchemas = new Set<string>();
  for (const raw of rawEtags) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('The value job category etag is invalid.');
    const row = raw as Record<string, unknown>;
    const schemaName = row['schemaName'];
    const etag = row['etag'];
    if (
      typeof schemaName !== 'string' ||
      !attributeName.test(schemaName) ||
      typeof etag !== 'string' ||
      etag.length < 1 ||
      etag.length > 200 ||
      seenSchemas.has(schemaName)
    )
      throw new Error('The value job category etag is invalid.');
    seenSchemas.add(schemaName);
    etags.push({ schemaName, etag });
  }
  fields.sort((left, right) =>
    `${left.schemaName}\u0000${left.fieldName}` <
    `${right.schemaName}\u0000${right.fieldName}`
      ? -1
      : 1,
  );
  return { source, changes, etags, fields, roundSize, rowCount };
}

/** Parse one value item of the job data (B1). */
function itemOf(item: JobItem): ValueJobItem {
  const userId = entityIdOf(item);
  if (!userIdPattern.test(userId))
    throw new Error('The value job item user ID is invalid.');
  const value = item[userId];
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('The value job item is invalid.');
  const record = value as Record<string, unknown>;
  const primaryEmail = record['primaryEmail'];
  const rows = record['rows'];
  if (
    typeof primaryEmail !== 'string' ||
    primaryEmail.length < 3 ||
    primaryEmail.length > 254 ||
    !Array.isArray(rows) ||
    rows.length < 1 ||
    rows.length > 100
  )
    throw new Error('The value job item is invalid.');
  const parsedRows: ValueJobRow[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('The value job row is invalid.');
    const row = raw as Record<string, unknown>;
    const schemaName = row['schemaName'];
    const fieldName = row['fieldName'];
    if (
      typeof schemaName !== 'string' ||
      !attributeName.test(schemaName) ||
      typeof fieldName !== 'string' ||
      !attributeName.test(fieldName) ||
      !Object.hasOwn(row, 'before') ||
      !Object.hasOwn(row, 'requested')
    )
      throw new Error('The value job row is invalid.');
    const key = `${schemaName}\u0000${fieldName}`;
    if (seen.has(key)) throw new Error('The value job row occurs twice.');
    seen.add(key);
    parsedRows.push({
      schemaName,
      fieldName,
      before: row['before'],
      requested: row['requested'],
    });
  }
  return { userId, primaryEmail, rows: parsedRows };
}

/** Define one own data property. An accepted attribute name can be `constructor` or `__proto__`. */
export function setOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Read one own data property of a dictionary. Inherited names never answer (review round 1, R1). */
export function ownValue(
  source: Readonly<Record<string, unknown>>,
  key: string,
): unknown {
  return Object.hasOwn(source, key) ? source[key] : undefined;
}

/** Exact JSON equality, used to prove that a requested value survived parsing. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  )
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((entry, index) => sameJson(entry, right[index]));
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      sameJson(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      ),
  );
}

/** One requested attribute of a Google customSchemas body. */
export interface CustomSchemaValue {
  readonly schemaName: string;
  readonly fieldName: string;
  readonly value: unknown;
}

/**
 * Build the Google customSchemas form of one item's requested attributes. The shared builder of the
 * value family and the user import keeps names such as `__proto__` and certifies that each
 * requested value survived parsing.
 */
export function customSchemasOf(
  rows: readonly CustomSchemaValue[],
): UserCustomSchemas {
  const requested: Record<string, unknown> = {};
  for (const row of rows) {
    let schema = ownValue(requested, row.schemaName);
    if (schema === undefined) {
      schema = {};
      setOwn(requested, row.schemaName, schema);
    }
    setOwn(schema as Record<string, unknown>, row.fieldName, row.value);
  }
  const customSchemas = userCustomSchemasSchema.parse(requested);
  // The accepted names include `constructor` and `__proto__`. Never certify a value that the
  // construction or the parser dropped: every requested row must remain an own value.
  for (const row of rows) {
    const schema = ownValue(customSchemas, row.schemaName);
    const value =
      schema !== null && typeof schema === 'object' && !Array.isArray(schema)
        ? ownValue(schema as Record<string, unknown>, row.fieldName)
        : undefined;
    if (value === undefined || !sameJson(value, row.value))
      throw new Error('The value job requested value did not survive parsing.');
  }
  return customSchemas;
}

/** The requested values of one item as a Google customSchemas body. */
function workUserOf(item: ValueJobItem, ordinal: number): WorkUser {
  const customSchemas = customSchemasOf(
    item.rows.map((row) => ({
      schemaName: row.schemaName,
      fieldName: row.fieldName,
      value: row.requested,
    })),
  );
  return {
    ordinal,
    userId: item.userId,
    primaryEmail: item.primaryEmail,
    customSchemas,
  };
}

/**
 * Compare the values that a read shows for one user with the requested values (B section 8.4). A
 * match settles Succeeded with `read-back`. A difference answers Unknown, because a later read can
 * still show the change (Users S4-W4).
 */
export function compareUser(
  user: WorkUser,
  observed: UserCustomSchemas,
  fields: readonly WorkField[],
): UserValueResult {
  const differs = changedValues(user.customSchemas, observed, fields);
  return {
    ordinal: user.ordinal,
    outcome: differs ? 'unknown' : 'succeeded',
    failure: differs ? 'invalid-response' : null,
    reason: null,
    googleStatus: 200,
    googleReason: null,
    verifiedBy: 'read-back',
    observed: differs ? null : observed,
  };
}

/** True when any requested attribute of the user differs from the observed value. */
export function changedValues(
  requested: UserCustomSchemas,
  observed: UserCustomSchemas,
  fields: readonly WorkField[],
): boolean {
  const types = new Map(
    fields.map((field) => [
      `${field.schemaName}\u0000${field.fieldName}`,
      field,
    ]),
  );
  for (const [schemaName, attributes] of Object.entries(requested)) {
    for (const [fieldName, wanted] of Object.entries(attributes ?? {})) {
      const field = types.get(`${schemaName}\u0000${fieldName}`);
      const observedSchema = ownValue(observed, schemaName);
      const seen =
        observedSchema !== null &&
        typeof observedSchema === 'object' &&
        !Array.isArray(observedSchema)
          ? ownValue(observedSchema as Record<string, unknown>, fieldName)
          : undefined;
      if (!sameValue(wanted, seen, field)) return true;
    }
  }
  return false;
}

/**
 * Compare one requested value with the observed value in the canonical form of B section 8.1: an
 * INT64 or DOUBLE compares as a number, a BOOL compares as a boolean, and a list compares entry by
 * entry in order. A missing value equals a clear (a requested `null`).
 */
export function sameValue(
  requested: unknown,
  observed: unknown,
  field?: WorkField,
): boolean {
  const wanted = entries(requested);
  const seen = entries(observed);
  if (wanted === null || seen === null) return wanted === seen;
  if (wanted.length !== seen.length) return false;
  for (let index = 0; index < wanted.length; index += 1) {
    if (!sameScalar(wanted[index], seen[index], field?.fieldType ?? null))
      return false;
  }
  return true;
}

/** The values of one Google form value, or null for no value. */
function entries(value: unknown): (string | number | boolean)[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return value.map((entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      Object.hasOwn(entry, 'value')
        ? ((entry as { value: string | number | boolean }).value ?? '')
        : (entry as string | number | boolean),
    );
  }
  if (typeof value === 'object' && Object.hasOwn(value, 'value'))
    return [(value as { value: string | number | boolean }).value ?? ''];
  return [value as string | number | boolean];
}

/**
 * True when a read proves every requested attribute value of a user import (review round 1,
 * R1). Both the requested value and the read value must be readable in the info type of the
 * field, and so must every list entry. Equal canonical forms prove the change; an unreadable or
 * wrongly typed value proves nothing. A clear matches only no value.
 */
export function provenValues(
  requested: UserCustomSchemas,
  observed: UserCustomSchemas,
  fields: readonly WorkField[],
): boolean {
  const types = new Map(
    fields.map((field) => [
      `${field.schemaName}\u0000${field.fieldName}`,
      field,
    ]),
  );
  for (const [schemaName, attributes] of Object.entries(requested)) {
    for (const [fieldName, wanted] of Object.entries(attributes ?? {})) {
      const field = types.get(`${schemaName}\u0000${fieldName}`);
      if (field === undefined) return false;
      const observedSchema = ownValue(observed, schemaName);
      const seen =
        observedSchema !== null &&
        typeof observedSchema === 'object' &&
        !Array.isArray(observedSchema)
          ? ownValue(observedSchema as Record<string, unknown>, fieldName)
          : undefined;
      if (!provesImportValue(wanted, seen, field)) return false;
    }
  }
  return true;
}

/** One attribute value that its info type can read, in canonical form. */
type ReadableValue = string | number | boolean;

/** The canonical form of one scalar value, or undefined when its info type cannot read it. */
function readableValue(
  value: unknown,
  fieldType: string | null,
): ReadableValue | undefined {
  if (fieldType === 'BOOL') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return undefined;
  }
  if (fieldType === 'INT64') {
    if (typeof value !== 'number' && typeof value !== 'string')
      return undefined;
    if (typeof value === 'string' && !/^-?(?:0|[1-9][0-9]*)$/.test(value))
      return undefined;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : undefined;
  }
  if (fieldType === 'DOUBLE') {
    if (typeof value !== 'number' && typeof value !== 'string')
      return undefined;
    if (
      typeof value === 'string' &&
      !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)
    )
      return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (
    fieldType === 'STRING' ||
    fieldType === 'DATE' ||
    fieldType === 'EMAIL' ||
    fieldType === 'PHONE'
  )
    return typeof value === 'string' ? value : undefined;
  return undefined;
}

/** One list entry as a readable value. An object entry reads its own `value` alone. */
function readableEntry(
  entry: unknown,
  fieldType: string | null,
): ReadableValue | undefined {
  let scalar = entry;
  if (entry !== null && typeof entry === 'object') {
    if (Array.isArray(entry) || !Object.hasOwn(entry, 'value'))
      return undefined;
    scalar = (entry as { value?: unknown }).value;
  }
  return readableValue(scalar, fieldType);
}

/** The readable entries of one value, or null when the value or one entry is unreadable. */
function readableEntries(
  value: unknown,
  field: WorkField,
): ReadableValue[] | null {
  if (value === null || value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  if (!field.multiValued && raw.length > 1) return null;
  const values: ReadableValue[] = [];
  for (const entry of raw) {
    const scalar = readableEntry(entry, field.fieldType);
    if (scalar === undefined) return null;
    values.push(scalar);
  }
  return values;
}

/** Whether two readable values are equal in the canonical form of the field type. */
function sameReadableValue(
  wanted: ReadableValue,
  seen: ReadableValue,
  fieldType: string | null,
): boolean {
  if (
    fieldType === 'EMAIL' &&
    typeof wanted === 'string' &&
    typeof seen === 'string'
  )
    return wanted.toLowerCase() === seen.toLowerCase();
  return wanted === seen;
}

/** Whether one read value proves one requested value. A clear matches no value alone. */
function provesImportValue(
  wanted: unknown,
  seen: unknown,
  field: WorkField,
): boolean {
  if (wanted === null) {
    if (seen === null || seen === undefined) return true;
    return Array.isArray(seen) && seen.length === 0;
  }
  const left = readableEntries(wanted, field);
  const right = readableEntries(seen, field);
  if (left === null || right === null || left.length === 0) return false;
  if (left.length !== right.length) return false;
  return left.every((value, index) =>
    sameReadableValue(value, right[index]!, field.fieldType),
  );
}

/** Compare two scalar values in the canonical form of their field type. */
function sameScalar(
  wanted: string | number | boolean,
  seen: string | number | boolean,
  fieldType: string | null,
): boolean {
  if (typeof wanted === 'string' && typeof seen === 'string') {
    if (fieldType === 'EMAIL')
      return wanted.toLowerCase() === seen.toLowerCase();
    return wanted === seen;
  }
  const number = (value: string | number | boolean): number =>
    typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
  if (
    fieldType === 'INT64' ||
    fieldType === 'DOUBLE' ||
    typeof wanted === 'number' ||
    typeof seen === 'number'
  ) {
    const left = number(wanted);
    const right = number(seen);
    return Number.isFinite(left) && Number.isFinite(right) && left === right;
  }
  if (typeof wanted === 'boolean' || typeof seen === 'boolean') {
    const flag = (value: string | number | boolean): boolean =>
      value === true || value === 'true';
    return flag(wanted) === flag(seen);
  }
  return String(wanted) === String(seen);
}
