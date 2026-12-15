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
import { z } from 'zod';
import { JOB_BATCH_INPUT_MAX_BYTES } from '@campus/application-contracts';
import {
  jobScheduleSchema,
  type JobSchedule,
  type JobScheduleBody,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  type JobFileStore,
} from '@campus/job-files';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { OrchestrationService } from '../orchestration/orchestration.service';
import {
  scheduleFlowDocument,
  scheduleFlowId,
  type ScheduleFlowSchedule,
} from './job-schedule-flow';
import {
  InvalidScheduleError,
  nextRunOfSchedule,
  parseJobScheduleBody,
  resolveJobScheduleBody,
  type ResolvedJobScheduleBody,
} from './job-schedule-rule';

/**
 * The schedule routes of design section 14 slice 11a (Rulings 4 to 8), with the flow transactions
 * and seeded system schedules of slice 11b (Rulings 4 and 11).
 *
 * Every authority decision sits in one SQL writer, so the service reads nothing before it calls
 * the writer and maps each refusal to its answer. Each write holds its job row lock across the
 * Kestra calls in one database transaction: a Kestra fault rolls the row back and answers 503
 * `orchestration-unavailable`. The read routes call no Kestra.
 */

/** The built-in zone of the eng-lead ruling of 2026-12-13. */
export const DEFAULT_CUSTOMER_TIME_ZONE = 'America/New_York';

/** The Kestra methods of the schedule and job flows. */
export type ScheduleOrchestration = Pick<
  OrchestrationService,
  'putScheduleFlow' | 'deleteScheduleFlow' | 'deployJobFlows'
>;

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
  schedule: jobScheduleSchema.omit({ nextRunAt: true }).extend({
    nextRunAt: z.unknown().optional(),
  }),
});

type DatabaseClient = {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
};

