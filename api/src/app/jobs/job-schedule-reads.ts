import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  jobScheduleListSchema,
  jobScheduleSchema,
  jobScheduleStatusSchema,
  nextRuns,
  ruleOfSchedule,
  type JobSchedule,
  type JobScheduleList,
  type JobScheduleListQuery,
  type JobScheduleStatus,
  type SessionResponse,
} from '@campus/application-contracts';
import { actionOf, deviceCountOf, measuredAt, measuredAtOrNull } from './jobs';
import {
  jobInViewSql,
  jobScheduleCanManageFromViewerSql,
  jobScheduleCanManageSql,
  jobVisibleSql,
  jobViewerCteSql,
} from './job-visibility';

/**
 * The schedule reads of design section 14 slice 11c1 (Rulings 1, 4, 5, 6, 8). Each read uses a
 * plain join over `cc.job_schedules` and `cc.job_schedule_skips`, held by the runtime role through
 * a SELECT grant, and applies the job visibility rule in the query (10a Ruling 1). Every
 * statement resolves the one viewer in a `MATERIALIZED` CTE. The reads answer the
 * one schedule schema of Ruling 1 and compute the next runs with the shared rule module.
 */

const scheduleFields = (
  canManageSql: string,
) => `s.schedule_id, s.frequency, s.weekdays, s.week_interval,
  s.month_edge, s.month_weekday, s.month_weekday_position,
  to_char(s.run_time,'HH24:MI') AS run_time, s.timezone,
  to_char(s.start_date,'YYYY-MM-DD') AS start_date,
  to_char(s.end_date,'YYYY-MM-DD') AS end_date,
  s.enabled, s.paused_reason, s.system, s.display_number,
  cc.job_display_id('SCH',s.display_number) AS schedule_display_id,
  to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(s.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed_at,
  to_char(s.paused_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS paused_at,
  c.id AS created_by_id, c.display_name AS created_by_name,
  cb.id AS changed_by_id, cb.display_name AS changed_by_name,
  pb.id AS paused_by_id, pb.display_name AS paused_by_name,
  j.display_id AS job_display_id, j.kind AS job_kind, j.type AS job_type,
  j.action AS job_action, j.entity_type AS job_entity_type, j.target_count AS job_target_count,
  to_char(k.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_skip_due_at,
  k.reason AS last_skip_reason,
  e.number AS last_run_number, e.status AS last_run_status,
  to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_run_created_at,
  to_char(e.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_run_started_at,
  to_char(e.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_run_finished_at,
  ${canManageSql} AS can_manage`;

const scheduleJoins = `LEFT JOIN cc.application_principals c ON c.id=s.created_by
  LEFT JOIN cc.application_principals cb ON cb.id=s.changed_by
  LEFT JOIN cc.application_principals pb ON pb.id=s.paused_by
  LEFT JOIN LATERAL (
    SELECT k.due_at, k.reason FROM cc.job_schedule_skips k
    WHERE k.schedule_id=s.schedule_id
    ORDER BY k.recorded_at DESC, k.skip_id DESC LIMIT 1) k ON true
  LEFT JOIN LATERAL (
    SELECT e.number, e.status, e.created_at, e.started_at, e.finished_at
    FROM cc.job_executions e WHERE e.job_id=j.job_id
    ORDER BY e.number DESC LIMIT 1) e ON true`;

type DatabaseConnection = {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
};

type CursorKey = {
  status: JobScheduleStatus;
  nextRunAt: string | null;
  displayNumber: number;
};

type Scheduled = { schedule: JobSchedule; displayNumber: number };

/** The order of Ruling 6: active first, then paused, then ended. */
const statusRank: Readonly<Record<JobScheduleStatus, number>> = {
  active: 0,
  paused: 1,
  ended: 2,
};

const cursorSchema = z.tuple([
  jobScheduleStatusSchema,
  z.iso.datetime({ offset: true }).nullable(),
  z.number().int().min(1),
]);

function encodeCursorKey(key: CursorKey): string {
  return Buffer.from(
    JSON.stringify([key.status, key.nextRunAt, key.displayNumber]),
    'utf8',
  ).toString('base64url');
}

function decodeCursorKey(cursor: string | undefined): CursorKey | null {
  if (!cursor) return null;
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (parsed.success) {
      const [status, nextRunAt, displayNumber] = parsed.data;
      if (status === 'active' && nextRunAt === null)
        throw new Error('An active cursor needs a next run.');
      return { status, nextRunAt, displayNumber };
    }
  } catch {
    // A cursor that does not parse answers 400 below.
  }
  throw new BadRequestException({ error: 'invalid-cursor' });
}

function compareKeys(a: CursorKey, b: CursorKey): number {
  const rank = statusRank[a.status] - statusRank[b.status];
  if (rank !== 0) return rank;
  if (
    a.status === 'active' &&
    b.status === 'active' &&
    a.nextRunAt !== b.nextRunAt
  )
    return Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!);
  return a.displayNumber - b.displayNumber;
}

