import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { installLiveStreams } from './live-streams';

/**
 * S2-F2: the user write controls and value review of a scoped person. The person holds coverage
 * of User Write and User Bulk Actions with no grant. The preview count holds one user outside
 * the read access, and the mock never returns that user in a row or an answer.
 */

const customerId = 'C0123456';
const observedAt = '2026-11-24T12:00:00.000Z';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const previewId = '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910';
const secondPreviewId = '7c9e1a3b-5d2f-4e8a-9b1c-6d3e5f7a8b9c';
const manifestDigest = 'a'.repeat(64);
const shotsDir =
  process.env['SCOPED_USER_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'scoped-user-shots');

const SCOPE_CHANGED_TEXT =
  'Your access changed after this preview was prepared. Prepare a new preview.';
const KEPT_TEXT = 'Your access changed. Your changes are still here.';
const EXCLUDED_LINE = 'Excluded · Outside your access';
const NOT_UPDATED = 'Not updated';
const hiddenId = '11000000000000000099';

const scopedCoverage = [
  { action: 'users:read', coverage: 'scoped' as const },
  { action: 'users:write', coverage: 'scoped' as const },
  { action: 'users:bulk-actions', coverage: 'scoped' as const },
];
const readBulkCoverage = [
  { action: 'users:read', coverage: 'scoped' as const },
  { action: 'users:bulk-actions', coverage: 'scoped' as const },
];

function userIdOf(index: number): string {
  return `1100000000000000${String(index + 1).padStart(4, '0')}`;
}

const people = [
  {
    name: 'Amara Okafor',
    orgUnitPath: '/Students/High School',
    grade: 10,
    homeroom: '214',
  },
  {
    name: 'Aaron Whitfield',
    orgUnitPath: '/Students/High School',
    grade: 11,
    homeroom: '118',
  },
];

function rowOf(index: number) {
  const person = people[index]!;
  return {
    userId: userIdOf(index),
    primaryEmail: `${person.name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    orgUnitPath: person.orgUnitPath,
    givenName: person.name.split(' ')[0],
    familyName: person.name.split(' ').slice(1).join(' '),
    fullName: person.name,
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: observedAt,
    creationTime: '2020-08-01T12:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {
      Student: {
        grade_level: person.grade,
        homeroom: person.homeroom,
        programs: [{ value: 'Band' }],
      },
    },
    lastEntitySync: observedAt,
    stale: false,
    recordVersion: 1,
  };
}

const categories = {
  categories: [
    {
      schemaId: 'schema-student',
      schemaName: 'Student',
      displayName: 'Student information',
      etag: '"student-etag"',
      fields: [
        {
          fieldId: 'Student.grade_level',
          fieldName: 'grade_level',
          displayName: 'Grade level',
          fieldType: 'INT64',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: { minValue: 0, maxValue: 13 },
          holders: 2,
        },
        {
          fieldId: 'Student.homeroom',
          fieldName: 'homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 2,
        },
        {
          fieldId: 'Student.programs',
          fieldName: 'programs',
          displayName: 'Programs',
          fieldType: 'STRING',
          multiValued: true,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 2,
        },
      ],
      holders: 2,
      readAt: observedAt,
    },
  ],
  limits: {
    categories: 2,
    categoryLimit: 100,
    attributes: 4,
    attributeLimit: 100,
  },
  observedAt,
};

const sync = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 2,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

type PreviewKind =
  | 'selection-excluded'
  | 'selection-mixed'
  | 'grid-mixed'
  | 'grid-mixed-count-only'
  | 'details-eligible'
  | 'details-excluded'
  | 'details-count-only';

type ConfirmKind = 'scope-changed' | 'lost-then-scope-changed' | 'ok';

interface Scenario {
  coverage: 'scoped' | 'read-bulk';
  previewKind: PreviewKind;
  targetsMode: 'ok' | 'scope-changed';
  confirmKind: ConfirmKind;
  selectionCount: number;
  theme: 'light' | 'dark';
  previewPosts: number;
  confirmCalls: number;
  confirmPaths: string[];
  targetsCalls: number;
  lastEdits: { userId: string; attribute: string; baselineValue?: unknown }[];
  lastPreview: unknown;
}

interface Options {
  coverage?: 'scoped' | 'read-bulk';
  previewKind?: PreviewKind;
  targetsMode?: 'ok' | 'scope-changed';
  confirmKind?: ConfirmKind;
  selectionCount?: number;
  theme?: 'light' | 'dark';
}

function previewFor(kind: PreviewKind, id: string) {
  const base = {
    previewId: id,
    oldestObservedAt: observedAt,
    stale: false,
    preparedAt: observedAt,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    manifestDigest,
  };
  if (kind === 'selection-excluded' || kind === 'selection-mixed')
    return {
      ...base,
      source: 'selection' as const,
      changes: [
        {
          schemaName: 'Student',
          fieldName: 'programs',
          mode: 'add' as const,
          values: ['ESL'],
        },
      ],
      attributeChanges: kind === 'selection-mixed' ? 1 : 0,
      selected: 2,
      eligible: kind === 'selection-mixed' ? 1 : 0,
      unchanged: 0,
      conflicts: 0,
      excluded: kind === 'selection-mixed' ? 1 : 2,
    };
  if (kind === 'grid-mixed' || kind === 'grid-mixed-count-only')
    return {
      ...base,
      source: 'edit-list' as const,
      changes: null,
      attributeChanges: 1,
      selected: 2,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 1,
    };
  if (kind === 'details-eligible')
    return {
      ...base,
      source: 'edit-list' as const,
      changes: null,
      attributeChanges: 1,
      selected: 1,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 0,
    };
  return {
    ...base,
    source: 'edit-list' as const,
    changes: null,
    attributeChanges: 0,
    selected: 1,
    eligible: 0,
    unchanged: 0,
    conflicts: 0,
    excluded: 1,
  };
}

function targetsFor(kind: PreviewKind, disposition: string | null) {
  const target = (
    index: number,
    attribute: string,
    currentValue: unknown,
    newValue: unknown,
    rowDisposition: 'eligible' | 'excluded',
  ) => ({
    userId: userIdOf(index),
    userName: people[index]!.name,
    primaryEmail: `${people[index]!.name.toLowerCase().replaceAll(' ', '.')}@example.org`,
    attribute,
    currentValue,
    newValue,
    disposition: rowDisposition,
    observedAt,
  });
  let rows: ReturnType<typeof target>[] = [];
  if (kind === 'selection-excluded') {
    rows = [
      target(1, 'attr:Student.programs', ['Band'], ['Band', 'ESL'], 'excluded'),
    ];
  } else if (kind === 'selection-mixed') {
    rows = [
      target(0, 'attr:Student.programs', ['Band'], ['Band', 'ESL'], 'eligible'),
      target(1, 'attr:Student.programs', ['Band'], ['Band', 'ESL'], 'excluded'),
    ];
  } else if (kind === 'grid-mixed') {
    rows = [
      target(0, 'attr:Student.grade_level', 10, [12], 'eligible'),
      target(1, 'attr:Student.grade_level', 11, [10], 'excluded'),
    ];
  } else if (kind === 'grid-mixed-count-only') {
    // The excluded count is above the rows: Aaron has no target row (rule M2).
    rows = [target(0, 'attr:Student.grade_level', 10, [12], 'eligible')];
  } else if (kind === 'details-eligible') {
    rows = [target(0, 'attr:Student.grade_level', 10, [11], 'eligible')];
  } else if (kind === 'details-excluded') {
    rows = [target(1, 'attr:Student.grade_level', 11, [12], 'excluded')];
  }
  return {
    targets: disposition
      ? rows.filter((row) => row.disposition === disposition)
      : rows,
    nextCursor: null,
  };
}

async function world(page: Page, options: Options = {}): Promise<Scenario> {
  const scenario: Scenario = {
    coverage: options.coverage ?? 'scoped',
    previewKind: options.previewKind ?? 'details-eligible',
    targetsMode: options.targetsMode ?? 'ok',
    confirmKind: options.confirmKind ?? 'scope-changed',
    selectionCount: options.selectionCount ?? 0,
    theme: options.theme ?? 'light',
    previewPosts: 0,
    confirmCalls: 0,
    confirmPaths: [],
    targetsCalls: 0,
    lastEdits: [],
    lastPreview: null,
  };
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    if (routePath === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (routePath === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: principal,
            displayName: 'Scoped reviewer',
            permissionVersion: 1,
            permissions: [],
            grants: [],
            assetCoverage:
              scenario.coverage === 'scoped'
                ? scopedCoverage
                : readBulkCoverage,
            preferences: {
              theme: scenario.theme,
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (routePath === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (routePath === '/api/access/me')
      return route.fulfill({
        json: {
          assetCoverage:
            scenario.coverage === 'scoped' ? scopedCoverage : readBulkCoverage,
          scopeRevision: 1,
          assignments: [],
        },
      });
    if (routePath === '/api/users/sync')
      return route.fulfill({ json: { sync } });
    if (routePath === '/api/users/attribute-categories')
      return route.fulfill({ json: categories });
    if (routePath === '/api/users/org-units')
      return route.fulfill({
        json: {
          orgUnits: [{ path: '/Students/High School', users: 2 }],
        },
      });
    if (routePath === '/api/users/query')
      return route.fulfill({
        json: {
          page: {
            rows: people.map((_, index) => rowOf(index)),
            matching: people.length,
            total: people.length,
            observedAt,
            refreshJobId: null,
          },
        },
      });
    if (routePath === '/api/users/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (routePath === '/api/users/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            added: 0,
            excluded: 0,
            selectedCount: scenario.selectionCount,
            expiredAt: null,
          },
        },
      });
    if (routePath === '/api/users/selection/resolve')
      return route.fulfill({ json: { selected: {} } });
    if (routePath === '/api/users/selection/ops')
      return route.fulfill({ json: { selection: null } });
    if (/^\/api\/users\/[^/]+\/account-actions$/.test(routePath))
      return route.fulfill({ json: { actions: [] } });
    if (
      routePath === '/api/users/attribute-previews' &&
      request.method() === 'POST'
    ) {
      scenario.previewPosts += 1;
      const body = request.postDataJSON() as {
        edits?: Scenario['lastEdits'];
        changes?: unknown[];
      };
      if (Array.isArray(body.edits)) scenario.lastEdits = body.edits;
      const id = scenario.previewPosts === 1 ? previewId : secondPreviewId;
      const preview = previewFor(scenario.previewKind, id);
      scenario.lastPreview = preview;
      return route.fulfill({ status: 201, json: preview });
    }
    if (/^\/api\/users\/attribute-previews\/[^/]+\/targets$/.test(routePath)) {
      scenario.targetsCalls += 1;
      if (scenario.targetsMode === 'scope-changed')
        return route.fulfill({
          status: 409,
          json: { reason: 'scope-changed' },
        });
      const disposition = url.searchParams.get('disposition');
      return route.fulfill({
        json: targetsFor(scenario.previewKind, disposition),
      });
    }
    if (/^\/api\/users\/attribute-previews\/[^/]+\/confirm$/.test(routePath)) {
      scenario.confirmCalls += 1;
      scenario.confirmPaths.push(routePath);
      if (scenario.confirmKind === 'lost-then-scope-changed') {
        if (scenario.confirmCalls === 1) return route.abort('failed');
        return route.fulfill({
          status: 409,
          json: { reason: 'scope-changed' },
        });
      }
      if (scenario.confirmKind === 'scope-changed')
        return route.fulfill({
          status: 409,
          json: { reason: 'scope-changed' },
        });
      return route.fulfill({
        status: 201,
        json: {
          jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
          displayId: 'UAT-021',
          status: 'accepted',
          userCount: 1,
          changeCount: 1,
        },
      });
    }
    const single = /^\/api\/users\/([^/]+)$/.exec(routePath);
    if (single) {
      const userId = decodeURIComponent(single[1]!);
      const index = people.findIndex((_, at) => userIdOf(at) === userId);
      if (index === -1)
        return route.fulfill({
          status: 404,
          json: { reason: 'user-not-found' },
        });
      return route.fulfill({
        json: { user: { ...rowOf(index), removedAt: null } },
      });
    }
    if (routePath === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (routePath === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (routePath === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (routePath === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    return route.fulfill({ status: 404, json: {} });
  });
  return scenario;
}

async function openUsers(page: Page, scenario: Scenario): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/users');
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => scenario.previewPosts, { timeout: 5000 })
    .toBeGreaterThanOrEqual(0);
  await page.evaluate(() => document.fonts.ready);
}

async function showAttributes(page: Page): Promise<void> {
  const columns = page.getByRole('tab', { name: 'Columns', exact: true });
  await columns.click();
  const panel = page.locator('.lgr-columns-tool-panel');
  await expect(panel).toBeVisible();
  const grade = panel.getByRole('checkbox', { name: 'Show Grade level' });
  await expect(grade).toBeVisible({ timeout: 15_000 });
  await grade.check();
  await panel.getByRole('checkbox', { name: 'Show Homeroom' }).check();
  await columns.click();
  await expect(panel).toBeHidden();
  await expect(
    cell(page, 'Amara Okafor', 'attr:Student.grade_level'),
  ).toBeVisible();
}

function cell(page: Page, name: string, colId: string): Locator {
  return page
    .locator('.ag-row', {
      has: page.getByRole('gridcell', { name, exact: true }),
    })
    .locator(`.ag-cell[col-id="${colId}"]`);
}

async function editText(
  page: Page,
  name: string,
  colId: string,
  value: string,
): Promise<void> {
  const target = cell(page, name, colId);
  await target.dblclick();
  const input = target.locator('input');
  await expect(input).toBeVisible();
  await input.fill(value);
  await input.press('Enter');
  await expect(target.locator('input')).toHaveCount(0);
}

async function pickPrograms(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('combobox', { name: 'Attribute' }).click();
  await page.getByRole('option', { name: 'Programs', exact: true }).click();
  await expect(page.getByRole('listbox')).toBeHidden();
  const input = dialog.getByRole('textbox', { name: 'Add a Programs value' });
  await input.fill('ESL');
  await input.press('Enter');
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, name), fullPage: false });
}

async function axe(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  expect(result.violations).toEqual([]);
}

/**
 * The clipped, zero-width, or overflowing cells of the report table in a dialog. At 320 px
 * a stacked row must keep every text node visible inside its row (S2-F2 review fix).
 */
async function narrowTableProblems(root: Locator): Promise<string[]> {
  return root.evaluate((dialog) => {
    const problems: string[] = [];
    for (const wrap of dialog.querySelectorAll<HTMLElement>(
      '.report-table-wrap',
    )) {
      if (wrap.scrollWidth > wrap.clientWidth + 1)
        problems.push(
          `table scrolls sideways: ${wrap.scrollWidth} > ${wrap.clientWidth}`,
        );
    }
    for (const row of dialog.querySelectorAll<HTMLElement>(
      '.report-table tbody tr:not(.message-row)',
    )) {
      const rowRect = row.getBoundingClientRect();
      if (rowRect.width < 1 || rowRect.height < 1) continue;
      let previousBottom = -Infinity;
      for (const td of [...row.querySelectorAll<HTMLElement>('td')]) {
        const cellRect = td.getBoundingClientRect();
        if (cellRect.width < 1 || cellRect.height < 1)
          problems.push(`zero-width cell: ${td.textContent?.trim()}`);
        if (cellRect.top < previousBottom - 1)
          problems.push(`cells overlap: ${td.textContent?.trim()}`);
        previousBottom = Math.max(previousBottom, cellRect.bottom);
        if (
          cellRect.right > rowRect.right + 1 ||
          cellRect.left < rowRect.left - 1
        )
          problems.push(`cell outside row: ${td.textContent?.trim()}`);
        for (const node of [
          ...td.querySelectorAll<HTMLElement>(
            '.user-cell, .nw, .cut, .row-excluded, .row-attribute, .not-updated, .new-value, .current-value, .outcome-reason, .status-chip',
          ),
        ]) {
          const text = (node.textContent ?? '').trim();
          if (!text) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width < 1 || rect.height < 1) {
            problems.push(`clipped: ${text}`);
            continue;
          }
          const style = getComputedStyle(node);
          if (
            (style.overflow !== 'visible' || style.overflowX !== 'visible') &&
            (node.scrollWidth > node.clientWidth + 1 ||
              node.scrollHeight > node.clientHeight + 1)
          )
            problems.push(`clipped: ${text}`);
          if (
            rect.top < cellRect.top - 1 ||
            rect.bottom > cellRect.bottom + 1 ||
            rect.left < cellRect.left - 1 ||
            rect.right > cellRect.right + 1
          )
            problems.push(`outside its cell: ${text}`);
          if (rect.right > rowRect.right + 1 || rect.left < rowRect.left - 1)
            problems.push(`outside row: ${text}`);
          if (rect.height > 4 * parseFloat(style.lineHeight || '18') + 8)
            problems.push(
              `wrapped too tall (${Math.round(rect.height)}px): ${text}`,
            );
        }
      }
      if (previousBottom > rowRect.bottom + 1)
        problems.push('row clips its cells');
    }
    return problems;
  });
}

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'America/New_York',
});

test('a selection with one excluded row and one count-only user shows no hidden identity (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'selection-excluded',
    selectionCount: 2,
  });
  await openUsers(page, scenario);
  await expect(
    page.getByRole('button', { name: 'Show All Selected (2)' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Bulk Actions' }).click();
  await page.getByRole('menuitem', { name: 'Set attributes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Set attributes' }),
  ).toBeVisible();
  await pickPrograms(page, dialog);
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  const equation = dialog.locator('.count-equation');
  await expect(equation).toContainText('Excluded');
  await expect(equation).toContainText('2');
  const excludedTab = dialog.getByRole('tab', { name: /^Excluded/ });
  await expect(excludedTab).toBeVisible();
  await excludedTab.click();
  await expect(dialog.locator('tbody tr')).toHaveCount(1);
  await expect(dialog.locator('tbody tr')).toContainText('Aaron Whitfield');
  await expect(dialog.locator('tbody tr')).toContainText(EXCLUDED_LINE);
  await expect(dialog.locator('tbody tr')).toContainText(NOT_UPDATED);
  await expect(dialog).toContainText('2 excluded');
  await expect(dialog).not.toContainText('Hidden User');
  await expect(dialog).not.toContainText(hiddenId);
  await expect(dialog).not.toContainText('hidden.user@example.org');
  const confirm = dialog.getByRole('button', { name: /^Set attributes on/ });
  await expect(confirm).toBeDisabled();
  await shot(page, 'review-excluded-light-1440.png');
  await axe(page);
});

test('Set attributes from a selection returns to Setup with text 2 at a first confirm scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'selection-mixed',
    selectionCount: 2,
    confirmKind: 'scope-changed',
  });
  await openUsers(page, scenario);
  await page.getByRole('button', { name: 'Bulk Actions' }).click();
  await page.getByRole('menuitem', { name: 'Set attributes' }).click();
  const dialog = page.getByRole('dialog');
  await pickPrograms(page, dialog);
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect(
    dialog.getByRole('heading', { name: 'Set attributes' }),
  ).toBeVisible();
  await expect(dialog).toContainText(SCOPE_CHANGED_TEXT);
  await expect(dialog).toContainText('ESL');
  await expect(dialog).not.toContainText(KEPT_TEXT);
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(1);
  expect(scenario.confirmPaths).toEqual([
    `/api/users/attribute-previews/${previewId}/confirm`,
  ]);
});

test('Set attributes from a selection returns to Setup with text 2 when a stored read answers scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'selection-mixed',
    selectionCount: 2,
    targetsMode: 'scope-changed',
  });
  await openUsers(page, scenario);
  await page.getByRole('button', { name: 'Bulk Actions' }).click();
  await page.getByRole('menuitem', { name: 'Set attributes' }).click();
  const dialog = page.getByRole('dialog');
  await pickPrograms(page, dialog);
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(
    dialog.getByRole('heading', { name: 'Set attributes' }),
  ).toBeVisible();
  await expect(dialog).toContainText(SCOPE_CHANGED_TEXT);
  await expect(dialog).toContainText('ESL');
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(0);
  expect(scenario.targetsCalls).toBeGreaterThanOrEqual(1);
});

test('Set attributes from a selection keeps the record and shows the kept text when a replay answers scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'selection-mixed',
    selectionCount: 2,
    confirmKind: 'lost-then-scope-changed',
  });
  await openUsers(page, scenario);
  await page.getByRole('button', { name: 'Bulk Actions' }).click();
  await page.getByRole('menuitem', { name: 'Set attributes' }).click();
  const dialog = page.getByRole('dialog');
  await pickPrograms(page, dialog);
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  const confirm = dialog.getByRole('button', {
    name: 'Set attributes on 1 user',
  });
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText(
    'Cannot reach Campus Commander',
  );
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toContainText(KEPT_TEXT);
  await expect(dialog).not.toContainText(SCOPE_CHANGED_TEXT);
  await expect(
    dialog.getByRole('button', { name: 'Set attributes on 1 user' }),
  ).toBeVisible();
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(2);
  expect(scenario.confirmPaths).toEqual([
    `/api/users/attribute-previews/${previewId}/confirm`,
    `/api/users/attribute-previews/${previewId}/confirm`,
  ]);
});

test('a grid save with an exclusion opens Review and marks the excluded row (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, { previewKind: 'grid-mixed' });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await expect(dialog.locator('.count-equation')).toContainText('Excluded');
  await dialog.getByRole('tab', { name: /^Excluded/ }).click();
  await expect(dialog.locator('tbody tr')).toContainText('Aaron Whitfield');
  await expect(dialog.locator('tbody tr')).toContainText(EXCLUDED_LINE);
  await expect(dialog.locator('tbody tr')).toContainText(NOT_UPDATED);
  await expect(
    dialog.getByRole('button', { name: 'Set attributes on 1 user' }),
  ).toBeEnabled();
  expect(scenario.previewPosts).toBe(1);
});

test('a grid save with a count-only excluded edit keeps it pending after an accepted save (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'grid-mixed-count-only',
    confirmKind: 'ok',
  });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await dialog.getByRole('tab', { name: /^Excluded/ }).click();
  await expect(dialog.locator('tbody tr.message-row')).toContainText(
    'No rows in this view.',
  );
  await expect(dialog.locator('.report-pager')).toContainText(
    '0 rows · 1 excluded',
  );
  await expect(dialog.locator('table')).not.toContainText('Aaron Whitfield');
  await expect(dialog.locator('table')).not.toContainText(
    'aaron.whitfield@example.org',
  );
  await expect(dialog.locator('table')).not.toContainText(userIdOf(1));
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect.poll(() => scenario.confirmCalls, { timeout: 5000 }).toBe(1);
  const close = dialog
    .locator('.export-actions')
    .getByRole('button', { name: 'Close', exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The accepted save settles the eligible edit only. The count-only excluded edit stays
  // pending in the draft and its cell shows its staged value, not a saved value.
  await expect(page.locator('#draft-count')).toHaveText(
    '1 pending change · 1 user',
  );
  const excludedCell = cell(
    page,
    'Aaron Whitfield',
    'attr:Student.grade_level',
  );
  await expect(excludedCell).toHaveClass(/user-attribute-draft-pending/);
  await expect(excludedCell.locator('.attribute-cell-value')).toHaveText('10');
  const eligibleCell = cell(page, 'Amara Okafor', 'attr:Student.grade_level');
  await expect(eligibleCell).not.toHaveClass(/user-attribute-draft-pending/);
  await expect(eligibleCell.locator('.attribute-cell-value')).toHaveText('12');
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(1);
});

test('a count-only excluded edit stays pending when a reload recovers the accepted receipt (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'grid-mixed-count-only',
    confirmKind: 'ok',
  });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect.poll(() => scenario.confirmCalls, { timeout: 5000 }).toBe(1);
  const close = dialog
    .locator('.export-actions')
    .getByRole('button', { name: 'Close', exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await expect(page.locator('#draft-count')).toHaveText(
    '1 pending change · 1 user',
  );
  // The same tab reloads before the job answers. The accepted receipt recovers the
  // eligible edit only, so the excluded edit stays in the draft.
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Users', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#draft-count')).toHaveText(
    '1 pending change · 1 user',
  );
  await showAttributes(page);
  const excludedCell = cell(
    page,
    'Aaron Whitfield',
    'attr:Student.grade_level',
  );
  await expect(excludedCell).toHaveClass(/user-attribute-draft-pending/);
  await expect(excludedCell.locator('.attribute-cell-value')).toHaveText('10');
  const eligibleCell = cell(page, 'Amara Okafor', 'attr:Student.grade_level');
  await expect(eligibleCell).not.toHaveClass(/user-attribute-draft-pending/);
  expect(scenario.previewPosts).toBe(1);
});

test('a details save with an exclusion shows the excluded status and disables Confirm (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'details-excluded',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/users/${userIdOf(1)}`);
  await expect(
    page.getByRole('heading', { name: 'Aaron Whitfield', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .locator('[data-attribute="attr:Student.grade_level"] input')
    .fill('12');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const card = page.locator('section.attrs');
  await expect(card).toContainText('Current value');
  await expect(card).toContainText(EXCLUDED_LINE);
  await expect(card).toContainText(NOT_UPDATED);
  await expect(card).not.toContainText('No change needed');
  await expect(card.getByRole('button', { name: 'Confirm' })).toBeDisabled();
  await shot(page, 'details-excluded-light-1440.png');
  await axe(page);
});

test('the grid save returns to the draft bar with text 2 at a first confirm scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'grid-mixed',
    confirmKind: 'scope-changed',
  });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.draft-line')).toHaveText(SCOPE_CHANGED_TEXT);
  await expect(page.locator('#draft-count')).toHaveText(
    '2 pending changes · 2 users',
  );
  await expect(
    cell(page, 'Amara Okafor', 'attr:Student.grade_level'),
  ).toHaveClass(/user-attribute-draft-pending/);
  await expect(
    cell(page, 'Aaron Whitfield', 'attr:Student.grade_level'),
  ).toHaveClass(/user-attribute-draft-pending/);
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(1);
  await shot(page, 'draft-bar-scope-changed-light-1440.png');
});

