/**
 * The access steps of the review walk: AC-01 to AC-03.
 *
 * Each step is one Playwright test whose title starts with its ID, so `--grep AC-02` runs one
 * step on a running stack. Every expected count comes from an application read of the same step.
 * No count of the walkthrough enters this file.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './lib/walk-test';
import { environment } from './lib/env';
import { appGet, appPost, openByNavigation } from './lib/session';
import { prepareStep } from './lib/preconditions';
import { shot } from './lib/shots';

/** The message of a stack that already holds a custom role. */
const RESTART =
  'Restart the stack with npm exec -- nx run api-e2e:client-review-mock, then run the walk again.';

interface RoleRow {
  roleId: string;
  name: string;
  builtin: 'platform-admin' | 'asset-super-admin' | null;
  permissionCount: number;
  assignmentCount: number;
  revision: number;
}

interface RoleList {
  items: RoleRow[];
}

interface Principal {
  id: string;
  displayName: string;
  enabled: boolean;
}

interface AssignmentRow {
  assignmentId: string | null;
  principal: { id: string; displayName: string };
  role: { roleId: string; name: string; builtin: string | null };
  collection: { collectionId: string; name: string } | null;
}

interface AssignmentPage {
  total: number;
  items: AssignmentRow[];
}

const dialog = (page: Page) => page.getByRole('dialog');

async function readRoles(page: Page): Promise<RoleList> {
  const answer = await appGet(page, '/api/access/roles');
  expect(answer.status).toBe(200);
  return answer.body as RoleList;
}

async function readAssignments(page: Page): Promise<AssignmentPage> {
  const answer = await appGet(
    page,
    '/api/access/assignments?offset=0&limit=100',
  );
  expect(answer.status).toBe(200);
  return answer.body as AssignmentPage;
}

async function signedInId(page: Page): Promise<string> {
  const answer = await appGet(page, '/api/auth/session');
  expect(answer.status).toBe(200);
  const body = answer.body as { identity?: { id?: string } };
  expect(body.identity?.id).toBeTruthy();
  return body.identity?.id ?? '';
}

/** Delete one role through the application route. */
async function removeRole(page: Page, name: string): Promise<void> {
  const roles = await readRoles(page);
  const role = roles.items.find((item) => item.name === name);
  if (!role) return;
  const answer = await appPost(
    page,
    `/api/access/roles/${encodeURIComponent(role.roleId)}/delete`,
    { expectedRevision: role.revision },
  );
  expect(answer.status).toBe(200);
}

/** Delete the assignment of one person and one role through the application route. */
async function removeAssignment(
  page: Page,
  principalId: string,
  roleId: string,
): Promise<void> {
  const assignments = await readAssignments(page);
  const row = assignments.items.find(
    (item) =>
      item.assignmentId &&
      item.principal.id === principalId &&
      item.role.roleId === roleId,
  );
  if (!row?.assignmentId) return;
  const answer = await appPost(
    page,
    `/api/access/assignments/${encodeURIComponent(row.assignmentId)}/delete`,
    {},
  );
  expect(answer.status).toBe(200);
}

