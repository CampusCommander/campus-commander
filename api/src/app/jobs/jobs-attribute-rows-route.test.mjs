import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';
import { JOB_ACTION_LABELS } from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';

/**
 * The J4 routes of the category and value jobs: the list, the action filter, the detail rows of CA
 * state 07, and the value result rows of UM state 10. The harness compiles the API TypeScript and
 * serves the real Jobs controller, as `jobs-list-route.test.mjs` does.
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

/** One job header, with every column the list, the detail, and the result rows select. */
const jobRow = (overrides = {}) => ({
  job_id: '11111111-1111-4111-8111-111111111111',
  display_id: 'CAT-001',
  customer_id: CUSTOMER,
  kind: 'user-schema-change',
  scope_kind: 'devices',
  entity_type: 'device',
  status: 'completed',
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 1,
  target_org_unit_paths: null,
  scope_name: null,
  succeeded: 1,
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

const session = () => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-11-19T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

let app;
let origin;
let currentSession;
let activeDb;
let artifactRoot;
let jobStoreCalls = 0;

before(async () => {
  artifactRoot = await mkdtemp(join(tmpdir(), 'jobs-attribute-rows-route-'));
  const [
    controllerModule,
    securityModule,
    guardModule,
    jobsServiceModule,
    authModule,
    routeSwitchModule,
  ] = await Promise.all([
    import('./jobs.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./jobs.service.ts'),
    import('../auth/auth.service.ts'),
    import('./job-route-switch.ts'),
  ]);
  const { JobsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobsService } = jobsServiceModule;
  const { AuthService } = authModule;
  const { JobRouteSwitch } = routeSwitchModule;

  Reflect.defineMetadata(
    'design:paramtypes',
    [JobsService, AuthService, JobRouteSwitch],
    JobsController,
  );

  const jobs = new JobsService(
    {
      connection: {
        query: (text, values) => activeDb.connection.query(text, values),
      },
    },
    {
      location: artifactRoot,
      store: async (location) => {
        jobStoreCalls += 1;
        return createJobFileStore({ location });
      },
    },
  );
  // This suite holds no pipeline job, so a pipeline read is a fault.
  const unused = async () => {
    throw new Error('A category route reached a pipeline read.');
  };
  const routes = new JobRouteSwitch({
    jobs,
    reads: {
      activity: unused,
    },
  });

  class JobsJ4Module {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: routes },
      { provide: AuthService, useValue: {} },
    ],
  })(JobsJ4Module);

  const moduleRef = await Test.createTestingModule({ imports: [JobsJ4Module] })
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
  if (artifactRoot !== undefined)
    await rm(artifactRoot, { recursive: true, force: true });
});

const get = async (path) => {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
};

/** The list and detail read: one customer, one counted row, and the job rows. */
const readDatabase = (
  rows,
  { matching = rows.length, totals, values = [] } = {},
) =>
  database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['FROM cc.job_execution_steps s', []],
    [
      'AS matching',
      [{ matching, observed_at: new Date('2026-11-18T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', rows],
    ['AS all_rows', totals ?? [{ all_rows: 0, failed_rows: 0 }]],
    ['row_number() OVER (ORDER BY o.ordinal)', values],
    ['j.display_id=$4', rows],
  ]);

const arrange = (rows, options) => {
  activeDb = readDatabase(rows, options);
  currentSession = session();
  return activeDb;
};

const statements = (db, needle) =>
  db.calls.filter(([text]) => text.includes(needle));

/** One typed job row with its execution columns for the list, the detail, and the value rows. */
const typedRow = (overrides = {}) => {
  const jobId = overrides.job_id ?? '11111111-1111-4111-8111-111111111111';
  return jobRow({
    kind: 'user-schema-change',
    entity_type: 'user',
    scope_kind: 'rows',
    status: 'completed',
    action: null,
    type: 'userSchemaChange',
    workflow: 'job_execution',
    execution_id: '55555555-5555-4555-8555-555555555555',
    execution_number: 1,
    execution_status: 'completed',
    execution_current_step: null,
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: new Date('2026-11-18T12:00:00.000Z'),
    execution_finished_at: new Date('2026-11-18T12:02:00.000Z'),
    execution_cancel_requested_at: null,
    execution_cancel_requested_by: null,
    execution_cancel_requested_by_name: null,
    execution_steps: [],
    ...overrides,
    config_path: overrides.config_path ?? `${jobId}/jobConfig.json`,
  });
};

let categoryJobSequence = 0;

/** Write the jobConfig of one typed category job and return its header row. */
async function seedCategoryJob({
  displayId,
  action,
  scopeName,
  previousName = null,
  body = null,
  changes,
  fieldTypes,
  categories = [],
  executionStatus = 'completed',
}) {
  categoryJobSequence += 1;
  const jobId = `aaaaaaaa-aaaa-4aaa-8aaa-${String(categoryJobSequence).padStart(12, '0')}`;
  const store = await createJobFileStore({ location: artifactRoot });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userSchemaChange',
      jobId,
      batchSize: 500,
      options: {
        action,
        schemaName: body?.schemaName ?? 'StudentInfo',
        displayName: scopeName,
        body,
        changes,
        fieldTypes,
        previousName,
        scopeName,
      },
      data: { categories },
    },
    1024 * 1024,
  );
  return typedRow({
    job_id: jobId,
    display_id: displayId,
    action,
    scope_name: scopeName,
    target_org_unit_paths: null,
    status: executionStatus,
    execution_status: executionStatus,
  });
}

