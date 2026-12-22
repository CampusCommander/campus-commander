import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createJobFileStore,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { jobOperationIdSchema } from '@campus/application-contracts';
import { jobOperation } from './jobs.ts';
import {
  JOB_EXECUTION_ITEM_READS,
  JobExecutionItemLoader,
  attemptOf,
} from './job-execution-items.ts';

/**
 * The item load of a new-model job (design section 14 slice 10b). The tests run against a real
 * `@campus/job-files` store on a temporary root and a database double whose answers match a needle
 * of the statement text. The file reads are the real ones, so a wrong path, cap, or schema fails
 * here as it would in production.
 */

const JOB = '11111111-1111-4111-8111-111111111111';
const EXECUTION = '22222222-2222-4222-8222-222222222222';
const CUSTOMER = 'C0123456';
const UPDATED = '2026-12-01T12:00:00.000000Z';

/** One database double: the begin rows of the test, and the rows that the load wrote. */
function database(beginRows) {
  const calls = [];
  const replaced = [];
  return {
    calls,
    replaced,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        if (text.includes('cc.begin_execution_detail_load')) {
          return { rows: beginRows };
        }
        if (text.includes('cc.replace_execution_detail_batch')) {
          const rows = JSON.parse(values[4]);
          replaced.push({
            executionId: values[1],
            batch: values[2],
            state: values[3],
            rows,
          });
          return { rows: [{ result: rows.length }] };
        }
        if (text.includes('cc.finish_job_detail_load')) {
          return { rows: [{ result: UPDATED }] };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/**
 * A database double whose begin compares the stored load-row state with the batch key, as
 * `cc.begin_execution_detail_load` does (047-job-execution-detail.sql:75), and answers the batch
 * only while they differ.
 */
function keyedDatabase(batch) {
  const calls = [];
  const replaced = [];
  let stored;
  return {
    calls,
    replaced,
    get storedState() {
      return stored;
    },
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        if (text.includes('cc.begin_execution_detail_load')) {
          return { rows: stored === batch.state ? [] : [batch] };
        }
        if (text.includes('cc.replace_execution_detail_batch')) {
          const rows = JSON.parse(values[4]);
          stored = values[3];
          replaced.push({
            executionId: values[1],
            batch: values[2],
            state: values[3],
            rows,
          });
          return { rows: [{ result: rows.length }] };
        }
        if (text.includes('cc.finish_job_detail_load')) {
          return { rows: [{ result: UPDATED }] };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** One changed batch, as `cc.begin_execution_detail_load` answers it. */
const changed = (overrides = {}) => ({
  execution_id: EXECUTION,
  execution_status: 'completed',
  batch: 0,
  first_item: 1,
  item_count: 5,
  state: 'final',
  batch_at: UPDATED,
  ...overrides,
});

/** One jobConfig of five update items, as the confirmation writes it (design 5.3). */
const updateConfig = (overrides = {}) => ({
  type: 'deviceUpdate',
  createdBy: '33333333-3333-4333-8333-333333333333',
  createdOn: '2026-12-01T11:00:00Z',
  options: {},
  data: {
    devices: [
      { 'device-1': { annotatedLocation: { before: '/A', requested: '/B' } } },
      { 'device-2': { notes: { before: 'old', requested: 'new' } } },
      { 'device-3': { annotatedLocation: { before: '/A', requested: '/C' } } },
      { 'device-4': { notes: { before: 'x', requested: null } } },
      { 'device-5': { annotatedLocation: { before: '/A', requested: '/D' } } },
    ],
    recorded: {
      'device-1': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-REC-1' },
      'device-2': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-REC-2' },
      'device-3': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-REC-3' },
      'device-4': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-REC-4' },
      'device-5': { orgUnitPath: '/Schools/Old', serialNumber: 'SN-REC-5' },
    },
  },
  jobId: JOB,
  customerId: CUSTOMER,
  batchSize: 2,
  correlationId: '44444444-4444-4444-8444-444444444444',
  ...overrides,
});

const updateJob = {
  job_id: JOB,
  type: 'deviceUpdate',
  action: 'annotated-location',
};

/** One temporary job root with its store. */
async function root(t) {
  const location = await mkdtemp(join(tmpdir(), 'cc-exec-items-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  return { location, store: await createJobFileStore({ location }) };
}

/** One loader over the store and one database double. */
function loader(store, db, reads) {
  return new JobExecutionItemLoader({
    transaction: (run) => run(db.connection),
    location: 'unused',
    store: async () => store,
    ...(reads === undefined ? {} : { reads }),
  });
}

/** A wrapping store that counts every read. */
function counting(store) {
  const reads = [];
  return {
    reads,
    async readJson(path, maxBytes) {
      reads.push(path);
      return store.readJson(path, maxBytes);
    },
    write: (...args) => store.write(...args),
    writeJson: (...args) => store.writeJson(...args),
    openRead: (path) => store.openRead(path),
    exists: (path) => store.exists(path),
  };
}

test('the item map holds the three device types and their evidence order', () => {
  assert.deepEqual(Object.keys(JOB_EXECUTION_ITEM_READS).sort(), [
    'deviceCommand',
    'deviceStatus',
    'deviceUpdate',
  ]);
  assert.deepEqual(JOB_EXECUTION_ITEM_READS.deviceUpdate.steps, [
    'updateApiData',
    'verifyApiData',
  ]);
  assert.deepEqual(JOB_EXECUTION_ITEM_READS.deviceUpdate.evidence, [
    { file: 'verifyApiData' },
    { file: 'updateApiData' },
  ]);
  assert.equal(JOB_EXECUTION_ITEM_READS.deviceStatus.kind, 'status');
  assert.deepEqual(JOB_EXECUTION_ITEM_READS.deviceCommand.evidence, [
    { file: 'pollCommands' },
    { newestRound: 'pollCommands' },
    { file: 'issueCommands' },
  ]);
  // A type without an entry answers undefined, so the route switch keeps its released read.
  const db = database([]);
  const routes = new JobExecutionItemLoader({
    transaction: (run) => run(db.connection),
    location: 'unused',
    store: async () => assert.fail('A type without an entry opened the store.'),
  });
  assert.equal(routes.readOf({ type: 'deviceUpdate' })?.kind, 'update');
  assert.equal(routes.readOf({ type: 'deviceExport' }), undefined);
  assert.equal(routes.readOf({ type: null }), undefined);
});

test('the state key names the attempt of each state-key step', () => {
  const state = 'running|issueCommands=1,pollCommands=21';
  assert.equal(attemptOf(state, 'issueCommands'), 1);
  assert.equal(attemptOf(state, 'pollCommands'), 21);
  assert.equal(attemptOf(state, 'updateApiData'), null);
  assert.equal(
    attemptOf('running|updateApiData=-,verifyApiData=3', 'updateApiData'),
    null,
  );
  assert.equal(attemptOf('final', 'pollCommands'), null);
});

test('a terminal execution loads results.json with the six outcomes of design 5.6', async (t) => {
  const { store, location } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      status: 'completed-with-errors',
      startedAt: '2026-12-01T11:59:00Z',
      finishedAt: '2026-12-01T12:00:00Z',
      success: [
        {
          'device-1': {
            annotatedLocation: '/B',
            observedAt: '2026-12-01T11:59:30Z',
            verifiedBy: 'read-back',
          },
        },
      ],
      failure: [
        { 'device-2': { error: 'unknown' } },
        { 'device-3': { error: 'cancelled' } },
        { 'device-4': { error: 'expired' } },
        { 'device-5': { error: 'device-not-found', googleStatus: 404 } },
      ],
    },
    64 * 1024 * 1024,
  );
  const db = database([changed()]);
  const result = await loader(store, db).load(CUSTOMER, updateJob);
  assert.equal(result.batches, 1);
  assert.equal(result.rows, 5);
  const rows = db.replaced[0].rows;
  assert.deepEqual(
    rows.map((row) => row.outcome),
    ['succeeded', 'unknown', 'cancelled', 'expired', 'failed'],
  );
  assert.deepEqual(
    rows.map((row) => row.operationNumber),
    [1, 2, 3, 4, 5],
  );
  assert.equal(rows[0].observedValue, '/B');
  assert.equal(rows[0].observedAt, '2026-12-01T11:59:30Z');
  assert.equal(rows[0].verifiedBy, 'read-back');
  assert.equal(rows[0].updatedAt, '2026-12-01T11:59:30Z');
  assert.equal(rows[3].reason, 'expired');
  assert.equal(rows[3].updatedAt, UPDATED);
  assert.equal(rows[4].reason, 'device-not-found');
  assert.equal(rows[4].googleStatus, 404);
});

test('a terminal results file that misses an item answers 503 job-store-unavailable', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    { jobId: JOB, executionId: EXECUTION, success: [], failure: [] },
    64 * 1024 * 1024,
  );
  const db = database([changed()]);
  await assert.rejects(loader(store, db).load(CUSTOMER, updateJob), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), { reason: 'job-store-unavailable' });
    return true;
  });
});

test('a missing results file and a missing jobConfig answer 503 job-store-unavailable', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await assert.rejects(
    loader(store, database([changed()])).load(CUSTOMER, updateJob),
    (error) => error.getStatus() === 503,
  );

  const second = await root(t);
  await second.store.writeJson(
    resultsPath(JOB, EXECUTION),
    { success: [], failure: [] },
    64 * 1024 * 1024,
  );
  await assert.rejects(
    loader(second.store, database([changed()])).load(CUSTOMER, updateJob),
    (error) => error.getStatus() === 503,
  );
});

