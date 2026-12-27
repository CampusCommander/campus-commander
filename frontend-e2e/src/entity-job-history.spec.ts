import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams } from './live-streams';

/**
 * Audit card 16: the Job history section and Create report on the device page and the user page
 * (mockup states 06 to 08, the user page section, and guards G1, G4, G5, and G6).
 */
test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
const observedAt = '2026-12-19T15:45:00.000Z';
const deviceA = 'device-route-a';
const serialA = '5CDHZNHYAH';
const deviceB = 'device-route-b';
const serialB = '5CDTF8NTNS';
const userA = '110000000000000000001';
const shotsDir =
  process.env['C16_SHOTS'] ?? path.join(process.cwd(), 'dist/c16-shots');

test.beforeAll(() => mkdirSync(shotsDir, { recursive: true }));

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
const lee = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Lee Tran',
};

const uuid = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

/** Unique per display ID: the three-letter prefix and the sequence number both contribute. */
const displayNumber = (displayId: string) => {
  const prefix = [...displayId.slice(0, 3)].reduce(
    (value, letter) => value * 26 + letter.charCodeAt(0) - 64,
    0,
  );
  return prefix * 1000 + Number(displayId.slice(-3));
};

type RowOwner = typeof admin | typeof lee | null;

interface RowFields {
  at: string;
  entityType?: 'device' | 'user';
  scope?: {
    kind: 'devices' | 'all-devices' | 'rows';
    deviceCount: number | null;
  };
  succeeded?: number;
  failed?: number;
  owner?: RowOwner;
  schedule?: string | null;
  trigger?: 'start' | 'schedule';
  status?: string;
  entityOutcome: 'succeeded' | 'failed';
}

const jobRow = (displayId: string, action: string, fields: RowFields) => {
  const key = displayNumber(displayId);
  return {
    kind: 'job',
    id: uuid(key),
    at: fields.at,
    jobId: uuid(20_000_000 + key),
    displayId,
    type: action,
    number: 1,
    action,
    entityType: fields.entityType ?? 'device',
    scope: fields.scope ?? { kind: 'devices', deviceCount: 3 },
    trigger: fields.trigger ?? 'start',
    owner: fields.owner ?? admin,
    schedule: fields.schedule ? { displayId: fields.schedule } : null,
    status: fields.status ?? 'completed',
    succeeded: fields.succeeded ?? 3,
    failed: fields.failed ?? 0,
    unknown: 0,
    expired: 0,
    skipped: 0,
    cancelled: 0,
    entityOutcome: fields.entityOutcome,
  };
};