@Injectable()
export class JobSchedulesService implements OnApplicationBootstrap {
  private readonly orchestration: ScheduleOrchestration;
  private readonly storeFactory: (location: string) => Promise<JobFileStore>;

  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: DatabaseService,
    private readonly now: () => Date = () => new Date(),
    orchestration?: ScheduleOrchestration,
    storeFactory?: (location: string) => Promise<JobFileStore>,
  ) {
    this.orchestration =
      orchestration ?? new OrchestrationService(configuration);
    this.storeFactory =
      storeFactory ?? ((location) => createJobFileStore({ location }));
  }

  /**
   * Ruling 11: on each API start, after the migrations, the API ensures the two seeded sync
   * schedules. The SQL answer names only the entries it created, so a second start writes
   * nothing. A fault is logged and retried on the next start; it never stops API startup.
   */
  async onApplicationBootstrap(): Promise<void> {
    const deployment = this.configuration.deployment;
    if (
      deployment?.phase !== 3 ||
      !deployment.services?.kestra ||
      !deployment.services?.applicationDatabase ||
      !deployment.artifacts?.location ||
      typeof (this.database as { transaction?: unknown }).transaction !==
        'function'
    )
      return;
    try {
      await this.ensureSystemSchedules();
    } catch (error) {
      console.error(
        `System schedule ensure failed cause=${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }

  private actor(session: SessionResponse) {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async query(sql: string, values: unknown[]) {
    return await this.raw(this.database.connection, sql, values);
  }

  private async raw(
    client: DatabaseClient,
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
    client: DatabaseClient,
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
  private translate(error: unknown): never {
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

  /** The SQL row plus the next run of Ruling 7. A paused or ended schedule answers null. */
  private answer(row: Record<string, unknown>): JobSchedule {
    const schedule = jobScheduleSchema.parse({ ...row, nextRunAt: null });
    return {
      ...schedule,
      nextRunAt: nextRunOfSchedule(schedule, this.now()),
    };
  }

  /** The flow input of one schedule answer. The builder validates every value. */
  private flowInput(
    result: Record<string, unknown>,
    schedule: JobSchedule,
    customerId: string,
  ) {
    const jobId = z.uuid().parse(result['jobId']);
    const correlationId = z.uuid().parse(result['correlationId']);
    return {
      schedule: schedule as unknown as ScheduleFlowSchedule,
      customerId,
      jobId,
      correlationId,
    };
  }

  /** Delete one uploaded flow once after a commit fault. A delete fault stays swallowed. */
  private async removeUploaded(flowId: string | undefined): Promise<void> {
    if (flowId === undefined) return;
    await this.orchestration.deleteScheduleFlow(flowId).catch(() => undefined);
  }

  /**
   * The connected customer of a schedule request. The lookup checks the session principal only:
   * the read and every writer decide the job authority of Ruling 4, so a job requester without
   * jobs:read still reaches the visibility predicate.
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

  /** The read of Ruling 6: the row with its newest skip, or null without a row. */
  async read(
    session: SessionResponse,
    customerId: string,
    displayId: string,
  ): Promise<JobSchedule | null> {
    const result = await this.query(
      'SELECT cc.read_job_schedule($1,$2,$3,$4) AS result',
      [...this.actor(session), customerId, displayId],
    );
    return result === null || result === undefined || typeof result !== 'object'
      ? null
      : this.answer(result as Record<string, unknown>);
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

  async create(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    body: unknown,
    correlationId: string,
  ): Promise<JobSchedule> {
    const rule = await this.rule(session, body);
    let uploadedFlowId: string | undefined;
    try {
      return await this.database.transaction(async (client) => {
        const result = await this.result(
          client,
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            ...this.actor(session),
            customerId,
            displayId,
            correlationId,
            ...this.ruleValues(rule),
          ],
        );
        const schedule = this.answer(
          result['schedule'] as Record<string, unknown>,
        );
        const batchConcurrency = Number(
          (result['settings'] as Record<string, unknown>)['batchConcurrency'],
        );
        // Ruling 4 create order: the SQL insert, both job flows with the effective setting, then
        // the schedule flow, then the commit.
        await this.kestra(() =>
          this.orchestration.deployJobFlows(batchConcurrency),
        );
        const flowId = scheduleFlowId(schedule.scheduleId);
        await this.kestra(() =>
          this.orchestration.putScheduleFlow(
            flowId,
            scheduleFlowDocument(this.flowInput(result, schedule, customerId)),
          ),
        );
        uploadedFlowId = flowId;
        return schedule;
      });
    } catch (error) {
      await this.removeUploaded(uploadedFlowId);
      this.translate(error);
    }
  }

  async change(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    body: unknown,
    correlationId: string,
  ): Promise<JobSchedule> {
    const rule = await this.rule(session, body);
    let uploadedFlowId: string | undefined;
    try {
      return await this.database.transaction(async (client) => {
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
        const schedule = this.answer(
          result['schedule'] as Record<string, unknown>,
        );
        const flowId = scheduleFlowId(schedule.scheduleId);
        // Ruling 4 change order: the SQL update, the DELETE of the old flow, the POST of the new
        // flow, then the commit.
        await this.kestra(() => this.orchestration.deleteScheduleFlow(flowId));
        await this.kestra(() =>
          this.orchestration.putScheduleFlow(
            flowId,
            scheduleFlowDocument(this.flowInput(result, schedule, customerId)),
          ),
        );
        uploadedFlowId = flowId;
        return schedule;
      });
    } catch (error) {
      await this.removeUploaded(uploadedFlowId);
      this.translate(error);
    }
  }

  async setEnabled(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    enabled: boolean,
    correlationId: string,
  ): Promise<JobSchedule> {
    let uploadedFlowId: string | undefined;
    try {
      return await this.database.transaction(async (client) => {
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
        const schedule = this.answer(
          result['schedule'] as Record<string, unknown>,
        );
        const flowId = scheduleFlowId(schedule.scheduleId);
        // Ruling 4 pause and resume: pause deletes the flow and leaves `enabled` false at commit;
        // resume deletes any old flow (a self-paused schedule still holds one) and posts the new
        // flow before the commit sets `enabled` true.
        await this.kestra(() => this.orchestration.deleteScheduleFlow(flowId));
        if (enabled) {
          await this.kestra(() =>
            this.orchestration.putScheduleFlow(
              flowId,
              scheduleFlowDocument(
                this.flowInput(result, schedule, customerId),
              ),
            ),
          );
          uploadedFlowId = flowId;
        }
        return schedule;
      });
    } catch (error) {
      await this.removeUploaded(uploadedFlowId);
      this.translate(error);
    }
  }

  async remove(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<null> {
    try {
      return await this.database.transaction(async (client) => {
        // Ruling 4 keeps the part a answer of the SQL writer unchanged. The read before the
        // writer names the schedule ID and therefore the deterministic flow ID; the writer then
        // holds the job row lock across the Kestra DELETE, and the commit removes the row.
        const existing = await this.raw(
          client,
          'SELECT cc.read_job_schedule($1,$2,$3,$4) AS result',
          [...this.actor(session), customerId, displayId],
        );
        const scheduleId =
          existing !== null &&
          typeof existing === 'object' &&
          typeof (existing as Record<string, unknown>)['scheduleId'] ===
            'string'
            ? String((existing as Record<string, unknown>)['scheduleId'])
            : undefined;
        await this.result(
          client,
          'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
          [...this.actor(session), customerId, displayId, correlationId],
        );
        if (scheduleId !== undefined)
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
    const uploadedFlowIds: string[] = [];
    try {
      await this.database.transaction(async (client) => {
        const result = await this.result(
          client,
          'SELECT cc.ensure_system_schedules($1) AS result',
          [this.configuration.jobBatchConcurrency ?? null],
        );
        if (result['ready'] !== true) return;
        const entries = z.array(seededEntrySchema).parse(result['created']);
        for (const entry of entries) {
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
            this.orchestration.deployJobFlows(entry.batchConcurrency),
          );
          const schedule = jobScheduleSchema.parse({
            ...entry.schedule,
            nextRunAt: null,
          });
          const flowId = scheduleFlowId(schedule.scheduleId);
          await this.kestra(() =>
            this.orchestration.putScheduleFlow(
              flowId,
              scheduleFlowDocument(
                this.flowInput(entry, schedule, entry.customerId),
              ),
            ),
          );
          uploadedFlowIds.push(flowId);
        }
      });
    } catch (error) {
      for (const flowId of uploadedFlowIds) await this.removeUploaded(flowId);
      throw error;
    }
  }
}
