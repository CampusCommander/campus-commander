/**
 * Job files and the child process of the import overlap measurement (card t_b3b7e9d9). The data
 * is made up, with addresses at `example.org`, and Google is a double. Written in chunks, so the
 * parent keeps no large string or object in memory.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batchPath, batchResultsPath, jobConfigPath } from '@campus/job-files';

export const megabyte = 2 ** 20;
export const batchSize = 500;
/** The heap of the worker container. Without the second flag, Node takes 448 MB or more. */
export const workerHeap = [
  '--max-old-space-size=256',
  '--max-semi-space-size=1',
];
const register = new URL(
  '../../libs/application-contracts/test-register.mjs',
  import.meta.url,
).href;
const fixture = fileURLToPath(
  new URL('./import-apply-memory.fixture.mjs', import.meta.url),
);
const writeChunkBytes = 1 * megabyte;
const idOf = (number) => String(10n ** 20n + BigInt(number));

/** Write one job file in chunks. */
async function writeJobFile(location, relative, chunks) {
  const path = join(location, 'jobs', relative);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, 'wx', 0o600);
  try {
    let buffer = '';
    for await (const chunk of chunks) {
      buffer += chunk;
      if (buffer.length >= writeChunkBytes) {
        await handle.write(buffer);
        buffer = '';
      }
    }
    if (buffer.length > 0) await handle.write(buffer);
  } finally {
    await handle.close();
  }
}

/** The JSON text of one import item with `changes` attribute changes. */
function itemText(id, row, changes, nonAscii = false) {
  const char = nonAscii && row === 2 ? '\u0100' : '';
  const changesText = Array.from({ length: changes }, (_, index) => {
    const field = `Field${index + 1}`;
    return `{"type":"attribute","attribute":"attr:StudentInfo.${field}","label":"${field}","currentValue":"old","newValue":"new${char}"}`;
  }).join(',');
  return `{"${id}":{"row":${row},"primaryEmail":"${id}@example.org","changes":[${changesText}]}}`;
}

function* itemChunks(users, changes, start, end, nonAscii = false) {
  for (let index = start; index < end; index += 1) {
    const id = idOf(index);
    yield `${index === start ? '' : ','}${itemText(id, index + 2, changes, nonAscii)}`;
  }
}

function* recordedChunks(users) {
  for (let index = 0; index < users; index += 1) {
    const id = idOf(index);
    yield `${index === 0 ? '' : ','}"${id}":{"orgUnitPath":"/Schools/A","name":"Example User"}`;
  }
}

/** Write the `jobConfig.json` of one import with `users` users and `changes` changes each. */
async function writeJobConfig(location, job, users, changes, nonAscii = false) {
  const fields = Array.from({ length: changes }, (_, index) => ({
    schemaName: 'StudentInfo',
    fieldName: `Field${index + 1}`,
    fieldType: 'STRING',
    multiValued: false,
  }));
  const base = {
    type: 'userImportApply',
    jobId: job.jobId,
    customerId: job.customerId,
    displayId: job.displayId,
    configPath: 'jobConfig.json',
    batchSize: job.batchSize,
    createdAt: null,
    options: { roundSize: 250, fields },
  };
  const prefix = `${JSON.stringify(base).slice(0, -1)},"data":{"users":[`;
  const suffix = `],"recorded":{${Array.from(recordedChunks(users)).join('')}}}}`;
  const chunks = (function* () {
    yield prefix;
    yield* itemChunks(users, changes, 0, users, nonAscii);
    yield suffix;
  })();
  await writeJobFile(location, jobConfigPath(job.jobId), chunks);
}

/** Write the batch files of batches 0 to 3 of one import execution. */
async function writeBatchFiles(
  location,
  job,
  executionId,
  users,
  changes,
  nonAscii = false,
) {
  for (let batch = 0; batch < 4; batch += 1) {
    const start = batch * batchSize;
    const end = Math.min(users, start + batchSize);
    const chunks = (function* () {
      yield `{"batch":${batch},"users":[`;
      yield* itemChunks(users, changes, start, end, nonAscii);
      yield ']}';
    })();
    await writeJobFile(
      location,
      batchPath(job.jobId, executionId, 'updateApiData', batch),
      chunks,
    );
  }
}

/** Write the batch results that the finalize of another import reads. */
async function writeFinalizeFiles(location, job, executionId, users) {
  // The child's test clock starts at 0 (testClock in batch-fake.mjs), so this time is before it.
  const observedAt = new Date(0).toISOString();
  const batches = Math.ceil(users / batchSize);
  for (let batch = 0; batch < batches; batch += 1) {
    await writeJobFile(
      location,
      batchResultsPath(job.jobId, executionId, 'updateApiData', batch),
      ['{"success":[],"failure":[]}'],
    );
    const start = batch * batchSize;
    const end = Math.min(users, start + batchSize);
    const chunks = (function* () {
      yield '{"success":[';
      for (let index = start; index < end; index += 1) {
        const id = idOf(index);
        yield `${index === start ? '' : ','}{"${id}":{"outcome":"succeeded","observedAt":"${observedAt}","verifiedBy":"read-back"}}`;
      }
      yield '],"failure":[]}';
    })();
    await writeJobFile(
      location,
      batchResultsPath(job.jobId, executionId, 'verifyApiData', batch),
      chunks,
    );
  }
}

/** The job files of one measured case. */
export async function prepareCase(users, changes, nonAscii = false) {
  const location = await mkdtemp(join(tmpdir(), 'cc-import-memory-'));
  const jobA = {
    jobId: randomUUID(),
    customerId: 'C0123456',
    displayId: 'UIA-001',
    batchSize,
  };
  const jobB = {
    jobId: randomUUID(),
    customerId: 'C0123456',
    displayId: 'UIA-002',
    batchSize,
  };
  const executionA = randomUUID();
  const executionB = randomUUID();
  await writeJobConfig(location, jobA, users, changes, nonAscii);
  await writeJobConfig(location, jobB, users, changes, nonAscii);
  await writeBatchFiles(location, jobA, executionA, users, changes, nonAscii);
  await writeFinalizeFiles(location, jobB, executionB, users);
  const bytes = (await stat(join(location, 'jobs', jobConfigPath(jobA.jobId))))
    .size;
  assert.equal(bytes > 0, true);
  return {
    location,
    jobA,
    executionA,
    jobB,
    executionB,
    batches: Math.ceil(users / batchSize),
    bytes,
    users,
    changes,
    nonAscii,
  };
}

/** Run the overlap in a child process with the worker heap, and return its report. */
export function runChild(prepared, trial = 1) {
  const { location, jobA, executionA, jobB, executionB, batches } = prepared;
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [
      ...workerHeap,
      '--import',
      register,
      fixture,
      JSON.stringify({
        location,
        jobA,
        executionA,
        jobB,
        executionB,
        batches,
        trial,
      }),
    ],
    {
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 180_000,
      maxBuffer: 32 * megabyte,
    },
  );
  const report = {};
  for (const line of result.stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      Object.assign(report, JSON.parse(line));
    } catch {
      // A partial line after an out-of-memory stop is not a report.
    }
  }
  const failure = /FATAL ERROR: ([^\n]+)/.exec(result.stderr)?.[1];
  return {
    status: result.status,
    signal: result.signal,
    failure: failure ?? (result.error?.message || undefined),
    stderr: result.stderr,
    stdout: result.stdout,
    report,
    milliseconds: Date.now() - started,
  };
}
