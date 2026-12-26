import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { userAccountFailureText } from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';

/**
 * The result rows of an account job (S4 design sections 2 and 10). The harness compiles the API
 * TypeScript and serves the real Jobs controller, as `jobs-attribute-rows-route.test.mjs` does. No
 * route starts an account job yet, so each test writes the job row and the job files.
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
const ROUTE = '/api/jobs/UAC-001/account-rows';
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
let storeFails = false;
/** The header rows of the next answer. An empty list is a hidden, a removed, or an unknown job. */
let headerRows = [];
/** The reads of one request, in order: each SQL statement and each opened job store. */
let trace = [];
/** The answer of `cc.read_user_password_reset_job`. */
let passwordReset = null;

/** The four statements that the route runs. Another one, such as a `cc.users` read, is a fault. */
const query = async (text) => {
  if (text.includes('cc.job_reader')) {
    trace.push('customer');
    return { rows: [{ customer_id: CUSTOMER }] };
  }
  if (text.includes('j.display_id=$4')) {
    trace.push('header');
    return { rows: headerRows };
  }
  if (
    text === 'SELECT cc.read_user_password_reset_job($1,$2,$3,$4) AS result'
  ) {
    trace.push('reset');
    return { rows: [{ result: passwordReset }] };
  }
  if (text.includes('FROM cc.job_execution_steps s')) return { rows: [] };
  throw new Error(`Unexpected statement: ${text}`);
};

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'jobs-account-rows-route-'));
  store = await createJobFileStore({ location: root });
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
        if (storeFails) throw new Error(`No store at ${root}`);
        return store;
      },
    },
  );
  class AccountRowsModule {}
  Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: {} },
      { provide: AuthService, useValue: {} },
    ],
  })(AccountRowsModule);
  const moduleRef = await Test.createTestingModule({
    imports: [AccountRowsModule],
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
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
};
const read = async (path = ROUTE) => {
  const answer = await get(path);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};

const observedAt = new Date().toISOString();
/** One entry of each outcome, as `worker/src/user-write-steps.ts` and `job-steps.ts` write it. */
const ENTRIES = {
  succeeded: {
    outcome: 'succeeded',
    observedAt,
    googleStatus: 200,
    verifiedBy: 'write-response',
    observed: { suspended: true },
  },
  failed: {
    outcome: 'failed',
    error: 'not-found',
    observedAt,
    googleStatus: 404,
    googleReason: 'notFound',
  },
  unknown: {
    outcome: 'unknown',
    error: 'unknown',
    fallback: 'network-failure',
    observedAt,
  },
  skipped: { error: 'skipped', reason: 'permission-changed' },
  // The worker stops this user before its request leaves, and it writes the outcome `failed`.
  cancelled: { outcome: 'failed', error: 'cancelled', observedAt },
};
const PERMISSION_CHANGED =
  'The permission for this action changed before this user was changed.';
const TEXTS = {
  succeeded: null,
  failed: 'Google could not find this user.',
  unknown: 'The network failed before Google answered.',
  skipped: PERMISSION_CHANGED,
  cancelled: null,
};

/** One result file from a list of `[userId, entry]`. A word names an entry of `ENTRIES`. */
const fileOf = (list) => {
  const file = { success: [], failure: [] };
  for (const [userId, value] of list)
    file[value === 'succeeded' ? 'success' : 'failure'].push({
      [userId]: typeof value === 'string' ? ENTRIES[value] : value,
    });
  return file;
};
const item = (userId, values = {}) => ({
  [userId]: {
    primaryEmail: `${userId}@example.org`,
    action: 'suspend',
    before: false,
    after: true,
    ...values,
  },
});
const recordedOf = (name) => ({ name, orgUnitPath: '/Schools/A' });

/**
 * Write the files of one account job and arrange its header. `status` null is a job without an
 * execution. `results` is `results.json`, and `update` and `verify` are the batch files of the two
 * steps, by batch.
 */
async function seed({
  users = [item('u1')],
  recorded = {},
  config = {},
  batchSize = 500,
  status = 'running',
  results,
  update = [],
  verify = [],
}) {
  const jobId = randomUUID();
  const executionId = randomUUID();
  if (config !== null)
    await store.writeJson(
      jobConfigPath(jobId),
      {
        type: 'userAccountAction',
        jobId,
        batchSize,
        data: { users, recorded },
        ...config,
      },
      MAX_BYTES,
    );
  if (results !== undefined)
    await store.writeJson(
      resultsPath(jobId, executionId),
      { jobId, executionId, status, ...results },
      MAX_BYTES,
    );
  for (const [step, files] of [
    ['updateApiData', update],
    ['verifyApiData', verify],
  ])
    for (const [batch, file] of files.entries())
      if (file !== null)
        await store.writeJson(
          batchResultsPath(jobId, executionId, step, batch),
          file,
          MAX_BYTES,
        );
  headerRows = [
    {
      job_id: jobId,
      display_id: 'UAC-001',
      type: 'userAccountAction',
      target_count: users.length,
      execution_id: status === null ? null : executionId,
      execution_status: status,
    },
  ];
}

const outcomesOf = (page) => page.rows.map((row) => [row.userId, row.outcome]);

test('a mixed terminal job shows the five outcomes, the texts, the recorded names, and the seven totals', async () => {
  const outcomes = ['succeeded', 'failed', 'unknown', 'skipped', 'cancelled'];
  await seed({
    users: outcomes.map((outcome) => item(outcome)),
    // The last user holds no recorded entry.
    recorded: Object.fromEntries(
      outcomes
        .slice(0, 4)
        .map((outcome) => [outcome, recordedOf(`Example ${outcome}`)]),
    ),
    status: 'needs-review',
    results: fileOf(outcomes.map((outcome) => [outcome, outcome])),
  });
  const rows = outcomes.map((outcome, index) => ({
    operation: index + 1,
    userId: outcome,
    userName: outcome === 'cancelled' ? null : `Example ${outcome}`,
    primaryEmail: `${outcome}@example.org`,
    currentValue: false,
    newValue: true,
    outcome,
    failureText: TEXTS[outcome],
  }));
  const totals = {
    all: 5,
    succeeded: 1,
    failed: 1,
    unknown: 1,
    skipped: 1,
    cancelled: 1,
    pending: 0,
  };

  assert.deepEqual(await read(), { rows, totals, nextCursor: null });
  assert.deepEqual(trace, ['customer', 'header', 'file']);
  // Unknown, Skipped, and Cancelled stay in All.
  assert.deepEqual(await read(`${ROUTE}?view=failed`), {
    rows: [rows[1]],
    totals,
    nextCursor: null,
  });
});

test('each of the five actions shows its value shape', async () => {
  for (const [action, before, after] of [
    ['suspend', false, true],
    ['reactivate', true, false],
    ['move-org-unit', '/Schools/A', '/Schools/B'],
    ['sign-out', null, null],
    ['require-password-change', null, null],
  ]) {
    await seed({ users: [item('u1', { action, before, after })] });
    const [row] = (await read()).rows;
    assert.deepEqual([row.currentValue, row.newValue], [before, after], action);
  }
});

test('a Failed user shows the text of its code, else the Google reason, and an Unknown user the text of its fallback', async () => {
  const cases = [
    ['account-protected', { error: 'account-protected', outcome: 'failed' }],
    ['no-text', { error: 'other-code', googleReason: 'Example reason' }],
    ['no-reason', { error: 'other-code' }],
    [
      'lost-answer',
      { error: 'unknown', outcome: 'unknown', fallback: 'invalid-response' },
    ],
    [
      'no-fallback-text',
      { error: 'unknown', fallback: 'other-code', googleReason: 'Not shown' },
    ],
    // The worker writes this entry for a user that no round answered.
    ['no-fallback', { error: 'unknown' }],
  ];
  await seed({
    users: cases.map(([userId]) => item(userId)),
    status: 'needs-review',
    results: fileOf(cases),
  });
  assert.deepEqual(
    (await read()).rows.map((row) => [row.outcome, row.failureText]),
    [
      ['failed', 'This account is protected.'],
      ['failed', 'Example reason'],
      ['failed', null],
      ['unknown', 'Campus Commander could not confirm this change in Google.'],
      ['unknown', null],
      ['unknown', null],
    ],
  );
});

test('a job without an execution and a running job without a result file show each user as Pending', async () => {
  for (const status of [null, 'queued', 'running']) {
    await seed({ users: [item('u1'), item('u2')], status });
    const page = await read();
    assert.deepEqual(outcomesOf(page), [
      ['u1', 'pending'],
      ['u2', 'pending'],
    ]);
    assert.deepEqual(page.totals, { ...NO_ROWS, all: 2, pending: 2 });
    assert.deepEqual((await read(`${ROUTE}?view=failed`)).rows, []);
  }
});

test('a running job reads the newest file of each batch, and an open read-back stays Pending', async () => {
  await seed({
    users: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map((userId) => item(userId)),
    batchSize: 2,
    update: [
      fileOf([
        ['u1', 'unknown'],
        ['u2', 'unknown'],
      ]),
      fileOf([
        ['u3', 'unknown'],
        ['u4', 'failed'],
      ]),
    ],
    // The read-back of batch 0 ended. It settled one user, and it proved nothing for the other.
    verify: [
      fileOf([
        ['u1', 'unknown'],
        ['u2', 'succeeded'],
      ]),
    ],
  });
  const page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome, row.failureText]),
    [
      ['u1', 'unknown', TEXTS.unknown],
      ['u2', 'succeeded', null],
      ['u3', 'pending', null],
      ['u4', 'failed', TEXTS.failed],
      ['u5', 'pending', null],
      ['u6', 'pending', null],
    ],
  );
  assert.deepEqual(page.totals, {
    ...NO_ROWS,
    all: 6,
    succeeded: 1,
    failed: 1,
    unknown: 1,
    pending: 3,
  });
});

