import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import esbuild from 'esbuild';
import {
  ENTITY_INFLIGHT_SECONDS,
  accessOrgUnitsSchema,
  deviceOrgUnitTreeSchema,
} from '@campus/application-contracts';

/**
 * The tree half of the directory sync family (slice 7c1 Rulings 4 to 8).
 *
 * G9  the claim starts one job; a Refresh during the claim waits on the claimed job
 * G10 a start failure frees the claim and never fails a stale read
 * G11 the wait is bounded by its deadline with a fake clock, and reads after 250 ms then
 *     every 1,500 ms
 * The SQL read derives `hierarchy.failure` from the latest failed execution after the read time.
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

let module;
let AccessService;
let DeviceOrgUnitTreeRoute;
let JOB_WORKFLOWS;
before(async () => {
  module = await import('../../app/jobs/directory-sync.ts');
  ({ AccessService } = await import('../../app/access/access.service.ts'));
  ({ DeviceOrgUnitTreeRoute } = await import(
    '../../app/devices/device-org-unit-tree.ts'
  ));
  ({ JOB_WORKFLOWS } = await import('../../app/jobs/job-workflows.ts'));
});

const CUSTOMER = 'C0123456';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const CORRELATION = '33333333-3333-4333-8333-333333333333';
const JOB = '44444444-4444-4444-8444-444444444444';
const SESSION = { identity: { id: ACTOR, permissionVersion: 3 } };

function cacheDouble({ events = [], initial = {} } = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    reserveCalls: [],
    releaseCalls: [],
    async reserve(key, token, seconds) {
      events.push('reserve');
      this.reserveCalls.push({ key, token, seconds });
      if (values.has(key)) return false;
      values.set(key, token);
      return true;
    },
    async reserveOrOwner(key, token, seconds) {
      events.push('reserve');
      this.reserveCalls.push({ key, token, seconds });
      if (values.has(key))
        return { reserved: false, owner: String(values.get(key)) };
      values.set(key, token);
      return { reserved: true, owner: null };
    },
    async replace(key, expected, value) {
      events.push('replace');
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      return true;
    },
    async release(key, expected) {
      events.push('release');
      this.releaseCalls.push({ key, expected });
      if (values.get(key) !== expected) return false;
      values.delete(key);
      return true;
    },
    async get(key) {
      events.push('get');
      return values.get(key) ?? null;
    },
  };
}

function jobStartDouble(answer = { jobId: JOB, displayId: 'REF-001' }) {
  const calls = [];
  return {
    calls,
    async start(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      if (typeof answer === 'function') return answer(input);
      return answer;
    },
  };
}

/** A database double whose execution reads answer from one queue per job. */
function databaseDouble({
  events = [],
  executions = [],
  treeRows = [],
  failureRows = [],
} = {}) {
  const queries = [];
  return {
    queries,
    connection: {
      async query(text, values = []) {
        queries.push({ text, values });
        events.push('query');
        if (text.includes('AS hierarchy')) {
          const row = treeRows.shift();
          return { rows: row === undefined ? [] : [row] };
        }
        if (text.includes('AS failure')) {
          const row = failureRows.shift();
          return { rows: row === undefined ? [] : [row] };
        }
        const next = executions.shift();
        if (next instanceof Error) throw next;
        return { rows: next === undefined ? [] : [next] };
      },
    },
  };
}

function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
    elapsedSince: (origin) => now - origin,
    get: () => now,
  };
}

test('a stale start reserves the claim, starts one orgUnitSync job, and stores its job ID', async () => {
  const events = [];
  const cache = cacheDouble({ events });
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  const job = await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(job, JOB);
  assert.deepEqual(jobStart.calls, [
    {
      session: SESSION,
      customerId: CUSTOMER,
      type: 'orgUnitSync',
      options: {},
      data: { orgUnits: [] },
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId: CORRELATION,
    },
  ]);
  assert.equal(
    cache.reserveCalls.filter(
      (call) => call.key === `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
    ).length,
    1,
  );
  assert.equal(
    cache.reserveCalls[0].key,
    `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
  );
  assert.equal(cache.reserveCalls[0].seconds, ENTITY_INFLIGHT_SECONDS);
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
  const instanceKey = module.directorySyncInstanceKey(
    'orgUnitSync',
    CUSTOMER,
    cache.reserveCalls[0].token.slice('starting:'.length),
  );
  assert.equal(cache.values.get(instanceKey), JOB);
  assert.deepEqual(events, ['reserve', 'reserve', 'replace']);
});

test('a second stale start during the claim starts nothing (G9)', async () => {
  const cache = cacheDouble();
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  const first = await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  const second = await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(first, JOB);
  assert.equal(second, JOB, 'the second call joins the claimed job ID');
  assert.equal(jobStart.calls.length, 1);
  assert.equal(
    cache.reserveCalls.filter(
      (call) => call.key === `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
    ).length,
    2,
  );
});

test('a stale start resolves the claimed instance job ID without a second start', async () => {
  const instance = '55555555-5555-4555-8555-555555555555';
  const cache = cacheDouble({
    initial: {
      [`cc:entity-inflight:orgUnitSync:${CUSTOMER}`]: `starting:${instance}`,
      [module.directorySyncInstanceKey('orgUnitSync', CUSTOMER, instance)]: JOB,
    },
  });
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  assert.equal(await sync.startStale(SESSION, CUSTOMER, CORRELATION), JOB);
  assert.equal(jobStart.calls.length, 0);
});

test('a start failure frees the claim and never fails a stale read (G10)', async () => {
  const cache = cacheDouble();
  const jobStart = jobStartDouble(new Error('kestra unavailable'));
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  const job = await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(job, null);
  assert.equal(
    cache.values.has(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    false,
  );
  assert.equal(cache.releaseCalls.length, 1);
});

test('a Refresh during a claim waits on the claimed job and starts no second job (G9)', async () => {
  const clock = fakeClock();
  const cache = cacheDouble({
    initial: { [`cc:entity-inflight:orgUnitSync:${CUSTOMER}`]: JOB },
  });
  const jobStart = jobStartDouble();
  const database = databaseDouble({
    executions: [{ status: 'completed', failure: null }],
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart,
    now: clock.now,
    sleep: clock.sleep,
  });
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(jobStart.calls.length, 0);
  assert.equal(
    cache.reserveCalls.filter(
      (call) => call.key === `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
    ).length,
    1,
  );
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.failure, null);
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.jobId, JOB);
  assert.equal(database.queries.length, 1);
  assert.deepEqual(database.queries[0].values, [JOB]);
  assert.equal(
    cache.values.has(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    false,
  );
});

