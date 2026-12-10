/**
 * The access steps of the review walk: AC-01 to AC-05.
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
import { addFault, clearFaults, listFaults } from './lib/mock-control';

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

/** One row of `GET /api/access/collections`. */
interface CollectionRow {
  collectionId: string;
  name: string;
  entryCount: number;
  missingCount: number;
  paths: string[];
  deviceCount: number;
  assignmentCount: number;
  revision: number;
}

/** One unit of `GET /api/access/org-units`. */
interface OrgUnitRow {
  orgUnitId: string;
  orgUnitPath: string;
  name: string;
  parentOrgUnitId: string | null;
}

/** The read time of the tree head, in the browser time zone of the walk. */
function readLabel(iso: string): string {
  return `Read ${new Intl.DateTimeFormat('en-US', {
    // The walk browser runs America/New_York (playwright.walk.config.mts). Pin the same
    // zone here, so a UTC host formats the same text as the browser (R7).
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))}`;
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

/** Delete one collection through the application route. */
async function removeCollection(page: Page, name: string): Promise<void> {
  const answer = await appGet(page, '/api/access/collections');
  expect(answer.status).toBe(200);
  const items = (answer.body as { items?: CollectionRow[] }).items ?? [];
  const row = items.find((item) => item.name === name);
  if (!row) return;
  const deleted = await appPost(
    page,
    `/api/access/collections/${encodeURIComponent(row.collectionId)}/delete`,
    { expectedRevision: row.revision },
  );
  expect(deleted.status).toBe(200);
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
    await expect(note).toContainText(
      'Signed-in people keep their session. Their next request uses the new permissions.',
    );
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

test('AC-04 refresh Google OrgUnits', async ({ page, context }) => {
  const env = environment();
  await prepareStep(page, context, env);
  const list = await appGet(page, '/api/access/collections');
  expect(list.status).toBe(200);
  const items = (list.body as { items?: CollectionRow[] }).items ?? [];
  if (items.some((item) => item.name === 'Walk Collection'))
    throw new Error(`This stack already holds Walk Collection. ${RESTART}`);
  const stored = await appGet(page, '/api/access/org-units');
  expect(stored.status).toBe(200);
  const before = stored.body as {
    hierarchy: { refreshedAt: string; failure: string | null };
    units: OrgUnitRow[];
  };
  const root = before.units.find((unit) => unit.parentOrgUnitId === null);
  if (!root)
    throw new Error('The OrgUnit answer of this stack holds no root unit.');
  // The tree shows the frame's root label, not the domain name of the answer.
  const rootLabel = 'All organization units';

  try {
    await openByNavigation(page, 'OrgUnit collections');
    await page.locator('#create-collection-toolbar').click();
    await expect(dialog(page)).toBeVisible();
    const refresh = dialog(page).getByRole('button', {
      name: 'Refresh Google OrgUnits',
    });

    // One granted read: the read time takes the stored value of the next answer.
    await refresh.click();
    await expect
      .poll(async () => {
        const answer = await appGet(page, '/api/access/org-units');
        return (answer.body as { hierarchy: { refreshedAt: string } }).hierarchy
          .refreshedAt;
      })
      .not.toBe(before.hierarchy.refreshedAt);
    const granted = await appGet(page, '/api/access/org-units');
    const after = granted.body as typeof before;
    expect(after.hierarchy.failure).toBeNull();
    await expect(dialog(page)).toContainText(
      readLabel(after.hierarchy.refreshedAt),
    );
    await expect(
      dialog(page).getByRole('treeitem', { name: rootLabel, exact: true }),
    ).toHaveCount(1);

    // A status fault on the read that the reader does not retry shows the band.
    await addFault(
      { port: env.controlPort },
      {
        kind: 'status',
        method: 'directory.orgunits.list',
        status: 403,
        reason: 'forbidden',
        count: 5,
      },
    );
    await refresh.click();
    await expect(dialog(page).getByRole('alert')).toContainText(
      'Reading the OrgUnits from Google failed. The last read stays in use.',
    );
    await expect(dialog(page)).toContainText(
      readLabel(after.hierarchy.refreshedAt),
    );
    await expect(
      dialog(page).getByRole('button', { name: 'Refresh Google OrgUnits' }),
    ).toBeEnabled();
    await shot(page, 'AC-04', 'refresh-failed', false);
  } finally {
    await clearFaults({ port: env.controlPort });
    expect(await listFaults({ port: env.controlPort })).toEqual([]);
    const answer = await appPost(page, '/api/access/org-units/refresh', {});
    expect(answer.status).toBe(200);
    expect(
      (answer.body as { hierarchy: { failure: string | null } }).hierarchy
        .failure,
    ).toBeNull();
  }
});

test('AC-05 create, edit, and delete an OrgUnit collection', async ({
  page,
  context,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const unitsAnswer = await appGet(page, '/api/access/org-units');
  expect(unitsAnswer.status).toBe(200);
  const units = (unitsAnswer.body as { units?: OrgUnitRow[] }).units ?? [];
  const parents = new Set(
    units.map((unit) => unit.parentOrgUnitId).filter(Boolean),
  );
  // A unit with a child, so Include descendants covers a row the step can see.
  const parent = units.find(
    (unit) =>
      unit.parentOrgUnitId !== null &&
      unit.orgUnitPath !== '/' &&
      parents.has(unit.orgUnitId),
  );
  const child = units.find(
    (unit) => unit.parentOrgUnitId === parent?.orgUnitId,
  );
  if (!parent || !child)
    throw new Error(
      'The OrgUnit hierarchy of this stack holds no parent unit.',
    );

  try {
    await openByNavigation(page, 'OrgUnit collections');
    const table = page.getByRole('table', {
      name: 'OrgUnit collections',
      exact: true,
    });
    await expect(table).toBeVisible();

    await page.locator('#create-collection-toolbar').click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByLabel('Collection name').fill('Walk Collection');
    await dialog(page)
      .getByRole('checkbox', { name: parent.orgUnitPath, exact: true })
      .click();
    await dialog(page).getByRole('button', { name: 'Save collection' }).click();
    await expect(dialog(page)).toHaveCount(0);
    const created = (await appGet(page, '/api/access/collections')).body as {
      items: CollectionRow[];
    };
    const row = created.items.find((item) => item.name === 'Walk Collection');
    expect(row?.entryCount).toBe(1);
    expect(row?.paths).toEqual([parent.orgUnitPath]);
    const listRow = table
      .getByRole('row')
      .filter({ hasText: 'Walk Collection' });
    await expect(listRow).toContainText('1');
    await expect(listRow).toContainText(parent.orgUnitPath);
    await shot(page, 'AC-05', 'list');

    await page
      .getByRole('button', { name: 'Open collection Walk Collection' })
      .click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page)
      .getByRole('checkbox', {
        name: `Include descendants of ${parent.orgUnitPath}`,
        exact: true,
      })
      .click();
    // The child of the entry shows Included and a disabled box.
    const childRow = dialog(page)
      .getByRole('treeitem', { name: child.name, exact: true })
      .filter({ hasText: 'Included' });
    await expect(childRow).toHaveCount(1);
    await expect(
      dialog(page).getByRole('checkbox', {
        name: child.orgUnitPath,
        exact: true,
      }),
    ).toBeDisabled();
    await shot(page, 'AC-05', 'editor', false);
    await dialog(page).getByRole('button', { name: 'Save collection' }).click();
    await expect(dialog(page)).toHaveCount(0);
    const saved = (await appGet(page, '/api/access/collections')).body as {
      items: CollectionRow[];
    };
    const savedRow = saved.items.find(
      (item) => item.name === 'Walk Collection',
    );
    expect(savedRow?.revision).toBe((row?.revision ?? 0) + 1);

    await page
      .getByRole('button', { name: 'Open collection Walk Collection' })
      .click();
    await expect(dialog(page)).toBeVisible();
    await expect(
      dialog(page).getByRole('button', { name: 'Delete collection' }),
    ).toBeEnabled();
    await dialog(page)
      .getByRole('button', { name: 'Delete collection' })
      .click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(
      table.getByRole('row').filter({ hasText: 'Walk Collection' }),
    ).toHaveCount(0);
  } finally {
    await removeCollection(page, 'Walk Collection');
  }
});
