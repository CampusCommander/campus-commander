import { NotFoundException } from '@nestjs/common';
import { attachExecutionSteps } from './job-execution-reads';
import {
  ACTIVITY_RECENT_ROWS,
  ACTIVITY_RUNNING_ROWS,
  ACTIVITY_WAITING_ROWS,
  ACTIVITY_WINDOW,
  EXECUTION_JOIN_SQL,
  Jobs,
  PIPELINE_QUEUED_SQL,
  SHOWN_STATUS_SQL,
  counted,
  jobSummary,
  decodeOperationCursor,
  jobOperation,
  latestActivity,
  measuredAt,
  measuredAtOrNull,
  operationCursor,
  translate,
  type JobsDatabase,
  type JobsOptions,
} from './jobs';
import type { JobDetailLoader } from './job-detail-loader';
import {
  jobActivitySchema,
  jobDetailSchema,
  jobOperationsPageSchema,
  type JobActivity,
  type JobDetail,
  type JobOperation,
  type JobOperationsPage,
  type SessionResponse,
} from '@campus/application-contracts';

/**
 * The job reads over the detail table (fan-out addendum section 10.3, card B6a). Each read applies
 * `cc.job_visible`, loads the changed batches of a visible job, and answers from the table. The
 * reads serve only a job with a `batch_count`; card B9 routes another job to today's read.
 *
 * No route calls these services before card B9, so today's job routes keep their answers.
 */

export interface JobDetailReadsOptions extends JobsOptions {
  database: JobsDatabase;
  loader: JobDetailLoader;
}

export class JobDetailReads {
  private readonly jobs: Jobs;
  private readonly loader: JobDetailLoader;
  private readonly database: JobsDatabase;

  constructor(options: JobDetailReadsOptions) {
    this.database = options.database;
    // The file-backed reads of a new-model export use the same store as the Jobs reads (review
    // R6). The activity panel maps its own SQL rows, so it needs this instance to attach the
    // purpose from jobConfig before mapping them.
    this.jobs = new Jobs(options.database, {
      location: options.location,
      store: options.store,
      reads: options.reads,
    });
    this.loader = options.loader;
  }

