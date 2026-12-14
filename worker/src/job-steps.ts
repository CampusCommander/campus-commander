import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
  jobFailureSchema,
} from '@campus/application-contracts';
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
  JobCacheStep,
  JobExternalStep,
  JobFinishedContext,
  JobItem,
  JobItemValue,
  JobPollContext,
  JobSingleStep,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobStepJournal,
  JobStepJournalSnapshot,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';
import { afterSteps, beforeSteps, finishedFailure } from './job-types';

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
/**
 * The cap of one round journal entry (review round 1, R1). An entry holds the request IDs of one
 * send or one answered item, so it stays far under this bound.
 */
const maximumJournalBytes = 1_048_576;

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

/**
 * One poll round of one job execution (design 6.2, ruling Q10; card 6b scope item 1). The flow
 * reads the step name from its own `split` answer, so this form carries no step rule (rule B). The
 * `round` and `attempt` of the Kestra task build the claim attempt of every open batch.
 */
export interface JobStepPollRequest extends JobStepIdentity {
  readonly step: JobBatchedStepName;
  readonly executionId: string;
  readonly round: number;
  readonly attempt: number;
}

/** `failed` marks the Kestra `errors` branch (design 6.2 step 4). */
export interface JobStepFinalizeRequest extends JobStepIdentity {
  readonly step: 'finalize';
  readonly executionId: string;
  readonly failed?: true;
}

export type JobStepRequest =
  | JobStepBeginRequest
  | JobStepSplitRequest
  | JobStepBatchRequest
  | JobStepPollRequest
  | JobStepFinalizeRequest;

export interface JobStepBeginAnswer {
  readonly executionId: string;
  readonly number: number;
  /** The single steps that run before `split`, in workflow order (slice 9a ruling 3). */
  readonly before: readonly JobStepName[];
}