test('a Refresh waits for a placeholder claim to publish the job ID without a second start', async () => {
  const key = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = cacheDouble();
  let releaseStart;
  const jobStart = {
    calls: [],
    start(input) {
      this.calls.push(input);
      return new Promise((resolve) => {
        releaseStart = () => resolve({ jobId: JOB, displayId: 'REF-001' });
      });
    },
  };
  let clockNow = 1_000_000;
  const sleep = async () => {
    clockNow += 1;
    await new Promise((resolve) => setImmediate(resolve));
  };
  const database = databaseDouble({
    executions: Array.from({ length: 200 }, () => ({
      status: 'completed',
      failure: null,
    })),
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart,
    now: () => clockNow,
    sleep,
  });
  const first = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const second = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jobStart.calls.length, 1);
  assert.match(cache.values.get(key), /^starting:/);
  releaseStart();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, 'completed');
  assert.equal(two.status, 'completed');
  assert.equal(two.jobId, JOB);
  assert.equal(jobStart.calls.length, 1);
});

test('a Refresh frees the claim and rethrows a refused start', async () => {
  const cache = cacheDouble();
  const refused = new Error('permission-changed');
  const jobStart = jobStartDouble(refused);
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  await assert.rejects(
    () => sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000),
    refused,
  );
  assert.equal(
    cache.values.has(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    false,
  );
  assert.equal(cache.releaseCalls.length, 1);
});

test('a Refresh answers within its deadline and leaves the job running (G11)', async () => {
  const clock = fakeClock();
  const cache = cacheDouble();
  const jobStart = jobStartDouble();
  const database = databaseDouble({
    executions: Array.from({ length: 100 }, () => ({
      status: 'running',
      failure: null,
    })),
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart,
    now: clock.now,
    sleep: clock.sleep,
  });
  const origin = clock.get();
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 10_000);
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.status, 'timeout');
  assert.equal(outcome.failure, 'network-failure');
  assert.equal(outcome.jobId, JOB);
  assert.ok(clock.elapsedSince(origin) <= 10_000);
  assert.ok(database.queries.length >= 2);
  assert.ok(
    database.queries.length <= Math.ceil(10_000 / 1_500) + 2,
    'the wait stops at the deadline',
  );
  // A job that keeps running keeps its claim.
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
  assert.equal(cache.releaseCalls.length, 0);
});

