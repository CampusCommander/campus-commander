import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
  GOOGLE_HEALTH_CAPABILITY_IDS,
  type GoogleHealthCapability,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { expectFocusIndicator, focusResult } from './ui-focus';
import {
  expectSidewaysTable,
  expectStickyHeader,
  overflowOf,
} from './ui-geometry';

/**
 * Card S1-F1: the Roles and Access assignments pages.
 *
 * The mocked API answers every access route. States 01, 02, 05, 06, 10, and 12 follow the
 * approved PNGs under `docs/ui/designs/`. B1 checks the focus return, B2 writes the shots,
 * and B3 checks one request per write.
 */

const scratch = process.env['ACCESS_SHOTS'] ?? 'dist/access-shots';
test.beforeAll(() => mkdirSync(scratch, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const grants = [
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'platform' } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
  { action: 'platform-users:manage', scope: { kind: 'platform' } },
];

const AREAS = [
  {
    area: 'devices',
    permissions: [
      ['devices:read', 'Device Read', []],
      ['devices:write', 'Device Write', ['devices:read']],
      ['devices:deprovision', 'Device Deprovision', ['devices:read']],
      ['devices:bulk-actions', 'Device Bulk Actions', ['devices:read']],
      ['devices:commands', 'Device Commands', ['devices:read']],
      ['devices:wipe', 'Device Wipe', ['devices:read']],
      ['devices:status', 'Device Status', ['devices:read']],
      ['devices:export', 'Device Export', ['devices:read']],
    ],
  },
  {
    area: 'users',
    permissions: [
      ['users:read', 'User Read', []],
      ['users:schema-manage', 'User Schema Manage', []],
      ['users:write', 'User Write', ['users:read']],
      ['users:bulk-actions', 'User Bulk Actions', ['users:read']],
      ['users:reset-password', 'User Password Reset', ['users:read']],
      ['users:export', 'User Export', ['users:read']],
    ],
  },
  {
    area: 'jobs',
    permissions: [
      ['jobs:read', 'Job Read', []],
      ['jobs:manage', 'Job Manage', ['jobs:read']],
    ],
  },
] as const;

const catalog = {
  areas: AREAS.map((area) => ({
    area: area.area,
    permissions: area.permissions.map(([action, label, includes]) => ({
      action,
      label,
      includes,
      wholeDomain: action === 'users:schema-manage',
    })),
  })),
};

const BT = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'users:read',
];
const TECH_LEAD = ['devices:read', 'users:read', 'jobs:read'];

interface MockState {
  roles: ReturnType<typeof roleRow>[];
  details: Record<string, Record<string, unknown>>;
  assignments: ReturnType<typeof assignmentRow>[];
  writes: { path: string; body: unknown }[];
}

function roleRow(
  n: number,
  name: string,
  builtin: 'platform-admin' | 'asset-super-admin' | null,
  permissionCount: number,
  assignmentCount: number,
  revision = 1,
) {
  return {
    roleId: uuid(n),
    name,
    builtin,
    permissionCount,
    assignmentCount,
    revision,
  };
}

function roleDetail(
  n: number,
  name: string,
  permissions: string[],
  revision = 1,
) {
  return {
    roleId: uuid(n),
    name,
    builtin: null,
    revision,
    permissions,
    coverage: permissions,
  };
}

function assignmentRow(
  n: number | null,
  principal: number,
  displayName: string,
  role: number,
  roleName: string,
  builtin: 'platform-admin' | 'asset-super-admin' | null,
  collection: number | null,
  collectionName: string | null,
) {
  return {
    assignmentId: n === null ? null : uuid(n),
    principal: { id: uuid(principal), displayName, enabled: true },
    role: { roleId: uuid(role), name: roleName, builtin },
    collection:
      collection === null
        ? null
        : { collectionId: uuid(collection), name: collectionName },
    source: n === null ? 'platform-users' : 'assignment',
  };
}

function initial(): MockState {
  return {
    roles: [
      roleRow(1, 'Asset Super Admin', 'asset-super-admin', 16, 1),
      roleRow(2, 'Platform Admin', 'platform-admin', 16, 1),
      roleRow(3, 'Building Technician', null, BT.length, 1, 3),
      roleRow(4, 'Tech Lead', null, TECH_LEAD.length, 1),
    ],
    details: {
      [uuid(1)]: {
        roleId: uuid(1),
        name: 'Asset Super Admin',
        builtin: 'asset-super-admin',
        revision: 1,
        permissions: AREAS.flatMap((area) =>
          area.permissions.map(([action]) => action),
        ),
        coverage: AREAS.flatMap((area) =>
          area.permissions.map(([action]) => action),
        ),
      },
      [uuid(2)]: {
        roleId: uuid(2),
        name: 'Platform Admin',
        builtin: 'platform-admin',
        revision: 1,
        permissions: AREAS.flatMap((area) =>
          area.permissions.map(([action]) => action),
        ),
        coverage: AREAS.flatMap((area) =>
          area.permissions.map(([action]) => action),
        ),
      },
      [uuid(3)]: roleDetail(3, 'Building Technician', BT, 3),
      [uuid(4)]: roleDetail(4, 'Tech Lead', TECH_LEAD),
    },
    assignments: [
      assignmentRow(
        null,
        10,
        'admin@example.org',
        2,
        'Platform Admin',
        'platform-admin',
        null,
        null,
      ),
      assignmentRow(
        12,
        11,
        'it.park@example.org',
        1,
        'Asset Super Admin',
        'asset-super-admin',
        null,
        null,
      ),
      assignmentRow(
        13,
        12,
        'lead.diaz@example.org',
        4,
        'Tech Lead',
        null,
        22,
        'North Cluster',
      ),
      assignmentRow(
        14,
        13,
        'tech.lee@example.org',
        3,
        'Building Technician',
        null,
        23,
        'Smith Elementary',
      ),
    ],
    writes: [],
  };
}

const collections = [
  {
    collectionId: uuid(21),
    name: 'Jones Middle',
    entryCount: 2,
    missingCount: 0,
    paths: ['/Schools/Jones Middle', '/Schools/Jones Middle/Annex'],
    deviceCount: 2,
    assignmentCount: 1,
    revision: 1,
  },
  {
    collectionId: uuid(22),
    name: 'North Cluster',
    entryCount: 3,
    missingCount: 0,
    paths: ['/Schools/North Cluster', '/Groups/North Cluster'],
    deviceCount: 5,
    assignmentCount: 1,
    revision: 1,
  },
  {
    collectionId: uuid(23),
    name: 'Smith Elementary',
    entryCount: 2,
    missingCount: 0,
    paths: ['/Schools/Smith Elementary'],
    deviceCount: 3,
    assignmentCount: 1,
    revision: 1,
  },
];