export interface JobStepSplitAnswer {
  readonly batches: number[];
  /** The batched steps of the job type, in workflow order (slice 5 scope item 1). */
  readonly steps: readonly JobStepName[];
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
  | JobStepPollAnswer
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
    if (request.step === 'begin') return await this.begin(request);
    if (request.step === 'split') return await this.split(request);
    if (request.step === 'finalize') return await this.finalize(request);
    // A poll request holds a round and no batch, so one field tells it from a batch call.
    if ('round' in request) return await this.poll(request, signal);
    return await this.batchStep(request, signal);
  }

  /** Design 6.2 step 0. */
  private async begin(
    request: JobStepBeginRequest,
  ): Promise<JobStepBeginAnswer> {
    const job = await this.jobRow(request.jobId, request.customerId);
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    // Every step row is created here, in workflow order: the single steps before `split`, the
    // batched steps, and every possible `after` step (slice 9a scope item 1). A step that these
    // options leave out stays pending and `finalize` ends it `skipped`.
    const steps = [
      ...beforeSteps(definition),
      ...definition.steps,
      ...(definition.after ?? []),
    ];
    for (const step of steps)
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    const answer = await this.state('cc.create_job_execution', [
      request.customerId,
      request.jobId,
      'start',
      request.kestraExecutionId,
      steps,
    ]);
    return {
      executionId: String(answer['executionId']),
      number: Number(answer['number']),
      before: beforeSteps(definition),
    };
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
    const config = await this.jobConfig(job);
    const definition = this.definition(config.type);
    const dataStep = definition.steps[0];
    if (dataStep === undefined) throw new JobStepError(409, 'step-unknown');
    const after = afterSteps(definition, config.options);
    for (const step of definition.steps)
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    // A step that the options leave out runs no work, so a missing handler there refuses nothing.
    for (const step of [...beforeSteps(definition), ...after])
      if (!definition.handlers[step])
        throw new JobStepError(409, 'step-unknown');
    // A `before` step that answered no success ends the job before its batch (card 9b scope item
    // 2, F4). The header refusal of an import writes no batch file, starts no step, and runs no
    // `after` step, so `finalize` ends the execution `failed` with the refusal code.
    if (await this.beforeRefused(request, definition, view))
      // The batch loop iterates no batch and no step starts, so `finalize` reads only the single
      // step files and ends the execution from the refusal entry.
      return { batches: [], steps: [], after: [] };
    const items =
      definition.splitItems === undefined
        ? this.items(config, definition)
        : this.splitItems(
            await definition.splitItems(
              this.splitFiles(request, view),
              config.options,
            ),
          );
    const groups = sliceItems(items, config.batchSize);
    await this.writeBatches(
      request.jobId,
      request.executionId,
      dataStep,
      definition.dataKey,
      groups,
    );
    const counts = groups.map((group) => group.length);
    // The poll step runs in the job flow, outside the batch pool (card 6b ruling 2), so `steps`
    // answers the batched steps only and the flow reads the poll step from `pollStep`.
    const batched = definition.steps.filter(
      (step) => step !== definition.pollStep,
    );
    // The state call follows every file write, so a refused file starts no step (guard G7). A
    // single step starts with its own call, so the phase of a running execution names the step
    // that runs now (slice 9a scope item 8).
    for (const step of batched)
      await this.state('cc.start_job_execution_step', [
        request.customerId,
        request.executionId,
        step,
        counts,
      ]);
    return {
      batches: groups.map((_, index) => index),
      steps: batched,
      after,
      ...(definition.pollStep === undefined
        ? {}
        : { pollStep: definition.pollStep }),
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
    const config = await this.jobConfig(job);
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
      return await this.singleStep(
        request,
        handler,
        signal,
        view,
        job.displayId,
        config.options,
      );
    }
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
      displayId: job.displayId,
      options: config.options,
      result: (step) => this.resultFile(request, step, request.batch),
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
    // A poll step runs in the job flow, never through the batch route (card 6b ruling 2).
    if ('poll' in handler) throw new JobStepError(409, 'step-unknown');
    if ('apply' in handler)
      return await this.cacheBatch(request, definition, handler, context);
    throw new JobStepError(409, 'step-unknown');
  }

  /**
   * One single step of a type (slice 9a scope items 1 and 2). The step runs as batch 0 of its step
   * with one item, so the design 4.3 attempt fence covers it: a retried call that finds
   * `batchResults0.json` answers that file and repeats no work (guard G3). A cancel request in the
   * claim runs no work and records one `cancelled` failure, so the execution ends cancelled and no
   * file or Sheet is written (guard G6).
   */
  private async singleStep(
    request: JobStepBatchRequest,
    handler: JobSingleStep,
    signal: AbortSignal,
    view: ExecutionView,
    displayId: string,
    options: Readonly<Record<string, unknown>>,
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
      return await this.finishBatch(request, arrays, outcomeOf);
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
    // that outcome with zero counts (review R5).
    const outcome =
      cancelled && arrays.success.length + arrays.failure.length === 0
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
  ): { forRound(round: number): JobStepJournal } {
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
    const write = async (record: JournalRecord): Promise<void> => {
      await load();
      // A journal write that cannot land stops the next request (onSend) or the answer that is
      // already parsed (onResponse). Neither path sends a second command.
      await this.options.store.writeJson(slot(), record, maximumJournalBytes);
      records.push(record);
      next += 1;
    };
    const read = async (round: number): Promise<JobStepJournalSnapshot> => {
      await load();
      const sent = new Set<string>();
      const answers = new Map<string, JobItemValue>();
      for (const record of records) {
        if (record.round !== round) continue;
        if (record.sent !== undefined)
          for (const id of record.sent) sent.add(id);
        if (record.answer !== undefined)
          answers.set(record.answer.deviceId, record.answer.value);
      }
      return { sent, answers };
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
      const items = await this.stepItems(request, definition, handler);
      const rounds = handler.rounds(items, config.options);
      const outcomes = new Map<string, RecordedOutcome>();
      const cancelled = new Set<string>();
      // The round journal (review round 1, R1). It records each send before a request leaves and
      // each answer as it arrives, so a retry of a non-idempotent step settles what already left.
      const journal = this.journalSession(request, rounds.length);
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
            await this.writeRound(
              batchResultsRoundPath(
                request.jobId,
                request.executionId,
                request.step,
                request.batch,
                later + 1,
              ),
              settled,
            );
            recordArrays(outcomes, settled);
          }
          break;
        }
        const sent = await handler.sendRound(group, {
          ...context,
          journal: journal.forRound(index),
        });
        this.assertCoverage(sent, group);
        await this.writeRound(roundPath, sent);
        recordArrays(outcomes, sent);
      }
      const arrays = assemble(items, outcomes, cancelled);
      // `assemble` writes an `unknown` failure for an item that a round never answered, and it
      // drops an answer that belongs to no item. Each round is checked as it arrives, so a handler
      // that drops or adds an entry refuses before any batch row is written (eng-lead ruling
      // 2026-12-14).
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
      // The same coverage rule as the external step: the cache step answers every item of its
      // input, the carried data-step failures included (eng-lead ruling 2026-12-14).
      this.assertCoverage(arrays, [...input.success, ...input.failure]);
      return await this.finishBatch(request, arrays, () => 'succeeded');
    } catch (error) {
      // The same ownership release as the external step: the repeated attempt claims again (R1).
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

  /**
   * The poll round of one execution (design 6.2, ruling Q10; card 6b scope item 1). One call covers
   * every open batch of the poll step, so a job that waits days for its devices holds no batch slot
   * (ruling 2). The round and the attempt of the flow build the claim attempt of each batch, so a
   * crashed round blocks no later one (guard G8).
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
    const step = definition.pollStep;
    if (step === undefined || step !== request.step)
      throw new JobStepError(409, 'step-unknown');
    const handler = definition.handlers[step];
    if (!handler || !('poll' in handler))
      throw new JobStepError(409, 'step-unknown');
    const dataStep = definition.steps[0];
    if (dataStep === undefined || dataStep !== handler.input)
      throw new JobStepError(409, 'step-unknown');
    const counts = sliceCounts(
      this.items(config, definition).length,
      config.batchSize,
    );
    // A repeated call after the last poll round finished the step must answer done, not start the
    // step again: the at-least-once HTTP call can arrive after the step row turned terminal but
    // before `finalize` ran. The retried round writes nothing (card 6b ruling 7).
    const stepView = view.steps.find((entry) => entry.name === step);
    if (stepView !== undefined && terminalStepStatuses.has(stepView.status)) {
      if (view.status === 'awaiting-devices')
        await this.state('cc.set_job_execution_awaiting', [
          request.customerId,
          request.executionId,
          false,
        ]);
      return { done: true, waitSeconds: 0 };
    }
    // The first poll starts the poll step, which creates one batch row per issue batch. A repeat
    // start of the same list answers running and writes nothing (040 start_job_execution_step).
    await this.state('cc.start_job_execution_step', [
      request.customerId,
      request.executionId,
      step,
      counts,
    ]);
    // One path round per loop round, and the attempt rises with the round and the retry (guard G8).
    const pathRound = request.round + 1;
    const attempt = request.round * 10 + request.attempt;
    let done = true;
    let earliest: number | null = null;
    let unknownWait = false;
    for (let batch = 0; batch < counts.length; batch += 1) {
      const batchRequest: JobStepBatchRequest = {
        ...request,
        batch,
        attempt,
      };
      // The claim fence of this batch (design 4.3). A live duplicate of the same attempt answers
      // 409 `step-busy`; a call of the released attempt takes the claim back (review round 1, R3).
      const claim = await this.claim(batchRequest);
      if (recordedAnswer(claim)) continue;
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
      // running status alone cannot mean a live owner. A successful round publishes its file before
      // it answers, so the file of this round marks completed work of this attempt (review round 2,
      // R3). A call without that file is a live duplicate or a released owner.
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
        if (recovery !== 'recovered') throw new JobStepError(409, 'step-busy');
      }
      try {
        // A final file whose finish call was lost records the row now, with no second poll. The
        // publication transaction re-claims, so a stale owner writes nothing (review round 1, R3).
        if (finishedFile) {
          const finished = await this.finishPollBatch(
            batchRequest,
            step,
            batch,
            await this.readArrays(finalPath),
          );
          if (finished === 'stale') {
            done = false;
            unknownWait = true;
          }
          continue;
        }
        let canonical: JobStepArrays;
        if (publishedRound) {
          // A repeated call of a round that already published reads its recorded answer. A poll is
          // read-only, but the round file is the one progress file of the round (ruling Q8), so the
          // replay runs no second handler.
          canonical = await this.readArrays(roundPath);
        } else {
          const state = await this.pollState(
            request,
            step,
            handler.input,
            batch,
            pathRound,
          );
          const context: JobPollContext = {
            jobId: request.jobId,
            executionId: request.executionId,
            customerId: request.customerId,
            correlationId: request.correlationId,
            step,
            batch,
            attempt,
            batchCount: counts.length,
            displayId: job.displayId,
            options: config.options,
            signal,
            round: request.round,
            result: (earlier) => this.resultFile(request, earlier, batch),
            log: (message) => this.log(request, message),
          };
          const next = await handler.poll(state, context);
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
          );
          if (finished === 'stale') {
            done = false;
            unknownWait = true;
          }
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
        await this.release(batchRequest);
        throw error;
      }
    }
    // The execution waits for its devices while an `issued` item exists, and runs again before the
    // answer `done` (guard G7). The read above names the live status, so each call moves one way.
    if (!done && view.status === 'running')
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
    const now = (this.options.now?.() ?? new Date()).getTime();
    const waitSeconds = done
      ? 0
      : earliest === null
        ? 1
        : Math.max(unknownWait ? 1 : 0, Math.ceil((earliest - now) / 1_000));
    return { done, waitSeconds };
  }

  /** The newest recorded poll state of one batch below this round, else the issue input file. */
  private async pollState(
    request: JobStepPollRequest,
    step: JobStepName,
    inputStep: JobStepName,
    batch: number,
    pathRound: number,
  ): Promise<JobStepArrays> {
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
        return await this.readArrays(path);
    }
    const inputPath = batchResultsPath(
      request.jobId,
      request.executionId,
      inputStep,
      batch,
    );
    if (!(await this.options.store.exists(inputPath)))
      throw new JobStepError(409, 'step-input-missing');
    return await this.readArrays(inputPath);
  }

  /**
   * Write one round file of a poll batch inside the claim fence (review round 1, R3). A higher
   * attempt that took the batch between the round claim and this publication answers `stale`, so a
   * stale owner writes neither the round file nor the final file. The write happens in the
   * transaction that holds the batch row, as `finishBatch` does.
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
      if (await this.options.store.exists(path))
        return { arrays: await this.readArrays(path) };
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
      return { arrays };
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
  ): Promise<'finished' | 'done' | 'stale'> {
    const path = batchResultsPath(
      request.jobId,
      request.executionId,
      step,
      batch,
    );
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
    if (dataStep === undefined) throw new JobStepError(409, 'step-unknown');
    const items = this.items(config, definition);
    const dataView = execution.steps.find((step) => step.name === dataStep);
    const dataCount =
      dataView?.batchCount ?? Math.ceil(items.length / config.batchSize);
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
        file,
        file.failureCode ?? null,
      );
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
      status = 'failed';
      stepResults.set(definition.resultStep, arrays);
      outputs = this.outputsOf(definition, job, config, request, stepResults);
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
      stepResults.set(definition.resultStep, arrays);
      outputs = this.outputsOf(definition, job, config, request, stepResults);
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
    }
    // A lost-write call reads the winner's file and records the reason that file derives, so the
    // execution row and the `job-finished` event hold one reason (review round 2, R7; review R4
    // keeps the after-step code of the winner).
    const summary = await this.summarize(
      request,
      file,
      file.failureCode ?? afterCode,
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
    return {
      status: file.status,
      successCount: file.success.length,
      failureCount: file.failure.length,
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

  /** The optional `outputs` object of the type, or undefined (design 5.6). */
  private outputsOf(
    definition: JobTypeDefinition,
    job: JobRow,
    config: JobConfig,
    request: JobStepFinalizeRequest,
    stepResults: ReadonlyMap<JobStepName, JobStepArrays>,
  ): Record<string, unknown> | undefined {
    if (definition.outputs === undefined) return undefined;
    const outputs = definition.outputs({
      jobId: request.jobId,
      executionId: request.executionId,
      displayId: job.displayId,
      options: config.options,
      stepResults,
    });
    return Object.keys(outputs).length === 0 ? undefined : outputs;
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
    // The poll row holds the claim attempt of its last round: `round * 10 + attempt`. The frame
    // does not know the Kestra round, so the row names the newest round to read.
    const pollRow = await this.batchState(request, pollStep, batch);
    const newestRound =
      pollRow?.attempt === null || pollRow?.attempt === undefined
        ? 0
        : Math.floor(Number(pollRow.attempt) / 10) + 1;
    let recorded: JobStepArrays | null = null;
    for (let round = newestRound; round >= 1 && recorded === null; round -= 1)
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

  /** The batch row of one step, for the newest-round lookup of the errors branch (review R2). */
  private async batchState(
    request: JobStepFinalizeRequest,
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
    const items = config.data[definition.dataKey];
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
    groups: readonly JobItem[][],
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
      definition.dataKey,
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
      // An accepted item that waits for its poll counts as a success of the issue step (card 6b
      // ruling 6), so the row counts every item of the batch exactly once.
      const issuedCount = canonical.issued?.length ?? 0;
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

  private async writeRound(path: string, arrays: JobStepArrays): Promise<void> {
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
    };
    for (const entry of [...arrays.success, ...arrays.failure]) entityId(entry);
    for (const entry of arrays.issued ?? []) entityId(entry);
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
    file: ResultsFile,
    recordedCode?: string | null,
  ): Promise<{ finalized: boolean }> {
    // A failure of an `after` step carries its own code, because the reason set of the frame is
    // narrower than `cc.job_failure_known` (slice 9a scope item 1, guard G5). Another code and
    // every other status keep the rule of `finishedFailure`.
    const failure =
      file.status === 'failed' &&
      recordedCode !== null &&
      recordedCode !== undefined &&
      jobFailureSchema.safeParse(recordedCode).success
        ? recordedCode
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
        : 'round' in request
          ? ` round=${request.round} attempt=${request.attempt}`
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
  const sent = value['sent'];
  const answer = value['answer'];
  if (
    typeof round !== 'number' ||
    !Number.isSafeInteger(round) ||
    round < 0 ||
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