test('the list names the category and value actions, their labels, and the scope name', async () => {
  const db = arrange([
    typedRow({
      display_id: 'CAT-001',
      kind: 'user-schema-change',
      action: 'create-category',
      scope_name: 'Student info',
      target_org_unit_paths: null,
      status: 'completed',
      execution_status: 'completed',
    }),
    typedRow({
      job_id: '55555555-5555-4555-8555-555555555555',
      display_id: 'UAT-002',
      kind: 'user-attribute-update',
      entity_type: 'user',
      scope_kind: 'devices',
      type: 'userAttributeUpdate',
      action: null,
      target_count: 18,
      succeeded: 0,
      failed: 0,
      status: 'completed',
      execution_status: 'completed',
      execution_success_count: 0,
      execution_failure_count: 0,
    }),
  ]);

  const answer = await get('/api/jobs');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.jobs.map((job) => job.action),
    ['create-category', 'set-attributes'],
  );
  // Item 1: the title takes the action, and the labels are the approved ones.
  assert.equal(JOB_ACTION_LABELS['create-category'], 'Create category');
  assert.equal(JOB_ACTION_LABELS['set-attributes'], 'Set attributes');
  // Item 2: the scope line takes the category display name, and a value job carries none.
  assert.deepEqual(answer.body.jobs[0].category, { scopeName: 'Student info' });
  assert.equal('category' in answer.body.jobs[1], false);
  // The scope of a value job counts the eligible users.
  assert.deepEqual(answer.body.jobs[1].scope, {
    kind: 'devices',
    deviceCount: 18,
  });
  // The counted statement and the page join no retired category plan.
  const [counted] = statements(db, 'AS matching');
  assert.ok(!counted[0].includes('catp'));
  assert.ok(!counted[0].includes('plan_action'));
  const [paged] = statements(db, 'ORDER BY j.created_at DESC');
  assert.ok(!paged[0].includes('catp'));
  assert.ok(!paged[0].includes('plan_scope_name'));
});

test('a typed CAT list row reads its scope name from target paths and opens no file', async () => {
  const now = new Date();
  const row = typedRow({
    display_id: 'CAT-010',
    action: 'edit-category',
    scope_name: 'Student records',
    target_org_unit_paths: null,
    execution_started_at: now,
    execution_finished_at: now,
  });
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['FROM cc.job_execution_steps s', []],
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date(now.getTime() - 1000) }],
    ],
    ['ORDER BY j.created_at DESC', [row]],
  ]);
  currentSession = session();
  jobStoreCalls = 0;

  const answer = await get('/api/jobs');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.jobs[0].category, {
    scopeName: 'Student records',
  });
  assert.equal(jobStoreCalls, 0, 'the list opens no job file');
});

test('the action filter narrows each category action to the stored action', async () => {
  const db = arrange([typedRow({ action: 'create-category' })]);

  for (const action of [
    'create-category',
    'edit-category',
    'delete-category',
  ]) {
    assert.equal((await get(`/api/jobs?action=${action}`)).status, 200, action);
    const [, filterValues] = statements(db, 'AS matching').at(-1);
    assert.deepEqual(filterValues[4], [action], action);
  }
  const [counted, values] = statements(db, 'AS matching').at(-1);
  assert.ok(counted.includes('j.kind=ANY($4::text[])'));
  assert.deepEqual(values[3], ['user-schema-change']);
  assert.ok(
    counted.includes(
      "j.kind<>'user-schema-change' OR j.action=ANY($5::text[])",
    ),
  );
  assert.deepEqual(values[4], ['delete-category']);

  // A value job filter selects the value kind alone, with no stored action predicate.
  const valueDb = arrange([
    typedRow({
      job_id: '55555555-5555-4555-8555-555555555555',
      display_id: 'UAT-002',
      kind: 'user-attribute-update',
      entity_type: 'user',
      type: 'userAttributeUpdate',
      action: null,
    }),
  ]);
  assert.equal((await get('/api/jobs?action=set-attributes')).status, 200);
  const [valueCounted, valueValues] = statements(valueDb, 'AS matching')[0];
  assert.deepEqual(valueValues[3], ['user-attribute-update']);
  assert.ok(!valueCounted.includes('j.action=ANY'));
});

test('the detail of a category job carries the state 07 row of a create', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-001',
    action: 'create-category',
    scopeName: 'Student info',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      fields: [{ fieldName: 'Homeroom', fieldType: 'STRING' }],
    },
    changes: [
      {
        change: 'added',
        fieldName: 'Homeroom',
        displayName: 'Homeroom',
        properties: [],
      },
    ],
    fieldTypes: { Homeroom: 'STRING' },
  });
  arrange([row]);

  const answer = await get('/api/jobs/CAT-001');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.action, 'create-category');
  assert.deepEqual(answer.body.category, {
    scopeName: 'Student info',
    previousName: null,
    rows: [
      {
        change: 'added',
        displayName: 'Homeroom',
        fieldType: 'STRING',
        range: null,
        holders: null,
        previousName: null,
        properties: [],
        outcome: 'succeeded',
      },
    ],
    total: 1,
    nextCursor: null,
  });
});