/** State 06: the five jobs of the mockup scenario, newest first. */
const history06 = [
  jobRow('UPD-001', 'update-device-annotations', {
    at: '2026-12-19T15:42:00.000Z',
    scope: { kind: 'devices', deviceCount: 3 },
    succeeded: 2,
    failed: 1,
    owner: admin,
    status: 'completed-with-errors',
    entityOutcome: 'failed',
  }),
  jobRow('CMD-002', 'reboot-devices', {
    at: '2026-12-19T14:40:00.000Z',
    scope: { kind: 'devices', deviceCount: 3 },
    succeeded: 3,
    failed: 0,
    owner: lee,
    schedule: 'SCH-003',
    trigger: 'schedule',
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
  jobRow('CMD-001', 'reboot-devices', {
    at: '2026-12-19T08:22:00.000Z',
    scope: { kind: 'devices', deviceCount: 20 },
    succeeded: 19,
    failed: 1,
    owner: admin,
    status: 'completed-with-errors',
    entityOutcome: 'succeeded',
  }),
  jobRow('STS-002', 'reenable-devices', {
    at: '2026-12-19T00:35:00.000Z',
    scope: { kind: 'devices', deviceCount: 5 },
    succeeded: 5,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
  jobRow('STS-001', 'disable-devices', {
    at: '2026-12-19T00:35:00.000Z',
    scope: { kind: 'devices', deviceCount: 5 },
    succeeded: 5,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
];

const leeHistory = [
  jobRow('REF-099', 'refresh-inventory', {
    at: '2026-12-19T15:40:00.000Z',
    scope: { kind: 'devices', deviceCount: 1 },
    succeeded: 1,
    failed: 0,
    owner: lee,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
];

/** Five user jobs for the user page section (no PNG draws the user page). */
const userHistory = [
  jobRow('UAT-001', 'set-attributes', {
    at: '2026-12-19T15:42:00.000Z',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 10 },
    succeeded: 10,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'failed',
  }),
  jobRow('UAT-002', 'set-attributes', {
    at: '2026-12-19T14:40:00.000Z',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 4 },
    succeeded: 4,
    failed: 0,
    owner: lee,
    schedule: 'SCH-004',
    trigger: 'schedule',
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
  jobRow('UAT-003', 'edit-category', {
    at: '2026-12-19T08:22:00.000Z',
    entityType: 'user',
    scope: { kind: 'all-devices', deviceCount: null },
    succeeded: 1,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
  jobRow('UAT-004', 'create-category', {
    at: '2026-12-19T00:35:00.000Z',
    entityType: 'user',
    scope: { kind: 'all-devices', deviceCount: null },
    succeeded: 1,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
  jobRow('UAT-005', 'delete-category', {
    at: '2026-12-19T00:35:00.000Z',
    entityType: 'user',
    scope: { kind: 'all-devices', deviceCount: null },
    succeeded: 1,
    failed: 0,
    owner: admin,
    status: 'completed',
    entityOutcome: 'succeeded',
  }),
];

/** 25 jobs for the R9 cap test on the device page and the user page. */
function manyJobs(entityType: 'device' | 'user'): ReturnType<typeof jobRow>[] {
  const count = 25;
  return Array.from({ length: count }, (_, index) => {
    const id = `${entityType === 'device' ? 'REF' : 'UAT'}-${String(20 + index).padStart(3, '0')}`;
    const at = new Date(
      Date.parse('2026-12-19T07:00:00.000Z') - index * 60_000,
    ).toISOString();
    return jobRow(
      id,
      entityType === 'device' ? 'refresh-inventory' : 'set-attributes',
      {
        at,
        entityType,
        scope:
          entityType === 'device'
            ? { kind: 'devices', deviceCount: 20 }
            : { kind: 'rows', deviceCount: 2 },
        succeeded: 2,
        failed: 0,
        owner: admin,
        status: 'completed',
        entityOutcome: 'succeeded',
      },
    );
  });
}

const deviceDetail = (
  deviceId: string,
  serialNumber: string,
  assetTag: string,
  lastContact: string,
) => ({
  deviceId,
  serialNumber,
  model: 'HP Chromebook 11 G5 EE',
  assetTag,
  orgUnitPath: '/Chrome Devices/Keller High School/One to One',
  lastContact,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: { status: 'no-report' },
  lastEntitySync: '2026-12-19T08:10:00.000Z',
  stale: false,
  removedAt: null,
  batteryReports: [],
});

const userDetail = {
  userId: userA,
  primaryEmail: 'amara.okafor@example.org',
  orgUnitPath: '/Students/High School',
  givenName: 'Amara',
  familyName: 'Okafor',
  fullName: 'Amara Okafor',
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: '2026-12-18T11:45:00.000Z',
  creationTime: '2023-08-14T16:00:00.000Z',
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: '2026-12-19T08:10:00.000Z',
  stale: false,
  recordVersion: 1,
  removedAt: null,
};

const emptyCategories = {
  categories: [],
  limits: {
    categories: 0,
    categoryLimit: 50,
    attributes: 0,
    attributeLimit: 100,
  },
  observedAt,
};

const tallUserDetail = {
  ...userDetail,
  customSchemas: {
    Student: {
      student_id: '204518',
      grade_level: '10',
      graduation_year: '2029',
      homeroom: '214',
      programs: [{ value: 'Gifted' }, { value: 'Band' }],
    },
    Staff: {
      building: 'Keller High School',
      department: 'Mathematics',
      role: 'Teacher',
      start_year: '2019',
    },
    Device: {
      take_home: true,
      model: 'HP Chromebook 11 G5 EE',
      asset_tag: 'CB725621',
      notes: 'Assigned for the 2026 school year with a protective case.',
    },
  },
};

const attributeField = (
  schemaName: string,
  fieldName: string,
  displayName: string,
  multiValued = false,
) => ({
  fieldId: `${schemaName}.${fieldName}`,
  fieldName,
  displayName,
  fieldType: 'STRING',
  multiValued,
  indexed: true,
  readAccessType: 'ALL_DOMAIN_USERS',
  numericIndexingSpec: null,
  holders: 1,
});

const attributeCategory = (
  schemaName: string,
  displayName: string,
  fields: ReturnType<typeof attributeField>[],
) => ({
  schemaId: `schema-${schemaName.toLowerCase()}`,
  schemaName,
  displayName,
  etag: `"${schemaName.toLowerCase()}-etag"`,
  fields,
  holders: 1,
  readAt: '2026-12-19T08:10:00.000Z',
});

const tallCategories = {
  categories: [
    attributeCategory('Student', 'Student information', [
      attributeField('Student', 'student_id', 'Student ID'),
      attributeField('Student', 'grade_level', 'Grade level'),
      attributeField('Student', 'graduation_year', 'Graduation year'),
      attributeField('Student', 'homeroom', 'Homeroom'),
      attributeField('Student', 'programs', 'Programs', true),
    ]),
    attributeCategory('Staff', 'Staff information', [
      attributeField('Staff', 'building', 'Building'),
      attributeField('Staff', 'department', 'Department'),
      attributeField('Staff', 'role', 'Role'),
      attributeField('Staff', 'start_year', 'Start year'),
    ]),
    attributeCategory('Device', 'Device program', [
      attributeField('Device', 'take_home', 'Take-home approved'),
      attributeField('Device', 'model', 'Model'),
      attributeField('Device', 'asset_tag', 'Asset tag'),
      attributeField('Device', 'notes', 'Notes'),
    ]),
  ],
  limits: {
    categories: 3,
    categoryLimit: 50,
    attributes: 13,
    attributeLimit: 100,
  },
  observedAt,
};

const reportJobDetail = {
  jobId: uuid(9000),
  displayId: 'RPT-001',
  revision: 1,
  action: 'report-changes',
  status: 'accepted',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 5 },
  requestedBy: { id: admin.principalId, displayName: admin.displayName },
  createdAt: '2026-12-19T15:45:00.000Z',
  startedAt: null as string | null,
  finishedAt: null as string | null,
  progress: {
    total: 5,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 5,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: uuid(7001),
  latestActivity: {
    at: '2026-12-19T15:45:00.000Z',
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
};

type GrantOption =
  | { action: 'audit:read'; scope: { kind: 'platform' } }
  | { action: string; scope: { kind: 'district'; customerId: string } };

const auditReader: GrantOption = {
  action: 'audit:read',
  scope: { kind: 'platform' },
};

const allGrants: GrantOption[] = [
  auditReader,
  { action: 'devices:read', scope: { kind: 'platform' } },
  { action: 'devices:write', scope: { kind: 'platform' } },
  { action: 'devices:bulk-actions', scope: { kind: 'platform' } },
  { action: 'users:read', scope: { kind: 'platform' } },
  { action: 'users:write', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'platform' } },
];

/** One held Audit records answer; the fixture selects the answer when the request arrives. */
interface RecordsHold {
  match: (url: URL, identity: 'admin' | 'lee') => boolean;
  entered: () => void;
  hold: Promise<void>;
  status: number;
}

interface MockState {
  identity: 'admin' | 'lee';
  grants: GrantOption[];
  delay: number;
  recordsRequests: string[];
  recordsHold: RecordsHold | null;
  deviceANextCursor: string | null;
  reportPosts: { path: string; body: unknown }[];
  reportStatus: number;
  deviceARows: unknown[];
  deviceBRows: unknown[];
  userRows: unknown[];
  userDetail: typeof userDetail;
  userCategories: unknown;
}

async function signIn(
  page: Page,
  options: { grants?: GrantOption[]; delay?: number } = {},
): Promise<MockState> {
  await page.clock.setFixedTime(new Date(observedAt));
  await installLiveStreams(page);
  const state: MockState = {
    identity: 'admin',
    grants: options.grants ?? allGrants,
    delay: options.delay ?? 0,
    recordsRequests: [],
    recordsHold: null,
    deviceANextCursor: null,
    reportPosts: [],
    reportStatus: 201,
    deviceARows: history06,
    deviceBRows: [],
    userRows: userHistory,
    userDetail,
    userCategories: emptyCategories,
  };
  const syncDevice = {
    sync: {
      customerId,
      generation: 1,
      status: 'ready',
      observedAt,
      deviceCount: 2,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
  };
  const syncUser = {
    sync: {
      customerId,
      generation: 1,
      status: 'ready',
      observedAt,
      userCount: 1,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();
    if (pathname === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (pathname === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: state.identity === 'lee' ? lee.principalId : admin.principalId,
            displayName:
              state.identity === 'lee' ? lee.displayName : admin.displayName,
            permissionVersion: 1,
            permissions: [],
            grants: state.grants,
            assetCoverage: state.grants
              .filter((grant) =>
                [
                  'devices:read',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (pathname === '/api/audit/records') {
      state.recordsRequests.push(url.toString());
      const identity = state.identity;
      const hold = state.recordsHold?.match(url, identity)
        ? state.recordsHold
        : null;
      const answer = (
        rows: unknown[],
        matching = rows.length,
        nextCursor: string | null = null,
      ) => ({
        rows,
        matching,
        nextCursor,
        observedAt,
      });
      // The fixture answer binds to the identity that issued the request before any wait.
      let status = 200;
      let payload: unknown = answer([]);
      if (hold && hold.status !== 200) {
        status = hold.status;
        payload = { reason: hold.status === 403 ? 'forbidden' : 'failed' };
      } else if (identity === 'lee') {
        payload = answer(leeHistory);
      } else {
        const entityType = url.searchParams.get('entityType');
        const entityId = url.searchParams.get('entityId');
        if (entityType === 'device' && entityId === deviceA)
          payload = answer(
            state.deviceARows,
            state.deviceARows.length,
            state.deviceANextCursor,
          );
        else if (entityType === 'device' && entityId === deviceB)
          payload = answer(state.deviceBRows);
        else if (entityType === 'user' && entityId === userA)
          payload = answer(state.userRows);
      }
      if (hold) {
        hold.entered();
        await hold.hold;
      } else if (state.delay > 0)
        await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (status !== 200) return route.fulfill({ status, json: payload });
      return route.fulfill({ json: payload });
    }
    if (pathname === '/api/audit/reports' && method === 'POST') {
      const body = request.postDataJSON();
      state.reportPosts.push({ path: pathname, body });
      if (state.reportStatus !== 201)
        return route.fulfill({
          status: state.reportStatus,
          json: { reason: 'no-history' },
        });
      return route.fulfill({
        status: 201,
        json: { jobId: uuid(9000), displayId: 'RPT-001' },
      });
    }
    if (pathname === '/api/devices/sync')
      return route.fulfill({ json: syncDevice });
    if (pathname === `/api/devices/${deviceA}`)
      return route.fulfill({
        json: {
          device: deviceDetail(
            deviceA,
            serialA,
            'CB725621',
            '2026-12-19T13:45:00.000Z',
          ),
        },
      });
    if (pathname === `/api/devices/${deviceB}`)
      return route.fulfill({
        json: {
          device: deviceDetail(
            deviceB,
            serialB,
            'CB616902',
            '2026-12-19T10:45:00.000Z',
          ),
        },
      });
    if (pathname === '/api/users/sync')
      return route.fulfill({ json: syncUser });
    if (pathname === '/api/users/attribute-categories')
      return route.fulfill({ json: state.userCategories });
    if (pathname === `/api/users/${userA}`)
      return route.fulfill({ json: { user: state.userDetail } });
    if (pathname === `/api/users/${userA}/account-actions`)
      return route.fulfill({ json: { actions: [] } });
    if (pathname === '/api/jobs/RPT-001')
      return route.fulfill({ json: reportJobDetail });
    if (pathname === '/api/jobs/RPT-001/operations')
      return route.fulfill({ json: { operations: [], nextCursor: null } });
    if (pathname === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    if (pathname === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (pathname === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (pathname === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (pathname === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() ?? {} });
    return route.fulfill({ json: {} });
  });
  return state;
}

const history = (page: Page): Locator => page.locator('app-entity-job-history');

async function openDevice(page: Page, deviceId = deviceA) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/devices/${deviceId}`);
  await page.evaluate(() => document.fonts.ready);
  await expect(
    page.getByRole('heading', {
      name: deviceId === deviceA ? serialA : serialB,
      exact: true,
    }),
  ).toBeVisible();
}

async function openUser(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/users/${userA}`);
  await page.evaluate(() => document.fonts.ready);
  await expect(
    page.getByRole('heading', { name: 'Amara Okafor', exact: true }),
  ).toBeVisible();
}

async function screenshot(page: Page, name: string, fullPage = true) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(shotsDir, name), fullPage });
}

async function css(
  page: Page,
  selector: string,
  properties: string[],
): Promise<Record<string, string>> {
  return page
    .locator(selector)
    .first()
    .evaluate((element, properties) => {
      const style = getComputedStyle(element);
      return Object.fromEntries(
        properties.map((property) => [
          property,
          style.getPropertyValue(property),
        ]),
      );
    }, properties);
}

async function box(page: Page, selector: string) {
  const rect = await page.locator(selector).first().boundingBox();
  if (!rect) throw new Error(`no bounding box for ${selector}`);
  return rect;
}

/** R1: rendered owner line and schedule line boxes of one history row. */
async function schedulePlacement(page: Page, rowIndex: number) {
  const row = history(page).locator('tbody tr').nth(rowIndex);
  const owner = await row.locator('td:nth-child(2) .owner-line').boundingBox();
  const line = row.locator('td:nth-child(2) .schedule-line');
  const schedule = await line.boundingBox();
  const style = await line.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { display: computed.display, gap: computed.gap };
  });
  if (!owner || !schedule)
    throw new Error('no owner line or schedule line in the row');
  return { owner, schedule, style };
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.getByRole('button', { name: 'Choose theme' }).click();
  await page
    .getByRole('menuitem', {
      name: theme === 'dark' ? 'Use dark theme' : 'Use light theme',
    })
    .click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.locator('.mat-mdc-menu-panel')).toBeHidden();
}

test('state 06: shows the device Job history with five jobs, its requests, and the grid metrics', async ({
  page,
}) => {
  const state = await signIn(page);
  await openDevice(page);
  await expect(
    history(page).getByRole('heading', { name: 'Job history', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();

  // G2: source=jobs, entity type device, and the route device ID, never the serial number.
  const url = new URL(state.recordsRequests[0]);
  expect(url.pathname).toBe('/api/audit/records');
  expect(url.searchParams.get('source')).toBe('jobs');
  expect(url.searchParams.get('entityType')).toBe('device');
  expect(url.searchParams.get('entityId')).toBe(deviceA);
  expect(url.searchParams.get('limit')).toBe('50');
  expect(url.toString()).not.toContain(serialA);

  await expect(
    history(page).getByText('Jobs that targeted 5CDHZNHYAH, newest first'),
  ).toHaveCount(1);
  await expect(history(page).locator('thead th')).toHaveText([
    'Job',
    'Requested by',
    'Outcome',
    'When',
  ]);
  await expect(history(page).locator('thead th:nth-child(4)')).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  const rows = history(page).locator('tbody tr');
  await expect(rows).toHaveCount(5);
  await expect(rows.locator('.job-id')).toHaveText([
    'UPD-001',
    'CMD-002',
    'CMD-001',
    'STS-002',
    'STS-001',
  ]);
  await expect(rows.locator('.status-chip')).toHaveText([
    'Failed',
    'Succeeded',
    'Succeeded',
    'Succeeded',
    'Succeeded',
  ]);
  await expect(rows.nth(0).locator('td:nth-child(2)')).toHaveText(
    'Review administrator',
  );
  await expect(rows.nth(1).locator('td:nth-child(2)')).toContainText(
    'Lee Tran',
  );
  await expect(rows.nth(1).locator('td:nth-child(2)')).toContainText(
    'Schedule SCH-003',
  );
  await expect(rows.nth(1).locator('.schedule-line a')).toHaveAttribute(
    'href',
    '/jobs/schedules/SCH-003',
  );
  // R1: the schedule is a secondary line beneath the owner, still inline-flex with a 4 px gap.
  const placement06 = await schedulePlacement(page, 1);
  expect(placement06.style).toEqual({ display: 'inline-flex', gap: '4px' });
  expect(placement06.schedule.y).toBeGreaterThanOrEqual(
    placement06.owner.y + placement06.owner.height - 0.5,
  );
  expect(
    placement06.schedule.y - (placement06.owner.y + placement06.owner.height),
  ).toBeLessThanOrEqual(6);
  expect(Math.abs(placement06.schedule.x - placement06.owner.x)).toBeLessThan(
    0.6,
  );
  await expect(rows.nth(0).locator('.job-text .line')).toHaveText(
    'Update device annotations',
  );
  await expect(rows.nth(0).locator('td:nth-child(4)')).toHaveText(
    'Dec 19, 10:42 AM',
  );
  await expect(rows.nth(1).locator('td:nth-child(4)')).toHaveText(
    'Dec 19, 9:40 AM',
  );
  await expect(rows.nth(2).locator('td:nth-child(4)')).toHaveText(
    'Dec 19, 3:22 AM',
  );
  await expect(rows.nth(3).locator('td:nth-child(4)')).toHaveText(
    'Dec 18, 7:35 PM',
  );
  await expect(rows.nth(0).locator('.details')).toHaveAttribute(
    'aria-label',
    'Open details for job UPD-001',
  );
  await expect(rows.nth(0).locator('.details')).toHaveAttribute(
    'href',
    '/jobs/UPD-001',
  );

  await expect(history(page).locator('.footer-count')).toHaveText('5 jobs');
  await expect(history(page).locator('.footer-rows')).toHaveText(
    'Rows 1–5 of 5',
  );
  await expect(
    history(page).getByRole('button', { name: 'Previous page' }),
  ).toBeDisabled();
  await expect(
    history(page).getByRole('button', { name: 'Next page' }),
  ).toBeDisabled();
  const create = history(page).getByRole('button', { name: 'Create report' });
  await expect(create).toBeEnabled();

  // R10: the section gap, the heading row, and the Create report button.
  expect(
    await css(page, 'app-entity-job-history .history', [
      'display',
      'flex-direction',
      'gap',
      'margin-top',
      'min-width',
    ]),
  ).toEqual({
    display: 'flex',
    'flex-direction': 'column',
    gap: '12px',
    'margin-top': '16px',
    'min-width': '0px',
  });
  expect(
    await css(page, 'app-entity-job-history .operations-head', [
      'display',
      'flex-wrap',
      'align-items',
      'justify-content',
      'gap',
    ]),
  ).toEqual({
    display: 'flex',
    'flex-wrap': 'wrap',
    'align-items': 'center',
    'justify-content': 'space-between',
    gap: '8px',
  });
  expect(
    await css(page, 'app-entity-job-history #job-history-title', [
      'margin-top',
      'margin-bottom',
      'font-size',
      'line-height',
      'font-weight',
    ]),
  ).toEqual({
    'margin-top': '0px',
    'margin-bottom': '0px',
    'font-size': '16px',
    'line-height': '24px',
    'font-weight': '500',
  });
  const createBox = await create.boundingBox();
  const regionBox = await box(page, 'app-entity-job-history .grid-region');
  expect(createBox?.height).toBe(40);
  expect(
    Math.abs(
      (createBox?.x ?? 0) +
        (createBox?.width ?? 0) -
        (regionBox.x + regionBox.width),
    ),
  ).toBeLessThan(0.6);

  // R8: the Jobs grid frame, header, cells, eye link, and cell gap.
  expect(
    await css(page, 'app-entity-job-history .grid-region', [
      'border-top-width',
      'border-radius',
      'overflow-x',
      'overflow-y',
    ]),
  ).toEqual({
    'border-top-width': '1px',
    'border-radius': '4px',
    'overflow-x': 'hidden',
    'overflow-y': 'hidden',
  });
  expect(
    await css(page, 'app-entity-job-history .history-table th', [
      'height',
      'padding-left',
      'padding-right',
      'font-size',
      'font-weight',
      'position',
      'top',
    ]),
  ).toEqual({
    height: '48px',
    'padding-left': '16px',
    'padding-right': '16px',
    'font-size': '12px',
    'font-weight': '500',
    position: 'sticky',
    top: '0px',
  });
  expect(
    await css(page, 'app-entity-job-history .history-table td', [
      'padding-top',
      'padding-bottom',
      'padding-left',
      'padding-right',
      'font-size',
      'vertical-align',
    ]),
  ).toEqual({
    'padding-top': '12px',
    'padding-bottom': '12px',
    'padding-left': '16px',
    'padding-right': '16px',
    'font-size': '14px',
    'vertical-align': 'middle',
  });
  expect(await css(page, 'app-entity-job-history .job-cell', ['gap'])).toEqual({
    gap: '12px',
  });
  expect(
    await css(page, 'app-entity-job-history .details', ['width', 'height']),
  ).toEqual({ width: '40px', height: '40px' });
  // R5: the eye glyph sits 20 px before the job ID (40 px link plus 12 px gap).
  const glyphBox = await box(
    page,
    'app-entity-job-history .details .material-symbols-outlined',
  );
  const jobIdBox = await box(
    page,
    'app-entity-job-history .history-table tbody tr:nth-child(1) .job-id',
  );
  expect(
    Math.abs(jobIdBox.x - (glyphBox.x + glyphBox.width) - 20),
  ).toBeLessThan(0.6);

  // R5: the status dot is 8 px with an 8 px gap to the label; the schedule icon gap is 4 px.
  expect(
    await css(page, 'app-entity-job-history .status-chip.small', [
      'min-height',
      'font-size',
      'gap',
    ]),
  ).toEqual({ 'min-height': '24px', 'font-size': '12px', gap: '8px' });
  expect(
    await css(page, 'app-entity-job-history .status-chip.small .dot', [
      'width',
      'height',
    ]),
  ).toEqual({ width: '8px', height: '8px' });
  expect(
    await css(page, 'app-entity-job-history .schedule-line', ['gap']),
  ).toEqual({ gap: '4px' });

  // R10: the Jobs grid footer.
  expect(
    await css(page, 'app-entity-job-history .grid-footer', [
      'min-height',
      'padding-top',
      'padding-bottom',
      'padding-left',
      'padding-right',
      'border-top-width',
    ]),
  ).toEqual({
    'min-height': '56px',
    'padding-top': '8px',
    'padding-bottom': '8px',
    'padding-left': '16px',
    'padding-right': '16px',
    'border-top-width': '1px',
  });
  expect(
    await css(page, 'app-entity-job-history .footer-paging', ['gap']),
  ).toEqual({ gap: '8px' });
  expect(
    await css(page, 'app-entity-job-history .footer-rows', ['margin-right']),
  ).toEqual({ 'margin-right': '8px' });
  expect(
    await css(page, 'app-entity-job-history .page-button', ['width', 'height']),
  ).toEqual({ width: '40px', height: '40px' });

  // R12: the device page header, cards, and action buttons are unchanged.
  expect(
    await css(page, '.device-detail .actions', [
      'gap',
      'margin-top',
      'margin-bottom',
    ]),
  ).toEqual({ gap: '8px', 'margin-top': '16px', 'margin-bottom': '16px' });
  for (const name of ['Back to devices', 'Update device', 'Next device']) {
    const control = page
      .getByRole('button', { name })
      .or(page.getByRole('link', { name }));
    expect((await control.first().boundingBox())?.height).toBe(40);
  }
  expect(await css(page, '.device-detail .detail-layout', ['gap'])).toEqual({
    gap: '16px',
  });
  const layoutBox = await box(page, '.device-detail .detail-layout');
  const sectionBox = await box(page, 'app-entity-job-history');
  expect(
    Math.abs(sectionBox.y - (layoutBox.y + layoutBox.height) - 16),
  ).toBeLessThan(0.6);

  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await screenshot(page, '06-device-history-light.png');
});

test('state 07: shows the device empty history with no footer and a disabled Create report', async ({
  page,
}) => {
  await signIn(page);
  await openDevice(page, deviceB);
  const section = history(page);
  await expect(
    section.getByRole('heading', { name: 'Job history', exact: true }),
  ).toBeVisible();
  await expect(
    section.getByRole('heading', { name: 'No jobs yet', exact: true }),
  ).toBeVisible();
  await expect(
    section.getByText(
      'This list shows Campus Commander jobs only. Other changes to this device are not listed.',
    ),
  ).toBeVisible();
  await expect(section.locator('.grid-footer')).toHaveCount(0);
  await expect(
    section.getByRole('button', { name: 'Create report' }),
  ).toBeDisabled();

  // R9/R14: the empty state keeps the drawn 146.5 px height and the grid-message metrics.
  const region = await box(page, 'app-entity-job-history .grid-region');
  expect(region.height).toBeCloseTo(146.5, 1);
  expect(
    await css(page, 'app-entity-job-history .grid-message', [
      'padding-top',
      'padding-left',
    ]),
  ).toEqual({ 'padding-top': '16px', 'padding-left': '16px' });
  expect(
    await css(page, 'app-entity-job-history .grid-message h2', [
      'margin-top',
      'margin-bottom',
      'font-size',
      'font-weight',
      'line-height',
    ]),
  ).toEqual({
    'margin-top': '0px',
    'margin-bottom': '8px',
    'font-size': '16px',
    'font-weight': '500',
    'line-height': '24px',
  });
  expect(
    await css(page, 'app-entity-job-history .grid-message p', [
      'margin-top',
      'margin-bottom',
    ]),
  ).toEqual({ 'margin-top': '0px', 'margin-bottom': '12px' });
  expect(
    (await css(page, 'app-entity-job-history .grid-message p', ['color']))[
      'color'
    ],
  ).toBe((await css(page, '.device-detail .secondary', ['color']))['color']);
  await screenshot(page, '07-device-no-history-light.png');
});

test('state 08: opens the report receipt, traps no stepper, and returns focus on Done', async ({
  page,
}) => {
  const state = await signIn(page);
  await openDevice(page);
  const section = history(page);
  await expect(section.getByText('UPD-001')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));

  // G3: two fast clicks send one POST.
  const create = section.getByRole('button', { name: 'Create report' });
  await create.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  expect(state.reportPosts).toEqual([
    {
      path: '/api/audit/reports',
      body: { entityType: 'device', entityId: deviceA },
    },
  ]);
  await expect(page.locator('app-report-receipt-sheet .bulk-sheet')).toHaveCSS(
    'transform',
    'matrix(1, 0, 0, 1, 0, 0)',
  );

  await expect(
    dialog.getByRole('heading', { name: 'Report job created', exact: true }),
  ).toBeFocused();
  await expect(
    dialog.getByRole('heading', { name: 'Report job created', exact: true }),
  ).toHaveCSS('outline-style', 'none');
  await expect(
    dialog.getByRole('heading', { name: 'Report job created', exact: true }),
  ).toBeVisible();
  await expect(dialog.locator('.subtitle')).toHaveText(
    'Job RPT-001 · Accepted',
  );
  await expect(
    dialog.getByRole('heading', { name: 'Your job is saved', exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText('5CDHZNHYAH · 5 jobs. The report file is not ready yet.'),
  ).toBeVisible();
  await expect(
    dialog.getByText('You can close this panel and follow progress in Jobs.'),
  ).toBeVisible();
  await expect(dialog.locator('.sheet-foot button')).toHaveText([
    'View job',
    'Done',
  ]);
  await expect(
    dialog.getByRole('button', { name: 'Close', exact: true }),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Download/ })).toHaveCount(0);
  await expect(dialog.locator('.stepper')).toHaveCount(0);

  // R15: the one-step right sheet metrics.
  const sheet = await box(page, 'app-report-receipt-sheet .bulk-sheet');
  expect(sheet.width).toBe(400);
  expect(sheet.x + sheet.width).toBeCloseTo(1440, 0);
  expect(sheet.y).toBe(64);
  expect(sheet.height).toBe(836);
  expect(
    await css(page, 'app-report-receipt-sheet .bulk-sheet', [
      'border-left-width',
      'border-left-style',
    ]),
  ).toEqual({ 'border-left-width': '1px', 'border-left-style': 'solid' });
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-head', [
      'padding-top',
      'padding-right',
      'padding-bottom',
      'padding-left',
      'gap',
      'border-bottom-width',
      'border-bottom-style',
    ]),
  ).toEqual({
    'padding-top': '16px',
    'padding-right': '12px',
    'padding-bottom': '16px',
    'padding-left': '24px',
    gap: '8px',
    'border-bottom-width': '1px',
    'border-bottom-style': 'solid',
  });
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-head h1', [
      'font-size',
      'line-height',
      'font-weight',
      'margin-top',
      'margin-bottom',
    ]),
  ).toEqual({
    'font-size': '24px',
    'line-height': '32px',
    'font-weight': '700',
    'margin-top': '0px',
    'margin-bottom': '0px',
  });
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-head .subtitle', [
      'margin-top',
      'margin-bottom',
    ]),
  ).toEqual({ 'margin-top': '4px', 'margin-bottom': '0px' });
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-head .icon-button', [
      'width',
      'height',
    ]),
  ).toEqual({ width: '40px', height: '40px' });
  expect(
    await css(
      page,
      'app-report-receipt-sheet .sheet-head .icon-button .material-symbols-outlined',
      ['font-size'],
    ),
  ).toEqual({ 'font-size': '24px' });
  const closeBox = await box(
    page,
    'app-report-receipt-sheet .sheet-head .icon-button',
  );
  expect(closeBox.x + closeBox.width).toBeCloseTo(1440 - 12, 0);
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-body', [
      'padding-top',
      'padding-right',
      'padding-bottom',
      'padding-left',
    ]),
  ).toEqual({
    'padding-top': '24px',
    'padding-right': '24px',
    'padding-bottom': '24px',
    'padding-left': '24px',
  });
  expect(
    await css(page, 'app-report-receipt-sheet .sheet-foot', [
      'padding-top',
      'padding-right',
      'padding-bottom',
      'padding-left',
      'border-top-width',
      'gap',
    ]),
  ).toEqual({
    'padding-top': '16px',
    'padding-right': '24px',
    'padding-bottom': '24px',
    'padding-left': '24px',
    'border-top-width': '1px',
    gap: '8px',
  });
  await expect(dialog.getByRole('button', { name: 'View job' })).toHaveCSS(
    'height',
    '40px',
  );
  await expect(dialog.getByRole('button', { name: 'Done' })).toHaveCSS(
    'height',
    '40px',
  );
  const viewJobBox = await box(
    page,
    'app-report-receipt-sheet .sheet-foot button',
  );
  const doneBox = await box(
    page,
    'app-report-receipt-sheet .sheet-foot button:nth-of-type(2)',
  );
  expect(viewJobBox.x - (sheet.x + 1)).toBeCloseTo(24, 0);
  expect(doneBox.x - (viewJobBox.x + viewJobBox.width)).toBeCloseTo(8, 0);
  expect(
    await page
      .locator('app-report-receipt-sheet .sheet-scrim')
      .evaluate((scrim) => getComputedStyle(scrim).visibility),
  ).toBe('hidden');
  await expect(dialog).not.toHaveAttribute('aria-modal');

  await screenshot(page, '08-report-job-started-light.png', false);

  // Done closes the sheet and returns focus to Create report (UI-09).
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(create).toBeFocused();

  // View job opens the report job page.
  await create.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(state.reportPosts).toHaveLength(2);
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'View job' })
    .click();
  await expect(page).toHaveURL(/\/jobs\/RPT-001$/);
  await expect(page.getByText('RPT-001').first()).toBeVisible();
  // Eng-lead ruling 1: the accepted report job shows the File card with a disabled control.
  await expect(page.getByText('change-report-RPT-001.json')).toBeVisible();
  await expect(
    page.getByText('The report file is not ready yet.'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Download report' }),
  ).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Download report' })).toHaveCount(
    0,
  );
  // A finished report job turns the File card control into the report link.
  reportJobDetail.status = 'completed';
  reportJobDetail.startedAt = '2026-12-19T15:45:05.000Z';
  reportJobDetail.finishedAt = '2026-12-19T15:45:20.000Z';
  await page.reload();
  const download = page.getByRole('link', { name: 'Download report' });
  await expect(download).toHaveAttribute(
    'href',
    '/api/audit/reports/RPT-001/file',
  );
  await expect(download).toHaveAttribute('download', '');
  await expect(
    page.getByRole('button', { name: 'Download report' }),
  ).toHaveCount(0);
});

