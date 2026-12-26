import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import {
  deviceOrgUnitTreeSchema,
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userAccountFailureText,
  userAccountJobReceiptSchema,
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  userAccountPreviewSchema,
  userAccountTargetsPageSchema,
  userPageSchema,
  userSelectionSpecSchema,
  type DeviceOrgUnitTree,
  type JobAccountOutcome,
  type JobStatus,
  type UserAccountActionEntry,
  type UserAccountExclusionReason,
  type UserAccountPreview,
  type UserDetail,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { settle } from './page-actions';
import { menuTextContrast } from './ui-contrast';
import { textBox } from './ui-geometry';

/**
 * Card S4-F3: the Actions menu of the user details and its single-user dialogs.
 *
 * The fixture answers the routes of the details page and the account actions as
 * `api/src/app/users/user-account-previews.ts` does. The merged contracts parse the
 * requests and the answers. States 02 (without Reset password), 10, 11, 17, the
 * progress step, and the result of each action run in both themes at 1440 and 320 px.
 */
const shots = process.env['S4F3_SHOTS'] ?? 'dist/s4-f3-shots';
const collisionCheck = process.env['S4F3_COLLISION_CHECK'];
test.beforeAll(() => mkdirSync(shots, { recursive: true }));
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

const USER_ID = '110000000000000000001';
const NAME = 'Amara Okafor';
const EMAIL = 'amara.okafor@example.org';
const LEE_ID = '110000000000000000002';
const LEE_NAME = 'Lee Tran';
const JOB_ID = '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2b1';
const DISPLAY_ID = 'UAC-002';
const DEST = '/Students/Middle School';
const now = Date.parse('2026-11-01T12:51:00.000Z');
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const observedAt = at(-2);
const digest = 'b'.repeat(64);
/** A 250-character organization unit path with normal path segments. */
const longPath =
  '/Students/' +
  [
    'A'.repeat(48),
    'B'.repeat(48),
    'C'.repeat(48),
    'D'.repeat(48),
    'E'.repeat(35),
  ].join('/');
const longName = 'E'.repeat(35);

type AccountAction =
  | 'suspend'
  | 'reactivate'
  | 'move-org-unit'
  | 'sign-out'
  | 'require-password-change';

const actionLabels: Record<AccountAction, string> = {
  suspend: 'Suspend',
  reactivate: 'Reactivate',
  'move-org-unit': 'Move to OU',
  'sign-out': 'Sign out',
  'require-password-change': 'Require password change',
};
const actionTitles: Record<AccountAction, string> = {
  suspend: 'Suspend user',
  reactivate: 'Reactivate user',
  'move-org-unit': 'Move to OU',
  'sign-out': 'Sign out user',
  'require-password-change': 'Require password change',
};
const actionSubmit: Record<AccountAction, string> = {
  suspend: 'Suspend user',
  reactivate: 'Reactivate user',
  'move-org-unit': 'Move user',
  'sign-out': 'Sign out user',
  'require-password-change': 'Require password change',
};
const actionDone: Record<AccountAction, string> = {
  suspend: `${NAME} is suspended.`,
  reactivate: `${NAME} is active.`,
  'move-org-unit': `${NAME} is in ${DEST}.`,
  'sign-out': `Google signed ${NAME} out.`,
  'require-password-change': `Google asks ${NAME} for a new password at the next sign-in.`,
};
const actionSaved: Record<AccountAction, string> = {
  suspend: 'Status saved to Google',
  reactivate: 'Status saved to Google',
  'move-org-unit': 'Organization unit saved to Google',
  'sign-out': 'Signed out of Google',
  'require-password-change': 'Password change required',
};
const jobAction: Record<AccountAction, string> = {
  suspend: 'suspend-users',
  reactivate: 'reactivate-users',
  'move-org-unit': 'move-users',
  'sign-out': 'sign-out-users',
  'require-password-change': 'require-password-change',
};
const jobValues: Record<AccountAction, [unknown, unknown]> = {
  suspend: [false, true],
  reactivate: [true, false],
  'move-org-unit': ['/Students/High School', DEST],
  'sign-out': [null, null],
  'require-password-change': [null, null],
};

const fullGrants = [
  'users:read',
  'users:write',
  'jobs:read',
  'jobs:manage',
  'devices:read',
  'connection:diagnose',
];

interface State {
  suspended: boolean;
  suspensionReason: string | null;
  isAdmin: boolean;
  adminRole: 'super' | 'delegated';
  orgPath: string;
  grants: string[];
  actionsMode:
    | 'entries'
    | 'connection'
    | 'empty'
    | 'forbidden'
    | 'notfound'
    | 'unavailable';
  proposed: number;
  exclusionReason: UserAccountExclusionReason;
  outcome: JobAccountOutcome;
  jobStatus: JobStatus;
  action: AccountAction | null;
  destination: string | null;
  holdJob: { gate: Promise<void>; release: () => void } | null;
  previews: number;
  currentPreviewId: string;
  prepareBodies: unknown[];
  confirmBodies: unknown[];
  actionsReads: number;
  detailReads: number;
  jobReads: number;
  rowsReads: number;
  targetsReads: number;
  orgUnits: DeviceOrgUnitTree['orgUnits'];
}

function resetState(extra: Partial<State> = {}): void {
  state = {
    suspended: false,
    suspensionReason: null,
    isAdmin: false,
    adminRole: 'super',
    orgPath: '/Students/High School',
    grants: [...fullGrants],
    actionsMode: 'entries',
    proposed: 1,
    exclusionReason: 'already-suspended',
    outcome: 'succeeded',
    jobStatus: 'completed',
    action: null,
    destination: null,
    holdJob: null,
    previews: 0,
    currentPreviewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a930',
    prepareBodies: [],
    confirmBodies: [],
    actionsReads: 0,
    detailReads: 0,
    jobReads: 0,
    rowsReads: 0,
    targetsReads: 0,
    orgUnits: defaultOrgUnits(),
    ...extra,
  };
}
let state: State;
resetState();

function defaultOrgUnits(): DeviceOrgUnitTree['orgUnits'] {
  return [
    {
      orgUnitId: 'ou-staff',
      name: 'Staff',
      orgUnitPath: '/Staff',
      parentOrgUnitId: null,
      writable: false,
    },
    {
      orgUnitId: 'ou-students',
      name: 'Students',
      orgUnitPath: '/Students',
      parentOrgUnitId: null,
      writable: true,
    },
    {
      orgUnitId: 'ou-students-high',
      name: 'High School',
      orgUnitPath: '/Students/High School',
      parentOrgUnitId: 'ou-students',
      writable: true,
    },
    {
      orgUnitId: 'ou-students-middle',
      name: 'Middle School',
      orgUnitPath: DEST,
      parentOrgUnitId: 'ou-students',
      writable: true,
    },
  ];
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
          fieldId: 'Student.student_id',
          fieldName: 'student_id',
          displayName: 'Student ID',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 1,
        },
        {
          fieldId: 'Student.grade_level',
          fieldName: 'grade_level',
          displayName: 'Grade level',
          fieldType: 'INT64',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: { minValue: 0, maxValue: 12 },
          holders: 1,
        },
        {
          fieldId: 'Student.graduation_year',
          fieldName: 'graduation_year',
          displayName: 'Graduation year',
          fieldType: 'INT64',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 1,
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
          holders: 1,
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
          holders: 1,
        },
      ],
      holders: 1,
      readAt: observedAt,
    },
    {
      schemaId: 'schema-staff',
      schemaName: 'Staff',
      displayName: 'Staff information',
      etag: '"staff-etag"',
      fields: [
        {
          fieldId: 'Staff.employee_id',
          fieldName: 'employee_id',
          displayName: 'Employee ID',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 0,
        },
      ],
      holders: 0,
      readAt: observedAt,
    },
    {
      schemaId: 'schema-device',
      schemaName: 'Device',
      displayName: 'Device program',
      etag: '"device-etag"',
      fields: [
        {
          fieldId: 'Device.take_home',
          fieldName: 'take_home',
          displayName: 'Take-home approved',
          fieldType: 'BOOL',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 1,
        },
      ],
      holders: 1,
      readAt: observedAt,
    },
  ],
  limits: {
    categories: 3,
    categoryLimit: 100,
    attributes: 7,
    attributeLimit: 100,
  },
  observedAt,
};

