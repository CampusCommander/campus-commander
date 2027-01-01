import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULT_FILE_LIMITS,
  JOB_RESULTS_MAX_BYTES,
  jobResultsUpperBound,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import { z } from 'zod';
import type { OrchestrationService } from '../orchestration/orchestration.service';
import { OrchestrationStartError } from '../orchestration/orchestration-start-error';
import type { JobsDatabase } from './jobs';
import { JOB_WORKFLOWS } from './job-workflows';

/**
 * The API start path of the job execution pattern (design sections 5.3 and 6.4, slice 5 scope
 * item 6). The order is binding: the authority check and the job row first, then jobConfig, then
 * the Kestra start. A refused person therefore writes no file and starts no execution (guard G9).
 *
 * The file holds the job metadata and the job data, and every step reads it. Kestra receives the
 * three identities only (design 6.4).
 *
 * Slice 6a splits the path into `create` on a caller's transaction client, the jobConfig write,
 * and the launch. `start` stays their composition (slice 6a scope item 9), and the confirmation
 * switch runs `create` inside its own transaction.
 */

/**
 * The jobConfig size cap of the step frame (`worker/src/job-steps.ts`, design 5.3). Review round 1
 * R4: the old 64 MiB cap refused a supported preview after its confirmation committed. The cap is
 * now the largest one-batch input of the shared contracts, so the API writer and the worker reader
 * derive it from one place and a raised bound moves both together. A confirmation above it is
 * refused before the job row commits.
 */
export const MAXIMUM_JOB_CONFIG_BYTES = JOB_BATCH_INPUT_MAX_BYTES;

/**
 * The largest item count of one start. The confirmation builds one item per eligible target,
 * so the job data never holds more items than the shared job result bound permits.
 */
export const MAXIMUM_JOB_ITEMS = JOB_RESULT_FILE_LIMITS.items;

/**
 * The aggregate results-file cap of the step frame (`worker/src/job-steps.ts`, design 5.6;
 * review rounds 3 R4c and 4 R4d). The frame serializes the whole document into one string, so the
 * cap is the string capacity of the runtime rather than a larger arithmetic bound, and the
 * confirmation refuses a start whose own bound exceeds it before the job row.
 */
export const MAXIMUM_JOB_RESULTS_BYTES = JOB_RESULTS_MAX_BYTES;

/**
 * The principal of one start, as a route holds it. `cc.create_job` reads the ID and the permission
 * version only, so a confirmation switch passes the two values of its own request.
 */
export interface JobStartSession {
  identity: { id: string; permissionVersion: number };
}

/** The request of one job start. */
export interface JobStartInput {
  /** The principal that creates the job. `cc.create_job` holds the authority check. */
  session: JobStartSession;
  /**
   * The job ID that the caller derives, for example the name-based UUID of a plan ID (slice 8a
   * Ruling 8). Without it, `create` answers a random UUID as before.
   */
  jobId?: string;
  customerId: string;
  type: string;
  options: Record<string, unknown>;
  data: Record<string, unknown>;
  /**
   * The finished JSON text of `data` as bytes (card S5-B8, R72). When it is given, `writeConfig`
   * streams it into the `data` slot of the config instead of serializing `data`, so a caller that
   * holds its items as JSON text alone writes the byte-equal file. `configOf` and `jobConfigBytes`
   * account for it under the same keys.
   */
  dataParts?: Uint8Array;
  /** The item count of the job data, or null for a type whose data is "all entities". */
  targetCount: number | null;
  /** The action that the person chose, for example a status action. Job metadata (ruling 05:00). */
  action?: string | null;
  targetOrgUnitPaths: readonly string[] | null;
  correlationId: string;
}

/** The configuration input of one confirmation transaction, without the start class name. */
export type ScheduledStartInput = JobStartInput;

/** The job row of one `cc.create_job` call, before its jobConfig exists. */
export interface JobCreation {
  jobId: string;
  displayId: string;
  batchSize: number;
  createdAt: string;
  batchConcurrency: number;
}

/** The answer of one job start. */
export interface JobStartAnswer {
  jobId: string;
  displayId: string;
  kestraExecutionId: string;
}

