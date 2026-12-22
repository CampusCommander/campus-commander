import {
  JOB_RESULTS_MAX_BYTES,
  boundedResultText,
  entityEventsChannel,
  jobFailureSchema,
  queryGenerationKey,
  userAttributeFailureText,
  userCustomSchemasSchema,
  type UserCustomSchemas,
  type UserObservation,
} from '@campus/application-contracts';
import type {
  BatchFailure,
  BatchResult,
  CredentialCipher,
  DelegatedCredential,
  GoogleUserWriter,
  UserValueWrite,
} from '@campus/google-connection';
import { ValueSendRefused } from '@campus/google-connection';
import { batchResultsRoundPath } from '@campus/job-files';
import { partFailureCode } from './device-update';
import { warnSwallowedError } from './error-log';
import type { EntityCache } from './entity-cache';
import {
  finishedFailure,
  type JobCacheStep,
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

/** B section 7.3: the read-back starts 30 seconds after the write answer or later. */
export const READ_BACK_DELAY_SECONDS = 30;

/** The chunk bound of one masked read-back (Ruling 4). */
const READ_BACK_CHUNK = 250;
/** The automatic pass bound of the read-back (Ruling 4). */
const READ_BACK_PASSES = 3;

const DEFAULT_WRITE_TIMEOUT_MS = 60_000;
const DEFAULT_READ_TIMEOUT_MS = 25_000;

const attributeName = /^[A-Za-z0-9_-]{1,200}$/;
const userIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** The failure codes that prove a thrown Google call applied nothing. */
const stopErrors: ReadonlySet<string> = new Set([
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'permission-denied',
  'scope-mismatch',
  'key-unavailable',
]);

/** The answer of one connection read (`cc.read_job_step_connection`). */
export interface UserAttributeJobConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
  readonly delegatedSubject?: string | null;
}