test('a job that was refused at its start shows each user as Failed', async () => {
  // The worker writes `results.json` alone, and no batch file (`refusedBegin` in job-steps.ts).
  await seed({
    users: [item('u1'), item('u2')],
    status: 'failed',
    results: {
      ...fileOf([
        ['u1', { error: 'permission-changed' }],
        ['u2', { error: 'permission-changed' }],
      ]),
      failureCode: 'permission-changed',
    },
  });
  const page = await read();
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome, row.failureText]),
    [
      ['u1', 'failed', PERMISSION_CHANGED],
      ['u2', 'failed', PERMISSION_CHANGED],
    ],
  );
  assert.deepEqual(page.totals, { ...NO_ROWS, all: 2, failed: 2 });
});

test('a terminal job reads results.json and no batch file', async () => {
  // The write step stopped, so the second batch holds no file and `results.json` settles its user.
  const update = [fileOf([['u1', 'unknown']])];
  const users = [item('u1'), item('u2')];
  await seed({
    users,
    batchSize: 1,
    status: 'failed',
    update,
    results: fileOf([
      ['u1', 'succeeded'],
      ['u2', { error: 'interrupted' }],
    ]),
  });
  assert.deepEqual(outcomesOf(await read()), [
    ['u1', 'succeeded'],
    ['u2', 'failed'],
  ]);
});

