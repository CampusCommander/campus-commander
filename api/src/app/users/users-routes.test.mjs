import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import { createJobFileStore, jobConfigPath } from '@campus/job-files';

/**
 * Compile the API TypeScript for this test only, so the real users controller, the real users
 * service, and the real exception filter answer the requests (K8 acceptance 1).
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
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
const {
  ForbiddenException,
  Module,
  ServiceUnavailableException,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const observedAt = new Date().toISOString();

const state = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 2,
  failure: null,
  startedAt: observedAt,
  checkedAt: observedAt,
  stale: false,
};

const row = (id) => ({
  user_id: id,
  primary_email: `${id}@example.org`,
  org_unit_path: '/Students',
  given_name: 'Robin',
  family_name: 'Avery',
  full_name: `User ${id}`,
  suspended: false,
  suspension_reason: null,
  archived: false,
  last_login_time: null,
  creation_time: observedAt,
  two_step_enrolled: true,
  is_admin: false,
  is_delegated_admin: false,
  department: null,
  title: null,
  aliases: [],
  custom_schemas: {},
  last_entity_sync: observedAt,
  removed_at: null,
  record_version: 1,
});

const categories = {
  categories: [],
  limits: {
    categories: 0,
    categoryLimit: 100,
    attributes: 0,
    attributeLimit: 100,
  },
  observedAt,
};

let app;
let origin;
let checks;
let allowed;
let respond;
let routeRespond;
let defaultRoute;
let swaps;
let selectionValue;
let jobStart;
let previewFiles;
let previewRoot;
let userCategoryJobId;
let realAuthorize;
const FULL_COVERAGE = [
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
];
let coverageActions;
let authorizeAudit;
let authorizeAction;
let authorizeCoverageAction;

before(async () => {
  const [
    controllerModule,
    serviceModule,
    securityModule,
    guardModule,
    orchestrationModule,
    previewModule,
    plansModule,
    tasks,
    authzModule,
  ] = await Promise.all([
    import('./users.controller.ts'),
    import('./users.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../orchestration/orchestration.service.ts'),
    import('./user-preview-files.ts'),
    import('./user-category-plans.ts'),
    Promise.resolve({
      CacheService: class CacheService {},
      DatabaseService: class DatabaseService {},
      AuthService: class AuthService {},
      GoogleConnectionService: class GoogleConnectionService {},
    }),
    import('../auth/authorize-action.ts'),
  ]);
  const { UsersController } = controllerModule;
  const { UsersService } = serviceModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { OrchestrationService } = orchestrationModule;
  const { UserPreviewFiles } = previewModule;
  userCategoryJobId = plansModule.userCategoryJobId;
  authorizeAction = authzModule.authorizeAction;
  authorizeCoverageAction = authzModule.authorizeCoverage;
  previewRoot = await mkdtemp(join(tmpdir(), 'cc-users-routes-'));
  previewFiles = new UserPreviewFiles(previewRoot);

  checks = [];
  allowed = new Set(['users:read']);
  swaps = [];
  selectionValue = null;
  const now = new Date().toISOString();
  defaultRoute = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    if (text.includes('cc.read_user_attribute_categories'))
      return { rows: [{ result: categories }] };
    if (text.includes('count(*)::integer AS matching'))
      return { rows: [{ matching: 2 }] };
    if (text.includes('count(*)::integer AS stale'))
      return { rows: [{ stale: 0 }] };
    if (text.includes('count(*)::integer AS selected'))
      return { rows: [{ selected: 2 }] };
    if (text.includes('u.last_entity_sync<')) return { rows: [] };
    if (text.includes('AS stale')) return { rows: [] };
    if (text.includes('FROM cc.user_sync_state WHERE customer_id'))
      return { rows: [{ user_count: 2, observed_at: new Date(now) }] };
    if (text.includes('GROUP BY u.org_unit_path'))
      return { rows: [{ org_unit_path: '/Students', users: 2 }] };
    if (text.includes('OFFSET')) return { rows: [row('u1'), row('u2')] };
    if (text.includes('ORDER BY u.user_id LIMIT')) return { rows: [] };
    return { rows: [] };
  };
  // Every route resolves the connection first. The reader answers it for each test.
  respond = async (text, values) => {
    if (text.includes('cc.entity_read_scope'))
      return {
        rows: [
          {
            customer_id: customer,
            generation: 1,
            coverage: 'all',
            scope_revision: 1,
            covers_domain: true,
          },
        ],
      };
    return routeRespond(text, values);
  };
  routeRespond = defaultRoute;

  const database = {
    connection: { query: (text, values) => respond(text, values) },
    transaction: async (run) =>
      run({ query: (text, values) => respond(text, values) }),
  };
  const cache = {
    async get(key) {
      // Only the stored selection answers. The query generation reads as absent.
      return key.startsWith('cc:user-selection:') ? selectionValue : null;
    },
    async getMany(keys) {
      return keys.map(() => null);
    },
    async listSlice() {
      return { length: 0, ids: [] };
    },
    async replaceList() {
      return undefined;
    },
    async remove() {
      return undefined;
    },
    async addMembers(_key, ids) {
      return [...ids];
    },
    async removeMembers() {
      return undefined;
    },
    async swap(key, expected, value) {
      swaps.push([key, expected, value]);
      selectionValue = value;
      return true;
    },
  };
  const orchestration = {
    async startUserSync(input) {
      checks.push(['startUserSync', input]);
      return 'execution-1';
    },
    async startEntitySync() {
      return 'execution-2';
    },
  };
  // The full sync start of slice 7b. Every case records the input and answers one job.
  jobStart = {
    async start(input) {
      checks.push(['startFullSync', input]);
      return {
        jobId: '33333333-3333-4333-8333-333333333333',
        displayId: 'REF-001',
        kestraExecutionId: 'execution-1',
      };
    },
    async create(_client, input) {
      checks.push(['createJob', input]);
      return {
        jobId: input.jobId,
        displayId: 'CAT-100',
        batchSize: 500,
        createdAt: new Date().toISOString(),
        batchConcurrency: 1,
      };
    },
    async launch(creation, input) {
      checks.push(['launchJob', input]);
      return {
        jobId: creation.jobId,
        displayId: creation.displayId,
        kestraExecutionId: 'execution-1',
      };
    },
  };
  const auth = {
    async authorize(_session, action, resource, correlationId) {
      checks.push(action);
      if (realAuthorize)
        return authorizeAction(
          {
            phase: 3,
            audit: async (...entry) => authorizeAudit.push(entry),
          },
          _session,
          action,
          resource,
          correlationId,
        );
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
    async authorizeCoverage(_session, action, correlationId) {
      checks.push(action);
      if (realAuthorize)
        return authorizeCoverageAction(
          {
            phase: 3,
            audit: async (...entry) => authorizeAudit.push(entry),
          },
          _session,
          action,
          correlationId,
        );
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
  };
  const connection = {
    async userReadCredential() {
      return { customerId: customer, generation: 1, accessToken: 'x' };
    },
    async checkHealth() {
      return { capabilities: [], checkedAt: observedAt };
    },
  };

  Reflect.defineMetadata(
    'design:paramtypes',
    [tasks.UsersService ?? UsersService, tasks.AuthService],
    UsersController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [
      tasks.DatabaseService,
      OrchestrationService,
      tasks.CacheService,
      tasks.AuthService,
      tasks.GoogleConnectionService,
      class JobStart {},
    ],
    UsersService,
  );

  class UserRoutesModule {}
  Module({
    controllers: [UsersController],
    providers: [
      {
        provide: UsersService,
        useFactory: () =>
          new UsersService(
            database,
            orchestration,
            cache,
            auth,
            connection,
            jobStart,
            previewFiles,
          ),
      },
      { provide: tasks.AuthService, useValue: auth },
    ],
  })(UserRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [UserRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          identity: {
            id: actor,
            displayName: 'Test person',
            permissions: [],
            permissionVersion: 1,
            grants: [],
            preferences: {},
            assetCoverage: coverageActions.map((action) => ({
              action,
              coverage: 'scoped',
            })),
            scopeRevision: 1,
          },
          expiresAt: '2027-01-01T00:00:00.000Z',
          csrfToken: 'a'.repeat(64),
        };
        request.correlationId = correlationId;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
  if (previewRoot !== undefined)
    await rm(previewRoot, { recursive: true, force: true });
});

beforeEach(() => {
  routeRespond = defaultRoute;
  realAuthorize = false;
  authorizeAudit = [];
  coverageActions = [...FULL_COVERAGE];
});

async function post(path, payload) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function get(path) {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
}

test('a person without users:read answers 403 from the SQL gate', async () => {
  allowed = new Set(['users:read']);
  routeRespond = async () => {
    throw Object.assign(new Error('refused'), { code: '42501' });
  };
  const answer = await get('/api/users/sync');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'forbidden' });
});

test('a person without users:read answers 403 from the person check', async () => {
  allowed = new Set();
  routeRespond = async (text) =>
    text.includes('cc.read_user_sync')
      ? { rows: [{ result: state }] }
      : { rows: [] };
  checks = [];
  const answer = await get('/api/users/org-units');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, ['users:read']);
});

test('a customer without a connection answers connection-required', async () => {
  allowed = new Set(['users:read']);
  routeRespond = async (text) =>
    text.includes('cc.read_user_sync')
      ? { rows: [{ result: null }] }
      : { rows: [] };
  const sync = await get('/api/users/sync');
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  assert.deepEqual(sync.body, { sync: null });
  const started = await post('/api/users/sync', {});
  assert.equal(started.status, 409, JSON.stringify(started.body));
  assert.deepEqual(started.body, { reason: 'connection-required' });
  const refresh = await post('/api/users/selection/refresh', {
    gridId: 'users',
    tabId,
  });
  assert.equal(refresh.status, 409, JSON.stringify(refresh.body));
});

test('Refresh Users starts one user full sync and answers its state', async () => {
  allowed = new Set(['users:read']);
  checks = [];
  routeRespond = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    return { rows: [] };
  };
  const answer = await post('/api/users/sync', {});
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.sync.customerId, customer);
  const started = checks.find((entry) => Array.isArray(entry));
  assert.deepEqual(started, [
    'startFullSync',
    {
      session: started[1].session,
      customerId: customer,
      type: 'userFullSync',
      options: {},
      data: {},
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId,
    },
  ]);
  assert.equal(started[1].session.identity.id, actor);
});

test('a refused job store answers 503', async () => {
  allowed = new Set(['users:read']);
  routeRespond = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    return { rows: [] };
  };
  const original = jobStart.start;
  jobStart.start = async () => {
    throw new ServiceUnavailableException({ reason: 'job-store-unavailable' });
  };
  const answer = await post('/api/users/sync', {});
  jobStart.start = original;
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
});

test('a page read answers the rows and the inventory total', async () => {
  allowed = new Set(['users:read']);
  checks = [];
  selectionValue = JSON.stringify({
    terms: [],
    additions: ['u1', 'u2'],
    exceptions: [],
    changedAt: new Date().toISOString(),
  });
  const answer = await post('/api/users/query', {
    selection: { gridId: 'users', tabId },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.page.rows.map((entry) => entry.userId),
    ['u1', 'u2'],
  );
  assert.equal(answer.body.page.matching, 2);
  assert.equal(answer.body.page.total, 2);
  assert.equal(answer.body.page.refreshJobId, null);
  assert.deepEqual(checks, ['users:read']);
});

test('a paging request reads only the named slice of the cached list', async () => {
  allowed = new Set(['users:read']);
  selectionValue = null;
  let requestedIds;
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    if (text.includes('count(*)::integer AS matching'))
      return { rows: [{ matching: 3 }] };
    if (text.includes('ORDER BY u.full_name') && !text.includes('OFFSET'))
      return {
        rows: [{ user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }],
      };
    if (text.includes('requested')) {
      requestedIds = values[1];
      return { rows: [{ ...row('u2'), entry_version: 1 }] };
    }
    return { rows: [] };
  };
  const answer = await post('/api/users/query', { offset: 1, limit: 1 });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(requestedIds, ['u2']);
  assert.deepEqual(
    answer.body.page.rows.map((entry) => entry.userId),
    ['u2'],
  );
  assert.equal(answer.body.page.refreshJobId, null);
});

test('by-ids answers the current row when the cache holds no entry', async () => {
  allowed = new Set(['users:read']);
  selectionValue = null;
  routeRespond = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    if (text.includes('requested'))
      return { rows: [{ ...row('u1'), entry_version: 1 }] };
    return { rows: [] };
  };
  const answer = await post('/api/users/by-ids', { userIds: ['u1'] });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.rows[0].userId, 'u1');
  assert.equal(answer.body.rows[0].recordVersion, 1);
});

test('the category tab reads the cached set, not the user route', async () => {
  allowed = new Set(['users:read']);
  routeRespond = async (text) =>
    text.includes('cc.read_user_sync')
      ? { rows: [{ result: state }] }
      : text.includes('cc.read_user_attribute_categories')
        ? { rows: [{ result: categories }] }
        : { rows: [] };
  const answer = await get('/api/users/attribute-categories');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.observedAt, categories.observedAt);
  assert.equal(answer.body.limits.categoryLimit, 100);
});

test('one user reads by ID and an unknown ID answers 404', async () => {
  allowed = new Set(['users:read']);
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    if (text.includes('AND u.user_id=$2')) return { rows: [row(values[1])] };
    return { rows: [] };
  };
  const answer = await get('/api/users/u1');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.user.userId, 'u1');
  routeRespond = async (text) =>
    text.includes('cc.read_user_sync')
      ? { rows: [{ result: state }] }
      : { rows: [] };
  const missing = await get('/api/users/nope');
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  assert.deepEqual(missing.body, { reason: 'user-not-found' });
});

test('a selection write stores the change and answers its counts', async () => {
  allowed = new Set(['users:read']);
  swaps = [];
  selectionValue = null;
  routeRespond = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: state }] };
    if (text.includes('count(*)::integer AS selected'))
      return { rows: [{ selected: 2 }] };
    return { rows: [] };
  };
  const answer = await post('/api/users/selection/ops', {
    gridId: 'users',
    tabId,
    ops: [{ op: 'select', ids: ['u1', 'u2'] }],
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.selection.added, 2);
  assert.equal(answer.body.selection.selectedCount, 2);
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0][0], `cc:user-selection:${actor}:users:${tabId}`);
});

test('Refresh Selected refuses an empty selection', async () => {
  allowed = new Set(['users:read']);
  selectionValue = null;
  routeRespond = async (text) =>
    text.includes('cc.read_user_sync')
      ? { rows: [{ result: state }] }
      : { rows: [] };
  const answer = await post('/api/users/selection/refresh', {
    gridId: 'users',
    tabId,
  });
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'nothing-selected' });
});

/** The plan answer of B section 10, with the summary fields the file carries (Ruling 7). */
const planId = '0e1f1a4e-6a0d-4f38-9f4c-2d2b5a3c1b7e';
const planAt = new Date().toISOString();
const planExpiry = new Date(Date.parse(planAt) + 900_000).toISOString();
const planAnswer = {
  planId,
  kind: 'create-category',
  method: 'insert',
  schemaId: null,
  schemaName: 'StudentInfo',
  displayName: 'Student info',
  baseEtag: null,
  changes: [
    {
      change: 'added',
      fieldId: null,
      fieldName: 'Homeroom',
      displayName: 'Homeroom',
      properties: [],
      holders: null,
    },
  ],
  phrase: null,
  limits: {
    categories: 2,
    categoryLimit: 100,
    attributes: 2,
    attributeLimit: 100,
  },
  preparedAt: planAt,
  expiresAt: planExpiry,
  digest: 'a'.repeat(64),
};
const planBase = {
  categories: [
    {
      schemaId: 'schem=StaffInfo',
      schemaName: 'StaffInfo',
      displayName: 'Staff info',
      etag: 'etag-1',
      fields: [
        {
          fieldId: 'fld-department',
          fieldName: 'Department',
          displayName: 'Department',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 0,
        },
      ],
      holders: 0,
      readAt: planAt,
    },
  ],
  limits: {
    categories: 1,
    categoryLimit: 100,
    attributes: 1,
    attributeLimit: 100,
  },
  observedAt: planAt,
  customerId: customer,
  generation: 1,
};