test('the detail carries the rename, the range, the holders, and the outcome', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-002',
    action: 'edit-category',
    scopeName: 'Student records',
    previousName: 'Student info',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student records',
      fields: [
        {
          fieldName: 'Grade',
          fieldType: 'INT64',
          numericIndexingSpec: { minValue: 1, maxValue: 12 },
        },
      ],
    },
    changes: [
      {
        change: 'changed',
        fieldName: 'Grade',
        displayName: 'Grade',
        properties: ['numericIndexingSpec'],
      },
      {
        change: 'removed',
        fieldName: 'Homeroom',
        displayName: 'Homeroom',
        holders: 0,
      },
    ],
    fieldTypes: { Grade: 'INT64', Homeroom: 'STRING' },
    executionStatus: 'failed',
  });
  arrange([row]);

  const answer = await get('/api/jobs/CAT-002');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.action, 'edit-category');
  assert.equal(answer.body.category.scopeName, 'Student records');
  assert.equal(answer.body.category.previousName, 'Student info');
  assert.deepEqual(answer.body.category.rows, [
    {
      change: 'rename',
      displayName: 'Student records',
      fieldType: null,
      range: null,
      holders: null,
      previousName: 'Student info',
      properties: [],
      outcome: 'failed',
    },
    {
      change: 'changed',
      displayName: 'Grade',
      fieldType: 'INT64',
      range: { minValue: 1, maxValue: 12 },
      holders: null,
      previousName: null,
      properties: ['numericIndexingSpec'],
      outcome: 'failed',
    },
    {
      change: 'removed',
      displayName: 'Homeroom',
      fieldType: 'STRING',
      range: null,
      holders: 0,
      previousName: null,
      properties: [],
      outcome: 'failed',
    },
  ]);
  assert.equal(answer.body.category.total, 3);
  assert.equal(answer.body.category.nextCursor, null);
});

test('the detail of a delete job keeps the cached scope name and reads cancelled', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-003',
    action: 'delete-category',
    scopeName: 'Student records',
    body: null,
    changes: [
      {
        change: 'removed',
        fieldName: 'Grade',
        displayName: 'Grade',
        holders: 12,
      },
    ],
    fieldTypes: { Grade: 'INT64' },
    executionStatus: 'cancelled',
  });
  arrange([row]);

  const answer = await get('/api/jobs/CAT-003');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.action, 'delete-category');
  assert.equal(answer.body.category.scopeName, 'Student records');
  assert.equal(answer.body.category.previousName, null);
  assert.deepEqual(answer.body.category.rows, [
    {
      change: 'removed',
      displayName: 'Grade',
      fieldType: 'INT64',
      range: null,
      holders: 12,
      previousName: null,
      properties: [],
      outcome: 'cancelled',
    },
  ]);
  assert.equal(answer.body.category.total, 1);
  assert.equal(answer.body.category.nextCursor, null);
});

test('the category page never changes a device job answer', async () => {
  arrange([
    jobRow({
      display_id: 'UPD-001',
      kind: 'device-update',
      entity_type: 'device',
    }),
  ]);

  const plain = await get('/api/jobs/UPD-001');
  const paged = await get('/api/jobs/UPD-001?limit=200&cursor=0');

  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal('category' in plain.body, false);
  // The page parameters of a category job stay unread for another kind of job (card J4, item 6).
  assert.deepEqual(paged.body, plain.body);
});

test('a repeated category page key never changes a non-category job answer', async () => {
  // Express answers a repeated query key as an array. The predecessor ignores these parameters for
  // a job that is not a category job, so the read validates the page only after it identifies one
  // (card J4, item 6; review R2-A).
  arrange([
    jobRow({
      display_id: 'UPD-001',
      kind: 'device-update',
      entity_type: 'device',
    }),
  ]);

  const devicePlain = await get('/api/jobs/UPD-001');
  const deviceLimit = await get('/api/jobs/UPD-001?limit=1&limit=2');
  const deviceCursor = await get('/api/jobs/UPD-001?cursor=0&cursor=1');

  assert.equal(devicePlain.status, 200, JSON.stringify(devicePlain.body));
  assert.equal(deviceLimit.status, 200, JSON.stringify(deviceLimit.body));
  assert.equal(deviceCursor.status, 200, JSON.stringify(deviceCursor.body));
  assert.deepEqual(deviceLimit.body, devicePlain.body);
  assert.deepEqual(deviceCursor.body, devicePlain.body);

  arrange([
    jobRow({
      display_id: 'UAT-009',
      kind: 'user-attribute-update',
      entity_type: 'user',
    }),
  ]);

  const valuePlain = await get('/api/jobs/UAT-009');
  const valueLimit = await get('/api/jobs/UAT-009?limit=1&limit=2');
  const valueCursor = await get('/api/jobs/UAT-009?cursor=0&cursor=1');

  assert.equal(valuePlain.status, 200, JSON.stringify(valuePlain.body));
  assert.equal(valueLimit.status, 200, JSON.stringify(valueLimit.body));
  assert.equal(valueCursor.status, 200, JSON.stringify(valueCursor.body));
  assert.deepEqual(valueLimit.body, valuePlain.body);
  assert.deepEqual(valueCursor.body, valuePlain.body);
});

