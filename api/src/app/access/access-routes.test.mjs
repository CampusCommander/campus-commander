import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';
import {
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
} from '@campus/job-files';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `job-settings-route.test.mjs` does, so the real
 * access controller, the real service, the real `AuthGuard`, and the real exception filter answer
 * these requests.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    // The API's tsconfig names `deployment` and the two libs. The production build resolves them;
    // this test names the same sources so the real `ConfigurationService` loads.
    const alias = {
      deployment: '../../../../deployment/src/index.ts',
      '@campus/application-contracts':
        '../../../../libs/application-contracts/src/index.ts',
      '@campus/google-connection':
        '../../../../libs/google-connection/src/index.ts',
    }[specifier];
    if (alias)
      return nextResolve(new URL(alias, import.meta.url).href, context);
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      // The deployment sources use extensionless relative imports, as the libs do.
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        context.parentURL?.includes('/deployment/')
      )
        return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (
      url.endsWith('.ts') &&
      (url.includes('/api/src/') || url.includes('/deployment/src/'))
    ) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const { Module } = require('@nestjs/common');
const { Reflector } = require('@nestjs/core');
const { Test } = require('@nestjs/testing');

const ACTOR = '44444444-4444-4444-8444-444444444444';
const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const COLLECTION_ID = '22222222-2222-4222-8222-222222222222';
const ASSIGNMENT_ID = '33333333-3333-4333-8333-333333333333';
// A principal UUID with letters in it, so an upper-case spelling differs from the lower-case text.
const PRINCIPAL_ID = 'abcdef01-2345-4678-8abc-def012345678';
const PLATFORM_ADMIN = '00000000-0000-4000-8000-000000000001';
const SUPER_ADMIN = '00000000-0000-4000-8000-000000000002';
const RECEIPT_ID = '77777777-7777-4777-8777-777777777777';
const JOB_ID = '99999999-9999-4999-8999-999999999999';
const CSRF = 'a'.repeat(64);
const CUSTOMER = 'C0123456';

const READ = 'platform-users:read';
const MANAGE = 'platform-users:manage';

/** The eight read paths other than `me`, and the nine write path forms of Scope item 9. */
const readRoutes = [
  ['GET', '/api/access/permissions'],
  ['GET', '/api/access/roles'],
  ['GET', `/api/access/roles/${ROLE_ID}`],
  ['GET', '/api/access/org-units'],
  ['GET', '/api/access/collections'],
  ['GET', `/api/access/collections/${COLLECTION_ID}`],
  ['GET', '/api/access/assignments'],
];
const writeRoutes = [
  ['POST', '/api/access/roles', 'role'],
  ['POST', `/api/access/roles/${ROLE_ID}`, 'role'],
  ['POST', `/api/access/roles/${ROLE_ID}/delete`, 'delete'],
  ['POST', '/api/access/org-units/refresh', 'refresh'],
  ['POST', '/api/access/collections', 'collection'],
  ['POST', `/api/access/collections/${COLLECTION_ID}`, 'collection'],
  ['POST', `/api/access/collections/${COLLECTION_ID}/delete`, 'delete'],
  ['POST', '/api/access/assignments', 'assignment'],
  ['POST', `/api/access/assignments/${ASSIGNMENT_ID}/delete`, 'delete'],
];
const allRoutes = [['GET', '/api/access/me'], ...readRoutes, ...writeRoutes];

const roleRecord = {
  roleId: ROLE_ID,
  name: 'Building Technician',
  builtin: null,
  revision: 2,
  permissions: ['devices:read'],
};
const roleBody = { name: 'Building Technician', permissions: ['devices:read'] };
const saveRoleBody = {
  expectedRevision: 2,
  name: 'Building Technician',
  permissions: ['devices:read', 'users:read'],
};
const deleteBody = { expectedRevision: 2 };
const collectionBody = {
  name: 'Smith Elementary',
  entries: [{ orgUnitId: '03ph8a2z1smith', includeDescendants: true }],
};
const saveCollectionBody = { expectedRevision: 2, ...collectionBody };
const assignmentBody = {
  principalId: PRINCIPAL_ID,
  roleId: ROLE_ID,
  collectionId: COLLECTION_ID,
};

/** The valid answer of each save route, with the correlation of its own request. */
function saveAnswer(kind, values) {
  const correlationId = values[values.length - 1];
  if (kind === 'role')
    return {
      result: {
        receiptId: RECEIPT_ID,
        correlationId,
        role: roleRecord,
        affectedPrincipals: 0,
        runningJobs: [],
      },
    };
  if (kind === 'collection')
    return {
      result: {
        receiptId: RECEIPT_ID,
        correlationId,
        collection: {
          collectionId: COLLECTION_ID,
          name: collectionBody.name,
          revision: 2,
          entries: [
            {
              orgUnitId: '03ph8a2z1smith',
              includeDescendants: true,
              lastKnownPath: '/Schools/Smith',
            },
          ],
        },
        affectedPrincipals: 0,
      },
    };
  if (kind === 'assignment')
    return {
      result: {
        receiptId: RECEIPT_ID,
        correlationId,
        assignment: {
          assignmentId: ASSIGNMENT_ID,
          principalId: PRINCIPAL_ID,
          roleId: ROLE_ID,
          collectionId: COLLECTION_ID,
        },
        affectedPrincipals: 1,
      },
    };
  return {
    result: { receiptId: RECEIPT_ID, correlationId, affectedPrincipals: 0 },
  };
}

const refreshAnswer = {
  hierarchy: { revision: 2, refreshedAt: null, unitCount: 1, failure: null },
  units: [
    {
      orgUnitId: '03ph8a2z1root',
      orgUnitPath: '/',
      name: 'example.org',
      parentOrgUnitId: null,
    },
  ],
  state: 'granted',
};

/** The answer of every read statement of a happy-path request. */
const readAnswers = [
  // The most specific needles come first: some statements share a prefix.
  [
    'cc.access_connection(',
    [{ result: { customerId: CUSTOMER, generation: 2, active: true } }],
  ],
  [
    'cc.asset_coverage($1,$2,a.action)',
    [
      {
        scope_revision: 3,
        coverage: [{ action: 'devices:read', coverage: 'all' }],
        assignments: [
          {
            roleName: 'Building Technician',
            collectionName: 'Smith Elementary',
          },
        ],
      },
    ],
  ],
  [
    "'permissionCount'",
    [
      {
        items: [
          {
            roleId: PLATFORM_ADMIN,
            name: 'Platform Admin',
            builtin: 'platform-admin',
            permissionCount: 16,
            assignmentCount: 1,
            revision: 1,
          },
          {
            roleId: ROLE_ID,
            name: 'Building Technician',
            builtin: null,
            permissionCount: 1,
            assignmentCount: 0,
            revision: 2,
          },
        ],
      },
    ],
  ],
  ["'permissions',COALESCE", [{ role: roleRecord }]],
  [
    "'missingCount'",
    [
      {
        items: [
          {
            collectionId: COLLECTION_ID,
            name: 'Smith Elementary',
            entryCount: 1,
            missingCount: 0,
            assignmentCount: 1,
            revision: 2,
          },
        ],
      },
    ],
  ],
  // The second statement of the list read: the paths and the device count of every collection.
  [
    'AS device_count',
    [
      {
        collection_id: COLLECTION_ID,
        paths: ['/Schools/Smith'],
        device_count: 3,
      },
    ],
  ],
  [
    "'coveredUnitCount'",
    [
      {
        collection: {
          collectionId: COLLECTION_ID,
          name: 'Smith Elementary',
          revision: 2,
          entries: [
            {
              orgUnitId: '03ph8a2z1smith',
              orgUnitPath: '/Schools/Smith',
              lastKnownPath: '/Schools/Smith',
              includeDescendants: true,
              missing: false,
              coveredUnitCount: 3,
            },
          ],
        },
      },
    ],
  ],
  [
    "'assignment'::text AS source",
    [
      {
        assignment_id: ASSIGNMENT_ID,
        principal_id: PRINCIPAL_ID,
        display_name: 'Lee Tran',
        enabled: true,
        role_id: ROLE_ID,
        role_name: 'Building Technician',
        builtin: null,
        collection_id: COLLECTION_ID,
        collection_name: 'Smith Elementary',
        source: 'assignment',
      },
      {
        assignment_id: null,
        principal_id: ACTOR,
        display_name: 'Grace Hopper',
        enabled: true,
        role_id: PLATFORM_ADMIN,
        role_name: 'Platform Admin',
        builtin: 'platform-admin',
        collection_id: null,
        collection_name: null,
        source: 'platform-users',
      },
    ],
  ],
  [
    'AS hierarchy',
    [
      {
        hierarchy: {
          revision: 2,
          refreshedAt: '2026-12-08T12:00:00+00:00',
          unitCount: 1,
          failure: null,
        },
        units: [
          {
            orgUnitId: '03ph8a2z1root',
            orgUnitPath: '/',
            name: 'example.org',
            parentOrgUnitId: null,
          },
        ],
      },
    ],
  ],
  ['AS failure', [{ failure: 'request-failed' }]],
];

/**
 * A database whose answers match a needle of the statement text. Every call is recorded, and a
 * statement whose placeholders and values disagree fails as PostgreSQL fails it.
 */
