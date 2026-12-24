import {
  JOB_RESULTS_MAX_BYTES,
  boundedResultText,
  entityEventsChannel,
  jobFailureSchema,
  queryGenerationKey,
  userAttributeFailureText,
  type JobFailure,
} from '@campus/application-contracts';
import type {
  BatchFailure,
  BatchResponseEvent,
  BatchResult,
  CredentialCipher,
  DelegatedCredential,
  ValueSendGate,
} from '@campus/google-connection';
import { ValueSendRefused } from '@campus/google-connection';
import { batchResultsRoundPath } from '@campus/job-files';
import { partFailureCode } from './device-update';
import { warnSwallowedError } from './error-log';
import type { EntityCache } from './entity-cache';
import {
  JobSendGateFault,
  finishedFailure,
  sendCancelled,
  type JobCacheStep,
  type JobExternalStep,
  type JobItem,
  type JobItemValue,
  type JobStepArrays,
  type JobStepContext,
  type JobVerifyStep,
} from './job-types';

/**
 * The shared user write steps of the job execution design (sections 2.3, 4.6, 5.5, 6.2, 7.1 to
 * 7.3, 8, 10, and 14 slice 8b). A family runs the steps `updateApiData`, `verifyApiData`, and
 * `updateEntityCache` in that order (Ruling 2).
 *
 * `updateApiData` sends one Google write per round and never writes the EntityCache. `verifyApiData`
 * reads back `unknown` users only, 30 seconds after the last write answer, in chunks of 250, for
 * at most three passes. Only `updateEntityCache` writes the EntityCache, and it moves the user
 * query generation and publishes one user `entity-batch` event after that write commits.
 *
 * The family supplies the request of one user, the comparison of an answer or a read-back with
 * the wanted value, and the cache write. A family without a read-back omits its reader.
 */

/** B section 7.3: the read-back starts 30 seconds after the write answer or later. */
export const READ_BACK_DELAY_SECONDS = 30;

/** The chunk bound of one masked read-back (Ruling 4). */
const READ_BACK_CHUNK = 250;
/** The automatic pass bound of the read-back (Ruling 4). */
const READ_BACK_PASSES = 3;

const DEFAULT_WRITE_TIMEOUT_MS = 60_000;
const DEFAULT_READ_TIMEOUT_MS = 25_000;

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
export interface UserWriteConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
  readonly delegatedSubject?: string | null;
}

