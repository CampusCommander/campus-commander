import { z } from 'zod';
import type { OAuth2Client } from 'google-auth-library';
import {
  GOOGLE_CAPABILITIES,
  USER_ATTRIBUTE_CATEGORY_LIMIT,
  USER_ATTRIBUTE_FIELD_LIMIT,
  googleCustomerIdSchema,
  userAttributeCategoryObservationSchema,
  userAttributeFieldTypeSchema,
  userAttributeVisibilitySchema,
  userCustomSchemasSchema,
  userObservationSchema,
  type UserAttributeCategoryObservation,
  type UserAttributeFieldType,
  type UserAttributeVisibility,
  type UserCustomSchemas,
  type UserObservation,
} from '@campus/application-contracts';
import type { DelegatedCredential } from './credential';
import {
  BATCH_DEFAULTS,
  BatchServiceError,
  GoogleBatchService,
  type BatchFailure,
  type BatchOptions,
  type BatchRequest,
  type BatchResponseEvent,
  type BatchResult,
} from './batch';
import {
  GoogleConnectionError,
  failure,
  roleAssignmentPage,
  scopedClient,
} from './provider';
import { quotaWaitAfter, type QuotaWaitOptions } from './quota-wait';

const directory = 'https://admin.googleapis.com/admin/directory/v1';
export const batchEndpoint =
  'https://www.googleapis.com/batch/admin/directory_v1';
export const directoryPath = '/admin/directory/v1';
/** A full page of 500 users with values stays under this. */
const userPageLimit = 4 * 1024 * 1024;
/** 500 chatty users with long values stay under this. */
export const batchResponseLimit = 4 * 1024 * 1024;
const maximumPages = 10_000;
const batchLimit = 1000;
/** A section 6 reads 100 users per refresh batch. */
const userReadBatchSize = 100;
const tokenRenewalMilliseconds = 45 * 60_000;
/** The category read deadline of B section 9. */
const categoryDeadlineMilliseconds = 25_000;
/** Google reports a user that never signed in at the Unix epoch. */
const neverSignedIn = Date.parse('1970-01-01T00:00:00.000Z');

/** The user fields of A section 6, without the list wrapper. */
const userFields =
  'id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,suspensionReason,archived,lastLoginTime,creationTime,isEnrolledIn2Sv,isAdmin,isDelegatedAdmin,organizations(primary,department,title),aliases,customSchemas';
const userListFields = `nextPageToken,users(${userFields})`;
/** The category fields of B section 3, without the list wrapper. */
const categoryFields =
  'schemas(schemaId,schemaName,displayName,etag,fields(fieldId,fieldName,displayName,fieldType,multiValued,indexed,readAccessType,numericIndexingSpec(minValue,maxValue)))';

const userResource = z.object({
  id: z.string().min(1).max(128),
  primaryEmail: z.email().max(254),
  orgUnitPath: z.string().min(1).max(4096).startsWith('/'),
  name: z
    .object({
      givenName: z.string().max(256).optional(),
      familyName: z.string().max(256).optional(),
      fullName: z.string().max(4096).optional(),
    })
    .optional(),
  suspended: z.boolean().optional(),
  suspensionReason: z.string().max(4096).optional(),
  archived: z.boolean().optional(),
  lastLoginTime: z.string().max(64).optional(),
  creationTime: z.string().max(64).optional(),
  isEnrolledIn2Sv: z.boolean().optional(),
  isAdmin: z.boolean().optional(),
  isDelegatedAdmin: z.boolean().optional(),
  aliases: z.array(z.email().max(254)).max(1000).optional(),
  organizations: z
    .array(
      z.object({
        primary: z.boolean().optional(),
        department: z.string().max(4096).optional(),
        title: z.string().max(4096).optional(),
      }),
    )
    .max(1000)
    .optional(),
  customSchemas: userCustomSchemasSchema.optional(),
});
type DirectoryUser = z.infer<typeof userResource>;

const userPage = z.object({
  nextPageToken: z.string().min(1).max(4096).optional(),
  users: z.array(userResource).max(500).optional(),
});

const categoryFieldResource = z.object({
  fieldId: z.string().min(1).max(200),
  fieldName: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  fieldType: userAttributeFieldTypeSchema,
  multiValued: z.boolean().optional(),
  indexed: z.boolean().optional(),
  readAccessType: userAttributeVisibilitySchema.optional(),
  numericIndexingSpec: z
    .object({
      minValue: z.number().optional(),
      maxValue: z.number().optional(),
    })
    .optional(),
});
type CategoryResource = z.infer<typeof categoryResource>;

const categoryResource = z.object({
  schemaId: z.string().min(1).max(200),
  schemaName: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  etag: z.string().min(1).max(200),
  fields: z.array(categoryFieldResource).min(1).max(USER_ATTRIBUTE_FIELD_LIMIT),
});

const categoryPage = z.object({
  schemas: z
    .array(categoryResource)
    .max(USER_ATTRIBUTE_CATEGORY_LIMIT)
    .optional(),
});

/** The category names of a `customFieldMask` (B section 5, B section 7.2). */
const valueMaskSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,200}$/))
  .min(1)
  .max(USER_ATTRIBUTE_CATEGORY_LIMIT);

/** A masked `users.get` answer. A user without values omits the key. */
const userValuesResource = z.object({
  customSchemas: userCustomSchemasSchema.optional(),
});

/** The values that a masked `users.get` answer holds (B section 8.4). */
function userValuesAnswer(body: unknown): UserCustomSchemas {
  return userValuesResource.parse(body).customSchemas ?? {};
}

/** The masked answers of one read-back, one part for each user. */
export interface UserReads<T> {
  values: Map<string, T>;
  missing: string[];
  failed: Map<string, BatchFailure>;
}

/** The account state of one Google user (S4 design section 9). */
const userAccountResource = z.object({
  id: z.string().min(1).max(128),
  suspended: z.boolean(),
  suspensionReason: z.string().max(4096).optional(),
  orgUnitPath: z.string().min(1).max(4096).startsWith('/'),
  changePasswordAtNextLogin: z.boolean().optional(),
});

/** The account state that one write answer holds. */
export interface UserAccountAnswer {
  userId: string;
  suspended: boolean;
  suspensionReason: string | null;
  orgUnitPath: string;
  /** Null when Google answers without the flag. */
  changePasswordAtNextLogin: boolean | null;
}

/** The masked account state of one read-back. A field outside the mask is absent. */
export type UserAccountRead = Partial<Omit<UserAccountAnswer, 'userId'>>;

/**
 * Read the account state of one write answer. An answer without the ID, `suspended`, or
 * `orgUnitPath` fails its part. A missing `suspended` never reads as false here, as it does in
 * `userObservation`.
 */
