import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  USER_EXPORT_USER_LIMIT,
  jobDisplayIdSchema,
  userExportFileName,
  userExportJobOptionsSchema,
  userExportReceiptSchema,
  type AssetAction,
  type JobExportPurpose,
  type SessionResponse,
  type UserAttributeCategories,
  type UserExportReceipt,
  type UserExportRequest,
  type UserSyncState,
} from '@campus/application-contracts';
import { exportPath, jobConfigPath } from '@campus/job-files';
import {
  DefiniteOrchestrationUnavailable,
  translateCreate,
  type JobCreation,
  type JobStart,
  type JobStartInput,
} from '../jobs/job-start';
import { jobFileVisibleSql } from '../jobs/job-visibility';
import {
  type ExportsCache,
  type ExportsDatabase,
  type ExportsFiles,
} from '../devices/device-exports';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entitySelectionOrderedIdsSql } from '../entity-kit/entity-sql';
import { hasSelection, readSelection } from '../entity-kit/entity-selection';
import { userDescriptor } from './user-query';

/**
 * The API side of one user export job (user export and import design sections 4, 5, 10, and 12;
 * card S5-B5). `POST /api/users/exports` freezes the selection in grid order, creates the
 * `userExport` job, writes its jobConfig, and starts its `job_execution` flow. The file route reads
 * the execution the job names and streams the export file from the job folder that decision F
 * keeps.
 *
 * The file holds names, email addresses, and attributes. No error, no log line, and no job row holds
 * a value of a user.
 */

/** Every user export request checks the coverage of these actions, in this order. */
export const USER_EXPORT_ACTIONS: readonly AssetAction[] = [
  'users:read',
  'users:bulk-actions',
  'users:export',
];

/** A download checks the file rule and this read action (design section 10). */
export const USER_EXPORT_FILE_ACTIONS: readonly AssetAction[] = ['users:read'];

/** The export display ID of the file route. Another prefix names no export job. */
const exportDisplayId = /^EXP-\d{3,}$/;

/** The jobConfig of a created job holds a bounded set of keys, so its read has a fixed cap. */
const MAXIMUM_JOB_CONFIG_BYTES = JOB_BATCH_INPUT_MAX_BYTES;

/** The category cache read of the users service. */
interface UserCategoriesRead {
  attributeCategories(
    session: SessionResponse,
  ): Promise<UserAttributeCategories>;
}

/** The published file of one user export, ready to stream. */
export interface UserExportFile {
  /** The download name of the file. */
  name: string;
  sizeBytes: number;
  stream: AsyncIterable<Buffer>;
}

/** The one statement of the create route: the access lock and the insert live in the function. */
const CREATE_USER_EXPORT_SQL =
  'SELECT cc.create_user_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::jsonb,$6::uuid,$7::integer) AS result';

/**
 * The execution of one user export and the file rule for that same execution, in one statement. So
 * both answers come from one snapshot, also for an execution that the caller names. A refused, a
 * hidden, and an unknown job give no row. The rule tests the execution that the answer names.
 */
const USER_EXPORT_FILE_SQL = `WITH answer AS MATERIALIZED (
    SELECT cc.read_user_export_execution($1::uuid,$2::integer,$3::text,$4::text,$5::integer) AS result)
  SELECT answer.result FROM answer
  JOIN cc.jobs j ON j.job_id=(answer.result->>'jobId')::uuid
  WHERE ${jobFileVisibleSql({
    actor: '$1',
    version: '$2',
    execution: "(answer.result#>>'{execution,executionId}')::uuid",
  })}`;

/** The execution row of `cc.read_user_export_execution`. */
interface ExportExecution {
  executionId: string | null;
  status: string | null;
}

function executionOf(result: Record<string, unknown>): ExportExecution {
  const execution = result['execution'];
  if (execution === null || typeof execution !== 'object')
    return { executionId: null, status: null };
  const row = execution as Record<string, unknown>;
  const executionId = row['executionId'];
  const status = row['status'];
  if (typeof executionId !== 'string' || typeof status !== 'string')
    return { executionId: null, status: null };
  return { executionId, status };
}

