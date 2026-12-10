/**
 * The invitation and access flow of the walk.
 *
 * The administrator creates an invitation with no permission. A second browser context accepts
 * it, and the administrator confirms the invited identity. The administrator then grants one
 * read action through an access assignment on the root OrgUnit (S1 design 3.7). Each person
 * keeps one page of the application in their own context.
 */
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import type { WalkEnvironment } from './env';
import { appGet, appPost, appUrl, type AppAnswer } from './session';
import { browserOptions } from './browser';
import {
  assertOneInvitationCard,
  readChangedLink,
  type LinkField,
} from './invitation-target';

/** The names of the walk access definitions. A step fails when they already exist. */
export const WALK_DOMAIN = 'Walk Domain';
export const WALK_ROLE = {
  users: 'Walk Users Read',
  devices: 'Walk Devices Read',
} as const;

/** The message of a stack that already holds the walk access definitions. */
const RESTART =
  'Restart the stack with npm exec -- nx run api-e2e:client-review-mock, then run the walk again.';

interface RoleRow {
  roleId: string;
  name: string;
  revision: number;
}

interface CollectionRow {
  collectionId: string;
  name: string;
  revision: number;
}

interface AssignmentRow {
  assignmentId: string | null;
  principal: { id: string };
  role: { roleId: string };
  collection: { collectionId: string } | null;
}

interface PrincipalRow {
  id: string;
  subject: string;
}

interface PageOf<T> {
  items: T[];
}

interface OrgUnitAnswer {
  units: { orgUnitId: string; parentOrgUnitId: string | null }[];
}

interface SaveAnswer {
  collection?: CollectionRow;
  role?: RoleRow;
}

const RESTART_HINT = ` ${RESTART}`;

async function read<T>(page: Page, path: string): Promise<T> {
  const answer = await appGet(page, path);
  expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(200);
  return answer.body as T;
}

async function post(
  page: Page,
  path: string,
  body: unknown,
  status = 200,
): Promise<AppAnswer> {
  const answer = await appPost(page, path, body);
  expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(status);
  return answer;
}

const readRoles = (page: Page) =>
  read<PageOf<RoleRow>>(page, '/api/access/roles');
const readCollections = (page: Page) =>
  read<PageOf<CollectionRow>>(page, '/api/access/collections');
const readAssignments = (page: Page) =>
  read<PageOf<AssignmentRow>>(
    page,
    '/api/access/assignments?offset=0&limit=100',
  );

/** The role name of one entity grant. */
function roleName(entity: 'users' | 'devices'): string {
  return entity === 'users' ? WALK_ROLE.users : WALK_ROLE.devices;
}

/** The read action of one entity grant. */
function readAction(entity: 'users' | 'devices'): string {
  return entity === 'users' ? 'users:read' : 'devices:read';
}

/** The principal of one sign-in ID, or null when the list answers without it. */
async function findPrincipal(
  page: Page,
  signInId: string,
): Promise<PrincipalRow | null> {
  const listed = await read<PageOf<PrincipalRow>>(
    page,
    '/api/platform-users?offset=0&limit=100',
  );
  return listed.items.find((item) => item.subject === signInId) ?? null;
}

/** The principal of one sign-in ID. A read failure or an absent row rejects. */
async function principalId(page: Page, signInId: string): Promise<string> {
  const principal = await findPrincipal(page, signInId);
  if (!principal)
    throw new Error(`The platform user ${signInId} is missing from the list.`);
  return principal.id;
}

/** Stop the step when the stack already holds the walk access definitions. */
export async function assertWalkGrantsAbsent(page: Page): Promise<void> {
  const roles = await readRoles(page);
  const collections = await readCollections(page);
  if (
    roles.items.some(
      (item) =>
        item.name === WALK_ROLE.users || item.name === WALK_ROLE.devices,
    ) ||
    collections.items.some((item) => item.name === WALK_DOMAIN)
  )
    throw new Error(
      `This stack already holds the walk access definitions.${RESTART_HINT}`,
    );
}

/** The one Walk Domain collection on the root OrgUnit, and whether this call created it. */
async function ensureCollection(
  page: Page,
  orgUnitId: string,
): Promise<CollectionRow & { created: boolean }> {
  const collections = await readCollections(page);
  const existing = collections.items.find((item) => item.name === WALK_DOMAIN);
  if (existing) return { ...existing, created: false };
  const answer = await post(
    page,
    '/api/access/collections',
    { name: WALK_DOMAIN, entries: [{ orgUnitId, includeDescendants: true }] },
    201,
  );
  const collection = (answer.body as SaveAnswer).collection;
  if (!collection)
    throw new Error('The collection create answered no collection.');
  return { ...collection, created: true };
}

/** The one role of an entity grant, and whether this call created it. */
async function ensureRole(
  page: Page,
  entity: 'users' | 'devices',
): Promise<RoleRow & { created: boolean }> {
  const roles = await readRoles(page);
  const existing = roles.items.find((item) => item.name === roleName(entity));
  if (existing) return { ...existing, created: false };
  const answer = await post(
    page,
    '/api/access/roles',
    { name: roleName(entity), permissions: [readAction(entity)] },
    201,
  );
  const role = (answer.body as SaveAnswer).role;
  if (!role) throw new Error('The role create answered no role.');
  return { ...role, created: true };
}

