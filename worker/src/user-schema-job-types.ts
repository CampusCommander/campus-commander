import {
  JOB_RESULTS_MAX_BYTES,
  boundedResultText,
  entityEventsChannel,
  jobFailureSchema,
  queryGenerationKey,
  type UserAttributeCategoryObservation,
} from '@campus/application-contracts';
import {
  CATEGORY_PART_ID,
  CategorySendRefused,
  GoogleConnectionError,
  categoryWriteBodySchema,
  type BatchFailure,
  type BatchResult,
  type CategoryWriteBody,
  type CredentialCipher,
  type DelegatedCredential,
  type GoogleCategoryWriter,
  type GoogleUserReader,
} from '@campus/google-connection';
import { batchResultsPath } from '@campus/job-files';
import { partFailureCode } from './device-update';
import type { EntityCache } from './entity-cache';
import {
  finishedFailure,
  type JobCacheStep,
  type JobEntityIndexContext,
  type JobExternalStep,
  type JobItem,
  type JobItemValue,
  type JobStepArrays,
  type JobStepContext,
  type JobTypeDefinition,
  type JobVerifyStep,
} from './job-types';
import { JobSendGateFault, sendCancelled } from './job-types';

/**
 * The category write job type of the job execution design (sections 2.3, 4.6, 5.5, 6.2, 7.1 to
 * 7.3, 8, 10, and 14 slice 8a). The family has one type, `userSchemaChange`, and runs the steps
 * `updateApiData`, `verifyApiData`, and `updateEntityCache` in that order (Ruling 2).
 *
 * A job holds one category item (Ruling 4). `updateApiData` sends the one write and never writes
 * the EntityCache. `verifyApiData` reads back an `unknown` outcome and lists categories after a
 * refused write. Only `updateEntityCache` calls `cc.apply_user_category_job` (decision E, guard
 * G1), and it publishes the schema change after that call commits.
 */

/** The type key of the category job (design 7.2, Ruling 1). */
export const USER_SCHEMA_CHANGE_TYPE = 'userSchemaChange';

/** The one item of a category job. */
// Item shape: { "<schemaId, or schemaName for a create>": { "before": <cached category | null> } }.

/** The answer of one connection read (`cc.read_job_step_connection`). */
export interface UserSchemaJobConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
  readonly delegatedSubject?: string | null;
}

/** The database surface of the family. */
export interface UserSchemaJobDatabase {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The Google calls of the family. The writer holds the guard read and the write; the reader lists. */
export interface UserSchemaJobDependencies {
  readonly database: UserSchemaJobDatabase;
  readonly credential: Pick<CredentialCipher, 'open'>;
  readonly writer: Pick<
    GoogleCategoryWriter,
    'category' | 'insertCategory' | 'updateCategory' | 'deleteCategory'
  >;
  readonly reader: Pick<GoogleUserReader, 'categories'>;
  /** The Redis cache that carries the schema change after the cache step commits. */
  readonly cache: Pick<EntityCache, 'increment' | 'publish'>;
  readonly now?: () => Date;
  readonly sleep?: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly writeTimeoutMilliseconds?: number;
  readonly readTimeoutMilliseconds?: number;
  readonly readBackPauseMilliseconds?: number;
}

/** The category plan options of one job (A2; the last four feed card 8c). */
interface CategoryJobOptions {
  readonly action: 'create-category' | 'edit-category' | 'delete-category';
  readonly schemaId: string | null;
  readonly schemaName: string;
  readonly body: CategoryWriteBody | null;
  readonly baseEtag: string | null;
  readonly changes: readonly unknown[];
}

/** One settlement input of the cache step, as `cc.apply_user_category_job` reads it. */
interface CategoryApplyEntry {
  readonly key: string;
  readonly outcome: 'succeeded' | 'failed' | 'unknown';
  readonly schemaName: string;
  readonly schema: UserAttributeCategoryObservation | null;
  readonly categories: readonly UserAttributeCategoryObservation[] | null;
  readonly observedAt: string;
  readonly removedFields: readonly string[];
  readonly widenedFields: readonly string[];
}

const DEFAULT_WRITE_TIMEOUT_MS = 60_000;
const DEFAULT_READ_TIMEOUT_MS = 25_000;
const DEFAULT_READ_BACK_PAUSE_MS = 250;

/** The failure codes that prove no request applied (copy of the released category job). */
const definitiveErrors: ReadonlySet<string> = new Set([
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'permission-denied',
  'scope-mismatch',
  'quota',
  'key-unavailable',
]);

const categoryActions: ReadonlySet<string> = new Set([
  'create-category',
  'edit-category',
  'delete-category',
]);

/** The parts that the handlers share: the connection read, credential open, and the clock. */
abstract class CategoryStep {
  protected readonly dependencies: UserSchemaJobDependencies;