/** The database surface of the family. */
export interface UserAttributeJobDatabase {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The Google calls and the cache of the value family. Tests pass doubles. */
export interface UserAttributeJobDependencies {
  readonly database: UserAttributeJobDatabase;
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

/** One part answer of one envelope. */
interface PartAnswer {
  observation?: UserObservation;
  failed?: BatchFailure;
}

/** One user settlement of one write answer or read-back (B section 7.3). */
export interface UserValueResult {
  ordinal: number;
  outcome: 'succeeded' | 'failed' | 'unknown';
  failure: string | null;
  reason: string | null;
  googleStatus: number | null;
  googleReason: string | null;
  verifiedBy: 'write-response' | 'read-back' | null;
  observed: UserCustomSchemas | null;
}

const sleepFor = (
  milliseconds: number,
  signal: AbortSignal,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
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

/** Map a failure code through the job failure vocabulary. */
function jobFailure(code: unknown): string {
  return typeof code === 'string' && jobFailureSchema.safeParse(code).success
    ? code
    : 'request-failed';
}

/** The parts the handlers share: the connection read, credential open, and the clock. */
abstract class UserAttributeStep {
  protected readonly dependencies: UserAttributeJobDependencies;

  constructor(dependencies: UserAttributeJobDependencies) {
    this.dependencies = dependencies;
  }

  protected now(): Date {
    return this.dependencies.now?.() ?? new Date();
  }

  protected async connection(
    context: JobStepContext,
  ): Promise<UserAttributeJobConnection> {
    const rows = await this.dependencies.database.query(
      'SELECT cc.read_job_step_connection($1,$2) AS result',
      [context.customerId, context.executionId],
    );
    const result = rows.rows[0]?.['result'];
    if (result === null || typeof result !== 'object' || Array.isArray(result))
      throw new Error('The job step connection read answered no result.');
    return result as UserAttributeJobConnection;
  }

  protected open(
    connection: UserAttributeJobConnection,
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
   * (B1); a non-ready answer returns the refusal value and sends nothing.
   */
  protected async readyCredential(
    context: JobStepContext,
  ): Promise<
    | { readonly credential: DelegatedCredential }
    | { readonly refusal: JobItemValue }
  > {
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return { refusal: connectionChanged(connection.outcome, this.now()) };
    try {
      return { credential: this.open(connection, context.customerId) };
    } catch {
      return { refusal: connectionChanged('connection-changed', this.now()) };
    }
  }
}

/** `updateApiData` of the value job: rounds of `options.roundSize` (Ruling 4). */
class UserAttributeUpdateStep
  extends UserAttributeStep
  implements JobExternalStep
{
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    const parsed = userAttributeOptions(options);
    if (items.length === 0) return [];
    const groups: JobItem[][] = [];
    for (let index = 0; index < items.length; index += parsed.roundSize)
      groups.push(items.slice(index, index + parsed.roundSize));
    return groups;
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = userAttributeOptions(context.options);
    const requests = group.map((item) => itemOf(item));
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
    const toSend: { item: ValueJobItem; user: WorkUser }[] = [];
    for (const [index, item] of requests.entries()) {
      const answered = snapshot.answers.get(item.userId);
      if (answered !== undefined) {
        values.set(item.userId, answered);
        continue;
      }
      // A request that left without an answer never goes out again. The read-back decides.
      if (snapshot.sent.has(item.userId)) {
        values.set(
          item.userId,
          resultValue(
            unknownOf(
              workUserOf(item, index),
              'network-failure',
              null,
              null,
              null,
            ),
            this.now(),
          ),
        );
        continue;
      }
      toSend.push({ item, user: workUserOf(item, index) });
    }
    if (toSend.length === 0) return arraysOf(group, values);
    const byId = new Map(toSend.map(({ item, user }) => [item.userId, user]));
    // The gate reads the cancel request at the last point before the envelope (t_d9c51c96).
    if (context.cancelRequested === true || context.stop !== undefined) {
      const stamp = this.now();
      for (const { item } of toSend)
        values.set(
          item.userId,
          context.stop === undefined
            ? cancelledValue(stamp)
            : { error: 'skipped', reason: context.stop },
        );
      return arraysOf(group, values);
    }

    // Each Google call reads the connection first. A changed connection sends nothing.
    const first = await this.readyCredential(context);
    if ('refusal' in first) {
      for (const { item } of toSend) values.set(item.userId, first.refusal);
      return arraysOf(group, values);
    }
    const credential = first.credential;
    const writes: UserValueWrite[] = toSend.map(({ item, user }) => ({
      userId: item.userId,
      customSchemas: user.customSchemas,
    }));

    // Settle and journal one part answer as soon as its answer arrives (review round 1, R2). A
    // later gate refusal or read fault then keeps the answers that already settled.
    const settle = async (userId: string, part: PartAnswer): Promise<void> => {
      const user = byId.get(userId);
      if (user === undefined || values.has(userId)) return;
      const value = resultValue(
        classifyPart(user, part, options.fields),
        this.now(),
      );
      values.set(userId, value);
      if (journal !== undefined) await journal.answered(userId, value);
    };

    let result: BatchResult<UserObservation>;
    const sent = new Set<string>();
    const recorded = new Set<string>();
    try {
      const writeSignal = this.deadline(
        context.signal,
        this.dependencies.writeTimeoutMilliseconds ?? DEFAULT_WRITE_TIMEOUT_MS,
      );
      const beforeSend = async (
        requestIds?: readonly string[],
      ): Promise<boolean> => {
        // The gate runs after the token mint and before the envelope (card t_d9c51c96). The
        // journal preparation runs inside the gate transaction, before the operation-start
        // record and under the same batch claim locks (review round 1, R1).
        const ids =
          requestIds === undefined
            ? toSend.map(({ item }) => item.userId)
            : [...requestIds];
        let cancelled: boolean;
        try {
          cancelled = await sendCancelled(context, async () => {
            if (journal === undefined) return;
            const fresh = ids.filter((id) => !recorded.has(id));
            if (fresh.length === 0) return;
            await journal.sent(fresh);
            for (const id of fresh) recorded.add(id);
          });
        } catch (error) {
          throw new JobSendGateFault(error);
        }
        if (cancelled) return false;
        for (const id of ids) sent.add(id);
        return true;
      };
      const onResponse = async (event: {
        readonly id: string;
        readonly outcome:
          | { readonly kind: 'success'; readonly page: UserObservation }
          | { readonly kind: 'retry' }
          | { readonly kind: 'failed'; readonly failure: BatchFailure };
      }): Promise<void> => {
        try {
          if (event.outcome.kind === 'success')
            await settle(event.id, { observation: event.outcome.page });
          else if (
            event.outcome.kind === 'failed' &&
            event.outcome.failure.kind !== 'aborted'
          )
            await settle(event.id, { failed: event.outcome.failure });
        } catch (error) {
          throw new JobSendGateFault(error);
        }
      };
      result = await this.dependencies.writer.writeValues(
        credential,
        writes,
        writeSignal,
        undefined,
        beforeSend,
        onResponse,
      );
    } catch (error) {
      if (error instanceof JobSendGateFault) throw error.original;
      if (context.signal.aborted)
        throw new Error('The job step value write was aborted.');
      const stamp = this.now();
      if (error instanceof ValueSendRefused) {
        // The gate refused the envelope before it left: every unsent item becomes cancelled. A
        // refusal after an earlier send keeps the answers that settled and marks only the
        // unresolved sent items uncertain (review round 1, R2).
        for (const { item, user } of toSend) {
          if (values.has(item.userId)) continue;
          const value = sent.has(item.userId)
            ? resultValue(
                unknownOf(user, 'request-failed', null, null, null),
                stamp,
              )
            : context.stop === undefined
              ? cancelledValue(stamp)
              : { error: 'skipped', reason: context.stop };
          values.set(item.userId, value);
          if (sent.has(item.userId) && journal !== undefined)
            await journal.answered(item.userId, value);
        }
        return arraysOf(group, values);
      }
      const code =
        error instanceof Error && 'code' in error
          ? jobFailure(String((error as { code: unknown }).code))
          : 'request-failed';
      for (const { item, user } of toSend) {
        if (values.has(item.userId)) continue;
        const value = stopErrors.has(code)
          ? resultValue(
              {
                ordinal: user.ordinal,
                outcome: 'failed',
                failure: code,
                reason: null,
                googleStatus: null,
                googleReason: null,
                verifiedBy: null,
                observed: null,
              },
              stamp,
            )
          : resultValue(unknownOf(user, code, null, null, null), stamp);
        values.set(item.userId, value);
        if (journal !== undefined) await journal.answered(item.userId, value);
      }
      return arraysOf(group, values);
    }

    const stamp = this.now();
    const parts = new Map<string, PartAnswer>();
    for (const { item } of toSend) {
      const pages = result.succeeded.get(item.userId);
      if (pages !== undefined) {
        parts.set(item.userId, { observation: pages[pages.length - 1] });
        continue;
      }
      const failed = result.failed.get(item.userId);
      if (failed !== undefined) parts.set(item.userId, { failed });
    }
    for (const { item, user } of toSend) {
      if (values.has(item.userId)) continue;
      const value = resultValue(
        classifyPart(user, parts.get(item.userId), options.fields),
        stamp,
      );
      values.set(item.userId, value);
      if (journal !== undefined) await journal.answered(item.userId, value);
    }
    return arraysOf(group, values);
  }
}

/**
 * The kept file of one completed read-back pass. The pass budget and the settled outcomes survive
 * a retry through these files, so a retry performs no extra pass (review round 1, R3).
 */
interface VerifyPassFile {
  readonly pass: number;
  readonly completedAt: string;
  readonly entries: readonly JobItem[];
}

/**
 * The kept dispatch record of one read-back pass, written before the pass sends any Google read.
 * A refused or missing result checkpoint therefore counts the pass as consumed, so the retry
 * sends no extra pass (review round 2, R3).
 */
interface VerifyPassStart {
  readonly pass: number;
  readonly startedAt: string;
}

/**
 * The round path of the dispatch record of one read-back pass. Rounds 1 to 3 hold the completed
 * pass checkpoints; rounds 4 to 6 hold the dispatch records (review round 2, R3).
 */
function verifyPassStartPath(context: JobStepContext, pass: number): string {
  return batchResultsRoundPath(
    context.jobId,
    context.executionId,
    context.step,
    context.batch,
    READ_BACK_PASSES + pass,
  );
}

/** `verifyApiData` of the value job: read back `unknown` users only (Ruling 4, guard G3). */
class UserAttributeVerifyStep
  extends UserAttributeStep
  implements JobVerifyStep
{
  readonly input = 'updateApiData';

  async verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = userAttributeOptions(context.options);
    const requests = new Map<string, WorkUser>();
    for (const [index, item] of data.entries()) {
      const parsed = itemOf(item);
      requests.set(parsed.userId, workUserOf(parsed, index));
    }
    const latest = new Map<string, JobItemValue>();
    const pending = new Set<string>();
    let anchor = this.now().getTime();
    for (const entry of input.failure) {
      if (failureCode(entry) !== 'unknown') continue;
      const key = entityIdOf(entry);
      const value = entry[key] ?? {};
      latest.set(key, value);
      pending.add(key);
      const observedAt = value['observedAt'];
      if (typeof observedAt === 'string') {
        const parsed = Date.parse(observedAt);
        if (Number.isFinite(parsed) && parsed > anchor) anchor = parsed;
      }
    }
    if (pending.size === 0)
      return { success: [...input.success], failure: [...input.failure] };

    const store = context.store;
    if (store === undefined)
      throw new Error('The value job read-back requires the job file store.');
    const unknownKeys = new Set(pending);
    let pass = 0;
    // Recover every consumed pass, across a missing earlier checkpoint (review round 3, R3).
    // A completed checkpoint supplies its settled outcomes and completion time, and a dispatch
    // record with no checkpoint supplies the consumed pass and its last wait anchor. The scan
    // reads all three pass slots in order, so a gap never hides a later kept file or makes the
    // handler rewrite a consumed dispatch path.
    for (let index = 1; index <= READ_BACK_PASSES; index += 1) {
      const path = batchResultsRoundPath(
        context.jobId,
        context.executionId,
        context.step,
        context.batch,
        index,
      );
      if (await store.exists(path)) {
        const saved = verifyPassOf(
          await store.readJson(path, JOB_RESULTS_MAX_BYTES),
          index,
          unknownKeys,
        );
        for (const entry of saved.entries) {
          const key = entityIdOf(entry);
          const value = entry[key] ?? {};
          latest.set(key, value);
          if (failureCode({ [key]: value }) !== 'unknown') pending.delete(key);
        }
        pass = index;
        if (saved.completedAt > anchor) anchor = saved.completedAt;
        continue;
      }
      // A dispatch record with no result checkpoint consumed its pass, so the retry counts
      // it and sends no extra automatic pass (review round 2, R3).
      const startPath = verifyPassStartPath(context, index);
      if (await store.exists(startPath)) {
        const started = verifyPassStartOf(
          await store.readJson(startPath, JOB_RESULTS_MAX_BYTES),
          index,
        );
        pass = index;
        if (started.startedAt > anchor) anchor = started.startedAt;
      }
    }

    const mask = [
      ...new Set(options.fields.map((field) => field.schemaName)),
    ].sort();
    const readTimeout =
      this.dependencies.readTimeoutMilliseconds ?? DEFAULT_READ_TIMEOUT_MS;
    while (pending.size > 0 && pass < READ_BACK_PASSES) {
      // A worker interruption is a retryable interruption. It releases the claim without a
      // canonical result, so the retry resumes from the kept pass files (review round 1, R2).
      if (context.signal.aborted)
        throw new Error('The job step read-back was aborted.');
      const target = anchor + READ_BACK_DELAY_SECONDS * 1000;
      const now = this.now().getTime();
      if (target > now) {
        const slept =
          this.dependencies.sleep !== undefined
            ? await this.dependencies.sleep(target - now, context.signal)
            : await sleepFor(target - now, context.signal);
        if (!slept || context.signal.aborted)
          throw new Error('The job step read-back was aborted.');
      }
      const nextPass = pass + 1;
      const keys = [...pending];
      // Keep the consumed pass budget before dispatch (review round 2, R3). A refused or
      // missing result checkpoint leaves this record, so the retry never sends a fourth pass.
      const start: VerifyPassStart = {
        pass: nextPass,
        startedAt: new Date(this.now().getTime()).toISOString(),
      };
      await store.writeJson(
        verifyPassStartPath(context, nextPass),
        start,
        JOB_RESULTS_MAX_BYTES,
      );
      for (let index = 0; index < keys.length; index += READ_BACK_CHUNK) {
        const chunk = keys.slice(index, index + READ_BACK_CHUNK);
        const connection = await this.readyCredential(context);
        if ('refusal' in connection) {
          for (const key of chunk) {
            latest.set(key, connection.refusal);
            pending.delete(key);
          }
          continue;
        }
        let read: {
          values: Map<string, UserCustomSchemas>;
          missing: string[];
          failed: Map<string, BatchFailure>;
        };
        try {
          read = await this.dependencies.reader.valueReads(
            connection.credential,
            chunk,
            mask,
            this.deadline(context.signal, readTimeout),
          );
        } catch {
          if (context.signal.aborted)
            throw new Error('The job step read-back was aborted.');
          const stamp = this.now();
          for (const key of chunk) {
            const request = requests.get(key);
            if (request === undefined)
              throw new Error('The value job read-back lost its item.');
            latest.set(
              key,
              resultValue(
                unknownOf(
                  request,
                  'network-failure',
                  'verification-failed',
                  null,
                  'read-back',
                ),
                stamp,
              ),
            );
          }
          continue;
        }
        const stamp = this.now();
        for (const key of chunk) {
          const request = requests.get(key);
          if (request === undefined)
            throw new Error('The value job read-back lost its item.');
          const failed = read.failed.get(key);
          const observed = read.values.get(key);
          const result = read.missing.includes(key)
            ? notFound(request, 'read-back')
            : failed !== undefined
              ? classifyFailure(request, failed, 'read-back')
              : observed === undefined
                ? unknownOf(
                    request,
                    'invalid-response',
                    'verification-failed',
                    null,
                    'read-back',
                  )
                : compareUser(request, observed, options.fields, 'read-back');
          const value = resultValue(result, stamp);
          latest.set(key, value);
          if (
            typeof value['error'] !== 'string' ||
            value['error'] !== 'unknown'
          )
            pending.delete(key);
        }
      }
      pass = nextPass;
      anchor = this.now().getTime();
      const passFile: VerifyPassFile = {
        pass,
        completedAt: new Date(anchor).toISOString(),
        entries: keys.map((key) => ({ [key]: latest.get(key) ?? {} })),
      };
      await store.writeJson(
        batchResultsRoundPath(
          context.jobId,
          context.executionId,
          context.step,
          context.batch,
          pass,
        ),
        passFile,
        JOB_RESULTS_MAX_BYTES,
      );
    }

    const arrays: JobStepArrays = {
      success: [...input.success],
      failure: [],
    };
    for (const entry of input.failure) {
      const key = entityIdOf(entry);
      if (failureCode(entry) !== 'unknown') {
        arrays.failure.push(entry);
        continue;
      }
      const value = latest.get(key) ?? entry[key] ?? {};
      const settled: JobItem = { [key]: value };
      if (failureCode(settled) === null) arrays.success.push(settled);
      else arrays.failure.push(settled);
    }
    return arrays;
  }
}

/** Read one kept pass dispatch record (review round 2, R3). */
function verifyPassStartOf(
  value: unknown,
  pass: number,
): { readonly startedAt: number } {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('The value job read-back pass start file is invalid.');
  const record = value as Record<string, unknown>;
  const startedAt = record['startedAt'];
  if (
    record['pass'] !== pass ||
    typeof startedAt !== 'string' ||
    !Number.isFinite(Date.parse(startedAt))
  )
    throw new Error('The value job read-back pass start file is invalid.');
  return { startedAt: Date.parse(startedAt) };
}

/** Read one kept pass file of the read-back (review round 1, R3). */
function verifyPassOf(
  value: unknown,
  pass: number,
  unknownKeys: ReadonlySet<string>,
): { readonly completedAt: number; readonly entries: readonly JobItem[] } {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('The value job read-back pass file is invalid.');
  const record = value as Record<string, unknown>;
  const entries = record['entries'];
  const completedAt = record['completedAt'];
  if (
    record['pass'] !== pass ||
    typeof completedAt !== 'string' ||
    !Number.isFinite(Date.parse(completedAt)) ||
    !Array.isArray(entries)
  )
    throw new Error('The value job read-back pass file is invalid.');
  const parsed: JobItem[] = [];
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('The value job read-back pass file is invalid.');
    const entry = raw as JobItem;
    const key = entityIdOf(entry);
    const item = entry[key];
    if (
      !unknownKeys.has(key) ||
      item === undefined ||
      item === null ||
      typeof item !== 'object' ||
      Array.isArray(item)
    )
      throw new Error('The value job read-back pass file is invalid.');
    parsed.push({ [key]: item });
  }
  return { completedAt: Date.parse(completedAt), entries: parsed };
}

/** `updateEntityCache` of the value job: one apply call, then move the generation and publish (B2). */
class UserAttributeCacheStep extends UserAttributeStep implements JobCacheStep {
  readonly input = 'verifyApiData';

