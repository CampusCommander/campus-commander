import { attachExecutionSteps } from './job-execution-reads';
import {
  ACTIVITY_RECENT_ROWS,
  ACTIVITY_RUNNING_ROWS,
  ACTIVITY_WAITING_ROWS,
  ACTIVITY_WINDOW,
  EXECUTION_JOIN_SQL,
  Jobs,
  SHOWN_STATUS_SQL,
  counted,
  jobSummary,
  measuredAt,
  measuredAtOrNull,
  translate,
  type JobsDatabase,
  type JobsOptions,
} from './jobs';
import {
  jobActivitySchema,
  type JobActivity,
  type SessionResponse,
} from '@campus/application-contracts';
import { jobInViewSql, jobViewerCteSql } from './job-visibility';

/**
 * The activity panel of the list page (fan-out addendum section 10.3, card B6a).
 *
 * The old pipeline reads left with the batch pipeline. The activity panel stays and reads both
 * models: an old job from its stored columns, and a new-model job from its latest execution.
 */

export interface JobDetailReadsOptions extends JobsOptions {
  database: JobsDatabase;
}

export class JobDetailReads {
  private readonly jobs: Jobs;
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
  }

  /**
   * The activity summary, with the Waiting rule of owner decision 1. A new-model job reads the
   * shown status and the shown end time of its latest execution (ruling 7), so a running
   * execution sits in Running and a finished one in Recent. A cancelled new-model job sets
   * attention from the failed, unknown, and expired items of its execution.
   */
  async activity(
    session: SessionResponse,
    customerId: string,
  ): Promise<JobActivity> {
    const actor = this.actor(session);
    const viewer = jobViewerCteSql('$1', '$2');
    // Ruling 11: a scheduled job without an execution stays out of the panel. A deleted schedule
    // counts too, because nothing starts its job. The list tests the live schedule alone, so it
    // keeps that job. The status and window rules run before the visibility test, so a noncandidate
    // job costs no visibility call; every candidate job still passes the one test of the rule.
    const scheduleRule = `j.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))`;
    const visible = `j.customer_id=$3 AND ${jobInViewSql('j')} AND ${scheduleRule}`;
    const candidate = `j.customer_id=$3 AND ${scheduleRule}`;
    // The running rule of both models: an old job reads its stored status, and a new-model job
    // reads the status of its latest execution.
    const runningRule = `((j.status IN ('running','awaiting-devices'))
      OR (j.type IS NOT NULL AND ${SHOWN_STATUS_SQL} IN ('running','awaiting-devices')))`;
    // The waiting rule of both models, in the order of the panel. The old rule reads the stored
    // status of a typeless row alone: a new-model row keeps `accepted` in that column for life, so
    // it would join Waiting whatever its execution does (ruling 3).
    const waitingRule = `((j.type IS NULL AND j.status IN ('accepted','queued','held'))
      OR (j.type IS NOT NULL AND ${SHOWN_STATUS_SQL} IN ('accepted','queued','held')))`;
    const finishedIn = 'COALESCE(x.execution_finished_at, j.finished_at)';
    const finished = 'COALESCE(j.execution_finished_at, j.finished_at)';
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
        `WITH ${viewer},
          candidates AS MATERIALIZED (
            SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
            WHERE ${candidate} AND ${runningRule}
          )
          SELECT count(*)::int AS count FROM candidates j
          CROSS JOIN job_viewer
          WHERE ${jobInViewSql('j')}`,
        [...actor, customerId],
      )
    )[0];
    const running = await this.rows(
      `WITH ${viewer},
        candidates AS MATERIALIZED (
          SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
          WHERE ${candidate} AND ${runningRule}
        )
        SELECT j.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name
        FROM candidates j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=j.execution_cancel_requested_by
        CROSS JOIN job_viewer
        WHERE ${jobInViewSql('j')}
        ORDER BY j.created_at DESC, j.display_id DESC LIMIT ${ACTIVITY_RUNNING_ROWS}`,
      [...actor, customerId],
    );
    const waitingCount = (
      await this.rows(
        `WITH ${viewer},
          candidates AS MATERIALIZED (
            SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
            WHERE ${candidate} AND ${waitingRule}
          )
          SELECT count(*)::int AS count FROM candidates j
          CROSS JOIN job_viewer
          WHERE ${jobInViewSql('j')}`,
        [...actor, customerId],
      )
    )[0];
    const waiting = await this.rows(
      `WITH ${viewer},
        candidates AS MATERIALIZED (
          SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
          WHERE ${candidate} AND ${waitingRule}
        )
        SELECT j.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name
        FROM candidates j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=j.execution_cancel_requested_by
        CROSS JOIN job_viewer
        WHERE ${jobInViewSql('j')}
        ORDER BY j.created_at ASC, j.display_id ASC
        LIMIT ${ACTIVITY_WAITING_ROWS}`,
      [...actor, customerId],
    );
    const recentCount = (
      await this.rows(
        `WITH ${viewer},
          candidates AS MATERIALIZED (
            SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
            WHERE ${candidate} AND ${finishedIn} IS NOT NULL
              AND ${finishedIn} >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'
          )
          SELECT count(*)::int AS count,
          min(${finished}) + interval '${ACTIVITY_WINDOW}' AS next_expiry_at
        FROM candidates j
        CROSS JOIN job_viewer
        WHERE ${jobInViewSql('j')}`,
        [...actor, customerId],
      )
    )[0];
    const recent = await this.rows(
      `WITH ${viewer},
        candidates AS MATERIALIZED (
          SELECT j.*, x.* FROM cc.jobs j ${EXECUTION_JOIN_SQL}
          WHERE ${candidate} AND ${finishedIn} IS NOT NULL
            AND ${finishedIn} >= clock_timestamp() - interval '${ACTIVITY_WINDOW}'
        )
        SELECT j.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name
        FROM candidates j
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=j.execution_cancel_requested_by
        CROSS JOIN job_viewer
        WHERE ${jobInViewSql('j')}
        ORDER BY ${finished} DESC LIMIT ${ACTIVITY_RECENT_ROWS}`,
      [...actor, customerId],
    );
    // The stored seen time is compared in SQL, so database microseconds decide the answer. A skipped
    // or cancelled item needs no review, so it raises no dot. The review count holds the failed, the
    // unknown, and the expired items. A failed job without a count still raises the dot.
    const reviewCount = `(CASE WHEN j.type IS NOT NULL
      THEN x.execution_failure_count-x.execution_skipped_count-x.execution_cancelled_count
      ELSE j.failed+j.unknown END)`;
    const attention = (
      await this.rows(
        `WITH ${viewer}
          SELECT EXISTS(SELECT 1 FROM cc.jobs j ${EXECUTION_JOIN_SQL} CROSS JOIN job_viewer WHERE ${visible}
          AND ${finishedIn} IS NOT NULL
          AND (${SHOWN_STATUS_SQL}='needs-review'
            OR (${SHOWN_STATUS_SQL}='cancelled' AND ${reviewCount}>0)
            OR (${SHOWN_STATUS_SQL} IN ('completed-with-errors','failed')
              AND (j.type IS NULL OR ${reviewCount}>0 OR x.execution_success_count>0
                OR x.execution_failure_count=0)))
          AND ${finishedIn} > COALESCE((SELECT s.seen_at FROM cc.job_activity_seen s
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
