/**
 * The memory of the last step of a job whose result items hold large values. The worker container has
 * 512 MB, so Node has a heap of 259 MB there. Each test runs `finalize` in a child process with that
 * heap. All users are made up.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';

const megabyte = 2 ** 20;
const maximumBytes = 200 * megabyte;
const batchSize = 500;
/** The heap of the worker container. Without the second flag, Node takes 448 MB or more. */
const workerHeap = ['--max-old-space-size=256', '--max-semi-space-size=1'];
const register = new URL(
  '../../libs/application-contracts/test-register.mjs',
  import.meta.url,
).href;
const fixture = fileURLToPath(
  new URL('./finalize-memory.fixture.mjs', import.meta.url),
);

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-finalize-memory-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

const idOf = (number) => String(10n ** 20n + BigInt(number));

/**
 * Write the job files of one user export, as they stand before its last step. Each cell has 14
 * characters and a value of its own. One batch is in memory at a time.
 */
async function writeExport(users, attributes) {
  const store = await createJobFileStore({ location });
  const write = (path, value) => store.writeJson(path, value, maximumBytes);
  const executionId = randomUUID();
  const job = {
    jobId: randomUUID(),
    customerId: 'C0123456',
    displayId: 'EXP-001',
    type: 'userExport',
    configPath: 'jobConfig.json',
    batchSize,
    createdAt: null,
  };
  const ids = Array.from({ length: users }, (_, number) => idOf(number));
  await write(jobConfigPath(job.jobId), {
    ...job,
    options: { purpose: 'edit', columns: [], categories: [] },
    data: {
      users: ids.map((id) => ({ [id]: {} })),
      recorded: Object.fromEntries(
        ids.map((id) => [id, { orgUnitPath: '/Students/Grade 9' }]),
      ),
    },
  });
  // The seven fixed columns stand beside the attributes.
  const columns = 7 + attributes;
  const batches = Math.ceil(users / batchSize);
  let cells = 0;
  const cell = () => `cell-${String((cells += 1)).padStart(9, '0')}`;
  for (let batch = 0; batch < batches; batch += 1)
    await write(
      batchResultsPath(job.jobId, executionId, 'buildExport', batch),
      {
        success: ids
          .slice(batch * batchSize, (batch + 1) * batchSize)
          .map((id) => ({
            [id]: { cells: Array.from({ length: columns }, cell) },
          })),
        failure: [],
      },
    );
  await write(batchResultsPath(job.jobId, executionId, 'aggregateDataset', 0), {
    success: [{ 'export.csv': { rows: users, columns, sizeBytes: 1 } }],
    failure: [],
  });
  return { location, job, executionId, batches, ids };
}

/** Run `finalize` of one job in a child process with the heap of the worker, and give its report. */
function finalizeInChild(run, { failed = false, flags = [] } = {}) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      ...[...workerHeap, ...flags, '--import', register, fixture],
      JSON.stringify({ ...run, ids: undefined, failed }),
    ],
    {
      // A heap limit in the options of the parent stays out of the child.
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  const report = Object.assign(
    {},
    ...stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line)),
  );
  assert.ok(
    report.heapLimit <= 265 * megabyte,
    `The child has a heap of ${report.heapLimit / megabyte} MB.`,
  );
  assert.equal(
    status,
    0,
    /FATAL ERROR.*/.exec(stderr)?.[0] ?? stderr.slice(-2_000),
  );
  return report;
}

/** The largest export of the product. Two tests share its files. */
let largest;
const largestExport = () => (largest ??= writeExport(50_000, 100));

/** Hold that results.json names each user in order, and that it holds no cell. */
async function assertResults({ job, executionId, ids }, status) {
  const text = await readFile(
    join(location, 'jobs', resultsPath(job.jobId, executionId)),
    'utf8',
  );
  const results = JSON.parse(text);
  assert.equal(results.status, status);
  assert.deepEqual(results.failure, []);
  assert.ok(
    isDeepStrictEqual(
      results.success,
      ids.map((id) => ({ [id]: {} })),
    ),
    'results.json names each user in order.',
  );
  assert.equal(text.includes('cell-'), false, 'results.json holds a cell.');
}

test('finalize-memory: the child has the heap of the worker container', async () => {
  const { heapLimit, answer } = finalizeInChild(await writeExport(1, 1));
  assert.equal(Math.round(heapLimit / megabyte), 259);
  assert.equal(answer.status, 'completed');
});

test('finalize-memory: 50,000 users with 100 attributes end within the heap of the worker', async () => {
  const run = await largestExport();
  const { answer } = finalizeInChild(run);
  assert.deepEqual(answer, {
    status: 'completed',
    successCount: 50_000,
    failureCount: 0,
  });
  await assertResults(run, 'completed');
});

test('finalize-memory: the errors branch ends the same job within the heap of the worker', async () => {
  const run = await largestExport();
  const path = resultsPath(run.job.jobId, run.executionId);
  await rm(join(location, 'jobs', path), { force: true });
  const { answer } = finalizeInChild(run, { failed: true });
  assert.deepEqual(answer, {
    status: 'failed',
    successCount: 50_000,
    failureCount: 0,
  });
  await assertResults(run, 'failed');
});

test('finalize-memory: the cells of a read batch leave the memory', async () => {
  const highest = [];
  for (const attributes of [10, 100]) {
    const run = await writeExport(12_500, attributes);
    highest.push(finalizeInChild(run, { flags: ['--expose-gc'] }).highest);
  }
  const more = (highest[1] - highest[0]) / megabyte;
  assert.ok(more < 10, `100 attributes keep ${more.toFixed(1)} MB more.`);
});