  async apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    if (success.length === 0) return { success: [], failure: [] };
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
          : this.now().toISOString();
      return {
        userId,
        observed,
        observedAt: at,
        covered,
      };
    });
    const rows = await this.dependencies.database.query(
      'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
      [
        context.customerId,
        context.executionId,
        context.batch,
        JSON.stringify(entities),
      ],
    );
    const answer = rows.rows[0]?.['result'];
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer))
      throw new Error('The value job cache call answered no result.');
    const applied = Number((answer as Record<string, unknown>)['applied']);
    if (!Number.isInteger(applied) || applied !== entities.length)
      throw new Error('The value job cache call applied another item count.');
    const changed = (answer as Record<string, unknown>)['changed'];
    if (!Array.isArray(changed) || changed.some((id) => typeof id !== 'string'))
      throw new Error(
        'The value job cache call answered an invalid change list.',
      );
    if (changed.length > 0) await this.publish(context, changed as string[]);
    return { success: [...success], failure: [] };
  }

  /** Move the user query generation and publish one `entity-batch`. Best effort. */
  private async publish(
    context: JobStepContext,
    ids: readonly string[],
  ): Promise<void> {
    try {
      await this.dependencies.cache.increment(
        queryGenerationKey('user', context.customerId),
      );
      await this.dependencies.cache.publish(
        entityEventsChannel(context.customerId),
        JSON.stringify({
          type: 'entity-batch',
          jobId: context.jobId,
          entityType: 'user',
          batch: context.batch,
          batchCount:
            context.batchCount >= 1
              ? context.batchCount
              : Math.max(1, context.batch + 1),
          ids: [...ids],
          removedIds: [],
        }),
      );
    } catch (failure) {
      warnSwallowedError('UserAttributeJob', failure);
    }
  }
}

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
  const update = new UserAttributeUpdateStep(dependencies);
  const verify = new UserAttributeVerifyStep(dependencies);
  const cache = new UserAttributeCacheStep(dependencies);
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