test('the operation numbering follows the jobConfig position across a batch boundary', async (t) => {
  const { store } = await root(t);
  await store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      data: {
        devices: [
          {
            'device-1': {
              annotatedLocation: { before: '/A', requested: '/B' },
            },
          },
          { 'device-2': { notes: { before: 'old', requested: 'new' } } },
          {
            'device-3': {
              notes: { before: 'p', requested: 'q' },
              annotatedLocation: { before: '/A', requested: '/C' },
            },
          },
          { 'device-4': { notes: { before: 'x', requested: null } } },
          {
            'device-5': {
              annotatedLocation: { before: '/A', requested: '/D' },
            },
          },
        ],
      },
    }),
    64 * 1024 * 1024,
  );
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [
        {
          'device-3': {
            annotatedLocation: '/C',
            notes: 'q',
            observedAt: '2026-12-01T11:59:30Z',
          },
        },
        { 'device-4': { notes: null, observedAt: '2026-12-01T11:59:31Z' } },
      ],
      failure: [],
    },
    64 * 1024 * 1024,
  );
  const db = database([
    changed({ batch: 1, first_item: 3, item_count: 2, state: 'final' }),
  ]);
  const result = await loader(store, db).load(CUSTOMER, updateJob);
  // Item 3 holds two fields, so the batch answers three rows at their contract positions.
  assert.equal(result.rows, 3);
  const rows = db.replaced[0].rows;
  assert.deepEqual(
    rows.map((row) => [row.operationNumber, row.fieldPosition, row.field]),
    [
      [3, 1, 'annotatedLocation'],
      [3, 4, 'notes'],
      [4, 4, 'notes'],
    ],
  );
  assert.equal(rows[1].observedValue, 'q');
  assert.equal(rows[2].observedValue, null);
  assert.ok(
    jobOperationIdSchema.safeParse(
      `UPD-007-${rows[0].operationNumber}-${rows[0].field}`,
    ).success,
  );
  const mapped = jobOperation(
    {
      ...rows[0],
      operation_number: rows[0].operationNumber,
      status: rows[0].outcome,
      device_id: rows[0].entityId,
      serial_number: 'SN-3',
      org_unit_path: '/A',
      outcome_reason: rows[0].reason,
      field_requested_value: rows[0].requestedValue,
      action: 'annotated-location',
    },
    'UPD-007',
  );
  assert.equal(mapped.operationId, 'UPD-007-3-annotatedLocation');
  assert.ok(jobOperationIdSchema.safeParse(mapped.operationId).success);
});