function database(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        const used = new Set(
          [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
        );
        const highest = used.size ? Math.max(...used) : 0;
        if (used.size !== highest || highest !== values.length)
          throw Object.assign(
            new Error(
              `bind message supplies ${values.length} parameters, but prepared statement requires ${highest}`,
            ),
            { code: '08P01' },
          );
        for (const [needle, answer] of routes) {
          if (text.includes(needle)) {
            const rows =
              typeof answer === 'function'
                ? await answer(values, text)
                : answer;
            return { rows: Array.isArray(rows) ? rows : [rows] };
          }
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** The happy-path database: every read answer, and every save answer of its own route. */
function happyDatabase(extraRoutes = []) {
  return database([
    ...extraRoutes,
    ...readAnswers,
    [
      'ended_batches',
      () => {
        if (runningListFault) throw runningListFault;
        return runningList();
      },
    ],
    ['cc.create_access_role(', (values) => saveAnswer('role', values)],
    ['cc.save_access_role(', (values) => saveAnswer('role', values)],
    ['cc.delete_access_role(', (values) => saveAnswer('delete', values)],
    [
      'cc.create_org_unit_collection(',
      (values) => saveAnswer('collection', values),
    ],
    [
      'cc.save_org_unit_collection(',
      (values) => saveAnswer('collection', values),
    ],
    [
      'cc.delete_org_unit_collection(',
      (values) => saveAnswer('delete', values),
    ],
    [
      'cc.create_access_assignment(',
      (values) => saveAnswer('assignment', values),
    ],
    ['cc.delete_access_assignment(', (values) => saveAnswer('delete', values)],
  ]);
}

/** A PostgreSQL refusal with a SQLSTATE and, for the conflicts, a detail and a hint. */
const failure = (code, detail, hint) =>
  Object.assign(new Error('The access call failed.'), {
    code,
    ...(detail === undefined ? {} : { detail }),
    ...(hint === undefined ? {} : { hint }),
  });

const session = (actions = [], version = 1) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: version,
    grants: actions.map((action) => ({ action, scope: { kind: 'platform' } })),
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-01T13:00:00.000Z',
  csrfToken: CSRF,
});

let app;
let origin;
let configuration;
let auth;
let auditEvents;
let refreshed;
let directorySync;
let directoryCalls;
let directoryRefresh;
let directoryStale;
let activeDb;
let currentSession;
let signedOut;
let runningClock;
let runningFiles;
let runningList;
let runningListFault;
let runningOpenFault;
let runningOpenHook;
let runningOpenHold;
let runningOpenCount;
let runningExistsHold;
let runningReadJsonHold;
let runningExistsHook;
let runningReadHook;
let runningWarnings;
let runningJobCounts;
let RunningJobCountsClass;

/** The reader of one test. Each arrange gets a fresh store cache and retry state. */
function createRunningJobCounts() {
  return new RunningJobCountsClass(
    (text, values = []) => activeDb.connection.query(text, values),
    async () => {
      runningOpenCount += 1;
      if (runningOpenHook) runningOpenHook();
      if (runningOpenHold) await runningOpenHold;
      if (runningOpenFault) throw runningOpenFault;
      return {
        async exists(path) {
          if (runningExistsHook) runningExistsHook(path);
          if (runningExistsHold) await runningExistsHold;
          return runningFiles.has(path);
        },
        async readJson(path) {
          if (runningReadHook) runningReadHook(path);
          if (runningReadJsonHold) await runningReadJsonHold;
          return runningFiles.get(path);
        },
      };
    },
    {
      now: () => runningClock(),
      logger: { warn: (message) => runningWarnings.push(String(message)) },
    },
  );
}

/** The delayed handle whose late result a held-promise test releases after the response. */
function heldPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every promise reaction of a late release run before the assertions. */
const settleTurn = () => new Promise((resolve) => setImmediate(resolve));

/** Collect unhandled rejections while a test releases a late failure. */
function watchUnhandled() {
  const events = [];
  const listener = (reason) => events.push(reason);
  process.on('unhandledRejection', listener);
  return {
    events,
    stop: () => process.off('unhandledRejection', listener),
  };
}

/** One role save with a ceiling, so a missing deadline fails instead of hanging. */
async function boundedSave(ceilingMs = 5000) {
  const started = Date.now();
  const controller = new AbortController();
  let timer;
  try {
    const answer = await Promise.race([
      call('POST', `/api/access/roles/${ROLE_ID}`, saveRoleBody, {
        signal: controller.signal,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('The save waited past its ceiling.'));
        }, ceilingMs);
      }),
    ]);
    return { answer, elapsed: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    serviceModule,
    refreshModule,
    refreshPortModule,
    authModule,
    authzModule,
    configurationModule,
    runningJobCountsModule,
  ] = await Promise.all([
    import('./access.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./access.service.ts'),
    import('./org-unit-refresh.ts'),
    import('./org-unit-refresh-port.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('../configuration/configuration.service.ts'),
    import('./running-job-counts.ts'),
  ]);
  const { AccessController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { AccessService } = serviceModule;
  const { OrgUnitRefresh } = refreshModule;
  const { AuthService } = authModule;
  const { authorizeAction } = authzModule;
  const { ConfigurationService } = configurationModule;
  const { RunningJobCounts } = runningJobCountsModule;
  RunningJobCountsClass = RunningJobCounts;
  assert.ok(refreshPortModule.createOrgUnitRefreshPort);

  configuration = { deployment: { phase: 3 }, auth: { publicOrigin: '' } };
  auditEvents = [];
  refreshed = [];
  signedOut = false;
  directoryCalls = [];
  directoryRefresh = null;
  directoryStale = null;
  runningClock = () => 0;
  runningFiles = new Map();
  runningList = () => [];
  runningListFault = null;
  runningOpenFault = null;
  runningOpenHook = null;
  runningOpenHold = null;
  runningOpenCount = 0;
  runningExistsHold = null;
  runningReadJsonHold = null;
  runningExistsHook = null;
  runningReadHook = null;
  runningWarnings = [];
  runningJobCounts = createRunningJobCounts();
  directorySync = {
    async refresh(value, customerId, correlationId, deadlineMilliseconds) {
      directoryCalls.push([
        'refresh',
        value.identity.id,
        customerId,
        correlationId,
        deadlineMilliseconds,
      ]);
      if (directoryRefresh) return directoryRefresh();
      return {
        status: 'completed',
        failure: null,
        timedOut: false,
        jobId: JOB_ID,
      };
    },
    async startStale(value, customerId, correlationId) {
      directoryCalls.push([
        'startStale',
        value.identity.id,
        customerId,
        correlationId,
      ]);
      if (directoryStale) return directoryStale();
    },
  };
  // The real service and the real refresh class; only their stores are doubles.
  const access = new AccessService(
    configuration,
    {
      connection: {
        query: (text, values) => activeDb.connection.query(text, values),
      },
    },
    directorySync,
    {
      forRole: (roleId, correlationId) =>
        runningJobCounts.forRole(roleId, correlationId),
    },
  );
  // The session, the audit store, and the browser checks read this double. The permission
  // decision, `authorizeAction`, and the guard are real.
  auth = {
    async authenticate(cookie) {
      if (signedOut || !cookie)
        throw new (require('@nestjs/common').UnauthorizedException)(
          'Sign in to continue.',
        );
      return currentSession;
    },
    async recordDeniedRequest(correlationId, actorId) {
      auditEvents.push([
        'access-denied',
        correlationId,
        actorId,
        'browser-security',
      ]);
    },
    async authorize(value, action, resource, correlationId) {
      await authorizeAction(
        {
          phase: configuration.deployment?.phase,
          audit: async (...entry) => auditEvents.push(entry),
        },
        value,
        action,
        resource,
        correlationId,
      );
    },
  };

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [AccessService, OrgUnitRefresh, AuthService, ConfigurationService],
    AccessController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [AuthService, Reflector, ConfigurationService],
    AuthGuard,
  );

  class AccessRouteModule {}
  Module({
    controllers: [AccessController],
    providers: [
      { provide: AccessService, useValue: access },
      {
        provide: OrgUnitRefresh,
        useValue: {
          refresh: async (value, correlationId) => {
            refreshed.push(['refresh', value.identity.id, correlationId]);
            return refreshAnswer;
          },
        },
      },
      { provide: AuthService, useValue: auth },
      { provide: Reflector, useValue: new Reflector() },
      { provide: ConfigurationService, useValue: configuration },
    ],
  })(AccessRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [AccessRouteModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  configuration.auth.publicOrigin = origin;
});

after(async () => {
  await app?.close();
});

/** Name one test's caller, rows, and audit rows. */
function arrange(db, actions = [READ, MANAGE], phase = 3) {
  activeDb = db;
  configuration.deployment = { phase };
  currentSession = session(actions);
  signedOut = false;
  auditEvents = [];
  refreshed = [];
  directoryCalls = [];
  directoryRefresh = null;
  directoryStale = null;
  runningClock = () => 0;
  runningFiles = new Map();
  runningList = () => [];
  runningListFault = null;
  runningOpenFault = null;
  runningOpenHook = null;
  runningOpenHold = null;
  runningOpenCount = 0;
  runningExistsHold = null;
  runningReadJsonHold = null;
  runningExistsHook = null;
  runningReadHook = null;
  runningWarnings = [];
  runningJobCounts = createRunningJobCounts();
}

/** One request of the test client. Every POST carries the browser security headers. */
async function call(method, path, body, overrides = {}) {
  const headers = {
    ...(overrides.cookie === false ? {} : { cookie: 'cc_session=test-token' }),
    ...(overrides.headers ?? {}),
  };
  if (method !== 'GET') {
    headers['content-type'] ??= 'application/json';
    headers.origin ??= origin;
    headers['x-csrf-token'] ??= CSRF;
  }
  // A test can drop a default header, so the request reaches the guard without it (H2).
  for (const name of overrides.omit ?? []) delete headers[name];
  const response = await fetch(`${origin}${path}`, {
    method,
    headers,
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(overrides.rawBody === undefined ? {} : { body: overrides.rawBody }),
  });
  return {
    status: response.status,
    body: await response.json(),
    correlationId: response.headers.get('x-correlation-id'),
  };
}

/** The body of one write path form. The refresh route takes the empty strict object. */
function bodyOf(kind) {
  if (kind === 'role') return roleBody;
  if (kind === 'collection') return collectionBody;
  if (kind === 'assignment') return assignmentBody;
  if (kind === 'delete') return deleteBody;
  return {};
}

const statements = (db, needle) =>
  db.calls.filter(([text]) => text.includes(needle));

test('the seven read routes other than me answer 200 with the contract schema (D3)', async () => {
  const db = happyDatabase();
  arrange(db, [READ]);
  for (const [method, path] of readRoutes) {
    const answer = await call(method, path);
    assert.equal(answer.status, 200, path);
  }
  // The collections list runs the S1-B5 read and the one statement of this card.
  assert.equal(statements(db, 'AS device_count').length, 1);
  const collections = await call('GET', '/api/access/collections');
  assert.deepEqual(collections.body.items, [
    {
      collectionId: COLLECTION_ID,
      name: 'Smith Elementary',
      entryCount: 1,
      missingCount: 0,
      paths: ['/Schools/Smith'],
      deviceCount: 3,
      assignmentCount: 1,
      revision: 2,
    },
  ]);
  // me reads without any grant (S1), and the catalog route runs no statement.
  const me = await call('GET', '/api/access/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body, {
    assetCoverage: [{ action: 'devices:read', coverage: 'all' }],
    scopeRevision: 3,
    assignments: [
      { roleName: 'Building Technician', collectionName: 'Smith Elementary' },
    ],
  });
  assert.equal(statements(db, 'cc.asset_coverage(').length, 1);
  assert.equal(statements(db, "'permissionCount'").length, 1);
  assert.equal(statements(db, "'coveredUnitCount'").length, 1);
  assert.equal(statements(db, "'assignment'::text AS source").length, 1);
  // org-units reads the connection, then the cached tree; the past timestamp starts one job.
  assert.equal(statements(db, 'cc.access_connection(').length, 1);
  assert.equal(statements(db, 'AS hierarchy').length, 1);
  assert.equal(directoryCalls.length, 1);
  assert.deepEqual(directoryCalls[0].slice(0, 3), [
    'startStale',
    ACTOR,
    CUSTOMER,
  ]);
});

