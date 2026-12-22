import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';
import { jobOperationSchema } from '@campus/application-contracts';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `device-updates-route.test.mjs` does, so the real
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

/** One job header, with every column the header query selects. */
const jobRow = (overrides = {}) => ({
  job_id: JOB_ID,
  display_id: 'STS-002',
  customer_id: CUSTOMER,
  kind: 'device-status',
  scope_kind: 'devices',
  entity_type: 'device',
  status: 'running',
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 1,
  target_org_unit_paths: ['/Schools/A'],
  succeeded: 0,
  failed: 0,
  unknown: 1,
  skipped: 0,
  expired: 0,
  failure: null,
  revision: 4,
  changed_at: new Date('2026-10-21T12:05:00.000Z'),
  correlation_id: '33333333-3333-4333-8333-333333333333',
  created_at: new Date('2026-10-21T12:00:00.000Z'),
  admitted_at: null,
  started_at: new Date('2026-10-21T12:00:00.000Z'),
  finished_at: null,
  confirmed_by: null,
  changes: null,
  deprovision_reason: 'retiring',
  confirmed_by_name: null,
  preview_display_id: 'PRV-002',
  ...overrides,
});

/**
 * One operation row of a pipeline job. The pipeline reconcile double answers it, so the route test
 * checks only that the route passes the batch reconcile through.
 */
const pipelineRow = (overrides = {}) => ({
  operation_number: 1,
  device_id: 'device-1',
  serial_number: 'C0A1-0001',
  org_unit_path: '/Schools/A',
  action: 'annotated-location',
  mode: 'replace',
  baseline_value: 'Room 1',
  requested_value: 'Room 12',
  status: 'unknown',
  outcome_reason: null,
  google_status: null,
  google_reason: null,
  observed_value: null,
  verified_by: null,
  command_id: null,
  command_state: null,
  command_expires_at: null,
  command_executed_at: null,
  updated_at: new Date('2026-10-21T12:00:00.000Z'),
  ...overrides,
});

/**
 * A database for one value Reconcile: the connected customer and the two header reads of the
 * route switch and the service. The typed value reconcile reads no operation row (removal C,
 * Ruling 4 and G1).
 */
function valueReconcileDatabase({ job = {} } = {}) {
  return database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [
        jobRow({
          display_id: 'UAT-002',
          kind: 'user-attribute-update',
          entity_type: 'user',
          action: null,
          ...job,
        }),
      ],
    ],
  ]);
}

const headerReadCount = (db) =>
  db.calls.filter(([text]) =>
    text.includes('p.display_name AS requested_by_name'),
  ).length;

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

/** A database for one Reconcile of a job that holds no operation row: the customer and the header. */
function headerDatabase(job = {}) {
  return database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['p.display_name AS requested_by_name', [jobRow(job)]],
  ]);
}

const session = (actions, grants = []) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants,
    assetCoverage: actions.map((action) => ({ action, coverage: 'all' })),
    scopeRevision: 1,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-10-23T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

let app;
let origin;
/** The signed-in caller of the next request. */
let currentSession;
/** The database behind the production JobsService. */
let activeDb;
/** The permission checks that the production authorization ran, and the audit rows it wrote. */
let auditEvents;
/** The execution reconcile calls of the current test, and the grants it passed. */
let executionReconcileCalls;
let executionGrants;
let jobOperation;

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    jobsServiceModule,
    authModule,
    authzModule,
    routeSwitchModule,
    jobsModule,
  ] = await Promise.all([
    import('./jobs.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./jobs.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('./job-route-switch.ts'),
    import('./jobs.ts'),
  ]);
  const { JobsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobsService } = jobsServiceModule;
  const { AuthService } = authModule;
  const { authorizeAction, authorizeCoverage } = authzModule;
  const { JobRouteSwitch } = routeSwitchModule;
  jobOperation = jobsModule.jobOperation;

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobsService, AuthService, JobRouteSwitch],
    JobsController,
  );

  auditEvents = [];
  executionReconcileCalls = [];
  executionGrants = [];
  const jobs = new JobsService({
    // The production service decides; each test names the rows that PostgreSQL answers.
    connection: {
      query: (text, values) => activeDb.connection.query(text, values),
    },
  });
  const routes = new JobRouteSwitch({
    jobs,
    reads: {
      activity: async () => {
        throw new Error('The reconcile route read the activity panel.');
      },
    },
    // The new-model reads of a job with an item map entry (slice 10b). The double runs the real
    // authorizer, so a caller without the action grant answers 403 on this route too.
    executionReads: {
      detail: async () => {
        throw new Error('The reconcile route read a new-model detail.');
      },
      operations: async () => {
        throw new Error('The reconcile route read new-model operations.');
      },
      reconcile: async (...args) => {
        executionReconcileCalls.push(args);
        // The route passes the real authorizer. The double runs it for the two checks of a
        // status operation, as JobExecutionItemReads does.
        await args[5]('read');
        executionGrants.push('read');
        await args[5]('status');
        executionGrants.push('status');
        return jobOperation(pipelineRow(), 'STS-007');
      },
    },
  });

  class ReconcileRouteModule {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: routes },
      {
        // The session and the audit store are test doubles. The permission decision,
        // `authorizeAction`, and the action selection in `requireReconcileActions` are real.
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
          authorizeCoverage: (value, action, correlationId) =>
            authorizeCoverage(
              {
                phase: 3,
                audit: async (...entry) => auditEvents.push(entry),
              },
              value,
              action,
              correlationId,
            ),
        },
      },
    ],
  })(ReconcileRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ReconcileRouteModule],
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

