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
import { expectFocusIndicator, focusResult } from './ui-focus';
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
    'E'.repeat(44),
  ].join('/');
const longName = 'E'.repeat(44);
/** A second 250-character path, the destination of the compact Move to OU dialog. */
const longDestPath =
  '/Students/' +
  [
    'P'.repeat(48),
    'Q'.repeat(48),
    'R'.repeat(48),
    'S'.repeat(48),
    'T'.repeat(44),
  ].join('/');
const longDestName = 'T'.repeat(44);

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
  'users:reset-password',
  'jobs:read',
  'jobs:manage',
  'devices:read',
  'connection:diagnose',
];
/** The scoped coverage of Lee Tran, the writer without Reset password (state 17). */
const writerCoverage = [
  { action: 'devices:read', coverage: 'scoped' as const },
  { action: 'users:read', coverage: 'scoped' as const },
  { action: 'users:write', coverage: 'scoped' as const },
  { action: 'users:bulk-actions', coverage: 'scoped' as const },
  { action: 'jobs:read', coverage: 'all' as const },
];

interface HeldGate {
  gate: Promise<void>;
  release: () => void;
}

function deferred(): HeldGate {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

interface JobFixture {
  action: AccountAction;
  destination: string | null;
  outcome: JobAccountOutcome;
  status: JobStatus;
  hold: HeldGate | null;
  applied: boolean;
}

interface State {
  suspended: boolean;
  suspensionReason: string | null;
  isAdmin: boolean;
  adminRole: 'super' | 'delegated';
  orgPath: string;
  actor: 'reviewer' | 'writer';
  grants: string[];
  actionsMode:
    | 'entries'
    | 'connection'
    | 'empty'
    | 'forbidden'
    | 'notfound'
    | 'unavailable';
  answeredActions: string[];
  proposed: number;
  exclusionReason: UserAccountExclusionReason;
  outcome: JobAccountOutcome;
  jobStatus: JobStatus;
  action: AccountAction | null;
  destination: string | null;
  holdJob: HeldGate | null;
  holdPrepare: HeldGate | null;
  holdDetail: HeldGate | null;
  holdDetailAt: number | null;
  displayQueue: string[];
  jobOverrides: Record<string, Partial<JobFixture>>;
  jobs: Record<string, JobFixture>;
  prepareOnce: { status: number; reason: string }[];
  confirmOnce: { status: number; reason: string }[];
  targetsOnce: { status: number; reason: string }[];
  holdTargets: HeldGate | null;
  holdTargetsAt: number | null;
  rowsOnce: { status: number; reason: string }[];
  holdRows: HeldGate | null;
  holdRowsAt: number | null;
  previews: number;
  currentPreviewId: string;
  prepareBodies: unknown[];
  prepareAnswers: number;
  confirmBodies: unknown[];
  confirmPaths: string[];
  actionsReads: number;
  detailReads: number;
  jobReads: number;
  rowsReads: number;
  jobReadsByDisplay: Record<string, number>;
  rowsReadsByDisplay: Record<string, number>;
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
    actor: 'reviewer',
    grants: [...fullGrants],
    actionsMode: 'entries',
    answeredActions: [],
    proposed: 1,
    exclusionReason: 'already-suspended',
    outcome: 'succeeded',
    jobStatus: 'completed',
    action: null,
    destination: null,
    holdJob: null,
    holdPrepare: null,
    holdDetail: null,
    holdDetailAt: null,
    displayQueue: [],
    jobOverrides: {},
    jobs: {},
    prepareOnce: [],
    confirmOnce: [],
    targetsOnce: [],
    holdTargets: null,
    holdTargetsAt: null,
    rowsOnce: [],
    holdRows: null,
    holdRowsAt: null,
    previews: 0,
    currentPreviewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a930',
    prepareBodies: [],
    prepareAnswers: 0,
    confirmBodies: [],
    confirmPaths: [],
    actionsReads: 0,
    detailReads: 0,
    jobReads: 0,
    rowsReads: 0,
    jobReadsByDisplay: {},
    rowsReadsByDisplay: {},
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

function writable(): boolean {
  return state.actor === 'writer' || state.grants.includes('users:write');
}

function actionEntries(): UserAccountActionEntry[] {
  if (!writable()) return [];
  const base: AccountAction[] = state.suspended
    ? ['reactivate', 'move-org-unit', 'sign-out', 'require-password-change']
    : ['suspend', 'move-org-unit', 'sign-out', 'require-password-change'];
  const entries: UserAccountActionEntry[] = base.map((action) => ({
    action,
    refusal: state.actionsMode === 'connection' ? 'connection-account' : null,
  }));
  /** The server answer includes Reset password only for a person who holds it. */
  if (state.actor === 'writer') return entries;
  if (state.grants.includes('users:reset-password'))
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

function jobDetail(displayId: string, job: JobFixture) {
  const action = job.action;
  const outcome = job.outcome;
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
    displayId,
    revision: 2,
    action: jobAction[action],
    status: job.status,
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

function applyOutcome(job: JobFixture): void {
  if (job.outcome !== 'succeeded') return;
  if (job.action === 'suspend') {
    state.suspended = true;
    state.suspensionReason = 'ADMIN';
  } else if (job.action === 'reactivate') {
    state.suspended = false;
    state.suspensionReason = null;
  } else if (job.action === 'move-org-unit' && job.destination) {
    state.orgPath = job.destination;
  }
}

function rowsAnswer(job: JobFixture) {
  const action = job.action;
  const outcome = job.outcome;
  const before = state.suspended;
  const beforePath = state.orgPath;
  const [currentValue, newValue] =
    action === 'move-org-unit'
      ? [beforePath, job.destination ?? DEST]
      : action === 'suspend'
        ? [before, true]
        : action === 'reactivate'
          ? [before, false]
          : (jobValues[action] ?? [null, null]);
  if (!job.applied) {
    applyOutcome(job);
    job.applied = true;
  }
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
      identity:
        state.actor === 'writer'
          ? {
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              displayName: 'Lee Tran',
              permissionVersion: 1,
              permissions: [],
              grants: [],
              assetCoverage: writerCoverage,
              preferences: { theme: 'system', navigationCollapsed: false },
            }
          : {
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
  if (path === '/api/access/me')
    return json({
      assetCoverage:
        state.actor === 'writer'
          ? writerCoverage
          : state.grants.map((action) => ({ action, coverage: 'all' })),
      scopeRevision: 1,
      assignments: [],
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
    if (!writable()) {
      state.answeredActions = [];
      return json({ reason: 'forbidden' }, 403);
    }
    if (state.actionsMode === 'forbidden') {
      state.answeredActions = [];
      return json({ reason: 'forbidden' }, 403);
    }
    if (state.actionsMode === 'notfound') {
      state.answeredActions = [];
      return json({ reason: 'user-not-found' }, 404);
    }
    if (state.actionsMode === 'unavailable') {
      state.answeredActions = [];
      return json({ reason: 'users-unavailable' }, 503);
    }
    if (state.actionsMode === 'empty') {
      state.answeredActions = [];
      return json({ actions: [] });
    }
    const entries = actionEntries();
    state.answeredActions = entries.map((entry) => entry.action);
    return json({ actions: entries });
  }
  if (path === '/api/users/account-org-units') return json(treeAnswer());
  if (path === '/api/users/account-previews' && request.method() === 'POST') {
    const body = request.postDataJSON();
    state.prepareBodies.push(body);
    if (state.holdPrepare) await state.holdPrepare.gate;
    state.prepareAnswers += 1;
    const refusal = state.prepareOnce.shift();
    if (refusal) return json({ reason: refusal.reason }, refusal.status);
    return json(previewAnswer(body));
  }
  if (/^\/api\/users\/account-previews\/[^/]+\/targets$/.test(path)) {
    state.targetsReads += 1;
    const read = state.targetsReads;
    if (state.holdTargets && state.holdTargetsAt === read)
      await state.holdTargets.gate;
    const refusal = state.targetsOnce.shift();
    if (refusal) return json({ reason: refusal.reason }, refusal.status);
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
    state.confirmPaths.push(path);
    const body = userAccountPreviewConfirmRequestSchema.parse(
      request.postDataJSON(),
    );
    if (body.digest !== digest)
      return json({ reason: 'preview-conflict' }, 409);
    const refusal = state.confirmOnce.shift();
    if (refusal) return json({ reason: refusal.reason }, refusal.status);
    const displayId = state.displayQueue.shift() ?? DISPLAY_ID;
    const over = state.jobOverrides[displayId] ?? {};
    state.jobs[displayId] = {
      action: over.action ?? state.action ?? 'suspend',
      destination:
        over.destination !== undefined
          ? over.destination
          : (state.destination ?? null),
      outcome: over.outcome ?? state.outcome,
      status: over.status ?? state.jobStatus,
      hold: over.hold !== undefined ? over.hold : state.holdJob,
      applied: false,
    };
    return json(
      userAccountJobReceiptSchema.parse({
        jobId: JOB_ID,
        displayId,
      }),
    );
  }
  if (path === '/api/jobs/activity') return json({ summary: null });
  const rowsMatch = /^\/api\/jobs\/([^/]+)\/account-rows$/.exec(path);
  if (rowsMatch) {
    const displayId = decodeURIComponent(rowsMatch[1]);
    const job = state.jobs[displayId];
    if (!job) return json({ reason: 'job-not-found' }, 404);
    state.rowsReads += 1;
    state.rowsReadsByDisplay[displayId] =
      (state.rowsReadsByDisplay[displayId] ?? 0) + 1;
    const read = state.rowsReadsByDisplay[displayId];
    if (state.holdRows && state.holdRowsAt === read) await state.holdRows.gate;
    const refusal = state.rowsOnce.shift();
    if (refusal) return json({ reason: refusal.reason }, refusal.status);
    const answerRows = rowsAnswer(job);
    return json(answerRows);
  }
  const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
  if (jobMatch) {
    const displayId = decodeURIComponent(jobMatch[1]);
    state.jobReads += 1;
    state.jobReadsByDisplay[displayId] =
      (state.jobReadsByDisplay[displayId] ?? 0) + 1;
    const job = state.jobs[displayId];
    if (!job) return json({ reason: 'job-not-found' }, 404);
    if (job.hold) await job.hold.gate;
    return json(jobDetail(displayId, job));
  }
  if (path === `/api/users/${USER_ID}`) {
    state.detailReads += 1;
    const read = state.detailReads;
    const body = { user: detail() };
    if (state.holdDetail && state.holdDetailAt === read)
      await state.holdDetail.gate;
    return json(body);
  }
  if (path === `/api/users/${LEE_ID}`) {
    state.detailReads += 1;
    return json({ user: detail(LEE_ID) });
  }
  if (path === '/api/customer') return json({ customer: null });
  if (path === '/api/google-connection') return json({ connection: null });
  if (path === '/api/google-connection/health') return json({ health: null });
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

async function reachByTab(page: Page, target: Locator): Promise<void> {
  for (let press = 0; press < 80; press += 1) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab does not reach the control.');
}

async function openActionByKeyboard(
  page: Page,
  action: AccountAction,
): Promise<Locator> {
  const trigger = page.locator('.actions-menu button');
  await expect(trigger).toBeVisible();
  await reachByTab(page, trigger);
  await page.keyboard.press('Enter');
  const menu = page.locator('.mat-mdc-menu-panel');
  await expect(menu).toBeVisible();
  await settleMenu(menu);
  const label = actionLabels[action];
  for (let press = 0; press < 10; press += 1) {
    const text = await page.evaluate(
      () =>
        (document.activeElement as HTMLElement | null)?.textContent?.trim() ??
        '',
    );
    if (text === label) break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(
    menu.locator('[mat-menu-item]', { hasText: label }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#account-title')).toBeFocused();
  return dialog;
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
const menuLabelsWithReset = [...menuLabels, 'Reset password'];

test('states 02, 10, 11, and 17 in both themes at 1440 and 320 pixels', async ({
  page,
}) => {
  await install(page);
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState();
      await openDetails(page, width, theme);
      expect(state.answeredActions).toContain('reset-password');
      const menu = await openMenu(page);
      await expect(menu.locator('.refresh-menu-label')).toHaveText(
        menuLabelsWithReset,
      );
      await expect(menu.getByRole('menuitem')).toHaveCount(5);
      await expect(
        menu.locator('[mat-menu-item]', { hasText: 'Reset password' }),
      ).toContainText('Replaces the password now');
      await screenshot(page, `state-02-actions-menu-${theme}-${width}`);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      resetState({ actor: 'writer', grants: [] });
      await openDetails(page, width, theme);
      expect(state.answeredActions).toEqual([
        'suspend',
        'move-org-unit',
        'sign-out',
        'require-password-change',
      ]);
      const state17 = await openMenu(page);
      await expect(state17.locator('.refresh-menu-label')).toHaveText(
        menuLabels,
      );
      await expect(state17.getByRole('menuitem')).toHaveCount(4);
      await expect(state17).not.toContainText('Reset password');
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
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 320] as const) {
      resetState({ actionsMode: 'connection' });
      await openDetails(page, width, theme);
      const menu = await openMenu(page);
      const items = menu.locator('[mat-menu-item]');
      await expect(items).toHaveCount(5);
      for (let index = 0; index < 5; index += 1) {
        const item = items.nth(index);
        await expect(item).toBeDisabled();
        const support = item.locator('.refresh-menu-support');
        await expect(support).toHaveText('Used for the Google connection');
        expect(await menuTextContrast(support)).toBeGreaterThanOrEqual(4.5);
      }
      await screenshot(page, `connection-account-${theme}-${width}`);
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
    expect(menu.items).toHaveLength(5);
    for (const [index, item] of menu.items.entries()) {
      const hasSupport = index >= 3;
      expect(item.height).toBeCloseTo(hasSupport ? 64 : 48, 0);
      expect(item.paddingTop).toBe(hasSupport ? '8px' : item.paddingTop);
      expect(item.paddingBottom).toBe(hasSupport ? '8px' : item.paddingBottom);
      expect(item.labelLeftOffset).toBeCloseTo(12, 0);
      expect(item.labelFont).toContain('Roboto');
      expect(item.labelWeight).toBe('500');
      expect(item.labelSize).toBe('12.25px');
      expect(item.labelLineHeight).toBe('17.5px');
      expect(item.labelLines).toBe(1);
      if (hasSupport) {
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
    await expect(narrowMenu.getByRole('menuitem')).toHaveCount(5);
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

  const compactActions: AccountAction[] = [
    'suspend',
    'reactivate',
    'move-org-unit',
    'sign-out',
    'require-password-change',
  ];

  for (const theme of ['light', 'dark'] as const)
    for (const viewport of [
      { width: 768, height: 650 },
      { width: 1440, height: 500 },
    ] as const) {
      const size = `${viewport.width}x${viewport.height}`;
      expect(longPath).toHaveLength(250);
      expect(longDestPath).toHaveLength(250);
      expect(longDestPath).not.toBe(longPath);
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
          {
            orgUnitId: 'ou-dest-long',
            name: longDestName,
            orgUnitPath: longDestPath,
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

      for (const action of compactActions) {
        const dialog = await clickAction(page, action);
        if (action === 'move-org-unit') {
          const destUnit = dialog.locator(
            '[role="treeitem"][data-ou-id="ou-dest-long"]',
          );
          await expect(destUnit).toBeVisible();
          await destUnit.click();
          await expect(dialog.locator('.selected-path')).toContainText(
            longDestPath,
          );
          await expect(dialog.locator('.change-line')).toContainText(
            longDestPath,
          );
        }
        if (action === 'reactivate') {
          await expect(dialog.locator('.meta-line.warn')).toHaveCount(0);
        } else {
          await expect(dialog.locator('.meta-line.warn')).toContainText(
            'This user is a Google administrator.',
          );
        }
        await dialogState(
          dialog,
          `${action}-confirm-${theme}-${size}`,
          viewport.width,
          viewport.height,
        );
        await screenshot(page, `compact-${action}-confirm-${theme}-${size}`);
        if (action === 'move-org-unit') {
          const changeScroll = await dialog
            .locator('.change-line')
            .evaluate((element) => {
              element.scrollTop = element.scrollHeight;
              return {
                scrollHeight: element.scrollHeight,
                clientHeight: element.clientHeight,
                scrollTop: element.scrollTop,
                overflowX: element.scrollWidth - element.clientWidth,
              };
            });
          expect(changeScroll.scrollHeight).toBeGreaterThan(
            changeScroll.clientHeight,
          );
          expect(changeScroll.scrollTop).toBeGreaterThan(0);
          expect(changeScroll.overflowX).toBeLessThanOrEqual(1);
        }
        const bodyScroll = await dialog
          .locator('.export-body')
          .evaluate((body) => {
            body.scrollTop = body.scrollHeight;
            return {
              scrollHeight: body.scrollHeight,
              clientHeight: body.clientHeight,
              scrollTop: body.scrollTop,
              overflowX: body.scrollWidth - body.clientWidth,
            };
          });
        if (bodyScroll.scrollHeight > bodyScroll.clientHeight)
          expect(bodyScroll.scrollTop).toBeGreaterThan(0);
        expect(bodyScroll.overflowX).toBeLessThanOrEqual(1);
        if (action === 'move-org-unit') {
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
        }
        await dialogState(
          dialog,
          `${action}-confirm-bottom-${theme}-${size}`,
          viewport.width,
          viewport.height,
        );
        await screenshot(
          page,
          `compact-${action}-confirm-bottom-${theme}-${size}`,
        );
        const submit = dialog.locator('.export-actions button', {
          hasText: actionSubmit[action],
        });
        await expect(submit).toBeInViewport();
        await submit.click();
        await expect(dialog.locator('.result-step')).toBeVisible();
        const expectedLine =
          action === 'move-org-unit'
            ? `${NAME} is in ${longDestPath}.`
            : actionDone[action];
        await expect(dialog.locator('.result-line')).toContainText(
          expectedLine,
        );
        await dialogState(
          dialog,
          `${action}-result-${theme}-${size}`,
          viewport.width,
          viewport.height,
        );
        await screenshot(page, `compact-${action}-result-${theme}-${size}`);
        await dialog
          .locator('.export-actions button', { hasText: 'Done' })
          .click();
        await expect(dialog).toBeHidden();
        const saved = page.locator('section.account .saved-line');
        await expect(saved).toContainText(actionSaved[action]);
        if (action === 'move-org-unit')
          await expect(page.locator('section.org')).toContainText(longDestPath);
        if (action === 'suspend') {
          await expect(
            page.locator('section.account .facts-list > div', {
              hasText: 'Status',
            }),
          ).toContainText('Suspended');
          await expect(
            page.locator('section.account .facts-list > div', {
              hasText: 'Suspension reason',
            }),
          ).toContainText('Suspended by an administrator');
        }
        if (action === 'reactivate') {
          await expect(
            page.locator('section.account .facts-list > div', {
              hasText: 'Status',
            }),
          ).toContainText('Active');
        }
        await expectNoSidewaysScroll(page);
      }
      await page.locator('section.account').scrollIntoViewIfNeeded();
      await screenshot(page, `compact-card-after-all-${theme}-${size}`);
      await collisions(
        'section.account, section.org, section.attrs',
        `compact-card-after-all-${theme}-${size}`,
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
      const check = async (state: string) => {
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
      };
      await check('02');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      resetState({ actor: 'writer', grants: [] });
      await openDetails(page, width, theme);
      menu = await openMenu(page);
      expect(state.answeredActions).toEqual([
        'suspend',
        'move-org-unit',
        'sign-out',
        'require-password-change',
      ]);
      await check('17');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      resetState();
      await openDetails(page, width, theme);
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

test('the keyboard path holds focus, honors Escape, and returns focus for Suspend and Move to OU in both themes and widths', async ({
  page,
}) => {
  await install(page);
  const actionsButton = page.locator('.actions-menu button');
  const raf = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(null)),
          ),
        ),
    );
  for (const theme of ['light', 'dark'] as const)
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 320, height: 800 },
    ] as const)
      for (const action of ['suspend', 'move-org-unit'] as const) {
        const size = `${viewport.width}x${viewport.height}`;
        const reach = async (target: Locator) => {
          for (let press = 0; press < 80; press += 1) {
            if (
              await target.evaluate(
                (element) => element === document.activeElement,
              )
            )
              return;
            await page.keyboard.press('Tab');
          }
          throw new Error('Tab does not reach the control.');
        };
        const inDialog = (dialog: Locator) =>
          dialog.evaluate((root) => root.contains(document.activeElement));
        const openByKeyboard = async (): Promise<Locator> => {
          await reach(actionsButton);
          await expect(actionsButton).toBeFocused();
          await page.keyboard.press('Enter');
          const menu = page.locator('.mat-mdc-menu-panel');
          await expect(menu).toBeVisible();
          await settleMenu(menu);
          expect(
            await page.evaluate(() =>
              document.activeElement?.getAttribute('role'),
            ),
          ).toBe('menuitem');
          if (action === 'move-org-unit') {
            for (let press = 0; press < 8; press += 1) {
              const text = await page.evaluate(
                () =>
                  (
                    document.activeElement as HTMLElement | null
                  )?.textContent?.trim() ?? '',
              );
              if (text === 'Move to OU') break;
              await page.keyboard.press('ArrowDown');
            }
            await expect(
              menu.locator('[mat-menu-item]', { hasText: 'Move to OU' }),
            ).toBeFocused();
          } else {
            await expect(
              menu.locator('[mat-menu-item]', { hasText: 'Suspend' }),
            ).toBeFocused();
          }
          await page.keyboard.press('Enter');
          await expect(menu).toBeHidden();
          const dialog = page.getByRole('dialog');
          await expect(dialog).toBeVisible();
          await expect(dialog.locator('#account-title')).toBeFocused();
          return dialog;
        };
        const chooseByKeyboard = async (dialog: Locator) => {
          await expect(dialog.locator('[role="treeitem"]')).toHaveCount(4);
          await reach(dialog.getByRole('searchbox'));
          await page.keyboard.press('Tab');
          const focusedOu = () =>
            page.evaluate(() =>
              (document.activeElement as HTMLElement | null)?.getAttribute(
                'data-ou-id',
              ),
            );
          for (
            let press = 0;
            press < 8 && (await focusedOu()) !== 'ou-students-middle';
            press += 1
          )
            await page.keyboard.press('ArrowDown');
          await expect(
            dialog.locator(
              '[role="treeitem"][data-ou-id="ou-students-middle"]',
            ),
          ).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(dialog.locator('.selected-path')).toContainText(DEST);
          await expect(dialog.locator('.change-line')).toContainText(DEST);
        };
        const staysInside = async (dialog: Locator) => {
          for (let press = 0; press < 8; press += 1) {
            expect(await inDialog(dialog), `${theme} ${size} ${action}`).toBe(
              true,
            );
            await page.keyboard.press('Tab');
          }
        };

        // A held preview: Escape closes, focus stays inside before Escape, and no confirm
        // is sent when the answer arrives after the dialog closed.
        const holdPrepare = deferred();
        resetState({ holdPrepare });
        await openDetails(page, viewport.width, theme, viewport.height);
        let dialog = await openByKeyboard();
        await staysInside(dialog);
        if (action === 'move-org-unit') await chooseByKeyboard(dialog);
        await reach(button(dialog, actionSubmit[action]));
        await expect(button(dialog, actionSubmit[action])).toBeFocused();
        await page.keyboard.press('Enter');
        await expect.poll(() => state.prepareBodies.length).toBe(1);
        await expect(dialog.locator('#account-title')).toBeFocused();
        expect(await inDialog(dialog)).toBe(true);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(actionsButton).toBeFocused();
        holdPrepare.release();
        await expect.poll(() => state.prepareAnswers).toBe(1);
        await raf();
        await expect(dialog).toBeHidden();
        expect(state.prepareBodies).toHaveLength(1);
        expect(state.confirmBodies).toHaveLength(0);

        // The complete keyboard path: preview, result, Done, and focus on Actions.
        resetState();
        await openDetails(page, viewport.width, theme, viewport.height);
        dialog = await openByKeyboard();
        await expect(dialog.locator('#account-title')).toBeFocused();
        await staysInside(dialog);
        if (action === 'move-org-unit') await chooseByKeyboard(dialog);
        await reach(button(dialog, actionSubmit[action]));
        await expect(button(dialog, actionSubmit[action])).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(dialog.locator('.result-step')).toBeVisible();
        await expect(dialog.locator('.result-step')).toBeFocused();
        expect(await inDialog(dialog)).toBe(true);
        await reach(button(dialog, 'Done'));
        await expect(button(dialog, 'Done')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(dialog).toBeHidden();
        await expect(actionsButton).toBeFocused();
        expect(state.prepareBodies).toEqual([
          {
            userId: USER_ID,
            action,
            destination: action === 'move-org-unit' ? DEST : null,
          },
        ]);
        expect(state.confirmBodies).toEqual([{ digest, typedPhrase: null }]);
      }
});

test('a double click at real coordinates sends one preview and one confirm after a fast refusal', async ({
  page,
}) => {
  await install(page);
  resetState({ prepareOnce: [{ status: 409, reason: 'scope-changed' }] });
  await openDetails(page);
  const dialog = await clickAction(page, 'suspend');
  const submit = button(dialog, 'Suspend user');
  const box = (await submit.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width - 38, box.y + box.height / 2, {
    delay: 100,
  });
  await expect(button(dialog, 'Try again')).toBeVisible();
  expect(state.prepareBodies).toHaveLength(1);
  expect(state.confirmBodies).toHaveLength(0);
  await button(dialog, 'Try again').click();
  await expect(dialog.locator('.result-step')).toBeVisible();
  expect(state.prepareBodies).toHaveLength(2);
  expect(state.confirmBodies).toHaveLength(1);
});

test('a double click at real coordinates sends one confirm after a fast unclear answer, and keyboard Retry works', async ({
  page,
}) => {
  await install(page);
  resetState({
    confirmOnce: [{ status: 503, reason: 'orchestration-unavailable' }],
  });
  await openDetails(page);
  const dialog = await clickAction(page, 'suspend');
  const submit = button(dialog, 'Suspend user');
  const box = (await submit.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width - 38, box.y + box.height / 2, {
    delay: 100,
  });
  await expect(button(dialog, 'Retry')).toBeVisible();
  expect(state.confirmBodies).toHaveLength(1);
  expect(state.prepareBodies).toHaveLength(1);
  const retry = button(dialog, 'Retry');
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.result-step')).toBeVisible();
  expect(state.confirmBodies).toHaveLength(2);
  expect(state.prepareBodies).toHaveLength(1);
  expect(state.confirmPaths).toHaveLength(2);
  expect(state.confirmPaths[0]).toBe(state.confirmPaths[1]);
  expect(state.confirmBodies[0]).toEqual(state.confirmBodies[1]);
});

test('a double click at real coordinates sends one preview and one confirm on fast success and keeps the result open', async ({
  page,
}) => {
  await install(page);
  resetState();
  await openDetails(page);
  const dialog = await clickAction(page, 'suspend');
  const submit = button(dialog, 'Suspend user');
  const box = (await submit.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width - 38, box.y + box.height / 2, {
    delay: 100,
  });
  await expect(dialog.locator('.result-step')).toBeVisible();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  );
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.result-step')).toBeVisible();
  expect(state.prepareBodies).toHaveLength(1);
  expect(state.confirmBodies).toHaveLength(1);
});

test('an older record answer does not replace a newer card while the Actions answer refreshes', async ({
  page,
}) => {
  await install(page);
  const hold = deferred();
  resetState({ holdDetail: hold, holdDetailAt: 2 });
  await openDetails(page);
  let dialog = await clickAction(page, 'suspend');
  await button(dialog, 'Suspend user').click();
  await expect(dialog.locator('.result-step')).toBeVisible();
  await button(dialog, 'Done').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('section.account .saved-line')).toContainText(
    'Status saved to Google',
  );
  await expect.poll(() => state.detailReads).toBe(2);
  const menu = await openMenu(page);
  await expect(menu.locator('.refresh-menu-label')).toHaveText([
    'Reactivate',
    'Move to OU',
    'Sign out',
    'Require password change',
    'Reset password',
  ]);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  const status = page.locator('section.account .facts-list > div', {
    hasText: 'Status',
  });
  await expect(status).toContainText('Active');

  dialog = await clickAction(page, 'reactivate');
  await button(dialog, 'Reactivate user').click();
  await expect(dialog.locator('.result-step')).toBeVisible();
  await button(dialog, 'Done').click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => state.detailReads).toBe(3);
  await expect(status).toContainText('Active');
  hold.release();
  await expect.poll(() => state.detailReads).toBe(3);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  );
  await expect(status).toContainText('Active');
  await expect(page.locator('section.account')).not.toContainText(
    'Suspension reason',
  );
});

test('Close keeps one reader for each job while another action runs and results arrive out of order', async ({
  page,
}) => {
  await install(page);
  const suspendHold = deferred();
  const signOutHold = deferred();
  resetState({
    displayQueue: ['UAC-002', 'UAC-003'],
    jobOverrides: {
      'UAC-002': { hold: suspendHold, outcome: 'succeeded' },
      'UAC-003': { hold: signOutHold, outcome: 'succeeded' },
    },
  });
  await openDetails(page);
  let dialog = await clickAction(page, 'suspend');
  await button(dialog, 'Suspend user').click();
  await expect(dialog.locator('#account-sub')).toContainText(
    'Job UAC-002 · Running',
  );
  await expect.poll(() => state.jobReadsByDisplay['UAC-002']).toBe(1);
  await dialog.locator('.export-actions button', { hasText: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('section.account .saved-line')).toContainText(
    'The job is still running.',
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  );
  expect(state.jobReadsByDisplay['UAC-002']).toBe(1);

  dialog = await clickAction(page, 'sign-out');
  await button(dialog, 'Cancel').click();
  await expect(dialog).toBeHidden();
  expect(state.jobReadsByDisplay['UAC-002']).toBe(1);
  expect(state.confirmBodies).toHaveLength(1);

  dialog = await clickAction(page, 'sign-out');
  await button(dialog, 'Sign out user').click();
  await expect(dialog.locator('#account-sub')).toContainText(
    'Job UAC-003 · Running',
  );
  await expect.poll(() => state.jobReadsByDisplay['UAC-003']).toBe(1);
  expect(state.jobReadsByDisplay['UAC-002']).toBe(1);

  signOutHold.release();
  await expect(dialog.locator('.result-step')).toBeVisible();
  await expect(dialog.locator('.result-line')).toContainText(
    actionDone['sign-out'],
  );
  await button(dialog, 'Done').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('section.account .saved-line')).toContainText(
    actionSaved['sign-out'],
  );
  const status = page.locator('section.account .facts-list > div', {
    hasText: 'Status',
  });
  await expect(status).toContainText('Active');
  await expect.poll(() => state.rowsReadsByDisplay['UAC-003']).toBe(1);

  suspendHold.release();
  await expect.poll(() => state.rowsReadsByDisplay['UAC-002']).toBe(1);
  await expect(status).toContainText('Suspended');
  await expect(
    page.locator('section.account .facts-list > div', {
      hasText: 'Suspension reason',
    }),
  ).toContainText('Suspended by an administrator');
  await expect(page.locator('section.account .saved-line')).toContainText(
    actionSaved['sign-out'],
  );
  expect(state.jobReadsByDisplay['UAC-002']).toBe(1);
  const menu = await openMenu(page);
  await expect(menu.locator('.refresh-menu-label')).toHaveText([
    'Reactivate',
    'Move to OU',
    'Sign out',
    'Require password change',
    'Reset password',
  ]);
  await page.keyboard.press('Escape');
});

test('keyboard Retry on a held target read keeps focus inside and Escape closes without a confirm', async ({
  page,
}) => {
  await install(page);
  const hold = deferred();
  resetState({
    proposed: 0,
    exclusionReason: 'already-suspended',
    targetsOnce: [{ status: 503, reason: 'users-unavailable' }],
    holdTargets: hold,
    holdTargetsAt: 2,
  });
  await openDetails(page);
  const actionsButton = page.locator('.actions-menu button');
  const dialog = await openActionByKeyboard(page, 'suspend');
  await reachByTab(page, button(dialog, 'Suspend user'));
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.action-note')).toContainText(
    'Campus Commander could not read the results. Retry.',
  );
  await expect.poll(() => state.targetsReads).toBe(1);
  expect(state.confirmBodies).toHaveLength(0);
  const retry = button(dialog, 'Retry');
  await reachByTab(page, retry);
  await page.keyboard.press('Enter');
  await expect.poll(() => state.targetsReads).toBe(2);
  await expect(dialog.locator('#account-title')).toBeFocused();
  expect(
    await dialog.evaluate((root) => root.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(actionsButton).toBeFocused();
  hold.release();
  await settle(page);
  await expect(dialog).toBeHidden();
  expect(state.confirmBodies).toHaveLength(0);
  expect(state.targetsReads).toBe(2);
});

test('keyboard Retry on a held result read keeps focus inside, Escape closes, and the outcome lands on the card', async ({
  page,
}) => {
  await install(page);
  const hold = deferred();
  resetState({
    rowsOnce: [{ status: 503, reason: 'job-results-unavailable' }],
    holdRows: hold,
    holdRowsAt: 2,
  });
  await openDetails(page);
  const actionsButton = page.locator('.actions-menu button');
  const dialog = await openActionByKeyboard(page, 'suspend');
  await reachByTab(page, button(dialog, 'Suspend user'));
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.action-note')).toContainText(
    'Campus Commander could not read the results. Retry.',
  );
  await expect.poll(() => state.rowsReads).toBe(1);
  const retry = button(dialog, 'Retry');
  await reachByTab(page, retry);
  await page.keyboard.press('Enter');
  await expect.poll(() => state.rowsReads).toBe(2);
  await expect(dialog.locator('#account-title')).toBeFocused();
  expect(
    await dialog.evaluate((root) => root.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(actionsButton).toBeFocused();
  hold.release();
  await expect(page.locator('section.account .saved-line')).toContainText(
    actionSaved['suspend'],
  );
  await expect(
    page.locator('section.account .facts-list > div', { hasText: 'Status' }),
  ).toContainText('Suspended');
  await expect(dialog).toBeHidden();
  expect(state.rowsReads).toBe(2);
  expect(state.jobReadsByDisplay['UAC-002']).toBe(1);
});

test.describe('S4-V1 F5 Suspend one focus rings and labels', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of ['light', 'dark'] as const)
    test(`F5 Suspend one at 768x650 ${theme}`, async ({ page }) => {
      await install(page);
      resetState();
      await openDetails(page, 768, theme, 650);
      await clickAction(page, 'suspend');
      const seen: { kind: string; name: string; disabled: boolean }[] = [];
      for (let press = 0; press < 20; press += 1) {
        await page.keyboard.press('Tab');
        const tag = await page.evaluate(
          () => document.activeElement?.tagName ?? '',
        );
        if (tag === 'INPUT') continue;
        const result = await expectFocusIndicator(page);
        seen.push({
          kind: result.kind,
          name: result.name,
          disabled: result.disabled,
        });
        if (result.name === 'Suspend user') {
          expect(result.disabled, 'Suspend user enabled').toBe(false);
          break;
        }
      }
      for (const required of [
        'Help for account actions',
        'Close',
        'Cancel',
        'Suspend user',
      ])
        expect(
          seen.some((entry) => entry.name === required),
          `Suspend ${theme} focus reaches ${required}`,
        ).toBe(true);
      // Control: restoring the Material focus layer to 0.12 lightens the filled action to
      // 4.12:1 behind its label. The settled read must fail on label contrast, not its ring.
      await page.addStyleTag({
        content:
          '.export-dialog .mat-mdc-unelevated-button { --mat-button-filled-focus-state-layer-opacity: 0.12 !important; }',
      });
      const layered = await focusResult(page);
      expect(layered.name, 'Suspend control focused action').toBe(
        'Suspend user',
      );
      expect(layered.ring.style, 'Suspend control ring style').toBe('solid');
      expect(
        layered.ring.contrast,
        'Suspend control ring contrast',
      ).toBeGreaterThanOrEqual(3);
      expect(
        layered.label?.contrast ?? 99,
        'Suspend control label contrast against the lightened fill',
      ).toBeLessThan(4.5);
      let rejected = '';
      try {
        await expectFocusIndicator(page);
      } catch (error) {
        rejected = error instanceof Error ? error.message : String(error);
      }
      expect(
        rejected,
        'Suspend control rejected for its label contrast',
      ).toContain('label contrast');
    });
});
