import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { createJobFileStore, resultsPath } from '@campus/job-files';
import { JOB_RESULTS_MAX_BYTES } from '@campus/application-contracts';
import {
  JOB_TYPE_READS,
  TERMINAL_EXECUTION_STATUSES,
  executionPhase,
  executionProgressCounts,
  maximumResultsFileBytes,
  readExecutionExportFile,
} from './job-execution-reads.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const EXECUTION = '22222222-2222-4222-8222-222222222222';

/** One step state of the read map, as the step query answers it. */
const step = (overrides = {}) => ({
  step_name: 'buildExport',
  position: 0,
  status: 'succeeded',
  batch_count: 2,
  started_at: new Date('2026-12-12T12:00:00.000Z'),
  item_total: 10,
  items_finished: 8,
  success_sum: 7,
  failure_sum: 1,
  ...overrides,
});

/** The test entry of an export type: one result step and two named phases (open point 5). */
const EXPORT_READS = Object.freeze({
  deviceExport: Object.freeze({
    resultStep: 'buildExport',
    phases: Object.freeze({
      buildExport: 'write-rows',
      aggregateDataset: 'prepare-download',
    }),
    exportOutputs: true,
  }),
});

test('the read map names the result step of every family', () => {
  assert.deepEqual(Object.keys(JOB_TYPE_READS).sort(), [
    'deviceExport',
    'deviceStatus',
    'deviceSync',
    'deviceUpdate',
    'userSync',
  ]);
  // Card 6a ruling 4: the device write types read back with verifyApiData.
  assert.equal(JOB_TYPE_READS.deviceUpdate.resultStep, 'verifyApiData');
  assert.equal(JOB_TYPE_READS.deviceStatus.resultStep, 'verifyApiData');
  // Card 7a ruling 4: the sync types write the EntityCache last.
  assert.equal(JOB_TYPE_READS.deviceSync.resultStep, 'updateEntityCache');
  assert.equal(JOB_TYPE_READS.userSync.resultStep, 'updateEntityCache');
  // Slice 9a: the export type reads the phase of its three steps and its file from `results.json`.
  assert.equal(JOB_TYPE_READS.deviceExport.resultStep, 'buildExport');
  assert.deepEqual(JOB_TYPE_READS.deviceExport.phases, {
    buildExport: 'write-rows',
    aggregateDataset: 'prepare-download',
    writeSheet: 'create-sheet',
  });
  assert.equal(JOB_TYPE_READS.deviceExport.exportOutputs, true);
  // No validation entry before slice 9b.
  assert.ok(!('deviceImportValidate' in JOB_TYPE_READS));
});

test('the five terminal statuses and the results file cap are the design values', () => {
  assert.deepEqual([...TERMINAL_EXECUTION_STATUSES].sort(), [
    'cancelled',
    'completed',
    'completed-with-errors',
    'failed',
    'needs-review',
  ]);
  // The write cap of the same file (worker/src/job-steps.ts, design 5.6). Review round 3 R4c:
  // the reader takes the shared bound that admits the largest result file.
  assert.equal(maximumResultsFileBytes, JOB_RESULTS_MAX_BYTES);
  assert.ok(maximumResultsFileBytes > 256 * 1024 * 1024);
});

test('a terminal execution counts its own two counters', () => {
  const counts = executionProgressCounts(
    {
      type: 'deviceUpdate',
      terminal: true,
      successCount: 4,
      failureCount: 2,
      steps: [step({ step_name: 'verifyApiData', success_sum: 99 })],
    },
    JOB_TYPE_READS,
  );
  assert.deepEqual(counts, { succeeded: 4, failed: 2 });
});

test('a running execution counts the batch sums of its result step alone', () => {
  // Guard G9: the mutation sums the batches of every step, which adds the data step here.
  const counts = executionProgressCounts(
    {
      type: 'deviceUpdate',
      terminal: false,
      successCount: 0,
      failureCount: 0,
      steps: [
        step({
          step_name: 'updateApiData',
          position: 1,
          success_sum: 5,
          failure_sum: 0,
        }),
        step({
          step_name: 'verifyApiData',
          position: 2,
          success_sum: 2,
          failure_sum: 1,
        }),
      ],
    },
    JOB_TYPE_READS,
  );
  assert.deepEqual(counts, { succeeded: 2, failed: 1 });
});

test('a type without a read entry, or no execution, counts nothing while it runs', () => {
  assert.deepEqual(
    executionProgressCounts(
      {
        type: 'deviceCommand',
        terminal: false,
        successCount: 0,
        failureCount: 0,
        steps: [step({ step_name: 'pollCommands', success_sum: 3 })],
      },
      JOB_TYPE_READS,
    ),
    { succeeded: 0, failed: 0 },
  );
  assert.deepEqual(
    executionProgressCounts(
      {
        type: null,
        terminal: false,
        successCount: 0,
        failureCount: 0,
        steps: [],
      },
      JOB_TYPE_READS,
    ),
    { succeeded: 0, failed: 0 },
  );
});

test('a running export answers the phase of its current step', () => {
  const phase = executionPhase(
    {
      type: 'deviceExport',
      action: 'export-devices',
      status: 'running',
      currentStep: 'buildExport',
      steps: [
        step({ step_name: 'buildExport', position: 0 }),
        step({
          step_name: 'aggregateDataset',
          position: 1,
          status: 'pending',
          started_at: null,
          batch_count: null,
          item_total: 0,
          items_finished: 0,
        }),
      ],
    },
    EXPORT_READS,
  );
  // done counts the items of the finished batches, and total the items of every batch.
  assert.deepEqual(phase, { name: 'write-rows', done: 8, total: 10 });
});

