import {
  DEFAULT_CUSTOMER_TIME_ZONE,
  InvalidScheduleError,
  calendarDay,
  isSupportedTimeZone,
  nextRuns,
  parseJobScheduleBody,
  type JobScheduleBody,
  type JobScheduleFrequency,
  type ResolvedJobScheduleBody,
} from '@campus/application-contracts';

/**
 * The schedule text of design section 14 slice 12a (design D2 and D3, mockup 2026-12-13).
 * Every summary line, run line, skip note, and form-to-body mapping reads the shared rule
 * module. This file holds no copy of the next-run math.
 */

export type ScheduleRepeats =
  | 'daily'
  | 'weekly'
  | 'first'
  | 'last'
  | 'monthly-weekday';

export type SchedulePosition = '1' | '2' | '3' | '4' | '5' | 'last';

/** The state of the one schedule form. Dates are plain civil date strings in the schedule zone. */
export interface ScheduleFormState {
  repeats: ScheduleRepeats;
  weekInterval: number;
  weekdays: number[];
  monthWeekdayPosition: SchedulePosition;
  monthWeekday: number;
  runTime: string;
  timeZone: string;
  startDate: string;
  endDate: string | null;
}

/** The rule fields that the text of a summary and of its next runs reads. */
export interface ScheduleTextRule {
  frequency: JobScheduleFrequency;
  weekdays?: number[] | null;
  weekInterval?: number | null;
  monthEdge?: 'first' | 'last' | null;
  monthWeekday?: number | null;
  monthWeekdayPosition?: SchedulePosition | null;
  runTime: string;
  timeZone: string;
  startDate: string;
  endDate?: string | null;
}

export interface ScheduleFormErrors {
  weekdays?: string;
  weekInterval?: string;
  runTime?: string;
  timeZone?: string;
  startDate?: string;
  endDate?: string;
}

export interface TimeZoneOption {
  id: string;
  name: string;
  city: string;
  offset: string;
  label: string;
  search: string;
}

export const WEEKDAYS_SUNDAY_FIRST: readonly {
  iso: number;
  short: string;
  long: string;
}[] = Object.freeze([
  { iso: 7, short: 'Sun', long: 'Sunday' },
  { iso: 1, short: 'Mon', long: 'Monday' },
  { iso: 2, short: 'Tue', long: 'Tuesday' },
  { iso: 3, short: 'Wed', long: 'Wednesday' },
  { iso: 4, short: 'Thu', long: 'Thursday' },
  { iso: 5, short: 'Fri', long: 'Friday' },
  { iso: 6, short: 'Sat', long: 'Saturday' },
]);

const WEEKDAY_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
  7: 'Sunday',
});

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const POSITION_LABELS: Readonly<Record<SchedulePosition, string>> =
  Object.freeze({
    '1': '1st',
    '2': '2nd',
    '3': '3rd',
    '4': '4th',
    '5': '5th',
    last: 'last',
  });

const pad = (value: number) => String(value).padStart(2, '0');

/** A local Date as its civil `YYYY-MM-DD` text. It never passes the date through UTC. */
export function localDateText(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
}

/** A civil `YYYY-MM-DD` date as local midnight, or null when the calendar does not hold it. */
export function dateFromText(text: string): Date | null {
  if (calendarDay(text) === null) return null;
  const [year, month, day] = text.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/** The civil date tomorrow in the browser time zone. */
export function tomorrowDateText(now: Date): string {
  return localDateText(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1),
  );
}

/** The ISO weekday 1 (Monday) to 7 (Sunday) of a local Date. */
export function isoWeekdayOf(date: Date): number {
  return ((date.getDay() + 6) % 7) + 1;
}