test('AC-01 Roles on a fresh stack', async ({ page, context }) => {
  const env = environment();
  await prepareStep(page, context, env);
  const roles = await readRoles(page);
  if (roles.items.some((role) => role.builtin === null))
    throw new Error(`This stack already holds a custom role. ${RESTART}`);

  await openByNavigation(page, 'Roles');
  const table = page.getByRole('table', { name: 'Roles', exact: true });
  await expect(table.getByRole('row')).toHaveCount(roles.items.length + 1);
  for (const role of roles.items) {
    const row = table.getByRole('row').filter({ hasText: role.name });
    await expect(row).toContainText(
      role.builtin === 'platform-admin' ? 'All' : String(role.permissionCount),
    );
    await expect(row).toContainText(String(role.assignmentCount));
  }
  await expect(
    page.getByRole('heading', { name: 'No custom roles yet' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create role' })).toHaveCount(
    1,
  );
  await expect(page.locator('#create-role-toolbar')).toHaveCount(0);
  await shot(page, 'AC-01', 'roles-empty');
});

test('AC-02 create, edit, and delete a role', async ({ page, context }) => {
  const env = environment();
  await prepareStep(page, context, env);
  try {
    await openByNavigation(page, 'Roles');
    await page.locator('#create-role-empty').click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByLabel('Role name').fill('Walk Technician');
    await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
    await dialog(page).getByRole('checkbox', { name: 'User Read' }).click();
    const read = dialog(page).getByRole('checkbox', { name: 'Device Read' });
    await expect(read).toBeChecked();
    await expect(read).toBeDisabled();
    await expect(dialog(page)).toContainText('Included');
    await shot(page, 'AC-02', 'editor', false);

    await dialog(page).getByRole('button', { name: 'Save role' }).click();
    await expect(dialog(page)).toHaveCount(0);
    const created = (await readRoles(page)).items.find(
      (role) => role.name === 'Walk Technician',
    );
    expect(created).toBeTruthy();
    const countLine = (count: number) =>
      count === 0
        ? 'No access assignment uses it'
        : count === 1
          ? '1 access assignment uses it'
          : `${count} access assignments use it`;
    const note = page.locator('.saved-note');
    await expect(note).toContainText('Walk Technician saved');
    await expect(note).toContainText(countLine(created?.assignmentCount ?? -1));
    await expect(note).not.toContainText('session');
    await shot(page, 'AC-02', 'saved');

    await page
      .getByRole('button', { name: 'Open role Walk Technician' })
      .click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
    await dialog(page).getByRole('button', { name: 'Save role' }).click();
    await expect(dialog(page)).toHaveCount(0);
    const saved = (await readRoles(page)).items.find(
      (role) => role.name === 'Walk Technician',
    );
    expect(saved?.revision).toBe((created?.revision ?? 0) + 1);
    await expect(page.locator('.saved-note')).toContainText(
      `Walk Technician saved · ${countLine(saved?.assignmentCount ?? -1)}`,
    );

    await page
      .getByRole('button', { name: 'Open role Walk Technician' })
      .click();
    await dialog(page).getByRole('button', { name: 'Delete role' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'No custom roles yet' }),
    ).toBeVisible();
  } finally {
    await removeRole(page, 'Walk Technician');
  }
});

test('AC-03 assign Asset Super Admin and remove it', async ({
  page,
  context,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const peopleAnswer = await appGet(
    page,
    '/api/platform-users?offset=0&limit=100',
  );
  expect(peopleAnswer.status).toBe(200);
  const people = (peopleAnswer.body as { items?: Principal[] }).items ?? [];
  const me = await signedInId(page);
  const other = people.find((person) => person.enabled && person.id !== me);
  if (!other)
    throw new Error(
      'This stack holds no enabled person other than the administrator. Run FS-09 first.',
    );

  try {
    await openByNavigation(page, 'Access assignments');
    const table = page.getByRole('table', {
      name: 'Access assignments',
      exact: true,
    });
    await expect(table).toBeVisible();
    const platformRows = table
      .getByRole('row')
      .filter({ hasText: 'Platform Admin' });
    for (const row of await platformRows.all())
      await expect(row.getByRole('button')).toHaveCount(0);
    await shot(page, 'AC-03', 'assignments');

    await page.locator('#create-assignment-toolbar').click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
    await page.getByRole('option', { name: other.displayName }).click();
    await dialog(page).getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Asset Super Admin' }).click();
    await expect(
      dialog(page).getByRole('combobox', { name: 'OrgUnit collection' }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('option', { name: 'Asset Super Admin' }),
    ).toHaveCount(0);
    await shot(page, 'AC-03', 'editor', false);

    await dialog(page)
      .getByRole('button', { name: 'Create access assignment' })
      .click();
    await expect(dialog(page)).toHaveCount(0);
    const row = table
      .getByRole('row')
      .filter({ hasText: other.displayName })
      .filter({ hasText: 'Asset Super Admin' });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('All assets');

    await row
      .getByRole('button', {
        name: `Remove access assignment of ${other.displayName}`,
      })
      .click();
    await expect(row).toHaveCount(0);
  } finally {
    const roles = await readRoles(page);
    const role = roles.items.find(
      (item) => item.builtin === 'asset-super-admin',
    );
    if (role) await removeAssignment(page, other.id, role.roleId);
  }
});
