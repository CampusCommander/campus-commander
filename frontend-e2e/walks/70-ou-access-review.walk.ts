/**
 * The S1-V2 access steps of the review walk: OA-01 to OA-05.
 *
 * Each step opens its own contexts and closes them in `finally`. Each step runs on a fresh
 * `api-e2e:client-review-ou-access` stack only, after the SA steps. Every expected count comes
 * from an application read of the same step, and every mock change goes through the guarded
 * helper of `lib/mock-directory.ts`. No step answers a route, and no step waits a fixed time.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './lib/walk-test';
import { environment } from './lib/env';
import { appGet, appPost, openByNavigation } from './lib/session';
import { prepareStep } from './lib/preconditions';
import { shot } from './lib/shots';
import { addFault, clearFaults, listFaults } from './lib/mock-control';
import {
  deleteOrgUnit,
  insertOrgUnit,
  renameOrgUnit,
} from './lib/mock-directory';
import {
  JONES_COLLECTION,
  NORTH_CLUSTER,
  READ_ROLE,
  STACK_MESSAGE,
  TECHNICIAN_COLLECTION,
  TECHNICIAN_NAME,
  TECHNICIAN_ROLE,
  signInAs,
} from './lib/review-person';
import { countDevices } from './lib/queries';
import { subtreePaths } from './lib/scope-subtree';
import { deselectAll, selectAll } from './lib/grid';
import { syncMark, waitForSync, type SyncMark } from './lib/sync';

/** The two units of the scenario that the steps read. */
const SMITH_PATH = '/Schools/Smith';
const JONES_PATH = '/Schools/Jones';
const RENAMED_SMITH_PATH = '/Schools/Smith Elementary';
/** The one sentence of the saved role note (approved state 10 text). */
const SESSION_SENTENCE =
  'Signed-in people keep their session. Their next request uses the new permissions.';
/** The text of a missing collection entry (access messages). */
const MISSING_TEXT = 'This OrgUnit no longer exists in Google';

interface RoleRow {
  roleId: string;
  name: string;
  builtin: 'platform-admin' | 'asset-super-admin' | null;
  permissionCount: number;
  assignmentCount: number;
  revision: number;
}

interface RoleDetail {
  roleId: string;
  name: string;
  builtin: string | null;
  revision: number;
  permissions: string[];
  coverage: string[];
}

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

interface AssignmentRow {
  assignmentId: string | null;
  principal: { id: string; displayName: string };
  role: { roleId: string; name: string; builtin: string | null };
  collection: { collectionId: string; name: string } | null;
  source: 'assignment' | 'platform-users';
}

interface Principal {
  id: string;
  displayName: string;
  enabled: boolean;
}

interface OrgUnitRow {
  orgUnitId: string;
  orgUnitPath: string;
  name: string;
  parentOrgUnitId: string | null;
}

interface OrgUnitsAnswer {
  hierarchy: { refreshedAt: string; failure: string | null };
  units: OrgUnitRow[];
}

interface CatalogPermission {
  action: string;
  label: string;
  includes: string[];
  wholeDomain: boolean;
}

const dialog = (page: Page) => page.getByRole('dialog');

/** Collapse the whitespace of one text, so a rendered line compares with its source. */
function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The read time of the tree head, in the browser time zone of the walk (walk config). */
function readLabel(iso: string): string {
  return `Read ${new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))}`;
}

/** The saved note line of one role (`savedNoteLine` in access messages). */
function savedNoteLine(name: string, count: number): string {
  if (count === 0) return `${name} saved · No access assignment uses it`;
  if (count === 1) return `${name} saved · 1 access assignment uses it`;
  return `${name} saved · ${count} access assignments use it`;
}

async function readRoles(page: Page): Promise<RoleRow[]> {
  const answer = await appGet(page, '/api/access/roles');
  expect(answer.status).toBe(200);
  return (answer.body as { items: RoleRow[] }).items;
}

async function readRole(page: Page, roleId: string): Promise<RoleDetail> {
  const answer = await appGet(
    page,
    `/api/access/roles/${encodeURIComponent(roleId)}`,
  );
  expect(answer.status).toBe(200);
  return answer.body as RoleDetail;
}

