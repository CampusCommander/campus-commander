/**
 * The Playwright test of the walk.
 *
 * Each new context loads the stored administrator state when that file exists. A step then skips
 * the sign-in page, and `signedInPage` signs in again when the stored session has ended.
 */
import { test as base } from '@playwright/test';
import { existsSync } from 'node:fs';
import { stateFile } from './session';

export const test = base.extend({
  context: async ({ browser, contextOptions }, use) => {
    const file = stateFile('administrator');
    const options = existsSync(file)
      ? { ...contextOptions, storageState: file }
      : contextOptions;
    const context = await browser.newContext(options);
    await use(context);
    await context.close();
  },
});
