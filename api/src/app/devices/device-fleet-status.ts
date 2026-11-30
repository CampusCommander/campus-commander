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

/** A request zone is valid when the platform's time zone data knows it (E4). */
export function isDeviceFleetTimeZone(value: string): boolean {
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

/** The instant whose wall clock in the zone is local midnight of the date. */
function localMidnight(
  date: LocalDate,
  timeZone: string,
  format: Intl.DateTimeFormat,
): Date {
  const desired = Date.UTC(date.year, date.month - 1, date.day);
  let instant = desired;
  // Two passes settle a date across a daylight saving change. The bound stops a zone whose
  // local midnight does not exist, such as a change at 00:00.
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = wallClock(new Date(instant), timeZone, format);
    const actual = Date.UTC(
      current.year,
      current.month - 1,
      current.day,
      current.hour,
      current.minute,
      current.second,
    );
    const adjustment = desired - actual;
    if (adjustment === 0) break;
    instant += adjustment;
  }
  return new Date(instant);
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
  // Today plus 12 months keeps the calendar day, as a date without a time (default 15).
  const later = new Date(Date.UTC(today.year, today.month - 1 + 12, today.day));
  return {
    contact7: cutoff(7),
    contact28: cutoff(28),
    contact90: cutoff(90),
    today: calendarDate(today),
    expirationLater: calendarDate({
      year: later.getUTCFullYear(),
      month: later.getUTCMonth() + 1,
      day: later.getUTCDate(),
    }),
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
function ancestorPaths(path: string): string[] {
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