function personOf(
  id: unknown,
  displayName: unknown,
): { id: string; displayName: string } | null {
  if (id == null) return null;
  return { id: String(id), displayName: String(displayName) };
}

function numberOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

export class JobScheduleReads {
  constructor(
    private readonly database: { connection: DatabaseConnection },
    private readonly now: () => Date = () => new Date(),
  ) {}

  private translate(error: unknown): never {
    if (error instanceof HttpException) throw error;
    const parsed = z.object({ code: z.string() }).safeParse(error);
    if (parsed.success && parsed.data.code === '42501')
      throw new ForbiddenException({ error: 'forbidden' });
    throw new ServiceUnavailableException({
      error: 'schedule-store-unavailable',
    });
  }

  private async rows(
    text: string,
    values: unknown[],
  ): Promise<Record<string, unknown>[]> {
    try {
      return (await this.database.connection.query(text, values)).rows;
    } catch (error) {
      this.translate(error);
    }
  }

  /** The one schedule answer of Ruling 1, from one joined SQL row. */
  private scheduleOfRow(
    row: Record<string, unknown>,
    observed: Date,
  ): JobSchedule {
    const enabled = Boolean(row['enabled']);
    const rule = ruleOfSchedule({
      frequency: row['frequency'] as JobSchedule['frequency'],
      weekdays: row['weekdays'] == null ? null : (row['weekdays'] as number[]),
      weekInterval: numberOrNull(row['week_interval']),
      monthEdge: row['month_edge'] as JobSchedule['monthEdge'],
      monthWeekday: numberOrNull(row['month_weekday']),
      monthWeekdayPosition: row[
        'month_weekday_position'
      ] as JobSchedule['monthWeekdayPosition'],
      runTime: String(row['run_time']),
      timeZone: String(row['timezone']),
      startDate: String(row['start_date']),
      endDate: row['end_date'] == null ? null : String(row['end_date']),
    });
    const upcoming = nextRuns(rule, observed, 1);
    const status: JobScheduleStatus =
      upcoming.length === 0 ? 'ended' : enabled ? 'active' : 'paused';
    const nextRunAt = enabled && upcoming.length > 0 ? upcoming[0] : null;
    const lastRun =
      row['last_run_number'] == null
        ? null
        : {
            number: Number(row['last_run_number']),
            status: row['last_run_status'],
            createdAt: measuredAt(row['last_run_created_at']),
            startedAt: measuredAtOrNull(row['last_run_started_at']),
            finishedAt: measuredAtOrNull(row['last_run_finished_at']),
          };
    return jobScheduleSchema.parse({
      scheduleId: row['schedule_id'],
      frequency: row['frequency'],
      weekdays: row['weekdays'],
      weekInterval: numberOrNull(row['week_interval']),
      monthEdge: row['month_edge'],
      monthWeekday: numberOrNull(row['month_weekday']),
      monthWeekdayPosition: row['month_weekday_position'],
      runTime: row['run_time'],
      timeZone: row['timezone'],
      startDate: row['start_date'],
      endDate: row['end_date'],
      enabled,
      pausedReason: row['paused_reason'],
      lastSkip:
        row['last_skip_reason'] == null
          ? null
          : {
              dueAt: measuredAt(row['last_skip_due_at']),
              reason: row['last_skip_reason'],
            },
      createdAt: measuredAt(row['created_at']),
      changedAt: measuredAt(row['changed_at']),
      nextRunAt,
      displayId: row['schedule_display_id'],
      system: Boolean(row['system']),
      status,
      job: {
        displayId: row['job_display_id'],
        action: actionOf({
          kind: row['job_kind'],
          type: row['job_type'],
          action: row['job_action'],
        }),
        entityType: row['job_entity_type'],
        targetCount: deviceCountOf({
          kind: row['job_kind'],
          type: row['job_type'],
          target_count: row['job_target_count'],
        }),
      },
      createdBy: personOf(row['created_by_id'], row['created_by_name']),
      changedBy: personOf(row['changed_by_id'], row['changed_by_name']),
      pausedBy: personOf(row['paused_by_id'], row['paused_by_name']),
      pausedAt: measuredAtOrNull(row['paused_at']),
      lastRun,
      canManage: row['can_manage'] === true,
    });
  }

  /** One schedule by its schedule ID, gated by the visibility of its job (Ruling 2). */
  async readByScheduleId(
    session: SessionResponse,
    customerId: string,
    scheduleDisplayId: string,
  ): Promise<JobSchedule> {
    const match = /^SCH-(\d{3,})$/.exec(scheduleDisplayId);
    const number = match ? Number(match[1]) : NaN;
    if (!match || !Number.isSafeInteger(number))
      throw new NotFoundException({ error: 'schedule-not-found' });
    const rows = await this.rows(
      `SELECT ${scheduleFields(jobScheduleCanManageSql('$1', '$2'))}
        FROM cc.job_schedules s
        JOIN cc.jobs j ON j.job_id=s.job_id
        ${scheduleJoins}
        WHERE j.customer_id=$3 AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
          AND j.deleted_at IS NULL AND s.display_number=$4 AND s.deleted_at IS NULL`,
      [
        session.identity.id,
        session.identity.permissionVersion,
        customerId,
        number,
      ],
    );
    const row = rows[0];
    if (row === undefined)
      throw new NotFoundException({ error: 'schedule-not-found' });
    return this.scheduleOfRow(row, this.now());
  }