/**
 * The job types whose admission function is `cc.create_full_sync_job` (slice 7b). The eng-lead
 * note of 2026-12-12 23:30 forbids a second `cc.create_job` replacement, so the wrapper repeats
 * the domain authority and the one-sync-at-a-time refusal around the released function.
 */
const fullSyncTypes: ReadonlySet<string> = new Set([
  'deviceFullSync',
  'userFullSync',
]);

/**
 * A start that certainly created no Kestra execution. The caller may remove the accepted job row
 * (owner answer 3). The response body stays the generic 503 `orchestration-unavailable`.
 */
export class DefiniteOrchestrationUnavailable extends ServiceUnavailableException {
  constructor(cause?: unknown) {
    super({ reason: 'orchestration-unavailable' }, { cause });
    this.name = 'DefiniteOrchestrationUnavailable';
  }
}

/**
 * A jobConfig write that failed after the job row exists (card S5-B8 scope 6). It answers as the
 * start path always answers a store fault, 503 `job-store-unavailable`, and Execute alone removes
 * the accepted row for it, because no execution can have begun before the config exists.
 */
export class JobConfigWriteFailed extends ServiceUnavailableException {
  constructor(cause?: unknown) {
    super({ reason: 'job-store-unavailable' }, { cause });
    this.name = 'JobConfigWriteFailed';
  }
}

/** The marker that takes the place of `data` while `writeConfig` streams `dataParts`. */
const DATA_PARTS_MARKER =
  'cc-job-config-data-parts:1c1d5f8e-6b7a-4e2d-8a57-2f3c4b5d6e7f';

/** The chunk size of one streamed `dataParts` write. */
const DATA_PARTS_CHUNK_BYTES = 64 * 1024;

export interface JobStartOptions {
  database: JobsDatabase;
  orchestration: Pick<OrchestrationService, 'startJobExecution'>;
  /** The storage root of design 5.1 (`config.artifacts.location`). */
  location: string;
  /** The installer "Parallel batches" value (`configuration.jobBatchConcurrency`). */
  installerBatchConcurrency: number | null;
  /** The workflow of each job type. The production registry is empty. */
  workflows?: ReadonlyMap<string, string>;
  store?: (location: string) => Promise<JobFileStore>;
  /** The jobConfig cap. A test lowers it; the production default is the shared contract bound. */
  maximumJobConfigBytes?: number;
  /** The aggregate results cap. A test lowers it; the default is the frame's shared bound. */
  maximumJobResultsBytes?: number;
}

/** One query surface, so `create` runs on the caller's transaction client. */
export interface JobCreateClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The answer row of `cc.create_job`. */
const createJobAnswer = z.object({
  jobId: z.uuid(),
  displayId: z.string(),
  batchSize: z.number().int(),
  createdAt: z.string(),
  batchConcurrency: z.number().int(),
});

/** The accepted input of one start. */
const startInput = z.object({
  session: z.object({
    identity: z.object({
      id: z.uuid(),
      permissionVersion: z.number().int().min(1),
    }),
  }),
  jobId: z.uuid().optional(),
  customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  type: z.string().min(1).max(64),
  options: z.record(z.string(), z.unknown()),
  data: z.record(z.string(), z.unknown()),
  dataParts: z.instanceof(Uint8Array).optional(),
  targetCount: z.number().int().min(1).max(MAXIMUM_JOB_ITEMS).nullable(),
  action: z
    .string()
    .regex(/^[a-z][a-z-]{0,63}$/)
    .nullable()
    .optional(),
  targetOrgUnitPaths: z.array(z.string()).nullable(),
  correlationId: z.uuid(),
});

/**
 * Map one refusal of `cc.create_job` to the answer of the start path. An access refusal answers
 * 403 `permission-changed`, a changed or disabled connection answers the existing 409
 * `connection-changed` (review round 1, R9), and a type that the production registry does not map
 * answers 409 `job-type-unavailable`. Every other fault is an infrastructure fault.
 */