function accountAnswer(body: unknown): UserAccountAnswer {
  const user = userAccountResource.parse(body);
  return {
    userId: user.id,
    suspended: user.suspended,
    suspensionReason: blank(user.suspensionReason),
    orgUnitPath: user.orgUnitPath,
    changePasswordAtNextLogin: user.changePasswordAtNextLogin ?? null,
  };
}

/** The account fields that a read-back can mask. */
const userAccountMaskSchema = z
  .array(
    z.enum([
      'suspended',
      'suspensionReason',
      'orgUnitPath',
      'changePasswordAtNextLogin',
    ]),
  )
  .min(1);

/**
 * Read the masked fields of one user. A masked field that the answer omits proves nothing, so the
 * part fails. Google omits the reason of a user that holds none, so a missing reason is null.
 */
function accountReadAnswer(
  body: unknown,
  mask: z.infer<typeof userAccountMaskSchema>,
): UserAccountRead {
  const user = userAccountResource.partial().parse(body);
  return Object.fromEntries(
    mask.map((field) => {
      const value =
        field === 'suspensionReason'
          ? blank(user.suspensionReason)
          : user[field];
      if (value === undefined)
        throw new GoogleConnectionError('invalid-response');
      return [field, value];
    }),
  );
}

/** The `customFieldMask` of one read. The mask repeats no name, so one category reads once. */
function maskOf(names: readonly string[]): string {
  return [
    ...new Set(valueMaskSchema.parse(names.map((name) => name.trim()))),
  ].join(',');
}

/**
 * The users of one import read request (S5 design section 7). `batchResponseLimit` ends a larger
 * answer, and then no user of that request has an answer. So each user has 83,886 bytes. That
 * holds 100 attributes of 500 one-byte characters, or one list of 150 such values.
 */
const IMPORT_READ_USERS = 50;

/**
 * The rounds of an import read with more than one request. Each request with an open user has one
 * turn in each round, so no request takes the time of another one. The first round repeats nothing.
 * In each later round a request leaves again, and then it repeats each kind of fault once, after at
 * most this wait in milliseconds. A longer `Retry-After` does not extend the wait.
 */
const IMPORT_READ_WAITS: readonly number[] = [
  0, 1_000, 2_000, 4_000, 8_000, 16_000,
];

/** The state of one user that an import read-back shows (S5 design section 7). */
export interface UserImportRead {
  suspended: boolean;
  suspensionReason: string | null;
  orgUnitPath: string;
  /** Every attribute value of the user. */
  customSchemas: UserCustomSchemas;
}

const userImportResource = userAccountResource
  .pick({ suspended: true, suspensionReason: true, orgUnitPath: true })
  .extend({ customSchemas: userCustomSchemasSchema.optional() });

/**
 * Read the state of one user. An answer without `suspended` or `orgUnitPath` proves nothing, so
 * the part fails. Google omits the reason of an active user and the attributes of a user without a
 * value.
 */
function importReadAnswer(body: unknown): UserImportRead {
  const user = userImportResource.parse(body);
  return {
    suspended: user.suspended,
    suspensionReason: blank(user.suspensionReason),
    orgUnitPath: user.orgUnitPath,
    customSchemas: user.customSchemas ?? {},
  };
}

/**
 * The part ID of every masked user read. One read is one part, so every call
 * holds this one ID (B section 7.2).
 */
export const USER_VALUES_PART_ID = 'values';

export function scopeFor(
  id:
    | 'user-inventory'
    | 'user-schemas'
    | 'user-schema-changes'
    | 'user-changes'
    | 'user-sign-out'
    | 'user-role-read',
): string {
  return GOOGLE_CAPABILITIES.find((capability) => capability.id === id)!.scope;
}

function blank(value: string | undefined): string | null {
  return value === undefined || value.trim() === '' ? null : value;
}

function instant(value: string | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** The last sign-in of a user. A user that never signed in keeps no time. */
export function lastLoginTime(value: string | undefined): string | null {
  const time = instant(value);
  return time !== null && Date.parse(time) === neverSignedIn ? null : time;
}

/** The department and title come from the primary organization, else the first. */
function primaryOrganization(organizations: DirectoryUser['organizations']) {
  return (
    organizations?.find((organization) => organization.primary === true) ??
    organizations?.[0]
  );
}

/** Map one Google user resource to the observation that the cache stores (A section 7). */
export function userObservation(user: DirectoryUser): UserObservation {
  const organization = primaryOrganization(user.organizations);
  return userObservationSchema.parse({
    userId: user.id,
    primaryEmail: user.primaryEmail,
    orgUnitPath: user.orgUnitPath,
    givenName: blank(user.name?.givenName),
    familyName: blank(user.name?.familyName),
    fullName: blank(user.name?.fullName),
    suspended: user.suspended ?? false,
    suspensionReason: blank(user.suspensionReason),
    archived: user.archived ?? false,
    lastLoginTime: lastLoginTime(user.lastLoginTime),
    creationTime: instant(user.creationTime),
    twoStepEnrolled: user.isEnrolledIn2Sv ?? false,
    // A missing admin flag reads false, as a missing 2-step flag does.
    isAdmin: user.isAdmin ?? false,
    isDelegatedAdmin: user.isDelegatedAdmin ?? false,
    department: blank(organization?.department),
    title: blank(organization?.title),
    aliases: user.aliases ?? [],
    // The raw object is stored unchanged, so document B reads the Google form.
    customSchemas: user.customSchemas ?? {},
  });
}

/** Map one Google schema resource to the category observation that the cache stores. */
export function categoryObservation(
  category: CategoryResource,
): UserAttributeCategoryObservation {
  return userAttributeCategoryObservationSchema.parse({
    schemaId: category.schemaId,
    schemaName: category.schemaName,
    displayName: category.displayName,
    etag: category.etag,
    fields: category.fields.map((field) => ({
      fieldId: field.fieldId,
      fieldName: field.fieldName,
      displayName: field.displayName,
      fieldType: field.fieldType,
      // Google applies these defaults to a field that names none (B section 3).
      multiValued: field.multiValued ?? false,
      indexed: field.indexed ?? true,
      readAccessType: field.readAccessType ?? 'ALL_DOMAIN_USERS',
      numericIndexingSpec: field.numericIndexingSpec
        ? {
            minValue: field.numericIndexingSpec.minValue ?? null,
            maxValue: field.numericIndexingSpec.maxValue ?? null,
          }
        : null,
    })),
  });
}

const quotaBackoff = (attempt: number) =>
  Math.min(60_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 500);

/** Wait for a quota backoff. An abort ends the wait with the quota failure. */
async function quotaSleep(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) throw new GoogleConnectionError('quota');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(new GoogleConnectionError('quota'));
    };
    signal.addEventListener('abort', abort, { once: true });
    timer.unref();
  });
}

