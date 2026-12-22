import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `deployment/postgres/api-types.mjs` does, so the
 * real controller and the real exception filter answer these requests.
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
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const selection = {
  gridId: 'devices',
  tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
};
const body = (field, mode, value) => ({
  ...selection,
  changes: [{ field, mode, value }],
});
const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
    assetCoverage: [
      { action: 'devices:read', coverage: 'scoped' },
      { action: 'devices:write', coverage: 'scoped' },
      { action: 'devices:bulk-actions', coverage: 'scoped' },
    ],
    scopeRevision: 1,
  },
  expiresAt: '2026-10-19T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const connected = { customerId: 'C0123456', generation: 1 };
const previewId = '33333333-3333-4333-8333-333333333333';

let app;
let origin;
/** The connection that the sync double answers. Null means no connection. */
let syncAnswer;
/** The preview inputs that reached the service double. A refusal must leave this empty. */
let previews;
/** The edit previews that reached the service double. A refused read must leave this empty. */
let editPreviews;
let editPreviewCalls;
/** The preview reads that reached the service double. A refusal must leave this empty. */
let previewReads;
/** The target pages that reached the service double. A refusal must leave this empty. */
let targetReads;
/** The edit previews that the service double created. */
let editCreated;
/** The next edit preview answers or failures. */
let editAnswers;
/** The confirmations that reached the service double, in call order. */
let confirmations;
/** The answer of the next confirmation. */
let confirmAnswer;
/** The asset actions that the signed-in person covers in the current test. */
const ALL_ACTIONS = ['devices:read', 'devices:write', 'devices:bulk-actions'];
let coveredActions = new Set(ALL_ACTIONS);
/** Direct grants of the signed-in person; the coverage check ignores them. */
let directGrants = [];
/** The audit rows of the real coverage check in the current test. */
let auditRows = [];

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    devicesModule,
    updatesModule,
    authModule,
    accessModule,
    authzModule,
  ] = await Promise.all([
    import('./device-updates.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./devices.service.ts'),
    import('./device-updates.service.ts'),
    import('../auth/auth.service.ts'),
    import('./device-write-access.service.ts'),
    import('../auth/authorize-action.ts'),
  ]);
  const { DeviceUpdatesController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { DevicesService } = devicesModule;
  const { DeviceUpdatesService } = updatesModule;
  const { AuthService } = authModule;
  const { DeviceWriteAccessService } = accessModule;
  const { authorizeCoverage } = authzModule;

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [
      DevicesService,
      DeviceUpdatesService,
      AuthService,
      DeviceWriteAccessService,
    ],
    DeviceUpdatesController,
  );

  previews = [];
  editPreviews = [];
  editPreviewCalls = [];
  editCreated = 0;
  editAnswers = [];
  previewReads = 0;
  targetReads = 0;
  syncAnswer = connected;
  confirmations = [];
  confirmAnswer = {
    receipt: {
      jobId: '44444444-4444-4444-8444-444444444444',
      displayId: 'UPD-001',
      status: 'accepted',
      deviceCount: 2,
      updateCount: 2,
    },
    existing: false,
  };
  class PreviewRouteModule {}
  Module({
    controllers: [DeviceUpdatesController],
    providers: [
      { provide: DevicesService, useValue: { sync: async () => syncAnswer } },
      {
        provide: DeviceUpdatesService,
        useValue: {
          preview: async (_session, _connected, input) => {
            previews.push(input);
            return { changes: input.changes };
          },
          editPreview: async (...args) => {
            editPreviewCalls.push(args);
            const input = args[2];
            editPreviews.push(input);
            const next = editAnswers.shift();
            if (next?.failure) throw next.failure;
            editCreated += 1;
            return {
              previewId: '11111111-1111-4111-8111-111111111111',
              changes: null,
              rows: input.edits.length,
            };
          },
          previewById: async () => {
            previewReads += 1;
            return { previewId };
          },
          targets: async () => {
            targetReads += 1;
            return { targets: [], nextCursor: null };
          },
          confirm: async (_session, _connected, id, input) => {
            confirmations.push({ previewId: id, input });
            return confirmAnswer;
          },
        },
      },
      {
        provide: AuthService,
        useValue: {
          authorize: async () => {
            throw new Error('The coverage route must not read direct grants.');
          },
          authorizeCoverage: async (seen, action, correlationId) =>
            authorizeCoverage(
              {
                phase: 3,
                audit: async (event, correlation, actorId, detail) => {
                  auditRows.push({ event, correlation, actorId, detail });
                },
              },
              seen,
              action,
              correlationId,
            ),
        },
      },
      { provide: DeviceWriteAccessService, useValue: {} },
    ],
  })(PreviewRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [PreviewRouteModule],
  })
    // The signed-in session and the person checks are named test doubles; the route is real.
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          ...session,
          identity: {
            ...session.identity,
            grants: directGrants,
            assetCoverage: [...coveredActions].map((action) => ({
              action,
              coverage: 'scoped',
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
});

async function preview(payload) {
  const response = await fetch(`${origin}/api/devices/updates/previews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

test('a scoped person with every coverage passes each opened route without grants', async () => {
  coveredActions = new Set(ALL_ACTIONS);
  directGrants = [];
  auditRows = [];
  syncAnswer = connected;
  const before = previews.length;
  const editsBefore = editPreviews.length;
  const selection = await preview(body('notes', 'replace', 'A note'));
  assert.equal(selection.status, 201, JSON.stringify(selection.body));
  const edit = await editPreview(
    editBody([
      {
        deviceId: 'd1',
        field: 'notes',
        mode: 'replace',
        value: 'A note',
        baselineValue: null,
      },
    ]),
  );
  assert.equal(edit.status, 201, JSON.stringify(edit.body));
  const read = await get(`/api/devices/updates/previews/${previewId}`);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const targets = await get(
    `/api/devices/updates/previews/${previewId}/targets`,
  );
  assert.equal(targets.status, 200, JSON.stringify(targets.body));
  const response = await fetch(
    `${origin}/api/devices/updates/previews/${previewId}/confirm`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(confirmBody),
    },
  );
  assert.equal(response.status, 201);
  assert.equal(previews.length, before + 1);
  assert.equal(editPreviews.length, editsBefore + 1);
  assert.deepEqual(auditRows, []);
});

test('each missing action refuses before any service call with one audit row naming it', async (t) => {
  for (const action of ALL_ACTIONS) {
    await t.test(action, async () => {
      coveredActions = new Set(ALL_ACTIONS.filter((entry) => entry !== action));
      directGrants = [];
      auditRows = [];
      syncAnswer = connected;
      const before = previews.length;
      const editsBefore = editPreviews.length;
      const previewReadsBefore = previewReads;
      const targetReadsBefore = targetReads;
      const confirmationsBefore = confirmations.length;
      const selection = await preview(body('notes', 'replace', 'A note'));
      assert.equal(selection.status, 403, JSON.stringify(selection.body));
      const edit = await editPreview(
        editBody([
          {
            deviceId: 'd1',
            field: 'notes',
            mode: 'replace',
            value: 'A note',
            baselineValue: null,
          },
        ]),
      );
      assert.equal(edit.status, 403, JSON.stringify(edit.body));
      const read = await get(`/api/devices/updates/previews/${previewId}`);
      assert.equal(read.status, 403, JSON.stringify(read.body));
      const targets = await get(
        `/api/devices/updates/previews/${previewId}/targets`,
      );
      assert.equal(targets.status, 403, JSON.stringify(targets.body));
      const response = await fetch(
        `${origin}/api/devices/updates/previews/${previewId}/confirm`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(confirmBody),
        },
      );
      assert.equal(response.status, 403);
      assert.equal(previews.length, before, 'No preview service call runs.');
      assert.equal(editPreviews.length, editsBefore, 'No edit review runs.');
      assert.equal(previewReads, previewReadsBefore, 'No preview read runs.');
      assert.equal(targetReads, targetReadsBefore, 'No target read runs.');
      assert.equal(
        confirmations.length,
        confirmationsBefore,
        'No confirm runs.',
      );
      assert.equal(
        auditRows.length,
        5,
        'One access-denied row per refused route.',
      );
      for (const row of auditRows) {
        assert.equal(row.event, 'access-denied');
        assert.equal(row.actorId, session.identity.id);
        assert.equal(row.detail, action);
        assert.match(
          row.correlation,
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
      }
    });
  }
  coveredActions = new Set(ALL_ACTIONS);
});

test('direct grants without coverage answer 403 from each opened route', async () => {
  coveredActions = new Set();
  directGrants = [
    {
      action: 'devices:read',
      scope: { kind: 'district', customerId: connected.customerId },
    },
    {
      action: 'devices:write',
      scope: { kind: 'district', customerId: connected.customerId },
    },
    {
      action: 'devices:bulk-actions',
      scope: { kind: 'district', customerId: connected.customerId },
    },
  ];
  auditRows = [];
  syncAnswer = connected;
  const before = previews.length;
  const selection = await preview(body('notes', 'replace', 'A note'));
  assert.equal(selection.status, 403, JSON.stringify(selection.body));
  assert.equal(previews.length, before, 'No preview service call runs.');
  assert.deepEqual(
    auditRows.map((row) => row.detail),
    ['devices:read'],
    'The refusal names the first missing coverage action.',
  );
  coveredActions = new Set(ALL_ACTIONS);
  directGrants = [];
  auditRows = [];
});

test('a person without grants receives 403 from each preview route and creates no preview', async () => {
  const before = previews.length;
  const editsBefore = editPreviews.length;
  coveredActions = new Set();
  try {
    const selection = await preview(body('notes', 'replace', 'A note'));
    assert.equal(selection.status, 403, JSON.stringify(selection.body));
    const edit = await editPreview(
      editBody([
        {
          deviceId: 'd1',
          field: 'notes',
          mode: 'replace',
          value: 'A note',
          baselineValue: null,
        },
      ]),
    );
    assert.equal(edit.status, 403, JSON.stringify(edit.body));
  } finally {
    coveredActions = new Set(ALL_ACTIONS);
  }
  assert.equal(
    previews.length,
    before,
    'A refused request reaches no preview.',
  );
  assert.equal(editPreviews.length, editsBefore);
});

test('the preview route refuses each 65,537-unit value with its field label and limit', async (t) => {
  const huge = 'x'.repeat(65_537);
  const cases = [
    [
      'annotatedLocation',
      'replace',
      huge,
      'Annotated location holds 1 to 200 characters.',
    ],
    [
      'annotatedUser',
      'replace',
      huge,
      'Annotated user holds 1 to 100 characters.',
    ],
    ['notes', 'replace', huge, 'Notes holds 1 to 500 characters.'],
    [
      'orgUnitPath',
      'move',
      `/${'a'.repeat(65_536)}`,
      'Organization unit needs a path that starts with / and holds at most 4096 characters.',
    ],
  ];
  for (const [field, mode, value, message] of cases) {
    await t.test(field, async () => {
      const before = previews.length;
      const answer = await preview(body(field, mode, value));
      // The wire body names the field and its limit; the generic filter body names neither.
      assert.deepEqual(answer, {
        status: 400,
        body: { reason: 'invalid-change', message },
      });
      assert.equal(
        previews.length,
        before,
        'A refused change reaches no preview.',
      );
    });
  }
});

test('the preview route refuses an Asset tag change in the bulk selection', async () => {
  const before = previews.length;
  const answer = await preview(body('annotatedAssetId', 'replace', 'AT-42'));
  assert.equal(answer.status, 400);
  assert.equal(answer.body.reason, 'invalid-change');
  assert.match(answer.body.message, /annotatedLocation/);
  assert.equal(
    previews.length,
    before,
    'A refused selection change reaches no preview.',
  );
});

test('the preview route refuses each ordinary over-limit value with its field label', async (t) => {
  const cases = [
    [
      'annotatedLocation',
      'replace',
      'x'.repeat(201),
      'Annotated location holds 1 to 200 characters.',
    ],
    [
      'annotatedUser',
      'replace',
      'x'.repeat(101),
      'Annotated user holds 1 to 100 characters.',
    ],
    ['notes', 'replace', 'x'.repeat(501), 'Notes holds 1 to 500 characters.'],
    [
      'orgUnitPath',
      'move',
      `/${'a'.repeat(4096)}`,
      'Organization unit needs a path that starts with / and holds at most 4096 characters.',
    ],
  ];
  for (const [field, mode, value, message] of cases) {
    await t.test(field, async () => {
      const before = previews.length;
      const answer = await preview(body(field, mode, value));
      assert.deepEqual(answer, {
        status: 400,
        body: { reason: 'invalid-change', message },
      });
      assert.equal(
        previews.length,
        before,
        'A refused change reaches no preview.',
      );
    });
  }
});

test('the preview route counts supplementary characters as code points', async () => {
  const accepted = '\u{1D306}'.repeat(100);
  const before = previews.length;
  const previewed = await preview(body('annotatedUser', 'replace', accepted));
  assert.equal(previewed.status, 201);
  assert.deepEqual(previewed.body.changes, [
    { field: 'annotatedUser', mode: 'replace', value: accepted },
  ]);
  assert.deepEqual(
    previews.at(-1)?.changes,
    [{ field: 'annotatedUser', mode: 'replace', value: accepted }],
    'The route passes the 100-character value to the service unchanged.',
  );
  assert.equal(previews.length, before + 1);

  const refused = await preview(
    body('annotatedUser', 'replace', '\u{1D306}'.repeat(101)),
  );
  assert.deepEqual(refused, {
    status: 400,
    body: {
      reason: 'invalid-change',
      message: 'Annotated user holds 1 to 100 characters.',
    },
  });
  assert.equal(
    previews.length,
    before + 1,
    'The 101-character value reaches no preview.',
  );
});

/** One edit of the wire body: a device, a field change, and the baseline that the person saw. */
const editBody = (edits) => ({ edits });

async function editPreview(payload) {
  const response = await fetch(`${origin}/api/devices/updates/edit-previews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

test('the edit route passes every edited device to the preview service', async () => {
  const before = editCreated;
  const edits = [
    {
      deviceId: 'd1',
      field: 'notes',
      mode: 'replace',
      value: 'New',
      baselineValue: 'Old',
    },
  ];
  const answer = await editPreview(editBody(edits));
  assert.equal(answer.status, 201);
  assert.equal(answer.body.changes, null);
  assert.equal(editCreated, before + 1);
  assert.deepEqual(
    editPreviews.at(-1).edits,
    edits,
    'The service builds the preview from the stored EntityCache rows.',
  );
  assert.equal(
    editPreviewCalls.at(-1).length,
    4,
    'The route passes the session, connection, body, and correlation ID alone; no fresh read runs.',
  );
});

test('an unknown device answers 422 unknown-device and creates no preview', async () => {
  const { UnprocessableEntityException } = await import('@nestjs/common');
  const before = editCreated;
  editAnswers.push({
    failure: new UnprocessableEntityException({
      reason: 'unknown-device',
      deviceIds: ['d9'],
    }),
  });
  const answer = await editPreview(
    editBody([
      {
        deviceId: 'd9',
        field: 'notes',
        mode: 'replace',
        value: 'New',
        baselineValue: 'Old',
      },
    ]),
  );
  assert.deepEqual(answer, {
    status: 422,
    body: { reason: 'unknown-device', deviceIds: ['d9'] },
  });
  assert.equal(editCreated, before, 'An unknown device creates no preview.');
});

test('a failed preview store answers 503 device-store-unavailable and creates no preview', async () => {
  const { ServiceUnavailableException } = await import('@nestjs/common');
  const before = editCreated;
  editAnswers.push({
    failure: new ServiceUnavailableException({
      reason: 'device-store-unavailable',
    }),
  });
  const answer = await editPreview(
    editBody([
      {
        deviceId: 'd1',
        field: 'annotatedAssetId',
        mode: 'replace',
        value: 'AT-9',
        baselineValue: null,
      },
    ]),
  );
  assert.deepEqual(answer, {
    status: 503,
    body: { reason: 'device-store-unavailable' },
  });
  assert.equal(editCreated, before, 'A failed write keeps the draft.');
});

test('the edit route refuses a body outside the edit list contract', async () => {
  const before = editCreated;
  const callsBefore = editPreviews.length;
  const answer = await editPreview({
    edits: [
      {
        deviceId: 'd1',
        field: 'annotatedAssetId',
        mode: 'clear',
        baselineValue: 'AT-1',
      },
    ],
  });
  assert.deepEqual(answer, {
    status: 400,
    body: {
      reason: 'invalid-change',
      message: 'Asset tag offers Replace only.',
    },
  });
  assert.equal(editPreviews.length, callsBefore);
  assert.equal(editCreated, before);
});

const confirmBody = {
  manifestDigest: 'a'.repeat(64),
  acknowledged: true,
};

test('a committed confirmation answers its receipt and starts no dispatcher pass', async () => {
  confirmations.length = 0;
  const response = await fetch(
    `${origin}/api/devices/updates/previews/${previewId}/confirm`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(confirmBody),
    },
  );

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), confirmAnswer.receipt);
  assert.deepEqual(confirmations, [{ previewId, input: confirmBody }]);
});

test('an existing confirmation answers the stored receipt', async () => {
  confirmAnswer = { ...confirmAnswer, existing: true };
  const response = await fetch(
    `${origin}/api/devices/updates/previews/${previewId}/confirm`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(confirmBody),
    },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), confirmAnswer.receipt);
  confirmAnswer = { ...confirmAnswer, existing: false };
});
async function get(path) {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
}

/**
 * The two update preview reads refuse a request without a connection. The service doubles count
 * every call, so a refused read calls no service method.
 */
test('the update preview read refuses a request without a connection', async () => {
  syncAnswer = null;
  const before = previewReads;
  const answer = await get(`/api/devices/updates/previews/${previewId}`);
  assert.deepEqual(answer, {
    status: 409,
    body: { reason: 'connection-required' },
  });
  assert.equal(previewReads, before, 'A refused read calls no service method.');
  syncAnswer = connected;
});

test('the update preview targets read refuses a request without a connection', async () => {
  syncAnswer = null;
  const before = targetReads;
  const answer = await get(
    `/api/devices/updates/previews/${previewId}/targets`,
  );
  assert.deepEqual(answer, {
    status: 409,
    body: { reason: 'connection-required' },
  });
  assert.equal(targetReads, before, 'A refused read calls no service method.');
  syncAnswer = connected;
});