const sync = {
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 1,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

function detail(subjectId = USER_ID): UserDetail {
  const lee = subjectId === LEE_ID;
  return {
    userId: lee ? LEE_ID : USER_ID,
    primaryEmail: lee ? 'lee.tran@example.org' : EMAIL,
    orgUnitPath: state.orgPath,
    givenName: lee ? 'Lee' : 'Amara',
    familyName: lee ? 'Tran' : 'Okafor',
    fullName: lee ? LEE_NAME : NAME,
    suspended: state.suspended,
    suspensionReason: state.suspended
      ? (state.suspensionReason ?? 'ADMIN')
      : null,
    archived: false,
    lastLoginTime: at(-120),
    creationTime: '2023-08-14T16:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: state.isAdmin,
    isDelegatedAdmin: state.isAdmin && state.adminRole === 'delegated',
    department: null,
    title: null,
    aliases: [],
    customSchemas: {
      Student: {
        student_id: '000001',
        grade_level: '10',
        graduation_year: '2029',
        homeroom: '214',
        programs: [{ value: 'Gifted' }, { value: 'Band' }],
      },
      Device: { take_home: true },
    },
    lastEntitySync: observedAt,
    stale: false,
    removedAt: null,
    recordVersion: 1,
  };
}

function actionEntries(): UserAccountActionEntry[] {
  const base: AccountAction[] = state.suspended
    ? ['reactivate', 'move-org-unit', 'sign-out', 'require-password-change']
    : ['suspend', 'move-org-unit', 'sign-out', 'require-password-change'];
  const entries: UserAccountActionEntry[] = base.map((action) => ({
    action,
    refusal: state.actionsMode === 'connection' ? 'connection-account' : null,
  }));
  entries.push({
    action: 'reset-password',
    refusal: state.actionsMode === 'connection' ? 'connection-account' : null,
  });
  return entries;
}

function treeAnswer() {
  return deviceOrgUnitTreeSchema.parse({
    state: 'granted',
    scope: 'https://www.googleapis.com/auth/admin.directory.orgunit.readonly',
    failure: null,
    orgUnits: state.orgUnits,
    observedAt: at(-1),
    stale: false,
    refreshJobId: null,
  });
}

function previewAnswer(body: unknown): UserAccountPreview {
  const request = userAccountPreviewRequestSchema.parse(body);
  state.action = request.action as AccountAction;
  state.destination = request.destination;
  state.previews += 1;
  state.currentPreviewId = `2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9${String(20 + state.previews)}`;
  const proposed = state.proposed;
  return userAccountPreviewSchema.parse({
    previewId: state.currentPreviewId,
    source: 'one-user',
    action: request.action,
    destination:
      request.action === 'move-org-unit' ? request.destination : null,
    preparedAt: at(0),
    expiresAt: at(10),
    digest,
    selected: 1,
    proposed,
    excluded: 1 - proposed,
    outside: 0,
    googleAdministrators: 0,
  });
}

function targetRow(reason: UserAccountExclusionReason | null) {
  const [currentValue, newValue] =
    state.action === 'move-org-unit' && state.destination
      ? [state.orgPath, state.destination]
      : state.action === 'suspend'
        ? [state.suspended, true]
        : state.action === 'reactivate'
          ? [state.suspended, false]
          : [null, null];
  if (state.action === 'move-org-unit' && state.orgPath === DEST)
    return [DEST, state.destination] as const;
  return [currentValue, newValue] as const;
}

function jobDetail() {
  const action = state.action ?? 'suspend';
  const outcome = state.outcome;
  const counts = {
    succeeded: outcome === 'succeeded' ? 1 : 0,
    failed: outcome === 'failed' ? 1 : 0,
    unknown: outcome === 'unknown' ? 1 : 0,
    skipped: outcome === 'skipped' ? 1 : 0,
    cancelled: outcome === 'cancelled' ? 1 : 0,
    pending: 0,
  };
  const finishedAt = at(1);
  return jobDetailSchema.parse({
    jobId: JOB_ID,
    displayId: DISPLAY_ID,
    revision: 2,
    action: jobAction[action],
    status: state.jobStatus,
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 1 },
    requestedBy: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Review administrator',
    },
    confirmedBy: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Review administrator',
    },
    createdAt: at(0),
    startedAt: at(0),
    finishedAt,
    progress: { total: 1, ...counts, expired: 0 },
    cancelRequest: null,
    failure: null,
    phase: null,
    exportSummary: null,
    importSummary: null,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: null,
    canCancel: false,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: finishedAt,
      failed: { count: outcome === 'failed' ? 1 : 0, operations: [] },
      unknown: { count: outcome === 'unknown' ? 1 : 0, operations: [] },
    },
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });
}

function applyOutcome(): void {
  if (state.outcome !== 'succeeded') return;
  if (state.action === 'suspend') {
    state.suspended = true;
    state.suspensionReason = 'ADMIN';
  } else if (state.action === 'reactivate') {
    state.suspended = false;
    state.suspensionReason = null;
  } else if (state.action === 'move-org-unit' && state.destination) {
    state.orgPath = state.destination;
  }
}

function rowsAnswer() {
  const action = state.action ?? 'suspend';
  const outcome = state.outcome;
  const before = state.suspended;
  const beforePath = state.orgPath;
  const [currentValue, newValue] =
    action === 'move-org-unit'
      ? [beforePath, state.destination ?? DEST]
      : action === 'suspend'
        ? [before, true]
        : action === 'reactivate'
          ? [before, false]
          : jobValues[action];
  if (!state.rowsReads) applyOutcome();
  return jobAccountRowsPageSchema.parse({
    rows: [
      {
        operation: 1,
        userId: USER_ID,
        userName: NAME,
        primaryEmail: EMAIL,
        currentValue,
        newValue,
        outcome,
        failureText:
          outcome === 'succeeded'
            ? null
            : outcome === 'unknown'
              ? userAccountFailureText('network-failure')
              : outcome === 'failed'
                ? userAccountFailureText('request-failed')
                : userAccountFailureText('interrupted'),
      },
    ],
    totals: {
      all: 1,
      succeeded: outcome === 'succeeded' ? 1 : 0,
      failed: outcome === 'failed' ? 1 : 0,
      unknown: outcome === 'unknown' ? 1 : 0,
      skipped: outcome === 'skipped' ? 1 : 0,
      cancelled: outcome === 'cancelled' ? 1 : 0,
      pending: 0,
    },
    nextCursor: null,
  });
}

