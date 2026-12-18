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

const serviceOf = ({ database, cache }) => new JobService({ database, cache });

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
