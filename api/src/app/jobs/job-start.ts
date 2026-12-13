import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  createJobFileStore,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import type { SessionResponse } from '@campus/application-contracts';
import { z } from 'zod';
import type { OrchestrationService } from '../orchestration/orchestration.service';
import type { JobsDatabase } from './jobs';
import { JOB_WORKFLOWS } from './job-workflows';

/**
 * The API start path of the job execution pattern (design sections 5.3 and 6.4, slice 5 scope
 * item 6). The order is binding: the authority check and the job row first, then jobConfig, then
 * the Kestra start. A refused person therefore writes no file and starts no execution (guard G9).
 *
 * The file holds the job metadata and the job data, and every step reads it. Kestra receives the
 * three identities only (design 6.4).
 */

/** The jobConfig size cap of the step frame (`worker/src/job-steps.ts`, design 5.3). */
const maximumJobConfigBytes = 64 * 1024 * 1024;

/** The request of one job start. */
export interface JobStartInput {
  session: SessionResponse;
  customerId: string;
  type: string;
  options: Record<string, unknown>;
  data: Record<string, unknown>;
  /** The item count of the job data, or null for a type whose data is "all entities". */
  targetCount: number | null;
  /** The action that the person chose, for example a status action. Job metadata (ruling 05:00). */
  action?: string | null;
  targetOrgUnitPaths: readonly string[] | null;
  correlationId: string;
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
  customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  type: z.string().min(1).max(64),
  options: z.record(z.string(), z.unknown()),
  data: z.record(z.string(), z.unknown()),
  targetCount: z.number().int().min(1).max(100_000).nullable(),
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
function translateCreate(error: unknown): never {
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

  constructor(options: JobStartOptions) {
    this.database = options.database;
    this.orchestration = options.orchestration;
    this.location = options.location;
    this.installerBatchConcurrency = options.installerBatchConcurrency;
    this.workflows = options.workflows ?? JOB_WORKFLOWS;
    this.store =
      options.store ?? ((location) => createJobFileStore({ location }));
  }

  /**
   * Create the job row, write jobConfig, and start the job workflow, in that order. An
   * unregistered type answers 409 before any call, so it writes no file and starts no execution.
   */
  async start(input: JobStartInput): Promise<JobStartAnswer> {
    const values = startInput.safeParse(input);
    if (!values.success)
      throw new BadRequestException({ reason: 'invalid-job' });
    const parsed = values.data;
    const workflow = this.workflows.get(parsed.type);
    if (workflow === undefined)
      throw new ConflictException({ reason: 'job-type-unavailable' });
    const jobId = randomUUID();
    // The job row comes first, because a refused person writes no file (guard G9).
    const row = await this.create(
      input.session,
      jobId,
      parsed.type,
      workflow,
      parsed.customerId,
      parsed.targetCount,
      parsed.action ?? null,
      parsed.targetOrgUnitPaths,
      parsed.correlationId,
    );
    await this.writeConfig(jobId, row, parsed, input.session);
    const kestraExecutionId = await this.startExecution(
      parsed.customerId,
      jobId,
      parsed.correlationId,
      row.batchConcurrency,
    );
    return { jobId, displayId: row.displayId, kestraExecutionId };
  }

  /** The one `cc.create_job` call of a start. */
  private async create(
    session: SessionResponse,
    jobId: string,
    type: string,
    workflow: string,
    customerId: string,
    targetCount: number | null,
    action: string | null,
    targetOrgUnitPaths: readonly string[] | null,
    correlationId: string,
  ) {
    let rows: Record<string, unknown>[];
    const values = [
      session.identity.id,
      session.identity.permissionVersion,
      customerId,
      jobId,
      type,
      workflow,
      targetCount,
      targetOrgUnitPaths,
      correlationId,
      this.installerBatchConcurrency,
      action,
    ];
    try {
      rows = fullSyncTypes.has(type)
        ? (
            await this.database.connection.query(
              'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
              [
                session.identity.id,
                session.identity.permissionVersion,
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
            await this.database.connection.query(
              'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
              values,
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
    return answer.data;
  }

  /** The one jobConfig write of a start, under the cap of the step frame (design 5.3). */
  private async writeConfig(
    jobId: string,
    row: z.infer<typeof createJobAnswer>,
    values: z.infer<typeof startInput>,
    session: SessionResponse,
  ): Promise<void> {
    try {
      await (
        await this.store(this.location)
      ).writeJson(
        jobConfigPath(jobId),
        {
          type: values.type,
          createdBy: session.identity.id,
          createdOn: row.createdAt,
          options: values.options,
          data: values.data,
          jobId,
          customerId: values.customerId,
          batchSize: row.batchSize,
          correlationId: values.correlationId,
        },
        maximumJobConfigBytes,
      );
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
  }

  /** The one Kestra start of a start. A fault answers 503 and leaves the row. */
  private async startExecution(
    customerId: string,
    jobId: string,
    correlationId: string,
    batchConcurrency: number,
  ): Promise<string> {
    try {
      return await this.orchestration.startJobExecution({
        customerId,
        jobId,
        correlationId,
        batchConcurrency,
      });
    } catch (error) {
      throw new ServiceUnavailableException(
        { reason: 'orchestration-unavailable' },
        { cause: error },
      );
    }
  }
}
