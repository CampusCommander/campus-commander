/**
 * One administrator read inside a fresh browser context.
 *
 * The read must settle before the context closes: a close cancels the in-page request of a
 * count that still runs. The cleanup stays in `finally`, so a failed read leaves no context.
 */
import type { Browser, Page } from '@playwright/test';

/** Run one read in a new context, await it inside the try, and close the context after it. */
export async function countInContext<T>(
  browser: Pick<Browser, 'newContext'>,
  read: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    return await read(page);
  } finally {
    await context.close();
  }
}
