import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';
import { ASSET_ACTIONS } from '@campus/application-contracts';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `device-updates-route.test.mjs` does, so the real
 * controllers, the real device action service, and the real exception filter answer the requests.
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
  UnprocessableEntityException,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const selection = {
  gridId: 'devices',
  tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
};
const actor = '11111111-1111-4111-8111-111111111111';
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
    assetCoverage: ASSET_ACTIONS.map((action) => ({
      action,
      coverage: 'all',
    })),
    scopeRevision: 1,
  },
  expiresAt: '2026-10-23T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const connected = { customerId: 'C0123456', generation: 1 };
const previewId = '33333333-3333-4333-8333-333333333333';
const gateRow = {
  customer_id: connected.customerId,
  generation: 1,
  coverage: 'all',
  scope_revision: 1,
  covers_domain: true,
};
const digest = 'a'.repeat(64);
const otherActor = '22222222-2222-4222-8222-222222222222';
const RETIRING = 'DEPROVISION_REASON_RETIRING_DEVICE';

/** The summary file of a seeded preview; the route reads only the summary on these tests. */
const previewSummary = (extra = {}) => ({
  displayId: 'PV-001',
  createdBy: actor,
  permissionVersion: 1,
  customerId: connected.customerId,
  generation: 1,
  scopeRevision: 1,
  action: 'reboot',
  actionVersion: 1,
  deprovisionReason: null,
  changes: null,
  fieldChanges: 0,
  selected: 1,
  eligible: 1,
  unchanged: 0,
  excluded: 0,
  conflicts: 0,
  oldestObservedAt: null,
  stale: false,
  refreshJobId: null,
  preparedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  manifestDigest: digest,
  ...extra,
});

let previewRoot;
let previewFiles;
let previews;
/** The audit rows of the real coverage check in the current test. */
let auditRows;
/** Direct grants of the signed-in person; the coverage check ignores them. */
let directGrants;
/** Write one summary file for a read or confirm test. */
async function seedPreview(extra = {}) {
  await rm(join(previewRoot, 'previews', previewId), {
    recursive: true,
    force: true,
  });
  return previews.write(previewId, [], previewSummary(extra));
}