test('a running batch reads the verify file first, then the update file, then pending', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  const running = changed({
    execution_status: 'running',
    state: 'running|updateApiData=3,verifyApiData=-',
    item_count: 5,
  });
  // Both files exist: the verify file wins.
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'updateApiData', 0),
    { success: [{ 'device-1': { annotatedLocation: '/WRONG' } }], failure: [] },
    64 * 1024 * 1024,
  );
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'verifyApiData', 0),
    {
      success: [
        {
          'device-1': {
            annotatedLocation: '/B',
            observedAt: '2026-12-01T11:59:00Z',
          },
        },
      ],
      failure: [{ 'device-2': { error: 'device-not-found' } }],
    },
    64 * 1024 * 1024,
  );
  let db = database([running]);
  await loader(store, db).load(CUSTOMER, updateJob);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'failed', 'pending', 'pending', 'pending'],
  );
  assert.equal(db.replaced[0].rows[0].observedValue, '/B');

  // Only the update file exists: the load reads it.
  const second = await root(t);
  await second.store.writeJson(
    jobConfigPath(JOB),
    updateConfig(),
    64 * 1024 * 1024,
  );
  await second.store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'updateApiData', 0),
    { success: [{ 'device-1': { annotatedLocation: '/B' } }], failure: [] },
    64 * 1024 * 1024,
  );
  db = database([running]);
  await loader(second.store, db).load(CUSTOMER, updateJob);
  assert.equal(db.replaced[0].rows[0].outcome, 'succeeded');

  // Neither file exists: every item of the batch reads pending.
  const third = await root(t);
  await third.store.writeJson(
    jobConfigPath(JOB),
    updateConfig(),
    64 * 1024 * 1024,
  );
  db = database([running]);
  await loader(third.store, db).load(CUSTOMER, updateJob);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => row.outcome),
    Array(5).fill('pending'),
  );
  assert.equal(db.replaced[0].rows[0].updatedAt, UPDATED);
});