export function translateCreate(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z
    .object({ code: z.string(), detail: z.string().optional() })
    .safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (
    parsed.success &&
    parsed.data.code === 'P0001' &&
    parsed.data.detail === 'connection-changed'
  )
    throw new ConflictException({ reason: 'connection-changed' });
  if (parsed.success && parsed.data.code === '22023') {
    if (parsed.data.detail === 'job-type-unavailable')
      throw new ConflictException({ reason: 'job-type-unavailable' });
    if (parsed.data.detail === 'permission-changed')
      throw new ForbiddenException({ reason: 'permission-changed' });
  }
  // One full sync of an entity type at a time (design 7.2, guard G8). A second request answers
  // the reason that the released route answered.
  if (parsed.success && parsed.data.code === 'P0001') {
    if (parsed.data.detail === 'device-sync-running')
      throw new ConflictException({ reason: 'device-sync-running' });
    if (parsed.data.detail === 'user-sync-running')
      throw new ConflictException({ reason: 'user-sync-running' });
  }
  throw new ServiceUnavailableException(
    { reason: 'job-store-unavailable' },
    { cause: error },
  );
}

/**
 * The items of one job data object: the elements of its item arrays. A type names one key that
 * holds the items of the job (`{ devices: [...] }`), and every result entry repeats one item.
 */
function dataItems(data: Record<string, unknown>): unknown[] {
  const items: unknown[] = [];
  for (const value of Object.values(data))
    if (Array.isArray(value)) for (const item of value) items.push(item);
  return items;
}

/** One streamed jobConfig: the prefix, the data bytes in chunks, and the suffix with newline. */
async function* configStream(
  prefix: string,
  data: Uint8Array,
  suffix: string,
): AsyncGenerator<Uint8Array> {
  yield Buffer.from(prefix, 'utf8');
  for (let at = 0; at < data.byteLength; at += DATA_PARTS_CHUNK_BYTES)
    yield data.subarray(
      at,
      Math.min(data.byteLength, at + DATA_PARTS_CHUNK_BYTES),
    );
  yield Buffer.from(`${suffix}\n`, 'utf8');
}

export class JobStart {
  private readonly database: JobsDatabase;
  private readonly orchestration: Pick<
    OrchestrationService,
    'startJobExecution'
  >;
  private readonly location: string;
  private readonly installerBatchConcurrency: number | null;
  private readonly workflows: ReadonlyMap<string, string>;
  private readonly store: (location: string) => Promise<JobFileStore>;
  /** The cap of one jobConfig write and read. The confirmation checks it before its commit. */
  readonly maximumJobConfigBytes: number;
  /** The cap of the aggregate results file that the frame writes for this start. */
  readonly maximumJobResultsBytes: number;

  constructor(options: JobStartOptions) {
    this.database = options.database;
    this.orchestration = options.orchestration;
    this.location = options.location;
    this.installerBatchConcurrency = options.installerBatchConcurrency;
    this.workflows = options.workflows ?? JOB_WORKFLOWS;
    this.store =
      options.store ?? ((location) => createJobFileStore({ location }));
    this.maximumJobConfigBytes =
      options.maximumJobConfigBytes ?? MAXIMUM_JOB_CONFIG_BYTES;
    this.maximumJobResultsBytes =
      options.maximumJobResultsBytes ?? MAXIMUM_JOB_RESULTS_BYTES;
  }

  /**
   * Create the job row, write jobConfig, and start the job workflow, in that order. An
   * unregistered type answers 409 before any call, so it writes no file and starts no execution.
   */
  async start(input: JobStartInput): Promise<JobStartAnswer> {
    const creation = await this.create(this.database.connection, input);
    return await this.launch(creation, input);
  }

  /**
   * The one `cc.create_job` call of a start, on the caller's client. A confirmation switch runs it
   * in its own transaction, so its job row commits or rolls back with the preview link.
   */
  async create(
    client: JobCreateClient,
    input: JobStartInput,
  ): Promise<JobCreation> {
    const values = startInput.safeParse(input);
    if (!values.success)
      throw new BadRequestException({ reason: 'invalid-job' });
    const parsed = values.data;
    const workflow = this.workflows.get(parsed.type);
    if (workflow === undefined)
      throw new ConflictException({ reason: 'job-type-unavailable' });
    const jobId = parsed.jobId ?? randomUUID();
    // The job row comes first, because a refused person writes no file (guard G9).
    const row = await this.createRow(
      client,
      input.session.identity.id,
      input.session.identity.permissionVersion,
      jobId,
      parsed.type,
      workflow,
      parsed.customerId,
      parsed.targetCount,
      parsed.action ?? null,
      parsed.targetOrgUnitPaths,
      parsed.correlationId,
    );
    return { jobId, ...row };
  }

