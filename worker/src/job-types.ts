import {
  deviceSyncFailureSchema,
  type AuditEntityOutcome,
} from '@campus/application-contracts';
import type { JobFileStore, JobStepName } from '@campus/job-files';

/**
 * The job type contract of the step endpoint frame (slice 4 item 5). `JOB_TYPES` is empty: the
 * production schema and the production worker carry no test type (slice 4 ruling 2).
 */

/** The applied values of one item, or a failure that holds a string `error` (design 5.5). */
export interface JobItemValue {
  readonly error?: string;
  readonly [field: string]: unknown;
}

/** One entry of a job data or result array: one object keyed by the entity ID (design 5.3). */
export type JobItem = Readonly<Record<string, JobItemValue>>;

/**
 * The one failure code of a terminal execution (design 5.5, the `job-finished` event): null for a
 * completed execution, `interrupted` for a cancel, the single Google code when every failure entry
 * holds one, and `request-failed` otherwise. The finalize step records this code on the execution
 * row, so the visible job read answers the reason that the event carries (review round 2, R7).
 */
export function finishedFailure(
  status: string,
  failure: readonly JobItem[],
): string | null {
  const codes = new Set<string | null>(
    failure.map((item) => {
      const value: JobItemValue | undefined = Object.values(item)[0];
      return typeof value?.error === 'string' ? value.error : null;
    }),
  );
  const one = codes.size === 1 ? [...codes][0] : undefined;
  if (status === 'completed') return null;
  if (status === 'cancelled') return 'interrupted';
  // OU access S2-B3: a run whose failures are all skips ends with `permission-changed`.
  if (one === 'skipped') return 'permission-changed';
  return typeof one === 'string' &&
    deviceSyncFailureSchema.safeParse(one).success
    ? one
    : 'request-failed';
}

/**
 * The arrays of one batchResults file (design 5.5). The optional third array holds the items that
 * wait for their polls (design 5.5, ruling Q8; card 6b scope item 1). A command issue step writes
 * it, and so does the read-back of a user write. A step without it keeps the two-array file of
 * slice 4.
 */
export interface JobStepArrays {
  success: JobItem[];
  failure: JobItem[];
  issued?: JobItem[];
  /**
   * Step metadata that a later step or the follow-up hook of the type reads from the step file.
   * The frame keeps it across the cache merge and writes it with the two arrays. It never enters
   * results.json.
   */
  meta?: Readonly<Record<string, unknown>>;
}

/**
 * The send gate of one batch call (card t_d9c51c96). It runs at the last point before a Google
 * request leaves the worker. The frame holds the batch claim lock for the whole call: it reads
 * the cancel request, runs the optional journal preparation under that lock, records the
 * operation start under the same lock, and commits before the dispatch. A cancel request that
 * commits after that commit follows the operation start and keeps its real outcome (scope item
 * 3); a cancel request recorded before the read stops the request.
 */
export type JobSendGate = (prepare?: () => Promise<void>) => Promise<boolean>;

/**
 * The send gate refused a request because a cancel request is recorded. No part of the request
 * left the worker, so the step settles only its unsent items cancelled.
 */
export class JobSendCancelled extends Error {
  constructor() {
    super('job-send-cancelled');
    this.name = 'JobSendCancelled';
  }
}

/**
 * A gate or journal fault before a request left the worker. The step rethrows it so the frame
 * releases the batch and Kestra repeats the step; the items keep no settled outcome.
 */
export class JobSendGateFault extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super('job-send-gate-fault');
    this.name = 'JobSendGateFault';
    this.original = original;
  }
}

/**
 * Read the cancel state at the last point before a request leaves the worker (card t_d9c51c96).
 * `prepare` runs before the operation-start record and under the same transaction or lock, so a
 * cancel request recorded before that boundary stops the request and no request leaves. A
 * recorded cancel answers true. A context without a gate keeps the claim answer as its only
 * cancel read, so a handler called directly in a test sends as before.
 */
export async function sendCancelled(
  context: JobStepContext,
  prepare?: () => Promise<void>,
): Promise<boolean> {
  if (context.cancelRequested === true) return true;
  if (context.sendGate === undefined) {
    if (prepare !== undefined) await prepare();
    return false;
  }
  return await context.sendGate(prepare);
}