async function answer(route: Route): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const json = (value: unknown, status = 200) =>
    route.fulfill({ status, json: value });
  if (path === '/api/application')
    return json({
      phase: 3,
      authenticationConfigured: true,
      version: 'development',
      build: 'client-review',
    });
  if (path === '/api/auth/session')
    return json({
      identity: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Review administrator',
        permissionVersion: 1,
        permissions: [],
        grants: state.grants.map((action) => ({
          action,
          scope: { kind: 'platform' },
        })),
        assetCoverage: state.grants
          .filter((action) =>
            [
              'devices:read',
              'users:read',
              'users:write',
              'jobs:read',
              'jobs:manage',
            ].includes(action),
          )
          .map((action) => ({
            action,
            coverage: 'all',
          })),
        preferences: { theme: 'system', navigationCollapsed: false },
      },
      csrfToken: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  if (path === '/api/auth/preferences')
    return json(request.postDataJSON() ?? {});
  if (path === '/api/users/sync') return json({ sync });
  if (path === '/api/users/attribute-categories') return json(categories);
  if (path === '/api/users/org-units')
    return json({
      orgUnits: [{ path: '/Students/High School', users: 1 }],
    });
  if (path === '/api/users/query')
    return json({
      page: userPageSchema.parse({
        rows: [],
        matching: 0,
        total: 0,
        observedAt,
        refreshJobId: null,
      }),
    });
  if (path === '/api/users/freshness')
    return json({ freshness: { stale: 0, refreshing: false } });
  if (path === '/api/users/selection')
    return json({
      selection: userSelectionSpecSchema.parse({
        terms: [],
        added: 0,
        excluded: 0,
        selectedCount: 0,
        expiredAt: null,
      }),
    });
  if (
    path === `/api/users/${USER_ID}/account-actions` ||
    path === `/api/users/${LEE_ID}/account-actions`
  ) {
    state.actionsReads += 1;
    if (!state.grants.includes('users:write'))
      return json({ reason: 'forbidden' }, 403);
    if (state.actionsMode === 'forbidden')
      return json({ reason: 'forbidden' }, 403);
    if (state.actionsMode === 'notfound')
      return json({ reason: 'user-not-found' }, 404);
    if (state.actionsMode === 'unavailable')
      return json({ reason: 'users-unavailable' }, 503);
    if (state.actionsMode === 'empty') return json({ actions: [] });
    return json({ actions: actionEntries() });
  }
  if (path === '/api/users/account-org-units') return json(treeAnswer());
  if (path === '/api/users/account-previews' && request.method() === 'POST') {
    const body = request.postDataJSON();
    state.prepareBodies.push(body);
    return json(previewAnswer(body));
  }
  if (/^\/api\/users\/account-previews\/[^/]+\/targets$/.test(path)) {
    state.targetsReads += 1;
    const [currentValue, newValue] = targetRow(state.exclusionReason);
    return json(
      userAccountTargetsPageSchema.parse({
        targets: [
          {
            userId: USER_ID,
            userName: NAME,
            primaryEmail: EMAIL,
            orgUnitPath: state.orgPath,
            googleRole: state.isAdmin
              ? state.adminRole === 'delegated'
                ? 'delegated'
                : 'super'
              : null,
            currentValue,
            newValue,
            reason: state.exclusionReason,
          },
        ],
        nextCursor: null,
      }),
    );
  }
  if (/^\/api\/users\/account-previews\/[^/]+\/confirm$/.test(path)) {
    state.confirmBodies.push(request.postDataJSON());
    const body = userAccountPreviewConfirmRequestSchema.parse(
      request.postDataJSON(),
    );
    if (body.digest !== digest)
      return json({ reason: 'preview-conflict' }, 409);
    return json(
      userAccountJobReceiptSchema.parse({
        jobId: JOB_ID,
        displayId: DISPLAY_ID,
      }),
    );
  }
  if (path === `/api/jobs/${DISPLAY_ID}/account-rows`) {
    const answerRows = rowsAnswer();
    state.rowsReads += 1;
    return json(answerRows);
  }
  if (path === `/api/jobs/${DISPLAY_ID}`) {
    state.jobReads += 1;
    if (state.holdJob) await state.holdJob.gate;
    return json(jobDetail());
  }
  if (path === `/api/users/${USER_ID}`) {
    state.detailReads += 1;
    return json({ user: detail() });
  }
  if (path === `/api/users/${LEE_ID}`) {
    state.detailReads += 1;
    return json({ user: detail(LEE_ID) });
  }
  if (path === '/api/customer') return json({ customer: null });
  if (path === '/api/google-connection') return json({ connection: null });
  if (path === '/api/google-connection/health') return json({ health: null });
  if (path === '/api/jobs/activity') return json({ summary: null });
  return json({}, 404);
}

async function install(page: Page): Promise<void> {
  await installLiveStreams(page);
  await page.route('**/api/**', (route) => answer(route));
}

const button = (dialog: Locator, name: string) =>
  dialog.getByRole('button', { name, exact: true });

async function openDetails(
  page: Page,
  width = 1440,
  colorScheme: 'light' | 'dark' = 'light',
  height?: number,
  subjectId = USER_ID,
  subjectName = NAME,
): Promise<void> {
  await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
  await page.setViewportSize({
    width,
    height: height ?? (width === 320 ? 800 : 900),
  });
  await page.goto(`/users/${subjectId}`);
  await expect(
    page.getByRole('heading', { name: subjectName, exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await settle(page);
}

async function openMenu(page: Page): Promise<Locator> {
  const trigger = page.locator('.actions-menu button');
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = page.locator('.mat-mdc-menu-panel');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  return menu;
}

async function clickAction(
  page: Page,
  action: AccountAction,
): Promise<Locator> {
  const menu = await openMenu(page);
  await menu
    .locator('[mat-menu-item]', { hasText: actionLabels[action] })
    .click();
  await expect(menu).toBeHidden();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: actionTitles[action], exact: true }),
  ).toBeVisible();
  return dialog;
}

async function chooseDestination(dialog: Locator): Promise<void> {
  const unit = dialog.locator(
    '[role="treeitem"][data-ou-id="ou-students-middle"]',
  );
  await expect(unit).toBeVisible();
  await unit.click();
  await expect(dialog.locator('.change-line')).toHaveText(
    `This user gets the Google settings of ${DEST}.`,
  );
}

async function finishAction(
  page: Page,
  dialog: Locator,
  action: AccountAction,
): Promise<void> {
  await button(dialog, actionSubmit[action]).click();
  await expect(dialog.locator('.result-step')).toBeVisible();
  await expect(dialog.locator('.result-line')).toContainText(
    actionDone[action],
  );
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBe(0);
}

const screenshot = async (page: Page, name: string) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, `${name}.png`) });
};

const menuLabels = [
  'Suspend',
  'Move to OU',
  'Sign out',
  'Require password change',
];

test('states 02, 10, 11, and 17 in both themes at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState();
      await openDetails(page, width, theme);
      const menu = await openMenu(page);
      await expect(menu.locator('.refresh-menu-label')).toHaveText(menuLabels);
      await expect(menu.getByRole('menuitem')).toHaveCount(4);
      await screenshot(page, `state-02-17-actions-menu-${theme}-${width}`);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      resetState();
      await openDetails(page, width, theme, undefined, LEE_ID, LEE_NAME);
      const state17 = await openMenu(page);
      await expect(state17.locator('.refresh-menu-label')).toHaveText(
        menuLabels,
      );
      await expect(state17.getByRole('menuitem')).toHaveCount(4);
      await screenshot(
        page,
        `state-17-actions-without-reset-${theme}-${width}`,
      );
      await page.keyboard.press('Escape');
      await expect(state17).toBeHidden();

      resetState();
      await openDetails(page, width, theme);
      const dialog = await clickAction(page, 'suspend');
      await expect(dialog.locator('#account-sub')).toHaveText(
        `${NAME} · ${EMAIL}`,
      );
      await expect(dialog.locator('.export-actions button')).toHaveText([
        'Cancel',
        'Suspend user',
      ]);
      await screenshot(page, `state-10-suspend-confirm-${theme}-${width}`);
      await finishAction(page, dialog, 'suspend');
      await button(dialog, 'Done').click();
      await expect(dialog).toBeHidden();
      const account = page.locator('section.account');
      await expect(account.locator('.saved-line')).toContainText(
        'Status saved to Google',
      );
      await expect(
        account.locator('.facts-list > div', { hasText: 'Status' }),
      ).toContainText('Suspended');
      await expect(
        account.locator('.facts-list > div', {
          hasText: 'Suspension reason',
        }),
      ).toContainText('Suspended by an administrator');
      await expect(account).not.toContainText('ADMIN');
      await screenshot(page, `state-11-details-suspended-${theme}-${width}`);
      await expectNoSidewaysScroll(page);
    }
});

test('the result of each action in both themes at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  const actions: AccountAction[] = [
    'suspend',
    'reactivate',
    'move-org-unit',
    'sign-out',
    'require-password-change',
  ];
  for (const action of actions)
    for (const theme of ['light', 'dark'] as const)
      for (const width of [1440, 320] as const) {
        resetState({
          suspended: action === 'reactivate',
          suspensionReason: action === 'reactivate' ? 'ADMIN' : null,
        });
        await openDetails(page, width, theme);
        const dialog = await clickAction(page, action);
        if (action === 'move-org-unit') {
          await screenshot(page, `dialog-move-destination-${theme}-${width}`);
          await chooseDestination(dialog);
        }
        await screenshot(page, `dialog-${action}-${theme}-${width}`);
        await finishAction(page, dialog, action);
        expect(state.prepareBodies.at(-1)).toEqual({
          userId: USER_ID,
          action,
          destination: action === 'move-org-unit' ? DEST : null,
        });
        expect(state.confirmBodies.at(-1)).toEqual({
          digest,
          typedPhrase: null,
        });
        await screenshot(page, `result-${action}-${theme}-${width}`);
        await expect(dialog.locator('#account-sub')).toContainText(
          `Job UAC-002`,
        );
        await expect(dialog.locator('#account-sub a')).toHaveAttribute(
          'href',
          '/jobs/UAC-002',
        );
        await button(dialog, 'Done').click();
        await expect(dialog).toBeHidden();
        const saved = page.locator('section.account .saved-line');
        await expect(saved).toContainText(actionSaved[action]);
        await expect(saved.locator('a')).toHaveAttribute(
          'href',
          '/jobs/UAC-002',
        );
        if (action === 'move-org-unit')
          await expect(
            page.locator('section.org .facts-list > div', {
              hasText: 'Organization unit',
            }),
          ).toContainText(DEST);
        await expectNoSidewaysScroll(page);
      }
});

