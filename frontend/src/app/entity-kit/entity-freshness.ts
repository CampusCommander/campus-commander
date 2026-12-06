import type { EntityDescriptor } from './entity-descriptor';

/** The stale banner (D11): progress while a refresh runs, the stale state when none runs. */
export interface EntityFreshnessBanner {
  refreshing: boolean;
  title: string;
  body: string;
}

/** The counts and failures that the banner reads. */
export interface EntityFreshnessInput {
  /** Stale rows in the result set. */
  stale: number;
  /** Rows in the result set. */
  matching: number;
  /** A refresh job or a full sync runs. */
  refreshing: boolean;
  /** Why the last refresh job failed. Empty when none failed. */
  jobFailure: string;
  /** Why the last full sync failed. Empty when it did not fail. */
  syncFailure: string;
  syncFailed: boolean;
}

const count = (value: number) => value.toLocaleString('en-US');
const sentences = (parts: string[]) => parts.filter(Boolean).join(' ');

/**
 * The stale banner of one entity. The descriptor supplies the title and the message nouns, so
 * each entity keeps its own words (design section 5).
 */
export function entityFreshnessBanner<TRow>(
  descriptor: EntityDescriptor<TRow>,
  input: EntityFreshnessInput,
): EntityFreshnessBanner | null {
  const total = Math.max(input.stale, input.matching);
  const noun = total === 1 ? descriptor.nouns.one : descriptor.nouns.many;
  const rows = `${count(total)} ${noun}`;
  if (input.stale > 0 && input.refreshing)
    return {
      refreshing: true,
      title: `Refreshing ${count(input.stale)} of ${rows}`,
      body: 'Current data stays visible. Rows update as Google answers.',
    };
  if (input.stale > 0)
    return {
      refreshing: false,
      title: descriptor.bannerTitle,
      body: sentences([
        `${count(input.stale)} of ${rows} ${input.stale === 1 ? 'was' : 'were'} last read from Google more than 24 hours ago.`,
        input.jobFailure || input.syncFailure,
        'Current data stays visible during refresh.',
      ]),
    };
  if (input.syncFailed)
    return {
      refreshing: false,
      title: descriptor.bannerTitle,
      body: sentences([
        input.syncFailure,
        'Current data stays visible during refresh.',
      ]),
    };
  return null;
}
