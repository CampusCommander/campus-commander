import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/** Compile the API sources for this test, as the other service suites do. */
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
const { JOB_RELAY_MS, JobService } = await import('./job-service.ts');
const { JobServiceProcess } = await import('./job-service.process.ts');

// The event relay of the job service, its timer, and its shutdown. The old tick duties and the
// batch dispatcher left in slice 5 removal A.

const CUSTOMER = 'C0123456';
const JOB = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '55555555-5555-4555-8555-555555555555';
const DISPLAY = 'UPD-006';

/** A database that answers one programmed result for each statement it matches. */
const databaseOf = (routes) => {
  const calls = [];
  return {
    calls,
    connection: {
      query: async (text, values = []) => {
        calls.push({ text, values });
        for (const [matches, answer] of routes) {
          if (text.includes(matches)) {
            const rows = await answer(values, text);
            return { rows: rows ?? [] };
          }
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
};

const cacheOf = (overrides = {}) => {
  const calls = [];
  const record =
    (name) =>
    async (...values) => {
      calls.push({ name, values });
      return 1;
    };
  return {
    calls,
    publish: overrides.publish ?? record('publish'),
    increment: overrides.increment ?? record('increment'),
  };
};

const serviceOf = ({ database, cache, orchestration, logger }) =>
  new JobService({ database, cache, orchestration, logger });

const endRow = (overrides = {}) => ({
  customerId: CUSTOMER,
  jobId: JOB,
  correlationId: '33333333-3333-4333-8333-333333333333',
  executionId: '44444444-4444-4444-8444-444444444444',
  kestraExecutionId: 'kestra-job-1',
  tries: 0,
  old: false,
  ...overrides,
});

const endDatabase = (rows, record = () => [{ result: true }]) =>
  databaseOf([
    ['SELECT cc.claim_open_executions($1) AS result', () => [{ result: rows }]],
    ['SELECT cc.record_end_try($1,$2) AS result', record],
  ]);

const relayDatabase = (elements) =>
  databaseOf([
    [
      'SELECT DISTINCT customer_id FROM cc.job_publications',
      () => [{ customer_id: CUSTOMER }],
    ],
    ['SELECT cc.read_job_publications', () => [{ result: elements }]],
    ['SELECT cc.complete_job_publications', () => [{ result: 1 }]],
  ]);

const element = (overrides = {}) => ({
  publicationId: 1,
  jobId: JOB,
  displayId: DISPLAY,
  requestedBy: REQUESTER,
  revision: 3,
  statusChanged: false,
  deviceIds: [],
  removedIds: [],
  batch: null,
  batchCount: null,
  ...overrides,
});

test('the relay increments once per row with devices and publishes one job-changed per job', async () => {
  const database = relayDatabase([
    element({ publicationId: 1 }),
    element({ publicationId: 2 }),
    element({
      publicationId: 3,
      deviceIds: ['device-1'],
      removedIds: ['device-2'],
      batch: 0,
      batchCount: 2,
    }),
  ]);
  const cache = cacheOf();
  const service = serviceOf({ database, cache });
  assert.equal(await service.relay(), true);
  assert.deepEqual(
    cache.calls
      .filter((call) => call.name === 'increment')
      .map((call) => call.values),
    [[`cc:query-gen:device:${CUSTOMER}`]],
  );
  const published = cache.calls
    .filter((call) => call.name === 'publish')
    .map((call) => [call.values[0], JSON.parse(call.values[1])]);
  assert.equal(published.length, 2);
  const entity = published.find(([channel]) =>
    channel.includes('entity-events'),
  );
  assert.deepEqual(entity[1], {
    type: 'entity-batch',
    jobId: JOB,
    entityType: 'device',
    batch: 0,
    batchCount: 2,
    ids: ['device-1'],
    removedIds: ['device-2'],
  });
  const job = published.find(([channel]) => channel.includes('job-events'));
  assert.deepEqual(job[1], {
    type: 'job-changed',
    jobId: JOB,
    displayId: DISPLAY,
    revision: 3,
    requestedBy: REQUESTER,
  });
  const completed = database.calls.find((call) =>
    call.text.includes('cc.complete_job_publications'),
  );
  assert.deepEqual(JSON.parse(completed.values[1]), [1, 2, 3]);
});

test('a Redis failure keeps the relay rows for the next run', async () => {
  const database = relayDatabase([element({ revision: 3 })]);
  const cache = cacheOf({
    publish: async () => {
      throw new Error('redis unavailable');
    },
  });
  const service = serviceOf({ database, cache });
  await service.relay();
  assert.ok(
    !database.calls.some((call) =>
      call.text.includes('cc.complete_job_publications'),
    ),
  );
});

test('an unavailable database makes the relay wait for the next run', async () => {
  const database = {
    calls: [],
    connection: {
      query: async () => {
        throw new Error('database unavailable');
      },
    },
  };
  const service = serviceOf({ database, cache: cacheOf() });
  assert.equal(await service.relay(), true);
});

test('one relay run executes at a time', async () => {
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const database = databaseOf([
    [
      'SELECT DISTINCT customer_id FROM cc.job_publications',
      async () => {
        await blocked;
        return [];
      },
    ],
  ]);
  const service = serviceOf({ database, cache: cacheOf() });
  const first = service.relay();
  assert.equal(await service.relay(), false);
  release();
  assert.equal(await first, true);
});

test('one settlement of lost resets executes at a time', async () => {
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const database = databaseOf([
    [
      'SELECT cc.settle_lost_password_resets()',
      async () => {
        await blocked;
        return [{ result: 1 }];
      },
    ],
  ]);
  const service = serviceOf({ database, cache: cacheOf() });
  const runs = [1, 2].map(() => service.settleLostPasswordResets());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(database.calls.length, 1);
  release();
  assert.deepEqual(await Promise.all(runs), [true, false]);
  // The next run starts again, also after a failed one.
  assert.equal(await service.settleLostPasswordResets(), true);
  database.connection.query = async () => {
    throw new Error('database unavailable');
  };
  for (let run = 0; run < 2; run += 1)
    await assert.rejects(
      service.settleLostPasswordResets(),
      /database unavailable/,
    );
});

/** Run a check with the timer callbacks that the process registers. */
async function withTimers(check) {
  const { setInterval: startInterval, clearInterval: stopInterval } =
    globalThis;
  const timers = [];
  globalThis.setInterval = (run, ms) => {
    const handle = { run, ms, unref: () => undefined };
    timers.push(handle);
    return handle;
  };
  globalThis.clearInterval = () => undefined;
  try {
    await check(timers);
  } finally {
    globalThis.setInterval = startInterval;
    globalThis.clearInterval = stopInterval;
  }
}

test('one timer runs the relay, the settlement, and the end check, and a fault of one keeps the others', async () => {
  const faults = {
    fails: async () => {
      throw new Error('the call failed');
    },
    'never ends': () => new Promise(() => undefined),
  };
  const methods = ['relay', 'settleLostPasswordResets', 'finishEndedJobs'];
  for (const [fault, broken] of Object.entries(faults))
    for (const name of methods)
      await withTimers(async (timers) => {
        const service = serviceOf({ database: {}, cache: cacheOf() });
        const ran = [];
        for (const method of methods)
          service[method] = () => {
            ran.push(method);
            return method === name ? broken() : Promise.resolve(true);
          };
        new JobServiceProcess(service).onApplicationBootstrap();
        assert.deepEqual(
          timers.map(({ ms }) => ms),
          [JOB_RELAY_MS],
        );
        for (let tick = 1; tick <= 2; tick += 1) {
          timers[0].run();
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(
            ran.toSorted(),
            methods.flatMap((method) => Array(tick).fill(method)).toSorted(),
            `${name} ${fault}`,
          );
        }
      });
});

test('the timer settles lost resets in the database', async () => {
  const database = databaseOf([
    ['SELECT DISTINCT customer_id FROM cc.job_publications', () => []],
    ['SELECT cc.settle_lost_password_resets()', () => [{ result: 0 }]],
    ['SELECT cc.claim_open_executions($1)', () => [{ result: [] }]],
  ]);
  await withTimers(async (timers) => {
    const service = serviceOf({
      database,
      cache: cacheOf(),
      orchestration: {
        jobFlowEnded: async () => false,
        startJobFinalize: async () => 'execution-1',
      },
    });
    new JobServiceProcess(service).onApplicationBootstrap();
    timers[0].run();
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.deepEqual(database.calls.map(({ text }) => text).toSorted(), [
    'SELECT DISTINCT customer_id FROM cc.job_publications ORDER BY customer_id',
    'SELECT cc.claim_open_executions($1) AS result',
    'SELECT cc.settle_lost_password_resets() AS result',
  ]);
});

test('the relayer timer starts after bootstrap and shutdown clears it', async () => {
  const starts = [];
  const cleared = [];
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let callback;
  let handle;
  globalThis.setInterval = (run, ms) => {
    starts.push(ms);
    callback = run;
    handle = { unref: () => undefined };
    return handle;
  };
  globalThis.clearInterval = (value) => {
    cleared.push(value);
  };
  try {
    const service = serviceOf({
      database: relayDatabase([]),
      cache: cacheOf(),
    });
    let ran = 0;
    service.relay = async () => {
      ran += 1;
      return true;
    };
    service.settleLostPasswordResets = async () => true;
    service.finishEndedJobs = async () => true;
    const process = new JobServiceProcess(service);
    process.onApplicationBootstrap();
    assert.deepEqual(starts, [JOB_RELAY_MS]);
    assert.equal(typeof callback, 'function');
    callback();
    assert.equal(ran, 1);
    process.onApplicationShutdown();
    assert.deepEqual(cleared, [handle]);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('stuck-jobs: each ended job records one try, logs try N of 5, and starts job_finalize once', async () => {
  const first = endRow({ tries: 2 });
  const second = endRow({
    jobId: '22222222-2222-4222-8222-222222222222',
    executionId: '55555555-5555-4555-8555-555555555555',
    kestraExecutionId: 'kestra-job-2',
  });
  const logged = [];
  const started = [];
  const recorded = [];
  let finish;
  const database = endDatabase([first, second], (values) => {
    recorded.push(values);
    finish = values[0];
    return [{ result: finish === first.executionId }];
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: {
      jobFlowEnded: async (kestraExecutionId) =>
        kestraExecutionId === 'kestra-job-1',
      startJobFinalize: async (ids) => {
        started.push(ids);
        return 'execution-1';
      },
    },
    logger: { log: (message) => logged.push(message) },
  });
  assert.equal(await service.finishEndedJobs(), true);
  assert.deepEqual(recorded, [[first.executionId, 2]]);
  assert.deepEqual(started, [
    {
      customerId: first.customerId,
      jobId: first.jobId,
      correlationId: first.correlationId,
      executionId: first.executionId,
    },
  ]);
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes(first.jobId), logged[0]);
  assert.ok(logged[0].includes(first.executionId), logged[0]);
  assert.ok(logged[0].includes('try 3 of 5'), logged[0]);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.record_end_try')) &&
      database.calls.filter((call) => call.text.includes('cc.record_end_try'))
        .length === 1,
    true,
  );
  assert.equal(
    await service.finishEndedJobs(),
    true,
    'a later run starts again',
  );
  assert.equal(started.length, 2, 'the second row counted as a try again');
  assert.equal(logged.length, 2, 'each start logs one line');
});

test('stuck-jobs: the end check claims ten rows and handles them one after another', async () => {
  const rows = [
    endRow(),
    endRow({
      executionId: '66666666-6666-4666-8666-666666666666',
      kestraExecutionId: 'kestra-job-2',
    }),
  ];
  let releaseFirst;
  const firstBlocked = new Promise((done) => {
    releaseFirst = done;
  });
  const order = [];
  const database = endDatabase(rows, (values) => {
    order.push(`record:${values[0]}`);
    return [{ result: true }];
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: {
      jobFlowEnded: async () => true,
      startJobFinalize: async (ids) => {
        order.push(`start:${ids.executionId}`);
        if (ids.executionId === rows[0].executionId) await firstBlocked;
        return 'execution-1';
      },
    },
  });
  const run = service.finishEndedJobs();
  await new Promise((resolve) => setImmediate(resolve));
  const claim = database.calls.find((call) =>
    call.text.includes('cc.claim_open_executions'),
  );
  assert.deepEqual(claim.values, [10]);
  assert.deepEqual(
    order,
    [`record:${rows[0].executionId}`, `start:${rows[0].executionId}`],
    'the second row waits for the first',
  );
  releaseFirst();
  assert.equal(await run, true);
  assert.deepEqual(order, [
    `record:${rows[0].executionId}`,
    `start:${rows[0].executionId}`,
    `record:${rows[1].executionId}`,
    `start:${rows[1].executionId}`,
  ]);
});

test('stuck-jobs: one end check run executes at a time', async () => {
  let release;
  const blocked = new Promise((done) => {
    release = done;
  });
  let claims = 0;
  const database = databaseOf([
    [
      'SELECT cc.claim_open_executions($1) AS result',
      async () => {
        claims += 1;
        await blocked;
        return [{ result: [] }];
      },
    ],
  ]);
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: {
      jobFlowEnded: async () => false,
      startJobFinalize: async () => 'execution-1',
    },
  });
  const first = service.finishEndedJobs();
  let second;
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(claims, 1, 'the first run reached its claim');
    second = service.finishEndedJobs();
    let timer;
    const answer = await Promise.race([
      second,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('pending'), 200);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(answer, false, 'a second run waits for the first to end');
  } finally {
    release();
    await first;
    await second?.catch(() => undefined);
  }
});

test('stuck-jobs: a start that fails after the record counts as a try', async () => {
  const row = endRow();
  const order = [];
  const database = endDatabase([row], (values) => {
    order.push(['record', values]);
    return [{ result: true }];
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: {
      jobFlowEnded: async () => true,
      startJobFinalize: async (ids) => {
        order.push(['start', ids]);
        throw new Error('Kestra refused the start');
      },
    },
  });
  assert.equal(await service.finishEndedJobs(), true);
  assert.deepEqual(
    order.map(([name]) => name),
    ['record', 'start'],
  );
  assert.deepEqual(order[0][1], [row.executionId, 0]);
  assert.equal(
    database.calls.filter((call) => call.text.includes('cc.record_end_try'))
      .length,
    1,
  );
});

test('stuck-jobs: a slow or failed check stops no row, no relay, and no settlement', async () => {
  const failedRow = endRow();
  const nextRow = endRow({
    jobId: '22222222-2222-4222-8222-222222222222',
    executionId: '55555555-5555-4555-8555-555555555555',
    kestraExecutionId: 'kestra-job-2',
  });
  const started = [];
  const database = endDatabase([failedRow, nextRow]);
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: {
      jobFlowEnded: async (kestraExecutionId) => {
        if (kestraExecutionId === failedRow.kestraExecutionId)
          throw new Error('Kestra timed out');
        return true;
      },
      startJobFinalize: async (ids) => {
        started.push(ids);
        return 'execution-1';
      },
    },
  });
  assert.equal(await service.finishEndedJobs(), true);
  assert.deepEqual(started, [
    {
      customerId: nextRow.customerId,
      jobId: nextRow.jobId,
      correlationId: nextRow.correlationId,
      executionId: nextRow.executionId,
    },
  ]);
  // A slow or failed end check leaves both the relay and the settlement running on every tick.
  for (const fault of ['rejects', 'never ends']) {
    await withTimers(async (timers) => {
      const timerService = serviceOf({
        database: {},
        cache: cacheOf(),
      });
      const ran = [];
      timerService.relay = async () => {
        ran.push('relay');
        return true;
      };
      timerService.settleLostPasswordResets = async () => {
        ran.push('settleLostPasswordResets');
        return true;
      };
      timerService.finishEndedJobs = () =>
        fault === 'rejects'
          ? Promise.reject(new Error('the check failed'))
          : new Promise(() => undefined);
      new JobServiceProcess(timerService).onApplicationBootstrap();
      for (let tick = 1; tick <= 2; tick += 1) {
        timers[0].run();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(
          ran,
          Array(tick).fill(['relay', 'settleLostPasswordResets']).flat(),
          fault,
        );
      }
    });
  }
});