test('the progress step in both themes at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      resetState({ holdJob: { gate, release } });
      await openDetails(page, width, theme);
      const dialog = await clickAction(page, 'suspend');
      await button(dialog, 'Suspend user').click();
      await expect(dialog.locator('.wait')).toHaveText('Saving to Google…');
      await expect(dialog.locator('#account-sub')).toContainText(
        'Job UAC-002 · Running',
      );
      await expect(dialog.locator('#account-sub a')).toHaveAttribute(
        'href',
        '/jobs/UAC-002',
      );
      await expect(dialog.locator('mat-progress-bar')).toBeVisible();
      await expect(dialog.locator('.result-step')).toHaveCount(0);
      await expect(dialog.locator('.export-actions button')).toHaveText([
        'Close',
      ]);
      await screenshot(page, `progress-${theme}-${width}`);
      release();
      await expect(dialog.locator('.result-step')).toBeVisible();
      await expect(dialog.locator('.result-line')).toContainText(
        actionDone.suspend,
      );
    }
});

test('a failed or unknown result uses its tone and leaves the card unchanged', async ({
  page,
}) => {
  await install(page);
  for (const outcome of ['failed', 'unknown'] as const)
    for (const theme of ['light', 'dark'] as const)
      for (const width of [1440, 320] as const) {
        resetState({
          outcome,
          jobStatus: outcome === 'unknown' ? 'needs-review' : 'completed',
        });
        await openDetails(page, width, theme);
        const dialog = await clickAction(page, 'suspend');
        await button(dialog, 'Suspend user').click();
        await expect(dialog.locator('.result-step')).toBeVisible();
        const result = dialog.locator('.result-block');
        if (outcome === 'failed') {
          await expect(result).toHaveClass(/is-error/);
          await expect(result.locator('.result-line')).toContainText(
            `${NAME} was not changed.`,
          );
          await expect(result.locator('.result-note')).toContainText(
            userAccountFailureText('request-failed'),
          );
        } else {
          await expect(result).toHaveClass(/is-warning/);
          await expect(result.locator('.result-line')).toContainText(
            'The result is not confirmed.',
          );
          await expect(result.locator('.result-note')).toContainText(
            userAccountFailureText('network-failure'),
          );
        }
        await screenshot(page, `result-${outcome}-${theme}-${width}`);
        await button(dialog, 'Done').click();
        await expect(dialog).toBeHidden();
        const saved = page.locator('section.account .saved-line');
        await expect(saved).toContainText(
          outcome === 'failed'
            ? 'The change did not save.'
            : 'The job needs review.',
        );
        await expect(saved.locator('a')).toHaveAttribute(
          'href',
          '/jobs/UAC-002',
        );
        await expect(
          page.locator('section.account .facts-list > div', {
            hasText: 'Status',
          }),
        ).toContainText('Active');
        await screenshot(page, `saved-${outcome}-${theme}-${width}`);
        await expectNoSidewaysScroll(page);
      }
});

test('with 0 proposed users no confirm is sent and the dialog shows the reason', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState({
        suspended: true,
        suspensionReason: 'ADMIN',
        proposed: 0,
        exclusionReason: 'already-active',
      });
      await openDetails(page, width, theme);
      const dialog = await clickAction(page, 'reactivate');
      await button(dialog, 'Reactivate user').click();
      await expect(dialog.locator('.action-note')).toContainText(
        'No user needs this change.',
      );
      await expect(dialog.locator('.action-note')).toContainText(
        'Excluded · Already active',
      );
      expect(state.targetsReads).toBeGreaterThan(0);
      expect(state.confirmBodies).toEqual([]);
      await screenshot(page, `nothing-proposed-${theme}-${width}`);
      await dialog.locator('.export-actions button').click();
      await expect(dialog).toBeHidden();
      await expect(
        page.locator('section.account .facts-list > div', {
          hasText: 'Status',
        }),
      ).toContainText('Suspended');
    }
});

test('the info button opens the S4-F1 help list in both themes at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState();
      await openDetails(page, width, theme);
      const dialog = await clickAction(page, 'suspend');
      const info = dialog.getByRole('button', {
        name: 'Help for account actions',
        exact: true,
      });
      await expect(info).toHaveAttribute('aria-expanded', 'false');
      await info.click();
      await expect(info).toHaveAttribute('aria-expanded', 'true');
      const help = dialog.locator('#account-help');
      await expect(help).toBeVisible();
      await expect(help.locator('h3')).toHaveText('Account actions');
      await expect(help.locator('li')).toHaveCount(6);
      await expect(help).toContainText(
        'Suspend blocks sign-in to Google. Google does not delete the data.',
      );
      await expect(help).toContainText(
        'Reset password replaces the password now, for one user.',
      );
      await expect(dialog.locator('#account-sub')).toHaveText(
        `${NAME} · ${EMAIL}`,
      );
      await screenshot(page, `x-help-${theme}-${width}`);
      expect(
        await dialog.evaluate((root) => root.contains(document.activeElement)),
      ).toBe(true);
      await info.click();
      await expect(help).toHaveCount(0);
      await expect(info).toHaveAttribute('aria-expanded', 'false');
      await dialog
        .locator('.export-actions button', { hasText: 'Cancel' })
        .click();
      await expect(dialog).toBeHidden();
    }
});

test('a person with User Read alone sees no Actions button', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState({ grants: ['users:read'] });
      await openDetails(page, width, theme);
      await expect.poll(() => state.actionsReads).toBeGreaterThan(0);
      await expect(page.locator('.actions-menu button')).toHaveCount(0);
      await expect(page.locator('.actions-status')).toHaveCount(0);
      await expect(
        page.getByRole('link', { name: 'Back to users', exact: true }),
      ).toBeVisible();
      await expectNoSidewaysScroll(page);
    }
});

test('a connection account entry is disabled and shows its reason with 4.5:1 contrast', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const) {
    resetState({ actionsMode: 'connection' });
    await openDetails(page, 1440, theme);
    const menu = await openMenu(page);
    const items = menu.locator('[mat-menu-item]');
    await expect(items).toHaveCount(4);
    for (let index = 0; index < 4; index += 1) {
      const item = items.nth(index);
      await expect(item).toBeDisabled();
      const support = item.locator('.refresh-menu-support');
      await expect(support).toHaveText('Used for the Google connection');
      expect(await menuTextContrast(support)).toBeGreaterThanOrEqual(4.5);
    }
    await screenshot(page, `connection-account-${theme}-1440`);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
});

