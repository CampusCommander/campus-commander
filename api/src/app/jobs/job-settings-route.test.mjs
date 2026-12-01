import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `jobs-cancel-route.test.mjs` does, so the real Job
 * settings controller, the real service, the real authorization, and the real exception filter
 * answer these requests.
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

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const SAVED_AT = '2026-11-30T15:42:15.123456+00:00';
/** The installer value of this test (addendum section 12.1). */
const INSTALLER = 10;

const settings = {
  batchConcurrency: 8,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
};
const state = {
  customerId: CUSTOMER,
  revision: 3,
  lastRequestId: REQUEST_ID,
  settings,
  effective: settings,
  installerBatchConcurrency: INSTALLER,
  lastChange: {
    actorId: ACTOR,
    actorDisplayName: 'Grace Hopper',
    savedAt: SAVED_AT,
  },
};
const receipt = {
  requestId: REQUEST_ID,
  customerId: CUSTOMER,
  revision: 4,
  settings,
  savedAt: SAVED_AT,
};

/**
 * A database whose answers match a needle of the statement text. Every call is recorded.
 * The bind-count check mirrors `jobs.test.mjs`: PostgreSQL refuses a statement whose
 * placeholders and values disagree.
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
          if (text.includes(needle))
            return {
              rows:
                typeof answer === 'function' ? answer(values, text) : answer,
            };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** A PostgreSQL refusal with a SQLSTATE and, for the conflicts, a detail. */
const failure = (code, detail) =>
  Object.assign(new Error('The job settings call failed.'), {
    code,
    ...(detail === undefined ? {} : { detail }),
  });

/** A database for one job settings call. The receipt needle comes first: it shares a prefix. */
function settingsDatabase({ read, save, receipt: stored } = {}) {
  return database([
    ['cc.read_job_settings_receipt(', stored ?? [{ result: receipt }]],
    ['cc.read_job_settings(', read ?? [{ result: state }]],
    ['cc.save_job_settings(', save ?? [{ result: receipt }]],
  ]);
}

const session = (actions) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: actions.map((action) => ({
      action,
      scope: { kind: 'district', customerId: CUSTOMER },
    })),
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-01T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

