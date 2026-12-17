import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import {
  jobActivitySchema,
  jobDetailSchema,
} from '@campus/application-contracts';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `jobs-cancel-route.test.mjs` does, so the real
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
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const ACTOR = '44444444-4444-4444-8444-444444444444';

/** One job header, with every column the list and the detail select. */
const jobRow = (overrides = {}) => ({
  job_id: '11111111-1111-4111-8111-111111111111',
  display_id: 'REF-001',
  customer_id: CUSTOMER,
  kind: 'inventory-refresh',
  scope_kind: 'devices',
  entity_type: 'device',
  status: 'completed',
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 4,
  target_org_unit_paths: ['/Schools/A'],
  succeeded: 4,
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
  changed_at: new Date('2026-11-18T12:05:00.000Z'),
  correlation_id: '33333333-3333-4333-8333-333333333333',
  created_at: new Date('2026-11-18T12:00:00.000Z'),
  admitted_at: null,
  started_at: new Date('2026-11-18T12:00:00.000Z'),
  finished_at: new Date('2026-11-18T12:02:00.000Z'),
  confirmed_by: null,
  action: null,
  changes: null,
  deprovision_reason: null,
  confirmed_by_name: null,
  preview_display_id: null,
  export_purpose: null,
  import_mode: null,
  plan_state: null,
  plan_expires_at: null,
  proposed: null,
  rejected: null,
  refusal: null,
  ...overrides,
});

/** One new-model job row: the job columns and the latest-execution columns of `x.*`. */
const newModelRow = (overrides = {}) => ({
  ...jobRow({
    display_id: 'UPD-010',
    kind: 'device-update',
    action: 'annotated-location',
    status: 'accepted',
    target_count: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    started_at: null,
    finished_at: null,
  }),
  type: 'deviceUpdate',
  workflow: 'job_execution',
  config_path: '11111111-1111-4111-8111-111111111111/jobConfig.json',
  batch_count: null,
  execution_id: '66666666-6666-4666-8666-666666666666',
  execution_number: 1,
  execution_status: 'running',
  execution_current_step: 'updateApiData',
  execution_success_count: 0,
  execution_failure_count: 1,
  execution_failure: null,
  execution_started_at: new Date('2026-11-18T12:00:02.000Z'),
  execution_finished_at: null,
  execution_cancel_requested_at: null,
  execution_cancel_requested_by: null,
  execution_cancel_requested_by_name: null,
  ...overrides,
});

/**
 * A database whose answers match a needle of the statement text. Every call is recorded. The
 * bind-count check mirrors `jobs.test.mjs`: PostgreSQL refuses a statement whose placeholders and
 * values disagree.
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

/** PostgreSQL raises 42501 from a Jobs gate for a caller without its read action. */
const jobDenied = () => {
  throw Object.assign(new Error('Job read authority is required.'), {
    code: '42501',
  });
};

/**
 * `cc.job_visible` for the arranged caller: true for a job of the caller, and true for every job
 * of a caller that reads jobs or devices (017-jobs.sql:120-133).
 */
const visible = (row) =>
  row['requested_by'] === currentSession.identity.id ||
  currentSession.identity.grants.some((grant) =>
    ['jobs:read', 'jobs:manage'].includes(grant.action),
  );

/**
 * The answer of one read that carries `cc.job_visible`. The double filters only when the
 * statement holds the predicate, as PostgreSQL does.
 */
const visibleRows = (rows) => (values, text) =>
  text.includes('cc.job_visible') ? rows.filter(visible) : rows;