/**
 * The durable journal of one external round (review round 1, R1). The frame writes each entry
 * once, before a request leaves or as its answer arrives, so a retry of a non-idempotent step can
 * settle what already left instead of sending it again.
 */
export interface JobStepJournal {
  /** The sends and the answers recorded for this round, in write order. */
  read(): Promise<JobStepJournalSnapshot>;
  /** Record the request IDs that are about to leave the worker. */
  sent(ids: readonly string[]): Promise<void>;
  /** Record one answered item with the value of its answer. */
  answered(deviceId: string, value: JobItemValue): Promise<void>;
}

/** The recorded sends and answers of one round. An ID in `sent` without an answer is uncertain. */
export interface JobStepJournalSnapshot {
  /** Every ID recorded as sent for this round, by any attempt of the batch. */
  readonly sent: ReadonlySet<string>;
  /**
   * The IDs recorded as sent by the attempt that reads the snapshot. An idempotent write sends
   * an item that only an earlier attempt recorded, so a takeover after a worker loss writes it
   * again (t_8fe52097). A non-idempotent command keeps `sent` across attempts.
   */
  readonly sentByAttempt: ReadonlySet<string>;
  /** The answers recorded for this round, from any attempt of the batch. */
  readonly answers: ReadonlyMap<string, JobItemValue>;
}

/**
 * A Google or credential fault of one listing page (eng-lead ruling 4). The frame writes one
 * failure entry keyed by the customer ID and ends the step failed. Every other fault is an
 * infrastructure fault, and the frame answers 503 so Kestra repeats the step.
 */
export class JobListFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'JobListFailure';
    this.code = code;
  }
}

/** What one handler call receives. Each log line of the step carries the correlation ID. */
export interface JobStepContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly correlationId: string;
  /** The `cc.jobs.display_id` value of the job, for a file name. */
  readonly displayId: string;
  readonly step: JobStepName;
  readonly batch: number;
  readonly attempt: number;
  /** The batch count of the step, from the execution step row (design 4.3). */
  readonly batchCount: number;
  /**
   * The cancellation answer of this batch claim. A cache handler that must stop unapplied work
   * after a cancel request reads it (review round 1, R3). The frame keeps the released behavior
   * for every other type.
   */
  readonly cancelRequested?: boolean;
  /**
   * The permission stop of this round (OU access S2-B3). The frame sets it with
   * `cancelRequested` for outside items of a round that holds a journal record. A handler
   * settles an unsent item as `{error:'skipped',reason:stop}` in place of `cancelled` and sends
   * no request.
   */
  readonly stop?: string;
  /**
   * The send gate of this batch call. It reads the cancel request at the last point before a
   * Google request leaves the worker, under the batch claim lock that also records the operation
   * start (card t_d9c51c96). True answers that a cancel is recorded, so the request sends
   * nothing. A gate read that fails throws, and the step sends nothing.
   */
  readonly sendGate?: JobSendGate;
  /** The jobConfig `options` of the type. A batch file never copies them (design 5.4). */
  readonly options: Readonly<Record<string, unknown>>;
  /**
   * The job file store. A step without batches reads the files of an earlier step through it:
   * `aggregateDataset` reads the listing pages, and `updateEntityCacheAggregate` reads the listing
   * summary and the battery pages (eng-lead ruling 4).
   */
  readonly store?: JobFileStore;
  /** The batch size of the job row. `updateEntityCacheAggregate` slices its writes by it. */
  readonly batchSize?: number;
  /**
   * The write-ahead journal of this round, for a step whose send is not idempotent (review round
   * 1, R1). A step without a journal sends through the frame's after-the-fact round file only.
   */
  readonly journal?: JobStepJournal;
  /**
   * The batchResults file of this batch of an earlier step of the type, or null when that step
   * wrote none (card 9b scope item 2, F3). The import validation reads the read failures of
   * `fetchFromApi` here, so a row whose Google read failed needs no second read.
   */
  readonly result: (step: JobStepName) => Promise<JobStepArrays | null>;
  readonly signal: AbortSignal;
  log(message: string): void;
}

