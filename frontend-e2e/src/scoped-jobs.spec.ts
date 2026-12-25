import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installLiveStreams, liveStreams } from './live-streams';
import { headerGaps } from './ui-geometry';

/**
 * OU access S3-F1: the Jobs caption and the job and schedule controls of a scoped
 * person. Every person holds asset coverage only, with no asset grant.
 * State 11 of docs/ui/designs/2026-11-30-ou-access-11-scoped-jobs.png.
 */

const shotsDir =
  process.env['SCOPED_JOBS_SHOTS'] ??
  path.join(process.cwd(), 'dist', 'scoped-jobs-shots');

const customerId = 'C0123456';
const frozenNow = '2026-11-30T14:46:05.000Z';
const observedAt = frozenNow;

test.use({ timezoneId: 'America/New_York' });

const admin = {
  id: '11111111-1111-4111-8111-111111111111',
  displayName: 'Review administrator',
};
const ana = {
  id: '22222222-2222-4222-8222-222222222222',
  displayName: 'Ana Diaz',
};
const lee = {
  id: '33333333-3333-4333-8333-333333333333',
  displayName: 'Lee Tran',
};
const maya = {
  id: '44444444-4444-4444-8444-444444444444',
  displayName: 'Maya Chen',
};
const priya = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  displayName: 'Priya Nair',
};

type Coverage = {
  action: string;
  coverage: 'scoped' | 'all';
};
type Persona = {
  identity: { id: string; displayName: string };
  coverage: Coverage[];
  assignments: Array<{ roleName: string; collectionName: string }>;
  grants: Array<{
    action: string;
    scope: { kind: 'district'; customerId: string };
  }>;
  manager: boolean;
};

/** Ana Diaz holds Tech Lead with Job Read over North Cluster (state 11). */
const anaViewer: Persona = {
  identity: ana,
  coverage: [{ action: 'jobs:read', coverage: 'scoped' }],
  assignments: [{ roleName: 'Tech Lead', collectionName: 'North Cluster' }],
  grants: [],
  manager: false,
};

/** A scoped manager over North Cluster: Job Manage overrides Job Read in coverage. */
const priyaManager: Persona = {
  identity: priya,
  coverage: [
    { action: 'jobs:read', coverage: 'scoped' },
    { action: 'jobs:manage', coverage: 'scoped' },
  ],
  assignments: [{ roleName: 'Job Manager', collectionName: 'North Cluster' }],
  grants: [],
  manager: true,
};

/** Lee Tran is a technician of one school, with device rights and no job permission. */
const leeTechnician: Persona = {
  identity: lee,
  coverage: ['devices:read', 'devices:write', 'devices:bulk-actions'].map(
    (action) => ({ action, coverage: 'scoped' }),
  ),
  assignments: [{ roleName: 'Technician', collectionName: 'Smith School' }],
  grants: [],
  manager: false,
};

/** A whole-domain job reader with job-settings:read, for the Sync schedules tab. */
const wholeDomain: Persona = {
  identity: admin,
  coverage: [{ action: 'jobs:read', coverage: 'all' }],
  assignments: [],
  grants: [
    { action: 'job-settings:read', scope: { kind: 'district', customerId } },
  ],
  manager: true,
};

interface Progress {
  total: number | null;
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  expired: number;
  cancelled: number;
  pending: number | null;
}

const progress = (
  total: number | null,
  succeeded: number,
  failed = 0,
  skipped = 0,
  pending = total === null
    ? null
    : Math.max(0, total - succeeded - failed - skipped),
): Progress => ({
  total,
  succeeded,
  failed,
  unknown: 0,
  skipped,
  expired: 0,
  cancelled: 0,
  pending,
});

const summary = (overrides: Record<string, unknown>) => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-041',
  revision: 3,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 120 },
  requestedBy: lee,
  createdAt: '2026-11-30T14:20:00.000Z',
  startedAt: '2026-11-30T14:20:00.000Z',
  finishedAt: null,
  progress: progress(120, 64),
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
  ...overrides,
});

/** State 11: UPD-042 completed 800 devices of Smith and Jones. */
const upd042 = summary({
  jobId: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-042',
  revision: 4,
  status: 'completed',
  scope: { kind: 'devices', deviceCount: 800 },
  requestedBy: admin,
  createdAt: '2026-11-30T14:31:00.000Z',
  startedAt: '2026-11-30T14:31:00.000Z',
  finishedAt: '2026-11-30T14:35:12.000Z',
  progress: progress(800, 800),
});

/** State 11: UPD-041 runs, 64 of 120 complete. */
const upd041 = summary({});

/** UPD-051 holds a skipped device row with the drafted reason. */
const upd051 = summary({
  jobId: '5f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-051',
  revision: 2,
  status: 'completed-with-errors',
  scope: { kind: 'devices', deviceCount: 3 },
  createdAt: '2026-11-30T14:10:00.000Z',
  startedAt: '2026-11-30T14:10:00.000Z',
  finishedAt: '2026-11-30T14:11:00.000Z',
  progress: progress(3, 1, 1, 1, 0),
});

/** UPD-052 is a job of Lee Tran with one device whose answer Google never sent. */
const upd052 = summary({
  jobId: '7f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-052',
  revision: 2,
  status: 'needs-review',
  scope: { kind: 'devices', deviceCount: 1 },
  createdAt: '2026-11-30T14:12:00.000Z',
  startedAt: '2026-11-30T14:12:00.000Z',
  finishedAt: '2026-11-30T14:13:00.000Z',
  progress: { ...progress(1, 0, 0, 0, 0), unknown: 1 },
});

/** UAT-003 holds a skipped user value row with the server text. */
const uat003 = summary({
  jobId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UAT-003',
  revision: 2,
  action: 'set-attributes',
  status: 'completed-with-errors',
  entityType: 'user',
  scope: { kind: 'devices', deviceCount: 1 },
  createdAt: '2026-11-30T14:05:00.000Z',
  startedAt: '2026-11-30T14:05:00.000Z',
  finishedAt: '2026-11-30T14:06:00.000Z',
  progress: progress(1, 0, 0, 1, 0),
});

