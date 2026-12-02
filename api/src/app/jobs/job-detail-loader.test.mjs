import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { JobDetailLoader } from './job-detail-loader.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = 'C0123456';
const INPUT = 'input-artifact';
const RESULT = 'result-artifact';

/** A database whose answers match a needle of the statement text. Every call is recorded. */
function database(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        const used = new Set(
          [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
        );
        const highest = used.size ? Math.max(...used) : 0;
        if (used.size !== highest || highest !== values.length)
          throw Object.assign(
            new Error(
              `bind message supplies ${values.length} parameters, but prepared statement requires ${highest}`,
            ),
            { code: '08P01' },
          );
        for (const [needle, answer] of routes) {
          if (text.includes(needle))
            return {
              rows:
                typeof answer === 'function' ? answer(values, text) : answer,
            };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** One changed batch, as `cc.begin_job_detail_load` answers it. */
const batchRow = (overrides = {}) => ({
  batch: 0,
  first_item: 1,
  item_count: 2,
  status: 'running',
  result_version: 1,
  input_artifact_id: INPUT,
  result_artifact_id: RESULT,
  close_reason: null,
  changed_at: new Date('2026-12-01T12:00:00.500Z'),
  ...overrides,
});

const inputFile = (items, overrides = {}) => ({
  schemaVersion: 1,
  jobId: JOB,
  batch: 0,
  items,
  ...overrides,
});

const resultFile = (items, overrides = {}) => ({
  schemaVersion: 1,
  jobId: JOB,
  batch: 0,
  attemptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  version: 1,
  sending: [],
  items,
  ...overrides,
});

const updateItem = (overrides = {}) => ({
  operationNumber: 1,
  entityId: 'device-1',
  serialNumber: 'SN-1',
  orgUnitPath: '/Schools/A',
  fields: [
    {
      field: 'annotatedLocation',
      baselineValue: '/Schools/A',
      requestedValue: '/Schools/B',
    },
    { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
  ],
  ...overrides,
});

const commandItem = (overrides = {}) => ({
  operationNumber: 2,
  entityId: 'device-2',
  serialNumber: 'SN-2',
  orgUnitPath: '/Schools/A',
  fields: [],
  ...overrides,
});

const statusItem = (overrides = {}) => ({
  operationNumber: 3,
  entityId: 'device-3',
  serialNumber: 'SN-3',
  orgUnitPath: '/Schools/A',
  fields: [],
  baselineValue: 'ENABLED',
  requestedValue: 'DISABLED',
  ...overrides,
});

const resultItem = (overrides = {}) => ({
  operationNumber: 1,
  outcome: 'succeeded',
  reason: null,
  googleStatus: 200,
  googleReason: null,
  quotaRetries: 0,
  transientRetries: 0,
  observedAt: '2026-12-01T12:00:01.25Z',
  verifiedBy: 'read-back',
  fields: [
    { field: 'annotatedLocation', observedValue: '/Schools/B' },
    { field: 'notes', observedValue: 'new' },
  ],
  ...overrides,
});

/** The storage double. It answers the JSON of one artifact as one chunk on the given client. */
function storage(files) {
  const reads = [];
  const clients = [];
  return {
    reads,
    clients,
    async openReadWithin(client, artifactId) {
      reads.push(artifactId);
      clients.push(client);
      const file = files[artifactId];
      if (file === undefined) throw new Error(`Missing artifact ${artifactId}`);
      const bytes = Buffer.from(JSON.stringify(file), 'utf8');
      return (async function* () {
        yield bytes;
      })();
    },
  };
}

/** One loader over a database, a fake storage, and one transaction. */
function loaderOf({ routes, files, onReplace, storage: override, onExit }) {
  const db = database([
    ['cc.begin_job_detail_load', routes.begin],
    [
      'cc.replace_job_detail_batch',
      (values) => {
        onReplace?.(values);
        return [{ result: JSON.parse(values[4]).length }];
      },
    ],
    ['cc.finish_job_detail_load', [{ result: '2026-12-01T12:00:02.000Z' }]],
    ...(routes.extra ?? []),
  ]);
  const store = override ?? storage(files);
  const transaction = {
    calls: 0,
    exited: false,
    async run(run) {
      this.calls += 1;
      try {
        return await run(db.connection);
      } finally {
        this.exited = true;
        onExit?.(db.calls.length);
      }
    },
  };
  const loader = new JobDetailLoader({
    database: db,
    transaction: (run) => transaction.run(run),
    storage: store,
  });
  return { loader, db, store, transaction };
}

test('one load reads the changed batches and writes one row per field', async () => {
  const writes = [];
  const { loader, db, store, transaction } = loaderOf({
    routes: {
      begin: [
        batchRow({
          batch: 0,
          input_artifact_id: 'input-0',
          result_artifact_id: 'result-0',
        }),
        batchRow({
          batch: 1,
          input_artifact_id: 'input-1',
          result_artifact_id: 'result-1',
        }),
      ],
    },
    files: {
      'input-0': inputFile([updateItem(), commandItem(), statusItem()], {
        batch: 0,
      }),
      'result-0': resultFile([resultItem()], { batch: 0 }),
      'input-1': inputFile([updateItem(), commandItem(), statusItem()], {
        batch: 1,
      }),
      'result-1': resultFile([resultItem()], { batch: 1 }),
    },
    onReplace: (values) => writes.push(values),
  });
  const result = await loader.load(CUSTOMER, JOB);
  assert.equal(transaction.calls, 1);
  assert.equal(result.batches, 2);
  assert.equal(result.rows, 8);
  assert.deepEqual(store.reads.slice().sort(), [
    'input-0',
    'input-1',
    'result-0',
    'result-1',
  ]);
  // Every artifact read runs on the client of the load transaction, so it borrows no pool client.
  assert.equal(store.clients.length, 4);
  for (const client of store.clients) assert.equal(client, db.connection);
  // One write per changed batch, in batch order.
  assert.deepEqual(
    writes.map((values) => values[1]),
    [0, 1],
  );
  const rows = JSON.parse(writes[0][4]);
  assert.equal(rows.length, 4);
  // The update item gives one row per field, at the contract position of each field.
  assert.deepEqual(
    rows
      .slice(0, 2)
      .map((row) => [row.operationNumber, row.fieldPosition, row.field]),
    [
      [1, 1, 'annotatedLocation'],
      [1, 4, 'notes'],
    ],
  );
  assert.deepEqual(
    rows.slice(0, 2).map((row) => row.observedValue),
    ['/Schools/B', 'new'],
  );
  assert.deepEqual(
    rows.slice(0, 2).map((row) => [row.baselineValue, row.requestedValue]),
    [
      ['/Schools/A', '/Schools/B'],
      ['old', 'new'],
    ],
  );
  // The command item gives one row at position 0 with no field, and reads pending without a result.
  // The payload drops a null field, so the SQL recordset reads the absent key as NULL.
  assert.deepEqual(
    [
      rows[2].operationNumber,
      rows[2].fieldPosition,
      rows[2].field,
      rows[2].outcome,
    ],
    [2, 0, undefined, 'pending'],
  );
  assert.equal(rows[2].field, undefined);
  assert.equal('reason' in rows[2], false);
  for (const row of rows)
    for (const [key, value] of Object.entries(row))
      assert.notEqual(
        value,
        null,
        `${key} keeps no null in the batch payload.`,
      );
  // The status item carries its item-level baseline and request at position 0.
  assert.deepEqual(
    [rows[3].fieldPosition, rows[3].baselineValue, rows[3].requestedValue],
    [0, 'ENABLED', 'DISABLED'],
  );
  // The evidence and the observation time come from the result item.
  assert.deepEqual(
    [
      rows[0].verifiedBy,
      rows[0].googleStatus,
      rows[0].observedAt,
      rows[0].updatedAt,
    ],
    ['read-back', 200, '2026-12-01T12:00:01.25Z', '2026-12-01T12:00:01.25Z'],
  );
});

test('one load reads at most nine batches ahead of its first write', async () => {
  const batches = 20;
  const files = {};
  for (let index = 0; index < batches; index += 1)
    files[`input-${index}`] = inputFile(
      [
        updateItem({
          operationNumber: index + 1,
          entityId: `device-${index + 1}`,
          serialNumber: `SN-${index + 1}`,
        }),
      ],
      { batch: index },
    );
  const store = storage(files);
  // Each read is another query on the one transaction client, so a deep read-ahead puts many
  // artifact reads in front of the next write. The loader holds eight batches ahead, and it
  // starts the ninth read before it sends the first write.
  let readsAtFirstWrite;
  const { loader } = loaderOf({
    routes: {
      begin: Array.from({ length: batches }, (_, index) =>
        batchRow({
          batch: index,
          first_item: index * 2 + 1,
          item_count: 2,
          input_artifact_id: `input-${index}`,
          result_artifact_id: null,
          result_version: 0,
        }),
      ),
    },
    files,
    storage: store,
    onReplace: () => {
      readsAtFirstWrite ??= store.reads.length;
    },
  });
  const result = await loader.load(CUSTOMER, JOB);
  assert.equal(result.batches, batches);
  assert.ok(
    readsAtFirstWrite <= 9,
    `The first write started after ${readsAtFirstWrite} batch reads, above the nine of the read-ahead bound.`,
  );
  assert.equal(store.reads.length, batches);
});

test('an item without a result item reads pending and keeps the batch change time', async () => {
  const writes = [];
  const { loader } = loaderOf({
    routes: {
      begin: [
        batchRow({
          status: 'running',
          result_version: 2,
          result_artifact_id: RESULT,
        }),
      ],
    },
    files: {
      [INPUT]: inputFile([updateItem({ operationNumber: 7 })]),
      [RESULT]: resultFile([], { version: 2 }),
    },
    onReplace: (values) => writes.push(values),
  });
  await loader.load(CUSTOMER, JOB);
  const rows = JSON.parse(writes[0][4]);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.outcome, 'pending');
    // The payload omits a null field; the SQL recordset reads the missing key as NULL.
    assert.equal(row.observedValue, undefined);
    assert.equal(row.verifiedBy, undefined);
    assert.equal(row.updatedAt, '2026-12-01T12:00:00.500Z');
  }
});

test('a cancelled batch without a version gives each item its close reason', async () => {
  const writes = [];
  const { loader, store } = loaderOf({
    routes: {
      begin: [
        batchRow({
          status: 'cancelled',
          result_version: 0,
          result_artifact_id: null,
          close_reason: 'cancelled-by-owner',
        }),
      ],
    },
    files: { [INPUT]: inputFile([updateItem(), commandItem()]) },
    onReplace: (values) => writes.push(values),
  });
  await loader.load(CUSTOMER, JOB);
  // A closed batch without a version reads no result file.
  assert.deepEqual(store.reads, [INPUT]);
  const rows = JSON.parse(writes[0][4]);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.outcome, 'cancelled');
    assert.equal(row.reason, 'cancelled-by-owner');
  }
});

