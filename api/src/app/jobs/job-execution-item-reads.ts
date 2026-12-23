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
import type {
  JobExecutionItemLoader,
  JobExecutionItemQueryClient,
} from './job-execution-items';
import { jobVisibleSql } from './job-visibility';

/** The detail, operations page, and Reconcile of a new-model job with an item map entry (slice 10b). */

/** The detail read of `Jobs`, which keeps the slice 10a answer. */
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
  /** The device family refresh request (design 7.2). */
  refresh: Pick<EntityRefresh, 'request'>;
  /**
   * One repeatable-read snapshot of the latest-execution check and the J17 reads (review R4).
   * Production wiring supplies it. A caller that omits it runs the same checks statement by
   * statement and still rejects a handover that lands after the reads.
   */
  transaction?: <T>(
    run: (client: JobExecutionItemQueryClient) => Promise<T>,
  ) => Promise<T>;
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

/** The longest attempt loop of one read before a persistent handover answers 503 (review R4). */
const MAX_EXECUTION_ATTEMPTS = 4;

/** The frozen wire bounds of `jobOperationSchema` and the failed sample schema (review R3). */
const OUTCOME_REASON_MAX_LENGTH = 64;
const GOOGLE_REASON_MAX_LENGTH = 256;

/**
 * The latest execution of one visible job. It joins `cc.jobs` and applies the customer and
 * visibility rules, as every execution read does. The reads compare it with the execution that
 * the cache load names, so a new execution never mixes with older J17 rows (review R4).
 */
const latestExecutionSql = `SELECT e.execution_id
  FROM cc.job_executions e
  JOIN cc.jobs j ON j.job_id=e.job_id
  WHERE j.customer_id=$3 AND j.display_id=$4
    AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
  ORDER BY e.number DESC LIMIT 1`;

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
    AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}`;

/** One page of the operations (ruling 10). `j.action` replaces the pipeline join. */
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
    AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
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
      AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
      AND i.outcome=$5
    ORDER BY i.operation_number,i.field_position) s
  ORDER BY s.updated_at DESC, s.operation_number ASC LIMIT 3`;

/** One row of the Reconcile read, pinned to the verified execution snapshot (ruling 9). */
const reconcileSql = `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,d.serial_number,
  d.org_unit_path,d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
  d.requested_value,d.requested_value AS field_requested_value,
  d.observed_value,d.observed_value AS field_observed_value,
  d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
  d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
  d.updated_at,j.action
  FROM cc.job_detail_items d
  JOIN cc.jobs j ON j.job_id=d.job_id
  WHERE j.customer_id=$3 AND j.display_id=$4
    AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })} AND d.operation_number=$5
  ORDER BY d.field_position LIMIT 1`;

/**
 * One producer reason projected to the frozen wire bound (review R3). The J17 columns keep the
 * raw text; a string outside the bound keeps its longest prefix that fits, without a split
 * surrogate pair. An empty string maps to null, because both wire schemas require one character
 * or more when the value is present.
 */
function boundedReason(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/** One J17 row with its two reason columns projected to the response bounds (review R3). */
function responseRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    outcome_reason: boundedReason(
      row['outcome_reason'],
      OUTCOME_REASON_MAX_LENGTH,
    ),
    google_reason: boundedReason(
      row['google_reason'],
      GOOGLE_REASON_MAX_LENGTH,
    ),
  };
}