const people = [
  ['admin@example.org', 10, true],
  ['it.park@example.org', 11, true],
  ['lead.diaz@example.org', 12, true],
  ['tech.lee@example.org', 13, true],
  ['gone@example.org', 14, false],
  ['tech.ruiz@example.org', 15, true],
] as const;

/**
 * The connected customer whose checks are stale, so the footer reads `Google results are out of
 * date` as the approved mockup does. The shell reads one capability result for every contract
 * capability.
 */
const health = () => ({
  connectionState: 'active' as const,
  customerId: 'C0123456',
  generation: 1,
  observedAt: '2026-11-30T14:46:00Z',
  backgroundFailure: null,
  check: null,
  capabilities: GOOGLE_HEALTH_CAPABILITY_IDS.map(
    (capability: GoogleHealthCapability) => ({
      capability,
      scopeVerified: true,
      failure: null,
      checkedAt: '2026-11-30T14:31:00Z',
      lastSucceededAt: '2026-11-30T14:31:00Z',
      correlationId: null,
    }),
  ),
});

interface RunningJob {
  displayId: string;
  entity: 'device' | 'user';
  skippedCount: number;
}

interface MockOptions {
  emptyRoles?: boolean;
  theme?: 'light' | 'dark';
  runningJobs?: RunningJob[];
}