const detail = (
  row: ReturnType<typeof summary>,
  overrides: Record<string, unknown> = {},
) => ({
  ...row,
  confirmedBy: row.requestedBy,
  previewDisplayId: 'PV-001',
  changes:
    row.action === 'set-attributes'
      ? null
      : [{ field: 'annotatedLocation', mode: 'replace', value: 'North lab' }],
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: row.finishedAt ?? row.startedAt ?? observedAt,
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  exportSummary: null,
  importSummary: null,
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  ...overrides,
});

const operation = (overrides: Record<string, unknown>) => ({
  operationId: 'UPD-041-1',
  field: 'annotatedLocation',
  deviceId: 'synthetic-device-1',
  serialNumber: 'C0A1-7F31',
  orgUnitPath: '/Schools/Smith/Students',
  operation: 'replace',
  baselineValue: 'Cart 3',
  requestedValue: 'North lab',
  outcome: 'pending',
  outcomeReason: null,
  googleStatus: null,
  googleReason: null,
  observedValue: null,
  verifiedBy: null,
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: frozenNow,
  ...overrides,
});

const deviceOperations: Record<string, Array<Record<string, unknown>>> = {
  'UPD-041': [
    operation({
      operationId: 'UPD-041-1',
      outcome: 'succeeded',
      googleStatus: 200,
      observedValue: 'North lab',
      verifiedBy: 'write-response',
    }),
    operation({
      operationId: 'UPD-041-2',
      serialNumber: 'C0A1-7F32',
      outcome: 'pending',
    }),
  ],
  'UPD-042': [
    operation({
      operationId: 'UPD-042-1',
      outcome: 'succeeded',
      googleStatus: 200,
      observedValue: 'North lab',
      verifiedBy: 'write-response',
    }),
  ],
  'UPD-051': [
    operation({
      operationId: 'UPD-051-1',
      outcome: 'succeeded',
      googleStatus: 200,
      observedValue: 'North lab',
      verifiedBy: 'write-response',
    }),
    operation({
      operationId: 'UPD-051-2',
      serialNumber: 'C0A1-7F32',
      outcome: 'skipped',
      outcomeReason: 'permission-changed',
    }),
    operation({
      operationId: 'UPD-051-3',
      serialNumber: 'C0A1-7F33',
      outcome: 'failed',
      outcomeReason: 'value-differs',
      googleStatus: 200,
      googleReason: 'Google text',
    }),
  ],
  'UPD-052': [operation({ operationId: 'UPD-052-1', outcome: 'unknown' })],
};

const attributeRows = {
  rows: [
    {
      operation: 1,
      userId: 'synthetic-user-1',
      userName: 'Avery Chen',
      primaryEmail: 'avery@example.org',
      attribute: 'attr:grade.name',
      displayName: 'Grade',
      currentValue: 'Six',
      newValue: 'Seven',
      outcome: 'skipped',
      failureText:
        'The permission to set attributes changed before this user was written.',
    },
  ],
  totals: { all: 1, failed: 0 },
  nextCursor: null,
};

const schedule = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  displayId: 'SCH-004',
  system: false,
  status: 'active',
  enabled: true,
  frequency: 'weekly',
  weekdays: [5],
  weekInterval: 2,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-11-20',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-11T11:00:00.000Z',
  createdAt: '2026-11-20T15:00:00.000Z',
  changedAt: '2026-11-20T15:00:00.000Z',
  createdBy: maya,
  changedBy: maya,
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42,
  },
  canManage: false,
  lastRun: {
    number: 1,
    status: 'completed',
    createdAt: '2026-11-27T11:00:00.000Z',
    startedAt: '2026-11-27T11:00:00.000Z',
    finishedAt: '2026-11-27T11:04:00.000Z',
  },
  ...overrides,
});

const systemDevice = schedule({
  scheduleId: '44444444-4444-4444-8444-444444444444',
  displayId: 'SCH-001',
  system: true,
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  runTime: '02:00',
  startDate: '2026-12-01',
  nextRunAt: '2026-12-01T07:00:00.000Z',
  createdAt: '2026-12-01T05:00:00.000Z',
  changedAt: '2026-12-01T05:00:00.000Z',
  createdBy: {
    id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
    displayName: 'Campus Commander',
  },
  changedBy: {
    id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
    displayName: 'Campus Commander',
  },
  job: {
    displayId: 'REF-231',
    action: 'refresh-inventory',
    entityType: 'device',
    targetCount: null,
  },
  canManage: true,
  lastRun: {
    number: 17,
    status: 'completed',
    createdAt: '2026-11-29T07:00:00.000Z',
    startedAt: '2026-11-29T07:00:00.000Z',
    finishedAt: '2026-11-29T07:14:00.000Z',
  },
});

const systemUser = {
  ...systemDevice,
  scheduleId: '55555555-5555-4555-8555-555555555555',
  displayId: 'SCH-002',
  runTime: '03:00',
  nextRunAt: '2026-12-01T08:00:00.000Z',
  job: {
    displayId: 'REF-232',
    action: 'refresh-inventory',
    entityType: 'user',
    targetCount: null,
  },
};

const executions = [
  {
    number: 1,
    trigger: 'schedule',
    status: 'completed',
    progress: progress(42, 42),
    failure: null,
    createdAt: '2026-11-27T11:00:00.000Z',
    startedAt: '2026-11-27T11:00:00.000Z',
    finishedAt: '2026-11-27T11:04:00.000Z',
  },
];

const targets = Array.from({ length: 42 }, (_, index) => ({
  deviceId: `device-${index + 1}`,
  serialNumber: `FX2A7KQ${String(index + 1).padStart(3, '0')}`,
  orgUnitPath: '/Schools/Smith/Students',
}));