test('a failed report start shows one error line, opens no sheet, and enables the button again', async ({
  page,
}) => {
  const state = await signIn(page);
  state.reportStatus = 403;
  await openDevice(page);
  const create = history(page).getByRole('button', { name: 'Create report' });
  await expect(create).toBeEnabled();
  await create.click();
  await expect(history(page).getByRole('alert')).toHaveText(
    'Could not start the report job. Try again.',
  );
  await expect(history(page).locator('.bulk-sheet')).toHaveCount(0);
  await expect(create).toBeEnabled();
  state.reportStatus = 500;
  await create.click();
  await expect(history(page).getByRole('alert')).toHaveText(
    'Could not start the report job. Try again.',
  );
  await expect(history(page).locator('.bulk-sheet')).toHaveCount(0);
  await expect(create).toBeEnabled();
  state.reportStatus = 201;
  await create.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(history(page).getByRole('alert')).toHaveCount(0);
});

test('shows the user page Job history with five jobs and its empty state', async ({
  page,
}) => {
  const state = await signIn(page);
  await openUser(page);
  const section = history(page);
  await expect(
    section.getByRole('heading', { name: 'Job history', exact: true }),
  ).toBeVisible();
  await expect(section.getByText('UAT-001')).toBeVisible();
  const url = new URL(state.recordsRequests[0]);
  expect(url.searchParams.get('source')).toBe('jobs');
  expect(url.searchParams.get('entityType')).toBe('user');
  expect(url.searchParams.get('entityId')).toBe(userA);
  await expect(
    section.getByText('Jobs that targeted Amara Okafor, newest first'),
  ).toHaveCount(1);
  await expect(section.locator('tbody tr')).toHaveCount(5);
  await expect(section.locator('.footer-count')).toHaveText('5 jobs');
  await expect(section.locator('.footer-rows')).toHaveText('Rows 1–5 of 5');
  // R1: the user page draws the same secondary schedule line beneath its owner.
  const placementUser = await schedulePlacement(page, 1);
  expect(placementUser.style).toEqual({ display: 'inline-flex', gap: '4px' });
  expect(placementUser.schedule.y).toBeGreaterThanOrEqual(
    placementUser.owner.y + placementUser.owner.height - 0.5,
  );
  expect(
    placementUser.schedule.y -
      (placementUser.owner.y + placementUser.owner.height),
  ).toBeLessThanOrEqual(6);
  expect(
    Math.abs(placementUser.schedule.x - placementUser.owner.x),
  ).toBeLessThan(0.6);
  await expect(
    section.getByRole('button', { name: 'Create report' }),
  ).toBeEnabled();
  await screenshot(page, 'user-5-jobs-light.png');

  state.userRows = [];
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect(
    section.getByRole('heading', { name: 'No jobs yet', exact: true }),
  ).toBeVisible();
  await expect(
    section.getByText(
      'This list shows Campus Commander jobs only. Other changes to this user are not listed.',
    ),
  ).toBeVisible();
  await expect(section.locator('.grid-footer')).toHaveCount(0);
  await expect(
    section.getByRole('button', { name: 'Create report' }),
  ).toBeDisabled();
  await screenshot(page, 'user-no-jobs-light.png');
});

