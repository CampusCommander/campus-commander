import {
  jobScheduleBodySchema,
  type JobSchedule,
  type JobScheduleBody,
  type JobScheduleFrequency,
} from './job-schedules';

/**
 * The schedule rule of design section 14 slice 11a (design 4.4, 12 Q1 to Q5, and the eng-lead
 * ruling of 2026-12-13).
 *
 * Ruling 1: one body kind, and a field of another kind refuses the body.
 * Ruling 2: every date is the local date in the schedule zone.
 * Ruling 7 as the Kestra lane measured (Ruling 9, Acceptance item 6): the next run is computed
 * from local dates with `Intl` only. A skipped local time runs nothing on that local date. A
 * repeated local time runs once, at the earlier instant. The search ends at `endDate`, or after
 * 400 local days.
 */

/** A body that Ruling 1 refuses. The route answers 400 `invalid-schedule`. */
export class InvalidScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidScheduleError';
  }
}

/** A rule with its zone resolved. The service fills the effective customer zone. */
export type ResolvedJobScheduleBody = JobScheduleBody & { timeZone: string };

const millisecondsPerDay = 86_400_000;
const fieldsByKind: Record<JobScheduleFrequency, readonly string[]> = {
  daily: [],
  weekly: ['weekdays', 'weekInterval'],
  'monthly-day': ['monthEdge'],
  'monthly-weekday': ['monthWeekday', 'monthWeekdayPosition'],
};

/**
 * Ruling 1. The structural parse rejects an unknown field and a wrong value type. The kind check
 * rejects a field of another kind. An absent required field of the kind is rejected too.
 */
export function parseJobScheduleBody(value: unknown): JobScheduleBody {
  const parsed = jobScheduleBodySchema.safeParse(value);
  if (!parsed.success)
    throw new InvalidScheduleError('The schedule body is invalid.');
  const body = parsed.data;
  const allowed = new Set(fieldsByKind[body.frequency]);
  for (const field of [
    'weekdays',
    'weekInterval',
    'monthEdge',
    'monthWeekday',
    'monthWeekdayPosition',
  ]) {
    const present = body[field as keyof JobScheduleBody] !== undefined;
    if (present && !allowed.has(field))
      throw new InvalidScheduleError(
        `The ${body.frequency} schedule does not take ${field}.`,
      );
    if (!present && allowed.has(field))
      throw new InvalidScheduleError(
        `The ${body.frequency} schedule requires ${field}.`,
      );
  }
  if (
    body.frequency === 'weekly' &&
    new Set(body.weekdays).size !== body.weekdays?.length
  )
    throw new InvalidScheduleError('The weekdays must be distinct.');
  const start = calendarDay(body.startDate);
  if (start === null)
    throw new InvalidScheduleError('The start date is not a calendar date.');
  if (body.endDate !== undefined) {
    const end = calendarDay(body.endDate);
    if (end === null)
      throw new InvalidScheduleError('The end date is not a calendar date.');
    if (end < start)
      throw new InvalidScheduleError('The end date is before the start date.');
  }
  if (body.timeZone !== undefined && !isSupportedTimeZone(body.timeZone))
    throw new InvalidScheduleError(
      'The time zone is not a supported IANA zone.',
    );
  return {
    ...body,
    weekdays: body.weekdays
      ? [...body.weekdays].sort((a, b) => a - b)
      : undefined,
  };
}

/** Add the effective customer zone and check it, because a saved value can be older. */
export function resolveJobScheduleBody(
  body: JobScheduleBody,
  timeZone: string,
): ResolvedJobScheduleBody {
  if (!isSupportedTimeZone(timeZone))
    throw new InvalidScheduleError(
      'The time zone is not a supported IANA zone.',
    );
  return { ...body, timeZone };
}