  constructor(dependencies: UserSchemaJobDependencies) {
    this.dependencies = dependencies;
  }

  protected now(): Date {
    return this.dependencies.now?.() ?? new Date();
  }

  protected async connection(
    context: JobStepContext,
  ): Promise<UserSchemaJobConnection> {
    const rows = await this.dependencies.database.query(
      'SELECT cc.read_job_step_connection($1,$2) AS result',
      [context.customerId, context.executionId],
    );
    const result = rows.rows[0]?.['result'];
    if (result === null || typeof result !== 'object' || Array.isArray(result))
      throw new Error('The job step connection read answered no result.');
    return result as UserSchemaJobConnection;
  }

  protected open(
    connection: UserSchemaJobConnection,
    customerId: string,
  ): DelegatedCredential {
    if (
      connection.credentialId === undefined ||
      connection.generation === undefined
    )
      throw new Error('The job step connection holds no credential.');
    return this.dependencies.credential.open(connection.envelope, {
      recordId: connection.credentialId,
      customerId,
      generation: connection.generation,
    });
  }

  protected deadline(signal: AbortSignal, milliseconds: number): AbortSignal {
    return AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
  }

  /**
   * Read the connection and open its credential. Each Google call reads the connection first
   * (A2); a non-ready answer returns the refusal value and sends nothing.
   */
  protected async readyCredential(
    context: JobStepContext,
  ): Promise<
    | { readonly credential: DelegatedCredential }
    | { readonly refusal: JobItemValue }
  > {
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return {
        refusal: connectionChanged(connection.outcome, this.now()),
      };
    try {
      return { credential: this.open(connection, context.customerId) };
    } catch {
      return { refusal: connectionChanged('connection-changed', this.now()) };
    }
  }
}

/** `updateApiData` of the category job: the guard read and the one write (Ruling 4). */
class CategoryUpdateStep extends CategoryStep implements JobExternalStep {
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    void options;
    if (items.length > 1) throw new Error('The category job holds one item.');
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = categoryOptions(context.options);
    const key = expectedKey(options);
    const values = new Map<string, JobItemValue>();
    const journal = context.journal;
    const snapshot =
      journal === undefined
        ? {
            sent: new Set<string>(),
            sentByAttempt: new Set<string>(),
            answers: new Map<string, JobItemValue>(),
          }
        : await journal.read();
    const toSend: JobItem[] = [];
    for (const item of group) {
      const itemKey = entityIdOf(item);
      if (itemKey !== key)
        throw new Error('The category item does not match its job options.');
      const answered = snapshot.answers.get(itemKey);
      if (answered !== undefined) {
        values.set(itemKey, answered);
        continue;
      }
      // A request that left without an answer never goes out again. The read-back decides.
      if (snapshot.sent.has(itemKey)) {
        values.set(
          itemKey,
          unknownValue(
            'network-failure',
            this.now(),
            null,
            'The category request left without an answer.',
          ),
        );
        continue;
      }
      toSend.push(item);
    }
    if (toSend.length === 0) return arraysOf(group, values);
    // The gate reads the cancel request at the last point before the request (card t_d9c51c96).
    if (context.cancelRequested === true) {
      values.set(key, failureValue('cancelled', 'failed', this.now()));
      return arraysOf(group, values);
    }

    // Each Google call reads the connection first. A changed connection sends nothing.
    const first = await this.readyCredential(context);
    if ('refusal' in first) {
      for (const item of toSend) values.set(entityIdOf(item), first.refusal);
      return arraysOf(group, values);
    }
    let credential = first.credential;

