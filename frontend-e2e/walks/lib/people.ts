/**
 * The invitation flow of the walk.
 *
 * The administrator creates an invitation with one permission. A second browser context accepts
 * it, and the administrator confirms the invited identity. Each person keeps one page of the
 * application in their own context.
 */
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import type { WalkEnvironment } from './env';
import { appUrl } from './session';
import { browserOptions } from './browser';

/** The two permissions that a walk grants. */
export const PERMISSION = {
  'View users': 'users:read',
  'View devices': 'devices:read',
} as const;

/** The permission label of one entity. */
export function permissionLabel(
  permission: 'users' | 'devices',
): 'View users' | 'View devices' {
  return permission === 'users' ? 'View users' : 'View devices';
}

/** The sign-in ID of one invited person. The mock provider serves these three identities. */
export const IDENTITY = {
  usersReader: {
    name: 'Users Reader',
    signInId: 'review-recipient',
    button: 'Sign in as review recipient',
  },
  devicesReader: {
    name: 'Devices Reader',
    signInId: 'review-observer',
    button: 'Sign in as review observer',
  },
} as const;

/** Create an invitation with one permission and answer its link. */
export async function createInvitation(
  page: Page,
  env: WalkEnvironment,
  person: { name: string; signInId: string },
  permission: 'View users' | 'View devices',
): Promise<string> {
  await page
    .getByRole('link', { name: 'Platform invitations', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Platform invitations', level: 1 }),
  ).toBeVisible();
  await page.getByLabel('Recipient name').fill(person.name);
  await page.getByLabel('Sign-in ID').fill(person.signInId);
  await page.getByRole('checkbox', { name: permission }).check();
  await page.getByRole('button', { name: 'Create invitation' }).click();
  const field = page.getByLabel('Invitation link');
  await expect(field).toBeVisible({ timeout: 60_000 });
  const link = await field.inputValue();
  if (!link)
    throw new Error(`The invitation for ${person.name} produced no link.`);
  return link;
}

/**
 * Accept an invitation in a second browser context and answer the signed-in page.
 *
 * The link opens the redeem page, which reads the code from the address fragment. The simulated
 * provider then asks for an identity, and the walk chooses the invited one.
 */
export async function acceptInvitation(
  browser: Browser,
  env: WalkEnvironment,
  link: string,
  button: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(await browserOptions(env));
  const page = await context.newPage();
  await page.goto(link);
  await expect(
    page.getByRole('heading', { name: 'Accept a platform invitation' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Sign in to accept invitation' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Choose a review identity' }),
  ).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: button }).click();
  await expect(
    page.getByText(
      'Your identity is verified. Ask your inviter to review and confirm your access.',
    ),
  ).toBeVisible({ timeout: 120_000 });
  return { context, page };
}

/** Confirm the invited identity as the administrator, with the sign-in ID checked. */
export async function confirmInvitation(
  page: Page,
  person: { name: string; signInId: string },
): Promise<void> {
  const card = page.getByRole('article', {
    name: `Invitation for ${person.name}`,
  });
  await page.getByRole('button', { name: 'Refresh invitations' }).click();
  await expect(
    card.getByRole('button', { name: 'Review identity' }),
  ).toBeVisible({
    timeout: 120_000,
  });
  await card.getByRole('button', { name: 'Review identity' }).click();
  const review = page.getByRole('region', { name: 'Confirm invited identity' });
  await expect(review).toBeVisible();
  await expect(
    review.getByText(person.signInId, { exact: true }),
  ).toBeVisible();
  await review
    .getByRole('checkbox', {
      name: 'I checked the recipient’s identity and permissions.',
    })
    .check();
  await review
    .getByRole('button', { name: 'Confirm identity and grant access' })
    .click();
  await expect(
    card.getByText(/Status: confirmed|Status: accepted/),
  ).toBeVisible({ timeout: 120_000 });
}

/** Wait on the invitee page for the inviter's confirmation. */
export async function waitForInviterConfirmation(page: Page): Promise<void> {
  const message = page.getByText('Your inviter confirmed your access.');
  const button = page.getByRole('button', { name: 'Check invitation status' });
  await expect
    .poll(
      async () => {
        if (await message.isVisible()) return true;
        await button.click();
        return message.isVisible();
      },
      { timeout: 180_000, intervals: [5_000] },
    )
    .toBe(true);
}

/** Answer the navigation links of one page, in draw order. */
export async function navigationLinks(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const navigation = document.querySelector('nav');
    if (!navigation) return [];
    return [...navigation.querySelectorAll('a')]
      .map((link) => {
        const label = link.getAttribute('aria-label');
        const text = link.querySelector('.nav-label')?.textContent ?? '';
        return (label ?? text).replace(/\s+/g, ' ').trim();
      })
      .filter(Boolean);
  });
}

/** Sign in an invited person again once the administrator confirmed the access. */
export async function signInInvited(
  page: Page,
  env: WalkEnvironment,
  button: string,
): Promise<void> {
  await page.goto(appUrl(env, '/api/auth/login'));
  await page.getByRole('button', { name: button }).click();
  await expect(
    page.getByRole('heading', { name: 'Your account', exact: true }),
  ).toBeVisible({ timeout: 60_000 });
}