/** Map a final batch failure to the existing failure vocabulary. */
export function batchFailure(failed: BatchFailure): GoogleConnectionError {
  if (failed.kind === 'quota') return new GoogleConnectionError('quota');
  if (failed.kind === 'invalid-response')
    return new GoogleConnectionError('invalid-response');
  if (failed.kind === 'aborted' || failed.status === 0)
    return new GoogleConnectionError('network-failure');
  return failure({ response: { status: failed.status, data: failed.body } });
}

/** The client and its issue time of one paged read. */
interface PageSession {
  client: OAuth2Client | undefined;
  issuedAt: number;
}

export interface GoogleUserReaderOptions {
  batch?: GoogleBatchService;
  sleep?(milliseconds: number, signal: AbortSignal): Promise<void>;
  backoff?(attempt: number): number;
  /** The clock of the quota wait. Defaults to `Date.now`. */
  now?(): number;
  /** A number from 0 up to 1, for the quota jitter. Defaults to `Math.random`. */
  random?(): number;
}

/**
 * Read users and custom attribute categories with one exact-scope token per capability.
 * Every Google call is a direct read or a batch part of A section 6.
 */
export class GoogleUserReader {
  private readonly sleep: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly backoff: (attempt: number) => number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly batch: GoogleBatchService;

  constructor(options: GoogleUserReaderOptions = {}) {
    this.sleep = options.sleep ?? quotaSleep;
    this.backoff = options.backoff ?? quotaBackoff;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.batch = options.batch ?? new GoogleBatchService();
  }

  /**
   * Read one page from its token. Without quota options a quota answer retries the same page up
   * to 25 times. With them the page follows Retry-After and stops at the Quota wait limit (FSQA),
   * and a loaded page ends the stall.
   */
  private async readPage<T>(
    session: PageSession,
    credential: DelegatedCredential,
    scope: string,
    signal: AbortSignal,
    limit: number | undefined,
    load: (
      client: OAuth2Client,
      pageToken: string | undefined,
    ) => Promise<{
      items: T[];
      nextPageToken: string | undefined;
    }>,
    pageToken: string | undefined,
    quota?: QuotaWaitOptions,
  ): Promise<{ items: T[]; nextPageToken: string | undefined }> {
    // A loaded page stops the stall clock, so every page starts without one.
    let stalledAt: number | null = null;
    for (let attempt = 0; ; attempt++) {
      if (
        session.client === undefined ||
        Date.now() - session.issuedAt > tokenRenewalMilliseconds
      ) {
        session.client = await scopedClient(credential, scope, signal, limit);
        session.issuedAt = Date.now();
      }
      try {
        return await load(session.client, pageToken);
      } catch (error) {
        const classified = failure(error);
        if (classified.code !== 'quota') throw classified;
        if (quota === undefined) {
          if (attempt >= BATCH_DEFAULTS.maxQuotaRetries) throw classified;
          await this.sleep(this.backoff(attempt), signal);
          if (signal.aborted) throw new GoogleConnectionError('quota');
          continue;
        }
        const wait = quotaWaitAfter(
          error,
          { stalledAt, attempts: attempt + 1 },
          { now: this.now, random: this.random },
          quota,
        );
        if (wait === null) throw new GoogleConnectionError('quota');
        stalledAt = wait.stalledAt;
        await this.sleep(wait.delayMs, signal);
        if (signal.aborted) throw new GoogleConnectionError('quota');
      }
    }
  }

  /** Follow page tokens, one page at a time. */
  private async *pages<T>(
    credential: DelegatedCredential,
    scope: string,
    signal: AbortSignal,
    limit: number | undefined,
    load: (
      client: OAuth2Client,
      pageToken: string | undefined,
    ) => Promise<{
      items: T[];
      nextPageToken: string | undefined;
    }>,
    quota?: QuotaWaitOptions,
  ): AsyncGenerator<T[]> {
    const session: PageSession = { client: undefined, issuedAt: 0 };
    let pageToken: string | undefined;
    for (let page = 0; page < maximumPages; page++) {
      const result = await this.readPage(
        session,
        credential,
        scope,
        signal,
        limit,
        load,
        pageToken,
        quota,
      );
      yield result.items;
      if (!result.nextPageToken) return;
      pageToken = result.nextPageToken;
    }
    throw new GoogleConnectionError('invalid-response');
  }

  /**
   * Read every user of the customer with `projection=full`, 500 users a page (A section 6).
   * The pager stops after 10,000 pages.
   */
  userPages(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): AsyncGenerator<UserObservation[]> {
    googleCustomerIdSchema.parse(customerId);
    return this.pages(
      credential,
      scopeFor('user-inventory'),
      signal,
      userPageLimit,
      this.userLoader(customerId),
      quota,
    );
  }

  /**
   * Read one user page from its token (design 7.2 `listFromApi`). The listing step stores the
   * token with its round file, so a repeated call reads no written page again (guard G5).
   */
  async readUserPage(
    credential: DelegatedCredential,
    customerId: string,
    pageToken: string | undefined,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): Promise<{ items: UserObservation[]; nextPageToken: string | undefined }> {
    googleCustomerIdSchema.parse(customerId);
    return await this.readPage(
      { client: undefined, issuedAt: 0 },
      credential,
      scopeFor('user-inventory'),
      signal,
      userPageLimit,
      this.userLoader(customerId),
      pageToken,
      quota,
    );
  }

  private userLoader(customerId: string) {
    return async (client: OAuth2Client, pageToken: string | undefined) => {
      const data = userPage.parse(
        (
          await client.request({
            url: `${directory}/users`,
            method: 'GET',
            params: {
              customer: customerId,
              projection: 'full',
              maxResults: 500,
              fields: userListFields,
              ...(pageToken ? { pageToken } : {}),
            },
          })
        ).data,
      );
      return {
        items: (data.users ?? []).map(userObservation),
        nextPageToken: data.nextPageToken,
      };
    };
  }

  /**
   * True when the user holds a Google administrator role, also a role through a group (S4 design
   * section 6). An item on any page is a role. Google can answer an empty page before the last
   * one, so only a complete read without an item answers false. Every failure throws, because the
   * caller reads false as the permission to write. The caller gives the deadline through `signal`.
   */
  async holdsAdminRole(
    credential: DelegatedCredential,
    customerId: string,
    userId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    googleCustomerIdSchema.parse(customerId);
    const userKey = z.string().min(1).max(128).parse(userId);
    const pages = this.pages(
      credential,
      scopeFor('user-role-read'),
      signal,
      undefined,
      async (client, pageToken) => {
        const data = roleAssignmentPage.parse(
          (
            await client.request({
              url: `${directory}/customer/${customerId}/roleassignments`,
              method: 'GET',
              params: {
                userKey,
                includeIndirectRoleAssignments: true,
                ...(pageToken ? { pageToken } : {}),
              },
            })
          ).data,
        );
        return { items: data.items ?? [], nextPageToken: data.nextPageToken };
      },
    );
    for await (const items of pages) {
      if (items.length > 0) return true;
      if (signal.aborted) throw new GoogleConnectionError('network-failure');
    }
    return false;
  }

