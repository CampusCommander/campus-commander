import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import { deviceFleetStatusSchema } from '@campus/application-contracts';
import { deviceFleetCutoffs } from './device-fleet-status.ts';

/**
 * Compile the API TypeScript for this test only, so the real devices controller, the real devices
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
  deviceCount: 4,
  failure: null,
  telemetryFailure: null,
  startedAt: observedAt,
  checkedAt: observedAt,
  stale: false,
};

/** One grouped row of the count statement: three active devices and one deprovisioned. */
const group = {
  org_unit_path: '/Students',
  total: 4,
  active: 2,
  disabled: 1,
  population: 3,
  deprovisioned: 1,
  other_status: 0,
  days_0_7: 1,
  days_8_28: 1,
  days_29_90: 0,
  over_90: 0,
  never: 1,
  no_recent_contact: 1,
  battery_normal: 2,
  battery_replace_soon: 1,
  battery_replace_now: 0,
  battery_no_report: 0,
  battery_unavailable: 0,
  expired: 0,
  within_12_months: 1,
  later: 1,
  no_data: 1,
};

let app;
let origin;
let checks;
let allowed;
let statements;
let syncState;
let routeRespond;
let defaultRoute;

before(async () => {
  const [
    controllerModule,
    serviceModule,
    securityModule,
    guardModule,
    orchestrationModule,
    tasks,
  ] = await Promise.all([
    import('./devices.controller.ts'),
    import('./devices.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../orchestration/orchestration.service.ts'),
    Promise.resolve({
      CacheService: class CacheService {},
      DatabaseService: class DatabaseService {},
      AuthService: class AuthService {},
      GoogleConnectionService: class GoogleConnectionService {},
    }),
  ]);
  const { DevicesController } = controllerModule;
  const { DevicesService } = serviceModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { OrchestrationService } = orchestrationModule;

  checks = [];
  allowed = new Set(['devices:read']);
  statements = [];
  syncState = state;
  defaultRoute = async (text) => {
    if (text.includes('cc.read_device_sync'))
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
    if (text.includes('AS no_recent_contact')) return { rows: [group] };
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
    async swap() {
      return true;
    },
  };
  const orchestration = {
    async startDeviceSync() {
      return 'execution-1';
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
  const connection = {
    async checkHealth() {
      return { capabilities: [], checkedAt: observedAt };
    },
  };

  Reflect.defineMetadata(
    'design:paramtypes',
    [DevicesService, tasks.AuthService, tasks.GoogleConnectionService],
    DevicesController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [tasks.DatabaseService, OrchestrationService, tasks.CacheService],
    DevicesService,
  );

  class DeviceRoutesModule {}
  Module({
    controllers: [DevicesController],
    providers: [
      {
        provide: DevicesService,
        useFactory: () => new DevicesService(database, orchestration, cache),
      },
      { provide: tasks.AuthService, useValue: auth },
      { provide: tasks.GoogleConnectionService, useValue: connection },
    ],
  })(DeviceRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [DeviceRoutesModule],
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
  allowed = new Set(['devices:read']);
  checks = [];
  routeRespond = defaultRoute;
});

async function get(path) {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
}

const countStatement = () =>
  statements.find((statement) =>
    statement.text.includes('AS no_recent_contact'),
  );

test('a caller with devices:read reads the Fleet Status object itself', async () => {
  const startedAt = Date.now();
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  const endedAt = Date.now();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    Object.keys(answer.body).sort(),
    [
      'autoUpdate',
      'battery',
      'contact',
      'cutoffs',
      'devices',
      'orgUnits',
      'readAt',
      'sync',
      'timeZone',
    ],
    'The body is the DeviceFleetStatus object, not a wrapper.',
  );
  assert.deepEqual(deviceFleetStatusSchema.parse(answer.body), answer.body);
  assert.deepEqual(answer.body.sync, state);
  assert.equal(answer.body.sync.failure, null);
  assert.equal(answer.body.timeZone, 'America/New_York');
  assert.ok(
    Date.parse(answer.body.readAt) >= startedAt - 1000 &&
      Date.parse(answer.body.readAt) <= endedAt + 1000,
    `readAt ${answer.body.readAt} is the request time.`,
  );
  assert.deepEqual(
    answer.body.cutoffs,
    deviceFleetCutoffs(new Date(answer.body.readAt), 'America/New_York'),
    'One instant supplies the read time and every cutoff.',
  );
  assert.deepEqual(answer.body.devices, {
    population: 3,
    total: 4,
    active: 2,
    disabled: 1,
    deprovisioned: 1,
    otherStatus: 0,
  });
  assert.deepEqual(answer.body.contact, {
    days0to7: 1,
    days8to28: 1,
    days29to90: 0,
    over90: 0,
    never: 1,
    noRecentContact: 1,
  });
  assert.deepEqual(answer.body.battery, {
    normal: 2,
    replaceSoon: 1,
    replaceNow: 0,
    noReport: 0,
    unavailable: 0,
  });
  assert.deepEqual(answer.body.autoUpdate, {
    expired: 0,
    within12Months: 1,
    later: 1,
    noData: 1,
  });
  assert.deepEqual(answer.body.orgUnits, {
    rows: [
      { path: '/', own: 0, total: 3 },
      { path: '/Students', own: 3, total: 3 },
    ],
    truncated: false,
  });
  assert.deepEqual(checks, ['devices:read']);
  assert.equal(statements.length, 3, JSON.stringify(statements));
  assert.match(statements[0].text, /cc\.read_device_sync/);
  assert.match(statements[1].text, /cc\.entity_read_scope/);
  assert.match(statements[2].text, /AS no_recent_contact/);
});

test('the count statement travels as one parameterized statement', async () => {
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const count = countStatement();
  assert.ok(count, 'The count statement ran.');
  assert.equal(count.values[0], customer);
  for (const cutoff of [
    answer.body.cutoffs.contact7,
    answer.body.cutoffs.contact28,
    answer.body.cutoffs.contact90,
  ]) {
    assert.ok(count.values.includes(cutoff), `${cutoff} is a parameter.`);
    assert.equal(
      count.text.includes(cutoff),
      false,
      `${cutoff} is not inline.`,
    );
  }
  assert.match(count.text, /FROM cc\.device_sync_state s JOIN cc\.devices d/);
  assert.match(count.text, /d\.removed_at IS NULL/);
  // The three new FILTER columns share the grid expressions of the status predicates.
  assert.match(count.text, /count\(\*\)::integer AS total/);
  assert.match(count.text, /d\.status='ACTIVE'\)::integer AS active/);
  assert.match(count.text, /d\.status='DISABLED'\)::integer AS disabled/);
  assert.equal(count.text.includes('$$'), false, 'Every placeholder is a $n.');
  assert.equal(
    count.text.includes('LIMIT'),
    false,
    'The statement has no limit.',
  );
  assert.equal(count.text.includes('GROUP BY d.org_unit_path'), true);
});