let app;
let origin;
/** The signed-in caller of the next request. */
let currentSession;
/** The database behind the production JobSettingsService. */
let activeDb;
/** The configuration of the production JobSettingsService. */
let configuration;
/** The audit rows that the production authorization wrote. */
let auditEvents;
/** The dispatcher passes that the next save requested. */
let dispatched;
/** The dispatcher failure of the next save. */
let dispatchFailure;

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    settingsServiceModule,
    jobServiceModule,
    authModule,
    authzModule,
  ] = await Promise.all([
    import('./job-settings.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./job-settings.service.ts'),
    import('./job-service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
  ]);
  const { JobSettingsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobSettingsService } = settingsServiceModule;
  const { JobService } = jobServiceModule;
  const { AuthService } = authModule;
  const { authorizeAction } = authzModule;

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobSettingsService, AuthService, JobService],
    JobSettingsController,
  );

  configuration = { deployment: { phase: 3 }, jobBatchConcurrency: INSTALLER };
  auditEvents = [];
  // The production service decides; each test names the rows that PostgreSQL answers.
  const jobSettings = new JobSettingsService(configuration, {
    connection: {
      query: (text, values) => activeDb.connection.query(text, values),
    },
  });

  class JobSettingsRouteModule {}
  Module({
    controllers: [JobSettingsController],
    providers: [
      { provide: JobSettingsService, useValue: jobSettings },
      {
        // The session and the audit store are test doubles. The permission decision,
        // `authorizeAction`, and the guard are real.
        provide: AuthService,
        useValue: {
          authorize: (value, action, resource, correlationId) =>
            authorizeAction(
              {
                phase: 3,
                audit: async (...entry) => auditEvents.push(entry),
              },
              value,
              action,
              resource,
              correlationId,
            ),
        },
      },
      {
        provide: JobService,
        useValue: {
          dispatchBatches: async (customerId) => {
            dispatched.push(customerId);
            if (dispatchFailure) throw dispatchFailure;
            return 0;
          },
        },
      },
    ],
  })(JobSettingsRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [JobSettingsRouteModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = currentSession;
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

/** One read through the real route. */
async function readSettings() {
  const response = await fetch(`${origin}/api/job-settings`);
  return { status: response.status, body: await response.json() };
}

/** One save through the real route. */
async function saveSettings(body) {
  const response = await fetch(`${origin}/api/job-settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json(),
    correlationId: response.headers.get('x-correlation-id'),
  };
}

/** One receipt through the real route. */
async function readReceipt(requestId) {
  const response = await fetch(
    `${origin}/api/job-settings/receipts/${requestId}`,
  );
  return { status: response.status, body: await response.json() };
}

/** Name one test's caller, rows, and dispatcher. */
function arrange(db, actions = ['job-settings:read', 'job-settings:manage']) {
  activeDb = db;
  currentSession = session(actions);
  configuration.deployment = { phase: 3 };
  configuration.jobBatchConcurrency = INSTALLER;
  auditEvents = [];
  dispatched = [];
  dispatchFailure = undefined;
}

const statements = (db, needle) =>
  db.calls.filter(([text]) => text.includes(needle));

test('the read route answers the state and passes the actor, its version, and the installer value', async () => {
  const db = settingsDatabase();
  arrange(db);

  const answer = await readSettings();

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, state);
  const [call] = statements(db, 'cc.read_job_settings(');
  assert.deepEqual(call[1], [ACTOR, 1, INSTALLER]);
});

test('the read passes the installer value of the configuration and reports it', async () => {
  const db = settingsDatabase({
    read: [{ result: { ...state, installerBatchConcurrency: 12 } }],
  });
  arrange(db);
  configuration.jobBatchConcurrency = 12;

  const answer = await readSettings();

  assert.equal(answer.status, 200);
  assert.equal(answer.body.installerBatchConcurrency, 12);
  assert.deepEqual(statements(db, 'cc.read_job_settings(')[0][1], [
    ACTOR,
    1,
    12,
  ]);
});

test('the read passes null without an installer value, and the state reports the built-in 4', async () => {
  const db = settingsDatabase({
    read: [{ result: { ...state, installerBatchConcurrency: 4 } }],
  });
  arrange(db);
  configuration.jobBatchConcurrency = null;

  const answer = await readSettings();

  assert.equal(answer.status, 200);
  assert.equal(answer.body.installerBatchConcurrency, 4);
  assert.deepEqual(statements(db, 'cc.read_job_settings(')[0][1], [
    ACTOR,
    1,
    null,
  ]);
});

test('a read refusal answers 403 with the reason of the SQL function', async () => {
  const db = settingsDatabase({
    read: () => {
      throw failure('42501');
    },
  });
  arrange(db, ['jobs:read']);

  const answer = await readSettings();

  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, { reason: 'forbidden' });
});

test('an unknown read failure answers 503 with the store reason', async () => {
  const db = settingsDatabase({
    read: () => {
      throw failure('08006');
    },
  });
  arrange(db);

  const answer = await readSettings();

  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { reason: 'job-settings-store-unavailable' });
});

test('the save route answers the receipt, passes the actor and version, and runs one dispatcher pass', async () => {
  const db = settingsDatabase();
  arrange(db);

  const answer = await saveSettings({
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 3,
    settings,
  });

  assert.equal(answer.status, 201);
  assert.deepEqual(answer.body, receipt);
  const [call] = statements(db, 'cc.save_job_settings(');
  assert.deepEqual(call[1], [
    ACTOR,
    1,
    CUSTOMER,
    3,
    REQUEST_ID,
    JSON.stringify(settings),
    answer.correlationId,
  ]);
  // Section 4.1: the settings save runs one dispatcher pass after its commit.
  assert.deepEqual(dispatched, [CUSTOMER]);
  // The controller decision wrote no access-denied row.
  assert.deepEqual(auditEvents, []);
});

test('a job-settings:read holder receives 403 on save, calls no function, and adds no revision', async () => {
  const db = settingsDatabase();
  arrange(db, ['job-settings:read']);

  const answer = await saveSettings({
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 3,
    settings,
  });

  assert.equal(answer.status, 403);
  assert.equal(statements(db, 'cc.read_job_settings(').length, 0);
  assert.equal(statements(db, 'cc.save_job_settings(').length, 0);
  assert.equal(statements(db, 'cc.read_job_settings_receipt(').length, 0);
  assert.deepEqual(dispatched, []);
  // The controller decision wrote the access-denied row, and the SQL function was not reached.
  assert.deepEqual(auditEvents, [
    ['access-denied', answer.correlationId, ACTOR, 'job-settings:manage'],
  ]);
});

test('a grant of another district receives 403 on save and adds no revision', async () => {
  const db = settingsDatabase();
  arrange(db);
  currentSession = {
    ...currentSession,
    identity: {
      ...currentSession.identity,
      grants: [
        {
          action: 'job-settings:manage',
          scope: { kind: 'district', customerId: 'C9999999' },
        },
      ],
    },
  };

  const answer = await saveSettings({
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 3,
    settings,
  });

  assert.equal(answer.status, 403);
  assert.equal(statements(db, 'cc.save_job_settings(').length, 0);
  assert.deepEqual(dispatched, []);
});

test('each save refusal answers its status and reason', async () => {
  const cases = [
    [failure('42501'), 403, { reason: 'forbidden' }],
    [failure('22023'), 400, { reason: 'invalid-settings' }],
    [
      failure('P0001', 'revision-conflict'),
      409,
      { reason: 'revision-conflict' },
    ],
    [failure('P0001', 'request-conflict'), 409, { reason: 'request-conflict' }],
    [failure('08006'), 503, { reason: 'job-settings-store-unavailable' }],
  ];
  for (const [error, status, body] of cases) {
    const db = settingsDatabase({
      save: () => {
        throw error;
      },
    });
    arrange(db);

    const answer = await saveSettings({
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 3,
      settings,
    });

    assert.equal(answer.status, status, error.code);
    assert.deepEqual(answer.body, body, error.code);
    // A failed save requests no dispatcher pass.
    assert.deepEqual(dispatched, [], error.code);
  }
});

test('a repeated request identifier answers the stored receipt', async () => {
  const db = settingsDatabase();
  arrange(db);
  const body = {
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 0,
    settings,
  };

  const first = await saveSettings(body);
  const second = await saveSettings(body);

  assert.equal(first.status, 201);
  assert.deepEqual(second.body, first.body);
  // Both requests reach the SQL function; it decides the replay and adds one revision.
  assert.equal(statements(db, 'cc.save_job_settings(').length, 2);
});

test('a failed dispatcher pass does not fail the save', async () => {
  const db = settingsDatabase();
  arrange(db);
  dispatchFailure = new Error('The dispatcher is unavailable.');

  const answer = await saveSettings({
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 3,
    settings,
  });

  assert.equal(answer.status, 201);
  assert.deepEqual(answer.body, receipt);
  assert.deepEqual(dispatched, [CUSTOMER]);
});

test('the receipt route answers one receipt for a reader', async () => {
  const db = settingsDatabase();
  arrange(db, ['job-settings:read']);

  const answer = await readReceipt(REQUEST_ID);

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, receipt);
  const [call] = statements(db, 'cc.read_job_settings_receipt(');
  assert.deepEqual(call[1], [ACTOR, 1, REQUEST_ID]);
});

test('the receipt route answers 400 for an identifier of another shape', async () => {
  const db = settingsDatabase();
  arrange(db, ['job-settings:read']);

  const answer = await readReceipt('not-a-uuid');

  assert.equal(answer.status, 400);
  assert.equal(statements(db, 'cc.read_job_settings_receipt(').length, 0);
});

test('the receipt route answers 404 for an unknown request identifier', async () => {
  const db = settingsDatabase({ receipt: [{ result: null }] });
  arrange(db, ['job-settings:read']);

  const answer = await readReceipt(REQUEST_ID);

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'receipt-not-found' });
});

test('a receipt refusal answers 403 with the reason of the SQL function', async () => {
  const db = settingsDatabase({
    receipt: () => {
      throw failure('42501');
    },
  });
  arrange(db, ['jobs:read']);

  const answer = await readReceipt(REQUEST_ID);

  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, { reason: 'forbidden' });
});

test('a save body outside the schema answers 400 and calls no function', async () => {
  const cases = [
    { customerId: CUSTOMER, expectedRevision: 3, settings },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 3,
      settings: { ...settings, jobBatchSize: 0 },
    },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 3,
      settings: { ...settings, batchConcurrency: 65 },
    },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 3,
      settings: { ...settings, googleBatchLimit: 1.5 },
    },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 3,
      settings: { ...settings, quotaMaxWaitSeconds: '60' },
    },
  ];
  for (const body of cases) {
    const db = settingsDatabase();
    arrange(db);

    const answer = await saveSettings(body);

    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, 'invalid-request');
    assert.equal(statements(db, 'cc.save_job_settings(').length, 0);
    assert.deepEqual(dispatched, []);
  }
});
