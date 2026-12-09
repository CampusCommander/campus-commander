/**
 * The device read scope of S1-B7 (S1 design 3.3, 3.6, 3.7; EC10, EC11, E13).
 *
 * The device routes read the coverage of the session, not a direct grant. The domain refresh
 * refuses a scope that does not cover the domain before any work. The selection refresh and the
 * sync count take the scope of one gated read.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { deviceQuerySchema } from '@campus/application-contracts';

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

const { DevicesController } = await import('./devices.controller.ts');
const { DevicesService } = await import('./devices.service.ts');
const { authorizeCoverage } = await import('../auth/authorize-action.ts');
const { entityPageSql } = await import('../entity-kit/entity-sql.ts');
const { FULL_ACCESS } = await import('../entity-kit/entity-scope.ts');
const { deviceDescriptor } = await import('./device-query.ts');

const customer = 'C0123456';
const principal = 'f1e2d3c4-0000-4000-8000-000000000001';

const scopedScope = {
  coverage: 'scoped',
  principalId: principal,
  actions: ['devices:read'],
  revision: 2,
  coversDomain: false,
};

const syncState = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  deviceCount: 0,
  failure: null,
  telemetryFailure: null,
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

function databaseOf(rows, answerRow) {
  const statements = [];
  const client = {
    async query(text, values) {
      statements.push({ text, values });
      if (text === deviceDescriptor.gateSql) return { rows };
      if (text.startsWith('SELECT (SELECT count(*)'))
        return { rows: [answerRow] };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  return {
    statements,
    database: {
      async transaction(run) {
        return run(client);
      },
    },
  };
}

test('C1 currentFor reads the coverage of the session and no direct grant', async () => {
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
  const controller = new DevicesController(
    {
      async sync() {
        return syncState;
      },
    },
    auth,
    {},
  );
  await controller.currentFor(sessionOf(), 'corr');
  assert.deepEqual(checks, [['coverage', 'devices:read']]);
});

test('C1 a scoped coverage entry passes and a district grant alone answers 403', async () => {
  const audit = [];
  const deps = {
    phase: 3,
    async audit(...row) {
      audit.push(row);
    },
  };
  const scoped = sessionOf({
    assetCoverage: [{ action: 'devices:read', coverage: 'scoped' }],
  });
  assert.equal(
    await authorizeCoverage(deps, scoped, 'devices:read', 'corr-1'),
    'scoped',
  );
  assert.deepEqual(audit, []);

  const granted = sessionOf({
    grants: [
      {
        action: 'devices:read',
        scope: { kind: 'district', customerId: customer },
      },
    ],
  });
  await assert.rejects(
    authorizeCoverage(deps, granted, 'devices:read', 'corr-2'),
    (error) => error.getStatus() === 403,
  );
  assert.deepEqual(audit, [
    ['access-denied', 'corr-2', principal, 'devices:read'],
  ]);
});

test('C2 the domain refresh answers 403 before the authorize and the sync request', async () => {
  const calls = [];
  const auth = {
    async authorizeCoverage() {
      return 'scoped';
    },
    async authorize() {
      calls.push('authorize');
    },
  };
  const devices = {
    async sync() {
      return syncState;
    },
    async readScope() {
      return scopedScope;
    },
    async requestSync() {
      calls.push('requestSync');
    },
  };
  const controller = new DevicesController(devices, auth, {});
  await assert.rejects(
    controller.refreshDomain({ session: sessionOf(), correlationId: 'corr' }),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().reason === 'domain-scope-required',
  );
  assert.deepEqual(calls, []);
});

test('C2 the domain refresh passes the scope of readScope, not FULL_ACCESS', async () => {
  const seen = [];
  const auth = {
    async authorizeCoverage() {
      return 'scoped';
    },
  };
  const devices = {
    async sync() {
      return syncState;
    },
    async readScope() {
      return scopedScope;
    },
    async scopedSync(_session, sync) {
      return sync;
    },
  };
  const controller = new DevicesController(devices, auth, {});
  controller.domainRefresh = {
    async request(scope) {
      seen.push(scope);
      return { sync: syncState, domain: { status: 'refreshed', reason: null } };
    },
  };
  await controller.refreshDomain({
    session: sessionOf(),
    correlationId: 'corr',
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], scopedScope);
  assert.notEqual(seen[0], FULL_ACCESS);
});

test('C3 the selection refresh takes the scope of readScope and the scoped clause', async () => {
  const service = new DevicesService({}, {}, {});
  service.readScope = async () => scopedScope;
  const seen = [];
  service.selectionRefresh = {
    async request(scope) {
      seen.push(scope);
      return { jobId: null, selected: 3 };
    },
  };
  const answer = await service.refreshSelection(
    sessionOf(),
    customer,
    { selectAll: true, predicates: [] },
    'corr',
  );
  assert.deepEqual(answer, { jobId: null, selected: 3 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], scopedScope);

  const query = deviceQuerySchema.parse({});
  const page = entityPageSql(deviceDescriptor, scopedScope, customer, query);
  assert.match(page.rows.text, /cc\.access_scope_paths/);
  assert.match(page.rows.text, /s\.org_unit_path=d\.org_unit_path/);
  assert.equal(page.rows.text.includes(principal), false);
});

test('C3 a missing scope answers 409 connection-required', async () => {
  const service = new DevicesService({}, {}, {});
  service.readScope = async () => null;
  await assert.rejects(
    service.refreshSelection(
      sessionOf(),
      customer,
      { selectAll: true, predicates: [] },
      'corr',
    ),
    (error) =>
      error.getStatus() === 409 &&
      error.getResponse().reason === 'connection-required',
  );
});

test('C4 a scoped sync counts the in-scope rows in the same read', async () => {
  const fixture = databaseOf([gateRow()], {
    device_count: 5,
    observed_at: null,
  });
  const service = new DevicesService(fixture.database, {}, {});
  const counted = await service.scopedSync(sessionOf(), syncState);
  assert.equal(counted.deviceCount, 5);
  assert.equal(fixture.statements.length, 2);
  assert.equal(fixture.statements[0].text, deviceDescriptor.gateSql);
  assert.match(fixture.statements[1].text, /^SELECT \(SELECT count\(\*\)/);
  assert.equal(fixture.statements[1].values[1], principal);
  assert.equal(fixture.statements[1].values[2], 'devices:read');
});

test('C4 FULL_ACCESS answers the base sync and runs no count statement', async () => {
  const fixture = databaseOf([gateRow({ coverage: 'all' })], {});
  const service = new DevicesService(fixture.database, {}, {});
  const answer = await service.scopedSync(sessionOf(), syncState);
  assert.equal(answer, syncState);
  assert.equal(fixture.statements.length, 1);
  assert.equal(fixture.statements[0].text, deviceDescriptor.gateSql);
});