/**
 * F2: the Job history section starts 16 px below the user detail cards (R12). The Account and
 * Organization cards keep their positions and heights with a tall Attributes card and a short one.
 */
test('keeps the 16 px user page Job history gap with tall and short Attributes in light and dark', async ({
  page,
}) => {
  const state = await signIn(page);
  interface CardBox {
    y: number;
    height: number;
    bottom: number;
  }
  interface Measurement {
    gap: number;
    account: CardBox;
    org: CardBox;
    attrs: CardBox;
  }
  const cardBox = async (selector: string): Promise<CardBox> => {
    const rect = await page.locator(selector).first().boundingBox();
    if (!rect) throw new Error(`no bounding box for ${selector}`);
    return { y: rect.y, height: rect.height, bottom: rect.y + rect.height };
  };
  const measure = async (): Promise<Measurement> => {
    const account = await cardBox('.detail-layout .account');
    const org = await cardBox('.detail-layout .org');
    const attrs = await cardBox('.detail-layout .attrs');
    const section = await cardBox('app-entity-job-history');
    const lastCardBottom = Math.max(account.bottom, org.bottom, attrs.bottom);
    return { gap: section.y - lastCardBottom, account, org, attrs };
  };

  const measures: Record<string, Measurement> = {};
  const variants = [
    {
      name: 'short',
      detail: { ...userDetail, customSchemas: {} },
      categories: emptyCategories,
    },
    { name: 'tall', detail: tallUserDetail, categories: tallCategories },
  ];
  for (const variant of variants) {
    state.userDetail = variant.detail;
    state.userCategories = variant.categories;
    await openUser(page);
    await setTheme(page, 'light');
    await expect(history(page).locator('tbody tr')).toHaveCount(5);
    if (variant.name === 'tall') {
      await expect(page.locator('.detail-layout .attr-section')).toHaveCount(3);
      await expect(page.locator('.detail-layout .annotation')).toHaveCount(13);
    } else {
      await expect(page.locator('.detail-layout .attr-section')).toHaveCount(0);
      await expect(page.locator('.detail-layout .attrs')).toContainText(
        'No values set',
      );
    }
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(() => document.fonts.ready);
      measures[`${variant.name}-${theme}`] = await measure();
    }
  }

  for (const theme of ['light', 'dark'] as const) {
    const short = measures[`short-${theme}`];
    const tall = measures[`tall-${theme}`];
    expect(Math.abs(short.gap - 16), `short ${theme} gap`).toBeLessThan(0.6);
    expect(Math.abs(tall.gap - 16), `tall ${theme} gap`).toBeLessThan(0.6);
    expect(
      Math.abs(tall.account.y - short.account.y),
      `account top ${theme}`,
    ).toBeLessThan(0.6);
    expect(
      Math.abs(tall.account.height - short.account.height),
      `account height ${theme}`,
    ).toBeLessThan(0.6);
    expect(
      Math.abs(tall.org.y - short.org.y),
      `organization top ${theme}`,
    ).toBeLessThan(0.6);
    expect(
      Math.abs(tall.org.height - short.org.height),
      `organization height ${theme}`,
    ).toBeLessThan(0.6);
    expect(
      Math.abs(short.attrs.y - short.account.y),
      `attributes top ${theme}`,
    ).toBeLessThan(0.6);
    expect(
      Math.abs(short.org.y - (short.account.bottom + 16)),
      `organization below account ${theme}`,
    ).toBeLessThan(0.6);
    expect(tall.attrs.height - short.attrs.height).toBeGreaterThan(100);
  }

  // The device page gap stays 16 px in both themes.
  await openDevice(page);
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);
    await expect(history(page).locator('tbody tr')).toHaveCount(5);
    const layout = await cardBox('.device-detail .detail-layout');
    const section = await cardBox('app-entity-job-history');
    expect(
      Math.abs(section.y - layout.bottom - 16),
      `device ${theme} gap`,
    ).toBeLessThan(0.6);
  }
});