test('R9, R10, and R19 geometry and typography at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const) {
    resetState({ isAdmin: true, adminRole: 'super' });
    await openDetails(page, 1440, theme);
    const layout = await page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`Missing ${selector}`);
        const r = element.getBoundingClientRect();
        return {
          x: r.x,
          y: r.y,
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };
      const style = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`Missing ${selector}`);
        return getComputedStyle(element);
      };
      const tokenColor = (name: string) => {
        const probe = document.createElement('span');
        probe.style.color = `var(${name})`;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const h1 = box('.page-header h1');
      const subtitle = box('.page-header .subtitle');
      const actions = box('.actions');
      const actionsStyle = style('.actions');
      const buttons = [
        ...document.querySelectorAll<HTMLElement>(
          '.actions > a, .actions > button, .actions-menu > button',
        ),
      ].map((element) => boxElement(element));
      function boxElement(element: Element) {
        const r = element.getBoundingClientRect();
        return { height: r.height, width: r.width, x: r.x, right: r.right };
      }
      const trigger = document.querySelector<HTMLElement>(
        '.actions-menu button',
      );
      if (!trigger) throw new Error('Missing Actions button');
      const triggerBox = boxElement(trigger);
      const layoutBox = box('.detail-layout');
      const layoutStyle = style('.detail-layout');
      const account = box('section.account');
      const org = box('section.org');
      const attrs = box('section.attrs');
      const accountStyle = style('section.account');
      const factsStyle = style('section.account .facts-list');
      const dtStyle = style('section.account .facts-list dt');
      const ddStyle = style('section.account .facts-list dd');
      const h2Style = style('section.account h2');
      const annotations = box('.annotations');
      const annotationsStyle = style('.annotations');
      const annotation = box('.annotation');
      const annotationStyle = style('.annotation');
      const chip = box('.value-chips li');
      const chipStyle = style('.value-chips li');
      const chipsStyle = style('.value-chips');
      return {
        h1SubGap: subtitle.top - h1.bottom,
        subActionsGap: actions.top - subtitle.bottom,
        actionsMarginTop: actionsStyle.marginTop,
        actionsMarginBottom: actionsStyle.marginBottom,
        actionsGap: actionsStyle.columnGap,
        actionsHeight: actions.height,
        buttonHeights: buttons.map((b) => b.height),
        triggerWidth: triggerBox.width,
        triggerHeight: triggerBox.height,
        triggerRight: triggerBox.right,
        triggerMinWidth: getComputedStyle(trigger).minWidth,
        triggerOverflow: trigger.scrollWidth - trigger.clientWidth,
        layoutColumns: layoutStyle.gridTemplateColumns,
        layoutGap: layoutStyle.columnGap,
        layoutWidth: layoutBox.width,
        accountWidth: account.width,
        orgWidth: org.width,
        attrsWidth: attrs.width,
        accountTop: account.top,
        orgTop: org.top,
        accountOrgGap: org.top - account.bottom,
        attrsTop: attrs.top,
        cardPadding: [
          accountStyle.paddingTop,
          accountStyle.paddingRight,
          accountStyle.paddingBottom,
          accountStyle.paddingLeft,
        ],
        cardBorder: accountStyle.borderTopWidth,
        cardRadius: accountStyle.borderTopLeftRadius,
        factsGap: factsStyle.rowGap,
        dtFontSize: dtStyle.fontSize,
        dtLineHeight: dtStyle.lineHeight,
        dtColor: dtStyle.color,
        ddFontSize: ddStyle.fontSize,
        ddLineHeight: ddStyle.lineHeight,
        ddColor: ddStyle.color,
        secondary: tokenColor('--cc-text-secondary'),
        primary: tokenColor('--cc-text-primary'),
        h2MarginBottom: h2Style.marginBottom,
        annotationsGap: annotationsStyle.rowGap,
        annotationPadding: [
          annotationStyle.paddingTop,
          annotationStyle.paddingRight,
          annotationStyle.paddingBottom,
          annotationStyle.paddingLeft,
        ],
        annotationGap: annotations.top - attrs.top,
        chipHeight: chip.height,
        chipsGap: chipsStyle.columnGap,
        chipsMarginTop: chipsStyle.marginTop,
        chipPaddingInline: chipStyle.paddingLeft,
        chipRadius: chipStyle.borderTopLeftRadius,
        viewportWidth: innerWidth,
      };
    });
    writeFileSync(
      join(shots, `geometry-${theme}-1440.json`),
      JSON.stringify(layout, null, 2),
    );
    expect(Math.abs(layout.h1SubGap - 4)).toBeLessThanOrEqual(0.6);
    expect(Math.abs(layout.subActionsGap - 16)).toBeLessThanOrEqual(0.6);
    expect(layout.actionsMarginTop).toBe('16px');
    expect(layout.actionsMarginBottom).toBe('16px');
    expect(layout.actionsGap).toBe('8px');
    expect(layout.actionsHeight).toBeCloseTo(40, 0);
    for (const height of layout.buttonHeights)
      expect(height).toBeCloseTo(40, 0);
    expect(layout.triggerMinWidth).toBe('120px');
    expect(layout.triggerWidth).toBeGreaterThanOrEqual(120);
    expect(layout.triggerRight).toBeCloseTo(1416, 0);
    expect(layout.layoutColumns).toBe('568px 568px');
    expect(layout.layoutGap).toBe('16px');
    expect(layout.accountWidth).toBeCloseTo(568, 0);
    expect(layout.orgWidth).toBeCloseTo(568, 0);
    expect(layout.accountOrgGap).toBeCloseTo(16, 0);
    expect(layout.cardPadding).toEqual(['16px', '16px', '16px', '16px']);
    expect(layout.cardBorder).toBe('1px');
    expect(layout.cardRadius).toBe('4px');
    expect(layout.factsGap).toBe('12px');
    expect(layout.dtFontSize).toBe('12px');
    expect(layout.dtLineHeight).toBe('16px');
    expect(layout.dtColor).toBe(layout.secondary);
    expect(layout.ddFontSize).toBe('14px');
    expect(layout.ddLineHeight).toBe('20px');
    expect(layout.ddColor).toBe(layout.primary);
    expect(layout.annotationPadding).toEqual(['8px', '12px', '8px', '12px']);
    expect(layout.annotationsGap).toBe('12px');
    expect(layout.chipHeight).toBeCloseTo(24, 0);
    expect(layout.chipsGap).toBe('4px');
    expect(layout.chipsMarginTop).toBe('2px');
    expect(layout.chipPaddingInline).toBe('12px');
    expect(layout.chipRadius).toBe('999px');
    expect(layout.triggerOverflow).toBeLessThanOrEqual(1);

    // R10: the Actions button and the menu at 1440.
    const trigger = page.locator('.actions-menu button');
    const triggerBox = await trigger.boundingBox();
    if (!triggerBox) throw new Error('No Actions box');
    const arrow = trigger.locator('.material-symbols-outlined');
    const arrowBox = await arrow.boundingBox();
    if (!arrowBox) throw new Error('No arrow box');
    const labelBox = await textBox(trigger);
    const labelRight = await trigger.evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = node.textContent ?? '';
        if (
          !text.trim() ||
          node.parentElement?.closest('.material-symbols-outlined')
        )
          continue;
        const range = document.createRange();
        range.setStart(node, text.search(/\S/));
        range.setEnd(node, text.trimEnd().length);
        return range.getBoundingClientRect().right;
      }
      throw new Error('No label');
    });
    const gap = arrowBox.x - labelRight;
    const centerDelta = Math.abs(
      labelBox.center - (arrowBox.y + arrowBox.height / 2),
    );
    expect(gap).toBeGreaterThanOrEqual(4);
    expect(Math.abs(gap - 4)).toBeLessThanOrEqual(1);
    expect(centerDelta).toBeLessThanOrEqual(1);
    expect(arrowBox.width).toBeCloseTo(24, 0);
    expect(arrowBox.height).toBeCloseTo(24, 0);
    await trigger.click();
    const panel = page.locator('.mat-mdc-menu-panel');
    await expect(panel).toBeVisible();
    await settleMenu(panel);
    const menu = await page.evaluate(() => {
      const triggerElement = document.querySelector('.actions-menu button')!;
      const triggerRect = triggerElement.getBoundingClientRect();
      const panelElement = document.querySelector('.mat-mdc-menu-panel')!;
      const panelStyle = getComputedStyle(panelElement);
      const panelRect = panelElement.getBoundingClientRect();
      const items = [
        ...panelElement.querySelectorAll<HTMLElement>('[mat-menu-item]'),
      ];
      return {
        below: panelRect.top - triggerRect.bottom,
        rightDelta: panelRect.right - triggerRect.right,
        panelWidth: panelRect.width,
        panelLeft: panelRect.left,
        panelRight: panelRect.right,
        paddingBlock: [panelStyle.paddingTop, panelStyle.paddingBottom],
        items: items.map((item) => {
          const r = item.getBoundingClientRect();
          const s = getComputedStyle(item);
          const label = item.querySelector<HTMLElement>('.refresh-menu-label')!;
          const labelRect = label.getBoundingClientRect();
          const labelStyle = getComputedStyle(label);
          const support = item.querySelector<HTMLElement>(
            '.refresh-menu-support',
          );
          const supportRect = support?.getBoundingClientRect() ?? null;
          const supportStyle = support ? getComputedStyle(support) : null;
          return {
            height: r.height,
            paddingTop: s.paddingTop,
            paddingBottom: s.paddingBottom,
            labelLeftOffset: labelRect.left - r.left,
            labelFont: labelStyle.fontFamily,
            labelWeight: labelStyle.fontWeight,
            labelSize: labelStyle.fontSize,
            labelLineHeight: labelStyle.lineHeight,
            labelLines: label.getClientRects().length,
            supportSize: supportStyle?.fontSize ?? null,
            supportLineHeight: supportStyle?.lineHeight ?? null,
            supportColor: supportStyle?.color ?? null,
            supportLines: support?.getClientRects().length ?? 0,
            supportGap: supportRect ? supportRect.top - labelRect.bottom : null,
          };
        }),
      };
    });
    writeFileSync(
      join(shots, `menu-${theme}-1440.json`),
      JSON.stringify(menu, null, 2),
    );
    expect(Math.abs(menu.below - 4)).toBeLessThanOrEqual(0.6);
    expect(Math.abs(menu.rightDelta)).toBeLessThanOrEqual(0.6);
    expect(menu.items).toHaveLength(4);
    for (const [index, item] of menu.items.entries()) {
      expect(item.height).toBeCloseTo(index === 3 ? 64 : 48, 0);
      expect(item.paddingTop).toBe(index === 3 ? '8px' : item.paddingTop);
      expect(item.paddingBottom).toBe(index === 3 ? '8px' : item.paddingBottom);
      expect(item.labelLeftOffset).toBeCloseTo(12, 0);
      expect(item.labelFont).toContain('Roboto');
      expect(item.labelWeight).toBe('500');
      expect(item.labelSize).toBe('12.25px');
      expect(item.labelLineHeight).toBe('17.5px');
      expect(item.labelLines).toBe(1);
      if (index === 3) {
        expect(item.supportSize).toBe('12px');
        expect(item.supportLineHeight).toBe('16px');
        expect(item.supportLines).toBe(1);
        expect(Math.abs(item.supportGap ?? 99)).toBeLessThanOrEqual(0.6);
      } else {
        expect(item.supportSize).toBeNull();
      }
    }
    // Close menu before measuring the dialog.
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();

    // R9: warning icon in the confirm step, result and saved line icons.
    const dialog = await clickAction(page, 'suspend');
    const warning = dialog.locator('.meta-line.warn');
    await expect(warning).toContainText('This user is a Google administrator.');
    const warningMeasure = await warning.evaluate((element) => {
      const icon = element.querySelector('.material-symbols-outlined')!;
      const text = element.querySelectorAll('span')[1]!;
      const ir = icon.getBoundingClientRect();
      const tr = text.getBoundingClientRect();
      return {
        iconWidth: ir.width,
        iconHeight: ir.height,
        gap: tr.left - ir.right,
        centerDelta: Math.abs(
          ir.top + ir.height / 2 - (tr.top + tr.height / 2),
        ),
        iconFontSize: getComputedStyle(icon).fontSize,
      };
    });
    writeFileSync(
      join(shots, `warning-${theme}.json`),
      JSON.stringify(warningMeasure, null, 2),
    );
    expect(warningMeasure.iconWidth).toBeCloseTo(16, 0);
    expect(warningMeasure.iconHeight).toBeCloseTo(16, 0);
    expect(warningMeasure.gap).toBeGreaterThanOrEqual(4);
    expect(warningMeasure.centerDelta).toBeLessThanOrEqual(1);
    await button(dialog, 'Suspend user').click();
    await expect(dialog.locator('.result-step')).toBeVisible();
    const resultLine = dialog.locator('.result-line');
    const resultMeasure = await resultLine.evaluate((element) => {
      const icon = element.querySelector('.material-symbols-outlined')!;
      const text = element.querySelectorAll('span')[1]!;
      const ir = icon.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(text);
      const r = range.getBoundingClientRect();
      const first = range.getClientRects()[0] ?? r;
      return {
        iconWidth: ir.width,
        iconHeight: ir.height,
        gap: first.left - ir.right,
        centerDelta: Math.abs(
          ir.top + ir.height / 2 - (first.top + first.height / 2),
        ),
      };
    });
    writeFileSync(
      join(shots, `result-icon-${theme}.json`),
      JSON.stringify(resultMeasure, null, 2),
    );
    expect(resultMeasure.iconWidth).toBeCloseTo(18, 0);
    expect(resultMeasure.gap).toBeGreaterThanOrEqual(4);
    expect(resultMeasure.centerDelta).toBeLessThanOrEqual(1);
    await button(dialog, 'Done').click();
    await expect(dialog).toBeHidden();
    const savedMeasure = await page
      .locator('section.account .saved-line')
      .evaluate((element) => {
        const icon = element.querySelector('.material-symbols-outlined')!;
        const text = element.querySelectorAll('span')[1]!;
        const ir = icon.getBoundingClientRect();
        const first =
          [...text.getClientRects()][0] ?? text.getBoundingClientRect();
        const style = getComputedStyle(element);
        const h2 = element.parentElement!.querySelector('h2')!;
        return {
          iconWidth: ir.width,
          iconHeight: ir.height,
          gap: first.left - ir.right,
          centerDelta: Math.abs(
            ir.top + ir.height / 2 - (first.top + first.height / 2),
          ),
          rowGap: style.rowGap,
          marginBottom: style.marginBottom,
          h2MarginBottom: getComputedStyle(h2).marginBottom,
          h2Gap:
            element.getBoundingClientRect().top -
            h2.getBoundingClientRect().bottom,
        };
      });
    writeFileSync(
      join(shots, `saved-icon-${theme}.json`),
      JSON.stringify(savedMeasure, null, 2),
    );
    expect(savedMeasure.iconWidth).toBeCloseTo(18, 0);
    expect(savedMeasure.iconHeight).toBeCloseTo(18, 0);
    expect(savedMeasure.gap).toBeGreaterThanOrEqual(4);
    expect(savedMeasure.centerDelta).toBeLessThanOrEqual(1);
    expect(savedMeasure.rowGap).toBe('4px');
    expect(savedMeasure.marginBottom).toBe('12px');

    // R10 at 320: the menu stays inside the window and the trigger keeps its label.
    resetState({ isAdmin: true });
    await openDetails(page, 320, theme);
    const narrowTrigger = page.locator('.actions-menu button');
    await expect(narrowTrigger).toBeVisible();
    expect(
      await narrowTrigger.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
    const narrowMenu = await openMenu(page);
    const narrow = await page.evaluate(() => {
      const panel = document.querySelector('.mat-mdc-menu-panel')!;
      const r = panel.getBoundingClientRect();
      const trigger = document
        .querySelector('.actions-menu button')!
        .getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        below: r.top - trigger.bottom,
        rightDelta: r.right - trigger.right,
        viewport: innerWidth,
        overflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      };
    });
    expect(narrow.left).toBeGreaterThanOrEqual(0);
    expect(narrow.right).toBeLessThanOrEqual(narrow.viewport);
    expect(narrow.below).toBeCloseTo(4, 0);
    expect(Math.abs(narrow.rightDelta)).toBeLessThanOrEqual(1);
    expect(narrow.overflow).toBe(0);
    await expect(narrowMenu.getByRole('menuitem')).toHaveCount(4);
  }
});