let app;
let origin;
/** The person checks that the route ran, in order. */
let checks;
/** The actions that the signed-in person holds in the current test. */
let allowed;
/** The database answers of the current test. */
let respond;
/** The connection that the sync double answers. Null means no connection. */
let syncAnswer;
/** The number of database calls, so a refused read shows that it called no service method. */
let serviceCalls;
/** The confirmations that reached the write confirmer, in call order. */
let confirmRequests;
/** The answer of the next confirmation. */
let confirmAnswer;
/** A refusal that the next confirmation raises. */
let confirmFailure;

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    devicesModule,
    actionsModule,
    serviceModule,
    authModule,
    authzModule,
  ] = await Promise.all([
    import('./device-actions.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./devices.service.ts'),
    import('./device-actions.ts'),
    import('./device-actions.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
  ]);
  const { DeviceCommandsController, DeviceStatusChangesController } =
    controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { DevicesService } = devicesModule;
  const { DeviceActions } = actionsModule;
  const { DeviceActionsService } = serviceModule;
  const { AuthService } = authModule;
  const { authorizeCoverage } = authzModule;
  const [{ DevicePreviewFiles }, { UserPreviewFiles }] = await Promise.all([
    import('./device-preview-files.ts'),
    import('../users/user-preview-files.ts'),
  ]);
  previewRoot = await mkdtemp(join(tmpdir(), 'cc-actions-route-'));
  previewFiles = new UserPreviewFiles(previewRoot);
  previews = new DevicePreviewFiles(previewFiles);

  checks = [];
  allowed = new Set();
  auditRows = [];
  directGrants = [];
  syncAnswer = connected;
  serviceCalls = 0;
  confirmRequests = [];
  confirmFailure = null;
  confirmAnswer = {
    receipt: {
      jobId: '44444444-4444-4444-8444-444444444444',
      displayId: 'CMB-001',
      status: 'accepted',
      deviceCount: 1,
      updateCount: 1,
    },
    existing: false,
  };
  respond = async () => ({ rows: [] });
  const database = {
    connection: {
      query: (text, values) =>
        text.includes('cc.entity_read_scope')
          ? Promise.resolve({ rows: [gateRow] })
          : respond(text, values),
    },
    transaction: async (run) => run({ query: async () => ({ rows: [] }) }),
  };
  const actions = new DeviceActions(
    database,
    {
      get: async () =>
        JSON.stringify({
          terms: [],
          groups: [],
          additions: ['d1'],
          exceptions: [],
          changedAt: new Date().toISOString(),
        }),
      addMembers: async () => [],
      removeMembers: async () => undefined,
    },
    {
      confirm: async (request) => {
        confirmRequests.push(request);
        if (confirmFailure) throw confirmFailure;
        return confirmAnswer;
      },
    },
    {
      previews,
      jobStart: {
        start: async () => {
          throw new Error('No job start runs in this route test.');
        },
      },
    },
  );
  const auth = {
    authorize: async (_session, action) => {
      checks.push(action);
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    },
    authorizeCoverage: async (seen, action, correlationId) => {
      checks.push(action);
      return authorizeCoverage(
        {
          phase: 3,
          audit: async (event, correlation, actorId, detail) => {
            auditRows.push({ event, correlation, actorId, detail });
          },
        },
        seen,
        action,
        correlationId,
      );
    },
  };

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  for (const controller of [
    DeviceCommandsController,
    DeviceStatusChangesController,
  ])
    Reflect.defineMetadata(
      'design:paramtypes',
      [DevicesService, DeviceActionsService, AuthService],
      controller,
    );

  class ActionRoutesModule {}
  Module({
    controllers: [DeviceCommandsController, DeviceStatusChangesController],
    providers: [
      { provide: DevicesService, useValue: { sync: async () => syncAnswer } },
      { provide: DeviceActionsService, useValue: actions },
      { provide: AuthService, useValue: auth },
    ],
  })(ActionRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ActionRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          ...session,
          identity: {
            ...session.identity,
            grants: directGrants,
            assetCoverage: [...allowed].map((action) => ({
              action,
              coverage: 'all',
            })),
          },
        };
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
  if (previewRoot) await rm(previewRoot, { recursive: true, force: true });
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

test('a person without grants receives 403 from each preview route and writes no file', async () => {
  checks = [];
  allowed = new Set();
  syncAnswer = connected;
  respond = async (text) => {
    if (text.includes('FROM cc.device_sync_state'))
      return {
        rows: [
          {
            device_id: 'd1',
            serial_number: 'SN-d1',
            org_unit_path: '/School A',
            status: 'ACTIVE',
            status_observed_at: new Date(),
            removed_at: null,
          },
        ],
      };
    if (text.includes('cc.open_device_preview'))
      return {
        rows: [
          {
            result: {
              outcome: 'opened',
              displayId: 'PV-001',
              preparedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            },
          },
        ],
      };
    return { rows: [] };
  };
  const folders = async () =>
    (await readdir(join(previewRoot, 'previews')).catch(() => [])).sort();
  const before = await folders();

  const command = await post('/api/devices/commands/previews', {
    ...selection,
    commandType: 'REBOOT',
  });
  assert.equal(command.status, 403, JSON.stringify(command.body));
  assert.deepEqual(checks, ['devices:read']);

  checks = [];
  const status = await post('/api/devices/status-changes/previews', {
    ...selection,
    statusAction: 'disable',
  });
  assert.equal(status.status, 403, JSON.stringify(status.body));
  assert.deepEqual(checks, ['devices:read']);

  assert.deepEqual(
    await folders(),
    before,
    'A refused preview creates no preview folder or file.',
  );
});

test('a forbidden preview open answers 403 from each action preview route and writes no file', async () => {
  const folders = async () =>
    (await readdir(join(previewRoot, 'previews')).catch(() => [])).sort();
  const before = await folders();
  const routes = [
    {
      path: '/api/devices/commands/previews',
      body: { ...selection, commandType: 'REBOOT' },
      permission: 'devices:commands',
    },
    {
      path: '/api/devices/status-changes/previews',
      body: { ...selection, statusAction: 'disable' },
      permission: 'devices:status',
    },
  ];
  try {
    for (const route of routes) {
      checks = [];
      allowed = new Set([
        'devices:read',
        'devices:bulk-actions',
        route.permission,
      ]);
      respond = async (text) => {
        if (text.includes('FROM cc.device_sync_state'))
          return {
            rows: [
              {
                device_id: 'd1',
                serial_number: 'SN-d1',
                org_unit_path: '/School A',
                status: 'ACTIVE',
                status_observed_at: new Date(),
                removed_at: null,
              },
            ],
          };
        if (text.includes('cc.open_device_preview'))
          return { rows: [{ result: { outcome: 'forbidden' } }] };
        return { rows: [] };
      };
      const answer = await post(route.path, route.body);
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.deepEqual(checks, [
        'devices:read',
        'devices:bulk-actions',
        route.permission,
      ]);
    }
    assert.deepEqual(
      await folders(),
      before,
      'A refused preview open creates no preview folder or file.',
    );
  } finally {
    checks = [];
    allowed = new Set();
    respond = async () => ({ rows: [] });
  }
});

test('a person with only devices:commands previews Reboot and receives 403 for Powerwash', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);
  respond = async (text) => {
    if (text.includes('FROM cc.device_sync_state'))
      return {
        rows: [
          {
            device_id: 'd1',
            serial_number: 'SN-d1',
            org_unit_path: '/School A',
            status: 'ACTIVE',
            status_observed_at: new Date(),
            removed_at: null,
          },
        ],
      };
    if (text.includes('cc.open_device_preview'))
      return {
        rows: [
          {
            result: {
              outcome: 'opened',
              displayId: 'PV-001',
              preparedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            },
          },
        ],
      };
    return { rows: [] };
  };
  const reboot = await post('/api/devices/commands/previews', {
    ...selection,
    commandType: 'REBOOT',
  });
  assert.equal(reboot.status, 201, JSON.stringify(reboot.body));
  assert.equal(reboot.body.action, 'reboot');
  assert.equal(reboot.body.commandType, 'REBOOT');
  assert.equal(reboot.body.deprovisionReason, null);
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);

  checks = [];
  const powerwash = await post('/api/devices/commands/previews', {
    ...selection,
    commandType: 'REMOTE_POWERWASH',
  });
  assert.equal(powerwash.status, 403, JSON.stringify(powerwash.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:wipe',
  ]);
});