  /**
   * The jobConfig write and the Kestra start of one created job. It follows the commit of
   * `create`, and a fault answers as the start path always answers it: 503, and the row keeps no
   * execution (slice 5 ruling 7).
   */
  async launch(
    creation: JobCreation,
    input: JobStartInput,
  ): Promise<JobStartAnswer> {
    await this.writeConfig(creation, input);
    const workflow = this.workflows.get(input.type);
    if (workflow !== 'job_execution' && workflow !== 'job_execution_poll')
      throw new ConflictException({ reason: 'job-type-unavailable' });
    const kestraExecutionId = await this.startExecution(
      input.customerId,
      creation.jobId,
      input.correlationId,
      creation.batchConcurrency,
      workflow,
    );
    return {
      jobId: creation.jobId,
      displayId: creation.displayId,
      kestraExecutionId,
    };
  }

  /** The one `cc.create_job` call of a start. */
  private async createRow(
    client: JobCreateClient,
    actorId: string,
    permissionVersion: number,
    jobId: string,
    type: string,
    workflow: string,
    customerId: string,
    targetCount: number | null,
    action: string | null,
    targetOrgUnitPaths: readonly string[] | null,
    correlationId: string,
  ): Promise<Omit<JobCreation, 'jobId'>> {
    let rows: Record<string, unknown>[];
    try {
      rows = fullSyncTypes.has(type)
        ? (
            await client.query(
              'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
              [
                actorId,
                permissionVersion,
                customerId,
                jobId,
                type,
                workflow,
                correlationId,
                this.installerBatchConcurrency,
              ],
            )
          ).rows
        : (
            await client.query(
              'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
              [
                actorId,
                permissionVersion,
                customerId,
                jobId,
                type,
                workflow,
                targetCount,
                targetOrgUnitPaths,
                correlationId,
                this.installerBatchConcurrency,
                action,
              ],
            )
          ).rows;
    } catch (error) {
      translateCreate(error);
    }
    const answer = createJobAnswer.safeParse(rows[0]?.['result']);
    if (!answer.success)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    return {
      displayId: answer.data.displayId,
      batchSize: answer.data.batchSize,
      createdAt: answer.data.createdAt,
      batchConcurrency: answer.data.batchConcurrency,
    };
  }

  /**
   * The one jobConfig write of a start, under the cap of the step frame (design 5.3). A fault after
   * the commit answers 503, as the start path always answers it. Slice 11c2 calls it inside a
   * scheduled confirmation transaction, so it is public (Ruling 8).
   */
  async writeConfig(
    creation: JobCreation,
    input: JobStartInput,
  ): Promise<void> {
    try {
      const target = await this.store(this.location);
      if (input.dataParts === undefined) {
        await target.writeJson(
          jobConfigPath(creation.jobId),
          this.configOf(
            creation.createdAt,
            input,
            creation.jobId,
            creation.batchSize,
          ),
          this.maximumJobConfigBytes,
        );
      } else {
        const framing = this.configFraming(
          creation.createdAt,
          input,
          creation.jobId,
          creation.batchSize,
        );
        await target.write(
          jobConfigPath(creation.jobId),
          configStream(framing.prefix, input.dataParts, framing.suffix),
          this.maximumJobConfigBytes,
        );
      }
    } catch (error) {
      throw new JobConfigWriteFailed(error);
    }
  }

  /**
   * Whether a jobConfig already exists at the job ID. A rolled-back confirmation keeps its file,
   * so a retry moves to a new job ID instead of writing onto that orphan (slice 11c2 Ruling 5).
   */
  async configExists(jobId: string): Promise<boolean> {
    return await (await this.store(this.location)).exists(jobConfigPath(jobId));
  }