/** The database surface of the shared user write steps. */
export interface UserWriteDatabase {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The fields that the shared steps read from the request of one user. */
export interface UserWriteUser {
  readonly ordinal: number;
  readonly userId: string;
  readonly primaryEmail: string;
}

/** One user settlement of one write answer or read-back (B section 7.3). */
export interface UserWriteResult {
  ordinal: number;
  outcome: 'succeeded' | 'failed' | 'unknown';
  failure: string | null;
  reason: string | null;
  googleStatus: number | null;
  googleReason: string | null;
  verifiedBy: 'write-response' | 'read-back' | null;
  observed: unknown;
}

/** One part answer of one envelope. */
export interface UserWritePartAnswer<Answer> {
  observation?: Answer;
  failed?: BatchFailure;
}

/** The job options that the shared steps require. */
export interface UserWriteOptions {
  readonly roundSize: number;
}

/** One read-back answer of one chunk. */
export interface UserWriteReadAnswer<Observation> {
  readonly values: Map<string, Observation>;
  readonly missing: readonly string[];
  readonly failed: Map<string, BatchFailure>;
}

/** The Google write call of one envelope. */
export interface UserWriteSender<Request, Answer> {
  send(
    credential: DelegatedCredential,
    requests: readonly Request[],
    signal: AbortSignal,
    beforeSend: ValueSendGate,
    onResponse: (event: BatchResponseEvent<Answer>) => void | Promise<void>,
  ): Promise<BatchResult<Answer>>;
}

/** The masked read-back call of unknown users. A family without a read-back omits it. */
export interface UserWriteReader<
  Options extends UserWriteOptions,
  Observation,
> {
  /** The Google field mask of one read-back. */
  mask(options: Options): readonly string[];
  /** One masked read of one chunk of users. */
  read(
    credential: DelegatedCredential,
    userIds: readonly string[],
    mask: readonly string[],
    signal: AbortSignal,
  ): Promise<UserWriteReadAnswer<Observation>>;
}

/** The shared dependencies of the user write steps. Tests pass doubles. */
export interface UserWriteDependencies<
  Request extends UserWriteUser,
  Options extends UserWriteOptions,
  Answer,
  ReadObservation,
> {
  readonly database: UserWriteDatabase;
  readonly credential: Pick<CredentialCipher, 'open'>;
  readonly writer: UserWriteSender<Request, Answer>;
  readonly reader?: UserWriteReader<Options, ReadObservation>;
  readonly cache: Pick<EntityCache, 'increment' | 'publish'>;
  readonly now?: () => Date;
  readonly sleep?: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly writeTimeoutMilliseconds?: number;
  readonly readTimeoutMilliseconds?: number;
}

/** One user that a family refuses right before the send. The user never leaves the worker. */
export type UserWriteRefusal =
  | { readonly outcome: 'failed'; readonly failure: JobFailure }
  | { readonly outcome: 'skipped'; readonly reason: string };

/**
 * The three inputs of one user write family: the request of one user, the comparison of an answer
 * or a read-back with the wanted value, and the cache write. `options` parses the family job
 * options. A family can also refuse users before the send and name the code of a failed part.
 */
export interface UserWriteOperation<
  Request extends UserWriteUser,
  Options extends UserWriteOptions,
  Answer,
  ReadObservation,
> {
  /** Parse the job options of one step call. */
  options(raw: Readonly<Record<string, unknown>>): Options;
  /** The request of one user. */
  request(item: JobItem, ordinal: number, options: Options): Request;
  /**
   * Refuse users right before the send (S4 design section 6). It gets only the users that this
   * call sends, and it runs before the gate records a user in the journal. A throw sends nothing,
   * and the frame repeats the step. A family without it refuses nobody.
   */
  refuse?(
    requests: readonly Request[],
    context: JobStepContext,
  ): Promise<ReadonlyMap<string, UserWriteRefusal>>;
  /** The failure code of one failed part. A family without it keeps `partFailureCode`. */
  readonly partFailure?: (failed: BatchFailure) => string;
  /** Compare an answer or a read-back with the wanted value of one request. */
  compare(
    request: Request,
    observed: Answer | ReadObservation,
    options: Options,
    verifiedBy: 'write-response' | 'read-back',
  ): UserWriteResult;
  /** Write the cache of the success items and answer the changed user IDs. */
  cacheWrite(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<readonly string[]>;
}

/** The three step handlers that one user write family registers. */
export interface UserWriteSteps {
  readonly updateApiData: JobExternalStep;
  readonly verifyApiData: JobVerifyStep;
  readonly updateEntityCache: JobCacheStep;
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
abstract class UserWriteStep<
  Request extends UserWriteUser,
  Options extends UserWriteOptions,
  Answer,
  ReadObservation,
> {
  protected readonly dependencies: UserWriteDependencies<
    Request,
    Options,
    Answer,
    ReadObservation
  >;
  protected readonly operation: UserWriteOperation<
    Request,
    Options,
    Answer,
    ReadObservation
  >;

  constructor(
    dependencies: UserWriteDependencies<
      Request,
      Options,
      Answer,
      ReadObservation
    >,
    operation: UserWriteOperation<Request, Options, Answer, ReadObservation>,
  ) {
    this.dependencies = dependencies;
    this.operation = operation;
  }

  protected now(): Date {
    return this.dependencies.now?.() ?? new Date();
  }

  protected async connection(
    context: JobStepContext,
  ): Promise<UserWriteConnection> {
    const rows = await this.dependencies.database.query(
      'SELECT cc.read_job_step_connection($1,$2) AS result',
      [context.customerId, context.executionId],
    );
    const result = rows.rows[0]?.['result'];
    if (result === null || typeof result !== 'object' || Array.isArray(result))
      throw new Error('The job step connection read answered no result.');
    return result as UserWriteConnection;
  }

  protected open(
    connection: UserWriteConnection,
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

/** `updateApiData` of a user write family: rounds of `options.roundSize` (Ruling 4). */
class UserWriteSendStep<
    Request extends UserWriteUser,
    Options extends UserWriteOptions,
    Answer,
    ReadObservation,
  >
  extends UserWriteStep<Request, Options, Answer, ReadObservation>
  implements JobExternalStep
{
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    const parsed = this.operation.options(options);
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
    const options = this.operation.options(context.options);
    const requests = group.map((item, index) =>
      this.operation.request(item, index, options),
    );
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
    const unsent: Request[] = [];
    for (const request of requests) {
      const answered = snapshot.answers.get(request.userId);
      if (answered !== undefined) {
        values.set(request.userId, answered);
        continue;
      }
      // A request that left without an answer never goes out again. The read-back decides.
      if (snapshot.sent.has(request.userId)) {
        values.set(
          request.userId,
          resultValue(
            unknownOf(request, 'network-failure', null, null, null),
            this.now(),
          ),
        );
        continue;
      }
      unsent.push(request);
    }
    if (unsent.length === 0) return arraysOf(group, values);
    // The gate reads the cancel request at the last point before the envelope (t_d9c51c96).
    if (context.cancelRequested === true || context.stop !== undefined) {
      const stamp = this.now();
      for (const request of unsent)
        values.set(
          request.userId,
          context.stop === undefined
            ? cancelledValue(stamp)
            : { error: 'skipped', reason: context.stop },
        );
      return arraysOf(group, values);
    }

    // Each Google call reads the connection first. A changed connection sends nothing.
    const first = await this.readyCredential(context);
    if ('refusal' in first) {
      for (const request of unsent) values.set(request.userId, first.refusal);
      return arraysOf(group, values);
    }
    const credential = first.credential;

    // The family refuses users here, before the gate records a user in the journal. A refused user
    // gets no journal record and no request.
    const refused = await this.operation.refuse?.(unsent, context);
    const toSend = unsent.filter((request) => {
      const refusal = refused?.get(request.userId);
      if (refusal === undefined) return true;
      values.set(request.userId, refusedValue(refusal, this.now()));
      return false;
    });
    if (toSend.length === 0) return arraysOf(group, values);
    const byId = new Map(toSend.map((request) => [request.userId, request]));

    // Settle and journal one part answer as soon as its answer arrives (review round 1, R2). A
    // later gate refusal or read fault then keeps the answers that already settled.
    const settle = async (
      userId: string,
      part: UserWritePartAnswer<Answer>,
    ): Promise<void> => {
      const user = byId.get(userId);
      if (user === undefined || values.has(userId)) return;
      const value = resultValue(
        classifyPart(this.operation, user, part, options),
        this.now(),
      );
      values.set(userId, value);
      if (journal !== undefined) await journal.answered(userId, value);
    };

    let result: BatchResult<Answer>;
    const sent = new Set<string>();
    const recorded = new Set<string>();
    // The last HTTP status of each user that waits for a repeat. Status 0 means no answer.
    const lastStatus = new Map<string, number>();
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
            ? toSend.map((request) => request.userId)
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
      const onResponse = async (
        event: BatchResponseEvent<Answer>,
      ): Promise<void> => {
        try {
          if (event.outcome.kind === 'success')
            await settle(event.id, { observation: event.outcome.page });
          else if (event.outcome.kind === 'retry')
            lastStatus.set(event.id, event.status);
          else if (
            event.outcome.kind === 'failed' &&
            event.outcome.failure.kind !== 'aborted'
          )
            await settle(event.id, { failed: event.outcome.failure });
        } catch (error) {
          throw new JobSendGateFault(error);
        }
      };
      result = await this.dependencies.writer.send(
        credential,
        toSend,
        writeSignal,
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
        // unresolved sent items uncertain (review round 1, R2). As in `classifyFailure`, a user
        // without an HTTP answer never reads a refusal of Google (Users S4-W3).
        for (const request of toSend) {
          if (values.has(request.userId)) continue;
          const value = sent.has(request.userId)
            ? resultValue(
                unknownOf(
                  request,
                  lastStatus.get(request.userId)
                    ? 'request-failed'
                    : 'network-failure',
                  null,
                  null,
                  null,
                ),
                stamp,
              )
            : context.stop === undefined
              ? cancelledValue(stamp)
              : { error: 'skipped', reason: context.stop };
          values.set(request.userId, value);
          if (sent.has(request.userId) && journal !== undefined)
            await journal.answered(request.userId, value);
        }
        return arraysOf(group, values);
      }
      const code =
        error instanceof Error && 'code' in error
          ? jobFailure(String((error as { code: unknown }).code))
          : 'request-failed';
      for (const request of toSend) {
        if (values.has(request.userId)) continue;
        const value = stopErrors.has(code)
          ? resultValue(
              {
                ordinal: request.ordinal,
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
          : resultValue(unknownOf(request, code, null, null, null), stamp);
        values.set(request.userId, value);
        if (journal !== undefined)
          await journal.answered(request.userId, value);
      }
      return arraysOf(group, values);
    }

    const stamp = this.now();
    const parts = new Map<string, UserWritePartAnswer<Answer>>();
    for (const request of toSend) {
      const pages = result.succeeded.get(request.userId);
      if (pages !== undefined) {
        parts.set(request.userId, { observation: pages[pages.length - 1] });
        continue;
      }
      const failed = result.failed.get(request.userId);
      if (failed !== undefined) parts.set(request.userId, { failed });
    }
    for (const request of toSend) {
      if (values.has(request.userId)) continue;
      const value = resultValue(
        classifyPart(
          this.operation,
          request,
          parts.get(request.userId),
          options,
        ),
        stamp,
      );
      values.set(request.userId, value);
      if (journal !== undefined) await journal.answered(request.userId, value);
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

/** `verifyApiData` of a user write family: read back `unknown` users only (Ruling 4, guard G3). */
class UserWriteVerifyStep<
    Request extends UserWriteUser,
    Options extends UserWriteOptions,
    Answer,
    ReadObservation,
  >
  extends UserWriteStep<Request, Options, Answer, ReadObservation>
  implements JobVerifyStep
{
  readonly input = 'updateApiData';

  async verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = this.operation.options(context.options);
    const requests = new Map<string, Request>();
    for (const [index, item] of data.entries()) {
      const request = this.operation.request(item, index, options);
      requests.set(request.userId, request);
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
    const reader = this.dependencies.reader;
    if (reader === undefined)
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

    const mask = reader.mask(options);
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
          // The request of each of these users left, so a changed connection proves nothing about
          // them (Users S4-W3). Each user keeps its recorded Unknown entry, and no later pass
          // reads it through the new connection.
          for (const key of chunk) pending.delete(key);
          continue;
        }
        let read: UserWriteReadAnswer<ReadObservation>;
        try {
          read = await reader.read(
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
              ? classifyFailure(
                  request,
                  failed,
                  'read-back',
                  this.operation.partFailure,
                )
              : observed === undefined
                ? unknownOf(
                    request,
                    'invalid-response',
                    'verification-failed',
                    null,
                    'read-back',
                  )
                : this.operation.compare(
                    request,
                    observed,
                    options,
                    'read-back',
                  );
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

/**
 * `updateEntityCache` of a user write family: one cache write call, then move the generation and
 * publish (B2).
 */
class UserWriteCacheStep<
    Request extends UserWriteUser,
    Options extends UserWriteOptions,
    Answer,
    ReadObservation,
  >
  extends UserWriteStep<Request, Options, Answer, ReadObservation>
  implements JobCacheStep
{
  readonly input = 'verifyApiData';

  async apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    if (success.length === 0) return { success: [], failure: [] };
    const changed = await this.operation.cacheWrite(success, context);
    if (changed.length > 0) await this.publish(context, changed);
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

/** The one entity ID of one item. An item holds exactly one user. */
export function entityIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one user ID.');
  return id;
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

/** The entry of a user that its family refused before its request left the worker. */
function refusedValue(refusal: UserWriteRefusal, stamp: Date): JobItemValue {
  if (refusal.outcome === 'skipped')
    return { error: 'skipped', reason: refusal.reason };
  return {
    error: refusal.failure,
    outcome: 'failed',
    observedAt: stamp.toISOString(),
  };
}

/** The changed user IDs of one cache call that applied exactly `count` users. */
export function changedUsers(
  answer: { readonly rows: readonly Record<string, unknown>[] },
  count: number,
): readonly string[] {
  const result = answer.rows[0]?.['result'];
  if (result === null || typeof result !== 'object' || Array.isArray(result))
    throw new Error('The user write cache call answered no result.');
  const { applied, changed } = result as Record<string, unknown>;
  if (Number(applied) !== count)
    throw new Error('The user write cache call applied another item count.');
  if (!Array.isArray(changed) || changed.some((id) => typeof id !== 'string'))
    throw new Error(
      'The user write cache call answered an invalid change list.',
    );
  return changed as string[];
}

/**
 * The execution failure code of a user write family. One code that every failure entry holds is the
 * code of the job. An Unknown entry holds its code in `fallback`.
 */
export function userWriteFailure(
  status: string,
  failure: readonly JobItem[],
): string | null {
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
}

/** Convert one user settlement to the result entry of the job model. */
function resultValue(result: UserWriteResult, stamp: Date): JobItemValue {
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
function notFound(
  user: UserWriteUser,
  verifiedBy: 'write-response' | 'read-back' | null,
): UserWriteResult {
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
function unknownOf(
  user: UserWriteUser,
  failure: string,
  reason: string | null,
  googleStatus: number | null,
  verifiedBy: 'write-response' | 'read-back' | null,
): UserWriteResult {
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
 * reason. A read-back failure always proves nothing (C10). An Unknown part with status 0 got no
 * HTTP answer, so it reads `network-failure` and never a refusal of Google (Users S4-W3). A token
 * failure has status 0 too, and it keeps its own code.
 */
function classifyFailure(
  user: UserWriteUser,
  failed: BatchFailure,
  verifiedBy: 'write-response' | 'read-back',
  partFailure: (failed: BatchFailure) => string = partFailureCode,
): UserWriteResult {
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
      failure:
        failed.status === 0 && failed.kind !== 'auth'
          ? 'network-failure'
          : jobFailure(partFailure(failed)),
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
    failure: jobFailure(partFailure(failed)),
    reason: failed.reason,
    googleStatus: failed.status === 0 ? null : failed.status,
    googleReason: failed.reason,
    verifiedBy,
    observed: null,
  };
}

/** The classification of one part of one envelope (B section 7.3). */
function classifyPart<
  Request extends UserWriteUser,
  Options extends UserWriteOptions,
  Answer,
  ReadObservation,
>(
  operation: UserWriteOperation<Request, Options, Answer, ReadObservation>,
  user: Request,
  part: UserWritePartAnswer<Answer> | undefined,
  options: Options,
): UserWriteResult {
  if (part === undefined)
    return unknownOf(user, 'invalid-response', null, null, null);
  const failed = part.failed;
  if (failed !== undefined)
    return classifyFailure(
      user,
      failed,
      'write-response',
      operation.partFailure,
    );
  const observation = part.observation;
  // A 2xx answer that carries no user resource proves no value (C11).
  if (observation === undefined)
    return unknownOf(user, 'invalid-response', null, 200, null);
  return operation.compare(user, observation, options, 'write-response');
}

/** The three steps of one user write family. */
export function userWriteSteps<
  Request extends UserWriteUser,
  Options extends UserWriteOptions,
  Answer,
  ReadObservation,
>(
  dependencies: UserWriteDependencies<
    Request,
    Options,
    Answer,
    ReadObservation
  >,
  operation: UserWriteOperation<Request, Options, Answer, ReadObservation>,
): UserWriteSteps {
  return {
    updateApiData: new UserWriteSendStep(dependencies, operation),
    verifyApiData: new UserWriteVerifyStep(dependencies, operation),
    updateEntityCache: new UserWriteCacheStep(dependencies, operation),
  };
}