/** The one entity ID of one item. An item holds exactly one user. */
function entityIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one user ID.');
  return id;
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

/** The failure code of one result entry, or null for a success entry. */
function failureCode(entry: JobItem): string | null {
  const value: JobItemValue | undefined = Object.values(entry)[0];
  const code = value?.error;
  return typeof code === 'string' ? code : null;
}

/** One connection refusal value with its connection outcome. */
function connectionChanged(outcome: string, stamp: Date): JobItemValue {
  return {
    error: 'connection-changed',
    outcome: 'failed',
    connection: outcome,
    observedAt: stamp.toISOString(),
  };
}

/** The entry of an item that a cancel stopped before its request left the worker. */
function cancelledValue(stamp: Date): JobItemValue {
  return {
    error: 'cancelled',
    outcome: 'failed',
    observedAt: stamp.toISOString(),
  };
}

/** Convert one user settlement to the result entry of the job model. */
function resultValue(result: UserValueResult, stamp: Date): JobItemValue {
  const value: Record<string, unknown> = {
    outcome: result.outcome,
    observedAt: stamp.toISOString(),
  };
  if (result.outcome === 'unknown') {
    value['error'] = 'unknown';
    value['fallback'] = jobFailure(result.failure);
  } else if (result.outcome === 'failed') {
    value['error'] = jobFailure(result.failure);
  }
  if (result.reason !== null)
    value['reason'] = boundedResultText(result.reason);
  if (result.googleStatus !== null) value['googleStatus'] = result.googleStatus;
  if (result.googleReason !== null)
    value['googleReason'] = boundedResultText(result.googleReason);
  if (result.verifiedBy !== null) value['verifiedBy'] = result.verifiedBy;
  if (result.observed !== null) value['observed'] = result.observed;
  return value;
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
      throw new Error('The value answer holds no item of its round.');
    if (typeof value['error'] === 'string')
      arrays.failure.push({ [key]: value });
    else arrays.success.push({ [key]: value });
  }
  return arrays;
}