/** What the `finished` hook of one execution receives, after `finalize` writes results.json. */
export interface JobFinishedContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly correlationId: string;
  /** The terminal status of the execution (design 4.2). */
  readonly status: string;
  /** The batch count of the data step. */
  readonly batchCount: number;
  /** The batches that wrote a results file. */
  readonly completedBatches: number;
  /** The batches whose results hold at least one failure entry. */
  readonly failedBatches: number;
  /** The job creation time of the job row, as an ISO 8601 UTC text. */
  readonly createdAt: string;
  /** The `finishedAt` of results.json. */
  readonly finishedAt: string;
  readonly success: readonly JobItem[];
  readonly failure: readonly JobItem[];
  log(message: string): void;
}

/** One follow-up job that `finalize` creates after a completed execution (slice 7c1 Ruling 7). */
export interface JobFollowUp {
  /** The registered `cc.jobs.type` of the follow-up. */
  readonly type: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly data?: Readonly<Record<string, unknown>>;
}

/** What the optional `followUps` hook of a type receives, after results.json is written. */
export interface JobFollowUpsContext extends JobFinishedContext {
  /** The job file store, for the applied step file of the execution. */
  readonly store: JobFileStore;
}

/** One step that sends its items to Google in rounds (design 6.2 step 2). */
export interface JobExternalStep {
  /**
   * The step whose batchResults file holds the items that this step sends, in place of the batch
   * file of the data step (card 9b scope item 2, F2). The import validation reads only the
   * devices that `selectStale` marked stale.
   */
  readonly input?: JobStepName;
  /**
   * The filter over the success items of `input`, when it reads them (F2). The value is the
   * entity entry of the item. Without a filter every success item is sent.
   */
  readonly pick?: (value: JobItemValue) => boolean;
  /** The round groups; they depend only on the batch file and the options (design 6.5, Q8). */
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[];
  /**
   * Send one round. An item-level outcome answers a `failure` entry with its code; a throw is an
   * infrastructure fault only: the frame answers 503 and Kestra retries (Kestra spike).
   */
  sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays>;
}

/** One step that writes its input to the EntityCache (design 6.2 step 2b). */
export interface JobCacheStep {
  /** The step whose batchResults file holds the items to apply. */
  readonly input: JobStepName;
  /**
   * The result file of one batch, when the input is not `batchResults[batch]` of `input`. A full
   * sync reads one Google page per batch, so its input is a round file of the listing step.
   */
  inputPath?(context: JobStepContext): Promise<string>;
  apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays>;
  /**
   * The applied outcomes of this step when its final file never landed (review round 3, R11). A
   * step that keeps per-slice evidence composes its confirmed removals and changed fields from
   * those files. An undefined answer keeps the missing-file refusal of the frame.
   */
  recoverApplied?(
    context: JobAppliedRecoveryContext,
  ): Promise<JobStepArrays | undefined>;
}

/** What the recovery of one applied step reads: its files and its batch size. */
export interface JobAppliedRecoveryContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly step: JobStepName;
  readonly batchSize: number;
  readonly store: JobFileStore;
}

/** One Google page of a full listing (design 6.2 step 1, design 5.5, ruling Q8). */
export interface JobListPage {
  /** The page entries, one object keyed by the entity ID (design 5.5). */
  readonly success: JobItem[];
  readonly failure?: JobItem[];
  /** The token of the next page of this listing part, or null at its end. */
  readonly next: string | null;
  /** The state that the next read needs, for example the listing phase. */
  readonly cursor?: Readonly<Record<string, unknown>>;
  /** True when this page ends one listing part and the next part starts at a null token. */
  readonly continues?: boolean;
}

/** One page read of a list step. */
export interface JobListReadContext extends JobStepContext {
  /** The next-page token of the last written round file. */
  readonly token: string | null;
  /** The cursor of the last written round file. */
  readonly cursor: Readonly<Record<string, unknown>> | undefined;
  /** The round number of this page, from 1. */
  readonly round: number;
}