test('a caller with users:read only answers 403 and reads no count', async () => {
  allowed = new Set(['users:read']);
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  // The built person check answers the Nest body; the SQL gate answers `forbidden`.
  assert.deepEqual(answer.body, {
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });
  assert.deepEqual(checks, ['devices:read']);
  assert.equal(countStatement(), undefined, 'A refusal reads no count.');
  assert.equal(statements.length, 1, 'Only the connection read ran.');
});

test('a caller with both read actions answers the counts', async () => {
  allowed = new Set(['users:read', 'devices:read']);
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.devices.population, 3);
  assert.deepEqual(checks, ['devices:read']);
});

test('a caller with neither read action answers 403 and reads no count', async () => {
  allowed = new Set();
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.error, 'Forbidden');
  assert.deepEqual(checks, ['devices:read']);
  assert.equal(countStatement(), undefined);
});

test('a caller that cc.entity_job_reader refuses answers 403 forbidden', async () => {
  routeRespond = async (text) => {
    if (text.includes('cc.read_device_sync'))
      return { rows: [{ result: syncState }] };
    throw Object.assign(new Error('refused'), { code: '42501' });
  };
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'forbidden' });
  assert.equal(countStatement(), undefined, 'The gate runs before the count.');
  assert.equal(statements.length, 2, JSON.stringify(statements));
});