  /**
   * One `users.get` part per user through the batch service, with `projection=full`
   * (A section 6). A 404 names a removed user. Quota and server errors retry per part.
   * `onRound` runs after each multipart round, so the caller can extend its claim.
   */
  async users(
    credential: DelegatedCredential,
    customerId: string,
    userIds: readonly string[],
    signal: AbortSignal,
    onRound?: () => Promise<void>,
  ): Promise<{ users: UserObservation[]; missing: string[] }> {
    googleCustomerIdSchema.parse(customerId);
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return { users: [], missing: [] };
    if (ids.length > batchLimit)
      throw new GoogleConnectionError('invalid-response');
    const mint: { failure?: GoogleConnectionError } = {};
    let result;
    try {
      result = await this.batch.execute({
        batchUrl: batchEndpoint,
        requests: ids.map((id) => ({
          id,
          method: 'GET' as const,
          path: `${directoryPath}/users/${encodeURIComponent(id)}`,
          query: { projection: 'full', fields: userFields },
        })),
        parse: (body) => userObservation(userResource.parse(body)),
        options: { batchSize: userReadBatchSize },
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor('user-inventory'),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
        ...(onRound ? { onBatch: onRound } : {}),
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    if (mint.failure) throw mint.failure;
    const users: UserObservation[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const pages = result.succeeded.get(id);
      if (pages) {
        users.push(...pages);
        continue;
      }
      const failed = result.failed.get(id);
      if (failed?.kind === 'not-found') missing.push(id);
      else if (failed) throw batchFailure(failed);
    }
    return { users, missing };
  }

  /**
   * One `users.get` part with `projection=custom` and a `customFieldMask`, with the
   * read-only user scope (B section 7.2, B section 8.4). The answer holds the values
   * of the named categories. A 404 returns null. Every other failure throws, so a
   * mask that Google refuses never reads as an empty value set (C10).
   */
  async userValues(
    credential: DelegatedCredential,
    userId: string,
    customFieldMask: readonly string[],
    signal: AbortSignal,
  ): Promise<UserCustomSchemas | null> {
    const id = USER_VALUES_PART_ID;
    // The mask repeats no name, so one category reads once.
    const mask = maskOf(customFieldMask);
    const mint: { failure?: GoogleConnectionError } = {};
    let result: BatchResult<UserCustomSchemas>;
    try {
      result = await this.batch.execute({
        batchUrl: batchEndpoint,
        requests: [
          {
            id,
            method: 'GET' as const,
            path: `${directoryPath}/users/${encodeURIComponent(userId)}`,
            query: { projection: 'custom', customFieldMask: mask },
          },
        ],
        parse: userValuesAnswer,
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor('user-inventory'),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    if (mint.failure && !signal.aborted) throw mint.failure;
    const pages = result.succeeded.get(id);
    if (pages) return pages[pages.length - 1];
    const failed = result.failed.get(id);
    if (failed?.kind === 'not-found') return null;
    if (failed) throw batchFailure(failed);
    throw new GoogleConnectionError('invalid-response');
  }

  /** One masked `users.get` part for each user of a read-back (B section 7.3). */
  async valueReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    customFieldMask: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserCustomSchemas>> {
    return await this.maskedReads(
      credential,
      userIds,
      () => ({
        projection: 'custom',
        customFieldMask: maskOf(customFieldMask),
      }),
      userValuesAnswer,
      signal,
    );
  }

  /**
   * One `users.get` part with a `fields` mask for each user of an account read-back (S4 design
   * section 9). A part whose answer omits a masked field fails, because it proves nothing.
   */
  async accountReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    fields: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserAccountRead>> {
    const mask = userAccountMaskSchema.parse(fields);
    return await this.maskedReads(
      credential,
      userIds,
      () => ({ fields: mask.join(',') }),
      (body) => accountReadAnswer(body, mask),
      signal,
    );
  }

  /**
   * The status, the unit, and every attribute of each user of an import read-back (S5 design
   * section 7). The query names no category, because a mask with a removed category answers 400
   * (C10).
   */
  async importReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserImportRead>> {
    return await this.readsInTurns(
      credential,
      userIds,
      {
        projection: 'full',
        fields: 'suspended,suspensionReason,orgUnitPath,customSchemas',
      },
      importReadAnswer,
      signal,
    );
  }

  /**
   * Every field that the cache holds of each user, for the refresh of a user import (S5 design
   * section 6). `users` ends at the first user that Google refuses. Here that user fails alone.
   */
  async userStates(
    credential: DelegatedCredential,
    userIds: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserObservation>> {
    return await this.readsInTurns(
      credential,
      userIds,
      { projection: 'full', fields: userFields },
      (body) => userObservation(userResource.parse(body)),
      signal,
    );
  }

  /**
   * One request holds 50 users, one request after the other. Each user has its first request
   * before any repeat leaves. A repeat holds only users of one first request, and the requests take
   * turns (see `IMPORT_READ_WAITS`). So a lasting fault or a large answer hides no user of another
   * request. The last request with an open user keeps every repeat of the batch service.
   *
   * An answer above the response limit fails the users of its own request (see `turnRequest`), and
   * each other thrown fault ends the read. After an abort the finished requests keep their answers,
   * and no later request leaves.
   */
  private async readsInTurns<T>(
    credential: DelegatedCredential,
    userIds: readonly string[],
    query: NonNullable<BatchRequest['query']>,
    parse: (body: unknown) => T,
    signal: AbortSignal,
  ): Promise<UserReads<T>> {
    // `maskedReads` sees 50 users at a time, so it cannot check the whole list.
    if (userIds.length > batchLimit || new Set(userIds).size !== userIds.length)
      throw new GoogleConnectionError('invalid-response');
    const values = new Map<string, T>();
    const missing: string[] = [];
    const failed = new Map<string, BatchFailure>();
    /** The users without an answer yet, by request. */
    let open: (readonly string[])[] = [];
    for (let start = 0; start < userIds.length; start += IMPORT_READ_USERS)
      open.push(userIds.slice(start, start + IMPORT_READ_USERS));
    const ask = async (options?: Partial<BatchOptions>) => {
      const next: string[][] = [];
      for (const users of open) {
        const read = await this.turnRequest(
          credential,
          users,
          query,
          parse,
          signal,
          options,
        );
        for (const [userId, value] of read.values) values.set(userId, value);
        missing.push(...read.missing);
        const faults: string[] = [];
        for (const [userId, part] of read.failed)
          if (options && ['quota', 'transient'].includes(part.kind))
            faults.push(userId);
          else failed.set(userId, part);
        if (faults.length > 0) next.push(faults);
      }
      open = next;
    };
    for (const wait of IMPORT_READ_WAITS) {
      if (open.length < 2) break;
      const repeats = wait > 0 ? 1 : 0;
      await ask({
        maxQuotaRetries: repeats,
        maxTransientRetries: repeats,
        initialDelayMs: wait,
        maxDelayMs: wait,
      });
    }
    await ask();
    return { values, missing, failed };
  }

  /**
   * One request of `readsInTurns`. An answer above the response limit fails each of its users, in
   * one of two ways. When the answer declares a length above the limit, the call throws
   * `invalid-response`, and no repeat leaves. In a chunked or a gzip answer, the client counts the
   * bytes, and the batch service sees a request without an answer. Then each user fails as a server
   * fault with status 0, and the caller repeats it.
   */
  private async turnRequest<T>(
    credential: DelegatedCredential,
    userIds: readonly string[],
    query: NonNullable<BatchRequest['query']>,
    parse: (body: unknown) => T,
    signal: AbortSignal,
    options?: Partial<BatchOptions>,
  ): Promise<UserReads<T>> {
    try {
      return await this.maskedReads(
        credential,
        userIds,
        () => query,
        parse,
        signal,
        options,
      );
    } catch (error) {
      if (
        !(error instanceof GoogleConnectionError) ||
        error.code !== 'invalid-response'
      )
        throw error;
      const failure: BatchFailure = {
        kind: 'invalid-response',
        status: 200,
        reason: null,
        attempts: { quota: 0, transient: 0 },
        body: null,
      };
      return {
        values: new Map(),
        missing: [],
        failed: new Map(userIds.map((userId) => [userId, failure])),
      };
    }
  }

  /** One `users.get` part for each user of a read-back, with the read-only user scope. */
  private async maskedReads<T>(
    credential: DelegatedCredential,
    userIds: readonly string[],
    query: () => NonNullable<BatchRequest['query']>,
    parse: (body: unknown) => T,
    signal: AbortSignal,
    options?: Partial<BatchOptions>,
  ): Promise<UserReads<T>> {
    if (userIds.length === 0)
      return { values: new Map(), missing: [], failed: new Map() };
    if (userIds.length > batchLimit)
      throw new GoogleConnectionError('invalid-response');
    const seen = new Set<string>();
    const requests = userIds.map((userId) => {
      const id = z.string().min(1).max(128).parse(userId);
      // One part for each user, so one answer maps to one user.
      if (seen.has(id)) throw new GoogleConnectionError('invalid-response');
      seen.add(id);
      return {
        id,
        method: 'GET' as const,
        path: `${directoryPath}/users/${encodeURIComponent(id)}`,
        query: query(),
      };
    });
    const mint: { failure?: GoogleConnectionError } = {};
    let result: BatchResult<T>;
    try {
      result = await this.batch.execute<T>({
        batchUrl: batchEndpoint,
        requests,
        parse,
        options,
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor('user-inventory'),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    if (mint.failure && !signal.aborted) throw mint.failure;
    const values = new Map<string, T>();
    const missing: string[] = [];
    const failed = new Map<string, BatchFailure>();
    for (const id of userIds) {
      const pages = result.succeeded.get(id);
      if (pages !== undefined && pages.length > 0) {
        values.set(id, pages[pages.length - 1]);
        continue;
      }
      const part = result.failed.get(id);
      if (part?.kind === 'not-found') missing.push(id);
      else if (part !== undefined) failed.set(id, part);
    }
    return { values, missing, failed };
  }

  /**
   * Read every custom attribute category in one direct GET (B section 9).
   * The read carries the 25-second deadline of that section.
   */
  async categories(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
  ): Promise<UserAttributeCategoryObservation[]> {
    googleCustomerIdSchema.parse(customerId);
    signal = AbortSignal.any([
      signal,
      AbortSignal.timeout(categoryDeadlineMilliseconds),
    ]);
    const client = await scopedClient(
      credential,
      scopeFor('user-schemas'),
      signal,
      userPageLimit,
    );
    try {
      const data = categoryPage.parse(
        (
          await client.request({
            url: `${directory}/customer/${customerId}/schemas`,
            method: 'GET',
            params: { fields: categoryFields },
          })
        ).data,
      );
      return (data.schemas ?? []).map(categoryObservation);
    } catch (error) {
      throw failure(error, 'read');
    }
  }

  /**
   * One `schemas.get` part. The `schemaId` stays opaque, so it travels as one
   * percent-encoded path segment (C8). A 404 returns null; quota retries the part.
   */
  async category(
    credential: DelegatedCredential,
    customerId: string,
    schemaId: string,
    signal: AbortSignal,
  ): Promise<UserAttributeCategoryObservation | null> {
    googleCustomerIdSchema.parse(customerId);
    const id = 'schema';
    const mint: { failure?: GoogleConnectionError } = {};
    let result: BatchResult<UserAttributeCategoryObservation>;
    try {
      result = await this.batch.execute({
        batchUrl: batchEndpoint,
        requests: [
          {
            id,
            method: 'GET' as const,
            path: `${directoryPath}/customer/${customerId}/schemas/${encodeURIComponent(schemaId)}`,
          },
        ],
        parse: (body) => categoryObservation(categoryResource.parse(body)),
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor('user-schemas'),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    if (mint.failure && !signal.aborted) throw mint.failure;
    const pages = result.succeeded.get(id);
    if (pages) return pages[pages.length - 1];
    const failed = result.failed.get(id);
    if (failed?.kind === 'not-found') return null;
    if (failed) throw batchFailure(failed);
    throw new GoogleConnectionError('invalid-response');
  }
}

/** One attribute of a category write body (B section 6.1). */
export interface CategoryWriteField {
  /** The Google field ID of a kept attribute. A new attribute carries none. */
  fieldId?: string;
  fieldName: string;
  displayName: string;
  fieldType: UserAttributeFieldType;
  multiValued?: boolean;
  indexed?: boolean;
  readAccessType?: UserAttributeVisibility;
  numericIndexingSpec?: {
    minValue: number | null;
    maxValue: number | null;
  } | null;
}

/** The complete category body that an insert or an update sends (B section 6.1). */
export interface CategoryWriteBody {
  schemaName: string;
  displayName: string;
  fields: readonly CategoryWriteField[];
}

const categoryWriteField = z.strictObject({
  fieldId: z.string().min(1).max(200).optional(),
  fieldName: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  fieldType: userAttributeFieldTypeSchema,
  multiValued: z.boolean().optional(),
  indexed: z.boolean().optional(),
  readAccessType: userAttributeVisibilitySchema.optional(),
  numericIndexingSpec: z
    .strictObject({
      minValue: z.number().nullable(),
      maxValue: z.number().nullable(),
    })
    .nullable()
    .optional(),
});

/** The body that a category write may hold. No other property leaves the process. */
export const categoryWriteBodySchema = z.strictObject({
  schemaName: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  fields: z.array(categoryWriteField).min(1).max(USER_ATTRIBUTE_FIELD_LIMIT),
});

/** The etag that an update or a delete carries in `If-Match` (E7, C7). */
const categoryEtag = z.string().min(1).max(1024);

/**
 * The part ID of every category call. One operation is one part, so every
 * category call holds this one ID (B section 7.1).
 */
export const CATEGORY_PART_ID = 'category';

/**
 * The last gate of a category write: the worker checks ownership and cancellation here, after the
 * token mint and immediately before the multipart request. `false` sends nothing (design card K16,
 * R4).
 */
export type CategorySendGate = () => Promise<boolean>;

/**
 * The send gate refused the request, so the part never left the worker. The caller settles or
 * answers with its own fence; this error never means a Google condition.
 */
export class CategorySendRefused extends Error {
  constructor() {
    super('category-send-refused');
    this.name = 'CategorySendRefused';
  }
}

export interface GoogleCategoryWriterOptions {
  batch?: GoogleBatchService;
  /** A reader that serves the `schemas.get` part. */
  reader?: Pick<GoogleUserReader, 'category'>;
}

/**
 * Write custom attribute categories with one exact-scope token per call.
 * A read carries the read-only schema scope; an insert, an update, and a delete
 * carry the schema write scope (design section 4). An update and a delete send
 * the plan etag in `If-Match` (E7, C7). A transient answer never repeats an
 * insert, because a second POST may create a second category (B section 7.3).
 */
export class GoogleCategoryWriter {
  private readonly batch: GoogleBatchService;
  private readonly reader: Pick<GoogleUserReader, 'category'>;

  constructor(options: GoogleCategoryWriterOptions = {}) {
    this.batch = options.batch ?? new GoogleBatchService();
    this.reader = options.reader ?? new GoogleUserReader({ batch: this.batch });
  }

  /** One `schemas.get` part with the read-only schema scope (C8). */
  category(
    credential: DelegatedCredential,
    customerId: string,
    schemaId: string,
    signal: AbortSignal,
  ): Promise<UserAttributeCategoryObservation | null> {
    return this.reader.category(credential, customerId, schemaId, signal);
  }

  /**
   * One `schemas.insert` POST part with the write scope and no `If-Match` (C6). The gate runs
   * after the token mint and immediately before the request; a refusal throws
   * `CategorySendRefused` and sends no part (R4).
   */
  async insertCategory(
    credential: DelegatedCredential,
    customerId: string,
    body: CategoryWriteBody,
    signal: AbortSignal,
    beforeSend?: CategorySendGate,
  ): Promise<BatchResult<UserAttributeCategoryObservation>> {
    googleCustomerIdSchema.parse(customerId);
    return this.call(
      credential,
      customerId,
      {
        id: CATEGORY_PART_ID,
        method: 'POST',
        path: `${directoryPath}/customer/${customerId}/schemas`,
        body: categoryWriteBodySchema.parse(body),
      },
      categoryAnswer,
      signal,
      beforeSend,
    );
  }

  /**
   * One `schemas.update` PUT part with the complete schema and the plan etag
   * in `If-Match` (B section 6.1, E7). The gate runs after the token mint and immediately before
   * the request (R4).
   */
  async updateCategory(
    credential: DelegatedCredential,
    customerId: string,
    schemaId: string,
    etag: string,
    body: CategoryWriteBody,
    signal: AbortSignal,
    beforeSend?: CategorySendGate,
  ): Promise<BatchResult<UserAttributeCategoryObservation>> {
    googleCustomerIdSchema.parse(customerId);
    return this.call(
      credential,
      customerId,
      {
        id: CATEGORY_PART_ID,
        method: 'PUT',
        path: `${directoryPath}/customer/${customerId}/schemas/${encodeURIComponent(schemaId)}`,
        headers: { 'If-Match': categoryEtag.parse(etag) },
        body: categoryWriteBodySchema.parse(body),
      },
      categoryAnswer,
      signal,
      beforeSend,
    );
  }

  /**
   * One `schemas.delete` DELETE part with the plan etag in `If-Match` (E7).
   * Google answers 204, so a succeeded part holds no value. The gate runs after the token mint
   * and immediately before the request (R4).
   */
  async deleteCategory(
    credential: DelegatedCredential,
    customerId: string,
    schemaId: string,
    etag: string,
    signal: AbortSignal,
    beforeSend?: CategorySendGate,
  ): Promise<BatchResult<null>> {
    googleCustomerIdSchema.parse(customerId);
    return this.call(
      credential,
      customerId,
      {
        id: CATEGORY_PART_ID,
        method: 'DELETE',
        path: `${directoryPath}/customer/${customerId}/schemas/${encodeURIComponent(schemaId)}`,
        headers: { 'If-Match': categoryEtag.parse(etag) },
      },
      () => null,
      signal,
      beforeSend,
    );
  }

  /**
   * Send one part with a write-scope token and keep every part answer.
   * A caller classifies `failed`: C6 and C7 settle 409 or 412, and an
   * unanswered insert stays Unknown (B section 7.3).
   * `beforeSend` runs inside the batch, after it mints the write token and immediately before the
   * multipart request. A false answer throws `CategorySendRefused`, so no request leaves (R4).
   */
  private async call<T>(
    credential: DelegatedCredential,
    customerId: string,
    request: BatchRequest,
    parse: (body: unknown) => T,
    signal: AbortSignal,
    beforeSend?: CategorySendGate,
  ): Promise<BatchResult<T>> {
    const mint: { failure?: GoogleConnectionError } = {};
    let result: BatchResult<T>;
    try {
      result = await this.batch.execute<T>({
        batchUrl: batchEndpoint,
        requests: [request],
        parse,
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor('user-schema-changes'),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
        ...(beforeSend === undefined
          ? {}
          : {
              onSend: async () => {
                if (!(await beforeSend())) throw new CategorySendRefused();
              },
            }),
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    if (mint.failure && !signal.aborted) throw mint.failure;
    return result;
  }
}

/** One value write part of the value job (B section 7.2, B section 8.3). */
export interface UserValueWrite {
  /** The immutable Google user ID. It is the part ID and one encoded path segment. */
  userId: string;
  /** The final values of the changed attributes. A `null` value removes the value. */
  customSchemas: UserCustomSchemas;
}

/** The body that one value write may hold. No other property leaves the process. */
export const userValueWriteBodySchema = z.strictObject({
  customSchemas: userCustomSchemasSchema,
});

/** One value write, with the user ID that the part names. */
const userValueWriteSchema = z.strictObject({
  userId: z.string().min(1).max(128),
  customSchemas: userCustomSchemasSchema,
});

/** True when a body names a value to remove, so the part is `users.update` (C9). */
function clearsValue(customSchemas: UserCustomSchemas): boolean {
  return Object.values(customSchemas).some((fields) =>
    Object.values(fields).some((value) => value === null),
  );
}

/**
 * The four bodies of an account write (S4 design sections 1 and 9). Each body holds one fixed
 * field. No other property leaves the process, also no `password` and no `primaryEmail`.
 */
export const userAccountWriteBodySchema = z.union([
  z.strictObject({ suspended: z.boolean() }),
  z.strictObject({ orgUnitPath: z.string().min(1).max(4096).startsWith('/') }),
  z.strictObject({ changePasswordAtNextLogin: z.literal(true) }),
]);
export type UserAccountWriteBody = z.infer<typeof userAccountWriteBodySchema>;

/** One account write part (S4 design section 1). */
export interface UserAccountWrite {
  /** The immutable Google user ID. It is the part ID and one encoded path segment. */
  userId: string;
  body: UserAccountWriteBody;
}

/** One account write, with the user ID that the part names. */
const userAccountWriteSchema = z.strictObject({
  userId: z.string().min(1).max(128),
  body: userAccountWriteBodySchema,
});

/**
 * The body of one import write: the changed fields of one user (S5 design section 7). No other
 * property leaves the process, also no `password` and no email address. Each part of the body
 * writes something, so an empty `customSchemas` and a category without an attribute are refused.
 */
export const userImportWriteBodySchema = z
  .strictObject({
    suspended: z.boolean().optional(),
    orgUnitPath: z.string().min(1).max(4096).startsWith('/').optional(),
    customSchemas: userCustomSchemasSchema.optional(),
  })
  .refine(
    ({ customSchemas, ...account }) =>
      customSchemas === undefined
        ? Object.values(account).some((value) => value !== undefined)
        : [customSchemas, ...Object.values(customSchemas)].every(
            (part) => Object.keys(part).length > 0,
          ),
    'The body writes nothing.',
  );
export type UserImportWriteBody = z.infer<typeof userImportWriteBodySchema>;

/** One import write part, with every change of one user (S5 design section 7). */
export interface UserImportWrite {
  /** The immutable Google user ID. It is the part ID and one encoded path segment. */
  userId: string;
  body: UserImportWriteBody;
}

/** One import write, with the user ID that the part names. */
const userImportWriteSchema = userAccountWriteSchema.extend({
  body: userImportWriteBodySchema,
});

/** The only field of an import write answer that a caller gets. */
const userImportAnswer = userAccountResource.pick({ id: true });

/**
 * One write part for each user. Two bodies for one user would need two parts with one part ID, so
 * the writer refuses the second.
 */
function writeParts<Write>(
  writes: readonly Write[],
  part: (write: Write) => BatchRequest,
): BatchRequest[] {
  if (writes.length > batchLimit)
    throw new GoogleConnectionError('invalid-response');
  const seen = new Set<string>();
  return writes.map((write) => {
    const request = part(write);
    if (seen.has(request.id))
      throw new GoogleConnectionError('invalid-response');
    seen.add(request.id);
    return request;
  });
}

/**
 * The send gate of one value envelope. It runs after the token mint and before the request, with
 * the request IDs of the envelope. It runs for every multipart send, including retries.
 */
export type ValueSendGate = (
  requestIds?: readonly string[],
) => Promise<boolean>;

/**
 * The send gate refused the envelope, so no part left the worker. The caller answers with its own
 * fence; this error never means a Google condition.
 */
export class ValueSendRefused extends Error {
  constructor() {
    super('value-send-refused');
    this.name = 'ValueSendRefused';
  }
}

export interface GoogleUserWriterOptions {
  batch?: GoogleBatchService;
  /** A reader that serves the masked `users.get` part. */
  reader?: Pick<
    GoogleUserReader,
    'userValues' | 'valueReads' | 'accountReads' | 'importReads'
  >;
}

/**
 * The options of each user write (Users S4-W5). A quota refusal that stays ends the call after 40
 * seconds, before the write call of the worker stops at 60 seconds. So its users are refused and
 * not unknown. The limit fails each open request of the call, and one envelope is in flight at a
 * time. The quota parts of its answer come last, so the limit fails no user that Google changed.
 */
const userWriteOptions: Partial<BatchOptions> = {
  quotaTimeLimitMs: 40_000,
  quotaPartsLast: true,
};

/** The caller hooks of one user write. */
interface UserWriteHooks<T> {
  onRound?: () => Promise<void>;
  beforeSend?: ValueSendGate;
  onResponse?: (event: BatchResponseEvent<T>) => void | Promise<void>;
}

/**
 * Write custom attribute values, account fields, and import rows on users, and sign users out,
 * with one exact-scope token per call. A write carries the write scope of `user-changes`, and a
 * sign-out carries the scope of `user-sign-out`. A masked read carries the read-only user scope
 * (design section 4, B section 7.2). A value or an import body that holds a `null` leaves as a
 * `users.update` PUT part; every other body leaves as a `users.patch` PATCH part (C9).
 */
export class GoogleUserWriter {
  private readonly batch: GoogleBatchService;
  private readonly reader: Pick<
    GoogleUserReader,
    'userValues' | 'valueReads' | 'accountReads' | 'importReads'
  >;

  constructor(options: GoogleUserWriterOptions = {}) {
    this.batch = options.batch ?? new GoogleBatchService();
    this.reader = options.reader ?? new GoogleUserReader({ batch: this.batch });
  }

  /** One masked `users.get` part with the read-only user scope (B section 7.2). */
  userValues(
    credential: DelegatedCredential,
    userId: string,
    customFieldMask: readonly string[],
    signal: AbortSignal,
  ): Promise<UserCustomSchemas | null> {
    return this.reader.userValues(credential, userId, customFieldMask, signal);
  }

  /** One masked `users.get` part for each user, with the read-only user scope (B section 7.3). */
  valueReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    customFieldMask: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserCustomSchemas>> {
    return this.reader.valueReads(credential, userIds, customFieldMask, signal);
  }

  /** One `users.get` part with a `fields` mask for each user (S4 design section 9). */
  accountReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    fields: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserAccountRead>> {
    return this.reader.accountReads(credential, userIds, fields, signal);
  }

  /** The state of each user of an import read-back, 50 users a request (S5 design section 7). */
  importReads(
    credential: DelegatedCredential,
    userIds: readonly string[],
    signal: AbortSignal,
  ): Promise<UserReads<UserImportRead>> {
    return this.reader.importReads(credential, userIds, signal);
  }

  /**
   * One write part per user through the batch service, with the write scope of
   * `user-changes` (B section 7.2). The part ID is the immutable user ID and also
   * the one encoded path segment. A body that holds a `null` leaves as a
   * `users.update` PUT part; every other body leaves as a `users.patch` PATCH part
   * (C9). A part failure stays in the result, so one missing user fails only its
   * part. A 2xx answer is the user resource with its `customSchemas` (C11).
   * `onRound` runs after each multipart round, so the caller can extend its claim.
   */
  async writeValues(
    credential: DelegatedCredential,
    writes: readonly UserValueWrite[],
    signal: AbortSignal,
    onRound?: () => Promise<void>,
    beforeSend?: ValueSendGate,
    onResponse?: (
      event: BatchResponseEvent<UserObservation>,
    ) => void | Promise<void>,
  ): Promise<BatchResult<UserObservation>> {
    const requests = writeParts(writes, (write) => {
      const parsed = userValueWriteSchema.parse(write);
      return {
        id: parsed.userId,
        method: clearsValue(parsed.customSchemas)
          ? ('PUT' as const)
          : ('PATCH' as const),
        path: `${directoryPath}/users/${encodeURIComponent(parsed.userId)}`,
        body: userValueWriteBodySchema.parse({
          customSchemas: parsed.customSchemas,
        }),
      };
    });
    return await this.send(
      credential,
      requests,
      (body) => userObservation(userResource.parse(body)),
      signal,
      { onRound, beforeSend, onResponse },
    );
  }

  /**
   * One `users.patch` part per user with one fixed account field (S4 design sections 1 and 9).
   * A transient answer never repeats the part, because Google can already hold the change. The
   * read-back of the caller decides that user. A quota answer keeps its repeats, because Google
   * refused that request.
   */
  async writeAccounts(
    credential: DelegatedCredential,
    writes: readonly UserAccountWrite[],
    signal: AbortSignal,
    beforeSend?: ValueSendGate,
    onResponse?: (
      event: BatchResponseEvent<UserAccountAnswer>,
    ) => void | Promise<void>,
  ): Promise<BatchResult<UserAccountAnswer>> {
    const requests = writeParts(writes, (write) => {
      const parsed = userAccountWriteSchema.parse(write);
      return {
        id: parsed.userId,
        method: 'PATCH' as const,
        path: `${directoryPath}/users/${encodeURIComponent(parsed.userId)}`,
        body: parsed.body,
      };
    });
    return await this.send(
      credential,
      requests,
      accountAnswer,
      signal,
      { beforeSend, onResponse },
      { maxTransientRetries: 0 },
    );
  }

  /**
   * One part per user with every change of its import row: the status, the unit, and the attributes
   * (S5 design section 7). The method follows the body, as in `writeValues`. As in
   * `writeAccounts`, a part without an answer never repeats, and a quota answer keeps its repeats.
   * A page token in an answer asks for nothing. No answer proves a change, so a 2xx answer gives
   * the user ID alone, and the read-back of the caller decides that user.
   */
  async writeImports(
    credential: DelegatedCredential,
    writes: readonly UserImportWrite[],
    signal: AbortSignal,
    beforeSend?: ValueSendGate,
    onResponse?: (event: BatchResponseEvent<string>) => void | Promise<void>,
  ): Promise<BatchResult<string>> {
    const requests = writeParts(writes, (write) => {
      const { userId, body } = userImportWriteSchema.parse(write);
      return {
        id: userId,
        method: clearsValue(body.customSchemas ?? {})
          ? ('PUT' as const)
          : ('PATCH' as const),
        path: `${directoryPath}/users/${encodeURIComponent(userId)}`,
        body,
      };
    });
    return await this.send(
      credential,
      requests,
      (answer) => userImportAnswer.parse(answer).id,
      signal,
      { beforeSend, onResponse },
      { maxTransientRetries: 0, maxPages: 1 },
    );
  }

  /**
   * One `users.signOut` part per user, without a query and without a body (S4 design section 7).
   * A second sign-out also ends the sessions that the user started after the first one. So a part
   * without an answer never repeats, and a page token in an answer asks for nothing. A quota
   * answer keeps its repeats, because Google refused that request. Google answers no session
   * state, so each 2xx answer reads `true`, also one without a body.
   */
  async signOutUsers(
    credential: DelegatedCredential,
    userIds: readonly string[],
    signal: AbortSignal,
    beforeSend?: ValueSendGate,
    onResponse?: (event: BatchResponseEvent<true>) => void | Promise<void>,
  ): Promise<BatchResult<true>> {
    const requests = writeParts(userIds, (userId) => {
      const id = z.string().min(1).max(128).parse(userId);
      return {
        id,
        method: 'POST' as const,
        path: `${directoryPath}/users/${encodeURIComponent(id)}/signOut`,
      };
    });
    return await this.send<true>(
      credential,
      requests,
      () => true,
      signal,
      { beforeSend, onResponse },
      { maxTransientRetries: 0, retryUnsafeWrites: false, maxPages: 1 },
      'user-sign-out',
    );
  }

  /** Send the write parts with one token of one write scope and keep every part answer. */
  private async send<T>(
    credential: DelegatedCredential,
    requests: readonly BatchRequest[],
    parse: (body: unknown) => T,
    signal: AbortSignal,
    { onRound, beforeSend, onResponse }: UserWriteHooks<T>,
    options?: Partial<BatchOptions>,
    capability: 'user-changes' | 'user-sign-out' = 'user-changes',
  ): Promise<BatchResult<T>> {
    if (requests.length === 0)
      return { succeeded: new Map(), failed: new Map() };
    const mint: { failure?: GoogleConnectionError } = {};
    let result: BatchResult<T>;
    try {
      result = await this.batch.execute<T>({
        batchUrl: batchEndpoint,
        requests,
        parse,
        options: { ...userWriteOptions, ...options },
        getClient: async (runSignal) => {
          try {
            return await scopedClient(
              credential,
              scopeFor(capability),
              runSignal,
              batchResponseLimit,
            );
          } catch (error) {
            mint.failure = failure(error, 'token');
            throw mint.failure;
          }
        },
        signal,
        ...(onRound ? { onBatch: onRound } : {}),
        ...(onResponse === undefined ? {} : { onResponse }),
        ...(beforeSend === undefined
          ? {}
          : {
              onSend: async (requestIds) => {
                if (!(await beforeSend(requestIds)))
                  throw new ValueSendRefused();
              },
            }),
      });
    } catch (error) {
      if (error instanceof BatchServiceError)
        throw new GoogleConnectionError(
          error.code === 'malformed-response'
            ? 'invalid-response'
            : 'request-failed',
        );
      throw error;
    }
    // A mint failure ends every waiting request without an event. The caller keeps
    // the code as the job failure (B section 7.3).
    if (mint.failure && !signal.aborted) throw mint.failure;
    return result;
  }
}

/** Map one category answer of an insert or an update. */
function categoryAnswer(body: unknown): UserAttributeCategoryObservation {
  return categoryObservation(categoryResource.parse(body));
}