/** Delete one collection with its revision. */
async function deleteCollection(
  page: Page,
  collection: CollectionRow,
): Promise<void> {
  await post(
    page,
    `/api/access/collections/${encodeURIComponent(collection.collectionId)}/delete`,
    { expectedRevision: collection.revision },
  );
}

/** Delete one role with its revision. */
async function deleteRole(page: Page, role: RoleRow): Promise<void> {
  await post(
    page,
    `/api/access/roles/${encodeURIComponent(role.roleId)}/delete`,
    { expectedRevision: role.revision },
  );
}

/**
 * Grant one read action to one person through an access assignment on the root OrgUnit
 * (S1 design 3.7, S1-Q3 option 1).
 *
 * A failed role or assignment write removes the collection and the role that this call created,
 * so a partial setup leaves no row for the next run to find.
 */
export async function grantRead(
  page: Page,
  person: { name: string; signInId: string },
  entity: 'users' | 'devices',
): Promise<void> {
  const principal = await principalId(page, person.signInId);
  const orgUnits = await read<OrgUnitAnswer>(page, '/api/access/org-units');
  const root = orgUnits.units.find((unit) => unit.parentOrgUnitId === null);
  if (!root)
    throw new Error(
      'The access hierarchy holds no root OrgUnit. Refresh it before the walk.',
    );
  const collection = await ensureCollection(page, root.orgUnitId);
  let role: (RoleRow & { created: boolean }) | null = null;
  try {
    role = await ensureRole(page, entity);
    const roleId = role.roleId;
    const assignments = await readAssignments(page);
    if (
      assignments.items.some(
        (row) =>
          row.assignmentId &&
          row.principal.id === principal &&
          row.role.roleId === roleId,
      )
    )
      return;
    await post(
      page,
      '/api/access/assignments',
      {
        principalId: principal,
        roleId,
        collectionId: collection.collectionId,
      },
      201,
    );
  } catch (error) {
    const cleanup: Error[] = [];
    if (role?.created) {
      try {
        await deleteRole(page, role);
      } catch (cleanupError) {
        cleanup.push(cleanupError as Error);
      }
    }
    if (collection.created) {
      try {
        await deleteCollection(page, collection);
      } catch (cleanupError) {
        cleanup.push(cleanupError as Error);
      }
    }
    if (cleanup.length)
      throw new AggregateError(
        [error, ...cleanup],
        `The ${entity} read grant failed and its partial setup restore failed.`,
      );
    throw error;
  }
}

/**
 * Delete the assignment, the role, and the Walk Domain collection of one read grant. The
 * collection stays while another assignment still uses it.
 *
 * Each row is attempted even when another operation fails. An absent principal answers a
 * successful list read, while a failed list read rejects. Collected errors propagate.
 */
export async function revokeRead(
  page: Page,
  person: { name: string; signInId: string },
  entity: 'users' | 'devices',
): Promise<void> {
  const errors: Error[] = [];
  let principal: string | null = null;
  try {
    principal = (await findPrincipal(page, person.signInId))?.id ?? null;
  } catch (error) {
    errors.push(error as Error);
  }
  let role: RoleRow | undefined;
  try {
    role = (await readRoles(page)).items.find(
      (item) => item.name === roleName(entity),
    );
  } catch (error) {
    errors.push(error as Error);
  }
  if (role) {
    const currentRole = role;
    if (principal) {
      try {
        const assignments = await readAssignments(page);
        const assignment = assignments.items.find(
          (row) =>
            row.assignmentId &&
            row.principal.id === principal &&
            row.role.roleId === currentRole.roleId,
        );
        if (assignment?.assignmentId)
          await post(
            page,
            `/api/access/assignments/${encodeURIComponent(assignment.assignmentId)}/delete`,
            {},
          );
      } catch (error) {
        errors.push(error as Error);
      }
    }
    try {
      await deleteRole(page, role);
    } catch (error) {
      errors.push(error as Error);
    }
  }
  try {
    const remaining = await readAssignments(page);
    const collection = (await readCollections(page)).items.find(
      (item) => item.name === WALK_DOMAIN,
    );
    if (collection) {
      const inUse = remaining.items.some(
        (row) =>
          row.assignmentId &&
          row.collection?.collectionId === collection.collectionId,
      );
      if (!inUse) await deleteCollection(page, collection);
    }
  } catch (error) {
    errors.push(error as Error);
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `The ${entity} read grant restore failed.`,
    );
}

/** Run both reader restorations and propagate every collected failure. */
export async function revokeReads(
  page: Page,
  grants: readonly {
    person: { name: string; signInId: string };
    entity: 'users' | 'devices';
  }[],
): Promise<void> {
  const errors: Error[] = [];
  for (const grant of grants) {
    try {
      await revokeRead(page, grant.person, grant.entity);
    } catch (error) {
      errors.push(
        new Error(
          `The ${grant.person.name} read grant restore failed: ${
            (error as Error)?.message ?? String(error)
          }`,
        ),
      );
    }
  }
  if (errors.length)
    throw new AggregateError(errors, 'A read grant restore failed.');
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

/** Create an invitation with no permission and answer its link (S1 design 3.7). */
export async function createInvitation(
  page: Page,
  env: WalkEnvironment,
  person: { name: string; signInId: string },
): Promise<string> {
  await page
    .getByRole('link', { name: 'Platform invitations', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Platform invitations', level: 1 }),
  ).toBeVisible();
  await page.getByLabel('Recipient name').fill(person.name);
  await page.getByLabel('Sign-in ID').fill(person.signInId);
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