/** A database for one list or one detail read, with the two stored rows of the fixture. */
const readDatabase = (rows, { matching = rows.length, steps = [] } = {}) =>
  database([
    // The Jobs gate admits jobs:read, jobs:manage, or devices:read (039-ou-scoped-access.sql).
    [
      'cc.job_reader',
      () =>
        currentSession.identity.grants.some((grant) =>
          ['jobs:read', 'jobs:manage', 'devices:read'].includes(grant.action),
        )
          ? [{ customer_id: CUSTOMER }]
          : jobDenied(),
    ],
    // The Users gate names the customer of a caller that reads users alone.
    [
      'cc.entity_job_reader',
      () =>
        currentSession.identity.grants.some(
          (grant) => grant.action === 'users:read',
        )
          ? [{ customer_id: CUSTOMER }]
          : jobDenied(),
    ],
    [
      'AS matching',
      [{ matching, observed_at: new Date('2026-11-18T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', visibleRows(rows)],
    ['LEFT JOIN cc.device_update_jobs u', visibleRows(rows)],
    // The step states of the latest executions of the page (slice 10a).
    ['FROM cc.job_execution_steps s', steps],
  ]);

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
  expiresAt: '2026-11-19T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

let app;
let origin;
/** The signed-in caller of the next request. */
let currentSession;
/** The database behind the production JobsService. */
let activeDb;
/** The pipeline detail answer, the pipeline activity answer, and their calls. */
let pipelineDetail;
let pipelineActivity;
let pipelineReadCalls;

before(async () => {
  const [
    controllerModule,
    securityModule,
    guardModule,
    jobsServiceModule,
    authModule,
    orchestrationModule,
    routeSwitchModule,
    jobsModule,
  ] = await Promise.all([
    import('./jobs.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./jobs.service.ts'),
    import('../auth/auth.service.ts'),
    import('../orchestration/orchestration.service.ts'),
    import('./job-route-switch.ts'),
    import('./jobs.ts'),
  ]);
  const { JobsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobsService } = jobsServiceModule;
  const { AuthService } = authModule;
  const { OrchestrationService } = orchestrationModule;
  const { JobRouteSwitch } = routeSwitchModule;
  const { jobSummary } = jobsModule;

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobsService, AuthService, OrchestrationService, JobRouteSwitch],
    JobsController,
  );

  const jobs = new JobsService({
    // The production service decides; each test names the rows that PostgreSQL answers.
    connection: {
      query: (text, values) => activeDb.connection.query(text, values),
    },
  });
  // The pipeline services are doubles. A job without a batch_count must never reach them.
  const routes = new JobRouteSwitch({
    jobs,
    reads: {
      detail: async (...args) => {
        pipelineReadCalls.push(['detail', ...args]);
        return pipelineDetail;
      },
      operations: async () => {
        throw new Error('The list route read pipeline operations.');
      },
      activity: async (...args) => {
        pipelineReadCalls.push(['activity', ...args]);
        return pipelineActivity;
      },
      importCounts: async () => null,
    },
    batchCancel: {
      cancel: async () => {
        throw new Error('The list route ran a pipeline cancel.');
      },
    },
    batchReconcile: {
      reconcile: async () => {
        throw new Error('The list route ran a pipeline reconcile.');
      },
    },
  });

  class ListRouteModule {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: routes },
      // The list and the detail read no permission decision: `cc.job_reader` decides.
      { provide: AuthService, useValue: {} },
      { provide: OrchestrationService, useValue: {} },
    ],
  })(ListRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ListRouteModule],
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

const get = async (path) => {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
};

/** Name one test's caller and rows. */
function arrange(rows, options) {
  activeDb = readDatabase(rows, options);
  currentSession = session(['jobs:read']);
  pipelineReadCalls = [];
  pipelineDetail = pipelineDetailOf();
  pipelineActivity = {
    running: { count: 0, jobs: [] },
    waiting: { count: 0, jobs: [] },
    recent: { count: 0, jobs: [], nextExpiryAt: null },
    attention: false,
    seenAt: null,
    observedAt: '2026-11-18T12:10:00.000Z',
  };
  return activeDb;
}

/** One valid pipeline detail, with the part that only the detail table answers. */
function pipelineDetailOf() {
  return jobDetailSchema.parse({
    jobId: '11111111-1111-4111-8111-111111111111',
    displayId: 'UPD-007',
    revision: 2,
    action: 'update-device-annotations',
    status: 'running',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 2 },
    requestedBy: { id: REQUESTER, displayName: 'Ada Lovelace' },
    createdAt: '2026-11-18T12:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    progress: {
      total: 2,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 2,
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    failure: null,
    cancelRequest: null,
    confirmedBy: null,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: null,
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
    correlationId: '33333333-3333-4333-8333-333333333333',
    latestActivity: {
      at: '2026-11-18T12:05:00.000Z',
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
  });
}

const statements = (db, needle) =>
  db.calls.filter(([text]) => text.includes(needle));

