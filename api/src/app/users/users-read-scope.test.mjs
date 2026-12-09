/**
 * The user read scope of S1-B7 (S1 design 3.3, 3.6, 3.7; EC10, EC11, E13).
 *
 * The user routes read the coverage of the session, not a direct grant. The domain refresh
 * refuses a scope that does not cover the domain before any work. The sync count and the Fleet
 * Status counts take the scope of one gated read.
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

const scopedScope = {
  coverage: 'scoped',
  principalId: principal,
  actions: ['users:read'],
  revision: 2,
  coversDomain: false,
};

const syncState = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  userCount: 0,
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

function gateRow(over = {}) {
  return {
    customer_id: customer,
    generation: 1,
    coverage: 'scoped',
    scope_revision: 2,
    covers_domain: false,
    ...over,
  };
}

function serviceOf(rows, countRow, fleetRows = []) {
  const statements = [];
  const client = {
    async query(text, values) {
      statements.push({ text, values });
      if (text === userDescriptor.gateSql) return { rows };
      if (text.startsWith('SELECT (SELECT count(*)'))
        return { rows: [countRow] };
      if (text.includes('AS admins_without_two_step'))
        return { rows: fleetRows };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  const database = {
    async transaction(run) {
      return run(client);
    },
  };
  return {
    statements,
    service: new UsersService(database, {}, {}, {}, {}),
  };
}

test('U-C1 currentFor reads the coverage of the session and no direct grant', async () => {
  const checks = [];
  const auth = {
    async authorizeCoverage(session, action) {
      checks.push(['coverage', action]);
      return 'scoped';
    },
    async authorize(session, action) {
      checks.push(['grant', action]);
    },
  };
  const controller = new UsersController(
    {
      async sync() {
        return syncState;
      },
    },
    auth,
  );
  await controller.currentFor(sessionOf(), 'corr');
  assert.deepEqual(checks, [['coverage', 'users:read']]);
});

test('U-C2 the domain refresh answers 403 before the authorize and the sync request', async () => {
  const calls = [];
  const auth = {
    async authorizeCoverage() {
      return 'scoped';
    },
    async authorize() {
      calls.push('authorize');
    },
  };
  const service = serviceOf([], {}).service;
  service.sync = async () => syncState;
  service.readScope = async () => scopedScope;
  service.requestSync = async () => {
    calls.push('requestSync');
  };
  const controller = new UsersController(service, auth);
  await assert.rejects(
    controller.refreshDomain({ session: sessionOf(), correlationId: 'corr' }),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().reason === 'domain-scope-required',
  );
  assert.deepEqual(calls, []);
});

test('U-C2 the domain refresh passes the scope of readScope, not FULL_ACCESS', async () => {
  const seen = [];
  const service = serviceOf([], {}).service;
  service.sync = async () => syncState;
  service.readScope = async () => scopedScope;
  service.scopedSync = async (_session, sync) => sync;
  service.domainRefresh = {
    async request(scope) {
      seen.push(scope);
      return { sync: syncState, domain: { status: 'refreshed', reason: null } };
    },
  };
  const controller = new UsersController(service, {
    async authorizeCoverage() {
      return 'scoped';
    },
  });
  await controller.refreshDomain({
    session: sessionOf(),
    correlationId: 'corr',
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], scopedScope);
});

test('U-C4 a scoped sync counts the in-scope rows in the same read', async () => {
  const fixture = serviceOf([gateRow()], { user_count: 4, observed_at: null });
  const counted = await fixture.service.scopedSync(sessionOf(), syncState);
  assert.equal(counted.userCount, 4);
  assert.equal(fixture.statements.length, 2);
  assert.equal(fixture.statements[0].text, userDescriptor.gateSql);
  assert.match(fixture.statements[1].text, /^SELECT \(SELECT count\(\*\)/);
  assert.equal(fixture.statements[1].values[1], principal);
  assert.equal(fixture.statements[1].values[2], 'users:read');
});

test('U-C4 FULL_ACCESS answers the base sync and runs no count statement', async () => {
  const fixture = serviceOf([gateRow({ coverage: 'all' })], {});
  const answer = await fixture.service.scopedSync(sessionOf(), syncState);
  assert.equal(answer, syncState);
  assert.equal(fixture.statements.length, 1);
  assert.equal(fixture.statements[0].text, userDescriptor.gateSql);
});

test('U-C4 Fleet Status answers the scoped sync and the scoped counts', async () => {
  const fixture = serviceOf([gateRow()], { user_count: 2, observed_at: null }, [
    {
      org_unit_path: '/Schools/Smith',
      users: 2,
      active_users: 1,
      suspended_users: 1,
      archived_users: 0,
      admin_users: 1,
      admins_without_two_step: 1,
    },
  ]);
  const answer = await fixture.service.fleetStatus(
    sessionOf(),
    syncState,
    new Date('2026-12-09T00:00:00.000Z'),
  );
  assert.equal(answer.sync.userCount, 2);
  assert.deepEqual(answer.users, {
    total: 2,
    active: 1,
    suspended: 1,
    archived: 0,
    admins: 1,
    adminsWithoutTwoStep: 1,
  });
  const smith = answer.orgUnits.rows.find(
    (row) => row.path === '/Schools/Smith',
  );
  assert.equal(smith.ownUsers, 2);
});