test('G1: without audit:read the device page and the user page show no section and send no Audit request', async ({
  page,
}) => {
  const state = await signIn(page, {
    grants: [
      { action: 'devices:read', scope: { kind: 'platform' } },
      { action: 'users:read', scope: { kind: 'platform' } },
      { action: 'jobs:read', scope: { kind: 'platform' } },
    ],
  });
  await openDevice(page);
  await expect(page.locator('app-entity-job-history')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Job history', exact: true }),
  ).toHaveCount(0);
  await openUser(page);
  await expect(page.locator('app-entity-job-history')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Job history', exact: true }),
  ).toHaveCount(0);
  expect(state.recordsRequests).toEqual([]);
});

test('G5: the history scroll caps at 480 px and keeps the footer visible with 25 jobs on both pages', async ({
  page,
}) => {
  const state = await signIn(page);
  state.deviceARows = manyJobs('device');
  await openDevice(page);
  const section = history(page);
  await expect(section.locator('tbody tr')).toHaveCount(25);
  await expect(section.locator('.footer-count')).toHaveText('25 jobs');
  await expect(section.locator('.footer-rows')).toHaveText('Rows 1–25 of 25');

  const assertCap = async (label: string) => {
    expect(
      await css(page, 'app-entity-job-history .table-scroll', [
        'max-height',
        'overflow-x',
        'overflow-y',
      ]),
    ).toEqual({
      'max-height': '480px',
      'overflow-x': 'auto',
      'overflow-y': 'auto',
    });
    const sizes = await page
      .locator('app-entity-job-history .table-scroll')
      .evaluate((element) => ({
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
      }));
    expect(sizes.clientHeight, label).toBeLessThanOrEqual(480);
    expect(sizes.scrollHeight, label).toBeGreaterThan(sizes.clientHeight);
    const scrollBox = await box(page, 'app-entity-job-history .table-scroll');
    const footerBox = await box(page, 'app-entity-job-history .grid-footer');
    expect(footerBox.y, label).toBeGreaterThanOrEqual(
      scrollBox.y + scrollBox.height - 1,
    );
    expect(footerBox.height, label).toBeGreaterThanOrEqual(56);
    const regionBox = await box(page, 'app-entity-job-history .grid-region');
    expect(regionBox.height, label).toBeCloseTo(
      scrollBox.height + footerBox.height + 2,
      0,
    );
    // The footer stays below the scroll area and is reachable after the page scroll.
    await section.locator('.grid-footer').scrollIntoViewIfNeeded();
    await expect(section.locator('.grid-footer')).toBeInViewport();
    await page
      .locator('app-entity-job-history .table-scroll')
      .evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
    await expect(section.locator('tbody tr').last()).toBeVisible();
    await expect(section.locator('.grid-footer')).toBeInViewport();
  };
  await assertCap('device');

  state.userRows = manyJobs('user');
  await openUser(page);
  await expect(history(page).locator('tbody tr')).toHaveCount(25);
  await expect(history(page).locator('.footer-count')).toHaveText('25 jobs');
  await assertCap('user');
});

