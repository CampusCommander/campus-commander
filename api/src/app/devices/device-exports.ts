import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  deviceExportFileName,
  deviceExportReceiptSchema,
  deviceExportRequestSchema,
  jobDisplayIdSchema,
  type AssetAction,
  type DeviceExportReceipt,
  type DeviceExportRequest,
  type DeviceSelectionKey,
  type DeviceSyncState,
  type JobExportPurpose,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  exportPath,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import { DefiniteOrchestrationUnavailable } from '../jobs/job-start';
import { deviceDescriptor } from './device-query';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entitySelectionOrderedIdsSql } from '../entity-kit/entity-sql';
import {
  hasSelection,
  parseSelection,
  selectionStorageKey,
} from '../entity-kit/entity-selection';
import type { JobStart, JobStartInput } from '../jobs/job-start';

/**
 * The API side of one export job of the job execution pattern (design sections 5.1, 5.7, 6.2 step 0,
 * and 14 slice 9a). `POST /api/devices/exports` freezes the selection in grid order, creates the
 * `deviceExport` job, writes its jobConfig, and starts its `job_execution` flow. The file route
 * reads the execution the job names and streams the export file from the job folder that decision F
 * keeps.
 */

/** An export of either purpose holds at most this many devices (design section 5). */
export const MAX_EXPORT_TARGETS = 50_000;

/** Every export request checks the coverage of these actions (S1 design 3.3, OU design E12). */
export const DEVICE_EXPORT_ACTIONS: readonly AssetAction[] = [
  'devices:read',
  'devices:bulk-actions',
  'devices:export',
];

/** A download checks the job visibility and this read action (design section 1). */
export const DEVICE_EXPORT_FILE_ACTIONS: readonly AssetAction[] = [
  'devices:read',
];

/** The export display ID of the file route. Another prefix names no export job. */
const exportDisplayId = /^EXP-\d{3,}$/;

/** The jobConfig of a created job holds a bounded set of keys, so its read has a fixed cap. */
const MAXIMUM_JOB_CONFIG_BYTES = JOB_BATCH_INPUT_MAX_BYTES;

interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface ExportsDatabase {
  connection: QueryClient;
}
export interface ExportsCache {
  get(key: string): Promise<string | null>;
}

/** The reads of the job file store that the export routes use. */
export type ExportsFiles = Pick<
  JobFileStore,
  'openRead' | 'readJson' | 'exists'
> & {
  /** The byte size of a stored file, from its store entry. */
  size(path: string): Promise<number>;
};

/**
 * The reads of the production job file store, built on demand. A stored path is relative to the
 * store root that `createJobFileStore` validates (`{location}/jobs`), so the size probe resolves
 * the same bytes that `openRead`, `readJson`, and `exists` read (review R2). The store opens its
 * root on the first read, so an API instance without a configured artifacts location still starts,
 * and only the export call that needs the store fails (503 `storage-unavailable`). A successful
 * creation serves every later call, and a failed one runs again on the next call.
 */
export function exportFiles(
  location: string,
  store: (location: string) => Promise<JobFileStore>,
): ExportsFiles {
  const root = join(location, 'jobs');
  let opened: Promise<JobFileStore> | undefined;
  const current = (): Promise<JobFileStore> => {
    opened ??= store(location).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    openRead: async (path) => (await current()).openRead(path),
    readJson: async (path, maxBytes) =>
      (await current()).readJson(path, maxBytes),
    exists: async (path) => (await current()).exists(path),
    size: async (path) => {
      await current();
      return (await stat(join(root, path))).size;
    },
  };
}

/** The launch seam of the start path: the jobConfig write and the Kestra start. */
export type ExportsLaunch = Pick<JobStart, 'launch'>;

