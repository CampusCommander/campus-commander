import {
  userImportApplyJobOptionsSchema,
  userImportJobItemSchema,
  type UserImportApplyJobOptions,
  type UserImportJobChange,
  type UserImportJobEntry,
  type UserCustomSchemas,
} from '@campus/application-contracts';
import {
  userImportWriteBodySchema,
  type BatchFailure,
  type BatchResponseEvent,
  type CredentialCipher,
  type GoogleUserWriter,
  type UserImportRead,
  type UserImportWriteBody,
} from '@campus/google-connection';
import type { EntityCache } from './entity-cache';
import type { JobItem, JobItemScope, JobTypeDefinition } from './job-types';
import { refuseUserProtection } from './user-account-job-types';
import {
  changedValues,
  customSchemasOf,
  ownValue,
  provenValues,
  sameJson,
  setOwn,
  type CustomSchemaValue,
  type WorkField,
} from './user-attribute-job-types';
import {
  changedUsers,
  entityIdOf,
  userWriteFailure,
  userWriteSteps,
  type UserWriteDatabase,
  type UserWriteOperation,
  type UserWriteRefusal,
  type UserWriteResult,
  type UserWriteUser,
} from './user-write-steps';

/**
 * The change job type of the user import (S5 design sections 5, 7, 8, 9, 12, and 16). The type
 * `userImportApply` runs one validated import plan: one request holds all changes of one user, so
 * each user has one outcome.
 *
 * A 2xx write answer proves nothing, so each sent user is read back and compared field by field.
 * A refused write settles that user Failed without a read. The type protects the connection
 * account and every status or unit change before each send, and writes the two cache functions of
 * migration 092 after the reads.
 */

/** The type key of the change job (S5 design section 16, row S5-W3). */
export const USER_IMPORT_APPLY_TYPE = 'userImportApply';

/** The Google calls and the cache of the change job. Tests pass doubles. */
export interface UserImportApplyJobDependencies {
  readonly database: UserWriteDatabase;
  readonly credential: Pick<CredentialCipher, 'open'>;
  readonly writer: Pick<GoogleUserWriter, 'writeImports'>;
  readonly reader: Pick<GoogleUserWriter, 'importReads'>;
  readonly cache: Pick<EntityCache, 'increment' | 'publish'>;
  readonly now?: () => Date;
  readonly writeTimeoutMilliseconds?: number;
  readonly readTimeoutMilliseconds?: number;
}

/** One parsed change row of the job, with everything its request compare needs. */
interface ImportUser extends UserWriteUser {
  readonly body: UserImportWriteBody;
  readonly requestedSchemas: UserCustomSchemas;
  readonly fields: readonly WorkField[];
  readonly categories: readonly string[];
  readonly changesStatus: boolean;
  readonly changesUnit: boolean;
  readonly suspended: boolean;
  readonly orgUnitPath: string;
  readonly destination: string | null;
}

/**
 * The fixed provider reason codes that an import result entry keeps. Any other provider text is
 * dropped from the event and from the final result map, so no submitted value reaches a file
 * (review round 1, R2).
 */
const IMPORT_REASONS: ReadonlySet<string> = new Set([
  'invalid',
  'forbidden',
  'notFound',
  'conflict',
  'conditionNotMet',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'backendError',
  'domainPolicy',
  'access_denied',
  'admin_policy_enforced',
  'unauthorized_client',
  'invalid_grant',
  'invalid_client',
  'deleted_client',
  'accessNotConfigured',
  'invalid_scope',
  'insufficientPermissions',
  'userNotFound',
  'orgUnitsNotSupported',
  'invalidField',
  'invalidQuery',
  'invalidSchema',
  'invalidUserKey',
  'invalidCustomer',
  'invalidProjection',
  'invalidAlt',
  'domainNotFound',
  'parse-failed',
  'page-limit',
  'quota-time-limit',
  'missing-part',
  'network',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'network-failure',
  'scope-mismatch',
  'permission-denied',
  'quota',
  'provider-unavailable',
  'invalid-response',
  'wrong-customer',
  'request-failed',
  'key-unavailable',
]);

/** Keep one provider reason only when it is a fixed known code. */
function safeImportReason(reason: string | null): string | null {
  return reason !== null && IMPORT_REASONS.has(reason) ? reason : null;
}

