/**
 * The user read scope of S1-B7 (S1 design 3.3, 3.6, 3.7; EC10, EC11, E13).
 *
 * The user routes read the coverage of the session, not a direct grant. The domain refresh
 * refuses a scope that does not cover the domain before any work. Every answer that carries a
 * sync state passes through the scoped read of the service: GET sync, POST sync, POST
 * domain/refresh, and GET fleet-status. The selection refresh reads its rows through the scoped
 * selection statement.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

/** Compile the API TypeScript for this test only, so the real controller and service answer. */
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

const { UsersController } = await import('./users.controller.ts');
const { UsersService } = await import('./users.service.ts');
const { userDescriptor } = await import('./user-query.ts');

const customer = 'C0123456';
const principal = 'f1e2d3c4-0000-4000-8000-000000000001';
const scopedCount = 7;
const scopedScope = {
  coverage: 'scoped',
  principalId: principal,
  actions: ['users:read'],
  revision: 2,
  coversDomain: false,
};
/** The stored sync answers a global count that differs from every scoped count. */
const globalSync = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  userCount: 41,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

function sessionOf(over = {}) {
  return {
    identity: {
      id: principal,
      displayName: 'Scope Tester',
      permissions: [],
      permissionVersion: 2,
      grants: [],
      assetCoverage: [],
      scopeRevision: 2,
      preferences: { theme: 'system', navigationCollapsed: false },
      ...over,
    },
    expiresAt: '2027-01-01T00:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  };
}
const gate = (over = {}) => ({
  customer_id: customer,
  generation: 1,
  coverage: 'scoped',
  scope_revision: 2,
  covers_domain: false,
  ...over,
});
const request = () => ({ session: sessionOf(), correlationId: 'corr' });

/**
 * The answers of one gated read: the gate row, the page total, and the fleet groups. Every
 * statement is recorded, and the stored sync carries the global count.
 */
function databaseOf({ row = gate(), count = scopedCount } = {}) {
  const statements = [];
  const client = {
    async query(text, values) {
      statements.push({ text, values, transaction: true });
      if (text === userDescriptor.gateSql) return { rows: [row] };
      if (text.startsWith('SELECT (SELECT count(*)'))
        return { rows: [{ user_count: count, observed_at: null }] };
      if (text.includes('AS admins_without_two_step'))
        return {
          rows: [
            {
              org_unit_path: '/Schools/Smith',
              users: 2,
              active_users: 1,
              suspended_users: 1,
              archived_users: 0,
              admin_users: 1,
              admins_without_two_step: 1,
            },
          ],
        };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  return {
    statements,
    database: {
      connection: {
        async query(text, values) {
          statements.push({ text, values, transaction: false });
          if (text.startsWith('SELECT cc.read_user_sync'))
            return { rows: [{ result: globalSync }] };
          if (text.startsWith('SELECT cc.request_user_sync'))
            return { rows: [{ result: globalSync }] };
          if (text.startsWith('SELECT cc.abandon_user_sync'))
            return { rows: [{ result: globalSync }] };
          throw new Error(`Unexpected statement: ${text}`);
        },
      },
      async transaction(run) {
        return run(client);
      },
    },
  };
}
const serviceOf = (
  fixture,
  cache = {
    async get() {
      return null;
    },
  },
) =>
  new UsersService(
    fixture.database,
    {},
    cache,
    {
      async authorize() {
        return undefined;
      },
    },
    {
      async checkHealth() {
        return { capabilities: [] };
      },
    },
    {
      async start() {
        return {
          jobId: 'job-1',
          displayId: 'REF-001',
          kestraExecutionId: 'flow-1',
        };
      },
    },
  );
const controllerOf = (service, auth = {}) =>
  new UsersController(service, {
    async authorizeCoverage() {
      return 'scoped';
    },
    async authorize() {
      return undefined;
    },
    ...auth,
  });
const counts = (fixture) =>
  fixture.statements.filter((statement) =>
    statement.text.startsWith('SELECT (SELECT count(*)'),
  ).length;

test('U-C1 currentFor reads the coverage of the session and no direct grant', async () => {
  const checks = [];
  const controller = new UsersController(
    {
      async sync() {
        return globalSync;
      },
    },
    {
      async authorizeCoverage(session, action) {
        checks.push(['coverage', action]);
        return 'scoped';
      },
      async authorize(session, action) {
        checks.push(['grant', action]);
      },
    },
  );
  await controller.currentFor(sessionOf(), 'corr');
  assert.deepEqual(checks, [['coverage', 'users:read']]);
});

test('U-C2 the domain refresh answers 403 before the authorize and the sync request', async () => {
  const calls = [];
  const service = serviceOf(databaseOf());
  service.sync = async () => globalSync;
  service.readScope = async () => scopedScope;
  service.requestSync = async () => {
    calls.push('requestSync');
    return globalSync;
  };
  const controller = controllerOf(service, {
    async authorizeCoverage() {
      return 'scoped';
    },
    async authorize() {
      calls.push('authorize');
    },
  });
  await assert.rejects(
    controller.refreshDomain(request()),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().reason === 'domain-scope-required',
  );
  assert.deepEqual(calls, []);
});

test('U-C2 the domain refresh passes the scope of readScope, not FULL_ACCESS', async () => {
  const seen = [];
  const service = serviceOf(databaseOf());
  service.sync = async () => globalSync;
  service.readScope = async () => scopedScope;
  service.scopedSync = async (_session, sync) => sync;
  service.domainRefresh = {
    async request(scope) {
      seen.push(scope);
      return {
        sync: globalSync,
        domain: { status: 'refreshed', reason: null },
      };
    },
  };
  await controllerOf(service).refreshDomain(request());
  assert.equal(seen.length, 1);
  assert.equal(seen[0], scopedScope);
});

test('U-C3 the selection refresh runs the scoped user statement', async () => {
  const statements = [];
  const keys = [];
  const database = {
    async transaction(run) {
      return run({
        async query(text, values) {
          statements.push({ text, values });
          if (text === userDescriptor.gateSql) return { rows: [gate()] };
          if (text.includes('cc.access_scope_paths'))
            return {
              rows: [
                { user_id: 's1b7-user-smith', removed_at: null },
                { user_id: 's1b7-user-jones', removed_at: null },
              ],
            };
          throw new Error(`Unexpected statement: ${text}`);
        },
      });
    },
  };
  const cache = {
    async get(key) {
      keys.push(key);
      return JSON.stringify({ terms: [[]], additions: [], exceptions: [] });
    },
    async swap() {
      return true;
    },
  };
  const service = new UsersService(
    database,
    {},
    cache,
    {
      async authorize() {
        return undefined;
      },
    },
    {},
    {
      async start() {
        return {
          jobId: 'job-1',
          displayId: 'REF-001',
          kestraExecutionId: 'flow-1',
        };
      },
    },
  );
  const dispatched = [];
  service.selectionRefresh.refresh = {
    async request(actor, customerId, ids) {
      dispatched.push({ actor, customerId, ids });
      return 'job-2';
    },
  };
  const answer = await service.refreshSelection(
    sessionOf(),
    customer,
    { gridId: 'users', tabId: 'tab-2' },
    'corr',
  );
  assert.deepEqual(answer, { jobId: 'job-2', selected: 2 });
  assert.match(keys[0], /^cc:user-selection:/);
  assert.match(keys[0], new RegExp(`${principal}:users:tab-2$`));
  const selection = statements.find((statement) =>
    statement.text.includes('cc.access_scope_paths'),
  );
  assert.ok(selection, 'The selection statement carries the scope clause.');
  assert.match(
    selection.text,
    /s\.principal_id=\$\d+ AND s\.action=\$\d+ AND s\.org_unit_path=u\.org_unit_path/,
  );
  assert.deepEqual(selection.values.slice(0, 3), [
    customer,
    principal,
    'users:read',
  ]);
  assert.equal(selection.text.includes(principal), false);
  assert.deepEqual(dispatched[0].ids, ['s1b7-user-smith', 's1b7-user-jones']);

  service.readScope = async () => null;
  await assert.rejects(
    service.refreshSelection(
      sessionOf(),
      customer,
      { gridId: 'users', tabId: 'tab-2' },
      'corr',
    ),
    (error) =>
      error.getStatus() === 409 &&
      error.getResponse().reason === 'connection-required',
  );
});

test('U-C4 every user sync answer carries the scoped count', async () => {
  const get = databaseOf();
  assert.equal(
    (await controllerOf(serviceOf(get)).sync(request())).sync.userCount,
    scopedCount,
    'GET sync',
  );
  assert.equal(counts(get), 1);
  const post = databaseOf();
  assert.equal(
    (await controllerOf(serviceOf(post)).requestSync(request())).sync.userCount,
    scopedCount,
    'POST sync',
  );
  assert.equal(counts(post), 1);
  const domain = databaseOf({ row: gate({ covers_domain: true }) });
  assert.equal(
    (await controllerOf(serviceOf(domain)).refreshDomain(request())).refresh
      .sync.userCount,
    scopedCount,
    'POST domain/refresh',
  );
  assert.equal(counts(domain), 1);
  const fleet = databaseOf();
  const answer = await controllerOf(serviceOf(fleet)).fleetStatus(request());
  assert.equal(answer.sync.userCount, scopedCount, 'GET fleet-status');
  assert.deepEqual(answer.users, {
    total: 2,
    active: 1,
    suspended: 1,
    archived: 0,
    admins: 1,
    adminsWithoutTwoStep: 1,
  });
  assert.equal(counts(fleet), 1);
  assert.notEqual(scopedCount, globalSync.userCount);
});

test('U-C4 coverage all keeps the base sync and runs no count', async () => {
  const all = () => databaseOf({ row: gate({ coverage: 'all' }) });
  const get = all();
  assert.deepEqual(
    (await controllerOf(serviceOf(get)).sync(request())).sync,
    globalSync,
    'GET sync',
  );
  assert.equal(counts(get), 0);
  const fleet = all();
  const answer = await controllerOf(serviceOf(fleet)).fleetStatus(request());
  assert.deepEqual(answer.sync, globalSync, 'GET fleet-status');
  assert.equal(answer.users.total, 2);
  assert.equal(counts(fleet), 0);
});