    // Guard read of an edit or a delete. A changed etag sends nothing (guard G2).
    let observed: UserAttributeCategoryObservation | null | undefined;
    if (options.action !== 'create-category') {
      if (options.schemaId === null) {
        values.set(key, failureValue('not-found', 'failed', this.now()));
        return arraysOf(group, values);
      }
      try {
        observed = await this.dependencies.writer.category(
          credential,
          context.customerId,
          options.schemaId,
          this.deadline(
            context.signal,
            this.dependencies.readTimeoutMilliseconds ??
              DEFAULT_READ_TIMEOUT_MS,
          ),
        );
      } catch {
        values.set(key, failureValue('network-failure', 'failed', this.now()));
        return arraysOf(group, values);
      }
      if (observed === null) {
        values.set(key, failureValue('not-found', 'failed', this.now()));
        return arraysOf(group, values);
      }
      if (options.baseEtag === null || observed.etag !== options.baseEtag) {
        values.set(key, {
          error: 'category-changed',
          outcome: 'failed',
          guard: true,
          schema: observed,
          observedAt: this.now().toISOString(),
        });
        return arraysOf(group, values);
      }
    }

    if (options.action === 'edit-category' && options.body === null) {
      values.set(key, failureValue('request-failed', 'failed', this.now()));
      return arraysOf(group, values);
    }
    if (options.action === 'create-category' && options.body === null) {
      values.set(key, unknownValue('invalid-response', this.now(), null, null));
      return arraysOf(group, values);
    }

    // The guard read and the write are two Google calls. Read the connection again between them
    // (A2, review round 1 R1): a connection change during the guard sends nothing.
    if (options.action !== 'create-category') {
      const second = await this.readyCredential(context);
      if ('refusal' in second) {
        values.set(key, second.refusal);
        return arraysOf(group, values);
      }
      credential = second.credential;
    }

    // The journal write precedes the request, so a crash never sends a second POST. Both the gate
    // and the journal run inside the writer, after the token mint (card t_d9c51c96).
    let result: BatchResult<UserAttributeCategoryObservation | null>;
    let left = false;
    let recorded = false;
    try {
      const writeSignal = this.deadline(
        context.signal,
        this.dependencies.writeTimeoutMilliseconds ?? DEFAULT_WRITE_TIMEOUT_MS,
      );
      const beforeSend = async (): Promise<boolean> => {
        // The gate runs after the token mint and before the part (card t_d9c51c96). The journal
        // preparation runs inside the gate transaction, before the operation-start record and
        // under the same batch claim locks (review round 1, R1).
        let cancelled: boolean;
        try {
          cancelled = await sendCancelled(context, async () => {
            if (journal === undefined || recorded) return;
            await journal.sent([key]);
            recorded = true;
          });
        } catch (error) {
          throw new JobSendGateFault(error);
        }
        if (cancelled) return false;
        left = true;
        return true;
      };
      if (options.action === 'create-category')
        result = await this.dependencies.writer.insertCategory(
          credential,
          context.customerId,
          options.body as CategoryWriteBody,
          writeSignal,
          beforeSend,
        );
      else if (options.action === 'edit-category')
        result = await this.dependencies.writer.updateCategory(
          credential,
          context.customerId,
          options.schemaId as string,
          options.baseEtag as string,
          options.body as CategoryWriteBody,
          writeSignal,
          beforeSend,
        );
      else
        result = await this.dependencies.writer.deleteCategory(
          credential,
          context.customerId,
          options.schemaId as string,
          options.baseEtag as string,
          writeSignal,
          beforeSend,
        );
    } catch (error) {
      if (error instanceof JobSendGateFault) throw error.original;
      if (error instanceof CategorySendRefused) {
        // The gate refused the write before it left: an unsent item becomes cancelled. A refusal
        // after an earlier send keeps that send's outcome uncertain (card t_d9c51c96).
        const stamp = this.now();
        const value = left
          ? unknownValue('request-failed', stamp, null, null)
          : failureValue('cancelled', 'failed', stamp);
        values.set(key, value);
        if (left && journal !== undefined) await journal.answered(key, value);
        return arraysOf(group, values);
      }
      const stamp = this.now();
      const code =
        error instanceof GoogleConnectionError
          ? jobFailure(error.code)
          : error instanceof Error && 'code' in error
            ? jobFailure(String((error as { code: unknown }).code))
            : 'request-failed';
      const value = definitiveErrors.has(code)
        ? failureValue(code, 'failed', stamp)
        : unknownValue(code, stamp, null, null);
      values.set(key, value);
      if (journal !== undefined) await journal.answered(key, value);
      return arraysOf(group, values);
    }

