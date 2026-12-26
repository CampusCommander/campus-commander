/**
 * The child process of `user-import-steps.test.mjs` (Users S5-W2a). It runs `readSource` and `split`
 * of one user import in the heap of the worker container: 259 MB with the flags of the parent. It
 * uses the real step frame, the real parts, and a real file store. PostgreSQL is a double, and the
 * parent writes the job files.
 */
import { randomUUID } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { batchResultsPath, createJobFileStore } from '@campus/job-files';
import { JobStepFrame } from './job-steps.ts';
import { userImportParts } from './user-import-steps.ts';

const print = (value) => console.log(JSON.stringify(value));
print({ heapLimit: getHeapStatistics().heap_size_limit });

const { location, job } = JSON.parse(process.argv[2]);
const finished = ['succeeded', 'failed', 'cancelled', 'skipped'];
const execution = {
  executionId: randomUUID(),
  jobId: job.jobId,
  status: 'queued',
  startedAt: null,
  cancelRequested: false,
  steps: [],
};
const batches = new Map();
const publication = { revision: 1 };
const stepOf = (name) => execution.steps.find((step) => step.name === name);
const doneAnswer = ({ successCount, failureCount }) => ({
  outcome: 'done',
  successCount,
  failureCount,
  cancelRequested: false,
});
const functions = {
  begin_job_execution([, , , , steps]) {
    execution.steps = steps.map((name, position) => ({
      name,
      position,
      status: 'pending',
      batchCount: null,
    }));
    return { executionId: execution.executionId, number: 1, publication };
  },
  read_job_execution: () => structuredClone(execution),
  start_job_execution_step([, , name, counts]) {
    execution.status = 'running';
    Object.assign(stepOf(name), {
      status: 'running',
      batchCount: counts.length,
    });
    for (const batch of counts.keys())
      batches.set(`${name}:${batch}`, { status: 'pending', attempt: null });
    return { outcome: 'running', statusChanged: true, publication };
  },
  claim_job_execution_batch([, , name, number, attempt]) {
    const batch = batches.get(`${name}:${number}`);
    if (finished.includes(batch.status)) return doneAnswer(batch);
    if (batch.status === 'running')
      return { outcome: 'running', cancelRequested: false };
    Object.assign(batch, { status: 'running', attempt });
    return { outcome: 'running', cancelRequested: false, publication };
  },
  release_job_execution_batch([, , name, number]) {
    batches.get(`${name}:${number}`).released = true;
    return { outcome: 'released' };
  },
  recover_job_execution_batch([, , name, number]) {
    const batch = batches.get(`${name}:${number}`);
    if (!batch.released) return { outcome: 'busy' };
    batch.released = false;
    return { outcome: 'recovered' };
  },
  finish_job_execution_batch([, , name, number, , status, ...counts]) {
    const batch = batches.get(`${name}:${number}`);
    const [successCount, failureCount] = counts;
    Object.assign(batch, { status, successCount, failureCount });
    return { ...doneAnswer(batch), outcome: status, publication };
  },
  finish_job_execution_step([, , name, status]) {
    stepOf(name).status = status;
    return { outcome: status, publication };
  },
};
const database = {
  async query(sql, values = []) {
    if (sql.startsWith('SET LOCAL')) return { rows: [] };
    if (sql.includes('FROM cc.jobs'))
      return { rows: [{ ...job, createdAt: null }] };
    const name = /cc\.([a-z_]+)\(/.exec(sql)?.[1] ?? sql;
    if (!(name in functions))
      throw new Error(`The double does not answer ${name}.`);
    return { rows: [{ result: functions[name](values) }] };
  },
};
database.transaction = async (work) => await work(database);

const stub = {
  rounds: () => [],
  sendRound: async () => ({ success: [], failure: [] }),
};
const parts = userImportParts({
  database,
  cipher: { open: () => ({}) },
  reader: {},
  cache: {},
  now: () => new Date('2026-12-25T12:00:00.000Z'),
});
const definition = {
  type: 'userImportTest',
  dataKey: 'users',
  itemActions: null,
  before: ['readSource'],
  steps: ['selectStale', 'fetchFromApi', 'updateEntityCache', 'validateRows'],
  handlers: {
    readSource: parts.handlers.readSource,
    selectStale: stub,
    fetchFromApi: parts.handlers.fetchFromApi,
    updateEntityCache: parts.handlers.updateEntityCache,
    validateRows: stub,
  },
  plan: parts.plan,
};
const store = await createJobFileStore({ location });
const frame = new JobStepFrame({
  database,
  store,
  types: new Map([[definition.type, definition]]),
});
const call = (step, extra = {}) =>
  frame.run(
    {
      step,
      customerId: job.customerId,
      jobId: job.jobId,
      correlationId: randomUUID(),
      ...extra,
    },
    new AbortController().signal,
  );
let highest = process.memoryUsage().heapUsed;
const mark = () => {
  globalThis.gc?.();
  highest = Math.max(highest, process.memoryUsage().heapUsed);
};
const { executionId } = await call('begin', {
  kestraExecutionId: randomUUID(),
});
const readSource = await call('readSource', {
  executionId,
  batch: 0,
  attempt: 0,
});
mark();
const entry = (
  await store.readJson(
    batchResultsPath(job.jobId, executionId, 'readSource', 0),
    200 * 2 ** 20,
  )
).success[0]['upload.csv'];
const split = await call('split', { executionId });
mark();
print({
  readSource,
  entry: {
    rows: entry.rows,
    unchanged: entry.unchanged,
    candidates: entry.candidates,
    rejected: entry.rejected,
    warnings: entry.warnings,
  },
  split: {
    batches: split.batches.length,
    steps: split.steps,
    tail: split.tail,
    after: split.after,
  },
  highest,
  rss: process.memoryUsage().rss,
});