/** The summary of a finished listing: the final file of the step (ruling 4). */
export interface JobListSummaryContext extends JobStepContext {
  readonly pages: readonly JobListItemPage[];
}

/** One written round file of a list step. */
export interface JobListItemPage {
  readonly round: number;
  readonly success: readonly JobItem[];
  readonly failure: readonly JobItem[];
  readonly next: string | null;
  readonly cursor: Readonly<Record<string, unknown>> | undefined;
  readonly continues: boolean;
}

/** One step that reads a Google collection page by page (`listFromApi`, design 7.2). */
export interface JobListStep {
  /** Read one Google page. A page token is the resume point of a repeated call (guard G5). */
  read(context: JobListReadContext): Promise<JobListPage>;
  /** The final file of the listing, with the entries that the execution summary reads. */
  summary(context: JobListSummaryContext): Promise<JobStepArrays>;
}

/** One step without batches (`updateEntityCacheAggregate`, `aggregateDataset`). */
export interface JobSingleStep {
  run(context: JobStepContext): Promise<JobStepArrays>;
}

/** The plan of `split` for a type whose batches do not follow its jobConfig data. */
export interface JobPlanContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly correlationId: string;
  readonly batchSize: number;
  readonly options: Readonly<Record<string, unknown>>;
  readonly data: Readonly<Record<string, unknown>>;
  /** The job file store, so a plan reads the listing file that holds the page counts. */
  readonly store: JobFileStore;
  readonly signal: AbortSignal;
  log(message: string): void;
}

/** The batch plan of one execution. */
export interface JobBatchPlan {
  /** The item count of each batch, in batch order. */
  readonly counts: readonly number[];
  /** The items of each batch when `split` writes the batch files. Null writes none. */
  readonly groups?: readonly (readonly JobItem[])[] | null;
}

/**
 * The entity items of one result batch that wrote no file, for a type whose items come from its own
 * files (review round 1, R8). The frame records one failure entry per item of the batch.
 */
export interface JobFailedBatchContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly batch: number;
  readonly store: JobFileStore;
}

/**
 * One step that reads its input back and settles the items without a definite outcome (design 6.2
 * step 2a, slice 6a scope item 1). The answer holds every entity ID of the input exactly once.
 */
export interface JobVerifyStep {
  /** The step whose batchResults file holds the items to verify. */
  readonly input: JobStepName;
  /**
   * Settle the items without a definite outcome. `data` holds the batch items of the job, so the
   * answer compares each read-back with its requested value (design 5.5 keeps a failure entry to
   * the reason codes, so the requested value comes from the job, not from the input file).
   */
  verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays>;
}

/**
 * One step that runs once for the whole execution, after every batch (design 6.2 steps 3 and 3a,
 * slice 9a scope item 1). It receives the step context and the job files, and it answers the two
 * arrays of design 5.5. The step runs as batch 0 with one item, so the attempt fence of design 4.3
 * covers it. This is the single-step form of the `before` and `after` lists; `JobSingleStep` is the
 * form of the `head` and `tail` lists, which runs without a batch number.
 */
export interface JobBatchSingleStep {
  run(context: JobStepContext, files: JobStepFiles): Promise<JobStepArrays>;
}

/**
 * One step that polls its input to its end in a Kestra loop (design 6.2 step 2, ruling Q10; card 6b
 * scope item 1). The frame calls it once per loop round for each open batch of the execution.
 */
export interface JobPollStep {
  /** The step whose batchResults file holds the items to poll. */
  readonly input: JobStepName;
  /**
   * Poll one batch. The answer holds every entity ID of the input exactly once, as the verify step
   * answers, and it keeps the items that still wait in the `issued` array. A due item reads Google;
   * an item past its deadline settles without a read (guard G4). A recorded round without a waiting
   * item ended its batch, so the frame never polls that state again.
   */
  poll(state: JobStepArrays, context: JobPollContext): Promise<JobStepArrays>;
}