async function readCollections(page: Page): Promise<CollectionRow[]> {
  const answer = await appGet(page, '/api/access/collections');
  expect(answer.status).toBe(200);
  return (answer.body as { items: CollectionRow[] }).items;
}

async function readAssignments(page: Page): Promise<AssignmentRow[]> {
  const answer = await appGet(
    page,
    '/api/access/assignments?offset=0&limit=100',
  );
  expect(answer.status).toBe(200);
  return (answer.body as { items: AssignmentRow[] }).items;
}

async function readOrgUnits(page: Page): Promise<OrgUnitsAnswer> {
  const answer = await appGet(page, '/api/access/org-units');
  expect(answer.status).toBe(200);
  return answer.body as OrgUnitsAnswer;
}

async function readCatalog(page: Page): Promise<CatalogPermission[]> {
  const answer = await appGet(page, '/api/access/permissions');
  expect(answer.status).toBe(200);
  const body = answer.body as {
    areas: { permissions: CatalogPermission[] }[];
  };
  return body.areas.flatMap((area) => area.permissions);
}

/** Refresh the Google OrgUnits of the administrator and answer the new hierarchy. */
async function refreshHierarchy(
  page: Page,
): Promise<{ refreshedAt: string; failure: string | null }> {
  const answer = await appPost(page, '/api/access/org-units/refresh', {});
  expect(answer.status).toBe(200);
  const body = answer.body as {
    hierarchy: { refreshedAt: string; failure: string | null };
  };
  return body.hierarchy;
}

/** The administrator count of one subtree, from the units of the same step (`in`). */
async function subtreeCount(
  page: Page,
  units: readonly OrgUnitRow[],
  path: string,
): Promise<number> {
  const paths = subtreePaths(
    units.map((unit) => ({ path: unit.orgUnitPath })),
    path,
  );
  if (paths.length === 0)
    throw new Error(
      `${STACK_MESSAGE} The OrgUnit answer holds no unit under ${path}.`,
    );
  return countDevices(page, [
    { field: 'orgUnitPath', operator: 'in', values: paths },
  ]);
}

/** The status line of the Devices page, normalized. */
async function statusLine(page: Page): Promise<string> {
  const line = page.locator('.status p').filter({ hasText: 'matching device' });
  await expect(line).toHaveCount(1);
  return normalized(await line.innerText());
}

/** The count of one status line, or a failure when the line holds no count. */
function statusCount(text: string): number {
  const match = /^([\d,]+) matching devices? · [\d,]+ in your access$/.exec(
    text,
  );
  if (!match)
    throw new Error(`The status line reads "${text}" instead of a count.`);
  return Number(match[1].replace(/,/g, ''));
}

/** Run one restoration, and collect its failure instead of stopping the others. */
async function attempt(
  failures: unknown[],
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    failures.push(error);
  }
}

/**
 * True when a failed directory write left the resource in the mock.
 *
 * `mock-directory.ts` marks a write whose index flush failed, because the Google call
 * answered 2xx before the flush threw. The cleanup must still restore that resource.
 */
function writeLanded(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { written?: unknown }).written === true
  );
}

