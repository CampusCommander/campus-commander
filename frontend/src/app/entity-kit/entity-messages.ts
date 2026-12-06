import {
  GOOGLE_HEALTH_RECOVERY,
  type GoogleHealthFailure,
} from '@campus/application-contracts';
import type { EntityDescriptor } from './entity-descriptor';

/**
 * The refresh messages of both entities (design section 5). Each text that names an entity
 * reads the descriptor nouns, so one function serves both.
 *
 * The three constants below hold no entity part. They are the same sentence for every entity.
 */

/** The supporting text of Refresh Domain without `connection:diagnose`. */
export const REFRESH_DOMAIN_SUPPORT =
  'Requires the Check Google connection permission.';

/** The answer after the domain check passed. */
export const DOMAIN_REFRESHED_TEXT = 'Domain details refreshed.';

/** The line that a Fleet Status link shows when its filters did not parse (design section 8.4). */
export const DRILL_THROUGH_INVALID_TEXT =
  'This Fleet Status link is not valid. The filters did not change.';

/** A count with thousands separators and a singular or plural noun. */
function rowCount<TRow>(descriptor: EntityDescriptor<TRow>, value: number) {
  const noun = value === 1 ? descriptor.nouns.one : descriptor.nouns.many;
  return `${value.toLocaleString('en-US')} ${noun}`;
}

/** The supporting text of Refresh Selected while the selection is empty. */
export function refreshSelectedSupportText<TRow>(
  descriptor: EntityDescriptor<TRow>,
): string {
  return `Select ${descriptor.nouns.many} to refresh.`;
}

/** The answer of a selection that lapsed before the request. */
export function selectionExpiredText<TRow>(
  descriptor: EntityDescriptor<TRow>,
): string {
  return `Your selection expired. Select the ${descriptor.nouns.many} again.`;
}

/** The answer of a selection that holds no row. */
export function nothingSelectedText<TRow>(
  descriptor: EntityDescriptor<TRow>,
): string {
  return `The selection holds no ${descriptor.nouns.many}.`;
}

/** The answer of a selection above the 100,000 row refresh limit. */
export function selectionTooLargeText<TRow>(
  descriptor: EntityDescriptor<TRow>,
): string {
  return `The selection holds more than 100,000 ${descriptor.nouns.many}. Use ${descriptor.refreshButton} to read every ${descriptor.nouns.one}.`;
}

/** A refresh job that the request started. */
export function refreshStartedText<TRow>(
  descriptor: EntityDescriptor<TRow>,
  selected: number,
): string {
  return `Refresh started for ${rowCount(descriptor, selected)}. Rows update as Google answers.`;
}

/** A selection whose rows are all claimed by another refresh. */
export function refreshAlreadyReadingText<TRow>(
  descriptor: EntityDescriptor<TRow>,
  selected: number,
): string {
  return selected === 1
    ? `Another refresh already reads this ${descriptor.nouns.one}.`
    : `Another refresh already reads these ${rowCount(descriptor, selected)}.`;
}

/**
 * The failed domain check, with the cause that the answer names. The descriptor holds no part
 * of this text. The kit takes it first so one call shape serves both entities.
 */
export function domainFailureText<TRow>(
  descriptor: EntityDescriptor<TRow>,
  reason: GoogleHealthFailure | 'busy' | 'unavailable' | null,
): string {
  if (reason === 'busy')
    return 'Domain details did not refresh: another Google check ran in the last 30 seconds.';
  if (reason === 'unavailable')
    return 'Domain details did not refresh: Campus Commander cannot run the Google check now.';
  const cause = reason
    ? GOOGLE_HEALTH_RECOVERY[reason].label
    : 'Campus Commander cannot run the Google check now';
  return `Domain details did not refresh: ${cause}.`;
}

/**
 * The error paragraph of a refresh request that could not start. The descriptor holds no part
 * of this text.
 */
export function refreshStartFailureText<TRow>(
  descriptor: EntityDescriptor<TRow>,
  reason: unknown,
): string {
  return reason === 'orchestration-unavailable'
    ? 'Campus Commander could not start the refresh. Check Diagnostics.'
    : 'The refresh could not start.';
}