/** The Drive exchange of one Sheet export (design section 6). */
export interface ExportsDrive {
  /**
   * Run the exchange of section 4 and answer the subject that the job stores. The route keeps no
   * token. A refusal answers 409 `drive-unavailable` with its cause.
   */
  sheetExportSubject(
    session: SessionResponse,
    cookie: string | undefined,
    current: DeviceSyncState,
  ): Promise<string>;
}

/** The published file of one export, ready to stream. */
export interface DeviceExportFile {
  /** The download name of the file. */
  name: string;
  sizeBytes: number;
  stream: AsyncIterable<Buffer>;
}

/**
 * Parse an export body. A refused body names its first issue, because the generic 400 body of the
 * error filter would hide the field that failed.
 */
export function deviceExportInput(body: unknown): DeviceExportRequest {
  const parsed = deviceExportRequestSchema.safeParse(body);
  if (!parsed.success)
    throw new BadRequestException({
      reason: 'invalid-export',
      message: parsed.error.issues[0]?.message ?? 'The request is invalid.',
    });
  // A report names each visible column once. The store refuses a repeat, so the route names it.
  const { columns } = parsed.data;
  if (new Set(columns).size !== columns.length)
    throw new BadRequestException({
      reason: 'invalid-export',
      message: 'A report column appears twice.',
    });
  return parsed.data;
}

/** Map one create-function outcome to the status and code of the route. */
export function deviceExportFunctionError(
  result: Record<string, unknown>,
): never {
  const outcome = String(result['outcome']);
  if (outcome === 'forbidden')
    throw new ForbiddenException('This action requires additional permission.');
  if (outcome === 'connection-changed')
    throw new ConflictException({ reason: 'connection-changed' });
  throw new Error(`The device export function returned ${outcome}.`);
}

/** The answer row of `cc.create_export_job`. */
const createAnswer = {
  receipt(result: Record<string, unknown>): DeviceExportReceipt {
    return deviceExportReceiptSchema.parse(result['receipt']);
  },
};