/** Drop arbitrary provider text from one part failure. */
function safeImportFailure(failure: BatchFailure): BatchFailure {
  const reason = safeImportReason(failure.reason);
  return reason === failure.reason ? failure : { ...failure, reason };
}

/** Drop arbitrary provider text from one write answer event. */
function safeImportEvent(
  event: BatchResponseEvent<string>,
): BatchResponseEvent<string> {
  const { outcome } = event;
  if (outcome.kind === 'success') return event;
  const failure = safeImportFailure(outcome.failure);
  if (failure === outcome.failure) return event;
  if (outcome.kind === 'retry')
    return { ...event, outcome: { ...outcome, failure } };
  return { ...event, outcome: { ...outcome, failure } };
}

/** Parse the job options that the change job needs. The text is fixed and holds no value. */
function importOptionsOf(
  raw: Readonly<Record<string, unknown>>,
): UserImportApplyJobOptions {
  const parsed = userImportApplyJobOptionsSchema.safeParse(raw);
  if (!parsed.success) throw new Error('The import job options are invalid.');
  return parsed.data;
}

/** One attribute key of the change job, split into its two names. */
function attributeNames(attribute: string): {
  schemaName: string;
  fieldName: string;
} {
  const key = attribute.slice('attr:'.length);
  const dot = key.indexOf('.');
  return { schemaName: key.slice(0, dot), fieldName: key.slice(dot + 1) };
}

/** Parse one item and certify that each attribute change names a field of the options. */
function importEntryOf(
  item: JobItem,
  options: UserImportApplyJobOptions,
): { userId: string; entry: UserImportJobEntry } {
  const parsed = userImportJobItemSchema.safeParse(item);
  if (!parsed.success) throw new Error('The import job item is invalid.');
  const [userId, entry] = Object.entries(parsed.data)[0];
  for (const change of entry.changes) {
    if (change.type !== 'attribute') continue;
    const { schemaName, fieldName } = attributeNames(change.attribute);
    const found = options.fields.some(
      (field) =>
        field.schemaName === schemaName && field.fieldName === fieldName,
    );
    if (!found)
      throw new Error('The import job attribute change has no field.');
  }
  return { userId, entry };
}

/** The item actions of `userImportApply` (S5 design section 9). */
function importItemActions(
  item: JobItem,
  raw: Readonly<Record<string, unknown>>,
): JobItemScope {
  const options = importOptionsOf(raw);
  const { entry } = importEntryOf(item, options);
  const unit = entry.changes.find((change) => change.type === 'org-unit');
  return {
    entity: 'user',
    actions: ['users:write', 'users:bulk-actions'],
    ...(unit === undefined ? {} : { destination: unit.newValue }),
  };
}

/** The request of one user, with the body of its changed fields only. */
function importUserOf(
  item: JobItem,
  ordinal: number,
  options: UserImportApplyJobOptions,
): ImportUser {
  const { userId, entry } = importEntryOf(item, options);
  const changes: readonly UserImportJobChange[] = entry.changes;
  let changesStatus = false;
  let changesUnit = false;
  let suspended = false;
  let orgUnitPath = '';
  let destination: string | null = null;
  const attributes: CustomSchemaValue[] = [];
  for (const change of changes) {
    if (change.type === 'status') {
      changesStatus = true;
      suspended = change.newValue === 'suspended';
    } else if (change.type === 'org-unit') {
      changesUnit = true;
      orgUnitPath = change.newValue;
      destination = change.newValue;
    } else {
      const { schemaName, fieldName } = attributeNames(change.attribute);
      attributes.push({
        schemaName,
        fieldName,
        value: change.newValue,
      });
    }
  }
  let requestedSchemas: UserCustomSchemas;
  try {
    requestedSchemas = customSchemasOf(attributes);
  } catch {
    throw new Error('The import job request is invalid.');
  }
  const rawBody: Record<string, unknown> = {};
  if (changesStatus) rawBody['suspended'] = suspended;
  if (changesUnit) rawBody['orgUnitPath'] = orgUnitPath;
  if (attributes.length > 0) rawBody['customSchemas'] = requestedSchemas;
  const parsedBody = userImportWriteBodySchema.safeParse(rawBody);
  if (!parsedBody.success)
    throw new Error('The import job request is invalid.');
  const body = parsedBody.data;
  // Certify that each field survived parsing with its requested value.
  if (changesStatus && body.suspended !== suspended)
    throw new Error('The import job request is invalid.');
  if (changesUnit && body.orgUnitPath !== orgUnitPath)
    throw new Error('The import job request is invalid.');
  if (attributes.length > 0) {
    const schemas = body.customSchemas;
    for (const row of attributes) {
      const schema = ownValue(schemas ?? {}, row.schemaName);
      const value =
        schema !== null && typeof schema === 'object' && !Array.isArray(schema)
          ? ownValue(schema as Record<string, unknown>, row.fieldName)
          : undefined;
      if (value === undefined || !sameJson(value, row.value))
        throw new Error('The import job request is invalid.');
    }
  }
  const categories = [
    ...new Set(attributes.map((row) => row.schemaName)),
  ].sort();
  const fields: WorkField[] = options.fields.map((field) => ({
    schemaName: field.schemaName,
    fieldName: field.fieldName,
    fieldType: field.fieldType,
    multiValued: field.multiValued,
  }));
  return {
    ordinal,
    userId,
    primaryEmail: entry.primaryEmail,
    body,
    requestedSchemas,
    fields,
    categories,
    changesStatus,
    changesUnit,
    suspended,
    orgUnitPath,
    destination,
  };
}