test('compact 768x650 and 1440x500 viewports keep every dialog and card readable', async ({
  page,
}) => {
  await install(page);
  const compactReport: Record<string, unknown> = {};
  const inspectState = collisionCheck
    ? (await import(pathToFileURL(collisionCheck).href)).inspectState
    : null;
  const collisions = async (root: string, state: string) => {
    if (!inspectState) return;
    const result = await page.evaluate(inspectState, { rootsSelector: root });
    compactReport[state] = result;
    expect(result.overlaps, state).toEqual([]);
    expect(result.tightPairs, state).toEqual([]);
    expect(
      (result.clipped as { container: string }[]).filter(
        (item) => item.container !== 'thead',
      ),
      state,
    ).toEqual([]);
    return result;
  };
  const dialogState = async (
    dialog: Locator,
    state: string,
    width: number,
    height: number,
  ) => {
    const metrics = await dialog.evaluate((root) => {
      const edge = root.getBoundingClientRect();
      const body = root.querySelector<HTMLElement>('.export-body');
      const bodyRect = body?.getBoundingClientRect();
      const zeroWidth: string[] = [];
      const overflow: string[] = [];
      for (const element of root.querySelectorAll<HTMLElement>(
        'h2, h3, p, dt, dd, button, .refresh-menu-label, .refresh-menu-support, .export-sub, .change-line, .result-line, .selected-path, .meta-line.warn',
      )) {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (element.closest('.visually-hidden')) continue;
        if (!element.getClientRects().length) continue;
        const r = element.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) {
          zeroWidth.push(
            `${element.tagName}.${element.className}: ${element.textContent?.trim().slice(0, 40)}`,
          );
        }
        if (
          element.scrollWidth > element.clientWidth + 1 &&
          !['auto', 'scroll'].includes(style.overflowX) &&
          !element.matches('.mdc-icon-button')
        ) {
          overflow.push(
            `${element.tagName}.${element.className}: ${element.textContent?.trim().slice(0, 40)}`,
          );
        }
      }
      const textInside = (selector: string) =>
        [...root.querySelectorAll<HTMLElement>(selector)]
          .filter((element) => element.getClientRects().length)
          .map((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const rects = [...range.getClientRects()];
            return {
              text: element.textContent?.trim().slice(0, 40),
              inside:
                rects.length > 0 &&
                rects.every(
                  (r) =>
                    r.left >= edge.left - 0.5 && r.right <= edge.right + 0.5,
                ),
              elementInside:
                element.getBoundingClientRect().left >= edge.left - 0.5 &&
                element.getBoundingClientRect().right <= edge.right + 0.5,
              narrow:
                element.getBoundingClientRect().width > 0 &&
                element.getBoundingClientRect().height > 0,
            };
          });
      const buttons = [
        ...root.querySelectorAll<HTMLElement>('.export-actions button'),
      ].map((element) => {
        const r = element.getBoundingClientRect();
        const center = document.elementFromPoint(
          r.left + r.width / 2,
          r.top + r.height / 2,
        );
        return {
          text: element.textContent?.trim(),
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          inViewport:
            r.top >= -0.5 &&
            r.bottom <= innerHeight + 0.5 &&
            r.left >= -0.5 &&
            r.right <= innerWidth + 0.5,
          hit: Boolean(center && element.contains(center)),
        };
      });
      return {
        edge: {
          top: edge.top,
          bottom: edge.bottom,
          left: edge.left,
          right: edge.right,
          width: edge.width,
          height: edge.height,
        },
        viewport: { width: innerWidth, height: innerHeight },
        insideViewport:
          edge.top >= -0.5 &&
          edge.bottom <= innerHeight + 0.5 &&
          edge.left >= -0.5 &&
          edge.right <= innerWidth + 0.5,
        dialogOverflowX: root.scrollWidth - root.clientWidth,
        bodyOverflowX: body ? body.scrollWidth - body.clientWidth : 0,
        bodyHeight: bodyRect?.height ?? null,
        bodyScrollable: body ? body.scrollHeight >= body.clientHeight : false,
        zeroWidth,
        overflow,
        textInside: {
          warning: textInside('.meta-line.warn'),
          selected: textInside('.selected-path'),
          change: textInside('.change-line'),
          result: textInside('.result-line'),
          notes: textInside('.result-note'),
        },
        buttons,
      };
    });
    compactReport[state] = metrics;
    expect(metrics.insideViewport, state).toBe(true);
    expect(metrics.dialogOverflowX, state).toBeLessThanOrEqual(1);
    expect(metrics.bodyOverflowX, state).toBeLessThanOrEqual(1);
    expect(metrics.zeroWidth, state).toEqual([]);
    expect(metrics.overflow, state).toEqual([]);
    for (const list of Object.values(metrics.textInside)) {
      for (const item of list as {
        text: string;
        inside: boolean;
        elementInside: boolean;
        narrow: boolean;
      }[]) {
        expect(item.inside, `${state} ${item.text}`).toBe(true);
        expect(item.elementInside, `${state} ${item.text}`).toBe(true);
        expect(item.narrow, `${state} ${item.text}`).toBe(true);
      }
    }
    expect(metrics.buttons.length, state).toBeGreaterThan(0);
    for (const item of metrics.buttons) {
      expect(item.inViewport, `${state} button ${item.text}`).toBe(true);
      expect(item.hit, `${state} button ${item.text}`).toBe(true);
    }
    await expectNoSidewaysScroll(page);
    await collisions('[role="dialog"]', `${state}-collision`);
    return metrics;
  };

  for (const theme of ['light', 'dark'] as const)
    for (const viewport of [
      { width: 768, height: 650 },
      { width: 1440, height: 500 },
    ] as const) {
      const size = `${viewport.width}x${viewport.height}`;
      resetState({
        isAdmin: true,
        adminRole: 'delegated',
        orgPath: longPath,
        orgUnits: [
          ...defaultOrgUnits(),
          {
            orgUnitId: 'ou-long',
            name: longName,
            orgUnitPath: longPath,
            parentOrgUnitId: 'ou-students',
            writable: true,
          },
        ],
      });
      await openDetails(page, viewport.width, theme, viewport.height);
      await expect(page.locator('section.org')).toContainText(longPath);
      await expectNoSidewaysScroll(page);
      const cardZeroWidth = await page.evaluate(() => {
        const zero: string[] = [];
        for (const element of document.querySelectorAll<HTMLElement>(
          'section.account dt, section.account dd, section.account h2, section.org dt, section.org dd, section.org h2, section.attrs dt, section.attrs dd, section.attrs h2, .saved-line, .page-header h1, .page-header .subtitle, .actions button',
        )) {
          const style = getComputedStyle(element);
          if (style.display === 'none' || style.visibility === 'hidden')
            continue;
          if (element.closest('.visually-hidden')) continue;
          if (!element.getClientRects().length) continue;
          const r = element.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0)
            zero.push(
              `${element.tagName}: ${element.textContent?.trim().slice(0, 40)}`,
            );
        }
        return zero;
      });
      expect(cardZeroWidth, `card ${theme} ${size}`).toEqual([]);
      await page.locator('section.account').scrollIntoViewIfNeeded();
      await screenshot(page, `compact-card-${theme}-${size}`);
      await collisions(
        'section.account, section.org, section.attrs',
        `compact-card-${theme}-${size}`,
      );
      await page.locator('section.org').scrollIntoViewIfNeeded();
      await expect(page.locator('section.org')).toBeInViewport();
      const orgWrap = await page.locator('section.org').evaluate((element) => {
        const card = element.getBoundingClientRect();
        const facts = [
          ...element.querySelectorAll<HTMLElement>('.facts-list > div'),
        ];
        const row = facts.find((item) =>
          item.textContent?.includes('Organization unit'),
        );
        const value = row?.querySelector<HTMLElement>('dd');
        if (!value) throw new Error('No organization unit value');
        const range = document.createRange();
        range.selectNodeContents(value);
        return {
          overflow: value.scrollWidth - value.clientWidth,
          lines: [...range.getClientRects()].length,
          inside: [...range.getClientRects()].every(
            (line) =>
              line.left >= card.left - 0.5 && line.right <= card.right + 0.5,
          ),
          width: value.getBoundingClientRect().width,
        };
      });
      expect(orgWrap.overflow).toBeLessThanOrEqual(1);
      expect(orgWrap.lines).toBeGreaterThan(1);
      expect(orgWrap.inside).toBe(true);
      expect(orgWrap.width).toBeGreaterThan(0);
      await screenshot(page, `compact-org-card-${theme}-${size}`);

      // Suspend confirm with the warning line at this viewport.
      let dialog = await clickAction(page, 'suspend');
      await expect(dialog.locator('.meta-line.warn')).toContainText(
        'This user is a Google administrator.',
      );
      await dialogState(
        dialog,
        `suspend-confirm-${theme}-${size}`,
        viewport.width,
        viewport.height,
      );
      await screenshot(page, `compact-suspend-dialog-${theme}-${size}`);
      await dialog
        .locator('.export-actions button', { hasText: 'Cancel' })
        .click();
      await expect(dialog).toBeHidden();

      // Move to OU, with a 250-character destination path and the chooser.
      resetState({
        isAdmin: true,
        adminRole: 'delegated',
        orgPath: longPath,
        orgUnits: [
          ...defaultOrgUnits(),
          {
            orgUnitId: 'ou-long',
            name: longName,
            orgUnitPath: longPath,
            parentOrgUnitId: 'ou-students',
            writable: true,
          },
        ],
      });
      await openDetails(page, viewport.width, theme, viewport.height);
      dialog = await clickAction(page, 'move-org-unit');
      const longUnit = dialog.locator(
        '[role="treeitem"][data-ou-id="ou-long"]',
      );
      await expect(longUnit).toBeVisible();
      await longUnit.click();
      await expect(dialog.locator('.selected-path')).toContainText(longPath);
      await expect(dialog.locator('.change-line')).toContainText(longPath);
      await expect(dialog.locator('.meta-line.warn')).toContainText(
        'This user is a Google administrator.',
      );
      await dialogState(
        dialog,
        `move-destination-${theme}-${size}`,
        viewport.width,
        viewport.height,
      );
      await screenshot(page, `compact-move-destination-${theme}-${size}`);
      const moveBody = dialog.locator('.export-body');
      const bodyScroll = await moveBody.evaluate((body) => {
        body.scrollTop = body.scrollHeight;
        return {
          scrollHeight: body.scrollHeight,
          clientHeight: body.clientHeight,
          scrollTop: body.scrollTop,
          overflowX: body.scrollWidth - body.clientWidth,
        };
      });
      expect(bodyScroll.scrollHeight).toBeGreaterThan(bodyScroll.clientHeight);
      expect(bodyScroll.scrollTop).toBeGreaterThan(0);
      expect(bodyScroll.overflowX).toBeLessThanOrEqual(1);
      const bodyShows = await dialog.evaluate((root) => {
        const body = root.querySelector<HTMLElement>('.export-body')!;
        const bounds = body.getBoundingClientRect();
        return ['.meta-line.warn', '.change-line'].map((selector) => {
          const element = root.querySelector<HTMLElement>(selector)!;
          const r = element.getBoundingClientRect();
          return {
            selector,
            text: element.textContent?.trim().slice(0, 30),
            inside:
              r.width > 0 &&
              r.height > 0 &&
              r.left >= bounds.left - 0.5 &&
              r.right <= bounds.right + 0.5 &&
              r.top >= bounds.top - 0.5 &&
              r.bottom <= bounds.bottom + 0.5,
          };
        });
      });
      for (const item of bodyShows)
        expect(item.inside, `${item.selector} ${item.text}`).toBe(true);
      await screenshot(
        page,
        `compact-move-destination-bottom-${theme}-${size}`,
      );
      const moveButton = dialog.locator('.export-actions button', {
        hasText: 'Move user',
      });
      await moveButton.scrollIntoViewIfNeeded();
      await expect(moveButton).toBeInViewport();
      await moveButton.click();
      await expect(dialog.locator('.result-step')).toBeVisible();
      await expect(dialog.locator('.result-line')).toContainText(
        `${NAME} is in ${longPath}.`,
      );
      await dialogState(
        dialog,
        `move-result-${theme}-${size}`,
        viewport.width,
        viewport.height,
      );
      await screenshot(page, `compact-move-result-${theme}-${size}`);
      await dialog
        .locator('.export-actions button', { hasText: 'Done' })
        .click();
      await expect(dialog).toBeHidden();
      const saved = page.locator('section.account .saved-line');
      await expect(saved).toContainText('Organization unit saved to Google');
      await expect(page.locator('section.org')).toContainText(longPath);
      await expectNoSidewaysScroll(page);
      await screenshot(page, `compact-card-after-move-${theme}-${size}`);
      await collisions(
        'section.account, section.org, section.attrs',
        `compact-card-after-move-${theme}-${size}`,
      );
    }
  writeFileSync(
    join(shots, 'compact-report.json'),
    JSON.stringify(compactReport, null, 2),
  );
});

