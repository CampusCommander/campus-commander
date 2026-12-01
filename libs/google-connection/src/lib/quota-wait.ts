import {
  BATCH_DEFAULTS,
  QUOTA_HINT_JITTER,
  backoffDelay,
  headerValue,
  retryAfterMs,
} from './batch';

/**
 * The quota wait of one page read. The runner builds it from the effective job settings
 * after its claim (FSQA): `Quota wait limit` and `Longest single wait`, in milliseconds.
 */
export interface QuotaWaitOptions {
  /** End the page when one quota stall runs longer than this many milliseconds. */
  quotaTimeLimitMs: number;
  /** The largest single wait, before the hinted jitter. */
  maxDelayMs: number;
}

/** The clock of one reader. The tests replace it. */
export interface QuotaWaitClock {
  now(): number;
  /** A number from 0 up to 1, for the hinted jitter and the unhinted backoff. */
  random(): number;
}

/** The quota answers of one page. */
export interface QuotaWaitState {
  /** The start of the running stall, or null while no stall runs. */
  stalledAt: number | null;
  /** The quota answers of this page, including the one that just arrived. */
  attempts: number;
}

/** One scheduled retry of a quota answer. */
export interface QuotaWait {
  /** The start of the stall. Carry it to the next quota answer of the page. */
  stalledAt: number;
  /** The wait before the next attempt. */
  delayMs: number;
}

/** Read the Retry-After hint of a quota answer. gaxios 7 answers a Headers instance. */
export function quotaHintMs(error: unknown, now: number): number | null {
  const headers =
    error !== null && typeof error === 'object'
      ? (error as { response?: { headers?: unknown } }).response?.headers
      : undefined;
  return retryAfterMs(headerValue(headers, 'retry-after'), now);
}

/** J13: cap a hinted wait, then spread it by up to 10 percent of the capped value. */
export function hintedQuotaDelay(
  hintedMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const capped = Math.min(hintedMs, maxDelayMs);
  return capped + Math.floor(random() * capped * QUOTA_HINT_JITTER);
}

/**
 * J13 and J14: the wait after one quota answer of a page, or null when the retry would fall
 * after the stall limit. The stall starts at the first quota answer of the page. A loaded
 * page ends it. A hinted wait follows Retry-After, capped at `maxDelayMs`. An unhinted wait
 * is the full-jitter backoff, with `Quota wait limit` as the only bound.
 */
export function quotaWaitAfter(
  error: unknown,
  state: QuotaWaitState,
  clock: QuotaWaitClock,
  options: QuotaWaitOptions,
): QuotaWait | null {
  const now = clock.now();
  const stalledAt = state.stalledAt ?? now;
  const hinted = quotaHintMs(error, now);
  const delayMs =
    hinted === null
      ? backoffDelay(
          state.attempts,
          {
            initialDelayMs: BATCH_DEFAULTS.initialDelayMs,
            multiplier: BATCH_DEFAULTS.multiplier,
            maxDelayMs: options.maxDelayMs,
          },
          clock.random,
        )
      : hintedQuotaDelay(hinted, options.maxDelayMs, clock.random);
  // The refused retry never happens, so its wait is not taken.
  if (now + delayMs > stalledAt + options.quotaTimeLimitMs) return null;
  return { stalledAt, delayMs };
}
