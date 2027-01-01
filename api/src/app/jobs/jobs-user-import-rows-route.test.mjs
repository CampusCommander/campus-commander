import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { userAccountFailureText } from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  importUsersPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';

/**
 * The change rows of a user import change job (S5-B6 scope item 1). The harness compiles the API
 * TypeScript and serves the real Jobs controller. No route starts a user import job yet, so each
 * test writes the job row and the job files.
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
const MAX_BYTES = 16 * 1024 * 1024;
const ROUTE = '/api/jobs/CHG-001/user-import-rows';
const NO_ROWS = {
  all: 0,
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
};
const session = {
  identity: {
    id: '44444444-4444-4444-8444-444444444444',
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
};

let app;
let origin;
let root;
let store;
/** The header rows of the next answer. An empty list is a hidden, a removed, or an unknown job. */
let headerRows = [];
/** The batch rows of the next answer. */
let batchRows = [];
/** The reads of one request, in order: each SQL statement and each opened job store. */
let trace = [];
/** The paths of the files that a request opens. */
let opened = [];

const query = async (text) => {
  if (text.includes('cc.job_reader')) {
    trace.push('customer');
    return { rows: [{ customer_id: CUSTOMER }] };
  }
  if (text.includes('j.display_id=$4')) {
    trace.push('header');
    return { rows: headerRows };
  }
  if (text.includes('FROM cc.job_execution_batches')) {
    trace.push('batches');
    return { rows: batchRows };
  }
  if (text.includes('FROM cc.job_execution_steps s')) return { rows: [] };
  throw new Error(`Unexpected statement: ${text}`);
};

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'jobs-user-import-rows-route-'));
  store = await createJobFileStore({ location: root });
  const tracked = {
    readJson: async (path, max) => {
      opened.push(path);
      return store.readJson(path, max);
    },
    exists: async (path) => store.exists(path),
  };
  const [
    { JobsController },
    { ApplicationExceptionFilter },
    { AuthGuard },
    { JobsService },
    { AuthService },
    { JobRouteSwitch },
  ] = await Promise.all([
    import('./jobs.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('./jobs.service.ts'),
    import('../auth/auth.service.ts'),
    import('./job-route-switch.ts'),
  ]);
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobsService, AuthService, JobRouteSwitch],
    JobsController,
  );
  const jobs = new JobsService(
    { connection: { query } },
    {
      location: root,
      store: async () => {
        trace.push('file');
        return tracked;
      },
    },
  );
  class UserImportRowsModule {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: {} },
      { provide: AuthService, useValue: {} },
    ],
  })(UserImportRowsModule);
  const moduleRef = await Test.createTestingModule({
    imports: [UserImportRowsModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = session;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  await app?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

const get = async (path) => {
  trace = [];
  opened = [];
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
};
const read = async (path = ROUTE) => {
  const answer = await get(path);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};

/** One change of a user. The first two are the status and the unit; the rest are attributes. */
function changeAt(index) {
  if (index === 0)
    return { type: 'status', currentValue: 'active', newValue: 'suspended' };
  if (index === 1)
    return {
      type: 'org-unit',
      currentValue: '/Schools/A',
      newValue: '/Schools/B',
    };
  return {
    type: 'attribute',
    attribute: `attr:School.Field${index}`,
    label: `Field ${index}`,
    currentValue: { value: `old-${index}` },
    newValue: { value: `new-${index}` },
  };
}

/** The changes as the answer shows them: an attribute holds its values without the Google type. */
function wireChangeAt(index) {
  const change = changeAt(index);
  if (change.type !== 'attribute') return change;
  return {
    ...change,
    currentValue: `old-${index}`,
    newValue: `new-${index}`,
  };
}

function userOf(userId, changes, userName = `Example ${userId}`) {
  return { userId, userName, changes };
}

function itemOf(user, index) {
  return {
    [user.userId]: {
      row: index + 2,
      primaryEmail: `${user.userId}@example.org`,
      changes: Array.from({ length: user.changes }, (_, at) => changeAt(at)),
    },
  };
}

const failureEntry = (outcome) => {
  if (outcome === 'failed') return { error: 'not-found' };
  if (outcome === 'unknown')
    return { error: 'unknown', fallback: 'network-failure' };
  if (outcome === 'skipped')
    return { error: 'skipped', reason: 'permission-changed' };
  if (outcome === 'cancelled') return { outcome: 'failed', error: 'cancelled' };
  throw new Error(`Unknown failure outcome ${outcome}`);
};

function resultsOf(outcomes) {
  const file = { success: [], failure: [] };
  for (const [userId, outcome] of outcomes)
    file[outcome === 'succeeded' ? 'success' : 'failure'].push({
      [userId]: outcome === 'succeeded' ? { outcome } : failureEntry(outcome),
    });
  return file;
}

/**
 * Write the files of one change job and arrange its header. `children` has the path and the JSON
 * document of each extra file. `missingBatches` leaves a batch without its result file.
 */
async function seed({
  users,
  status = 'running',
  execution = true,
  config = true,
  results,
  batches = [],
  batchFiles = [],
  batchResults = [],
  verifyResults = [],
  displayId = 'CHG-001',
  type = 'userImportApply',
  notRun = 0,
  itemsOverride = null,
}) {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const items = itemsOverride ?? users.map(itemOf);
  if (config)
    await store.writeJson(
      jobConfigPath(jobId),
      {
        type: 'userImportApply',
        jobId,
        customerId: CUSTOMER,
        batchSize: 250,
        correlationId: randomUUID(),
        options: { roundSize: 250, fields: [] },
        data: { users: items },
      },
      MAX_BYTES,
    );
  await store.writeJson(
    importUsersPath(jobId),
    { version: 1, notRun, users },
    MAX_BYTES,
  );
  if (results !== undefined)
    await store.writeJson(
      resultsPath(jobId, executionId),
      { jobId, executionId, status, ...results },
      MAX_BYTES,
    );
  for (const [batch, entry] of batchFiles.entries())
    if (entry !== null)
      await store.writeJson(
        batchPath(jobId, executionId, 'updateApiData', batch),
        entry,
        MAX_BYTES,
      );
  for (const [step, files] of [
    ['updateApiData', batchResults],
    ['verifyApiData', verifyResults],
  ])
    for (const [batch, entry] of files.entries())
      if (entry !== null)
        await store.writeJson(
          batchResultsPath(jobId, executionId, step, batch),
          entry,
          MAX_BYTES,
        );
  batchRows = batches;
  headerRows = [
    {
      job_id: jobId,
      display_id: displayId,
      type,
      target_count: users.length,
      execution_id: execution ? executionId : null,
      execution_status: execution ? status : null,
      execution_finished_at:
        status === 'running' || !execution ? null : new Date().toISOString(),
    },
  ];
  return { jobId, executionId, items };
}

/** Read every page of one view. */
async function pagesOf(view) {
  const first = await read(`${ROUTE}?view=${view}`);
  const pages = [first];
  for (let page = 1; page < first.pageCount; page += 1)
    pages.push(await read(`${ROUTE}?view=${view}&page=${page}`));
  return pages;
}

/** The user ID and the changes of each row, joined across pages in page order. */
function joinPages(pages) {
  const joined = new Map();
  const occurrences = new Map();
  for (const page of pages)
    for (const row of page.rows) {
      occurrences.set(row.userId, (occurrences.get(row.userId) ?? 0) + 1);
      if (!joined.has(row.userId)) joined.set(row.userId, []);
      joined.get(row.userId).push(...row.changes);
    }
  return { joined, occurrences };
}

test('S5-B6 every outcome and users with 1, 3, and 12 changes page by change in both views', async () => {
  const users = [
    userOf('u0', 1),
    userOf('u1', 3),
    userOf('u2', 12, null),
    userOf('u3', 1),
    userOf('u4', 1),
    userOf('u5', 1),
  ];
  const items = users.map(itemOf);
  const batch = (index, step) => ({
    step_name: step,
    batch: index,
    status:
      index === 0 && step === 'verifyApiData'
        ? 'running'
        : step === 'verifyApiData' && index > 1
          ? 'failed'
          : 'succeeded',
    item_count: 1,
    success_count: index <= 1 ? 1 : 0,
    failure_count: step === 'verifyApiData' && index > 1 ? 1 : 0,
    skipped_count: 0,
    cancelled_count: 0,
    unknown_count: 0,
    expired_count: 0,
  });
  const outcomeEntries = [
    null,
    null,
    { success: [], failure: [{ u2: { error: 'not-found' } }] },
    {
      success: [],
      failure: [{ u3: { error: 'unknown', fallback: 'network-failure' } }],
    },
    {
      success: [],
      failure: [{ u4: { error: 'skipped', reason: 'permission-changed' } }],
    },
    {
      success: [],
      failure: [{ u5: { outcome: 'failed', error: 'cancelled' } }],
    },
  ];
  await seed({
    users,
    status: 'running',
    batches: [
      ...users.map((_, index) => batch(index, 'updateApiData')),
      ...users.map((_, index) => batch(index, 'verifyApiData')),
    ],
    batchFiles: items.map((item, index) => ({
      batch: index,
      users: [item],
    })),
    verifyResults: outcomeEntries,
    notRun: 7,
  });
  const totals = {
    users: {
      all: 6,
      pending: 1,
      succeeded: 1,
      failed: 1,
      unknown: 1,
      skipped: 1,
      cancelled: 1,
    },
    changes: {
      all: 19,
      pending: 1,
      succeeded: 3,
      failed: 12,
      unknown: 1,
      skipped: 1,
      cancelled: 1,
    },
  };
  const expected = new Map(
    users.map((user) => [
      user.userId,
      Array.from({ length: user.changes }, (_, at) => wireChangeAt(at)),
    ]),
  );
  const expectedOutcome = new Map([
    ['u0', 'pending'],
    ['u1', 'succeeded'],
    ['u2', 'failed'],
    ['u3', 'unknown'],
    ['u4', 'skipped'],
    ['u5', 'cancelled'],
  ]);
  const all = await pagesOf('all');
  assert.equal(all.length, 2);
  for (const page of all) {
    assert.equal(page.view, 'all');
    assert.equal(page.total, 19);
    assert.equal(page.pageCount, 2);
    assert.deepEqual(page.totals, totals);
  }
  const allJoined = joinPages(all);
  assert.deepEqual(
    [...allJoined.joined.keys()],
    users.map((user) => user.userId),
  );
  for (const user of users)
    assert.deepEqual(
      allJoined.joined.get(user.userId),
      expected.get(user.userId),
    );
  assert.equal(allJoined.occurrences.get('u2'), 2);
  for (const [userId, count] of allJoined.occurrences)
    assert.equal(
      count,
      userId === 'u2' ? 2 : 1,
      `${userId} stands on the pages its changes span`,
    );
  // Every row matches the job item of its user and holds its own outcome.
  for (const page of all)
    for (const row of page.rows) {
      const item = items[users.findIndex((user) => user.userId === row.userId)];
      assert.equal(row.primaryEmail, item[row.userId].primaryEmail);
      assert.equal(row.row, item[row.userId].row);
      assert.equal(
        row.userName,
        users.find((user) => user.userId === row.userId).userName,
      );
      assert.equal(row.outcome, expectedOutcome.get(row.userId));
    }

  const failed = await pagesOf('failed');
  assert.equal(failed.length, 2);
  for (const page of failed) {
    assert.equal(page.view, 'failed');
    assert.equal(page.total, 13);
    assert.equal(page.pageCount, 2);
    assert.deepEqual(page.totals, totals);
    assert.ok(
      page.rows.every(
        (row) => row.outcome === 'failed' || row.outcome === 'unknown',
      ),
    );
  }
  const failedJoined = joinPages(failed);
  assert.deepEqual([...failedJoined.joined.keys()], ['u2', 'u3']);
  assert.deepEqual(failedJoined.joined.get('u2'), expected.get('u2'));
  assert.deepEqual(failedJoined.joined.get('u3'), expected.get('u3'));
  assert.equal(failedJoined.occurrences.get('u2'), 2);
});

test('S5-B6 the change answer holds no notRun field', async () => {
  await seed({
    users: [userOf('u1', 2)],
    status: 'failed',
    results: resultsOf([['u1', 'succeeded']]),
    notRun: 9,
  });
  const body = await read();
  assert.equal(Object.hasOwn(body, 'notRun'), false);
  const scan = (value) => {
    if (Array.isArray(value)) return value.some(scan);
    if (value !== null && typeof value === 'object')
      return Object.entries(value).some(
        ([key, nested]) => key === 'notRun' || scan(nested),
      );
    return false;
  };
  assert.equal(scan(body), false);
  assert.equal(JSON.stringify(body).includes('notRun'), false);
});

test('S5-B6 a hidden or unknown job answers 404 and opens no file', async () => {
  await seed({
    users: [userOf('u1', 1)],
    status: 'failed',
    results: resultsOf([['u1', 'succeeded']]),
  });
  headerRows = [];
  const answer = await get(ROUTE);
  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
  assert.deepEqual(trace, ['customer', 'header']);
  assert.deepEqual(opened, []);

  // A job of another type answers an empty page.
  await seed({ users: [], type: 'userAttributeUpdate' });
  const empty = await read();
  assert.deepEqual(empty, {
    view: 'all',
    page: 0,
    pageCount: 1,
    total: 0,
    rows: [],
    totals: { users: NO_ROWS, changes: NO_ROWS },
  });
});

test('S5-B6 the states before and after the split show every user', async () => {
  const users = [userOf('u1', 1), userOf('u2', 2)];
  const items = users.map(itemOf);

  // Before the split: no batch rows, so the items come from jobConfig and each user is Pending.
  await seed({ users, status: 'running', batches: [] });
  let page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [
      ['u1', 'pending'],
      ['u2', 'pending'],
    ],
  );
  assert.equal(page.total, 3);
  assert.deepEqual(page.totals.users, { ...NO_ROWS, all: 2, pending: 2 });
  assert.deepEqual(page.totals.changes, { ...NO_ROWS, all: 3, pending: 3 });
  assert.ok(
    opened.some((path) => path === jobConfigPath(headerRows[0].job_id)),
  );

  // A refused start writes results.json alone: each user is Failed with the permission text.
  const refusedUsers = [userOf('u1', 1), userOf('u2', 1)];
  await seed({
    users: refusedUsers,
    status: 'failed',
    batches: [],
  });
  await store.writeJson(
    resultsPath(headerRows[0].job_id, headerRows[0].execution_id),
    {
      jobId: headerRows[0].job_id,
      executionId: headerRows[0].execution_id,
      status: 'failed',
      success: [],
      failure: [
        { u1: { error: 'permission-changed' } },
        { u2: { error: 'permission-changed' } },
      ],
    },
    MAX_BYTES,
  );
  page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome, row.failureText]),
    [
      ['u1', 'failed', userAccountFailureText('permission-changed')],
      ['u2', 'failed', userAccountFailureText('permission-changed')],
    ],
  );

  // A running job with one clean ended read-back and one open read-back reads the Unknown user
  // of the open read-back as Pending.
  const runningUsers = [userOf('u1', 1), userOf('u2', 1), userOf('u3', 1)];
  const runningItems = [
    {
      [runningUsers[0].userId]: {
        row: 2,
        primaryEmail: 'u1@example.org',
        changes: [changeAt(0)],
      },
    },
    {
      [runningUsers[1].userId]: {
        row: 3,
        primaryEmail: 'u2@example.org',
        changes: [changeAt(0)],
      },
    },
    {
      [runningUsers[2].userId]: {
        row: 4,
        primaryEmail: 'u3@example.org',
        changes: [changeAt(0)],
      },
    },
  ];
  const executionId = randomUUID();
  const jobId = randomUUID();
  await store.writeJson(
    importUsersPath(jobId),
    { version: 1, notRun: 0, users: runningUsers },
    MAX_BYTES,
  );
  batchRows = [
    {
      step_name: 'updateApiData',
      batch: 0,
      status: 'succeeded',
      item_count: 1,
      success_count: 1,
      failure_count: 0,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
    {
      step_name: 'updateApiData',
      batch: 1,
      status: 'succeeded',
      item_count: 2,
      success_count: 1,
      failure_count: 1,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
    {
      step_name: 'verifyApiData',
      batch: 0,
      status: 'succeeded',
      item_count: 1,
      success_count: 1,
      failure_count: 0,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
    {
      step_name: 'verifyApiData',
      batch: 1,
      status: 'running',
      item_count: 2,
      success_count: 0,
      failure_count: 0,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
  ];
  await store.writeJson(
    batchPath(jobId, executionId, 'updateApiData', 0),
    { batch: 0, users: [runningItems[0]] },
    MAX_BYTES,
  );
  await store.writeJson(
    batchPath(jobId, executionId, 'updateApiData', 1),
    { batch: 1, users: [runningItems[1], runningItems[2]] },
    MAX_BYTES,
  );
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'updateApiData', 1),
    {
      success: [{ u2: { outcome: 'succeeded' } }],
      failure: [{ u3: { error: 'unknown', fallback: 'network-failure' } }],
    },
    MAX_BYTES,
  );
  headerRows = [
    {
      job_id: jobId,
      display_id: 'CHG-001',
      type: 'userImportApply',
      target_count: 3,
      execution_id: executionId,
      execution_status: 'running',
      execution_finished_at: null,
    },
  ];
  page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [
      ['u1', 'succeeded'],
      ['u2', 'succeeded'],
      ['u3', 'pending'],
    ],
  );
  assert.equal(page.totals.users.pending, 1);
  assert.equal(page.totals.changes.pending, 1);
  assert.ok(
    opened.every((path) => !path.endsWith('jobConfig.json')),
    'a job with batch rows reads no jobConfig.json',
  );

  // A cancelled job shows every user from results.json.
  await seed({
    users,
    status: 'cancelled',
    results: resultsOf([
      ['u1', 'cancelled'],
      ['u2', 'cancelled'],
    ]),
  });
  page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome, row.failureText]),
    [
      ['u1', 'cancelled', null],
      ['u2', 'cancelled', null],
    ],
  );
  assert.deepEqual(page.totals.users, { ...NO_ROWS, all: 2, cancelled: 2 });
  const noFailed = await read(`${ROUTE}?view=failed`);
  assert.deepEqual(noFailed.rows, []);
  assert.equal(noFailed.total, 0);

  // An ended job with a batch without a result file shows every user from results.json.
  const endedJobId = randomUUID();
  const endedExecutionId = randomUUID();
  await store.writeJson(
    importUsersPath(endedJobId),
    { version: 1, notRun: 0, users },
    MAX_BYTES,
  );
  await store.writeJson(
    batchPath(endedJobId, endedExecutionId, 'updateApiData', 0),
    { batch: 0, users: items },
    MAX_BYTES,
  );
  await store.writeJson(
    resultsPath(endedJobId, endedExecutionId),
    {
      jobId: endedJobId,
      executionId: endedExecutionId,
      status: 'failed',
      ...resultsOf([
        ['u1', 'succeeded'],
        ['u2', 'failed'],
      ]),
    },
    MAX_BYTES,
  );
  batchRows = [
    {
      step_name: 'updateApiData',
      batch: 0,
      status: 'failed',
      item_count: 2,
      success_count: 1,
      failure_count: 1,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
  ];
  headerRows = [
    {
      job_id: endedJobId,
      display_id: 'CHG-001',
      type: 'userImportApply',
      target_count: 2,
      execution_id: endedExecutionId,
      execution_status: 'failed',
      execution_finished_at: new Date().toISOString(),
    },
  ];
  page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [
      ['u1', 'succeeded'],
      ['u2', 'failed'],
    ],
  );
  assert.deepEqual(page.totals.users, {
    ...NO_ROWS,
    all: 2,
    succeeded: 1,
    failed: 1,
  });
});

