/**
 * The verdict on one sync observation.
 *
 * A refresh ends only at a terminal status with a valid `checkedAt` that is strictly newer than
 * the mark before the click. This module holds that rule alone, so the Node unit tests cover the
 * older, equal, missing, and newer observations without a browser.
 *
 * It stays free of `@playwright/test` and of TypeScript-only syntax.
 */

/** The sync fields that decide the verdict. */
export interface SyncObservation {
  status?: string;
  checkedAt?: string | null;
}

/** The finished statuses of a sync projection. A failed sync ends the wait too. */
export const TERMINAL_SYNC_STATUSES = ['ready', 'failed'] as const;

/** What one read of the sync projection says about the refresh. */
export type SyncVerdict =
  /** The route answered no sync projection. */
  | 'missing'
  /** The status is not terminal yet. */
  | 'running'
  /** The status is terminal, and `checkedAt` is absent or not a time. */
  | 'no-observation'
  /** The observation is not newer than the mark before the click. */
  | 'unchanged'
  /** A terminal observation is newer than the mark before the click. */
  | 'finished';

/** Answer the moment of a `checkedAt` value, or null when the value is absent or not a time. */
export function observationTime(
  value: string | null | undefined,
): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * Judge one sync observation against the mark before the click.
 *
 * A null baseline means the stack held no observation yet, so the first terminal observation with
 * a valid time ends the wait. A baseline time requires a strictly later observation.
 */
export function observeSync(
  observation: SyncObservation | null,
  baseline: string | null,
): SyncVerdict {
  if (!observation) return 'missing';
  if (
    !TERMINAL_SYNC_STATUSES.some(
      (status) => status === observation.status,
    )
  )
    return 'running';
  const observed = observationTime(observation.checkedAt);
  if (observed === null) return 'no-observation';
  const mark = observationTime(baseline);
  if (mark !== null && observed <= mark) return 'unchanged';
  return 'finished';
}