  /**
   * The design 5.3 jobConfig object of one start. The capacity check and the write read this one
   * function, so the keys and the values never diverge.
   */
  configOf(
    createdOn: string,
    input: JobStartInput,
    jobId: string,
    batchSize: number,
  ): Record<string, unknown> {
    return {
      type: input.type,
      createdBy: input.session.identity.id,
      createdOn,
      options: input.options,
      data: input.data,
      jobId,
      customerId: input.customerId,
      batchSize,
      correlationId: input.correlationId,
    };
  }

  /**
   * The UTF-8 byte size of the jobConfig that `launch` writes, including the newline of
   * `writeJson` (review round 2 R4a). A caller without the created row passes the widest job ID
   * and batch size, so the answer is an upper bound of the real file. The created time of
   * `cc.create_job` is the 24-character ISO form, so a sample of that width is exact for its
   * variable part. With `dataParts`, the text of `data` counts its bytes, and the framing around
   * it has the width of the widest created row (card S5-B8, R72). A caller that knows the job
   * settings passes the exact `batchSize`, so its answer is the exact whole-file size.
   */
  jobConfigBytes(
    input: JobStartInput,
    createdOn: string,
    batchSize = 1000,
  ): number {
    if (input.dataParts === undefined)
      return Buffer.byteLength(
        `${JSON.stringify(this.configOf(createdOn, input, '0'.repeat(36), batchSize))}\n`,
        'utf8',
      );
    const framing = this.configFraming(
      createdOn,
      input,
      '0'.repeat(36),
      batchSize,
    );
    return (
      Buffer.byteLength(framing.prefix, 'utf8') +
      input.dataParts.byteLength +
      Buffer.byteLength(`${framing.suffix}\n`, 'utf8')
    );
  }

  /**
   * The JSON text before and after the `data` value, with the placeholder that `writeConfig`
   * replaces with `dataParts`. The text around the slot is the text that `configOf` produces, so
   * the written file stays byte-equal to the `writeJson` form.
   */
  private configFraming(
    createdOn: string,
    input: JobStartInput,
    jobId: string,
    batchSize: number,
  ): { prefix: string; suffix: string } {
    const config = this.configOf(createdOn, input, jobId, batchSize);
    config['data'] = DATA_PARTS_MARKER;
    const text = JSON.stringify(config);
    const marker = JSON.stringify(DATA_PARTS_MARKER);
    const at = text.indexOf(marker);
    if (at < 0 || text.indexOf(marker, at + 1) >= 0)
      throw new Error('The jobConfig holds no one data slot.');
    return {
      prefix: text.slice(0, at),
      suffix: text.slice(at + marker.length),
    };
  }

  /**
   * The largest aggregate results file that this start can write, in encoded bytes (design 5.6;
   * review rounds 3 R4c and 4 R4d). The frame writes one result entry per admitted item. A success
   * entry repeats its item's values and adds the observation stamp; a failure entry holds the
   * bounded reason strings only. This measure charges the larger shape of every item, so the sum
   * bounds the document. The confirmation refuses a start above `maximumJobResultsBytes` before
   * the job row and the preview link.
   */
  resultBytesUpperBound(input: JobStartInput): number {
    const items = dataItems(input.data);
    if (items.length > 0) return jobResultsUpperBound(items);
    // A type whose data holds no item array has no per-item result. The engine reads the widest
    // failure entry for each admitted item, so the answer stays an upper bound.
    const count = input.targetCount ?? MAXIMUM_JOB_ITEMS;
    return (
      JOB_RESULT_FILE_LIMITS.envelopeBytes +
      count * JOB_RESULT_FILE_LIMITS.failureEntryBytes
    );
  }

  /** The one Kestra start of a start. A fault answers 503 and leaves the row. */
  private async startExecution(
    customerId: string,
    jobId: string,
    correlationId: string,
    batchConcurrency: number,
    workflow: 'job_execution' | 'job_execution_poll',
  ): Promise<string> {
    try {
      return await this.orchestration.startJobExecution({
        customerId,
        jobId,
        correlationId,
        batchConcurrency,
        workflow,
      });
    } catch (error) {
      if (error instanceof OrchestrationStartError && error.definite)
        throw new DefiniteOrchestrationUnavailable(error);
      throw new ServiceUnavailableException(
        { reason: 'orchestration-unavailable' },
        { cause: error },
      );
    }
  }
}