test('S5-B6 the failed view holds Failed and Unknown users', async () => {
  const users = [
    userOf('u1', 1),
    userOf('u2', 1),
    userOf('u3', 1),
    userOf('u4', 1),
  ];
  await seed({
    users,
    status: 'failed',
    results: resultsOf([
      ['u1', 'failed'],
      ['u2', 'unknown'],
      ['u3', 'succeeded'],
      ['u4', 'cancelled'],
    ]),
  });
  const page = await read(`${ROUTE}?view=failed`);
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [
      ['u1', 'failed'],
      ['u2', 'unknown'],
    ],
  );
  assert.equal(page.total, 2);
  assert.equal(page.totals.users.failed, 1);
  assert.equal(page.totals.users.unknown, 1);
  assert.equal(page.totals.users.succeeded, 1);
  assert.equal(page.totals.users.cancelled, 1);
  assert.equal(page.totals.users.skipped, 0);
  assert.equal(page.totals.users.pending, 0);
  assert.equal(page.totals.changes.failed, 1);
  assert.equal(page.totals.changes.unknown, 1);
  assert.equal(page.totals.changes.cancelled, 1);
});

test('S5-B6 an open read-back reads Pending', async () => {
  const users = [userOf('u1', 1), userOf('u2', 1)];
  const items = users.map(itemOf);
  await seed({
    users,
    status: 'running',
    batches: [
      {
        step_name: 'updateApiData',
        batch: 0,
        status: 'succeeded',
        item_count: 2,
        success_count: 1,
        failure_count: 1,
        skipped_count: 0,
        cancelled_count: 0,
        unknown_count: 0,
        expired_count: 0,
      },
      {
        step_name: 'verifyApiData',
        batch: 0,
        status: 'running',
        item_count: 2,
        success_count: 0,
        failure_count: 0,
        skipped_count: 0,
        cancelled_count: 0,
        unknown_count: 0,
        expired_count: 0,
      },
    ],
    batchFiles: [{ batch: 0, users: items }],
    batchResults: [
      {
        success: [{ u1: { outcome: 'succeeded' } }],
        failure: [{ u2: { error: 'unknown', fallback: 'network-failure' } }],
      },
    ],
  });
  const page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [
      ['u1', 'succeeded'],
      ['u2', 'pending'],
    ],
  );
  assert.equal(page.totals.users.pending, 1);
  assert.equal(page.totals.users.unknown, 0);
  assert.equal(page.totals.changes.pending, 1);
});

