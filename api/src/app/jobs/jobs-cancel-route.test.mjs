import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { jobSummarySchema } from '@campus/application-contracts';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `jobs-reconcile-route.test.mjs` does, so the real
 * Jobs controller and the real exception filter answer these requests.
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
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '33333333-3333-4333-8333-333333333333';

/** One job header, with every column the header query selects. */
const jobRow = (overrides = {}) => ({
  job_id: JOB_ID,
  display_id: 'UPD-001',
  customer_id: CUSTOMER,
  kind: 'device-update',
  scope_kind: 'devices',
  entity_type: 'device',
  status: 'running',
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 3,
  target_org_unit_paths: ['/Schools/A'],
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
  revision: 4,
  changed_at: new Date('2026-10-26T12:05:00.000Z'),
  correlation_id: CORRELATION,
  created_at: new Date('2026-10-26T12:00:00.000Z'),
  admitted_at: null,
  started_at: new Date('2026-10-26T12:00:00.000Z'),
  finished_at: null,
  confirmed_by: null,
  action: 'annotated-location',
  changes: null,
  deprovision_reason: null,
  confirmed_by_name: null,
  preview_display_id: null,
  ...overrides,
});

/** The stored request of a job that a person asked to cancel. */
const request = {
  cancel_requested_at: new Date('2026-10-26T12:06:00.000Z'),
  cancel_requested_by: REQUESTER,
  cancel_requested_by_name: 'Ada Lovelace',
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

const EXECUTION_ID = '55555555-5555-4555-8555-555555555555';

/** A refusal of a job cancel SQL function, as PostgreSQL raises it (design section 1). */
const refusal = (reason) =>
  Object.assign(new Error('The cancel was refused.'), {
    code: 'P0001',
    detail: reason,
  });

/** One typed job row of the cancel route, with its execution columns and cancel state. */
const typedCancelRow = (overrides = {}) =>
  jobRow({
    kind: 'device-update',
    entity_type: 'device',
    scope_kind: 'devices',
    action: 'annotated-location',
    type: 'deviceUpdate',
    workflow: 'job_execution',
    config_path: `${JOB_ID}/jobConfig.json`,
    target_count: 3,
    succeeded: 0,
    failed: 0,
    revision: 5,
    execution_id: EXECUTION_ID,
    execution_number: 1,
    execution_status: 'cancelled',
    execution_current_step: null,
    execution_success_count: 0,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: new Date('2026-10-26T12:00:00.000Z'),
    execution_finished_at: new Date('2026-10-26T12:06:01.000Z'),
    execution_cancel_requested_at: request.cancel_requested_at,
    execution_cancel_requested_by: REQUESTER,
    execution_cancel_requested_by_name: 'Ada Lovelace',
    execution_steps: [],
    ...overrides,
  });

/** A database for one typed cancel: the connected customer, the function, and the summary. */
function executionCancelDatabase({
  outcome = 'requested',
  row = {},
  error,
} = {}) {
  return database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'cc.request_job_execution_cancel',
      () => {
        if (error) throw error;
        return [
          {
            result: {
              outcome,
              executionId: EXECUTION_ID,
            },
          },
        ];
      },
    ],
    // The header of a new-model job reads the step states of its latest execution.
    ['FROM cc.job_execution_steps s', []],
    ['p.display_name AS requested_by_name', [typedCancelRow(row)]],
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
      scope: { kind: 'platform' },
    })),
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-10-27T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