test('the list names the entity type of each job and filters on no type', async () => {
  const db = arrange([
    jobRow({ display_id: 'REF-004', entity_type: 'user', target_count: 4 }),
    jobRow({ display_id: 'REF-001', entity_type: 'device' }),
  ]);

  const answer = await get('/api/jobs');

  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.jobs.map((job) => job.entityType),
    ['user', 'device'],
  );
  // A full user sync keeps its all-devices scope, and the entity type names the count.
  const [counted] = statements(db, 'AS matching');
  assert.ok(!counted[0].includes('entity_type'));
});

test('the list accepts the user entity type and filters on the stored column', async () => {
  const db = arrange([jobRow({ display_id: 'REF-004', entity_type: 'user' })], {
    matching: 1,
  });

  const answer = await get('/api/jobs?entityType=user');

  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.jobs.map((job) => job.entityType),
    ['user'],
  );
  const [counted, countedValues] = statements(db, 'AS matching')[0];
  assert.ok(counted.includes('j.entity_type=ANY($4::text[])'));
  assert.deepEqual(countedValues[3], ['user']);
  const [paged, pagedValues] = statements(db, 'ORDER BY j.created_at DESC')[0];
  assert.ok(paged.includes('j.entity_type=ANY($4::text[])'));
  assert.deepEqual(pagedValues[3], ['user']);
});

test('the list accepts both entity types in one filter', async () => {
  const db = arrange([
    jobRow({ display_id: 'REF-004', entity_type: 'user' }),
    jobRow({ display_id: 'REF-001', entity_type: 'device' }),
  ]);

  // A repeated key and a comma-separated value both name a list of entity types.
  for (const query of [
    'entityType=user&entityType=device',
    'entityType=user,device',
  ]) {
    const answer = await get(`/api/jobs?${query}`);
    assert.equal(answer.status, 200, query);
    assert.deepEqual(
      answer.body.jobs.map((job) => job.entityType),
      ['user', 'device'],
      query,
    );
    const [counted, countedValues] = statements(db, 'AS matching').at(-1);
    assert.ok(counted.includes('j.entity_type=ANY($4::text[])'), query);
    assert.deepEqual(countedValues[3], ['user', 'device'], query);
  }
});

test('the list refuses an entity type outside the contract', async () => {
  for (const query of ['entityType=group', 'entityType=device,group']) {
    const db = arrange([jobRow()]);

    const answer = await get(`/api/jobs?${query}`);

    assert.equal(answer.status, 400, query);
    assert.equal(answer.body.code, 'invalid-request', query);
    assert.deepEqual(db.calls, [], query);
  }
});

test('the detail of a pipeline job answers from the detail read and never reads the old samples', async () => {
  const db = arrange([
    jobRow({ display_id: 'UPD-007', status: 'running', batch_count: 2 }),
  ]);

  const answer = await get('/api/jobs/UPD-007');

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, pipelineDetail);
  jobDetailSchema.parse(answer.body);
  assert.deepEqual(
    pipelineReadCalls.map(([route]) => route),
    ['detail'],
  );
});

test('the activity route answers the one activity read for old and pipeline jobs', async () => {
  const db = arrange([]);

  const answer = await get('/api/jobs/activity');

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, pipelineActivity);
  jobActivitySchema.parse(answer.body);
  assert.deepEqual(
    pipelineReadCalls.map(([route]) => route),
    ['activity'],
  );
  assert.equal(
    statements(db, 'FROM cc.jobs j').length,
    0,
    'The activity route reads the shared service, not the old statements.',
  );
});

test('the detail names the entity type of a user refresh', async () => {
  const db = arrange([
    jobRow({ display_id: 'REF-004', entity_type: 'user', target_count: 4 }),
  ]);

  const answer = await get('/api/jobs/REF-004');

  assert.equal(answer.status, 200);
  assert.equal(answer.body.entityType, 'user');
  assert.equal(answer.body.scope.deviceCount, 4);
  const [header] = statements(db, 'LEFT JOIN cc.device_update_jobs u')[0];
  assert.ok(header.includes('j.*'));
});

