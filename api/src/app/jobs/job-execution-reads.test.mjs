import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { JOB_RESULTS_MAX_BYTES } from '@campus/application-contracts';
import {
  JOB_TYPE_READS,
  TERMINAL_EXECUTION_STATUSES,
  attachExecutionExportPurposes,
  attachExecutionImportFacts,
  executionPhase,
  executionProgressCounts,
  maximumResultsFileBytes,
  readExecutionExportFile,
  readExecutionExportOptions,
  readExecutionImportOutputs,
  readExecutionTargets,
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
  skipped_sum: 0,
  cancelled_sum: 0,
  unknown_sum: 0,
  expired_sum: 0,
  ...overrides,
});

/** The stored counts of an execution that settled no item, and the progress they give. */
const noCounts = {
  successCount: 0,
  failureCount: 0,
  skippedCount: 0,
  cancelledCount: 0,
  unknownCount: 0,
  expiredCount: 0,
};
const noProgress = {
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
};

/** The test entry of an export type: one result step, two named phases, and two single steps. */
const EXPORT_READS = Object.freeze({
  deviceExport: Object.freeze({
    resultStep: 'buildExport',
    phases: Object.freeze({
      buildExport: 'write-rows',
      aggregateDataset: 'prepare-download',
    }),
    singleSteps: Object.freeze(['aggregateDataset']),
    exportOutputs: true,
  }),
});