let app;
let origin;
/** The signed-in caller of the next request. */
let currentSession;
/** The database behind the production JobsService. */
let activeDb;
/** The audit rows that the production authorization wrote. */
let auditEvents;

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    jobsServiceModule,
    authModule,
    authzModule,
    routeSwitchModule,
    executionCancelModule,
  ] = await Promise.all([
    import('./jobs.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./jobs.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('./job-route-switch.ts'),
    import('./job-execution-cancel.ts'),
  ]);
  const { JobsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobsService } = jobsServiceModule;
  const { AuthService } = authModule;
  const { authorizeAction } = authzModule;
  const { JobRouteSwitch } = routeSwitchModule;
  const { JobExecutionCancel } = executionCancelModule;

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobsService, AuthService, JobRouteSwitch],
    JobsController,
  );

  auditEvents = [];
  const jobs = new JobsService({
    // The production service decides; each test names the rows that PostgreSQL answers.
    connection: {
      query: (text, values) => activeDb.connection.query(text, values),
    },
  });
  // The execution cancel is the production service: the new-model branch runs it end to end.
  const executionCancel = new JobExecutionCancel({
    database: {
      connection: {
        query: (text, values) => activeDb.connection.query(text, values),
      },
    },
    jobs,
  });
  const routes = new JobRouteSwitch({
    jobs,
    reads: {
      activity: async () => {
        throw new Error('The cancel route read the activity panel.');
      },
    },
    executionCancel,
  });

  class CancelRouteModule {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: routes },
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
    ],
  })(CancelRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [CancelRouteModule],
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

/** One cancel request through the real route. */
async function cancel(displayId = 'UPD-001', body) {
  const response = await fetch(`${origin}/api/jobs/${displayId}/cancel`, {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  const text = await response.text();
  const headers = Object.fromEntries(response.headers);
  // These two differ for each request of one person.
  delete headers['x-correlation-id'];
  delete headers['date'];
  return {
    status: response.status,
    text,
    headers,
    body: JSON.parse(text),
    correlationId: response.headers.get('x-correlation-id'),
  };
}

/** Name one test's caller, rows, and audit store. */
function arrange(db, actions) {
  activeDb = db;
  currentSession = session(actions);
  auditEvents = [];
}

const statements = (db, needle) =>
  db.calls.filter(([text]) => text.includes(needle));

test('the cancel route answers 200 with the summary and passes the actor and permission version', async () => {
  const db = executionCancelDatabase({ row: typedCancelRow() });
  arrange(db, ['jobs:read']);

  const answer = await cancel();

  assert.equal(answer.status, 200);
  assert.equal(answer.body.displayId, 'UPD-001');
  assert.equal(answer.body.status, 'cancelled');
  assert.equal(answer.body.revision, 5);
  jobSummarySchema.parse(answer.body);
  assert.equal(answer.body.progress.total, 3);
  assert.equal(answer.body.progress.pending, 3);
  assert.deepEqual(answer.body.cancelRequest, {
    at: '2026-10-26T12:06:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  // The SQL function decides. The route passes the caller, its permission version, the customer,
  // the display ID, and the request's correlation ID (design 6.5).
  const [call] = statements(db, 'cc.request_job_execution_cancel');
  assert.deepEqual(call[1], [
    ACTOR,
    1,
    CUSTOMER,
    'UPD-001',
    answer.correlationId,
  ]);
  // One request runs one cancel function, and the SQL function writes the audit row.
  assert.equal(statements(db, 'cc.request_job_execution_cancel').length, 1);
  assert.deepEqual(auditEvents, []);
});

test('a typeless or missing header answers 404 job-not-found and calls no cancel function', async () => {
  for (const rows of [[jobRow({ batch_count: 2 })], []]) {
    const db = database([
      ['cc.job_reader', [{ customer_id: CUSTOMER }]],
      ['p.display_name AS requested_by_name', rows],
    ]);
    arrange(db, ['jobs:read']);

    const answer = await cancel();

    assert.equal(answer.status, 404);
    assert.deepEqual(answer.body, { reason: 'job-not-found' });
    assert.equal(statements(db, 'cc.request_job_execution_cancel').length, 0);
    assert.equal(
      statements(db, 'p.display_name AS requested_by_name').length,
      1,
    );
  }
});

test('a new-model job cancels through the execution cancel function', async () => {
  const db = executionCancelDatabase({ row: typedCancelRow() });
  arrange(db, ['jobs:read']);

  const answer = await cancel();

  assert.equal(answer.status, 200);
  assert.equal(answer.body.displayId, 'UPD-001');
  assert.equal(answer.body.status, 'cancelled');
  assert.equal(answer.body.revision, 5);
  assert.deepEqual(answer.body.cancelRequest, {
    at: '2026-10-26T12:06:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  // The SQL function decides. The route passes the caller, its permission version, the customer,
  // the display ID, and the request's correlation ID (design 6.5).
  const [call] = statements(db, 'cc.request_job_execution_cancel');
  assert.deepEqual(call[1], [
    ACTOR,
    1,
    CUSTOMER,
    'UPD-001',
    answer.correlationId,
  ]);
  assert.equal(statements(db, 'cc.request_job_execution_cancel').length, 1);
  assert.deepEqual(auditEvents, []);
});

test('a new-model cancel refusal answers its status and reads no summary', async () => {
  for (const [reason, status] of [
    ['job-not-found', 404],
    ['cancel-not-permitted', 403],
    ['job-finished', 409],
    ['nothing-to-stop', 409],
  ]) {
    const db = executionCancelDatabase({
      error: refusal(reason),
      row: { batch_count: null },
    });
    arrange(db, ['jobs:read']);

    const answer = await cancel();

    assert.equal(answer.status, status, reason);
    assert.deepEqual(answer.body, { reason }, reason);
    const texts = db.calls.map(([text]) => text);
    const refusedAt = texts.findIndex((text) =>
      text.includes('cc.request_job_execution_cancel'),
    );
    assert.ok(refusedAt >= 0, reason);
    assert.equal(
      texts
        .slice(refusedAt + 1)
        .filter((text) => text.includes('p.display_name AS requested_by_name'))
        .length,
      0,
      `A ${reason} refusal reads no summary after it.`,
    );
    assert.deepEqual(
      auditEvents,
      [],
      `A ${reason} refusal writes no audit row.`,
    );
  }
});

test('a repeated request answers 200 with the current summary and writes one audit row', async () => {
  const db = executionCancelDatabase({
    outcome: 'repeated',
    row: typedCancelRow(),
  });
  arrange(db, ['jobs:read']);

  const answer = await cancel();

  assert.equal(answer.status, 200);
  assert.equal(answer.body.status, 'cancelled');
  assert.deepEqual(answer.body.cancelRequest, {
    at: '2026-10-26T12:06:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  // The second request is the same statement, so the SQL function keeps the first audit row and
  // answers `repeated`. The API writes none of its own.
  assert.equal(statements(db, 'cc.request_job_execution_cancel').length, 1);
  assert.deepEqual(auditEvents, []);
});

test('a jobs:manage-only principal cancels the job of another person', async () => {
  const db = executionCancelDatabase({
    row: typedCancelRow({
      execution_cancel_requested_by: ACTOR,
      execution_cancel_requested_by_name: 'Grace Hopper',
    }),
  });
  // No jobs:read and no devices action: the manage grant carries the job read (record default 16).
  arrange(db, ['jobs:manage']);

  const answer = await cancel();

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.cancelRequest, {
    at: '2026-10-26T12:06:00.000Z',
    by: { id: ACTOR, displayName: 'Grace Hopper' },
  });
  // The manager cancels another person's job: the job's requester is not the caller.
  assert.equal(answer.body.requestedBy.id, REQUESTER);
  // The route refuses nothing and records no access-denied row. The SQL function decides.
  assert.deepEqual(auditEvents, []);
  assert.deepEqual(
    statements(db, 'cc.request_job_execution_cancel')[0][1].slice(0, 2),
    [ACTOR, 1],
  );
});

test('a cancel request with a body answers 400 and calls no function', async () => {
  const db = database([]);
  arrange(db, ['jobs:read']);

  const answer = await cancel('UPD-001', { revision: 4 });

  assert.equal(answer.status, 400);
  assert.equal(answer.body.code, 'invalid-request');
  assert.deepEqual(db.calls, []);
});

test('the cancel route answers 400 for a display ID of another shape', async () => {
  const db = database([]);
  arrange(db, ['jobs:read']);

  const answer = await cancel('UPD-1');

  assert.equal(answer.status, 400);
  assert.equal(answer.body.code, 'invalid-request');
  assert.deepEqual(db.calls, []);
});

/** The read gates of a job, in their order. Each one names the customer or raises 42501. */
const GATES = ['cc.job_reader', 'cc.entity_job_reader', 'cc.audit_reader'];
/** The predicate of the statement that asks whether the caller requested the job. */
const REQUESTER_TEST = 'j.requested_by=$1';
const OWN = 'UAC-021';
const OWN_REMOVED = 'UAC-022';
const HIDDEN = 'UAC-023';
const REMOVED = 'UAC-024';
const MISSING = 'UAC-025';

/**
 * The database of a person whom the Jobs gate refuses. `gate` names the one read gate that admits
 * the person. The person requested `OWN` and `OWN_REMOVED`. An Audit reader sees each live job.
 */
function gatedDatabase(gate) {
  const jobs = new Map(
    [
      [OWN, { requested_by: ACTOR }],
      [OWN_REMOVED, { requested_by: ACTOR, deleted_at: new Date() }],
      [HIDDEN, { requested_by: REQUESTER }],
      [REMOVED, { requested_by: REQUESTER, deleted_at: new Date() }],
    ].map(([displayId, row]) => [
      displayId,
      typedCancelRow({
        display_id: displayId,
        kind: 'user-account-action',
        type: 'userAccountAction',
        entity_type: 'user',
        action: 'suspend',
        ...row,
      }),
    ]),
  );
  const visible = ([actor, , , displayId]) => {
    const job = jobs.get(displayId);
    return job !== undefined &&
      job.deleted_at === undefined &&
      (gate === 'cc.audit_reader' || job.requested_by === actor)
      ? [job]
      : [];
  };
  return database([
    ...GATES.map((name) => [
      name,
      () => {
        if (name === gate) return [{ customer_id: CUSTOMER }];
        throw Object.assign(new Error('Read authority is required.'), {
          code: '42501',
        });
      },
    ]),
    [
      REQUESTER_TEST,
      (values) =>
        visible(values).filter((job) => job.requested_by === values[0]),
    ],
    [
      'cc.request_job_execution_cancel',
      [{ result: { outcome: 'requested', executionId: EXECUTION_ID } }],
    ],
    ['FROM cc.job_execution_steps s', []],
    ['p.display_name AS requested_by_name', visible],
  ]);
}

test('the requester cancels an own job with each read right that the Jobs gate refuses', async () => {
  for (const gate of GATES.slice(1)) {
    const db = gatedDatabase(gate);
    arrange(db, []);

    const answer = await cancel(OWN);

    assert.equal(answer.status, 200, `${gate} ${answer.text}`);
    assert.equal(jobSummarySchema.parse(answer.body).displayId, OWN, gate);
    assert.deepEqual(
      statements(db, 'cc.request_job_execution_cancel').map(([, v]) => v),
      [[ACTOR, 1, CUSTOMER, OWN, answer.correlationId]],
      gate,
    );
  }
});

test('another person keeps the Jobs refusal, with one answer for each job and for a missing ID', async () => {
  // An Audit reader sees the job of another person. The other two people do not.
  for (const gate of [...GATES.slice(1), null]) {
    const seen = [];
    for (const displayId of [MISSING, HIDDEN, REMOVED, OWN_REMOVED]) {
      const db = gatedDatabase(gate);
      arrange(db, []);
      const { status, text, headers } = await cancel(displayId);
      const texts = db.calls.map(([statement]) => statement);
      assert.deepEqual(
        texts.filter(
          (statement) =>
            statement.includes('cc.request_job_execution_cancel') ||
            statement.includes('p.display_name AS requested_by_name'),
        ),
        [],
        `${gate} ${displayId} reads no job header and calls no cancel function`,
      );
      seen.push([displayId, { status, text, headers, texts, auditEvents }]);
    }

    const [[, missing]] = seen;
    assert.equal(missing.status, 403, gate);
    assert.equal(missing.text, JSON.stringify({ reason: 'forbidden' }), gate);
    for (const [displayId, answer] of seen)
      assert.deepEqual(answer, missing, `${gate} ${displayId}`);
    // A person who reads no job asks about none.
    assert.equal(
      missing.texts.some((statement) => statement.includes(REQUESTER_TEST)),
      gate !== null,
      gate,
    );
  }
});

test('a Jobs gate that fails for another cause answers 503 and tests no requester', async () => {
  const db = database([
    [
      'cc.job_reader',
      () => {
        throw Object.assign(new Error('The connection ended.'), {
          code: '08006',
        });
      },
    ],
  ]);
  arrange(db, []);

  const answer = await cancel(OWN);

  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
  assert.equal(db.calls.length, 1);
});
