import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  jobDetailSchema,
  jobOperationsPageSchema,
  type JobDetail,
  type JobOperation,
  type JobOperationsPage,
  type JobProgress,
  type SessionResponse,
} from '@campus/application-contracts';
import type { EntityRefresh } from '../entity-kit/entity-refresh';
import {
  counted,
  decodeOperationCursor,
  jobOperation,
  latestActivity,
  operationCursor,
  translate,
  type JobsDatabase,
  type ReconcileAuthorizer,
} from './jobs';
import type { JobExecutionItemLoader } from './job-execution-items';

/**
 * The detail, the operations page, and Reconcile of a new-model job with an item map entry (job
 * execution design sections 9, 10, and 14 slice 10b, rulings 8 and 9). The loader writes the J17
 * rows from the job files first, so every read answers from one table with the same columns as the
 * pipeline reads. Every statement joins `cc.jobs` and applies the customer and `cc.job_visible`,
 * and the visibility read runs before the loader, so a refused caller writes no load row.
 */

/** The detail read of the released `Jobs` service, which keeps the slice 10a answer. */
export interface JobExecutionItemReadsJobs {
  detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query?: unknown,
  ): Promise<JobDetail>;
}

export interface JobExecutionItemReadsOptions {
  database: JobsDatabase;
  jobs: JobExecutionItemReadsJobs;
  loader: Pick<JobExecutionItemLoader, 'load'>;
  /** The refresh request of the device family (design 7.2, row `deviceSync`). */
  refresh: Pick<EntityRefresh, 'request'>;
}

/** The six settled counts of one job, from its J17 rows. */
interface OperationCounts {
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  expired: number;
  cancelled: number;
}

const EMPTY_COUNTS: OperationCounts = Object.freeze({
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
});

/** The one count statement of the detail: one operation counts once (ruling 8). */
const countsSql = `SELECT
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='succeeded')::int AS succeeded,
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='failed')::int AS failed,
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='unknown')::int AS unknown,
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='skipped')::int AS skipped,
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='expired')::int AS expired,
  count(DISTINCT d.operation_number) FILTER (WHERE d.outcome='cancelled')::int AS cancelled
  FROM cc.job_detail_items d
  JOIN cc.jobs j ON j.job_id=d.job_id
  WHERE j.customer_id=$3 AND j.display_id=$4
    AND cc.job_visible($1,$2,$3,j.requested_by)`;

/**
 * One page of the operations, in operation then field order. The shape, the attention filter, and
 * the `numbers` filter repeat `JobDetailReads.operations`; `j.action` replaces the
 * `cc.device_update_jobs` join of the pipeline read.
 */
const operationsSql = `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,
  d.serial_number,d.org_unit_path,
  d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
  d.requested_value,d.requested_value AS field_requested_value,
  d.observed_value,d.observed_value AS field_observed_value,
  d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
  d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
  d.updated_at,j.action
  FROM cc.job_detail_items d
  JOIN cc.jobs j ON j.job_id=d.job_id
  WHERE j.customer_id=$3 AND j.display_id=$4
    AND cc.job_visible($1,$2,$3,j.requested_by)
    AND ($5::boolean IS NOT TRUE OR d.outcome IN ('failed','unknown','expired'))
    AND ($6::int[] IS NULL OR d.operation_number=ANY($6::int[]))
    AND ($7::int IS NULL
      OR (d.operation_number,d.field_position)>($7::int,$8::int))
  ORDER BY d.operation_number,d.field_position LIMIT $9`;

/** The three samples of one outcome, newest first, one row per operation (wj section 2.5). */
const samplesSql = `SELECT s.operation_number,s.device_id,s.serial_number,s.outcome_reason,
  s.google_status,s.google_reason,s.field,s.requested_value,s.updated_at
  FROM (SELECT DISTINCT ON (i.operation_number) i.operation_number,
      i.entity_id AS device_id,i.serial_number,i.reason AS outcome_reason,
      i.google_status,i.google_reason,i.field,i.requested_value,i.updated_at,i.field_position
    FROM cc.job_detail_items i
    JOIN cc.jobs j ON j.job_id=i.job_id
    WHERE j.customer_id=$3 AND j.display_id=$4
      AND cc.job_visible($1,$2,$3,j.requested_by)
      AND i.outcome=$5
    ORDER BY i.operation_number,i.field_position) s
  ORDER BY s.updated_at DESC, s.operation_number ASC LIMIT 3`;

/** The pending formula of `progressOf` (jobs.ts:582-609), repeated for this read. */
function progressOf(
  total: number | null,
  counts: OperationCounts,
): JobProgress {
  return {
    total,
    ...counts,
    pending:
      total === null
        ? null
        : Math.max(
            0,
            total -
              counts.succeeded -
              counts.failed -
              counts.unknown -
              counts.skipped -
              counts.expired -
              counts.cancelled,
          ),
  };
}

export class JobExecutionItemReads {
  private readonly database: JobsDatabase;
  private readonly jobs: JobExecutionItemReadsJobs;
  private readonly loader: Pick<JobExecutionItemLoader, 'load'>;
  private readonly refresh: Pick<EntityRefresh, 'request'>;

  constructor(options: JobExecutionItemReadsOptions) {
    this.database = options.database;
    this.jobs = options.jobs;
    this.loader = options.loader;
    this.refresh = options.refresh;
  }