/** The civil date of one instant in one time zone, as `YYYY-MM-DD`. */
export function civilDateInZone(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const value = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function civilParts(
  text: string,
): { year: number; month: number; day: number } | null {
  if (calendarDay(text) === null) return null;
  const [year, month, day] = text.split('-').map(Number);
  return { year, month, day };
}

/** "Dec 14, 2026" for a civil date. */
export function formatDateText(text: string): string {
  const parts = civilParts(text);
  if (!parts) return text;
  return `${MONTH_SHORT[parts.month - 1]} ${parts.day}, ${parts.year}`;
}

/** "6:00 AM" for a wall-clock `HH:MM` time. */
export function formatTimeText(time: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return time;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const period = hours < 12 ? 'AM' : 'PM';
  const hour = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour}:${pad(minutes)} ${period}`;
}

/** The generic zone name, for example "Eastern Time". */
export function zoneDisplayName(
  timeZone: string,
  reference: Date = new Date(),
): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longGeneric',
    }).formatToParts(reference);
    return (
      parts.find((part) => part.type === 'timeZoneName')?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
}

/** The city of a zone ID: its last segment with spaces for underscores. */
export function zoneCityText(timeZone: string): string {
  const segment = timeZone.split('/').pop() ?? timeZone;
  return segment.replace(/_/g, ' ');
}

/** The zone offset at one instant as `UTC−05:00`. */
export function zoneOffsetText(
  timeZone: string,
  at: Date = new Date(),
): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(at);
    const raw =
      parts.find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
    const text = raw.replace('GMT', 'UTC').replace('-', '−');
    return text === 'UTC' ? 'UTC+00:00' : text;
  } catch {
    return '';
  }
}

/** Every supported zone with its generic name, city, offset, and search text. */
export function timeZoneOptions(at: Date = new Date()): TimeZoneOption[] {
  const zones =
    typeof Intl.supportedValuesOf === 'function'
      ? Intl.supportedValuesOf('timeZone')
      : [];
  return zones
    .map((id) => {
      const name = zoneDisplayName(id, at);
      const city = zoneCityText(id);
      return {
        id,
        name,
        city,
        offset: zoneOffsetText(id, at),
        label: `${name} — ${city}`,
        search: `${name} ${city} ${id} ${id.replace(/_/g, ' ')}`.toLowerCase(),
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label, 'en-US'));
}

function listJoin(items: readonly string[]): string {
  if (items.length < 2) return items.join('');
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function ruleText(rule: ScheduleTextRule): string {
  switch (rule.frequency) {
    case 'daily':
      return 'Every day';
    case 'weekly': {
      // The form lists days Sunday to Saturday, so the summary keeps that order.
      const days = [...(rule.weekdays ?? [])]
        .sort((left, right) => (left % 7) - (right % 7))
        .map((day) => WEEKDAY_NAMES[day] ?? '')
        .filter((name) => name !== '');
      const joined = listJoin(days);
      const interval = rule.weekInterval ?? 1;
      if (interval === 1) return `Every ${joined}`;
      if (interval === 2) return `Every other ${joined}`;
      return `Every ${interval} weeks on ${joined}`;
    }
    case 'monthly-day':
      return rule.monthEdge === 'last'
        ? 'On the last day of each month'
        : 'On the first day of each month';
    case 'monthly-weekday': {
      const position = rule.monthWeekdayPosition ?? '1';
      const day = WEEKDAY_NAMES[rule.monthWeekday ?? 1] ?? '';
      return `Every ${POSITION_LABELS[position]} ${day} of the month`;
    }
  }
}

/** "Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027". */
export function scheduleSummary(rule: ScheduleTextRule): string {
  const until = rule.endDate ? `, until ${formatDateText(rule.endDate)}` : '';
  return `${ruleText(rule)} at ${formatTimeText(rule.runTime)} ${zoneDisplayName(
    rule.timeZone,
  )}, starting ${formatDateText(rule.startDate)}${until}`;
}

/** The receipt line of one schedule: `SCH-004 · Every other Friday at ...`. */
export function scheduleReceiptLine(
  displayId: string,
  schedule: ScheduleTextRule,
): string {
  return `${displayId} · ${scheduleSummary(schedule)}`;
}

/** The tail of a run line in the schedule zone: `6:00 AM`. */
function zoneTimeText(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(instant);
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '';
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
  const period = parts.find((part) => part.type === 'dayPeriod')?.value ?? '';
  return `${hour}:${minute} ${period}`;
}

/** `Fri, Jan 8, 2027 · 6:00 AM` in the schedule zone. */
export function formatRunLine(iso: string, timeZone: string): string {
  const instant = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).formatToParts(instant);
  const value = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${value('weekday')}, ${value('month')} ${value(
    'day',
  )}, ${value('year')} · ${zoneTimeText(instant, timeZone)}`;
}

