/**
 * The browser session of the walk: sign-in, the Google connection, app reads, and navigation.
 *
 * One page of the application belongs to one browser context. The edge serves HTTP/1.1, and a
 * second tab of one window stops its live updates.
 */
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot, type WalkEnvironment } from './env';
import { readDomain } from './mock-control';

/** The role of a walk session. The administrator owns the stack; the others are invited. */
export type WalkRole = 'administrator' | 'recipient';

/** One answer of an application route. */
export interface AppAnswer {
  status: number;
  body: unknown;
}

/** The signed-in state file of one role. It sits under the ignored `dist/` folder. */
export function stateFile(role: WalkRole): string {
  return path.join(
    workspaceRoot(),
    'dist',
    'client-review-walk',
    `state-${role}.json`,
  );
}

/** Answer the address of one application path. */
export function appUrl(env: WalkEnvironment, pathName: string): string {
  return new URL(pathName, `${env.reviewUrl}/`).toString();
}

/**
 * Sign in as the review administrator.
 *
 * The simulated identity provider is the only sign-in the review stack serves.
 */
export async function signIn(page: Page, env: WalkEnvironment): Promise<void> {
  await page.goto(appUrl(env, '/api/auth/login'));
  await page
    .getByRole('button', { name: 'Sign in as review administrator' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Your account', exact: true }),
  ).toBeVisible({ timeout: 60_000 });
}

/** Answer the customer ID that the Review Google customer step shows. */
async function reviewedCustomerId(page: Page): Promise<string | null> {
  const heading = page.getByRole('heading', { name: 'Review Google customer' });
  if (!(await heading.isVisible().catch(() => false))) return null;
  const term = page.locator('dt', { hasText: 'Google customer ID' }).first();
  const value = term.locator('xpath=following-sibling::dd[1]');
  try {
    // The review heading appears before the credential check finishes. Wait for the answer.
    await expect(value).toBeVisible({ timeout: 180_000 });
  } catch {
    return null;
  }
  return (await value.innerText()).trim();
}

/**
 * Connect Google with the key file and the delegated email when the app has no connection.
 *
 * The step compares the customer ID on the Review Google customer step with the customer ID of
 * the control API. A difference stops the run before any Refresh, because a Refresh against the
 * wrong customer would read another district.
 */
export async function connectGoogle(
  page: Page,
  env: WalkEnvironment,
): Promise<'connected' | 'already-connected'> {
  await page.goto(appUrl(env, '/google-connection'));
  const prompt = page.getByRole('heading', {
    name: 'Import a service account',
  });
  const connected = page.getByRole('heading', { name: 'Customer connected' });
  await expect(prompt.or(connected)).toBeVisible({ timeout: 120_000 });
  if (await connected.isVisible()) return 'already-connected';

  await page
    .getByLabel('Service-account JSON key file')
    .setInputFiles(env.keyFile);
  await page.getByLabel('Delegated administrator email').fill(env.adminEmail);
  await page.getByRole('button', { name: 'Check credentials' }).click();
  await expect(
    page.getByRole('heading', { name: 'Review Google customer' }),
  ).toBeVisible({ timeout: 180_000 });

  const reviewed = await reviewedCustomerId(page);
  const domain = await readDomain({ port: env.controlPort });
  if (reviewed !== domain.customerId)
    throw new Error(
      'The Review Google customer step shows a customer ID that differs from the mock control API. The walk stops before any Refresh.',
    );

  await page
    .getByRole('checkbox', {
      name: 'I verified this customer ID and primary domain',
    })
    .check();
  await page.getByRole('button', { name: 'Confirm customer' }).click();
  await expect(connected).toBeVisible({ timeout: 180_000 });
  return 'connected';
}

/**
 * Answer whether the context already holds a usable session.
 *
 * The walk stores the signed-in state under `dist/` and reuses it, so later steps skip the
 * sign-in page instead of signing in again.
 */
export async function hasSession(page: Page): Promise<boolean> {
  const answer = await page
    .evaluate(async () => {
      const response = await fetch('/api/auth/session', {
        headers: { accept: 'application/json' },
      });
      return response.status;
    })
    .catch(() => 0);
  return answer === 200;
}

/** Save the signed-in state of one context for the next step. */
export async function saveState(
  context: BrowserContext,
  role: WalkRole = 'administrator',
): Promise<void> {
  const file = stateFile(role);
  mkdirSync(path.dirname(file), { recursive: true });
  await context.storageState({ path: file });
}

/**
 * Prepare a page for a step: reuse the stored session when it still answers, and sign in again
 * when it does not.
 */
export async function signedInPage(
  page: Page,
  context: BrowserContext,
  env: WalkEnvironment,
): Promise<void> {
  await page.goto(appUrl(env, '/'));
  if (await hasSession(page)) return;
  await signIn(page, env);
  await saveState(context);
}

/** Read one application route from the page. The read carries no CSRF token. */
export async function appGet(page: Page, pathName: string): Promise<AppAnswer> {
  return page.evaluate(async (p: string) => {
    const response = await fetch(p, {
      headers: { accept: 'application/json' },
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }, pathName);
}

/** Write one application route from the page. The write carries the CSRF token. */
export async function appPost(
  page: Page,
  pathName: string,
  payload: unknown,
): Promise<AppAnswer> {
  return page.evaluate(
    async ({ p, payload }: { p: string; payload: unknown }) => {
      const session = (await (
        await fetch('/api/auth/session', {
          headers: { accept: 'application/json' },
        })
      ).json()) as { csrfToken?: string };
      const response = await fetch(p, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-csrf-token': session.csrfToken ?? '',
        },
        body: JSON.stringify(payload ?? {}),
      });
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: response.status, body };
    },
    { p: pathName, payload },
  );
}

/** Open one page of the application through the navigation. */
export async function openByNavigation(
  page: Page,
  name:
    | 'Devices'
    | 'Users'
    | 'Fleet Status'
    | 'Job settings'
    | 'Roles'
    | 'OrgUnit collections'
    | 'Access assignments',
): Promise<void> {
  await page.getByRole('link', { name, exact: true }).click();
  await expect(
    page.getByRole('heading', { name, level: 1, exact: true }),
  ).toHaveText(name);
}

/** Open one page of the application by its address. */
export async function openByAddress(
  page: Page,
  env: WalkEnvironment,
  pathName: string,
): Promise<void> {
  await page.goto(appUrl(env, pathName));
}