test('collision check of built states 02, 10, 11, and 17 in both themes and widths', async ({
  page,
}) => {
  test.skip(!collisionCheck, 'S4F3_COLLISION_CHECK is not set');
  await install(page);
  const { inspectState } = await import(pathToFileURL(collisionCheck!).href);
  const report: Record<string, unknown> = {};
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState();
      await openDetails(page, width, theme);
      let menu = await openMenu(page);
      for (const state of ['02', '17']) {
        const result = (await page.evaluate(inspectState, {
          rootsSelector: 'main, .mat-mdc-menu-panel',
        })) as {
          overlaps: unknown[];
          tightPairs: unknown[];
          clipped: { container: string }[];
          counts: Record<string, number>;
        };
        report[`state-${state}-${theme}-${width}`] = result;
        expect(result.overlaps, `state-${state}-${theme}-${width}`).toEqual([]);
        expect(result.tightPairs, `state-${state}-${theme}-${width}`).toEqual(
          [],
        );
        expect(
          result.clipped.filter((item) => item.container !== 'thead'),
          `state-${state}-${theme}-${width}`,
        ).toEqual([]);
        if (state === '02') {
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
          menu = await openMenu(page);
        }
      }
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      const dialog = await clickAction(page, 'suspend');
      const state10 = (await page.evaluate(inspectState, {
        rootsSelector: 'main, [role="dialog"]',
      })) as {
        overlaps: unknown[];
        tightPairs: unknown[];
        clipped: { container: string }[];
      };
      report[`state-10-${theme}-${width}`] = state10;
      expect(state10.overlaps, `state-10-${theme}-${width}`).toEqual([]);
      expect(state10.tightPairs, `state-10-${theme}-${width}`).toEqual([]);
      expect(
        state10.clipped.filter((item) => item.container !== 'thead'),
        `state-10-${theme}-${width}`,
      ).toEqual([]);
      await finishAction(page, dialog, 'suspend');
      await button(dialog, 'Done').click();
      await expect(dialog).toBeHidden();
      await expect(page.locator('section.account .saved-line')).toBeVisible();
      const state11 = (await page.evaluate(inspectState, {
        rootsSelector: 'main',
      })) as {
        overlaps: unknown[];
        tightPairs: unknown[];
        clipped: { container: string }[];
      };
      report[`state-11-${theme}-${width}`] = state11;
      expect(state11.overlaps, `state-11-${theme}-${width}`).toEqual([]);
      expect(state11.tightPairs, `state-11-${theme}-${width}`).toEqual([]);
      expect(
        state11.clipped.filter((item) => item.container !== 'thead'),
        `state-11-${theme}-${width}`,
      ).toEqual([]);
    }
  writeFileSync(
    join(shots, 'collision-report.json'),
    JSON.stringify(report, null, 2),
  );
});