test('G6: clears the previous person rows after sign-out and another sign-in', async ({
  page,
}) => {
  const state = await signIn(page);
  await openDevice(page);
  await expect(page.getByText('UPD-001')).toBeVisible();
  await expect(history(page).locator('tbody tr')).toHaveCount(5);

  state.identity = 'lee';
  state.delay = 600;
  await page
    .getByRole('button', { name: 'Review administrator', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(
    page.getByRole('heading', { name: 'Sign in', exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole('heading', { name: 'Loading jobs', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('UPD-001')).toHaveCount(0);
  await expect(page.getByText('REF-099')).toBeVisible();
  await expect(page.getByText('UPD-001')).toHaveCount(0);
  await expect(history(page).locator('tbody tr')).toHaveCount(1);
});

for (const oldStatus of [200, 403, 500]) {
  test(`G6: a late history answer (${oldStatus}) of the earlier person cannot replace the new person`, async ({
    page,
  }) => {
    const state = await signIn(page);
    state.deviceANextCursor = 'held-A';
    await openDevice(page);
    await expect(page.getByText('UPD-001')).toBeVisible();
    await expect(history(page).locator('tbody tr')).toHaveCount(5);
    // A marker on the live element proves the identity change keeps this component.
    await history(page).evaluate((element) =>
      element.setAttribute('data-c16-retained', 'yes'),
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered = false;
    state.recordsHold = {
      match: (url, identity) =>
        url.searchParams.get('cursor') === 'held-A' && identity === 'admin',
      entered: () => {
        entered = true;
      },
      hold: gate,
      status: oldStatus,
    };
    try {
      await history(page).getByRole('button', { name: 'Next page' }).click();
      await expect.poll(() => entered).toBe(true);

      // Another person takes the session while A's paging read is still pending.
      state.identity = 'lee';
      await page.evaluate(async () => {
        const ng = (
          window as unknown as {
            ng: { getComponent: (element: Element) => any };
          }
        ).ng;
        const component = ng.getComponent(
          document.querySelector('app-entity-job-history')!,
        );
        if (!component?.auth?.restore)
          throw new Error('missing AuthStore restore');
        await component.auth.restore();
      });
      await expect(history(page).locator('.job-id')).toHaveText(['REF-099']);
      await expect(history(page).locator('.footer-count')).toHaveText('1 job');
      await expect(history(page).locator('.footer-rows')).toHaveText(
        'Rows 1–1 of 1',
      );
      await expect(history(page)).toHaveAttribute('data-c16-retained', 'yes');

      const oldAnswer = page.waitForResponse(
        (response) =>
          new URL(response.url()).searchParams.get('cursor') === 'held-A',
      );
      release();
      expect((await oldAnswer).status()).toBe(oldStatus);
      await page.waitForTimeout(100);

      // B's rows, footer, and state stay intact; no A row or obsolete error appears.
      await expect(history(page).locator('.job-id')).toHaveText(['REF-099']);
      await expect(history(page).locator('.footer-count')).toHaveText('1 job');
      await expect(history(page).locator('.footer-rows')).toHaveText(
        'Rows 1–1 of 1',
      );
      await expect(history(page).getByText('UPD-001')).toHaveCount(0);
      await expect(history(page).getByRole('alert')).toHaveCount(0);
      await expect(
        history(page).getByRole('heading', {
          name: 'Loading jobs',
          exact: true,
        }),
      ).toHaveCount(0);
      expect(state.recordsRequests).toHaveLength(3);
    } finally {
      release();
    }
  });
}

test('shows the dark theme of states 06 and 08 with the same composition', async ({
  page,
}) => {
  await signIn(page);
  await openDevice(page);
  await setTheme(page, 'dark');
  await expect(history(page).getByText('UPD-001')).toBeVisible();
  await screenshot(page, '06-device-history-dark.png');

  await page.evaluate(() => window.scrollTo(0, 0));
  await history(page).getByRole('button', { name: 'Create report' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('app-report-receipt-sheet .bulk-sheet')).toHaveCSS(
    'transform',
    'matrix(1, 0, 0, 1, 0, 0)',
  );
  await screenshot(page, '08-report-job-started-dark.png', false);
});