/** True when the read shows the new value of each changed field. */
function importHolds(user: ImportUser, read: UserImportRead): boolean {
  if (user.changesStatus && read.suspended !== user.suspended) return false;
  if (user.changesUnit && read.orgUnitPath !== user.orgUnitPath) return false;
  if (user.categories.length > 0) {
    if (changedValues(user.requestedSchemas, read.customSchemas, user.fields))
      return false;
    if (!provenValues(user.requestedSchemas, read.customSchemas, user.fields))
      return false;
  }
  return true;
}

/** The observed state of a match: the account columns and each changed category in full. */
function importObserved(
  user: ImportUser,
  read: UserImportRead,
): Record<string, unknown> {
  const observed: Record<string, unknown> = {};
  if (user.changesStatus || user.changesUnit) {
    observed['suspended'] = read.suspended;
    observed['suspensionReason'] = read.suspensionReason;
    observed['orgUnitPath'] = read.orgUnitPath;
  }
  if (user.categories.length > 0) {
    const schemas: Record<string, unknown> = {};
    for (const category of user.categories) {
      const found = ownValue(read.customSchemas, category);
      const content =
        found !== null && typeof found === 'object' && !Array.isArray(found)
          ? found
          : {};
      setOwn(schemas, category, content);
    }
    observed['customSchemas'] = schemas;
  }
  return observed;
}

/**
 * The memory of the last step: a success keeps its outcome, its read time, and its proof. The read
 * values stay in the batch files of `verifyApiData`, so `results.json` holds no attribute value.
 */
export function keepImportItem(item: JobItem): JobItem {
  const [userId, raw] = Object.entries(item)[0];
  const value =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    [userId]: {
      outcome: value['outcome'],
      observedAt: value['observedAt'],
      verifiedBy: value['verifiedBy'],
    },
  };
}