/** What one poll call of one batch receives. `round` rises with each loop round of the flow. */
export interface JobPollContext extends JobStepContext {
  /** The zero-based round of the flow, so a handler can name its own schedule. */
  readonly round: number;
  /**
   * The batch items of the job, read on demand. A result entry holds no requested value, so a
   * read-back compares with these (Users S4-W5).
   */
  items(): Promise<readonly JobItem[]>;
}

/** One batchResults file of one step, or null when that step wrote none. */
export type JobStepFileReader = (
  step: JobStepName,
  batch: number,
) => Promise<JobStepArrays | null>;

/** The job files of one execution that a single step reads (design 5.1). */
export interface JobStepFiles {
  /** The write-once store of the job root. A single step writes its own files through it. */
  readonly store: JobFileStore;
  /** The batchResults file of this batch of this step. */
  readonly own: () => Promise<JobStepArrays | null>;
  /** One batchResults file of one step, or null when that step wrote none. */
  readonly result: (
    step: JobStepName,
    batch: number,
  ) => Promise<JobStepArrays | null>;
  /** The batch count of one step, from its execution step row. */
  readonly batches: (step: JobStepName) => number;
}

/** What one `outputs` function of a type receives, after every batch. */
export interface JobOutputsContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly displayId: string;
  /** The jobConfig `options` of the type. */
  readonly options: Readonly<Record<string, unknown>>;
  /** The batchResults of the result step and of each `after` step, by step name. */
  readonly stepResults: ReadonlyMap<JobStepName, JobStepArrays>;
  /**
   * The batchResults arrays of the result step, one per batch in batch order. A `stepIndex` hook
   * reads the per-batch facts that the merged arrays no longer show (slice 9b, G19).
   */
  readonly resultBatches?: readonly JobStepArrays[];
}

export type JobStepHandler =
  | JobExternalStep
  | JobCacheStep
  | JobVerifyStep
  | JobPollStep
  | JobListStep
  | JobSingleStep
  | JobBatchSingleStep;

/** What the entity identity derivation of an indexed type reads (audit design 2.2). */
export interface JobEntityIndexContext {
  /** The one key of the canonical results.json entry. */
  readonly itemKey: string;
  /**
   * The entry's outcome: `succeeded` for a success entry. A failure entry holds the outcome that
   * its code names, or `failed`.
   */
  readonly outcome: AuditEntityOutcome;
  /** The jobConfig options of the type. */
  readonly options: Readonly<Record<string, unknown>>;
}

/**
 * The entity-to-job index rule of a write type (audit design 2.2 and 2.3). A type sets the
 * `entityIndex` field to write index rows before its final summary. The default entity identity
 * is the entry key; `userSchemaChange` derives another identity for its create entries.
 */
export interface JobEntityIndex {
  /**
   * The entity identity of one canonical results.json entry. The default is `itemKey`. A type
   * returns null only for an unresolved category create.
   */
  entityId?(entry: JobItem, context: JobEntityIndexContext): string | null;
}

/**
 * The scope answer of one job item (OU access S2-B3, design section 3.6). `entity` names the
 * scoped entity kind, or null for an item without one (a category change). `actions` holds the
 * permission strings that the item exercises, and `destination` holds a move destination path.
 */
export interface JobItemScope {
  readonly entity: 'device' | 'user' | null;
  readonly actions: readonly string[];
  readonly destination?: string;
}

/** The per-item scope rule of a job type. A type whose items check no scope answers null. */
export type JobItemActions = (
  item: JobItem,
  options: Readonly<Record<string, unknown>>,
) => JobItemScope;

/**
 * One job type of the frame. `steps` holds the batched steps, not `begin`, `split`, or `finalize`.
 * `before` and `after` hold the single steps of the type (slice 9a scope item 1 and ruling 2).
 */