    const stamp = this.now();
    const part = partAnswer(result);
    let value: JobItemValue;
    if (part.failed !== undefined) {
      value = classifyFailure(part.failed, options.action, stamp);
    } else if (part.value === undefined) {
      value = unknownValue('invalid-response', stamp, null, null);
    } else if (options.action === 'delete-category') {
      value = {
        outcome: 'succeeded',
        schema: null,
        observedAt: stamp.toISOString(),
      };
    } else if (
      options.body !== null &&
      (part.value === null || !bodyMatches(part.value, options.body))
    ) {
      value = unknownValue(
        'invalid-response',
        stamp,
        part.value,
        'The answered schema differs from the requested body.',
      );
    } else {
      value = {
        outcome: 'succeeded',
        schema: part.value,
        observedAt: stamp.toISOString(),
      };
    }
    values.set(key, value);
    if (journal !== undefined) await journal.answered(key, value);
    return arraysOf(group, values);
  }
}

/**
 * `verifyApiData` of the category job (Ruling 5). Only `unknown` entries read back. A `name-in-use`
 * or write `category-changed` refusal runs one `schemas.list` read and carries its listing for the
 * cache step. A guard-read `category-changed` already carries the observed schema and lists nothing.
 */
class CategoryVerifyStep extends CategoryStep implements JobVerifyStep {
  readonly input = 'updateApiData';