test('S5-B6 a job with batch rows reads no jobConfig.json', async () => {
  const users = [userOf('u1', 1)];
  const jobId = randomUUID();
  const executionId = randomUUID();
  await store.writeJson(
    importUsersPath(jobId),
    { version: 1, notRun: 0, users },
    MAX_BYTES,
  );
  await store.writeJson(
    batchPath(jobId, executionId, 'updateApiData', 0),
    { batch: 0, users: users.map(itemOf) },
    MAX_BYTES,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    {
      jobId,
      executionId,
      status: 'completed',
      ...resultsOf([['u1', 'succeeded']]),
    },
    MAX_BYTES,
  );
  batchRows = [
    {
      step_name: 'updateApiData',
      batch: 0,
      status: 'succeeded',
      item_count: 1,
      success_count: 1,
      failure_count: 0,
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    },
  ];
  headerRows = [
    {
      job_id: jobId,
      display_id: 'CHG-001',
      type: 'userImportApply',
      target_count: 1,
      execution_id: executionId,
      execution_status: 'completed',
      execution_finished_at: new Date().toISOString(),
    },
  ];
  const page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome]),
    [['u1', 'succeeded']],
  );
  assert.ok(
    opened.every((path) => !path.endsWith('jobConfig.json')),
    `opened ${opened.join(', ')}`,
  );
});