test('the catalog route answers the areas of OU design 7.2 in catalog order (S1)', async () => {
  const db = happyDatabase();
  arrange(db, [READ]);
  const answer = await call('GET', '/api/access/permissions');
  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.areas.map((area) => area.area),
    ['devices', 'users', 'jobs'],
  );
  assert.equal(answer.body.areas[0].permissions.length, 8);
  assert.deepEqual(answer.body.areas[0].permissions[0], {
    action: 'devices:read',
    label: 'Device Read',
    includes: [],
    wholeDomain: false,
  });
  assert.deepEqual(answer.body.areas[0].permissions[1].includes, [
    'devices:read',
  ]);
  assert.equal(answer.body.areas[1].permissions[1].wholeDomain, true);
  assert.deepEqual(
    answer.body.areas.flatMap((area) =>
      area.permissions.map((permission) => permission.action),
    ),
    [
      'devices:read',
      'devices:write',
      'devices:deprovision',
      'devices:bulk-actions',
      'devices:commands',
      'devices:wipe',
      'devices:status',
      'devices:export',
      'users:read',
      'users:schema-manage',
      'users:write',
      'users:bulk-actions',
      'users:reset-password',
      'users:export',
      'jobs:read',
      'jobs:manage',
    ],
  );
  assert.deepEqual(answer.body.areas[1].permissions.at(-1), {
    action: 'users:export',
    label: 'User Export',
    includes: ['users:read'],
    wholeDomain: false,
  });
  // The catalog route reads nothing.
  assert.equal(db.calls.length, 0);
});

test('H1: without a session cookie each of the 17 routes answers 401 and runs no statement', async () => {
  for (const [method, path] of allRoutes) {
    const db = happyDatabase();
    arrange(db, [READ, MANAGE]);
    const answer = await call(method, path, method === 'GET' ? undefined : {}, {
      cookie: false,
    });
    assert.equal(answer.status, 401, `${method} ${path}`);
    assert.equal(db.calls.length, 0, `${method} ${path}`);
  }
});

test('H2: each of the nine POST routes refuses a wrong origin, an absent CSRF token, and a text body', async () => {
  for (const [method, path, kind] of writeRoutes) {
    for (const variant of ['origin', 'csrf-absent', 'csrf-wrong', 'type']) {
      const db = happyDatabase();
      arrange(db, [READ, MANAGE]);
      const headers = {};
      if (variant === 'origin') headers.origin = 'http://example.org';
      if (variant === 'csrf-wrong') headers['x-csrf-token'] = 'b'.repeat(64);
      if (variant === 'type') headers['content-type'] = 'text/plain';
      const answer = await call(
        method,
        path,
        {},
        {
          headers,
          // The absent variant drops the default token, so the guard sees no header at all.
          ...(variant === 'csrf-absent' ? { omit: ['x-csrf-token'] } : {}),
        },
      );
      assert.equal(answer.status, 403, `${path} ${variant}`);
      assert.equal(db.calls.length, 0, `${path} ${variant}`);
      assert.deepEqual(auditEvents, [
        ['access-denied', answer.correlationId, ACTOR, 'browser-security'],
      ]);
    }
  }
});

test('H3: a person without platform-users:read gets 403 on each read and no statement runs', async () => {
  for (const [method, path] of readRoutes) {
    const db = happyDatabase();
    arrange(db, []);
    const answer = await call(method, path);
    assert.equal(answer.status, 403, path);
    assert.deepEqual(auditEvents, [
      ['access-denied', answer.correlationId, ACTOR, READ],
    ]);
    assert.equal(db.calls.length, 0, path);
  }
});

/** S2: the read grant stays ahead of the list read's first statement (this card's guard S2). */
test('S2 (S1-B5a): the collections list answers 403 without platform-users:read and runs no statement', async () => {
  const db = happyDatabase();
  arrange(db, []);
  const answer = await call('GET', '/api/access/collections');
  assert.equal(answer.status, 403);
  assert.deepEqual(auditEvents, [
    ['access-denied', answer.correlationId, ACTOR, READ],
  ]);
  assert.equal(db.calls.length, 0);
});

