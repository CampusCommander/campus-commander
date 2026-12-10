import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import { userFleetStatusSchema } from '@campus/application-contracts';

/**
 * Compile the API TypeScript for this test only, so the real users controller, the real users
 * service, and the real exception filter answer the requests (T5).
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
const { ForbiddenException, Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const observedAt = new Date().toISOString();
const state = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 6,
  failure: null,
  startedAt: observedAt,
  checkedAt: observedAt,
  stale: false,
};

/** Three grouped rows of the count statement: six users, one active admin without 2-step. */
const groups = [
  {
    org_unit_path: '/Students',
    users: 3,
    active_users: 2,
    suspended_users: 1,
    archived_users: 0,
    admin_users: 1,
    admins_without_two_step: 1,
  },
  {
    org_unit_path: '/Students/Grade 1',
    users: 2,
    active_users: 0,
    suspended_users: 2,
    archived_users: 0,
    admin_users: 0,
    admins_without_two_step: 0,
  },
  {
    org_unit_path: '/Staff Room',
    users: 1,
    active_users: 0,
    suspended_users: 0,
    archived_users: 1,
    admin_users: 0,
    admins_without_two_step: 0,
  },
];

let app;
let origin;
let checks;
let allowed;
let statements;
let syncState;
let routeRespond;
let defaultRoute;

before(async () => {
  const [controllerModule, serviceModule, securityModule, guardModule, tasks] =
    await Promise.all([
      import('./users.controller.ts'),
      import('./users.service.ts'),
      import('../security.ts'),
      import('../auth/auth.guard.ts'),
      Promise.resolve({
        CacheService: class CacheService {},
        DatabaseService: class DatabaseService {},
        AuthService: class AuthService {},
        GoogleConnectionService: class GoogleConnectionService {},
        OrchestrationService: class OrchestrationService {},
      }),
    ]);
  const { UsersController } = controllerModule;
  const { UsersService } = serviceModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;

  checks = [];
  allowed = new Set(['users:read']);
  statements = [];
  syncState = state;
  defaultRoute = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: syncState }] };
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
    if (text.includes('AS suspended_users')) return { rows: groups };
    return { rows: [] };
  };
  routeRespond = defaultRoute;
  const respond = async (text, values) => {
    statements.push({ text, values });
    return routeRespond(text, values);
  };
  const database = {
    connection: { query: (text, values) => respond(text, values) },
    transaction: async (run) =>
      run({ query: (text, values) => respond(text, values) }),
  };
  const cache = {
    async get() {
      return null;
    },
    async addMembers(_key, ids) {
      return [...ids];
    },
    async removeMembers() {
      return undefined;
    },
  };
  const auth = {
    async authorize(_session, action) {
      checks.push(action);
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
    async authorizeCoverage(_session, action) {
      checks.push(action);
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
  };
  const service = new UsersService(database, {}, cache, auth, {});

  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, tasks.AuthService],
    UsersController,
  );

  class UserRoutesModule {}
  Module({
    controllers: [UsersController],
    providers: [
      { provide: UsersService, useValue: service },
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
});

beforeEach(() => {
  syncState = state;
  statements = [];
  allowed = new Set(['users:read']);
  checks = [];
  routeRespond = defaultRoute;
});

async function get(path) {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
}

const countStatement = () =>
  statements.find((statement) => statement.text.includes('AS suspended_users'));

test('a caller with users:read reads the Fleet Status object itself', async () => {
  const startedAt = Date.now();
  const answer = await get('/api/users/fleet-status');
  const endedAt = Date.now();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    Object.keys(answer.body).sort(),
    ['orgUnits', 'readAt', 'sync', 'users'],
    'The body is the UserFleetStatus object, not a wrapper.',
  );
  assert.deepEqual(userFleetStatusSchema.parse(answer.body), answer.body);
  assert.deepEqual(answer.body.sync, state);
  assert.equal(answer.body.sync.failure, null);
  assert.ok(
    Date.parse(answer.body.readAt) >= startedAt - 1000 &&
      Date.parse(answer.body.readAt) <= endedAt + 1000,
    `readAt ${answer.body.readAt} is the request time.`,
  );
  assert.deepEqual(answer.body.users, {
    total: 6,
    active: 2,
    suspended: 3,
    archived: 1,
    admins: 1,
    adminsWithoutTwoStep: 1,
  });
  assert.deepEqual(answer.body.orgUnits, {
    rows: [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 6,
      },
      {
        path: '/Staff Room',
        ownUsers: 1,
        totalUsers: 1,
      },
      {
        path: '/Students',
        ownUsers: 3,
        totalUsers: 5,
      },
      {
        path: '/Students/Grade 1',
        ownUsers: 2,
        totalUsers: 2,
      },
    ],
    truncated: false,
  });
  assert.deepEqual(checks, ['users:read']);
  assert.equal(statements.length, 3, JSON.stringify(statements));
  assert.match(statements[0].text, /cc\.read_user_sync/);
  assert.match(statements[1].text, /cc\.entity_read_scope/);
  assert.match(statements[2].text, /AS suspended_users/);
});

