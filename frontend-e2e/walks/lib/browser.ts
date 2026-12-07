/**
 * The browser context of one walk session.
 *
 * A step that opens a second person uses these options, so both contexts share the viewport,
 * the zone, and the locale of the walk configuration. One page of the application belongs to
 * one context: the edge serves HTTP/1.1, and a second tab of one window stops its live updates.
 */
import type { BrowserContextOptions } from '@playwright/test';
import type { WalkEnvironment } from './env';

/** The context options of every walk session. */
export function browserOptions(
  env: WalkEnvironment,
): BrowserContextOptions {
  return {
    baseURL: env.reviewUrl,
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'America/New_York',
    locale: 'en-US',
  };
}

/** The number of tabs of one context that the walk allows. */
export const ONE_PAGE_PER_CONTEXT = 1;