/** S1: the list read keeps a fixed number of statements (this card's guard S1). */
test('S1 (S1-B5a): the list read of 1 collection and of 500 collections sends the same number of statements', async () => {
  const uuidAt = (index) =>
    `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const listAnswer = (count) => ({
    items: Array.from({ length: count }, (_, index) => ({
      collectionId: uuidAt(index),
      name: `Collection ${index}`,
      entryCount: 1,
      missingCount: 0,
      assignmentCount: 0,
      revision: 1,
    })),
  });
  const detailsAnswer = (count) =>
    Array.from({ length: count }, (_, index) => ({
      collection_id: uuidAt(index),
      paths: [`/Schools/Collection ${index}`],
      device_count: index % 4,
    }));
  const run = async (count) => {
    const db = database([
      ["'missingCount'", listAnswer(count)],
      ['AS device_count', detailsAnswer(count)],
    ]);
    arrange(db, [READ]);
    const answer = await call('GET', '/api/access/collections');
    assert.equal(answer.status, 200);
    assert.equal(answer.body.items.length, count);
    assert.ok(
      answer.body.items.every(
        (item, index) =>
          item.deviceCount === index % 4 && item.paths.length === 1,
      ),
    );
    return db.calls.length;
  };
  const one = await run(1);
  // The S1-B5 read and the one statement of this card.
  assert.equal(one, 2);
  assert.equal(await run(500), one);
});

test('H4: a person with only platform-users:read gets 403 on each POST route and no statement runs', async () => {
  for (const [method, path, kind] of writeRoutes) {
    const db = happyDatabase();
    arrange(db, [READ]);
    const answer = await call(method, path, bodyOf(kind));
    assert.equal(answer.status, 403, path);
    assert.deepEqual(auditEvents, [
      ['access-denied', answer.correlationId, ACTOR, MANAGE],
    ]);
    assert.equal(db.calls.length, 0, path);
  }
});

test('H5: at phase 2 each of the 17 routes answers 404 and runs no statement', async () => {
  for (const [method, path, kind] of allRoutes) {
    const db = happyDatabase();
    arrange(db, [READ, MANAGE], 2);
    const answer = await call(
      method,
      path,
      method === 'GET' ? undefined : bodyOf(kind),
    );
    assert.equal(answer.status, 404, `${method} ${path}`);
    assert.equal(db.calls.length, 0, `${method} ${path}`);
    assert.deepEqual(auditEvents, []);
  }
});

test('H6: a path ID, a body, an entry list, and a page limit outside the schemas answer 400 before a statement', async () => {
  const cases = [
    ['GET', '/api/access/roles/not-a-uuid', undefined],
    ['GET', '/api/access/collections/not-a-uuid', undefined],
    ['POST', '/api/access/roles/not-a-uuid', saveRoleBody],
    ['POST', `/api/access/assignments/not-a-uuid/delete`, {}],
    ['POST', '/api/access/roles', { ...roleBody, extra: true }],
    ['POST', `/api/access/roles/${ROLE_ID}`, { ...saveRoleBody, extra: true }],
    [
      'POST',
      `/api/access/roles/${ROLE_ID}/delete`,
      { expectedRevision: 2, extra: true },
    ],
    [
      'POST',
      '/api/access/collections',
      {
        name: 'Smith Elementary',
        entries: Array.from({ length: 501 }, (_, index) => ({
          orgUnitId: `03unit${index}`,
          includeDescendants: false,
        })),
      },
    ],
    [
      'POST',
      `/api/access/collections/${COLLECTION_ID}/delete`,
      { expectedRevision: 0 },
    ],
    ['POST', '/api/access/org-units/refresh', { extra: true }],
    [
      'POST',
      `/api/access/assignments/${ASSIGNMENT_ID}/delete`,
      { extra: true },
    ],
    ['GET', '/api/access/assignments?limit=101', undefined],
    ['GET', '/api/access/assignments?offset=-1', undefined],
  ];
  for (const [method, path, body] of cases) {
    const db = happyDatabase();
    arrange(db, [READ, MANAGE]);
    const answer = await call(method, path, body);
    assert.equal(answer.status, 400, `${method} ${path}`);
    assert.equal(db.calls.length, 0, `${method} ${path}`);
  }
});

test('H7: each save function maps SQL NULL, 42501, DETAIL, HINT, and the unknown failure', async () => {
  const routes = [
    ['cc.create_access_role(', ['POST', '/api/access/roles', roleBody]],
    [
      'cc.save_access_role(',
      ['POST', `/api/access/roles/${ROLE_ID}`, saveRoleBody],
    ],
    [
      'cc.delete_access_role(',
      ['POST', `/api/access/roles/${ROLE_ID}/delete`, deleteBody],
    ],
    [
      'cc.create_org_unit_collection(',
      ['POST', '/api/access/collections', collectionBody],
    ],
    [
      'cc.save_org_unit_collection(',
      ['POST', `/api/access/collections/${COLLECTION_ID}`, saveCollectionBody],
    ],
    [
      'cc.delete_org_unit_collection(',
      ['POST', `/api/access/collections/${COLLECTION_ID}/delete`, deleteBody],
    ],
    [
      'cc.create_access_assignment(',
      ['POST', '/api/access/assignments', assignmentBody],
    ],
    [
      'cc.delete_access_assignment(',
      ['POST', `/api/access/assignments/${ASSIGNMENT_ID}/delete`, {}],
    ],
  ];
  const cases = [
    [
      'null',
      () => [{ result: null }],
      404,
      (body) => assert.equal(body.message, 'Not Found'),
    ],
    [
      '42501',
      () => {
        throw failure('42501');
      },
      403,
      (body) =>
        assert.equal(
          body.message,
          'This action requires additional permission.',
        ),
    ],
    [
      '22023 detail',
      () => {
        throw failure('22023', 'name-invalid');
      },
      400,
      (body) => assert.deepEqual(body, { reason: 'name-invalid' }),
    ],
    [
      '22023 none',
      () => {
        throw failure('22023');
      },
      400,
      (body) => assert.equal(body.message, 'Bad Request'),
    ],
    [
      '22023 unknown detail',
      () => {
        throw failure('22023', 'other-detail');
      },
      503,
      (body) => assert.deepEqual(body, { reason: 'access-store-unavailable' }),
    ],
    [
      'P0001 in-use',
      () => {
        throw failure('P0001', 'in-use', '2');
      },
      409,
      (body) =>
        assert.deepEqual(body, { reason: 'in-use', assignmentCount: 2 }),
    ],
    [
      'P0001 limit',
      () => {
        throw failure('P0001', 'limit-reached');
      },
      409,
      (body) => assert.deepEqual(body, { reason: 'limit-reached' }),
    ],
    [
      'P0001 builtin',
      () => {
        throw failure('P0001', 'builtin-fixed');
      },
      409,
      (body) => assert.deepEqual(body, { reason: 'builtin-fixed' }),
    ],
    [
      'P0001 unknown',
      () => {
        throw failure('P0001', 'other-detail');
      },
      503,
      (body) => assert.deepEqual(body, { reason: 'access-store-unavailable' }),
    ],
    [
      'other',
      () => {
        throw failure('08006');
      },
      503,
      (body) => assert.deepEqual(body, { reason: 'access-store-unavailable' }),
    ],
  ];
  for (const [needle, [method, path, body]] of routes) {
    for (const [label, answer, status, check] of cases) {
      const db = database([[needle, answer]]);
      arrange(db, [READ, MANAGE]);
      const result = await call(method, path, body);
      assert.equal(result.status, status, `${needle} ${label}`);
      check(result.body, `${needle} ${label}`);
      // The refusal ran the one statement and answered its mapped status.
      assert.equal(db.calls.length, 1, `${needle} ${label}`);
    }
  }
});

test('H8: each save binds the actor, the version, the path ID, the body, and the correlation in function order', async () => {
  const cases = [
    [
      'cc.create_access_role(',
      ['POST', '/api/access/roles', roleBody],
      (correlationId) => [
        ACTOR,
        1,
        roleBody.name,
        roleBody.permissions,
        correlationId,
      ],
    ],
    [
      'cc.save_access_role(',
      ['POST', `/api/access/roles/${ROLE_ID}`, saveRoleBody],
      (correlationId) => [
        ACTOR,
        1,
        ROLE_ID,
        saveRoleBody.expectedRevision,
        saveRoleBody.name,
        saveRoleBody.permissions,
        correlationId,
      ],
    ],
    [
      'cc.delete_access_role(',
      ['POST', `/api/access/roles/${ROLE_ID}/delete`, deleteBody],
      (correlationId) => [
        ACTOR,
        1,
        ROLE_ID,
        deleteBody.expectedRevision,
        correlationId,
      ],
    ],
    [
      'cc.create_org_unit_collection(',
      ['POST', '/api/access/collections', collectionBody],
      (correlationId) => [
        ACTOR,
        1,
        collectionBody.name,
        JSON.stringify(collectionBody.entries),
        correlationId,
      ],
    ],
    [
      'cc.save_org_unit_collection(',
      ['POST', `/api/access/collections/${COLLECTION_ID}`, saveCollectionBody],
      (correlationId) => [
        ACTOR,
        1,
        COLLECTION_ID,
        saveCollectionBody.expectedRevision,
        saveCollectionBody.name,
        JSON.stringify(saveCollectionBody.entries),
        correlationId,
      ],
    ],
    [
      'cc.delete_org_unit_collection(',
      ['POST', `/api/access/collections/${COLLECTION_ID}/delete`, deleteBody],
      (correlationId) => [
        ACTOR,
        1,
        COLLECTION_ID,
        deleteBody.expectedRevision,
        correlationId,
      ],
    ],
    [
      'cc.create_access_assignment(',
      ['POST', '/api/access/assignments', assignmentBody],
      (correlationId) => [
        ACTOR,
        1,
        assignmentBody.principalId,
        assignmentBody.roleId,
        assignmentBody.collectionId,
        correlationId,
      ],
    ],
    [
      'cc.delete_access_assignment(',
      ['POST', `/api/access/assignments/${ASSIGNMENT_ID}/delete`, {}],
      (correlationId) => [ACTOR, 1, ASSIGNMENT_ID, correlationId],
    ],
  ];
  for (const [needle, [method, path, body], expected] of cases) {
    const db = happyDatabase();
    arrange(db, [READ, MANAGE]);
    const answer = await call(method, path, body);
    assert.ok(answer.status === 200 || answer.status === 201, needle);
    const [statement] = statements(db, needle);
    assert.deepEqual(statement[1], expected(answer.correlationId), needle);
  }
});

test('the saves answer 201 for a create and 200 for a save and a delete', async () => {
  const creates = [
    [['POST', '/api/access/roles', roleBody], 201],
    [['POST', '/api/access/collections', collectionBody], 201],
    [['POST', '/api/access/assignments', assignmentBody], 201],
    [['POST', `/api/access/roles/${ROLE_ID}`, saveRoleBody], 200],
    [['POST', `/api/access/roles/${ROLE_ID}/delete`, deleteBody], 200],
    [
      ['POST', `/api/access/collections/${COLLECTION_ID}`, saveCollectionBody],
      200,
    ],
    [
      ['POST', `/api/access/collections/${COLLECTION_ID}/delete`, deleteBody],
      200,
    ],
    [['POST', `/api/access/assignments/${ASSIGNMENT_ID}/delete`, {}], 200],
  ];
  for (const [[method, path, body], status] of creates) {
    const db = happyDatabase();
    arrange(db, [READ, MANAGE]);
    const answer = await call(method, path, body);
    assert.equal(answer.status, status, path);
  }
});

test('the refresh route checks platform-users:manage and passes the session and correlation', async () => {
  const db = happyDatabase();
  arrange(db, [READ, MANAGE]);
  const answer = await call('POST', '/api/access/org-units/refresh', {});
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, refreshAnswer);
  assert.deepEqual(refreshed, [['refresh', ACTOR, answer.correlationId]]);

  const refused = happyDatabase();
  arrange(refused, [READ]);
  const denied = await call('POST', '/api/access/org-units/refresh', {});
  assert.equal(denied.status, 403);
  assert.deepEqual(refreshed, []);
});

test('G10: GET org-units answers a stale cache and starts one job without waiting', async () => {
  const db = happyDatabase();
  arrange(db, [READ]);
  const answer = await call('GET', '/api/access/org-units');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.hierarchy.revision, 2);
  assert.equal(answer.body.units.length, 1);
  assert.equal(directoryCalls.length, 1);
  assert.equal(directoryCalls[0][0], 'startStale');
  assert.equal(directoryCalls[0][1], ACTOR);
  assert.equal(directoryCalls[0][2], CUSTOMER);
  assert.match(directoryCalls[0][3], /^[0-9a-f-]{36}$/);
});

test('G10: a stale start failure never fails GET org-units', async () => {
  const db = happyDatabase();
  arrange(db, [READ]);
  directoryStale = async () => {
    throw new Error('kestra unavailable');
  };
  const answer = await call('GET', '/api/access/org-units');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.hierarchy.revision, 2);
  assert.equal(directoryCalls.length, 1);
});

test('G10: GET org-units on an empty cache waits for the sync and answers the tree', async () => {
  const fresh = {
    hierarchy: {
      revision: 3,
      refreshedAt: '2999-01-01T00:00:00+00:00',
      unitCount: 1,
      failure: null,
    },
    units: [
      {
        orgUnitId: '03ph8a2z1root',
        orgUnitPath: '/',
        name: 'example.org',
        parentOrgUnitId: null,
      },
    ],
  };
  let treeReads = 0;
  const db = database([
    [
      'cc.access_connection(',
      [{ result: { customerId: CUSTOMER, generation: 2, active: true } }],
    ],
    ['AS hierarchy', () => (treeReads++ === 0 ? [] : [fresh])],
    ['AS failure', []],
  ]);
  arrange(db, [READ]);
  const answer = await call('GET', '/api/access/org-units');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.hierarchy.revision, 3);
  assert.deepEqual(answer.body.units, fresh.units);
  assert.equal(treeReads, 2);
  assert.equal(directoryCalls.length, 1);
  assert.deepEqual(directoryCalls[0].slice(0, 3), ['refresh', ACTOR, CUSTOMER]);
  assert.equal(directoryCalls[0][4], 30_000);
});

test('G10: GET org-units on an empty cache answers the failed execution state', async () => {
  const db = database([
    [
      'cc.access_connection(',
      [{ result: { customerId: CUSTOMER, generation: 2, active: true } }],
    ],
    ['AS hierarchy', []],
    ['AS failure', [{ failure: 'delegation-not-authorized' }]],
  ]);
  arrange(db, [READ]);
  directoryRefresh = async () => ({
    status: 'failed',
    failure: 'delegation-not-authorized',
    timedOut: false,
    jobId: JOB_ID,
  });
  const answer = await call('GET', '/api/access/org-units');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, {
    hierarchy: {
      revision: 0,
      refreshedAt: null,
      unitCount: 0,
      failure: 'delegation-not-authorized',
    },
    units: [],
  });
  assert.equal(directoryCalls.length, 1);
  assert.equal(directoryCalls[0][0], 'refresh');
});

test('S1: me answers any signed-in person, and a signed-out caller answers 401', async () => {
  const db = happyDatabase();
  arrange(db, []);
  const answer = await call('GET', '/api/access/me');
  assert.equal(answer.status, 200);

  signedOut = true;
  const refused = await call('GET', '/api/access/me');
  assert.equal(refused.status, 401);
  assert.equal(db.calls.length, 1);
});

test('S2: PUT and DELETE on a role, a collection, and an assignment path answer 404 and run no statement', async () => {
  const paths = [
    `/api/access/roles/${ROLE_ID}`,
    `/api/access/roles/${ROLE_ID}/delete`,
    `/api/access/collections/${COLLECTION_ID}`,
    `/api/access/collections/${COLLECTION_ID}/delete`,
    `/api/access/assignments/${ASSIGNMENT_ID}/delete`,
  ];
  for (const method of ['PUT', 'DELETE']) {
    for (const path of paths) {
      const db = happyDatabase();
      arrange(db, [READ, MANAGE]);
      const answer = await call(method, path, {});
      assert.equal(answer.status, 404, `${method} ${path}`);
      assert.equal(db.calls.length, 0, `${method} ${path}`);
    }
  }
});

test('S3: the worst collection body reaches the save statement with 500 entries', async () => {
  const entries = Array.from({ length: 500 }, (_, index) => ({
    orgUnitId: `${'a'.repeat(120)}${String(index).padStart(8, '0')}`,
    includeDescendants: index % 2 === 0,
  }));
  // 100 code points, each a non-BMP surrogate pair: 200 UTF-16 code units, 1,200 escaped bytes.
  const name = '😀'.repeat(100);
  assert.equal([...name].length, 100);
  assert.equal(name.length, 200);
  const body = { expectedRevision: 2, name, entries };
  const db = happyDatabase();
  arrange(db, [READ, MANAGE]);

  const answer = await call(
    'POST',
    `/api/access/collections/${COLLECTION_ID}`,
    body,
  );

  assert.equal(answer.status, 200);
  const [statement] = statements(db, 'cc.save_org_unit_collection(');
  const entriesBind = statement[1][5];
  assert.equal(typeof entriesBind, 'string');
  assert.equal(JSON.parse(entriesBind).length, 500);
  assert.equal(statement[1][4], name);
});

test('the assignments page sorts, filters by principal, and pages after the sort (D6)', async () => {
  const rows = [
    {
      assignment_id: ASSIGNMENT_ID,
      principal_id: PRINCIPAL_ID,
      display_name: 'Lee Tran',
      enabled: true,
      role_id: ROLE_ID,
      role_name: 'Building Technician',
      builtin: null,
      collection_id: COLLECTION_ID,
      collection_name: 'Smith Elementary',
      source: 'assignment',
    },
    {
      assignment_id: null,
      principal_id: ACTOR,
      display_name: 'Grace Hopper',
      enabled: true,
      role_id: PLATFORM_ADMIN,
      role_name: 'Platform Admin',
      builtin: 'platform-admin',
      collection_id: null,
      collection_name: null,
      source: 'platform-users',
    },
    {
      assignment_id: '99999999-9999-4999-8999-999999999999',
      principal_id: PRINCIPAL_ID,
      display_name: 'Lee Tran',
      enabled: true,
      role_id: SUPER_ADMIN,
      role_name: 'Asset Super Admin',
      builtin: 'asset-super-admin',
      collection_id: null,
      collection_name: null,
      source: 'assignment',
    },
    {
      // The second row source for the same principal: an enabled full platform administrator.
      assignment_id: null,
      principal_id: PRINCIPAL_ID,
      display_name: 'Lee Tran',
      enabled: true,
      role_id: PLATFORM_ADMIN,
      role_name: 'Platform Admin',
      builtin: 'platform-admin',
      collection_id: null,
      collection_name: null,
      source: 'platform-users',
    },
  ];
  const db = database([["'assignment'::text AS source", rows]]);
  arrange(db, [READ]);

  const first = await call('GET', '/api/access/assignments?limit=2');
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 4);
  assert.deepEqual(
    first.body.items.map((row) => [
      row.principal.displayName,
      row.role.name,
      row.assignmentId,
    ]),
    [
      ['Grace Hopper', 'Platform Admin', null],
      ['Lee Tran', 'Asset Super Admin', '99999999-9999-4999-8999-999999999999'],
    ],
  );

  const second = await call('GET', `/api/access/assignments?offset=2&limit=2`);
  assert.equal(second.body.total, 4);
  assert.equal(second.body.items.length, 2);

  // The query schema accepts an upper-case UUID spelling. PostgreSQL answers the canonical
  // lower-case text, so the filter must compare both spellings as one UUID.
  const upper = PRINCIPAL_ID.toUpperCase();
  const filtered = await call(
    'GET',
    `/api/access/assignments?principalId=${upper}`,
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 3);
  assert.equal(filtered.body.items.length, 3);
  assert.ok(
    filtered.body.items.every((row) => row.principal.id === PRINCIPAL_ID),
  );
  assert.deepEqual(
    [...new Set(filtered.body.items.map((row) => row.source))].sort(),
    ['assignment', 'platform-users'],
  );

  // Offset and limit apply after the filter and the sort, with the upper-case spelling.
  const paged = await call(
    'GET',
    `/api/access/assignments?principalId=${upper}&limit=1&offset=1`,
  );
  assert.equal(paged.body.total, 3);
  assert.equal(paged.body.items.length, 1);
  assert.equal(paged.body.items[0].principal.id, PRINCIPAL_ID);
});

test('the role detail lists the selected and included actions for a built-in role (D4)', async () => {
  const db = database([
    [
      "'permissions',COALESCE",
      [
        {
          role: {
            roleId: PLATFORM_ADMIN,
            name: 'Platform Admin',
            builtin: 'platform-admin',
            revision: 1,
            permissions: [],
          },
        },
      ],
    ],
  ]);
  arrange(db, [READ]);
  const answer = await call('GET', `/api/access/roles/${PLATFORM_ADMIN}`);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.permissions.length, 16);
  assert.deepEqual(answer.body.permissions, answer.body.coverage);
});

test('an unknown role and an unknown collection answer 404 before the output parse', async () => {
  // ROLE_SQL and COLLECTION_SQL answer zero rows for an unknown ID: the real shapes.
  for (const [label, needle] of [
    ['role', "'permissions',COALESCE"],
    ['collection', "'coveredUnitCount'"],
  ]) {
    const empty = database([[needle, []]]);
    arrange(empty, [READ]);
    const path =
      label === 'role'
        ? `/api/access/roles/${'99999999-9999-4999-8999-999999999999'}`
        : `/api/access/collections/${COLLECTION_ID}`;
    const answer = await call('GET', path);
    assert.equal(answer.status, 404, `${label} zero rows`);
    assert.equal(empty.calls.length, 1, `${label} zero rows`);
  }
  // The null record shapes also answer 404.
  const missingRole = database([["'permissions',COALESCE", [{ role: null }]]]);
  arrange(missingRole, [READ]);
  const role = await call(
    'GET',
    `/api/access/roles/${'99999999-9999-4999-8999-999999999999'}`,
  );
  assert.equal(role.status, 404);

  const missingCollection = database([
    ["'coveredUnitCount'", [{ collection: null }]],
  ]);
  arrange(missingCollection, [READ]);
  const collection = await call(
    'GET',
    `/api/access/collections/${COLLECTION_ID}`,
  );
  assert.equal(collection.status, 404);
});

const runningJobId = (index) =>
  `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const runningExecutionId = (index) =>
  `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`;

function runningJobRow(index, overrides = {}) {
  return {
    job_id: runningJobId(index),
    display_id: `UPD-${String(index).padStart(3, '0')}`,
    customer_id: CUSTOMER,
    type: 'deviceUpdate',
    execution_id: runningExecutionId(index),
    ended_batches: [],
    ...overrides,
  };
}

/** A jobConfig whose items are device updates under one recorded path each. */
function runningJobConfig(jobId, count = 1, overrides = {}) {
  const items = Array.from({ length: count }, (_, index) => ({
    [`device-${jobId.slice(-4)}-${index}`]: { name: 'Secret Name' },
  }));
  const recorded = Object.fromEntries(
    items.map((item, index) => [
      Object.keys(item)[0],
      { orgUnitPath: `/Schools/Secret-${index}` },
    ]),
  );
  return {
    type: overrides.type ?? 'deviceUpdate',
    jobId,
    customerId: CUSTOMER,
    batchSize: overrides.batchSize ?? 100,
    options: overrides.options ?? { roundSize: 250 },
    data: {
      [overrides.dataKey ?? 'devices']: items,
      recorded,
    },
  };
}

function screenAllOutside() {
  return [
    'cc.screen_job_batch_scope(',
    (values) =>
      JSON.parse(values[2]).map((item) => ({
        item_id: item.id,
        outside: true,
      })),
  ];
}

test('S2-B8: saveRole runs the save statement first, then the list; createRole runs no list', async () => {
  const events = [];
  const db = happyDatabase([
    [
      'cc.save_access_role(',
      (values) => {
        events.push('save');
        return saveAnswer('role', values);
      },
    ],
    [
      'ended_batches',
      () => {
        events.push('list');
        return [];
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  const saved = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.runningJobs, []);
  assert.deepEqual(events, ['save', 'list']);
  assert.equal(runningOpenCount, 0);

  const createdDb = happyDatabase();
  arrange(createdDb, [READ, MANAGE]);
  const created = await call('POST', '/api/access/roles', roleBody);
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.runningJobs, []);
  assert.equal(createdDb.calls.length, 1);
  assert.equal(statements(createdDb, 'ended_batches').length, 0);
  assert.equal(runningOpenCount, 0);
});

test('S2-B8: a refused save runs no list statement', async () => {
  const db = database([
    [
      'cc.save_access_role(',
      () => {
        throw failure('22023', 'name-invalid');
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 400);
  assert.deepEqual(answer.body, { reason: 'name-invalid' });
  assert.equal(db.calls.length, 1);
  assert.equal(statements(db, 'ended_batches').length, 0);
});

test('S2-B8: a failed list statement answers 200 with an empty list and one warning', async () => {
  const db = happyDatabase();
  arrange(db, [READ, MANAGE]);
  runningListFault = new Error('The list failed.');
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, []);
  assert.equal(runningWarnings.length, 1);
  assert.match(runningWarnings[0], new RegExp(answer.correlationId));
});

test('S2-B8: a missing jobConfig omits its job and keeps the count of another job', async () => {
  const screenItems = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screenItems.push(...items);
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [
    runningJobRow(1),
    runningJobRow(2, { display_id: 'UPD-042' }),
  ];
  runningFiles.set(
    jobConfigPath(runningJobId(2)),
    runningJobConfig(runningJobId(2)),
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-042', entity: 'device', skippedCount: 1 },
  ]);
  assert.equal(runningWarnings.length, 1);
  assert.match(runningWarnings[0], new RegExp(answer.correlationId));
  assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
  assert.deepEqual(screenItems, [
    {
      id: 'device-0002-0',
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write'],
      path: '/Schools/Secret-0',
    },
  ]);
});

test('S2-B8: a malformed result file omits its job and keeps the count of another job', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [
    runningJobRow(1),
    runningJobRow(2, { display_id: 'UPD-042' }),
  ];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1)),
  );
  runningFiles.set(
    batchResultsPath(
      runningJobId(1),
      runningExecutionId(1),
      'updateApiData',
      0,
    ),
    { success: 'not-an-array', failure: [] },
  );
  runningFiles.set(
    jobConfigPath(runningJobId(2)),
    runningJobConfig(runningJobId(2)),
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-042', entity: 'device', skippedCount: 1 },
  ]);
  assert.equal(runningWarnings.length, 1);
  assert.match(runningWarnings[0], new RegExp(answer.correlationId));
  assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
});