/** The change job type definition (S5 design section 16, row S5-W3). */
export function userImportApplyJobTypes(
  dependencies: UserImportApplyJobDependencies,
): JobTypeDefinition[] {
  const operation: UserWriteOperation<
    ImportUser,
    UserImportApplyJobOptions,
    string,
    UserImportRead
  > = {
    options: importOptionsOf,
    request: importUserOf,
    refuse: async (requests, context) => {
      const guarded = requests.filter(
        (request) => request.changesStatus || request.changesUnit,
      );
      if (guarded.length === 0) return new Map<string, UserWriteRefusal>();
      return await refuseUserProtection(
        dependencies.database,
        guarded,
        context,
      );
    },
    // Leave `answerProves` out: a 2xx answer settles Unknown and the read-back decides.
    compare: (user, observed, _options, verifiedBy): UserWriteResult => {
      const read = observed as UserImportRead;
      const base = {
        ordinal: user.ordinal,
        reason: null,
        googleStatus: 200,
        googleReason: null,
        verifiedBy,
      };
      if (!importHolds(user, read))
        return {
          ...base,
          outcome: 'unknown',
          failure: 'invalid-response',
          observed: null,
        };
      return {
        ...base,
        outcome: 'succeeded',
        failure: null,
        observed: importObserved(user, read),
      };
    },
    cacheWrite: async (success, context) => {
      const accounts: Record<string, unknown>[] = [];
      const attributes: Record<string, unknown>[] = [];
      for (const entry of success) {
        const userId = entityIdOf(entry);
        const value = entry[userId] ?? {};
        const observed = value['observed'];
        if (
          observed === null ||
          typeof observed !== 'object' ||
          Array.isArray(observed)
        )
          throw new Error('The import job cache entry holds no observation.');
        const committed = observed as Record<string, unknown>;
        const observedAt = value['observedAt'];
        const at =
          typeof observedAt === 'string' &&
          Number.isFinite(Date.parse(observedAt))
            ? observedAt
            : (dependencies.now?.() ?? new Date()).toISOString();
        if (
          Object.hasOwn(committed, 'suspended') ||
          Object.hasOwn(committed, 'orgUnitPath')
        ) {
          const { suspended, suspensionReason, orgUnitPath } = committed;
          if (
            typeof suspended !== 'boolean' ||
            typeof orgUnitPath !== 'string' ||
            (suspensionReason !== null && typeof suspensionReason !== 'string')
          )
            throw new Error(
              'The import job cache entry holds no account observation.',
            );
          accounts.push({
            userId,
            observedAt: at,
            suspended,
            suspensionReason,
            orgUnitPath,
          });
        }
        if (Object.hasOwn(committed, 'customSchemas')) {
          const raw = committed['customSchemas'];
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error(
              'The import job cache entry holds no attribute observation.',
            );
          const covered = Object.keys(raw).sort();
          const kept: Record<string, unknown> = {};
          for (const category of covered) {
            const schema = ownValue(raw as Record<string, unknown>, category);
            if (
              schema !== null &&
              typeof schema === 'object' &&
              !Array.isArray(schema) &&
              Object.keys(schema).length > 0
            )
              setOwn(kept, category, schema);
          }
          attributes.push({
            userId,
            observed: kept,
            observedAt: at,
            covered,
          });
        }
      }
      const changed = new Set<string>();
      if (accounts.length > 0) {
        const answer = await dependencies.database.query(
          'SELECT cc.apply_user_account_job_values($1,$2,$3,$4::jsonb) AS result',
          [
            context.customerId,
            context.executionId,
            context.batch,
            JSON.stringify(accounts),
          ],
        );
        for (const id of changedUsers(answer, accounts.length)) changed.add(id);
      }
      if (attributes.length > 0) {
        const answer = await dependencies.database.query(
          'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
          [
            context.customerId,
            context.executionId,
            context.batch,
            JSON.stringify(attributes),
          ],
        );
        for (const id of changedUsers(answer, attributes.length))
          changed.add(id);
      }
      return [...changed];
    },
  };
  const steps = userWriteSteps(
    {
      database: dependencies.database,
      credential: dependencies.credential,
      writer: {
        send: async (credential, requests, signal, beforeSend, onResponse) => {
          const result = await dependencies.writer.writeImports(
            credential,
            requests.map(({ userId, body }) => ({ userId, body })),
            signal,
            beforeSend,
            async (event) => {
              await onResponse(safeImportEvent(event));
            },
          );
          let changed = false;
          const failed = new Map<string, BatchFailure>();
          for (const [userId, failure] of result.failed) {
            const safe = safeImportFailure(failure);
            if (safe !== failure) changed = true;
            failed.set(userId, safe);
          }
          return changed ? { succeeded: result.succeeded, failed } : result;
        },
      },
      reader: {
        mask: () => [
          'suspended',
          'suspensionReason',
          'orgUnitPath',
          'customSchemas',
        ],
        read: async (credential, userIds, _mask, signal) => {
          const reads = await dependencies.reader.importReads(
            credential,
            userIds,
            signal,
          );
          return { values: reads.values };
        },
      },
      cache: dependencies.cache,
      now: dependencies.now,
      writeTimeoutMilliseconds: dependencies.writeTimeoutMilliseconds,
      readTimeoutMilliseconds: dependencies.readTimeoutMilliseconds,
    },
    operation,
  );
  return [
    {
      type: USER_IMPORT_APPLY_TYPE,
      entityIndex: {},
      dataKey: 'users',
      itemActions: importItemActions,
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      pollStep: 'verifyApiData',
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      userWrite: true,
      keepItem: keepImportItem,
      handlers: {
        updateApiData: steps.updateApiData,
        verifyApiData: steps.verifyApiData,
        updateEntityCache: steps.updateEntityCache,
      },
      executionFailure: userWriteFailure,
    },
  ];
}