/** The stored rule fields of a form state or a schedule, ready for the shared rule module. */
export function resolveScheduleRule(
  rule: ScheduleTextRule,
): ResolvedJobScheduleBody {
  return {
    frequency: rule.frequency,
    runTime: rule.runTime,
    timeZone: rule.timeZone,
    startDate: rule.startDate,
    ...(rule.endDate ? { endDate: rule.endDate } : {}),
    ...(rule.frequency === 'weekly'
      ? {
          weekdays: [...(rule.weekdays ?? [])].sort((a, b) => a - b),
          weekInterval: rule.weekInterval ?? 1,
        }
      : {}),
    ...(rule.frequency === 'monthly-day'
      ? { monthEdge: rule.monthEdge ?? 'first' }
      : {}),
    ...(rule.frequency === 'monthly-weekday'
      ? {
          monthWeekday: rule.monthWeekday ?? 1,
          monthWeekdayPosition: rule.monthWeekdayPosition ?? '1',
        }
      : {}),
  };
}

/** The next `count` runs of one rule after `from`, from the shared rule module. */
export function scheduleNextRuns(
  rule: ScheduleTextRule,
  from: Date,
  count = 3,
): string[] {
  return nextRuns(resolveScheduleRule(rule), from, count);
}

/** The run lines of the summary box, in the schedule zone. */
export function scheduleRunLines(
  rule: ScheduleTextRule,
  from: Date,
  count = 3,
): string[] {
  return scheduleNextRuns(rule, from, count).map((iso) =>
    formatRunLine(iso, rule.timeZone),
  );
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The UI weekday of a civil month's day: Sunday 0 to Saturday 6. */
function firstUiWeekday(year: number, month: number): number {
  return new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
}

/** Whether a civil month holds the nth occurrence of a weekday. */
export function monthHasWeekday(
  year: number,
  month: number,
  position: '1' | '2' | '3' | '4' | '5',
  isoWeekday: number,
): boolean {
  if (position === '5') {
    const first = firstUiWeekday(year, month);
    const target = isoWeekday % 7;
    const date = 1 + ((target - first + 7) % 7) + 28;
    return date <= daysInMonth(year, month);
  }
  return true;
}

/**
 * The skipped months of a 5th-weekday rule: each month from the start date through the third
 * listed run that has no 5th occurrence of the weekday.
 */
export function skippedFifthMonths(
  rule: ScheduleTextRule,
  from: Date,
  count = 3,
): string[] {
  if (
    rule.frequency !== 'monthly-weekday' ||
    rule.monthWeekdayPosition !== '5' ||
    rule.monthWeekday === null ||
    rule.monthWeekday === undefined
  )
    return [];
  const start = civilParts(rule.startDate);
  if (!start) return [];
  const runs = scheduleNextRuns(rule, from, count);
  let endYear: number;
  let endMonth: number;
  if (runs.length > 0) {
    const last = civilParts(
      civilDateInZone(runs[runs.length - 1], rule.timeZone),
    );
    if (!last) return [];
    endYear = last.year;
    endMonth = last.month;
  } else if (rule.endDate) {
    const end = civilParts(rule.endDate);
    if (!end) return [];
    endYear = end.year;
    endMonth = end.month;
  } else {
    return [];
  }
  const months: string[] = [];
  for (
    let year = start.year, month = start.month;
    year < endYear || (year === endYear && month <= endMonth);
    month === 12 ? ((year += 1), (month = 1)) : (month += 1)
  ) {
    if (!monthHasWeekday(year, month, '5', rule.monthWeekday))
      months.push(`${MONTH_SHORT[month - 1]} ${year}`);
  }
  return months;
}

/** The skip note of a 5th-weekday rule, or an empty string for every other rule. */
export function scheduleSkipNote(
  rule: ScheduleTextRule,
  from: Date,
  count = 3,
): string {
  if (
    rule.frequency !== 'monthly-weekday' ||
    rule.monthWeekdayPosition !== '5' ||
    rule.monthWeekday === null ||
    rule.monthWeekday === undefined
  )
    return '';
  const day = WEEKDAY_NAMES[rule.monthWeekday] ?? '';
  const skipped = skippedFifthMonths(rule, from, count);
  const list = skipped.length ? ` Skipped months: ${skipped.join(', ')}.` : '';
  return `A month without a 5th ${day} has no run.${list}`;
}

function cleanBody<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T;
}

