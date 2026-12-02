import { jobDetailSchema } from '@campus/application-contracts';
import type {
  JobActivity,
  JobDetail,
  JobOperation,
  JobOperationsPage,
  JobSummary,
  SessionResponse,
} from '@campus/application-contracts';
import type { Jobs, ReconcileAuthorizer } from './jobs';
import type { JobBatchCancel } from './job-batch-cancel';
import type { JobBatchReconcile } from './job-batch-reconcile';

/**
 * The route switch of the device write jobs (fan-out addendum section 10.3, card B9b). Each route
 * reads the job header through `Jobs.header`, which applies `cc.job_visible` after `Jobs.customer`,
 * and chooses the pipeline read only for a job with a `batch_count`. A missing header and a header
 * without a `batch_count` keep today's read, and a refused person receives today's refusal.
 *
 * The loader runs only for a pipeline job. A job without a `batch_count` never reaches it.
 */

/** The header read of `Jobs`, so one statement decides every route. */
export interface JobRouteSwitchJobs {
  header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined>;
  detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query?: unknown,
  ): Promise<JobDetail>;
  operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention: boolean,
    cursor: string | undefined,
    limit: number | undefined,
    numbers?: number[],
  ): Promise<JobOperationsPage>;
  cancel(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<JobSummary>;
  reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    orchestration: Parameters<Jobs['reconcile']>[5],
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation>;
}

/** The B6a reads that a pipeline job takes. */
export interface JobRouteSwitchReads {
  detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query?: unknown,
  ): Promise<JobDetail>;
  operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention?: boolean,
    cursor?: string,
    limit?: number,
    numbers?: readonly number[],
  ): Promise<JobOperationsPage>;
  activity(session: SessionResponse, customerId: string): Promise<JobActivity>;
  /** The counts of one pipeline import, or null for another import (card B9b item 3). */
  importCounts(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<JobDetail['executionCounts']>;
}

export interface JobRouteSwitchOptions {
  jobs: JobRouteSwitchJobs;
  reads: JobRouteSwitchReads;
  batchCancel: Pick<JobBatchCancel, 'cancel'>;
  batchReconcile: Pick<JobBatchReconcile, 'reconcile'>;
}

/** True when the header names a job of the batch pipeline. */
function pipelineJob(job: Record<string, unknown> | undefined): boolean {
  return (
    job !== undefined &&
    job['batch_count'] !== null &&
    job['batch_count'] !== undefined
  );
}

export class JobRouteSwitch {
  private readonly jobs: JobRouteSwitchJobs;
  private readonly reads: JobRouteSwitchReads;
  private readonly batchCancel: Pick<JobBatchCancel, 'cancel'>;
  private readonly batchReconcile: Pick<JobBatchReconcile, 'reconcile'>;

  constructor(options: JobRouteSwitchOptions) {
    this.jobs = options.jobs;
    this.reads = options.reads;
    this.batchCancel = options.batchCancel;
    this.batchReconcile = options.batchReconcile;
  }

  /** The detail of one job: the table for a pipeline job, today's read for another. */
  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.jobs.header(session, customerId, displayId);
    if (pipelineJob(job))
      return this.reads.detail(session, customerId, displayId, query);
    const answer = await this.jobs.detail(
      session,
      customerId,
      displayId,
      query,
    );
    // Only an executed import holds counts. A pipeline import takes them from the detail table
    // after each linked job loads; another import keeps today's counts (item 3).
    if (answer.executionCounts === null) return answer;
    const counts = await this.reads.importCounts(
      session,
      customerId,
      displayId,
    );
    return counts === null
      ? answer
      : jobDetailSchema.parse({ ...answer, executionCounts: counts });
  }

  /** One page of the operations of one job. */
  async operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention: boolean,
    cursor: string | undefined,
    limit: number | undefined,
    numbers: number[] | undefined,
  ): Promise<JobOperationsPage> {
    const job = await this.jobs.header(session, customerId, displayId);
    if (pipelineJob(job))
      return this.reads.operations(
        session,
        customerId,
        displayId,
        attention,
        cursor,
        limit,
        numbers,
      );
    return this.jobs.operations(
      session,
      customerId,
      displayId,
      attention,
      cursor,
      limit,
      numbers,
    );
  }

  /** Request the cancel of one job. The SQL function of the job kind decides every refusal. */
  async cancel(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<JobSummary> {
    const job = await this.jobs.header(session, customerId, displayId);
    if (pipelineJob(job))
      return this.batchCancel.cancel(
        session,
        customerId,
        displayId,
        correlationId,
      );
    return this.jobs.cancel(session, customerId, displayId, correlationId);
  }

  /**
   * Start the read-back of one operation. The job read permission runs before the routing read,
   * as `Jobs.reconcile` does (jobs.ts:1374-1376). A pipeline job then takes the batch reconcile,
   * which checks the read again; every other job keeps today's reconcile.
   */
  async reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    orchestration: Parameters<Jobs['reconcile']>[5],
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation> {
    await authorize('read');
    const job = await this.jobs.header(session, customerId, displayId);
    if (pipelineJob(job))
      return this.batchReconcile.reconcile(
        session,
        customerId,
        displayId,
        operationNumber,
        correlationId,
        authorize,
      );
    return this.jobs.reconcile(
      session,
      customerId,
      displayId,
      operationNumber,
      correlationId,
      orchestration,
      authorize,
    );
  }

  /** The activity panel: one list of the old jobs and the pipeline jobs together. */
  async activity(
    session: SessionResponse,
    customerId: string,
  ): Promise<JobActivity> {
    return this.reads.activity(session, customerId);
  }
}
