/**
 * The child process of `import-apply-memory.test.mjs` (card t_b3b7e9d9). It runs four real
 * `updateApiData` batch calls of one `userImportApply` execution beside the `finalize` of another
 * one, with the real step frame, the real job type, the real Google user writer, and a real file
 * store. The batch calls hold at `writeImports`. The parent sets the heap limit and writes the job
 * files. Google is the batch transport double, and PostgreSQL is a double of the job functions.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import {
  GoogleBatchService,
  GoogleUserWriter,
} from '@campus/google-connection';
import {
  fakeGoogle,
  testClock,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { JobStepFrame } from './job-steps.ts';
import {
  USER_IMPORT_APPLY_TYPE,
  userImportApplyJobTypes,
} from './user-import-apply-job-types.ts';

const { location, jobA, executionA, jobB, executionB, batches, trial } =
  JSON.parse(process.argv[2]);
const print = (value) => console.log(JSON.stringify(value));
print({ heapLimit: getHeapStatistics().heap_size_limit, trial });

/** The peak heap and RSS of the process, sampled on every file call and every 10 ms. */
let peakHeap = 0;
let peakRss = 0;
let lastHeap = 0;
let lastRss = 0;
function hwm() {
  try {
    const match = /VmHWM:\s+(\d+) kB/.exec(
      readFileSync('/proc/self/status', 'utf8'),
    );
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}
function sample() {
  const usage = process.memoryUsage();
  peakHeap = Math.max(peakHeap, usage.heapUsed);
  peakRss = Math.max(peakRss, usage.rss, hwm());
  if (peakHeap - lastHeap >= 1 * 2 ** 20 || peakRss - lastRss >= 4 * 2 ** 20) {
    lastHeap = peakHeap;
    lastRss = peakRss;
    print({ sampleHeap: peakHeap, sampleRss: peakRss });
  }
}
const timer = setInterval(sample, 10);

const rawStore = await createJobFileStore({ location });
const store = {
  ...rawStore,
  async readJson(path, maximum) {
    sample();
    const value = await rawStore.readJson(path, maximum);
    sample();
    return value;
  },
  async writeJson(path, value, maximum) {
    sample();
    const result = await rawStore.writeJson(path, value, maximum);
    sample();
    return result;
  },
};

const finished = ['succeeded', 'failed', 'cancelled', 'skipped'];
const terminal = [
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
];
const step = (name, position, status, batchCount) => ({
  name,
  position,
  status,
  batchCount,
  batchesDone: status === 'succeeded' ? batchCount : 0,
});
const executions = new Map([
  [
    executionA,
    {
      executionId: executionA,
      jobId: jobA.jobId,
      status: 'running',
      startedAt: null,
      cancelRequested: false,
      steps: [
        step('updateApiData', 0, 'running', batches),
        step('verifyApiData', 1, 'pending', null),
        step('updateEntityCache', 2, 'pending', null),
      ],
    },
  ],
  [
    executionB,
    {
      executionId: executionB,
      jobId: jobB.jobId,
      status: 'running',
      startedAt: null,
      cancelRequested: false,
      steps: [
        step('updateApiData', 0, 'running', batches),
        step('verifyApiData', 1, 'running', batches),
        step('updateEntityCache', 2, 'running', batches),
      ],
    },
  ],
]);
const jobRows = new Map([
  [
    jobA.jobId,
    {
      jobId: jobA.jobId,
      customerId: jobA.customerId,
      displayId: 'UIA-001',
      type: USER_IMPORT_APPLY_TYPE,
      configPath: 'jobConfig.json',
      batchSize: jobA.batchSize,
      createdAt: null,
    },
  ],
  [
    jobB.jobId,
    {
      jobId: jobB.jobId,
      customerId: jobB.customerId,
      displayId: 'UIA-002',
      type: USER_IMPORT_APPLY_TYPE,
      configPath: 'jobConfig.json',
      batchSize: jobB.batchSize,
      createdAt: null,
    },
  ],
]);
const batchRows = new Map();
const refused = () => Object.assign(new Error('refused'), { code: '22023' });
const executionOf = (executionId) => executions.get(executionId);
const stepOf = (executionId, name) =>
  executionOf(executionId)?.steps.find((entry) => entry.name === name);
const doneAnswer = (batch, executionId) => ({
  outcome: 'done',
  successCount: batch?.successCount ?? 0,
  failureCount: batch?.failureCount ?? 0,
  cancelRequested: executionOf(executionId)?.cancelRequested ?? false,
});
const functions = {
  read_job_execution([, executionId]) {
    const execution = executionOf(executionId);
    if (!execution) throw refused();
    return {
      ...execution,
      steps: execution.steps.map((entry) => ({ ...entry })),
    };
  },
  claim_job_execution_batch([, executionId, name, number]) {
    const execution = executionOf(executionId);
    const view = stepOf(executionId, name);
    if (
      !execution ||
      terminal.includes(execution.status) ||
      view?.status !== 'running'
    )
      throw refused();
    const key = `${executionId}:${name}:${number}`;
    const batch = batchRows.get(key);
    if (batch && finished.includes(batch.status))
      return doneAnswer(batch, executionId);
    if (!batch) batchRows.set(key, { status: 'running', attempt: 0 });
    return {
      outcome: 'running',
      cancelRequested: execution.cancelRequested,
      publication: { revision: 1 },
    };
  },
  begin_job_execution_send([, executionId, name, number, attempt]) {
    const batch = batchRows.get(`${executionId}:${name}:${number}`);
    if (!batch || batch.attempt !== attempt) return { outcome: 'stale' };
    return {
      outcome: executionOf(executionId).cancelRequested
        ? 'cancelled'
        : 'started',
    };
  },
  release_job_execution_batch([, executionId, name, number, attempt]) {
    const batch = batchRows.get(`${executionId}:${name}:${number}`);
    if (!batch || batch.status !== 'running' || batch.attempt !== attempt)
      return { outcome: 'stale' };
    batch.released = attempt;
    return { outcome: 'released' };
  },
  recover_job_execution_batch([, executionId, name, number, attempt]) {
    const batch = batchRows.get(`${executionId}:${name}:${number}`);
    if (batch?.released !== attempt) return { outcome: 'busy' };
    batch.released = undefined;
    return { outcome: 'recovered' };
  },
  finish_job_execution_batch([
    ,
    executionId,
    name,
    number,
    attempt,
    status,
    ...counts
  ]) {
    const key = `${executionId}:${name}:${number}`;
    let batch = batchRows.get(key);
    if (batch && finished.includes(batch.status))
      return doneAnswer(batch, executionId);
    if (!batch || batch.attempt !== attempt) return { outcome: 'stale' };
    const [successCount, failureCount] = counts;
    batch = { ...batch, status, successCount, failureCount };
    batchRows.set(key, batch);
    const view = stepOf(executionId, name);
    if (view) view.batchesDone = (view.batchesDone ?? 0) + 1;
    return {
      ...doneAnswer(batch, executionId),
      outcome: status,
      publication: { revision: 1 },
    };
  },
  finish_job_execution_step([, executionId, name, status]) {
    const view = stepOf(executionId, name);
    if (view) view.status = status;
    return { outcome: status, publication: { revision: 1 } };
  },
  finalize_job_execution([
    ,
    executionId,
    status,
    successCount,
    failureCount,
    failure,
  ]) {
    const execution = executionOf(executionId);
    Object.assign(execution, { status, successCount, failureCount, failure });
    return {
      outcome: 'done',
      status,
      successCount,
      failureCount,
      publication: { revision: 1 },
    };
  },
  record_entity_jobs: ([, , rows]) => JSON.parse(rows).length,
  read_job_step_connection: () => ({
    outcome: 'ready',
    generation: 7,
    credentialId: '55555555-5555-4555-8555-555555555555',
    envelope: { ciphertext: 'envelope' },
    delegatedSubject: 'connection@example.org',
  }),
  apply_user_account_job_values: () => ({ applied: 0, changed: [] }),
  apply_user_attribute_job_values: () => ({ applied: 0, changed: [] }),
};
const database = {
  async query(text, values = []) {
    if (text.startsWith('SET LOCAL')) return { rows: [] };
    if (text.includes('FROM cc.jobs')) {
      const row = jobRows.get(values[0]);
      return { rows: row ? [row] : [] };
    }
    if (text.includes('FROM cc.job_execution_batches')) {
      const [, executionId, name, number] = values;
      const batch = batchRows.get(`${executionId}:${name}:${number}`);
      return { rows: batch ? [{ ...batch }] : [] };
    }
    const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
    if (name === 'screen_job_batch_scope')
      return {
        rows: JSON.parse(values[2]).map(({ id }) => ({
          itemId: id,
          currentPath: '/Schools/A',
          outside: false,
        })),
      };
    if (name === 'user_protection')
      return {
        rows: JSON.parse(values[2]).map(({ userId }) => ({
          userId,
          connectionAccount: false,
        })),
      };
    if (name === undefined || !(name in functions))
      throw new Error(
        `Unexpected SQL in the memory fixture: ${text.slice(0, 120)}`,
      );
    return { rows: [{ result: functions[name](values) }] };
  },
  transaction: async (work) => await work(database),
};

const google = fakeGoogle((part) => ({
  status: 200,
  body: part.method === 'POST' ? undefined : { id: part.key },
}));
class DirectoryBatch extends GoogleBatchService {
  execute(call) {
    return super.execute({ ...call, getClient: google.getClient });
  }
}
const clock = testClock();
const realWriter = new GoogleUserWriter({ batch: new DirectoryBatch(clock) });
const { promise: heldAll, resolve: markHeld } = Promise.withResolvers();
const { promise: release, resolve: releaseAll } = Promise.withResolvers();
let reached = 0;
const writeImports = realWriter.writeImports.bind(realWriter);
const writer = {
  async writeImports(...args) {
    reached += 1;
    if (reached === 4) markHeld();
    await release;
    return await writeImports(...args);
  },
  importReads: (...args) => realWriter.importReads(...args),
};
const [definition] = userImportApplyJobTypes({
  database,
  credential: {
    open: () => ({
      subject: 'connection@example.org',
      serviceAccount: {
        client_email: 'fixture@project.iam.gserviceaccount.com',
        private_key: 'synthetic-private-key',
        private_key_id: 'fixture',
      },
    }),
  },
  writer,
  reader: writer,
  cache: { increment: async () => undefined, publish: async () => undefined },
  now: () => new Date(clock.time),
});
const frame = new JobStepFrame({
  database,
  store,
  types: new Map([[definition.type, definition]]),
  now: () => new Date(clock.time),
});
const signal = new AbortController().signal;
const run = (request) => frame.run(request, signal);

const batchCalls = [0, 1, 2, 3].map((batch) =>
  run({
    step: 'updateApiData',
    customerId: jobA.customerId,
    jobId: jobA.jobId,
    correlationId: randomUUID(),
    executionId: executionA,
    batch,
    attempt: 0,
  }),
);
await Promise.race([heldAll, ...batchCalls]);
if (reached !== 4)
  throw new Error(`Only ${reached} updateApiData calls reached writeImports.`);
sample();
const finalizeAnswer = await run({
  step: 'finalize',
  customerId: jobB.customerId,
  jobId: jobB.jobId,
  correlationId: randomUUID(),
  executionId: executionB,
});
sample();
releaseAll();
const batchAnswers = await Promise.all(batchCalls);
sample();

const writes = google.sent
  .flat()
  .filter((part) => part.method === 'PATCH' || part.method === 'PUT');
const writeIds = writes.map((part) => part.key);
const resultChecks = [];
for (let batch = 0; batch < 4; batch += 1) {
  const value = await rawStore.readJson(
    batchResultsPath(jobA.jobId, executionA, 'updateApiData', batch),
    200 * 2 ** 20,
  );
  resultChecks.push({
    batch,
    success: value.success?.length ?? 0,
    failure: value.failure?.length ?? 0,
  });
}
const results = await rawStore.readJson(
  resultsPath(jobB.jobId, executionB),
  200 * 2 ** 20,
);
clearInterval(timer);
sample();
print({
  heapLimit: getHeapStatistics().heap_size_limit,
  trial,
  finalizeAnswer,
  batchAnswers,
  writes: writes.length,
  distinctWrites: new Set(writeIds).size,
  resultChecks,
  finalized: {
    status: results.status,
    success: results.success?.length ?? 0,
    failure: results.failure?.length ?? 0,
  },
  peakHeap,
  peakRss,
  kernelPeakRss: hwm(),
});
