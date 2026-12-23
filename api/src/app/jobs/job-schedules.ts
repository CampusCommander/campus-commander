import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DEFAULT_CUSTOMER_TIME_ZONE,
  InvalidScheduleError,
  JOB_BATCH_INPUT_MAX_BYTES,
  jobScheduleRowSchema,
  parseJobScheduleBody,
  resolveJobScheduleBody,
  type JobSchedule,
  type JobScheduleBody,
  type JobScheduleRow,
  type ResolvedJobScheduleBody,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import { ConfigurationService } from '../configuration/configuration.service';
import type { GoogleConnectionListener } from '../auth/google-connection.listener';
import { OrchestrationService } from '../orchestration/orchestration.service';
import {
  scheduleFlowDocument,
  scheduleFlowId,
  type ScheduleFlowSchedule,
  type ScheduleJobWorkflow,
} from './job-schedule-flow';
import { JobScheduleReads } from './job-schedule-reads';
import { JOB_WORKFLOWS } from './job-workflows';

/**
 * The schedule routes of design section 14 slice 11a (Rulings 4 to 8), with the flow transactions
 * and seeded system schedules of slice 11b (Rulings 4 and 11).
 *
 * Every authority decision sits in one SQL writer, so the service reads nothing before it calls
 * the writer and maps each refusal to its answer. Each write holds its job row lock across the
 * Kestra calls in one database transaction: a Kestra fault rolls the row back and answers 503
 * `orchestration-unavailable`. The read routes call no Kestra.
 */

/** The Kestra methods of the schedule and job flows. */
export type ScheduleOrchestration = Pick<
  OrchestrationService,
  | 'putScheduleFlow'
  | 'deleteScheduleFlow'
  | 'scheduleFlowMatches'
  | 'deployJobFlows'
  | 'deployDetailExpiryFlow'
>;

/** One schedule flow that this request uploaded, with its exact source and lock identity. */
export type ScheduleUploadedFlow = {
  id: string;
  document: string;
  jobId: string;
  customerId: string;
};

/** The one creation answer of `cc.ensure_system_schedules`. */
const seededEntrySchema = z.object({
  type: z.string(),
  customerId: z.string(),
  jobId: z.uuid(),
  displayId: z.string(),
  requestedBy: z.uuid(),
  correlationId: z.uuid(),
  batchSize: z.number().int(),
  batchConcurrency: z.number().int(),
  createdOn: z.string(),
  schedule: jobScheduleRowSchema.extend({
    nextRunAt: z.unknown().optional(),
  }),
});

/** The statement surface of a schedule connection and of one schedule transaction client. */
export type ScheduleDatabaseClient = {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
};

/** The database surface of the schedule service. */
export interface ScheduleDatabase {
  connection: ScheduleDatabaseClient;
  transaction<T>(
    run: (client: ScheduleDatabaseClient) => Promise<T>,
  ): Promise<T>;
}

/** The actor of one schedule write, as the SQL writers take it. */
export type ScheduleActor = {
  identity: { id: string; permissionVersion: number };
};

/** The create transaction arguments of `createOnClient` (slice 11c2 Ruling 8). */
export interface CreateOnClientRequest {
  session: ScheduleActor;
  customerId: string;
  displayId: string;
  rule: ResolvedJobScheduleBody;
  correlationId: string;
  /**
   * Runs after the schedule SQL insert and before the two job flow uploads: the jobConfig write
   * of a scheduled start (slice 11c2 Ruling 4 step 3).
   */
  afterInsert?: () => Promise<void>;
}