test('a skipped batch without a version gives each item skipped', async () => {
  const writes = [];
  const { loader } = loaderOf({
    routes: {
      begin: [
        batchRow({
          status: 'skipped',
          result_version: 0,
          result_artifact_id: null,
          close_reason: 'holds-cleared',
        }),
      ],
    },
    files: { [INPUT]: inputFile([commandItem()]) },
    onReplace: (values) => writes.push(values),
  });
  await loader.load(CUSTOMER, JOB);
  const rows = JSON.parse(writes[0][4]);
  assert.deepEqual(
    rows.map((row) => [row.outcome, row.reason]),
    [['skipped', 'holds-cleared']],
  );
});

test('a result version of another version fails the load before any write', async () => {
  const writes = [];
  const { loader } = loaderOf({
    routes: { begin: [batchRow({ result_version: 3 })] },
    files: {
      [INPUT]: inputFile([updateItem()]),
      [RESULT]: resultFile([resultItem()], { version: 2 }),
    },
    onReplace: (values) => writes.push(values),
  });
  await assert.rejects(
    () => loader.load(CUSTOMER, JOB),
    /does not match the batch/,
  );
  assert.equal(writes.length, 0);
});

test('an input file of another job fails the load', async () => {
  const { loader } = loaderOf({
    routes: { begin: [batchRow()] },
    files: {
      [INPUT]: inputFile([updateItem()], {
        jobId: '99999999-9999-4999-8999-999999999999',
      }),
      [RESULT]: resultFile([resultItem()]),
    },
  });
  await assert.rejects(
    () => loader.load(CUSTOMER, JOB),
    /does not match the batch/,
  );
});