test('a person with only devices:status receives 403 for a Deprovision preview', async () => {
  checks = [];
  allowed = new Set(['devices:read', 'devices:bulk-actions', 'devices:status']);
  respond = async (text) => {
    if (text.includes('FROM cc.device_sync_state'))
      return {
        rows: [
          {
            device_id: 'd1',
            serial_number: 'SN-d1',
            org_unit_path: '/School A',
            status: 'ACTIVE',
            status_observed_at: new Date(),
            removed_at: null,
          },
        ],
      };
    return { rows: [] };
  };
  const answer = await post('/api/devices/status-changes/previews', {
    ...selection,
    statusAction: 'deprovision',
    deprovisionReason: RETIRING,
  });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:deprovision',
  ]);
});

test('a Deprovision preview without a reason answers 400 before the family guard', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:deprovision',
  ]);
  const answer = await post('/api/devices/status-changes/previews', {
    ...selection,
    statusAction: 'deprovision',
  });
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.equal(answer.body.code, 'invalid-request');
  assert.equal(
    answer.body.message,
    'The request is invalid. Check the values and retry.',
  );
  assert.deepEqual(checks, [], 'A bad body reaches no person check.');
});

test("another person's preview answers 404 before the action check", async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:deprovision',
  ]);
  await seedPreview({
    action: 'deprovision',
    deprovisionReason: RETIRING,
    createdBy: otherActor,
  });
  const answer = await get(`/api/devices/status-changes/previews/${previewId}`);
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'preview-not-found' });
  assert.deepEqual(
    checks,
    ['devices:read', 'devices:bulk-actions'],
    'The refused lookup checks no action.',
  );
});