test('a command batch reads the final poll file, then the newest round, then the issue file', async (t) => {
  const { store } = await root(t);
  const config = updateConfig({
    type: 'deviceCommand',
    data: { devices: [{ 'device-1': {} }, { 'device-2': {} }] },
    batchSize: 2,
  });
  await store.writeJson(jobConfigPath(JOB), config, 64 * 1024 * 1024);
  const command = {
    job_id: JOB,
    type: 'deviceCommand',
    action: 'reboot',
  };
  const batch = changed({
    execution_status: 'running',
    item_count: 2,
    first_item: 1,
    state: 'running|issueCommands=1,pollCommands=21',
  });
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'issueCommands', 0),
    {
      success: [],
      failure: [],
      issued: [
        { 'device-1': { commandId: '111', commandState: 'sent' } },
        { 'device-2': { commandId: '222', commandState: 'pending-delivery' } },
      ],
    },
    64 * 1024 * 1024,
  );
  // Round 3 exists and carries device 1; the newest round wins over the issue file.
  await store.writeJson(
    batchResultsRoundPath(JOB, EXECUTION, 'pollCommands', 0, 3),
    {
      success: [
        {
          'device-1': {
            commandId: '111',
            commandState: 'acknowledged',
            observedAt: '2026-12-01T12:01:00Z',
            commandExecutedAt: '2026-12-01T12:01:00Z',
          },
        },
      ],
      failure: [],
      issued: [{ 'device-2': { commandId: '222', commandState: 'sent' } }],
    },
    64 * 1024 * 1024,
  );
  let db = database([batch]);
  await loader(store, db).load(CUSTOMER, command);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => [row.outcome, row.commandId]),
    [
      ['succeeded', '111'],
      ['issued', '222'],
    ],
  );
  assert.equal(
    db.replaced[0].rows[0].commandExecutedAt,
    '2026-12-01T12:01:00Z',
  );
  assert.equal(db.replaced[0].rows[1].commandState, 'sent');
  assert.equal(db.replaced[0].rows[1].verifiedBy, null);

  // The final poll file wins over the round.
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'pollCommands', 0),
    {
      success: [
        {
          'device-1': {
            commandId: '111',
            commandState: 'acknowledged',
            observedAt: '2026-12-01T12:02:00Z',
          },
        },
      ],
      failure: [
        {
          'device-2': {
            error: 'cancelled',
            observedAt: '2026-12-01T12:02:00Z',
          },
        },
      ],
    },
    64 * 1024 * 1024,
  );
  db = database([batch]);
  await loader(store, db).load(CUSTOMER, command);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'cancelled'],
  );
  assert.equal(db.replaced[0].rows[0].observedAt, '2026-12-01T12:02:00Z');
});

test('a load between the poll claim and the round file reloads after the round lands', async (t) => {
  const { store } = await root(t);
  const config = updateConfig({
    type: 'deviceCommand',
    data: { devices: [{ 'device-1': {} }, { 'device-2': {} }] },
    batchSize: 2,
  });
  await store.writeJson(jobConfigPath(JOB), config, 64 * 1024 * 1024);
  const command = { job_id: JOB, type: 'deviceCommand', action: 'reboot' };
  // Round 3 claims the batch with attempt 21 (floor(21/10)+1 = 3). Round 2 is the newest round
  // on disk until the worker publishes round 3 later in the same poll call.
  const claim = changed({
    execution_status: 'awaiting-devices',
    item_count: 2,
    first_item: 1,
    state: 'awaiting-devices|issueCommands=1:succeeded,pollCommands=21:running',
  });
  await store.writeJson(
    batchResultsRoundPath(JOB, EXECUTION, 'pollCommands', 0, 2),
    {
      success: [
        {
          'device-1': {
            commandId: '111',
            commandState: 'acknowledged',
            observedAt: '2026-12-01T12:00:00Z',
          },
        },
      ],
      failure: [],
      issued: [{ 'device-2': { commandId: '222', commandState: 'sent' } }],
    },
    64 * 1024 * 1024,
  );
  const db = keyedDatabase(claim);
  const first = await loader(store, db).load(CUSTOMER, command);
  assert.equal(first.batches, 1);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'issued'],
  );
  // The evidence is the previous round, so the load row holds a provisional state.
  assert.notEqual(db.storedState, claim.state);

  // Round 3 lands after the claim. The begin key keeps the same attempt and status.
  const roundThree = {
    success: [
      {
        'device-1': {
          commandId: '111',
          commandState: 'acknowledged',
          observedAt: '2026-12-01T12:01:00Z',
        },
      },
      {
        'device-2': {
          commandId: '222',
          commandState: 'acknowledged',
          observedAt: '2026-12-01T12:01:00Z',
          commandExecutedAt: '2026-12-01T12:01:00Z',
        },
      },
    ],
    failure: [],
    issued: [],
  };
  await store.writeJson(
    batchResultsRoundPath(JOB, EXECUTION, 'pollCommands', 0, 3),
    roundThree,
    64 * 1024 * 1024,
  );
  const second = await loader(store, db).load(CUSTOMER, command);
  assert.equal(second.batches, 1);
  assert.equal(db.replaced.length, 2);
  assert.equal(db.storedState, claim.state);
  const roundRows = db.replaced[1].rows;
  assert.deepEqual(
    roundRows.map((row) => row.outcome),
    ['succeeded', 'succeeded'],
  );
  // The job page succeeded count equals the round's success count, which the grid reads.
  assert.equal(
    roundRows.filter((row) => row.outcome === 'succeeded').length,
    roundThree.success.length,
  );
  assert.equal(roundRows[1].commandExecutedAt, '2026-12-01T12:01:00Z');
});

