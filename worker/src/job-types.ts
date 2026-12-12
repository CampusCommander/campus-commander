import type { JobStepName } from '@campus/job-files';

/**
 * The job type contract of the step endpoint frame (design sections 5 to 7, slice 4 item 5).
 * A type names its job data key, its batched steps in workflow order, and the step whose
 * batchResults files `finalize` concatenates. The production registry `JOB_TYPES` is empty:
 * the production schema and the production worker carry no test type (slice 4 ruling 2).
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
  /** The jobConfig `options` of the type. A batch file never copies them (design 5.4). */
  readonly options: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  log(message: string): void;
}

/** One step that sends its items to Google in rounds (design 6.2 step 2). */
export interface JobExternalStep {
  /**
   * The item groups of the Google rounds. The groups depend only on the batch file and the
   * jobConfig options, so a retry gets the same groups (design 6.5, ruling Q8).
   */
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[];
  /**
   * Send one round. Every item-level outcome, including a Google refusal, a not-found item, and
   * a quota answer after the handler's own retries, answers a `failure` entry with its code
   * (Kestra spike 2026-12-11). A throw is an infrastructure fault only: the frame answers 503 and
   * Kestra retries the call.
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
}

/** The production registry of job types. It stays empty until a later slice moves a real type. */
export const JOB_TYPES: ReadonlyMap<string, JobTypeDefinition> = new Map();