  async verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = categoryOptions(context.options);
    const requests = new Map(data.map((item) => [entityIdOf(item), item]));
    const arrays: JobStepArrays = {
      success: [...input.success],
      failure: [],
    };
    for (const entry of input.failure) {
      const code = failureCode(entry);
      const value = entry[entityIdOf(entry)] ?? {};
      if (code === 'unknown') {
        const settled = await this.readBack(
          entry,
          options,
          context,
          requests.get(entityIdOf(entry)),
        );
        if (failureCode(settled) === null) arrays.success.push(settled);
        else arrays.failure.push(settled);
        continue;
      }
      if (
        (code === 'name-in-use' || code === 'category-changed') &&
        value['guard'] !== true
      ) {
        arrays.failure.push(await this.listAfterRefusal(entry, context));
        continue;
      }
      arrays.failure.push(entry);
    }
    return arrays;
  }

  /** Today's read-back loop (old `readBack`, `user-schema-change.ts:530-586`). */
  private async readBack(
    entry: JobItem,
    options: CategoryJobOptions,
    context: JobStepContext,
    request: JobItem | undefined,
  ): Promise<JobItem> {
    void request;
    const key = entityIdOf(entry);
    const value = entry[key] ?? {};
    const fallback =
      typeof value['fallback'] === 'string' && value['fallback'].length > 0
        ? value['fallback']
        : 'network-failure';
    let observed =
      value['schema'] !== null &&
      typeof value['schema'] === 'object' &&
      !Array.isArray(value['schema'])
        ? (value['schema'] as UserAttributeCategoryObservation)
        : null;
    const readKey =
      options.action === 'create-category'
        ? options.schemaName
        : (options.schemaId ?? '');
    const pause = Math.max(
      0,
      this.dependencies.readBackPauseMilliseconds ?? DEFAULT_READ_BACK_PAUSE_MS,
    );
    const readTimeout = Math.max(
      0,
      this.dependencies.readTimeoutMilliseconds ?? DEFAULT_READ_TIMEOUT_MS,
    );
    const attempts = pause > 0 ? Math.floor(readTimeout / pause) + 1 : 1;
    const until = this.now().getTime() + readTimeout;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // Each Google call reads the connection first (A2).
      const connection = await this.connection(context);
      if (connection.outcome !== 'ready')
        return {
          [key]: connectionChanged(connection.outcome, this.now()),
        };
      let credential: DelegatedCredential;
      try {
        credential = this.open(connection, context.customerId);
      } catch {
        return {
          [key]: connectionChanged('connection-changed', this.now()),
        };
      }
      let read: UserAttributeCategoryObservation | null = null;
      let answered = false;
      try {
        const remaining = Math.max(1, until - this.now().getTime());
        read = await this.dependencies.writer.category(
          credential,
          context.customerId,
          readKey,
          this.deadline(context.signal, remaining),
        );
        answered = true;
      } catch {
        if (context.signal.aborted)
          throw new Error('The job step read-back was aborted.');
      }
      if (answered) {
        observed = read;
        if (options.action === 'delete-category' && read === null)
          return {
            [key]: {
              outcome: 'succeeded',
              schema: null,
              observedAt: this.now().toISOString(),
            },
          };
        if (
          options.body !== null &&
          read !== null &&
          bodyMatches(read, options.body)
        )
          return {
            [key]: {
              outcome: 'succeeded',
              schema: read,
              observedAt: this.now().toISOString(),
            },
          };
      }
      if (attempt + 1 >= attempts) break;
      if (this.now().getTime() + pause > until) break;
      const slept =
        this.dependencies.sleep !== undefined
          ? await this.dependencies.sleep(pause, context.signal)
          : await sleepFor(pause, context.signal);
      if (!slept) break;
    }
    return {
      [key]: {
        error: 'unknown',
        outcome: 'unknown',
        fallback,
        ...(observed !== null ? { schema: observed } : {}),
        observedAt: this.now().toISOString(),
        verifiedBy: 'read-back',
      },
    };
  }

  /** One `schemas.list` read after a refused write (Ruling 5, guard G5). */
  private async listAfterRefusal(
    entry: JobItem,
    context: JobStepContext,
  ): Promise<JobItem> {
    const key = entityIdOf(entry);
    const value = entry[key] ?? {};
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return {
        [key]: connectionChanged(connection.outcome, this.now()),
      };
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      return {
        [key]: connectionChanged('connection-changed', this.now()),
      };
    }
    let listing: UserAttributeCategoryObservation[];
    try {
      listing = await this.dependencies.reader.categories(
        credential,
        context.customerId,
        this.deadline(
          context.signal,
          this.dependencies.readTimeoutMilliseconds ?? DEFAULT_READ_TIMEOUT_MS,
        ),
      );
    } catch {
      // A failed listing leaves the cache unchanged, as today.
      return entry;
    }
    return {
      [key]: {
        ...value,
        categories: listing,
        observedAt: this.now().toISOString(),
        verifiedBy: 'listing',
      },
    };
  }
}

/**
 * `updateEntityCache` of the category job (A3, Ruling 5). It makes one
 * `cc.apply_user_category_job` call for the batch item, including a refusal entry that carries a
 * listing or an observed schema, and publishes the schema change after the commit.
 */
class CategoryCacheStep extends CategoryStep implements JobCacheStep {
  readonly input = 'verifyApiData';

  async apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    if (success.length > 1)
      throw new Error('The category job holds one cache item.');
    let entry: JobItem | undefined = success[0];
    if (entry === undefined) {
      entry = await this.failedEntry(context);
      if (entry === undefined) return { success: [], failure: [] };
    }
    const options = categoryOptions(context.options);
    const payload = applyEntryOf(entry, options, this.now());
    const rows = await this.dependencies.database.query(
      'SELECT cc.apply_user_category_job($1,$2,$3,$4::jsonb) AS result',
      [
        context.customerId,
        context.executionId,
        context.batch,
        JSON.stringify(payload),
      ],
    );
    const answer = rows.rows[0]?.['result'];
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer))
      throw new Error('The category job cache call answered no result.');
    const applied = Number((answer as Record<string, unknown>)['applied']);
    if (!Number.isInteger(applied) || applied !== 1)
      throw new Error(
        'The category job cache call applied another item count.',
      );
    if ((answer as Record<string, unknown>)['schemaChanged'] === true)
      await this.publishSchemaChange(context.customerId);
    return {
      success: success.length === 0 ? [] : [...success],
      failure: [],
    };
  }

  /** The verify entry of a batch without success, read from the step input file. */
  private async failedEntry(
    context: JobStepContext,
  ): Promise<JobItem | undefined> {
    const store = context.store;
    if (store === undefined) return undefined;
    const path = batchResultsPath(
      context.jobId,
      context.executionId,
      this.input,
      context.batch,
    );
    if (!(await store.exists(path))) return undefined;
    const arrays = await store.readJson(path, JOB_RESULTS_MAX_BYTES);
    const objects = arrays as Partial<JobStepArrays>;
    if (!Array.isArray(objects.failure) || objects.failure.length === 0)
      return undefined;
    if (objects.failure.length > 1)
      throw new Error('The category job holds one verification entry.');
    return objects.failure[0];
  }

  /**
   * Publish one schema change on the entity channel and invalidate the user query cache. A Redis
   * failure leaves the next category read and user query to fill both; it never fails the step.
   */
  private async publishSchemaChange(customerId: string): Promise<void> {
    await publishUserSchemaChange(this.dependencies.cache, customerId);
  }
}