test('S2-B8: a result file with an entry ends only its item', async () => {
  const screened = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screened.push(...items.map((item) => item.id));
        return items.map((item) => ({
          item_id: item.id,
          outside: item.id.endsWith('-0') || item.id.endsWith('-1'),
        }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 3),
  );
  runningFiles.set(
    batchResultsPath(
      runningJobId(1),
      runningExecutionId(1),
      'updateApiData',
      0,
    ),
    { success: [{ 'device-0001-0': {} }], failure: [] },
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
  ]);
  assert.deepEqual(screened, ['device-0001-1', 'device-0001-2']);
});

test('S2-B8: an ended batch ends its items without a result file', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1, { ended_batches: [0] })];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 2),
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, []);
});

test('S2-B8: failure and issued result entries end their items too', async () => {
  const screened = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screened.push(...items.map((item) => item.id));
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 4),
  );
  runningFiles.set(
    batchResultsRoundPath(
      runningJobId(1),
      runningExecutionId(1),
      'updateApiData',
      0,
      1,
    ),
    {
      success: [],
      failure: [{ 'device-0001-0': {} }],
      issued: [{ 'device-0001-1': {} }],
    },
  );
  runningFiles.set(
    batchResultsPath(
      runningJobId(1),
      runningExecutionId(1),
      'updateApiData',
      0,
    ),
    { success: [{ 'device-0001-2': {} }], failure: [] },
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
  ]);
  assert.deepEqual(screened, ['device-0001-3']);
});