test('the list route serves a new-model row from its latest execution', async () => {
  const db = arrange(
    [
      newModelRow({ display_id: 'UPD-010' }),
      newModelRow({
        display_id: 'UPD-011',
        execution_id: '77777777-7777-4777-8777-777777777777',
        execution_status: 'completed',
        execution_finished_at: new Date('2026-11-18T12:02:00.000Z'),
      }),
    ],
    {
      steps: [
        {
          execution_id: '66666666-6666-4666-8666-666666666666',
          step_name: 'updateApiData',
          position: 1,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-11-18T12:00:02.000Z'),
          item_total: 3,
          items_finished: 1,
          success_sum: 1,
          failure_sum: 0,
        },
        {
          execution_id: '66666666-6666-4666-8666-666666666666',
          step_name: 'verifyApiData',
          position: 2,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-11-18T12:00:03.000Z'),
          item_total: 2,
          items_finished: 1,
          success_sum: 2,
          failure_sum: 1,
        },
      ],
    },
  );

  const answer = await get('/api/jobs');

  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.jobs.map((job) => job.displayId),
    ['UPD-010', 'UPD-011'],
  );
  const running = answer.body.jobs[0];
  // The status, the start time, and both counts read the latest execution.
  assert.equal(running.status, 'running');
  assert.equal(running.startedAt, '2026-11-18T12:00:02.000Z');
  assert.equal(running.finishedAt, null);
  assert.equal(running.progress.succeeded, 2);
  assert.equal(running.progress.failed, 1);
  // A terminal execution answers its own end time.
  assert.equal(answer.body.jobs[1].status, 'completed');
  assert.equal(answer.body.jobs[1].finishedAt, '2026-11-18T12:02:00.000Z');
  // The page query joins the execution and the step query runs once for both rows.
  const [paged] = statements(db, 'ORDER BY j.created_at DESC')[0];
  assert.ok(paged.includes('e.execution_id AS execution_id'));
  assert.equal(statements(db, 'FROM cc.job_execution_steps s').length, 1);
});

test('the status and finished filters compare the shown value of both models', async () => {
  const db = arrange([newModelRow({ execution_status: 'queued' })], {
    matching: 1,
  });

  const answer = await get(
    '/api/jobs?status=queued&finishedFrom=2026-11-01T00:00:00.000Z&finishedTo=2026-12-01T00:00:00.000Z',
  );

  assert.equal(answer.status, 200);
  const [counted, countedValues] = statements(db, 'AS matching')[0];
  // The count joins the execution, because a shown value decides the answer (ruling 2).
  assert.ok(counted.includes('e.execution_id AS execution_id'));
  assert.ok(
    counted.includes(
      "(CASE WHEN j.type IS NOT NULL THEN COALESCE(x.execution_status,'accepted') WHEN j.status='running' AND j.batch_count IS NOT NULL AND j.started_at IS NULL THEN 'queued' ELSE j.status END)=ANY($4::text[])",
    ),
  );
  assert.deepEqual(countedValues[3], ['queued']);
  assert.ok(
    counted.includes(
      '(CASE WHEN j.type IS NOT NULL THEN x.execution_finished_at ELSE j.finished_at END)>=',
    ),
  );
  const [paged] = statements(db, 'ORDER BY j.created_at DESC')[0];
  assert.ok(
    paged.includes(
      '(CASE WHEN j.type IS NOT NULL THEN x.execution_finished_at ELSE j.finished_at END)<=',
    ),
  );
});

test('the list keeps its keyset, its page size, and its cursor for a page of new-model rows', async () => {
  const db = arrange(
    [
      newModelRow({ display_id: 'UPD-010' }),
      newModelRow({ display_id: 'UPD-011' }),
    ],
    { matching: 2 },
  );

  const answer = await get('/api/jobs?limit=1');

  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.jobs.map((job) => job.displayId),
    ['UPD-010'],
  );
  // One extra row decides that a next page exists, and the cursor keeps the sort key.
  assert.equal(typeof answer.body.nextCursor, 'string');
  assert.equal(answer.body.matching, 2);
  const [paged, pagedValues] = statements(db, 'ORDER BY j.created_at DESC')[0];
  assert.ok(
    paged.includes('ORDER BY j.created_at DESC, j.display_id DESC'),
    'The page keeps the keyset order of both models.',
  );
  assert.equal(
    pagedValues.at(-1),
    2,
    'The page reads one row beyond its limit.',
  );
  assert.deepEqual(
    JSON.parse(
      Buffer.from(answer.body.nextCursor, 'base64url').toString('utf8'),
    ),
    ['2026-11-18T12:00:00.000Z', 'UPD-010'],
  );
});

