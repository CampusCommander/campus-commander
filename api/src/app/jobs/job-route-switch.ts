import { NotFoundException } from '@nestjs/common';
import { jobOperationsPageSchema } from '@campus/application-contracts';
import type {
  JobActivity,
  JobDetail,
  JobOperation,
  JobOperationsPage,
  JobSummary,
  SessionResponse,
} from '@campus/application-contracts';
import { decodeOperationCursor, type ReconcileAuthorizer } from './jobs';
import type { JobExecutionCancel } from './job-execution-cancel';
import {
  JOB_EXECUTION_ITEM_READS,
  type JobExecutionItemRead,
} from './job-execution-items';

/**
 * The route switch of the device write jobs (fan-out addendum section 10.3, card B9b). Each route
 * reads the job header through `Jobs.header`, which applies `cc.job_visible` after `Jobs.customer`,
 * and chooses the new-model read for a job with a type and an item map entry. A job without a type
 * reads and cancels through `Jobs`.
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
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation>;
}

/** The activity read that every route takes. */
export interface JobRouteSwitchReads {
  activity(session: SessionResponse, customerId: string): Promise<JobActivity>;
}

export interface JobRouteSwitchOptions {
  jobs: JobRouteSwitchJobs;
  reads: JobRouteSwitchReads;
  /** The cancel of a new-model job. A caller that routes no such job omits it. */
  executionCancel?: Pick<JobExecutionCancel, 'cancel'>;
  /** The reads of a new-model job whose type holds an item map entry (slice 10b). */
  executionReads?: JobRouteSwitchExecutionReads;
  /** The item read map. A type without an entry keeps the answers of `de5b6fcc`. */
  itemReads?: Readonly<Record<string, JobExecutionItemRead>>;
}

/** The new-model reads that a job with an item map entry takes (slice 10b). */
export interface JobRouteSwitchExecutionReads {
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
  reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation>;
}

/** True when the header names a job of the new execution model (design 4.1). */
function executionJob(job: Record<string, unknown> | undefined): boolean {
  return job !== undefined && job['type'] !== null && job['type'] !== undefined;
}

export class JobRouteSwitch {
  private readonly jobs: JobRouteSwitchJobs;
  private readonly reads: JobRouteSwitchReads;
  private readonly executionCancel: Pick<JobExecutionCancel, 'cancel'>;
  private readonly executions: JobRouteSwitchExecutionReads | undefined;
  private readonly itemReads: Readonly<Record<string, JobExecutionItemRead>>;

  constructor(options: JobRouteSwitchOptions) {
    this.jobs = options.jobs;
    this.reads = options.reads;
    this.executionCancel = options.executionCancel ?? {
      cancel: async () => {
        throw new Error('The job execution cancel route is not configured.');
      },
    };
    // A caller that routes no new-model item job omits the reads; the module wires them.
    this.executions = options.executionReads;
    this.itemReads = options.itemReads ?? JOB_EXECUTION_ITEM_READS;
  }

  /** True when the header names a new-model job whose type holds an item map entry. */
  private itemJob(job: Record<string, unknown> | undefined): boolean {
    if (this.executions === undefined || !executionJob(job)) return false;
    const type = String(job?.['type'] ?? '');
    return Object.hasOwn(this.itemReads, type);
  }

  /** The detail of one job: the new-model read for an item job, today's read for another. */
  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.jobs.header(session, customerId, displayId);
    if (this.executions !== undefined && this.itemJob(job))
      return this.executions.detail(session, customerId, displayId, query);
    return this.jobs.detail(session, customerId, displayId, query);
  }

  /**
   * One page of the operations of one job. A job without a type holds no operation rows, so it
   * runs the header read and the cursor check and answers the empty page (card B10a item 4).
   */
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
    if (this.executions !== undefined && this.itemJob(job))
      return this.executions.operations(
        session,
        customerId,
        displayId,
        attention,
        cursor,
        limit,
        numbers,
      );
    if (job === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    // The cursor must satisfy the route's domain. A cursor outside it answers job-not-found, as
    // the old operations read answers it.
    decodeOperationCursor(cursor);
    return jobOperationsPageSchema.parse({
      operations: [],
      nextCursor: null,
    });
  }

  /** Request the cancel of one job. The SQL function of the job kind decides every refusal. */
  async cancel(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<JobSummary> {
    const job = await this.jobs.header(session, customerId, displayId);
    if (executionJob(job))
      return this.executionCancel.cancel(
        session,
        customerId,
        displayId,
        correlationId,
      );
    return this.jobs.cancel(session, customerId, displayId, correlationId);
  }

  /**
   * Start the read-back of one operation. The job read permission runs before the routing read,
   * as `Jobs.reconcile` does. A new-model item job takes its item reconcile; every other job keeps
   * today's reconcile.
   */
  async reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation> {
    await authorize('read');
    const job = await this.jobs.header(session, customerId, displayId);
    if (this.executions !== undefined && this.itemJob(job))
      return this.executions.reconcile(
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
      authorize,
    );
  }

  /** The activity panel: one list of the old jobs and the new-model jobs together. */
  async activity(
    session: SessionResponse,
    customerId: string,
  ): Promise<JobActivity> {
    return this.reads.activity(session, customerId);
  }
}
