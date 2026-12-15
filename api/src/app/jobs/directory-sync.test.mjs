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
before(async () => {
  module = await import('../../app/jobs/directory-sync.ts');
  ({ AccessService } = await import('../../app/access/access.service.ts'));
  ({ DeviceOrgUnitTreeRoute } = await import(
    '../../app/devices/device-org-unit-tree.ts'
  ));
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
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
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
  assert.equal(cache.reserveCalls.length, 1);
  assert.equal(
    cache.reserveCalls[0].key,
    `cc:entity-inflight:orgUnitSync:${CUSTOMER}`,
  );
  assert.equal(cache.reserveCalls[0].seconds, ENTITY_INFLIGHT_SECONDS);
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
  assert.deepEqual(events, ['reserve', 'get', 'replace']);
});

test('a second stale start during the claim starts nothing (G9)', async () => {
  const cache = cacheDouble();
  const jobStart = jobStartDouble();
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  await sync.startStale(SESSION, CUSTOMER, CORRELATION);
  assert.equal(jobStart.calls.length, 1);
  assert.equal(cache.reserveCalls.length, 2);
});

test('a start failure frees the claim and never fails a stale read (G10)', async () => {
  const cache = cacheDouble();
  const jobStart = jobStartDouble(new Error('kestra unavailable'));
  const sync = new module.DirectorySync({
    database: databaseDouble(),
    cache,
    jobStart,
  });
  await assert.doesNotReject(() =>
    sync.startStale(SESSION, CUSTOMER, CORRELATION),
  );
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
    cache.values.get(`cc:entity-inflight-completed:orgUnitSync:${CUSTOMER}`),
    JOB,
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
  assert.equal(
    cache.values.get(`cc:entity-inflight-completed:orgUnitSync:${CUSTOMER}`),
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
  assert.equal(
    cache.values.get(`cc:entity-inflight-completed:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
});

test('a 30-second wait bounds successful execution reads and keeps the claim on timeout (R6)', async () => {
  let clock = 0;
  let reads = 0;
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    database: {
      connection: {
        async query() {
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
  assert.ok(clock <= 30_000, `elapsed ${clock} ms exceeds the deadline`);
  assert.ok(reads >= 1);
  assert.equal(
    cache.values.get(`cc:entity-inflight:orgUnitSync:${CUSTOMER}`),
    JOB,
  );
});

test('a Refresh answers at its deadline while an awaited read is outstanding and keeps its claim (R6)', async () => {
  const claimKey = `cc:entity-inflight:orgUnitSync:${CUSTOMER}`;
  const held = deferred();
  const cache = cacheDouble();
  const sync = new module.DirectorySync({
    database: {
      connection: {
        async query() {
          await held.promise;
          return { rows: [{ status: 'completed', failure: null }] };
        },
      },
    },
    cache,
    jobStart: jobStartDouble(),
  });
  const waiting = sync.refresh(SESSION, CUSTOMER, CORRELATION, 30);
  let fallback;
  const limit = new Promise((resolve) => {
    fallback = setTimeout(() => resolve('hung'), 2_000);
  });
  const answer = await Promise.race([waiting, limit]);
  clearTimeout(fallback);
  held.resolve();
  assert.notEqual(answer, 'hung');
  assert.equal(answer.timedOut, true);
  assert.equal(answer.jobId, JOB);
  assert.equal(cache.values.get(claimKey), JOB);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.values.get(claimKey), JOB);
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

test('a stale device OrgUnit read answers before a held orgUnitSync start completes (R4)', async () => {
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
    assert.equal(settled, true);
  } finally {
    held.resolve();
    const answer = await read;
    assert.equal(deviceOrgUnitTreeSchema.safeParse(answer).success, true);
    assert.equal(answer.state, 'granted');
    assert.deepEqual(answer.orgUnits, tree.units);
  }
});
