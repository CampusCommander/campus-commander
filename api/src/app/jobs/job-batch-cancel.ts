import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type {
  JobSummary,
  SessionResponse,
} from '@campus/application-contracts';
import { jobSummary, translateCancel, type JobsDatabase } from './jobs';

/**
 * The batch cancel service of the fan-out addendum section 11 (card B6b). `cc.request_job_batch_cancel`
 * decides every refusal, as `cc.request_job_cancel` does, so the service reads nothing before it
 * answers. A stored request answers the current summary, also after the job ends.
 *
 * The batch transaction serves a pipeline job only. Card B9 routes every other job to the job
 * cancel of `Jobs.cancel`, and it adds the route that calls this service.
 */

/** The header read of `Jobs`, so the service holds the summary rule of one place. */
export interface JobBatchCancelJobs {
  header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined>;
}

export interface JobBatchCancelOptions {
  database: JobsDatabase;
  jobs: JobBatchCancelJobs;
}

export class JobBatchCancel {
  private readonly database: JobsDatabase;
  private readonly jobs: JobBatchCancelJobs;

  constructor(options: JobBatchCancelOptions) {
    this.database = options.database;
    this.jobs = options.jobs;
  }

  /**
   * Request the cancel of one pipeline job. Each refusal of the SQL function maps through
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
          'SELECT cc.request_job_batch_cancel($1,$2,$3,$4,$5) AS result',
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
