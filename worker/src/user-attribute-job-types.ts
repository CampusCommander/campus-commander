import {
  jobFailureSchema,
  userCustomSchemasSchema,
  type UserCustomSchemas,
  type UserObservation,
} from '@campus/application-contracts';
import type {
  CredentialCipher,
  GoogleUserWriter,
} from '@campus/google-connection';
import type { EntityCache } from './entity-cache';
import {
  finishedFailure,
  type JobItem,
  type JobItemValue,
  type JobTypeDefinition,
} from './job-types';
import {
  entityIdOf,
  userWriteSteps,
  type UserWriteDatabase,
  type UserWriteOperation,
  type UserWriteResult,
} from './user-write-steps';

export { READ_BACK_DELAY_SECONDS } from './user-write-steps';

/**
 * The value write job type of the job execution design (sections 2.3, 4.6, 5.5, 6.2, 7.1 to 7.3,
 * 8, 10, and 14 slice 8b). The family has one type, `userAttributeUpdate`, and runs the steps
 * `updateApiData`, `verifyApiData`, and `updateEntityCache` in that order (Ruling 2).
 *
 * `updateApiData` sends one Google value write per round and never writes the EntityCache.
 * `verifyApiData` reads back `unknown` users only, 30 seconds after the last write answer, in
 * chunks of 250, for at most three passes. Only `updateEntityCache` calls
 * `cc.apply_user_attribute_job_values` (decision E, guard G1), and it moves the user query
 * generation and publishes one user `entity-batch` event after that call commits.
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
  readonly sleep?: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<boolean>;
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

/** One user settlement of one write answer or read-back (B section 7.3). */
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

/** Compare one write answer or read-back of one user with the requested values. */
function compareUserAnswer(
  user: WorkUser,
  observed: UserObservation | UserCustomSchemas,
  fields: readonly WorkField[],
  verifiedBy: 'write-response' | 'read-back',
): UserValueResult {
  // A write answer holds the user resource; a read-back holds its custom schemas alone.
  const schemas =
    verifiedBy === 'write-response'
      ? ((observed as UserObservation).customSchemas ?? {})
      : (observed as UserCustomSchemas);
  return compareUser(user, schemas, fields, verifiedBy);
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
    compare: (user, observed, options, verifiedBy) =>
      compareUserAnswer(user, observed, options.fields, verifiedBy),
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
      const rows = await dependencies.database.query(
        'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          context.customerId,
          context.executionId,
          context.batch,
          JSON.stringify(entities),
        ],
      );
      const answer = rows.rows[0]?.['result'];
      if (
        answer === null ||
        typeof answer !== 'object' ||
        Array.isArray(answer)
      )
        throw new Error('The value job cache call answered no result.');
      const applied = Number((answer as Record<string, unknown>)['applied']);
      if (!Number.isInteger(applied) || applied !== entities.length)
        throw new Error('The value job cache call applied another item count.');
      const changed = (answer as Record<string, unknown>)['changed'];
      if (
        !Array.isArray(changed) ||
        changed.some((id) => typeof id !== 'string')
      )
        throw new Error(
          'The value job cache call answered an invalid change list.',
        );
      return changed as string[];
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
      sleep: dependencies.sleep,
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
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      handlers: {
        updateApiData: update,
        verifyApiData: verify,
        updateEntityCache: cache,
      },
      executionFailure(status, failure) {
        if (status === 'completed') return null;
        if (status === 'cancelled') return 'interrupted';
        const codes = failure.map((item) => {
          const value: JobItemValue | undefined = Object.values(item)[0];
          const error = value?.error;
          if (typeof error !== 'string') return null;
          if (error === 'unknown') {
            const fallback = value['fallback'];
            return typeof fallback === 'string' &&
              jobFailureSchema.safeParse(fallback).success
              ? fallback
              : null;
          }
          return jobFailureSchema.safeParse(error).success ? error : null;
        });
        if (
          codes.length > 0 &&
          codes[0] !== null &&
          codes.every((code) => code === codes[0])
        )
          return codes[0];
        return finishedFailure(status, failure);
      },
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
function setOwn(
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
function ownValue(
  source: Readonly<Record<string, unknown>>,
  key: string,
): unknown {
  return Object.hasOwn(source, key) ? source[key] : undefined;
}

/** Exact JSON equality, used to prove that a requested value survived parsing. */
function sameJson(left: unknown, right: unknown): boolean {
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

/** The requested values of one item as a Google customSchemas body. */
function workUserOf(item: ValueJobItem, ordinal: number): WorkUser {
  const requested: Record<string, unknown> = {};
  for (const row of item.rows) {
    let schema = ownValue(requested, row.schemaName);
    if (schema === undefined) {
      schema = {};
      setOwn(requested, row.schemaName, schema);
    }
    setOwn(schema as Record<string, unknown>, row.fieldName, row.requested);
  }
  const customSchemas = userCustomSchemasSchema.parse(requested);
  // The accepted names include `constructor` and `__proto__`. Never certify a value that the
  // construction or the parser dropped: every requested row must remain an own value.
  for (const row of item.rows) {
    const schema = ownValue(customSchemas, row.schemaName);
    const value =
      schema !== null && typeof schema === 'object' && !Array.isArray(schema)
        ? ownValue(schema as Record<string, unknown>, row.fieldName)
        : undefined;
    if (value === undefined || !sameJson(value, row.requested))
      throw new Error('The value job requested value did not survive parsing.');
  }
  return {
    ordinal,
    userId: item.userId,
    primaryEmail: item.primaryEmail,
    customSchemas,
  };
}

/**
 * Compare the observed values of one user with the requested values (B sections 7.3 and 8.4). A
 * match settles Succeeded with `write-response` or `read-back`. A difference answers Unknown for a
 * write answer, because only a match proves the write (C11), and Failed `value-differs` for a read.
 */
export function compareUser(
  user: WorkUser,
  observed: UserCustomSchemas,
  fields: readonly WorkField[],
  verifiedBy: 'write-response' | 'read-back',
): UserValueResult {
  const differs = changedValues(user.customSchemas, observed, fields);
  if (!differs) {
    return {
      ordinal: user.ordinal,
      outcome: 'succeeded',
      failure: null,
      reason: null,
      googleStatus: 200,
      googleReason: null,
      verifiedBy,
      observed,
    };
  }
  return {
    ordinal: user.ordinal,
    outcome: verifiedBy === 'write-response' ? 'unknown' : 'failed',
    failure:
      verifiedBy === 'write-response' ? 'invalid-response' : 'request-failed',
    reason: verifiedBy === 'write-response' ? null : 'value-differs',
    googleStatus: 200,
    googleReason: null,
    verifiedBy,
    observed,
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