/** One request through the real route. */
async function reconcile(displayId) {
  const response = await fetch(
    `${origin}/api/jobs/${displayId}/operations/1/reconcile`,
    { method: 'POST' },
  );
  return {
    status: response.status,
    body: await response.json(),
    correlationId: response.headers.get('x-correlation-id'),
  };
}

/** Name one test's caller, rows, audit store, and flows. */
function arrange(db, actions, grants = []) {
  activeDb = db;
  currentSession = session(actions, grants);
  auditEvents = [];
  executionReconcileCalls = [];
  executionGrants = [];
}

test('a scoped person without grants reconciles with jobs:manage and status coverage', async () => {
  const db = headerDatabase({
    display_id: 'STS-007',
    type: 'deviceStatus',
    batch_count: null,
    action: 'disable',
  });
  arrange(db, ['jobs:manage', 'devices:status']);

  const answer = await reconcile('STS-007');

  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  assert.deepEqual(executionGrants, ['read', 'status']);
  assert.deepEqual(auditEvents, []);
});

test('a jobs:manage coverage alone passes the reconcile read check', async () => {
  const db = valueReconcileDatabase();
  arrange(db, ['jobs:manage']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 404);
  assert.deepEqual(auditEvents, []);
});

test('the reconcile route answers 404 operation-not-found for a job that is not a value job', async () => {
  for (const kind of [
    'inventory-refresh',
    'device-update',
    'device-status',
    'device-command',
  ]) {
    const db = headerDatabase({ kind, action: 'deprovision' });
    // Every permission a caller could hold. The job kind decides the refusal.
    arrange(db, [
      'jobs:read',
      'devices:write',
      'devices:status',
      'devices:deprovision',
    ]);

    const answer = await reconcile('STS-002');

    assert.equal(answer.status, 404);
    assert.deepEqual(answer.body, { reason: 'operation-not-found' });
    // No operation row is read, no read-back is claimed, and no flow starts.
    assert.equal(
      db.calls.some(([text]) => text.includes('o.operation_number=$5')),
      false,
    );
    assert.equal(
      db.calls.some(([text]) =>
        text.includes('claim_device_update_verification'),
      ),
      false,
    );
  }
});

test('a typeless job with an old batch count answers operation-not-found', async () => {
  const db = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [jobRow({ display_id: 'UPD-007', batch_count: 2 })],
    ],
  ]);
  arrange(db, ['jobs:read', 'devices:write']);

  const answer = await reconcile('UPD-007');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'operation-not-found' });
  assert.equal(
    db.calls.some(([text]) =>
      text.includes('claim_device_update_verification'),
    ),
    false,
    'A typeless job claims on no old row.',
  );
});

test('a new-model job with an item map entry reconciles through the execution read', async () => {
  const db = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [
        jobRow({
          display_id: 'STS-007',
          type: 'deviceStatus',
          batch_count: null,
          action: 'disable',
        }),
      ],
    ],
  ]);
  arrange(db, ['jobs:read', 'devices:status']);

  const answer = await reconcile('STS-007');

  assert.equal(answer.status, 202);
  jobOperationSchema.parse(answer.body);
  assert.equal(executionReconcileCalls.length, 1);
  const [call] = executionReconcileCalls;
  assert.equal(call[2], 'STS-007');
  assert.equal(call[3], 1);
  assert.equal(call[4], answer.correlationId);
  // The real authorizer passed both grants of a status operation.
  assert.deepEqual(executionGrants, ['read', 'status']);
  assert.equal(
    db.calls.some(([text]) =>
      text.includes('claim_device_update_verification'),
    ),
    false,
    'A new-model job claims on no old row.',
  );
});