test('the newest round file stores the exact key and a later read reads no file', async (t) => {
  const { store } = await root(t);
  const config = updateConfig({
    type: 'deviceCommand',
    data: { devices: [{ 'device-1': {} }, { 'device-2': {} }] },
    batchSize: 2,
  });
  await store.writeJson(jobConfigPath(JOB), config, 64 * 1024 * 1024);
  const command = { job_id: JOB, type: 'deviceCommand', action: 'reboot' };
  const batch = changed({
    execution_status: 'awaiting-devices',
    item_count: 2,
    first_item: 1,
    state: 'awaiting-devices|issueCommands=1:succeeded,pollCommands=21:running',
  });
  const roundPath = batchResultsRoundPath(JOB, EXECUTION, 'pollCommands', 0, 3);
  await store.writeJson(
    roundPath,
    {
      success: [
        {
          'device-1': {
            commandId: '111',
            commandState: 'acknowledged',
            observedAt: '2026-12-01T12:01:00Z',
          },
        },
      ],
      failure: [],
      issued: [{ 'device-2': { commandId: '222', commandState: 'sent' } }],
    },
    64 * 1024 * 1024,
  );
  const spy = counting(store);
  const db = keyedDatabase(batch);
  const first = await loader(spy, db).load(CUSTOMER, command);
  assert.equal(first.batches, 1);
  assert.equal(db.replaced[0].state, batch.state);
  assert.deepEqual(
    db.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'issued'],
  );
  assert.deepEqual(spy.reads, [
    jobConfigPath(JOB),
    batchResultsPath(JOB, EXECUTION, 'pollCommands', 0),
    roundPath,
  ]);
  const seen = spy.reads.length;
  const second = await loader(spy, db).load(CUSTOMER, command);
  assert.equal(second.batches, 0);
  assert.equal(spy.reads.length, seen);
  assert.equal(db.replaced.length, 1);

  // The final poll file is also exact evidence.
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'pollCommands', 0),
    {
      success: [
        {
          'device-1': {
            commandId: '111',
            commandState: 'acknowledged',
            observedAt: '2026-12-01T12:02:00Z',
          },
        },
      ],
      failure: [
        {
          'device-2': {
            error: 'cancelled',
            observedAt: '2026-12-01T12:02:00Z',
          },
        },
      ],
    },
    64 * 1024 * 1024,
  );
  const finalDb = keyedDatabase(batch);
  const finalLoad = await loader(store, finalDb).load(CUSTOMER, command);
  assert.equal(finalLoad.batches, 1);
  assert.equal(finalDb.storedState, batch.state);
  assert.deepEqual(
    finalDb.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'cancelled'],
  );
});

test('a terminal execution loads results.json once under the key final', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [
        { 'device-1': { annotatedLocation: '/B' } },
        { 'device-2': { notes: 'new' } },
        { 'device-3': { annotatedLocation: '/C' } },
        { 'device-4': { notes: null } },
        { 'device-5': { annotatedLocation: '/D' } },
      ],
      failure: [],
    },
    64 * 1024 * 1024,
  );
  const spy = counting(store);
  const db = keyedDatabase(changed());
  const first = await loader(spy, db).load(CUSTOMER, updateJob);
  assert.equal(first.batches, 1);
  assert.equal(db.replaced[0].state, 'final');
  assert.deepEqual(spy.reads, [
    jobConfigPath(JOB),
    resultsPath(JOB, EXECUTION),
  ]);
  const seen = spy.reads.length;
  const second = await loader(spy, db).load(CUSTOMER, updateJob);
  assert.equal(second.batches, 0);
  assert.equal(spy.reads.length, seen);
  assert.equal(db.replaced.length, 1);
});

