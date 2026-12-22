import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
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
  type JobScheduleBody,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  exportPath,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import {
  DefiniteOrchestrationUnavailable,
  type JobCreation,
  type JobStart,
  type JobStartInput,
} from '../jobs/job-start';
import { JobScheduleReads } from '../jobs/job-schedule-reads';
import {
  committedExportConfirmationJobId,
  confirmationAttemptJobIds,
  confirmScheduleAnswer,
  discardConfirmSchedule,
  isJobFileExists,
  lockConfirmationIdentity,
  MAX_CONFIRM_ATTEMPTS,
  resolveConfirmSchedule,
  scheduleConfirmDeps,
  validateConfirmSchedule,
  withScheduleAnswer,
  writeConfirmSchedule,
  type ScheduleConfirmDeps,
} from '../jobs/job-schedule-confirm';
import type { ScheduleUploadedFlow } from '../jobs/job-schedules';
import { deviceDescriptor } from './device-query';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entitySelectionOrderedIdsSql } from '../entity-kit/entity-sql';
import {
  hasSelection,
  parseSelection,
  selectionStorageKey,
} from '../entity-kit/entity-selection';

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
  transaction?<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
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
export type ExportsLaunch = Pick<JobStart, 'launch'> &
  Partial<Pick<JobStart, 'writeConfig'>>;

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
  if (typeof body === 'object' && body !== null && 'schedule' in body)
    validateConfirmSchedule((body as { schedule?: unknown }).schedule);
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

/** The UUIDv5 namespace of a scheduled export repeat identity, as user-category jobs use. */
const EXPORT_JOB_NAMESPACE = Buffer.from(
  '6ba7b8109dad11d180b400c04fd430c8',
  'hex',
);

/**
 * Eng-lead ruling 3 (2026-12-13): the derived job ID of one scheduled export confirmation. The
 * identity holds the signed-in person, the customer, and the request without its `schedule` key.
 * It holds no mutable selection state (review R2): selection changes never retarget a retained
 * submission. A lost answer plus a retry derives the same job ID, so the unique job row is the
 * idempotence fence, as `devicePreviewJobId` fences one preview.
 */
