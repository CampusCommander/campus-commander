import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  jobScheduleSchema,
  type JobSchedule,
  type JobScheduleBody,
  type SessionResponse,
} from '@campus/application-contracts';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import {
  InvalidScheduleError,
  nextRunOfSchedule,
  parseJobScheduleBody,
  resolveJobScheduleBody,
  type ResolvedJobScheduleBody,
} from './job-schedule-rule';

/**
 * The schedule routes of design section 14 slice 11a (Rulings 4 to 8).
 *
 * Every authority decision sits in one SQL writer, so the service reads nothing before it calls
 * the writer and maps each refusal to its answer. Each writer call is one method, so part b can
 * wrap the write in its Kestra transaction.
 */

/** The built-in zone of the eng-lead ruling of 2026-12-13. */
export const DEFAULT_CUSTOMER_TIME_ZONE = 'America/New_York';

@Injectable()
export class JobSchedulesService {
  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: DatabaseService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private actor(session: SessionResponse) {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async query(sql: string, values: unknown[]) {
    try {
      return (await this.database.connection.query(sql, values)).rows[0]?.[
        'result'
      ];
    } catch (error) {
      this.translate(error);
    }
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

  /** The SQL row plus the next run of Ruling 7. A paused or ended schedule answers null. */
  private answer(row: Record<string, unknown>): JobSchedule {
    const schedule = jobScheduleSchema.parse({ ...row, nextRunAt: null });
    return {
      ...schedule,
      nextRunAt: nextRunOfSchedule(schedule, this.now()),
    };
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
    return result === null || result === undefined ? null : this.answer(result);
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
    const result = await this.query(
      'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        ...this.actor(session),
        customerId,
        displayId,
        correlationId,
        ...this.ruleValues(rule),
      ],
    );
    return this.answer(result.schedule);
  }

  async change(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    body: unknown,
    correlationId: string,
  ): Promise<JobSchedule> {
    const rule = await this.rule(session, body);
    const result = await this.query(
      'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        ...this.actor(session),
        customerId,
        displayId,
        correlationId,
        ...this.ruleValues(rule),
      ],
    );
    return this.answer(result.schedule);
  }

  async setEnabled(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    enabled: boolean,
    correlationId: string,
  ): Promise<JobSchedule> {
    const result = await this.query(
      'SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result',
      [...this.actor(session), customerId, displayId, enabled, correlationId],
    );
    return this.answer(result.schedule);
  }

  async remove(
    session: SessionResponse,
    customerId: string,
    displayId: string,
    correlationId: string,
  ): Promise<null> {
    await this.query(
      'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
      [...this.actor(session), customerId, displayId, correlationId],
    );
    return null;
  }
}