test('2,500 users in three batches page once in both views, with equal totals on each page', async () => {
  // Each outcome holds another count, so no total can stand in for another one.
  const cycle = Object.keys(ENTRIES).flatMap((outcome, index) =>
    Array(5 - index).fill(outcome),
  );
  const list = Array.from({ length: 2500 }, (_, index) => [
    `user-${index + 1}`,
    cycle[index % cycle.length],
  ]);
  const files = [0, 1000, 2000].map((start) =>
    fileOf(list.slice(start, start + 1000)),
  );
  await seed({
    users: list.map(([userId]) => item(userId)),
    batchSize: 1000,
    verify: files.slice(0, 2),
    update: [null, null, files[2]],
  });
  // The read-back of the last batch is open, so its Unknown users still read Pending.
  const rows = list.map(([userId, outcome], index) => [
    index + 1,
    userId,
    index >= 2000 && outcome === 'unknown' ? 'pending' : outcome,
  ]);
  const totals = { ...NO_ROWS, all: 2500 };
  for (const [, , outcome] of rows) totals[outcome] += 1;
  assert.equal(new Set(Object.values(totals)).size, 7);
  for (const view of ['all', 'failed']) {
    const expected = rows.filter(
      ([, , outcome]) => view === 'all' || outcome === 'failed',
    );
    for (const limit of [1000, 1]) {
      const seen = [];
      let pages = 0;
      let cursor = null;
      do {
        const page = await read(
          `${ROUTE}?view=${view}&limit=${limit}${cursor === null ? '' : `&cursor=${cursor}`}`,
        );
        assert.deepEqual(page.totals, totals);
        seen.push(
          ...page.rows.map((row) => [row.operation, row.userId, row.outcome]),
        );
        pages += 1;
        cursor = page.nextCursor;
      } while (cursor !== null);
      assert.deepEqual(seen, expected, `${view} in pages of ${limit}`);
      assert.equal(pages, Math.ceil(expected.length / limit));
    }
  }

  const pageOf = async (cursor) =>
    (await read(`${ROUTE}?limit=1&cursor=${cursor}`)).rows.map(
      (row) => row.operation,
    );
  assert.deepEqual(await pageOf(0), [1]);
  assert.deepEqual(await pageOf(2499), [2500]);
  assert.deepEqual(await pageOf(2500), []);
  assert.deepEqual(await pageOf(2501), []);
  assert.equal((await read()).rows.length, 100, 'the default limit');
});