test('the read map names the result step of every family', () => {
  assert.deepEqual(Object.keys(JOB_TYPE_READS).sort(), [
    'deviceChangeReport',
    'deviceCommand',
    'deviceExport',
    'deviceImportApply',
    'deviceImportValidate',
    'deviceStatus',
    'deviceSync',
    'deviceUpdate',
    'userAccountAction',
    'userAttributeUpdate',
    'userChangeReport',
    'userExport',
    'userImportApply',
    'userImportValidate',
    'userSync',
  ]);
  // Users S5-B6: the user import types read like their device counterparts.
  assert.equal(JOB_TYPE_READS.userImportApply.resultStep, 'verifyApiData');
  assert.equal(JOB_TYPE_READS.userImportValidate.resultStep, 'validateRows');
  assert.deepEqual(
    JOB_TYPE_READS.userImportValidate.phases,
    JOB_TYPE_READS.deviceImportValidate.phases,
  );
  // Users S4-B3: both user write types read back with verifyApiData.
  assert.equal(JOB_TYPE_READS.userAccountAction.resultStep, 'verifyApiData');
  assert.equal(JOB_TYPE_READS.userAttributeUpdate.resultStep, 'verifyApiData');
  // Audit card 14: both change report types read their counts from readEntityChanges.
  assert.equal(
    JOB_TYPE_READS.deviceChangeReport.resultStep,
    'readEntityChanges',
  );
  assert.equal(JOB_TYPE_READS.userChangeReport.resultStep, 'readEntityChanges');
  // FX-3: the command type counts the pollCommands batch sums while the poll loop runs.
  assert.equal(JOB_TYPE_READS.deviceCommand.resultStep, 'pollCommands');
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
  // Slice 9b: the validation type reads its phases from its five steps and its source kind.
  assert.equal(JOB_TYPE_READS.deviceImportValidate.resultStep, 'validateRows');
  // Slice 9c: the CHG type reads back with verifyApiData, as the device write types do.
  assert.equal(JOB_TYPE_READS.deviceImportApply.resultStep, 'verifyApiData');
  assert.deepEqual(JOB_TYPE_READS.deviceImportValidate.singleSteps, [
    'readSource',
  ]);
  assert.deepEqual(JOB_TYPE_READS.deviceImportValidate.phases, {
    readSource: 'header-check',
    selectStale: 'refresh',
    fetchFromApi: 'refresh',
    updateEntityCache: 'refresh',
    validateRows: 'compare',
  });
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

test('a terminal execution counts its own counters', () => {
  const counts = executionProgressCounts(
    {
      ...noCounts,
      type: 'deviceUpdate',
      terminal: true,
      successCount: 4,
      failureCount: 2,
      steps: [step({ step_name: 'verifyApiData', success_sum: 99 })],
    },
    JOB_TYPE_READS,
  );
  assert.deepEqual(counts, { ...noProgress, succeeded: 4, failed: 2 });
});

test('a terminal execution subtracts its skipped, cancelled, unknown, and expired counts from its failure count', () => {
  const counts = executionProgressCounts(
    {
      type: 'deviceUpdate',
      terminal: true,
      successCount: 4,
      failureCount: 15,
      skippedCount: 1,
      cancelledCount: 2,
      unknownCount: 3,
      expiredCount: 4,
      steps: [
        step({
          step_name: 'verifyApiData',
          success_sum: 99,
          failure_sum: 99,
          skipped_sum: 99,
          cancelled_sum: 99,
          unknown_sum: 99,
          expired_sum: 99,
        }),
      ],
    },
    JOB_TYPE_READS,
  );
  assert.deepEqual(counts, {
    succeeded: 4,
    failed: 5,
    unknown: 3,
    skipped: 1,
    expired: 4,
    cancelled: 2,
  });
});

test('a running execution subtracts the four other counts of its result step from its failure count', () => {
  const counts = executionProgressCounts(
    {
      ...noCounts,
      type: 'deviceUpdate',
      terminal: false,
      steps: [
        step({
          step_name: 'updateApiData',
          position: 1,
          success_sum: 5,
          failure_sum: 40,
          skipped_sum: 10,
          cancelled_sum: 10,
          unknown_sum: 10,
          expired_sum: 10,
        }),
        step({
          step_name: 'verifyApiData',
          position: 2,
          success_sum: 2,
          failure_sum: 15,
          skipped_sum: 1,
          cancelled_sum: 2,
          unknown_sum: 3,
          expired_sum: 4,
        }),
      ],
    },
    JOB_TYPE_READS,
  );
  assert.deepEqual(counts, {
    succeeded: 2,
    failed: 5,
    unknown: 3,
    skipped: 1,
    expired: 4,
    cancelled: 2,
  });
});

test('a running execution counts the batch sums of its result step alone', () => {
  // Guard G9: the mutation sums the batches of every step, which adds the data step here.
  const counts = executionProgressCounts(
    {
      ...noCounts,
      type: 'deviceUpdate',
      terminal: false,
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
  assert.deepEqual(counts, { ...noProgress, succeeded: 2, failed: 1 });
});

test('a type without a read entry, or no execution, counts nothing while it runs', () => {
  assert.deepEqual(
    executionProgressCounts(
      {
        ...noCounts,
        type: 'deviceFullSync',
        terminal: false,
        steps: [step({ step_name: 'updateEntityCache', success_sum: 3 })],
      },
      JOB_TYPE_READS,
    ),
    noProgress,
  );
  assert.deepEqual(
    executionProgressCounts(
      { ...noCounts, type: null, terminal: false, steps: [] },
      JOB_TYPE_READS,
    ),
    noProgress,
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
  assert.deepEqual(phase, { name: 'prepare-download', done: 8, total: null });
});

test('a one-item single step answers its phase with no total', () => {
  // A single step runs as batch 0 with one item, so the unchanged item sum is 1. Scope item 8
  // keeps the total null for both after steps (review R6).
  for (const [step_name, name] of [
    ['aggregateDataset', 'prepare-download'],
    ['writeSheet', 'create-sheet'],
  ]) {
    const phase = executionPhase(
      {
        type: 'deviceExport',
        action: 'export-devices',
        status: 'running',
        currentStep: step_name,
        steps: [
          step({
            step_name,
            position: 2,
            status: 'running',
            batch_count: 1,
            item_total: 1,
            items_finished: 0,
          }),
        ],
      },
      JOB_TYPE_READS,
    );
    assert.deepEqual(phase, { name, done: 0, total: null });
  }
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

test('a validation job answers its four phase kinds', () => {
  const base = {
    type: 'deviceImportValidate',
    action: 'validate-device-import',
    status: 'running',
  };
  // readSource: header-check for an upload, drive-read for a Drive source; no total.
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'readSource',
        steps: [
          step({
            step_name: 'readSource',
            batch_count: null,
            item_total: 0,
            items_finished: 0,
          }),
        ],
        sourceType: 'csv',
      },
      JOB_TYPE_READS,
    ),
    { name: 'header-check', done: 0, total: null },
  );
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'readSource',
        steps: [
          step({
            step_name: 'readSource',
            batch_count: null,
            item_total: 0,
            items_finished: 0,
          }),
        ],
        sourceType: 'drive-sheet',
      },
      JOB_TYPE_READS,
    ),
    { name: 'drive-read', done: 0, total: null },
  );
  // Refresh: done counts the devices of finished fetchFromApi batches, total waits for selectStale.
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'selectStale',
        steps: [
          step({
            step_name: 'selectStale',
            status: 'running',
            item_total: 5,
            items_finished: 0,
            success_sum: 0,
            failure_sum: 0,
          }),
          step({
            step_name: 'fetchFromApi',
            status: 'pending',
            batch_count: 1,
            item_total: 5,
            items_finished: 0,
            success_sum: 0,
            failure_sum: 0,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'refresh', done: 0, total: null },
  );
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'fetchFromApi',
        steps: [
          step({
            step_name: 'selectStale',
            status: 'succeeded',
            item_total: 5,
            items_finished: 5,
            success_sum: 5,
            failure_sum: 0,
          }),
          step({
            step_name: 'fetchFromApi',
            status: 'running',
            batch_count: 1,
            item_total: 5,
            items_finished: 0,
            success_sum: 2,
            failure_sum: 1,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'refresh', done: 3, total: 5 },
  );
  // Compare: rows of finished batches, total the candidate count.
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'validateRows',
        steps: [
          step({
            step_name: 'validateRows',
            status: 'running',
            batch_count: 2,
            item_total: 5,
            items_finished: 3,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'compare', done: 3, total: 5 },
  );
});

test('S5-B8 executionPhase answers the user validation refresh and compare phases', () => {
  const base = {
    type: 'userImportValidate',
    action: 'validate-user-import',
    status: 'running',
  };
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'selectStale',
        steps: [
          step({
            step_name: 'selectStale',
            status: 'running',
            item_total: 5,
            items_finished: 0,
            success_sum: 0,
            failure_sum: 0,
          }),
          step({
            step_name: 'fetchFromApi',
            status: 'pending',
            batch_count: 1,
            item_total: 5,
            items_finished: 0,
            success_sum: 0,
            failure_sum: 0,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'refresh', done: 0, total: null },
  );
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'fetchFromApi',
        steps: [
          step({
            step_name: 'selectStale',
            status: 'succeeded',
            item_total: 5,
            items_finished: 5,
            success_sum: 5,
            failure_sum: 0,
          }),
          step({
            step_name: 'fetchFromApi',
            status: 'running',
            batch_count: 1,
            item_total: 5,
            items_finished: 0,
            success_sum: 2,
            failure_sum: 1,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'refresh', done: 3, total: 5 },
  );
  assert.deepEqual(
    executionPhase(
      {
        ...base,
        currentStep: 'validateRows',
        steps: [
          step({
            step_name: 'validateRows',
            status: 'running',
            batch_count: 2,
            item_total: 5,
            items_finished: 3,
          }),
        ],
      },
      JOB_TYPE_READS,
    ),
    { name: 'compare', done: 3, total: 5 },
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

test('S5-B3 phases and options', async (t) => {
  const phaseOf = (action, state) =>
    executionPhase({
      type: 'userExport',
      action,
      status: 'running',
      currentStep: state.step_name,
      steps: [step({ status: 'running', ...state })],
    });
  const build = { step_name: 'buildExport' };
  assert.deepEqual(phaseOf('export-users', build), {
    name: 'write-rows',
    done: 8,
    total: 10,
  });
  // The join runs as one batch of one item, so its phase counts no total.
  assert.deepEqual(
    phaseOf('export-users', {
      step_name: 'aggregateDataset',
      batch_count: 1,
      item_total: 1,
      items_finished: 0,
    }),
    { name: 'prepare-download', done: 0, total: null },
  );
  assert.equal(phaseOf('suspend-users', build), null);
  const store = await jobRoot(t);
  for (const [index, [type, options, expected]] of [
    ['userExport', { purpose: 'edit' }, { purpose: 'edit', format: 'csv' }],
    ['userExport', { purpose: 'report' }, { purpose: 'report', format: 'csv' }],
    ['userExport', {}, null],
    ['deviceExport', { purpose: 'edit' }, null],
    [
      'deviceExport',
      { purpose: 'edit', format: 'sheet' },
      { purpose: 'edit', format: 'sheet' },
    ],
  ].entries()) {
    const jobId = `${index + 1}${JOB.slice(1)}`;
    await store.writeJson(jobConfigPath(jobId), { options }, 1024);
    assert.deepEqual(
      await readExecutionExportOptions(store, jobId, type),
      expected,
      `${type} ${JSON.stringify(options)}`,
    );
  }
});

/** A fresh job root for the export reader, with its store. */
async function jobRoot(t) {
  const location = await mkdtemp(join(tmpdir(), 'job-execution-reads-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  return createJobFileStore({ location });
}

/** Write the jobConfig of one export job, as the start path writes it. */
async function exportConfig(store, { purpose = 'edit', format = 'csv' } = {}) {
  await store.writeJson(
    jobConfigPath(JOB),
    { options: { purpose, format } },
    1024 * 1024,
  );
}

/** The transition that writes one export results file. */
async function exportResults(store, value) {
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
      ...value,
    },
    1024 * 1024,
  );
}

test('a terminal export reads the outputs of results.json', async (t) => {
  const store = await jobRoot(t);
  await exportConfig(store);
  await exportResults(store, {
    outputs: {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      sizeBytes: 2048,
      rows: 12,
      columns: 5,
      sheetUrl: null,
    },
  });
  const options = await readExecutionExportOptions(store, JOB);
  assert.deepEqual(
    await readExecutionExportFile(
      store,
      JOB,
      EXECUTION,
      'completed',
      options,
      'EXP-001',
    ),
    {
      name: 'devices-for-editing-EXP-001.csv',
      format: 'csv',
      sizeBytes: 2048,
      rows: 12,
      columns: 5,
      // The file never expires (design 5.7).
      expiresAt: null,
      sheetUrl: null,
    },
  );
});

test('a Sheet export carries its link and a null size', async (t) => {
  const store = await jobRoot(t);
  await exportConfig(store, { format: 'sheet' });
  await exportResults(store, {
    outputs: {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      sizeBytes: null,
      rows: 12,
      columns: 5,
      sheetUrl: 'https://docs.google.com/spreadsheets/d/example/edit',
    },
  });
  const options = await readExecutionExportOptions(store, JOB);
  const file = await readExecutionExportFile(
    store,
    JOB,
    EXECUTION,
    'completed',
    options,
    'EXP-001',
  );
  assert.equal(file?.name, 'devices-for-editing-EXP-001');
  assert.equal(file?.format, 'sheet');
  assert.equal(file?.sizeBytes, null);
  assert.equal(
    file?.sheetUrl,
    'https://docs.google.com/spreadsheets/d/example/edit',
  );
});

test('a failed or cancelled export without an artifact answers no file', async (t) => {
  // A failure before aggregation writes a results file without outputs, and a cancel before
  // finalize writes no file. Both are valid terminal results (review R3).
  const failed = await jobRoot(t);
  await exportConfig(failed);
  await exportResults(failed, { status: 'failed' });
  for (const status of ['failed', 'cancelled', 'needs-review'])
    assert.equal(
      await readExecutionExportFile(
        failed,
        JOB,
        EXECUTION,
        status,
        null,
        'EXP-001',
      ),
      null,
      `A ${status} execution without outputs answers no file.`,
    );
  const cancelled = await jobRoot(t);
  await exportConfig(cancelled);
  assert.equal(
    await readExecutionExportFile(
      cancelled,
      JOB,
      EXECUTION,
      'cancelled',
      null,
      'EXP-001',
    ),
    null,
    'A cancelled execution that wrote no results file answers no file.',
  );
});

test('a failed export that wrote malformed results still answers 503', async (t) => {
  const store = await jobRoot(t);
  await exportConfig(store);
  await store.write(resultsPath(JOB, EXECUTION), Buffer.from('{'), 1024);
  await assert.rejects(
    readExecutionExportFile(store, JOB, EXECUTION, 'failed', null, 'EXP-001'),
    (error) => {
      assert.ok(error instanceof ServiceUnavailableException);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('a terminal export with present malformed outputs answers 503', async (t) => {
  // Review R3 round 2: an absent `outputs` block is valid terminal absence, but a present block
  // that fails the schema is a store fault under every terminal status. `rows` is a number in the
  // schema, so the string below is a contract violation, not an absence.
  for (const status of ['failed', 'cancelled', 'needs-review']) {
    const store = await jobRoot(t);
    await exportConfig(store);
    await exportResults(store, {
      status,
      outputs: {
        exportPath: `${JOB}/${EXECUTION}/export.csv`,
        sizeBytes: null,
        rows: 'wrong',
        columns: 5,
        sheetUrl: null,
      },
    });
    await assert.rejects(
      readExecutionExportFile(store, JOB, EXECUTION, status, null, 'EXP-001'),
      (error) => {
        assert.ok(error instanceof ServiceUnavailableException);
        assert.deepEqual(error.getResponse(), {
          reason: 'job-store-unavailable',
        });
        return true;
      },
      `A ${status} execution with present malformed outputs answers 503.`,
    );
  }
});

test('a terminal export with a null outputs block answers 503', async (t) => {
  // The key is present, so the file claims export outputs; a null value is not absence.
  for (const status of ['failed', 'completed']) {
    const store = await jobRoot(t);
    await exportConfig(store);
    await exportResults(store, { status, outputs: null });
    await assert.rejects(
      readExecutionExportFile(store, JOB, EXECUTION, status, null, 'EXP-001'),
      (error) => {
        assert.ok(error instanceof ServiceUnavailableException);
        assert.deepEqual(error.getResponse(), {
          reason: 'job-store-unavailable',
        });
        return true;
      },
      `A ${status} execution with a null outputs block answers 503.`,
    );
  }
});

test('a terminal export whose results file is not one result object answers 503', async (t) => {
  // A writer always emits one result object, so a JSON array or null is malformed, not absence.
  for (const value of [[], null]) {
    const store = await jobRoot(t);
    await exportConfig(store);
    await store.writeJson(resultsPath(JOB, EXECUTION), value, 1024);
    await assert.rejects(
      readExecutionExportFile(store, JOB, EXECUTION, 'failed', null, 'EXP-001'),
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

test('a missing results file answers 503 job-store-unavailable', async (t) => {
  const store = await jobRoot(t);
  await assert.rejects(
    readExecutionExportFile(
      store,
      JOB,
      EXECUTION,
      'completed',
      null,
      'EXP-001',
    ),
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
  // A row count below zero, a format key that no longer belongs, and a block without keys.
  for (const outputs of [
    {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      sizeBytes: null,
      rows: -1,
      columns: 5,
      sheetUrl: null,
    },
    {
      exportPath: `${JOB}/${EXECUTION}/export.csv`,
      sizeBytes: null,
      rows: 12,
      columns: 5,
      sheetUrl: null,
      fileName: 'devices-export.csv',
    },
    { exportPath: `${JOB}/${EXECUTION}/export.csv` },
  ]) {
    const store = await jobRoot(t);
    await exportResults(store, { outputs });
    await assert.rejects(
      readExecutionExportFile(
        store,
        JOB,
        EXECUTION,
        'completed',
        null,
        'EXP-001',
      ),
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

test('the target reader answers recorded device values in file order and nulls without a map (G11)', async (t) => {
  const store = await jobRoot(t);
  await store.writeJson(
    jobConfigPath(JOB),
    {
      data: {
        devices: [{ 'dev-1': {} }, { 'dev-2': {} }, { 'dev-3': {} }],
        recorded: {
          'dev-1': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-OLD-1' },
          'dev-3': { orgUnitPath: '/Schools/Other', serialNumber: 'SN-OLD-3' },
          __proto__: {
            orgUnitPath: '/Schools/Proto',
            serialNumber: 'SN-PROTO',
          },
        },
      },
    },
    1024 * 1024,
  );
  assert.deepEqual(await readExecutionTargets(store, JOB), [
    {
      deviceId: 'dev-1',
      serialNumber: 'SN-OLD-1',
      orgUnitPath: '/Schools/Old',
    },
    { deviceId: 'dev-2', serialNumber: null, orgUnitPath: null },
    {
      deviceId: 'dev-3',
      serialNumber: 'SN-OLD-3',
      orgUnitPath: '/Schools/Other',
    },
  ]);
  const other = await jobRoot(t);
  await other.writeJson(
    jobConfigPath(JOB),
    { data: { users: [] } },
    1024 * 1024,
  );
  assert.equal(await readExecutionTargets(other, JOB), null);
  const noMap = await jobRoot(t);
  await noMap.writeJson(
    jobConfigPath(JOB),
    { data: { devices: [{ 'dev-1': {} }] } },
    1024 * 1024,
  );
  assert.deepEqual(await readExecutionTargets(noMap, JOB), [
    { deviceId: 'dev-1', serialNumber: null, orgUnitPath: null },
  ]);
  const proto = await jobRoot(t);
  await proto.writeJson(
    jobConfigPath(JOB),
    {
      data: {
        devices: [JSON.parse('{"__proto__":{}}')],
        recorded: JSON.parse(
          '{"__proto__":{"orgUnitPath":"/Schools/Proto","serialNumber":"SN-PROTO"}}',
        ),
      },
    },
    1024 * 1024,
  );
  const protoTargets = await readExecutionTargets(proto, JOB);
  assert.deepEqual(protoTargets, [
    {
      deviceId: '__proto__',
      serialNumber: 'SN-PROTO',
      orgUnitPath: '/Schools/Proto',
    },
  ]);
});

test('a missing or invalid jobConfig answers 503 job-store-unavailable (G11)', async (t) => {
  const missing = await jobRoot(t);
  await assert.rejects(readExecutionTargets(missing, JOB), (error) => {
    assert.ok(error instanceof ServiceUnavailableException);
    assert.deepEqual(error.getResponse(), {
      reason: 'job-store-unavailable',
    });
    return true;
  });
  for (const document of [
    { data: { devices: 'dev-1' } },
    { data: { devices: ['dev-1'] } },
    { data: { devices: [{ 'dev-1': {}, 'dev-2': {} }] } },
    { data: { devices: [{ ['x'.repeat(129)]: {} }] } },
    { data: { devices: [{ 'dev-1': {} }], recorded: 'bad' } },
    {
      data: {
        devices: [{ 'dev-1': {} }],
        recorded: { 'dev-1': { serialNumber: 'SN' } },
      },
    },
    {
      data: {
        devices: [{ 'dev-1': {} }],
        recorded: { 'dev-1': { orgUnitPath: 'relative', serialNumber: 'SN' } },
      },
    },
    [],
  ]) {
    const store = await jobRoot(t);
    await store.writeJson(jobConfigPath(JOB), document, 1024 * 1024);
    await assert.rejects(
      readExecutionTargets(store, JOB),
      (error) =>
        error instanceof ServiceUnavailableException &&
        error.getResponse().reason === 'job-store-unavailable',
      JSON.stringify(document),
    );
  }
});

test('the export purpose is attached from jobConfig for the summary consumers', async (t) => {
  // Review R6: the list, the detail, and the activity read the purpose of a new-model export from
  // its jobConfig, because no old detail row holds it.
  const store = await jobRoot(t);
  await exportConfig(store, { purpose: 'report', format: 'csv' });
  const row = { job_id: JOB, type: 'deviceExport' };
  await attachExecutionExportPurposes(store, [row]);
  assert.equal(row.export_purpose, 'report');
  const missing = {
    job_id: '33333333-3333-4333-8333-333333333333',
    type: 'deviceExport',
  };
  await attachExecutionExportPurposes(store, [missing]);
  assert.equal(
    missing.export_purpose,
    undefined,
    'A missing jobConfig leaves the summary null instead of failing the list.',
  );
  const other = { job_id: JOB, type: 'deviceUpdate' };
  await attachExecutionExportPurposes(store, [other]);
  assert.equal(
    other.export_purpose,
    undefined,
    'Only an export type reads it.',
  );
});

const importOutputs = {
  counts: {
    rows: 4,
    unchanged: 1,
    noChangeNeeded: 0,
    proposed: 2,
    rejected: 1,
  },
  refresh: {
    staleDevicesRead: 1,
    oldestObservedAt: '2026-12-12T11:00:00.000Z',
  },
  changes: {
    fieldChanges: 1,
    fieldChangeDevices: 1,
    disable: 0,
    reenable: 0,
    deprovision: [],
  },
  warnings: 1,
  refusal: null,
  source: { name: 'devices.csv', sizeBytes: 2048, mode: 'sync-changes' },
};

test('the import outputs reader accepts the six producer keys and the completion controls', async (t) => {
  const store = await jobRoot(t);
  await exportResults(store, { outputs: importOutputs });
  assert.deepEqual(
    await readExecutionImportOutputs(store, JOB, EXECUTION, 'completed'),
    importOutputs,
  );
  assert.deepEqual(
    await readExecutionImportOutputs(
      store,
      JOB,
      EXECUTION,
      'completed-with-errors',
    ),
    importOutputs,
  );
  const refused = {
    ...importOutputs,
    counts: {
      rows: 0,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 0,
      rejected: 0,
    },
    refresh: { staleDevicesRead: 0, oldestObservedAt: null },
    changes: {
      fieldChanges: 0,
      fieldChangeDevices: 0,
      disable: 0,
      reenable: 0,
      deprovision: [],
    },
    warnings: 0,
    refusal: { code: 'header-refused', text: 'The header is wrong.' },
    source: { name: 'devices.csv', sizeBytes: 2048, mode: 'sync-changes' },
  };
  const failed = await jobRoot(t);
  await exportResults(failed, { status: 'failed', outputs: refused });
  assert.deepEqual(
    await readExecutionImportOutputs(failed, JOB, EXECUTION, 'failed'),
    refused,
  );
  const bareFailure = await jobRoot(t);
  await exportResults(bareFailure, { status: 'failed' });
  assert.equal(
    await readExecutionImportOutputs(bareFailure, JOB, EXECUTION, 'failed'),
    null,
  );
  const seventh = await jobRoot(t);
  await exportResults(seventh, {
    outputs: { ...importOutputs, mode: 'sync-changes' },
  });
  await assert.rejects(
    readExecutionImportOutputs(seventh, JOB, EXECUTION, 'completed'),
    (error) => {
      assert.ok(error instanceof ServiceUnavailableException);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('the import hydration attaches source and outputs for each Jobs caller', async (t) => {
  const store = await jobRoot(t);
  await store.writeJson(
    jobConfigPath(JOB),
    {
      type: 'deviceImportValidate',
      options: {
        mode: 'sync-changes',
        source: {
          type: 'drive-sheet',
          name: 'devices-for-editing',
          sizeBytes: 0,
          tabTitle: 'Devices',
        },
      },
      data: { devices: [] },
    },
    1024 * 1024,
  );
  await exportResults(store, { outputs: importOutputs });
  const row = {
    job_id: JOB,
    type: 'deviceImportValidate',
    execution_id: EXECUTION,
    execution_status: 'completed',
  };
  await attachExecutionImportFacts(store, [row]);
  assert.equal(row.import_source_type, 'drive-sheet');
  assert.deepEqual(row.import_source, {
    type: 'drive-sheet',
    name: 'devices-for-editing',
    sizeBytes: 0,
    tabTitle: 'Devices',
  });
  assert.deepEqual(row.import_outputs, importOutputs);

  const missing = {
    job_id: '33333333-3333-4333-8333-333333333333',
    type: 'deviceImportValidate',
    execution_id: EXECUTION,
    execution_status: 'completed',
  };
  await attachExecutionImportFacts(store, [missing]);
  assert.equal(missing.import_source, undefined);
  assert.equal(missing.import_outputs, undefined);
  const other = { job_id: JOB, type: 'deviceUpdate' };
  await attachExecutionImportFacts(store, [other]);
  assert.equal(other.import_source, undefined);
  assert.equal(other.import_outputs, undefined);
});
