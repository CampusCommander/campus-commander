import type { JobStepName } from '@campus/job-files';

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

/** The two arrays of one batchResults file (design 5.5). */
export interface JobStepArrays {
  success: JobItem[];
  failure: JobItem[];
}

/** What one handler call receives. Each log line of the step carries the correlation ID. */
export interface JobStepContext {
  readonly jobId: string;
  readonly executionId: string;
  readonly customerId: string;
  readonly correlationId: string;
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
  /** The jobConfig `options` of the type. A batch file never copies them (design 5.4). */
  readonly options: Readonly<Record<string, unknown>>;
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

/** One step that sends its items to Google in rounds (design 6.2 step 2). */
export interface JobExternalStep {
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
  apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays>;
}

export type JobStepHandler = JobExternalStep | JobCacheStep;

/** One job type of the frame. `steps` holds the batched steps, not `begin`, `split`, or `finalize`. */
export interface JobTypeDefinition {
  /** A `cc.jobs.type` value. */
  readonly type: string;
  /** The array key of the jobConfig `data` object. */
  readonly dataKey: string;
  /** The batched steps in workflow order. The first entry is the data step. */
  readonly steps: readonly JobStepName[];
  /** The step whose batchResults files `finalize` concatenates into results.json. */
  readonly resultStep: JobStepName;
  readonly handlers: Readonly<Partial<Record<JobStepName, JobStepHandler>>>;
  /**
   * The finish event of one execution. The frame calls it once, after the `finalize` call that
   * writes results.json. A hook failure changes no answer (eng-lead ruling 6).
   */
  finished?(context: JobFinishedContext): Promise<void>;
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