test('a status preview read through the command route answers 404', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
    'devices:status',
  ]);
  await seedPreview({ action: 'disable' });
  const answer = await get(`/api/devices/commands/previews/${previewId}`);
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'preview-not-found' });
  assert.deepEqual(
    checks,
    ['devices:read', 'devices:bulk-actions'],
    'The family guard refuses the foreign preview before its action check.',
  );
});

test('a preview whose action the person lacks answers 403 after the family guard', async () => {
  checks = [];
  allowed = new Set(['devices:read', 'devices:bulk-actions']);
  await seedPreview({
    action: 'deprovision',
    deprovisionReason: RETIRING,
  });
  const answer = await get(`/api/devices/status-changes/previews/${previewId}`);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:deprovision',
  ]);
});

test('WIPE on a Powerwash preview answers the phrase refusal of the confirmer', async () => {
  checks = [];
  allowed = new Set(['devices:read', 'devices:bulk-actions', 'devices:wipe']);
  confirmRequests.length = 0;
  confirmFailure = new UnprocessableEntityException({
    reason: 'phrase-mismatch',
  });
  await seedPreview({ action: 'powerwash' });
  const answer = await post(
    `/api/devices/commands/previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true, typedPhrase: 'WIPE' },
  );
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'phrase-mismatch' });
  assert.deepEqual(
    confirmRequests.map((request) => request.typedPhrase),
    ['WIPE'],
    'The confirmer compares the typed phrase in its begin function.',
  );
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:wipe',
  ]);
  confirmFailure = null;
});

test('a trimmed DEPROVISION phrase reaches the status confirmation', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:deprovision',
  ]);
  confirmRequests.length = 0;
  confirmAnswer = {
    receipt: { ...confirmAnswer.receipt, displayId: 'STS-001' },
    existing: false,
  };
  await seedPreview({ action: 'deprovision', deprovisionReason: RETIRING });
  const answer = await post(
    `/api/devices/status-changes/previews/${previewId}/confirm`,
    {
      manifestDigest: digest,
      acknowledged: true,
      typedPhrase: ' DEPROVISION ',
    },
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.displayId, 'STS-001');
  assert.equal(answer.body.status, 'accepted');
  assert.equal(
    confirmRequests[0].typedPhrase,
    'DEPROVISION',
    'The route trims the phrase.',
  );
  confirmAnswer = {
    receipt: { ...confirmAnswer.receipt, displayId: 'CMB-001' },
    existing: false,
  };
});

test('a Reboot confirm forwards its typed phrase and answers the refusal', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);
  confirmRequests.length = 0;
  confirmFailure = new UnprocessableEntityException({
    reason: 'phrase-mismatch',
  });
  await seedPreview();
  const answer = await post(
    `/api/devices/commands/previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true, typedPhrase: 'REBOOT' },
  );
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'phrase-mismatch' });
  assert.equal(
    confirmRequests[0].typedPhrase,
    'REBOOT',
    'An action without a phrase answers the begin refusal.',
  );
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);
  confirmFailure = null;
});

