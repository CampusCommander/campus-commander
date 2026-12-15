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
  DEVICE_IMPORT_FAILED_OUTCOMES,
  DEVICE_IMPORT_NOT_RUN_TEXTS,
  DEVICE_IMPORT_REPORT_PAGE_SIZE,
  deprovisionReasonSchema,
  deviceEditUnescapeCell,
  deviceImportNotRunReasonSchema,
  deviceImportReportLineSchema,
  jobActivitySchema,
  jobDetailSchema,
  jobExecutionCountsSchema,
  jobOperationsPageSchema,
  type DeviceImportChange,
  type DeviceImportReportLine,
  type DeviceStatusAction,
  type DeviceUpdateField,
  type JobActivity,
  type JobDetail,
  type JobExecutionCounts,
  type JobOperation,
  type JobOperationsPage,
  type JobOutcome,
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

/** One page of the import report, with its server total, as wj section 8 shows it. */
export interface JobImportReportLines {
  total: number;
  page: number;
  pageCount: number;
  lines: DeviceImportReportLine[];
}

/** The report of one import (design section 8): the change lines, the failed lines, and the
 * execution counts of the plan. */
export interface JobImportReport {
  displayId: string;
  pageSize: number;
  changes: JobImportReportLines;
  failed: JobImportReportLines;
  executionCounts: JobExecutionCounts;
}

/** One change line, joined with its device and the detail row of the operation that runs it. */
const changeLineSql = `SELECT c.source_row,c.device_id,left(d.serial_number,256) AS serial_number,
  c.change_type,c.field,c.mode,c.status_action,c.deprovision_reason,c.current_value,c.new_value,
  c.not_run_reason,j.display_id AS linked_display_id,c.operation_number,o.outcome AS operation_status
  FROM cc.device_import_changes c
  LEFT JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=c.device_id
  LEFT JOIN cc.jobs j ON j.job_id=c.linked_job_id
  LEFT JOIN LATERAL (
    SELECT i.outcome FROM cc.job_detail_items i
    WHERE i.job_id=c.linked_job_id AND i.operation_number=c.operation_number
    ORDER BY i.field_position LIMIT 1) o ON true
  WHERE c.job_id=$2
  ORDER BY c.source_row,c.ordinal LIMIT $3 OFFSET $4`;

/** The Failed tab joins each change with its operation and lists only the failed outcomes. */
const failedLineSql = `SELECT c.source_row,c.device_id,left(d.serial_number,256) AS serial_number,
  c.change_type,c.field,c.mode,c.status_action,c.deprovision_reason,c.current_value,c.new_value,
  c.not_run_reason,j.display_id AS linked_display_id,c.operation_number,o.outcome AS operation_status
  FROM cc.device_import_changes c
  LEFT JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=c.device_id
  LEFT JOIN cc.jobs j ON j.job_id=c.linked_job_id
  JOIN LATERAL (
    SELECT i.outcome FROM cc.job_detail_items i
    WHERE i.job_id=c.linked_job_id AND i.operation_number=c.operation_number
    ORDER BY i.field_position LIMIT 1) o ON true
  WHERE c.job_id=$2 AND o.outcome=ANY($5::text[])
  ORDER BY c.source_row,c.ordinal LIMIT $3 OFFSET $4`;

/** The execution counts of an import (design section 8), from the detail rows of its jobs. A
 * change that Execute never ran holds no link and counts as not run alone, never as pending. */
const executionCountsSql = `SELECT
  count(*) FILTER (WHERE c.linked_job_id IS NULL)::int AS not_run,
  count(*) FILTER (WHERE o.outcome='succeeded')::int AS succeeded,
  count(*) FILTER (WHERE o.outcome='failed')::int AS failed,
  count(*) FILTER (WHERE o.outcome='unknown')::int AS unknown,
  count(*) FILTER (WHERE o.outcome='skipped')::int AS skipped,
  count(*) FILTER (WHERE o.outcome='expired')::int AS expired,
  count(*) FILTER (WHERE o.outcome='cancelled')::int AS cancelled,
  count(*) FILTER (WHERE c.linked_job_id IS NOT NULL
    AND (o.outcome IS NULL OR o.outcome IN ('pending','issued')))::int AS pending
  FROM cc.device_import_changes c
  LEFT JOIN LATERAL (
    SELECT i.outcome FROM cc.job_detail_items i
    WHERE i.job_id=c.linked_job_id AND i.operation_number=c.operation_number
    ORDER BY i.field_position LIMIT 1) o ON true
  WHERE c.job_id=$1`;