test('S5-B6 a user without an entry in results.json answers 503', async () => {
  const users = [userOf('u1', 1), userOf('u2', 1)];
  await seed({
    users,
    status: 'failed',
    results: resultsOf([['u1', 'succeeded']]),
  });
  const answer = await get(ROUTE);
  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
});

test('S5-B6 importUsers.json in another order than the job items answers 503', async () => {
  const users = [userOf('u1', 1), userOf('u2', 1)];
  const jobId = randomUUID();
  const executionId = randomUUID();
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userImportApply',
      jobId,
      customerId: CUSTOMER,
      batchSize: 250,
      correlationId: randomUUID(),
      options: { roundSize: 250, fields: [] },
      data: { users: users.map(itemOf) },
    },
    MAX_BYTES,
  );
  await store.writeJson(
    importUsersPath(jobId),
    { version: 1, notRun: 0, users: [users[1], users[0]] },
    MAX_BYTES,
  );
  batchRows = [];
  headerRows = [
    {
      job_id: jobId,
      display_id: 'CHG-001',
      type: 'userImportApply',
      target_count: 2,
      execution_id: null,
      execution_status: null,
      execution_finished_at: null,
    },
  ];
  const answer = await get(ROUTE);
  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });

  // A missing importUsers.json is a fault too, never a fallback to jobConfig.json.
  await rm(join(root, 'jobs', importUsersPath(jobId)), { force: true });
  const missing = await get(ROUTE);
  assert.equal(missing.status, 503);
  assert.deepEqual(missing.body, { reason: 'job-store-unavailable' });
  assert.ok(opened.some((path) => path === importUsersPath(jobId)));
  assert.ok(
    opened.every((path) => !path.endsWith('jobConfig.json')),
    opened.join(', '),
  );
});