  /** The job detail of a pipeline job: the header, the loader, and the samples of the table. */
  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.pipelineJob(session, customerId, displayId);
    const jobId = String(job['job_id']);
    await this.loader.load(customerId, jobId);
    const answer = await this.jobs.detail(
      session,
      customerId,
      displayId,
      query,
    );
    const [failed, unknown] = await Promise.all([
      this.samples(jobId, 'failed'),
      this.samples(jobId, 'unknown'),
    ]);
    // `Jobs.detail` read the header after the load, so its counters and time are the one header
    // snapshot of this answer. The samples come from the table for that same snapshot, and a
    // header that moved during the load never answers with the values of an earlier read.
    const header = {
      changed_at: answer.latestActivity.at,
      failed: answer.latestActivity.failed.count,
      unknown: answer.latestActivity.unknown.count,
    };
    return jobDetailSchema.parse({
      ...answer,
      latestActivity: latestActivity(header, failed, unknown, displayId),
    });
  }

  /** One page of the operations of a pipeline job, in operation then field order. */
  async operations(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    attention = false,
    cursor?: string,
    limit = 100,
    numbers?: readonly number[],
  ): Promise<JobOperationsPage> {
    const job = await this.pipelineJob(session, customerId, displayId);
    const jobId = String(job['job_id']);
    await this.loader.load(customerId, jobId);
    const pageSize = Math.min(Math.max(Math.trunc(limit ?? 100), 1), 1_000);
    const after = decodeOperationCursor(cursor);
    const rows = await this.rows(
      `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,d.serial_number,d.org_unit_path,
        d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
        d.requested_value,d.requested_value AS field_requested_value,
        d.observed_value,d.observed_value AS field_observed_value,
        d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
        d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
        d.updated_at,u.action
        FROM cc.job_detail_items d
        JOIN cc.jobs j ON j.job_id=d.job_id
        LEFT JOIN cc.device_update_jobs u ON u.job_id=d.job_id
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by)
          AND ($5::boolean IS NOT TRUE OR d.outcome IN ('failed','unknown','expired'))
          AND ($6::int[] IS NULL OR d.operation_number=ANY($6::int[]))
          AND ($7::int IS NULL
            OR (d.operation_number,d.field_position)>($7::int,$8::int))
        ORDER BY d.operation_number,d.field_position LIMIT $9`,
      [
        ...this.actor(session),
        customerId,
        displayId,
        attention,
        numbers === undefined ? null : [...numbers],
        after?.number ?? null,
        after?.position ?? null,
        pageSize + 1,
      ],
    );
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
   * The activity summary, with the Waiting rule of owner decision 1. A new-model job reads the
   * shown status and the shown end time of its latest execution (ruling 7), so a running
   * execution sits in Running and a finished one in Recent. A cancelled new-model job sets
   * attention from its execution failure count.
   */
  async activity(
    session: SessionResponse,
    customerId: string,
  ): Promise<JobActivity> {
    const actor = this.actor(session);
    // Ruling 11: a scheduled job without an execution stays out of the panel.
    const visible = `j.customer_id=$3 AND cc.job_visible($1,$2,$3,j.requested_by)
      AND NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))`;
    // The running rule of both models: an old job keeps `PIPELINE_QUEUED_SQL`, and a new-model
    // job reads the status of its latest execution.
    const runningRule = `((j.status IN ('running','awaiting-devices')
      AND NOT (j.batch_count IS NOT NULL AND j.started_at IS NULL))
      OR (j.type IS NOT NULL AND ${SHOWN_STATUS_SQL} IN ('running','awaiting-devices')))`;
    // The waiting rule of both models, in the order of the panel. The old rule reads the stored
    // status of a pipeline row alone: a new-model row keeps `accepted` in that column for life, so
    // it would join Waiting whatever its execution does (ruling 3).
    const waitingRule = `((j.type IS NULL AND (j.status IN ('accepted','queued','held')
      OR (${PIPELINE_QUEUED_SQL})))
      OR (j.type IS NOT NULL AND ${SHOWN_STATUS_SQL} IN ('accepted','queued','held')))`;
    const finished = 'COALESCE(x.execution_finished_at, j.finished_at)';
    const nowRow = (await this.rows('SELECT clock_timestamp() AS now'))[0];
    const observedAt = measuredAt(nowRow?.['now']);
    const seenRow = (
      await this.rows(
        'SELECT seen_at FROM cc.job_activity_seen WHERE principal_id=$1',
        [actor[0]],
      )
    )[0];
    const seenAt = measuredAtOrNull(seenRow?.['seen_at']);
    const runningCount = (
      await this.rows(
        `SELECT count(*)::int AS count FROM cc.jobs j ${EXECUTION_JOIN_SQL}
          WHERE ${visible} AND ${runningRule}`,
        [...actor, customerId],
      )
    )[0];
    const running = await this.rows(
      `SELECT j.*, x.*, u.action AS detail_action, u.device_count, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        WHERE ${visible} AND ${runningRule}
        ORDER BY j.created_at DESC, j.display_id DESC LIMIT ${ACTIVITY_RUNNING_ROWS}`,
      [...actor, customerId],
    );
    const waitingCount = (
      await this.rows(
        `SELECT count(*)::int AS count FROM cc.jobs j ${EXECUTION_JOIN_SQL}
          WHERE ${visible} AND ${waitingRule}`,
        [...actor, customerId],
      )
    )[0];
    const waiting = await this.rows(
      `SELECT j.*, x.*, u.action AS detail_action, u.device_count, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        WHERE ${visible} AND ${waitingRule}
        ORDER BY j.created_at ASC, j.display_id ASC
        LIMIT ${ACTIVITY_WAITING_ROWS}`,
      [...actor, customerId],
    );
    const recentCount = (
      await this.rows(
        `SELECT count(*)::int AS count,
          min(${finished}) + interval '${ACTIVITY_WINDOW}' AS next_expiry_at
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        WHERE ${visible} AND ${finished} IS NOT NULL
          AND ${finished} >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'`,
        [...actor, customerId],
      )
    )[0];
    const recent = await this.rows(
      `SELECT j.*, x.*, u.action AS detail_action, u.device_count, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        catp.action AS plan_action,
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        WHERE ${visible} AND ${finished} IS NOT NULL
          AND ${finished} >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'
        ORDER BY ${finished} DESC LIMIT ${ACTIVITY_RECENT_ROWS}`,
      [...actor, customerId],
    );
    // The stored seen time is compared in SQL, so database microseconds decide the answer.
    const attention = (
      await this.rows(
        `SELECT EXISTS(SELECT 1 FROM cc.jobs j ${EXECUTION_JOIN_SQL} WHERE ${visible}
          AND ${finished} IS NOT NULL
          AND (${SHOWN_STATUS_SQL} IN ('needs-review','completed-with-errors','failed')
            OR (${SHOWN_STATUS_SQL}='cancelled'
              AND (CASE WHEN j.type IS NOT NULL THEN x.execution_failure_count
                ELSE j.failed+j.unknown END)>0))
          AND ${finished} > COALESCE((SELECT s.seen_at FROM cc.job_activity_seen s
            WHERE s.principal_id=$4),'-infinity'::timestamptz)) AS attention`,
        [...actor, customerId, actor[0]],
      )
    )[0];
    // One clock read gives every row of the panel one plan-expiry decision.
    const now = Date.now();
    // The counts of a running new-model row come from the step states of its execution.
    const page = [...running, ...waiting, ...recent];
    await attachExecutionSteps(
      (text, values) => this.rows(text, values ?? []),
      actor,
      customerId,
      page,
    );
    // Review R6: each bucket maps its own rows, so the file-backed purpose must be attached
    // before `jobSummary` runs. The attach skips a page with no export row and keeps a storage
    // fault from failing the panel, as the list and the header do.
    await this.jobs.attachExportPurposes(page);
    await this.jobs.attachImportFacts(page, actor, customerId);
    return jobActivitySchema.parse({
      running: {
        count: counted(runningCount?.['count']),
        jobs: running.map((row) => jobSummary(row, now)),
      },
      waiting: {
        count: counted(waitingCount?.['count']),
        jobs: waiting.map((row) => jobSummary(row, now)),
      },
      recent: {
        count: counted(recentCount?.['count']),
        jobs: recent.map((row) => jobSummary(row, now)),
        nextExpiryAt: measuredAtOrNull(recentCount?.['next_expiry_at']),
      },
      attention: attention?.['attention'] === true,
      seenAt,
      observedAt,
    });
  }

  /** The three samples of one outcome, newest first, one row per operation (wj section 2.5). */
  private async samples(
    jobId: unknown,
    outcome: 'failed' | 'unknown',
  ): Promise<Record<string, unknown>[]> {
    return this.rows(
      `SELECT s.operation_number,s.device_id,s.serial_number,s.outcome_reason,s.google_status,
        s.google_reason,s.field,s.requested_value,s.updated_at
        FROM (SELECT DISTINCT ON (i.operation_number) i.operation_number,
            i.entity_id AS device_id,i.serial_number,i.reason AS outcome_reason,
            i.google_status,i.google_reason,i.field,i.requested_value,i.updated_at,i.field_position
          FROM cc.job_detail_items i
          WHERE i.job_id=$1 AND i.outcome=$2
          ORDER BY i.operation_number,i.field_position) s
        ORDER BY s.updated_at DESC, s.operation_number ASC LIMIT 3`,
      [jobId, outcome],
    );
  }

  /**
   * The pipeline job of one display ID, as `header` resolves it. A job without a `batch_count`
   * belongs to today's read, so this service answers 404 and card B9 routes it (item 5).
   */
  private async pipelineJob(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown>> {
    const job = (
      await this.rows(
        `SELECT j.job_id,j.display_id,j.batch_count,j.changed_at,j.failed,j.unknown
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4
            AND cc.job_visible($1,$2,$3,j.requested_by)`,
        [...this.actor(session), customerId, displayId],
      )
    )[0];
    if (!job || job['batch_count'] === null || job['batch_count'] === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    return job;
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