export function scheduledExportJobId(
  actorId: string,
  customerId: string,
  input: DeviceExportRequest,
): string {
  const name = JSON.stringify([
    actorId,
    customerId,
    input.gridId,
    input.tabId,
    input.purpose,
    input.format,
    input.sort.field,
    input.sort.direction,
    input.columns,
  ]);
  const bytes = Buffer.from(
    createHash('sha1')
      .update(EXPORT_JOB_NAMESPACE)
      .update(Buffer.from(name, 'utf8'))
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A unique violation of the job row fence of a repeated scheduled export. */
function uniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const row = error as { code?: unknown; cause?: unknown };
  return row.code === '23505' || uniqueViolation(row.cause);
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
  private readonly scheduleOption?: ScheduleConfirmDeps;
  private readonly scheduleReadsOption?: Pick<JobScheduleReads, 'readByJob'>;
  private scheduleDepsCache?: Promise<ScheduleConfirmDeps>;
  private scheduleReadsCache?: Promise<Pick<JobScheduleReads, 'readByJob'>>;

  constructor(
    database: ExportsDatabase,
    cache: ExportsCache,
    files: ExportsFiles,
    launch: ExportsLaunch,
    drive: ExportsDrive,
    options: {
      schedule?: ScheduleConfirmDeps;
      reads?: Pick<JobScheduleReads, 'readByJob'>;
    } = {},
  ) {
    this.database = database;
    this.cache = cache;
    this.files = files;
    this.launch = launch;
    this.drive = drive;
    this.scheduleOption = options.schedule;
    this.scheduleReadsOption = options.reads;
  }

  private scheduleDeps(): Promise<ScheduleConfirmDeps> {
    if (this.scheduleDepsCache) return this.scheduleDepsCache;
    if (this.scheduleOption)
      return (this.scheduleDepsCache = Promise.resolve(this.scheduleOption));
    if (
      typeof this.database.transaction !== 'function' ||
      typeof this.launch.writeConfig !== 'function'
    )
      return Promise.reject(
        new ServiceUnavailableException({ reason: 'job-store-unavailable' }),
      );
    const writeConfig = this.launch.writeConfig;
    const database = {
      connection: this.database.connection,
      transaction: <T>(run: (client: QueryClient) => Promise<T>): Promise<T> =>
        this.database.transaction!(run),
    };
    this.scheduleDepsCache = scheduleConfirmDeps(database, {
      writeConfig: writeConfig.bind(this.launch),
    });
    return this.scheduleDepsCache;
  }

  private scheduleReads(): Promise<Pick<JobScheduleReads, 'readByJob'>> {
    if (this.scheduleReadsOption)
      return Promise.resolve(this.scheduleReadsOption);
    this.scheduleReadsCache ??= Promise.resolve(
      new JobScheduleReads({ connection: this.database.connection }),
    );
    return this.scheduleReadsCache;
  }

  /**
   * The stored answer of a repeated scheduled export (eng-lead ruling 2). A job ID belongs to one
   * requester and one customer; another pair answers null, and the insert fault is then answered
   * as 503.
   */
  private async storedExport(
    jobId: string,
    session: SessionResponse,
    customerId: string,
    client: QueryClient = this.database.connection,
  ): Promise<DeviceExportReceipt | null> {
    let row: Record<string, unknown> | undefined;
    try {
      row = (
        await client.query(
          `SELECT display_id, COALESCE(target_count, 0) AS rows
           FROM cc.jobs
           WHERE job_id=$1::uuid AND customer_id=$2 AND requested_by=$3
             AND deleted_at IS NULL
             AND kind='device-export' AND type='deviceExport'`,
          [jobId, customerId, session.identity.id],
        )
      ).rows[0];
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    if (!row) return null;
    const rows = Number(row['rows']);
    if (!Number.isInteger(rows) || rows < 0)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    // Review R3: the receipt counts of the first answer live in the jobConfig that committed with
    // the job. A replay reports them even when the matching inventory later changes.
    let omittedCount: unknown;
    try {
      const config = (await this.files.readJson(
        jobConfigPath(jobId),
        MAXIMUM_JOB_CONFIG_BYTES,
      )) as { options?: { omittedCount?: unknown } };
      omittedCount = config.options?.omittedCount;
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    if (
      typeof omittedCount !== 'number' ||
      !Number.isInteger(omittedCount) ||
      omittedCount < 0
    )
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const receipt = deviceExportReceiptSchema.parse({
      jobId,
      displayId: row['display_id'],
      status: 'accepted',
      rows,
      omittedCount,
    });
    return await this.attachSchedule(receipt, session, customerId);
  }

  /** Whether a candidate job ID keeps an orphan jobConfig of a rolled-back confirmation. */
  private async jobConfigExists(jobId: string): Promise<boolean> {
    try {
      return await this.files.exists(jobConfigPath(jobId));
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /**
   * Review R7 and R8: find the committed export job among every candidate ID of the
   * confirmation identity, independently of the current request's `schedule` key. The query keeps
   * the customer and requester ownership predicates.
   */
  private async committedExportJobId(
    client: QueryClient,
    candidates: readonly string[],
    session: SessionResponse,
    customerId: string,
  ): Promise<string | undefined> {
    try {
      return await committedExportConfirmationJobId(
        client,
        candidates,
        customerId,
        session.identity.id,
      );
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /** The first candidate ID of this confirmation identity that holds no jobConfig file. */
  private async unusedConfirmationJobId(
    candidates: readonly string[],
  ): Promise<string> {
    for (const candidate of candidates) {
      if (!(await this.jobConfigExists(candidate))) return candidate;
    }
    throw new ServiceUnavailableException({
      reason: 'job-store-unavailable',
    });
  }

  private async attachSchedule(
    receipt: DeviceExportReceipt,
    session: SessionResponse,
    customerId: string,
  ): Promise<DeviceExportReceipt> {
    const schedule = await confirmScheduleAnswer(
      await this.scheduleReads(),
      session.identity,
      customerId,
      receipt.displayId,
    );
    return withScheduleAnswer(receipt, schedule) as DeviceExportReceipt;
  }

  private async createExport(
    client: QueryClient,
    jobId: string,
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceExportRequest,
    devices: string[],
    correlationId: string,
    driveSubject: string | null,
  ): Promise<Record<string, unknown>> {
    let result: Record<string, unknown> | undefined;
    try {
      result = (
        await client.query(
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
    if (result['outcome'] !== 'created') return result;
    const kept = result['devices'];
    if (!Array.isArray(kept) || kept.some((id) => typeof id !== 'string'))
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    let rows: Record<string, unknown>[];
    try {
      rows = (
        await client.query(
          `SELECT device_id, serial_number, org_unit_path
            FROM cc.devices
            WHERE customer_id=$1 AND device_id=ANY($2::text[])`,
          [current.customerId, kept],
        )
      ).rows;
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    const byId = new Map(
      rows.map((row) => [String(row['device_id']), row] as const),
    );
    const recorded = Object.fromEntries(
      kept.flatMap((deviceId) => {
        const row = byId.get(deviceId);
        return row === undefined
          ? []
          : [
              [
                deviceId,
                {
                  orgUnitPath:
                    typeof row['org_unit_path'] === 'string'
                      ? row['org_unit_path']
                      : null,
                  serialNumber:
                    typeof row['serial_number'] === 'string'
                      ? row['serial_number']
                      : null,
                },
              ],
            ];
      }),
    );
    return { ...result, recorded };
  }

  private startOf(
    result: Record<string, unknown>,
    receipt: DeviceExportReceipt,
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceExportRequest,
    correlationId: string,
    driveSubject: string | null,
    includeOmittedCount = false,
  ): JobStartInput {
    const kept = result['devices'];
    if (!Array.isArray(kept) || kept.some((id) => typeof id !== 'string'))
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const recorded = result['recorded'];
    if (
      typeof recorded !== 'object' ||
      recorded === null ||
      Array.isArray(recorded)
    )
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const targetCount = kept.length === 0 ? null : kept.length;
    return {
      session,
      customerId: current.customerId,
      type: 'deviceExport',
      options: {
        purpose: input.purpose,
        format: input.format,
        columns: input.columns,
        sort: { field: input.sort.field, direction: input.sort.direction },
        driveSubject,
        ...(includeOmittedCount ? { omittedCount: receipt.omittedCount } : {}),
      },
      // The kept list is the frozen order of the job (design 5.1 and Ruling 5). The frame reads
      // one keyed object per item, so each device ID becomes its empty object in grid order.
      data: { devices: kept.map((id) => ({ [id]: {} })), recorded },
      targetCount,
      action: null,
      targetOrgUnitPaths: null,
      correlationId,
    };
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
  ): Promise<{ receipt: DeviceExportReceipt; existing: boolean }> {
    const schedule = validateConfirmSchedule(input.schedule);
    const baseJobId = scheduledExportJobId(
      session.identity.id,
      current.customerId,
      input,
    );
    // Review R7 and R8: recover every committed candidate of this confirmation identity before
    // creation-only prerequisites (selection, Sheet exchange, target size), whether or not this
    // request carries the `schedule` key. A scheduled export needs the transaction capability, so
    // a service without it cannot own a committed scheduled confirmation. `storedExport` keeps
    // the ownership predicate.
    if (
      schedule !== undefined ||
      typeof this.database.transaction === 'function'
    ) {
      const committedJobId = await this.committedExportJobId(
        this.database.connection,
        confirmationAttemptJobIds(baseJobId),
        session,
        current.customerId,
      );
      if (committedJobId) {
        const existing = await this.storedExport(
          committedJobId,
          session,
          current.customerId,
        );
        if (existing) return { receipt: existing, existing: true };
      }
    }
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
    if (schedule === undefined) {
      return await this.runNowRequest(
        session,
        current,
        input,
        devices,
        correlationId,
        driveSubject,
        baseJobId,
      );
    }
    return await this.scheduledRequest(
      session,
      current,
      input,
      devices,
      correlationId,
      driveSubject,
      schedule,
      baseJobId,
    );
  }

  /**
   * Slice 5 ruling 7: a run-now export commits its job row before the jobConfig write and the
   * Kestra start, and a definite start refusal abandons the row.
   *
   * Review R10: every export confirmation serializes on its confirmation identity, whether or not
   * the request carries `schedule`. A keyless repeat that arrives while a scheduled confirmation
   * of the same identity is in flight waits on the identity lock, rechecks the committed
   * candidates after the wait, and answers the stored job and schedule with no second job,
   * jobConfig, flow, or launch. With no committed candidate, the request keeps the fresh run-now
   * path: one random-ID job and one launch. A service without transaction capability keeps the
   * original run-now path, because it cannot hold the transaction lock.
   */
  private async runNowRequest(
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceExportRequest,
    devices: string[],
    correlationId: string,
    driveSubject: string | null,
    baseJobId: string,
  ): Promise<{ receipt: DeviceExportReceipt; existing: boolean }> {
    if (typeof this.database.transaction !== 'function')
      return await this.createRunNow(
        this.database.connection,
        session,
        current,
        input,
        devices,
        correlationId,
        driveSubject,
      );
    const candidates = confirmationAttemptJobIds(baseJobId);
    let committed: string | undefined;
    let created:
      | {
          jobId: string;
          creation: JobCreation;
          start: JobStartInput;
          receipt: DeviceExportReceipt;
        }
      | undefined;
    try {
      await this.database.transaction(async (client) => {
        await lockConfirmationIdentity(client, baseJobId);
        committed = await this.committedExportJobId(
          client,
          candidates,
          session,
          current.customerId,
        );
        if (committed) return;
        const jobId = randomUUID();
        const result = await this.createExport(
          client,
          jobId,
          session,
          current,
          input,
          devices,
          correlationId,
          driveSubject,
        );
        if (result['outcome'] !== 'created') deviceExportFunctionError(result);
        const receipt = createAnswer.receipt(result);
        created = {
          jobId,
          creation: creationOf(result, receipt),
          start: this.startOf(
            result,
            receipt,
            session,
            current,
            input,
            correlationId,
            driveSubject,
          ),
          receipt,
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    if (committed) {
      const stored = await this.storedExport(
        committed,
        session,
        current.customerId,
      );
      if (stored) return { receipt: stored, existing: true };
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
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
    return { receipt: created.receipt, existing: false };
  }

  /** The run-now path of a service without transaction capability (one connection, no lock). */
  private async createRunNow(
    client: QueryClient,
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceExportRequest,
    devices: string[],
    correlationId: string,
    driveSubject: string | null,
  ): Promise<{ receipt: DeviceExportReceipt; existing: boolean }> {
    const jobId = randomUUID();
    const result = await this.createExport(
      client,
      jobId,
      session,
      current,
      input,
      devices,
      correlationId,
      driveSubject,
    );
    if (result['outcome'] !== 'created') deviceExportFunctionError(result);
    const receipt = createAnswer.receipt(result);
    const start = this.startOf(
      result,
      receipt,
      session,
      current,
      input,
      correlationId,
      driveSubject,
    );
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
    return { receipt, existing: false };
  }

  /**
   * Eng-lead ruling 3: a lost answer plus a retry derives the same base job ID. The job row is
   * the idempotence fence, so a repeat answers the stored job and its schedule with no second
   * flow. Ruling 5: a rolled-back attempt keeps its orphan jobConfig, so a retry moves to a new
   * job ID instead of reusing an incompatible file. Review R6: the confirmation identity lock
   * serializes the committed-row recheck, the unused-ID choice, the writes, the jobConfig file,
   * and the uploads, so an in-flight jobConfig never authorizes a second job.
   */
  private async scheduledRequest(
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceExportRequest,
    devices: string[],
    correlationId: string,
    driveSubject: string | null,
    schedule: JobScheduleBody,
    baseJobId: string,
  ): Promise<{ receipt: DeviceExportReceipt; existing: boolean }> {
    if (typeof this.database.transaction !== 'function')
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    const deps = await this.scheduleDeps();
    const candidates = confirmationAttemptJobIds(baseJobId);
    for (let attempt = 0; attempt < MAX_CONFIRM_ATTEMPTS; attempt += 1) {
      let uploaded: ScheduleUploadedFlow | undefined;
      let receipt: DeviceExportReceipt | undefined;
      let committed: string | undefined;
      let candidateId: string | undefined;
      try {
        await this.database.transaction(async (client) => {
          await lockConfirmationIdentity(client, baseJobId);
          // Recheck every committed candidate after the serialization wait: an earlier request
          // of this identity either committed its row or rolled back and released its file.
          committed = await this.committedExportJobId(
            client,
            candidates,
            session,
            current.customerId,
          );
          if (committed) return;
          const jobId = await this.unusedConfirmationJobId(candidates);
          candidateId = jobId;
          const rule = await resolveConfirmSchedule(
            client,
            session.identity,
            schedule,
          );
          const result = await this.createExport(
            client,
            jobId,
            session,
            current,
            input,
            devices,
            correlationId,
            driveSubject,
          );
          if (result['outcome'] !== 'created')
            deviceExportFunctionError(result);
          receipt = createAnswer.receipt(result);
          const creation = creationOf(result, receipt);
          const start = this.startOf(
            result,
            receipt,
            session,
            current,
            input,
            correlationId,
            driveSubject,
            true,
          );
          // Ruling 4: the job row, the schedule row, the jobConfig file, and the three uploads
          // commit together. No execution starts; the first run comes from the schedule trigger.
          const written = await writeConfirmSchedule(
            deps,
            client,
            creation,
            start,
            rule,
          );
          uploaded = written.uploaded;
        });
      } catch (error) {
        await discardConfirmSchedule(deps, uploaded);
        if (committed) {
          deps.schedules.translate(error);
          throw error;
        }
        if (uniqueViolation(error)) {
          const stored = await this.storedExport(
            candidateId ?? baseJobId,
            session,
            current.customerId,
          );
          if (stored) return { receipt: stored, existing: true };
        }
        const retryable = isJobFileExists(error);
        if (retryable && attempt + 1 < MAX_CONFIRM_ATTEMPTS) continue;
        deps.schedules.translate(error);
        if (retryable)
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        throw error;
      }
      if (committed) {
        const stored = await this.storedExport(
          committed,
          session,
          current.customerId,
        );
        if (stored) return { receipt: stored, existing: true };
        throw new ServiceUnavailableException({
          reason: 'job-store-unavailable',
        });
      }
      if (!receipt)
        throw new ServiceUnavailableException({
          reason: 'job-store-unavailable',
        });
      return {
        receipt: await this.attachSchedule(
          receipt,
          session,
          current.customerId,
        ),
        existing: false,
      };
    }
    throw new ServiceUnavailableException({
      reason: 'job-store-unavailable',
    });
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