@Injectable()
export class JobSchedulesService implements OnApplicationBootstrap {
  private readonly orchestration: ScheduleOrchestration;
  private readonly storeFactory: (location: string) => Promise<JobFileStore>;
  private readonly reads: JobScheduleReads;
  /** The in-flight start-time Kestra work that the bootstrap hook starts. */
  private startWork: Promise<void> = Promise.resolve();

  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: ScheduleDatabase,
    now: () => Date = () => new Date(),
    orchestration?: ScheduleOrchestration,
    storeFactory?: (location: string) => Promise<JobFileStore>,
    reads?: JobScheduleReads,
    connectionListener?: GoogleConnectionListener,
  ) {
    this.orchestration =
      orchestration ?? new OrchestrationService(configuration);
    this.storeFactory =
      storeFactory ?? ((location) => createJobFileStore({ location }));
    this.reads = reads ?? new JobScheduleReads(database, now);
    connectionListener?.register(() => this.connectionConfirmed());
  }

  /** The guards of the start hook and of the connection-confirmed seed. */
  private ensureAllowed(): boolean {
    const deployment = this.configuration.deployment;
    return (
      deployment?.phase === 3 &&
      Boolean(deployment.services?.kestra) &&
      Boolean(deployment.services?.applicationDatabase) &&
      Boolean(deployment.artifacts?.location) &&
      typeof (this.database as { transaction?: unknown }).transaction ===
        'function'
    );
  }

  /** Log one ensure fault in the start-hook form; the caller never rethrows it. */
  private logEnsureFault(error: unknown): void {
    console.error(
      `System schedule ensure failed cause=${error instanceof Error ? error.name : 'unknown'}`,
    );
  }

  /**
   * Ruling 11: on each API start, after the migrations, the API ensures the two seeded sync
   * schedules and deploys the detail expiry flow. The SQL answer names only the entries it
   * created, so a second start writes nothing.
   *
   * Both calls reach Kestra. The hook starts the work and returns at once, so the API listens
   * and serves while Kestra is stopped. A fault is logged and retried on the next start; it
   * never stops API startup.
   */
  onApplicationBootstrap(): void {
    if (!this.ensureAllowed()) return;
    this.startWork = this.ensureOnStart();
  }

  /** Resolves when the start-time Kestra work of this instance has settled. */
  async startupSettled(): Promise<void> {
    await this.startWork;
  }

  /**
   * The start-time Kestra work. Each call logs its fault; neither call rejects the hook.
   */
  private async ensureOnStart(): Promise<void> {
    try {
      await this.ensureSystemSchedules();
    } catch (error) {
      this.logEnsureFault(error);
    }
    try {
      await this.orchestration.deployDetailExpiryFlow();
    } catch (error) {
      console.error(
        `Detail expiry flow deploy failed cause=${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }

  /**
   * FX-1: after `cc.confirm_google_customer` commits, start the idempotent system schedule
   * ensure. The confirm answer does not wait for the seed. A fault logs its cause and never
   * changes the confirm answer.
   */
  private connectionConfirmed(): void {
    try {
      if (!this.ensureAllowed()) return;
      void this.ensureSystemSchedules().catch((error) =>
        this.logEnsureFault(error),
      );
    } catch (error) {
      this.logEnsureFault(error);
    }
  }

  private actor(session: ScheduleActor) {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async query(sql: string, values: unknown[]) {
    return await this.raw(this.database.connection, sql, values);
  }

  private async raw(
    client: ScheduleDatabaseClient,
    sql: string,
    values: unknown[],
  ): Promise<unknown> {
    try {
      return (await client.query(sql, values)).rows[0]?.['result'];
    } catch (error) {
      this.translate(error);
    }
  }

  private async result(
    client: ScheduleDatabaseClient,
    sql: string,
    values: unknown[],
  ): Promise<Record<string, unknown>> {
    const value = await this.raw(client, sql, values);
    if (value === null || typeof value !== 'object')
      throw new ServiceUnavailableException({
        error: 'schedule-store-unavailable',
      });
    return value as Record<string, unknown>;
  }

  /** Rulings 4 and 6: one refusal, one answer, and no detail of a job that a person cannot see. */
  translate(error: unknown): never {
    if (error instanceof HttpException) throw error;
    const parsed = z
      .object({ code: z.string(), detail: z.string().optional() })
      .safeParse(error);
    if (parsed.success && parsed.data.code === '42501')
      throw new ForbiddenException({ error: 'forbidden' });
    if (parsed.success && parsed.data.code === '22023') {
      const detail = parsed.data.detail ?? '';
      if (detail === 'job-not-found')
        throw new NotFoundException({ error: 'job-not-found' });
      if (detail === 'schedule-not-found')
        throw new NotFoundException({ error: 'schedule-not-found' });
      if (detail === 'job-type-unavailable')
        throw new ConflictException({ error: 'job-type-unavailable' });
      if (detail === 'schedule-exists')
        throw new ConflictException({ error: 'schedule-exists' });
      if (detail === 'job-busy')
        throw new ConflictException({ error: 'job-busy' });
      if (detail === 'schedule-protected')
        throw new ConflictException({ error: 'schedule-protected' });
      if (detail.startsWith('job-type-unschedulable|')) {
        const [, type, action] = detail.split('|');
        throw new ConflictException({
          error: 'job-type-unschedulable',
          type,
          action: action === '' ? null : action,
        });
      }
      if (detail === 'forbidden')
        throw new ForbiddenException({ error: 'forbidden' });
      throw new BadRequestException({ error: 'invalid-schedule' });
    }
    if (
      parsed.success &&
      ['23514', '23502', '22P02', '22007', '22008'].includes(parsed.data.code)
    )
      throw new BadRequestException({ error: 'invalid-schedule' });
    throw new ServiceUnavailableException({
      error: 'schedule-store-unavailable',
    });
  }

  /** A Kestra fault rolls the transaction back and answers 503 `orchestration-unavailable`. */
  private async kestra<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new ServiceUnavailableException(
        { error: 'orchestration-unavailable' },
        { cause: error },
      );
    }
  }

  /** The 11a SQL row, as the template and the flow upload read it. */
  private record(row: Record<string, unknown>): JobScheduleRow {
    return jobScheduleRowSchema.parse(row);
  }

  /** The registered workflow of one job type; an unregistered type refuses before any upload. */
  private workflowOf(type: string): ScheduleJobWorkflow {
    const workflow = JOB_WORKFLOWS.get(type);
    if (workflow !== 'job_execution' && workflow !== 'job_execution_poll')
      throw new ConflictException({ error: 'job-type-unavailable' });
    return workflow;
  }

  /** Pair the job type with its registered workflow, or refuse before any upload. */
  private resolvedType(type: string | null): {
    type: string;
    workflow: ScheduleJobWorkflow;
  } {
    if (type === null)
      throw new ConflictException({ error: 'job-type-unavailable' });
    return { type, workflow: this.workflowOf(type) };
  }

  /**
   * Read the job type of one schedule write target in the current transaction, before the SQL
   * writer locks the job row. A missing row answers null; the SQL writer then decides the
   * refusal. The type never changes after job creation.
   */
  private async scheduledType(
    client: ScheduleDatabaseClient,
    customerId: string,
    displayId: string,
  ): Promise<string | null> {
    const rows = (
      await client.query(
        'SELECT type FROM cc.jobs WHERE customer_id = $1 AND display_id = $2 AND deleted_at IS NULL',
        [customerId, displayId],
      )
    ).rows;
    const type = rows[0]?.['type'];
    return typeof type === 'string' ? type : null;
  }

  /** Build the exact flow source of one upload and its cleanup lock identity. */
  private uploadedFlow(
    customerId: string,
    jobId: unknown,
    correlationId: unknown,
    schedule: JobScheduleRow,
    type: string,
  ): ScheduleUploadedFlow {
    const parsedJobId = z.uuid().parse(jobId);
    const parsedCorrelationId = z.uuid().parse(correlationId);
    const workflow = this.workflowOf(type);
    const id = scheduleFlowId(schedule.scheduleId);
    const document = scheduleFlowDocument({
      schedule: schedule as unknown as ScheduleFlowSchedule,
      customerId,
      jobId: parsedJobId,
      correlationId: parsedCorrelationId,
      operationId: randomUUID(),
      workflow,
    });
    return { id, document, jobId: parsedJobId, customerId };
  }

  /**
   * Delete one uploaded flow once after a commit fault. The first source check runs without a
   * database lock and leaves a flow that a newer operation already replaced. The job row lock
   * then serializes a second source check and the DELETE with every schedule writer. Each upload
   * holds one operation ID, so a source match under the lock proves ownership of this upload; a
   * newer successful operation serves a different document even with the same rule and
   * correlation ID. A cleanup fault stays swallowed.
   */
  async discardUploaded(flow: ScheduleUploadedFlow | undefined): Promise<void> {
    if (flow === undefined) return;
    try {
      if (
        !(await this.orchestration.scheduleFlowMatches(flow.id, flow.document))
      )
        return;
      await this.writeTransaction(async (client) => {
        await this.raw(
          client,
          'SELECT cc.lock_job_schedule_flow($1,$2) AS result',
          [flow.customerId, flow.jobId],
        );
        if (
          !(await this.orchestration.scheduleFlowMatches(
            flow.id,
            flow.document,
          ))
        )
          return;
        await this.orchestration.deleteScheduleFlow(flow.id);
      });
    } catch {
      /* A cleanup fault stays swallowed. */
    }
  }

  /**
   * One schedule write transaction. The transaction holds the job row lock across Kestra calls
   * that can each take seconds, so it turns off the pool idle-in-transaction deadline locally.
   * The pool default stays in force for every other transaction and after COMMIT or ROLLBACK.
   */
  private async writeTransaction<T>(
    run: (client: ScheduleDatabaseClient) => Promise<T>,
  ): Promise<T> {
    return await this.database.transaction(async (client) => {
      await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      return await run(client);
    });
  }

  /**
   * The connected customer of a schedule request. The lookup checks the session principal only:
   * the read and every writer decide the job authority of Ruling 4 through the job visibility
   * rule, so the requester of a job reaches the predicate without a Jobs permission.
   */
  async customer(session: SessionResponse): Promise<string> {
    const customerId = await this.query(
      'SELECT cc.job_schedule_customer($1,$2) AS result',
      this.actor(session),
    );
    if (typeof customerId !== 'string')
      throw new ServiceUnavailableException({ reason: 'connection-required' });
    return customerId;
  }

  /** The read of Ruling 6 through the 11c reader: the full schedule answer of Ruling 1. */
  async read(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<JobSchedule | null> {
    return await this.reads.readByJob(session, customerId, displayId);
  }

  /** The body becomes one rule. An absent zone takes the effective customer zone. */
  private async rule(
    session: SessionResponse,
    body: unknown,
  ): Promise<ResolvedJobScheduleBody> {
    try {
      const parsed: JobScheduleBody = parseJobScheduleBody(body);
      if (parsed.timeZone !== undefined)
        return resolveJobScheduleBody(parsed, parsed.timeZone);
      const timeZone = await this.query(
        'SELECT cc.job_schedule_time_zone($1,$2) AS result',
        this.actor(session),
      );
      return resolveJobScheduleBody(
        parsed,
        typeof timeZone === 'string' ? timeZone : DEFAULT_CUSTOMER_TIME_ZONE,
      );
    } catch (error) {
      if (error instanceof InvalidScheduleError)
        throw new BadRequestException({ error: 'invalid-schedule' });
      throw error;
    }
  }

  private ruleValues(rule: ResolvedJobScheduleBody): unknown[] {
    return [
      rule.frequency,
      rule.weekdays ?? null,
      rule.weekInterval ?? null,
      rule.monthEdge ?? null,
      rule.monthWeekday ?? null,
      rule.monthWeekdayPosition ?? null,
      rule.runTime,
      rule.timeZone,
      rule.startDate,
      rule.endDate ?? null,
    ];
  }

  /**
   * Ruling 8: the create transaction on the caller's client. Its own create route calls it inside
   * its own transaction; a scheduled start confirmation calls it inside the confirmation
   * transaction with `afterInsert` writing the jobConfig. The order stays the SQL insert, the
   * optional `afterInsert`, both job flows, the schedule flow, and then the caller's commit.
   */
  async createOnClient(
    client: ScheduleDatabaseClient,
    request: CreateOnClientRequest,
  ): Promise<{ scheduleId: string; uploadedFlow: ScheduleUploadedFlow }> {
    const type = await this.scheduledType(
      client,
      request.customerId,
      request.displayId,
    );
    const result = await this.result(
      client,
      'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        ...this.actor(request.session),
        request.customerId,
        request.displayId,
        request.correlationId,
        ...this.ruleValues(request.rule),
      ],
    );
    const schedule = this.record(result['schedule'] as Record<string, unknown>);
    const batchConcurrency = Number(
      (result['settings'] as Record<string, unknown>)['batchConcurrency'],
    );
    const resolved = this.resolvedType(type);
    await request.afterInsert?.();
    await this.kestra(() =>
      this.orchestration.deployJobFlows(batchConcurrency, resolved.workflow),
    );
    const uploaded = this.uploadedFlow(
      request.customerId,
      result['jobId'],
      result['correlationId'],
      schedule,
      resolved.type,
    );
    await this.kestra(() =>
      this.orchestration.putScheduleFlow(uploaded.id, uploaded.document),
    );
    return { scheduleId: schedule.scheduleId, uploadedFlow: uploaded };
  }

  async create(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    body: unknown,
    correlationId: string,
  ): Promise<JobSchedule> {
    const rule = await this.rule(session, body);
    let uploadedFlow: ScheduleUploadedFlow | undefined;
    let scheduleId = '';
    try {
      scheduleId = await this.writeTransaction(async (client) => {
        const created = await this.createOnClient(client, {
          session,
          customerId,
          displayId,
          rule,
          correlationId,
        });
        uploadedFlow = created.uploadedFlow;
        return created.scheduleId;
      });
    } catch (error) {
      await this.discardUploaded(uploadedFlow);
      this.translate(error);
    }
    return await this.reads.readById(session, customerId, scheduleId);
  }

  async change(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    body: unknown,
    correlationId: string,
  ): Promise<JobSchedule> {
    const rule = await this.rule(session, body);
    let uploadedFlow: ScheduleUploadedFlow | undefined;
    let scheduleId = '';
    try {
      scheduleId = await this.writeTransaction(async (client) => {
        const type = await this.scheduledType(client, customerId, displayId);
        const result = await this.result(
          client,
          'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            ...this.actor(session),
            customerId,
            displayId,
            correlationId,
            ...this.ruleValues(rule),
          ],
        );
        const schedule = this.record(
          result['schedule'] as Record<string, unknown>,
        );
        const resolved = this.resolvedType(type);
        const flowId = scheduleFlowId(schedule.scheduleId);
        // Ruling 4 change order: the SQL update, the DELETE of the old flow, the POST of the new
        // flow, then the commit.
        await this.kestra(() => this.orchestration.deleteScheduleFlow(flowId));
        const uploaded = this.uploadedFlow(
          customerId,
          result['jobId'],
          result['correlationId'],
          schedule,
          resolved.type,
        );
        await this.kestra(() =>
          this.orchestration.putScheduleFlow(uploaded.id, uploaded.document),
        );
        uploadedFlow = uploaded;
        return schedule.scheduleId;
      });
    } catch (error) {
      await this.discardUploaded(uploadedFlow);
      this.translate(error);
    }
    return await this.reads.readById(session, customerId, scheduleId);
  }

  async setEnabled(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    enabled: boolean,
    correlationId: string,
  ): Promise<JobSchedule> {
    let uploadedFlow: ScheduleUploadedFlow | undefined;
    let scheduleId = '';
    try {
      scheduleId = await this.writeTransaction(async (client) => {
        const type = enabled
          ? await this.scheduledType(client, customerId, displayId)
          : null;
        const result = await this.result(
          client,
          'SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result',
          [
            ...this.actor(session),
            customerId,
            displayId,
            enabled,
            correlationId,
          ],
        );
        const schedule = this.record(
          result['schedule'] as Record<string, unknown>,
        );
        const resolved = enabled ? this.resolvedType(type) : null;
        const flowId = scheduleFlowId(schedule.scheduleId);
        // Ruling 4 pause and resume: pause deletes the flow and leaves `enabled` false at commit;
        // resume deletes any old flow (a self-paused schedule still holds one) and posts the new
        // flow before the commit sets `enabled` true.
        await this.kestra(() => this.orchestration.deleteScheduleFlow(flowId));
        if (resolved !== null) {
          const uploaded = this.uploadedFlow(
            customerId,
            result['jobId'],
            result['correlationId'],
            schedule,
            resolved.type,
          );
          await this.kestra(() =>
            this.orchestration.putScheduleFlow(uploaded.id, uploaded.document),
          );
          uploadedFlow = uploaded;
        }
        return schedule.scheduleId;
      });
    } catch (error) {
      await this.discardUploaded(uploadedFlow);
      this.translate(error);
    }
    return await this.reads.readById(session, customerId, scheduleId);
  }

  async remove(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<null> {
    try {
      return await this.writeTransaction(async (client) => {
        // Ruling 4 keeps the part a answer of the SQL writer unchanged. The writer holds the job
        // row lock, deletes the row, and answers the deleted schedule ID, so the flow identity
        // comes from the same locked row as the deletion.
        const result = await this.result(
          client,
          'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
          [...this.actor(session), customerId, displayId, correlationId],
        );
        const scheduleId = z.uuid().parse(result['deletedScheduleId']);
        await this.kestra(() =>
          this.orchestration.deleteScheduleFlow(scheduleFlowId(scheduleId)),
        );
        return null;
      });
    } catch (error) {
      this.translate(error);
    }
  }

  /**
   * Ruling 11: the idempotent ensure of the two seeded sync schedules. The SQL function reads
   * the connection fence first and writes nothing when both schedules exist. Inside the same
   * transaction and under the job row locks it writes one jobConfig per created job and uploads
   * both job flows with the effective setting and then the schedule flow. A commit fault after
   * an upload deletes each uploaded flow once.
   */
  async ensureSystemSchedules(): Promise<void> {
    const location = this.configuration.deployment?.artifacts?.location;
    if (location === undefined || location.length === 0) return;
    const uploadedFlows: ScheduleUploadedFlow[] = [];
    try {
      await this.writeTransaction(async (client) => {
        const result = await this.result(
          client,
          'SELECT cc.ensure_system_schedules($1) AS result',
          [this.configuration.jobBatchConcurrency ?? null],
        );
        if (result['ready'] !== true) return;
        const entries = z.array(seededEntrySchema).parse(result['created']);
        const planned = entries.map((entry) => ({
          entry,
          workflow: this.workflowOf(entry.type),
        }));
        for (const { entry, workflow } of planned) {
          const store = await this.storeFactory(location);
          await store.writeJson(
            jobConfigPath(entry.jobId),
            {
              type: entry.type,
              createdBy: entry.requestedBy,
              createdOn: entry.createdOn,
              options: {},
              data: {},
              jobId: entry.jobId,
              customerId: entry.customerId,
              batchSize: entry.batchSize,
              correlationId: entry.correlationId,
            },
            JOB_BATCH_INPUT_MAX_BYTES,
          );
          await this.kestra(() =>
            this.orchestration.deployJobFlows(entry.batchConcurrency, workflow),
          );
          const schedule = entry.schedule;
          const uploaded = this.uploadedFlow(
            entry.customerId,
            entry.jobId,
            entry.correlationId,
            schedule,
            entry.type,
          );
          await this.kestra(() =>
            this.orchestration.putScheduleFlow(uploaded.id, uploaded.document),
          );
          uploadedFlows.push(uploaded);
        }
      });
    } catch (error) {
      for (const flow of uploadedFlows) await this.discardUploaded(flow);
      throw error;
    }
  }
}