/** The stored outcome of each detail row (design section 8). */
const OPERATION_OUTCOMES: Readonly<Record<string, JobOutcome>> = Object.freeze({
  pending: 'pending',
  issued: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
  unknown: 'unknown',
  skipped: 'skipped',
  expired: 'expired',
  cancelled: 'cancelled',
});

/** The outcome of one operation. A null outcome names a change that no operation ran. */
function operationOutcome(status: unknown): JobOutcome | null {
  if (status === null || status === undefined) return null;
  const outcome = OPERATION_OUTCOMES[String(status)];
  if (!outcome)
    throw new Error(`The operation status ${String(status)} is unknown.`);
  return outcome;
}

/** A stored text value, or null for a column that holds no value. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** One proposed change of a report line (design section 1). */
function changeOf(row: Record<string, unknown>): DeviceImportChange {
  const currentValue = textOrNull(row['current_value']);
  const newValue = textOrNull(row['new_value']);
  if (row['change_type'] === 'field')
    return {
      type: 'field',
      field: row['field'] as DeviceUpdateField,
      operation: row['mode'] as 'replace' | 'clear' | 'move',
      currentValue,
      newValue,
    };
  const reason = row['deprovision_reason'];
  return {
    type: 'status',
    action: row['status_action'] as DeviceStatusAction,
    reason:
      reason === null || reason === undefined
        ? null
        : deprovisionReasonSchema.parse(reason),
    currentValue,
    newValue,
  };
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
      // The counts of an executed plan read the table, as the import report does (item 5).
      executionCounts:
        answer.executionCounts === null
          ? null
          : await this.executionCounts(jobId),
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
    const visible = `j.customer_id=$3 AND cc.job_visible($1,$2,$3,j.requested_by)`;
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
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal,
        ip.state AS import_plan_state
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.import_plans ip ON ip.job_id=j.job_id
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
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal,
        ip.state AS import_plan_state
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.import_plans ip ON ip.job_id=j.job_id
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
        COALESCE(catp.body->>'displayName', catp.phrase) AS plan_scope_name,
        e.purpose AS export_purpose,
        i.mode AS import_mode, i.plan_state, i.plan_expires_at, i.proposed, i.rejected, i.refusal,
        ip.state AS import_plan_state
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id
        LEFT JOIN cc.user_schema_change_jobs sj ON sj.job_id=j.job_id
        LEFT JOIN cc.user_category_plans catp ON catp.plan_id=sj.plan_id
        LEFT JOIN cc.device_export_jobs e ON e.job_id=j.job_id
        LEFT JOIN cc.device_import_jobs i ON i.job_id=j.job_id
        LEFT JOIN cc.import_plans ip ON ip.job_id=j.job_id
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
    await this.jobs.attachImportFacts(page);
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

  /** The report of one import: the change lines, the failed lines, and the execution counts. */
  async importReport(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    page = 0,
  ): Promise<JobImportReport> {
    const row = (
      await this.rows(
        `SELECT j.job_id,j.display_id,cc.job_visible($1,$2,$3,j.requested_by) AS visible
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4 AND j.kind='device-import'`,
        [...this.actor(session), customerId, displayId],
      )
    )[0];
    if (!row || row['visible'] !== true)
      throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = String(row['job_id']);
    // Each linked pipeline job loads first, so every change reads a current outcome.
    const linked = await this.linkedPipelineJobs(jobId);
    for (const link of linked)
      await this.loader.load(customerId, String(link['job_id']));
    const changeTotal = Number(
      (
        await this.rows(
          'SELECT count(*)::int AS total FROM cc.device_import_changes WHERE job_id=$1',
          [jobId],
        )
      )[0]?.['total'] ?? 0,
    );
    const failedTotal = Number(
      (
        await this.rows(
          `SELECT count(*)::int AS total FROM cc.device_import_changes c
            JOIN LATERAL (
              SELECT i.outcome FROM cc.job_detail_items i
              WHERE i.job_id=c.linked_job_id AND i.operation_number=c.operation_number
              ORDER BY i.field_position LIMIT 1) o ON true
            WHERE c.job_id=$1 AND o.outcome=ANY($2::text[])`,
          [jobId, [...DEVICE_IMPORT_FAILED_OUTCOMES]],
        )
      )[0]?.['total'] ?? 0,
    );
    const changePage = Math.max(
      0,
      Math.min(
        page,
        Math.ceil(changeTotal / DEVICE_IMPORT_REPORT_PAGE_SIZE) - 1,
      ),
    );
    const failedPage = Math.max(
      0,
      Math.min(
        page,
        Math.ceil(failedTotal / DEVICE_IMPORT_REPORT_PAGE_SIZE) - 1,
      ),
    );
    return {
      displayId,
      pageSize: DEVICE_IMPORT_REPORT_PAGE_SIZE,
      changes: {
        total: changeTotal,
        page: changePage,
        pageCount: Math.max(
          1,
          Math.ceil(changeTotal / DEVICE_IMPORT_REPORT_PAGE_SIZE),
        ),
        lines: (
          await this.rows(changeLineSql, [
            customerId,
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            changePage * DEVICE_IMPORT_REPORT_PAGE_SIZE,
          ])
        ).map((line) => this.changeLine(line)),
      },
      failed: {
        total: failedTotal,
        page: failedPage,
        pageCount: Math.max(
          1,
          Math.ceil(failedTotal / DEVICE_IMPORT_REPORT_PAGE_SIZE),
        ),
        lines: (
          await this.rows(failedLineSql, [
            customerId,
            jobId,
            DEVICE_IMPORT_REPORT_PAGE_SIZE,
            failedPage * DEVICE_IMPORT_REPORT_PAGE_SIZE,
            [...DEVICE_IMPORT_FAILED_OUTCOMES],
          ])
        ).map((line) => this.changeLine(line)),
      },
      executionCounts: await this.executionCounts(jobId),
    };
  }

  /**
   * The execution counts of one pipeline import, or null for another import (card B9b item 3).
   * Each linked pipeline job loads first, so every change reads a current outcome. An import never
   * mixes the two kinds, because one Execute creates every job of a plan in one transaction.
   */
  async importCounts(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<JobExecutionCounts | null> {
    const row = (
      await this.rows(
        `SELECT j.job_id,j.display_id,cc.job_visible($1,$2,$3,j.requested_by) AS visible
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4 AND j.kind='device-import'`,
        [...this.actor(session), customerId, displayId],
      )
    )[0];
    if (!row || row['visible'] !== true)
      throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = String(row['job_id']);
    const linked = await this.linkedPipelineJobs(jobId);
    if (linked.length === 0) return null;
    for (const link of linked)
      await this.loader.load(customerId, String(link['job_id']));
    return this.executionCounts(jobId);
  }

  /** The linked jobs of one import that run through the batch pipeline. */
  private async linkedPipelineJobs(
    jobId: string,
  ): Promise<Record<string, unknown>[]> {
    return this.rows(
      `SELECT DISTINCT c.linked_job_id AS job_id
        FROM cc.device_import_changes c
        JOIN cc.jobs j ON j.job_id=c.linked_job_id
        WHERE c.job_id=$1 AND c.linked_job_id IS NOT NULL AND j.batch_count IS NOT NULL
        ORDER BY 1`,
      [jobId],
    );
  }

  /** The change counts of one import, as `Jobs.executionCounts` counts them. */
  private async executionCounts(jobId: string): Promise<JobExecutionCounts> {
    const row = (await this.rows(executionCountsSql, [jobId]))[0];
    return jobExecutionCountsSchema.parse({
      succeeded: counted(row?.['succeeded']),
      failed: counted(row?.['failed']),
      unknown: counted(row?.['unknown']),
      skipped: counted(row?.['skipped']),
      expired: counted(row?.['expired']),
      cancelled: counted(row?.['cancelled']),
      pending: counted(row?.['pending']),
      notRun: counted(row?.['not_run']),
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

  /** One change line, with its job, operation, and outcome after Execute. */
  private changeLine(row: Record<string, unknown>): DeviceImportReportLine {
    const notRunReason = textOrNull(row['not_run_reason']);
    const reason =
      notRunReason === null
        ? null
        : deviceImportNotRunReasonSchema.parse(notRunReason);
    return deviceImportReportLineSchema.parse({
      row: Number(row['source_row']),
      deviceId: row['device_id'],
      serialNumber:
        typeof row['serial_number'] === 'string'
          ? deviceEditUnescapeCell(row['serial_number'])
          : null,
      change: changeOf(row),
      column: null,
      submittedValue: null,
      reason: null,
      notRun:
        reason === null
          ? null
          : { reason, text: DEVICE_IMPORT_NOT_RUN_TEXTS[reason] },
      jobDisplayId:
        typeof row['linked_display_id'] === 'string'
          ? row['linked_display_id']
          : null,
      operationNumber:
        row['operation_number'] === null ||
        row['operation_number'] === undefined
          ? null
          : Number(row['operation_number']),
      outcome: operationOutcome(row['operation_status']),
    });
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