async function signIn(page: Page, options: MockOptions = {}) {
  await installLiveStreams(page);
  const state = initial();
  if (options.emptyRoles)
    state.roles = state.roles
      .filter((role) => role.builtin !== null)
      .map((role) =>
        role.builtin === 'asset-super-admin'
          ? { ...role, assignmentCount: 0 }
          : role,
      );

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body = method === 'POST' ? request.postDataJSON() : null;
    if (path === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (path === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: uuid(99),
            displayName: 'Review administrator',
            permissionVersion: 1,
            permissions: ['diagnostics:read'],
            grants,
            // The merged readers gate navigation on coverage, not grants (S1 design :206).
            assetCoverage: [
              { action: 'devices:read', coverage: 'all' },
              { action: 'users:read', coverage: 'all' },
            ],
            preferences: {
              theme: options.theme ?? 'light',
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: body ?? {} });
    if (path === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
            customerId: 'C0123456',
            primaryDomain: 'example.org',
            settings: { displayName: 'example.org' },
            revision: 0,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: '2026-11-30T14:00:00Z',
              settingsConfirmedAt: '2026-11-30T14:00:00Z',
              lastGoogleObservationAt: '2026-11-30T14:00:00Z',
            },
          },
        },
      });
    if (path === '/api/diagnostics' && method === 'GET')
      return route.fulfill({
        json: {
          status: 'ready',
          observedAt: '2026-11-30T14:46:00Z',
          checks: [],
        },
      });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: health() } });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    if (path === '/api/access/permissions')
      return route.fulfill({ json: catalog });
    if (path === '/api/access/roles' && method === 'GET')
      return route.fulfill({ json: { items: state.roles } });
    if (path === '/api/access/roles' && method === 'POST') {
      state.writes.push({ path, body });
      const role = {
        ...roleRow(9, body.name, null, body.permissions.length, 0),
        roleId: uuid(9),
      };
      state.roles.push(role);
      state.details[role.roleId] = roleDetail(9, role.name, body.permissions);
      return route.fulfill({
        status: 201,
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          role: {
            roleId: role.roleId,
            name: role.name,
            builtin: null,
            revision: 1,
            permissions: body.permissions,
          },
          affectedPrincipals: 0,
          runningJobs: options.runningJobs ?? [],
        },
      });
    }
    const roleMatch = path.match(/^\/api\/access\/roles\/([^/]+)$/);
    if (roleMatch && method === 'GET') {
      const detail = state.details[roleMatch[1]];
      return detail
        ? route.fulfill({ json: detail })
        : route.fulfill({ status: 404, json: {} });
    }
    if (roleMatch && method === 'POST') {
      state.writes.push({ path, body });
      const role = state.roles.find((item) => item.roleId === roleMatch[1]);
      if (!role) return route.fulfill({ status: 404, json: {} });
      role.name = body.name;
      role.permissionCount = body.permissions.length;
      role.revision += 1;
      state.details[role.roleId] = roleDetail(
        9,
        body.name,
        body.permissions,
        role.revision,
      );
      state.details[role.roleId] = {
        ...state.details[role.roleId],
        roleId: role.roleId,
        builtin: role.builtin,
      };
      return route.fulfill({
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          role: {
            roleId: role.roleId,
            name: role.name,
            builtin: role.builtin,
            revision: role.revision,
            permissions: body.permissions,
          },
          affectedPrincipals: 1,
          runningJobs: options.runningJobs ?? [],
        },
      });
    }
    const deleteRole = path.match(/^\/api\/access\/roles\/([^/]+)\/delete$/);
    if (deleteRole && method === 'POST') {
      state.writes.push({ path, body });
      state.roles = state.roles.filter((role) => role.roleId !== deleteRole[1]);
      return route.fulfill({
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          affectedPrincipals: 1,
        },
      });
    }
    if (path === '/api/access/collections')
      return route.fulfill({ json: { items: collections } });
    if (path === '/api/access/assignments' && method === 'GET') {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      return route.fulfill({
        json: {
          total: state.assignments.length,
          items: state.assignments.slice(offset, offset + limit),
        },
      });
    }
    if (path === '/api/access/assignments' && method === 'POST') {
      state.writes.push({ path, body });
      const principal = people.find(
        (person) => uuid(person[1]) === body.principalId,
      );
      const role = state.roles.find((item) => item.roleId === body.roleId);
      const collection = collections.find(
        (item) => item.collectionId === body.collectionId,
      );
      const assignmentId = uuid(40);
      state.assignments.push({
        assignmentId,
        principal: {
          id: body.principalId,
          displayName: principal?.[0] ?? 'person@example.org',
          enabled: true,
        },
        role: {
          roleId: body.roleId,
          name: role?.name ?? 'Role',
          builtin: role?.builtin ?? null,
        },
        collection: collection
          ? { collectionId: collection.collectionId, name: collection.name }
          : null,
        source: 'assignment',
      });
      return route.fulfill({
        status: 201,
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          assignment: {
            assignmentId,
            principalId: body.principalId,
            roleId: body.roleId,
            collectionId: body.collectionId,
          },
          affectedPrincipals: 1,
        },
      });
    }
    const deleteAssignment = path.match(
      /^\/api\/access\/assignments\/([^/]+)\/delete$/,
    );
    if (deleteAssignment && method === 'POST') {
      state.writes.push({ path, body });
      state.assignments = state.assignments.filter(
        (item) => item.assignmentId !== deleteAssignment[1],
      );
      return route.fulfill({
        json: {
          receiptId: uuid(30),
          correlationId: uuid(31),
          affectedPrincipals: 1,
        },
      });
    }
    if (path === '/api/platform-users') {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const items = people.map(([displayName, id, enabled]) => ({
        id: uuid(id),
        issuer: 'https://identity.example.invalid',
        subject: `subject-${id}`,
        displayName,
        enabled,
        permissionVersion: 1,
        permissions: [],
        grants: [],
      }));
      return route.fulfill({
        json: {
          total: items.length,
          offset,
          limit,
          items: items.slice(offset, offset + limit),
        },
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

async function openRoles(page: Page, options: MockOptions = {}) {
  const state = await signIn(page, options);
  await page.clock.setFixedTime(new Date('2026-11-30T14:46:00Z'));
  await page.goto('/access/roles');
  await expect(
    page.getByRole('heading', { name: 'Roles', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('table', { name: 'Roles', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return state;
}

async function shot(page: Page, name: string) {
  await page.mouse.move(8, 892);
  await page.waitForTimeout(300);
  await page.screenshot({
    path: `${scratch}/${name}.png`,
    animations: 'disabled',
    caret: 'hide',
  });
}

const dialog = (page: Page) => page.getByRole('dialog');

async function openBuildingTechnician(page: Page) {
  await page
    .getByRole('button', { name: 'Open role Building Technician' })
    .click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByLabel('Role name')).toHaveValue(
    'Building Technician',
  );
}

const SAVED_TITLE = 'Building Technician saved · 1 access assignment uses it';
const SESSION_SENTENCE =
  'Signed-in people keep their session. Their next request uses the new permissions.';
const ONE_JOB: RunningJob[] = [
  { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
];
const THREE_JOBS: RunningJob[] = [
  { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
  { displayId: 'UAT-012', entity: 'user', skippedCount: 48 },
  { displayId: 'UPD-042', entity: 'device', skippedCount: 1 },
];
const THREE_JOB_LINES = [
  'Job UPD-041 skips its 48 remaining devices.',
  'Job UAT-012 skips its 48 remaining users.',
  'Job UPD-042 skips its 1 remaining device.',
];

async function saveBuildingTechnician(page: Page): Promise<void> {
  await openBuildingTechnician(page);
  await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
  await dialog(page).getByRole('button', { name: 'Save role' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('.saved-note')).toBeVisible();
}

async function expectNoteLines(page: Page, jobLines: string[]): Promise<void> {
  const note = page.locator('.saved-note');
  await expect(note).toHaveAttribute('role', 'status');
  await expect(note).toHaveAttribute('aria-labelledby', 'saved-note-title');
  await expect(note.locator('#saved-note-title')).toHaveCount(1);
  await expect(note.locator('.saved-head span').last()).toHaveText(SAVED_TITLE);
  await expect(note.locator('p')).toHaveText([SESSION_SENTENCE, ...jobLines]);
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface NoteGeometry {
  note: Box;
  tableTop: number;
  icon: Box;
  title: Box;
  head: Box;
  lines: { box: Box; text: Box }[];
}

async function noteGeometry(page: Page): Promise<NoteGeometry> {
  return page.evaluate(() => {
    const bounds = (box: DOMRect): Box => ({
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
    });
    const noteElement = document.querySelector<HTMLElement>('.saved-note');
    if (!noteElement) throw new Error('No saved note');
    const textBounds = (element: Element): Box => {
      const range = document.createRange();
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !(node.textContent ?? '').trim()) node = walker.nextNode();
      if (!node) throw new Error('No text node');
      range.selectNodeContents(node);
      return bounds(range.getBoundingClientRect());
    };
    const title = noteElement.querySelector('.saved-head span:last-child');
    const icon = noteElement.querySelector(
      '.saved-head .material-symbols-outlined',
    );
    const head = noteElement.querySelector('.saved-head');
    const table = document.querySelector('.list-region');
    if (!title || !icon || !head || !table)
      throw new Error('The saved note or the table is missing');
    return {
      note: bounds(noteElement.getBoundingClientRect()),
      tableTop: table.getBoundingClientRect().top,
      icon: bounds(icon.getBoundingClientRect()),
      title: textBounds(title),
      head: bounds(head.getBoundingClientRect()),
      lines: [...noteElement.querySelectorAll('p')].map((paragraph) => ({
        box: bounds(paragraph.getBoundingClientRect()),
        text: textBounds(paragraph),
      })),
    };
  });
}

function expectNoteGeometry(geometry: NoteGeometry, label: string): void {
  const near = (actual: number, expected: number, name: string) =>
    expect(Math.abs(actual - expected), `${label} ${name}`).toBeLessThanOrEqual(
      1,
    );
  // The title, the session sentence, and each job line start at the same x position.
  for (const [index, line] of geometry.lines.entries()) {
    near(line.text.left, geometry.title.left, `line ${index} x`);
  }
  // The icon does not touch the title.
  expect(
    geometry.title.left - geometry.icon.right,
    `${label} icon gap`,
  ).toBeGreaterThanOrEqual(4);
  // No two lines overlap.
  let previousBottom = geometry.head.bottom;
  for (const [index, line] of geometry.lines.entries()) {
    expect(line.box.top, `${label} box ${index} top`).toBeGreaterThanOrEqual(
      previousBottom - 0.5,
    );
    previousBottom = line.box.bottom;
  }
  let previousTextBottom = geometry.title.bottom;
  for (const [index, line] of geometry.lines.entries()) {
    expect(line.text.top, `${label} text ${index} top`).toBeGreaterThanOrEqual(
      previousTextBottom - 0.5,
    );
    previousTextBottom = line.text.bottom;
  }
  // The gap between the note and the table is 12 px.
  near(geometry.tableTop - geometry.note.bottom, 12, 'table gap');
}

async function noteContrast(
  page: Page,
): Promise<{ icon: number; texts: number[] }> {
  return page.evaluate(() => {
    const luminance = (color: string): number => {
      const channels = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (!channels) throw new Error(`Measure opaque RGB colors: ${color}`);
      return channels.slice(1).reduce((sum, channel, index) => {
        const value = Number(channel) / 255;
        const linear =
          value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][index];
      }, 0);
    };
    const contrast = (foreground: string, background: string): number => {
      const first = luminance(foreground);
      const second = luminance(background);
      return (
        (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
      );
    };
    const note = document.querySelector<HTMLElement>('.saved-note');
    if (!note) throw new Error('No saved note');
    const surface = getComputedStyle(note).backgroundColor;
    const icon = note.querySelector('.saved-head .material-symbols-outlined');
    const texts = [
      note.querySelector('.saved-head span:last-child'),
      ...note.querySelectorAll('p'),
    ];
    if (!icon) throw new Error('No icon');
    return {
      icon: contrast(getComputedStyle(icon).color, surface),
      texts: texts.map((element) =>
        element ? contrast(getComputedStyle(element).color, surface) : 0,
      ),
    };
  });
}

test('B2 state 01: the roles list', async ({ page }) => {
  await openRoles(page);
  const table = page.getByRole('table', { name: 'Roles', exact: true });
  await expect(table.getByRole('row')).toHaveCount(5);
  await expect(
    table.getByRole('row', { name: /Platform Admin/ }),
  ).toContainText('All');
  await expect(
    table.getByRole('row', { name: /Asset Super Admin/ }),
  ).toContainText('16');
  await expect(
    page.getByRole('button', { name: 'Open role Platform Admin' }),
  ).toHaveCount(0);
  await shot(page, '01-roles-list');
});

test('B2 state 02: the role editor', async ({ page }) => {
  await openRoles(page);
  await openBuildingTechnician(page);
  await expect(
    dialog(page).getByRole('button', { name: 'Save role' }),
  ).toBeDisabled();
  await expect(
    dialog(page).getByRole('button', { name: 'Delete role' }),
  ).toBeDisabled();
  await expect(dialog(page)).toContainText(
    '1 access assignment uses this role',
  );
  await shot(page, '02-role-editor');
});

test('B2 state 05: the access assignments list', async ({ page }) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date('2026-11-30T14:46:00Z'));
  await page.goto('/access/assignments');
  await expect(
    page.getByRole('heading', { name: 'Access assignments', exact: true }),
  ).toBeVisible();
  const table = page.getByRole('table', {
    name: 'Access assignments',
    exact: true,
  });
  await expect(table.getByRole('row')).toHaveCount(5);
  await expect(
    table.getByRole('row', { name: /admin@example.org/ }).getByRole('button'),
  ).toHaveCount(0);
  await expect(
    table.getByRole('row', { name: /it.park@example.org/ }),
  ).toContainText('All assets');
  await shot(page, '05-assignments-list');
});

test('B2 state 06: the assignment editor', async ({ page }) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date('2026-11-30T14:46:00Z'));
  await page.goto('/access/assignments');
  await page.getByRole('button', { name: 'Create access assignment' }).click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
  await page.getByRole('option', { name: 'tech.ruiz@example.org' }).click();
  await dialog(page).getByRole('combobox', { name: 'Role' }).click();
  await page.getByRole('option', { name: 'Building Technician' }).click();
  await expect(
    dialog(page).getByRole('combobox', { name: 'OrgUnit collection' }),
  ).toBeVisible();
  await dialog(page)
    .getByRole('combobox', { name: 'OrgUnit collection' })
    .click();
  await page.getByRole('option', { name: 'Jones Middle' }).click();
  await page.locator('#assignment-editor-title').click();
  await shot(page, '06-assignment-editor');
});

test('S2-F3 state 10: the saved note shows the session sentence and the running job line', async ({
  page,
}) => {
  await openRoles(page, { runningJobs: ONE_JOB });
  const opener = page.getByRole('button', {
    name: 'Open role Building Technician',
  });
  await saveBuildingTechnician(page);
  await expectNoteLines(page, ['Job UPD-041 skips its 48 remaining devices.']);
  await expect(opener).toBeFocused();
  expectNoteGeometry(await noteGeometry(page), 'light one entry');
  await shot(page, '10-access-saved');
});

test('S2-F3 state 10 dark: the saved note stays readable and aligned', async ({
  page,
}) => {
  await openRoles(page, { theme: 'dark', runningJobs: ONE_JOB });
  await saveBuildingTechnician(page);
  await expectNoteLines(page, ['Job UPD-041 skips its 48 remaining devices.']);
  const contrast = await noteContrast(page);
  expect(contrast.icon, 'icon contrast').toBeGreaterThanOrEqual(3);
  for (const [index, ratio] of contrast.texts.entries()) {
    expect(ratio, `text ${index} contrast`).toBeGreaterThanOrEqual(4.5);
  }
  expectNoteGeometry(await noteGeometry(page), 'dark one entry');
  await shot(page, '10-access-saved-dark');
});

test('S2-F3: three entries keep the note alignment in light theme', async ({
  page,
}) => {
  await openRoles(page, { runningJobs: THREE_JOBS });
  await saveBuildingTechnician(page);
  await expectNoteLines(page, THREE_JOB_LINES);
  expectNoteGeometry(await noteGeometry(page), 'light three entries');
});

test('S2-F3: three entries keep the note alignment in dark theme', async ({
  page,
}) => {
  await openRoles(page, { theme: 'dark', runningJobs: THREE_JOBS });
  await saveBuildingTechnician(page);
  await expectNoteLines(page, THREE_JOB_LINES);
  expectNoteGeometry(await noteGeometry(page), 'dark three entries');
});

test('S2-F3: at 1024 px every line stays inside the note', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openRoles(page, { runningJobs: THREE_JOBS });
  await saveBuildingTechnician(page);
  await expectNoteLines(page, THREE_JOB_LINES);
  const geometry = await noteGeometry(page);
  for (const [index, line] of geometry.lines.entries()) {
    expect(line.text.left, `line ${index} text left`).toBeGreaterThanOrEqual(
      geometry.note.left,
    );
    expect(line.text.right, `line ${index} text right`).toBeLessThanOrEqual(
      geometry.note.right,
    );
    expect(line.box.left, `line ${index} box left`).toBeGreaterThanOrEqual(
      geometry.note.left,
    );
    expect(line.box.right, `line ${index} box right`).toBeLessThanOrEqual(
      geometry.note.right,
    );
  }
  expectNoteGeometry(geometry, '1024');
});

test('B2 state 12: the roles empty state', async ({ page }) => {
  await openRoles(page, { emptyRoles: true });
  await expect(
    page.getByRole('heading', { name: 'No custom roles yet' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create role' })).toHaveCount(
    1,
  );
  await expect(page.getByRole('button', { name: 'Create role' })).toBeVisible();
  await shot(page, '12-roles-empty');
});

test('B2 dark states 01 and 02', async ({ page }) => {
  await openRoles(page, { theme: 'dark' });
  await shot(page, '01-roles-list-dark');
  await openBuildingTechnician(page);
  await shot(page, '02-role-editor-dark');
});

for (const theme of ['light', 'dark'] as const) {
  test(`S2-V1 F4: the roles table scrolls sideways at 320 px in the ${theme} theme`, async ({
    page,
  }) => {
    await openRoles(page, { theme });
    const region = page.locator('.list-region');
    await shot(page, `F4-roles-${theme}-1440`);
    expect(await overflowOf(region)).toEqual({ x: 0, y: 0 });
    await expectSidewaysTable(
      page,
      'Roles',
      page.getByRole('columnheader', { name: 'Access assignments' }),
      (step) => shot(page, `F4-roles-${theme}-320-${step}`),
    );
  });

  test(`S2-V1 F4: the assignments table scrolls sideways at 320 px in the ${theme} theme`, async ({
    page,
  }) => {
    const state = await signIn(page, { theme });
    const [, admin, lead] = state.assignments;
    state.assignments = [
      admin,
      ...Array.from({ length: 40 }, (_, index) => ({
        ...lead,
        assignmentId: uuid(100 + index),
        principal: { ...lead.principal, id: uuid(200 + index) },
      })),
    ];
    await page.goto('/access/assignments');
    const region = page.locator('.list-region');
    await expect(region.getByRole('row')).toHaveCount(42);
    await shot(page, `F4-assignments-${theme}-1440`);
    expect((await overflowOf(region)).x).toBe(0);
    await expectSidewaysTable(
      page,
      'Access assignments',
      region.getByRole('button').first(),
      (step) => shot(page, `F4-assignments-${theme}-320-${step}`),
    );
    await expectStickyHeader(region);
  });
}

test('B1: focus returns to the opener and stays inside the dialog', async ({
  page,
}) => {
  await openRoles(page);
  const opener = page.getByRole('button', {
    name: 'Open role Building Technician',
  });
  await opener.click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(opener).toBeFocused();

  await opener.click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByLabel('Role name')).toHaveValue(
    'Building Technician',
  );
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() =>
      Boolean(
        document
          .querySelector('[role="dialog"]')
          ?.contains(document.activeElement),
      ),
    );
    expect(inside, `Tab ${index + 1}`).toBe(true);
  }
  await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
  await dialog(page).getByRole('button', { name: 'Save role' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
});

const approx = (actual: number, expected: number, label: string) => {
  expect(Math.abs(actual - expected), label).toBeLessThanOrEqual(1);
};

const boxOf = async (page: Page, selector: string) => {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`no box for ${selector}`);
  return box;
};

const dialogOf = (page: Page) => page.getByRole('dialog');

test('B4: states 01, 02, 06, and 12 keep the approved geometry', async ({
  page,
}) => {
  const state = await openRoles(page);
  approx((await boxOf(page, '.page-header h1')).y, 196.078125, 'heading y');
  approx((await boxOf(page, '.filter-row')).y, 278.078125, 'toolbar y');
  approx((await boxOf(page, '.list-region')).y, 330.078125, 'table y');
  const table = await boxOf(page, '.list-region');
  approx(table.x, 264, 'table x');
  approx(table.width, 1152, 'table width');

  const originalRoles = state.roles;
  state.roles = state.roles
    .filter((role) => role.builtin !== null)
    .map((role) =>
      role.builtin === 'asset-super-admin'
        ? { ...role, assignmentCount: 0 }
        : role,
    );
  await page.goto('/access/roles');
  await expect(
    page.getByRole('heading', { name: 'No custom roles yet' }),
  ).toBeVisible();
  const emptyTable = await boxOf(page, '.list-region');
  const emptyCard = await boxOf(page, '.empty-card');
  approx(emptyTable.y, 330.078125, 'empty table y');
  approx(emptyCard.y, 476.078125, 'empty card y');
  approx(emptyCard.y - (emptyTable.y + emptyTable.height), 12, 'empty gap');

  state.roles = originalRoles;
  await page.goto('/access/roles');
  await expect(
    page.getByRole('table', { name: 'Roles', exact: true }),
  ).toBeVisible();
  await openBuildingTechnician(page);
  const wide = await boxOf(page, '[role="dialog"]');
  approx(wide.width, 1120, 'dialog width');
  expect(
    await page
      .locator('.perm-group')
      .first()
      .locator('.perm .name')
      .allTextContents(),
  ).toEqual([
    'Device Read',
    'Device Write',
    'Device Bulk Actions',
    'Device Commands',
    'Device Wipe',
    'Device Status',
    'Device Deprovision',
    'Device Export',
  ]);
  expect(
    await page
      .locator('.perm-group')
      .nth(1)
      .locator('.perm .name')
      .allTextContents(),
  ).toEqual([
    'User Read',
    'User Write',
    'User Password Reset',
    'User Bulk Actions',
    'User Export',
    'User Schema Manage',
  ]);
  await expect(
    page.locator('.perm', { hasText: 'User Password Reset' }).locator('.why'),
  ).toHaveText('Reset password · Includes User Read');
  const usersGroup = page.locator('.perm-group').nth(1);
  await expect(usersGroup.locator('.perm-head')).toContainText('Google users');
  await expect(usersGroup.locator('.perm-head .count')).toHaveText('1 of 6');
  await expect(
    usersGroup.locator('.perm', { hasText: 'User Export' }).locator('.why'),
  ).toHaveText('Export, Reports · Includes User Read');
  await expect(
    usersGroup
      .locator('.perm', { hasText: 'User Bulk Actions' })
      .locator('.why'),
  ).toHaveText('Includes User Read');
  await expect(
    usersGroup
      .locator('.perm', { hasText: 'User Schema Manage' })
      .locator('.why'),
  ).toContainText('Applies to the whole domain');
  await expect(
    usersGroup
      .locator('.perm')
      .filter({ has: page.locator('.name', { hasText: /^User Read$/ }) })
      .locator('.why'),
  ).toHaveCount(0);
  approx((await boxOf(page, '.name-row')).y, 172, 'name row y');
  approx((await boxOf(page, '.perm-groups')).y, 282, 'panels y');
  approx((await boxOf(page, '.dlg-actions')).y, 811, 'actions y');
  const save = await boxOf(page, '.dlg-actions button:last-of-type');
  approx(save.x + save.width, 1256, 'save right');
  await page.keyboard.press('Escape');
  await expect(dialogOf(page)).toHaveCount(0);

  await page.goto('/access/assignments');
  await expect(
    page.getByRole('table', { name: 'Access assignments', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Create access assignment' }).click();
  await expect(dialogOf(page)).toBeVisible();
  const small = await boxOf(page, '[role="dialog"]');
  approx(small.width, 480, 'assignment dialog width');
  const stack = await boxOf(page, '.stack');
  approx(stack.y - small.y, 72, 'stack offset');
  approx(
    (await boxOf(page, '.stack .mat-mdc-form-field')).y - stack.y,
    6,
    'field offset',
  );
});

test('B1: the assignment dialog closes, traps focus, and saves', async ({
  page,
}) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date('2026-11-30T14:46:00Z'));
  await page.goto('/access/assignments');
  const opener = page.getByRole('button', { name: 'Create access assignment' });
  await expect(opener).toBeVisible();
  await opener.click();
  await expect(dialog(page)).toBeVisible();

  for (let index = 0; index < 16; index += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() =>
      Boolean(
        document
          .querySelector('[role="dialog"]')
          ?.contains(document.activeElement),
      ),
    );
    expect(inside, `Tab ${index + 1}`).toBe(true);
  }

  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
  await page.getByRole('option', { name: 'it.park@example.org' }).click();
  await dialog(page).getByRole('combobox', { name: 'Role' }).click();
  await page.getByRole('option', { name: 'Tech Lead' }).click();
  await dialog(page)
    .getByRole('combobox', { name: 'OrgUnit collection' })
    .click();
  await page.getByRole('option', { name: 'North Cluster' }).click();
  await dialog(page)
    .getByRole('button', { name: 'Create access assignment' })
    .click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(
    page
      .getByRole('row', { name: /it.park@example.org/ })
      .filter({ hasText: 'North Cluster' }),
  ).toHaveCount(1);
  await expect(opener).toBeFocused();
});

test('B3: each write sends one request with its body', async ({ page }) => {
  const state = await openRoles(page);
  await page.locator('#create-role-toolbar').click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByLabel('Role name').fill('Walk Technician');
  await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
  await dialog(page).getByRole('checkbox', { name: 'User Read' }).click();
  await dialog(page).getByRole('button', { name: 'Save role' }).click();
  await expect(
    page.getByRole('button', { name: 'Open role Walk Technician' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Open role Walk Technician' }).click();
  await dialog(page).getByLabel('Role name').fill('Walk Technician II');
  await dialog(page).getByRole('checkbox', { name: 'Device Write' }).click();
  await dialog(page).getByRole('button', { name: 'Save role' }).click();
  await expect(
    page.getByRole('button', { name: 'Open role Walk Technician II' }),
  ).toBeVisible();

  await page
    .getByRole('button', { name: 'Open role Walk Technician II' })
    .click();
  await dialog(page).getByRole('button', { name: 'Delete role' }).click();
  await expect(
    page.getByRole('button', { name: 'Open role Walk Technician II' }),
  ).toHaveCount(0);

  await page.goto('/access/assignments');
  await page.getByRole('button', { name: 'Create access assignment' }).click();
  await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
  await page.getByRole('option', { name: 'it.park@example.org' }).click();
  await dialog(page).getByRole('combobox', { name: 'Role' }).click();
  await page.getByRole('option', { name: 'Tech Lead' }).click();
  await dialog(page)
    .getByRole('combobox', { name: 'OrgUnit collection' })
    .click();
  await page.getByRole('option', { name: 'North Cluster' }).click();
  await dialog(page)
    .getByRole('button', { name: 'Create access assignment' })
    .click();
  const created = page
    .getByRole('row', { name: /it.park@example.org/ })
    .filter({ hasText: 'North Cluster' });
  await expect(created).toHaveCount(1);
  await created
    .getByRole('button', {
      name: 'Remove access assignment of it.park@example.org',
    })
    .click();
  await expect(
    page
      .getByRole('row', { name: /it.park@example.org/ })
      .filter({ hasText: 'North Cluster' }),
  ).toHaveCount(0);

  const writes = state.writes;
  expect(writes.map((write) => write.path)).toEqual([
    '/api/access/roles',
    `/api/access/roles/${uuid(9)}`,
    `/api/access/roles/${uuid(9)}/delete`,
    '/api/access/assignments',
    `/api/access/assignments/${uuid(40)}/delete`,
  ]);
  expect(writes[0].body).toEqual({
    name: 'Walk Technician',
    permissions: ['devices:read', 'devices:write', 'users:read'],
  });
  expect(writes[1].body).toEqual({
    expectedRevision: 1,
    name: 'Walk Technician II',
    permissions: ['devices:read', 'users:read'],
  });
  expect(writes[2].body).toEqual({ expectedRevision: 2 });
  expect(writes[3].body).toEqual({
    principalId: uuid(11),
    roleId: uuid(4),
    collectionId: uuid(22),
  });
  expect(writes[4].body).toEqual({});
});

/** The box of a floating form label, its dialog, and the visible scrollport of the dialog body. */
async function floatingLabelInBody(page: Page, label: string) {
  return page.evaluate((text) => {
    const root = document.querySelector('[role="dialog"]') as HTMLElement;
    const dialogBox = root.getBoundingClientRect();
    const body = root.querySelector('.dlg-body') as HTMLElement;
    const target = [...body.querySelectorAll('mat-label')].find(
      (element) => element.textContent?.trim() === text,
    ) as HTMLElement | undefined;
    if (!target) throw new Error(`The dialog has no label ${text}.`);
    const labelBox = target.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    return {
      dialog: {
        width: dialogBox.width,
        height: dialogBox.height,
      },
      label: {
        x: labelBox.x,
        y: labelBox.y,
        width: labelBox.width,
        height: labelBox.height,
      },
      body: {
        x: bodyBox.x,
        y: bodyBox.y,
        width: bodyBox.width,
        height: bodyBox.height,
      },
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
    };
  }, label);
}

function expectLabelInsideBody(
  geometry: Awaited<ReturnType<typeof floatingLabelInBody>>,
) {
  expect(geometry.label.y).toBeGreaterThanOrEqual(geometry.body.y);
  expect(geometry.label.y + geometry.label.height).toBeLessThanOrEqual(
    geometry.body.y + geometry.body.height,
  );
  expect(geometry.label.x).toBeGreaterThanOrEqual(geometry.body.x);
  expect(geometry.label.x + geometry.label.width).toBeLessThanOrEqual(
    geometry.body.x + geometry.body.width,
  );
  expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight);
}

function expectDialogSize(
  geometry: Awaited<ReturnType<typeof floatingLabelInBody>>,
  width: number,
  height: number,
) {
  expect(geometry.dialog.width).toBe(width);
  expect(geometry.dialog.height).toBe(height);
}

for (const theme of ['light', 'dark'] as const) {
  test(`shows the floating role name label inside the dialog body in the ${theme} theme`, async ({
    page,
  }) => {
    await openRoles(page, { theme });
    await openBuildingTechnician(page);
    const roleEditor = await floatingLabelInBody(page, 'Role name');
    expectLabelInsideBody(roleEditor);
    expectDialogSize(roleEditor, 1120, 804);
    await shot(page, `role-name-label-${theme}`);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);

    await page.goto('/access/assignments');
    await expect(
      page.getByRole('table', { name: 'Access assignments', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Create access assignment' })
      .click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('combobox', { name: 'Platform user' }).click();
    await page.getByRole('option', { name: 'it.park@example.org' }).click();
    const twoFields = await floatingLabelInBody(page, 'Platform user');
    expectLabelInsideBody(twoFields);
    expectDialogSize(twoFields, 480, 291);
    await shot(page, `assignment-label-${theme}`);

    await dialog(page).getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Building Technician' }).click();
    await expect(
      dialog(page).getByRole('combobox', { name: 'OrgUnit collection' }),
    ).toBeVisible();
    await dialog(page)
      .getByRole('combobox', { name: 'OrgUnit collection' })
      .click();
    await page.getByRole('option', { name: 'Jones Middle' }).click();
    await expect(dialog(page).locator('mat-hint')).toContainText(
      'Jones Middle',
    );
    const threeFields = await floatingLabelInBody(page, 'Platform user');
    expectLabelInsideBody(threeFields);
    expectDialogSize(threeFields, 480, 375);
  });
}

async function roleNameInset(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('[role="dialog"]') as HTMLElement;
    const body = root.querySelector('.dlg-body') as HTMLElement;
    const label = [...body.querySelectorAll('mat-label')].find(
      (element) => element.textContent?.trim() === 'Role name',
    ) as HTMLElement | undefined;
    if (!label) throw new Error('No Role name label.');
    const labelBox = label.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    return {
      relativeTop: labelBox.top - bodyBox.top,
      bodyScrollTop: body.scrollTop,
      paddingTop: parseFloat(getComputedStyle(body).paddingTop),
      labelHeight: labelBox.height,
    };
  });
}

test.describe('S4-V1 F2 role name label inset', () => {
  for (const theme of ['light', 'dark'] as const)
    test(`F2 Role name label sits 3.25 px inside the narrow body in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      await openRoles(page, { theme });
      const opener = page.getByRole('button', {
        name: 'Open role Building Technician',
      });
      await opener.click();
      await expect(dialog(page)).toBeVisible();
      const input = dialog(page).getByLabel('Role name');
      await expect(input).toHaveValue('Building Technician');
      const before = await roleNameInset(page);
      expect(before.bodyScrollTop, 'body at top').toBe(0);
      expect(before.paddingTop, 'narrow body top padding').toBeCloseTo(4, 1);
      expect(
        Math.abs(before.relativeTop - 3.25),
        'label inset before focus',
      ).toBeLessThanOrEqual(0.05);
      expect(before.labelHeight, 'floating label height').toBeCloseTo(12, 1);

      await input.focus();
      const focused = await roleNameInset(page);
      expect(focused.bodyScrollTop, 'focused body at top').toBe(0);
      expect(
        Math.abs(focused.relativeTop - 3.25),
        'label inset during focus',
      ).toBeLessThanOrEqual(0.05);

      await page.keyboard.press('Escape');
      await expect(dialog(page)).toHaveCount(0);
      await expect(opener, 'opener restored after Escape').toBeFocused();
    });
});

interface NoteMetric {
  rectCount: number;
  whyHeight: number;
  whyAlign: string;
  lineHeight: string;
  firstLeft: number;
  firstCenterY: number;
  icon: {
    width: number;
    height: number;
    right: number;
    centerY: number;
  } | null;
}

async function roleNoteMetric(page: Page): Promise<NoteMetric> {
  return page.evaluate(() => {
    const root = document.querySelector('[role="dialog"]') as HTMLElement;
    const row = [...root.querySelectorAll<HTMLElement>('.perm')].find(
      (element) =>
        element.querySelector('.name')?.textContent?.trim() ===
        'User Schema Manage',
    );
    if (!row) throw new Error('No User Schema Manage row.');
    const why = row.querySelector<HTMLElement>('.why');
    if (!why) throw new Error('No User Schema Manage note.');
    const icon = why.querySelector<HTMLElement>('.material-symbols-outlined');
    const text = [...why.childNodes].find(
      (node) =>
        node.nodeType === Node.TEXT_NODE &&
        (node.textContent ?? '').trim().length > 0,
    );
    const range = document.createRange();
    range.selectNodeContents(text ?? why);
    const rects = [...range.getClientRects()].filter(
      (rect) => rect.width > 0 && rect.height > 0,
    );
    const first = rects[0];
    if (!first) throw new Error('No text line in User Schema Manage.');
    const whyBox = why.getBoundingClientRect();
    const iconBox = icon?.getBoundingClientRect();
    const style = getComputedStyle(why);
    return {
      rectCount: rects.length,
      whyHeight: whyBox.height,
      whyAlign: style.alignItems,
      lineHeight: style.lineHeight,
      firstLeft: first.left,
      firstCenterY: (first.top + first.bottom) / 2,
      icon: iconBox
        ? {
            width: iconBox.width,
            height: iconBox.height,
            right: iconBox.right,
            centerY: (iconBox.top + iconBox.bottom) / 2,
          }
        : null,
    };
  });
}

test.describe('S4-V1 F3 role note globe alignment', () => {
  for (const theme of ['light', 'dark'] as const)
    test(`F3 wrapped role note globe stays on the first line in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 768, height: 650 });
      await openRoles(page, { theme });
      await openBuildingTechnician(page);
      const wrapped = await roleNoteMetric(page);
      expect(wrapped.rectCount, 'wrapped note lines').toBeGreaterThanOrEqual(2);
      expect(wrapped.icon, 'globe icon exists').not.toBeNull();
      expect(wrapped.icon!.width, 'globe width').toBeCloseTo(16, 1);
      expect(wrapped.icon!.height, 'globe height').toBeCloseTo(16, 1);
      expect(
        Math.abs(wrapped.icon!.centerY - wrapped.firstCenterY),
        'globe center against first line',
      ).toBeLessThanOrEqual(1);
      expect(
        wrapped.firstLeft - wrapped.icon!.right,
        'horizontal gap',
      ).toBeCloseTo(4, 1);
      expect(wrapped.whyHeight, 'two-line note height').toBeCloseTo(32, 1);
      expect(wrapped.whyAlign, 'note alignment').toBe('flex-start');
      expect(wrapped.lineHeight, 'note line height').toBe('16px');

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(100);
      const single = await roleNoteMetric(page);
      expect(single.rectCount, 'one-line note lines').toBe(1);
      expect(single.whyHeight, 'one-line note height').toBeCloseTo(16, 1);
      expect(single.icon, 'one-line globe exists').not.toBeNull();
      expect(single.icon!.width, 'one-line globe width').toBeCloseTo(16, 1);
      expect(single.icon!.height, 'one-line globe height').toBeCloseTo(16, 1);
      expect(
        Math.abs(single.icon!.centerY - single.firstCenterY),
        'one-line globe center',
      ).toBeLessThanOrEqual(1);
      expect(
        single.firstLeft - single.icon!.right,
        'one-line horizontal gap',
      ).toBeCloseTo(4, 1);
    });
});

test.describe('S4-V1 F5 Role editor focus rings and labels', () => {
  test.describe.configure({ timeout: 120_000 });
  for (const size of [
    { width: 1440, height: 900 },
    { width: 768, height: 650 },
  ])
    for (const theme of ['light', 'dark'] as const)
      test(`F5 Role 18 controls at ${size.width}x${size.height} ${theme}`, async ({
        page,
      }) => {
        await page.setViewportSize(size);
        await openRoles(page, { theme });
        await openBuildingTechnician(page);
        const editor = dialog(page);
        await editor.locator('#role-editor-title').focus();
        const seen: {
          kind: string;
          name: string;
          checked: boolean | null;
          disabled: boolean;
        }[] = [];
        let toggled = false;
        let roleControl = false;
        for (let press = 0; press < 80; press += 1) {
          await page.keyboard.press('Tab');
          const active = await page.evaluate(() => {
            const element = document.activeElement as HTMLElement | null;
            return element
              ? {
                  tag: element.tagName,
                  type: element.getAttribute('type') ?? '',
                }
              : { tag: '', type: '' };
          });
          if (
            active.tag === 'INPUT' &&
            !['checkbox', 'radio'].includes(active.type)
          )
            continue;
          const result = await expectFocusIndicator(page);
          seen.push({
            kind: result.kind,
            name: result.name,
            checked: result.checked,
            disabled: result.disabled,
          });
          if (
            !roleControl &&
            result.kind === 'checkbox' &&
            result.label &&
            !result.disabled
          ) {
            roleControl = true;
            // Control: recoloring the measured permission name to its fill makes the
            // contrast 1:1. The settled read must fail on label contrast, not its ring.
            const style = await page.addStyleTag({
              content: `.dlg .perm .name { color: ${result.label.fill} !important; }`,
            });
            const recolored = await focusResult(page);
            expect(recolored.name, 'Role control focused permission').toBe(
              result.name,
            );
            expect(recolored.ring.style, 'Role control ring style').toBe(
              'solid',
            );
            expect(
              recolored.ring.contrast,
              'Role control ring contrast',
            ).toBeGreaterThanOrEqual(3);
            expect(
              recolored.label?.contrast ?? 99,
              'Role control label contrast against its fill',
            ).toBeLessThan(4.5);
            let rejected = '';
            try {
              await expectFocusIndicator(page);
            } catch (error) {
              rejected = error instanceof Error ? error.message : String(error);
            }
            expect(
              rejected,
              'Role control rejected for its label contrast',
            ).toContain('label contrast');
            await style.evaluate((node) => node.remove());
          }
          if (
            result.kind === 'checkbox' &&
            !toggled &&
            !result.checked &&
            !result.disabled
          ) {
            toggled = true;
            await page.keyboard.press('Space');
            await page.waitForTimeout(60);
            const after = await expectFocusIndicator(page);
            expect(after.checked, 'toggled checkbox').toBe(true);
            seen.push({
              kind: after.kind,
              name: after.name,
              checked: after.checked,
              disabled: after.disabled,
            });
            continue;
          }
          if (result.name === 'Save role') {
            expect(result.disabled, 'Save role enabled').toBe(false);
            break;
          }
        }
        for (const required of ['Roles help', 'Close', 'Cancel', 'Save role'])
          expect(
            seen.some((entry) => entry.name === required),
            `Role ${theme} focus reaches ${required}`,
          ).toBe(true);
        expect(
          seen.some(
            (entry) => entry.kind === 'checkbox' && entry.checked === true,
          ),
          'Role checked box',
        ).toBe(true);
        expect(
          seen.some(
            (entry) => entry.kind === 'checkbox' && entry.checked === false,
          ),
          'Role unchecked box',
        ).toBe(true);
      });
});