test('a new-model job reconciles no operation without the action grant', async () => {
  const db = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [
        jobRow({
          display_id: 'STS-007',
          type: 'deviceStatus',
          batch_count: null,
          action: 'disable',
        }),
      ],
    ],
  ]);
  arrange(db, ['jobs:read']);

  const answer = await reconcile('STS-007');

  assert.equal(answer.status, 403);
  assert.equal(executionReconcileCalls.length, 1);
  // The real authorizer refused the status grant, so no flow started.
  assert.deepEqual(executionGrants, ['read']);
});

test('the reconcile route answers 403 without jobs:read before it reads the job', async () => {
  const db = headerDatabase({ action: 'deprovision' });
  arrange(db, ['devices:deprovision']);

  const answer = await reconcile('STS-002');

  assert.equal(answer.status, 403);
  assert.equal(
    db.calls.some(([text]) =>
      text.includes('p.display_name AS requested_by_name'),
    ),
    false,
    'The job read runs after the read check.',
  );
  assert.deepEqual(
    auditEvents.map((entry) => [entry[0], entry[3]]),
    [['access-denied', 'jobs:read']],
  );
});

/**
 * A database for one operations read: the connected customer and the header of a job without a
 * `batch_count`, so the route answers the empty page (card B10a item 4).
 */
function operationsDatabase() {
  return database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [jobRow({ display_id: 'UPD-006', kind: 'device-update' })],
    ],
  ]);
}

test('the operations route answers an empty page for a job without a batch', async () => {
  const db = operationsDatabase();
  arrange(db, ['jobs:read']);
  const url = new URL(`${origin}/api/jobs/UPD-006/operations`);
  for (const number of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    url.searchParams.append('number', String(number));

  const answer = await fetch(url);

  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { operations: [], nextCursor: null });
  // The route reads one header and no operation row (card B10a item 4).
  assert.equal(
    db.calls.length,
    2,
    'The route reads the customer and the header.',
  );

  // An eleventh number answers 400 before the route reads the job.
  url.searchParams.append('number', '11');
  const before = db.calls.length;
  const refused = await fetch(url);
  assert.equal(refused.status, 400);
  assert.equal(db.calls.length, before, 'A refused query reads nothing.');
});

test('the operations route answers 400 for a malformed cursor', async () => {
  const db = operationsDatabase();
  arrange(db, ['jobs:read']);
  const answer = await fetch(
    `${origin}/api/jobs/UPD-006/operations?cursor=not-a-cursor`,
  );
  assert.equal(answer.status, 400);
  assert.equal(db.calls.length, 0, 'The query schema refuses before any read.');
});

test('the reconcile route answers operation-not-found for a typed UAT job until slice 10', async () => {
  const db = valueReconcileDatabase();
  arrange(db, ['jobs:read', 'users:write']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'operation-not-found' });
  assert.equal(
    headerReadCount(db),
    2,
    'The route and the service each read one header.',
  );
  assert.equal(
    db.calls.length,
    3,
    'The reconcile reads the customer and two headers.',
  );
});

test('the reconcile route answers operation-not-found for a settled typed UAT job', async () => {
  const db = valueReconcileDatabase();
  arrange(db, ['jobs:read', 'users:write']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'operation-not-found' });
  assert.equal(
    db.calls.length,
    3,
    'A settled job reads no operation row either.',
  );
});

test('the reconcile route answers 403 without jobs:read and starts no value flow', async () => {
  const db = valueReconcileDatabase();
  arrange(db, ['users:write']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 403);
  assert.equal(headerReadCount(db), 0);
  assert.deepEqual(
    auditEvents.map((entry) => [entry[0], entry[3]]),
    [['access-denied', 'jobs:read']],
  );
  assert.equal(
    db.calls.length,
    1,
    'The permission refusal reads the customer and no job.',
  );
});

test('the reconcile route answers operation-not-found for a typed UAT job with only jobs:read', async () => {
  const db = valueReconcileDatabase();
  arrange(db, ['jobs:read']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'operation-not-found' });
  assert.equal(headerReadCount(db), 2);
  assert.equal(db.calls.length, 3);
});

test('the reconcile route answers 404 for a value operation number the job does not hold', async () => {
  const db = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'p.display_name AS requested_by_name',
      [
        jobRow({
          display_id: 'UAT-002',
          kind: 'user-attribute-update',
          entity_type: 'user',
          action: null,
        }),
      ],
    ],
  ]);
  arrange(db, ['jobs:read', 'users:write']);

  const answer = await reconcile('UAT-002');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'operation-not-found' });
  assert.equal(db.calls.length, 3);
});