export interface JobTypeDefinition {
  /** A `cc.jobs.type` value. */
  readonly type: string;
  /**
   * The entity-to-job index rule of a write type (audit design 2.2). A type without this field
   * writes no index row. The frame reads this field, never the job type table.
   */
  readonly entityIndex?: JobEntityIndex;
  /**
   * The per-item scope check of the round loop (OU access S2-B3, design section 3.6). Null for
   * a type whose items check no scope; otherwise the entity, the actions, and the destination of
   * one item. Required, so a new type states its answer explicitly.
   */
  readonly itemActions: JobItemActions | null;
  /**
   * The array key of the jobConfig `data` object. A type that reads its items from its own files
   * (`listFromApi`) holds none: its jobConfig data stays empty (eng-lead ruling 4).
   */
  readonly dataKey?: string;
  /**
   * The most calls of this type that one frame runs at once (card S5-B5): its batch calls and its
   * single steps of the batch route. The bound covers the whole call: the handler and the frame
   * writes of its result files. A call waits before its claim. The default is no bound.
   */
  readonly batchConcurrency?: number;
  /** The batched steps in workflow order. The first entry is the data step. */
  readonly steps: readonly JobStepName[];
  /** The steps before `split`, in workflow order. A batch-mode type answers none. */
  readonly head?: readonly JobStepName[];
  /** The steps after the last batch, in workflow order. A batch-mode type answers none. */
  readonly tail?: readonly JobStepName[];
  /**
   * The single steps that run before `split`, in workflow order. Each runs as batch 0 of its step
   * with one item, and the job flow calls it before the batch `ForEach` (ruling 3).
   */
  readonly before?: readonly JobStepName[];
  /**
   * Every possible single step that runs after the last batch, in workflow order. `begin` creates
   * a step row for each, so a step that these options leave out ends `skipped` at `finalize`.
   */
  readonly after?: readonly JobStepName[];
  /**
   * The `after` steps that run for these jobConfig `options`. The default is every `after` step.
   * `{jobConfig}` is not a function, so the letter of ruling 2 holds: a list, or this subset.
   */
  readonly afterFor?: (
    options: Readonly<Record<string, unknown>>,
  ) => readonly JobStepName[];
  /**
   * The poll step of the type, when it holds one (design 6.2, ruling Q10). It runs in the job flow
   * after every batch, so it is no member of the `steps` answer of `split` (card 6b ruling 2). A
   * cache step behind it runs in the poll call that ends its batch (Users S4-W5).
   */
  readonly pollStep?: JobStepName;
  /** The step whose batchResults files `finalize` concatenates into results.json. */
  readonly resultStep: JobStepName;
  /**
   * The tail step whose success entries join results.json as applied outcomes (review round 1,
   * R7). An earlier tail step is an input of this one, so its entries never become final results.
   * A type without the field joins every tail success entry in workflow order.
   */
  readonly appliedStep?: JobStepName;
  /**
   * The step whose batchResults files hold the recorded item outcomes that stand in for the
   * result step when the result step wrote no file for a batch (review round 3, R7). A write type
   * sets it to its data step, so a confirmed Google success stays a success and an unresolved
   * `unknown` stays `unknown` when verification stopped before its file. A type whose successes
   * mean cache application (the sync family) sets none, so an unapplied item stays a failure.
   */
  readonly recordedOutcomeStep?: JobStepName;
  /**
   * True for a user write family (Users S4-W3). On the errors branch, `finalize` then merges the
   * records that each batch of `recordedOutcomeStep` left. A request that left without a proven
   * answer reads Unknown, and one Unknown user ends the job `needs-review`. Its poll step reads
   * users and no device, so the job never awaits devices, and one poll call has a time limit
   * (Users S4-W5).
   */
  readonly userWrite?: true;
  /**
   * The items of the type, in place of `jobConfig` `data[dataKey]` (card 9b scope item 2, F1).
   * The import validation takes its rows from `readSource`, so its jobConfig data holds no row.
   * Each item must be one keyed object, as the jobConfig `data` item is.
   */
  splitItems?(
    files: JobStepFiles,
    options: Readonly<Record<string, unknown>>,
  ): Promise<readonly JobItem[]> | readonly JobItem[];
  readonly handlers: Readonly<Partial<Record<JobStepName, JobStepHandler>>>;
  /** The batch plan of `split`. The default slices the jobConfig data by the batch size. */
  plan?(context: JobPlanContext): Promise<JobBatchPlan>;
  /**
   * The items of one result batch with no file, for a type whose items live in its own files rather
   * than a batch file or the jobConfig data (review round 1, R8).
   */
  failedBatchItems?(
    context: JobFailedBatchContext,
  ): Promise<readonly JobItem[]>;
  /**
   * The execution failure code from the failure entries (eng-lead ruling 6, slice 8a A1). A type
   * that sets it owns the failure code of its terminal statuses. A type without it keeps the
   * `failureCode` hook of the merged types, or `finishedFailure` when it sets neither.
   */
  executionFailure?(status: string, failure: readonly JobItem[]): string | null;
  /**
   * The execution failure code from the failure entries (eng-lead ruling 6). A type without the
   * hook keeps the one-code rule of `finishedFailure`.
   */
  failureCode?(status: string, failure: readonly JobItem[]): string | null;
  /**
   * The optional `outputs` object of results.json (design 5.6, slice 9a scope item 1). `finalize`
   * writes the answer as `outputs`, and an empty answer writes none.
   */
  outputs?(context: JobOutputsContext): Record<string, unknown>;
  /**
   * The optional per-step index that `finalize` writes once at `{resultStep}/index.json` before
   * results.json (slice 9b, G19). A type whose report pages read result batches writes the per
   * batch counts here, so a page reads the index and its own batches only.
   */
  stepIndex?(context: JobOutputsContext): Record<string, unknown>;
  /**
   * The status of the type, in place of the frame's `statusFor` (card 9b scope item 2, F6). It
   * answers `completed` or `completed-with-errors`; a cancel keeps `cancelled` and an unknown item
   * keeps `needs-review`, so the frame tests those two before the hook.
   */
  status?(
    arrays: JobStepArrays,
    outputs: Record<string, unknown>,
  ): 'completed' | 'completed-with-errors';
  /**
   * The optional follow-up jobs of a type (slice 7c1 Ruling 7). `finalize` calls this hook after
   * results.json, derives each job ID from the execution ID and the type, and creates each job as
   * the requester of the finished job.
   */
  followUps?(
    context: JobFollowUpsContext,
  ): Promise<readonly JobFollowUp[]> | readonly JobFollowUp[];
  /**
   * What `finalize` keeps of one success item of a result file. The answer holds the same ID.
   * `finalize` holds the items of all batches in memory, so a type whose items hold large values
   * sets this hook. `outputs`, `stepIndex`, `status`, and `resultItem` then receive the kept items.
   */
  keepItem?(item: JobItem): JobItem;
  /**
   * What `finalize` keeps of one failure item of a result file. The answer holds the same ID and
   * the same `error`. `finalize` holds the failure items of all batches in memory, so a type whose
   * failure items hold large values sets this hook. Every other failure item stays whole.
   */
  keepFailure?(item: JobItem): JobItem;
  /** Map one result item before `finalize` writes it (slice 9a scope item 1). */
  resultItem?(item: JobItem): JobItem;
  /**
   * The finish event of one execution. The frame calls it once, after the `finalize` call that
   * writes results.json. A hook failure changes no answer (eng-lead ruling 6).
   */
  finished?(context: JobFinishedContext): Promise<void>;
}

/** The single steps of a type that run before `split`, in workflow order. */
export function beforeSteps(
  definition: JobTypeDefinition,
): readonly JobStepName[] {
  return definition.before ?? [];
}

/** The single steps of a type that run for these options, in workflow order. */
export function afterSteps(
  definition: JobTypeDefinition,
  options: Readonly<Record<string, unknown>>,
): readonly JobStepName[] {
  return definition.afterFor?.(options) ?? definition.after ?? [];
}

/** The production registry of job types. It holds no test type (slice 4 ruling 2). */
const registeredTypes = new Map<string, JobTypeDefinition>();

/**
 * The production registry of job types. It stays empty until a family module registers a type.
 * A family module registers the types of its own family through `defineJobTypes`, so two family
 * cards touch different files (eng-lead ruling 2026-12-12 04:40).
 */
export const JOB_TYPES: ReadonlyMap<string, JobTypeDefinition> =
  registeredTypes;

/** The extension point of one family module. */
export function defineJobTypes(
  ...definitions: readonly JobTypeDefinition[]
): void {
  for (const definition of definitions)
    registeredTypes.set(definition.type, definition);
}