test('an update batch and a status batch keep their current load behavior', async (t) => {
  const updateRoot = await root(t);
  await updateRoot.store.writeJson(
    jobConfigPath(JOB),
    updateConfig(),
    64 * 1024 * 1024,
  );
  await updateRoot.store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'updateApiData', 0),
    { success: [{ 'device-1': { annotatedLocation: '/B' } }], failure: [] },
    64 * 1024 * 1024,
  );
  const updateKey = 'running|updateApiData=3:running,verifyApiData=-:-';
  const updateBatch = changed({
    execution_status: 'running',
    state: updateKey,
    item_count: 5,
  });
  const updateSpy = counting(updateRoot.store);
  const updateDb = keyedDatabase(updateBatch);
  const updateFirst = await loader(updateSpy, updateDb).load(
    CUSTOMER,
    updateJob,
  );
  assert.equal(updateFirst.batches, 1);
  assert.deepEqual(
    updateDb.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'pending', 'pending', 'pending', 'pending'],
  );
  // Update batches end with a status change that changes the key, so the exact key stays stored.
  assert.equal(updateDb.replaced[0].state, updateKey);
  const updateSeen = updateSpy.reads.length;
  const updateSecond = await loader(updateSpy, updateDb).load(
    CUSTOMER,
    updateJob,
  );
  assert.equal(updateSecond.batches, 0);
  assert.equal(updateSpy.reads.length, updateSeen);
  assert.equal(updateDb.replaced.length, 1);

  const statusRoot = await root(t);
  await statusRoot.store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      type: 'deviceStatus',
      data: {
        devices: [
          { 'device-1': { status: { before: 'ACTIVE' } } },
          { 'device-2': { status: { before: 'DISABLED' } } },
        ],
      },
      batchSize: 2,
    }),
    64 * 1024 * 1024,
  );
  await statusRoot.store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'updateApiData', 0),
    { success: [{ 'device-1': { status: 'DISABLED' } }], failure: [] },
    64 * 1024 * 1024,
  );
  const statusKey = 'running|updateApiData=2:running,verifyApiData=-:-';
  const statusBatch = changed({
    execution_status: 'running',
    state: statusKey,
    item_count: 2,
  });
  const statusJob = { job_id: JOB, type: 'deviceStatus', action: 'disable' };
  const statusSpy = counting(statusRoot.store);
  const statusDb = keyedDatabase(statusBatch);
  const statusFirst = await loader(statusSpy, statusDb).load(
    CUSTOMER,
    statusJob,
  );
  assert.equal(statusFirst.batches, 1);
  assert.deepEqual(
    statusDb.replaced[0].rows.map((row) => row.outcome),
    ['succeeded', 'pending'],
  );
  assert.equal(statusDb.replaced[0].rows[0].observedValue, 'DISABLED');
  assert.equal(statusDb.replaced[0].state, statusKey);
  const statusSeen = statusSpy.reads.length;
  const statusSecond = await loader(statusSpy, statusDb).load(
    CUSTOMER,
    statusJob,
  );
  assert.equal(statusSecond.batches, 0);
  assert.equal(statusSpy.reads.length, statusSeen);
  assert.equal(statusDb.replaced.length, 1);
});

test('a status item reads its baseline, its requested status, and its observed status', async (t) => {
  const { store } = await root(t);
  const config = updateConfig({
    type: 'deviceStatus',
    data: {
      devices: [
        { 'device-1': { status: { before: 'ACTIVE' } } },
        { 'device-2': { status: { before: 'DISABLED' } } },
      ],
    },
    batchSize: 2,
  });
  await store.writeJson(jobConfigPath(JOB), config, 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      success: [
        {
          'device-1': {
            status: 'DISABLED',
            observedAt: '2026-12-01T11:59:00Z',
          },
        },
      ],
      failure: [{ 'device-2': { error: 'unknown' } }],
    },
    64 * 1024 * 1024,
  );
  const db = database([changed({ item_count: 2 })]);
  await loader(store, db).load(CUSTOMER, {
    job_id: JOB,
    type: 'deviceStatus',
    action: 'disable',
  });
  const rows = db.replaced[0].rows;
  assert.deepEqual(
    rows.map((row) => [
      row.baselineValue,
      row.requestedValue,
      row.observedValue,
    ]),
    [
      ['ACTIVE', 'DISABLED', 'DISABLED'],
      ['DISABLED', 'DISABLED', null],
    ],
  );
});

