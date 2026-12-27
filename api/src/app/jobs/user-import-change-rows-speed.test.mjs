/**
 * Speed and file-open evidence of S5-B6 acceptance 6: 50,000 users with two changes each, first
 * and last page of both views, for an ended and a running job. No page opens jobConfig.json.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  importUsersPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { readUserImportChangeRows } from './user-write-job-reads.ts';

const USERS = 50_000;
const BATCH = 250;
const MAX_BYTES = 256 * 1024 * 1024;

const userId = (index) => `user-${index}`;
const userName = (index) => `Example User ${index}`;
const changesOf = () => [
  { type: 'status', currentValue: 'active', newValue: 'suspended' },
  { type: 'org-unit', currentValue: '/Schools/A', newValue: '/Schools/B' },
];
const itemOf = (index) => ({
  [userId(index)]: {
    row: index + 2,
    primaryEmail: `${userId(index)}@example.org`,
    changes: changesOf(),
  },
});

function outcomeText(outcome, changes) {
  if (outcome === 'succeeded') return { outcome };
  if (outcome === 'unknown')
    return { error: 'unknown', fallback: 'network-failure' };
  if (outcome === 'failed') return { error: 'not-found' };
  throw new Error(outcome);
}

async function writeJob(location) {
  const store = await createJobFileStore({ location });
  const jobId = randomUUID();
  const executionId = randomUUID();
  const users = Array.from({ length: USERS }, (_, index) => ({
    userId: userId(index),
    userName: userName(index),
    changes: 2,
  }));
  await store.writeJson(
    importUsersPath(jobId),
    { version: 1, notRun: 0, users },
    MAX_BYTES,
  );
  const batchCount = USERS / BATCH;
  for (let batch = 0; batch < batchCount; batch += 1) {
    const start = batch * BATCH;
    await store.writeJson(
      batchPath(jobId, executionId, 'updateApiData', batch),
      {
        batch,
        users: Array.from({ length: BATCH }, (_, offset) =>
          itemOf(start + offset),
        ),
      },
      MAX_BYTES,
    );
  }
  const success = [];
  const failure = [];
  for (let index = 0; index < USERS; index += 1) {
    const entry = outcomeText(index < USERS - 5 ? 'succeeded' : 'unknown');
    (index < USERS - 5 ? success : failure).push({ [userId(index)]: entry });
  }
  await store.writeJson(
    resultsPath(jobId, executionId),
    { jobId, executionId, status: 'failed', success, failure },
    MAX_BYTES,
  );
  const batchRow = (step, batch, status, extra = {}) => ({
    step_name: step,
    batch,
    status,
    item_count: BATCH,
    success_count: 0,
    failure_count: 0,
    skipped_count: 0,
    cancelled_count: 0,
    unknown_count: 0,
    expired_count: 0,
    ...extra,
  });
  const terminalBatches = [];
  const updateBatches = [];
  const verifyBatches = [];
  for (let batch = 0; batch < batchCount; batch += 1) {
    terminalBatches.push(
      batchRow('updateApiData', batch, 'failed', {
        success_count: batch === batchCount - 1 ? BATCH - 5 : BATCH,
        failure_count: batch === batchCount - 1 ? 5 : 0,
      }),
    );
    updateBatches.push(
      batchRow('updateApiData', batch, 'failed', {
        success_count: 0,
        failure_count: BATCH,
        unknown_count: BATCH,
      }),
    );
    verifyBatches.push(
      batch === batchCount - 1
        ? batchRow('verifyApiData', batch, 'failed', {
            success_count: BATCH - 5,
            failure_count: 5,
            unknown_count: 5,
          })
        : batchRow('verifyApiData', batch, 'succeeded', {
            success_count: BATCH,
            failure_count: 0,
          }),
    );
  }
  // A running job whose read-back ended clean for batches 0..198 and failed for batch 199. A clean
  // batch has no result file; batch 199 reads its `verifyApiData` result file.
  const runningVerify = { success: [], failure: [] };
  for (let offset = 0; offset < BATCH; offset += 1) {
    const id = userId((batchCount - 1) * BATCH + offset);
    const entry = outcomeText(offset < BATCH - 5 ? 'succeeded' : 'unknown');
    (offset < BATCH - 5 ? runningVerify.success : runningVerify.failure).push({
      [id]: entry,
    });
  }
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'verifyApiData', batchCount - 1),
    runningVerify,
    MAX_BYTES,
  );
  return {
    jobId,
    executionId,
    terminalBatches,
    runningBatches: [...updateBatches, ...verifyBatches],
  };
}

test('S5-B6 50,000 users with two changes record time, files, and memory on first and last pages', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'cc-user-import-speed-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const { jobId, executionId, terminalBatches, runningBatches } =
    await writeJob(location);
  const measurements = [];
  const measure = async (label, storeForRead, input) => {
    const opened = [];
    const tracked = {
      readJson: async (path, max) => {
        opened.push(path);
        return storeForRead.readJson(path, max);
      },
      exists: async (path) => storeForRead.exists(path),
    };
    let peakRss = process.memoryUsage().rss;
    let peakHeap = process.memoryUsage().heapUsed;
    const sample = setInterval(() => {
      const used = process.memoryUsage();
      if (used.rss > peakRss) peakRss = used.rss;
      if (used.heapUsed > peakHeap) peakHeap = used.heapUsed;
    }, 1);
    sample.unref?.();
    const before = process.memoryUsage();
    const maxRssBefore = process.resourceUsage().maxRSS * 1024;
    const started = performance.now();
    let page;
    try {
      page = await readUserImportChangeRows(tracked, input);
    } finally {
      clearInterval(sample);
    }
    const ms = performance.now() - started;
    const after = process.memoryUsage();
    const maxRssAfter = process.resourceUsage().maxRSS * 1024;
    peakRss = Math.max(peakRss, before.rss, after.rss);
    peakHeap = Math.max(peakHeap, before.heapUsed, after.heapUsed);
    const entry = {
      label,
      ms: Math.round(ms * 100) / 100,
      opened: opened.length,
      openedFiles: [...opened],
      jobConfigOpened: opened.some((path) => path.endsWith('jobConfig.json')),
      rssBefore: before.rss,
      rssAfter: after.rss,
      heapUsedBefore: before.heapUsed,
      heapUsedAfter: after.heapUsed,
      peakRssSampled: peakRss,
      peakHeapUsedSampled: peakHeap,
      peakRssDelta: peakRss - before.rss,
      peakHeapUsedDelta: peakHeap - before.heapUsed,
      maxRssBeforeBytes: maxRssBefore,
      maxRssAfterBytes: maxRssAfter,
    };
    measurements.push(entry);
    console.log(`S5-B6 SPEED ${JSON.stringify(entry)}`);
    assert.equal(entry.jobConfigOpened, false, label);
    if (entry.ms > 2000)
      console.log(
        `S5-B6 SLOW ${label}: ${entry.ms} ms; files=${entry.openedFiles.join(',')}`,
      );
    return page;
  };
  const lastPage = Math.ceil((USERS * 2) / 10) - 1;
  const terminal = {
    id: executionId,
    terminal: true,
    batches: terminalBatches,
  };
  const running = { id: executionId, terminal: false, batches: runningBatches };
  const page = 'all';
  const firstAll = await measure('ended all first', store, {
    jobId,
    execution: terminal,
    view: page,
    page: 0,
  });
  assert.equal(firstAll.pageCount, 10000);
  const lastAll = await measure('ended all last', store, {
    jobId,
    execution: terminal,
    view: page,
    page: lastPage,
  });
  assert.equal(lastAll.page, lastPage);
  const endedFailed = { ...terminal };
  const firstFailed = await measure('ended failed first', store, {
    jobId,
    execution: endedFailed,
    view: 'failed',
    page: 0,
  });
  assert.equal(firstFailed.total, 10);
  const lastFailed = await measure('ended failed last', store, {
    jobId,
    execution: endedFailed,
    view: 'failed',
    page: firstFailed.pageCount - 1,
  });
  assert.equal(lastFailed.rows.length, 5);
  const firstRunningAll = await measure('running all first', store, {
    jobId,
    execution: running,
    view: 'all',
    page: 0,
  });
  assert.equal(firstRunningAll.pageCount, 10000);
  const lastRunningAll = await measure('running all last', store, {
    jobId,
    execution: running,
    view: 'all',
    page: lastPage,
  });
  assert.equal(lastRunningAll.page, lastPage);
  const firstRunningFailed = await measure('running failed first', store, {
    jobId,
    execution: running,
    view: 'failed',
    page: 0,
  });
  assert.equal(firstRunningFailed.total, 10);
  const lastRunningFailed = await measure('running failed last', store, {
    jobId,
    execution: running,
    view: 'failed',
    page: firstRunningFailed.pageCount - 1,
  });
  assert.equal(lastRunningFailed.rows.length, 5);
  // The jobConfig is never needed, and only the batch of the page opens.
  for (const entry of measurements) {
    assert.equal(entry.jobConfigOpened, false, entry.label);
    assert.ok(
      !entry.openedFiles.some((path) => path.endsWith('jobConfig.json')),
      entry.label,
    );
  }
  const opened = (prefix) =>
    measurements
      .filter((entry) => entry.label.startsWith(prefix))
      .map((entry) => [entry.label, entry.openedFiles.length]);
  // The ended pages read importUsers.json, results.json, and the one batch input of the page.
  for (const prefix of ['ended all', 'ended failed'])
    assert.ok(
      opened(prefix).every(([, count]) => count === 3),
      `${prefix}: ${JSON.stringify(opened(prefix))}`,
    );
  // Each running all page reads importUsers.json, the failed read-back file of batch 199 (the
  // totals need it), and its own batch input. The clean batches read no result file.
  const runningAll = measurements.filter((entry) =>
    entry.label.startsWith('running all'),
  );
  assert.deepEqual(
    runningAll.map((entry) => [entry.label, entry.openedFiles.length]),
    [
      ['running all first', 3],
      ['running all last', 3],
    ],
  );
  assert.ok(
    runningAll.every((entry) =>
      entry.openedFiles.some((path) =>
        path.endsWith('verifyApiData/batchResults199.json'),
      ),
    ),
    JSON.stringify(runningAll.map((entry) => entry.openedFiles)),
  );
  assert.ok(
    runningAll[0].openedFiles.some((path) =>
      path.endsWith('updateApiData/batch0.json'),
    ),
    JSON.stringify(runningAll[0].openedFiles),
  );
  assert.ok(
    runningAll[1].openedFiles.some((path) =>
      path.endsWith('updateApiData/batch199.json'),
    ),
    JSON.stringify(runningAll[1].openedFiles),
  );
  assert.ok(
    opened('running failed').every(([, count]) => count === 3),
    JSON.stringify(opened('running failed')),
  );
  // The path is only checked through file opens; jobConfig.json is never written.
  const result = await store.exists(jobConfigPath(jobId));
  assert.equal(result, false);
});
