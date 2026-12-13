/**
 * The device read scope of S1-B7 (S1 design 3.3, 3.6, 3.7; EC10, EC11, E13).
 *
 * The controllers read the coverage of the session, not a direct grant. The domain refresh
 * refuses a scope without domain coverage before any work. GET sync, POST sync, POST
 * domain/refresh, and GET fleet-status answer the scoped count. The selection refresh reads its
 * rows through the scoped selection statement.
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

const { DevicesController } = await import('./devices.controller.ts');
const { DevicesService } = await import('./devices.service.ts');
const { authorizeCoverage } = await import('../auth/authorize-action.ts');
const { FULL_ACCESS } = await import('../entity-kit/entity-scope.ts');
const { deviceDescriptor } = await import('./device-query.ts');
const { ConflictException, ServiceUnavailableException } = await import(
  '@nestjs/common'
);

const customer = 'C0123456';
const principal = 'f1e2d3c4-0000-4000-8000-000000000001';
const scopedCount = 7;
const scopedScope = {
  coverage: 'scoped',
  principalId: principal,
  actions: ['devices:read'],
  revision: 2,
  coversDomain: false,
};
/** The stored sync answers a global count that differs from every scoped count. */
const globalSync = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  deviceCount: 41,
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
const request = () => ({ session: sessionOf(), correlationId: 'corr' });
const gate = (over = {}) => ({
  customer_id: customer,
  generation: 1,
  coverage: 'scoped',
  scope_revision: 2,
  covers_domain: false,
  ...over,
});

/**
 * The answers of one gated read: the gate row, the page total, and the fleet groups. Every
 * statement is recorded, and the stored sync carries the global count.
 */
