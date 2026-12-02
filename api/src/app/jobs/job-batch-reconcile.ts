import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  JobOperation,
  SessionResponse,
} from '@campus/application-contracts';
import {
  jobOperation,
  translate,
  type JobsDatabase,
  type ReconcileAuthorizer,
} from './jobs';
import type { JobDetailLoader } from './job-detail-loader';

/**
 * The reconcile of one operation of a pipeline job (fan-out addendum section 10.4, card B6c).
 * The service keeps the check order and the answers of `Jobs.reconcile`:
 *
 * 1. The job read permission, then the header read with `cc.job_visible`. A job without a
 *    `batch_count` answers 404 `job-not-found`.
 * 2. The detail loader, then the item row of the operation. A missing operation answers 404
 *    `operation-not-found`.
 * 3. A command operation answers 409 `reconcile-unsupported`. The permission of the operation
 *    kind follows.
 * 4. An outcome other than `unknown` answers 409 `operation-settled`.
 * 5. The batch of the operation is claimed with a new verify attempt and the result version that
 *    the loader read. `claimed` starts one flow, and `held` starts none. A failed start answers
 *    503 `reconcile-unavailable`. Both answers return the operation row at the lowest position.
 *
 * No route calls this service before card B9.
 */

/** The header read of `Jobs`, so the service holds the summary rule of one place. */
export interface JobBatchReconcileJobs {
  header(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown> | undefined>;
}

/** The one flow start of a reconcile. */
export interface JobBatchReconcileOrchestration {
  startDeviceUpdateReconcile(input: {
    customerId: string;
    jobId: string;
    operationNumber: number | 'all';
    batch?: number;
    verifyAttempt?: string;
    correlationId: string;
  }): Promise<string>;
}

export interface JobBatchReconcileOptions {
  database: JobsDatabase;
  jobs: JobBatchReconcileJobs;
  loader: Pick<JobDetailLoader, 'load'>;
  orchestration: JobBatchReconcileOrchestration;
}

/** The claim answer of `cc.claim_job_batch_verification` (migration 037). */
interface ClaimAnswer {
  outcome?: unknown;
  batch?: unknown;
  verifyAttempt?: unknown;
  resultVersion?: unknown;
}

export class JobBatchReconcile {
  private readonly database: JobsDatabase;
  private readonly jobs: JobBatchReconcileJobs;
  private readonly loader: Pick<JobDetailLoader, 'load'>;
  private readonly orchestration: JobBatchReconcileOrchestration;

  constructor(options: JobBatchReconcileOptions) {
    this.database = options.database;
    this.jobs = options.jobs;
    this.loader = options.loader;
    this.orchestration = options.orchestration;
  }

  /** Reconcile one `unknown` operation of one pipeline job. */
  async reconcile(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    operationNumber: number,
    correlationId: string,
    authorize: ReconcileAuthorizer,
  ): Promise<JobOperation> {
    // The job read comes first, so a caller without it learns nothing about the job.
    await authorize('read');
    const job = await this.jobs.header(session, customerId, displayId);
    if (!job || job['batch_count'] == null)
      throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = String(job['job_id']);
    // The loader reads the batch files of this job. The item rows then hold the current outcome.
    await this.loader.load(customerId, jobId);
    const row = (
      await this.rows(
        `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,d.serial_number,
          d.org_unit_path,d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
          d.requested_value,d.requested_value AS field_requested_value,
          d.observed_value,d.observed_value AS field_observed_value,
          d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
          d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
          d.updated_at,u.action
          FROM cc.job_detail_items d
          JOIN cc.jobs j ON j.job_id=d.job_id
          LEFT JOIN cc.device_update_jobs u ON u.job_id=d.job_id
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by) AND d.operation_number=$5
          ORDER BY d.field_position LIMIT 1`,
        [...this.actor(session), customerId, displayId, operationNumber],
      )
    )[0];
    if (!row) throw new NotFoundException({ reason: 'operation-not-found' });
    const operation = jobOperation(row, displayId);
    // A command operation has no Reconcile: Google holds the command, and its polls settle it
    // (command design section 4 step 11). No permission allows it.
    if (
      operation.operation === 'reboot' ||
      operation.operation === 'wipe-users' ||
      operation.operation === 'powerwash'
    )
      throw new ConflictException({ reason: 'reconcile-unsupported' });
    // A status operation reads the status back, so it takes the permission of its action instead
    // of `devices:write` (jobs.ts:1431-1439).
    await authorize(
      operation.operation === 'disable' || operation.operation === 'reenable'
        ? 'status'
        : operation.operation === 'deprovision'
          ? 'deprovision'
          : 'update',
    );
    if (String(row['status']) !== 'unknown')
      throw new ConflictException({ reason: 'operation-settled' });
    const batch = (
      await this.rows(
        `SELECT b.batch,COALESCE(l.result_version,b.result_version) AS result_version
          FROM cc.job_batches b
          LEFT JOIN cc.job_detail_loads l ON l.job_id=b.job_id AND l.batch=b.batch
          WHERE b.job_id=$1 AND b.first_item<=$2 AND b.first_item+b.item_count>$2`,
        [jobId, operationNumber],
      )
    )[0];
    if (!batch)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const attempt = randomUUID();
    const claimed = await this.claim(
      customerId,
      jobId,
      Number(batch['batch']),
      Number(batch['result_version']),
      attempt,
    );
    if (claimed.outcome === 'claimed') {
      try {
        await this.orchestration.startDeviceUpdateReconcile({
          customerId,
          jobId,
          operationNumber,
          batch: Number(batch['batch']),
          verifyAttempt: attempt,
          correlationId,
        });
      } catch {
        // The claim expires after 120 seconds, so the person can try again (design line 653).
        throw new ServiceUnavailableException({
          reason: 'reconcile-unavailable',
        });
      }
    } else if (claimed.outcome !== 'held') {
      // A settled batch and a moved version answer `operation-settled`. The client then reads
      // the job again.
      throw new ConflictException({ reason: 'operation-settled' });
    }
    return operation;
  }

  /** Claim the read-back lease of one batch with a new attempt. */
  private async claim(
    customerId: string,
    jobId: string,
    batch: number,
    resultVersion: number,
    attempt: string,
  ): Promise<ClaimAnswer> {
    try {
      const rows = (
        await this.database.connection.query(
          'SELECT cc.claim_job_batch_verification($1,$2,$3,$4,$5) AS result',
          [customerId, jobId, batch, resultVersion, attempt],
        )
      ).rows;
      const result = rows[0]?.['result'];
      return result && typeof result === 'object'
        ? (result as ClaimAnswer)
        : {};
    } catch (error) {
      translate(error);
    }
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async rows(text: string, values: unknown[] = []) {
    try {
      return (await this.database.connection.query(text, values)).rows;
    } catch (error) {
      translate(error);
    }
  }
}