/** The job facts that the launch seam needs, from the created row. */
function creationOf(
  result: Record<string, unknown>,
  receipt: UserExportReceipt,
): JobCreation {
  const batchSize = result['batchSize'];
  const createdAt = result['createdAt'];
  const batchConcurrency = result['batchConcurrency'];
  if (
    typeof batchSize !== 'number' ||
    typeof createdAt !== 'string' ||
    typeof batchConcurrency !== 'number'
  )
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  return {
    jobId: receipt.jobId,
    displayId: receipt.displayId,
    batchSize,
    createdAt,
    batchConcurrency,
  };
}

/**
 * The start input of one user export. The function `cc.create_user_export_job` holds the frozen
 * list of the job, and the frame reads one keyed object per item, so each user ID becomes its
 * empty object in grid order. The options are the validated options of the request.
 */
function startOf(
  result: Record<string, unknown>,
  receipt: UserExportReceipt,
  session: SessionResponse,
  current: UserSyncState,
  options: Record<string, unknown>,
  correlationId: string,
): JobStartInput {
  const kept = result['users'];
  if (!Array.isArray(kept) || kept.some((id) => typeof id !== 'string'))
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  const recorded = result['recorded'];
  if (
    typeof recorded !== 'object' ||
    recorded === null ||
    Array.isArray(recorded)
  )
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  return {
    session,
    customerId: current.customerId,
    type: 'userExport',
    options,
    // The kept list is the frozen order of the job. The frame reads one keyed object per item.
    data: { users: kept.map((id) => ({ [id]: {} })), recorded },
    targetCount: kept.length,
    action: null,
    // `cc.create_user_export_job` stored the job row with its target paths. This start input
    // writes only the jobConfig, so this null never reaches `cc.jobs`.
    targetOrgUnitPaths: null,
    correlationId,
  };
}

/** The size of one published export, from its store entry. */
async function exportSize(files: ExportsFiles, path: string): Promise<number> {
  const size = await files.size(path);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error('The export file holds no size.');
  return size;
}

export class UserExports {
  constructor(
    private readonly database: ExportsDatabase,
    private readonly cache: ExportsCache,
    private readonly files: ExportsFiles,
    private readonly launch: Pick<JobStart, 'launch'>,
    private readonly categories: UserCategoriesRead,
    /** The installer "Parallel batches" value (`configuration.jobBatchConcurrency`). */
    private readonly installerBatchConcurrency: number | null,
  ) {}