test('a repeated category page key of a category job is refused', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-008',
    action: 'edit-category',
    scopeName: 'Student records',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student records',
      fields: [],
    },
    changes: [{ change: 'added', fieldName: 'House', displayName: 'House' }],
    fieldTypes: { House: 'STRING' },
  });
  arrange([row]);

  const repeatedLimit = await get('/api/jobs/CAT-008?limit=1&limit=2');
  const repeatedCursor = await get('/api/jobs/CAT-008?cursor=0&cursor=1');

  assert.equal(repeatedLimit.status, 400, JSON.stringify(repeatedLimit.body));
  assert.deepEqual(repeatedLimit.body, { reason: 'invalid-request' });
  assert.equal(repeatedCursor.status, 400, JSON.stringify(repeatedCursor.body));
  assert.deepEqual(repeatedCursor.body, { reason: 'invalid-cursor' });
});

test('the detail pages the category table with a cursor and the logical total', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-004',
    action: 'edit-category',
    scopeName: 'Student records',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student records',
      fields: [],
    },
    changes: [
      {
        change: 'changed',
        fieldName: 'Grade',
        displayName: 'Grade',
        properties: ['indexed'],
      },
      {
        change: 'added',
        fieldName: 'House',
        displayName: 'House',
        properties: [],
      },
      {
        change: 'removed',
        fieldName: 'Homeroom',
        displayName: 'Homeroom',
        properties: [],
        holders: 2,
      },
    ],
    fieldTypes: {
      Grade: 'INT64',
      House: 'STRING',
      Homeroom: 'STRING',
    },
  });
  arrange([row]);

  const first = await get('/api/jobs/CAT-004?limit=1');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.category.total, 3);
  assert.equal(first.body.category.rows.length, 1);
  assert.equal(first.body.category.rows[0].displayName, 'Grade');
  assert.equal(first.body.category.nextCursor, '0');

  const second = await get('/api/jobs/CAT-004?limit=1&cursor=0');
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.category.rows[0].displayName, 'House');
  assert.equal(second.body.category.nextCursor, '1');

  const third = await get('/api/jobs/CAT-004?limit=1&cursor=1');
  assert.equal(third.status, 200, JSON.stringify(third.body));
  assert.equal(third.body.category.rows[0].displayName, 'Homeroom');
  assert.equal(third.body.category.nextCursor, null);
  assert.equal(third.body.category.total, 3);

  // A page that no category job can serve is refused before any row read.
  const tooLarge = await get('/api/jobs/CAT-004?limit=201');
  assert.equal(tooLarge.status, 400, JSON.stringify(tooLarge.body));
  const badCursor = await get('/api/jobs/CAT-004?cursor=row-2');
  assert.equal(badCursor.status, 400, JSON.stringify(badCursor.body));
  assert.deepEqual(badCursor.body, { reason: 'invalid-cursor' });
});

test('the Effect facts distinguish each changed property list', async () => {
  const row = await seedCategoryJob({
    displayId: 'CAT-006',
    action: 'edit-category',
    scopeName: 'Student info',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      fields: [],
    },
    changes: [
      {
        change: 'changed',
        fieldName: 'Grade',
        displayName: 'Grade',
        properties: ['indexed'],
      },
      {
        change: 'changed',
        fieldName: 'House',
        displayName: 'House',
        properties: ['readAccessType'],
      },
      {
        change: 'changed',
        fieldName: 'Club',
        displayName: 'Club',
        properties: ['displayName', 'multiValued'],
      },
    ],
    fieldTypes: { Grade: 'INT64', House: 'STRING', Club: 'STRING' },
  });
  arrange([row]);

  const answer = await get('/api/jobs/CAT-006');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.category.rows.map((row) => row.properties),
    [['indexed'], ['readAccessType'], ['displayName', 'multiValued']],
  );
});

test('a maximum edit with a rename stays retrievable across its two pages', async () => {
  const changes = Array.from({ length: 200 }, (_, index) => ({
    change: index < 100 ? 'removed' : 'added',
    fieldName: `Field${index}`,
    displayName: `Field ${index}`,
    properties: [],
    ...(index < 100 ? { holders: 0 } : {}),
  }));
  const row = await seedCategoryJob({
    displayId: 'CAT-007',
    action: 'edit-category',
    scopeName: 'Student records',
    previousName: 'Student info',
    body: {
      schemaName: 'StudentInfo',
      displayName: 'Student records',
      fields: [],
    },
    changes,
    fieldTypes: Object.fromEntries(
      changes.map((change) => [change.fieldName, 'STRING']),
    ),
  });
  arrange([row]);

  const first = await get('/api/jobs/CAT-007?limit=200');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The rename row comes first, so this page holds it and 199 changes.
  assert.equal(first.body.category.total, 201);
  assert.equal(first.body.category.rows.length, 200);
  assert.equal(first.body.category.rows[0].change, 'rename');
  assert.equal(first.body.category.nextCursor, '199');

  const second = await get('/api/jobs/CAT-007?limit=200&cursor=199');
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.category.rows.length, 1);
  assert.equal(second.body.category.rows[0].displayName, 'Field 199');
  assert.equal(second.body.category.nextCursor, null);
});