/** Write one plan summary file under a fresh preview folder (Ruling 7). */
async function seedPlan(over = {}) {
  const id = over.planId ?? randomUUID();
  const now = new Date();
  const summary = {
    planId: id,
    customerId: customer,
    createdBy: actor,
    permissionVersion: 1,
    generation: 1,
    kind: 'create-category',
    method: 'insert',
    schemaId: null,
    schemaName: 'StudentInfo',
    displayName: 'Student info',
    baseEtag: null,
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      fields: [
        {
          fieldName: 'Homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
        },
      ],
    },
    changes: planAnswer.changes,
    phrase: null,
    limits: planAnswer.limits,
    digest: 'a'.repeat(64),
    preparedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 900_000).toISOString(),
    before: null,
    fieldTypes: {},
    previousName: null,
    scopeName: 'Student info',
    counts: { categories: 2, attributes: 2 },
    ...over,
  };
  await rm(join(previewRoot, 'previews', id), { recursive: true, force: true });
  await previewFiles.writePlan(id, summary);
  return { id, summary };
}

test('an absent users:schema-manage answers 403 from each plan route', async () => {
  const { id } = await seedPlan();
  for (const [method, path, payload] of [
    [
      'POST',
      '/api/users/attribute-categories/plans',
      {
        kind: 'delete-category',
        schemaId: 'schem=StudentInfo',
        baseEtag: 'etag-1',
      },
    ],
    ['GET', `/api/users/attribute-categories/plans/${id}`, undefined],
    [
      'POST',
      `/api/users/attribute-categories/plans/${id}/confirm`,
      { digest: 'a'.repeat(64), acknowledged: true },
    ],
  ]) {
    allowed = new Set(['users:read']);
    checks = [];
    routeRespond = async (text) => {
      if (text.includes('cc.read_category_plan_base'))
        return { rows: [{ result: planBase }] };
      return { rows: [] };
    };
    const answer =
      method === 'GET' ? await get(path) : await post(path, payload ?? {});
    assert.equal(
      answer.status,
      403,
      `${method} ${path}: ${JSON.stringify(answer.body)}`,
    );
    assert.ok(
      checks.includes('users:schema-manage'),
      `${method} ${path} checked ${JSON.stringify(checks)}`,
    );
  }
});