test('each file fault answers 503 without a file path', async () => {
  const users = [item('u1'), item('u2')];
  const results = fileOf([
    ['u1', 'succeeded'],
    ['u2', 'failed'],
  ]);
  const terminal = { users, status: 'completed-with-errors', results };
  const faults = {
    'a missing job file': { users, config: null },
    'a job file without a user list': { config: { data: {} } },
    'a job file without a batch size': { users, batchSize: 0 },
    'an item whose values do not fit its action': {
      users: [item('u1', { before: '/Schools/A', after: '/Schools/B' })],
    },
    'an item of two users': { users: [{ ...item('u1'), ...item('u2') }] },
    'a malformed recorded entry': { users, recorded: { u1: { name: 7 } } },
    // The batch files are present, and no terminal answer takes them.
    'a terminal job without results.json': {
      ...terminal,
      results: undefined,
      update: [results],
      verify: [results],
    },
    'results.json of another job': {
      ...terminal,
      results: { ...results, jobId: randomUUID() },
    },
    'results.json of another execution': {
      ...terminal,
      results: { ...results, executionId: randomUUID() },
    },
    'a user with two failure entries': {
      ...terminal,
      results: fileOf([
        ['u1', 'succeeded'],
        ['u2', 'failed'],
        ['u2', 'failed'],
      ]),
    },
    'a user with a success and a failure entry': {
      ...terminal,
      results: fileOf([
        ['u1', 'succeeded'],
        ['u2', 'succeeded'],
        ['u2', 'failed'],
      ]),
    },
    'a user without an entry': {
      ...terminal,
      results: fileOf([['u1', 'succeeded']]),
    },
    'a failure entry without a code': {
      ...terminal,
      results: fileOf([
        ['u1', 'succeeded'],
        ['u2', { outcome: 'succeeded' }],
      ]),
    },
    'a failure entry with an empty code': {
      ...terminal,
      results: fileOf([
        ['u1', 'succeeded'],
        ['u2', { error: '' }],
      ]),
    },
    'a malformed batch file': { users, verify: [{ success: [] }] },
    'a batch file without one of its users': {
      users,
      update: [fileOf([['u1', 'succeeded']])],
    },
    'a batch file that repeats a user': {
      users,
      verify: [
        fileOf([
          ['u1', 'failed'],
          ['u1', 'unknown'],
          ['u2', 'failed'],
        ]),
      ],
    },
  };
  for (const [name, files] of Object.entries(faults)) {
    await seed(files);
    const answer = await get(ROUTE);
    assert.equal(answer.status, 503, name);
    assert.deepEqual(answer.body, { reason: 'job-store-unavailable' }, name);
  }
  // The same job without a fault answers its rows.
  await seed(terminal);
  assert.equal((await read()).rows.length, 2);
  storeFails = true;
  try {
    const answer = await get(ROUTE);
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
  } finally {
    storeFails = false;
  }
});

test('another key, value, or cursor answers 400 before a read', async () => {
  await seed({});
  for (const search of [
    'view=some',
    'view=',
    'view=all&view=failed',
    'limit=0',
    'limit=1001',
    'limit=ten',
    'limit=1&limit=2',
    'attention=true',
  ]) {
    const answer = await get(`${ROUTE}?${search}`);
    assert.equal(answer.status, 400, search);
    assert.equal(answer.body.code, 'invalid-request', search);
    assert.deepEqual(trace, [], search);
  }
  for (const cursor of [
    '',
    'one',
    '1:Grade',
    '-1',
    '%2B1',
    '1.5',
    '0x1',
    '1'.repeat(30),
    '1&cursor=2',
  ]) {
    const answer = await get(`${ROUTE}?cursor=${cursor}`);
    assert.equal(answer.status, 400, cursor);
    assert.deepEqual(answer.body, { reason: 'invalid-cursor' }, cursor);
    assert.deepEqual(trace, [], cursor);
  }
  assert.equal((await get('/api/jobs/UAC-1/account-rows')).status, 400);
  assert.deepEqual(trace, []);
});

