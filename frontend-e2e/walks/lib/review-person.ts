/**
 * The seeded review people of the OU access stack (S1-V2 scope item 4).
 *
 * `ou-access-review.mjs` imports two people through `seed-access.mjs` with a delegated subject.
 * Each person then signs in through the review sign-in form by display name. This module holds
 * the two names and the roles and collections that `seed-access.mjs` assigns, so a step states
 * its person once.
 */
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { environment } from './env';
import { appGet, appUrl } from './session';
import { waitForNavigation } from './people';

/** The message of a stack that does not hold the OU access scenario. */
export const STACK_MESSAGE =
  'Start the OU-scoped review stack: npm exec -- nx run api-e2e:client-review-ou-access.';

/** The technician of the OU access stack. The seed assigns Smith Elementary. */
export const TECHNICIAN_NAME = 'Lee Tran';
/** The second scoped person of the OU access stack. The seed assigns North Cluster. */
export const LEAD_NAME = 'Ana Diaz';
/** The role name of `TECHNICIAN_NAME`: custom, with device, status, export, and user reads. */
export const TECHNICIAN_ROLE = 'Building Technician';
/** The collection name that the seed gives `TECHNICIAN_NAME`. */
export const TECHNICIAN_COLLECTION = 'Smith Elementary';
/** A custom role with reads only, so the assignment editor needs a collection. */
export const READ_ROLE = 'Tech Lead';
/** A collection with two entries, one of which covers the technician. */
export const NORTH_CLUSTER = 'North Cluster';
/** A collection with one entry, the Jones subtree. */
export const JONES_COLLECTION = 'Jones Middle';

/** One signed-in person and the context that holds the session. */
export interface ReviewPerson {
  context: BrowserContext;
  page: Page;
}

/**
 * Sign in as one seeded person in a new context.
 *
 * The redirect renders the page before the application shell. The wait for the navigation and
 * its links means the navigation read of a step sees the signed-in shell. A failed `/api/access/me`
 * read throws the stack message, so a step on another stack stops before its assertions.
 */
export async function signInAs(
  browser: Browser,
  name: string,
): Promise<ReviewPerson> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(appUrl(environment(), '/api/auth/login'));
  await page.getByRole('button', { name: `Sign in as ${name}` }).click();
  await waitForNavigation(page);
  const answer = await appGet(page, '/api/access/me');
  if (answer.status !== 200) {
    await context.close();
    throw new Error(
      `${STACK_MESSAGE} /api/access/me answered ${answer.status} for ${name}.`,
    );
  }
  return { context, page };
}
