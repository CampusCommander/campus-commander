import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
  jobFailureSchema,
  type AuditEntityOutcome,
} from '@campus/application-contracts';
import { createHash, randomUUID } from 'node:crypto';
import {
  JobFileExistsError,
  JobFileNotFoundError,
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import type {
  JobBatchPlan,
  JobBatchSingleStep,
  JobCacheStep,
  JobExternalStep,
  JobFinishedContext,
  JobFollowUp,
  JobItem,
  JobItemScope,
  JobItemValue,
  JobListItemPage,
  JobListStep,
  JobOutputsContext,
  JobSingleStep,
  JobPollContext,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobStepJournal,
  JobStepJournalSnapshot,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';
import {
  afterSteps,
  beforeSteps,
  finishedFailure,
  JobListFailure,
} from './job-types';
import { EntityCacheError } from './entity-cache';
import { BatchSlots } from './batch-slots';

/**
 * The step endpoint frame of the job execution design (sections 5 to 7, 9, 14 slice 4). Kestra
 * calls one endpoint per step or batch (decision B). Every file uses the write-once store,
 * every state change uses one 040 function, and a retry answers the recorded state (Kestra spike).
 */

/** The batched step names of the frame. `begin`, `split`, and `finalize` are frame steps. */
export type JobBatchedStepName = Exclude<JobStepName, 'split' | 'finalize'>;

/**
 * The jobConfig cap. Review R4 aligns the reader with the API writer: both use the largest one-batch
 * input bound of the shared contracts, so a raised bound moves the writer and the reader together.
 * A file above the cap answers 503 and the batch retries, as a storage fault does.
 */
const maximumJobConfigBytes = JOB_BATCH_INPUT_MAX_BYTES;

/**
 * One jobConfig read at a time in the worker process (card t_b3b7e9d9). A large jobConfig of
 * 50,000 users holds hundreds of MB while it parses, so a second read waits until the first call
 * dropped its item list. The read and the projection of its caller run under the same turn.
 */
let jobConfigReadQueue: Promise<void> = Promise.resolve();
async function serializedJobConfigRead<T>(work: () => Promise<T>): Promise<T> {
  const previous = jobConfigReadQueue;
  let release: () => void = () => undefined;
  jobConfigReadQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

/**
 * The name-based UUID of one follow-up job (slice 7c1 Ruling 7): RFC 4122 version 5 over the
 * execution ID and the type. A repeated `finalize` derives the same ID and finds the existing row.
 */
const followUpNamespace = Buffer.from(
  '6ba7b8109dad11d180b400c04fd430c8',
  'hex',
);
function followUpJobId(executionId: string, type: string): string {
  const bytes = createHash('sha1')
    .update(followUpNamespace)
    .update(`${executionId}:${type}`)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/** The full sync types enter through their admission wrapper, as in `JobStart` (slice 7b). */
const fullSyncFollowUpTypes = new Set(['deviceFullSync', 'userFullSync']);
const definitiveFollowUpRefusalDetails = new Set([
  'permission-changed',
  'connection-changed',
  'job-type-unavailable',
  'domain-scope-required',
  'device-sync-running',
  'user-sync-running',
]);
/**
 * True only when the admission function refused the follow-up before any row insert. Any other
 * create error can hide an accepted row, so the caller reconciles its deterministic job ID
 * (review round 1, R2).
 */
function isDefinitiveFollowUpRefusal(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const code = error['code'];
  if (code === '22023' || code === '42501') return true;
  if (code === 'P0001' || code === undefined) {
    const detail = error['detail'];
    return (
      typeof detail === 'string' && definitiveFollowUpRefusalDetails.has(detail)
    );
  }
  return false;
}
/**
 * The batch-file cap. Review round 2 R4b: the whole-job input bound admits a jobConfig whose
 * escaping expands past 64 MiB, and one batch of that file is still smaller than the whole file.
 * The writer and every reader use the same shared bound, so an admitted batch always loads.
 */
const maximumBatchFileBytes = JOB_BATCH_INPUT_MAX_BYTES;
/**
 * The aggregate results-file cap (review rounds 3 R4c and 4 R4d). The start path refuses a job
 * whose own bound exceeds this one, the frame writes under it, and every reader reads under it.
 * The shared contract sets it to the string capacity of the runtime, because one `JSON.stringify`
 * call serializes and one `toString` decodes the whole document (review round 4 R4d).
 */
const maximumResultsFileBytes = JOB_RESULTS_MAX_BYTES;
/** The page limit of a listing. The Google readers stop at the same number (`maximumPages`). */
const maximumListingPages = 10_000;
/**
 * The maximum rows of one `cc.record_entity_jobs` call (audit design 2.3 Writer). The SQL writer
 * refuses a page above 1,000 rows with 22023.
 */
const maximumIndexRows = 1_000;
/**
 * The cap of one round journal entry (review round 1, R1). An entry holds the request IDs of one
 * send or one answered item, so it stays far under this bound.
 */
const maximumJournalBytes = 1_048_576;
/**
 * The claim attempt that ends the sends of one batch on the errors branch (Users S4-W3): the
 * largest `integer` of PostgreSQL, so no batch call holds a higher one.
 */
const closingAttempt = 2_147_483_647;
/**
 * One poll call of a user write job starts no new batch after this time (Users S4-W5). A job can
 * hold 100,000 users, and the flow ends a call after one hour.
 */
const maximumUserPollMs = 600_000;
/** The read faults of a job file that a repeated `finalize` can clear. */
const passingReadFaults: ReadonlySet<string> = new Set([
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EAGAIN',
]);

export interface JobStepIdentity {
  readonly customerId: string;
  readonly jobId: string;
  readonly correlationId: string;
}

export interface JobStepBeginRequest extends JobStepIdentity {
  readonly step: 'begin';
  readonly kestraExecutionId: string;
  /** Ruling 5: `start` (the default) or `schedule`. */
  readonly trigger?: 'start' | 'schedule';
}

/** Ruling 2: the `scheduleClaim` request beside the step schemas. It is not a job step. */
export interface JobStepScheduleClaimRequest {
  readonly step: 'scheduleClaim';
  readonly customerId: string;
  readonly jobId: string;
  readonly scheduleId: string;
  readonly kestraExecutionId: string;
  readonly dueAt: string;
}

export interface JobStepScheduleClaimAnswer {
  readonly run: boolean;
  readonly reason?: 'overlap' | 'paused' | 'gone' | 'ended';
}

/** Ruling 10: the detail cache expiry request beside the step schemas. It is not a job step. */
export interface JobStepExpireDetailsRequest {
  readonly step: 'expireJobDetails';
}

export interface JobStepExpireDetailsAnswer {
  readonly removed: number;
}

export interface JobStepSplitRequest extends JobStepIdentity {
  readonly step: 'split';
  readonly executionId: string;
}

export interface JobStepBatchRequest extends JobStepIdentity {
  readonly step: JobBatchedStepName;
  readonly executionId: string;
  readonly batch: number;
  readonly attempt: number;
}

/**
 * One poll round of one job execution (design 6.2, ruling Q10; card 6b scope item 1). The flow
 * reads the step name from its own `split` answer, so this form carries no step rule (rule B). The
 * `round` and `attempt` of the Kestra task build the claim attempt of every open batch. `failed`
 * marks the poll loop of the Kestra `errors` branch, which starts again at round 0.
 */
export interface JobStepPollRequest extends JobStepIdentity {
  readonly step: JobBatchedStepName;
  readonly executionId: string;
  readonly round: number;
  readonly attempt: number;
  readonly failed?: true;
}

/** `failed` marks the Kestra `errors` branch (design 6.2 step 4). */
export interface JobStepFinalizeRequest extends JobStepIdentity {
  readonly step: 'finalize';
  readonly executionId: string;
  readonly failed?: true;
}

/**
 * One call of a step without batches (eng-lead ruling 3). The body holds the step, the job
 * identity, the execution, and the attempt, and no batch number.
 */
export interface JobStepSingleRequest extends JobStepIdentity {
  readonly step: JobBatchedStepName;
  readonly executionId: string;
  readonly attempt: number;
}

export type JobStepRequest =
  | JobStepBeginRequest
  | JobStepSplitRequest
  | JobStepBatchRequest
  | JobStepSingleRequest
  | JobStepPollRequest
  | JobStepFinalizeRequest
  | JobStepScheduleClaimRequest
  | JobStepExpireDetailsRequest;

/** A request of a job step task, without the schedule claim or the expiry call. */
type JobStepDispatchRequest = Exclude<
  JobStepRequest,
  JobStepScheduleClaimRequest | JobStepExpireDetailsRequest
>;

/** A request of the errors branch that reads the records of one batch. */
type JobStepRecordRequest = JobStepFinalizeRequest | JobStepPollRequest;

export interface JobStepBeginAnswer {
  readonly executionId: string;
  readonly number: number;
  /** The steps before `split`, in workflow order (eng-lead ruling 2). */
  readonly head: readonly JobStepName[];
  /** The single steps that run before `split`, in workflow order (slice 9a ruling 3). */
  readonly before: readonly JobStepName[];
}

export interface JobStepSplitAnswer {
  readonly batches: number[];
  /** The batched steps of the job type, in workflow order (slice 5 scope item 1). */
  readonly steps: readonly JobStepName[];
  /** The steps after the last batch, in workflow order (eng-lead ruling 2). */
  readonly tail: readonly JobStepName[];
  /** The single steps that run after the last batch for these options (slice 9a ruling 3). */
  readonly after: readonly JobStepName[];
  /** The poll step of the type, which the job flow runs after every batch (card 6b scope item 1). */
  readonly pollStep?: JobStepName;
}

export interface JobStepBatchAnswer {
  readonly outcome: 'succeeded' | 'cancelled' | 'done' | 'stale';
  readonly successCount: number;
  readonly failureCount: number;
}

export interface JobStepFinalizeAnswer {
  readonly status: string;
  readonly successCount: number;
  readonly failureCount: number;
  /** The follow-up job IDs that the type's `followUps` hook named (slice 7c1 Ruling 7). */
  readonly followUpJobIds?: string[];
}

/** The answer of a step without batches. Every outcome answers 200 (eng-lead ruling 3). */
export interface JobStepSingleAnswer {
  readonly outcome:
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'skipped'
    | 'done'
    | 'stale'
    | 'busy';
}

/**
 * The answer of one poll round (card 6b scope item 1, ruling 3). The flow reads these two values
 * only: `done` for the loop condition and `waitSeconds` for the wait task. The worker chooses both.
 */
export interface JobStepPollAnswer {
  /** True when no poll batch holds an `issued` entry any more. */
  readonly done: boolean;
  /** The seconds to the earliest `pollAfter`, at least 0. */
  readonly waitSeconds: number;
}

export type JobStepAnswer =
  | JobStepBeginAnswer
  | JobStepSplitAnswer
  | JobStepBatchAnswer
  | JobStepSingleAnswer
  | JobStepPollAnswer
  | JobStepFinalizeAnswer
  | JobStepScheduleClaimAnswer
  | JobStepExpireDetailsAnswer;

/** The frame surface that the dispatch route calls, so a test passes a scripted runner. */
export interface JobStepRunner {
  run(request: JobStepRequest, signal: AbortSignal): Promise<JobStepAnswer>;
}

/** The database surface of the frame. One transaction holds the claim through publication (R3). */
export interface JobStepTransaction {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}
export interface JobStepDatabase extends JobStepTransaction {
  transaction<T>(work: (tx: JobStepTransaction) => Promise<T>): Promise<T>;
}

export interface JobStepFrameOptions {
  readonly database: JobStepDatabase;
  readonly store: JobFileStore;
  readonly types: ReadonlyMap<string, JobTypeDefinition>;
  /** The clock of the results file. A test pins it; the worker uses the wall clock. */
  readonly now?: () => Date;
}

/** The step statuses that admit no later work (design 4.3). A poll round that finds one answers done. */
const terminalStepStatuses: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
]);

/** The terminal statuses of an execution (design 4.2). */
const terminalStatuses: ReadonlySet<string> = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

/** One refusal of the frame. The answer holds the code only, never the SQL message. */
export class JobStepError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string) {
    super(code);
    this.name = 'JobStepError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface JobRow {
  readonly jobId: string;
  readonly customerId: string;
  readonly displayId: string;
  readonly type: string | null;
  readonly configPath: string | null;
  readonly batchSize: number | null;
  readonly createdAt: string | null;
}

interface JobConfig {
  readonly type: string;
  readonly jobId: string;
  readonly customerId: string;
  readonly batchSize: number;
  readonly options: Record<string, unknown>;
  readonly data: Record<string, unknown>;
}

interface ExecutionStepView {
  readonly name: JobStepName;
  readonly position: number;
  readonly status: string;
  readonly batchCount: number | null;
  readonly batchesDone: number | null;
}

interface ExecutionView {
  readonly executionId: string;
  readonly jobId: string;
  readonly status: string;
  readonly startedAt: string | null;
  readonly cancelRequested: boolean;
  readonly steps: ExecutionStepView[];
}

interface ResultsFile {
  readonly jobId: string;
  readonly executionId: string;
  readonly status: string;
  readonly startedAt: string | null;
  readonly finishedAt: string;
  readonly success: JobItem[];
  readonly failure: JobItem[];
  /** The optional `outputs` object of a type (design 5.6, slice 9a scope item 1). */
  readonly outputs?: Record<string, unknown>;
  /**
   * The failure code that the single steps established, when it differs from the derivation of
   * `finishedFailure`. A replay and a lost summary record it again, so the execution keeps one
   * reason (review R4).
   */
  readonly failureCode?: string | null;
}

export class JobStepFrame implements JobStepRunner {
  private readonly options: JobStepFrameOptions;
  /** The plan signal. A batch plan reads files only, so it holds no abortable call. */
  private readonly neverAborted = new AbortController().signal;
  /** The batch slots of the types that bound their memory (card S5-B5). */
  private readonly batchSlots = new Map<string, BatchSlots>();

  constructor(options: JobStepFrameOptions) {
    this.options = options;
  }

  async run(
    request: JobStepRequest,
    signal: AbortSignal,
  ): Promise<JobStepAnswer> {
    this.log(request, 'start');
    try {
      const answer =
        request.step === 'scheduleClaim'
          ? await this.scheduleClaim(request)
          : request.step === 'expireJobDetails'
            ? await this.expireJobDetails()
            : await this.dispatch(request, signal);
      this.log(request, `done ${JSON.stringify(answer)}`);
      return answer;
    } catch (error) {
      throw this.refusal(request, error);
    }
  }

  /** Ruling 2: the run gate of one schedule trigger. It reads the SQL answer only. */
  private async scheduleClaim(
    request: JobStepScheduleClaimRequest,
  ): Promise<JobStepScheduleClaimAnswer> {
    try {
      const answer = await this.state('cc.claim_job_schedule_run', [
        request.customerId,
        request.jobId,
        request.scheduleId,
        request.kestraExecutionId,
        request.dueAt,
      ]);
      const reason = answer['reason'];
      return {
        run: answer['run'] === true,
        ...(reason === 'overlap' ||
        reason === 'paused' ||
        reason === 'gone' ||
        reason === 'ended'
          ? { reason }
          : {}),
      };
    } catch (error) {
      const code = systemCode(error);
      if (error instanceof JobStepError) throw error;
      if (code === '22023') throw new JobStepError(409, 'job-state-refused');
      if (code === '22P02' || code === '22007' || code === '22008')
        throw new JobStepError(400, 'invalid-payload');
      throw new JobStepError(503, 'job-step-unavailable');
    }
  }

  /** Ruling 10: the detail cache expiry of design section 6.7. It calls the granted function once. */
  private async expireJobDetails(): Promise<JobStepExpireDetailsAnswer> {
    const rows = await this.query('SELECT cc.expire_job_details() AS result');
    const removed = rows[0]?.['result'];
    if (
      typeof removed !== 'number' ||
      !Number.isInteger(removed) ||
      removed < 0
    )
      throw new JobStepError(503, 'job-step-unavailable');
    return { removed };
  }

  private async dispatch(
    request: JobStepDispatchRequest,
    signal: AbortSignal,
  ): Promise<JobStepAnswer> {
    switch (request.step) {
      case 'begin':
        return await this.begin(request);
      case 'split':
        return await this.split(request);
      case 'finalize':
        return await this.finalize(request);
      default:
        // A poll request holds a round and no batch (card 6b). A body with a batch number is one
        // batch. A body without one is a step (ruling 3).
        if ('round' in request) return await this.poll(request, signal);
        return 'batch' in request
          ? await this.batchStep(request, signal)
          : await this.singleStep(request, signal);
    }
  }

  /** Design 6.2 step 0. */
  private async begin(
    request: JobStepBeginRequest,
  ): Promise<JobStepBeginAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const head = definition.head ?? [];
    // Every step row is created here, in workflow order: the head steps, the single steps before
    // `split`, the batched steps, every possible `after` step, and the tail steps (eng-lead ruling
    // 2, slice 9a scope item 1). A step that these options leave out stays pending and `finalize`
    // ends it `skipped`.
    const steps = [
      ...head,
      ...beforeSteps(definition),
      ...definition.steps,
      ...(definition.after ?? []),
      ...(definition.tail ?? []),
    ];
    for (const step of steps)
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    const answer = await this.state('cc.begin_job_execution', [
      request.customerId,
      request.jobId,
      request.trigger ?? 'start',
      request.kestraExecutionId,
      steps,
    ]);
    const executionId = String(answer['executionId']);
    const number = Number(answer['number']);
    if (answer['failure'] === 'permission-changed') {
      await this.refusedBegin(request, config, definition, executionId);
      // Ruling 7: a refused run answers 200 with the execution ID and empty step lists.
      return { executionId, number, head: [], before: [] };
    }
    return {
      executionId,
      number,
      head,
      before: beforeSteps(definition),
    };
  }

  /**
   * Ruling 7: the run subject lost the authority at `begin`. The worker writes `results.json`
   * with status `failed` and one `permission-changed` entry per item, records the summary as
   * `failed` through `cc.finalize_job_execution`, and runs no step. A replay reads the winner's
   * file so the same counts and code are recorded again.
   */
  private async refusedBegin(
    request: JobStepBeginRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    executionId: string,
  ): Promise<void> {
    const items = this.items(config, definition);
    const path = resultsPath(request.jobId, executionId);
    const written: ResultsFile = {
      jobId: request.jobId,
      executionId,
      status: 'failed',
      startedAt: null,
      finishedAt: (this.options.now?.() ?? new Date()).toISOString(),
      success: [],
      failure: items.map((item) => ({
        [entityId(item)]: { error: 'permission-changed' },
      })),
      failureCode: 'permission-changed',
    };
    let file: ResultsFile = written;
    try {
      await this.options.store.writeJson(
        path,
        written,
        maximumResultsFileBytes,
      );
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
      file = await this.readResults(path);
    }
    await this.indexEntities(
      request.customerId,
      executionId,
      definition,
      config,
      file,
    );
    const counts = failureCounts(file.failure);
    await this.state('cc.finalize_job_execution', [
      request.customerId,
      executionId,
      file.status,
      file.success.length,
      file.failure.length,
      file.failureCode ?? 'permission-changed',
      counts.skipped,
      counts.cancelled,
      counts.unknown,
      counts.expired,
    ]);
  }

  /** Design 6.2 step 1. */
  private async split(
    request: JobStepSplitRequest,
  ): Promise<JobStepSplitAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const view = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    // Ruling 7: `split` of a terminal execution answers an empty plan and writes no file.
    if (terminalStatuses.has(view.status))
      return { batches: [], steps: [], tail: [], after: [] };
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const dataStep = definition.steps[0];
    const head = definition.head ?? [];
    const tail = definition.tail ?? [];
    const after = afterSteps(definition, config.options);
    // A step that these options leave out runs no work, so it is checked against the handlers that
    // the type must hold when it runs (slice 9a ruling 3).
    for (const step of [
      ...head,
      ...beforeSteps(definition),
      ...definition.steps,
      ...after,
      ...tail,
    ])
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    // A `before` step that answered no success ends the job before its batch (card 9b scope item
    // 2, F4). The header refusal of an import writes no batch file, starts no step, and runs no
    // `after` step, so `finalize` ends the execution `failed` with the refusal code.
    if (await this.beforeRefused(request, definition, view))
      // The batch loop iterates no batch and no step starts, so `finalize` reads only the single
      // step files and ends the execution from the refusal entry.
      return { batches: [], steps: [], tail, after: [] };
    // A type without a batched step (slice 7c1 Scope item 1) plans no batch. Its head and tail
    // steps run around the empty batch list.
    const plan: JobBatchPlan =
      dataStep === undefined
        ? { counts: [] }
        : definition.plan
          ? await definition.plan({
              jobId: request.jobId,
              executionId: request.executionId,
              customerId: request.customerId,
              correlationId: request.correlationId,
              batchSize: config.batchSize,
              options: config.options,
              data: config.data,
              store: this.options.store,
              signal: this.neverAborted,
              log: (message) => this.log(request, message),
            })
          : defaultPlan(
              definition.splitItems === undefined
                ? this.items(config, definition)
                : this.splitItems(
                    await definition.splitItems(
                      this.splitFiles(request, view),
                      config.options,
                    ),
                  ),
              config.batchSize,
            );
    // A plan that reads its own files writes none: the batch step reads the page file itself.
    if (plan.groups) {
      if (definition.dataKey === undefined || dataStep === undefined)
        throw new JobStepError(409, 'job-config-mismatch');
      await this.writeBatches(
        request.jobId,
        request.executionId,
        dataStep,
        definition.dataKey,
        plan.groups,
      );
    }
    // The poll step runs in the job flow, outside the batch pool (card 6b ruling 2), so `steps`
    // answers the batched steps before it only, and the flow reads the poll step from `pollStep`.
    // A step behind it runs in the poll call that ends its batch (Users S4-W5).
    const { pollStep } = definition;
    const batched = definition.steps.filter((step) => step !== pollStep);
    // The state call follows every file write, so a refused file starts no step (guard G7). A
    // single step starts with its own call, so the phase of a running execution names the step
    // that runs now (slice 9a scope item 8).
    for (const step of batched)
      await this.state('cc.start_job_execution_step', [
        request.customerId,
        request.executionId,
        step,
        plan.counts,
      ]);
    return {
      batches: plan.counts.map((_, index) => index),
      steps:
        pollStep === undefined
          ? batched
          : batched.slice(0, definition.steps.indexOf(pollStep)),
      tail,
      after,
      ...(pollStep === undefined ? {} : { pollStep }),
    };
  }

  /** Design 6.2 steps 2 and 2b. */
  private async batchStep(
    request: JobStepBatchRequest,
    signal: AbortSignal,
  ): Promise<JobStepBatchAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const view = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    // An at-least-once call can arrive after finalize: it writes nothing and answers the record.
    if (terminalStatuses.has(view.status))
      return await this.endedBatch(request, view.status === 'cancelled');
    const config = await this.jobConfig(job, async (full) =>
      this.batchStepConfig(full, request),
    );
    const definition = this.definition(config.type);
    const single = [
      ...beforeSteps(definition),
      ...afterSteps(definition, config.options),
    ];
    if (single.includes(request.step)) {
      // A single step runs as batch 0 of its step with one item (slice 9a ruling 2).
      if (request.batch !== 0) throw new JobStepError(409, 'step-unknown');
      const handler = definition.handlers[request.step];
      if (!handler || !('run' in handler))
        throw new JobStepError(409, 'step-unknown');
      return await this.withBatchSlot(definition, () =>
        this.batchSingleStep(
          request,
          handler,
          signal,
          view,
          job.displayId,
          config.options,
          definition,
          config,
        ),
      );
    }
    if (!definition.steps.includes(request.step))
      throw new JobStepError(409, 'step-unknown');
    const handler = definition.handlers[request.step];
    if (!handler) throw new JobStepError(409, 'step-unknown');
    const stepView = view.steps.find((entry) => entry.name === request.step);
    const context = this.batchContext(
      request,
      job,
      config,
      stepView?.batchCount ?? 0,
      signal,
    );
    if ('rounds' in handler)
      return await this.withBatchSlot(definition, () =>
        this.externalBatch(request, config, definition, handler, context),
      );
    if ('verify' in handler)
      return await this.withBatchSlot(definition, () =>
        this.verifyBatch(request, definition, handler, context, config),
      );
    // A poll step runs in the job flow, never through the batch route (card 6b ruling 2).
    if ('poll' in handler) throw new JobStepError(409, 'step-unknown');
    if (!('apply' in handler)) throw new JobStepError(409, 'step-unknown');
    return await this.withBatchSlot(definition, () =>
      this.cacheBatch(request, definition, handler, context, config),
    );
  }

  /**
   * The slot of one batch call of a type that bounds its memory (card S5-B5). The bound covers
   * the whole call: the handler reads and cells, the join of an after step, and the frame writes
   * of its result files. A call waits before its claim, so no claim transaction stays open while
   * it waits.
   */
  private async withBatchSlot<T>(
    definition: JobTypeDefinition,
    work: () => Promise<T>,
  ): Promise<T> {
    const limit = definition.batchConcurrency;
    if (limit === undefined) return await work();
    let slots = this.batchSlots.get(definition.type);
    if (slots === undefined) {
      slots = new BatchSlots(limit);
      this.batchSlots.set(definition.type, slots);
    }
    return await slots.run(work);
  }

  /** What the handler of one batch call receives. */
  private batchContext(
    request: JobStepBatchRequest,
    job: JobRow,
    config: JobConfig,
    batchCount: number,
    signal: AbortSignal,
  ): JobStepContext {
    return {
      jobId: request.jobId,
      executionId: request.executionId,
      customerId: request.customerId,
      correlationId: request.correlationId,
      step: request.step,
      batch: request.batch,
      attempt: request.attempt,
      batchCount,
      displayId: job.displayId,
      options: config.options,
      store: this.options.store,
      batchSize: config.batchSize,
      result: (step) => this.resultFile(request, step, request.batch),
      signal,
      log: (message) => this.log(request, message),
    };
  }

  /**
   * One single step of the batch frame (slice 9a scope items 1 and 2). The step runs as batch 0 of
   * its step with one item, so the design 4.3 attempt fence covers it: a retried call that finds
   * `batchResults0.json` answers that file and repeats no work (guard G3). A cancel request in the
   * claim runs no work and records one `cancelled` failure, so the execution ends cancelled and no
   * file or Sheet is written (guard G6).
   */
  private async batchSingleStep(
    request: JobStepBatchRequest,
    handler: JobBatchSingleStep,
    signal: AbortSignal,
    view: ExecutionView,
    displayId: string,
    options: Readonly<Record<string, unknown>>,
    definition: JobTypeDefinition,
    config: JobConfig,
  ): Promise<JobStepBatchAnswer> {
    const finalPath = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    // A call after the step ended answers its recorded file, so a repeated call after the step
    // finished repeats no work (guard G3).
    const stepView = view.steps.find((entry) => entry.name === request.step);
    if (stepView !== undefined && terminalStepStatuses.has(stepView.status))
      return await this.endedBatch(request);
    // The step starts with its own call, so the current step of a running execution names the step
    // that runs now (slice 9a scope item 8). A repeat of the same start answers running.
    await this.state('cc.start_job_execution_step', [
      request.customerId,
      request.executionId,
      request.step,
      [1],
    ]);
    const claim = await this.claim(request);
    const recorded = recordedAnswer(claim);
    if (recorded) return recorded;
    if (claim['outcome'] === 'stale') return zeroAnswer();
    if (!('publication' in claim)) {
      // The same released-claim recovery as the batched steps (review round 1, R1).
      const recovery = await this.recover(request);
      if (recovery === 'ended') return await this.endedBatch(request);
      if (recovery !== 'recovered') throw new JobStepError(409, 'step-busy');
    }
    try {
      // An existing single-step result finishes the step without a second handler call (guard G3).
      if (await this.options.store.exists(finalPath)) {
        const arrays = await this.readArrays(finalPath);
        // The cancel answer of a single step is an empty file. Its SQL finish can fail after the
        // write, so the retry keeps the cancelled outcome with zero counts (review R5).
        const cancelled =
          view.cancelRequested &&
          arrays.success.length + arrays.failure.length === 0;
        return await this.finishBatch(
          request,
          arrays,
          cancelled ? () => 'cancelled' : outcomeOf,
          undefined,
          definition,
          config,
        );
      }
      if (claim['cancelRequested'] === true)
        // A cancelled execution runs no single-step work and answers zero counts (slice 9a scope
        // item 1, guard G6). The step row ends `cancelled`, and the execution ends `cancelled` at
        // finalize because the step row holds that status and the execution holds the request.
        return await this.finishBatch(
          request,
          { success: [], failure: [] },
          () => 'cancelled',
          undefined,
          definition,
          config,
        );
      const context: JobStepContext = {
        jobId: request.jobId,
        executionId: request.executionId,
        customerId: request.customerId,
        correlationId: request.correlationId,
        step: request.step,
        batch: request.batch,
        attempt: request.attempt,
        batchCount: 1,
        displayId,
        options,
        result: (step) => this.resultFile(request, step, request.batch),
        signal,
        log: (message) => this.log(request, message),
      };
      const arrays = await handler.run(context, this.stepFiles(request, view));
      // The step holds one item, so the answer holds exactly one entry. A step that drops or
      // repeats it refuses the call instead of losing an item (slice 9a ruling 2).
      if (arrays.success.length + arrays.failure.length !== 1)
        throw new JobStepError(409, 'step-output-mismatch');
      return await this.finishBatch(
        request,
        arrays,
        outcomeOf,
        undefined,
        definition,
        config,
      );
    } catch (error) {
      // The same ownership release as the batched steps: the repeated attempt claims again (R1).
      await this.release(request);
      throw error;
    }
  }

  /** The job files of one execution that a single step reads (design 5.1). */
  private stepFiles(
    request: JobStepBatchRequest,
    view: ExecutionView,
  ): JobStepFiles {
    return {
      store: this.options.store,
      own: () => this.resultFile(request, request.step, request.batch),
      result: (step, batch) => this.resultFile(request, step, batch),
      batches: (step) =>
        view.steps.find((entry) => entry.name === step)?.batchCount ?? 0,
    };
  }

  /**
   * The job files of one execution that `split` reads (card 9b scope item 2, F1). `split` runs
   * before any batch, so it owns no result file and reads the files of the `before` steps.
   */
  private splitFiles(
    request: JobStepSplitRequest,
    view: ExecutionView,
  ): JobStepFiles {
    return {
      store: this.options.store,
      own: async () => null,
      result: (step, batch) => this.resultFile(request, step, batch),
      batches: (step) =>
        view.steps.find((entry) => entry.name === step)?.batchCount ?? 0,
    };
  }

  /**
   * True when a `before` step of this execution answered no success entry (card 9b scope item 2,
   * F4). A single step answers exactly one entry, so its file holds either the row set or the
   * refusal. A step that wrote no file has not run, and this answers false.
   */
  private async beforeRefused(
    request: JobStepSplitRequest,
    definition: JobTypeDefinition,
    view: ExecutionView,
  ): Promise<boolean> {
    for (const step of beforeSteps(definition)) {
      const stepView = view.steps.find((entry) => entry.name === step);
      // A step that already ended succeeds or is refused; a pending step never ran.
      if (stepView?.status === 'pending') continue;
      const file = await this.resultFile(request, step, 0);
      if (file !== null && file.success.length === 0) return true;
    }
    return false;
  }

  /** The items that the `splitItems` hook answers, with the one-key check of `items`. */
  private splitItems(items: readonly JobItem[]): JobItem[] {
    for (const item of items)
      if (!isRecord(item) || Object.keys(item).length !== 1)
        throw new JobStepError(409, 'job-config-mismatch');
    return [...items];
  }

  /** One batchResults file of one step, or null when that step wrote none. */
  private async resultFile(
    request: { readonly jobId: string; readonly executionId: string },
    step: JobStepName,
    batch: number,
  ): Promise<JobStepArrays | null> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      step,
      batch,
    );
    return (await this.options.store.exists(path))
      ? await this.readArrays(path)
      : null;
  }

  /** The answer of a batch call whose execution already ended (Kestra spike). */
  private async endedBatch(
    request: JobStepBatchRequest,
    cancelled = false,
  ): Promise<JobStepBatchAnswer> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    if (!(await this.options.store.exists(path)))
      throw new JobStepError(409, 'execution-ended');
    const arrays = await this.readArrays(path);
    // A cancelled execution wrote an empty file for its cancelled single step, so the answer keeps
    // that outcome with zero counts (review R5), unless the file holds an issued entry that the
    // batch row counts as a success.
    const outcome =
      cancelled &&
      arrays.success.length + arrays.failure.length === 0 &&
      (arrays.issued?.length ?? 0) === 0
        ? 'cancelled'
        : outcomeOf(arrays);
    return {
      outcome,
      successCount: arrays.success.length,
      failureCount: arrays.failure.length,
    };
  }

  /**
   * The round journal of one batch call (review round 1, R1). The slots start after the canonical
   * round files, so the round reader never mistakes a journal entry for a round result. Each entry
   * is written once: the request IDs of one send, or one answer. The entries are loaded once per
   * batch call, so a retry reads the failed call's entries before it sends.
   */
  private journalSession(
    request: JobStepBatchRequest,
    roundCount: number,
  ): {
    forRound(round: number): JobStepJournal;
    newerWriter(round: number): Promise<boolean>;
  } {
    const records: JournalRecord[] = [];
    let loaded = false;
    let next = roundCount + 1;
    const slot = () =>
      batchResultsRoundPath(
        request.jobId,
        request.executionId,
        request.step,
        request.batch,
        next,
      );
    const load = async (): Promise<void> => {
      if (loaded) return;
      loaded = true;
      while (await this.options.store.exists(slot())) {
        records.push(
          journalRecord(
            await this.options.store.readJson(slot(), maximumJournalBytes),
          ),
        );
        next += 1;
      }
    };
    const write = async (
      record: Omit<JournalRecord, 'attempt'>,
    ): Promise<void> => {
      await load();
      const entry: JournalRecord =
        request.attempt === 0
          ? record
          : { ...record, attempt: request.attempt };
      // A superseded attempt can still record an answer while the takeover writes its own
      // entries. Slots are append-only, so an occupied slot belongs to another writer and this
      // record takes the next free slot (t_8fe52097). Any other write fault stops the next
      // request (onSend) or the answer that is already parsed (onResponse); neither path sends
      // a second command.
      for (let tries = 0; tries < 10_000; tries += 1) {
        try {
          await this.options.store.writeJson(
            slot(),
            entry,
            maximumJournalBytes,
          );
          records.push(entry);
          next += 1;
          return;
        } catch (error) {
          if (!(error instanceof JobFileExistsError)) throw error;
          next += 1;
        }
      }
      throw new Error('The job round journal has no free slot.');
    };
    const read = async (round: number): Promise<JobStepJournalSnapshot> => {
      await load();
      const sent = new Set<string>();
      const sentByAttempt = new Set<string>();
      const answers = new Map<string, JobItemValue>();
      const answerAttempt = new Map<string, number>();
      for (const record of records) {
        if (record.round !== round) continue;
        if (record.sent !== undefined)
          for (const id of record.sent) {
            sent.add(id);
            if ((record.attempt ?? 0) === request.attempt)
              sentByAttempt.add(id);
          }
        if (record.answer !== undefined) {
          const deviceId = record.answer.deviceId;
          const attempt = record.attempt ?? 0;
          // A late answer of a superseded attempt never replaces the answer of a newer one.
          if ((answerAttempt.get(deviceId) ?? -1) <= attempt) {
            answers.set(deviceId, record.answer.value);
            answerAttempt.set(deviceId, attempt);
          }
        }
      }
      return { sent, sentByAttempt, answers };
    };
    // True when a higher batch attempt has written a send or answer for this round. The local
    // records of a superseded attempt can miss the slot that blocked its late answer, so this
    // reads every slot from the file store (t_8fe52097 review R2).
    const newerWriter = async (round: number): Promise<boolean> => {
      for (let index = roundCount + 1; ; index += 1) {
        const path = batchResultsRoundPath(
          request.jobId,
          request.executionId,
          request.step,
          request.batch,
          index,
        );
        if (!(await this.options.store.exists(path))) return false;
        const record = journalRecord(
          await this.options.store.readJson(path, maximumJournalBytes),
        );
        if (record.round === round && (record.attempt ?? 0) > request.attempt)
          return true;
      }
    };
    return {
      forRound: (round: number): JobStepJournal => ({
        read: () => read(round),
        sent: async (ids: readonly string[]): Promise<void> => {
          if (ids.length > 0) await write({ round, sent: [...ids] });
        },
        answered: async (
          deviceId: string,
          value: JobItemValue,
        ): Promise<void> => {
          await write({ round, answer: { deviceId, value } });
        },
      }),
      newerWriter,
    };
  }

  private async externalBatch(
    request: JobStepBatchRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    handler: JobExternalStep,
    context: JobStepContext,
  ): Promise<JobStepBatchAnswer> {
    const finalPath = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    const claim = await this.claim(request);
    const recorded = recordedAnswer(claim);
    if (recorded) return recorded;
    if (claim['outcome'] === 'stale') return zeroAnswer();
    if (!('publication' in claim)) {
      // A running batch answers the same attempt. The repeated Kestra call of a failed owner takes
      // the released claim back; any other duplicate stays refused (review round 1, R1).
      const recovery = await this.recover(request);
      if (recovery === 'ended') return await this.endedBatch(request);
      if (recovery !== 'recovered') throw new JobStepError(409, 'step-busy');
    }
    try {
      // A finished batch answers from its file and sends nothing (design 6.5, guard G3).
      if (await this.options.store.exists(finalPath))
        return await this.finishBatch(
          request,
          await this.readArrays(finalPath),
          outcomeOf,
          undefined,
          definition,
          config,
        );
      const items = await this.stepItems(request, definition, handler);
      const rounds = handler.rounds(items, config.options);
      const outcomes = new Map<string, RecordedOutcome>();
      const cancelled = new Set<string>();
      // The round journal (review round 1, R1). It records each send before a request leaves and
      // each answer as it arrives, so a retry of a non-idempotent step settles what already left.
      const journal = this.journalSession(request, rounds.length);
      // The send gate reads the cancel state at the last point before each Google request leaves
      // the worker (card t_d9c51c96). One transaction holds the batch claim locks from the first
      // cancel read through the journal preparation and the operation-start record. A concurrent
      // cancel request waits on those locks, so a cancel committed before the first read stops
      // the request (scope item 2), and a cancel that commits after the boundary follows the
      // operation start and keeps its real outcome (scope item 3).
      const sendGate = async (
        prepare?: () => Promise<void>,
      ): Promise<boolean> => {
        return await this.options.database.transaction(async (tx) => {
          await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
          const gate = await this.claim(request, tx);
          if (gate['outcome'] !== 'running')
            throw new JobStepError(409, 'step-busy');
          if (gate['cancelRequested'] === true) return true;
          // The journal preparation runs while the claim locks stay held; the admission below
          // reads the cancel state again before it records the operation start in the same
          // transaction.
          if (prepare !== undefined) await prepare();
          const admission = await this.beginSend(request, tx);
          if (
            admission['outcome'] === 'done' ||
            admission['outcome'] === 'stale'
          )
            throw new JobStepError(409, 'step-busy');
          if (admission['outcome'] === 'cancelled') return true;
          if (admission['outcome'] !== 'started')
            throw new JobStepError(409, 'step-busy');
          return false;
        });
      };
      // A canonical round belongs to the newest attempt that sent it. Publication runs inside
      // the batch claim fence, so a higher attempt cannot claim and send between the ownership
      // check and the file write. A superseded attempt retains its late journal answers but
      // publishes no round (t_8fe52097 review R2). An existing round file keeps its 409 answer.
      const publishRound = async (
        round: number,
        path: string,
        arrays: JobStepArrays,
      ): Promise<boolean> => {
        if (await this.options.store.exists(path))
          throw new JobStepError(409, 'job-file-conflict');
        return await this.options.database.transaction(async (tx) => {
          await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
          const fence = await this.claim(request, tx);
          if (recordedAnswer(fence) || fence['outcome'] === 'stale')
            return false;
          if (await journal.newerWriter(round)) return false;
          await this.writeRound(path, arrays);
          return true;
        });
      };
      // The claim's cancel answer covers only unsent items: recorded rounds keep their outcomes (R2).
      let cancelledNow = claim['cancelRequested'] === true;
      let singleRound: { path: string; arrays: JobStepArrays } | undefined;
      for (const [index, group] of rounds.entries()) {
        const roundPath = batchResultsRoundPath(
          request.jobId,
          request.executionId,
          request.step,
          request.batch,
          index + 1,
        );
        // A round on disk is not sent again (design 5.5, ruling Q8, guard G4).
        if (await this.options.store.exists(roundPath)) {
          const replayed = await this.readArrays(roundPath);
          this.assertCoverage(replayed, group);
          recordArrays(outcomes, replayed);
          continue;
        }
        if (!cancelledNow) {
          // The round probe reads the cancel request before each unsent round (guard G5).
          const probe = await this.claim(request);
          const probed = recordedAnswer(probe);
          if (probed) return probed;
          if (probe['outcome'] === 'stale') return zeroAnswer();
          cancelledNow = probe['cancelRequested'] === true;
        }
        if (cancelledNow) {
          // A cancel leaves the recorded rounds to their outcomes (review round 1, R2). A round
          // with no journal record was never sent, so its items become cancelled failures.
          for (let later = index; later < rounds.length; later += 1) {
            const snapshot = await journal.forRound(later).read();
            if (snapshot.sent.size === 0 && snapshot.answers.size === 0) {
              for (const item of rounds[later]) cancelled.add(entityId(item));
              continue;
            }
            const settled = await handler.sendRound(rounds[later], {
              ...context,
              journal: journal.forRound(later),
              cancelRequested: true,
            });
            this.assertCoverage(settled, rounds[later]);
            const published = await publishRound(
              later,
              batchResultsRoundPath(
                request.jobId,
                request.executionId,
                request.step,
                request.batch,
                later + 1,
              ),
              settled,
            );
            if (!published) return zeroAnswer();
            recordArrays(outcomes, settled);
          }
          break;
        }
        const itemActions = definition.itemActions;
        let roundArrays: JobStepArrays;
        if (itemActions === null) {
          const sent = await handler.sendRound(group, {
            ...context,
            journal: journal.forRound(index),
            sendGate,
          });
          this.assertCoverage(sent, group);
          roundArrays = sent;
        } else {
          // The per-item scope check runs after the cancel probe and before any round file
          // publication or send (OU access S2-B3, design section 3.6).
          const requestItems = group.map((item) => {
            const scope = itemActions(item, config.options);
            validateScope(scope);
            return screenItemOf(item, scope, config);
          });
          const screened = await this.screenScopeItems(request, requestItems);
          const inside: JobItem[] = [];
          const outside: JobItem[] = [];
          for (const item of group) {
            const row = screened.get(entityId(item));
            if (row === undefined)
              throw new JobStepError(409, 'step-output-mismatch');
            if (row.outside) outside.push(item);
            else inside.push(item);
          }
          if (outside.length === 0) {
            const sent = await handler.sendRound(group, {
              ...context,
              journal: journal.forRound(index),
              sendGate,
            });
            this.assertCoverage(sent, group);
            roundArrays = sent;
          } else {
            const snapshot = await journal.forRound(index).read();
            const holdsRecord =
              snapshot.sent.size > 0 || snapshot.answers.size > 0;
            const parts: (JobStepArrays | undefined)[] = [];
            if (holdsRecord) {
              // A takeover after a record settles the outside items from the journal, with no
              // send gate and no request. An item without a record becomes skipped through `stop`.
              const stopped = await handler.sendRound(outside, {
                ...context,
                journal: journal.forRound(index),
                cancelRequested: true,
                stop: 'permission-changed',
              });
              this.assertCoverage(stopped, outside);
              parts.push(stopped);
            } else {
              // No record in the round means no item left the worker. The runner writes the skip.
              parts.push({
                success: [],
                failure: outside.map((item) => ({
                  [entityId(item)]: {
                    error: 'skipped',
                    reason: 'permission-changed',
                  },
                })),
              });
            }
            if (inside.length > 0) {
              const sent = await handler.sendRound(inside, {
                ...context,
                journal: journal.forRound(index),
                sendGate,
              });
              this.assertCoverage(sent, inside);
              parts.push(sent);
            }
            roundArrays = joinRoundArrays(group, parts);
            this.assertCoverage(roundArrays, group);
          }
        }
        // A single round has no intermediate resume point: it publishes with the final batch
        // file inside the same claim transaction. Several rounds keep a checkpoint per round.
        if (rounds.length === 1) {
          singleRound = { path: roundPath, arrays: roundArrays };
        } else if (!(await publishRound(index, roundPath, roundArrays))) {
          return zeroAnswer();
        }
        recordArrays(outcomes, roundArrays);
      }
      const arrays = assemble(items, outcomes, cancelled);
      return await this.finishBatch(
        request,
        arrays,
        outcomeOf,
        singleRound,
        definition,
        config,
        items,
      );
    } catch (error) {
      // The Kestra runtime repeats this task with the same attempt, so a failed owner gives the
      // claim back before it answers (review round 1, R1). A live duplicate never reaches here.
      await this.release(request);
      throw error;
    }
  }

  /** Refuse an answer that does not cover exactly the items that the step sent. */
  private assertCoverage(
    arrays: JobStepArrays,
    expected: readonly JobItem[],
  ): void {
    const ids = expected.map(entityId);
    const answered = [
      ...arrays.success,
      ...arrays.failure,
      ...(arrays.issued ?? []),
    ].map(entityId);
    if (
      answered.length !== ids.length ||
      new Set(answered).size !== answered.length ||
      answered.some((id) => !ids.includes(id))
    )
      throw new JobStepError(409, 'step-output-mismatch');
  }

  /**
   * Ask `cc.screen_job_batch_scope` for the current path and the scope answer of each item (OU
   * access S2-B3, design section 3.6). The call runs outside every claim transaction. Any missing,
   * repeated, or invalid row refuses the batch.
   */
  private async screenScopeItems(
    request: JobStepBatchRequest,
    items: readonly ScopeScreenItem[],
  ): Promise<
    Map<
      string,
      { readonly currentPath: string | null; readonly outside: boolean }
    >
  > {
    if (items.length === 0) return new Map();
    const rows = await this.query(
      'SELECT item_id AS "itemId",current_path AS "currentPath",outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
      [request.customerId, request.executionId, JSON.stringify(items)],
    );
    const expected = new Set(items.map((item) => item.id));
    if (rows.length !== items.length)
      throw new JobStepError(409, 'step-output-mismatch');
    const answer = new Map<
      string,
      { readonly currentPath: string | null; readonly outside: boolean }
    >();
    for (const row of rows) {
      const id = row['itemId'] ?? row['item_id'];
      const currentPath = Object.hasOwn(row, 'currentPath')
        ? row['currentPath']
        : row['current_path'];
      const outside = row['outside'];
      if (
        typeof id !== 'string' ||
        !expected.has(id) ||
        answer.has(id) ||
        typeof outside !== 'boolean' ||
        (currentPath !== null && typeof currentPath !== 'string')
      )
        throw new JobStepError(409, 'step-output-mismatch');
      answer.set(id, { currentPath, outside });
    }
    if (answer.size !== expected.size)
      throw new JobStepError(409, 'step-output-mismatch');
    return answer;
  }

  /**
   * The current paths of the items that a batch sent, from the same scope function before the
   * claim transaction opens. Null when the type names no entity path, such as a category job.
   */
  private async finishPaths(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
    config: JobConfig,
    canonical: JobStepArrays,
    items: readonly JobItem[],
  ): Promise<string[] | null> {
    const itemActions = definition.itemActions;
    if (itemActions === null) return null;
    const sent = sentKeys(canonical);
    const screenItems: ScopeScreenItem[] = [];
    let pathBearing = false;
    for (const item of items) {
      const scope = itemActions(item, config.options);
      validateScope(scope);
      if (scope.entity === null) continue;
      pathBearing = true;
      if (!sent.has(entityId(item))) continue;
      screenItems.push(screenItemOf(item, scope, config));
    }
    if (!pathBearing) return null;
    if (screenItems.length === 0) return [];
    const rows = await this.screenScopeItems(request, screenItems);
    const paths: string[] = [];
    for (const item of screenItems) {
      const row = rows.get(item.id);
      if (typeof row?.currentPath === 'string') paths.push(row.currentPath);
    }
    return [...new Set(paths)];
  }

  /**
   * Design 6.2 step 2a, slice 6a scope item 1. The verify step reads its input file, settles the
   * items, and writes its complete answer. The claim, the fence, the existing-file finish, and the
   * publication follow `cacheBatch`; the answer must hold each input entity ID exactly once.
   */
  private async verifyBatch(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
    handler: JobVerifyStep,
    context: JobStepContext,
    config: JobConfig,
  ): Promise<JobStepBatchAnswer> {
    const inputPath = batchResultsPath(
      request.jobId,
      request.executionId,
      handler.input,
      request.batch,
    );
    if (!(await this.options.store.exists(inputPath)))
      throw new JobStepError(409, 'step-input-missing');
    const finalPath = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    const claim = await this.claim(request);
    const recorded = recordedAnswer(claim);
    if (recorded) return recorded;
    if (claim['outcome'] === 'stale') return zeroAnswer();
    if (!('publication' in claim)) {
      // The same released-claim recovery as the external and cache steps (review round 1, R1).
      const recovery = await this.recover(request);
      if (recovery === 'ended') return await this.endedBatch(request);
      if (recovery !== 'recovered') throw new JobStepError(409, 'step-busy');
    }
    try {
      // An existing verify result finishes the batch without a second handler call (guard G3).
      if (await this.options.store.exists(finalPath))
        return await this.finishBatch(
          request,
          await this.readArrays(finalPath),
          outcomeOf,
          undefined,
          definition,
          config,
        );
      const input = await this.readArrays(inputPath);
      // The requested values come from the batch items of the job, because a failure entry of the
      // data step holds the reason codes only (design 5.5).
      const data = await this.batchItems(request, definition);
      const verified = await handler.verify(input, data, context);
      if (!sameEntityIds(input, verified))
        throw new JobStepError(409, 'step-output-mismatch');
      return await this.finishBatch(
        request,
        verified,
        outcomeOf,
        undefined,
        definition,
        config,
        data,
      );
    } catch (error) {
      // The same ownership release as the external and cache steps: the repeated attempt claims
      // again (review round 1, R1).
      await this.release(request);
      throw error;
    }
  }

  private async cacheBatch(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
    handler: JobCacheStep,
    context: JobStepContext,
    config: JobConfig,
  ): Promise<JobStepBatchAnswer> {
    // A full sync reads one Google page per batch, so its input is a round file (ruling 4).
    const inputPath = handler.inputPath
      ? await handler.inputPath(context)
      : batchResultsPath(
          request.jobId,
          request.executionId,
          handler.input,
          request.batch,
        );
    if (!(await this.options.store.exists(inputPath)))
      throw new JobStepError(409, 'step-input-missing');
    const finalPath = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    const claim = await this.claim(request);
    const recorded = recordedAnswer(claim);
    if (recorded) return recorded;
    if (claim['outcome'] === 'stale') return zeroAnswer();
    if (!('publication' in claim)) {
      // The same released-claim recovery as the external step (review round 1, R1).
      const recovery = await this.recover(request);
      if (recovery === 'ended') return await this.endedBatch(request);
      if (recovery !== 'recovered') throw new JobStepError(409, 'step-busy');
    }
    try {
      // An existing cache result finishes the batch without a second apply (guard G15).
      if (await this.options.store.exists(finalPath))
        return await this.finishBatch(
          request,
          await this.readArrays(finalPath),
          () => 'succeeded',
          undefined,
          definition,
          config,
        );
      const input = await this.readArrays(inputPath);
      // Review round 1, R3: the claim's cancellation answer reaches the cache handler, so a type
      // that must stop its unapplied work can refuse it. The generic frame keeps the released
      // behavior for every other type (guard G15: a cancel does not stop a cache batch).
      const arrays = await this.applyCache(handler, input, {
        ...context,
        cancelRequested: claim['cancelRequested'] === true,
      });
      // The same coverage rule as the external step: the cache step answers every item of its
      // input, the carried data-step failures included (eng-lead ruling 2026-12-14).
      this.assertCoverage(arrays, [...input.success, ...input.failure]);
      return await this.finishBatch(
        request,
        arrays,
        () => 'succeeded',
        undefined,
        definition,
        config,
      );
    } catch (error) {
      // The same ownership release as the external step: the repeated attempt claims again (R1).
      await this.release(request);
      throw error;
    }
  }

  /**
   * A step without batches (eng-lead ruling 3). The call starts one step row without batch items,
   * runs the handler, writes `batchResults[0].json` once, and ends the step row. Every outcome
   * answers 200, so Kestra never repeats a recorded outcome.
   */
  private async singleStep(
    request: JobStepSingleRequest,
    signal: AbortSignal,
  ): Promise<JobStepSingleAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const view = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const head = definition.head ?? [];
    const tail = definition.tail ?? [];
    const isHead = head.includes(request.step);
    if (!isHead && !tail.includes(request.step))
      throw new JobStepError(409, 'step-unknown');
    const handler = definition.handlers[request.step];
    if (
      !handler ||
      (!('read' in handler) && !('run' in handler) && !('apply' in handler))
    )
      throw new JobStepError(409, 'step-unknown');
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      0,
    );
    const stepView = view.steps.find((entry) => entry.name === request.step);
    const recorded = await this.recordedSingle(
      path,
      stepView?.status,
      view.status,
    );
    if (recorded) return recorded;
    // A tail step after a failed or cancelled listing finishes skipped (eng-lead ruling 5).
    if (!isHead) {
      const listing = await this.listingOutcome(
        request.jobId,
        request.executionId,
        head,
      );
      if (listing !== null && listing !== 'succeeded') {
        await this.skipStep(request);
        return { outcome: 'skipped' };
      }
    }
    const context: JobStepContext = {
      jobId: request.jobId,
      executionId: request.executionId,
      customerId: request.customerId,
      correlationId: request.correlationId,
      step: request.step,
      batch: 0,
      attempt: request.attempt,
      batchCount: 1,
      displayId: job.displayId,
      options: config.options,
      store: this.options.store,
      batchSize: config.batchSize,
      result: (earlier) => this.resultFile(request, earlier, 0),
      signal,
      log: (message) => this.log(request, message),
    };
    // A head or tail step belongs to the single-step family. A `before` or `after` step runs as
    // batch 0 of its own step through `batchSingleStep`, so its handler cannot reach this path.
    return await this.runSingleStep(
      request,
      handler as JobListStep | JobSingleStep | JobCacheStep,
      path,
      context,
      definition.appliedStep === request.step,
    );
  }

  /** Start one unbatched step, run its handler, write its final file, and end the step row. */
  private async runSingleStep(
    request: JobStepSingleRequest,
    handler: JobListStep | JobSingleStep | JobCacheStep,
    path: string,
    context: JobStepContext,
    applied: boolean,
  ): Promise<JobStepSingleAnswer> {
    // A previous attempt can write the final file before it ends the step row.
    const existing = await this.options.store.exists(path);
    // Review round 1, R1: the claim fences a live owner before the handler and gives the step back
    // after an infrastructure fault, so the repeated attempt of the same owner recovers it.
    // Review round 3, R1b: the token names this invocation. A duplicate that loses a `busy` answer
    // releases nothing, because the stored token belongs to the live owner.
    const claimToken = randomUUID();
    let claim: Record<string, unknown>;
    try {
      claim = await this.state('cc.claim_job_execution_single', [
        request.customerId,
        request.executionId,
        request.step,
        request.attempt,
        claimToken,
      ]);
    } catch (error) {
      // Review round 2, R1a: PostgreSQL can commit the claim and lose its answer. No handler runs
      // and no final file exists, so every retry would answer busy and the work would be stranded.
      // Give the uncertain claim back before the fault reaches Kestra, so the retry takes it again.
      // The release names this invocation's token, so it reaches only a claim this call took. A
      // state refusal (22023) started no claim, so it gives nothing back.
      if (systemCode(error) !== '22023')
        await this.releaseSingle(request, claimToken);
      throw error;
    }
    const outcome = claim['outcome'];
    if (outcome === 'ended') return { outcome: 'stale' };
    if (outcome === 'done') {
      if (!existing) return { outcome: 'done' };
      const recorded = await this.readArrays(path);
      const status = singleStatus(recorded);
      await this.finishSingle(request, status);
      return { outcome: status };
    }
    if (outcome !== 'started' && outcome !== 'recovered') {
      // A live owner holds the step. A final file means the owner published before it ended the
      // step row, so this call records that file and answers its status instead of stranding it.
      if (!existing) return { outcome: 'busy' };
      const recorded = await this.readArrays(path);
      const status = singleStatus(recorded);
      await this.finishSingle(request, status);
      return { outcome: status };
    }
    try {
      if (existing) {
        const recorded = await this.readArrays(path);
        const status = singleStatus(recorded);
        await this.finishSingle(request, status);
        return { outcome: status };
      }
      if (applied) {
        // Review round 2, R11: the handler runs once. Its confirmed outcome is durable before the
        // final file, so a failed publication loses neither an applied removal nor a battery change.
        const recorded = await this.readApplied(
          this.appliedPath(request.jobId, request.executionId, request.step),
        );
        if (recorded !== undefined) {
          const canonical = await this.writeFinal(path, recorded);
          const status = singleStatus(canonical);
          await this.finishSingle(request, status);
          return { outcome: status };
        }
      }
      // The cancel request is read from the current execution before the handler (review round 2,
      // R2). The listing reads it again before each Google page.
      const stepContext: JobStepContext = {
        ...context,
        cancelRequested: await this.cancelRequested(request),
      };
      let arrays: JobStepArrays;
      let status: 'succeeded' | 'failed' | 'cancelled';
      try {
        if ('read' in handler) {
          const listing = await this.runList(handler, request, stepContext);
          arrays = listing.arrays;
          status = listing.status;
        } else if ('run' in handler) {
          arrays = await handler.run(stepContext);
          status = singleStatus(arrays);
        } else {
          // A cache step without batches applies its input file, as the batched cache step does.
          const inputPath = handler.inputPath
            ? await handler.inputPath(stepContext)
            : batchResultsPath(
                request.jobId,
                request.executionId,
                handler.input,
                0,
              );
          if (!(await this.options.store.exists(inputPath)))
            throw new JobStepError(409, 'step-input-missing');
          arrays = await this.applyCache(
            handler,
            await this.readArrays(inputPath),
            stepContext,
          );
          status = singleStatus(arrays);
        }
      } catch (error) {
        // A listing fault is one failure entry keyed by the customer ID (eng-lead ruling 4).
        if (!(error instanceof JobListFailure)) throw error;
        arrays = failureArrays([request.customerId], error.code);
        status = 'failed';
      }
      if (applied) await this.writeApplied(request, arrays);
      const canonical = await this.writeFinal(path, arrays);
      await this.finishSingle(request, status);
      return { outcome: singleStatus(canonical) };
    } catch (error) {
      // The repeated Kestra call of this attempt takes the step back after the release (R1).
      await this.releaseSingle(request, claimToken);
      throw error;
    }
  }

  /** The durable outcome file of an applied step, inside the step folder (review round 2, R11). */
  private appliedPath(
    jobId: string,
    executionId: string,
    step: JobStepName,
  ): string {
    return batchResultsRoundPath(jobId, executionId, step, 0, 1);
  }

  /** Read the confirmed outcome that a previous attempt of an applied step left behind. */
  private async readApplied(path: string): Promise<JobStepArrays | undefined> {
    if (!(await this.options.store.exists(path))) return undefined;
    return await this.readArrays(path);
  }

  /**
   * Record the confirmed outcome of an applied step before its final file. A failed final
   * publication leaves this file for the retry and for the errors branch (round 2, R11). A fault
   * of this file alone changes no answer: the final file stays the canonical record.
   */
  private async writeApplied(
    request: JobStepSingleRequest,
    arrays: JobStepArrays,
  ): Promise<void> {
    const path = this.appliedPath(
      request.jobId,
      request.executionId,
      request.step,
    );
    try {
      if (await this.options.store.exists(path)) return;
      await this.options.store.writeJson(path, arrays, maximumResultsFileBytes);
    } catch (error) {
      this.log(
        request,
        `applied-file-refused cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
    }
  }

  /** Read the existing round files of a listing and continue after the last written page. */
  private async runList(
    handler: JobListStep,
    request: JobStepSingleRequest,
    context: JobStepContext,
  ): Promise<{
    arrays: JobStepArrays;
    status: 'succeeded' | 'failed' | 'cancelled';
  }> {
    const pages: JobListItemPage[] = [];
    for (let round = 1; ; round += 1) {
      const path = batchResultsRoundPath(
        request.jobId,
        request.executionId,
        request.step,
        0,
        round,
      );
      if (!(await this.options.store.exists(path))) break;
      pages.push(
        listPageOf(
          await this.options.store.readJson(path, maximumResultsFileBytes),
          round,
        ),
      );
      if (pages.length > maximumListingPages)
        throw new JobStepError(409, 'job-file-conflict');
    }
    let token = pages.at(-1)?.next ?? null;
    let cursor = pages.at(-1)?.cursor;
    let round = pages.length;
    // Review round 1, R6: a durable round that ended the listing is its last read. Summarizing it
    // here keeps a retry after the terminal page from reading the first page again.
    const last = pages.at(-1);
    if (last !== undefined && last.next === null && last.continues !== true) {
      const arrays = await handler.summary({ ...context, pages });
      return { arrays, status: singleStatus(arrays) };
    }
    for (;;) {
      // The cancel request is read before each Google page (eng-lead ruling 3).
      if (await this.cancelRequested(request)) {
        return {
          arrays: failureArrays([request.customerId], 'cancelled'),
          status: 'cancelled',
        };
      }
      const page = await handler.read({
        ...context,
        token,
        cursor,
        round: round + 1,
      });
      round += 1;
      const record: JobListItemPage = {
        round,
        success: page.success,
        failure: page.failure ?? [],
        next: page.next,
        cursor: page.cursor,
        continues: page.continues === true,
      };
      await this.writeRound(
        batchResultsRoundPath(
          request.jobId,
          request.executionId,
          request.step,
          0,
          round,
        ),
        record,
      );
      pages.push(record);
      if (page.next !== null) {
        token = page.next;
        cursor = page.cursor;
        continue;
      }
      // One listing part ended, and the next part starts at a null token (battery pages).
      if (page.continues === true) {
        token = null;
        cursor = page.cursor;
        continue;
      }
      break;
    }
    const arrays = await handler.summary({ ...context, pages });
    return { arrays, status: singleStatus(arrays) };
  }

  /** The recorded outcome of a finished step or a terminal execution. */
  private async recordedSingle(
    path: string,
    stepStatus: string | undefined,
    executionStatus: string,
  ): Promise<JobStepSingleAnswer | undefined> {
    const finished =
      stepStatus === 'succeeded' ||
      stepStatus === 'failed' ||
      stepStatus === 'cancelled' ||
      stepStatus === 'skipped';
    if (finished) {
      if (stepStatus === 'skipped') return { outcome: 'skipped' };
      if (!(await this.options.store.exists(path))) return { outcome: 'done' };
      return { outcome: singleStatus(await this.readArrays(path)) };
    }
    if (terminalStatuses.has(executionStatus)) {
      if (!(await this.options.store.exists(path))) return { outcome: 'stale' };
      return { outcome: singleStatus(await this.readArrays(path)) };
    }
    return undefined;
  }

  /** The outcome of the head listing: null while no head step wrote a final file. */
  private async listingOutcome(
    jobId: string,
    executionId: string,
    head: readonly JobStepName[],
  ): Promise<'succeeded' | 'failed' | 'cancelled' | null> {
    let seen = false;
    for (const step of head) {
      const path = batchResultsPath(jobId, executionId, step, 0);
      if (!(await this.options.store.exists(path))) continue;
      seen = true;
      const arrays = await this.readArrays(path);
      if (arrays.failure.length > 0)
        return arrays.failure.some(
          (entry) => failureCode(entry) === 'cancelled',
        )
          ? 'cancelled'
          : 'failed';
    }
    return seen ? 'succeeded' : null;
  }

  /** End a pending step as skipped (eng-lead ruling 5). */
  private async skipStep(request: JobStepSingleRequest): Promise<void> {
    const view = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    const stepView = view.steps.find((entry) => entry.name === request.step);
    if (stepView?.status !== 'pending') return;
    await this.state('cc.finish_job_execution_step', [
      request.customerId,
      request.executionId,
      request.step,
      'skipped',
    ]);
  }

  private async finishSingle(
    request: JobStepSingleRequest,
    status: 'succeeded' | 'failed' | 'cancelled',
  ): Promise<void> {
    await this.state('cc.finish_job_execution_step', [
      request.customerId,
      request.executionId,
      request.step,
      status,
    ]);
  }

  /**
   * The cancel request of the current execution (review round 2, R2). The cancel route writes the
   * execution row, so the retired job header is not the source. A failed read keeps the listing
   * going (guard G5).
   */
  private async cancelRequested(
    request: JobStepSingleRequest,
  ): Promise<boolean> {
    try {
      const answer = await this.state('cc.read_job_execution', [
        request.customerId,
        request.executionId,
      ]);
      return answer['cancelRequested'] === true;
    } catch (error) {
      this.log(
        request,
        `cancel probe refused cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
      return false;
    }
  }

  /** Write the final file of an unbatched step once. A lost write keeps the winner's bytes. */
  private async writeFinal(
    path: string,
    arrays: JobStepArrays,
  ): Promise<JobStepArrays> {
    if (await this.options.store.exists(path))
      return await this.readArrays(path);
    try {
      await this.options.store.writeJson(path, arrays, maximumResultsFileBytes);
      return arrays;
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
      return await this.readArrays(path);
    }
  }

  /** Apply one cache batch and merge its outcome with the recorded data-step failures. */
  private async applyCache(
    handler: JobCacheStep,
    input: JobStepArrays,
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const applied = await handler.apply(input.success, context);
    return {
      success: applied.success,
      failure: [...input.failure, ...applied.failure],
      ...(applied.meta === undefined ? {} : { meta: applied.meta }),
    };
  }

  /**
   * The poll round of one execution (design 6.2, ruling Q10; card 6b scope item 1). One call covers
   * every open batch of the poll step, so a job that waits days for its devices holds no batch slot
   * (ruling 2). The round and the attempt of the flow build the claim attempt of each batch, so a
   * crashed round blocks no later one (guard G8).
   *
   * With `failed`, the call comes from the errors branch, where a batch can be lost for good. Such
   * a batch takes its state from its records, and a fault of one batch ends no other batch.
   */
  private async poll(
    request: JobStepPollRequest,
    signal: AbortSignal,
  ): Promise<JobStepPollAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const view = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    // An at-least-once call can arrive after finalize: it writes nothing and answers done.
    if (terminalStatuses.has(view.status))
      return { done: true, waitSeconds: 0 };
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const failed = request.failed === true;
    // Only a user write has reads that outlive a lost batch. `finalize` settles each other type.
    if (failed && definition.userWrite !== true)
      return { done: true, waitSeconds: 0 };
    const step = definition.pollStep;
    if (step === undefined || step !== request.step)
      throw new JobStepError(409, 'step-unknown');
    const handler = definition.handlers[step];
    if (!handler || !('poll' in handler))
      throw new JobStepError(409, 'step-unknown');
    const dataStep = definition.steps[0];
    if (dataStep === undefined || dataStep !== handler.input)
      throw new JobStepError(409, 'step-unknown');
    const items = this.items(config, definition);
    const counts = sliceCounts(items.length, config.batchSize);
    // A repeated call after the last poll round finished the step must answer done, not start the
    // step again: the at-least-once HTTP call can arrive after the step row turned terminal but
    // before `finalize` ran. The retried round writes nothing (card 6b ruling 7).
    const stepView = view.steps.find((entry) => entry.name === step);
    // One path round per loop round, and the attempt rises with the round and the retry (guard G8).
    // The attempts of the errors branch stand above each attempt of the main loop in the same
    // round, so they take over the claim of a killed worker.
    const pathRound = request.round + 1;
    const attempt = request.round * 10 + (failed ? 5 : 0) + request.attempt;
    let done = true;
    let earliest: number | null = null;
    let unknownWait = false;
    const faults: unknown[] = [];
    const keepFault = (batch: number, error: unknown): void => {
      if (!failed || signal.aborted) throw error;
      const cause =
        systemCode(error) ?? (error instanceof Error ? error.name : 'unknown');
      this.log(request, `poll fault kept batch=${batch} cause=${cause}`);
      faults.push(error);
    };
    // The steps behind the poll step belong to a batch that ended its polls (Users S4-W5). The job
    // flow calls no batch step after its loop, so the poll call runs them, in workflow order. A
    // finished batch answers its record, so each later round repeats a lost write only.
    const behind = definition.steps.slice(definition.steps.indexOf(step) + 1);
    const finishBehind = async (batch: number): Promise<void> => {
      for (const name of behind) {
        // `finalize` ends a step after each of its batches landed.
        const row = view.steps.find((entry) => entry.name === name);
        if (row !== undefined && terminalStepStatuses.has(row.status)) continue;
        const later = definition.handlers[name];
        if (!later || !('apply' in later))
          throw new JobStepError(409, 'step-unknown');
        const own: JobStepBatchRequest = {
          ...request,
          step: name as JobBatchedStepName,
          batch,
          attempt,
        };
        const { outcome } = await this.cacheBatch(
          own,
          definition,
          later,
          this.batchContext(own, job, config, counts.length, signal),
          config,
        );
        if (outcome !== 'stale') continue;
        // A higher attempt owns this write, so this call cannot answer done.
        done = false;
        unknownWait = true;
        return;
      }
    };
    if (stepView !== undefined && terminalStepStatuses.has(stepView.status)) {
      if (view.status === 'awaiting-devices')
        await this.state('cc.set_job_execution_awaiting', [
          request.customerId,
          request.executionId,
          false,
        ]);
      for (const batch of counts.keys())
        await finishBehind(batch).catch((error) => keepFault(batch, error));
      if (done && faults.length > 0) throw faults[0];
      return { done, waitSeconds: done ? 0 : 1 };
    }
    // The first poll starts the poll step, which creates one batch row per issue batch. A repeat
    // start of the same list answers running and writes nothing (040 start_job_execution_step).
    await this.state('cc.start_job_execution_step', [
      request.customerId,
      request.executionId,
      step,
      counts,
    ]);
    const clock = (): number => (this.options.now?.() ?? new Date()).getTime();
    const started = clock();
    for (let batch = 0; batch < counts.length; batch += 1) {
      if (
        definition.userWrite === true &&
        clock() - started >= maximumUserPollMs
      ) {
        // The batches that this call leaves out can be due now, so the next round waits for nothing.
        done = false;
        earliest = started;
        break;
      }
      const batchRequest: JobStepBatchRequest = {
        ...request,
        batch,
        attempt,
      };
      // Only the owner of the claim gives it back.
      let owned = false;
      try {
        // The claim fence of this batch (design 4.3). A live duplicate of the same attempt answers
        // 409 `step-busy`; a call of the released attempt takes the claim back (review round 1, R3).
        const claim = await this.claim(batchRequest);
        if (recordedAnswer(claim)) {
          await finishBehind(batch);
          continue;
        }
        if (claim['outcome'] === 'stale') {
          // A higher attempt owns the batch. This round wrote nothing for it and cannot answer done.
          done = false;
          unknownWait = true;
          continue;
        }
        const finalPath = batchResultsPath(
          request.jobId,
          request.executionId,
          step,
          batch,
        );
        // A waiting batch keeps its running claim after its handler and request finish, so the
        // running status alone cannot mean a live owner. A successful round publishes its file
        // before it answers, so the file of this round marks completed work of this attempt (review
        // round 2, R3). A call without that file is a live duplicate or a released owner.
        const roundPath = batchResultsRoundPath(
          request.jobId,
          request.executionId,
          step,
          batch,
          pathRound,
        );
        const finishedFile = await this.options.store.exists(finalPath);
        const publishedRound =
          !finishedFile && (await this.options.store.exists(roundPath));
        if (!('publication' in claim) && !finishedFile && !publishedRound) {
          const recovery = await this.recover(batchRequest);
          if (recovery === 'ended') continue;
          // The owner is live: refuse the duplicate without touching its claim.
          if (recovery !== 'recovered')
            throw new JobStepError(409, 'step-busy');
        }
        owned = true;
        // A final file whose finish call was lost records the row now, with no second poll. The
        // publication transaction re-claims, so a stale owner writes nothing (review round 1, R3).
        if (finishedFile) {
          const finished = await this.finishPollBatch(
            batchRequest,
            step,
            batch,
            await this.readArrays(finalPath),
            definition,
            config,
          );
          if (finished === 'stale') {
            done = false;
            unknownWait = true;
          } else await finishBehind(batch);
          continue;
        }
        let canonical: JobStepArrays;
        if (publishedRound) {
          // A repeated call of a round that already published reads its recorded answer. A poll is
          // read-only, but the round file is the one progress file of the round (ruling Q8), so the
          // replay runs no second handler.
          canonical = await this.readArrays(roundPath);
          // Jobs fix FX-3: the round file lands before its count statement, so a refused count or a
          // rolled-back transaction leaves the batch row without the round counts. The replay
          // repairs the counts from the canonical file inside the claim fence (review round 1, R1).
          const repaired = await this.repairPollRoundCounts(
            batchRequest,
            step,
            batch,
            canonical,
          );
          if (repaired === 'done') {
            await finishBehind(batch);
            continue;
          }
          if (repaired === 'stale') {
            done = false;
            unknownWait = true;
            continue;
          }
        } else {
          const { state, recorded } = await this.pollState(
            request,
            step,
            handler.input,
            batch,
            pathRound,
            () =>
              this.userWriteOutcomes(
                request,
                config,
                definition,
                batch,
                items,
                view.cancelRequested,
              ),
          );
          const context: JobPollContext = {
            ...this.batchContext(
              batchRequest,
              job,
              config,
              counts.length,
              signal,
            ),
            round: request.round,
            items: () => this.batchItems(batchRequest, definition),
          };
          // A recorded round without a waiting item ended the batch, and its final file never
          // landed. This round writes that file and starts no new poll.
          const next =
            recorded && (state.issued ?? []).length === 0
              ? state
              : await handler.poll(state, context);
          // The answer covers every entity ID of its input exactly once, as the verify step does.
          if (!sameEntityIds(state, next))
            throw new JobStepError(409, 'step-output-mismatch');
          // One progress file per Google round, all kept (ruling Q8). The file is written even
          // when the state did not change, so a repeated call of this round has its answer.
          const published = await this.publishPollRound(
            batchRequest,
            step,
            batch,
            pathRound,
            next,
          );
          // The higher attempt may take the batch between the claim and this publication.
          if (published === 'stale') {
            done = false;
            unknownWait = true;
            continue;
          }
          canonical = published.arrays;
        }
        const waiting = canonical.issued ?? [];
        if (waiting.length === 0) {
          const finished = await this.finishPollBatch(
            batchRequest,
            step,
            batch,
            canonical,
            definition,
            config,
          );
          if (finished === 'stale') {
            done = false;
            unknownWait = true;
          } else await finishBehind(batch);
          continue;
        }
        done = false;
        for (const entry of waiting) {
          const value = entry[entityId(entry)];
          const after = value?.['pollAfter'];
          const at = typeof after === 'string' ? Date.parse(after) : Number.NaN;
          if (Number.isNaN(at)) {
            unknownWait = true;
            continue;
          }
          if (earliest === null || at < earliest) earliest = at;
        }
      } catch (error) {
        // A failed owner gives its claim back, so the repeated Kestra attempt of this round
        // recovers it (review round 1, R3; the pinned runtime repeats the same attempt).
        if (owned) await this.release(batchRequest);
        keepFault(batch, error);
      }
    }
    // While another batch waits, the next round tries a failed batch again. With no wait left,
    // Kestra repeats this call, and its last repeat ends the loop.
    if (done && faults.length > 0) throw faults[0];
    // The execution waits for its devices while an `issued` item exists, and runs again before the
    // answer `done` (guard G7). The read above names the live status, so each call moves one way.
    // A user write job waits for Google and for no device, so its status stays `running`.
    if (!done && view.status === 'running' && definition.userWrite !== true)
      await this.state('cc.set_job_execution_awaiting', [
        request.customerId,
        request.executionId,
        true,
      ]);
    if (done && view.status === 'awaiting-devices')
      await this.state('cc.set_job_execution_awaiting', [
        request.customerId,
        request.executionId,
        false,
      ]);
    const waitSeconds = done
      ? 0
      : earliest === null
        ? 1
        : Math.max(
            unknownWait ? 1 : 0,
            Math.ceil((earliest - clock()) / 1_000),
          );
    return { done, waitSeconds };
  }

  /**
   * The newest recorded poll state of one batch below this round, else the issue input file.
   * `recorded` tells the two apart, because only a round file can end the batch. On the errors
   * branch, a batch without both files takes its state from `lostState`.
   */
  private async pollState(
    request: JobStepPollRequest,
    step: JobStepName,
    inputStep: JobStepName,
    batch: number,
    pathRound: number,
    lostState: () => Promise<JobStepArrays>,
  ): Promise<{ state: JobStepArrays; recorded: boolean }> {
    // Each loop round writes at most one round file per batch, so the newest file below this round
    // is the highest round that exists (design 5.5, ruling Q8). The current round is read by its
    // caller before it runs a handler, so the scan stops below it.
    for (let round = pathRound - 1; round >= 1; round -= 1) {
      const path = batchResultsRoundPath(
        request.jobId,
        request.executionId,
        step,
        batch,
        round,
      );
      if (await this.options.store.exists(path))
        return { state: await this.readArrays(path), recorded: true };
    }
    const inputPath = batchResultsPath(
      request.jobId,
      request.executionId,
      inputStep,
      batch,
    );
    if (!(await this.options.store.exists(inputPath))) {
      if (request.failed === true)
        return { state: await lostState(), recorded: false };
      throw new JobStepError(409, 'step-input-missing');
    }
    return { state: await this.readArrays(inputPath), recorded: false };
  }

  /**
   * Write one round file of a poll batch inside the claim fence (review round 1, R3). A higher
   * attempt that took the batch between the round claim and this publication answers `stale`, so a
   * stale owner writes neither the round file nor the final file. The write happens in the
   * transaction that holds the batch row, as `finishBatch` does.
   *
   * Jobs fix FX-3: the same transaction records the round counts on the open batch row, so the
   * jobs grid reads them without a file read. A repeated round writes the same counts.
   */
  private async publishPollRound(
    request: JobStepBatchRequest,
    step: JobStepName,
    batch: number,
    round: number,
    arrays: JobStepArrays,
  ): Promise<{ arrays: JobStepArrays } | 'stale'> {
    const path = batchResultsRoundPath(
      request.jobId,
      request.executionId,
      step,
      batch,
      round,
    );
    return await this.options.database.transaction(async (tx) => {
      await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const fence = await this.claim(request, tx);
      if (recordedAnswer(fence) || fence['outcome'] === 'stale') return 'stale';
      let canonical = arrays;
      if (await this.options.store.exists(path)) {
        canonical = await this.readArrays(path);
      } else {
        try {
          await this.options.store.writeJson(
            path,
            arrays,
            maximumResultsFileBytes,
          );
        } catch (error) {
          if (!(error instanceof JobFileExistsError)) throw error;
          // A concurrent writer of this round holds other content: refuse it, as the external step
          // refuses an existing round file with other bytes (design 6.5).
          throw new JobStepError(409, 'job-file-conflict');
        }
      }
      if (
        (await this.recordPollRoundCounts(
          request,
          step,
          batch,
          canonical,
          tx,
        )) !== 'recorded'
      )
        return 'stale';
      return { arrays: canonical };
    });
  }

  /**
   * Record the counts of one poll round on the open batch row inside the transaction that holds
   * the claim fence (jobs fix FX-3). A terminal batch answers `done` and another attempt answers
   * `stale`.
   */
  private async recordPollRoundCounts(
    request: JobStepBatchRequest,
    step: JobStepName,
    batch: number,
    arrays: JobStepArrays,
    tx: JobStepTransaction,
  ): Promise<'recorded' | 'done' | 'stale'> {
    const counts = failureCounts(arrays.failure);
    const recorded = await this.state(
      'cc.record_job_execution_poll_round',
      [
        request.customerId,
        request.executionId,
        step,
        batch,
        request.attempt,
        arrays.success.length,
        arrays.failure.length,
        counts.skipped,
        counts.cancelled,
        counts.unknown,
        counts.expired,
      ],
      tx,
    );
    if (recorded['outcome'] === 'running') return 'recorded';
    if (recorded['outcome'] === 'done') return 'done';
    return 'stale';
  }

  /**
   * Record the counts of a round file that already exists on the open batch row, inside the claim
   * fence (review round 1, R1). `publishPollRound` writes the round file before its count
   * statement, so a refused statement or a rolled-back transaction leaves a file without its row
   * counts. The replay reads the canonical file and repairs the row with no second handler.
   */
  private async repairPollRoundCounts(
    request: JobStepBatchRequest,
    step: JobStepName,
    batch: number,
    arrays: JobStepArrays,
  ): Promise<'recorded' | 'done' | 'stale'> {
    return await this.options.database.transaction(async (tx) => {
      await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const fence = await this.claim(request, tx);
      if (recordedAnswer(fence)) return 'done';
      if (fence['outcome'] === 'stale') return 'stale';
      return await this.recordPollRoundCounts(request, step, batch, arrays, tx);
    });
  }

  /**
   * Write the final file of one poll batch and record its row inside the claim fence (review round
   * 1, R3). The file is the count source, so a lost finish call repeats the same values (design
   * 4.3, guard G7). A higher attempt that took the batch publishes nothing and answers `stale`.
   */
  private async finishPollBatch(
    request: JobStepBatchRequest,
    step: JobStepName,
    batch: number,
    arrays: JobStepArrays,
    definition: JobTypeDefinition,
    config: JobConfig,
  ): Promise<'finished' | 'done' | 'stale'> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      step,
      batch,
    );
    let paths: string[] | null | undefined;
    let sentBefore: Set<string> | undefined;
    if (definition.itemActions !== null) {
      const originals = await this.batchItems(request, definition);
      const canonicalBefore = (await this.options.store.exists(path))
        ? await this.readArrays(path)
        : arrays;
      sentBefore = sentKeys(canonicalBefore);
      paths = await this.finishPaths(
        request,
        definition,
        config,
        canonicalBefore,
        originals,
      );
    }
    return await this.options.database.transaction(async (tx) => {
      await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const fence = await this.claim(request, tx);
      if (recordedAnswer(fence)) return 'done';
      if (fence['outcome'] === 'stale') return 'stale';
      if (!(await this.options.store.exists(path))) {
        try {
          await this.options.store.writeJson(
            path,
            arrays,
            maximumResultsFileBytes,
          );
        } catch (error) {
          if (!(error instanceof JobFileExistsError)) throw error;
        }
      }
      const canonical = await this.readArrays(path);
      if ((canonical.issued?.length ?? 0) > 0)
        throw new JobStepError(409, 'job-file-conflict');
      if (definition.itemActions !== null) {
        const sentNow = sentKeys(canonical);
        if (
          sentBefore === undefined ||
          sentNow.size !== sentBefore.size ||
          [...sentNow].some((id) => !sentBefore?.has(id))
        )
          throw new JobStepError(409, 'job-file-conflict');
      }
      const counts = failureCounts(canonical.failure);
      const answer = await this.state(
        'cc.finish_job_execution_batch',
        [
          request.customerId,
          request.executionId,
          step,
          batch,
          request.attempt,
          outcomeOf(canonical),
          canonical.success.length,
          canonical.failure.length,
          counts.skipped,
          paths ?? null,
          counts.cancelled,
          counts.unknown,
          counts.expired,
        ],
        tx,
      );
      if (answer['outcome'] === 'done') return 'done';
      if (answer['outcome'] === 'stale') return 'stale';
      return 'finished';
    });
  }

  private async finalize(
    request: JobStepFinalizeRequest,
  ): Promise<JobStepFinalizeAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const execution = await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const dataStep = definition.steps[0];
    const items = this.items(config, definition);
    const dataView =
      dataStep === undefined
        ? undefined
        : execution.steps.find((step) => step.name === dataStep);
    const dataCount =
      dataView?.batchCount ??
      (dataStep === undefined ? 0 : Math.ceil(items.length / config.batchSize));
    const resultView = execution.steps.find(
      (step) => step.name === definition.resultStep,
    );
    const resultCount = resultView?.batchCount ?? dataCount;
    const after = afterSteps(definition, config.options);
    // A step that these options leave out ran no work, so it ends `skipped` (slice 9a scope item
    // 1). The fresh execution read above keeps a replay from ending it twice.
    for (const step of definition.after ?? [])
      if (
        !after.includes(step) &&
        execution.steps.find((entry) => entry.name === step)?.status ===
          'pending'
      )
        await this.state('cc.finish_job_execution_step', [
          request.customerId,
          request.executionId,
          step,
          'skipped',
        ]);
    const path = resultsPath(request.jobId, request.executionId);
    // The file is written once (G8). A replay records the code that the winner's file derives.
    if (await this.options.store.exists(path)) {
      const file = await this.readResults(path);
      // The winner's file holds the after-step code, so this replay records the same reason even
      // when the failure entries alone derive another one (review R4).
      const summary = await this.summarize(
        request,
        definition,
        config,
        file,
        file.failureCode ?? null,
      );
      // Review round 1, R8. An earlier finalize can write results.json and fail its summary. The
      // call that completes the summary runs the finish hook, including this recovery path, and an
      // ordinary replay of a final execution runs none. A hook failure changes no answer.
      let followCompleted = 0;
      let followFailed = 0;
      if (summary.finalized) {
        const counts =
          request.failed === true
            ? await this.failedResults(
                request,
                config,
                definition,
                resultCount,
                items,
                execution.cancelRequested,
              )
            : await this.resultCounts(request, definition, resultCount);
        followCompleted = counts.completedBatches;
        followFailed = counts.failedBatches;
        await this.finishHook(
          request,
          job,
          definition,
          file,
          dataCount,
          counts.completedBatches,
          counts.failedBatches,
        );
      }
      const followUps = await this.runFollowUps(
        request,
        job,
        definition,
        file,
        dataCount,
        followCompleted,
        followFailed,
      );
      return {
        status: file.status,
        successCount: file.success.length,
        failureCount: file.failure.length,
        ...(followUps === undefined ? {} : { followUpJobIds: followUps }),
      };
    }
    let arrays: JobStepArrays;
    let status: string;
    let completedBatches = 0;
    let failedBatches = 0;
    // The result batch of every entry that this call copies unchanged from a result batch file on
    // the ordinary path. A merged entry, an extra entry, the errors branch, a lost write, and a
    // replay keep a null batch (audit design 2.3 Locator).
    let locators: Map<JobItem, number> | undefined;
    // The final files of the head and tail steps join results.json in workflow order (eng-lead
    // ruling 7). A batch-mode type holds neither list, so its bytes stay the same.
    const extras = await this.stepExtras(
      request,
      definition,
      request.failed === true,
      config.batchSize,
    );
    // The batchResults of the result step and of each `after` step, for the outputs of the type
    // (slice 9a scope item 1). The read runs before the failure branch, so a flow error after a
    // successful aggregation keeps the outputs that its files already hold (review R4).
    const stepResults = new Map<JobStepName, JobStepArrays>();
    const single = await this.afterResults(
      request,
      config,
      definition,
      execution,
      stepResults,
    );
    let afterCode: string | null = single.code;
    // The `outputs` object of the type, written once into results.json (design 5.6). The type
    // `status` hook reads it, so it is computed before the status (card 9b scope item 2, F6).
    let outputs: Record<string, unknown> | undefined;
    if (request.failed === true) {
      const failed = await this.failedResults(
        request,
        config,
        definition,
        resultCount,
        items,
        execution.cancelRequested,
      );
      arrays = failed.arrays;
      completedBatches = failed.completedBatches;
      failedBatches = failed.failedBatches;
      arrays.failure.push(...extras.failure);
      this.mergeSuccesses(
        arrays.success,
        extras.success,
        definition.appliedStep !== undefined,
      );
      // `cc.finalize_job_execution` refuses a completed status while a step is open, so this branch
      // ends `failed`. One Unknown user of a user write family ends the job `needs-review`, also
      // beside a cancelled user (Users S4-W3).
      status =
        definition.userWrite === true &&
        arrays.failure.some((entry) => failureCode(entry) === 'unknown')
          ? 'needs-review'
          : 'failed';
      stepResults.set(definition.resultStep, arrays);
      outputs = this.outputsOf(
        definition,
        job,
        config,
        request,
        stepResults,
      ).outputs;
    } else {
      for (let batch = 0; batch < dataCount; batch += 1)
        if (
          !(await this.options.store.exists(
            batchResultsPath(
              request.jobId,
              request.executionId,
              dataStep,
              batch,
            ),
          ))
        )
          throw new JobStepError(409, 'step-input-missing');
      arrays = { success: [], failure: [] };
      locators =
        definition.entityIndex === undefined
          ? undefined
          : new Map<JobItem, number>();
      const resultBatches: JobStepArrays[] = [];
      for (let batch = 0; batch < resultCount; batch += 1) {
        const file = await this.keptArrays(
          definition,
          batchResultsPath(
            request.jobId,
            request.executionId,
            definition.resultStep,
            batch,
          ),
        );
        resultBatches.push(file);
        if (locators !== undefined) {
          for (const entry of file.success) locators.set(entry, batch);
          for (const entry of file.failure) locators.set(entry, batch);
        }
        arrays.success.push(...file.success);
        arrays.failure.push(...file.failure);
        completedBatches += 1;
        if (file.failure.length > 0) failedBatches += 1;
      }
      arrays.failure.push(...extras.failure);
      this.mergeSuccesses(
        arrays.success,
        extras.success,
        definition.appliedStep !== undefined,
      );
      stepResults.set(definition.resultStep, arrays);
      const output = this.outputsOf(
        definition,
        job,
        config,
        request,
        stepResults,
        resultBatches,
      );
      outputs = output.outputs;
      if (definition.stepIndex !== undefined)
        await this.writeStepIndex(
          request.jobId,
          request.executionId,
          definition.resultStep,
          definition.stepIndex(output.context),
        );
      const base = statusFor(arrays);
      // A type names its own status from its counts (card 9b scope item 2, F6). A cancel and an
      // unknown item keep the rule of the frame, so the hook never hides them.
      status =
        base === 'cancelled' || base === 'needs-review'
          ? base
          : (definition.status?.(arrays, outputs ?? {}) ?? base);
      // A single `after` step answers one entry. Its failure entry ends the execution `failed` with
      // its code, and a `cancelled` entry ends it cancelled (slice 9a scope item 1, guards G5 and
      // G6).
      if (single.status !== null) {
        status = single.status;
        afterCode = single.code;
      }
      const cancelled =
        status === 'cancelled' ||
        arrays.failure.some((entry) => failureCode(entry) === 'cancelled');
      for (const step of [
        ...definition.steps,
        ...beforeSteps(definition),
        ...after,
      ]) {
        const view = execution.steps.find((entry) => entry.name === step);
        if (view?.status !== 'running') continue;
        await this.state('cc.finish_job_execution_step', [
          request.customerId,
          request.executionId,
          step,
          cancelled
            ? 'cancelled'
            : (stepResults.get(step)?.failure.length ?? 0) > 0
              ? 'failed'
              : 'succeeded',
        ]);
      }
    }
    const written: ResultsFile = {
      jobId: request.jobId,
      executionId: request.executionId,
      status,
      startedAt: execution.startedAt,
      finishedAt: (this.options.now?.() ?? new Date()).toISOString(),
      success:
        definition.resultItem === undefined
          ? arrays.success
          : arrays.success.map((item) => definition.resultItem!(item)),
      failure: arrays.failure,
      ...(afterCode === null ? {} : { failureCode: afterCode }),
      ...(outputs === undefined ? {} : { outputs }),
    };
    let file = written;
    try {
      await this.options.store.writeJson(
        path,
        written,
        maximumResultsFileBytes,
      );
    } catch (error) {
      // Another finalize wrote the file first. Its bytes stay and its status applies.
      if (!(error instanceof JobFileExistsError)) throw error;
      file = await this.readResults(path);
      // The winner wrote results.json, not this call, so no row holds a result batch locator.
      locators = undefined;
    }
    // A lost-write call reads the winner's file and records the reason that file derives, so the
    // execution row and the `job-finished` event hold one reason (review round 2, R7; review R4
    // keeps the after-step code of the winner).
    const summary = await this.summarize(
      request,
      definition,
      config,
      file,
      file.failureCode ?? afterCode,
      locators,
    );
    // The finish event of the type runs once, after the summary that completes the execution
    // (eng-lead ruling 6). A replay of finalize writes no second event, and a hook failure
    // changes no answer.
    if (summary.finalized)
      await this.finishHook(
        request,
        job,
        definition,
        file,
        dataCount,
        completedBatches,
        failedBatches,
      );
    const followUps = await this.runFollowUps(
      request,
      job,
      definition,
      file,
      dataCount,
      completedBatches,
      failedBatches,
    );
    return {
      status: file.status,
      successCount: file.success.length,
      failureCount: file.failure.length,
      ...(followUps === undefined ? {} : { followUpJobIds: followUps }),
    };
  }

  /**
   * The result of the `after` steps of one execution, from their batchResults files (slice 9a
   * scope item 1). The first failure entry ends the execution `failed` with its code; a `cancelled`
   * entry ends it cancelled when the execution holds a cancel request; a code outside
   * `cc.job_failure_known` records `interrupted` (guard G5).
   */
  private async afterResults(
    request: JobStepFinalizeRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    execution: ExecutionView,
    stepResults: Map<JobStepName, JobStepArrays>,
  ): Promise<{ status: 'failed' | 'cancelled' | null; code: string | null }> {
    let status: 'failed' | 'cancelled' | null = null;
    let code: string | null = null;
    const after = afterSteps(definition, config.options);
    for (const step of [...beforeSteps(definition), ...after]) {
      const path = batchResultsPath(
        request.jobId,
        request.executionId,
        step,
        0,
      );
      const file = (await this.options.store.exists(path))
        ? await this.readArrays(path)
        : null;
      if (file === null) continue;
      // The outputs of a type hold the single steps that ran, the `before` step of an import
      // included (card 9b scope item 2, F5).
      stepResults.set(step, file);
      // A single step holds one item and answers one entry, so an empty file is the cancel answer
      // that the claim wrote (slice 9a scope item 1, guard G6). The execution ends cancelled when
      // a person asked for it.
      if (file.success.length + file.failure.length === 0) {
        if (execution.cancelRequested && status === null) {
          status = 'cancelled';
          code = null;
        }
        continue;
      }
      if (status !== null) continue;
      const entry = file.failure[0];
      if (entry === undefined) continue;
      const raw = failureCode(entry) ?? 'interrupted';
      if (raw === 'cancelled') {
        // A cancelled single step ran no work, so the execution ends cancelled when a person asked
        // for it (guard G6).
        status = execution.cancelRequested ? 'cancelled' : 'failed';
        code = execution.cancelRequested ? null : 'interrupted';
        continue;
      }
      status = 'failed';
      code = jobFailureSchema.safeParse(raw).success ? raw : 'interrupted';
    }
    return { status, code };
  }

  /** The optional `outputs` object of the type, or nothing (design 5.6). */
  private outputsOf(
    definition: JobTypeDefinition,
    job: JobRow,
    config: JobConfig,
    request: JobStepFinalizeRequest,
    stepResults: ReadonlyMap<JobStepName, JobStepArrays>,
    resultBatches?: readonly JobStepArrays[],
  ): { outputs?: Record<string, unknown>; context: JobOutputsContext } {
    const context: JobOutputsContext = {
      jobId: request.jobId,
      executionId: request.executionId,
      displayId: job.displayId,
      options: config.options,
      stepResults,
      ...(resultBatches === undefined ? {} : { resultBatches }),
    };
    if (definition.outputs === undefined) return { context };
    const outputs = definition.outputs(context);
    return Object.keys(outputs).length === 0
      ? { context }
      : { outputs, context };
  }

  /** Write the per-step index once before results.json (slice 9b, G19). */
  private async writeStepIndex(
    jobId: string,
    executionId: string,
    step: JobStepName,
    value: Record<string, unknown>,
  ): Promise<void> {
    const path = stepIndexPath(jobId, executionId, step);
    if (await this.options.store.exists(path)) return;
    try {
      await this.options.store.writeJson(path, value, maximumJobConfigBytes);
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
    }
  }

  /** Call the optional finish hook of the type. Its fault is logged and swallowed (ruling 6). */
  private async finishHook(
    request: JobStepFinalizeRequest,
    job: JobRow,
    definition: JobTypeDefinition,
    file: ResultsFile,
    batchCount: number,
    completedBatches: number,
    failedBatches: number,
  ): Promise<void> {
    if (!definition.finished) return;
    const context: JobFinishedContext = {
      jobId: request.jobId,
      executionId: request.executionId,
      customerId: request.customerId,
      correlationId: request.correlationId,
      status: file.status,
      batchCount,
      completedBatches,
      failedBatches,
      createdAt: job.createdAt ?? file.finishedAt,
      finishedAt: file.finishedAt,
      success: file.success,
      failure: file.failure,
      log: (message) => this.log(request, message),
    };
    try {
      await definition.finished(context);
    } catch (error) {
      this.log(
        request,
        `finish-event-refused cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
    }
  }

  /**
   * The optional follow-up jobs of a type (slice 7c1 Ruling 7). The hook names the jobs after
   * results.json; each job ID derives from the execution ID and the type, so a repeated finalize
   * finds the existing row and creates no second job. A definitive admission refusal skips an
   * absent child; an accepted child that already exists is reconciled and its config verified or
   * repaired (review round 2, R2). Hook faults, unresolved reads, config faults, and config
   * mismatches propagate so Kestra retries without changing the parent's stored terminal result.
   * The errors branch (`failed: true`) answers no follow-up.
   */
  private async runFollowUps(
    request: JobStepFinalizeRequest,
    job: JobRow,
    definition: JobTypeDefinition,
    file: ResultsFile,
    batchCount: number,
    completedBatches: number,
    failedBatches: number,
  ): Promise<string[] | undefined> {
    if (definition.followUps === undefined) return undefined;
    if (request.failed === true) return [];
    let named: readonly JobFollowUp[];
    try {
      named = await definition.followUps({
        jobId: request.jobId,
        executionId: request.executionId,
        customerId: request.customerId,
        correlationId: request.correlationId,
        status: file.status,
        batchCount,
        completedBatches,
        failedBatches,
        createdAt: job.createdAt ?? file.finishedAt,
        finishedAt: file.finishedAt,
        success: file.success,
        failure: file.failure,
        store: this.options.store,
        log: (message) => this.log(request, message),
      });
    } catch (error) {
      this.log(
        request,
        `follow-up hook failed cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
      throw error;
    }
    if (!Array.isArray(named)) return [];
    const ids: string[] = [];
    for (const followUp of named) {
      if (
        !isRecord(followUp) ||
        typeof followUp.type !== 'string' ||
        followUp.type.length === 0 ||
        (followUp.options !== undefined && !isRecord(followUp.options)) ||
        (followUp.data !== undefined && !isRecord(followUp.data))
      ) {
        this.log(request, 'follow-up named invalid');
        continue;
      }
      const namedFollowUp = followUp as unknown as JobFollowUp;
      const type = namedFollowUp.type;
      const jobId = followUpJobId(request.executionId, type);
      try {
        const existing = await this.followUpRow(jobId, request.customerId);
        if (existing !== null) {
          if (existing.type !== type) {
            this.log(request, `follow-up existing type-mismatch type=${type}`);
            continue;
          }
          await this.writeFollowUpConfig(
            namedFollowUp,
            request.customerId,
            jobId,
            existing.createdAt,
            existing.batchSize,
            existing.requestedBy,
            existing.correlationId,
          );
          ids.push(jobId);
          continue;
        }
        const origin = await this.followUpOrigin(job.jobId, request.customerId);
        if (origin === null) {
          this.log(request, `follow-up requester unavailable type=${type}`);
          continue;
        }
        let created: Record<string, unknown>;
        try {
          created = fullSyncFollowUpTypes.has(type)
            ? await this.state('cc.create_full_sync_job', [
                origin.actor,
                origin.version,
                request.customerId,
                jobId,
                type,
                'job_execution',
                request.correlationId,
                null,
              ])
            : await this.state('cc.create_job', [
                origin.actor,
                origin.version,
                request.customerId,
                jobId,
                type,
                'job_execution',
                null,
                null,
                request.correlationId,
                null,
                null,
              ]);
        } catch (error) {
          if (isDefinitiveFollowUpRefusal(error)) {
            // Review round 2, R2: admission can refuse because this deterministic child already
            // committed (a delayed commit from an earlier finalize, or a running full sync of
            // this ID). Reconcile before treating the refusal as an absent child. A lookup or
            // config fault propagates so finalize answers 503 and the retry reconciles again.
            const reconciled = await this.followUpRow(
              jobId,
              request.customerId,
            );
            if (reconciled === null) {
              this.log(
                request,
                `follow-up create refused type=${type} cause=${systemCode(error) ?? 'unknown'}`,
              );
              continue;
            }
            if (reconciled.type !== type) {
              this.log(
                request,
                `follow-up existing type-mismatch type=${type}`,
              );
              continue;
            }
            await this.writeFollowUpConfig(
              namedFollowUp,
              request.customerId,
              jobId,
              reconciled.createdAt,
              reconciled.batchSize,
              reconciled.requestedBy,
              reconciled.correlationId,
            );
            ids.push(jobId);
            continue;
          }
          // The create outcome is unknown: lose, reset, or a unique conflict may hide an accepted
          // row. Reconcile by the deterministic ID and verify its config before returning the ID.
          const reconciled = await this.followUpRow(jobId, request.customerId);
          if (reconciled === null) throw error;
          if (reconciled.type !== type) {
            this.log(request, `follow-up existing type-mismatch type=${type}`);
            continue;
          }
          await this.writeFollowUpConfig(
            namedFollowUp,
            request.customerId,
            jobId,
            reconciled.createdAt,
            reconciled.batchSize,
            reconciled.requestedBy,
            reconciled.correlationId,
          );
          ids.push(jobId);
          continue;
        }
        const batchSize = Number(created['batchSize']);
        const createdAt =
          typeof created['createdAt'] === 'string'
            ? created['createdAt']
            : file.finishedAt;
        await this.writeFollowUpConfig(
          namedFollowUp,
          request.customerId,
          jobId,
          createdAt,
          Number.isFinite(batchSize) ? batchSize : 4,
          origin.actor,
          request.correlationId,
        );
        ids.push(jobId);
      } catch (error) {
        this.log(
          request,
          `follow-up failed type=${type} cause=${systemCode(error) ?? 'unknown'}`,
        );
        throw error;
      }
    }
    return ids;
  }

  private async followUpOrigin(
    jobId: string,
    customerId: string,
  ): Promise<{ actor: string; version: number } | null> {
    const rows = await this.query(
      `SELECT p.id::text AS "actor",p.permission_version AS "version"
        FROM cc.jobs j JOIN cc.application_principals p ON p.id=j.requested_by
        WHERE j.job_id=$1 AND j.customer_id=$2`,
      [jobId, customerId],
    );
    const row = rows[0];
    if (!row) return null;
    const version = Number(row['version']);
    if (typeof row['actor'] !== 'string' || !Number.isInteger(version))
      return null;
    return { actor: row['actor'], version };
  }

  private async followUpRow(
    jobId: string,
    customerId: string,
  ): Promise<{
    type: string;
    batchSize: number;
    createdAt: string;
    requestedBy: string;
    correlationId: string;
  } | null> {
    const rows = await this.query(
      `SELECT type,batch_size AS "batchSize",
        to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
        requested_by::text AS "requestedBy",correlation_id::text AS "correlationId"
        FROM cc.jobs WHERE job_id=$1 AND customer_id=$2`,
      [jobId, customerId],
    );
    const row = rows[0];
    if (!row) return null;
    const batchSize = Number(row['batchSize']);
    if (
      row['type'] === null ||
      typeof row['type'] !== 'string' ||
      typeof row['createdAt'] !== 'string' ||
      typeof row['requestedBy'] !== 'string' ||
      typeof row['correlationId'] !== 'string' ||
      !Number.isFinite(batchSize)
    )
      return null;
    return {
      type: row['type'],
      batchSize,
      createdAt: row['createdAt'],
      requestedBy: row['requestedBy'],
      correlationId: row['correlationId'],
    };
  }

  /** Write and verify the follow-up jobConfig in the design 5.3 shape of the 7b full sync start. */
  private async writeFollowUpConfig(
    followUp: JobFollowUp,
    customerId: string,
    jobId: string,
    createdOn: string,
    batchSize: number,
    createdBy: string,
    correlationId: string,
  ): Promise<void> {
    const path = jobConfigPath(jobId);
    const config = {
      type: followUp.type,
      createdBy,
      createdOn,
      options: followUp.options ?? {},
      data: followUp.data ?? {},
      jobId,
      customerId,
      batchSize,
      correlationId,
    };
    try {
      await this.options.store.writeJson(path, config, maximumJobConfigBytes);
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
    }
    const stored = await this.options.store.readJson(
      path,
      maximumJobConfigBytes,
    );
    if (!sameJson(stored, config))
      throw new Error('The follow-up jobConfig does not match the job.');
  }

  /**
   * The arrays of the final files of the `head` and `tail` steps, in workflow order (ruling 7).
   * A tail file is absent when a head step failed: those tail steps finish `skipped`. A type
   * that names an `appliedStep` reports the success entries of that step only: the steps before it
   * are its input, so a proposed removal is never a final outcome (review round 1, R7).
   */
  private async stepExtras(
    request: JobStepFinalizeRequest,
    definition: JobTypeDefinition,
    optionalTail: boolean,
    batchSize: number,
  ): Promise<JobStepArrays> {
    const extras: JobStepArrays = { success: [], failure: [] };
    // One entry per entity: the applied removals repeat the entries of the aggregate step.
    const seen = new Set<string>();
    const applied = definition.appliedStep;
    let headFailed = false;
    for (const step of definition.head ?? []) {
      const path = batchResultsPath(
        request.jobId,
        request.executionId,
        step,
        0,
      );
      if (!(await this.options.store.exists(path))) continue;
      const arrays = await this.readArrays(path);
      if (arrays.failure.length > 0) headFailed = true;
      extras.failure.push(...arrays.failure);
    }
    for (const step of definition.tail ?? []) {
      const path = batchResultsPath(
        request.jobId,
        request.executionId,
        step,
        0,
      );
      let arrays: JobStepArrays | undefined;
      if (await this.options.store.exists(path)) {
        arrays = await this.readArrays(path);
      } else if (applied === step) {
        // Review round 2, R11: the final publication failed after the applied step committed. Its
        // durable outcome file keeps the confirmed removals and battery changes in the result.
        arrays = await this.readApplied(
          this.appliedPath(request.jobId, request.executionId, step),
        );
        if (arrays === undefined) {
          // Review round 3, R11: no applied file either. The step's per-slice evidence still holds
          // its confirmed outcomes, and a step that keeps none answers undefined.
          const handler = definition.handlers[step];
          if (handler !== undefined && 'recoverApplied' in handler)
            arrays = await handler.recoverApplied?.({
              jobId: request.jobId,
              executionId: request.executionId,
              customerId: request.customerId,
              step,
              batchSize,
              store: this.options.store,
            });
        }
      }
      if (arrays === undefined) {
        if (optionalTail || headFailed) continue;
        throw new JobStepError(409, 'step-input-missing');
      }
      // An input step of the applied step contributes its failures only.
      if (applied !== undefined && step !== applied) {
        extras.failure.push(...arrays.failure);
        continue;
      }
      for (const entry of arrays.success) {
        const id = entityId(entry);
        if (seen.has(id)) continue;
        seen.add(id);
        extras.success.push(entry);
      }
      extras.failure.push(...arrays.failure);
    }
    return extras;
  }

  /**
   * Join the applied tail entries to the batch results. One entity keeps one entry: a battery
   * change merges into the entry of the page batch that already names the device, and a later
   * applied field replaces an earlier value (review round 1, R7 and R9).
   */
  private mergeSuccesses(
    target: JobItem[],
    entries: readonly JobItem[],
    mergeByEntity: boolean,
  ): void {
    if (!mergeByEntity) {
      target.push(...entries);
      return;
    }
    const at = new Map<string, number>();
    target.forEach((entry, index) => at.set(entityId(entry), index));
    for (const entry of entries) {
      const id = entityId(entry);
      const index = at.get(id);
      if (index === undefined) {
        at.set(id, target.length);
        target.push(entry);
        continue;
      }
      const current = target[index]?.[id] ?? {};
      const next = entry[id] ?? {};
      target[index] = { [id]: { ...current, ...next } };
    }
  }

  private async failedResults(
    request: JobStepFinalizeRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    resultCount: number,
    items: readonly JobItem[],
    cancelRequested: boolean,
  ): Promise<{
    arrays: JobStepArrays;
    completedBatches: number;
    failedBatches: number;
  }> {
    const arrays: JobStepArrays = { success: [], failure: [] };
    let completedBatches = 0;
    let failedBatches = 0;
    // Review round 1, R4. The summary reads the result step that the type declares, so a fetched
    // item whose cache write never ran is a failure and not a successful change. A batch with an
    // applied result file keeps its changed-field entries.
    for (let batch = 0; batch < resultCount; batch += 1) {
      if (definition.userWrite === true) {
        const merged = await this.userWriteOutcomes(
          request,
          config,
          definition,
          batch,
          items,
          cancelRequested,
        );
        completedBatches += 1;
        arrays.success.push(
          ...merged.success.map((entry) =>
            definition.keepItem ? definition.keepItem(entry) : entry,
          ),
        );
        arrays.failure.push(...merged.failure);
        if (merged.failure.length > 0) failedBatches += 1;
        continue;
      }
      const resultsFile = batchResultsPath(
        request.jobId,
        request.executionId,
        definition.resultStep,
        batch,
      );
      if (await this.options.store.exists(resultsFile)) {
        const file = await this.keptArrays(definition, resultsFile);
        arrays.success.push(...file.success);
        arrays.failure.push(...file.failure);
        completedBatches += 1;
        if (file.failure.length > 0) failedBatches += 1;
        continue;
      }
      // Review round 1, R2. A poll type keeps the outcomes that its poll rounds and its issue
      // step recorded when the result step stopped before its final file. A confirmed success or
      // a definite refusal stays; an issued command settles `interrupted`, not `cancelled`.
      if (definition.pollStep !== undefined) {
        const evidence = await this.polledFailure(
          request,
          config,
          definition,
          batch,
          items,
          cancelRequested,
        );
        if (evidence !== null) {
          completedBatches += 1;
          arrays.success.push(...evidence.arrays.success);
          arrays.failure.push(...evidence.arrays.failure);
          if (evidence.arrays.failure.length > 0) failedBatches += 1;
          continue;
        }
      }
      // Review round 3, R7. A write type names the step that records its per-item outcomes. When
      // the result step stopped before writing this batch, those recorded outcomes stand in: a
      // confirmed Google success stays a success, and an `unknown` stays `unknown` instead of
      // becoming `interrupted`. An item with no recorded entry never reached Google.
      const recorded =
        definition.recordedOutcomeStep === undefined
          ? null
          : await this.recordedArrays(
              request,
              definition.recordedOutcomeStep,
              batch,
            );
      if (recorded !== null) {
        completedBatches += 1;
        arrays.success.push(...recorded.success);
        arrays.failure.push(...recorded.failure);
        const recordedIds = new Set<string>();
        for (const entry of [...recorded.success, ...recorded.failure])
          recordedIds.add(entityId(entry));
        const batchItems = await this.batchItemsAt(
          request,
          config,
          definition,
          batch,
          items,
        );
        // A batch without a final file is interrupted, or cancelled by request (Kestra spike).
        const code = cancelRequested ? 'cancelled' : 'interrupted';
        let batchFailed = recorded.failure.length > 0;
        for (const item of batchItems) {
          const id = entityId(item);
          if (recordedIds.has(id)) continue;
          arrays.failure.push({ [id]: { error: code } });
          batchFailed = true;
        }
        if (batchFailed) failedBatches += 1;
        continue;
      }
      failedBatches += 1;
      const batchItems = await this.batchItemsAt(
        request,
        config,
        definition,
        batch,
        items,
      );
      // A batch without a final file is interrupted, or cancelled by request (Kestra spike).
      const code = cancelRequested ? 'cancelled' : 'interrupted';
      for (const item of batchItems)
        arrays.failure.push({ [entityId(item)]: { error: code } });
    }
    return { arrays, completedBatches, failedBatches };
  }

  /**
   * The recorded evidence of one batch whose result step wrote no final file (review round 1, R2;
   * review round 2, R2). The newest poll round file wins, then the issue result file. Without that
   * file, every completed issue round and the send/answer journal of the issue step are merged by
   * item, because an issue round holds only its own group. An item the journal sent without an
   * answer is `ambiguous`; an item that never left is `cancelled` under a request and `interrupted`
   * otherwise. An item that still waits (`issued`) settles `interrupted`: Google holds its command,
   * and the errors branch ends the polls.
   */
  private async polledFailure(
    request: JobStepFinalizeRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    batch: number,
    items: readonly JobItem[],
    cancelRequested: boolean,
  ): Promise<{ arrays: JobStepArrays } | null> {
    const pollStep = definition.pollStep;
    if (pollStep === undefined) return null;
    const handler = definition.handlers[pollStep];
    if (!handler || !('poll' in handler)) return null;
    const batchItems = await this.batchItemsAt(
      request,
      config,
      definition,
      batch,
      items,
    );
    let recorded: JobStepArrays | null = null;
    const newest = await this.lastPollRound(request, pollStep, batch);
    for (let round = newest; round >= 1 && recorded === null; round -= 1)
      recorded = await this.recordedArrays(request, pollStep, batch, round);
    if (recorded !== null)
      return { arrays: settlePolled(recorded, batchItems, cancelRequested) };
    // The issue step is the input of the poll handler. Its result file carries every accepted
    // command of the batch; its rounds and its journal carry the work of a batch that stopped.
    recorded = await this.recordedArrays(request, handler.input, batch);
    if (recorded !== null)
      return { arrays: settlePolled(recorded, batchItems, cancelRequested) };
    const issue = definition.handlers[handler.input];
    if (!issue || !('rounds' in issue)) return null;
    const rounds = issue.rounds(batchItems, config.options).length;
    const evidence = await this.issueEvidence(
      request,
      handler.input,
      batch,
      rounds,
      batchItems,
    );
    if (evidence === null) return null;
    return {
      arrays: settleIssueEvidence(
        evidence.arrays,
        evidence.sent,
        batchItems,
        cancelRequested,
      ),
    };
  }

  /**
   * Every completed round file of one issue batch, then its send/answer journal, merged by item
   * (review round 2, R2). An issue round file holds only its own group, so one file is not the
   * batch state. The journal sits in the slots after the canonical rounds; its answers carry the
   * accepted command IDs and the definite refusals of the round that stopped.
   */
  private async issueEvidence(
    request: JobStepFinalizeRequest,
    step: JobStepName,
    batch: number,
    rounds: number,
    batchItems: readonly JobItem[],
  ): Promise<{ arrays: JobStepArrays; sent: ReadonlySet<string> } | null> {
    const outcomes = new Map<
      string,
      { kind: 'success' | 'failure' | 'issued'; item: JobItem }
    >();
    const note = (
      kind: 'success' | 'failure' | 'issued',
      entry: JobItem,
    ): void => {
      const id = entityId(entry);
      if (!outcomes.has(id)) outcomes.set(id, { kind, item: entry });
    };
    let recorded = false;
    for (let round = 1; round <= rounds; round += 1) {
      const file = await this.recordedArrays(request, step, batch, round);
      if (file === null) continue;
      recorded = true;
      for (const entry of file.success) note('success', entry);
      for (const entry of file.failure) note('failure', entry);
      for (const entry of file.issued ?? []) note('issued', entry);
    }
    const sent = new Set<string>();
    for (let slot = rounds + 1; ; slot += 1) {
      const path = batchResultsRoundPath(
        request.jobId,
        request.executionId,
        step,
        batch,
        slot,
      );
      if (!(await this.options.store.exists(path))) break;
      recorded = true;
      const record = journalRecord(
        await this.options.store.readJson(path, maximumJournalBytes),
      );
      for (const id of record.sent ?? []) sent.add(id);
      if (record.answer !== undefined)
        note(record.answer.value.error === undefined ? 'issued' : 'failure', {
          [record.answer.deviceId]: record.answer.value,
        });
    }
    if (!recorded) return null;
    return { arrays: evidenceArrays(batchItems, outcomes), sent };
  }

  /**
   * The outcome of each user of one user write batch on the errors branch (Users S4-W3), from the
   * records that the batch left: its final files, the newest round file of its read-back, its send
   * round files, and its send/answer journal. A user takes the first record that proves an outcome.
   * A user that a record names without a proof is Unknown, because its request can have left. A
   * user that no record names never left.
   */
  private async userWriteOutcomes(
    request: JobStepRecordRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    batch: number,
    items: readonly JobItem[],
    cancelRequested: boolean,
  ): Promise<JobStepArrays> {
    const { jobId, executionId } = request;
    const step = definition.recordedOutcomeStep as JobStepName;
    const users = await this.batchItemsAt(
      request,
      config,
      definition,
      batch,
      items,
    );
    const proven = new Map<string, RecordedOutcome>();
    const named = new Set<string>();
    const name = (group: readonly JobItem[]): void => {
      for (const item of group) named.add(entityId(item));
    };
    // A file settles exactly the users of its group. A file of other users is foreign.
    const take = async (
      path: string,
      group: readonly JobItem[],
    ): Promise<boolean> => {
      const file = await this.recordAt(request, path, () =>
        this.readArrays(path),
      );
      if (file === undefined) return false;
      name(group);
      if (
        file === null ||
        !sameEntityIds({ success: [...group], failure: [] }, file)
      )
        return false;
      recordArrays(proven, provenArrays(file));
      return true;
    };
    await take(
      batchResultsPath(jobId, executionId, definition.resultStep, batch),
      users,
    );
    if (proven.size < users.length && definition.pollStep !== undefined) {
      // One failed round ends the read-back of each batch, so a match of an earlier read stands in
      // the newest round file only (Users S4-W5). A user that still waits there has no proof.
      const pollStep = definition.pollStep;
      let round = await this.lastPollRound(request, pollStep, batch);
      while (
        round >= 1 &&
        !(await take(
          batchResultsRoundPath(jobId, executionId, pollStep, batch, round),
          users,
        ))
      )
        round -= 1;
    }
    if (proven.size < users.length) {
      await this.closeSends(request, step, batch);
      await take(batchResultsPath(jobId, executionId, step, batch), users);
    }
    if (proven.size < users.length) {
      const rounds = roundsOf(definition, step, users, config.options);
      const slotPath = (slot: number): string =>
        batchResultsRoundPath(jobId, executionId, step, batch, slot);
      for (const [index, group] of rounds.entries())
        await take(slotPath(index + 1), group);
      const own = rounds.map((group) => new Set(group.map(entityId)));
      // The last journal record of a user decides, and an older attempt never replaces a newer
      // one. So an answer proves nothing about a request that left after it.
      const last = new Map<string, { attempt: number; entry?: JobItem }>();
      const note = (id: string, attempt: number, entry?: JobItem): void => {
        named.add(id);
        if (attempt >= (last.get(id)?.attempt ?? 0))
          last.set(id, { attempt, entry });
      };
      for (let slot = rounds.length + 1; ; slot += 1) {
        const path = slotPath(slot);
        const record = await this.recordAt(request, path, async () => {
          const found = journalRecord(
            await this.options.store.readJson(path, maximumJournalBytes),
          );
          // The frame names users of the own round only. Each other record is foreign.
          const ids = [...(found.sent ?? [])];
          if (found.answer !== undefined) ids.push(found.answer.deviceId);
          if (ids.length === 0 || !ids.every((id) => own[found.round]?.has(id)))
            throw new Error('The job round journal entry is foreign.');
          return found;
        });
        if (record === undefined) break;
        if (record === null) {
          // An unreadable or a foreign record can stand in the place of the record of each user of
          // the batch. The scan ends at a slot that holds no regular file.
          name(users);
          if (await this.options.store.exists(path).catch(() => false))
            continue;
          break;
        }
        const { attempt = 0, sent = [], answer } = record;
        for (const id of sent) note(id, attempt);
        if (answer === undefined) continue;
        const entry: JobItem = { [answer.deviceId]: answer.value };
        note(
          answer.deviceId,
          attempt,
          entryPossiblySent(entry) ? entry : undefined,
        );
      }
      for (const { entry } of last.values())
        if (entry !== undefined)
          recordArrays(
            proven,
            provenArrays({ success: [entry], failure: [entry] }),
          );
    }
    const arrays: JobStepArrays = { success: [], failure: [] };
    for (const item of users) {
      const id = entityId(item);
      const outcome = proven.get(id);
      if (outcome !== undefined)
        arrays[outcome.ok ? 'success' : 'failure'].push(outcome.item);
      else if (named.has(id))
        arrays.failure.push({
          [id]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        });
      else
        arrays.failure.push({
          [id]: { error: cancelRequested ? 'cancelled' : 'interrupted' },
        });
    }
    return arrays;
  }

  /**
   * End the right of a running call of one batch to send (Users S4-W3). The errors branch waits
   * for no sibling batch, so that call can send while this branch reads its records. This claim
   * supersedes it, and its send gate refuses the next request. The gate writes the journal record
   * of a request under the locks of the claim, so each request that left has its record.
   */
  private async closeSends(
    request: JobStepRecordRequest,
    step: JobStepName,
    batch: number,
  ): Promise<void> {
    try {
      await this.state('cc.claim_job_execution_batch', [
        request.customerId,
        request.executionId,
        step,
        batch,
        closingAttempt,
      ]);
    } catch (error) {
      // The gate makes the same claim, so a step that refuses it here admits no request. `split`
      // starts the step before the first batch call.
      if (systemCode(error) !== '22023') throw error;
    }
  }

  /**
   * One record of a user write batch (Users S4-W3): undefined without a file, and null for a file
   * without a readable record. A fault that can pass throws, because results.json is written once.
   */
  private async recordAt<T>(
    request: JobStepRecordRequest,
    path: string,
    read: () => Promise<T>,
  ): Promise<T | null | undefined> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof JobFileNotFoundError) return undefined;
      const cause =
        systemCode(error) ?? (error instanceof Error ? error.name : 'unknown');
      if (passingReadFaults.has(cause)) throw error;
      this.log(request, `record unreadable path=${path} cause=${cause}`);
      return null;
    }
  }

  /**
   * The newest round that a poll batch can have recorded, or 0 before its first round. The frame of
   * `finalize` does not know the Kestra round, and the poll row holds the claim attempt of its last
   * round: `round * 10`, plus a number below 10.
   */
  private async lastPollRound(
    request: JobStepRecordRequest,
    pollStep: JobStepName,
    batch: number,
  ): Promise<number> {
    const row = await this.batchState(request, pollStep, batch);
    return row === null || row.attempt === null
      ? 0
      : Math.floor(row.attempt / 10) + 1;
  }

  /** The batch row of one step, for the newest-round lookup of the errors branch (review R2). */
  private async batchState(
    request: JobStepRecordRequest,
    step: JobStepName,
    batch: number,
  ): Promise<{ status: string; attempt: number | null } | null> {
    const rows = await this.query(
      `SELECT b.status AS status,b.attempt AS attempt
        FROM cc.job_execution_batches b
        JOIN cc.job_executions e ON e.execution_id=b.execution_id
        JOIN cc.jobs j ON j.job_id=e.job_id
       WHERE b.execution_id=$1 AND b.step_name=$2 AND b.batch=$3 AND j.customer_id=$4`,
      [request.executionId, step, batch, request.customerId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      status: String(row['status']),
      attempt: row['attempt'] === null ? null : Number(row['attempt']),
    };
  }

  /** The batch items of one batch, from its batch file or from the job data (review R7). */
  private async batchItemsAt(
    request: JobStepRecordRequest,
    config: JobConfig,
    definition: JobTypeDefinition,
    batch: number,
    items: readonly JobItem[],
  ): Promise<JobItem[]> {
    const dataStep = definition.steps[0] as JobStepName;
    const batchFile = batchPath(
      request.jobId,
      request.executionId,
      dataStep,
      batch,
    );
    if (definition.dataKey === undefined) {
      // A file-planned type recovers the entity IDs from its own batch plan (review round 1, R8):
      // its listing pages, never a batch file or the empty jobConfig data.
      if (definition.failedBatchItems)
        return [
          ...(await definition.failedBatchItems({
            jobId: request.jobId,
            executionId: request.executionId,
            customerId: request.customerId,
            batch,
            store: this.options.store,
          })),
        ];
      return items.slice(
        batch * config.batchSize,
        (batch + 1) * config.batchSize,
      );
    }
    return (await this.options.store.exists(batchFile))
      ? batchFileItems(
          await this.options.store.readJson(batchFile, maximumBatchFileBytes),
          definition.dataKey,
          batch,
        )
      : items.slice(batch * config.batchSize, (batch + 1) * config.batchSize);
  }

  /** The recorded outcome of one step for one batch, or null when that step wrote no file. */
  private async recordedArrays(
    request: JobStepFinalizeRequest,
    step: JobStepName,
    batch: number,
    round?: number,
  ): Promise<JobStepArrays | null> {
    const path =
      round === undefined
        ? batchResultsPath(request.jobId, request.executionId, step, batch)
        : batchResultsRoundPath(
            request.jobId,
            request.executionId,
            step,
            batch,
            round,
          );
    return (await this.options.store.exists(path))
      ? await this.readArrays(path)
      : null;
  }

  /** The batch counts of the declared result step, for a finish hook after a recovered summary. */
  private async resultCounts(
    request: JobStepFinalizeRequest,
    definition: JobTypeDefinition,
    resultCount: number,
  ): Promise<{ completedBatches: number; failedBatches: number }> {
    let completedBatches = 0;
    let failedBatches = 0;
    for (let batch = 0; batch < resultCount; batch += 1) {
      const path = batchResultsPath(
        request.jobId,
        request.executionId,
        definition.resultStep,
        batch,
      );
      if (!(await this.options.store.exists(path))) {
        failedBatches += 1;
        continue;
      }
      const file = await this.readArrays(path);
      completedBatches += 1;
      if (file.failure.length > 0) failedBatches += 1;
    }
    return { completedBatches, failedBatches };
  }

  private async state(
    name: string,
    values: unknown[],
    tx: JobStepTransaction = this.options.database,
  ): Promise<Record<string, unknown>> {
    const placeholders = values.map((_, index) => `$${index + 1}`).join(',');
    const answer = await tx.query(
      `SELECT ${name}(${placeholders}) AS result`,
      values,
    );
    const result = answer.rows[0]?.['result'];
    if (!isRecord(result))
      throw new Error('The job state function answered no result.');
    return result;
  }

  private async query(
    text: string,
    values?: unknown[],
  ): Promise<Record<string, unknown>[]> {
    const answer = await this.options.database.query(text, values);
    return answer.rows;
  }

  private async jobRow(jobId: string, customerId: string): Promise<JobRow> {
    const rows = await this.query(
      `SELECT job_id::text AS "jobId",customer_id AS "customerId",display_id AS "displayId",type,
        config_path AS "configPath",batch_size AS "batchSize",
        to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
        FROM cc.jobs WHERE job_id=$1 AND customer_id=$2`,
      [jobId, customerId],
    );
    const row = rows[0];
    if (!row) throw new JobStepError(404, 'job-not-found');
    return {
      jobId: String(row['jobId']),
      customerId: String(row['customerId']),
      displayId: String(row['displayId']),
      type: row['type'] === null ? null : String(row['type']),
      configPath: row['configPath'] === null ? null : String(row['configPath']),
      batchSize: row['batchSize'] === null ? null : Number(row['batchSize']),
      createdAt: row['createdAt'] === null ? null : String(row['createdAt']),
    };
  }

  private async jobConfig(
    job: JobRow,
    project?: (config: JobConfig) => Promise<JobConfig> | JobConfig,
  ): Promise<JobConfig> {
    if (job.type === null || job.configPath === null || job.batchSize === null)
      throw new JobStepError(409, 'job-type-unavailable');
    const { type, jobId, customerId } = job;
    const { batchSize } = job;
    return await serializedJobConfigRead(async () => {
      let value: unknown;
      try {
        value = await this.options.store.readJson(
          jobConfigPath(jobId),
          maximumJobConfigBytes,
        );
      } catch (error) {
        if (error instanceof JobFileNotFoundError)
          throw new JobStepError(409, 'step-input-missing');
        throw error;
      }
      if (!isRecord(value)) throw new JobStepError(409, 'job-config-mismatch');
      if (
        value['jobId'] !== jobId ||
        value['customerId'] !== customerId ||
        value['type'] !== type ||
        value['batchSize'] !== batchSize
      )
        throw new JobStepError(409, 'job-config-mismatch');
      const data = value['data'];
      if (!isRecord(data)) throw new JobStepError(409, 'job-config-mismatch');
      const options = value['options'] ?? {};
      if (!isRecord(options))
        throw new JobStepError(409, 'job-config-mismatch');
      const config: JobConfig = {
        type,
        jobId,
        customerId,
        batchSize,
        options,
        data,
      };
      return project === undefined ? config : await project(config);
    });
  }

  /**
   * The jobConfig that one batch call keeps (card t_b3b7e9d9). A batch call with its input file
   * drops the item list and keeps the options, the batch size, and the recorded path of each of
   * its own items. A single step has no input file, and a call without an input file keeps the
   * items it reads from the jobConfig.
   */
  private async batchStepConfig(
    full: JobConfig,
    request: JobStepBatchRequest,
  ): Promise<JobConfig> {
    const definition = this.definition(full.type);
    const single = [
      ...beforeSteps(definition),
      ...afterSteps(definition, full.options),
    ];
    if (single.includes(request.step)) return full;
    const handler = definition.handlers[request.step];
    if (!handler) return full;
    if (
      !('rounds' in handler) &&
      !('verify' in handler) &&
      !('apply' in handler)
    )
      return full;
    const inputPath = await this.batchInputPath(request, definition, handler);
    if (inputPath === null) return full;
    let present: boolean;
    try {
      present = await this.options.store.exists(inputPath);
    } catch {
      // The call reads its own input, or answers from its recorded claim. A failed check
      // only skips the projection, so a faulty input still answers as without the projection.
      return full;
    }
    return present ? batchJobConfig(full, definition, request.batch) : full;
  }

  /** The input file of one batch call, or null when the frame knows it only at run time. */
  private async batchInputPath(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
    handler: JobExternalStep | JobCacheStep | JobVerifyStep,
  ): Promise<string | null> {
    if ('rounds' in handler) {
      if (handler.input !== undefined)
        return batchResultsPath(
          request.jobId,
          request.executionId,
          handler.input,
          request.batch,
        );
      const dataStep = definition.steps[0];
      if (definition.dataKey === undefined || dataStep === undefined)
        return null;
      return batchPath(
        request.jobId,
        request.executionId,
        dataStep,
        request.batch,
      );
    }
    if ('apply' in handler && handler.inputPath !== undefined) return null;
    if ('verify' in handler || 'apply' in handler)
      return batchResultsPath(
        request.jobId,
        request.executionId,
        handler.input,
        request.batch,
      );
    return null;
  }

  private definition(type: string): JobTypeDefinition {
    const definition = this.options.types.get(type);
    if (!definition) throw new JobStepError(409, 'job-type-unavailable');
    return definition;
  }

  private items(config: JobConfig, definition: JobTypeDefinition): JobItem[] {
    // A file-planned type holds no jobConfig item list, so it answers none. A batch-mode type
    // must hold its array, because a missing key is a config mismatch.
    const key = definition.dataKey;
    if (key === undefined) return [];
    const items = config.data[key];
    if (!Array.isArray(items))
      throw new JobStepError(409, 'job-config-mismatch');
    for (const item of items)
      if (!isRecord(item) || Object.keys(item).length !== 1)
        throw new JobStepError(409, 'job-config-mismatch');
    return items as JobItem[];
  }

  /** Read the execution of the request and refuse an execution of another job (guard G12). */
  private async execution(
    customerId: string,
    executionId: string,
    jobId: string,
  ): Promise<ExecutionView> {
    const answer = await this.state('cc.read_job_execution', [
      customerId,
      executionId,
    ]);
    const view = answer as unknown as ExecutionView;
    if (view.jobId !== jobId) throw new JobStepError(404, 'job-not-found');
    if (!Array.isArray(view.steps))
      throw new Error('The job execution read answered no step list.');
    return view;
  }

  /** Write one batch file per item group. An equal file stays; other content refuses (G7). */
  private async writeBatches(
    jobId: string,
    executionId: string,
    step: JobStepName,
    dataKey: string,
    groups: readonly (readonly JobItem[])[],
  ): Promise<void> {
    for (const [batch, group] of groups.entries()) {
      const path = batchPath(jobId, executionId, step, batch);
      const value = { batch, [dataKey]: group };
      if (await this.options.store.exists(path)) {
        if (
          !sameJson(
            await this.options.store.readJson(path, maximumBatchFileBytes),
            value,
          )
        )
          throw new JobStepError(409, 'job-file-conflict');
        continue;
      }
      try {
        await this.options.store.writeJson(path, value, maximumBatchFileBytes);
      } catch (error) {
        if (!(error instanceof JobFileExistsError)) throw error;
        if (
          !sameJson(
            await this.options.store.readJson(path, maximumBatchFileBytes),
            value,
          )
        )
          throw new JobStepError(409, 'job-file-conflict');
      }
    }
  }

  private async batchItems(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
  ): Promise<JobItem[]> {
    // A file-planned type reads its items from its own round files, never from a batch file
    // (eng-lead ruling 4), so an external step without a data key is a config mismatch.
    const dataKey = definition.dataKey;
    if (dataKey === undefined)
      throw new JobStepError(409, 'job-config-mismatch');
    const dataStep = definition.steps[0] as JobStepName;
    const path = batchPath(
      request.jobId,
      request.executionId,
      dataStep,
      request.batch,
    );
    if (!(await this.options.store.exists(path)))
      throw new JobStepError(409, 'step-input-missing');
    return batchFileItems(
      await this.options.store.readJson(path, maximumBatchFileBytes),
      dataKey,
      request.batch,
    );
  }

  /**
   * The items that one external step sends (card 9b scope item 2, F2). A step without `input`
   * reads the batch file of the data step, as slice 4 wrote it. A step with `input` reads the
   * picked success items of that step's batchResults file of the same batch: a missing file
   * refuses 409 `step-input-missing`, as `cacheBatch` does, and an empty answer sends no round.
   */
  private async stepItems(
    request: JobStepBatchRequest,
    definition: JobTypeDefinition,
    handler: JobExternalStep,
  ): Promise<JobItem[]> {
    if (handler.input === undefined)
      return await this.batchItems(request, definition);
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      handler.input,
      request.batch,
    );
    if (!(await this.options.store.exists(path)))
      throw new JobStepError(409, 'step-input-missing');
    const file = await this.readArrays(path);
    const pick = handler.pick;
    if (pick === undefined) return [...file.success];
    return file.success.filter((item) => {
      const value = item[entityId(item)];
      return value !== undefined && pick(value);
    });
  }

  private async claim(
    request: JobStepBatchRequest,
    tx: JobStepTransaction = this.options.database,
  ): Promise<Record<string, unknown>> {
    const { customerId, executionId, step, batch, attempt } = request;
    return await this.state(
      'cc.claim_job_execution_batch',
      [customerId, executionId, step, batch, attempt],
      tx,
    );
  }

  /**
   * Record one send admission of this batch under the same row locks that read the cancel
   * request (card t_d9c51c96 review round 1, R1). The SQL function locks the job, execution,
   * step, and batch rows, reads the cancel request, and writes the operation-start record; a
   * committed cancel request answers `cancelled` with no write.
   */
  private async beginSend(
    request: JobStepBatchRequest,
    tx: JobStepTransaction = this.options.database,
  ): Promise<Record<string, unknown>> {
    const { customerId, executionId, step, batch, attempt } = request;
    return await this.state(
      'cc.begin_job_execution_send',
      [customerId, executionId, step, batch, attempt],
      tx,
    );
  }

  /**
   * Mark the attempt that failed after its claim, so the repeated Kestra attempt can take the batch
   * back (review round 1, R1; the pinned runtime repeats the same attempt). The release is best
   * effort: the original failure is the answer, and a release fault leaves the claim for the
   * arrival `finalize` to record as interrupted. The SQL function marks only a running batch of
   * this attempt, so a live duplicate of the attempt stays refused.
   */
  private async release(request: JobStepBatchRequest): Promise<void> {
    try {
      await this.state('cc.release_job_execution_batch', [
        request.customerId,
        request.executionId,
        request.step,
        request.batch,
        request.attempt,
      ]);
    } catch (error) {
      this.log(
        request,
        `release refused cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
    }
  }

  /** Take back the claim that the same attempt released after a failure (review round 1, R1). */
  private async recover(
    request: JobStepBatchRequest,
  ): Promise<'recovered' | 'busy' | 'stale' | 'ended'> {
    const answer = await this.state('cc.recover_job_execution_batch', [
      request.customerId,
      request.executionId,
      request.step,
      request.batch,
      request.attempt,
    ]);
    const outcome = answer['outcome'];
    if (
      outcome === 'recovered' ||
      outcome === 'busy' ||
      outcome === 'stale' ||
      outcome === 'ended'
    )
      return outcome;
    throw new Error('The job batch recovery answered an unknown outcome.');
  }

  /**
   * Mark the attempt that failed after its unbatched start, so the repeated Kestra call of the same
   * attempt can take the step back (review round 1, R1). The release is best effort: the original
   * failure is the answer, and a release fault leaves a final file for the arrival call to record.
   * The invocation token of the claim scopes the release, so it never frees another invocation's
   * claim (review round 3, R1b).
   */
  private async releaseSingle(
    request: JobStepSingleRequest,
    claimToken: string,
  ): Promise<void> {
    try {
      await this.state('cc.release_job_execution_single', [
        request.customerId,
        request.executionId,
        request.step,
        request.attempt,
        claimToken,
      ]);
    } catch (error) {
      this.log(
        request,
        `release refused cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
      );
    }
  }

  private async finishBatch(
    request: JobStepBatchRequest,
    arrays: JobStepArrays,
    statusFor: (arrays: JobStepArrays) => 'succeeded' | 'cancelled',
    roundFile: { path: string; arrays: JobStepArrays } | undefined,
    definition: JobTypeDefinition,
    config: JobConfig,
    items?: readonly JobItem[],
  ): Promise<JobStepBatchAnswer> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    // A single round that another attempt already published keeps the conflict answer (S8).
    if (
      roundFile !== undefined &&
      (await this.options.store.exists(roundFile.path))
    )
      throw new JobStepError(409, 'job-file-conflict');
    // The scope screen call of the finish paths runs before the claim transaction opens. A batch
    // that resumes from a round file or from a final file reads the paths of items this call did
    // not check (OU access S2-B3, design section 3.6).
    let paths: string[] | null | undefined;
    let sentBefore: Set<string> | undefined;
    if (definition.itemActions !== null) {
      const originals =
        items === undefined
          ? await this.batchItems(request, definition)
          : items;
      const canonicalBefore = (await this.options.store.exists(path))
        ? await this.readArrays(path)
        : arrays;
      sentBefore = sentKeys(canonicalBefore);
      paths = await this.finishPaths(
        request,
        definition,
        config,
        canonicalBefore,
        originals,
      );
    }
    // The design 4.3 claim fence stays held through publication (R3): a higher attempt waits, so
    // the transaction must outlive the pool idle deadline; a closed session still ends the claim.
    return await this.options.database.transaction(async (tx) => {
      await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const fence = await this.claim(request, tx);
      const recorded = recordedAnswer(fence);
      if (recorded) return recorded;
      if (fence['outcome'] === 'stale') return zeroAnswer();
      if (roundFile !== undefined) {
        await this.writeRound(roundFile.path, roundFile.arrays);
        // The round write awaits file I/O after the fence above, and the batch can finish while
        // that write is pending (S8). Re-read the fence so the late owner answers the recorded
        // done result without a second finish write.
        const refence = await this.claim(request, tx);
        const replayed = recordedAnswer(refence);
        if (replayed) return replayed;
        if (refence['outcome'] === 'stale') return zeroAnswer();
      }
      // The canonical file supplies the persisted counts whenever it exists (R3).
      let canonical = arrays;
      if (await this.options.store.exists(path)) {
        canonical = await this.readArrays(path);
      } else {
        try {
          await this.options.store.writeJson(
            path,
            arrays,
            maximumResultsFileBytes,
          );
        } catch (error) {
          if (!(error instanceof JobFileExistsError)) throw error;
          canonical = await this.readArrays(path);
        }
      }
      const status = statusFor(canonical);
      if (definition.itemActions !== null) {
        const sentNow = sentKeys(canonical);
        if (
          sentBefore === undefined ||
          sentNow.size !== sentBefore.size ||
          [...sentNow].some((id) => !sentBefore?.has(id))
        )
          throw new JobStepError(409, 'job-file-conflict');
      }
      // An accepted item that waits for its poll counts as a success of the issue step (card 6b
      // ruling 6), so the row counts every item of the batch exactly once.
      const issuedCount = canonical.issued?.length ?? 0;
      const counts = failureCounts(canonical.failure);
      const answer = await this.state(
        'cc.finish_job_execution_batch',
        [
          request.customerId,
          request.executionId,
          request.step,
          request.batch,
          request.attempt,
          status,
          canonical.success.length + issuedCount,
          canonical.failure.length,
          counts.skipped,
          paths ?? null,
          counts.cancelled,
          counts.unknown,
          counts.expired,
        ],
        tx,
      );
      // The stale answer of the SQL function holds no counts (040:542-543), so answer zeros (R4).
      if (answer['outcome'] === 'done' || answer['outcome'] === 'stale') {
        const outcome = answer['outcome'];
        return {
          outcome,
          successCount: Number(answer['successCount'] ?? 0),
          failureCount: Number(answer['failureCount'] ?? 0),
        };
      }
      return {
        outcome: status,
        successCount: canonical.success.length + issuedCount,
        failureCount: canonical.failure.length,
      };
    });
  }

  private async writeRound(
    path: string,
    arrays: { success: readonly JobItem[]; failure: readonly JobItem[] },
  ): Promise<void> {
    try {
      await this.options.store.writeJson(path, arrays, maximumResultsFileBytes);
    } catch (error) {
      if (error instanceof JobFileExistsError)
        throw new JobStepError(409, 'job-file-conflict');
      throw error;
    }
  }

  private async readArrays(path: string): Promise<JobStepArrays> {
    const value = await this.options.store.readJson(
      path,
      maximumResultsFileBytes,
    );
    if (
      !isRecord(value) ||
      !Array.isArray(value['success']) ||
      !Array.isArray(value['failure'])
    )
      throw new Error('The job result file is invalid.');
    const arrays: JobStepArrays = {
      success: value['success'] as JobItem[],
      failure: value['failure'] as JobItem[],
      ...(Array.isArray(value['issued'])
        ? { issued: value['issued'] as JobItem[] }
        : {}),
      ...(isRecord(value['meta']) ? { meta: value['meta'] } : {}),
    };
    for (const entry of [...arrays.success, ...arrays.failure]) entityId(entry);
    for (const entry of arrays.issued ?? []) entityId(entry);
    return arrays;
  }

  /**
   * One result file with the success and failure items that `finalize` keeps. The full file has no
   * reference after this read, so the large values of a batch leave the memory before the next read.
   */
  private async keptArrays(
    definition: JobTypeDefinition,
    path: string,
  ): Promise<JobStepArrays> {
    const file = await this.readArrays(path);
    const { keepItem, keepFailure } = definition;
    if (keepItem === undefined && keepFailure === undefined) return file;
    const success =
      keepItem === undefined
        ? file.success
        : file.success.map((item) => keepItem(item));
    const failure =
      keepFailure === undefined
        ? file.failure
        : file.failure.map((item) => keepFailure(item));
    return { ...file, success, failure };
  }

  private async readResults(path: string): Promise<ResultsFile> {
    const value = await this.options.store.readJson(
      path,
      maximumResultsFileBytes,
    );
    if (
      !isRecord(value) ||
      typeof value['status'] !== 'string' ||
      !Array.isArray(value['success']) ||
      !Array.isArray(value['failure'])
    )
      throw new Error('The job results file is invalid.');
    return value as unknown as ResultsFile;
  }

  /**
   * Writes the entity-to-job index rows of the canonical results.json before the final summary
   * (audit design 2.3 Boundary, Canonical rows, and Locator rows). A type without `entityIndex`
   * writes nothing. Each entry of the canonical file becomes one row: a success entry is
   * `succeeded`, and `failureOutcome` names the outcome of a failure entry. The rows travel in pages
   * of at most 1,000, and zero entries make no call. `locators` holds the result batch of each entry
   * that this call copied unchanged from a result batch file on the ordinary path; every other row
   * holds null.
   */
  private async indexEntities(
    customerId: string,
    executionId: string,
    definition: JobTypeDefinition,
    config: JobConfig,
    file: ResultsFile,
    locators?: ReadonlyMap<JobItem, number>,
  ): Promise<void> {
    const index = definition.entityIndex;
    if (index === undefined) return;
    const rows: {
      readonly itemKey: string;
      readonly entityId: string | null;
      readonly outcome: AuditEntityOutcome;
      readonly batch: number | null;
    }[] = [];
    const add = (entry: JobItem, outcome: AuditEntityOutcome) => {
      const itemKey = entityId(entry);
      const identity = index.entityId
        ? index.entityId(entry, { itemKey, outcome, options: config.options })
        : itemKey;
      rows.push({
        itemKey,
        entityId: identity,
        outcome,
        batch: locators?.get(entry) ?? null,
      });
    };
    for (const entry of file.success) add(entry, 'succeeded');
    for (const entry of file.failure) add(entry, failureOutcome(entry));
    for (let start = 0; start < rows.length; start += maximumIndexRows)
      await this.query(
        'SELECT cc.record_entity_jobs($1,$2,$3::jsonb) AS result',
        [
          customerId,
          executionId,
          JSON.stringify(rows.slice(start, start + maximumIndexRows)),
        ],
      );
  }

  /**
   * Calls the final summary with the file values. The execution row records the same failure code
   * that the `job-finished` event carries, so the visible job read answers that reason (review
   * round 2, R7). The file is write-once, so a replay derives the same code and the SQL repeat
   * rule answers done.
   */
  private async summarize(
    request: JobStepFinalizeRequest,
    definition: JobTypeDefinition,
    config: JobConfig,
    file: ResultsFile,
    recordedCode: string | null | undefined,
    locators?: ReadonlyMap<JobItem, number>,
  ): Promise<{ finalized: boolean }> {
    // A failure of an `after` step carries its own code, because the reason set of the frame is
    // narrower than `cc.job_failure_known` (slice 9a scope item 1, guard G5). A type that names a
    // `failureCode` keeps that mapping for every other status and failure (eng-lead ruling 6).
    const recorded =
      file.status === 'failed' &&
      recordedCode !== null &&
      recordedCode !== undefined &&
      jobFailureSchema.safeParse(recordedCode).success
        ? recordedCode
        : undefined;
    const failure =
      recorded !== undefined
        ? recorded
        : definition.executionFailure
          ? definition.executionFailure(file.status, file.failure)
          : definition.failureCode
            ? definition.failureCode(file.status, file.failure)
            : finishedFailure(file.status, file.failure);
    // The SQL function names the written status only when this call wrote the summary; the repeat
    // answer carries no status (040:667-672). The finish hook runs on the first success only.
    await this.indexEntities(
      request.customerId,
      request.executionId,
      definition,
      config,
      file,
      locators,
    );
    const counts = failureCounts(file.failure);
    const answer = await this.state('cc.finalize_job_execution', [
      request.customerId,
      request.executionId,
      file.status,
      file.success.length,
      file.failure.length,
      failure,
      counts.skipped,
      counts.cancelled,
      counts.unknown,
      counts.expired,
    ]);
    return { finalized: typeof answer['status'] === 'string' };
  }

  private refusal(request: JobStepRequest, error: unknown): JobStepError {
    let refusal: JobStepError;
    if (error instanceof JobStepError) refusal = error;
    else if (error instanceof JobFileExistsError)
      refusal = new JobStepError(409, 'job-file-conflict');
    else if (error instanceof JobFileNotFoundError)
      refusal = new JobStepError(409, 'step-input-missing');
    else if (systemCode(error) === '22023')
      refusal = new JobStepError(409, 'job-state-refused');
    else refusal = new JobStepError(503, 'job-step-unavailable');
    const cause =
      error instanceof EntityCacheError
        ? error.redisCause
        : (systemCode(error) ??
          (error instanceof Error ? error.name : 'unknown'));
    this.log(
      request,
      `refused status=${refusal.statusCode} error=${refusal.code} cause=${cause}`,
    );
    return refusal;
  }

  private log(request: JobStepRequest, message: string): void {
    const execution =
      request.step === 'begin' ||
      request.step === 'scheduleClaim' ||
      request.step === 'expireJobDetails'
        ? ''
        : ` execution=${request.executionId}`;
    const correlation =
      'correlationId' in request ? ` correlation=${request.correlationId}` : '';
    const job = 'jobId' in request ? ` job=${request.jobId}` : '';
    const batch =
      'batch' in request
        ? ` batch=${request.batch} attempt=${request.attempt}`
        : 'round' in request
          ? ` round=${request.round} attempt=${request.attempt}`
          : '';
    console.log(
      `job-step step=${request.step}${job}${execution}${batch}${correlation} ${message}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function systemCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** One item sent to `cc.screen_job_batch_scope` (OU access S2-B3, design section 3.6). */
interface ScopeScreenItem {
  readonly id: string;
  readonly entity: 'device' | 'user' | null;
  readonly actions: readonly string[];
  readonly path?: string;
  readonly destination?: string;
}

/** Refuse an item scope answer that the screen function could not read. */
function validateScope(scope: unknown): asserts scope is JobItemScope {
  if (
    !isRecord(scope) ||
    (scope['entity'] !== 'device' &&
      scope['entity'] !== 'user' &&
      scope['entity'] !== null) ||
    !Array.isArray(scope['actions']) ||
    scope['actions'].some((action) => typeof action !== 'string') ||
    (scope['destination'] !== undefined &&
      typeof scope['destination'] !== 'string')
  )
    throw new JobStepError(409, 'step-output-mismatch');
}

/**
 * The jobConfig of one batch call with its item list dropped (card t_b3b7e9d9). `recorded` keeps
 * the entry of each item of this batch alone, because only `recordedPath` reads it. A file-planned
 * type and a jobConfig without the item array change nothing.
 */
function batchJobConfig(
  config: JobConfig,
  definition: JobTypeDefinition,
  batch: number,
): JobConfig {
  const dataKey = definition.dataKey;
  const items = dataKey === undefined ? undefined : config.data[dataKey];
  if (!Array.isArray(items)) return config;
  const start = Math.max(0, batch * config.batchSize);
  const end = Math.min(items.length, start + config.batchSize);
  const ids = new Set<string>();
  for (let index = start; index < end; index += 1) {
    const item = items[index];
    if (!isRecord(item)) continue;
    for (const id of Object.keys(item)) ids.add(id);
  }
  const recorded = config.data['recorded'];
  // A null-prototype dictionary keeps an own `__proto__` key, which assignment to `{}` loses.
  const kept = Object.create(null) as Record<string, unknown>;
  if (isRecord(recorded))
    for (const id of ids)
      if (Object.hasOwn(recorded, id)) kept[id] = recorded[id];
  return {
    type: config.type,
    jobId: config.jobId,
    customerId: config.customerId,
    batchSize: config.batchSize,
    options: config.options,
    data: isRecord(recorded) ? { recorded: kept } : {},
  };
}

/** The recorded OrgUnit path of one item of the job input, when `data.recorded` holds it. */
function recordedPath(config: JobConfig, id: string): string | undefined {
  const recorded = config.data['recorded'];
  if (!isRecord(recorded) || !Object.hasOwn(recorded, id)) return undefined;
  const entry = recorded[id];
  if (!isRecord(entry)) return undefined;
  const path = entry['orgUnitPath'];
  return typeof path === 'string' && path.length > 0 ? path : undefined;
}

/** One item of the screen call: entity, actions, destination, and recorded path. */
function screenItemOf(
  item: JobItem,
  scope: JobItemScope,
  config: JobConfig,
): ScopeScreenItem {
  const id = entityId(item);
  const path = scope.entity === null ? undefined : recordedPath(config, id);
  return {
    id,
    entity: scope.entity,
    actions: [...scope.actions],
    ...(path === undefined ? {} : { path }),
    ...(scope.entity !== null && scope.destination !== undefined
      ? { destination: scope.destination }
      : {}),
  };
}

/** Join the inside, stopped, and skipped answers of one round in the group order. */
function joinRoundArrays(
  group: readonly JobItem[],
  parts: readonly (JobStepArrays | undefined)[],
): JobStepArrays {
  const entries = new Map<
    string,
    { readonly kind: 'success' | 'failure' | 'issued'; readonly item: JobItem }
  >();
  for (const part of parts) {
    if (part === undefined) continue;
    for (const item of part.success)
      entries.set(entityId(item), { kind: 'success', item });
    for (const item of part.failure)
      entries.set(entityId(item), { kind: 'failure', item });
    for (const item of part.issued ?? [])
      entries.set(entityId(item), { kind: 'issued', item });
  }
  const success: JobItem[] = [];
  const failure: JobItem[] = [];
  const issued: JobItem[] = [];
  for (const item of group) {
    const entry = entries.get(entityId(item));
    if (entry === undefined) continue;
    if (entry.kind === 'success') success.push(entry.item);
    else if (entry.kind === 'failure') failure.push(entry.item);
    else issued.push(entry.item);
  }
  const meta = parts.find((part) => part?.meta !== undefined)?.meta;
  return {
    success,
    failure,
    ...(issued.length === 0 ? {} : { issued }),
    ...(meta === undefined ? {} : { meta }),
  };
}

const UNSENT_PART_CODES = new Set([
  'skipped',
  'cancelled',
  'interrupted',
  'connection-changed',
  'account-protected',
]);

/**
 * True when a result entry shows that its item left the worker, or does not show whether it
 * left. A skipped, cancelled, `interrupted`, `connection-changed`, or `account-protected` item
 * without a sent part did not leave. One sent part of an import item is enough (OU access S2-B3,
 * scope item 7). A device command that Google holds also ends `interrupted`, but only `finalize`
 * writes that entry, and `finalize` adds no path to the job.
 */
function entryPossiblySent(entry: JobItem): boolean {
  const value = entry[entityId(entry)];
  if (!isRecord(value)) return true;
  const parts = value['parts'];
  if (isRecord(parts)) {
    const codes = Object.values(parts).filter(
      (code): code is string => typeof code === 'string',
    );
    if (codes.length === 0) return true;
    return codes.some((code) => !UNSENT_PART_CODES.has(code));
  }
  const error = value['error'];
  if (typeof error !== 'string') return true;
  return !UNSENT_PART_CODES.has(error);
}

/** The entity IDs of the result entries that the batch sent. */
function sentKeys(arrays: JobStepArrays): Set<string> {
  const sent = new Set<string>();
  for (const entry of arrays.success) sent.add(entityId(entry));
  for (const entry of arrays.issued ?? []) sent.add(entityId(entry));
  for (const entry of arrays.failure)
    if (entryPossiblySent(entry)) sent.add(entityId(entry));
  return sent;
}

/**
 * The outcome of one failure entry. Its code names the outcome when the item is skipped,
 * cancelled, unknown, or expired. Every other code is a failed item (migration 090).
 */
function failureOutcome(
  entry: JobItem,
): Exclude<AuditEntityOutcome, 'succeeded'> {
  const code = failureCode(entry);
  return code === 'skipped' ||
    code === 'cancelled' ||
    code === 'unknown' ||
    code === 'expired'
    ? code
    : 'failed';
}

/**
 * The number of entries of one `failure` array for each outcome. The length of the array stays the
 * failure count of the SQL functions, and they take the four other counts beside it.
 */
function failureCounts(
  failure: readonly JobItem[],
): Record<Exclude<AuditEntityOutcome, 'succeeded'>, number> {
  const counts = {
    failed: 0,
    skipped: 0,
    cancelled: 0,
    unknown: 0,
    expired: 0,
  };
  for (const entry of failure) counts[failureOutcome(entry)] += 1;
  return counts;
}

function entityId(item: JobItem): string {
  const keys = Object.keys(item);
  if (keys.length !== 1 || keys[0] === undefined)
    throw new Error('The job item holds exactly one entity ID.');
  return keys[0];
}

function failureCode(entry: JobItem): string | undefined {
  const value = entry[entityId(entry)] as JobItemValue | undefined;
  return typeof value?.error === 'string' ? value.error : undefined;
}

function recordedAnswer(
  answer: Record<string, unknown>,
): JobStepBatchAnswer | undefined {
  if (answer['outcome'] !== 'done') return undefined;
  return {
    outcome: 'done',
    successCount: Number(answer['successCount']),
    failureCount: Number(answer['failureCount']),
  };
}

function zeroAnswer(): JobStepBatchAnswer {
  return { outcome: 'stale', successCount: 0, failureCount: 0 };
}

/** The answer of a step without batches: succeeded, failed, or cancelled (ruling 3). */
function singleStatus(
  arrays: JobStepArrays,
): 'succeeded' | 'failed' | 'cancelled' {
  if (arrays.failure.length === 0) return 'succeeded';
  return arrays.failure.some((entry) => failureCode(entry) === 'cancelled')
    ? 'cancelled'
    : 'failed';
}

/** The batch outcome of a result pair: `cancelled` when any item was cancelled. */
function outcomeOf(arrays: JobStepArrays): 'succeeded' | 'cancelled' {
  return arrays.failure.some((entry) => failureCode(entry) === 'cancelled')
    ? 'cancelled'
    : 'succeeded';
}

/**
 * Settle the recorded evidence of a poll batch that stopped before its final file (review round
 * 1, R2). A confirmed success stays a success and a definite refusal keeps its code. An issued
 * command keeps its evidence and settles `interrupted`, because Google holds it and the errors
 * branch ends the polls. An item that no round recorded was never sent, so a cancel request
 * cancels it and every other ending settles it `interrupted`.
 */
function settlePolled(
  recorded: JobStepArrays,
  batchItems: readonly JobItem[],
  cancelRequested: boolean,
): JobStepArrays {
  const arrays: JobStepArrays = {
    success: [...recorded.success],
    failure: [...recorded.failure],
  };
  const answered = new Set<string>();
  for (const entry of [...arrays.success, ...arrays.failure])
    answered.add(entityId(entry));
  for (const entry of recorded.issued ?? []) {
    const id = entityId(entry);
    answered.add(id);
    const value = entry[id];
    arrays.failure.push({
      [id]: { ...(isRecord(value) ? value : {}), error: 'interrupted' },
    });
  }
  const code = cancelRequested ? 'cancelled' : 'interrupted';
  for (const item of batchItems) {
    const id = entityId(item);
    if (answered.has(id)) continue;
    arrays.failure.push({ [id]: { error: code } });
  }
  return arrays;
}

/**
 * The merged evidence of one issue batch in the batch item order (review round 2, R2). A device
 * appears once: the first recorded answer of a round file or the journal wins.
 */
function evidenceArrays(
  batchItems: readonly JobItem[],
  outcomes: ReadonlyMap<
    string,
    { kind: 'success' | 'failure' | 'issued'; item: JobItem }
  >,
): JobStepArrays {
  const success: JobItem[] = [];
  const failure: JobItem[] = [];
  const issued: JobItem[] = [];
  for (const item of batchItems) {
    const outcome = outcomes.get(entityId(item));
    if (outcome === undefined) continue;
    if (outcome.kind === 'issued') issued.push(outcome.item);
    else if (outcome.kind === 'success') success.push(outcome.item);
    else failure.push(outcome.item);
  }
  return issued.length === 0
    ? { success, failure }
    : { success, failure, issued };
}

/**
 * Settle the merged issue evidence of a batch that stopped before its issue result file (review
 * round 2, R2). A confirmed success stays a success and a definite refusal keeps its code. An
 * accepted command keeps its ID and settles `interrupted`, because Google holds it and the errors
 * branch ends the polls. An item the journal sent without an answer is `ambiguous`, never a second
 * command. An item that never left is `cancelled` under a cancel request and `interrupted`
 * otherwise.
 */
function settleIssueEvidence(
  recorded: JobStepArrays,
  sent: ReadonlySet<string>,
  batchItems: readonly JobItem[],
  cancelRequested: boolean,
): JobStepArrays {
  const arrays: JobStepArrays = {
    success: [...recorded.success],
    failure: [...recorded.failure],
  };
  const answered = new Set<string>();
  for (const entry of [...arrays.success, ...arrays.failure])
    answered.add(entityId(entry));
  for (const entry of recorded.issued ?? []) {
    const id = entityId(entry);
    answered.add(id);
    const value = entry[id];
    arrays.failure.push({
      [id]: { ...(isRecord(value) ? value : {}), error: 'interrupted' },
    });
  }
  for (const item of batchItems) {
    const id = entityId(item);
    if (answered.has(id)) continue;
    const code = sent.has(id)
      ? 'ambiguous'
      : cancelRequested
        ? 'cancelled'
        : 'interrupted';
    arrays.failure.push({ [id]: { error: code } });
  }
  return arrays;
}

/** One written round journal entry: a send of request IDs, or one answered item. */
interface JournalRecord {
  readonly round: number;
  /** The batch attempt that wrote the entry; an entry of the first attempt omits it. */
  readonly attempt?: number;
  readonly sent?: readonly string[];
  readonly answer?: {
    readonly deviceId: string;
    readonly value: JobItemValue;
  };
}

/** Read one round journal entry, refusing a shape that no writer of this frame produces. */
function journalRecord(value: unknown): JournalRecord {
  if (!isRecord(value))
    throw new Error('The job round journal entry is invalid.');
  const round = value['round'];
  const attempt = value['attempt'];
  const sent = value['sent'];
  const answer = value['answer'];
  if (
    typeof round !== 'number' ||
    !Number.isSafeInteger(round) ||
    round < 0 ||
    (attempt !== undefined &&
      (typeof attempt !== 'number' ||
        !Number.isSafeInteger(attempt) ||
        attempt < 0)) ||
    (sent === undefined && answer === undefined)
  )
    throw new Error('The job round journal entry is invalid.');
  if (
    sent !== undefined &&
    (!Array.isArray(sent) || sent.some((id) => typeof id !== 'string'))
  )
    throw new Error('The job round journal entry is invalid.');
  if (
    answer !== undefined &&
    (!isRecord(answer) ||
      typeof answer['deviceId'] !== 'string' ||
      !isRecord(answer['value']))
  )
    throw new Error('The job round journal entry is invalid.');
  return {
    round,
    ...(attempt === undefined ? {} : { attempt: attempt as number }),
    ...(sent === undefined ? {} : { sent: sent as readonly string[] }),
    ...(answer === undefined
      ? {}
      : {
          answer: {
            deviceId: answer['deviceId'] as string,
            value: answer['value'] as JobItemValue,
          },
        }),
  };
}

/** One recorded outcome of one item, including the accepted items that wait for a poll. */
interface RecordedOutcome {
  readonly ok: boolean;
  readonly item: JobItem;
  readonly issued?: boolean;
}

/**
 * The entries of one record that prove an outcome of a user write (Users S4-W3). A success holds
 * its observed state, or the answer of Google proves it. The send step writes `write-response` for
 * a success only then. A failure holds a code that the family writes, or the `interrupted` of a
 * user that never left. No other entry proves one.
 */
function provenArrays(arrays: JobStepArrays): JobStepArrays {
  return {
    success: arrays.success.filter((entry) => {
      const value: unknown = entry[entityId(entry)];
      return (
        isRecord(value) &&
        value['error'] === undefined &&
        value['outcome'] === 'succeeded' &&
        (isRecord(value['observed']) ||
          value['verifiedBy'] === 'write-response')
      );
    }),
    failure: arrays.failure.filter((entry) => {
      const code = failureCode(entry);
      return (
        code === 'unknown' ||
        code === 'cancelled' ||
        code === 'interrupted' ||
        code === 'skipped' ||
        (entry[entityId(entry)]?.['outcome'] === 'failed' &&
          jobFailureSchema.safeParse(code).success)
      );
    }),
  };
}

/**
 * The rounds of one batch of an external step. Options that the type refuses give no round: the
 * step reads its rounds before each request, so no request of that batch left.
 */
function roundsOf(
  definition: JobTypeDefinition,
  step: JobStepName,
  items: readonly JobItem[],
  options: Readonly<Record<string, unknown>>,
): readonly (readonly JobItem[])[] {
  const handler = definition.handlers[step];
  if (!handler || !('rounds' in handler)) return [];
  try {
    return handler.rounds(items, options);
  } catch {
    return [];
  }
}

function recordArrays(
  target: Map<string, RecordedOutcome>,
  arrays: JobStepArrays,
): void {
  for (const entry of arrays.success) {
    const id = entityId(entry);
    if (!target.has(id)) target.set(id, { ok: true, item: entry });
  }
  for (const entry of arrays.failure) {
    const id = entityId(entry);
    if (!target.has(id)) target.set(id, { ok: false, item: entry });
  }
  for (const entry of arrays.issued ?? []) {
    const id = entityId(entry);
    if (!target.has(id))
      target.set(id, { ok: true, item: entry, issued: true });
  }
}

function assemble(
  items: readonly JobItem[],
  outcomes: ReadonlyMap<string, RecordedOutcome>,
  cancelled: ReadonlySet<string>,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  const issued: JobItem[] = [];
  for (const item of items) {
    const id = entityId(item);
    const outcome = outcomes.get(id);
    if (outcome) {
      if (outcome.issued === true) issued.push(outcome.item);
      else if (outcome.ok) arrays.success.push(outcome.item);
      else arrays.failure.push(outcome.item);
    } else if (cancelled.has(id))
      arrays.failure.push({ [id]: { error: 'cancelled' } });
    else arrays.failure.push({ [id]: { error: 'unknown' } });
  }
  return issued.length === 0 ? arrays : { ...arrays, issued };
}

function sliceItems(items: readonly JobItem[], size: number): JobItem[][] {
  const groups: JobItem[][] = [];
  for (let start = 0; start < items.length; start += size)
    groups.push(items.slice(start, start + size));
  return groups;
}

/** The default plan of `split`: one batch per `batchSize` slice of the jobConfig data. */
function defaultPlan(items: readonly JobItem[], size: number): JobBatchPlan {
  const groups = sliceItems(items, size);
  return { groups, counts: groups.map((group) => group.length) };
}

function failureArrays(ids: readonly string[], code: string): JobStepArrays {
  return {
    success: [],
    failure: ids.map((id) => ({ [id]: { error: code } })),
  };
}

/** One written round file of a listing (design 5.5, ruling Q8). */
function listPageOf(value: unknown, round: number): JobListItemPage {
  if (
    !isRecord(value) ||
    !Array.isArray(value['success']) ||
    !Array.isArray(value['failure']) ||
    (value['next'] !== null && typeof value['next'] !== 'string') ||
    (value['cursor'] !== undefined && !isRecord(value['cursor']))
  )
    throw new Error('The job listing file is invalid.');
  return {
    round,
    success: value['success'] as JobItem[],
    failure: value['failure'] as JobItem[],
    next: value['next'] as string | null,
    cursor: value['cursor'] as Readonly<Record<string, unknown>> | undefined,
    continues: value['continues'] === true,
  };
}

/** The status rule of the old job row (`031-job-batches.sql:170-174`, design 5.6). */
function statusFor(arrays: JobStepArrays): string {
  const codes = arrays.failure.map((entry) => failureCode(entry));
  if (codes.includes('cancelled')) return 'cancelled';
  if (codes.includes('unknown')) return 'needs-review';
  if (arrays.failure.length === 0) return 'completed';
  if (arrays.success.length > 0) return 'completed-with-errors';
  return 'failed';
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}

/** The item counts of the batch files that `sliceItems` writes, without a file read. */
function sliceCounts(itemCount: number, size: number): number[] {
  const counts: number[] = [];
  for (let start = 0; start < itemCount; start += size)
    counts.push(Math.min(size, itemCount - start));
  return counts;
}

/**
 * True when an answer holds each entity ID of its input exactly once, and no other ID
 * (guard G5). A dropped or repeated ID refuses the batch, so the results file never loses an item.
 * A poll answer keeps its waiting items in `issued`, and those IDs count as held too (card 6b).
 */
function sameEntityIds(input: JobStepArrays, output: JobStepArrays): boolean {
  const expected = new Set<string>();
  for (const entry of [
    ...input.success,
    ...input.failure,
    ...(input.issued ?? []),
  ]) {
    const id = entityId(entry);
    if (expected.has(id)) return false;
    expected.add(id);
  }
  const answered = new Set<string>();
  for (const entry of [
    ...output.success,
    ...output.failure,
    ...(output.issued ?? []),
  ]) {
    const id = entityId(entry);
    if (!expected.has(id) || answered.has(id)) return false;
    answered.add(id);
  }
  return answered.size === expected.size;
}

function canonical(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((entry) => canonical(entry)).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

function batchFileItems(
  value: unknown,
  dataKey: string,
  batch: number,
): JobItem[] {
  if (!isRecord(value) || value['batch'] !== batch)
    throw new Error('The job batch file holds no batch number.');
  const items = value[dataKey];
  if (!Array.isArray(items))
    throw new Error('The job batch file holds no item array.');
  return items as JobItem[];
}