test('S2-B8: an export batch reads one round and skips a later journal record', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [
    runningJobRow(1, { type: 'deviceExport', display_id: 'EXP-001' }),
  ];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 3, {
      type: 'deviceExport',
      options: { roundSize: 1, format: 'csv' },
    }),
  );
  runningFiles.set(
    batchResultsRoundPath(
      runningJobId(1),
      runningExecutionId(1),
      'buildExport',
      0,
      1,
    ),
    { success: [{ 'device-0001-0': {} }], failure: [] },
  );
  runningFiles.set(
    batchResultsRoundPath(
      runningJobId(1),
      runningExecutionId(1),
      'buildExport',
      0,
      2,
    ),
    { round: 1, attempt: 1, sent: ['device-0001-1'] },
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'EXP-001', entity: 'device', skippedCount: 2 },
  ]);
});

test('S2-B8: the scope screen receives at most 1,000 items per call', async () => {
  const sizes = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        sizes.push(items.length);
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 1001),
  );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1001 },
  ]);
  assert.deepEqual(sizes, [1000, 1]);
});

test('S2-B8: the role answer stops at 20 running jobs', async () => {
  const screened = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screened.push(...items.map((item) => item.id));
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () =>
    Array.from({ length: 25 }, (_, index) => runningJobRow(index + 1));
  for (let index = 1; index <= 25; index += 1)
    runningFiles.set(
      jobConfigPath(runningJobId(index)),
      runningJobConfig(runningJobId(index)),
    );
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.body.runningJobs.length, 20);
  assert.deepEqual(
    answer.body.runningJobs.map((entry) => entry.displayId),
    Array.from(
      { length: 20 },
      (_, index) => `UPD-${String(index + 1).padStart(3, '0')}`,
    ),
  );
  assert.equal(screened.length, 20);
});