/**
 * Publish one schema change on the entity channel and invalidate the user query cache. A Redis
 * failure leaves the next category read and user query to fill both; it never fails the step.
 */
export async function publishUserSchemaChange(
  cache: Pick<EntityCache, 'increment' | 'publish'>,
  customerId: string,
): Promise<void> {
  try {
    await cache.increment(queryGenerationKey('user', customerId));
    await cache.publish(
      entityEventsChannel(customerId),
      JSON.stringify({ type: 'schema-change', entityType: 'user' }),
    );
  } catch {
    // The next read fills the cache.
  }
}

/** The category write job type definition (A2, Ruling 1). */
export function userSchemaJobTypes(
  dependencies: UserSchemaJobDependencies,
): JobTypeDefinition[] {
  const update = new CategoryUpdateStep(dependencies);
  const verify = new CategoryVerifyStep(dependencies);
  const cache = new CategoryCacheStep(dependencies);
  return [
    {
      type: USER_SCHEMA_CHANGE_TYPE,
      entityIndex: { entityId: categoryIndexEntityId },
      dataKey: 'categories',
      itemActions: () => ({
        entity: null,
        actions: ['users:schema-manage'],
      }),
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

/**
 * The entity identity of one canonical category result entry (audit design 2.2). An edit or a
 * delete keys its item on the schema ID, so the item key is the identity. A create keys its item
 * on the schema name; only a successful create proves the new schema, so its identity is the
 * `schemaId` of the answered `schema`. A failed or unknown create keeps a null identity.
 */
function categoryIndexEntityId(
  entry: JobItem,
  context: JobEntityIndexContext,
): string | null {
  if (context.options['action'] !== 'create-category') return context.itemKey;
  if (context.outcome !== 'succeeded') return null;
  const value = entry[context.itemKey];
  if (value === undefined) return null;
  const schema = value['schema'];
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    return null;
  const schemaId = (schema as Record<string, unknown>)['schemaId'];
  return typeof schemaId === 'string' && schemaId.length > 0 ? schemaId : null;
}

/** The one item key that the options name. */
function expectedKey(options: CategoryJobOptions): string {
  return options.action === 'create-category'
    ? options.schemaName
    : (options.schemaId ?? '');
}

/** Parse the job options that the category job needs (A2). */
function categoryOptions(
  options: Readonly<Record<string, unknown>>,
): CategoryJobOptions {
  const action = options['action'];
  if (typeof action !== 'string' || !categoryActions.has(action))
    throw new Error('The category job action is invalid.');
  const schemaName = options['schemaName'];
  if (
    typeof schemaName !== 'string' ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(schemaName)
  )
    throw new Error('The category job schema name is invalid.');
  const schemaId =
    typeof options['schemaId'] === 'string' && options['schemaId'].length > 0
      ? options['schemaId']
      : null;
  const baseEtag =
    typeof options['baseEtag'] === 'string' && options['baseEtag'].length > 0
      ? options['baseEtag']
      : null;
  const body =
    options['body'] === null || options['body'] === undefined
      ? null
      : categoryWriteBodySchema.parse(options['body']);
  const changes = Array.isArray(options['changes']) ? options['changes'] : [];
  return {
    action: action as CategoryJobOptions['action'],
    schemaId,
    schemaName,
    body,
    baseEtag,
    changes,
  };
}

/** The entity ID of one item. An item holds exactly one entity. */
function entityIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one entity ID.');
  return id;
}

/** The failure code of one result entry, or null for a success entry. */
function failureCode(entry: JobItem): string | null {
  const value: JobItemValue | undefined = Object.values(entry)[0];
  const code = value?.error;
  return typeof code === 'string' ? code : null;
}

/** One definite failure value with its time. */
function failureValue(
  code: string,
  outcome: 'failed' | 'unknown',
  stamp: Date,
): JobItemValue {
  return {
    error: code,
    outcome,
    observedAt: stamp.toISOString(),
  };
}

/** One connection refusal value with its connection outcome. */
function connectionChanged(outcome: string, stamp: Date): JobItemValue {
  return {
    ...failureValue('connection-changed', 'failed', stamp),
    connection: outcome,
  };
}

/** One `unknown` value that carries today's fallback code (Ruling 6). */
function unknownValue(
  fallback: string,
  stamp: Date,
  schema: UserAttributeCategoryObservation | null,
  reason: string | null,
): JobItemValue {
  return {
    error: 'unknown',
    outcome: 'unknown',
    fallback,
    ...(schema !== null ? { schema } : {}),
    ...(reason !== null ? { reason: boundedResultText(reason) } : {}),
    observedAt: stamp.toISOString(),
  };
}

/** Assemble arrays from one value per item of the round. */
function arraysOf(
  group: readonly JobItem[],
  values: ReadonlyMap<string, JobItemValue>,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  for (const item of group) {
    const key = entityIdOf(item);
    const value = values.get(key);
    if (value === undefined)
      throw new Error('The category answer holds no item of its round.');
    if (typeof value['error'] === 'string')
      arrays.failure.push({ [key]: value });
    else arrays.success.push({ [key]: value });
  }
  return arrays;
}

/** Read the one part of a category call. */
function partAnswer<T>(result: BatchResult<T>): {
  value?: T;
  failed?: BatchFailure;
} {
  const pages = result.succeeded.get(CATEGORY_PART_ID);
  if (pages !== undefined) return { value: pages[pages.length - 1] };
  const failed = result.failed.get(CATEGORY_PART_ID);
  if (failed !== undefined) return { failed };
  return {};
}

/** Map a failure code through the job failure vocabulary. */
function jobFailure(code: unknown): string {
  return typeof code === 'string' && jobFailureSchema.safeParse(code).success
    ? code
    : 'request-failed';
}

/** Copy the released classification of one failed write part (`user-schema-change.ts:452-505`). */
function classifyFailure(
  failed: BatchFailure,
  action: CategoryJobOptions['action'],
  stamp: Date,
): JobItemValue {
  const code =
    failed.kind === 'invalid-response'
      ? 'invalid-response'
      : failed.status === 0 && failed.kind !== 'auth'
        ? 'network-failure'
        : jobFailure(partFailureCode(failed));
  const open =
    failed.kind === 'invalid-response' ||
    failed.kind === 'transient' ||
    (failed.status === 0 && failed.kind !== 'auth') ||
    failed.attempts.transient > 0;
  const reason =
    typeof failed.reason === 'string' ? boundedResultText(failed.reason) : null;
  if (open)
    return {
      error: 'unknown',
      outcome: 'unknown',
      fallback: code,
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  if (failed.kind === 'auth')
    return {
      error: jobFailure(code),
      outcome: 'failed',
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  if (failed.kind === 'quota')
    return {
      error: 'quota',
      outcome: 'failed',
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  if (failed.kind === 'not-found')
    return {
      error: 'not-found',
      outcome: 'failed',
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  // C6: an insert answer of 409 or 412 means the name is taken.
  if (
    action === 'create-category' &&
    (failed.status === 409 || failed.status === 412)
  )
    return {
      error: 'name-in-use',
      outcome: 'failed',
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  // C7: an update or a delete that fails its precondition changed under the plan.
  if (action !== 'create-category' && failed.status === 412)
    return {
      error: 'category-changed',
      outcome: 'failed',
      ...(reason !== null ? { reason } : {}),
      observedAt: stamp.toISOString(),
    };
  return {
    error: jobFailure(code),
    outcome: 'failed',
    ...(reason !== null ? { reason } : {}),
    observedAt: stamp.toISOString(),
  };
}

/** Build the `cc.apply_user_category_job` entry of one verify result (A3, A5). */
function applyEntryOf(
  entry: JobItem,
  options: CategoryJobOptions,
  now: Date,
): CategoryApplyEntry {
  const key = entityIdOf(entry);
  const value = entry[key] ?? {};
  const error = typeof value['error'] === 'string' ? value['error'] : null;
  const outcome: CategoryApplyEntry['outcome'] =
    error === null ? 'succeeded' : error === 'unknown' ? 'unknown' : 'failed';
  const schema =
    value['schema'] !== null &&
    typeof value['schema'] === 'object' &&
    !Array.isArray(value['schema'])
      ? (value['schema'] as UserAttributeCategoryObservation)
      : null;
  const categories = Array.isArray(value['categories'])
    ? (value['categories'] as UserAttributeCategoryObservation[])
    : null;
  const observedAt =
    typeof value['observedAt'] === 'string' &&
    !Number.isNaN(Date.parse(value['observedAt']))
      ? value['observedAt']
      : now.toISOString();
  const { removedFields, widenedFields } = obligationsOf(options);
  return {
    key,
    outcome,
    schemaName: options.schemaName,
    schema,
    categories,
    observedAt,
    removedFields,
    widenedFields,
  };
}

/** The obligations of a confirmed edit, derived from the job options (A5, guard G7). */
function obligationsOf(options: CategoryJobOptions): {
  removedFields: string[];
  widenedFields: string[];
} {
  if (options.action !== 'edit-category' || options.body === null)
    return { removedFields: [], widenedFields: [] };
  const removed: string[] = [];
  const widened: string[] = [];
  for (const raw of options.changes) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const change = raw as Record<string, unknown>;
    const fieldName = change['fieldName'];
    if (typeof fieldName !== 'string') continue;
    if (change['change'] === 'removed') {
      removed.push(fieldName);
      continue;
    }
    if (
      change['change'] === 'changed' &&
      Array.isArray(change['properties']) &&
      change['properties'].includes('multiValued')
    ) {
      const field = options.body.fields.find(
        (candidate) => candidate.fieldName === fieldName,
      );
      if (field?.multiValued === true) widened.push(fieldName);
    }
  }
  return { removedFields: removed, widenedFields: widened };
}

/** The same body comparison as the released category job (B section 7.1, R5). */
export function bodyMatches(
  observed: UserAttributeCategoryObservation,
  body: CategoryWriteBody,
): boolean {
  if (observed.schemaName !== body.schemaName) return false;
  if (observed.displayName !== body.displayName) return false;
  if (observed.fields.length !== body.fields.length) return false;
  for (const field of body.fields) {
    const seen = observed.fields.find(
      (one) => one.fieldName === field.fieldName,
    );
    if (seen === undefined) return false;
    if (field.fieldId !== undefined && seen.fieldId !== field.fieldId)
      return false;
    if (seen.displayName !== field.displayName) return false;
    if (seen.fieldType !== field.fieldType) return false;
    if (seen.multiValued !== (field.multiValued ?? false)) return false;
    if (seen.indexed !== (field.indexed ?? true)) return false;
    if (seen.readAccessType !== (field.readAccessType ?? 'ALL_DOMAIN_USERS'))
      return false;
    if (!sameRange(seen.numericIndexingSpec, field.numericIndexingSpec ?? null))
      return false;
  }
  return true;
}

/** Compare two number ranges. An absent range equals a range with two null bounds (C3). */
export function sameRange(
  seen: { minValue: number | null; maxValue: number | null } | null,
  wanted: { minValue: number | null; maxValue: number | null } | null,
): boolean {
  return (
    (seen?.minValue ?? null) === (wanted?.minValue ?? null) &&
    (seen?.maxValue ?? null) === (wanted?.maxValue ?? null)
  );
}

/** The default wait. It answers false when the signal aborted first. */
function sleepFor(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(true);
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}
