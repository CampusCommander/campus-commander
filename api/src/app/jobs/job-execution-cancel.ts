import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type {
  JobSummary,
  SessionResponse,
} from '@campus/application-contracts';
import { jobSummary, translateCancel, type JobsDatabase } from './jobs';

/**
 * The cancel service of a new-model job (design 6.5 and section 10, slice 5 scope item 7). The
 * `cc.request_job_execution_cancel` function decides every refusal, as `cc.request_job_cancel`
 * does, so the service reads nothing before it answers. The function writes the execution cancel
 * columns only: it calls no Kestra API, Kestra runs the remaining steps, and `finalize` writes
 * results.json (eng-lead ruling 9).
 *
 * A stored request answers the current summary, also after the job ends.
 */

/** The header read of `Jobs`, so the service holds the summary rule of one place. */
export interface JobExecutionCancelJobs {
  header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined>;
}

export interface JobExecutionCancelOptions {
  database: JobsDatabase;
  jobs: JobExecutionCancelJobs;
}

export class JobExecutionCancel {
  private readonly database: JobsDatabase;
  private readonly jobs: JobExecutionCancelJobs;

  constructor(options: JobExecutionCancelOptions) {
    this.database = options.database;
    this.jobs = options.jobs;
  }

  /**
   * Request the cancel of one new-model job. Each refusal of the SQL function maps through
   * `translateCancel`, and the stored request answers the summary of the header.
   */
  async cancel(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<JobSummary> {
    let rows: Record<string, unknown>[];
    try {
      rows = (
        await this.database.connection.query(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            session.identity.id,
            session.identity.permissionVersion,
            customerId,
            displayId,
            correlationId,
          ],
        )
      ).rows;
    } catch (error) {
      translateCancel(error);
    }
    const result = rows[0]?.['result'];
    const outcome =
      result && typeof result === 'object' && 'outcome' in result
        ? result.outcome
        : null;
    if (outcome !== 'requested' && outcome !== 'repeated')
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const job = await this.jobs.header(session, customerId, displayId);
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    return jobSummary(job);
  }
}