function countsOf(row: Record<string, unknown> | undefined): OperationCounts {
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
  private readonly transaction:
    | (<T>(
        run: (client: JobExecutionItemQueryClient) => Promise<T>,
      ) => Promise<T>)
    | undefined;

  constructor(options: JobExecutionItemReadsOptions) {
    this.database = options.database;
    this.jobs = options.jobs;
    this.loader = options.loader;
    this.refresh = options.refresh;
    this.transaction = options.transaction;
  }

  /** The detail: slice 10a answer, J17 counts, and the failed and unknown samples (ruling 8). */
  async detail(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    query: unknown = {},
  ): Promise<JobDetail> {
    const job = await this.visibleJob(session, customerId, displayId);
    for (let attempt = 1; ; attempt += 1) {
      const executionId = await this.loadExecution(
        session,
        customerId,
        displayId,
        job,
      );
      const answer = await this.jobs.detail(
        session,
        customerId,
        displayId,
        query,
      );
      const snapshot = await this.withSnapshot(async (client) => {
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        const [countRow] = await this.queryRows(client, countsSql, [
          ...this.actor(session),
          customerId,
          displayId,
        ]);
        const failed = await this.queryRows(client, samplesSql, [
          ...this.actor(session),
          customerId,
          displayId,
          'failed',
        ]);
        const unknown = await this.queryRows(client, samplesSql, [
          ...this.actor(session),
          customerId,
          displayId,
          'unknown',
        ]);
        // Without a transaction this second check catches a handover during the reads.
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        const counts = countsOf(countRow);
        return {
          counts,
          failed: failed.map(responseRow),
          unknown: unknown.map(responseRow),
        };
      });
      if (snapshot === null) {
        if (attempt >= MAX_EXECUTION_ATTEMPTS) this.executionChanged();
        continue;
      }
      return jobDetailSchema.parse({
        ...answer,
        progress: progressOf(answer.progress.total, snapshot.counts),
        latestActivity: latestActivity(
          {
            changed_at: answer.latestActivity.at,
            failed: snapshot.counts.failed,
            unknown: snapshot.counts.unknown,
          },
          snapshot.failed,
          snapshot.unknown,
          displayId,
        ),
      });
    }
  }

  /** One page of operations with the pipeline cursor, filters, and page size (ruling 10). */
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
    for (let attempt = 1; ; attempt += 1) {
      const executionId = await this.loadExecution(
        session,
        customerId,
        displayId,
        job,
      );
      const rows = await this.withSnapshot(async (client) => {
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        const pageRows = await this.queryRows(client, operationsSql, [
          ...this.actor(session),
          customerId,
          displayId,
          attention,
          numbers === undefined ? null : [...numbers],
          after?.number ?? null,
          after?.position ?? null,
          pageSize + 1,
        ]);
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        return pageRows;
      });
      if (rows === null) {
        if (attempt >= MAX_EXECUTION_ATTEMPTS) this.executionChanged();
        continue;
      }
      const page = rows.slice(0, pageSize);
      return jobOperationsPageSchema.parse({
        operations: page.map(
          (row): JobOperation => jobOperation(responseRow(row), displayId),
        ),
        nextCursor:
          rows.length > pageSize && page.length > 0
            ? operationCursor(page[page.length - 1])
            : null,
      });
    }
  }

  /** Reconcile one `unknown` operation as one `deviceSync` job for its device (ruling 9). */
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
    for (let attempt = 1; ; attempt += 1) {
      const executionId = await this.loadExecution(
        session,
        customerId,
        displayId,
        job,
      );
      const rows = await this.withSnapshot(async (client) => {
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        const row = await this.queryRows(client, reconcileSql, [
          ...this.actor(session),
          customerId,
          displayId,
          operationNumber,
        ]);
        if (
          (await this.latestExecution(
            client,
            session,
            customerId,
            displayId,
          )) !== executionId
        )
          return null;
        return row;
      });
      if (rows === null) {
        if (attempt >= MAX_EXECUTION_ATTEMPTS) this.executionChanged();
        continue;
      }
      const row = rows[0];
      if (!row) throw new NotFoundException({ reason: 'operation-not-found' });
      const operation = jobOperation(responseRow(row), displayId);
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
      // A newer execution may have started after the snapshot. Reload and re-read it before a
      // device sync starts, so the stale unknown row never triggers the refresh (review R4).
      if (
        (await this.latestExecution(
          this.database.connection,
          session,
          customerId,
          displayId,
        )) !== executionId
      ) {
        if (attempt >= MAX_EXECUTION_ATTEMPTS) this.executionChanged();
        continue;
      }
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
  }

  /** Load the latest execution and answer the execution that the cache now names. */
  private async loadExecution(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    job: Record<string, unknown>,
  ): Promise<string | null> {
    // A warm cache answers no changed batch and no execution, so read the latest execution
    // before the load. A new execution between the two reads makes the loader answer its own
    // execution; a job without an execution answers null on both.
    const before = await this.latestExecution(
      this.database.connection,
      session,
      customerId,
      displayId,
    );
    const loaded = await this.loader.load(customerId, job);
    return loaded.executionId ?? before;
  }

  /** The latest execution of the visible job, or null before the first execution. */
  private async latestExecution(
    client: JobExecutionItemQueryClient,
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<string | null> {
    const row = (
      await this.queryRows(client, latestExecutionSql, [
        ...this.actor(session),
        customerId,
        displayId,
      ])
    )[0];
    return row === undefined ? null : String(row['execution_id']);
  }

  /** One read transaction when the module wires it; otherwise the connection runs each check. */
  private withSnapshot<T>(
    run: (client: JobExecutionItemQueryClient) => Promise<T>,
  ): Promise<T> {
    if (this.transaction === undefined) return run(this.database.connection);
    return this.transaction(run);
  }

  /** A persistent execution handover refuses the answer instead of mixing two executions. */
  private executionChanged(): never {
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  }

  /** The job row of one visible job, read before the loader on every route. */
  private async visibleJob(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<Record<string, unknown>> {
    const job = (
      await this.queryRows(
        this.database.connection,
        `SELECT j.job_id,j.display_id,j.type,j.action,j.target_count,j.batch_size,
          j.customer_id,j.requested_by,j.changed_at
          FROM cc.jobs j
          WHERE j.customer_id=$3 AND j.display_id=$4 AND j.deleted_at IS NULL
            AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}`,
        [...this.actor(session), customerId, displayId],
      )
    )[0];
    if (!job) throw new NotFoundException({ reason: 'job-not-found' });
    return job;
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async queryRows(
    client: JobExecutionItemQueryClient,
    text: string,
    values: unknown[] = [],
  ) {
    try {
      return (await client.query(text, values)).rows;
    } catch (error) {
      translate(error);
    }
  }
}