test('each missing action refuses the route family before any service read with one audit row naming it', async (t) => {
  const cases = [
    {
      name: 'read',
      allowedActions: ['devices:bulk-actions', 'devices:commands'],
      expected: ['devices:read'],
      named: 'devices:read',
    },
    {
      name: 'bulk',
      allowedActions: ['devices:read', 'devices:commands'],
      expected: ['devices:read', 'devices:bulk-actions'],
      named: 'devices:bulk-actions',
    },
    {
      name: 'command action',
      allowedActions: ['devices:read', 'devices:bulk-actions'],
      expected: ['devices:read', 'devices:bulk-actions', 'devices:commands'],
      named: 'devices:commands',
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      checks = [];
      allowed = new Set(entry.allowedActions);
      directGrants = [
        {
          action: 'devices:read',
          scope: { kind: 'district', customerId: connected.customerId },
        },
        {
          action: 'devices:bulk-actions',
          scope: { kind: 'district', customerId: connected.customerId },
        },
        {
          action: 'devices:commands',
          scope: { kind: 'district', customerId: connected.customerId },
        },
      ];
      auditRows = [];
      syncAnswer = connected;
      serviceCalls = 0;
      respond = async () => {
        serviceCalls += 1;
        return { rows: [] };
      };
      const answer = await post('/api/devices/commands/previews', {
        ...selection,
        commandType: 'REBOOT',
      });
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.deepEqual(checks, entry.expected);
      assert.equal(serviceCalls, 0, 'A refused request reads no database.');
      assert.equal(auditRows.length, 1, 'One audit row is written.');
      assert.equal(auditRows[0].event, 'access-denied');
      assert.equal(auditRows[0].actorId, session.identity.id);
      assert.equal(auditRows[0].detail, entry.named);
    });
  }
  allowed = new Set();
  directGrants = [];
  auditRows = [];
});

test('a scoped person without grants opens the command preview with read, bulk, and command coverage', async () => {
  checks = [];
  allowed = new Set([
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);
  directGrants = [];
  auditRows = [];
  syncAnswer = connected;
  respond = async (text) => {
    if (text.includes('FROM cc.device_sync_state'))
      return {
        rows: [
          {
            device_id: 'd1',
            serial_number: 'SN-d1',
            org_unit_path: '/School A',
            status: 'ACTIVE',
            status_observed_at: new Date(),
            removed_at: null,
          },
        ],
      };
    if (text.includes('cc.open_device_preview'))
      return {
        rows: [
          {
            result: {
              outcome: 'opened',
              displayId: 'PV-001',
              preparedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            },
          },
        ],
      };
    return { rows: [] };
  };
  const answer = await post('/api/devices/commands/previews', {
    ...selection,
    commandType: 'REBOOT',
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
  ]);
  assert.deepEqual(auditRows, []);
  allowed = new Set();
});

/**
 * The four preview reads of the two families refuse a request without a connection. The database
 * double counts every call, so the test shows that a refused read calls no service method.
 */
test('each preview read refuses a request without a connection', async (t) => {
  const reads = [
    ['command preview', `/api/devices/commands/previews/${previewId}`],
    ['command targets', `/api/devices/commands/previews/${previewId}/targets`],
    ['status preview', `/api/devices/status-changes/previews/${previewId}`],
    [
      'status targets',
      `/api/devices/status-changes/previews/${previewId}/targets`,
    ],
  ];
  for (const [name, path] of reads) {
    await t.test(name, async () => {
      checks = [];
      allowed = new Set([
        'devices:read',
        'devices:bulk-actions',
        'devices:commands',
        'devices:status',
      ]);
      syncAnswer = null;
      serviceCalls = 0;
      respond = async () => {
        serviceCalls += 1;
        return { rows: [] };
      };
      const answer = await get(path);
      assert.deepEqual(answer, {
        status: 409,
        body: { reason: 'connection-required' },
      });
      assert.equal(serviceCalls, 0, 'A refused read calls no service method.');
      assert.deepEqual(checks, [], 'A refused read runs no person check.');
    });
  }
  syncAnswer = connected;
});