test('S5-B6 a wrong count in importUsers.json answers 503', async () => {
  const users = [userOf('u1', 1), userOf('u2', 1)];
  const jobId = randomUUID();
  const executionId = randomUUID();
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userImportApply',
      jobId,
      customerId: CUSTOMER,
      batchSize: 250,
      correlationId: randomUUID(),
      options: { roundSize: 250, fields: [] },
      data: { users: users.map(itemOf) },
    },
    MAX_BYTES,
  );
  await store.writeJson(
    importUsersPath(jobId),
    {
      version: 1,
      notRun: 0,
      users: [{ ...users[0], changes: 2 }, users[1]],
    },
    MAX_BYTES,
  );
  batchRows = [];
  headerRows = [
    {
      job_id: jobId,
      display_id: 'CHG-001',
      type: 'userImportApply',
      target_count: 2,
      execution_id: null,
      execution_status: null,
      execution_finished_at: null,
    },
  ];
  const answer = await get(ROUTE);
  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
});

test('S5-B8 rows currentValue holds no Google type and a stored value that breaks a rule does not throw', async () => {
  const users = [userOf('u1', 2)];
  const longList = Array.from({ length: 151 }, (_, index) => ({
    value: `v-${index}`,
    type: 'work',
    customType: 'club',
  }));
  const item = {
    u1: {
      row: 2,
      primaryEmail: 'u1@example.org',
      changes: [
        {
          type: 'attribute',
          attribute: 'attr:School.Field1',
          label: 'Field 1',
          currentValue: [{ value: 'kept-a', type: 'home', customType: 'club' }],
          newValue: 'new-a',
        },
        {
          type: 'attribute',
          attribute: 'attr:School.Field2',
          label: 'Field 2',
          currentValue: longList,
          newValue: 'new-b',
        },
      ],
    },
  };
  await seed({ users, itemsOverride: [item] });
  const answer = await read(ROUTE);
  assert.equal(answer.rows.length, 1);
  const changes = answer.rows[0].changes;
  assert.ok(isDeepStrictEqual(changes[0].currentValue, ['kept-a']));
  assert.equal(changes[0].newValue, 'new-a');
  assert.equal(changes[1].currentValue.length, 151);
  assert.equal(changes[1].currentValue[150], 'v-150');
  assert.equal(changes[1].newValue, 'new-b');
});
