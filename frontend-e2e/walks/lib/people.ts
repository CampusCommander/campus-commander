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
import {
  assertOneInvitationCard,
  readChangedLink,
  type LinkField,
} from './invitation-target';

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

/** The link that the create form shows before the click, or an empty value. */
async function shownLink(page: Page): Promise<string> {
  const field = page.getByLabel('Invitation link');
  return (await field.isVisible()) ? field.inputValue() : '';
}

/**
 * The "Invitation link" field of the create form.
 *
 * The form keeps the previous link until the create answer arrives, so the wait ends only when
 * the field holds a value that differs from the one before the click.
 */
function invitationLinkField(page: Page): LinkField {
  const field = page.getByLabel('Invitation link');
  return {
    inputValue: () => field.inputValue(),
    async waitForChange(previous) {
      await expect(field).toBeVisible({ timeout: 60_000 });
      if (previous)
        await expect(field).not.toHaveValue(previous, { timeout: 60_000 });
      await expect(field).toHaveValue(/\S/, { timeout: 60_000 });
    },
  };
}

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
  const previous = await shownLink(page);
  await page.getByRole('button', { name: 'Create invitation' }).click();
  return readChangedLink(invitationLinkField(page), previous, person.name);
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

/** The live cards of one recipient name. Each call resolves the current invitation list. */
function invitationCards(page: Page, name: string) {
  return page.getByRole('article', {
    name: `Invitation for ${name}`,
  });
}

/**
 * Stop the step unless the page shows exactly one card for one recipient name.
 *
 * The page labels a card by its recipient name only, and the list can refresh between two
 * actions. The check runs again before each card-scoped action, so a second invitation for the
 * same name stops the step instead of answering for the invitation that this step created.
 */
async function requireOneInvitationCard(
  page: Page,
  name: string,
): Promise<void> {
  assertOneInvitationCard(name, await invitationCards(page, name).count());
}

/**
 * Answer the one card of one recipient name, or stop when the name matches another card.
 */
async function invitationCard(page: Page, name: string) {
  const cards = invitationCards(page, name);
  await expect
    .poll(async () => cards.count(), { timeout: 120_000 })
    .toBeGreaterThan(0);
  assertOneInvitationCard(name, await cards.count());
  return cards;
}

/** Confirm the invited identity as the administrator, with the sign-in ID checked. */
export async function confirmInvitation(
  page: Page,
  person: { name: string; signInId: string },
): Promise<void> {
  await page.getByRole('button', { name: 'Refresh invitations' }).click();
  const card = await invitationCard(page, person.name);
  const guard = () => requireOneInvitationCard(page, person.name);
  const reviewIdentity = card.getByRole('button', { name: 'Review identity' });
  await expect(reviewIdentity).toBeVisible({ timeout: 120_000 });
  await guard();
  await reviewIdentity.click();
  const review = card.getByRole('region', {
    name: 'Confirm invited identity',
  });
  await expect(review).toBeVisible();
  await guard();
  await expect(
    review.getByText(person.signInId, { exact: true }),
  ).toBeVisible();
  const identity = review.getByRole('checkbox', {
    name: 'I checked the recipient’s identity and permissions.',
  });
  await guard();
  await identity.check();
  const confirm = review.getByRole('button', {
    name: 'Confirm identity and grant access',
  });
  await guard();
  await confirm.click();
  // The list refreshes after the confirm. Check the cards again before the status assertion, so
  // a second invitation with this name cannot answer for the invitation that this step created.
  const confirmed = await invitationCard(page, person.name);
  await expect(
    confirmed.getByText(/Status: confirmed|Status: accepted/),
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

/**
 * Wait for the signed-in application shell: the navigation landmark and its links.
 *
 * The sign-in redirect renders the page before the shell, so a read of `navigationLinks` at once
 * answers an empty list. A step waits on this landmark before it reads the links.
 */
export async function waitForNavigation(page: Page): Promise<void> {
  const navigation = page.getByRole('navigation', {
    name: 'Application navigation',
  });
  await expect(navigation).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(() => navigation.getByRole('link').count(), { timeout: 60_000 })
    .toBeGreaterThan(0);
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