test('a Refresh releases the claim after its job ends (Ruling 6)', async () => {
  const clock = fakeClock();
  const cache = cacheDouble();
  const database = databaseDouble({
    executions: [
      { status: 'completed', failure: null },
      { status: 'completed', failure: null },
    ],
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart: jobStartDouble(),
    now: clock.now,
    sleep: clock.sleep,
  });
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.timedOut, false);
  assert.equal(
    cache.values.has(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    false,
  );
  assert.deepEqual(cache.releaseCalls, [
    { key: `cc:entity-inflight:orgUnitSync:${CUSTOMER}`, expected: JOB },
  ]);
  const ownerToken = cache.reserveCalls.find(
    (call) => call.key === `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
  ).token;
  assert.equal(
    cache.values.get(
      module.directorySyncInstanceKey(
        'orgUnitSync',
        CUSTOMER,
        ownerToken.slice('starting:'.length),
      ),
    ),
    JOB,
  );
  // A second Refresh starts a new job after the claim ended.
  const second = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(second.status, 'completed');
  assert.equal(database.queries.length, 2);
});

test('the wait reads after 250 ms and then every 1,500 ms', async () => {
  let now = 0;
  const readTimes = [];
  const sleeps = [];
  const executions = [
    { status: 'running', failure: null },
    { status: 'running', failure: null },
    { status: 'failed', failure: 'delegation-not-authorized' },
  ];
  const database = {
    connection: {
      async query(text) {
        assert.match(text, /cc\.job_executions/);
        readTimes.push(now);
        return { rows: [executions.shift()] };
      },
    },
  };
  const sync = new module.DirectorySync({
    database,
    cache: cacheDouble(),
    jobStart: jobStartDouble(),
    now: () => now,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      now += milliseconds;
    },
  });
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.deepEqual(sleeps, [250, 1500, 1500]);
  assert.deepEqual(readTimes, [250, 1750, 3250]);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failure, 'delegation-not-authorized');
  assert.equal(outcome.timedOut, false);
});

test('a terminal execution answers its status and failure', async () => {
  const clock = fakeClock();
  const database = databaseDouble({
    executions: [{ status: 'failed', failure: 'quota' }],
  });
  const sync = new module.DirectorySync({
    database,
    cache: cacheDouble(),
    jobStart: jobStartDouble(),
    now: clock.now,
    sleep: clock.sleep,
  });
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.deepEqual(outcome, {
    status: 'failed',
    failure: 'quota',
    timedOut: false,
    jobId: JOB,
  });
});

test('readOrgUnitCache derives the failure and maps an unknown code to request-failed', async () => {
  const row = {
    hierarchy: {
      revision: 2,
      refreshedAt: '2026-12-15T10:00:00+00:00',
      unitCount: 1,
      failure: 'quota',
    },
    units: [
      {
        orgUnitId: 'root',
        orgUnitPath: '/Schools',
        name: 'Schools',
        parentOrgUnitId: null,
      },
    ],
  };
  const database = databaseDouble({ treeRows: [row] });
  const parsed = await module.readOrgUnitCache(database, CUSTOMER);
  assert.deepEqual(parsed.hierarchy, row.hierarchy);
  assert.equal(parsed.units.length, 1);
  assert.equal(database.queries[0].values[0], CUSTOMER);

  // The SQL CASE maps a code outside the hierarchy set to request-failed before this read.
  const noHierarchyFailed = databaseDouble({
    failureRows: [{ failure: 'request-failed' }],
  });
  const synthetic = await module.readOrgUnitCache(noHierarchyFailed, CUSTOMER);
  assert.deepEqual(synthetic, {
    hierarchy: {
      revision: 0,
      refreshedAt: null,
      unitCount: 0,
      failure: 'request-failed',
    },
    units: [],
  });

  const empty = databaseDouble();
  assert.deepEqual(await module.readOrgUnitCache(empty, CUSTOMER), {
    hierarchy: null,
    units: [],
  });
});

test('orgUnitCacheState applies the 24-hour window and hierarchyFailureCode maps codes', () => {
  const freshAt = '2026-12-15T10:00:00.000Z';
  const now = Date.parse(freshAt);
  assert.equal(
    module.orgUnitCacheState(
      { revision: 1, refreshedAt: freshAt, unitCount: 1, failure: null },
      now + 24 * 3_600_000 - 1,
    ),
    'fresh',
  );
  assert.equal(
    module.orgUnitCacheState(
      { revision: 1, refreshedAt: freshAt, unitCount: 1, failure: null },
      now + 24 * 3_600_000,
    ),
    'stale',
  );
  assert.equal(module.orgUnitCacheState(null, now), 'empty');
  assert.equal(
    module.orgUnitCacheState(
      { revision: 0, refreshedAt: null, unitCount: 0, failure: null },
      now,
    ),
    'empty',
  );
  assert.equal(module.hierarchyFailureCode('quota'), 'quota');
  assert.equal(
    module.hierarchyFailureCode('connection-changed'),
    'request-failed',
  );
  assert.equal(module.hierarchyFailureCode(null), 'request-failed');
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a joined Refresh keeps the completed job when the owner releases before its first claim read (R5)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = cacheDouble();
  const sleepers = [];
  let autoSleep = false;
  const sleep = () =>
    autoSleep
      ? Promise.resolve()
      : new Promise((resolve) => {
          sleepers.push(resolve);
        });
  const jobStart = jobStartDouble({ jobId: JOB, displayId: 'REF-001' });
  const database = databaseDouble({
    executions: [
      { status: 'completed', failure: null },
      { status: 'completed', failure: null },
    ],
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart,
    now: () => 1_000_000,
    sleep,
  });
  const one = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sleepers.length, 1);
  const originalGet = cache.get.bind(cache);
  let joinerRead = false;
  const joinerAtRead = deferred();
  const releaseJoiner = deferred();
  cache.get = async function (key) {
    if (!joinerRead && key === claimKey) {
      joinerRead = true;
      joinerAtRead.resolve();
      await releaseJoiner.promise;
    }
    return originalGet(key);
  };
  const two = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  await joinerAtRead.promise;
  // The owner finishes and releases the claim before the joiner's first claim read resolves.
  autoSleep = true;
  sleepers.shift()();
  const firstAnswer = await one;
  assert.equal(firstAnswer.status, 'completed');
  assert.equal(cache.values.has(claimKey), false);
  releaseJoiner.resolve();
  const secondAnswer = await two;
  assert.equal(jobStart.calls.length, 1);
  assert.equal(secondAnswer.jobId, JOB);
  assert.equal(secondAnswer.status, 'completed');
  const ownerToken = cache.reserveCalls.find(
    (call) => call.key === claimKey,
  ).token;
  assert.equal(
    cache.values.get(
      module.directorySyncInstanceKey(
        'orgUnitSync',
        CUSTOMER,
        ownerToken.slice('starting:'.length),
      ),
    ),
    JOB,
  );
});

test('a 30-second wait starts no read after the deadline and keeps the claim on timeout (R6a)', async () => {
  let clock = 0;
  let reads = 0;
  const readStarts = [];
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    database: {
      connection: {
        async query() {
          readStarts.push(clock);
          reads += 1;
          clock += 4_000;
          return { rows: [{ status: 'running', failure: null }] };
        },
      },
    },
    cache,
    jobStart: jobStartDouble(),
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
  });
  const answer = await sync.refresh(SESSION, CUSTOMER, CORRELATION);
  assert.equal(answer.timedOut, true);
  assert.equal(answer.jobId, JOB);
  assert.equal(reads, 6);
  assert.ok(
    readStarts.every((startedAt) => startedAt < 30_000),
    `read started after the deadline: ${readStarts.join(',')}`,
  );
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
});

test('a slow accepted start with a ready terminal execution finishes inside the budget (R6a)', async () => {
  let clock = 0;
  let reads = 0;
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    database: {
      connection: {
        async query() {
          reads += 1;
          return { rows: [{ status: 'completed', failure: null }] };
        },
      },
    },
    cache,
    jobStart: {
      async start() {
        clock += 16_000;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
  });
  const answer = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(answer.status, 'completed');
  assert.equal(answer.timedOut, false);
  assert.equal(answer.jobId, JOB);
  assert.equal(reads, 1);
  assert.ok(clock < 30_000, `elapsed ${clock} ms exceeds the budget`);
  assert.equal(
    cache.values.has(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    false,
  );
});

test('a slow accepted start finishes before a native deadline timer and reads the terminal execution (R6a)', async () => {
  let reads = 0;
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    database: {
      connection: {
        async query() {
          reads += 1;
          return { rows: [{ status: 'completed', failure: null }] };
        },
      },
    },
    cache,
    jobStart: {
      async start() {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
  });
  const answer = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 1_000);
  assert.equal(answer.status, 'completed');
  assert.equal(answer.timedOut, false);
  assert.equal(reads, 1);
});

test('a Refresh answers at its deadline while an entered execution read is outstanding and keeps its claim (R6)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const entered = deferred();
  const held = deferred();
  let reads = 0;
  const cache = cacheDouble();
  const sync = new module.DirectorySync(
    {
      database: {
        connection: {
          async query() {
            reads += 1;
            entered.resolve();
            await held.promise;
            return { rows: [{ status: 'completed', failure: null }] };
          },
        },
      },
      cache,
      jobStart: jobStartDouble(),
    },
    { sleep: async () => undefined },
  );
  const waiting = sync.refresh(SESSION, CUSTOMER, CORRELATION, 120);
  await entered.promise;
  let fallback;
  const limit = new Promise((resolve) => {
    fallback = setTimeout(() => resolve('hung'), 2_000);
  });
  const answer = await Promise.race([waiting, limit]);
  clearTimeout(fallback);
  assert.notEqual(answer, 'hung');
  assert.equal(answer.timedOut, true);
  assert.equal(answer.jobId, JOB);
  assert.equal(reads, 1);
  assert.equal(cache.values.get(claimKey), JOB);
  held.resolve();
  for (let turn = 0; turn < 8; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.values.get(claimKey), JOB);
});

test('a late successful reservation releases its placeholder and starts no job (R6b)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const entered = deferred();
  const held = deferred();
  const cache = cacheDouble();
  const reserveOrOwner = cache.reserveOrOwner.bind(cache);
  let starts = 0;
  cache.reserveOrOwner = async (...args) => {
    entered.resolve();
    await held.promise;
    return reserveOrOwner(...args);
  };
  const released = deferred();
  const release = cache.release.bind(cache);
  cache.release = async (key, expected) => {
    const result = await release(key, expected);
    released.resolve();
    return result;
  };
  const sync = new module.DirectorySync({
    cache,
    database: databaseDouble({
      executions: [{ status: 'completed', failure: null }],
    }),
    jobStart: {
      async start() {
        starts += 1;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
  });
  const request = sync.refresh(SESSION, CUSTOMER, CORRELATION, 80);
  await entered.promise;
  const answer = await request;
  assert.equal(answer.timedOut, true);
  held.resolve();
  const latched = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 5_000);
    released.promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  assert.equal(latched, true, 'the late reservation never released its token');
  assert.equal(starts, 0);
  assert.equal(cache.values.has(claimKey), false);
});

test('a reservation that succeeds after the deadline releases only its token and starts no job (R6b)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  let now = 0;
  let starts = 0;
  let reservations = 0;
  const cache = cacheDouble({
    initial: { [claimKey]: 'starting:failed-owner' },
  });
  const reserveOrOwner = cache.reserveOrOwner.bind(cache);
  cache.reserveOrOwner = async (key, token, seconds) => {
    reservations += 1;
    if (reservations > 1) now += 2_000;
    return reserveOrOwner(key, token, seconds);
  };
  const get = cache.get.bind(cache);
  cache.get = async (key) => {
    if (key === claimKey && now >= 28_000) cache.values.delete(key);
    return get(key);
  };
  const sync = new module.DirectorySync({
    cache,
    database: databaseDouble({
      executions: [{ status: 'completed', failure: null }],
    }),
    jobStart: {
      async start() {
        starts += 1;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const answer = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(answer.timedOut, true);
  assert.equal(starts, 0);
  assert.equal(cache.values.has(claimKey), false);
});

test('a late reservation leaves a replacement owner claim in place (R6b)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const replacement = 'starting:66666666-6666-4666-8666-666666666666';
  let now = 0;
  let starts = 0;
  let reservations = 0;
  const cache = cacheDouble({
    initial: { [claimKey]: 'starting:failed-owner' },
  });
  const reserveOrOwner = cache.reserveOrOwner.bind(cache);
  cache.reserveOrOwner = async (key, token, seconds) => {
    reservations += 1;
    if (reservations > 1) now += 2_000;
    const result = await reserveOrOwner(key, token, seconds);
    // A replacement owner supersedes the claim before this invocation releases its token.
    if (reservations > 1 && result.reserved)
      cache.values.set(claimKey, replacement);
    return result;
  };
  const get = cache.get.bind(cache);
  cache.get = async (key) => {
    if (key === claimKey && now >= 28_000) cache.values.delete(key);
    return get(key);
  };
  const sync = new module.DirectorySync({
    cache,
    database: databaseDouble({
      executions: [{ status: 'completed', failure: null }],
    }),
    jobStart: {
      async start() {
        starts += 1;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const answer = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(answer.timedOut, true);
  assert.equal(starts, 0);
  assert.equal(cache.values.get(claimKey), replacement);
});

test('a start accepted after the response deadline keeps its job claim (R6b)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const entered = deferred();
  const held = deferred();
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    cache,
    database: databaseDouble({
      executions: [{ status: 'running', failure: null }],
    }),
    jobStart: {
      async start() {
        entered.resolve();
        await held.promise;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
  });
  const request = sync.refresh(SESSION, CUSTOMER, CORRELATION, 80);
  await entered.promise;
  const answer = await request;
  assert.equal(answer.timedOut, true);
  held.resolve();
  for (let turn = 0; turn < 20 && cache.values.get(claimKey) !== JOB; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.values.get(claimKey), JOB);
});

test('a joiner keeps its original failed job when a later Refresh replaces the claim (R5)', async () => {
  const JOB_B = '55555555-5555-4555-8555-555555555555';
  for (const replacement of ['successful', 'failed']) {
    const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
    const cache = cacheDouble();
    const sleepers = [];
    let autoSleep = false;
    const sleep = () =>
      autoSleep
        ? Promise.resolve()
        : new Promise((resolve) => {
            sleepers.push(resolve);
          });
    let starts = 0;
    const jobStart = {
      async start() {
        starts += 1;
        if (starts === 1) return { jobId: JOB, displayId: 'REF-001' };
        if (replacement === 'successful')
          return { jobId: JOB_B, displayId: 'REF-002' };
        throw new Error('replacement start refused');
      },
    };
    const database = {
      connection: {
        async query(text, values = []) {
          const jobId = values[0];
          if (jobId === JOB)
            return { rows: [{ status: 'failed', failure: 'scope-mismatch' }] };
          if (jobId === JOB_B)
            return { rows: [{ status: 'completed', failure: null }] };
          return { rows: [] };
        },
      },
    };
    const sync = new module.DirectorySync({
      database,
      cache,
      jobStart,
      now: () => 1_000_000,
      sleep,
    });
    const owner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sleepers.length, 1, replacement);
    const originalGet = cache.get.bind(cache);
    let joinerRead = false;
    const joinerAtRead = deferred();
    const releaseJoiner = deferred();
    cache.get = async function (key) {
      if (!joinerRead && key === claimKey) {
        joinerRead = true;
        joinerAtRead.resolve();
        await releaseJoiner.promise;
      }
      return originalGet(key);
    };
    const joiner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
    await joinerAtRead.promise;
    autoSleep = true;
    sleepers.shift()();
    const ownerAnswer = await owner;
    assert.equal(ownerAnswer.status, 'failed', replacement);
    assert.equal(ownerAnswer.failure, 'scope-mismatch', replacement);
    assert.equal(cache.values.has(claimKey), false, replacement);
    if (replacement === 'successful') {
      const later = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
      assert.equal(later.jobId, JOB_B);
      assert.equal(later.status, 'completed');
    } else {
      await assert.rejects(
        () => sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000),
        /replacement start refused/,
      );
      assert.equal(cache.values.has(claimKey), false, replacement);
    }
    releaseJoiner.resolve();
    const joinerAnswer = await joiner;
    assert.equal(joinerAnswer.jobId, JOB, replacement);
    assert.equal(joinerAnswer.status, 'failed', replacement);
    assert.equal(joinerAnswer.failure, 'scope-mismatch', replacement);
    assert.equal(starts, 2, replacement);
  }
});

/**
 * A cache double whose instance-binding reservations throw for the first `failures` attempts
 * (`Infinity` refuses every attempt). Claim and other keys behave normally.
 */
function instanceBindingFailingCache(failures) {
  const cache = cacheDouble();
  const reserve = cache.reserve.bind(cache);
  let attempts = 0;
  cache.instanceBindingAttempts = () => attempts;
  cache.reserve = async (key, tokenValue, seconds) => {
    if (key.startsWith('cc:entity-inflight-instance:')) {
      attempts += 1;
      if (attempts <= failures) throw new Error('instance binding refused');
    }
    return reserve(key, tokenValue, seconds);
  };
  return cache;
}

test('a joined Refresh keeps the owner job when the first instance binding write fails and recovers (R5)', async () => {
  const JOB_B = '55555555-5555-4555-8555-555555555555';
  const JOB_C = '66666666-6666-4666-8666-666666666666';
  for (const laterRefresh of [false, true]) {
    const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
    const cache = instanceBindingFailingCache(1);
    const startEntered = deferred();
    const releaseStart = deferred();
    const joinEntered = deferred();
    const releaseJoin = deferred();
    let starts = 0;
    let blockGet = true;
    const get = cache.get.bind(cache);
    cache.get = async (key) => {
      if (key === claimKey && blockGet) {
        blockGet = false;
        joinEntered.resolve();
        await releaseJoin.promise;
      }
      return get(key);
    };
    const sync = new module.DirectorySync({
      cache,
      now: () => 0,
      sleep: async () => undefined,
      jobStart: {
        async start() {
          const jobId = [JOB, JOB_B, JOB_C][starts];
          starts += 1;
          assert.ok(jobId, 'no uncontrolled extra start');
          if (starts === 1) {
            startEntered.resolve();
            await releaseStart.promise;
          }
          return { jobId, displayId: 'REF-001' };
        },
      },
      database: {
        connection: {
          async query(_text, values = []) {
            return {
              rows: [
                values[0] === JOB
                  ? { status: 'failed', failure: 'scope-mismatch' }
                  : { status: 'completed', failure: null },
              ],
            };
          },
        },
      },
    });
    const owner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
    await startEntered.promise;
    assert.match(cache.values.get(claimKey), /^starting:/);
    const joiner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
    await joinEntered.promise;
    releaseStart.resolve();
    const ownerAnswer = await owner;
    assert.equal(ownerAnswer.jobId, JOB, String(laterRefresh));
    assert.equal(ownerAnswer.status, 'failed', String(laterRefresh));
    assert.equal(ownerAnswer.failure, 'scope-mismatch', String(laterRefresh));
    const ownerToken = cache.reserveCalls.find(
      (call) => call.key === claimKey,
    ).token;
    assert.equal(
      cache.values.get(
        module.directorySyncInstanceKey(
          'orgUnitSync',
          CUSTOMER,
          ownerToken.slice('starting:'.length),
        ),
      ),
      JOB,
      String(laterRefresh),
    );
    assert.ok(cache.instanceBindingAttempts() >= 2, String(laterRefresh));
    if (laterRefresh) {
      const replacement = await sync.refresh(
        SESSION,
        CUSTOMER,
        CORRELATION,
        30_000,
      );
      assert.equal(replacement.jobId, JOB_B);
      assert.equal(replacement.status, 'completed');
    }
    releaseJoin.resolve();
    const joinerAnswer = await joiner;
    assert.equal(joinerAnswer.jobId, JOB, String(laterRefresh));
    assert.equal(joinerAnswer.status, 'failed', String(laterRefresh));
    assert.equal(joinerAnswer.failure, 'scope-mismatch', String(laterRefresh));
    assert.equal(starts, laterRefresh ? 2 : 1, String(laterRefresh));
  }
});

test('a joiner waits bounded when the instance binding stays unavailable and starts no job (R5)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = instanceBindingFailingCache(Number.POSITIVE_INFINITY);
  let now = 0;
  let starts = 0;
  const database = databaseDouble({
    executions: [{ status: 'failed', failure: 'scope-mismatch' }],
  });
  const sync = new module.DirectorySync({
    cache,
    database,
    jobStart: {
      async start() {
        starts += 1;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const owner = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(owner.jobId, JOB);
  assert.equal(owner.status, 'failed');
  assert.equal(owner.failure, 'scope-mismatch');
  assert.match(cache.values.get(claimKey), /^starting:/);
  assert.equal(
    cache.values.has(
      `cc:entity-inflight-instance:orgUnitSync:${CUSTOMER}:${cache.values.get(claimKey).slice('starting:'.length)}`,
    ),
    false,
  );
  const joiner = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 5_000);
  assert.equal(joiner.timedOut, true);
  assert.equal(joiner.status, 'timeout');
  assert.equal(joiner.jobId, null);
  assert.equal(starts, 1);
  assert.equal(database.queries.length, 1);
  assert.match(cache.values.get(claimKey), /^starting:/);
});

test('a terminal release recovers a pending instance binding and keeps the joined job (R5)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = cacheDouble();
  const reserve = cache.reserve.bind(cache);
  let bindingUnavailable = true;
  let attempts = 0;
  cache.reserve = async (key, tokenValue, seconds) => {
    if (key.startsWith('cc:entity-inflight-instance:')) {
      attempts += 1;
      if (bindingUnavailable) throw new Error('instance binding refused');
    }
    return reserve(key, tokenValue, seconds);
  };
  const sleepers = [];
  let autoSleep = false;
  let now = 0;
  const sleep = (milliseconds) =>
    autoSleep
      ? (async () => {
          now += milliseconds;
        })()
      : new Promise((resolve) => {
          sleepers.push(() => {
            now += milliseconds;
            resolve();
          });
        });
  let starts = 0;
  const sync = new module.DirectorySync({
    cache,
    database: databaseDouble({
      executions: [
        { status: 'failed', failure: 'scope-mismatch' },
        { status: 'failed', failure: 'scope-mismatch' },
      ],
    }),
    jobStart: {
      async start() {
        starts += 1;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
    now: () => now,
    sleep,
  });
  const owner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  for (let turn = 0; turn < 100 && sleepers.length < 1; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sleepers.length, 1);
  assert.match(cache.values.get(claimKey), /^starting:/);
  assert.ok(attempts >= 2);
  const ownerToken = cache.reserveCalls.find(
    (call) => call.key === claimKey,
  ).token;
  const joiner = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  for (let turn = 0; turn < 100 && sleepers.length < 2; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sleepers.length, 2);
  const beforeTerminal = attempts;
  bindingUnavailable = false;
  sleepers.shift()();
  const ownerAnswer = await owner;
  assert.equal(ownerAnswer.jobId, JOB);
  assert.equal(ownerAnswer.status, 'failed');
  assert.equal(ownerAnswer.failure, 'scope-mismatch');
  assert.ok(attempts > beforeTerminal);
  assert.equal(
    cache.values.get(
      module.directorySyncInstanceKey(
        'orgUnitSync',
        CUSTOMER,
        ownerToken.slice('starting:'.length),
      ),
    ),
    JOB,
  );
  assert.equal(cache.values.has(claimKey), false);
  autoSleep = true;
  sleepers.shift()();
  const joinerAnswer = await joiner;
  assert.equal(joinerAnswer.jobId, JOB);
  assert.equal(joinerAnswer.status, 'failed');
  assert.equal(joinerAnswer.failure, 'scope-mismatch');
  assert.equal(starts, 1);
});

test('a stale start recovers a refused instance binding and publishes the job ID (R5)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = instanceBindingFailingCache(1);
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(jobStart.calls.length, 1);
  assert.ok(cache.instanceBindingAttempts() >= 2);
  assert.equal(cache.values.get(claimKey), JOB);
  const ownerToken = cache.reserveCalls.find(
    (call) => call.key === claimKey,
  ).token;
  assert.equal(
    cache.values.get(
      module.directorySyncInstanceKey(
        'orgUnitSync',
        CUSTOMER,
        ownerToken.slice('starting:'.length),
      ),
    ),
    JOB,
  );
});

test('a stale start keeps the placeholder when the instance binding stays unavailable (R5)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const cache = instanceBindingFailingCache(Number.POSITIVE_INFINITY);
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(jobStart.calls.length, 1);
  assert.match(cache.values.get(claimKey), /^starting:/);
  assert.equal(cache.releaseCalls.length, 0);
  assert.equal(
    [...cache.values.keys()].some((key) =>
      key.startsWith('cc:entity-inflight-instance:'),
    ),
    false,
  );
});

test('a stale Access read answers before a held orgUnitSync start completes (R4)', async () => {
  const now = Date.now();
  const tree = {
    hierarchy: {
      revision: 1,
      refreshedAt: new Date(now - 25 * 3_600_000).toISOString(),
      unitCount: 1,
      failure: null,
    },
    units: [
      {
        orgUnitId: 'id:root',
        orgUnitPath: '/',
        name: 'example.org',
        parentOrgUnitId: null,
      },
    ],
  };
  const database = {
    connection: {
      async query(sql) {
        if (sql.includes('cc.access_connection('))
          return {
            rows: [
              {
                result: { customerId: CUSTOMER, generation: 1, active: true },
              },
            ],
          };
        if (sql.includes('AS hierarchy')) return { rows: [tree] };
        return { rows: [] };
      },
    },
  };
  const entered = deferred();
  const held = deferred();
  const directory = new module.DirectorySync({
    database,
    cache: cacheDouble(),
    jobStart: {
      async start() {
        entered.resolve();
        await held.promise;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
  });
  const service = new AccessService(
    { deployment: { phase: 3 } },
    database,
    directory,
  );
  let settled = false;
  const read = service.orgUnits(SESSION).then((answer) => {
    settled = true;
    return answer;
  });
  try {
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, true);
  } finally {
    held.resolve();
    const answer = await read;
    assert.equal(accessOrgUnitsSchema.safeParse(answer).success, true);
    assert.equal(answer.units.length, 1);
  }
});

test('a stale device OrgUnit read names the started orgUnitSync job (Ruling 2)', async () => {
  const now = Date.now();
  const tree = {
    hierarchy: {
      revision: 1,
      refreshedAt: new Date(now - 25 * 3_600_000).toISOString(),
      unitCount: 1,
      failure: null,
    },
    units: [
      {
        orgUnitId: 'id:root',
        orgUnitPath: '/',
        name: 'example.org',
        parentOrgUnitId: null,
      },
    ],
  };
  const connection = { customerId: CUSTOMER, generation: 1, active: true };
  const entered = deferred();
  const held = deferred();
  const database = {
    connection: {
      async query() {
        return { rows: [] };
      },
    },
  };
  const directory = new module.DirectorySync({
    database,
    cache: cacheDouble(),
    jobStart: {
      async start() {
        entered.resolve();
        await held.promise;
        return { jobId: JOB, displayId: 'REF-001' };
      },
    },
  });
  const route = new DeviceOrgUnitTreeRoute(
    {
      connection: async () => connection,
      authorize: async () => undefined,
      tree: async () => tree,
      refresh: (...args) => directory.refresh(...args),
      startStale: (...args) => directory.startStale(...args),
      scope: async (_session, paths) =>
        new Map(
          paths.map((path) => [path, { readable: true, writable: true }]),
        ),
    },
    { now: () => now },
  );
  let settled = false;
  const read = route.read(SESSION, CORRELATION).then((answer) => {
    settled = true;
    return answer;
  });
  try {
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'the answer names the started job');
  } finally {
    held.resolve();
    const answer = await read;
    assert.equal(deviceOrgUnitTreeSchema.safeParse(answer).success, true);
    assert.equal(answer.state, 'granted');
    assert.equal(answer.stale, true);
    assert.equal(answer.refreshJobId, JOB);
    assert.deepEqual(
      answer.orgUnits,
      tree.units.map((unit) => ({ ...unit, writable: true })),
    );
  }
});

for (const oldFailure of ['quota', 'scope-mismatch']) {
  test(`an empty Access GET timeout supersedes an older ${oldFailure} failure (R8)`, async () => {
    const connection = { customerId: CUSTOMER, generation: 1, active: true };
    const timeout = {
      status: 'timeout',
      failure: 'network-failure',
      timedOut: true,
      jobId: JOB,
    };
    const database = {
      connection: {
        async query(sql) {
          if (sql.includes('cc.access_connection('))
            return { rows: [{ result: connection }] };
          if (sql.includes('AS hierarchy')) return { rows: [] };
          if (sql.includes('AS failure'))
            return { rows: [{ failure: oldFailure }] };
          throw new Error('unexpected query in the empty-cache fixture');
        },
      },
    };
    const service = new AccessService({ deployment: { phase: 3 } }, database, {
      refresh: async () => timeout,
      startStale: async () => undefined,
    });
    const answer = await service.orgUnits(SESSION);
    assert.equal(answer.hierarchy.failure, 'network-failure');
    assert.equal(answer.hierarchy.revision, 0);
    assert.equal(answer.hierarchy.refreshedAt, null);
    assert.equal(answer.hierarchy.unitCount, 0);
    assert.deepEqual(answer.units, []);
  });

  test(`an empty Device GET timeout supersedes an older ${oldFailure} failure (R8)`, async () => {
    const connection = { customerId: CUSTOMER, generation: 1, active: true };
    const failedTree = {
      hierarchy: {
        revision: 0,
        refreshedAt: null,
        unitCount: 0,
        failure: oldFailure,
      },
      units: [],
    };
    const timeout = {
      status: 'timeout',
      failure: 'network-failure',
      timedOut: true,
      jobId: JOB,
    };
    const route = new DeviceOrgUnitTreeRoute({
      connection: async () => connection,
      authorize: async () => undefined,
      tree: async () => failedTree,
      refresh: async () => timeout,
      startStale: async () => undefined,
    });
    const answer = await route.read(SESSION, CORRELATION);
    assert.equal(answer.failure, 'network-failure');
    assert.equal(answer.state, 'unavailable');
    assert.equal(answer.orgUnits, null);
  });
}

test('a userSchemaSync start uses its own claim and the whole-collection category data', async () => {
  const events = [];
  const cache = cacheDouble({
    events,
    initial: { [`cc:entity-inflight:orgUnitSync:${CUSTOMER}`]: JOB },
  });
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
    type: 'userSchemaSync',
  });
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.deepEqual(jobStart.calls, [
    {
      session: SESSION,
      customerId: CUSTOMER,
      type: 'userSchemaSync',
      options: {},
      data: { categories: [] },
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId: CORRELATION,
    },
  ]);
  assert.equal(
    cache.reserveCalls.filter(
      (call) => call.key === `cc:entity-inflight:userSchemaSync:${CUSTOMER}`,
    ).length,
    2,
  );
  assert.equal(
    cache.values.get(`cc:entity-inflight:userSchemaSync:${CUSTOMER}`),
    JOB,
  );
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
  const instanceKey = module.directorySyncInstanceKey(
    'userSchemaSync',
    CUSTOMER,
    cache.reserveCalls[0].token.slice('starting:'.length),
  );
  assert.equal(cache.values.get(instanceKey), JOB);
});

test('a userSchemaSync stale join resolves the claimed instance job ID under its own type', async () => {
  const instance = '66666666-6666-4666-8666-666666666666';
  const cache = cacheDouble({
    initial: {
      [`cc:entity-inflight:userSchemaSync:${CUSTOMER}`]: `starting:${instance}`,
      [module.directorySyncInstanceKey('userSchemaSync', CUSTOMER, instance)]:
        JOB,
    },
  });
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
    type: 'userSchemaSync',
  });
  assert.equal(await sync.startStale(SESSION, CUSTOMER, CORRELATION), JOB);
  assert.equal(jobStart.calls.length, 0);
});

test('a userSchemaSync Refresh waits on the claimed job and resolves its execution row', async () => {
  const clock = fakeClock();
  const cache = cacheDouble({
    initial: { [`cc:entity-inflight:userSchemaSync:${CUSTOMER}`]: JOB },
  });
  const jobStart = jobStartDouble();
  const database = databaseDouble({
    executions: [{ status: 'completed', failure: null }],
  });
  const sync = new module.DirectorySync({
    database,
    cache,
    jobStart,
    type: 'userSchemaSync',
    now: clock.now,
    sleep: clock.sleep,
  });
  const outcome = await sync.refresh(SESSION, CUSTOMER, CORRELATION, 30_000);
  assert.equal(jobStart.calls.length, 0);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.failure, null);
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.jobId, JOB);
  assert.deepEqual(database.queries[0].values, [JOB]);
});

test('the workflow registry registers userSchemaSync once to job_execution (G15)', () => {
  assert.equal(JOB_WORKFLOWS.get('userSchemaSync'), 'job_execution');
  assert.equal(JOB_WORKFLOWS.get('orgUnitSync'), 'job_execution');
  assert.deepEqual(
    [...JOB_WORKFLOWS.keys()].filter((key) => key === 'userSchemaSync'),
    ['userSchemaSync'],
  );
});