test('S2-B8: the role answer stops at 3 seconds and omits a job that did not finish', async () => {
  let clock = 0;
  let screenCalls = 0;
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        screenCalls += 1;
        if (values[1] === runningExecutionId(2)) clock = 3000;
        return JSON.parse(values[2]).map((item) => ({
          item_id: item.id,
          outside: true,
        }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningClock = () => clock;
  runningList = () => [runningJobRow(1), runningJobRow(2), runningJobRow(3)];
  for (let index = 1; index <= 3; index += 1)
    runningFiles.set(
      jobConfigPath(runningJobId(index)),
      runningJobConfig(runningJobId(index)),
    );
  runningReadHook = (path) => {
    if (path === jobConfigPath(runningJobId(2))) clock = 2999;
  };
  const answer = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.runningJobs, [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
  ]);
  assert.equal(screenCalls, 2);
});

test('S2-B8: a job fault warning holds the correlation ID and no item or path', async () => {
  const warnings = [];
  const reader = new RunningJobCountsClass(
    async (text) => {
      if (text.includes('ended_batches')) return { rows: [runningJobRow(1)] };
      throw new Error('unexpected screen call');
    },
    async () => ({
      async exists() {
        throw new Error(
          'Secret Name /Schools/Secret device-0001-0 is unreadable.',
        );
      },
      async readJson() {
        throw new Error('unreachable');
      },
    }),
    {
      now: () => 0,
      logger: { warn: (message) => warnings.push(String(message)) },
    },
  );
  const correlationId = '00000000-0000-4000-8000-00000000ffff';
  assert.deepEqual(await reader.forRole(ROLE_ID, correlationId), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(correlationId));
  assert.doesNotMatch(warnings[0], /Secret|device-|Schools/);
});

test('S2-B8: a device command reads issueCommands and a move sends its destination without a path', async () => {
  const screened = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screened.push(...items);
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [
    runningJobRow(1, { type: 'deviceCommand', display_id: 'CMD-001' }),
  ];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1), 1, {
      type: 'deviceCommand',
      options: { action: 'reboot', roundSize: 250 },
    }),
  );
  runningFiles.set(
    batchResultsRoundPath(
      runningJobId(1),
      runningExecutionId(1),
      'issueCommands',
      0,
      1,
    ),
    { success: [{ 'device-0001-0': {} }], failure: [] },
  );
  const ended = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(ended.status, 200);
  assert.deepEqual(ended.body.runningJobs, []);
  assert.deepEqual(screened, []);

  runningList = () => [runningJobRow(2)];
  runningFiles.set(jobConfigPath(runningJobId(2)), {
    type: 'deviceUpdate',
    jobId: runningJobId(2),
    customerId: CUSTOMER,
    batchSize: 100,
    options: { roundSize: 250 },
    data: {
      devices: [
        {
          'device-move': {
            orgUnitPath: {
              before: '/Schools/Secret-0',
              requested: '/Schools/New',
            },
          },
        },
      ],
      recorded: {},
    },
  });
  const moved = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.runningJobs, [
    { displayId: 'UPD-002', entity: 'device', skippedCount: 1 },
  ]);
  assert.deepEqual(screened, [
    {
      id: 'device-move',
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write'],
      destination: '/Schools/New',
    },
  ]);
});

test('S5-B6: a user import reads its item actions and a move sends its destination without a path', async () => {
  const screened = [];
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      (values) => {
        const items = JSON.parse(values[2]);
        screened.push(...items);
        return items.map((item) => ({ item_id: item.id, outside: true }));
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  const jobId = runningJobId(1);
  runningList = () => [
    runningJobRow(1, { type: 'userImportApply', display_id: 'CHG-001' }),
  ];
  runningFiles.set(jobConfigPath(jobId), {
    type: 'userImportApply',
    jobId,
    customerId: CUSTOMER,
    batchSize: 250,
    options: { roundSize: 250, fields: [] },
    data: {
      users: [
        {
          'user-move': {
            row: 2,
            primaryEmail: 'move@example.org',
            changes: [
              {
                type: 'org-unit',
                currentValue: '/Schools/Secret-0',
                newValue: '/Schools/New',
              },
            ],
          },
        },
        {
          'user-status': {
            row: 3,
            primaryEmail: 'status@example.org',
            changes: [
              {
                type: 'status',
                currentValue: 'active',
                newValue: 'suspended',
              },
            ],
          },
        },
      ],
      recorded: {
        'user-move': { orgUnitPath: '/Schools/Secret-0' },
        'user-status': { orgUnitPath: '/Schools/Secret-1' },
      },
    },
  });
  const moved = await call(
    'POST',
    `/api/access/roles/${ROLE_ID}`,
    saveRoleBody,
  );
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.runningJobs, [
    { displayId: 'CHG-001', entity: 'user', skippedCount: 2 },
  ]);
  assert.deepEqual(screened, [
    {
      id: 'user-move',
      entity: 'user',
      actions: ['users:write', 'users:bulk-actions'],
      path: '/Schools/Secret-0',
      destination: '/Schools/New',
    },
    {
      id: 'user-status',
      entity: 'user',
      actions: ['users:write', 'users:bulk-actions'],
      path: '/Schools/Secret-1',
    },
  ]);
});

test('S2-B8: the reader opens the store on first use and retries a failed open', async () => {
  let opens = 0;
  let failOpen = true;
  let rows = [];
  const warnings = [];
  const config = runningJobConfig(runningJobId(1));
  const reader = new RunningJobCountsClass(
    async (text, values = []) => {
      if (text.includes('ended_batches')) return { rows };
      const items = JSON.parse(values[2]);
      return {
        rows: items.map((item) => ({ item_id: item.id, outside: true })),
      };
    },
    async () => {
      opens += 1;
      if (failOpen) throw new Error('The store open failed.');
      return {
        async exists(path) {
          return path === jobConfigPath(runningJobId(1));
        },
        async readJson() {
          return config;
        },
      };
    },
    {
      now: () => 0,
      logger: { warn: (message) => warnings.push(String(message)) },
    },
  );
  const correlationId = '00000000-0000-4000-8000-00000000ffff';
  assert.deepEqual(await reader.forRole(ROLE_ID, correlationId), []);
  assert.equal(opens, 0);

  rows = [runningJobRow(1)];
  assert.deepEqual(await reader.forRole(ROLE_ID, correlationId), []);
  assert.equal(opens, 1);
  assert.equal(warnings.length, 1);

  failOpen = false;
  assert.deepEqual(await reader.forRole(ROLE_ID, correlationId), [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
  ]);
  assert.equal(opens, 2);
  assert.deepEqual(await reader.forRole(ROLE_ID, correlationId), [
    { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
  ]);
  assert.equal(opens, 2);
});

test('S2-B8: a held list statement answers 200 at the deadline and late results add no work', async () => {
  for (const late of ['resolve', 'reject']) {
    const db = happyDatabase([screenAllOutside()]);
    arrange(db, [READ, MANAGE]);
    const gate = heldPromise();
    runningList = () => gate.promise;
    const watch = watchUnhandled();
    try {
      const { answer, elapsed } = await boundedSave();
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body.runningJobs, []);
      assert.ok(elapsed >= 2800, `${late} returned at ${elapsed}ms`);
      assert.ok(elapsed < 4500, `${late} returned at ${elapsed}ms`);
      assert.equal(runningWarnings.length, 1);
      assert.match(runningWarnings[0], new RegExp(answer.correlationId));
      assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
      assert.equal(runningOpenCount, 0);
      if (late === 'resolve') gate.resolve([runningJobRow(1)]);
      else gate.reject(new Error('Secret Name /Schools/Secret device-0001-0'));
      await settleTurn();
      await settleTurn();
      assert.equal(statements(db, 'ended_batches').length, 1);
      assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
      assert.equal(runningOpenCount, 0);
      assert.equal(runningWarnings.length, 1);
      assert.deepEqual(watch.events, []);
    } finally {
      watch.stop();
    }
  }
});

test('S2-B8: a held scope query answers 200 at the deadline, keeps finished counts, and stops later jobs', async () => {
  for (const late of ['resolve', 'reject']) {
    const gate = heldPromise();
    let screenCalls = 0;
    const db = happyDatabase([
      [
        'cc.screen_job_batch_scope(',
        (values) => {
          screenCalls += 1;
          if (values[1] === runningExecutionId(2)) return gate.promise;
          return JSON.parse(values[2]).map((item) => ({
            item_id: item.id,
            outside: true,
          }));
        },
      ],
    ]);
    arrange(db, [READ, MANAGE]);
    const readPaths = [];
    runningList = () => [runningJobRow(1), runningJobRow(2), runningJobRow(3)];
    for (let index = 1; index <= 3; index += 1)
      runningFiles.set(
        jobConfigPath(runningJobId(index)),
        runningJobConfig(runningJobId(index)),
      );
    runningReadHook = (path) => readPaths.push(path);
    const watch = watchUnhandled();
    try {
      const { answer, elapsed } = await boundedSave();
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body.runningJobs, [
        { displayId: 'UPD-001', entity: 'device', skippedCount: 1 },
      ]);
      assert.ok(elapsed >= 2800, `${late} returned at ${elapsed}ms`);
      assert.ok(elapsed < 4500, `${late} returned at ${elapsed}ms`);
      assert.equal(screenCalls, 2);
      assert.deepEqual(readPaths, [
        jobConfigPath(runningJobId(1)),
        jobConfigPath(runningJobId(2)),
      ]);
      assert.equal(runningWarnings.length, 1);
      assert.match(runningWarnings[0], new RegExp(answer.correlationId));
      assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
      if (late === 'resolve')
        gate.resolve([{ item_id: 'device-0002-0', outside: true }]);
      else gate.reject(new Error('Secret Name /Schools/Secret device-0001-0'));
      await settleTurn();
      await settleTurn();
      assert.equal(screenCalls, 2);
      assert.deepEqual(readPaths, [
        jobConfigPath(runningJobId(1)),
        jobConfigPath(runningJobId(2)),
      ]);
      assert.equal(runningWarnings.length, 1);
      assert.deepEqual(watch.events, []);
    } finally {
      watch.stop();
    }
  }
});

test('S2-B8: a held store open answers 200 at the deadline and late results add no work', async () => {
  for (const late of ['resolve', 'reject']) {
    const db = happyDatabase([screenAllOutside()]);
    arrange(db, [READ, MANAGE]);
    runningList = () => [runningJobRow(1)];
    runningFiles.set(
      jobConfigPath(runningJobId(1)),
      runningJobConfig(runningJobId(1)),
    );
    const gate = heldPromise();
    runningOpenHold = gate.promise;
    const existsPaths = [];
    runningExistsHook = (path) => existsPaths.push(path);
    const watch = watchUnhandled();
    try {
      const { answer, elapsed } = await boundedSave();
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body.runningJobs, []);
      assert.ok(elapsed >= 2800, `${late} returned at ${elapsed}ms`);
      assert.ok(elapsed < 4500, `${late} returned at ${elapsed}ms`);
      assert.equal(runningOpenCount, 1);
      assert.deepEqual(existsPaths, []);
      assert.equal(runningWarnings.length, 1);
      assert.match(runningWarnings[0], new RegExp(answer.correlationId));
      assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
      if (late === 'resolve') gate.resolve();
      else gate.reject(new Error('Secret Name /Schools/Secret device-0001-0'));
      await settleTurn();
      await settleTurn();
      assert.equal(runningOpenCount, 1);
      assert.deepEqual(existsPaths, []);
      assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
      assert.equal(runningWarnings.length, 1);
      assert.deepEqual(watch.events, []);
    } finally {
      watch.stop();
    }
  }
});