test('no connection answers the time, the zone, and nulls without a read', async () => {
  syncState = null;
  const answer = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(deviceFleetStatusSchema.parse(answer.body), answer.body);
  assert.equal(answer.body.sync, null);
  assert.equal(answer.body.timeZone, 'America/New_York');
  assert.match(answer.body.readAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(answer.body.cutoffs, null);
  assert.equal(answer.body.devices, null);
  assert.equal(answer.body.orgUnits, null);
  assert.equal(answer.body.contact, null);
  assert.equal(answer.body.battery, null);
  assert.equal(answer.body.autoUpdate, null);
  assert.equal(statements.length, 1, 'Only the connection read ran.');
  assert.equal(checks.length, 0, 'No gate runs without a connection.');
});

test('the failure reason keeps the visibility of the sync projection', async () => {
  syncState = { ...state, status: 'failed', failure: 'quota' };
  const visible = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(visible.status, 200, JSON.stringify(visible.body));
  assert.equal(visible.body.sync.failure, 'quota');
  // The built projection answers null to a caller without the reason. The route keeps null.
  syncState = { ...state, status: 'failed', failure: null };
  const hidden = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.equal(hidden.body.sync.failure, null);
});

test('a missing zone answers 400 invalid-time-zone and runs no statement', async () => {
  const answer = await get('/api/devices/fleet-status');
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'invalid-time-zone' });
  assert.deepEqual(statements, []);
});

test('an unknown or empty zone answers 400 invalid-time-zone and runs no statement', async () => {
  for (const query of ['timeZone=Not%2FAZone', 'timeZone=', 'timeZone=%20']) {
    const answer = await get(`/api/devices/fleet-status?${query}`);
    assert.equal(
      answer.status,
      400,
      `${query}: ${JSON.stringify(answer.body)}`,
    );
    assert.deepEqual(answer.body, { reason: 'invalid-time-zone' });
    assert.deepEqual(statements, [], `${query} ran no statement.`);
  }
});

test('a numeric offset zone answers 400 invalid-time-zone and runs no statement', async () => {
  // The runtime accepts these as time zones, so the route must refuse them itself.
  for (const query of [
    'timeZone=%2B05%3A30',
    'timeZone=-04%3A00',
    'timeZone=%E2%88%9204%3A00',
    'timeZone=%2B0530',
    'timeZone=-04',
  ]) {
    const answer = await get(`/api/devices/fleet-status?${query}`);
    assert.equal(
      answer.status,
      400,
      `${query}: ${JSON.stringify(answer.body)}`,
    );
    assert.deepEqual(answer.body, { reason: 'invalid-time-zone' });
    assert.deepEqual(statements, [], `${query} ran no statement.`);
  }
});

test('the route sits before the device route', async () => {
  // A missing zone reaches the Fleet Status parse, not the :deviceId route.
  const missing = await get('/api/devices/fleet-status');
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.deepEqual(missing.body, { reason: 'invalid-time-zone' });
  // The fleet answer carries no device wrapper.
  const fleet = await get(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(fleet.status, 200, JSON.stringify(fleet.body));
  assert.equal(Object.hasOwn(fleet.body, 'device'), false);
  assert.equal(Object.hasOwn(fleet.body, 'sync'), true);
  // The built device route still answers one device ID.
  const device = await get('/api/devices/synthetic-device-1');
  assert.equal(device.status, 404, JSON.stringify(device.body));
  assert.deepEqual(device.body, { reason: 'device-not-found' });
});