  /**
   * The detail of one new-model job: the slice 10a answer, then the J17 counts and the failed and
   * unknown samples (ruling 8). The three newest samples of each outcome show at most three
   * operations, as the pipeline samples read them.
   */
  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.visibleJob(session, customerId, displayId);
    await this.loader.load(customerId, job);
    const answer = await this.jobs.detail(
      session,
      customerId,
      displayId,
      query,
    );
    const [counts, failed, unknown] = await Promise.all([
      this.counts(session, customerId, displayId),
      this.samples(session, customerId, displayId, 'failed'),
      this.samples(session, customerId, displayId, 'unknown'),
    ]);
    return jobDetailSchema.parse({
      ...answer,
      progress: progressOf(answer.progress.total, counts),
      latestActivity: latestActivity(
        {
          changed_at: answer.latestActivity.at,
          failed: counts.failed,
          unknown: counts.unknown,
        },
        failed,
        unknown,
        displayId,
      ),
    });
  }

  /**
   * One page of the operations of one new-model job. The cursor, the page size, the extra row,
   * the attention filter, and the `numbers` filter answer as the pipeline page does (ruling 10).
   */
  async operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention = false,
    cursor?: string,
    limit = 100,
    numbers?: readonly number[],
  ): Promise<JobOperationsPage> {
    const pageSize = Math.min(Math.max(Math.trunc(limit ?? 100), 1), 1_000);
    const after = decodeOperationCursor(cursor);
    const job = await this.visibleJob(session, customerId, displayId);
    await this.loader.load(customerId, job);
    const rows = await this.rows(operationsSql, [
      ...this.actor(session),
      customerId,
      displayId,
      attention,
      numbers === undefined ? null : [...numbers],
      after?.number ?? null,
      after?.position ?? null,
      pageSize + 1,
    ]);
    const page = rows.slice(0, pageSize);
    return jobOperationsPageSchema.parse({
      operations: page.map((row): JobOperation => jobOperation(row, displayId)),
      nextCursor:
        rows.length > pageSize && page.length > 0
          ? operationCursor(page[page.length - 1])
          : null,
    });
  }

  /**
   * Reconcile one `unknown` operation of a new-model job (ruling 9). The check order and every
   * refusal repeat `JobBatchReconcile.reconcile`: the read grant, the header and the visibility,
   * the load, the operation row, the command refusal, the kind grant, and the settled refusal.
   * Then one `deviceSync` job starts for the one device of the row. The original job, its
   * execution, its files, and its J17 rows stay unchanged, and the row stays `unknown`.
   */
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
    const job = await this.visibleJob(session, customerId, displayId);
    await this.loader.load(customerId, job);
    const row = (
      await this.rows(
        `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,d.serial_number,
          d.org_unit_path,d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
          d.requested_value,d.requested_value AS field_requested_value,
          d.observed_value,d.observed_value AS field_observed_value,
          d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
          d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
          d.updated_at,j.action
          FROM cc.job_detail_items d
          JOIN cc.jobs j ON j.job_id=d.job_id
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by) AND d.operation_number=$5
          ORDER BY d.field_position LIMIT 1`,
        [...this.actor(session), customerId, displayId, operationNumber],
      )
    )[0];
    if (!row) throw new NotFoundException({ reason: 'operation-not-found' });
    const operation = jobOperation(row, displayId);
    // A command operation has no Reconcile: Google holds the command, and its polls settle it.
    if (
      operation.operation === 'reboot' ||
      operation.operation === 'wipe-users' ||
      operation.operation === 'powerwash'
    )
      throw new ConflictException({ reason: 'reconcile-unsupported' });
    // A status operation reads the status back, so it takes the permission of its action.
    await authorize(
      operation.operation === 'disable' || operation.operation === 'reenable'
        ? 'status'
        : operation.operation === 'deprovision'
          ? 'deprovision'
          : 'update',
    );
    if (String(row['status']) !== 'unknown')
      throw new ConflictException({ reason: 'operation-settled' });
    try {
      await this.refresh.request(
        session,
        customerId,
        [String(row['device_id'])],
        correlationId,
      );
    } catch (error) {
      // The scope filter answers its own 403; every other fault is an unavailable start.
      if (error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'reconcile-unavailable' },
        { cause: error },
      );
    }
    return operation;
  }

  /**
   * The job row of one visible new-model job. A missing row and a refused caller both answer
   * `job-not-found`, and this read runs before the loader of every route.
   */
  private async visibleJob(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown>> {
    const job = (
      await this.rows(
        `SELECT j.job_id,j.display_id,j.type,j.action,j.target_count,j.batch_size,
          j.customer_id,j.requested_by,j.changed_at
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...this.actor(session), customerId, displayId],
      )
    )[0];
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    return job;
  }

  /** The six settled counts of one job, from its J17 rows. */
  private async counts(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<OperationCounts> {
    const row = (
      await this.rows(countsSql, [
        ...this.actor(session),
        customerId,
        displayId,
      ])
    )[0];
    if (row === undefined) return EMPTY_COUNTS;
    return {
      succeeded: counted(row['succeeded']),
      failed: counted(row['failed']),
      unknown: counted(row['unknown']),
      skipped: counted(row['skipped']),
      expired: counted(row['expired']),
      cancelled: counted(row['cancelled']),
    };
  }

  /** The three samples of one outcome, newest first, one row per operation. */
  private async samples(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    outcome: 'failed' | 'unknown',
  ): Promise<Record<string, unknown>[]> {
    return this.rows(samplesSql, [
      ...this.actor(session),
      customerId,
      displayId,
      outcome,
    ]);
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