test('a scoped person without users:schema-manage coverage answers 403 from each category plan route without a stored plan or job', async () => {
  realAuthorize = true;
  allowed = new Set();
  checks = [];
  authorizeAudit = [];
  coverageActions = FULL_COVERAGE.filter(
    (action) => action !== 'users:schema-manage',
  );
  const { id } = await seedPlan();
  const previewsDir = join(previewRoot, 'previews');
  const beforeFolders = (await readdir(previewsDir)).sort();
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_category_plan_base'))
      return { rows: [{ result: planBase }] };
    return defaultRoute(text, values);
  };

  const answers = [
    await post('/api/users/attribute-categories/plans', {
      kind: 'delete-category',
      schemaId: 'schem=StudentInfo',
      baseEtag: 'etag-1',
    }),
    await get(`/api/users/attribute-categories/plans/${id}`),
    await post(`/api/users/attribute-categories/plans/${id}/confirm`, {
      digest: 'a'.repeat(64),
      acknowledged: true,
    }),
  ];

  for (const answer of answers)
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.ok(checks.length >= 3);
  assert.ok(checks.every((action) => action === 'users:schema-manage'));
  assert.equal(authorizeAudit.length, checks.length);
  for (const [event, , actorId, detail] of authorizeAudit) {
    assert.equal(event, 'access-denied');
    assert.equal(actorId, actor);
    assert.equal(detail, 'users:schema-manage');
  }
  assert.deepEqual((await readdir(previewsDir)).sort(), beforeFolders);
});