test('a job without a value type answers the empty value page and runs no value query', async () => {
  const db = arrange([
    jobRow({
      display_id: 'UAT-002',
      kind: 'user-attribute-update',
      entity_type: 'user',
    }),
  ]);

  const all = await get('/api/jobs/UAT-002/attribute-rows?limit=2');

  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body, {
    rows: [],
    totals: { all: 0, failed: 0 },
    nextCursor: null,
  });
  assert.equal(statements(db, 'row_number() OVER').length, 0);
  assert.equal(statements(db, 'AS all_rows').length, 0);
  const afterHeader = db.calls.filter(
    ([text]) =>
      !text.includes('cc.job_reader') &&
      !text.includes('p.display_name AS requested_by_name'),
  );
  assert.deepEqual(afterHeader, []);
});

test('a typed job of another type answers the empty value page and runs no value query', async () => {
  const row = typedRow({
    display_id: 'UPD-001',
    kind: 'device-update',
    entity_type: 'device',
    scope_kind: 'devices',
    type: 'deviceUpdate',
    action: 'annotated-location',
    target_count: 3,
    succeeded: 0,
    failed: 0,
    execution_status: 'completed',
    execution_success_count: 0,
    execution_failure_count: 0,
  });
  const db = arrange([row]);

  const answer = await get('/api/jobs/UPD-001/attribute-rows');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    rows: [],
    totals: { all: 0, failed: 0 },
    nextCursor: null,
  });
  assert.equal(statements(db, 'row_number() OVER').length, 0);
  assert.equal(statements(db, 'AS all_rows').length, 0);
  const afterHeader = db.calls.filter(
    ([text]) =>
      !text.includes('cc.job_reader') &&
      !text.includes('p.display_name AS requested_by_name') &&
      !text.includes('FROM cc.job_execution_steps s'),
  );
  assert.deepEqual(afterHeader, []);
});

test('the value rows route refuses a limit of 1,001 and a bad cursor before any read', async () => {
  const db = arrange([jobRow({ display_id: 'UAT-002' })]);

  for (const query of [
    '/api/jobs/UAT-002/attribute-rows?limit=1001',
    '/api/jobs/UAT-002/attribute-rows?limit=0',
    '/api/jobs/UAT-002/attribute-rows?view=some',
    '/api/jobs/UAT-002/attribute-rows?cursor=nope',
  ]) {
    const answer = await get(query);
    assert.equal(answer.status, 400, query);
    assert.equal(answer.body.code, 'invalid-request', query);
  }
  assert.deepEqual(db.calls, []);
});

test('a caller outside the job visibility gets 404', async () => {
  const db = arrange([]);
  jobStoreCalls = 0;

  const answer = await get('/api/jobs/UAT-002/attribute-rows');

  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
  // The header decides the 404 before any result row read or job file read.
  assert.equal(statements(db, 'AS all_rows').length, 0);
  assert.equal(jobStoreCalls, 0, 'the header opens no job file');
});

test('a typed same-name replacement keeps the info type of each change', async () => {
  const jobId = '99999999-9999-4999-8999-999999999999';
  const now = new Date();
  const store = await createJobFileStore({ location: artifactRoot });
  const changes = [
    {
      change: 'added',
      fieldName: 'Example',
      displayName: 'Example',
      properties: [],
    },
    {
      change: 'removed',
      fieldId: 'fld-example-old',
      fieldName: 'Example',
      displayName: 'Example',
      properties: [],
      holders: 2,
    },
  ];
  const body = {
    schemaName: 'J4Swap',
    displayName: 'J4 swap',
    fields: [{ fieldName: 'Example', fieldType: 'BOOL' }],
  };
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userSchemaChange',
      jobId,
      batchSize: 500,
      options: {
        action: 'edit-category',
        schemaName: 'J4Swap',
        displayName: 'J4 swap',
        body,
        changes,
        fieldTypes: { Example: 'BOOL' },
        previousName: null,
        scopeName: 'J4 swap',
      },
      data: {
        categories: [
          {
            'schem=J4Swap': {
              before: {
                schemaId: 'schem=J4Swap',
                schemaName: 'J4Swap',
                displayName: 'J4 swap',
                etag: 'etag-j4-swap',
                fields: [
                  {
                    fieldId: 'fld-example-old',
                    fieldName: 'Example',
                    displayName: 'Example',
                    fieldType: 'STRING',
                    multiValued: false,
                    indexed: true,
                    readAccessType: 'ADMINS_AND_SELF',
                    numericIndexingSpec: null,
                    holders: 2,
                  },
                ],
                holders: 2,
                readAt: now,
              },
            },
          },
        ],
      },
    },
    1024 * 1024,
  );
  const typedRow = jobRow({
    job_id: jobId,
    display_id: 'CAT-008',
    kind: 'user-schema-change',
    entity_type: 'user',
    scope_kind: 'rows',
    status: 'completed',
    action: 'edit-category',
    type: 'userSchemaChange',
    workflow: 'job_execution',
    config_path: `${jobId}/jobConfig.json`,
    target_count: 1,
    succeeded: 1,
    failed: 0,
    execution_id: '55555555-5555-4555-8555-555555555555',
    execution_number: 1,
    execution_status: 'completed',
    execution_current_step: null,
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: now,
    execution_finished_at: now,
    execution_cancel_requested_at: null,
    execution_cancel_requested_by: null,
    execution_cancel_requested_by_name: null,
    execution_steps: [],
  });
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['FROM cc.job_execution_steps s', []],
    ['j.display_id=$4', [typedRow]],
  ]);
  currentSession = session();
  jobStoreCalls = 0;
  const answer = await get('/api/jobs/CAT-008');

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.category.rows.map((row) => [row.change, row.fieldType]),
    [
      ['added', 'BOOL'],
      ['removed', 'STRING'],
    ],
  );
  assert.equal(jobStoreCalls, 1);
});