test('a job outside the view answers 404 and opens no file', async () => {
  await seed({});
  headerRows = [];
  const answer = await get(ROUTE);
  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
  assert.deepEqual(trace, ['customer', 'header']);
});

test('a job of each other type answers the empty page and opens no file', async () => {
  const empty = { rows: [], totals: NO_ROWS, nextCursor: null };
  for (const type of [null, 'deviceUpdate', 'userAttributeUpdate']) {
    await seed({});
    headerRows[0].type = type;
    assert.deepEqual(await read(), empty, type);
    assert.deepEqual(trace, ['customer', 'header'], type);
  }
  // The value rows route knows the value type alone.
  await seed({});
  assert.deepEqual(await read('/api/jobs/UAC-001/attribute-rows'), {
    rows: [],
    totals: { all: 0, failed: 0 },
    nextCursor: null,
  });
  assert.deepEqual(trace, ['customer', 'header']);
});

test('a password reset answers its one row from the database and opens no file', async () => {
  const user = {
    userId: 'u1',
    userName: 'Example User',
    primaryEmail: 'u1@example.org',
  };
  const unconfirmed = 'Google did not confirm the new password.';
  const rowOf = async (stored, search = '') => {
    await seed({ config: null });
    headerRows[0].type = 'userPasswordReset';
    passwordReset = stored;
    const page = await read(`${ROUTE}${search}`);
    assert.deepEqual(trace, ['customer', 'header', 'reset']);
    return page;
  };
  for (const [outcome, reason, shown, failureText] of [
    ['running', null, 'pending', null],
    ['done', null, 'succeeded', null],
    [
      'failed',
      'interrupted',
      'failed',
      'Campus Commander stopped before it sent the new password.',
    ],
    [
      'failed',
      'account-protected',
      'failed',
      userAccountFailureText('account-protected'),
    ],
    [
      'unknown',
      'interrupted',
      'unknown',
      'Campus Commander stopped before it recorded the result.',
    ],
    ['failed', 'request-failed', 'failed', 'Google refused the change.'],
    ['unknown', 'request-failed', 'unknown', unconfirmed],
    ['unknown', 'permission-denied', 'unknown', unconfirmed],
    ['unknown', 'quota', 'unknown', unconfirmed],
  ]) {
    const stored = { ...user, outcome, reason };
    const row = {
      operation: 1,
      ...user,
      currentValue: null,
      newValue: null,
      outcome: shown,
      failureText,
    };
    const totals = { ...NO_ROWS, all: 1, [shown]: 1 };
    assert.deepEqual(await rowOf(stored), {
      rows: [row],
      totals,
      nextCursor: null,
    });
    assert.deepEqual(await rowOf(stored, '?view=failed'), {
      rows: shown === 'failed' ? [row] : [],
      totals,
      nextCursor: null,
    });
  }
  // A user without a cached name keeps the row.
  const { rows } = await rowOf({
    ...user,
    userName: null,
    outcome: 'done',
    reason: null,
  });
  assert.equal(rows[0].userName, null);
  // The database hides the job, or its answer has another shape.
  for (const [stored, status, reason] of [
    [null, 404, 'job-not-found'],
    [
      { ...user, outcome: 'succeeded', reason: null },
      503,
      'job-store-unavailable',
    ],
  ]) {
    passwordReset = stored;
    const answer = await get(ROUTE);
    assert.deepEqual([answer.status, answer.body], [status, { reason }]);
    assert.deepEqual(trace, ['customer', 'header', 'reset']);
  }
});

test('a user ID that names an object member shows its own values alone', async () => {
  await seed({
    users: [item('constructor'), item('u2')],
    recorded: { u2: recordedOf('Example User') },
    status: 'completed-with-errors',
    results: fileOf([
      ['u2', 'succeeded'],
      ['constructor', 'failed'],
    ]),
  });
  assert.deepEqual(
    (await read()).rows.map((row) => [row.userId, row.userName, row.outcome]),
    [
      ['constructor', null, 'failed'],
      ['u2', 'Example User', 'succeeded'],
    ],
  );
  // The item schema refuses `__proto__`, as the worker does before its first request.
  await seed({ users: [JSON.parse('{"__proto__":{"action":"suspend"}}')] });
  assert.equal((await get(ROUTE)).status, 503);
});