test('the plan route stores one plan file under the schema-manage gate', async () => {
  allowed = new Set(['users:schema-manage']);
  checks = [];
  routeRespond = async (text) => {
    if (text.includes('cc.read_category_plan_base'))
      return { rows: [{ result: planBase }] };
    if (text.includes('to_char(clock_timestamp()'))
      return { rows: [{ result: planAt }] };
    return { rows: [] };
  };
  const answer = await post('/api/users/attribute-categories/plans', {
    kind: 'create-category',
    draft: {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      fields: [
        {
          fieldId: null,
          fieldName: 'Homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
        },
      ],
    },
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.match(answer.body.planId, /^[0-9a-f-]{36}$/);
  assert.equal(answer.body.method, 'insert');
  assert.equal(answer.body.limits.categories, 2);
  assert.equal(answer.body.limits.attributes, 2);
  assert.equal(
    Date.parse(answer.body.expiresAt) - Date.parse(answer.body.preparedAt),
    900_000,
  );
  const file = JSON.parse(
    await readFile(
      join(previewRoot, 'previews', answer.body.planId, 'summary.json'),
      'utf8',
    ),
  );
  assert.equal(file.planId, answer.body.planId);
  assert.equal(file.createdBy, actor);
  assert.equal(file.customerId, customer);
  assert.equal(file.permissionVersion, 1);
  assert.equal(file.digest, answer.body.digest);
  assert.deepEqual(file.counts, { categories: 2, attributes: 2 });
  assert.deepEqual(checks, ['users:schema-manage']);
  // No old plan SQL route runs.
  assert.equal(
    routeRespond
      .toString()
      .includes(['cc.create', 'user_category_plan'].join('_')),
    false,
  );
});

test('the plan route answers 412 when the category changed before the store', async () => {
  allowed = new Set(['users:schema-manage']);
  let reads = 0;
  routeRespond = async (text) => {
    if (text.includes('cc.read_category_plan_base')) {
      reads += 1;
      if (reads === 1) return { rows: [{ result: planBase }] };
      return {
        rows: [
          {
            result: {
              ...planBase,
              categories: [
                {
                  ...planBase.categories[0],
                  schemaId: 'schem=StaffInfo',
                  etag: 'etag-2',
                },
              ],
            },
          },
        ],
      };
    }
    return { rows: [] };
  };
  const before = await readdir(join(previewRoot, 'previews')).catch(() => []);
  const answer = await post('/api/users/attribute-categories/plans', {
    kind: 'delete-category',
    schemaId: 'schem=StaffInfo',
    baseEtag: 'etag-1',
  });
  assert.equal(answer.status, 412, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'category-changed' });
  const after = await readdir(join(previewRoot, 'previews')).catch(() => []);
  assert.equal(after.length, before.length, 'a refused plan writes no file');
});

test('the plan read answers the stored plan and 410 after expiry', async () => {
  allowed = new Set(['users:schema-manage']);
  const { id, summary } = await seedPlan({ planId });
  routeRespond = async (text) => {
    if (text.includes('clock_timestamp()'))
      return { rows: [{ result: false }] };
    return { rows: [] };
  };
  const answer = await get(`/api/users/attribute-categories/plans/${id}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    ...planAnswer,
    planId: id,
    preparedAt: summary.preparedAt,
    expiresAt: summary.expiresAt,
  });
  assert.equal(answer.body.limits.categories, 2);
  const uppercase = await get(
    `/api/users/attribute-categories/plans/${id.toUpperCase()}`,
  );
  assert.equal(uppercase.status, 200, JSON.stringify(uppercase.body));
  assert.deepEqual(uppercase.body, answer.body);
  const expired = {
    ...summary,
    preparedAt: new Date(Date.now() - 1_800_000).toISOString(),
    expiresAt: new Date(Date.now() - 900_000).toISOString(),
  };
  await writeFile(
    join(previewRoot, 'previews', id, 'summary.json'),
    `${JSON.stringify(expired)}\n`,
    'utf8',
  );
  routeRespond = async (text) => {
    if (text.includes('clock_timestamp()')) return { rows: [{ result: true }] };
    return { rows: [] };
  };
  const lapsed = await get(`/api/users/attribute-categories/plans/${id}`);
  assert.equal(lapsed.status, 410, JSON.stringify(lapsed.body));
  assert.deepEqual(lapsed.body, {
    reason: 'plan-expired',
    expiresAt: expired.expiresAt,
  });
});

test('a confirm answers the CAT receipt, and a repeated confirm answers it again', async () => {
  allowed = new Set(['users:schema-manage']);
  checks = [];
  const { id } = await seedPlan({ planId });
  const expectedJobId = userCategoryJobId(id);
  const receipt = {
    jobId: expectedJobId,
    displayId: 'CAT-100',
    status: 'accepted',
    action: 'create-category',
    changeCount: 1,
  };
  let confirmations = 0;
  let createdBeforeFinish = false;
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_category_confirm')) {
      confirmations += 1;
      assert.equal(values[0], actor);
      assert.equal(values[1], 1);
      assert.equal(values[2], customer);
      assert.equal(values[3], 1);
      assert.equal(values[4], expectedJobId);
      assert.equal(values[6], true);
      assert.equal(values[7], false);
      if (confirmations === 1)
        return { rows: [{ result: { outcome: 'ready', generation: 1 } }] };
      return {
        rows: [
          {
            result: {
              outcome: 'existing',
              jobId: expectedJobId,
              displayId: 'CAT-100',
            },
          },
        ],
      };
    }
    if (text.includes('cc.finish_user_category_confirm')) {
      assert.equal(values[0], actor);
      assert.equal(values[1], 1);
      assert.equal(values[2], customer);
      assert.equal(values[3], expectedJobId);
      assert.equal(values[4], 'Student info');
      assert.ok(
        checks.some(
          (entry) => Array.isArray(entry) && entry[0] === 'createJob',
        ),
        'the job row is created before finish',
      );
      createdBeforeFinish = true;
      return {
        rows: [{ result: { outcome: 'finished', jobId: expectedJobId } }],
      };
    }
    if (text.includes('clock_timestamp()'))
      return { rows: [{ result: false }] };
    return { rows: [] };
  };
  const first = await post(
    `/api/users/attribute-categories/plans/${id}/confirm`,
    {
      digest: 'a'.repeat(64),
      acknowledged: true,
      typedPhrase: '  Homeroom ',
    },
  );
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual(first.body, receipt);
  assert.deepEqual(Object.keys(first.body).sort(), [
    'action',
    'changeCount',
    'displayId',
    'jobId',
    'status',
  ]);
  assert.equal(createdBeforeFinish, true);
  const created = checks.find(
    (entry) => Array.isArray(entry) && entry[0] === 'createJob',
  )[1];
  assert.equal(created.jobId, expectedJobId);
  assert.equal(created.type, 'userSchemaChange');
  assert.equal(created.targetCount, 1);
  assert.equal(created.action, 'create-category');
  assert.equal(created.targetOrgUnitPaths, null);
  assert.equal(created.options.action, 'create-category');
  assert.equal(created.data.categories[0].StudentInfo.before, null);
  assert.equal(created.customerId, customer);
  assert.equal(created.correlationId, correlationId);
  assert.ok(
    checks.some((entry) => Array.isArray(entry) && entry[0] === 'launchJob'),
    'launch follows the commit',
  );
  const again = await post(
    `/api/users/attribute-categories/plans/${id}/confirm`,
    {
      digest: 'a'.repeat(64),
      acknowledged: true,
      typedPhrase: 'Homeroom',
    },
  );
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body, receipt);
  assert.equal(
    checks.filter((entry) => Array.isArray(entry) && entry[0] === 'createJob')
      .length,
    1,
    'a repeated confirm creates no second job',
  );
});

test('a confirm answers 422 phrase-mismatch', async () => {
  allowed = new Set(['users:schema-manage']);
  const { id } = await seedPlan({
    planId,
    kind: 'delete-category',
    method: 'delete',
    schemaId: 'schem=StaffInfo',
    schemaName: 'StaffInfo',
    displayName: 'Staff info',
    baseEtag: 'etag-1',
    phrase: 'Staff info',
    changes: [
      {
        change: 'removed',
        fieldId: 'fld-department',
        fieldName: 'Department',
        displayName: 'Department',
        properties: [],
        holders: 0,
      },
    ],
    counts: { categories: 0, attributes: 0 },
  });
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_category_confirm')) {
      assert.equal(values[7], false, 'the phrase does not match');
      return { rows: [{ result: { outcome: 'phrase-mismatch' } }] };
    }
    if (text.includes('clock_timestamp()'))
      return { rows: [{ result: false }] };
    return { rows: [] };
  };
  const answer = await post(
    `/api/users/attribute-categories/plans/${id}/confirm`,
    {
      digest: 'a'.repeat(64),
      acknowledged: true,
      typedPhrase: 'Wrong',
    },
  );
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'phrase-mismatch' });
});

test('the plan summary keeps a __proto__ field type as an own key', async () => {
  allowed = new Set(['users:schema-manage']);
  routeRespond = async (text) => {
    if (text.includes('cc.read_category_plan_base'))
      return { rows: [{ result: planBase }] };
    if (text.includes('to_char(clock_timestamp()'))
      return { rows: [{ result: planAt }] };
    return { rows: [] };
  };
  const answer = await post('/api/users/attribute-categories/plans', {
    kind: 'create-category',
    draft: {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      fields: [
        {
          fieldId: null,
          fieldName: '__proto__',
          displayName: 'Prototype',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
        },
      ],
    },
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const file = JSON.parse(
    await readFile(
      join(previewRoot, 'previews', answer.body.planId, 'summary.json'),
      'utf8',
    ),
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(file.fieldTypes, '__proto__'),
    true,
  );
  assert.equal(file.fieldTypes['__proto__'], 'STRING');
});

test('the typed category detail keeps both types of a producer same-name replacement', async (t) => {
  allowed = new Set(['users:schema-manage']);
  const swapBase = {
    ...planBase,
    categories: [
      {
        schemaId: 'schem=J4Swap',
        schemaName: 'J4Swap',
        displayName: 'J4 swap',
        etag: 'etag-j4-swap',
        fields: [
          {
            fieldId: 'fld-example-old',
            fieldName: 'Example',
            displayName: 'Example',
            fieldType: 'STRING',
            multiValued: false,
            indexed: true,
            readAccessType: 'ADMINS_AND_SELF',
            numericIndexingSpec: null,
            holders: 2,
          },
        ],
        holders: 2,
        readAt: planAt,
      },
    ],
    limits: {
      categories: 1,
      categoryLimit: 100,
      attributes: 1,
      attributeLimit: 100,
    },
  };
  routeRespond = async (text) => {
    if (text.includes('cc.read_category_plan_base'))
      return { rows: [{ result: swapBase }] };
    if (text.includes('cc.begin_user_category_confirm'))
      return { rows: [{ result: { outcome: 'ready', generation: 1 } }] };
    if (text.includes('cc.finish_user_category_confirm'))
      return { rows: [{ result: { outcome: 'finished' } }] };
    if (text.includes('to_char(clock_timestamp()'))
      return { rows: [{ result: planAt }] };
    if (text.includes('clock_timestamp()'))
      return { rows: [{ result: false }] };
    return { rows: [] };
  };
  const plan = await post('/api/users/attribute-categories/plans', {
    kind: 'edit-category',
    schemaId: 'schem=J4Swap',
    baseEtag: 'etag-j4-swap',
    draft: {
      displayName: 'J4 swap',
      fields: [
        {
          fieldId: null,
          fieldName: 'Example',
          displayName: 'Example',
          fieldType: 'BOOL',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
        },
      ],
    },
  });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  assert.equal(plan.body.phrase, 'Example');
  const confirmed = await post(
    `/api/users/attribute-categories/plans/${plan.body.planId}/confirm`,
    {
      digest: plan.body.digest,
      acknowledged: true,
      typedPhrase: 'Example',
    },
  );
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  const created = checks.find(
    (entry) =>
      Array.isArray(entry) &&
      entry[0] === 'createJob' &&
      entry[1].jobId === confirmed.body.jobId,
  )[1];
  assert.deepEqual(
    created.options.changes.map((change) => [change.change, change.fieldName]),
    [
      ['added', 'Example'],
      ['removed', 'Example'],
    ],
  );
  assert.equal(created.options.fieldTypes.Example, 'BOOL');
  assert.equal(
    created.data.categories[0]['schem=J4Swap'].before.fields[0].fieldType,
    'STRING',
  );

  const jobRoot = await mkdtemp(join(tmpdir(), 'cc-users-routes-jobs-'));
  t.after(() => rm(jobRoot, { recursive: true, force: true }));
  const store = await createJobFileStore({ location: jobRoot });
  await store.writeJson(
    jobConfigPath(created.jobId),
    {
      type: 'userSchemaChange',
      jobId: created.jobId,
      batchSize: 500,
      options: created.options,
      data: created.data,
    },
    1024 * 1024,
  );
  const now = new Date();
  const typedHeaderRow = {
    job_id: created.jobId,
    display_id: 'CAT-100',
    customer_id: customer,
    kind: 'user-schema-change',
    scope_kind: 'rows',
    entity_type: 'user',
    status: 'accepted',
    requested_by: actor,
    requested_by_name: 'Test person',
    generation: 1,
    target_count: 1,
    scope_name: 'J4 swap',
    target_org_unit_paths: null,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    cancel_requested_at: null,
    cancel_requested_by: null,
    cancel_requested_by_name: null,
    failure: null,
    revision: 1,
    changed_at: now,
    correlation_id: correlationId,
    created_at: now,
    admitted_at: null,
    started_at: null,
    finished_at: null,
    confirmed_by: null,
    action: 'edit-category',
    changes: null,
    deprovision_reason: null,
    confirmed_by_name: null,
    preview_display_id: null,
    export_purpose: null,
    import_mode: null,
    plan_state: null,
    plan_expires_at: null,
    proposed: null,
    rejected: null,
    refusal: null,
    plan_action: null,
    plan_scope_name: null,
    plan_body: null,
    plan_changes: null,
    plan_previous_name: null,
    plan_field_types: null,
    type: 'userSchemaChange',
    workflow: 'job_execution',
    config_path: `${created.jobId}/jobConfig.json`,
    execution_id: '55555555-5555-4555-8555-555555555555',
    execution_number: 1,
    execution_status: 'completed',
    execution_current_step: null,
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: now,
    execution_finished_at: now,
    execution_cancel_requested_at: null,
    execution_cancel_requested_by: null,
    execution_cancel_requested_by_name: null,
    execution_steps: [],
  };
  const { Jobs } = await import('../jobs/jobs.ts');
  const jobs = new Jobs(
    {
      connection: {
        async query(text) {
          if (text.includes('p.display_name AS requested_by_name'))
            return { rows: [typedHeaderRow] };
          if (text.includes('FROM cc.job_execution_steps s'))
            return { rows: [] };
          throw new Error(`Unexpected statement: ${text}`);
        },
      },
    },
    { location: jobRoot },
  );
  const detail = await jobs.detail(
    {
      identity: {
        id: actor,
        displayName: 'Test person',
        permissionVersion: 1,
        permissions: [],
        grants: [],
        preferences: {},
      },
    },
    customer,
    'CAT-100',
  );
  assert.deepEqual(
    detail.category.rows.map((row) => [row.change, row.fieldType]),
    [
      ['added', 'BOOL'],
      ['removed', 'STRING'],
    ],
  );
});

test('the plan routes refuse a body outside the contract', async () => {
  allowed = new Set(['users:schema-manage']);
  const answer = await post('/api/users/attribute-categories/plans', {
    kind: 'delete-category',
    schemaId: 'schem=StudentInfo',
    baseEtag: 'etag-1',
    draft: { displayName: 'Student details', fields: [] },
  });
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
});