test('a UAT page answers a skipped entry and both cancelled entries and the Failed view holds none', async () => {
  const jobId = '12121212-1212-4212-8212-121212121212';
  const executionId = '67676767-6767-4767-8767-676767676767';
  const store = await createJobFileStore({ location: artifactRoot });
  const users = ['u1', 'u2', 'u3', 'u4'].map((userId) => ({
    [userId]: {
      primaryEmail: `${userId}@example.org`,
      rows: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Grade',
          before: 5,
          requested: 6,
        },
      ],
    },
  }));
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userAttributeUpdate',
      jobId,
      batchSize: 500,
      options: { rowCount: 4 },
      data: {
        users,
        recorded: {
          u1: { name: 'Alex Rivera', orgUnitPath: '/Schools/Old' },
          u2: { name: 'Bo Chen', orgUnitPath: '/Schools/Old' },
          u3: { name: 'Cy Diaz', orgUnitPath: '/Schools/Old' },
          u4: { name: 'Di Evans', orgUnitPath: '/Schools/Old' },
        },
      },
    },
    1024 * 1024,
  );
  await store.writeJson(
    batchPath(jobId, executionId, 'updateApiData', 0),
    { batch: 0, users },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    {
      jobId,
      executionId,
      success: [{ u1: { outcome: 'succeeded' } }],
      failure: [
        { u2: { error: 'skipped', reason: 'permission-changed' } },
        { u3: { error: 'cancelled' } },
        // The send step writes the outcome `failed` for a user that a cancel stopped.
        { u4: { error: 'cancelled', outcome: 'failed' } },
      ],
    },
    1024 * 1024,
  );
  const row = typedRow({
    job_id: jobId,
    display_id: 'UAT-012',
    kind: 'user-attribute-update',
    entity_type: 'user',
    scope_kind: 'rows',
    type: 'userAttributeUpdate',
    action: null,
    target_count: 4,
    execution_id: executionId,
    execution_number: 1,
    execution_status: 'completed-with-errors',
    execution_success_count: 1,
    execution_failure_count: 3,
    execution_started_at: new Date(Date.now() - 1000),
    execution_finished_at: new Date(),
    config_path: `${jobId}/jobConfig.json`,
  });
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['FROM cc.job_execution_steps s', []],
    ['p.display_name AS requested_by_name', [row]],
    [
      'FROM unnest($2::int[]',
      (values) => [
        { input_index: 1, display_name: 'Grade' },
        { input_index: 2, display_name: 'Grade' },
        { input_index: 3, display_name: 'Grade' },
        { input_index: 4, display_name: 'Grade' },
      ],
    ],
  ]);
  currentSession = session();
  jobStoreCalls = 0;
  const all = await get('/api/jobs/UAT-012/attribute-rows?limit=50');
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(
    all.body.rows.map((entry) => [
      entry.userId,
      entry.userName,
      entry.outcome,
      entry.failureText,
    ]),
    [
      ['u1', 'Alex Rivera', 'succeeded', null],
      [
        'u2',
        'Bo Chen',
        'skipped',
        'The permission to set attributes changed before this user was written.',
      ],
      ['u3', 'Cy Diaz', 'cancelled', null],
      ['u4', 'Di Evans', 'cancelled', null],
    ],
  );
  assert.deepEqual(all.body.totals, { all: 4, failed: 0 });
  assert.equal(statements(activeDb, 'cc.users').length, 0);

  const failed = await get('/api/jobs/UAT-012/attribute-rows?view=failed');
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.deepEqual(failed.body.rows, []);
  assert.deepEqual(failed.body.totals, { all: 4, failed: 0 });
});