/** An IANA zone that `Intl` accepts, without the `posix/` and `right/` copies. */
export function isSupportedTimeZone(zone: string): boolean {
  if (zone.startsWith('posix/') || zone.startsWith('right/')) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A civil date as its UTC day number. `null` when the calendar does not hold the date. */
export function calendarDay(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const milliseconds = Date.UTC(year, month - 1, day);
  const date = new Date(milliseconds);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return milliseconds / millisecondsPerDay;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, value);
  }
  return value;
}

/** The local wall clock of one instant, as milliseconds on a UTC timeline. */
function wallMilliseconds(instant: number, timeZone: string): number {
  const parts = formatter(timeZone).formatToParts(new Date(instant));
  const value = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
}

/** The zone offset at one instant: local wall clock minus the instant. */
function offsetMilliseconds(instant: number, timeZone: string): number {
  return wallMilliseconds(instant, timeZone) - instant;
}

/**
 * The instant of one local date and time in one zone, or null when the clock skips that local
 * time.
 *
 * Ruling 9, aligned with the Kestra lane measurements of Acceptance item 6: a skipped local
 * time has no run on that local date (Kestra 1.3.37 drops a cron date in a spring gap). A
 * repeated local time has two instants, and the earlier one wins. The offset around the date
 * is sampled at the wall clock as if it were UTC and one day either side, which gives every
 * offset of a daylight saving change.
 */
export function instantForLocalTime(
  day: number,
  minutes: number,
  timeZone: string,
): number | null {
  const desired = day * millisecondsPerDay + minutes * 60_000;
  const offsets = new Set([
    offsetMilliseconds(desired - millisecondsPerDay, timeZone),
    offsetMilliseconds(desired, timeZone),
    offsetMilliseconds(desired + millisecondsPerDay, timeZone),
  ]);
  const candidates = [...offsets]
    .map((offset) => desired - offset)
    .filter((instant) => wallMilliseconds(instant, timeZone) === desired)
    .sort((left, right) => left - right);
  return candidates[0] ?? null;
}

const pad = (value: number) => String(value).padStart(2, '0');

function civilDate(day: number): { year: number; month: number; date: number } {
  const value = new Date(day * millisecondsPerDay);
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    date: value.getUTCDate(),
  };
}

function dateText(day: number): string {
  const civil = civilDate(day);
  return `${civil.year}-${pad(civil.month)}-${pad(civil.date)}`;
}

function daysInMonth(day: number): number {
  const civil = civilDate(day);
  return new Date(Date.UTC(civil.year, civil.month, 0)).getUTCDate();
}

/** The ISO weekday of one civil date: Monday 1 to Sunday 7. */
function isoWeekday(day: number): number {
  return ((new Date(day * millisecondsPerDay).getUTCDay() + 6) % 7) + 1;
}

/** Ruling 2: whether one local date matches the rule. */
function matchesRule(
  rule: ResolvedJobScheduleBody,
  day: number,
  startDay: number,
): boolean {
  const civil = civilDate(day);
  if (rule.frequency === 'daily') return true;
  if (rule.frequency === 'weekly') {
    if (!rule.weekdays?.includes(isoWeekday(day))) return false;
    return (
      Math.floor((day - startDay) / 7) % (rule.weekInterval as number) === 0
    );
  }
  if (rule.frequency === 'monthly-day')
    return rule.monthEdge === 'first'
      ? civil.date === 1
      : civil.date === daysInMonth(day);
  if (isoWeekday(day) !== rule.monthWeekday) return false;
  if (rule.monthWeekdayPosition === 'last')
    return civil.date + 7 > daysInMonth(day);
  return (
    Math.floor((civil.date - 1) / 7) + 1 === Number(rule.monthWeekdayPosition)
  );
}

const minutesOf = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/**
 * Ruling 7. The next instant of the rule after `from`, as an ISO string with an offset, or null
 * when the rule ends before another run.
 *
 * The search starts at the later of the start date and the local date of `from`. It ends at
 * `endDate`, or after 400 local days. Each weekday has a fifth occurrence in at least four
 * months of a year, so every rule kind matches within 400 days. A skipped local time matches no
 * instant (Ruling 9).
 */