test('OA-01 seeded Roles, OrgUnit collections, and Access assignments', async ({
  page,
  context,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const roles = await readRoles(page);
  const collections = await readCollections(page);
  const assignments = await readAssignments(page);
  const catalog = await readCatalog(page);
  const technicianRole = roles.find((role) => role.name === TECHNICIAN_ROLE);
  if (!technicianRole)
    throw new Error(
      `${STACK_MESSAGE} The roles answer holds no ${TECHNICIAN_ROLE}.`,
    );
  const schemaManage = catalog.find(
    (permission) => permission.action === 'users:schema-manage',
  );
  expect(schemaManage?.wholeDomain).toBe(true);

  // The roles page of state 01: one row per role, with the counts of the same read.
  await openByNavigation(page, 'Roles');
  const roleTable = page.getByRole('table', { name: 'Roles', exact: true });
  await expect(roleTable.getByRole('row')).toHaveCount(roles.length + 1);
  for (const role of roles) {
    // A custom role's first cell holds its Open button, so the row carries the button name.
    const row = role.builtin
      ? roleTable.getByRole('row').filter({ hasText: role.name })
      : roleTable.getByRole('row').filter({
          has: page.getByRole('button', { name: `Open role ${role.name}` }),
        });
    await expect(row).toHaveCount(1);
    const cells = row.getByRole('cell');
    await expect(cells.nth(2)).toHaveText(
      role.builtin === 'platform-admin' ? 'All' : String(role.permissionCount),
    );
    await expect(cells.nth(3)).toHaveText(String(role.assignmentCount));
    if (role.builtin) await expect(row.getByRole('button')).toHaveCount(0);
    else
      await expect(
        row.getByRole('button', { name: `Open role ${role.name}` }),
      ).toHaveCount(1);
  }
  await expect(page.getByText('No custom roles yet')).toHaveCount(0);
  await shot(page, 'OA-01', 'roles');

  // The role editor of state 02: the hint of each included Read and the whole-domain row.
  await page
    .getByRole('button', { name: `Open role ${TECHNICIAN_ROLE}` })
    .click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByLabel('Role name')).toHaveValue(
    TECHNICIAN_ROLE,
  );
  for (const permission of catalog) {
    if (!permission.includes.includes('devices:read')) continue;
    const row = dialog(page)
      .locator('li.perm')
      .filter({ has: page.getByText(permission.label, { exact: true }) });
    await expect(row).toContainText('Includes Device Read');
  }
  const schemaRow = dialog(page)
    .locator('li.perm')
    .filter({ has: page.getByText(schemaManage!.label, { exact: true }) });
  await expect(schemaRow).toContainText('Applies to the whole domain');
  await shot(page, 'OA-01', 'role-editor', false);
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  const unchanged = (await readRoles(page)).find(
    (role) => role.roleId === technicianRole.roleId,
  );
  expect(unchanged?.revision).toBe(technicianRole.revision);

  // The collections page of state 03: one row per collection, with its paths and counts.
  await openByNavigation(page, 'OrgUnit collections');
  const collectionTable = page.getByRole('table', {
    name: 'OrgUnit collections',
    exact: true,
  });
  await expect(collectionTable.getByRole('row')).toHaveCount(
    collections.length + 1,
  );
  for (const collection of collections) {
    const row = collectionTable.getByRole('row').filter({
      has: page.getByRole('button', {
        name: `Open collection ${collection.name}`,
      }),
    });
    await expect(row).toHaveCount(1);
    const cells = row.getByRole('cell');
    await expect(cells.nth(1)).toHaveText(String(collection.entryCount));
    await expect(cells.nth(2)).toHaveText(collection.paths.join(', '));
    await expect(cells.nth(3)).toHaveText(String(collection.assignmentCount));
  }
  await shot(page, 'OA-01', 'collections');

  // The assignments page of state 05: one row per assignment, with role and collection.
  await openByNavigation(page, 'Access assignments');
  const assignmentTable = page.getByRole('table', {
    name: 'Access assignments',
    exact: true,
  });
  await expect(assignmentTable.getByRole('row')).toHaveCount(
    assignments.length + 1,
  );
  for (const assignment of assignments) {
    const row = assignmentTable
      .getByRole('row')
      .filter({
        has: page.getByRole('cell', {
          name: assignment.principal.displayName,
          exact: true,
        }),
      })
      .filter({ hasText: assignment.role.name });
    await expect(row).toHaveCount(1);
    const cells = row.getByRole('cell');
    await expect(cells.nth(1)).toHaveText(assignment.role.name);
    // The All assets cell carries the globe icon of the whole-domain row.
    if (assignment.collection)
      await expect(cells.nth(2)).toHaveText(assignment.collection.name);
    else await expect(cells.nth(2)).toContainText('All assets');
    if (assignment.role.builtin === 'platform-admin')
      await expect(row.getByRole('button')).toHaveCount(0);
    else
      await expect(
        row.getByRole('button', {
          name: `Remove access assignment of ${assignment.principal.displayName}`,
        }),
      ).toHaveCount(1);
  }
  await shot(page, 'OA-01', 'assignments');
});