test('a users:read-only caller lists its own job alone', async () => {
  // The Jobs gate refuses the caller, and the Users gate names the customer. `cc.job_visible`
  // keeps the job of another requester out of the page (owner ruling 2026-12-13).
  const db = arrange(
    [
      jobRow({ display_id: 'REF-001', requested_by: ACTOR }),
      jobRow({ display_id: 'REF-002', requested_by: REQUESTER }),
    ],
    { matching: 1 },
  );
  currentSession = session(['users:read']);

  const answer = await get('/api/jobs');

  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.jobs.map((job) => job.displayId),
    ['REF-001'],
    'The page holds the job of the caller alone.',
  );
  assert.equal(
    statements(db, 'cc.job_reader').length,
    1,
    'The Jobs gate reads first.',
  );
  assert.equal(
    statements(db, 'cc.entity_job_reader').length,
    1,
    'The Users gate names the customer.',
  );
});

test('a users:read-only caller opens the page of its own job', async () => {
  arrange([
    jobRow({
      display_id: 'UPD-007',
      status: 'running',
      batch_count: 2,
      requested_by: ACTOR,
    }),
  ]);
  currentSession = session(['users:read']);

  const answer = await get('/api/jobs/UPD-007');

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, pipelineDetail);
  jobDetailSchema.parse(answer.body);
});

test('a users:read-only caller receives job-not-found for the job of another requester', async () => {
  arrange([
    jobRow({
      display_id: 'UPD-007',
      status: 'running',
      batch_count: 2,
      requested_by: REQUESTER,
    }),
  ]);
  currentSession = session(['users:read']);

  const answer = await get('/api/jobs/UPD-007');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
  assert.deepEqual(
    pipelineReadCalls,
    [],
    'The pipeline read never runs for an invisible job.',
  );
});

test('the list route carries schedule.displayId and applies the no-execution rule in both queries (G9)', async () => {
  const db = arrange([
    newModelRow({ display_id: 'UPD-010', schedule_display_id: 'SCH-009' }),
    jobRow({ display_id: 'REF-004' }),
  ]);
  const answer = await get('/api/jobs');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.jobs[0].schedule, { displayId: 'SCH-009' });
  assert.equal('schedule' in answer.body.jobs[1], false);
  const [count] = statements(db, 'AS matching')[0];
  assert.ok(
    count.includes(
      'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
    ),
  );
  const [paged] = statements(db, 'ORDER BY j.created_at DESC')[0];
  assert.ok(
    paged.includes('LEFT JOIN cc.job_schedules sch ON sch.job_id=j.job_id'),
  );
  assert.ok(paged.includes('AS schedule_display_id'));
  assert.ok(
    paged.includes(
      'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
    ),
  );
});

test('the executions route serves one page and refuses a malformed cursor (G10)', async () => {
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    [
      'AS observed_at',
      [
        {
          job_id: '11111111-1111-4111-8111-111111111111',
          type: 'deviceUpdate',
          observed_at: '2026-11-18T12:10:00.000Z',
        },
      ],
    ],
    ['AS matching', [{ matching: 1 }]],
    [
      'ORDER BY e.number DESC',
      [
        {
          execution_id: '66666666-6666-4666-8666-666666666666',
          number: 2,
          trigger: 'start',
          status: 'completed',
          failure: null,
          success_count: 3,
          failure_count: 0,
          current_step: null,
          created_at: '2026-11-18T12:00:00.000Z',
          started_at: '2026-11-18T12:00:01.000Z',
          finished_at: '2026-11-18T12:01:00.000Z',
          type: 'deviceUpdate',
          kind: 'device-update',
          target_count: 3,
        },
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  currentSession = session(['jobs:read']);
  const answer = await get('/api/jobs/UPD-010/executions');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.executions[0].number, 2);
  assert.equal(answer.body.executions[0].trigger, 'start');
  assert.equal(answer.body.matching, 1);
  const bad = await get('/api/jobs/UPD-010/executions?cursor=abc');
  assert.equal(bad.status, 400);
});

test('an invisible job answers 404 job-not-found on the executions route (G10)', async () => {
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['AS observed_at', []],
  ]);
  currentSession = session(['jobs:read']);
  const answer = await get('/api/jobs/UPD-010/executions');
  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
});
