import * as z from 'zod';
import type {
  DeviceFleetCutoffs,
  DeviceFleetOrgUnitRow,
} from '@campus/application-contracts';

/** The most rows that one answer lists, as the built organization unit list does (section 7.3). */
export const DEVICE_FLEET_ORG_UNIT_LIMIT = 10_000;

function formatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** A request zone is valid when the platform's time zone data knows its IANA name (E4). */
export function isDeviceFleetTimeZone(value: string): boolean {
  // The platform accepts a numeric offset such as `+05:30` as a time zone, and an offset can
  // start with a Unicode minus. The route takes an IANA identifier, and every IANA name starts
  // with an ASCII letter.
  if (!/^[A-Za-z]/.test(value)) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/** The `timeZone` query parameter. A missing or unknown zone answers 400 `invalid-time-zone`. */
export const deviceFleetTimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isDeviceFleetTimeZone, { message: 'Expected an IANA time zone.' });

interface LocalDate {
  year: number;
  month: number;
  day: number;
}

interface WallClock extends LocalDate {
  hour: number;
  minute: number;
  second: number;
}

function wallClock(
  instant: Date,
  timeZone: string,
  format: Intl.DateTimeFormat,
): WallClock {
  const value: WallClock = {
    year: 0,
    month: 0,
    day: 0,
    hour: 0,
    minute: 0,
    second: 0,
  };
  for (const part of format.formatToParts(instant))
    if (part.type in value)
      value[part.type as keyof WallClock] = Number(part.value);
  return value;
}

const HOUR = 3_600_000;

/** The zone offset at a whole-second instant: its wall clock read as UTC minus the instant. */
function zoneOffset(
  instant: number,
  timeZone: string,
  format: Intl.DateTimeFormat,
): number {
  const wall = wallClock(new Date(instant), timeZone, format);
  return (
    Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
    ) - instant
  );
}

/**
 * The first instant of a local date. Midnight usually exists once. A zone can skip midnight at a
 * forward change, and its day then starts at the change. A backward change can repeat midnight,
 * and its day starts at the first occurrence. Both resolve from the offsets in the neighborhood.
 */
function localMidnight(
  date: LocalDate,
  timeZone: string,
  format: Intl.DateTimeFormat,
): Date {
  const desired = Date.UTC(date.year, date.month - 1, date.day);
  const offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36])
    offsets.add(
      zoneOffset(
        Math.floor((desired + hours * HOUR) / 1000) * 1000,
        timeZone,
        format,
      ),
    );
  let first: number | undefined;
  for (const offset of offsets) {
    const instant = desired - offset;
    const wall = wallClock(new Date(instant), timeZone, format);
    if (
      wall.year === date.year &&
      wall.month === date.month &&
      wall.day === date.day &&
      wall.hour === 0 &&
      wall.minute === 0 &&
      wall.second === 0
    )
      first = first === undefined ? instant : Math.min(first, instant);
  }
  if (first !== undefined) return new Date(first);
  // Midnight does not exist: a forward change skipped it, and the date starts at that change.
  // No backward change crosses midnight here, because it leaves a midnight found above.
  const target = date.year * 10_000 + date.month * 100 + date.day;
  let low = desired - 36 * HOUR;
  let high = desired + 36 * HOUR;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    const wall = wallClock(new Date(middle), timeZone, format);
    if (wall.year * 10_000 + wall.month * 100 + wall.day >= target)
      high = middle;
    else low = middle;
  }
  return new Date(high);
}

/** The calendar date that many days before the given date. */
function shiftDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(
    Date.UTC(date.year, date.month - 1, date.day + days),
  );
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** The calendar date that many months after the given date, clamped to the month's last day. */
function shiftMonths(date: LocalDate, months: number): LocalDate {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = index - year * 12 + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { year, month, day: Math.min(date.day, lastDay) };
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function calendarDate(date: LocalDate): string {
  return `${date.year}-${pad(date.month)}-${pad(date.day)}`;
}

/**
 * The cutoffs of one request (E4). `cN` is local midnight N days before today in the zone, and
 * `today` is the local date there. One instant supplies both the read time and every cutoff.
 */
export function deviceFleetCutoffs(
  readAt: Date,
  timeZone: string,
): DeviceFleetCutoffs {
  const format = formatter(timeZone);
  const current = wallClock(readAt, timeZone, format);
  const today = { year: current.year, month: current.month, day: current.day };
  const cutoff = (days: number) =>
    localMidnight(shiftDays(today, -days), timeZone, format).toISOString();
  // Today plus 12 months keeps the calendar day, clamped to the last valid day of that month.
  return {
    contact7: cutoff(7),
    contact28: cutoff(28),
    contact90: cutoff(90),
    today: calendarDate(today),
    expirationLater: calendarDate(shiftMonths(today, 12)),
  };
}

/** One path's own population count, as the count statement groups it. */
export interface DeviceFleetOrgUnitGroup {
  path: string;
  own: number;
}

export interface DeviceFleetOrgUnits {
  rows: DeviceFleetOrgUnitRow[];
  truncated: boolean;
}

/** The path and each ancestor: `/A/B` answers `/A/B`, `/A`, and `/` (section 7.3). */
export function ancestorPaths(path: string): string[] {
  const paths = [path];
  let current = path;
  while (current !== '/') {
    const separator = current.lastIndexOf('/');
    current = separator <= 0 ? '/' : current.slice(0, separator);
    paths.push(current);
  }
  return paths;
}

/**
 * The organization unit tree of section 7.3. Each path adds its own count to itself and to every
 * ancestor, so `/Staff Room` stays outside `/Staff`. The root row equals the population, and a
 * population of zero answers no rows. The list holds at most 10,000 rows in path order.
 */
export function deviceFleetOrgUnits(
  groups: readonly DeviceFleetOrgUnitGroup[],
): DeviceFleetOrgUnits {
  const own = new Map<string, number>();
  for (const group of groups) {
    if (group.own <= 0) continue;
    own.set(group.path, (own.get(group.path) ?? 0) + group.own);
  }
  const totals = new Map<string, number>();
  for (const [path, count] of own)
    for (const ancestor of ancestorPaths(path))
      totals.set(ancestor, (totals.get(ancestor) ?? 0) + count);
  const rows = [...totals.entries()]
    .map(([path, total]) => ({ path, own: own.get(path) ?? 0, total }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  return {
    rows: rows.slice(0, DEVICE_FLEET_ORG_UNIT_LIMIT),
    truncated: rows.length > DEVICE_FLEET_ORG_UNIT_LIMIT,
  };
}