const jobSettingsState = {
  customerId,
  revision: 2,
  lastRequestId: null,
  settings: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  effective: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  installerBatchConcurrency: 4,
  lastChange: null,
};

interface WorldState {
  persona: Persona;
  schedules: Array<ReturnType<typeof schedule>>;
  lostJob: boolean;
  lostSchedule: boolean;
  deleted: boolean;
  cancelled: boolean;
  jobCanCancel?: boolean;
  cancelRefusal: 'off' | 'false' | 'true';
  pauseRefusal: 'off' | 'false' | 'true';
  jobReads: number;
  scheduleReads: number;
  cancelPosts: number;
  reconcilePosts: string[];
  scheduleWrites: Array<{ path: string; body: unknown }>;
}

async function world(page: Page, persona: Persona): Promise<WorldState> {
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
  const state: WorldState = {
    persona,
    schedules: [schedule({ canManage: persona.manager })],
    lostJob: false,
    lostSchedule: false,
    deleted: false,
    cancelled: false,
    cancelRefusal: 'off',
    pauseRefusal: 'off',
    jobReads: 0,
    scheduleReads: 0,
    cancelPosts: 0,
    reconcilePosts: [],
    scheduleWrites: [],
  };
  const detailFor = (row: ReturnType<typeof summary>) => {
    if (row.displayId === 'UPD-041') {
      const canCancel = state.jobCanCancel ?? state.persona.manager;
      return detail(row, {
        canCancel,
        cancelRequest: state.cancelled
          ? { at: observedAt, by: persona.identity }
          : null,
      });
    }
    if (row.displayId === 'UPD-051') {
      return detail(row, { canCancel: state.persona.manager });
    }
    return detail(row, { canCancel: false });
  };
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const routePath = url.pathname;
    const method = request.method();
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
            id: persona.identity.id,
            displayName: persona.identity.displayName,
            permissionVersion: 1,
            permissions: [],
            grants: persona.grants,
            assetCoverage: persona.coverage,
            preferences: { theme: 'light', navigationCollapsed: false },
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
          assetCoverage: persona.coverage,
          scopeRevision: 1,
          assignments: persona.assignments,
        },
      });
    if (routePath === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
            customerId,
            primaryDomain: 'example.org',
            settings: { displayName: 'North Cluster' },
            revision: 1,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: '2026-11-01T00:00:00.000Z',
              settingsConfirmedAt: null,
              lastGoogleObservationAt: null,
            },
          },
        },
      });
    if (routePath === '/api/customer/time-zone')
      return route.fulfill({
        json: {
          timeZone: {
            customerId,
            timeZone: 'America/New_York',
            isDefault: true,
            revision: 0,
            lastRequestId: null,
            savedAt: null,
          },
        },
      });
    if (routePath === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (routePath === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (routePath === '/api/jobs/activity')
      return route.fulfill({
        json: {
          running: { count: 0, jobs: [] },
          waiting: { count: 0, jobs: [] },
          recent: { count: 0, jobs: [], nextExpiryAt: null },
          attention: false,
          seenAt: null,
          observedAt,
        },
      });
    if (routePath === '/api/jobs/requesters')
      return route.fulfill({ json: { requesters: [admin, ana, lee, maya] } });
    if (routePath === '/api/jobs' && method === 'GET')
      return route.fulfill({
        json: {
          jobs: [upd042, upd041],
          matching: 2,
          nextCursor: null,
          observedAt,
        },
      });
    const jobMatch = /^\/api\/jobs\/([A-Z]+-\d+)$/.exec(routePath);
    if (jobMatch && method === 'GET') {
      state.jobReads += 1;
      const id = jobMatch[1];
      if (state.lostJob && id === 'UPD-041')
        return route.fulfill({
          status: 404,
          json: { reason: 'job-not-found' },
        });
      if (id === 'UPD-041') return route.fulfill({ json: detailFor(upd041) });
      if (id === 'UPD-042') return route.fulfill({ json: detailFor(upd042) });
      if (id === 'UPD-051') return route.fulfill({ json: detailFor(upd051) });
      if (id === 'UPD-052') return route.fulfill({ json: detailFor(upd052) });
      if (id === 'UAT-003') return route.fulfill({ json: detailFor(uat003) });
      return route.fulfill({ status: 404, json: { reason: 'job-not-found' } });
    }
    const cancelMatch = /^\/api\/jobs\/(UPD-\d+)\/cancel$/.exec(routePath);
    if (cancelMatch && method === 'POST') {
      state.cancelPosts += 1;
      if (state.cancelRefusal !== 'off') {
        const refusal = state.cancelRefusal;
        state.cancelRefusal = 'off';
        if (refusal === 'false') state.jobCanCancel = false;
        return route.fulfill({ status: 403, json: { reason: 'forbidden' } });
      }
      state.cancelled = true;
      return route.fulfill({ json: detailFor(upd041) });
    }
    const operationsMatch = /^\/api\/jobs\/([A-Z]+-\d+)\/operations$/.exec(
      routePath,
    );
    if (operationsMatch && method === 'GET')
      return route.fulfill({
        json: {
          operations: deviceOperations[operationsMatch[1]] ?? [],
          nextCursor: null,
        },
      });
    if (routePath === '/api/jobs/UPD-052/operations/1/reconcile') {
      state.reconcilePosts.push(method);
      return route.fulfill({
        status: 202,
        json: deviceOperations['UPD-052'][0],
      });
    }
    if (routePath === '/api/jobs/UAT-003/attribute-rows')
      return route.fulfill({ json: attributeRows });
    if (routePath === '/api/job-schedules' && method === 'GET') {
      const system = url.searchParams.get('system') === 'true';
      const rows = system
        ? [systemDevice, systemUser]
        : state.deleted
          ? []
          : state.schedules;
      return route.fulfill({
        json: {
          schedules: rows,
          matching: rows.length,
          nextCursor: null,
          observedAt,
        },
      });
    }
    const scheduleMatch = /^\/api\/job-schedules\/(SCH-\d+)$/.exec(routePath);
    if (scheduleMatch && method === 'GET') {
      state.scheduleReads += 1;
      if (state.lostSchedule)
        return route.fulfill({
          status: 404,
          json: { error: 'schedule-not-found' },
        });
      const found = state.schedules.find(
        (row) => row['displayId'] === scheduleMatch[1],
      );
      return route.fulfill({
        status: found ? 200 : 404,
        json: found ? { schedule: found } : { error: 'schedule-not-found' },
      });
    }
    const writeMatch =
      /^\/api\/jobs\/CMD-\d+\/schedule\/(pause|resume|change|delete)$/.exec(
        routePath,
      );
    if (writeMatch && method === 'POST') {
      const action = writeMatch[1];
      const body = request.postDataJSON() ?? {};
      state.scheduleWrites.push({ path: routePath, body });
      const row = state.schedules[0];
      if (!row)
        return route.fulfill({
          status: 404,
          json: { reason: 'job-not-found' },
        });
      if (action === 'pause') {
        if (state.pauseRefusal !== 'off') {
          const refusal = state.pauseRefusal;
          state.pauseRefusal = 'off';
          if (refusal === 'false') row['canManage'] = false;
          return route.fulfill({ status: 403, json: { reason: 'forbidden' } });
        }
        row['status'] = 'paused';
        row['enabled'] = false;
        row['nextRunAt'] = null;
        row['pausedBy'] = persona.identity;
        row['pausedAt'] = observedAt;
        return route.fulfill({ json: { schedule: row } });
      }
      if (action === 'resume') {
        row['status'] = 'active';
        row['enabled'] = true;
        row['pausedBy'] = null;
        row['pausedAt'] = null;
        return route.fulfill({ json: { schedule: row } });
      }
      if (action === 'change') {
        const update = body as Record<string, unknown>;
        if (typeof update['runTime'] === 'string')
          row['runTime'] = update['runTime'];
        if (typeof update['startDate'] === 'string')
          row['startDate'] = update['startDate'];
        row['changedBy'] = persona.identity;
        return route.fulfill({ json: { schedule: row } });
      }
      state.deleted = true;
      return route.fulfill({ json: { schedule: null } });
    }
    if (routePath === '/api/jobs/CMD-118/executions')
      return route.fulfill({
        json: {
          executions,
          matching: executions.length,
          nextCursor: null,
          observedAt,
        },
      });
    if (routePath === '/api/jobs/CMD-118/targets') {
      const cursor = url.searchParams.get('cursor');
      const start = cursor === 'page-2' ? 5 : 0;
      const slice = targets.slice(start, start + 5);
      return route.fulfill({
        json: {
          targets: slice,
          matching: targets.length,
          nextCursor: start === 0 ? 'page-2' : null,
        },
      });
    }
    if (routePath === '/api/job-settings' && method === 'GET')
      return route.fulfill({ json: jobSettingsState });
    return route.fulfill({ json: {} });
  });
  return state;
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);
  // Let the token change reach Material colors before axe reads computed styles.
  await page.waitForTimeout(350);
  await page.evaluate(() => document.fonts.ready);
}