  /**
   * Freeze the selection into one `userExport` job and start its flow (design sections 4 and 5).
   * An expired selection refuses the export, an empty selection refuses, and the export never
   * widens to every user. The selection reads under the caller's read scope, so a user outside it
   * is never a target. The category cache read stands before the transaction, because it can wait
   * for Google, and the access lock stays free during that wait.
   */
  async request(
    session: SessionResponse,
    current: UserSyncState,
    scope: ReadScope,
    input: UserExportRequest,
    correlationId: string,
  ): Promise<UserExportReceipt> {
    const { state, expiredAt } = await readSelection(
      userDescriptor,
      this.cache,
      session.identity.id,
      { gridId: input.gridId, tabId: input.tabId },
    );
    if (expiredAt)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(userDescriptor, state))
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    // One query asks for one row above the limit, so a selection above it is refused without a
    // count. The sort of the request orders the user list only (card decision).
    const sql = entitySelectionOrderedIdsSql(
      userDescriptor,
      scope,
      current.customerId,
      state,
      input.sort,
      USER_EXPORT_USER_LIMIT + 1,
    );
    const rows = (await this.database.connection.query(sql.text, sql.values))
      .rows;
    if (rows.length > USER_EXPORT_USER_LIMIT)
      throw new UnprocessableEntityException({
        reason: 'selection-too-large',
      });
    const userIds = rows.map((row) => String(row['user_id']));
    if (userIds.length === 0)
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    // A cache that no sync ever filled waits for its first read here, so no file loses its
    // attribute columns without a sign. The read can take 25 seconds and holds no lock.
    const categories = await this.categories.attributeCategories(session);
    const options = userExportJobOptionsSchema.safeParse({
      purpose: input.purpose,
      columns: input.columns,
      categories: categories.categories,
    });
    if (!options.success)
      throw new ConflictException({ reason: 'category-changed' });
    if (typeof this.database.transaction !== 'function')
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const transaction = this.database.transaction.bind(this.database);
    const optionsValue: Record<string, unknown> = options.data;
    let created:
      | {
          jobId: string;
          creation: JobCreation;
          start: JobStartInput;
          receipt: UserExportReceipt;
        }
      | undefined;
    try {
      await transaction(async (client) => {
        const jobId = randomUUID();
        let result: Record<string, unknown> | undefined;
        try {
          result = (
            await client.query(CREATE_USER_EXPORT_SQL, [
              session.identity.id,
              session.identity.permissionVersion,
              current.customerId,
              jobId,
              JSON.stringify(userIds),
              correlationId,
              this.installerBatchConcurrency,
            ])
          ).rows[0]?.['result'] as Record<string, unknown> | undefined;
        } catch (error) {
          translateCreate(error);
        }
        if (
          result === undefined ||
          result === null ||
          typeof result !== 'object' ||
          Array.isArray(result)
        )
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        const outcome = result['outcome'];
        if (outcome === 'forbidden')
          throw new ForbiddenException({ reason: 'forbidden' });
        if (outcome === 'connection-changed')
          throw new ConflictException({ reason: 'connection-changed' });
        if (outcome !== 'created')
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        const receipt = userExportReceiptSchema.safeParse(result['receipt']);
        if (!receipt.success)
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        // A receipt with 0 rows rolls the transaction back, so no refused request leaves a job.
        if (receipt.data.rows === 0)
          throw new UnprocessableEntityException({
            reason:
              receipt.data.omittedCount > 0
                ? 'nothing-to-export'
                : 'nothing-selected',
          });
        created = {
          jobId,
          creation: creationOf(result, receipt.data),
          start: startOf(
            result,
            receipt.data,
            session,
            current,
            optionsValue,
            correlationId,
          ),
          receipt: receipt.data,
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      translateCreate(error);
    }
    if (!created)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    // A definite start refusal removes the accepted row, so a refused submit creates no job
    // (owner answer 3). An uncertain start keeps the row, because the flow may have begun, and
    // the job page can still name it.
    try {
      await this.launch.launch(created.creation, created.start);
    } catch (error) {
      if (error instanceof DefiniteOrchestrationUnavailable)
        await this.abandon(
          created.jobId,
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
        );
      throw error;
    }
    return created.receipt;
  }

  /**
   * Remove the accepted row of a definite start refusal (owner answer 3). The call keeps the
   * original 503 when the cleanup itself fails, so the person sees the start fault.
   */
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

  /**
   * The published file of one user export (design sections 4 and 10). Another customer's display
   * ID, an invisible job, a file that the person cannot have, and a job of another kind all read
   * as a missing job. The file opens before the answer starts, so a storage fault still answers
   * 503.
   */
  async file(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    executionNumber?: number,
  ): Promise<UserExportFile> {
    if (!exportDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    let result: Record<string, unknown> | null | undefined;
    try {
      result = (
        await this.database.connection.query(USER_EXPORT_FILE_SQL, [
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
          displayId,
          executionNumber ?? null,
        ])
      ).rows[0]?.['result'] as Record<string, unknown> | null | undefined;
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'storage-unavailable' },
        { cause: error },
      );
    }
    if (!result || result['visible'] !== true)
      throw new NotFoundException({ reason: 'job-not-found' });
    const jobId = result['jobId'];
    if (typeof jobId !== 'string')
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    const { executionId } = executionOf(result);
    if (executionId === null)
      throw new ConflictException({ reason: 'export-not-ready' });
    // The purpose of the download name comes from the jobConfig of the job.
    let config: Record<string, unknown>;
    try {
      config = (await this.files.readJson(
        jobConfigPath(jobId),
        MAXIMUM_JOB_CONFIG_BYTES,
      )) as Record<string, unknown>;
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'storage-unavailable' },
        { cause: error },
      );
    }
    const options = config?.['options'];
    const purpose = (
      options !== null && typeof options === 'object'
        ? (options as Record<string, unknown>)['purpose']
        : null
    ) as JobExportPurpose | null;
    if (purpose !== 'edit' && purpose !== 'report')
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    const path = exportPath(jobId, executionId);
    let sizeBytes: number;
    try {
      if (!(await this.files.exists(path)))
        throw new ConflictException({ reason: 'export-not-ready' });
      sizeBytes = await exportSize(this.files, path);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'storage-unavailable' },
        { cause: error },
      );
    }
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await this.files.openRead(path);
    } catch {
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    }
    return {
      name: userExportFileName(purpose, jobDisplayIdSchema.parse(displayId)),
      sizeBytes,
      stream,
    };
  }
}