test('the whole path runs with the keyboard alone, focus stays in the dialog and returns to Actions', async ({
  page,
}) => {
  await install(page);
  resetState();
  await openDetails(page, 1440, 'light');
  const heading = page.getByRole('heading', { name: NAME, exact: true });
  await expect(heading).toBeFocused();
  const actions = page.locator('.actions-menu button');
  for (let step = 0; step < 6; step += 1) {
    if (await actions.evaluate((element) => element === document.activeElement))
      break;
    await page.keyboard.press('Tab');
  }
  await expect(actions).toBeFocused();
  await page.keyboard.press('Enter');
  const menu = page.locator('.mat-mdc-menu-panel');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  expect(
    await page.evaluate(() => document.activeElement?.getAttribute('role')),
  ).toBe('menuitem');
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let step = 0; step < 10; step += 1) {
    expect(
      await dialog.evaluate((root) => root.contains(document.activeElement)),
    ).toBe(true);
    await page.keyboard.press('Tab');
  }
  let onConfirm = false;
  for (let step = 0; step < 15; step += 1) {
    const text = await page.evaluate(
      () =>
        (document.activeElement as HTMLElement | null)?.textContent?.trim() ??
        '',
    );
    if (
      text === 'Suspend user' &&
      (await dialog.evaluate((root) => root.contains(document.activeElement)))
    ) {
      onConfirm = true;
      break;
    }
    await page.keyboard.press('Tab');
  }
  expect(onConfirm).toBe(true);
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.result-step')).toBeVisible();
  let onDone = false;
  for (let step = 0; step < 10; step += 1) {
    const text = await page.evaluate(
      () =>
        (document.activeElement as HTMLElement | null)?.textContent?.trim() ??
        '',
    );
    if (text === 'Done') {
      onDone = true;
      break;
    }
    await page.keyboard.press('Tab');
  }
  expect(onDone).toBe(true);
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(actions).toBeFocused();
});
