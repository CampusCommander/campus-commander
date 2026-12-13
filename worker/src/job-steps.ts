import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
} from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';
import {
  JobFileExistsError,
  JobFileNotFoundError,
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  resultsPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import type {
  JobBatchPlan,
  JobCacheStep,
  JobExternalStep,
  JobFinishedContext,
  JobItem,
  JobItemValue,
  JobListItemPage,
  JobListStep,
  JobSingleStep,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';
import { finishedFailure, JobListFailure } from './job-types';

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

export interface JobStepIdentity {
  readonly customerId: string;
  readonly jobId: string;
  readonly correlationId: string;
}

export interface JobStepBeginRequest extends JobStepIdentity {
  readonly step: 'begin';
  readonly kestraExecutionId: string;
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
  | JobStepFinalizeRequest;

export interface JobStepBeginAnswer {
  readonly executionId: string;
  readonly number: number;
  /** The steps before `split`, in workflow order (eng-lead ruling 2). */
  readonly head: readonly JobStepName[];
}

export interface JobStepSplitAnswer {
  readonly batches: number[];
  /** The batched steps of the job type, in workflow order (slice 5 scope item 1). */
  readonly steps: readonly JobStepName[];
  /** The steps after the last batch, in workflow order (eng-lead ruling 2). */
  readonly tail: readonly JobStepName[];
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

export type JobStepAnswer =
  | JobStepBeginAnswer
  | JobStepSplitAnswer
  | JobStepBatchAnswer
  | JobStepSingleAnswer
  | JobStepFinalizeAnswer;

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
}

export class JobStepFrame implements JobStepRunner {
  private readonly options: JobStepFrameOptions;
  /** The plan signal. A batch plan reads files only, so it holds no abortable call. */
  private readonly neverAborted = new AbortController().signal;

  constructor(options: JobStepFrameOptions) {
    this.options = options;
  }

  async run(
    request: JobStepRequest,
    signal: AbortSignal,
  ): Promise<JobStepAnswer> {
    this.log(request, 'start');
    try {
      const answer = await this.dispatch(request, signal);
      this.log(request, `done ${JSON.stringify(answer)}`);
      return answer;
    } catch (error) {
      throw this.refusal(request, error);
    }
  }

  private async dispatch(
    request: JobStepRequest,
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
        // A body with a batch number is one batch. A body without one is a step (ruling 3).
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
    const tail = definition.tail ?? [];
    const answer = await this.state('cc.begin_job_execution', [
      request.customerId,
      request.jobId,
      'start',
      request.kestraExecutionId,
      // The step rows follow the workflow order: the steps before `split`, the batched steps,
      // then the steps after the last batch (eng-lead ruling 2).
      [...head, ...definition.steps, ...tail],
    ]);
    return {
      executionId: String(answer['executionId']),
      number: Number(answer['number']),
      head,
    };
  }

  /** Design 6.2 step 1. */
  private async split(
    request: JobStepSplitRequest,
  ): Promise<JobStepSplitAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    await this.execution(
      request.customerId,
      request.executionId,
      request.jobId,
    );
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const dataStep = definition.steps[0];
    if (dataStep === undefined) throw new JobStepError(409, 'step-unknown');
    const head = definition.head ?? [];
    const tail = definition.tail ?? [];
    for (const step of [...head, ...definition.steps, ...tail])
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    const plan = definition.plan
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
      : defaultPlan(this.items(config, definition), config.batchSize);
    // A plan that reads its own files writes none: the batch step reads the page file itself.
    if (plan.groups) {
      if (definition.dataKey === undefined)
        throw new JobStepError(409, 'job-config-mismatch');
      await this.writeBatches(
        request.jobId,
        request.executionId,
        dataStep,
        definition.dataKey,
        plan.groups,
      );
    }
    // The state call follows every file write, so a refused file starts no step (guard G7).
    for (const step of definition.steps)
      await this.state('cc.start_job_execution_step', [
        request.customerId,
        request.executionId,
        step,
        plan.counts,
      ]);
    return {
      batches: plan.counts.map((_, index) => index),
      steps: definition.steps,
      tail,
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
      return await this.endedBatch(request);
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    if (!definition.steps.includes(request.step))
      throw new JobStepError(409, 'step-unknown');
    const handler = definition.handlers[request.step];
    if (!handler) throw new JobStepError(409, 'step-unknown');
    const stepView = view.steps.find((entry) => entry.name === request.step);
    const context: JobStepContext = {
      jobId: request.jobId,
      executionId: request.executionId,
      customerId: request.customerId,
      correlationId: request.correlationId,
      step: request.step,
      batch: request.batch,
      attempt: request.attempt,
      batchCount: stepView?.batchCount ?? 0,
      options: config.options,
      store: this.options.store,
      batchSize: config.batchSize,
      signal,
      log: (message) => this.log(request, message),
    };
    if ('rounds' in handler)
      return await this.externalBatch(
        request,
        config,
        definition,
        handler,
        context,
      );
    if ('verify' in handler)
      return await this.verifyBatch(request, definition, handler, context);
    if (!('apply' in handler)) throw new JobStepError(409, 'step-unknown');
    return await this.cacheBatch(request, definition, handler, context);
  }

  /** The answer of a batch call whose execution already ended (Kestra spike). */
  private async endedBatch(
    request: JobStepBatchRequest,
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
    return {
      outcome: outcomeOf(arrays),
      successCount: arrays.success.length,
      failureCount: arrays.failure.length,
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
        );
      const items = await this.batchItems(request, definition);
      const rounds = handler.rounds(items, config.options);
      const outcomes = new Map<string, { ok: boolean; item: JobItem }>();
      const cancelled = new Set<string>();
      // The claim's cancel answer covers only unsent items: recorded rounds keep their outcomes (R2).
      let cancelledNow = claim['cancelRequested'] === true;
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
          recordArrays(outcomes, await this.readArrays(roundPath));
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
          for (const later of rounds.slice(index))
            for (const item of later) cancelled.add(entityId(item));
          break;
        }
        const sent = await handler.sendRound(group, context);
        await this.writeRound(roundPath, sent);
        recordArrays(outcomes, sent);
      }
      const arrays = assemble(items, outcomes, cancelled);
      return await this.finishBatch(request, arrays, outcomeOf);
    } catch (error) {
      // The Kestra runtime repeats this task with the same attempt, so a failed owner gives the
      // claim back before it answers (review round 1, R1). A live duplicate never reaches here.
      await this.release(request);
      throw error;
    }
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
        );
      const input = await this.readArrays(inputPath);
      // The requested values come from the batch items of the job, because a failure entry of the
      // data step holds the reason codes only (design 5.5).
      const data = await this.batchItems(request, definition);
      const verified = await handler.verify(input, data, context);
      if (!sameEntityIds(input, verified))
        throw new JobStepError(409, 'step-output-mismatch');
      return await this.finishBatch(request, verified, outcomeOf);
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
        );
      const input = await this.readArrays(inputPath);
      // Review round 1, R3: the claim's cancellation answer reaches the cache handler, so a type
      // that must stop its unapplied work can refuse it. The generic frame keeps the released
      // behavior for every other type (guard G15: a cancel does not stop a cache batch).
      const arrays = await this.applyCache(handler, input, {
        ...context,
        cancelRequested: claim['cancelRequested'] === true,
      });
      return await this.finishBatch(request, arrays, () => 'succeeded');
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
      options: config.options,
      store: this.options.store,
      batchSize: config.batchSize,
      signal,
      log: (message) => this.log(request, message),
    };
    return await this.runSingleStep(
      request,
      handler,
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
    };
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
    if (dataStep === undefined) throw new JobStepError(409, 'step-unknown');
    const items = this.items(config, definition);
    const dataView = execution.steps.find((step) => step.name === dataStep);
    const dataCount =
      dataView?.batchCount ?? Math.ceil(items.length / config.batchSize);
    const resultView = execution.steps.find(
      (step) => step.name === definition.resultStep,
    );
    const resultCount = resultView?.batchCount ?? dataCount;
    const path = resultsPath(request.jobId, request.executionId);
    // The file is written once (G8). A replay records the code that the winner's file derives.
    if (await this.options.store.exists(path)) {
      const file = await this.readResults(path);
      const summary = await this.summarize(request, definition, file);
      // Review round 1, R8. An earlier finalize can write results.json and fail its summary. The
      // call that completes the summary runs the finish hook, including this recovery path, and an
      // ordinary replay of a final execution runs none. A hook failure changes no answer.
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
      return {
        status: file.status,
        successCount: file.success.length,
        failureCount: file.failure.length,
      };
    }
    let arrays: JobStepArrays;
    let status: string;
    let completedBatches = 0;
    let failedBatches = 0;
    // The final files of the steps before and after the batches join results.json in workflow
    // order (eng-lead ruling 7). A batch-mode type holds neither list, so its bytes stay the same.
    const extras = await this.stepExtras(
      request,
      definition,
      request.failed === true,
      config.batchSize,
    );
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
      status = 'failed';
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
      for (let batch = 0; batch < resultCount; batch += 1) {
        const file = await this.readArrays(
          batchResultsPath(
            request.jobId,
            request.executionId,
            definition.resultStep,
            batch,
          ),
        );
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
      status = statusFor(arrays);
      const cancelled = arrays.failure.some(
        (entry) => failureCode(entry) === 'cancelled',
      );
      for (const step of definition.steps) {
        const view = execution.steps.find((entry) => entry.name === step);
        if (view?.status === 'running')
          await this.state('cc.finish_job_execution_step', [
            request.customerId,
            request.executionId,
            step,
            cancelled ? 'cancelled' : 'succeeded',
          ]);
      }
    }
    const written: ResultsFile = {
      jobId: request.jobId,
      executionId: request.executionId,
      status,
      startedAt: execution.startedAt,
      finishedAt: (this.options.now?.() ?? new Date()).toISOString(),
      success: arrays.success,
      failure: arrays.failure,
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
    }
    // A lost-write call reads the winner's file and records the reason that file derives, so the
    // execution row and the `job-finished` event hold one reason (review round 2, R7).
    const summary = await this.summarize(request, definition, file);
    // The finish event of the type runs once, after the summary that completes the execution
    // (eng-lead ruling 6). A replay of finalize writes no second event, and a hook failure changes
    // no answer.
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
    return {
      status: file.status,
      successCount: file.success.length,
      failureCount: file.failure.length,
    };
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
      const resultsFile = batchResultsPath(
        request.jobId,
        request.executionId,
        definition.resultStep,
        batch,
      );
      if (await this.options.store.exists(resultsFile)) {
        const file = await this.readArrays(resultsFile);
        arrays.success.push(...file.success);
        arrays.failure.push(...file.failure);
        completedBatches += 1;
        if (file.failure.length > 0) failedBatches += 1;
        continue;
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

  /** The batch items of one batch, from its batch file or from the job data (review R7). */
  private async batchItemsAt(
    request: JobStepFinalizeRequest,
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
      `SELECT job_id::text AS "jobId",customer_id AS "customerId",type,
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
      type: row['type'] === null ? null : String(row['type']),
      configPath: row['configPath'] === null ? null : String(row['configPath']),
      batchSize: row['batchSize'] === null ? null : Number(row['batchSize']),
      createdAt: row['createdAt'] === null ? null : String(row['createdAt']),
    };
  }

  private async jobConfig(job: JobRow): Promise<JobConfig> {
    if (job.type === null || job.configPath === null || job.batchSize === null)
      throw new JobStepError(409, 'job-type-unavailable');
    let value: unknown;
    try {
      value = await this.options.store.readJson(
        jobConfigPath(job.jobId),
        maximumJobConfigBytes,
      );
    } catch (error) {
      if (error instanceof JobFileNotFoundError)
        throw new JobStepError(409, 'step-input-missing');
      throw error;
    }
    if (!isRecord(value)) throw new JobStepError(409, 'job-config-mismatch');
    if (
      value['jobId'] !== job.jobId ||
      value['customerId'] !== job.customerId ||
      value['type'] !== job.type ||
      value['batchSize'] !== job.batchSize
    )
      throw new JobStepError(409, 'job-config-mismatch');
    const data = value['data'];
    if (!isRecord(data)) throw new JobStepError(409, 'job-config-mismatch');
    const options = value['options'] ?? {};
    if (!isRecord(options)) throw new JobStepError(409, 'job-config-mismatch');
    return {
      type: job.type,
      jobId: job.jobId,
      customerId: job.customerId,
      batchSize: job.batchSize,
      options,
      data,
    };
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
  ): Promise<JobStepBatchAnswer> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      request.step,
      request.batch,
    );
    // The design 4.3 claim fence stays held through publication (R3): a higher attempt waits, so
    // the transaction must outlive the pool idle deadline; a closed session still ends the claim.
    return await this.options.database.transaction(async (tx) => {
      await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const fence = await this.claim(request, tx);
      const recorded = recordedAnswer(fence);
      if (recorded) return recorded;
      if (fence['outcome'] === 'stale') return zeroAnswer();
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
      const answer = await this.state(
        'cc.finish_job_execution_batch',
        [
          request.customerId,
          request.executionId,
          request.step,
          request.batch,
          request.attempt,
          status,
          canonical.success.length,
          canonical.failure.length,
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
        successCount: canonical.success.length,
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
    };
    for (const entry of [...arrays.success, ...arrays.failure]) entityId(entry);
    return arrays;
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
   * Calls the final summary with the file values. The execution row records the same failure code
   * that the `job-finished` event carries, so the visible job read answers that reason (review
   * round 2, R7). The file is write-once, so a replay derives the same code and the SQL repeat
   * rule answers done.
   */
  private async summarize(
    request: JobStepFinalizeRequest,
    definition: JobTypeDefinition,
    file: ResultsFile,
  ): Promise<{ finalized: boolean }> {
    const failure = definition.failureCode
      ? definition.failureCode(file.status, file.failure)
      : finishedFailure(file.status, file.failure);
    // The SQL function names the written status only when this call wrote the summary; the repeat
    // answer carries no status (040:667-672). The finish hook runs on the first success only.
    const answer = await this.state('cc.finalize_job_execution', [
      request.customerId,
      request.executionId,
      file.status,
      file.success.length,
      file.failure.length,
      failure,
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
    this.log(
      request,
      `refused status=${refusal.statusCode} error=${refusal.code} cause=${systemCode(error) ?? (error instanceof Error ? error.name : 'unknown')}`,
    );
    return refusal;
  }

  private log(request: JobStepRequest, message: string): void {
    const execution =
      request.step === 'begin' ? '' : ` execution=${request.executionId}`;
    const batch =
      'batch' in request
        ? ` batch=${request.batch} attempt=${request.attempt}`
        : '';
    console.log(
      `job-step step=${request.step} job=${request.jobId}${execution}${batch} correlation=${request.correlationId} ${message}`,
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

function recordArrays(
  target: Map<string, { ok: boolean; item: JobItem }>,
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
}

function assemble(
  items: readonly JobItem[],
  outcomes: ReadonlyMap<string, { ok: boolean; item: JobItem }>,
  cancelled: ReadonlySet<string>,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  for (const item of items) {
    const id = entityId(item);
    const outcome = outcomes.get(id);
    if (outcome) {
      if (outcome.ok) arrays.success.push(outcome.item);
      else arrays.failure.push(outcome.item);
    } else if (cancelled.has(id))
      arrays.failure.push({ [id]: { error: 'cancelled' } });
    else arrays.failure.push({ [id]: { error: 'unknown' } });
  }
  return arrays;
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

/**
 * True when a verify answer holds each entity ID of its input exactly once, and no other ID
 * (guard G5). A dropped or repeated ID refuses the batch, so the results file never loses an item.
 */
function sameEntityIds(input: JobStepArrays, output: JobStepArrays): boolean {
  const expected = new Set<string>();
  for (const entry of [...input.success, ...input.failure]) {
    const id = entityId(entry);
    if (expected.has(id)) return false;
    expected.add(id);
  }
  const answered = new Set<string>();
  for (const entry of [...output.success, ...output.failure]) {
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