test('the grid save returns to the draft bar with text 2 at a stored read scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'grid-mixed',
    targetsMode: 'scope-changed',
  });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.draft-line')).toHaveText(SCOPE_CHANGED_TEXT);
  await expect(page.locator('#draft-count')).toHaveText(
    '2 pending changes · 2 users',
  );
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(0);
});

test('the grid save keeps the record and shows the built text at a replay scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'grid-mixed',
    confirmKind: 'lost-then-scope-changed',
  });
  await openUsers(page, scenario);
  await showAttributes(page);
  await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
  await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect(dialog).toContainText(
    'Retry the confirmation to keep the same preview.',
  );
  await dialog
    .getByRole('button', { name: 'Set attributes on 1 user' })
    .click();
  await expect(dialog).toContainText(KEPT_TEXT);
  await expect(dialog).not.toContainText(SCOPE_CHANGED_TEXT);
  await expect(dialog).toBeVisible();
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(2);
  expect(scenario.confirmPaths).toEqual([
    `/api/users/attribute-previews/${previewId}/confirm`,
    `/api/users/attribute-previews/${previewId}/confirm`,
  ]);
  await expect(page.locator('#draft-count')).toHaveText(
    '2 pending changes · 2 users',
  );
});

test('the details save returns to its fields with text 2 at a first confirm scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, { previewKind: 'details-eligible' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/users/${userIdOf(0)}`);
  await expect(
    page.getByRole('heading', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .locator('[data-attribute="attr:Student.grade_level"] input')
    .fill('11');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const card = page.locator('section.attrs');
  await expect(card).toContainText(SCOPE_CHANGED_TEXT);
  await expect(card).not.toContainText('Current value');
  await expect(page.locator('.attribute-form')).toBeVisible();
  await expect(
    page.locator('[data-attribute="attr:Student.grade_level"] input'),
  ).toHaveValue('11');
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(1);
  await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('the details save returns to its fields with text 2 at a stored read scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'details-eligible',
    targetsMode: 'scope-changed',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/users/${userIdOf(0)}`);
  await expect(
    page.getByRole('heading', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .locator('[data-attribute="attr:Student.grade_level"] input')
    .fill('11');
  await page
    .locator('[data-attribute="attr:Student.homeroom"] input')
    .fill('220');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const card = page.locator('section.attrs');
  await expect(card).toContainText(SCOPE_CHANGED_TEXT);
  await expect(card).not.toContainText('Current value');
  await expect(
    page.locator('[data-attribute="attr:Student.grade_level"] input'),
  ).toHaveValue('11');
  await expect(
    page.locator('[data-attribute="attr:Student.homeroom"] input'),
  ).toHaveValue('220');
  await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(0);
});

test('the details save keeps the record and shows the built text at a replay scope-changed (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, {
    previewKind: 'details-eligible',
    confirmKind: 'lost-then-scope-changed',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/users/${userIdOf(0)}`);
  await expect(
    page.getByRole('heading', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .locator('[data-attribute="attr:Student.grade_level"] input')
    .fill('11');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const card = page.locator('section.attrs');
  await expect(card).toContainText(
    'Retry the confirmation to keep the same preview.',
  );
  await card.getByRole('button', { name: 'Confirm' }).click();
  await expect(card).toContainText(KEPT_TEXT);
  await expect(card).not.toContainText(SCOPE_CHANGED_TEXT);
  await expect(card.getByRole('button', { name: 'Confirm' })).toBeVisible();
  expect(scenario.previewPosts).toBe(1);
  expect(scenario.confirmCalls).toBe(2);
  expect(scenario.confirmPaths).toEqual([
    `/api/users/attribute-previews/${previewId}/confirm`,
    `/api/users/attribute-previews/${previewId}/confirm`,
  ]);
});

test('without coverage of User Write the grid keeps two disabled export entries and no editable cell, and Edit is absent (S2-F2)', async ({
  page,
}) => {
  const scenario = await world(page, { coverage: 'read-bulk' });
  await openUsers(page, scenario);
  const bulk = page.getByRole('button', { name: 'Bulk Actions' });
  await expect(bulk).toBeVisible();
  await bulk.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText([
    'ExportRequires User Export',
    'ReportsRequires User Export',
  ]);
  for (const item of await menu.getByRole('menuitem').all()) {
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute(
      'aria-describedby',
      /bulk-(export|report)-reason/,
    );
  }
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('menuitem', { name: /Set attributes|Suspend|Move to OU/ }),
  ).toHaveCount(0);
  await showAttributes(page);
  const grade = cell(page, 'Amara Okafor', 'attr:Student.grade_level');
  await grade.dblclick();
  await expect(grade.locator('input')).toHaveCount(0);
  await expect(page.locator('#draft-count')).toHaveCount(0);

  await page.goto(`/users/${userIdOf(0)}`);
  await expect(
    page.getByRole('heading', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Edit', exact: true }),
  ).toHaveCount(0);
});

test('captures the user states in the light and dark themes at both widths (S2-F2)', async ({
  page,
}) => {
  for (const theme of ['light', 'dark'] as const) {
    // The selection review with the Excluded tab.
    const selection = await world(page, {
      previewKind: 'selection-excluded',
      selectionCount: 2,
      theme,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Bulk Actions' }).click();
    await page.getByRole('menuitem', { name: 'Set attributes' }).click();
    const dialog = page.getByRole('dialog');
    await pickPrograms(page, dialog);
    await dialog.getByRole('button', { name: 'Review', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
    for (const width of [1440, 320] as const) {
      await page.setViewportSize({ width, height: width === 320 ? 800 : 900 });
      await page.evaluate(() => document.fonts.ready);
      for (const [tab, text] of [
        [/^Proposed/, 'No rows in this view.'],
        [/^No change needed/, 'No rows in this view.'],
        [/^Excluded/, NOT_UPDATED],
      ] as const) {
        await dialog.getByRole('tab', { name: tab }).click();
        await expect(dialog).toContainText(text);
        if (width === 320) {
          // No cell clips or wraps one character per line at 320 px (S2-F2 review fix).
          expect(await narrowTableProblems(dialog)).toEqual([]);
        }
      }
      await expect(dialog).toContainText(NOT_UPDATED);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await shot(page, `review-excluded-${theme}-${width}.png`);
    }
    await page.goto('/users');
    await expect(
      page.getByRole('heading', { name: 'Users', exact: true }),
    ).toBeVisible();
    expect(selection.previewPosts).toBeGreaterThanOrEqual(0);

    await page.unroute('**/api/**');

    // The details form review with an excluded row.
    const excluded = await world(page, {
      previewKind: 'details-excluded',
      theme,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/users/${userIdOf(1)}`);
    await expect(
      page.getByRole('heading', { name: 'Aaron Whitfield', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page
      .locator('[data-attribute="attr:Student.grade_level"] input')
      .fill('12');
    await page
      .getByRole('button', { name: 'Save changes', exact: true })
      .click();
    await expect(page.locator('section.attrs')).toContainText(NOT_UPDATED);
    for (const width of [1440, 320] as const) {
      await page.setViewportSize({ width, height: width === 320 ? 800 : 900 });
      await page.evaluate(() => document.fonts.ready);
      await page
        .locator('section.attrs')
        .evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => window.scrollBy(0, -72));
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await shot(page, `details-excluded-${theme}-${width}.png`);
    }
    expect(excluded.previewPosts).toBe(1);

    // The prepared grid-save review on the Proposed and Excluded tabs.
    await page.unroute('**/api/**');

    const gridReview = await world(page, { previewKind: 'grid-mixed', theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/users');
    await expect(
      page.getByRole('gridcell', { name: 'Amara Okafor', exact: true }),
    ).toBeVisible();
    await showAttributes(page);
    await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
    await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
    await page.getByRole('button', { name: 'Save changes' }).click();
    const gridDialog = page.getByRole('dialog');
    await expect(
      gridDialog.getByRole('heading', { name: 'Review' }),
    ).toBeVisible();
    for (const width of [1440, 320] as const) {
      await page.setViewportSize({ width, height: width === 320 ? 800 : 900 });
      await page.evaluate(() => document.fonts.ready);
      await gridDialog.getByRole('tab', { name: /^Proposed/ }).click();
      await expect(gridDialog.locator('tbody tr')).toContainText(
        'Amara Okafor',
      );
      if (width === 320)
        expect(await narrowTableProblems(gridDialog)).toEqual([]);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await shot(page, `review-grid-proposed-${theme}-${width}.png`);
      await gridDialog.getByRole('tab', { name: /^Excluded/ }).click();
      await expect(gridDialog.locator('tbody tr')).toContainText(
        'Aaron Whitfield',
      );
      await expect(gridDialog.locator('tbody tr')).toContainText(EXCLUDED_LINE);
      if (width === 320)
        expect(await narrowTableProblems(gridDialog)).toEqual([]);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await shot(page, `review-grid-excluded-${theme}-${width}.png`);
    }
    expect(gridReview.previewPosts).toBe(1);

    // The draft bar with text 2.
    await page.unroute('**/api/**');

    await world(page, {
      previewKind: 'grid-mixed',
      targetsMode: 'scope-changed',
      theme,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/users');
    await expect(
      page.getByRole('gridcell', { name: 'Amara Okafor', exact: true }),
    ).toBeVisible();
    await showAttributes(page);
    await editText(page, 'Amara Okafor', 'attr:Student.grade_level', '12');
    await editText(page, 'Aaron Whitfield', 'attr:Student.grade_level', '10');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('.draft-line')).toHaveText(SCOPE_CHANGED_TEXT);
    for (const width of [1440, 320] as const) {
      await page.setViewportSize({ width, height: width === 320 ? 800 : 900 });
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await shot(page, `draft-bar-scope-changed-${theme}-${width}.png`);
    }
    await page.unroute('**/api/**');
  }
});

for (const theme of ['light', 'dark'] as const) {
  test(`keeps the two-line review row centers aligned in the ${theme} theme`, async ({
    page,
  }) => {
    const scenario = await world(page, {
      previewKind: 'selection-excluded',
      selectionCount: 2,
      theme,
    });
    await openUsers(page, scenario);
    await page.getByRole('button', { name: 'Bulk Actions' }).click();
    await page.getByRole('menuitem', { name: 'Set attributes' }).click();
    const dialog = page.getByRole('dialog');
    await pickPrograms(page, dialog);
    await dialog.getByRole('button', { name: 'Review', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible();
    await dialog.getByRole('tab', { name: /^Excluded/ }).click();
    await expect(dialog.locator('.row-excluded')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const row = await dialog.evaluate((root) => {
      const element = [
        ...root.querySelectorAll('.report-table tbody tr:not(.message-row)'),
      ].find((candidate) => candidate.getBoundingClientRect().height > 0);
      if (!element) throw new Error('The review has no visible row.');
      const measure = (node: Element | null) => {
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return {
          y: rect.y,
          height: rect.height,
          centerY: rect.y + rect.height / 2,
        };
      };
      const cells = [...element.querySelectorAll('td')];
      return {
        height: element.getBoundingClientRect().height,
        userCell: measure(element.querySelector('.user-cell')),
        userText: measure(element.querySelector('.user-text')),
        name: measure(element.querySelector('.user-cell .nw')),
        excluded: measure(element.querySelector('.row-excluded')),
        email: measure(cells[1]?.querySelector('.cut') ?? null),
        current: measure(element.querySelector('.current-value')),
        next: measure(element.querySelector('.not-updated')),
      };
    });
    expect(row.height).toBe(42);
    expect(row.name).not.toBeNull();
    expect(row.excluded).not.toBeNull();
    expect(row.name!.y + row.name!.height).toBeLessThanOrEqual(
      row.excluded!.y + 0.5,
    );
    const centers = [
      row.userCell,
      row.userText,
      row.email,
      row.current,
      row.next,
    ]
      .filter(
        (box): box is { y: number; height: number; centerY: number } =>
          box !== null,
      )
      .map((box) => box.centerY);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(
      0.5,
    );
  });
}