  /** One schedule by its row ID, for the write answers that commit a new answer (Ruling 1). */
  async readById(
    session: SessionResponse,
    customerId: string,
    scheduleId: string,
  ): Promise<JobSchedule> {
    const rows = await this.rows(
      `SELECT ${scheduleFields(jobScheduleCanManageSql('$1', '$2'))}
        FROM cc.job_schedules s
        JOIN cc.jobs j ON j.job_id=s.job_id
        ${scheduleJoins}
        WHERE j.customer_id=$3 AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}
          AND j.deleted_at IS NULL AND s.schedule_id=$4 AND s.deleted_at IS NULL`,
      [
        session.identity.id,
        session.identity.permissionVersion,
        customerId,
        scheduleId,
      ],
    );
    const row = rows[0];
    if (row === undefined)
      throw new NotFoundException({ error: 'schedule-not-found' });
    return this.scheduleOfRow(row, this.now());
  }

  /** The schedule of one visible job, or null when the job holds none (Ruling 1). */
  async readByJob(
    session: SessionResponse,
    customerId: string,
    jobDisplayId: string,
  ): Promise<JobSchedule | null> {
    const rows = await this.rows(
      `SELECT ${scheduleFields(jobScheduleCanManageSql('$1', '$2'))}
        FROM cc.jobs j
        LEFT JOIN cc.job_schedules s ON s.job_id=j.job_id AND s.deleted_at IS NULL
        ${scheduleJoins}
        WHERE j.customer_id=$3 AND j.display_id=$4 AND j.deleted_at IS NULL
          AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}`,
      [
        session.identity.id,
        session.identity.permissionVersion,
        customerId,
        jobDisplayId,
      ],
    );
    const row = rows[0];
    if (row === undefined)
      throw new NotFoundException({ error: 'job-not-found' });
    if (row['schedule_id'] == null) return null;
    return this.scheduleOfRow(row, this.now());
  }

  /** The schedules of the list route (Ruling 6), in the server order. */
  async list(
    session: SessionResponse,
    customerId: string,
    query: JobScheduleListQuery,
  ): Promise<JobScheduleList> {
    const values: unknown[] = [
      session.identity.id,
      session.identity.permissionVersion,
      customerId,
    ];
    const where = [
      'j.customer_id=$3',
      'j.deleted_at IS NULL',
      jobInViewSql('j'),
    ];
    if (query.system !== undefined) {
      values.push(query.system);
      where.push(`s.system=$${values.length}`);
    }
    if (query.createdBy?.length) {
      values.push(query.createdBy);
      where.push(`s.created_by=ANY($${values.length}::uuid[])`);
    }
    const rows = await this.rows(
      `WITH ${jobViewerCteSql('$1', '$2')}
        SELECT ${scheduleFields(jobScheduleCanManageFromViewerSql('$2'))}
        FROM cc.job_schedules s
        JOIN cc.jobs j ON j.job_id=s.job_id
        ${scheduleJoins}
        CROSS JOIN job_viewer
        WHERE ${where.join(' AND ')} AND s.deleted_at IS NULL`,
      values,
    );
    const observed = this.now();
    const wanted = query.status === undefined ? null : new Set(query.status);
    const rowsWithStatus: Scheduled[] = rows
      .map((row) => ({
        schedule: this.scheduleOfRow(row, observed),
        displayNumber: Number(row['display_number']),
      }))
      .filter((entry) => wanted === null || wanted.has(entry.schedule.status))
      .sort((a, b) =>
        compareKeys(
          {
            status: a.schedule.status,
            nextRunAt: a.schedule.nextRunAt,
            displayNumber: a.displayNumber,
          },
          {
            status: b.schedule.status,
            nextRunAt: b.schedule.nextRunAt,
            displayNumber: b.displayNumber,
          },
        ),
      );
    const after = decodeCursorKey(query.cursor);
    const remaining =
      after === null
        ? rowsWithStatus
        : rowsWithStatus.filter(
            (entry) =>
              compareKeys(
                {
                  status: entry.schedule.status,
                  nextRunAt: entry.schedule.nextRunAt,
                  displayNumber: entry.displayNumber,
                },
                after,
              ) > 0,
          );
    const limit = query.limit ?? 50;
    const page = remaining.slice(0, limit);
    const last = page[page.length - 1];
    return jobScheduleListSchema.parse({
      schedules: page.map((entry) => entry.schedule),
      matching: rowsWithStatus.length,
      nextCursor:
        remaining.length > limit && last !== undefined
          ? encodeCursorKey({
              status: last.schedule.status,
              nextRunAt: last.schedule.nextRunAt,
              displayNumber: last.displayNumber,
            })
          : null,
      observedAt: observed.toISOString(),
    });
  }
}