test('S4-W4: an open read-back reads Pending while the value job runs, and Unknown after its end', async () => {
  const jobId = '13131313-1313-4313-8313-131313131313';
  const executionId = '68686868-6868-4868-8868-686868686868';
  const store = await createJobFileStore({ location: artifactRoot });
  const users = ['u1', 'u2', 'u3', 'u4'].map((userId) => ({
    [userId]: {
      primaryEmail: `${userId}@example.org`,
      rows: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Grade',
          before: 5,
          requested: 6,
        },
      ],
    },
  }));
  const write = (path, value) => store.writeJson(path, value, 1024 * 1024);
  await write(jobConfigPath(jobId), {
    type: 'userAttributeUpdate',
    jobId,
    batchSize: 2,
    options: { rowCount: 4 },
    data: { users, recorded: {} },
  });
  const unconfirmed = {
    outcome: 'unknown',
    error: 'unknown',
    fallback: 'invalid-response',
  };
  // The read-back of batch 0 ended, and the one of batch 1 did not. Google refused `u4`.
  const files = {
    updateApiData: [
      [[], [{ u1: unconfirmed }, { u2: unconfirmed }]],
      [
        [],
        [
          { u3: unconfirmed },
          { u4: { outcome: 'failed', error: 'permission-denied' } },
        ],
      ],
    ],
    verifyApiData: [
      [[{ u1: { outcome: 'succeeded' } }], [{ u2: unconfirmed }]],
    ],
  };
  for (const [step, batches] of Object.entries(files))
    for (const [batch, [success, failure]] of batches.entries())
      await write(batchResultsPath(jobId, executionId, step, batch), {
        success,
        failure,
      });
  await write(resultsPath(jobId, executionId), {
    jobId,
    executionId,
    success: files.verifyApiData[0][0],
    failure: [...files.verifyApiData[0][1], ...files.updateApiData[1][1]],
  });
  for (const batch of [0, 1])
    await write(batchPath(jobId, executionId, 'updateApiData', batch), {
      batch,
      users: users.slice(batch * 2, batch * 2 + 2),
    });

  const text = 'Campus Commander could not confirm this change in Google.';
  for (const [status, open] of [
    ['running', ['pending', null]],
    ['needs-review', ['unknown', text]],
    ['failed', ['unknown', text]],
    ['cancelled', ['unknown', text]],
  ]) {
    const row = typedRow({
      job_id: jobId,
      display_id: 'UAT-013',
      kind: 'user-attribute-update',
      type: 'userAttributeUpdate',
      target_count: 4,
      execution_id: executionId,
      execution_status: status,
    });
    activeDb = database([
      ['cc.job_reader', [{ customer_id: CUSTOMER }]],
      ['FROM cc.job_execution_steps s', []],
      ['p.display_name AS requested_by_name', [row]],
      [
        'FROM unnest($2::int[]',
        (values) =>
          values[1].map((_ordinal, index) => ({
            input_index: index + 1,
            display_name: 'Grade',
          })),
      ],
    ]);
    currentSession = session();
    const { status: code, body } = await get(
      '/api/jobs/UAT-013/attribute-rows',
    );
    assert.equal(code, 200, JSON.stringify(body));
    assert.deepEqual(
      body.rows.map((entry) => [
        entry.userId,
        entry.outcome,
        entry.failureText,
      ]),
      [
        ['u1', 'succeeded', null],
        ['u2', 'unknown', text],
        ['u3', ...open],
        ['u4', 'failed', 'Google denied this change for the user.'],
      ],
      status,
    );
    assert.deepEqual(body.totals, { all: 4, failed: 1 }, status);
  }
});

test('user-write-outcomes: an ended value job reads results.json alone', async () => {
  const jobId = '14141414-1414-4414-8414-141414141414';
  const executionId = '69696969-6969-4969-8969-696969696969';
  const store = await createJobFileStore({ location: artifactRoot });
  const write = (path, value) => store.writeJson(path, value, 1024 * 1024);
  const users = ['u1', 'u2', 'u3', 'u4'].map((userId) => ({
    [userId]: {
      primaryEmail: `${userId}@example.org`,
      rows: ['Grade', 'Homeroom'].map((fieldName) => ({
        schemaName: 'StudentInfo',
        fieldName,
        before: 5,
        requested: 6,
      })),
    },
  }));
  await write(jobConfigPath(jobId), {
    type: 'userAttributeUpdate',
    jobId,
    batchSize: 2,
    options: { rowCount: 8 },
    data: { users, recorded: {} },
  });
  for (const batch of [0, 1])
    await write(batchPath(jobId, executionId, 'updateApiData', batch), {
      batch,
      users: users.slice(batch * 2, batch * 2 + 2),
    });
  // A round file proved `u1`, so the send file still names it Unknown. Batch 1 left no step file.
  const unconfirmed = { error: 'unknown', fallback: 'invalid-response' };
  await write(batchResultsPath(jobId, executionId, 'updateApiData', 0), {
    success: [],
    failure: [{ u1: unconfirmed }, { u2: unconfirmed }],
  });
  const results = {
    jobId,
    executionId,
    success: [{ u1: { outcome: 'succeeded' } }],
    failure: [
      { u2: unconfirmed },
      { u3: { outcome: 'failed', error: 'permission-denied' } },
      { u4: { error: 'interrupted' } },
    ],
  };
  const read = async (execution_status, execution_id, view) => {
    const row = typedRow({
      job_id: jobId,
      display_id: 'UAT-014',
      kind: 'user-attribute-update',
      type: 'userAttributeUpdate',
      target_count: 4,
      execution_id,
      execution_status,
    });
    activeDb = database([
      ['cc.job_reader', [{ customer_id: CUSTOMER }]],
      ['FROM cc.job_execution_steps s', []],
      ['p.display_name AS requested_by_name', [row]],
      [
        'FROM unnest($2::int[]',
        (values) =>
          values[1].map((_ordinal, index) => ({
            input_index: index + 1,
            display_name: 'Grade',
          })),
      ],
    ]);
    currentSession = session();
    return get(`/api/jobs/UAT-014/attribute-rows?view=${view}`);
  };
  const unavailable = {
    status: 503,
    body: { reason: 'job-store-unavailable' },
  };
  assert.deepEqual(await read('failed', executionId, 'all'), unavailable);

  await write(resultsPath(jobId, executionId), results);
  const failedRows = [
    ['u3', 'failed', 'Google denied this change for the user.'],
    ['u4', 'failed', 'The job stopped before it wrote this user.'],
  ];
  const rows = [
    ['u1', 'succeeded', null],
    [
      'u2',
      'unknown',
      'Campus Commander could not confirm this change in Google.',
    ],
    ...failedRows,
  ];
  for (const status of [
    'completed',
    'completed-with-errors',
    'needs-review',
    'failed',
    'cancelled',
  ])
    for (const [view, expected] of [
      ['all', rows],
      ['failed', failedRows],
    ]) {
      const answer = await read(status, executionId, view);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.deepEqual(
        answer.body.rows.map(({ userId, outcome, failureText }) => [
          userId,
          outcome,
          failureText,
        ]),
        expected.flatMap((row) => [row, row]),
        `${status} ${view}`,
      );
      assert.deepEqual(answer.body.totals, { all: 8, failed: 4 }, status);
    }

  // A file of another execution, a user without an entry, and a repeated user are faults.
  for (const [last, change] of [
    ['a', { executionId }],
    ['b', { failure: results.failure.slice(1) }],
    ['c', { failure: [...results.failure, { u1: unconfirmed }] }],
  ]) {
    const other = `${executionId.slice(0, -1)}${last}`;
    await write(resultsPath(jobId, other), {
      ...results,
      executionId: other,
      ...change,
    });
    assert.deepEqual(await read('failed', other, 'all'), unavailable, last);
  }
});