test('a finished export answers the last started step that the map names', () => {
  const phase = executionPhase(
    {
      type: 'deviceExport',
      action: 'export-devices',
      status: 'completed',
      currentStep: null,
      steps: [
        step({
          step_name: 'split',
          position: 0,
          started_at: new Date(),
          batch_count: null,
        }),
        step({ step_name: 'buildExport', position: 1 }),
        step({ step_name: 'aggregateDataset', position: 2 }),
      ],
    },
    EXPORT_READS,
  );
  assert.deepEqual(phase, { name: 'prepare-download', done: 8, total: 10 });
});

test('a step that the map does not name answers no phase, and a step without batches no total', () => {
  assert.equal(
    executionPhase(
      {
        type: 'deviceExport',
        action: 'export-devices',
        status: 'running',
        currentStep: 'split',
        steps: [step({ step_name: 'split' })],
      },
      EXPORT_READS,
    ),
    null,
  );
  assert.deepEqual(
    executionPhase(
      {
        type: 'deviceExport',
        action: 'export-devices',
        status: 'running',
        currentStep: 'buildExport',
        steps: [
          step({
            step_name: 'buildExport',
            batch_count: null,
            item_total: 0,
            items_finished: 0,
          }),
        ],
      },
      EXPORT_READS,
    ),
    { name: 'write-rows', done: 0, total: null },
  );
});

test('only an export or validation action carries a phase', () => {
  // Guard G10: the mutation answers a phase for every action that holds a phases entry. The
  // contract refine of jobSummarySchema refuses a phase outside the two file actions.
  for (const action of [
    'update-device-annotations',
    'refresh-inventory',
    'disable-devices',
  ]) {
    assert.equal(
      executionPhase(
        {
          type: 'deviceExport',
          action,
          status: 'running',
          currentStep: 'buildExport',
          steps: [step()],
        },
        EXPORT_READS,
      ),
      null,
    );
  }
  // A validation action whose type holds no phases entry answers no phase either.
  assert.equal(
    executionPhase(
      {
        type: 'deviceImportValidate',
        action: 'validate-device-import',
        status: 'running',
        currentStep: 'validateRows',
        steps: [step({ step_name: 'validateRows' })],
      },
      EXPORT_READS,
    ),
    null,
  );
});

/** A fresh job root for the export reader, with its store. */
async function jobRoot(t) {
  const location = await mkdtemp(join(tmpdir(), 'job-execution-reads-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  return createJobFileStore({ location });
}

test('a terminal export reads the outputs of results.json', async (t) => {
  const store = await jobRoot(t);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      status: 'completed',
      startedAt: '2026-12-12T12:00:00Z',
      finishedAt: '2026-12-12T12:05:00Z',
      success: [],
      failure: [],
      outputs: {
        exportPath: `${JOB}/${EXECUTION}/export.csv`,
        fileName: 'devices-export.csv',
        format: 'csv',
        sizeBytes: 2048,
        rows: 12,
        columns: 5,
        sheetUrl: null,
      },
    },
    1024 * 1024,
  );
  assert.deepEqual(await readExecutionExportFile(store, JOB, EXECUTION), {
    name: 'devices-export.csv',
    format: 'csv',
    sizeBytes: 2048,
    rows: 12,
    columns: 5,
    // The file never expires (design 5.7).
    expiresAt: null,
    sheetUrl: null,
  });
});

test('a Sheet export carries its link and a null size', async (t) => {
  const store = await jobRoot(t);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      outputs: {
        exportPath: `${JOB}/${EXECUTION}/export.csv`,
        fileName: 'devices-export',
        format: 'sheet',
        sizeBytes: null,
        rows: 12,
        columns: 5,
        sheetUrl: 'https://docs.google.com/spreadsheets/d/example/edit',
      },
    },
    1024 * 1024,
  );
  const file = await readExecutionExportFile(store, JOB, EXECUTION);
  assert.equal(file?.format, 'sheet');
  assert.equal(file?.sizeBytes, null);
  assert.equal(
    file?.sheetUrl,
    'https://docs.google.com/spreadsheets/d/example/edit',
  );
});

test('a missing results file answers 503 job-store-unavailable', async (t) => {
  const store = await jobRoot(t);
  await assert.rejects(
    readExecutionExportFile(store, JOB, EXECUTION),
    (error) => {
      assert.ok(error instanceof ServiceUnavailableException);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('an outputs block outside the schema answers 503 job-store-unavailable', async (t) => {
  // A row count below zero, a format that the contract does not hold, and a block without keys.
  for (const outputs of [
    {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      fileName: 'devices-export.csv',
      format: 'csv',
      sizeBytes: null,
      rows: -1,
      columns: 5,
      sheetUrl: null,
    },
    {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      fileName: 'devices-export.csv',
      format: 'xlsx',
      sizeBytes: null,
      rows: 12,
      columns: 5,
      sheetUrl: null,
    },
    { fileName: 'devices-export.csv' },
  ]) {
    const store = await jobRoot(t);
    await store.writeJson(
      resultsPath(JOB, EXECUTION),
      { outputs },
      1024 * 1024,
    );
    await assert.rejects(
      readExecutionExportFile(store, JOB, EXECUTION),
      (error) => {
        assert.ok(error instanceof ServiceUnavailableException);
        assert.deepEqual(error.getResponse(), {
          reason: 'job-store-unavailable',
        });
        return true;
      },
    );
  }
});
