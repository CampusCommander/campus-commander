import {
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import {
  CSV_MAX_CELL_LENGTH,
  USER_IMPORT_PAGE_SIZE,
  USER_IMPORT_NOT_RUN_TEXTS,
  USER_IMPORT_WARNING_MAX_LENGTH,
  createCsvReader,
  createCsvWriter,
  matchUserEditHeaders,
  userEditColumns,
  userEditGuardCell,
  userEditHeaders,
  userEditRowWithinLimit,
  userEditUnguardCell,
  userEditUserIdAnswer,
  userImportJobOptionsSchema,
  userImportNotRunFileSchema,
  userImportPlanCancelAnswerSchema,
  userImportReceiptSchema,
  userImportRefusedRowSchema,
  userImportRejectionSchema,
  userImportReportSchema,
  userImportStepIndexSchema,
  userImportValidatedRowSchema,
  type AssetAction,
  type CsvRecord,
  type JobImportPlan,
  type SessionResponse,
  type UserAttributeCategories,
  type UserEditCellKind,
  type UserImportJobOptions,
  type UserImportNotRunFile,
  type UserImportPlanCancelAnswer,
  type UserImportPlanCancelRequest,
  type UserImportReceipt,
  type UserImportReport,
  type UserImportReportQuery,
  type UserImportReportRow,
  type UserImportReportView,
  type UserImportStepIndex,
  type UserImportSummary,
  type UserSyncState,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  importNotRunPath,
  jobConfigPath,
  stepIndexPath,
  uploadPath,
} from '@campus/job-files';
import {
  MAXIMUM_IMPORT_BYTES,
  importPlanAnswer,
  readImportJobSchema,
  storeFaultOf,
  type ImportFiles,
  type ImportsDatabase,
  type ImportsStart,
} from '../devices/device-imports';
import { jobFileVisibleSql } from '../jobs/job-visibility';
import { MAXIMUM_JOB_RESULTS_BYTES } from '../jobs/job-start';
import {
  TERMINAL_EXECUTION_STATUSES,
  maximumJobConfigBytes,
  readExecutionUserImportOutputs,
} from '../jobs/job-execution-reads';
import {
  DefiniteOrchestrationUnavailable,
  type JobCreation,
  type JobStartInput,
} from '../jobs/job-start';

/**
 * The API side of one user import validation job (user export and import design sections 4 to 11,
 * card S5-B7). `POST /api/users/imports` creates the `userImportValidate` job, streams the upload
 * into the job folder, writes its jobConfig, and starts its `job_execution` flow. The report, the
 * rejected rows file, the plan cancel, and the revalidation read the job, its job files, and its
 * plan. Execute stays closed until S5-B8.
 *
 * The upload holds names, email addresses, and attributes. No error answer, log line, or job row
 * holds a value of a user. The report reads the job files alone, so a rejected row shows the name
 * and the email of the file.
 */

/** Every validation request checks the coverage of these actions, in this order. */
export const USER_IMPORT_ACTIONS: readonly AssetAction[] = [
  'users:read',
  'users:write',
  'users:bulk-actions',
];

/** The report and the rejected rows file check this read action alone. */
export const USER_IMPORT_DOWNLOAD_ACTIONS: readonly AssetAction[] = [
  'users:read',
];

/** The job type of a validation (migration 091 holds its `cc.job_type_kinds` row). */
export const USER_IMPORT_JOB_TYPE = 'userImportValidate';

/** The import display ID of the job routes. Another prefix names no validation job. */
const importDisplayId = /^IMP-\d{3,}$/;

/** A job holds a report in these two states. A running, failed, or cancelled job holds none. */
const REPORT_STATUSES: readonly string[] = [
  'completed',
  'completed-with-errors',
];

const MAXIMUM_JOB_CONFIG_BYTES = maximumJobConfigBytes;

/** The zero plan ID that a validation without a proposed row sends to the cancel function. */
const NO_PLAN_ID = '00000000-0000-0000-0000-000000000000';

/** The fixed namespace of the name-based UUID of one repeated validation. */
const REVALIDATE_JOB_NAMESPACE = Buffer.from(
  '6e0f3f8c8d2a4d6e9a5c3b7d1f0e2a4c',
  'hex',
);

/** A repeated request waits this many turns and this long for the first jobConfig publication. */
const REPEAT_WAIT_ATTEMPTS = 40;
const REPEAT_WAIT_MILLIS = 25;

/** The answer of `cc.read_import_job` with the requester that the function names. */
export const userImportReadJobSchema = readImportJobSchema.extend({
  requestedBy: z.uuid(),
});
export type StoredUserImportJob = z.infer<typeof userImportReadJobSchema>;

/**
 * One statement reads the job, the file rule of its execution, and both scope revisions. The
 * requester compare and the report status run in the service after this read.
 */
const USER_IMPORT_VISIBLE_JOB_SQL = `WITH answer AS MATERIALIZED (
  SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text,'userImportValidate') AS result)
  SELECT answer.result AS result,
    execution.scope_revision AS execution_scope_revision,
    actor.scope_revision AS actor_scope_revision
  FROM answer
  JOIN cc.jobs j ON j.job_id=(answer.result->>'jobId')::uuid
  LEFT JOIN cc.job_executions execution
    ON execution.execution_id=(answer.result#>>'{execution,executionId}')::uuid
  LEFT JOIN cc.application_principals actor ON actor.id=$1::uuid
  WHERE ${jobFileVisibleSql({
    actor: '$1',
    version: '$2',
    execution: "(answer.result#>>'{execution,executionId}')::uuid",
  })}`;

/** The visibility read of the cancel and of the repeat, with the user validation type. */
const readUserImportJobSql =
  "SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text,'userImportValidate') AS result";

/** The plan cancel of one user validation job, with the user validation type. */
const cancelImportPlanSql =
  "SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,'userImportValidate') AS result";

/** The row of a named repeated job, deleted or alive. */
const laterJobRowSql = `SELECT j.job_id,j.display_id,j.type,j.deleted_at IS NOT NULL AS deleted
  FROM cc.jobs j WHERE j.customer_id=$1 AND j.job_id=$2`;

const sourceReasonSchema = z.strictObject({
  code: userImportRejectionSchema,
  column: z.string().min(1).max(CSV_MAX_CELL_LENGTH).nullable(),
  submittedValue: z.string().max(CSV_MAX_CELL_LENGTH).nullable(),
  reason: z.string().min(1),
});

/** One record of `batch1.json` of `readSource`: a warning or a refused row of the source pass. */
const sourceRecordSchema = z.union([
  z.strictObject({
    k: z.literal('warning'),
    row: z.number().int().min(2).nullable(),
    deviceId: z.string().min(1).max(128).nullable(),
    warning: z.string().min(1).max(USER_IMPORT_WARNING_MAX_LENGTH),
  }),
  z.strictObject({
    k: z.literal('rejected'),
    row: z.number().int().min(2),
    deviceIdCell: z.string().max(CSV_MAX_CELL_LENGTH),
    reasons: z.array(sourceReasonSchema).min(1),
    identity: z
      .strictObject({
        userName: z.string().max(CSV_MAX_CELL_LENGTH),
        primaryEmail: z.string().max(CSV_MAX_CELL_LENGTH),
      })
      .optional(),
  }),
]);
type SourceRecordValue = z.infer<typeof sourceRecordSchema>;

/** One batchResults file of `validateRows`, as the step wrote it. */
export const validateBatchSchema = z.object({
  success: z.array(z.record(z.string(), userImportValidatedRowSchema)),
  failure: z.array(z.record(z.string(), userImportRefusedRowSchema)),
});
export type ValidateBatchValue = z.infer<typeof validateBatchSchema>;

interface MergedEntry {
  row: number | null;
  make: () => UserImportReportRow;
}

interface BatchRange {
  batch: number;
  count: number;
  lo: number;
  hi: number;
}

interface UploadCsvMapping {
  indexOf: (number | undefined)[];
  kindAt: (UserEditCellKind | undefined)[];
}

interface OpenUploadCsv {
  iterator: AsyncIterator<Buffer>;
  decoder: InstanceType<typeof TextDecoder>;
  reader: ReturnType<typeof createCsvReader>;
  pending: CsvRecord[];
  ended: boolean;
  mapping: UploadCsvMapping;
}

interface LaterJobRow {
  jobId: string;
  displayId: string;
  type: string;
  deleted: boolean;
}

/** The name-based UUID (version 5) of one repeated validation under one fixed namespace. */
export function userImportRevalidateJobId(jobId: string): string {
  const normalized = jobId.toLowerCase();
  if (!z.uuid().safeParse(normalized).success)
    throw new Error('The repeated validation needs a job UUID.');
  const hash = createHash('sha1')
    .update(REVALIDATE_JOB_NAMESPACE)
    .update(Buffer.from(normalized, 'utf8'))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The report row of one refused source record, with the cells of the file alone. */
function sourceRejectedRow(
  record: Extract<SourceRecordValue, { k: 'rejected' }>,
): UserImportReportRow {
  const answer = userEditUserIdAnswer(record.deviceIdCell);
  return {
    row: record.row,
    userId: answer.answer === 'user' ? answer.userId : null,
    userName: record.identity?.userName ?? null,
    primaryEmail: record.identity?.primaryEmail ?? null,
    googleRole: null,
    changes: [],
    reasons: record.reasons.map(({ code, column, submittedValue, reason }) => ({
      code,
      column,
      submittedValue,
      text: reason,
    })),
    warnings: [],
    notRun: null,
  };
}

/** The report row of one source warning. */
function sourceWarningRow(
  record: Extract<SourceRecordValue, { k: 'warning' }>,
): UserImportReportRow {
  return {
    row: record.row,
    userId: record.deviceId,
    userName: null,
    primaryEmail: null,
    googleRole: null,
    changes: [],
    reasons: [],
    warnings: [record.warning],
    notRun: null,
  };
}

/** The ordering key of one row: the header row stands before every data row. */
function rowKey(row: number | null): number {
  return row === null ? Number.NEGATIVE_INFINITY : row;
}

export class UserImports {
  private readonly database: ImportsDatabase;
  private readonly files: ImportFiles;
  private readonly start: ImportsStart;
  private readonly clock: () => number;

  constructor(
    database: ImportsDatabase,
    files: ImportFiles,
    start: ImportsStart,
    clock: () => number = () => Date.now(),
  ) {
    this.database = database;
    this.files = files;
    this.start = start;
    this.clock = clock;
  }

  /**
   * Create the job row, stream the upload to `{jobId}/upload.csv`, and start the flow (scope item
   * 1). The row comes first, so a refused person writes no file. A store fault removes the
   * accepted row and answers 503 `storage-unavailable`. A definite start refusal removes it too.
   * An uncertain start keeps the row.
   */
  async upload(
    session: SessionResponse,
    current: UserSyncState,
    input: { mode: string; name: string },
    categories: UserAttributeCategories,
    body: AsyncIterable<Buffer>,
    correlationId: string,
  ): Promise<UserImportReceipt> {
    const source = {
      type: 'csv' as const,
      name: input.name,
      sizeBytes: null as number | null,
    };
    const start = this.startInput(
      session,
      current,
      input.mode,
      source,
      categories,
      correlationId,
    );
    const creation = await this.start.create(this.database.connection, start);
    let sizeBytes: number;
    try {
      const written = await this.files.write(
        uploadPath(creation.jobId),
        body,
        MAXIMUM_IMPORT_BYTES,
      );
      sizeBytes = written.sizeBytes;
    } catch {
      await this.abandon(
        creation.jobId,
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
      );
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    }
    await this.launchJob(
      creation,
      {
        ...start,
        options: {
          ...start.options,
          source: {
            ...source,
            path: uploadPath(creation.jobId),
            sizeBytes,
          },
        },
      },
      session,
      current,
    );
    return userImportReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      status: 'accepted',
      mode: input.mode,
      name: input.name,
      sizeBytes,
    });
  }

  /** One view and page of the report of a completed validation (scope item 2). */
  async report(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    query: UserImportReportQuery,
  ): Promise<UserImportReport> {
    const visible = await this.visibleJob(session, current, displayId);
    this.checkScope(
      session,
      visible.job,
      visible.executionRevision,
      visible.actorRevision,
    );
    const ready = this.readyExecution(visible.job);
    const outputs = await this.outputsOf(
      visible.job.jobId,
      ready.executionId,
      ready.status,
    );
    if (outputs.counts === null)
      throw storeFaultOf(new Error('The results file holds no counts.'));
    const counts = outputs.counts;
    const summary = outputs.summary;
    const plan: JobImportPlan | null =
      counts.proposed > 0
        ? await importPlanAnswer(
            this.database.connection,
            this.clock,
            visible.job.plan,
          )
        : null;
    const notRun =
      query.view === 'not-run' ? await this.notRunRowsOf(visible.job) : null;
    const total =
      query.view === 'not-run'
        ? (notRun?.rows.length ?? 0)
        : this.viewTotal(
            query.view,
            counts.rejected,
            outputs.warnings,
            summary,
          );
    const pageCount = Math.max(1, Math.ceil(total / USER_IMPORT_PAGE_SIZE));
    const page = Math.min(query.page, pageCount - 1);
    const offset = page * USER_IMPORT_PAGE_SIZE;
    const rows =
      query.view === 'not-run'
        ? notRun === null
          ? []
          : await this.notRunPage(
              visible.job.jobId,
              ready.executionId,
              notRun,
              offset,
            )
        : await this.pageRows(
            visible.job.jobId,
            ready.executionId,
            query.view,
            offset,
            total,
            summary,
          );
    const parsed = userImportReportSchema.safeParse({
      jobId: visible.job.jobId,
      displayId: visible.job.displayId,
      view: query.view,
      page,
      pageCount,
      total,
      rows,
      counts,
      refresh: outputs.refresh,
      summary,
      plan,
    });
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data;
  }

  /** The rejected rows file of a completed validation (scope item 3). */
  async rejected(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
  ): Promise<{ name: string; chunks: AsyncIterable<Buffer> }> {
    const visible = await this.visibleJob(session, current, displayId);
    this.checkScope(
      session,
      visible.job,
      visible.executionRevision,
      visible.actorRevision,
    );
    const ready = this.readyExecution(visible.job);
    const outputs = await this.outputsOf(
      visible.job.jobId,
      ready.executionId,
      ready.status,
    );
    if (outputs.counts === null)
      throw storeFaultOf(new Error('The results file holds no counts.'));
    const options = await this.optionsOf(visible.job.jobId);
    const index = await this.stepIndex(visible.job.jobId, ready.executionId);
    const source = await this.openUploadCsv(options);
    const csv = this.rejectedCsv(
      visible.job.jobId,
      ready.executionId,
      index,
      options,
      outputs.counts.rejected,
      source,
    );
    const first = await csv.next();
    return {
      name: `user-import-${visible.job.displayId}-rejected.csv`,
      chunks: this.chunksFrom(csv, first),
    };
  }

  /** Cancel the open plan of the requester (scope item 4). Nothing runs. */
  async cancel(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    input: UserImportPlanCancelRequest,
  ): Promise<UserImportPlanCancelAnswer> {
    const job = await this.readJob(session, current, displayId);
    if (job.requestedBy !== session.identity.id)
      throw new NotFoundException({ reason: 'job-not-found' });
    let planId = input.planId;
    const execution = job.execution;
    if (execution !== null && REPORT_STATUSES.includes(execution.status)) {
      const outputs = await this.outputsOf(
        job.jobId,
        execution.executionId,
        execution.status,
      );
      if (outputs.counts === null || outputs.counts.proposed === 0)
        planId = NO_PLAN_ID;
    }
    let result: Record<string, unknown> | undefined;
    try {
      result = (
        await this.database.connection.query(cancelImportPlanSql, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          job.jobId,
          planId,
          input.planRevision,
        ])
      ).rows[0]?.['result'] as Record<string, unknown> | undefined;
    } catch (error) {
      throw storeFaultOf(error);
    }
    if (!result)
      throw storeFaultOf(new Error('The plan cancel gave no answer.'));
    return await this.cancelAnswer(result);
  }

  /**
   * Validate the stored upload of a named job again (scope item 5). Only the requester reaches
   * the stored upload. The new job takes the name-based UUID of the named job, so two requests
   * at one time make one row and one start.
   */
  async revalidate(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    categories: () => Promise<UserAttributeCategories>,
    correlationId: string,
  ): Promise<UserImportReceipt> {
    const job = await this.readJob(session, current, displayId);
    if (job.requestedBy !== session.identity.id)
      throw new NotFoundException({ reason: 'job-not-found' });
    const execution = job.execution;
    if (
      execution === null ||
      !TERMINAL_EXECUTION_STATUSES.has(execution.status)
    )
      throw new ConflictException({ reason: 'validation-running' });
    const stored = await this.optionsOf(job.jobId);
    const derivedId = userImportRevalidateJobId(job.jobId);
    const existing = await this.laterJob(current.customerId, derivedId);
    if (existing !== null)
      return await this.waitForExistingReceipt(current.customerId, existing);
    let present: boolean;
    try {
      present = await this.files.exists(stored.source.path);
    } catch (error) {
      throw storeFaultOf(error);
    }
    if (!present) throw new GoneException({ reason: 'source-expired' });
    const readCategories = await categories();
    const start: JobStartInput = {
      ...this.startInput(
        session,
        current,
        stored.mode,
        {
          type: 'csv' as const,
          path: stored.source.path,
          name: stored.source.name,
          sizeBytes: stored.source.sizeBytes,
        },
        readCategories,
        correlationId,
      ),
      jobId: derivedId,
    };
    let creation: JobCreation;
    try {
      creation = await this.start.create(this.database.connection, start);
    } catch (error) {
      const fault = error instanceof HttpException ? error.cause : error;
      const code =
        typeof fault === 'object' && fault !== null
          ? (fault as { code?: unknown }).code
          : undefined;
      if (code === '23505') {
        const raced = await this.laterJob(current.customerId, derivedId);
        if (raced === null)
          throw new GoneException({ reason: 'source-expired' });
        return await this.waitForExistingReceipt(current.customerId, raced);
      }
      throw error;
    }
    await this.launchJob(creation, start, session, current);
    return userImportReceiptSchema.parse({
      jobId: creation.jobId,
      displayId: creation.displayId,
      status: 'accepted',
      mode: stored.mode,
      name: stored.source.name,
      sizeBytes: stored.source.sizeBytes,
    });
  }

  /** The one start input of the upload and of the repeat. The job data stays empty. */
  private startInput(
    session: SessionResponse,
    current: UserSyncState,
    mode: string,
    source: Readonly<Record<string, unknown>>,
    categories: UserAttributeCategories,
    correlationId: string,
  ): JobStartInput {
    return {
      session,
      customerId: current.customerId,
      type: USER_IMPORT_JOB_TYPE,
      options: {
        mode,
        source,
        categories: categories.categories,
      },
      data: { users: [] },
      targetCount: null,
      action: mode,
      targetOrgUnitPaths: null,
      correlationId,
    };
  }

  /** Write the jobConfig and start the flow. A definite refusal removes the row. */
  private async launchJob(
    creation: JobCreation,
    start: JobStartInput,
    session: SessionResponse,
    current: UserSyncState,
  ): Promise<void> {
    try {
      await this.start.launch(creation, start);
    } catch (error) {
      if (error instanceof DefiniteOrchestrationUnavailable)
        await this.abandon(
          creation.jobId,
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
        );
      throw error;
    }
  }

  /** Remove the accepted row of a definite start refusal or of a store fault. */
  private async abandon(
    jobId: string,
    actorId: string,
    permissionVersion: number,
    customerId: string,
  ): Promise<void> {
    try {
      await this.database.connection.query(
        'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
        [actorId, permissionVersion, customerId, jobId],
      );
    } catch {
      // The start fault is the answer. A kept row still names the job that failed to start.
    }
  }

  /** The job, the file rule, and both scope revisions in one statement. */
  private async visibleJob(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
  ): Promise<{
    job: StoredUserImportJob;
    executionRevision: number | null;
    actorRevision: number | null;
  }> {
    if (!importDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    let row: Record<string, unknown> | undefined;
    try {
      row = (
        await this.database.connection.query(USER_IMPORT_VISIBLE_JOB_SQL, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          displayId,
        ])
      ).rows[0];
    } catch (error) {
      throw storeFaultOf(error);
    }
    const raw = row?.['result'];
    if (raw === null || raw === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const parsed = userImportReadJobSchema.safeParse(raw);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    const revision = (value: unknown): number | null =>
      value === null || value === undefined ? null : Number(value);
    return {
      job: parsed.data,
      executionRevision: revision(row?.['execution_scope_revision']),
      actorRevision: revision(row?.['actor_scope_revision']),
    };
  }

  /** The read of the cancel and of the repeat: a visible job of the user validation type. */
  private async readJob(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
  ): Promise<StoredUserImportJob> {
    if (!importDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    let raw: unknown;
    try {
      raw = (
        await this.database.connection.query(readUserImportJobSql, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          displayId,
        ])
      ).rows[0]?.['result'];
    } catch (error) {
      throw storeFaultOf(error);
    }
    if (raw === null || raw === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const parsed = userImportReadJobSchema.safeParse(raw);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data;
  }

  /**
   * The requester alone compares the scope revision of the execution, while the plan state is
   * not `executed`. Another person never reaches the compare.
   */
  private checkScope(
    session: SessionResponse,
    job: StoredUserImportJob,
    executionRevision: number | null,
    actorRevision: number | null,
  ): void {
    if (job.requestedBy !== session.identity.id) return;
    if (job.plan?.state === 'executed') return;
    // A job without an execution answers report-not-ready in readyExecution.
    if (job.execution === null) return;
    if (
      executionRevision === null ||
      actorRevision === null ||
      executionRevision !== actorRevision
    )
      throw new ConflictException({ reason: 'scope-changed' });
  }

  /** The execution of a report view, or 409 `report-not-ready` with its status. */
  private readyExecution(job: StoredUserImportJob): {
    status: string;
    executionId: string;
  } {
    const status = job.execution?.status ?? 'accepted';
    if (!job.execution || !REPORT_STATUSES.includes(status))
      throw new ConflictException({ reason: 'report-not-ready', status });
    return { status, executionId: job.execution.executionId };
  }

  /** The `outputs` block of one completed execution. */
  private async outputsOf(jobId: string, executionId: string, status: string) {
    try {
      const outputs = await readExecutionUserImportOutputs(
        this.files,
        jobId,
        executionId,
        status,
      );
      if (outputs === null)
        throw new Error('The results file holds no outputs.');
      return outputs;
    } catch (error) {
      throw storeFaultOf(error);
    }
  }

  /** The options of one job, parsed against `userImportJobOptionsSchema`. */
  private async optionsOf(jobId: string): Promise<UserImportJobOptions> {
    let config: unknown;
    try {
      config = await this.files.readJson(
        jobConfigPath(jobId),
        MAXIMUM_JOB_CONFIG_BYTES,
      );
    } catch (error) {
      throw storeFaultOf(error);
    }
    const parsed = z
      .object({ options: userImportJobOptionsSchema })
      .safeParse(config);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data.options;
  }

  /** The total entries of one view. */
  private viewTotal(
    view: UserImportReportView,
    rejected: number,
    warnings: number,
    summary: UserImportSummary,
  ): number {
    switch (view) {
      case 'proposed':
        return summary.changes;
      case 'rejected':
        return rejected;
      case 'warnings':
        return warnings;
      case 'not-run':
        return 0;
    }
  }

  /** The rows of one page of one view. */
  private async pageRows(
    jobId: string,
    executionId: string,
    view: Exclude<UserImportReportView, 'not-run'>,
    offset: number,
    total: number,
    summary: UserImportSummary,
  ): Promise<UserImportReportRow[]> {
    const index = await this.stepIndex(jobId, executionId);
    const expected = Math.min(USER_IMPORT_PAGE_SIZE, total - offset);
    if (view === 'proposed') {
      const rows = await this.proposedPage(
        jobId,
        executionId,
        index,
        offset,
        total,
        summary,
      );
      const changes = rows.reduce((sum, row) => sum + row.changes.length, 0);
      if (changes !== expected)
        throw storeFaultOf(
          new Error('The proposed rows do not match the results.'),
        );
      return rows;
    }
    const indexed = index.batches.reduce((sum, batch) => sum + batch[view], 0);
    if (indexed > total)
      throw storeFaultOf(
        new Error('The report index outruns the results file.'),
      );
    const window = { offset, limit: USER_IMPORT_PAGE_SIZE };
    const rows: UserImportReportRow[] = [];
    const entries =
      view === 'rejected'
        ? this.rejectedEntries(jobId, executionId, index, window)
        : this.warningEntries(jobId, executionId, index, window);
    try {
      for await (const row of entries) rows.push(row);
    } finally {
      await entries.return(undefined);
    }
    if (rows.length !== expected)
      throw storeFaultOf(
        new Error('The report page rows do not match the results.'),
      );
    return rows;
  }

  /** The `importNotRun.json` of an executed plan, through the change job of the plan. */
  private async notRunRowsOf(
    job: StoredUserImportJob,
  ): Promise<UserImportNotRunFile | null> {
    if (job.plan?.state !== 'executed' || job.applyJob == null) return null;
    return await this.readJsonFile(
      importNotRunPath(job.applyJob.jobId),
      userImportNotRunFileSchema,
    );
  }

  /**
   * One page of the `not-run` view. The file names each row's place and reason alone, so the page
   * opens the validation files of its own rows alone and gives the validated values with the fixed
   * reason text (card S5-B8 scope 5).
   */
  private async notRunPage(
    jobId: string,
    executionId: string,
    file: UserImportNotRunFile,
    offset: number,
  ): Promise<UserImportReportRow[]> {
    const picked = file.rows.slice(offset, offset + USER_IMPORT_PAGE_SIZE);
    if (picked.length === 0) return [];
    const batches = [...new Set(picked.map((entry) => entry.batch))];
    const validatedByBatch = new Map<
      number,
      Map<
        number,
        { userId: string; value: z.infer<typeof userImportValidatedRowSchema> }
      >
    >();
    for (const batch of batches) {
      const batchValue = await this.validateBatchOf(jobId, executionId, batch);
      const byRow = new Map<
        number,
        { userId: string; value: z.infer<typeof userImportValidatedRowSchema> }
      >();
      for (const item of batchValue.success) {
        for (const [userId, value] of Object.entries(item)) {
          byRow.set(value.row, { userId, value });
        }
      }
      validatedByBatch.set(batch, byRow);
    }
    return picked.map((entry) => {
      const found = validatedByBatch.get(entry.batch)?.get(entry.row);
      if (found === undefined)
        throw storeFaultOf(
          new Error('The not-run file names a row without a validated value.'),
        );
      const { userId, value } = found;
      return {
        row: value.row,
        userId,
        userName: value.userName,
        primaryEmail: value.primaryEmail,
        googleRole: value.googleRole,
        changes: value.changes,
        reasons: [],
        warnings: [],
        notRun: {
          reason: entry.reason,
          text: USER_IMPORT_NOT_RUN_TEXTS[entry.reason],
        },
      };
    });
  }

  /** The `validateRows` step index, with each batch and its first row. */
  private async stepIndex(
    jobId: string,
    executionId: string,
  ): Promise<UserImportStepIndex> {
    return await this.readJsonFile(
      stepIndexPath(jobId, executionId, 'validateRows'),
      userImportStepIndexSchema,
    );
  }

  /** One batchResults file of `validateRows`. */
  private async validateBatchOf(
    jobId: string,
    executionId: string,
    batch: number,
  ): Promise<ValidateBatchValue> {
    return await this.readJsonFile(
      batchResultsPath(jobId, executionId, 'validateRows', batch),
      validateBatchSchema,
    );
  }

  /** A JSON job file, with a store fault mapped to 503 `job-store-unavailable`. */
  private async readJsonFile<T>(
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T> {
    let value: unknown;
    try {
      value = await this.files.readJson(path, MAXIMUM_JOB_RESULTS_BYTES);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data;
  }

  /** The streamed records of `batch1.json` of `readSource`, one line in memory. */
  private async *sourceRecords(
    jobId: string,
    executionId: string,
  ): AsyncGenerator<SourceRecordValue> {
    const path = batchPath(jobId, executionId, 'readSource', 1);
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await this.files.openRead(path);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const iterator = stream[Symbol.asyncIterator]();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    const parse = (line: string): SourceRecordValue | null => {
      const text = line.trim();
      if (text === '' || text === '[' || text === ']') return null;
      let value: unknown;
      try {
        value = JSON.parse(text.startsWith(',') ? text.slice(1) : text);
      } catch (error) {
        throw storeFaultOf(error);
      }
      const parsed = sourceRecordSchema.safeParse(value);
      if (!parsed.success) throw storeFaultOf(parsed.error);
      return parsed.data;
    };
    const decode = (chunk: Uint8Array | undefined): string => {
      try {
        return chunk === undefined
          ? decoder.decode()
          : decoder.decode(chunk, { stream: true });
      } catch (error) {
        throw storeFaultOf(error);
      }
    };
    try {
      while (true) {
        let chunk: IteratorResult<Buffer>;
        try {
          chunk = await iterator.next();
        } catch (error) {
          throw storeFaultOf(error);
        }
        if (chunk.done === true) break;
        buffer += decode(chunk.value);
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          const record = parse(line);
          if (record !== null) yield record;
          index = buffer.indexOf('\n');
        }
      }
      buffer += decode(undefined);
      for (const line of buffer.split('\n')) {
        const record = parse(line);
        if (record !== null) yield record;
      }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw storeFaultOf(error);
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // The underlying stream is already closed or failing.
      }
    }
  }

  /** The rows of the proposed view: pages by change, in source row and change order. */
  private async proposedPage(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
    offset: number,
    total: number,
    summary: UserImportSummary,
  ): Promise<UserImportReportRow[]> {
    const indexed = index.batches.reduce(
      (sum, batch) => sum + batch.changes,
      0,
    );
    if (indexed !== summary.changes)
      throw storeFaultOf(
        new Error('The index of the report differs from the summary.'),
      );
    const rows: UserImportReportRow[] = [];
    let seen = 0;
    let picked = 0;
    for (let batch = 0; batch < index.batches.length; batch++) {
      if (picked >= USER_IMPORT_PAGE_SIZE) break;
      const entry = index.batches[batch];
      if (entry.changes === 0) continue;
      if (seen + entry.changes <= offset) {
        seen += entry.changes;
        continue;
      }
      const file = await this.validateBatchOf(jobId, executionId, batch);
      let read = 0;
      let stop = false;
      for (const item of file.success) {
        for (const [userId, value] of Object.entries(item)) {
          for (const change of value.changes) {
            read += 1;
            if (seen < offset) {
              seen += 1;
              continue;
            }
            if (picked >= USER_IMPORT_PAGE_SIZE) {
              stop = true;
              break;
            }
            const last = rows.at(-1);
            if (
              last !== undefined &&
              last.row === value.row &&
              last.userId === userId &&
              last.reasons.length === 0 &&
              last.warnings.length === 0 &&
              last.notRun === null
            ) {
              last.changes.push(change);
            } else {
              rows.push({
                row: value.row,
                userId,
                userName: value.userName,
                primaryEmail: value.primaryEmail,
                googleRole: value.googleRole,
                changes: [change],
                reasons: [],
                warnings: [],
                notRun: null,
              });
            }
            picked += 1;
            seen += 1;
          }
          if (stop) break;
        }
        if (stop) break;
      }
      if (!stop && read !== entry.changes)
        throw storeFaultOf(
          new Error('The batch of the report differs from the index.'),
        );
    }
    if (picked < Math.min(USER_IMPORT_PAGE_SIZE, total - offset))
      throw storeFaultOf(
        new Error('The proposed rows differ from the summary.'),
      );
    return rows;
  }

  /** The rows of the rejected view: pages by row, merged by row number. */
  private rejectedEntries(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
    window?: { offset: number; limit: number },
  ): AsyncGenerator<UserImportReportRow> {
    return this.mergedRows(
      jobId,
      executionId,
      index,
      'rejected',
      async (batch, expected) => {
        const file = await this.validateBatchOf(jobId, executionId, batch);
        const entries: {
          row: number;
          userId: string;
          value: z.infer<typeof userImportRefusedRowSchema>;
        }[] = [];
        for (const item of file.failure)
          for (const [userId, value] of Object.entries(item))
            entries.push({ row: value.row, userId, value });
        entries.sort((left, right) => left.row - right.row);
        if (entries.length !== expected)
          throw storeFaultOf(
            new Error('The rejected rows of the batch differ from the index.'),
          );
        return entries.map(
          ({ row, userId, value }): MergedEntry => ({
            row,
            make: () => ({
              row,
              userId,
              userName: value.userName,
              primaryEmail: value.primaryEmail,
              googleRole: null,
              changes: [],
              reasons: value.reasons,
              warnings: [],
              notRun: null,
            }),
          }),
        );
      },
      (record) =>
        record.k === 'rejected'
          ? { row: record.row, make: () => sourceRejectedRow(record) }
          : null,
      window,
    );
  }

  /** The rows of the warnings view: pages by warning, merged by row number. */
  private warningEntries(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
    window?: { offset: number; limit: number },
  ): AsyncGenerator<UserImportReportRow> {
    return this.mergedRows(
      jobId,
      executionId,
      index,
      'warnings',
      async (batch, expected) => {
        const file = await this.validateBatchOf(jobId, executionId, batch);
        const entries: {
          row: number;
          userId: string;
          userName: string | null;
          primaryEmail: string;
          googleRole: UserImportReportRow['googleRole'];
          warning: string;
        }[] = [];
        for (const item of file.success)
          for (const [userId, value] of Object.entries(item))
            for (const warning of value.warnings)
              entries.push({
                row: value.row,
                userId,
                userName: value.userName,
                primaryEmail: value.primaryEmail,
                googleRole: value.googleRole,
                warning,
              });
        entries.sort((left, right) => left.row - right.row);
        if (entries.length !== expected)
          throw storeFaultOf(
            new Error('The warnings of the batch differ from the index.'),
          );
        return entries.map(
          (entry): MergedEntry => ({
            row: entry.row,
            make: () => ({
              row: entry.row,
              userId: entry.userId,
              userName: entry.userName,
              primaryEmail: entry.primaryEmail,
              googleRole: entry.googleRole,
              changes: [],
              reasons: [],
              warnings: [entry.warning],
              notRun: null,
            }),
          }),
        );
      },
      (record) =>
        record.k === 'warning'
          ? { row: record.row, make: () => sourceWarningRow(record) }
          : null,
      window,
    );
  }

  /** The batch ranges of one count kind in the step index. */
  private batchRanges(
    index: UserImportStepIndex,
    kind: 'rejected' | 'warnings',
  ): BatchRange[] {
    const ranges: BatchRange[] = [];
    for (let batch = 0; batch < index.batches.length; batch++) {
      const entry = index.batches[batch];
      const count = kind === 'rejected' ? entry.rejected : entry.warnings;
      if (count === 0) continue;
      const lo = entry.firstRow;
      if (lo === null)
        throw storeFaultOf(
          new Error('The report index has a batch without a row.'),
        );
      let hi = Number.POSITIVE_INFINITY;
      for (let next = batch + 1; next < index.batches.length; next++) {
        const row = index.batches[next].firstRow;
        if (row !== null) {
          hi = row;
          break;
        }
      }
      if (hi <= lo)
        throw storeFaultOf(new Error('The report index is out of order.'));
      ranges.push({ batch, count, lo, hi });
    }
    return ranges;
  }

  /**
   * Stream one merged view in row order: the source records of `batch1.json` and the batch
   * results of `validateRows`. A batch wholly before the page is skipped without opening its
   * file, and at most one batch file stands in memory.
   */
  private async *mergedRows(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
    kind: 'rejected' | 'warnings',
    openBatch: (batch: number, expected: number) => Promise<MergedEntry[]>,
    sourceEntry: (record: SourceRecordValue) => MergedEntry | null,
    window?: { offset: number; limit: number },
  ): AsyncGenerator<UserImportReportRow> {
    const ranges = this.batchRanges(index, kind);
    const sourceIterator = this.sourceEntriesOf(
      jobId,
      executionId,
      sourceEntry,
    );
    try {
      const first = await sourceIterator.next();
      let pending: MergedEntry | null =
        first.done === true ? null : first.value;
      let position = 0;
      let picked = 0;
      let batchIndex = 0;
      let batchEntries: MergedEntry[] | null = null;
      let batchAt = 0;
      const wanted = (): boolean =>
        window === undefined ||
        (position >= window.offset && picked < window.limit);
      const emit = function* (
        entry: MergedEntry,
      ): Generator<UserImportReportRow> {
        if (wanted()) {
          picked += 1;
          position += 1;
          yield entry.make();
        } else {
          position += 1;
        }
      };
      const batchBeforePage = (count: number): boolean =>
        window !== undefined && position + count <= window.offset;
      while (true) {
        if (window !== undefined && picked >= window.limit) return;
        const range = ranges[batchIndex];
        if (range === undefined) {
          if (pending === null) return;
          yield* emit(pending);
          const next = await sourceIterator.next();
          pending = next.done === true ? null : next.value;
          continue;
        }
        if (pending === null) {
          if (batchBeforePage(range.count)) {
            position += range.count;
            batchIndex += 1;
            continue;
          }
          batchEntries = await openBatch(range.batch, range.count);
          batchAt = 0;
          while (batchAt < batchEntries.length) {
            if (window !== undefined && picked >= window.limit) return;
            yield* emit(batchEntries[batchAt]);
            batchAt += 1;
          }
          batchEntries = null;
          batchAt = 0;
          batchIndex += 1;
          continue;
        }
        const pendingKey = rowKey(pending.row);
        if (pendingKey < range.lo) {
          yield* emit(pending);
          const next = await sourceIterator.next();
          pending = next.done === true ? null : next.value;
          continue;
        }
        if (pendingKey >= range.hi) {
          if (batchBeforePage(range.count)) {
            position += range.count;
            batchIndex += 1;
            continue;
          }
          batchEntries = await openBatch(range.batch, range.count);
          batchAt = 0;
          while (batchAt < batchEntries.length) {
            if (window !== undefined && picked >= window.limit) return;
            yield* emit(batchEntries[batchAt]);
            batchAt += 1;
          }
          batchEntries = null;
          batchAt = 0;
          batchIndex += 1;
          continue;
        }
        // The source record stands inside the row range of the batch. Skip a page whose
        // end is before the window without opening the batch file: each earlier batch
        // contributes at most one source entry inside this range.
        if (window !== undefined) {
          const gap = window.offset - (position + range.count);
          if (gap > 0) {
            let discarded = 0;
            while (
              discarded < gap &&
              pending !== null &&
              rowKey(pending.row) < range.hi
            ) {
              const next = await sourceIterator.next();
              pending = next.done === true ? null : next.value;
              discarded += 1;
            }
            position += discarded;
            if (pending === null || rowKey(pending.row) >= range.hi) {
              position += range.count;
              batchIndex += 1;
              continue;
            }
          }
        }
        batchEntries = await openBatch(range.batch, range.count);
        batchAt = 0;
        while (true) {
          if (window !== undefined && picked >= window.limit) return;
          const entry = batchEntries[batchAt] ?? null;
          const sourceHere =
            pending !== null && rowKey(pending.row) < range.hi ? pending : null;
          if (entry === null && sourceHere === null) break;
          const takeEntry =
            entry !== null &&
            (sourceHere === null || Number(entry.row) < rowKey(sourceHere.row));
          if (takeEntry) {
            yield* emit(entry as MergedEntry);
            batchAt += 1;
          } else {
            yield* emit(sourceHere as MergedEntry);
            const next = await sourceIterator.next();
            pending = next.done === true ? null : next.value;
            if (pending === null) continue;
          }
        }
        // If the source stands at or above `range.hi`, the batch is done.
        if (pending !== null && rowKey(pending.row) < range.hi) continue;
        batchEntries = null;
        batchAt = 0;
        batchIndex += 1;
      }
    } finally {
      try {
        await sourceIterator.return(undefined);
      } catch {
        // The source stream is already closed or failing.
      }
    }
  }

  /** The source records of `batch1.json` that one view shows, in file order. */
  private async *sourceEntriesOf(
    jobId: string,
    executionId: string,
    sourceEntry: (record: SourceRecordValue) => MergedEntry | null,
  ): AsyncGenerator<MergedEntry> {
    const records = this.sourceRecords(jobId, executionId);
    try {
      while (true) {
        const next = await records.next();
        if (next.done === true) break;
        const entry = sourceEntry(next.value);
        if (entry !== null) yield entry;
      }
    } finally {
      try {
        await records.return(undefined);
      } catch {
        // The stream is already closed or failing.
      }
    }
  }

  /** Open the stored upload and validate its header before the route commits its answer. */
  private async openUploadCsv(
    options: UserImportJobOptions,
  ): Promise<OpenUploadCsv> {
    const columns = userEditColumns(options.categories);
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await this.files.openRead(options.source.path);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const iterator = stream[Symbol.asyncIterator]();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const reader = createCsvReader();
    const decode = (chunk: Uint8Array | undefined): string => {
      try {
        return chunk === undefined
          ? decoder.decode()
          : decoder.decode(chunk, { stream: true });
      } catch (error) {
        throw storeFaultOf(error);
      }
    };
    try {
      let records: CsvRecord[] = [];
      let ended = false;
      while (records.length === 0) {
        const step = await iterator.next();
        if (step.done === true) {
          records = [...reader.push(decode(undefined)), ...reader.end()];
          ended = true;
          break;
        }
        records = reader.push(decode(step.value));
      }
      if (records.length === 0)
        throw storeFaultOf(new Error('The stored upload has no header row.'));
      const header = records[0];
      const match = matchUserEditHeaders(header.cells, columns, options.mode);
      if (!match.ok)
        throw storeFaultOf(new Error('The stored upload header is invalid.'));
      const fixed = new Map<string, number>(
        match.match.columns.map(({ key, index }) => [key, index] as const),
      );
      const attributes = new Map<
        string,
        { index: number; attribute: (typeof columns)[number]['attribute'] }
      >(
        match.match.attributes.map(
          ({ key, index, attribute }) => [key, { index, attribute }] as const,
        ),
      );
      const kindOf = new Map<string, UserEditCellKind>(
        columns.map(({ key, kind }) => [key, kind] as const),
      );
      const indexOf = columns.map(({ key, attribute }) =>
        attribute === null ? fixed.get(key) : attributes.get(key)?.index,
      );
      const kindAt: (UserEditCellKind | undefined)[] = [];
      for (const { key, index } of match.match.columns)
        kindAt[index] = kindOf.get(key) ?? 'text';
      for (const { key, index, attribute } of match.match.attributes)
        kindAt[index] =
          attribute === null ? 'text' : (kindOf.get(key) ?? 'text');
      return {
        iterator,
        decoder,
        reader,
        pending: records.slice(1),
        ended,
        mapping: { indexOf, kindAt },
      };
    } catch (error) {
      try {
        await iterator.return?.();
      } catch {
        // The upload stream is already closed or failing.
      }
      if (error instanceof ServiceUnavailableException) throw error;
      throw storeFaultOf(error);
    }
  }

  /** Yield the primed first chunk and close the CSV generator when the consumer stops. */
  private async *chunksFrom(
    csv: AsyncGenerator<Buffer>,
    first: IteratorResult<Buffer>,
  ): AsyncGenerator<Buffer> {
    try {
      if (first.done !== true) yield first.value;
      while (true) {
        const next = await csv.next();
        if (next.done === true) break;
        yield next.value;
      }
    } finally {
      try {
        await csv.return(undefined);
      } catch {
        // The CSV generator is already closed or failing.
      }
    }
  }

  /** The rejected rows file: header from the job categories, one record at a time. */
  private async *rejectedCsv(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
    options: UserImportJobOptions,
    total: number,
    source: OpenUploadCsv,
  ): AsyncGenerator<Buffer> {
    const columns = userEditColumns(options.categories);
    const headers = userEditHeaders(options.categories, ['Row', 'Reason']);
    const limitColumns = [
      ...columns.map(({ kind, attribute }) => ({ kind, attribute })),
      { kind: 'text' as const, attribute: null },
      { kind: 'text' as const, attribute: null },
    ];
    const limitKinds: UserEditCellKind[] = limitColumns.map(({ kind }) => kind);
    const writer = createCsvWriter();
    const decode = (chunk: Uint8Array | undefined): string => {
      try {
        return chunk === undefined
          ? source.decoder.decode()
          : source.decoder.decode(chunk, { stream: true });
      } catch (error) {
        throw storeFaultOf(error);
      }
    };
    const rejected = this.rejectedEntries(jobId, executionId, index);
    let emitted = 0;
    try {
      const next = await rejected.next();
      const state = { next, rejected };
      const rows: { row: number; cells: string[] }[] = [];
      const take = (record: CsvRecord): void => {
        const cells = source.mapping.indexOf.map((columnIndex) => {
          if (columnIndex === undefined) return '';
          const raw = record.cells[columnIndex] ?? '';
          return userEditUnguardCell(
            raw,
            source.mapping.kindAt[columnIndex] ?? 'text',
          );
        });
        rows.push({ row: record.row, cells });
      };
      const flush = async function* (
        pendingRows: { row: number; cells: string[] }[],
        merge: typeof state,
        onEmit: () => void,
      ): AsyncGenerator<Buffer> {
        for (const row of pendingRows) {
          while (
            merge.next.done !== true &&
            merge.next.value.row !== null &&
            merge.next.value.row < row.row
          )
            merge.next = await merge.rejected.next();
          const texts: string[] = [];
          while (merge.next.done !== true && merge.next.value.row === row.row) {
            texts.push(
              ...merge.next.value.reasons.map((reason) => reason.text),
            );
            merge.next = await merge.rejected.next();
          }
          if (texts.length === 0) continue;
          const values = [...row.cells, String(row.row), texts.join(' ')];
          const limited = userEditRowWithinLimit(
            limitColumns,
            values,
            'report',
          );
          const guarded = limited.map((cell, at) =>
            userEditGuardCell(cell, limitKinds[at] ?? 'text'),
          );
          onEmit();
          yield Buffer.from(writer.row(guarded));
        }
      };
      yield Buffer.from(writer.start());
      yield Buffer.from(writer.row(headers));
      for (const record of source.pending) {
        take(record);
        if (rows.length > 0)
          yield* flush(rows.splice(0), state, () => {
            emitted += 1;
          });
      }
      if (!source.ended) {
        while (true) {
          let step: IteratorResult<Buffer>;
          try {
            step = await source.iterator.next();
          } catch (error) {
            throw storeFaultOf(error);
          }
          if (step.done === true) break;
          let records: CsvRecord[];
          try {
            records = source.reader.push(decode(step.value));
          } catch (error) {
            throw error instanceof ServiceUnavailableException
              ? error
              : storeFaultOf(error);
          }
          for (const record of records) {
            take(record);
            if (rows.length > 0)
              yield* flush(rows.splice(0), state, () => {
                emitted += 1;
              });
          }
        }
        let tail: CsvRecord[];
        try {
          tail = [
            ...source.reader.push(decode(undefined)),
            ...source.reader.end(),
          ];
        } catch (error) {
          throw error instanceof ServiceUnavailableException
            ? error
            : storeFaultOf(error);
        }
        for (const record of tail) {
          take(record);
          if (rows.length > 0)
            yield* flush(rows.splice(0), state, () => {
              emitted += 1;
            });
        }
      }
      if (state.next.done !== true)
        throw storeFaultOf(
          new Error('The rejected rows outrun the stored upload.'),
        );
      if (emitted !== total)
        throw storeFaultOf(
          new Error('The rejected rows do not match the results.'),
        );
    } finally {
      try {
        await rejected.return(undefined);
      } catch {
        // The merged view is already closed or failing.
      }
      try {
        await source.iterator.return?.();
      } catch {
        // The upload stream is already closed or failing.
      }
    }
  }

  /** The answer of the plan cancel function, mapped to the route answer or refusal. */
  private async cancelAnswer(
    result: Record<string, unknown>,
  ): Promise<UserImportPlanCancelAnswer> {
    switch (String(result['outcome'])) {
      case 'cancelled':
        return userImportPlanCancelAnswerSchema.parse({
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      case 'not-found':
        throw new NotFoundException({ reason: 'job-not-found' });
      case 'forbidden':
        throw new ForbiddenException({ reason: 'forbidden' });
      case 'conflict':
        throw new ConflictException({
          reason: 'plan-conflict',
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      case 'expired':
        throw new GoneException({
          reason: 'plan-expired',
          plan: await importPlanAnswer(
            this.database.connection,
            this.clock,
            result['plan'],
          ),
        });
      default:
        throw storeFaultOf(
          new Error(
            `The plan cancel function returned ${String(result['outcome'])}.`,
          ),
        );
    }
  }

  /** The row of a named repeated job, deleted or alive. */
  private async laterJob(
    customerId: string,
    jobId: string,
  ): Promise<LaterJobRow | null> {
    let row: Record<string, unknown> | undefined;
    try {
      row = (
        await this.database.connection.query(laterJobRowSql, [
          customerId,
          jobId,
        ])
      ).rows[0];
    } catch (error) {
      throw storeFaultOf(error);
    }
    if (!row) return null;
    return {
      jobId: String(row['job_id']),
      displayId: String(row['display_id']),
      type: String(row['type']),
      deleted: row['deleted'] === true,
    };
  }

  /** Wait for the first jobConfig publication of a repeated job in either request branch. */
  private async waitForExistingReceipt(
    customerId: string,
    row: LaterJobRow,
  ): Promise<UserImportReceipt> {
    let current = row;
    for (
      let attempt = 0;
      attempt < REPEAT_WAIT_ATTEMPTS && !current.deleted;
      attempt += 1
    ) {
      try {
        return await this.receiptOfExisting(current);
      } catch (error) {
        if (!(error instanceof ServiceUnavailableException)) throw error;
        await new Promise((resolve) => setTimeout(resolve, REPEAT_WAIT_MILLIS));
        const next = await this.laterJob(customerId, current.jobId);
        if (next === null)
          throw new GoneException({ reason: 'source-expired' });
        current = next;
      }
    }
    if (current.deleted) throw new GoneException({ reason: 'source-expired' });
    return await this.receiptOfExisting(current);
  }

  /** The receipt of a repeated job that an earlier request made. */
  private async receiptOfExisting(
    row: LaterJobRow,
  ): Promise<UserImportReceipt> {
    if (row.deleted) throw new GoneException({ reason: 'source-expired' });
    const options = await this.optionsOf(row.jobId);
    return userImportReceiptSchema.parse({
      jobId: row.jobId,
      displayId: row.displayId,
      status: 'accepted',
      mode: options.mode,
      name: options.source.name,
      sizeBytes: options.source.sizeBytes,
    });
  }
}