test('OA-02 a collection entry whose OrgUnit Google removed', async ({
  page,
  context,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const collectionName = 'Walk Missing Unit';
  const annexPath = `${JONES_PATH}/Walk Annex`;
  let inserted = false;
  let removed = false;
  let restoreFailure: unknown = null;
  try {
    // Insert the empty unit, refresh the hierarchy, and name it in one collection.
    const insertedAnswer = await insertOrgUnit('Walk Annex', JONES_PATH).catch(
      (error) => {
        // A failed index flush still leaves the unit in the mock. Mark it owned, so the
        // cleanup deletes it (README rule 7).
        if (writeLanded(error)) inserted = true;
        throw error;
      },
    );
    inserted = insertedAnswer.status === 200;
    expect(insertedAnswer.status).toBe(200);
    const firstRefresh = await refreshHierarchy(page);
    expect(firstRefresh.failure).toBeNull();
    const units = await readOrgUnits(page);
    const annex = units.units.find((unit) => unit.orgUnitPath === annexPath);
    if (!annex)
      throw new Error(
        `${STACK_MESSAGE} The OrgUnit answer holds no ${annexPath}.`,
      );
    const created = await appPost(page, '/api/access/collections', {
      name: collectionName,
      entries: [{ orgUnitId: annex.orgUnitId, includeDescendants: false }],
    });
    expect(created.status).toBe(201);

    // Remove the unit in the mock and refresh again: the entry is now missing.
    const removedAnswer = await deleteOrgUnit(annexPath);
    expect(removedAnswer.status).toBe(204);
    removed = true;
    const secondRefresh = await refreshHierarchy(page);
    expect(secondRefresh.failure).toBeNull();

    await openByNavigation(page, 'OrgUnit collections');
    await page
      .getByRole('button', { name: `Open collection ${collectionName}` })
      .click();
    await expect(dialog(page)).toBeVisible();
    const row = dialog(page).getByRole('row').filter({ hasText: annexPath });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(MISSING_TEXT);
    await expect(row.getByRole('checkbox')).toBeDisabled();
    await expect(
      row.getByRole('button', { name: `Remove ${annexPath}` }),
    ).toBeEnabled();
    await shot(page, 'OA-02', 'missing', false);
  } finally {
    const failures: unknown[] = [];
    await attempt(failures, async () => {
      if (await dialog(page).count()) await page.keyboard.press('Escape');
    });
    await attempt(failures, async () => {
      const items = await readCollections(page);
      const row = items.find((item) => item.name === collectionName);
      if (!row) return;
      const answer = await appPost(
        page,
        `/api/access/collections/${encodeURIComponent(row.collectionId)}/delete`,
        { expectedRevision: row.revision },
      );
      expect(answer.status).toBe(200);
    });
    await attempt(failures, async () => {
      if (!inserted || removed) return;
      const answer = await deleteOrgUnit(annexPath);
      expect([204, 404]).toContain(answer.status);
    });
    await attempt(failures, async () => {
      const hierarchy = await refreshHierarchy(page);
      expect(hierarchy.failure).toBeNull();
    });
    restoreFailure = failures[0] ?? null;
  }
  if (restoreFailure) throw restoreFailure;
});

test('OA-03 a signed-in technician keeps the session after a role save', async ({
  page,
  context,
  browser,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const roles = await readRoles(page);
  const role = roles.find((item) => item.name === TECHNICIAN_ROLE);
  if (!role)
    throw new Error(
      `${STACK_MESSAGE} The roles answer holds no ${TECHNICIAN_ROLE}.`,
    );
  const before = await readRole(page, role.roleId);
  expect(before.permissions).toContain('devices:status');
  const person = await signInAs(browser, TECHNICIAN_NAME);
  let changed = false;
  let restoreFailure: unknown = null;
  try {
    const opened = await appGet(person.page, '/api/auth/session');
    expect(opened.status).toBe(200);
    const versionBefore = (
      opened.body as { identity: { permissionVersion: number } }
    ).identity.permissionVersion;

    // The administrator clears Device Status from the seeded role.
    await openByNavigation(page, 'Roles');
    await page
      .getByRole('button', { name: `Open role ${TECHNICIAN_ROLE}` })
      .click();
    await expect(dialog(page)).toBeVisible();
    const status = dialog(page).getByRole('checkbox', {
      name: 'Device Status',
    });
    await expect(status).toBeChecked();
    await status.click();
    await dialog(page).getByRole('button', { name: 'Save role' }).click();
    // The save may land even when the dialog-close assertion fails. Mark ownership at the
    // click, so the cleanup restores the seeded permission list.
    changed = true;
    await expect(dialog(page)).toHaveCount(0);

    // The saved note of state 10 reads the count of the roles answer.
    const savedRoles = await readRoles(page);
    const saved = savedRoles.find((item) => item.roleId === role.roleId);
    if (!saved) throw new Error('The roles answer lost the saved role.');
    const note = page.locator('.saved-note');
    await expect(note).toBeVisible();
    await expect(note).toContainText(
      savedNoteLine(TECHNICIAN_ROLE, saved.assignmentCount),
    );
    await expect(note).toContainText(SESSION_SENTENCE);
    await shot(page, 'OA-03', 'saved');

    // The open technician session continues on the new permissions (Q1, OU1).
    const continued = await appGet(person.page, '/api/auth/session');
    expect(continued.status).toBe(200);
    const identity = (
      continued.body as {
        identity: {
          permissionVersion: number;
          permissions: string[];
          assetCoverage: { action: string; coverage: string }[];
        };
      }
    ).identity;
    expect(identity.permissionVersion).toBeGreaterThan(versionBefore);
    expect(identity.permissions).not.toContain('devices:status');
    expect(
      identity.assetCoverage.some((e) => e.action === 'devices:status'),
    ).toBe(false);
    await openByNavigation(person.page, 'Users');
    await expect(
      person.page.getByRole('heading', {
        name: 'Users',
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
    await shot(person.page, 'OA-03', 'technician');
  } finally {
    const failures: unknown[] = [];
    await attempt(failures, async () => {
      if (!changed) return;
      // The accepted save can leave the editor open, so the restore uses the API alone.
      // It sends the complete opened list at the current revision and reads the list back.
      const current = await readRole(page, role.roleId);
      const answer = await appPost(
        page,
        `/api/access/roles/${encodeURIComponent(role.roleId)}`,
        {
          expectedRevision: current.revision,
          name: before.name,
          permissions: [...before.permissions],
        },
      );
      expect(answer.status).toBe(200);
      const restored = await readRole(page, role.roleId);
      expect([...restored.permissions].sort()).toEqual(
        [...before.permissions].sort(),
      );
    });
    await attempt(failures, () => person.context.close());
    restoreFailure = failures[0] ?? null;
  }
  if (restoreFailure) throw restoreFailure;
});

test('OA-04 a second assignment reloads the open page, then the export omitted line', async ({
  page,
  context,
  browser,
}) => {
  const env = environment();
  await prepareStep(page, context, env);
  const collections = await readCollections(page);
  const smith = collections.find((item) => item.name === TECHNICIAN_COLLECTION);
  const jones = collections.find((item) => item.name === JONES_COLLECTION);
  if (!smith || !jones)
    throw new Error(
      `${STACK_MESSAGE} The collections answer holds no ${TECHNICIAN_COLLECTION} or ${JONES_COLLECTION}.`,
    );
  const units = (await readOrgUnits(page)).units;
  const smithCount = await subtreeCount(page, units, SMITH_PATH);
  const jonesCount = await subtreeCount(page, units, JONES_PATH);
  const total = smithCount + jonesCount;
  const expectedLine = `${total.toLocaleString('en-US')} matching devices · ${total.toLocaleString('en-US')} in your access`;

  const person = await signInAs(browser, TECHNICIAN_NAME);
  let assignmentId: string | null = null;
  let createAttempted = false;
  let selected = false;
  let restoreFailure: unknown = null;
  try {
    await openByNavigation(person.page, 'Devices');
    expect(statusCount(await statusLine(person.page))).toBe(smithCount);

    // The admin adds the second assignment: Lee Tran, Tech Lead, Jones Middle.
    const peopleAnswer = await appGet(
      page,
      '/api/platform-users?offset=0&limit=100',
    );
    expect(peopleAnswer.status).toBe(200);
    const people = (peopleAnswer.body as { items: Principal[] }).items ?? [];
    const technician = people.find(
      (candidate) => candidate.displayName === TECHNICIAN_NAME,
    );
    if (!technician)
      throw new Error(
        `${STACK_MESSAGE} The platform users hold no ${TECHNICIAN_NAME}.`,
      );
    const role = (await readRoles(page)).find(
      (item) => item.name === READ_ROLE,
    );
    if (!role)
      throw new Error(`${STACK_MESSAGE} The roles hold no ${READ_ROLE}.`);

    await openByNavigation(page, 'Access assignments');
    await page.locator('#create-assignment-toolbar').click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
    await page.getByRole('option', { name: TECHNICIAN_NAME }).click();
    await dialog(page).getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: READ_ROLE }).click();
    const collectionSelect = dialog(page).getByRole('combobox', {
      name: 'OrgUnit collection',
    });
    await expect(collectionSelect).toBeVisible();
    await collectionSelect.click();
    await page.getByRole('option', { name: JONES_COLLECTION }).click();
    await expect(dialog(page)).toContainText(
      `${jones.paths.join(', ')} · ${jones.deviceCount} devices`,
    );
    await shot(page, 'OA-04', 'assignment-editor', false);
    await dialog(page)
      .getByRole('button', { name: 'Create access assignment' })
      .click();
    // The create may land before its dialog closes or its row is read. Mark ownership at the
    // click, so the cleanup resolves and deletes the assignment.
    createAttempted = true;
    await expect(dialog(page)).toHaveCount(0);
    const created = (await readAssignments(page)).find(
      (item) =>
        item.principal.displayName === TECHNICIAN_NAME &&
        item.role.name === READ_ROLE,
    );
    if (!created?.assignmentId)
      throw new Error('The assignments answer lost the created assignment.');
    assignmentId = created.assignmentId;

    // The open page reloads its rows after the access change, without a page reload.
    await expect
      .poll(() => statusLine(person.page), {
        timeout: 60_000,
        intervals: [1000, 2000, 3000],
      })
      .toBe(expectedLine);
    // No frame draws the two-name caption, so the step records its text and asserts nothing.
    const caption = await person.page
      .locator('header .scope-line')
      .innerText()
      .catch(() => '(no caption)');
    console.log(`OA-04 caption: ${normalized(caption)}`);
    await shot(person.page, 'OA-04', 'reloaded');

    // The export keeps only the export permission scope, so Jones rows are omitted.
    selected = true;
    const picked = await selectAll(person.page, total);
    expect(picked).toBe(total);
    await person.page.getByRole('button', { name: 'Bulk Actions' }).click();
    await person.page.getByRole('menuitem', { name: 'Export' }).click();
    const exportDialog = dialog(person.page);
    await expect(
      exportDialog.getByRole('heading', { name: 'Export devices' }),
    ).toBeVisible();
    const csv = exportDialog.getByRole('radio', { name: 'CSV file' });
    await exportDialog.getByText('CSV file', { exact: true }).click();
    await expect(csv).toBeChecked();
    await exportDialog
      .getByRole('button', {
        name: `Export ${total.toLocaleString('en-US')} devices`,
      })
      .click();
    const omitted = `${jonesCount.toLocaleString('en-US')} selected devices are outside your access and are left out of the export.`;
    await expect(exportDialog.getByText(omitted, { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await shot(person.page, 'OA-04', 'omitted', false);

    const subtitle = normalized(
      await exportDialog.locator('#export-dialog-sub').innerText(),
    );
    const displayId = /Job (EXP-\d+)/.exec(subtitle)?.[1];
    if (!displayId)
      throw new Error(`The export dialog names no job: ${subtitle}`);
    // The dialog carries an icon Close in its header and a text Close in its footer. The
    // header control exists in every state; its label tells it apart from the footer control.
    await exportDialog.getByLabel('Close').click();
    await expect(dialog(person.page)).toHaveCount(0);

    await expect
      .poll(
        async () => {
          const answer = await appGet(page, `/api/jobs/${displayId}`);
          if (answer.status !== 200) return `status ${answer.status}`;
          return (answer.body as { status?: string }).status ?? 'none';
        },
        { timeout: 300_000, intervals: [2000, 3000] },
      )
      .toBe('completed');
  } finally {
    const failures: unknown[] = [];
    await attempt(failures, async () => {
      const openDialog = dialog(person.page);
      if (await openDialog.count())
        await openDialog.getByLabel('Close').click();
    });
    await attempt(failures, async () => {
      if (selected) await deselectAll(person.page);
    });
    await attempt(failures, async () => {
      if (!createAttempted) return;
      let ownedId = assignmentId;
      if (!ownedId) {
        // The create can land before its row read. Resolve the assignment from the answer
        // in cleanup, so the ownership window closes even when the read or the dialog fails.
        const rows = await readAssignments(page);
        ownedId =
          rows.find(
            (item) =>
              item.principal.displayName === TECHNICIAN_NAME &&
              item.role.name === READ_ROLE &&
              item.collection?.name === JONES_COLLECTION,
          )?.assignmentId ?? null;
      }
      if (!ownedId) return;
      const answer = await appPost(
        page,
        `/api/access/assignments/${encodeURIComponent(ownedId)}/delete`,
        {},
      );
      expect(answer.status).toBe(200);
    });
    await attempt(failures, () => person.context.close());
    restoreFailure = failures[0] ?? null;
  }
  if (restoreFailure) throw restoreFailure;
});

test('OA-05 Google renames an OrgUnit', async ({ page, context, browser }) => {
  const env = environment();
  await prepareStep(page, context, env);
  const before = await readOrgUnits(page);
  const north = (await readCollections(page)).find(
    (item) => item.name === NORTH_CLUSTER,
  );
  if (!north)
    throw new Error(
      `${STACK_MESSAGE} The collections answer holds no ${NORTH_CLUSTER}.`,
    );
  expect(north.paths).toContain(SMITH_PATH);
  const firstCount = await subtreeCount(page, before.units, SMITH_PATH);
  let renamed = false;
  let faultAdded = false;
  let deviceMark: SyncMark | null = null;
  let userMark: SyncMark | null = null;
  let restoreFailure: unknown = null;
  try {
    // Rename the unit in the mock, and hold the next OrgUnit read for five seconds.
    const renamedAnswer = await renameOrgUnit(
      SMITH_PATH,
      'Smith Elementary',
    ).catch((error) => {
      // A failed index flush still leaves the rename in the mock. Mark it owned, so the
      // cleanup renames the unit back (README rule 7).
      if (writeLanded(error)) renamed = true;
      throw error;
    });
    renamed = renamedAnswer.status === 200;
    expect(renamedAnswer.status).toBe(200);
    await addFault(
      { port: env.controlPort },
      { kind: 'hang', method: 'directory.orgunits.list', ms: 5000, count: 1 },
    );
    faultAdded = true;
    deviceMark = await syncMark(page, 'devices');
    userMark = await syncMark(page, 'users');

    await openByNavigation(page, 'OrgUnit collections');
    await page
      .getByRole('button', { name: `Open collection ${NORTH_CLUSTER}` })
      .click();
    await expect(dialog(page)).toBeVisible();
    const tree = dialog(page).getByRole('tree', { name: 'Google OrgUnits' });
    await expect(tree).toBeVisible();
    await expect(dialog(page)).toContainText(
      readLabel(before.hierarchy.refreshedAt),
    );
    await dialog(page)
      .getByRole('button', { name: 'Refresh Google OrgUnits' })
      .click();

    // State 14: the button holds, the bar shows, the tree is busy, and the read time stays.
    await expect(
      dialog(page).getByRole('button', { name: 'Refresh Google OrgUnits' }),
    ).toBeDisabled();
    await expect(
      dialog(page).getByRole('progressbar', {
        name: 'Reading OrgUnits from Google',
      }),
    ).toBeVisible();
    await expect(tree).toHaveAttribute('aria-busy', 'true');
    await expect(dialog(page)).toContainText(
      readLabel(before.hierarchy.refreshedAt),
    );
    await shot(page, 'OA-05', 'refreshing', false);

    await expect
      .poll(
        async () => {
          const answer = await appGet(page, '/api/access/org-units');
          return (answer.body as { hierarchy: { refreshedAt: string } })
            .hierarchy.refreshedAt;
        },
        { timeout: 120_000 },
      )
      .not.toBe(before.hierarchy.refreshedAt);
    const refreshed = await readOrgUnits(page);
    expect(refreshed.hierarchy.failure).toBeNull();
    await expect(dialog(page).getByRole('progressbar')).toHaveCount(0);
    await expect(dialog(page)).toContainText(
      readLabel(refreshed.hierarchy.refreshedAt),
    );
    const renamedRow = dialog(page)
      .getByRole('row')
      .filter({ hasText: RENAMED_SMITH_PATH });
    await expect(renamedRow).toHaveCount(1);
    await expect(renamedRow).not.toContainText(MISSING_TEXT);
    await shot(page, 'OA-05', 'renamed', false);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);

    // The collections list reads the new path from a fresh page read.
    await openByNavigation(page, 'Devices');
    await openByNavigation(page, 'OrgUnit collections');
    const listRow = page
      .getByRole('table', { name: 'OrgUnit collections', exact: true })
      .getByRole('row')
      .filter({
        has: page.getByRole('button', {
          name: `Open collection ${TECHNICIAN_COLLECTION}`,
        }),
      });
    await expect(listRow).toContainText(RENAMED_SMITH_PATH);

    // The E9 follow-up syncs end, and the count of the renamed subtree is the first count.
    await waitForSync(page, 'devices', deviceMark!, 300_000);
    await waitForSync(page, 'users', userMark!, 300_000);
    const renamedUnits = (await readOrgUnits(page)).units;
    const renamedCount = await subtreeCount(
      page,
      renamedUnits,
      RENAMED_SMITH_PATH,
    );
    expect(renamedCount).toBe(firstCount);
    const person = await signInAs(browser, TECHNICIAN_NAME);
    try {
      await openByNavigation(person.page, 'Devices');
      await expect
        .poll(
          async () => {
            try {
              return statusCount(await statusLine(person.page));
            } catch {
              return -1;
            }
          },
          { timeout: 120_000 },
        )
        .toBe(renamedCount);
      await shot(person.page, 'OA-05', 'technician');
    } finally {
      await person.context.close();
    }
  } finally {
    const failures: unknown[] = [];
    await attempt(failures, async () => {
      if (!faultAdded) return;
      await clearFaults({ port: env.controlPort });
      expect(await listFaults({ port: env.controlPort })).toEqual([]);
    });
    // A sync mark observes the restoration, and its read can fail. Record the failure and
    // keep going: the rename-back must not depend on the observation (README rule 7).
    if (renamed) {
      try {
        deviceMark = await syncMark(page, 'devices');
        userMark = await syncMark(page, 'users');
      } catch (error) {
        failures.push(error);
      }
    }
    // A failed index flush throws after the rename reached the mock, so the rename-back
    // result alone decides the refresh. The refresh runs even when that flush failed.
    let renameBackLanded = false;
    await attempt(failures, async () => {
      if (!renamed) return;
      try {
        const answer = await renameOrgUnit(RENAMED_SMITH_PATH, 'Smith');
        expect(answer.status).toBe(200);
        renameBackLanded = true;
      } catch (error) {
        renameBackLanded = (error as { written?: unknown }).written === true;
        throw error;
      }
    });
    await attempt(failures, async () => {
      if (!renameBackLanded) return;
      await refreshHierarchy(page);
    });
    await attempt(failures, async () => {
      if (!renamed) return;
      if (deviceMark) await waitForSync(page, 'devices', deviceMark, 300_000);
      if (userMark) await waitForSync(page, 'users', userMark, 300_000);
      const restored = (await readCollections(page)).find(
        (item) => item.name === TECHNICIAN_COLLECTION,
      );
      expect(restored?.paths).toContain(SMITH_PATH);
    });
    restoreFailure = failures[0] ?? null;
  }
  if (restoreFailure) throw restoreFailure;
});