async function shot(
  page: Page,
  name: string,
  theme: 'light' | 'dark',
  viewport: string,
) {
  mkdirSync(shotsDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(shotsDir, `${name}-${theme}-${viewport}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
}

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .exclude('.cdk-overlay-container')
    .analyze();
  expect(results.violations).toEqual([]);
}

/** The layout report of the current page: clipped text, title text, overlaps, and tables. */
async function cleanLayoutReport(page: Page) {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.opacity !== '0' &&
        box.width > 0 &&
        box.height > 0
      );
    };
    const narrow = window.innerWidth <= 760;
    const clipped: string[] = [];
    const titleMismatches: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (
        el.closest('.visually-hidden') ||
        el.closest('mat-icon, .material-symbols-outlined')
      )
        continue;
      const text = Array.from(el.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.trim() ?? '')
        .join('');
      if (!text || !visible(el)) continue;
      const style = getComputedStyle(el);
      const hiddenX =
        el.scrollWidth > el.clientWidth + 1 &&
        ['hidden', 'clip'].includes(style.overflowX);
      const hiddenY =
        el.scrollHeight > el.clientHeight + 1 &&
        ['hidden', 'clip'].includes(style.overflowY);
      const headerTitle = el.matches('.header-title');
      if (headerTitle && el.getAttribute('title') !== text)
        titleMismatches.push(
          `${el.tagName.toLowerCase()}.${el.className || ''} "${text.slice(0, 60)}" title="${el.getAttribute('title') ?? ''}"`,
        );
      // The shell shortens the page title with a horizontal ellipsis at 760 px and less.
      // A wide-window ellipsis, a vertical clip, or a missing full title stays a defect.
      const allowedHeaderEllipsis =
        narrow &&
        headerTitle &&
        ['hidden', 'clip'].includes(style.overflowX) &&
        style.textOverflow === 'ellipsis' &&
        style.whiteSpace === 'nowrap' &&
        el.getAttribute('title') === text &&
        !hiddenY;
      if (allowedHeaderEllipsis) continue;
      if (
        hiddenX ||
        hiddenY ||
        (style.textOverflow === 'ellipsis' &&
          el.scrollWidth > el.clientWidth + 1)
      )
        clipped.push(
          `${el.tagName.toLowerCase()}.${el.className || ''} "${text.slice(0, 60)}"`,
        );
    }
    const selector = [
      '.page-header > *:not(app-scope-caption)',
      '.page-header .scope-line',
      '.title-row > *',
      'nav.tabs button',
      '.toolbar > a',
      '.toolbar > button',
      '.toolbar-actions > *',
      '.filter-row button',
      '.filter-row input',
      '.filter-row [role="combobox"]',
      '[role="alert"]',
      '.error',
      '.manage-note',
      '.identity-head > *',
    ].join(',');
    const elements = Array.from(document.querySelectorAll(selector)).filter(
      visible,
    );
    const items = elements.map((el) => {
      const box = el.getBoundingClientRect();
      return {
        label: `${el.tagName.toLowerCase()}.${el.className || ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`,
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
      };
    });
    const overlaps: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i];
        const b = items[j];
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (width > 0.5 && height > 0.5)
          overlaps.push(`${a.label} <> ${b.label}`);
      }
    }
    const pageOverflow =
      document.documentElement.scrollWidth - window.innerWidth;
    const tableIssues: string[] = [];
    for (const table of Array.from(document.querySelectorAll('table'))) {
      const scroll = table.closest('.table-scroll');
      const tableWidth = table.getBoundingClientRect().width;
      if (!scroll) {
        if (
          tableWidth > window.innerWidth + 1 ||
          table.scrollWidth > window.innerWidth + 1
        )
          tableIssues.push(
            `wide table without .table-scroll: ${table.className}`,
          );
        continue;
      }
      const overflow = getComputedStyle(scroll).overflowX;
      if (
        tableWidth > scroll.clientWidth + 1 &&
        !['auto', 'scroll'].includes(overflow)
      )
        tableIssues.push(
          `${table.className} is wider than its ${overflow} .table-scroll`,
        );
    }
    return { clipped, titleMismatches, overlaps, pageOverflow, tableIssues };
  });
}

function expectCleanReport(
  report: Awaited<ReturnType<typeof cleanLayoutReport>>,
  label: string,
) {
  expect(report.clipped, `${label}: clipped text`).toEqual([]);
  expect(report.titleMismatches, `${label}: header title text`).toEqual([]);
  expect(
    report.overlaps,
    `${label}: overlapping header, tabs, toolbar, or error lines`,
  ).toEqual([]);
  expect(
    report.pageOverflow,
    `${label}: page scrolls sideways`,
  ).toBeLessThanOrEqual(1);
  expect(report.tableIssues, `${label}: table scroll region`).toEqual([]);
}

async function expectCleanLayout(page: Page, label: string) {
  expectCleanReport(await cleanLayoutReport(page), label);
}

const viewports = [
  { width: 1440, height: 900, label: '1440x900' },
  { width: 320, height: 800, label: '320x800' },
] as const;

async function captureLightAndDark(page: Page, name: string, viewport: string) {
  await setTheme(page, 'light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expectCleanLayout(page, `${name} light ${viewport}`);
  await expectNoAxeViolations(page);
  await shot(page, name, 'light', viewport);
  await setTheme(page, 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expectCleanLayout(page, `${name} dark ${viewport}`);
  await expectNoAxeViolations(page);
  await shot(page, name, 'dark', viewport);
  await setTheme(page, 'light');
}

test.describe('scoped jobs', () => {
  test('lead.diaz sees the caption and both jobs of state 11 on both tabs', async ({
    page,
  }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      await world(page, anaViewer);
      await page.setViewportSize(viewport);
      await page.goto('/jobs');
      await expect(
        page.getByRole('heading', { name: 'Jobs', exact: true }),
      ).toBeVisible();
      await expect(page.locator('.subtitle')).toHaveText(
        'District activity · Updates, commands, imports and exports',
      );
      const caption = page.locator('.scope-line');
      await expect(caption).toContainText('Your access:');
      await expect(caption.locator('strong')).toHaveText('North Cluster');
      await expect(page.locator('#jobs-tab')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(page.locator('#schedules-tab')).toHaveAttribute(
        'aria-selected',
        'false',
      );
      const rows = page.locator('.jobs-table tbody tr');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('UPD-042');
      await expect(rows.nth(0)).toContainText('Update device annotations');
      await expect(rows.nth(0)).toContainText('800 of 800 complete');
      await expect(rows.nth(0)).toContainText('All updates confirmed');
      await expect(rows.nth(0)).toContainText('800 devices');
      await expect(rows.nth(0)).toContainText('Review administrator');
      await expect(rows.nth(0)).toContainText('Nov 30, 9:31 AM');
      await expect(rows.nth(0)).toContainText('4m 12s');
      await expect(rows.nth(1)).toContainText('UPD-041');
      await expect(rows.nth(1)).toContainText('64 of 120 complete');
      await expect(rows.nth(1)).toContainText('56 pending');
      await expect(rows.nth(1)).toContainText('120 devices');
      await expect(rows.nth(1)).toContainText('Lee Tran');
      await expect(rows.nth(1)).toContainText('Nov 30, 9:20 AM');
      await expect(rows.nth(1)).toContainText('Elapsed 26m 05s');
      await expect(page.locator('.grid-footer .footer-count')).toHaveText(
        '2 jobs · Updated Nov 30, 9:46 AM',
      );
      await captureLightAndDark(page, 'jobs-jobs-tab', viewport.label);

      await page.locator('#schedules-tab').click();
      await expect(page.locator('#schedules-tab')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(page.locator('.scope-line strong')).toHaveText(
        'North Cluster',
      );
      const scheduleRows = page.locator('.schedules-table tbody tr');
      await expect(scheduleRows).toHaveCount(1);
      await expect(scheduleRows.first()).toContainText('SCH-004');
      await expect(scheduleRows.first()).toContainText(
        'Reboot devices · 42 devices',
      );
      await captureLightAndDark(page, 'jobs-schedules-tab', viewport.label);
    }
  });

  for (const { title, name, persona, captions, gaps } of [
    {
      title: 'sets the caption 4 px under the subtitle',
      name: 'caption',
      persona: anaViewer,
      captions: 1,
      gaps: { caption: 4, body: 12 },
    },
    {
      title: 'keeps the tabs in place without a caption',
      name: 'no-caption',
      persona: wholeDomain,
      captions: 0,
      gaps: { caption: null, body: 26 },
    },
  ])
    test(`${title} on both tabs (S2-V1 F1)`, async ({ page }) => {
      await world(page, persona);
      await page.goto('/jobs');
      await expect(page.locator('.tabs')).toBeVisible();
      await expect(page.locator('.scope-line')).toHaveCount(captions);
      for (const tab of ['jobs', 'schedules']) {
        await page.locator(`#${tab}-tab`).click();
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(page, theme);
          for (const viewport of viewports) {
            await page.setViewportSize(viewport);
            await shot(page, `F1-${tab}-${name}`, theme, viewport.label);
            expect
              .soft(await headerGaps(page), `${tab} ${viewport.label}`)
              .toEqual(gaps);
          }
        }
      }
    });

  test('a scoped manager cancels a job and pauses, edits, and deletes a schedule of another person', async ({
    page,
  }) => {
    await page.setViewportSize(viewports[0]);
    const state = await world(page, priyaManager);
    await page.goto('/jobs/UPD-041');
    await expect(page.getByText('Job UPD-041 · Running')).toBeVisible();
    await page.locator('#cancel-job').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel pending work' }).click();
    await expect(page.locator('#cancel-job')).toHaveText(
      'Cancellation requested',
    );
    await expect(page.locator('#cancel-job')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect(page.locator('#cancel-job')).toBeFocused();
    expect(state.cancelPosts).toBe(1);
    await expectNoAxeViolations(page);

    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(page.locator('.identity-meta')).toContainText(
      'Created by Maya Chen',
    );
    await expect(page.locator('#schedule-toggle')).toBeVisible();
    await expect(page.locator('#schedule-edit')).toBeVisible();
    await expect(page.locator('#schedule-delete')).toBeVisible();
    await expect(page.locator('.manage-note')).toHaveCount(0);
    await expectNoAxeViolations(page);

    await page.locator('#schedule-toggle').click();
    await expect(page.locator('.identity .status-chip')).toHaveText('Paused');
    await expect(page.locator('#schedule-toggle')).toContainText(
      'Resume schedule',
    );
    expect(state.scheduleWrites.at(-1)?.path).toBe(
      '/api/jobs/CMD-118/schedule/pause',
    );

    await page.locator('#schedule-edit').click();
    const sheet = page.locator('app-schedule-edit-sheet .bulk-sheet');
    await expect(sheet).toBeVisible();
    const time = sheet.getByRole('combobox', { name: 'Time', exact: true });
    await time.fill('7:00 AM');
    await time.press('Tab');
    await sheet.getByRole('button', { name: 'Save schedule' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('#schedule-summary-title')).toContainText(
      'Every other Friday at 7:00 AM Eastern Time',
    );
    await expect(page.locator('#schedule-edit')).toBeFocused();
    expect(state.scheduleWrites.at(-1)).toMatchObject({
      path: '/api/jobs/CMD-118/schedule/change',
      body: { runTime: '07:00' },
    });

    await page.locator('#schedule-delete').click();
    const deleteDialog = page.locator(
      'app-schedule-delete-dialog [role="alertdialog"]',
    );
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Delete schedule' }).click();
    await expect(page).toHaveURL(/\/jobs\?view=schedules$/);
    await expect(page.locator('#schedules-tab')).toBeFocused();
    await expect(page.locator('.schedules-table')).not.toContainText('SCH-004');
    await expect(page.locator('.grid-footer .footer-count')).toHaveText(
      '0 schedules',
    );
    expect(state.scheduleWrites.at(-1)?.path).toBe(
      '/api/jobs/CMD-118/schedule/delete',
    );
  });

  test('a scoped viewer sees no cancel or schedule controls', async ({
    page,
  }) => {
    await page.setViewportSize(viewports[0]);
    await world(page, anaViewer);
    await page.goto('/jobs/UPD-041');
    await expect(page.getByText('Job UPD-041 · Running')).toBeVisible();
    await expect(page.locator('#cancel-job')).toHaveCount(0);

    await page.goto('/jobs/schedules/SCH-004');
    await expect(
      page.getByRole('heading', { name: 'Schedule SCH-004' }),
    ).toBeVisible();
    await expect(page.locator('.manage-note')).toHaveText(
      'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.',
    );
    await expect(page.locator('#schedule-toggle')).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toHaveCount(0);
    await expect(page.locator('#schedule-delete')).toHaveCount(0);
    await expectNoAxeViolations(page);
  });

  test('a technician without Job Read uses Reconcile on an own job', async ({
    page,
  }) => {
    const state = await world(page, leeTechnician);
    await page.goto('/jobs/UPD-052');
    await expect(page.getByText('Job UPD-052 · Needs review')).toBeVisible();
    const reconcile = page.getByRole('button', {
      name: 'Reconcile',
      exact: true,
    });
    await expect(reconcile).toHaveCount(1);
    await reconcile.click();
    await expect(
      page.getByText('Reconcile started for C0A1-7F31.'),
    ).toBeVisible();
    await expect(reconcile).toHaveCount(0);
    expect(state.reconcilePosts).toEqual(['POST']);
  });

  test('a refused cancel and a refused pause show the sentences, reread, and remove the controls', async ({
    page,
  }) => {
    await page.setViewportSize(viewports[0]);
    const state = await world(page, priyaManager);
    state.cancelRefusal = 'false';
    await page.goto('/jobs/UPD-041');
    await expect(page.locator('#cancel-job')).toBeVisible();
    const readsBefore = state.jobReads;
    await page.locator('#cancel-job').click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Cancel pending work' }).click();
    await expect(page.locator('p.error[role="alert"]').first()).toHaveText(
      'You do not have permission to cancel this job.',
    );
    await expect(dialog).toBeHidden();
    await expect(page.locator('#cancel-job')).toHaveCount(0);
    await expect(page.locator('#job-refresh')).toBeFocused();
    expect(state.jobReads).toBeGreaterThan(readsBefore);
    expect(state.cancelPosts).toBe(1);

    await page.unroute('**/api/**');
    const pauseState = await world(page, priyaManager);
    pauseState.pauseRefusal = 'false';
    await page.goto('/jobs/schedules/SCH-004');
    await expect(page.locator('#schedule-toggle')).toBeVisible();
    const pauseReads = pauseState.scheduleReads;
    await page.locator('#schedule-toggle').click();
    await expect(page.locator('#schedule-action-error')).toHaveText(
      'You can no longer change this schedule.',
    );
    await expect(page.locator('#schedule-toggle')).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toHaveCount(0);
    await expect(page.locator('#schedule-delete')).toHaveCount(0);
    await expect(page.locator('.manage-note')).toBeVisible();
    await expect(page.locator('#schedule-action-error')).toBeFocused();
    expect(pauseState.scheduleReads).toBeGreaterThan(pauseReads);
  });

  test('a refused cancel and a refused pause keep focus when a page read is in flight', async ({
    page,
  }) => {
    await page.setViewportSize(viewports[0]);
    const state = await world(page, priyaManager);
    state.cancelRefusal = 'false';

    // Hold the operations read so the 403 arrives while a page read is still in flight.
    let releaseOperations: () => void = () => undefined;
    const heldOperations = new Promise<void>((resolve) => {
      releaseOperations = resolve;
    });
    await page.route('**/api/jobs/UPD-041/operations*', async (route) => {
      await heldOperations;
      await route.fallback();
    });
    const operationsRequest = page.waitForRequest(
      '**/api/jobs/UPD-041/operations*',
    );
    await page.goto('/jobs/UPD-041');
    await operationsRequest;
    await expect(page.locator('#cancel-job')).toBeVisible();
    const readsBefore = state.jobReads;
    await page.locator('#cancel-job').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    const cancelAnswer = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/jobs/UPD-041/cancel',
    );
    await dialog.getByRole('button', { name: 'Cancel pending work' }).click();
    await cancelAnswer;
    // Let the page take the 403 while the operations read still holds.
    await page.waitForTimeout(100);
    expect(state.jobReads).toBe(readsBefore);
    releaseOperations();
    await expect(page.locator('p.error[role="alert"]').first()).toHaveText(
      'You do not have permission to cancel this job.',
    );
    await expect(dialog).toBeHidden();
    await expect(page.locator('#cancel-job')).toHaveCount(0);
    await expect(page.locator('#job-refresh')).toBeFocused();
    expect(state.jobReads).toBeGreaterThan(readsBefore);
    expect(state.cancelPosts).toBe(1);

    await page.unroute('**/api/jobs/UPD-041/operations*');
    await page.unroute('**/api/**');
    const pauseState = await world(page, priyaManager);
    pauseState.pauseRefusal = 'false';

    // Hold the runs read so the 403 arrives while a page read is still in flight.
    let releaseExecutions: () => void = () => undefined;
    const heldExecutions = new Promise<void>((resolve) => {
      releaseExecutions = resolve;
    });
    await page.route('**/api/jobs/CMD-118/executions*', async (route) => {
      await heldExecutions;
      await route.fallback();
    });
    const executionsRequest = page.waitForRequest(
      '**/api/jobs/CMD-118/executions*',
    );
    await page.goto('/jobs/schedules/SCH-004');
    await executionsRequest;
    await expect(page.locator('#schedule-toggle')).toBeVisible();
    const pauseReads = pauseState.scheduleReads;
    const pauseAnswer = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/jobs/CMD-118/schedule/pause',
    );
    await page.locator('#schedule-toggle').click();
    await pauseAnswer;
    // Let the page take the 403 while the executions read still holds.
    await page.waitForTimeout(100);
    expect(pauseState.scheduleReads).toBe(pauseReads);
    releaseExecutions();
    await expect(page.locator('#schedule-action-error')).toHaveText(
      'You can no longer change this schedule.',
    );
    await expect(page.locator('#schedule-toggle')).toHaveCount(0);
    await expect(page.locator('#schedule-edit')).toHaveCount(0);
    await expect(page.locator('#schedule-delete')).toHaveCount(0);
    await expect(page.locator('.manage-note')).toBeVisible();
    await expect(page.locator('#schedule-action-error')).toBeFocused();
    expect(pauseState.scheduleReads).toBeGreaterThan(pauseReads);
    await page.unroute('**/api/jobs/CMD-118/executions*');
  });

  test('an access-changed frame turns an open job page into Job not found', async ({
    page,
  }) => {
    const streams = await installLiveStreams(page);
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      const state = await world(page, priyaManager);
      await page.setViewportSize(viewport);
      await page.goto('/jobs/UPD-041');
      await expect(page.getByText('Job UPD-041 · Running')).toBeVisible();
      await expect(page.locator('#cancel-job')).toBeVisible();
      await streams.waitForOpen('/api/events');
      const before = state.jobReads;
      state.lostJob = true;
      await streams.send('/api/events', 'access-changed', {
        type: 'access-changed',
      });
      await expect(
        page.getByRole('heading', { name: 'Job not found' }),
      ).toBeVisible();
      await expect(page.locator('#job-missing-back')).toBeFocused();
      await expect(page.locator('#cancel-job')).toHaveCount(0);
      await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
      await expect(
        page.locator('.jobs-table, .operations-table, .identity'),
      ).toHaveCount(0);
      await expect(page.getByText('UPD-041')).toHaveCount(0);
      expect(state.jobReads).toBeGreaterThan(before);
      await captureLightAndDark(page, 'job-not-found', viewport.label);
    }
  });

  test('captures a job page with a skipped device row', async ({ page }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      await world(page, priyaManager);
      await page.setViewportSize(viewport);
      await page.goto('/jobs/UPD-051');
      await expect(
        page.getByText('Job UPD-051 · Completed with errors'),
      ).toBeVisible();
      const note = page.locator('.outcome-note');
      await expect(note).toHaveText(
        'The permission for this device changed before the request was sent.',
      );
      await expect(page.locator('.outcome-reason')).toHaveText(
        'C0A1-7F33 does not hold the requested value.',
      );
      await captureLightAndDark(page, 'job-skipped-device', viewport.label);
    }
  });

  test('captures a job page with a skipped user row', async ({ page }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      await world(page, anaViewer);
      await page.setViewportSize(viewport);
      await page.goto('/jobs/UAT-003');
      await expect(
        page.getByText('Job UAT-003 · Completed with errors'),
      ).toBeVisible();
      await expect(page.locator('.value-table thead th')).toHaveText([
        'User',
        'Primary email',
        'Current value',
        'New value',
        'Outcome',
      ]);
      await expect(page.locator('.outcome-note')).toHaveText(
        'The permission to set attributes changed before this user was written.',
      );
      await expect(
        page.locator('.value-table').getByRole('button', { name: 'Reconcile' }),
      ).toHaveCount(0);
      await captureLightAndDark(page, 'job-skipped-user', viewport.label);
    }
  });

  test('captures the refused cancel state', async ({ page }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      const state = await world(page, priyaManager);
      state.cancelRefusal = 'false';
      await page.setViewportSize(viewport);
      await page.goto('/jobs/UPD-041');
      await expect(page.locator('#cancel-job')).toBeVisible();
      await page.locator('#cancel-job').click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name: 'Cancel pending work' }).click();
      await expect(page.getByRole('alert')).toHaveText(
        'You do not have permission to cancel this job.',
      );
      await expect(page.locator('#cancel-job')).toHaveCount(0);
      await captureLightAndDark(page, 'job-refused-cancel', viewport.label);
    }
  });

  test('captures the schedule page with and without controls', async ({
    page,
  }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      await world(page, priyaManager);
      await page.setViewportSize(viewport);
      await page.goto('/jobs/schedules/SCH-004');
      await expect(
        page.getByRole('heading', { name: 'Schedule SCH-004' }),
      ).toBeVisible();
      await expect(page.locator('#schedule-toggle')).toBeVisible();
      await expect(page.locator('#schedule-edit')).toBeVisible();
      await expect(page.locator('#schedule-delete')).toBeVisible();
      await captureLightAndDark(page, 'schedule-controls', viewport.label);

      await page.unroute('**/api/**');
      await world(page, anaViewer);
      await page.goto('/jobs/schedules/SCH-004');
      await expect(
        page.getByRole('heading', { name: 'Schedule SCH-004' }),
      ).toBeVisible();
      await expect(page.locator('.manage-note')).toBeVisible();
      await expect(page.locator('#schedule-toggle')).toHaveCount(0);
      await expect(page.locator('#schedule-edit')).toHaveCount(0);
      await expect(page.locator('#schedule-delete')).toHaveCount(0);
      await captureLightAndDark(page, 'schedule-no-controls', viewport.label);
    }
  });

  test('captures the Sync schedules tab for a whole-domain reader', async ({
    page,
  }) => {
    for (const viewport of viewports) {
      await page.unroute('**/api/**');
      await world(page, wholeDomain);
      await page.setViewportSize(viewport);
      await page.goto('/job-settings?view=sync');
      await expect(
        page.getByRole('heading', { name: 'Job settings', exact: true }),
      ).toBeVisible();
      await expect(page.locator('#sync-schedules-tab')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(page.locator('.sync-table tbody tr')).toHaveCount(2);
      await expect(page.locator('#edit-schedule-SCH-001')).toBeVisible();
      await expect(page.locator('#edit-schedule-SCH-002')).toBeVisible();
      await captureLightAndDark(page, 'sync-schedules-tab', viewport.label);
    }
  });

  test('the layout guard allows only the narrow header title ellipsis', async ({
    page,
  }) => {
    await world(page, wholeDomain);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto('/job-settings?view=sync');
    await expect(
      page.getByRole('heading', { name: 'Job settings', exact: true }),
    ).toBeVisible();
    const title = page.locator('.header-title');
    await expect(title).toHaveText('Job settings');
    await expect(title).toHaveAttribute('title', 'Job settings');
    await expect
      .poll(() =>
        title.evaluate((element) => element.scrollWidth > element.clientWidth),
      )
      .toBe(true);

    const clean = await cleanLayoutReport(page);
    expect(clean.clipped).toEqual([]);
    expect(clean.titleMismatches).toEqual([]);

    // A vertical clip below 760 px is still a defect.
    await page.evaluate(() => {
      const element = document.querySelector('.header-title') as HTMLElement;
      element.style.setProperty('height', '1px', 'important');
      element.style.setProperty('overflow', 'hidden', 'important');
      element.style.setProperty('text-overflow', 'clip', 'important');
    });
    const vertical = await cleanLayoutReport(page);
    expect(vertical.clipped.join('\n')).toContain(
      'span.header-title "Job settings"',
    );

    // The same horizontal ellipsis on a wide window is still a defect.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      const element = document.querySelector('.header-title') as HTMLElement;
      element.removeAttribute('style');
      element.style.setProperty('width', '20px', 'important');
      element.style.setProperty('overflow', 'hidden', 'important');
      element.style.setProperty('text-overflow', 'ellipsis', 'important');
      element.style.setProperty('white-space', 'nowrap', 'important');
    });
    const desktop = await cleanLayoutReport(page);
    expect(desktop.clipped.join('\n')).toContain(
      'span.header-title "Job settings"',
    );

    // A title attribute that does not hold the full DOM text is still a defect.
    await page.setViewportSize({ width: 320, height: 800 });
    await page.evaluate(() => {
      const element = document.querySelector('.header-title') as HTMLElement;
      element.removeAttribute('style');
      element.setAttribute('title', 'Job');
    });
    const mismatch = await cleanLayoutReport(page);
    expect(mismatch.titleMismatches.join('\n')).toContain(
      'span.header-title "Job settings"',
    );
    expect(mismatch.clipped.join('\n')).toContain(
      'span.header-title "Job settings"',
    );
  });
});