/** The form state of an 11a body. Unused fields take their first valid value. */
export function formStateFromBody(body: JobScheduleBody): ScheduleFormState {
  let repeats: ScheduleRepeats;
  if (body.frequency === 'daily') repeats = 'daily';
  else if (body.frequency === 'weekly') repeats = 'weekly';
  else if (body.frequency === 'monthly-day')
    repeats = body.monthEdge === 'last' ? 'last' : 'first';
  else repeats = 'monthly-weekday';
  return {
    repeats,
    weekInterval: body.weekInterval ?? 1,
    weekdays: [...(body.weekdays ?? [])].sort((a, b) => a - b),
    monthWeekdayPosition: body.monthWeekdayPosition ?? '1',
    monthWeekday: body.monthWeekday ?? 1,
    runTime: body.runTime,
    timeZone: body.timeZone ?? DEFAULT_CUSTOMER_TIME_ZONE,
    startDate: body.startDate,
    endDate: body.endDate ?? null,
  };
}

/** The field errors of a form state. Each error is the text under its field. */
export function scheduleFormErrors(
  state: ScheduleFormState,
): ScheduleFormErrors {
  const errors: ScheduleFormErrors = {};
  if (state.repeats === 'weekly') {
    const days = new Set(state.weekdays);
    if (days.size === 0) errors.weekdays = 'Select at least one weekday.';
    else if (
      [...days].some((day) => day < 1 || day > 7 || !Number.isInteger(day))
    )
      errors.weekdays = 'Select a weekday from Sunday to Saturday.';
    if (
      !Number.isInteger(state.weekInterval) ||
      state.weekInterval < 1 ||
      state.weekInterval > 999
    )
      errors.weekInterval = 'Enter a whole number of 1 or more.';
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(state.runTime))
    errors.runTime = 'Enter a time.';
  if (!isSupportedTimeZone(state.timeZone))
    errors.timeZone = 'Choose a time zone.';
  const start = calendarDay(state.startDate);
  if (start === null) errors.startDate = 'Choose a start date.';
  if (state.endDate !== null) {
    const end = calendarDay(state.endDate);
    if (end === null) errors.endDate = 'Choose an end date or leave it empty.';
    else if (start !== null && end < start)
      errors.endDate = 'The end date is before the start date.';
  }
  return errors;
}

/** The 11a body of a form state, or null while any field has an error. */
export function bodyFromForm(state: ScheduleFormState): JobScheduleBody | null {
  const errors = scheduleFormErrors(state);
  if (Object.keys(errors).length > 0) return null;
  const common = {
    runTime: state.runTime,
    timeZone: state.timeZone,
    startDate: state.startDate,
    ...(state.endDate === null ? {} : { endDate: state.endDate }),
  };
  let candidate: JobScheduleBody;
  switch (state.repeats) {
    case 'daily':
      candidate = { frequency: 'daily', ...common };
      break;
    case 'weekly':
      candidate = {
        frequency: 'weekly',
        ...common,
        weekdays: [...new Set(state.weekdays)].sort((a, b) => a - b),
        weekInterval: state.weekInterval,
      };
      break;
    case 'first':
    case 'last':
      candidate = {
        frequency: 'monthly-day',
        ...common,
        monthEdge: state.repeats,
      };
      break;
    case 'monthly-weekday':
      candidate = {
        frequency: 'monthly-weekday',
        ...common,
        monthWeekday: state.monthWeekday,
        monthWeekdayPosition: state.monthWeekdayPosition,
      };
      break;
  }
  try {
    parseJobScheduleBody(candidate);
  } catch (error) {
    if (error instanceof InvalidScheduleError) return null;
    throw error;
  }
  return cleanBody(candidate);
}