test('the count statement travels as one parameterized statement', async () => {
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const count = countStatement();
  assert.ok(count, 'The count statement ran.');
  assert.deepEqual(count.values, [customer]);
  assert.match(count.text, /FROM cc\.user_sync_state s JOIN cc\.users u/);
  assert.match(count.text, /u\.removed_at IS NULL/);
  assert.match(count.text, /GROUP BY u\.org_unit_path/);
  assert.match(count.text, /CASE WHEN u\.archived THEN 'archived'/);
  assert.match(count.text, /AS active_users/);
  assert.match(count.text, /AS archived_users/);
  assert.match(count.text, /AS admin_users/);
  assert.match(count.text, /AS admins_without_two_step/);
  assert.match(count.text, /CASE WHEN u\.is_admin THEN 'super'/);
  assert.equal(count.text.includes('$$'), false, 'Every placeholder is a $n.');
  assert.equal(
    count.text.includes('LIMIT'),
    false,
    'The statement has no limit.',
  );
});

test('a caller with devices:read only answers 403 and reads no count', async () => {
  allowed = new Set(['devices:read']);
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  // The built person check answers the Nest body; the SQL gate answers `forbidden`.
  assert.deepEqual(answer.body, {
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });
  assert.deepEqual(checks, ['users:read']);
  assert.equal(countStatement(), undefined, 'A refusal reads no count.');
  assert.equal(statements.length, 1, 'Only the connection read ran.');
});

test('a caller with both read actions answers the counts', async () => {
  allowed = new Set(['users:read', 'devices:read']);
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.users.total, 6);
  assert.deepEqual(checks, ['users:read']);
});

test('a caller with neither read action answers 403 and reads no count', async () => {
  allowed = new Set();
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.error, 'Forbidden');
  assert.deepEqual(checks, ['users:read']);
  assert.equal(countStatement(), undefined);
});

test('a caller that cc.entity_job_reader refuses answers 403 forbidden', async () => {
  routeRespond = async (text) => {
    if (text.includes('cc.read_user_sync'))
      return { rows: [{ result: syncState }] };
    throw Object.assign(new Error('refused'), { code: '42501' });
  };
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'forbidden' });
  assert.equal(countStatement(), undefined, 'The gate runs before the count.');
  assert.equal(statements.length, 2, JSON.stringify(statements));
});

test('no connection answers the time and nulls without a read', async () => {
  syncState = null;
  const answer = await get('/api/users/fleet-status');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(userFleetStatusSchema.parse(answer.body), answer.body);
  assert.equal(answer.body.sync, null);
  assert.match(answer.body.readAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(answer.body.users, null);
  assert.equal(answer.body.orgUnits, null);
  assert.equal(statements.length, 1, 'Only the connection read ran.');
  assert.equal(checks.length, 0, 'No gate runs without a connection.');
});

test('the failure reason keeps the visibility of the sync projection', async () => {
  syncState = { ...state, status: 'failed', failure: 'quota' };
  const visible = await get('/api/users/fleet-status');
  assert.equal(visible.status, 200, JSON.stringify(visible.body));
  assert.equal(visible.body.sync.failure, 'quota');
  // The built projection answers null to a caller without the reason. The route keeps null.
  syncState = { ...state, status: 'failed', failure: null };
  const hidden = await get('/api/users/fleet-status');
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.equal(hidden.body.sync.failure, null);
});

test('the route takes no query parameter', async () => {
  const answer = await get('/api/users/fleet-status?timeZone=Not%2FAZone');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.users.total, 6);
});

test('the route sits before the user route', async () => {
  const fleet = await get('/api/users/fleet-status');
  assert.equal(fleet.status, 200, JSON.stringify(fleet.body));
  assert.equal(Object.hasOwn(fleet.body, 'user'), false);
  assert.equal(Object.hasOwn(fleet.body, 'sync'), true);
  // The built user route still answers one user ID.
  const user = await get('/api/users/synthetic-user-1');
  assert.equal(user.status, 404, JSON.stringify(user.body));
  assert.deepEqual(user.body, { reason: 'user-not-found' });
});