test('a typed UAT route reads its value rows from the job files and hides another caller job', async () => {
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '66666666-6666-4666-8666-666666666666';
  const store = await createJobFileStore({ location: artifactRoot });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userAttributeUpdate',
      jobId,
      batchSize: 500,
      options: { rowCount: 1 },
      data: {
        users: [
          {
            u1: {
              primaryEmail: 'alex@example.org',
              rows: [
                {
                  schemaName: 'StudentInfo',
                  fieldName: 'Grade',
                  before: 5,
                  requested: 6,
                },
              ],
            },
          },
        ],
        recorded: {
          u1: { name: 'Alex Rivera', orgUnitPath: '/Schools/Old' },
        },
      },
    },
    1024 * 1024,
  );
  await store.writeJson(
    batchPath(jobId, executionId, 'updateApiData', 0),
    {
      batch: 0,
      users: [
        {
          u1: {
            primaryEmail: 'alex@example.org',
            rows: [
              {
                schemaName: 'StudentInfo',
                fieldName: 'Grade',
                before: 5,
                requested: 6,
              },
            ],
          },
        },
      ],
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    {
      jobId,
      executionId,
      success: [{ u1: { outcome: 'succeeded' } }],
      failure: [],
    },
    1024 * 1024,
  );
  const typedRow = jobRow({
    display_id: 'UAT-011',
    kind: 'user-attribute-update',
    entity_type: 'user',
    target_count: 1,
    succeeded: 0,
    failed: 0,
    action: null,
    type: 'userAttributeUpdate',
    execution_id: executionId,
    execution_number: 1,
    execution_status: 'completed',
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_started_at: new Date(Date.now() - 1000),
    execution_finished_at: new Date(),
  });
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['FROM cc.job_execution_steps s', []],
    ['p.display_name AS requested_by_name', [typedRow]],
    [
      'FROM unnest($2::int[]',
      (values) => [
        {
          input_index: 1,
          user_name: 'Alex Current',
          display_name: 'Grade',
        },
      ],
    ],
  ]);
  currentSession = session();
  jobStoreCalls = 0;
  const answer = await get('/api/jobs/UAT-011/attribute-rows?limit=50');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    rows: [
      {
        operation: 1,
        userId: 'u1',
        userName: 'Alex Rivera',
        primaryEmail: 'alex@example.org',
        attribute: 'attr:StudentInfo.Grade',
        displayName: 'Grade',
        currentValue: 5,
        newValue: 6,
        outcome: 'succeeded',
        failureText: null,
      },
    ],
    totals: { all: 1, failed: 0 },
    nextCursor: null,
  });
  assert.equal(jobStoreCalls, 1);
  assert.equal(
    statements(activeDb, 'cc.users').length,
    0,
    'The value rows join no cc.users name.',
  );

  jobStoreCalls = 0;
  activeDb = database([
    ['cc.job_reader', [{ customer_id: CUSTOMER }]],
    ['p.display_name AS requested_by_name', []],
  ]);
  currentSession = session();
  const hidden = await get('/api/jobs/UAT-011/attribute-rows');
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, { reason: 'job-not-found' });
  assert.equal(jobStoreCalls, 0, 'the header read comes before the file read');
});