test('a second read with no changed batch reads no file', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [
        { 'device-1': { annotatedLocation: '/B' } },
        { 'device-2': { notes: 'new' } },
        { 'device-3': { annotatedLocation: '/C' } },
        { 'device-4': { notes: null } },
        { 'device-5': { annotatedLocation: '/D' } },
      ],
      failure: [],
    },
    64 * 1024 * 1024,
  );
  const spy = counting(store);
  const db = database([changed()]);
  const load = loader(spy, db);
  await load.load(CUSTOMER, updateJob);
  assert.ok(spy.reads.length >= 2);
  const seen = spy.reads.length;
  const second = database([]);
  const result = await loader(spy, second).load(CUSTOMER, updateJob);
  assert.equal(spy.reads.length, seen);
  assert.equal(result.batches, 0);
  assert.equal(second.replaced.length, 0);
});

test('only the changed batch of two reads its files and writes its rows', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      success: [
        { 'device-1': { annotatedLocation: '/B' } },
        { 'device-2': { notes: 'new' } },
      ],
      failure: [
        { 'device-3': { error: 'unknown' } },
        { 'device-4': { error: 'unknown' } },
        { 'device-5': { error: 'unknown' } },
      ],
    },
    64 * 1024 * 1024,
  );
  const spy = counting(store);
  const db = database([changed({ batch: 1, first_item: 3, item_count: 2 })]);
  const result = await loader(spy, db).load(CUSTOMER, updateJob);
  assert.equal(result.batches, 1);
  assert.deepEqual(
    db.replaced.map((entry) => entry.batch),
    [1],
  );
  // One jobConfig read and one results.json read, whatever the batch count.
  assert.deepEqual(spy.reads, [
    jobConfigPath(JOB),
    resultsPath(JOB, EXECUTION),
  ]);
});

test('the item rows answer the recorded serial and path and the skipped reason', async (t) => {
  const { store } = await root(t);
  await store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      data: {
        devices: [
          { 'device-1': { notes: { before: 'old', requested: 'new' } } },
          { 'device-2': { notes: { before: 'a', requested: 'b' } } },
        ],
        recorded: {
          'device-1': {
            orgUnitPath: '/Schools/Recorded',
            serialNumber: 'SN-REC-1',
          },
        },
      },
      batchSize: 2,
    }),
    64 * 1024 * 1024,
  );
  await store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [],
      failure: [
        {
          'device-1': {
            error: 'skipped',
            reason: 'permission-changed',
          },
        },
        { 'device-2': { error: 'notes-failed' } },
      ],
    },
    64 * 1024 * 1024,
  );
  const db = database([changed({ item_count: 2 })]);
  await loader(store, db).load(CUSTOMER, updateJob);
  const rows = db.replaced[0].rows;
  assert.deepEqual(
    rows.map((row) => [
      row.entityId,
      row.outcome,
      row.reason,
      row.serialNumber,
      row.orgUnitPath,
    ]),
    [
      [
        'device-1',
        'skipped',
        'permission-changed',
        'SN-REC-1',
        '/Schools/Recorded',
      ],
      ['device-2', 'failed', 'notes-failed', '', '/'],
    ],
  );
});

test('a malformed recorded map answers 503 job-store-unavailable', async (t) => {
  const { store } = await root(t);
  await store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      data: {
        devices: [
          { 'device-1': { notes: { before: 'old', requested: 'new' } } },
        ],
        recorded: { 'device-1': { serialNumber: 'SN-ONLY' } },
      },
      batchSize: 1,
    }),
    64 * 1024 * 1024,
  );
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'verifyApiData', 0),
    { success: [{ 'device-1': { notes: 'new' } }], failure: [] },
    64 * 1024 * 1024,
  );
  const db = database([changed({ item_count: 1 })]);
  await assert.rejects(
    loader(store, db).load(CUSTOMER, updateJob),
    (error) =>
      error.getStatus() === 503 &&
      error.getResponse()['reason'] === 'job-store-unavailable',
  );
});