test('S2-B8: a held file check answers 200 at the deadline and late results add no work', async () => {
  for (const late of ['resolve', 'reject']) {
    const db = happyDatabase([screenAllOutside()]);
    arrange(db, [READ, MANAGE]);
    runningList = () => [runningJobRow(1)];
    runningFiles.set(
      jobConfigPath(runningJobId(1)),
      runningJobConfig(runningJobId(1)),
    );
    const gate = heldPromise();
    runningExistsHold = gate.promise;
    const existsPaths = [];
    const readPaths = [];
    runningExistsHook = (path) => existsPaths.push(path);
    runningReadHook = (path) => readPaths.push(path);
    const watch = watchUnhandled();
    try {
      const { answer, elapsed } = await boundedSave();
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body.runningJobs, []);
      assert.ok(elapsed >= 2800, `${late} returned at ${elapsed}ms`);
      assert.ok(elapsed < 4500, `${late} returned at ${elapsed}ms`);
      assert.deepEqual(existsPaths, [jobConfigPath(runningJobId(1))]);
      assert.deepEqual(readPaths, []);
      assert.equal(runningWarnings.length, 1);
      assert.match(runningWarnings[0], new RegExp(answer.correlationId));
      assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
      if (late === 'resolve') gate.resolve(true);
      else gate.reject(new Error('Secret Name /Schools/Secret device-0001-0'));
      await settleTurn();
      await settleTurn();
      assert.deepEqual(existsPaths, [jobConfigPath(runningJobId(1))]);
      assert.deepEqual(readPaths, []);
      assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
      assert.equal(runningWarnings.length, 1);
      assert.deepEqual(watch.events, []);
    } finally {
      watch.stop();
    }
  }
});

test('S2-B8: a held file read answers 200 at the deadline and late results add no work', async () => {
  for (const late of ['resolve', 'reject']) {
    const db = happyDatabase([screenAllOutside()]);
    arrange(db, [READ, MANAGE]);
    runningList = () => [runningJobRow(1)];
    runningFiles.set(
      jobConfigPath(runningJobId(1)),
      runningJobConfig(runningJobId(1)),
    );
    const gate = heldPromise();
    runningReadJsonHold = gate.promise;
    const readPaths = [];
    runningReadHook = (path) => readPaths.push(path);
    const watch = watchUnhandled();
    try {
      const { answer, elapsed } = await boundedSave();
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body.runningJobs, []);
      assert.ok(elapsed >= 2800, `${late} returned at ${elapsed}ms`);
      assert.ok(elapsed < 4500, `${late} returned at ${elapsed}ms`);
      assert.deepEqual(readPaths, [jobConfigPath(runningJobId(1))]);
      assert.equal(runningWarnings.length, 1);
      assert.match(runningWarnings[0], new RegExp(answer.correlationId));
      assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
      if (late === 'resolve') gate.resolve(runningJobConfig(runningJobId(1)));
      else gate.reject(new Error('Secret Name /Schools/Secret device-0001-0'));
      await settleTurn();
      await settleTurn();
      assert.deepEqual(readPaths, [jobConfigPath(runningJobId(1))]);
      assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
      assert.equal(runningWarnings.length, 1);
      assert.deepEqual(watch.events, []);
    } finally {
      watch.stop();
    }
  }
});

test('S2-B8: a list dispatch that crosses the deadline swallows the late rejection', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => {
    runningClock = () => 3000;
    return Promise.reject(
      new Error('Secret Name /Schools/Secret device-0001-0'),
    );
  };
  const watch = watchUnhandled();
  try {
    const { answer, elapsed } = await boundedSave();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.runningJobs, []);
    assert.ok(elapsed < 1500, `returned at ${elapsed}ms`);
    assert.equal(runningWarnings.length, 1);
    assert.match(runningWarnings[0], new RegExp(answer.correlationId));
    assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
    await settleTurn();
    await settleTurn();
    assert.deepEqual(watch.events, []);
    assert.equal(statements(db, 'ended_batches').length, 1);
    assert.equal(runningOpenCount, 0);
    assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
    const next = await call('GET', '/api/access/roles');
    assert.equal(next.status, 200);
  } finally {
    watch.stop();
  }
});

test('S2-B8: a store open dispatch that crosses the deadline swallows the late rejection', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningOpenHook = () => {
    runningClock = () => 3000;
  };
  runningOpenFault = new Error('Secret Name /Schools/Secret device-0001-0');
  const existsPaths = [];
  const readPaths = [];
  runningExistsHook = (path) => existsPaths.push(path);
  runningReadHook = (path) => readPaths.push(path);
  const watch = watchUnhandled();
  try {
    const { answer, elapsed } = await boundedSave();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.runningJobs, []);
    assert.ok(elapsed < 1500, `returned at ${elapsed}ms`);
    assert.equal(runningOpenCount, 1);
    assert.deepEqual(existsPaths, []);
    assert.deepEqual(readPaths, []);
    assert.equal(runningWarnings.length, 1);
    assert.match(runningWarnings[0], new RegExp(answer.correlationId));
    assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
    await settleTurn();
    await settleTurn();
    assert.deepEqual(watch.events, []);
    assert.equal(runningOpenCount, 1);
    assert.deepEqual(existsPaths, []);
    assert.deepEqual(readPaths, []);
    assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
    const next = await call('GET', '/api/access/roles');
    assert.equal(next.status, 200);
  } finally {
    watch.stop();
  }
});

test('S2-B8: a file check dispatch that crosses the deadline swallows the late rejection', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1)),
  );
  const existsPaths = [];
  const readPaths = [];
  runningExistsHook = (path) => {
    existsPaths.push(path);
    runningClock = () => 3000;
    throw new Error('Secret Name /Schools/Secret device-0001-0');
  };
  runningReadHook = (path) => readPaths.push(path);
  const watch = watchUnhandled();
  try {
    const { answer, elapsed } = await boundedSave();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.runningJobs, []);
    assert.ok(elapsed < 1500, `returned at ${elapsed}ms`);
    assert.deepEqual(existsPaths, [jobConfigPath(runningJobId(1))]);
    assert.deepEqual(readPaths, []);
    assert.equal(runningWarnings.length, 1);
    assert.match(runningWarnings[0], new RegExp(answer.correlationId));
    assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
    await settleTurn();
    await settleTurn();
    assert.deepEqual(watch.events, []);
    assert.deepEqual(existsPaths, [jobConfigPath(runningJobId(1))]);
    assert.deepEqual(readPaths, []);
    assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
    const next = await call('GET', '/api/access/roles');
    assert.equal(next.status, 200);
  } finally {
    watch.stop();
  }
});

test('S2-B8: a file read dispatch that crosses the deadline swallows the late rejection', async () => {
  const db = happyDatabase([screenAllOutside()]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1)),
  );
  const readPaths = [];
  runningReadHook = (path) => {
    readPaths.push(path);
    runningClock = () => 3000;
    throw new Error('Secret Name /Schools/Secret device-0001-0');
  };
  const watch = watchUnhandled();
  try {
    const { answer, elapsed } = await boundedSave();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.runningJobs, []);
    assert.ok(elapsed < 1500, `returned at ${elapsed}ms`);
    assert.deepEqual(readPaths, [jobConfigPath(runningJobId(1))]);
    assert.equal(runningWarnings.length, 1);
    assert.match(runningWarnings[0], new RegExp(answer.correlationId));
    assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
    await settleTurn();
    await settleTurn();
    assert.deepEqual(watch.events, []);
    assert.deepEqual(readPaths, [jobConfigPath(runningJobId(1))]);
    assert.equal(statements(db, 'cc.screen_job_batch_scope(').length, 0);
    const next = await call('GET', '/api/access/roles');
    assert.equal(next.status, 200);
  } finally {
    watch.stop();
  }
});

test('S2-B8: a scope dispatch that crosses the deadline swallows the late rejection', async () => {
  let screenCalls = 0;
  const db = happyDatabase([
    [
      'cc.screen_job_batch_scope(',
      () => {
        screenCalls += 1;
        runningClock = () => 3000;
        return Promise.reject(
          new Error('Secret Name /Schools/Secret device-0001-0'),
        );
      },
    ],
  ]);
  arrange(db, [READ, MANAGE]);
  runningList = () => [runningJobRow(1)];
  runningFiles.set(
    jobConfigPath(runningJobId(1)),
    runningJobConfig(runningJobId(1)),
  );
  const watch = watchUnhandled();
  try {
    const { answer, elapsed } = await boundedSave();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.runningJobs, []);
    assert.ok(elapsed < 1500, `returned at ${elapsed}ms`);
    assert.equal(screenCalls, 1);
    assert.equal(runningWarnings.length, 1);
    assert.match(runningWarnings[0], new RegExp(answer.correlationId));
    assert.doesNotMatch(runningWarnings[0], /Secret|device-|Schools/);
    await settleTurn();
    await settleTurn();
    assert.deepEqual(watch.events, []);
    assert.equal(screenCalls, 1);
    const next = await call('GET', '/api/access/roles');
    assert.equal(next.status, 200);
  } finally {
    watch.stop();
  }
});