/**
 * A 404 of a write or a read settles Failed `not-found`. It removes no user (Ruling 5).
 */
export function notFound(
  user: WorkUser,
  verifiedBy: 'write-response' | 'read-back' | null,
): UserValueResult {
  return {
    ordinal: user.ordinal,
    outcome: 'failed',
    failure: 'not-found',
    reason: userAttributeFailureText('not-found'),
    googleStatus: 404,
    googleReason: 'notFound',
    verifiedBy,
    observed: null,
  };
}

/** One Unknown result, with the evidence of the answer that proved nothing (B section 7.3). */
export function unknownOf(
  user: WorkUser,
  failure: string,
  reason: string | null,
  googleStatus: number | null,
  verifiedBy: 'write-response' | 'read-back' | null,
): UserValueResult {
  return {
    ordinal: user.ordinal,
    outcome: 'unknown',
    failure,
    reason,
    googleStatus,
    googleReason: null,
    verifiedBy,
    observed: null,
  };
}

/**
 * One part failure of a write answer or a read-back (B section 7.3). Any failure after a transient
 * retry may follow an applied request, and an unreadable or aborted answer proves nothing, so those
 * outcomes stay Unknown for the read-back. A first-attempt refusal is definitive: 404 names a
 * missing user, `quota` names the exhausted budget, and every other status carries its Google
 * reason. A read-back failure always proves nothing (C10).
 */