export function nextRunAt(
  rule: ResolvedJobScheduleBody,
  from: Date,
): string | null {
  const startDay = calendarDay(rule.startDate);
  if (startDay === null) return null;
  const endDay = rule.endDate === undefined ? null : calendarDay(rule.endDate);
  if (endDay !== null && endDay < startDay) return null;
  const zoneAt = localDay(from.getTime(), rule.timeZone);
  let day = Math.max(startDay, zoneAt);
  const minutes = minutesOf(rule.runTime);
  const lastSearched = day + 400;
  while (day <= lastSearched) {
    if (endDay !== null && day > endDay) return null;
    if (matchesRule(rule, day, startDay)) {
      const instant = instantForLocalTime(day, minutes, rule.timeZone);
      if (instant !== null && instant > from.getTime())
        return new Date(instant).toISOString();
    }
    day += 1;
  }
  return null;
}

/** The local date of one instant, as its UTC day number. */
export function localDay(instant: number, timeZone: string): number {
  const wall = wallMilliseconds(instant, timeZone);
  const civil = new Date(wall);
  return (
    Date.UTC(civil.getUTCFullYear(), civil.getUTCMonth(), civil.getUTCDate()) /
    millisecondsPerDay
  );
}

/** The stored rule fields that decide the next run. */
export interface JobScheduleRuleFields {
  readonly frequency: JobScheduleFrequency;
  readonly weekdays: number[] | null;
  readonly weekInterval: number | null;
  readonly monthEdge: 'first' | 'last' | null;
  readonly monthWeekday: number | null;
  readonly monthWeekdayPosition: '1' | '2' | '3' | '4' | '5' | 'last' | null;
  readonly runTime: string;
  readonly timeZone: string;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** The rule of a stored schedule, for the next-run computation of a read answer. */
export function ruleOfSchedule(
  schedule: JobScheduleRuleFields | JobSchedule,
): ResolvedJobScheduleBody {
  return {
    frequency: schedule.frequency,
    runTime: schedule.runTime,
    timeZone: schedule.timeZone,
    startDate: schedule.startDate,
    ...(schedule.endDate === null ? {} : { endDate: schedule.endDate }),
    ...(schedule.weekdays === null
      ? {}
      : {
          weekdays: schedule.weekdays,
          weekInterval: schedule.weekInterval as number,
        }),
    ...(schedule.monthEdge === null ? {} : { monthEdge: schedule.monthEdge }),
    ...(schedule.monthWeekday === null
      ? {}
      : {
          monthWeekday: schedule.monthWeekday,
          monthWeekdayPosition: schedule.monthWeekdayPosition as
            | '1'
            | '2'
            | '3'
            | '4'
            | '5'
            | 'last',
        }),
  };
}

/**
 * The next `count` runs of one rule after `from`, in ascending order. The list answers at most
 * `count` entries and stops early when the rule ends. Each entry is the same instant that
 * `nextRunAt` answers for the previous entry.
 */
export function nextRuns(
  rule: ResolvedJobScheduleBody,
  from: Date,
  count: number,
): string[] {
  const runs: string[] = [];
  if (!Number.isInteger(count) || count < 1) return runs;
  let cursor = from;
  while (runs.length < count) {
    const next = nextRunAt(rule, cursor);
    if (next === null) break;
    runs.push(next);
    cursor = new Date(next);
  }
  return runs;
}

/** The `nextRunAt` of one stored schedule: null while it is paused or ended. */
export function nextRunOfSchedule(
  schedule: JobSchedule,
  from: Date,
): string | null {
  if (!schedule.enabled) return null;
  return nextRunAt(ruleOfSchedule(schedule), from);
}

export { dateText };