test('a file outside its schema answers 503 job-store-unavailable', async (t) => {
  const { store } = await root(t);
  await store.writeJson(jobConfigPath(JOB), updateConfig(), 64 * 1024 * 1024);
  await store.writeJson(
    batchResultsPath(JOB, EXECUTION, 'updateApiData', 0),
    { success: 'not-an-array', failure: [] },
    64 * 1024 * 1024,
  );
  await assert.rejects(
    loader(
      store,
      database([
        changed({
          execution_status: 'running',
          state: 'running|updateApiData=1,verifyApiData=-',
        }),
      ]),
    ).load(CUSTOMER, updateJob),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );

  // A jobConfig that names another job is outside its schema.
  const second = await root(t);
  await second.store.writeJson(
    jobConfigPath(JOB),
    updateConfig({ customerId: 'C0999999' }),
    64 * 1024 * 1024,
  );
  await assert.rejects(
    loader(second.store, database([changed()])).load(CUSTOMER, updateJob),
    (error) => error.getStatus() === 503,
  );

  // A field outside the contract order is outside its schema.
  const third = await root(t);
  await third.store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      data: {
        devices: [
          { 'device-1': { unknownField: { before: 'a', requested: 'b' } } },
        ],
      },
    }),
    64 * 1024 * 1024,
  );
  await assert.rejects(
    loader(third.store, database([changed({ item_count: 1 })])).load(
      CUSTOMER,
      updateJob,
    ),
    (error) => error.getStatus() === 503,
  );
});

test('the state key decodes attempts beside the batch status', () => {
  const running = 'running|updateApiData=4:running,verifyApiData=0:succeeded';
  assert.equal(attemptOf(running, 'updateApiData'), 4);
  assert.equal(attemptOf(running, 'verifyApiData'), 0);
  const commands = 'running|issueCommands=1:succeeded,pollCommands=21:running';
  assert.equal(attemptOf(commands, 'issueCommands'), 1);
  assert.equal(attemptOf(commands, 'pollCommands'), 21);
  assert.equal(
    attemptOf(
      'running|updateApiData=-:-,verifyApiData=0:running',
      'updateApiData',
    ),
    null,
  );
  assert.equal(
    attemptOf(
      'running|updateApiData=0:running,verifyApiData=-:-',
      'verifyApiData',
    ),
    null,
  );
});

test('R2: malformed update and status success values refuse 503 and replace no batch', async (t) => {
  const cap = 64 * 1024 * 1024;
  const updateRoot = await root(t);
  await updateRoot.store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      batchSize: 1,
      data: {
        devices: [
          {
            'device-1': {
              annotatedLocation: { before: '/A', requested: '/B' },
            },
          },
        ],
      },
    }),
    cap,
  );
  await updateRoot.store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [{ 'device-1': { annotatedLocation: 7 } }],
      failure: [],
    },
    cap,
  );
  const updateDb = database([changed({ item_count: 1 })]);
  await assert.rejects(
    loader(updateRoot.store, updateDb).load(CUSTOMER, updateJob),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
  assert.equal(updateDb.replaced.length, 0);

  const statusRoot = await root(t);
  await statusRoot.store.writeJson(
    jobConfigPath(JOB),
    {
      type: 'deviceStatus',
      createdBy: '33333333-3333-4333-8333-333333333333',
      createdOn: '2026-12-01T11:00:00Z',
      options: {},
      data: { devices: [{ 'device-1': { status: { before: 'ACTIVE' } } }] },
      jobId: JOB,
      customerId: CUSTOMER,
      batchSize: 1,
      correlationId: '44444444-4444-4444-8444-444444444444',
    },
    cap,
  );
  await statusRoot.store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [{ 'device-1': { status: 7 } }],
      failure: [],
    },
    cap,
  );
  const statusDb = database([changed({ item_count: 1 })]);
  const statusJob = {
    job_id: JOB,
    type: 'deviceStatus',
    action: 'disable',
  };
  await assert.rejects(
    loader(statusRoot.store, statusDb).load(CUSTOMER, statusJob),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
  assert.equal(statusDb.replaced.length, 0);

  // A success without the applied field is also refused, not read as null.
  const missingRoot = await root(t);
  await missingRoot.store.writeJson(
    jobConfigPath(JOB),
    updateConfig({
      batchSize: 1,
      data: {
        devices: [
          {
            'device-1': {
              annotatedLocation: { before: '/A', requested: '/B' },
            },
          },
        ],
      },
    }),
    cap,
  );
  await missingRoot.store.writeJson(
    resultsPath(JOB, EXECUTION),
    {
      jobId: JOB,
      executionId: EXECUTION,
      success: [{ 'device-1': {} }],
      failure: [],
    },
    cap,
  );
  const missingDb = database([changed({ item_count: 1 })]);
  await assert.rejects(
    loader(missingRoot.store, missingDb).load(CUSTOMER, updateJob),
    (error) => error.getStatus() === 503,
  );
  assert.equal(missingDb.replaced.length, 0);
});