export function classifyFailure(
  user: WorkUser,
  failed: BatchFailure,
  verifiedBy: 'write-response' | 'read-back',
): UserValueResult {
  const reason = verifiedBy === 'read-back' ? 'verification-failed' : null;
  const ambiguous =
    verifiedBy === 'read-back' ||
    failed.kind === 'invalid-response' ||
    failed.kind === 'transient' ||
    failed.kind === 'aborted' ||
    failed.attempts.transient > 0;
  if (ambiguous)
    return {
      ordinal: user.ordinal,
      outcome: 'unknown',
      failure: jobFailure(partFailureCode(failed)),
      reason,
      googleStatus: failed.status === 0 ? null : failed.status,
      googleReason: failed.reason,
      verifiedBy,
      observed: null,
    };
  if (failed.kind === 'not-found') return notFound(user, verifiedBy);
  return {
    ordinal: user.ordinal,
    outcome: 'failed',
    failure: jobFailure(partFailureCode(failed)),
    reason: failed.reason,
    googleStatus: failed.status === 0 ? null : failed.status,
    googleReason: failed.reason,
    verifiedBy,
    observed: null,
  };
}

/** The classification of one part of one envelope (B section 7.3). */
export function classifyPart(
  user: WorkUser,
  part: PartAnswer | undefined,
  fields: readonly WorkField[],
): UserValueResult {
  if (part === undefined)
    return unknownOf(user, 'invalid-response', null, null, null);
  const failed = part.failed;
  if (failed !== undefined)
    return classifyFailure(user, failed, 'write-response');
  const observation = part.observation;
  // A 2xx answer that carries no user resource proves no value (C11).
  if (observation === undefined)
    return unknownOf(user, 'invalid-response', null, 200, null);
  const observed = observation.customSchemas ?? {};
  return compareUser(user, observed, fields, 'write-response');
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