function databaseOf({ row = gate(), count = scopedCount } = {}) {
  const statements = [];
  const client = {
    async query(text, values) {
      statements.push({ text, values });
      if (text === deviceDescriptor.gateSql) return { rows: [row] };
      if (text.startsWith('SELECT (SELECT count(*)'))
        return { rows: [{ device_count: count, observed_at: null }] };
      if (text.includes(' AS population,'))
        return {
          rows: [{ org_unit_path: '/Schools/Smith', total: 2, population: 1 }],
        };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  return {
    statements,
    database: {
      connection: {
        async query(text, values) {
          statements.push({ text, values });
          if (text.startsWith('SELECT cc.read_device_sync'))
            return { rows: [{ result: globalSync }] };
          if (text.startsWith('SELECT cc.request_device_sync'))
            return { rows: [{ result: { ...globalSync, status: 'running' } }] };
          if (text.startsWith('SELECT cc.abandon_device_sync'))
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
  new DevicesService(fixture.database, {}, cache, {
    async start() {
      return {
        jobId: 'job-1',
        displayId: 'REF-001',
        kestraExecutionId: 'flow-1',
      };
    },
  });
const controllerOf = (service) =>
  new DevicesController(
    service,
    {
      async authorizeCoverage() {
        return 'scoped';
      },
      async authorize() {
        return undefined;
      },
    },
    {
      async checkHealth() {
        return { capabilities: [] };
      },
    },
  );
const counts = (fixture) =>
  fixture.statements.filter((statement) =>
    statement.text.startsWith('SELECT (SELECT count(*)'),
  ).length;

test('C1 currentFor reads coverage and a district grant alone answers 403', async () => {
  const checks = [];
  const controller = new DevicesController(
    {
      async sync() {
        return globalSync;
      },
    },
    {
      async authorizeCoverage(_session, action) {
        checks.push(['coverage', action]);
        return 'scoped';
      },
      async authorize(_session, action) {
        checks.push(['grant', action]);
      },
    },
    {},
  );
  await controller.currentFor(sessionOf(), 'corr');
  assert.deepEqual(checks, [['coverage', 'devices:read']]);

  const audit = [];
  const deps = {
    phase: 3,
    async audit(...row) {
      audit.push(row);
    },
  };
  assert.equal(
    await authorizeCoverage(
      deps,
      sessionOf({
        assetCoverage: [{ action: 'devices:read', coverage: 'scoped' }],
      }),
      'devices:read',
      'corr-1',
    ),
    'scoped',
  );
  await assert.rejects(
    authorizeCoverage(
      deps,
      sessionOf({
        grants: [
          {
            action: 'devices:read',
            scope: { kind: 'district', customerId: customer },
          },
        ],
      }),
      'devices:read',
      'corr-2',
    ),
    (error) => error.getStatus() === 403,
  );
  assert.deepEqual(audit, [
    ['access-denied', 'corr-2', principal, 'devices:read'],
  ]);
});

test('C2 the domain refresh answers 403 before the authorize and the sync request', async () => {
  const calls = [];
  const controller = new DevicesController(
    {
      async sync() {
        return globalSync;
      },
      async readScope() {
        return scopedScope;
      },
      async requestSync() {
        calls.push('requestSync');
      },
    },
    {
      async authorizeCoverage() {
        return 'scoped';
      },
      async authorize() {
        calls.push('authorize');
      },
    },
    {},
  );
  await assert.rejects(
    controller.refreshDomain(request()),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().reason === 'domain-scope-required',
  );
  assert.deepEqual(calls, []);
});

test('C2 the domain refresh passes the scope of readScope, not FULL_ACCESS', async () => {
  const seen = [];
  const controller = new DevicesController(
    {
      async sync() {
        return globalSync;
      },
      async readScope() {
        return scopedScope;
      },
      async scopedSync(_session, sync) {
        return sync;
      },
    },
    {
      async authorizeCoverage() {
        return 'scoped';
      },
    },
    {},
  );
  controller.domainRefresh = {
    async request(scope) {
      seen.push(scope);
      return {
        sync: globalSync,
        domain: { status: 'refreshed', reason: null },
      };
    },
  };
  await controller.refreshDomain(request());
  assert.equal(seen.length, 1);
  assert.equal(seen[0], scopedScope);
  assert.notEqual(seen[0], FULL_ACCESS);
});

test('C3 the selection refresh runs the scoped device statement', async () => {
  const statements = [];
  const keys = [];
  const database = {
    async transaction(run) {
      return run({
        async query(text, values) {
          statements.push({ text, values });
          if (text === deviceDescriptor.gateSql) return { rows: [gate()] };
          if (text.includes('cc.access_scope_paths'))
            return {
              rows: [
                { device_id: 's1b7-dev-smith', removed_at: null },
                { device_id: 's1b7-dev-jones', removed_at: null },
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
      return JSON.stringify({
        terms: [[]],
        groups: [],
        additions: [],
        exceptions: [],
      });
    },
    async swap() {
      return true;
    },
  };
  const service = new DevicesService(database, {}, cache, {
    async start() {
      return {
        jobId: 'job-1',
        displayId: 'REF-001',
        kestraExecutionId: 'flow-1',
      };
    },
  });
  const dispatched = [];
  service.selectionRefresh.refresh = {
    async request(actor, customerId, ids) {
      dispatched.push({ actor, customerId, ids });
      return 'job-1';
    },
  };
  const answer = await service.refreshSelection(
    sessionOf(),
    customer,
    { gridId: 'devices', tabId: 'tab-1' },
    'corr',
  );
  assert.deepEqual(answer, { jobId: 'job-1', selected: 2 });
  assert.match(keys[0], /^cc:device-selection:/);
  assert.match(keys[0], new RegExp(`${principal}:devices:tab-1$`));
  const selection = statements.find((statement) =>
    statement.text.includes('cc.access_scope_paths'),
  );
  assert.ok(selection, 'The selection statement carries the scope clause.');
  assert.match(
    selection.text,
    /s\.principal_id=\$\d+ AND s\.action=\$\d+ AND s\.org_unit_path=d\.org_unit_path/,
  );
  assert.deepEqual(selection.values.slice(0, 3), [
    customer,
    principal,
    'devices:read',
  ]);
  assert.equal(selection.text.includes(principal), false);
  assert.deepEqual(dispatched[0].ids, ['s1b7-dev-smith', 's1b7-dev-jones']);

  service.readScope = async () => null;
  await assert.rejects(
    service.refreshSelection(
      sessionOf(),
      customer,
      { gridId: 'devices', tabId: 'tab-1' },
      'corr',
    ),
    (error) =>
      error.getStatus() === 409 &&
      error.getResponse().reason === 'connection-required',
  );
});

test('C4 every device sync answer carries the scoped count', async () => {
  const get = databaseOf();
  assert.equal(
    (await controllerOf(serviceOf(get)).sync(request())).sync.deviceCount,
    scopedCount,
    'GET sync',
  );
  assert.equal(counts(get), 1);
  const post = databaseOf();
  assert.equal(
    (await controllerOf(serviceOf(post)).requestSync(request())).sync
      .deviceCount,
    scopedCount,
    'POST sync',
  );
  assert.equal(counts(post), 1);
  const domain = databaseOf({ row: gate({ covers_domain: true }) });
  assert.equal(
    (await controllerOf(serviceOf(domain)).refreshDomain(request())).refresh
      .sync.deviceCount,
    scopedCount,
    'POST domain/refresh',
  );
  assert.equal(counts(domain), 1);
  const fleet = databaseOf();
  const answer = await controllerOf(serviceOf(fleet)).fleetStatus(
    request(),
    'UTC',
  );
  assert.equal(answer.sync.deviceCount, scopedCount, 'GET fleet-status');
  assert.equal(answer.devices.total, 2);
  assert.equal(counts(fleet), 1);
  assert.notEqual(scopedCount, globalSync.deviceCount);
});

test('C4 coverage all keeps the base sync and runs no count', async () => {
  const all = () => databaseOf({ row: gate({ coverage: 'all' }) });
  const get = all();
  assert.deepEqual(
    (await controllerOf(serviceOf(get)).sync(request())).sync,
    globalSync,
    'GET sync',
  );
  assert.equal(counts(get), 0);
  const fleet = all();
  const answer = await controllerOf(serviceOf(fleet)).fleetStatus(
    request(),
    'UTC',
  );
  assert.deepEqual(answer.sync, globalSync, 'GET fleet-status');
  assert.equal(answer.devices.total, 2);
  assert.equal(counts(fleet), 0);
});

test('C5 the full sync start answers 409 while one runs and 503 when the store refuses', async () => {
  const cache = {
    async get() {
      return null;
    },
  };
  const answers = [
    [new ConflictException({ reason: 'device-sync-running' }), 409],
    [new ServiceUnavailableException({ reason: 'job-store-unavailable' }), 503],
  ];
  for (const [error, status] of answers) {
    const service = new DevicesService(databaseOf().database, {}, cache, {
      async start() {
        throw error;
      },
    });
    await assert.rejects(
      controllerOf(service).requestSync(request()),
      (thrown) => {
        assert.equal(thrown.getStatus(), status);
        assert.deepEqual(thrown.getResponse(), error.getResponse());
        return true;
      },
    );
  }
  // A started job answers the projection of the stored sync.
  const starts = [];
  const service = new DevicesService(databaseOf().database, {}, cache, {
    async start(input) {
      starts.push(input);
      return {
        jobId: '33333333-3333-4333-8333-333333333333',
        displayId: 'REF-001',
        kestraExecutionId: 'flow-1',
      };
    },
  });
  const answer = await controllerOf(service).requestSync(request());
  assert.equal(answer.sync.deviceCount, scopedCount);
  assert.equal(starts[0].type, 'deviceFullSync');
  assert.equal(starts[0].customerId, customer);
  assert.equal(starts[0].targetCount, null);
});