/** The job facts that the launch seam needs, from the created row. */
function creationOf(
  result: Record<string, unknown>,
  receipt: DeviceExportReceipt,
) {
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

/** The execution row of `cc.read_export_execution`. */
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

/** The size of one published export, from its store entry (decision F keeps the file). */
async function exportSize(files: ExportsFiles, path: string): Promise<number> {
  const size = await files.size(path);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error('The export file holds no size.');
  return size;
}

export class DeviceExports {
  private readonly database: ExportsDatabase;
  private readonly cache: ExportsCache;
  private readonly files: ExportsFiles;
  private readonly launch: ExportsLaunch;
  private readonly drive: ExportsDrive;

  constructor(
    database: ExportsDatabase,
    cache: ExportsCache,
    files: ExportsFiles,
    launch: ExportsLaunch,
    drive: ExportsDrive,
  ) {
    this.database = database;
    this.cache = cache;
    this.files = files;
    this.launch = launch;
    this.drive = drive;
  }

  private async selection(session: SessionResponse, key: DeviceSelectionKey) {
    return parseSelection(
      deviceDescriptor,
      await this.cache.get(
        selectionStorageKey(deviceDescriptor, session.identity.id, key),
      ),
    );
  }

  /**
   * Freeze the selection into one `deviceExport` job and start its flow (design section 5). An
   * expired selection refuses the export, and the export never widens to every device. The
   * selection reads under the caller's read scope, so a device outside it is never a target
   * (S1 design 3.3, EC11). A selection that the export scope leaves empty still creates the job,
   * because an empty scope writes the header row (design 5.6).
   */
  async request(
    session: SessionResponse,
    current: DeviceSyncState,
    scope: ReadScope,
    input: DeviceExportRequest,
    correlationId: string,
    cookie?: string,
  ): Promise<DeviceExportReceipt> {
    const { state, expiredAt } = await this.selection(session, {
      gridId: input.gridId,
      tabId: input.tabId,
    });
    if (expiredAt)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(deviceDescriptor, state))
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    // A Sheet export runs the exchange of section 4 before it writes. The job stores the subject,
    // and the route keeps no token (design section 6).
    const driveSubject =
      input.format === 'sheet'
        ? await this.drive.sheetExportSubject(session, cookie, current)
        : null;
    // One query asks for one row above the limit, so a scope above it is refused without a count.
    const sql = entitySelectionOrderedIdsSql(
      deviceDescriptor,
      scope,
      current.customerId,
      state,
      input.sort,
      MAX_EXPORT_TARGETS + 1,
    );
    const rows = (await this.database.connection.query(sql.text, sql.values))
      .rows;
    if (rows.length > MAX_EXPORT_TARGETS)
      throw new UnprocessableEntityException({
        reason: 'selection-too-large',
      });
    const devices = rows.map((row) => String(row['device_id']));
    const jobId = randomUUID();
    let result: Record<string, unknown> | undefined;
    try {
      result = (
        await this.database.connection.query(
          `SELECT cc.create_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,
            $6::text,$7::text,$8::text,$9::text[],$10::jsonb,$11::uuid,$12::text,
            $13::integer) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            current.customerId,
            jobId,
            input.purpose,
            input.format,
            input.sort.field,
            input.sort.direction,
            input.columns,
            JSON.stringify(devices),
            correlationId,
            driveSubject,
            null,
          ],
        )
      ).rows[0]?.['result'] as Record<string, unknown> | undefined;
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    if (!result)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    if (result['outcome'] !== 'created') deviceExportFunctionError(result);
    const receipt = createAnswer.receipt(result);
    const kept = result['devices'];
    if (!Array.isArray(kept) || kept.some((id) => typeof id !== 'string'))
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const targetCount = kept.length === 0 ? null : kept.length;
    const start: JobStartInput = {
      session,
      customerId: current.customerId,
      type: 'deviceExport',
      options: {
        purpose: input.purpose,
        format: input.format,
        columns: input.columns,
        sort: { field: input.sort.field, direction: input.sort.direction },
        driveSubject,
      },
      // The kept list is the frozen order of the job (design 5.1 and Ruling 5). The frame reads
      // one keyed object per item, so each device ID becomes its empty object in grid order.
      data: { devices: kept.map((id) => ({ [id]: {} })) },
      targetCount,
      action: null,
      targetOrgUnitPaths: null,
      correlationId,
    };
    // A definite start refusal removes the accepted row, so a refused submit creates no job
    // (owner answer 3). An uncertain start keeps the row, because the flow may have begun, and
    // the job page can still name it.
    try {
      await this.launch.launch(creationOf(result, receipt), start);
    } catch (error) {
      if (error instanceof DefiniteOrchestrationUnavailable)
        await this.abandon(
          jobId,
          session.identity.id,
          session.identity.permissionVersion,
          current.customerId,
        );
      throw error;
    }
    return receipt;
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
   * The published file of one export (design 5.7). Another customer's display ID, an invisible
   * job, and a job of another kind all read as a missing job. The file opens before the answer
   * starts, so a storage fault still answers 503.
   */
  async file(
    session: SessionResponse,
    current: DeviceSyncState,
    displayId: string,
    executionNumber?: number,
  ): Promise<DeviceExportFile> {
    if (!exportDisplayId.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    let result: Record<string, unknown> | null | undefined;
    try {
      result = (
        await this.database.connection.query(
          'SELECT cc.read_export_execution($1::uuid,$2::integer,$3::text,$4::text,' +
            '$5::integer) AS result',
          [
            session.identity.id,
            session.identity.permissionVersion,
            current.customerId,
            displayId,
            executionNumber ?? null,
          ],
        )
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
    // The purpose of the download name comes from the jobConfig of the job (scope item 7).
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
      name: deviceExportFileName(purpose, jobDisplayIdSchema.parse(displayId)),
      sizeBytes,
      stream,
    };
  }
}
