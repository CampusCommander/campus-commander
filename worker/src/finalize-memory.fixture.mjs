/**
 * The child process of `finalize-memory.test.mjs`. It ends one user export or one import validation
 * with the real step frame, the real type, and a real file store. PostgreSQL is a double. The
 * parent sets the heap limit.
 */
import { getHeapStatistics } from 'node:v8';
import { createJobFileStore } from '@campus/job-files';
import { JobStepFrame } from './job-steps.ts';
import { userExportJobTypes } from './user-export-steps.ts';
import { importJobType } from './device-import-steps.ts';
import { userImportApplyJobTypes } from './user-import-apply-job-types.ts';

const { location, job, executionId, batches, failed } = JSON.parse(
  process.argv[2],
);
const print = (value) => console.log(JSON.stringify(value));
// This line leaves first, so the parent also reads the limit of a process that runs out of heap.
print({ heapLimit: getHeapStatistics().heap_size_limit });

const step = (name, batchCount) => ({ name, status: 'running', batchCount });
const importSteps = [
  'readSource',
  'selectStale',
  'fetchFromApi',
  'updateEntityCache',
  'validateRows',
];
const writeSteps = ['updateApiData', 'verifyApiData', 'updateEntityCache'];
const execution = {
  jobId: job.jobId,
  startedAt: null,
  cancelRequested: false,
  steps:
    job.type === 'deviceImportValidate'
      ? importSteps.map((name) =>
          step(name, name === 'readSource' ? 1 : batches),
        )
      : job.type === 'userImportApply'
        ? writeSteps.map((name) => step(name, batches))
        : [step('buildExport', batches), step('aggregateDataset', 1)],
};
const database = {
  async query(text, values) {
    if (text.includes('FROM cc.jobs')) return { rows: [job] };
    const result = text.includes('cc.read_job_execution(')
      ? execution
      : { outcome: 'done', status: values[2] };
    return { rows: [{ result }] };
  },
};

const store = await createJobFileStore({ location });
/** The highest heap before a read. Each measurement follows a garbage collection. */
let highest = 0;
/** The highest process RSS beside the heap, because the worker container holds 768 MiB (R89). */
let highestRss = 0;
const measured = {
  ...store,
  async readJson(path, maxBytes) {
    if (globalThis.gc) {
      globalThis.gc();
      const usage = process.memoryUsage();
      highest = Math.max(highest, usage.heapUsed);
      highestRss = Math.max(highestRss, usage.rss);
    }
    return await store.readJson(path, maxBytes);
  },
};
const definition =
  job.type === 'deviceImportValidate'
    ? importJobType({
        database,
        cipher: {},
        reader: {},
        cache: {},
        orgUnits: {},
        drive: () => {
          throw new Error('no drive');
        },
      })
    : job.type === 'userImportApply'
      ? userImportApplyJobTypes({
          database,
          credential: {
            open: () => {
              throw new Error('no credential');
            },
          },
          writer: {},
          reader: {},
          cache: {},
          now: () => new Date(),
        })[0]
      : userExportJobTypes({ database })[0];
const frame = new JobStepFrame({
  database,
  store: measured,
  types: new Map([[definition.type, definition]]),
});
const answer = await frame.run(
  {
    step: 'finalize',
    customerId: job.customerId,
    jobId: job.jobId,
    correlationId: executionId,
    executionId,
    ...(failed ? { failed } : {}),
  },
  new AbortController().signal,
);
print({
  answer,
  highest,
  rss: Math.max(highestRss, process.memoryUsage().rss),
});