test('a failed batch ends a paused sibling read before the transaction returns', async () => {
  // Batch 1 holds its input file open, as a slow artifact read does. The loader must end that
  // read before the transaction callback returns, because the callback releases the client.
  const paused = new PassThrough();
  paused.on('error', () => undefined);
  paused.write(
    Buffer.from(
      JSON.stringify(inputFile([updateItem()], { batch: 1 })),
      'utf8',
    ),
  );
  const base = storage({
    'input-0': inputFile([updateItem()], {
      batch: 0,
      jobId: '99999999-9999-4999-8999-999999999999',
    }),
  });
  const reads = [];
  const store = {
    reads,
    async openReadWithin(client, artifactId) {
      reads.push(artifactId);
      if (artifactId === 'input-1') return paused;
      return base.openReadWithin(client, artifactId);
    },
  };
  let callsAtExit = 0;
  const {
    loader,
    db,
    store: used,
  } = loaderOf({
    routes: {
      begin: [
        batchRow({
          batch: 0,
          input_artifact_id: 'input-0',
          result_version: 0,
          result_artifact_id: null,
        }),
        batchRow({
          batch: 1,
          input_artifact_id: 'input-1',
          result_artifact_id: 'result-1',
        }),
      ],
    },
    files: {},
    storage: store,
    onExit: (calls) => {
      callsAtExit = calls;
    },
  });
  assert.equal(used, store);
  await assert.rejects(
    () => loader.load(CUSTOMER, JOB),
    /does not match the batch/,
  );
  // The sibling read settled before the transaction returned, so the client left the callback
  // with no read still able to query it.
  assert.equal(paused.destroyed, true);
  assert.deepEqual(reads.slice().sort(), ['input-0', 'input-1']);
  // Resume the paused file, as a read that never saw the stop would. No artifact query may run
  // after the transaction returned the client.
  paused.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(db.calls.length, callsAtExit);
  assert.deepEqual(reads.slice().sort(), ['input-0', 'input-1']);
});
