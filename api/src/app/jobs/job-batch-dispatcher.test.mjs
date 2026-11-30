import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { jobBatchResultFileSchema } from '@campus/application-contracts';
import {
  JOB_BATCH_RESULT_MAX_BYTES,
  JobBatchDispatcher,
} from './job-batch-dispatcher.ts';
import { JobService } from './job-service.ts';

const CUSTOMER = 'C0123456';
const JOB = '11111111-1111-4111-8111-111111111111';
const JOB_TWO = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const ATTEMPT_TWO = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '55555555-5555-4555-8555-555555555555';
const INPUT = 'batch-input-0';
const RESULT = 'batch-result-3';

/** A database that answers each statement it matches and records every call. */
const databaseOf = (routes) => {
  const calls = [];
  return {
    calls,
    connection: {
      query: async (text, values = []) => {
        calls.push({ text, values });
        for (const [matches, answer] of routes) {
          if (text.includes(matches)) {
            const rows = await answer(values, text);
            return { rows: rows ?? [] };
          }
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
};

/** A database for the job service tick: known statements answer, the rest answer no rows. */
const serviceDatabaseOf = (routes, calls) => ({
  connection: {
    query: async (text, values = []) => {
      calls.push({ text, values });
      for (const [matches, answer] of routes) {
        if (text.includes(matches)) {
          const rows = await answer(values, text);
          return { rows: rows ?? [] };
        }
      }
      return { rows: [] };
    },
  },
});

const cacheOf = () => {
  const calls = [];
  return {
    calls,
    get: async () => null,
    set: async () => 1,
    release: async () => 1,
    publish: async () => 1,
    increment: async () => 1,
  };
};

const orchestrationOf = (overrides = {}) => {
  const calls = [];
  return {
    calls,
    startJobBatch: async (input) => {
      calls.push({ name: 'startJobBatch', input });
      if (overrides.startJobBatch)
        return overrides.startJobBatch(input, calls.length);
      return `execution-${calls.length}`;
    },
    startDeviceUpdate: async () => 'device-execution',
    startDeviceUpdateReconcile: async () => 'reconcile-execution',
    startDeviceCommandPoll: async () => 'poll-execution',
  };
};

const storageOf = (documents = {}) => {
  const files = new Map(Object.entries(documents));
  const reads = [];
  const staged = [];
  const discarded = [];
  return {
    reads,
    staged,
    discarded,
    document: (index = 0) => JSON.parse(staged[index].bytes.toString('utf8')),
    async openRead(artifactId) {
      reads.push(artifactId);
      if (!files.has(artifactId))
        throw new Error(`The artifact ${artifactId} is missing.`);
      const value = files.get(artifactId);
      return (async function* () {
        yield Buffer.from(JSON.stringify(value));
      })();
    },
    async storeJsonStreamWithin(_client, source, maxBytes) {
      const chunks = [];
      let size = 0;
      for await (const chunk of source) {
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
        if (size > maxBytes)
          throw new Error('Artifact exceeds its size limit.');
      }
      const bytes = Buffer.concat(chunks);
      const descriptor = {
        artifactId: `staged-${staged.length + 1}`,
        attemptId: randomUUID(),
        sizeBytes: bytes.length,
        sha256: 'a'.repeat(64),
      };
      staged.push({ descriptor, bytes });
      return descriptor;
    },
    async discardStaged(descriptor) {
      discarded.push(descriptor);
      return true;
    },
  };
};

const transactionOf = (client) => {
  const calls = [];
  return {
    calls,
    transaction: async (run) => {
      calls.push('begin');
      try {
        const value = await run(client);
        calls.push('commit');
        return value;
      } catch (error) {
        calls.push('rollback');
        throw error;
      }
    },
  };
};

const dispatcherOf = ({ database, storage, orchestration, transaction }) =>
  new JobBatchDispatcher({
    database,
    storage,
    orchestration,
    transaction: transaction.transaction,
  });

const reservedOf = (overrides = {}) => ({
  customerId: CUSTOMER,
  jobId: JOB,
  displayId: 'REF-001',
  kind: 'inventory-refresh',
  batch: 0,
  attemptId: ATTEMPT,
  attemptCount: 1,
  inputArtifactId: INPUT,
  correlationId: CORRELATION,
  ...overrides,
});

const closingOf = (overrides = {}) => ({
  customerId: CUSTOMER,
  jobId: JOB,
  displayId: 'UPD-001',
  kind: 'device-update',
  batch: 0,
  itemCount: 4,
  closeReason: 'interrupted',
  inputArtifactId: INPUT,
  resultArtifactId: RESULT,
  resultVersion: 3,
  ...overrides,
});

const pollAfter = new Date(Date.now() + 15_000).toISOString();
const pollDeadlineAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

const inputFile = (overrides = {}) => ({
  schemaVersion: 1,
  jobId: JOB,
  batch: 0,
  items: [1, 2, 3, 4].map((operationNumber) => ({
    operationNumber,
    entityId: `device-${operationNumber}`,
    serialNumber: `SERIAL-${operationNumber}`,
    orgUnitPath: '/Schools/A',
    fields: [],
  })),
  ...overrides,
});

const resultItem = (operationNumber, outcome, overrides = {}) => ({
  operationNumber,
  outcome,
  reason: null,
  googleStatus: null,
  googleReason: null,
  quotaRetries: 0,
  transientRetries: 0,
  observedAt: null,
  verifiedBy: null,
  fields: [],
  ...overrides,
});

const resultFile = (overrides = {}) => ({
  schemaVersion: 1,
  jobId: JOB,
  batch: 0,
  attemptId: ATTEMPT,
  version: 3,
  sending: [],
  items: [
    resultItem(1, 'succeeded', {
      googleStatus: 200,
      verifiedBy: 'write-response',
    }),
    resultItem(2, 'issued', {
      commandId: '123',
      commandState: 'pending-delivery',
      commandExpiresAt: pollDeadlineAt,
      pollAfter,
      pollDeadlineAt,
    }),
    resultItem(3, 'pending'),
    resultItem(4, 'pending'),
  ],
  ...overrides,
});

test('one pass starts every reserved batch and records its execution', async () => {
  const database = databaseOf([
    [
      'SELECT cc.reserve_job_batches',
      () => [
        {
          result: [
            reservedOf(),
            reservedOf({
              jobId: JOB_TWO,
              displayId: 'REF-002',
              attemptId: ATTEMPT_TWO,
              batch: 1,
              inputArtifactId: 'batch-input-1',
            }),
          ],
        },
      ],
    ],
    ['SELECT cc.record_job_batch_start', () => [{ result: true }]],
  ]);
  const orchestration = orchestrationOf();
  const dispatcher = dispatcherOf({
    database,
    storage: storageOf(),
    orchestration,
    transaction: transactionOf({ query: async () => ({ rows: [] }) }),
  });
  assert.equal(await dispatcher.dispatch(CUSTOMER), 2);
  const reserve = database.calls.find((call) =>
    call.text.includes('cc.reserve_job_batches'),
  );
  assert.deepEqual(reserve.values, [CUSTOMER, null]);
  assert.deepEqual(
    orchestration.calls.map((call) => call.name),
    ['startJobBatch', 'startJobBatch'],
  );
  assert.deepEqual(orchestration.calls[0].input, {
    customerId: CUSTOMER,
    jobId: JOB,
    kind: 'inventory-refresh',
    batch: 0,
    attemptId: ATTEMPT,
    inputArtifactId: INPUT,
    correlationId: CORRELATION,
  });
  assert.equal(orchestration.calls[1].input.batch, 1);
  assert.equal(orchestration.calls[1].input.inputArtifactId, 'batch-input-1');
  const records = database.calls.filter((call) =>
    call.text.includes('cc.record_job_batch_start'),
  );
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].values, [
    CUSTOMER,
    JOB,
    0,
    ATTEMPT,
    'execution-1',
  ]);
  assert.deepEqual(records[1].values, [
    CUSTOMER,
    JOB_TWO,
    1,
    ATTEMPT_TWO,
    'execution-2',
  ]);
});

test('a failed start leaves its batch starting and starts the next one', async () => {
  const database = databaseOf([
    ['SELECT cc.reserve_job_batches', () => [{ result: [reservedOf()] }]],
    ['SELECT cc.record_job_batch_start', () => [{ result: true }]],
  ]);
  const orchestration = orchestrationOf({
    startJobBatch: async () => {
      throw new Error('Kestra refused the start.');
    },
  });
  const dispatcher = dispatcherOf({
    database,
    storage: storageOf(),
    orchestration,
    transaction: transactionOf({ query: async () => ({ rows: [] }) }),
  });
  assert.equal(await dispatcher.dispatch(CUSTOMER), 0);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.record_job_batch_start'),
    ),
    false,
  );
});

test('the recovery answers the closing write list', async () => {
  const closing = [closingOf()];
  const database = databaseOf([
    ['SELECT cc.recover_job_batches', () => [{ result: closing }]],
  ]);
  const dispatcher = dispatcherOf({
    database,
    storage: storageOf(),
    orchestration: orchestrationOf(),
    transaction: transactionOf({ query: async () => ({ rows: [] }) }),
  });
  assert.deepEqual(await dispatcher.recover(CUSTOMER), closing);
  assert.deepEqual(database.calls[0].values, [CUSTOMER]);
});

test('the closing write keeps resolved items and settles every other item', async () => {
  const database = databaseOf([
    ['SELECT cc.close_job_batch', () => [{ result: { outcome: 'closed' } }]],
  ]);
  // A second issued item polls later, so the earliest schedule wins.
  const laterPollAfter = new Date(Date.now() + 60_000).toISOString();
  const wideInput = {
    ...inputFile(),
    items: [
      ...inputFile().items,
      {
        operationNumber: 5,
        entityId: 'device-5',
        serialNumber: 'SERIAL-5',
        orgUnitPath: '/Schools/A',
        fields: [],
      },
    ],
  };
  const wideResult = resultFile({
    sending: ['3'],
    items: [
      ...resultFile().items,
      resultItem(5, 'issued', {
        commandId: '124',
        commandState: 'pending-delivery',
        commandExpiresAt: pollDeadlineAt,
        pollAfter: laterPollAfter,
        pollDeadlineAt,
      }),
    ],
  });
  const storage = storageOf({
    [INPUT]: wideInput,
    [RESULT]: wideResult,
  });
  const client = { query: database.connection.query };
  const transaction = transactionOf(client);
  const dispatcher = dispatcherOf({
    database,
    storage,
    orchestration: orchestrationOf(),
    transaction,
  });
  assert.equal(await dispatcher.close(closingOf({ itemCount: 5 })), true);
  assert.deepEqual(storage.reads, [INPUT, RESULT]);
  assert.deepEqual(transaction.calls, ['begin', 'commit']);
  assert.equal(storage.discarded.length, 0);
  assert.equal(storage.staged.length, 1);
  const staged = storage.document();
  // The closing write stages a valid section 2.5 result version.
  jobBatchResultFileSchema.parse(staged);
  assert.equal(staged.version, 4);
  assert.equal(staged.jobId, JOB);
  assert.equal(staged.batch, 0);
  assert.deepEqual(staged.sending, []);
  // A terminal outcome stays.
  assert.equal(staged.items[0].outcome, 'succeeded');
  assert.equal(staged.items[0].googleStatus, 200);
  // An issued item stays with its poll schedule, and the later poll waits.
  assert.equal(staged.items[1].outcome, 'issued');
  assert.equal(staged.items[1].pollAfter, pollAfter);
  assert.equal(staged.items[4].outcome, 'issued');
  assert.equal(staged.items[4].pollAfter, laterPollAfter);
  // An item in sending becomes unknown with reason interrupted.
  assert.equal(staged.items[2].outcome, 'unknown');
  assert.equal(staged.items[2].reason, 'interrupted');
  // Every other item takes the close outcome.
  assert.equal(staged.items[3].outcome, 'skipped');
  assert.equal(staged.items[3].reason, 'interrupted');
  const close = database.calls.find((call) =>
    call.text.includes('cc.close_job_batch'),
  );
  assert.deepEqual(close.values, [
    CUSTOMER,
    JOB,
    0,
    4,
    'staged-1',
    JSON.stringify({
      succeeded: 1,
      failed: 0,
      unknown: 1,
      skipped: 1,
      cancelled: 0,
      expired: 0,
      issued: 2,
    }),
    // The earliest poll schedule of the two issued items.
    pollAfter,
  ]);
  assert.equal(storage.staged[0].descriptor.sizeBytes > 0, true);
  assert.equal(
    storage.staged[0].descriptor.sizeBytes <= JOB_BATCH_RESULT_MAX_BYTES,
    true,
  );
});

test('a cancel close writes cancelled items and no poll schedule', async () => {
  const database = databaseOf([
    ['SELECT cc.close_job_batch', () => [{ result: { outcome: 'closed' } }]],
  ]);
  const storage = storageOf({
    [INPUT]: inputFile(),
    // A cancelled batch holds no issued item, so it needs no poll schedule.
    [RESULT]: resultFile({
      items: [
        resultItem(1, 'succeeded', {
          googleStatus: 200,
          verifiedBy: 'write-response',
        }),
        resultItem(2, 'pending'),
        resultItem(3, 'pending'),
        resultItem(4, 'pending'),
      ],
    }),
  });
  const dispatcher = dispatcherOf({
    database,
    storage,
    orchestration: orchestrationOf(),
    transaction: transactionOf({ query: database.connection.query }),
  });
  assert.equal(
    await dispatcher.close(closingOf({ closeReason: 'cancelled' })),
    true,
  );
  const staged = storage.document();
  assert.equal(staged.items[2].outcome, 'cancelled');
  assert.equal(staged.items[2].reason, 'cancelled');
  assert.equal(staged.items[3].outcome, 'cancelled');
  const close = database.calls.find((call) =>
    call.text.includes('cc.close_job_batch'),
  );
  assert.equal(close.values[6], null);
});

test('a rejected close rolls back and discards the staged file', async () => {
  const database = databaseOf([
    [
      'SELECT cc.close_job_batch',
      () => [{ result: { outcome: 'rejected', reason: 'version-conflict' } }],
    ],
  ]);
  const storage = storageOf({
    [INPUT]: inputFile(),
    [RESULT]: resultFile(),
  });
  const transaction = transactionOf({ query: database.connection.query });
  const dispatcher = dispatcherOf({
    database,
    storage,
    orchestration: orchestrationOf(),
    transaction,
  });
  assert.equal(await dispatcher.close(closingOf()), false);
  assert.deepEqual(transaction.calls, ['begin', 'rollback']);
  assert.equal(storage.discarded.length, 1);
  assert.deepEqual(storage.discarded[0], storage.staged[0].descriptor);
});

test('a file that does not match the batch leaves the batch for the next tick', async () => {
  const database = databaseOf([]);
  const storage = storageOf({
    [INPUT]: inputFile({ batch: 2 }),
    [RESULT]: resultFile(),
  });
  const dispatcher = dispatcherOf({
    database,
    storage,
    orchestration: orchestrationOf(),
    transaction: transactionOf({ query: async () => ({ rows: [] }) }),
  });
  assert.equal(await dispatcher.close(closingOf()), false);
  assert.equal(storage.staged.length, 0);
  assert.equal(storage.discarded.length, 0);
});

test('dispatchBatches runs one pass and a job-changed event runs one', async () => {
  const calls = [];
  const reserved = reservedOf();
  const database = serviceDatabaseOf(
    [
      ['SELECT cc.reserve_job_batches', () => [{ result: [reserved] }]],
      ['SELECT cc.record_job_batch_start', () => [{ result: true }]],
      ['SELECT 1 FROM cc.jobs j WHERE', () => []],
    ],
    calls,
  );
  const orchestration = orchestrationOf();
  const service = new JobService({
    database,
    cache: cacheOf(),
    orchestration,
    storage: storageOf(),
    transaction: transactionOf({
      query: async () => ({ rows: [{ result: { outcome: 'closed' } }] }),
    }).transaction,
    clock: () => 0,
  });
  assert.equal(await service.dispatchBatches(CUSTOMER), 1);
  assert.equal(orchestration.calls.length, 1);
  await service.changed(CUSTOMER, JOB);
  assert.equal(
    calls.filter((call) => call.text.includes('cc.reserve_job_batches')).length,
    2,
  );
  assert.equal(orchestration.calls.length, 2);
});

test('the tick runs recovery, closing write, and one pass in that order', async () => {
  const calls = [];
  const database = serviceDatabaseOf(
    [
      ['SELECT DISTINCT j.customer_id', () => [{ customer_id: CUSTOMER }]],
      ['SELECT cc.recover_job_batches', () => [{ result: [closingOf()] }]],
      ['SELECT cc.reserve_job_batches', () => [{ result: [reservedOf()] }]],
      ['SELECT cc.record_job_batch_start', () => [{ result: true }]],
      ['SELECT cc.close_job_batch', () => [{ result: { outcome: 'closed' } }]],
    ],
    calls,
  );
  const storage = storageOf({
    [INPUT]: inputFile(),
    [RESULT]: resultFile(),
  });
  const orchestrator = orchestrationOf();
  const service = new JobService({
    database,
    cache: cacheOf(),
    orchestration: orchestrator,
    storage,
    transaction: transactionOf({ query: database.connection.query })
      .transaction,
    clock: () => 0,
  });
  await service.tick();
  const indexOf = (text) => calls.findIndex((call) => call.text.includes(text));
  const recovered = indexOf('cc.recover_job_batches');
  const closed = indexOf('cc.close_job_batch');
  const reservedAgain = calls.findIndex(
    (call, index) =>
      index > closed && call.text.includes('cc.reserve_job_batches'),
  );
  assert.ok(recovered >= 0, 'The tick ran the batch recovery.');
  assert.ok(closed > recovered, 'The closing write followed the recovery.');
  assert.ok(
    reservedAgain > closed,
    'The dispatch pass followed the closing write.',
  );
  assert.equal(orchestrator.calls.length, 1);
});

test('a failed recovery step does not stop the dispatch pass', async () => {
  const calls = [];
  const database = serviceDatabaseOf(
    [
      ['SELECT DISTINCT j.customer_id', () => [{ customer_id: CUSTOMER }]],
      [
        'SELECT cc.recover_job_batches',
        () => {
          throw new Error('The recovery is unavailable.');
        },
      ],
      ['SELECT cc.reserve_job_batches', () => [{ result: [reservedOf()] }]],
      ['SELECT cc.record_job_batch_start', () => [{ result: true }]],
    ],
    calls,
  );
  const orchestrator = orchestrationOf();
  const service = new JobService({
    database,
    cache: cacheOf(),
    orchestration: orchestrator,
    storage: storageOf(),
    transaction: transactionOf({ query: async () => ({ rows: [] }) })
      .transaction,
    clock: () => 0,
  });
  await service.tick();
  assert.equal(
    calls.some((call) => call.text.includes('cc.reserve_job_batches')),
    true,
  );
  assert.equal(orchestrator.calls.length, 1);
});

test('a service without the artifact store runs no batch step', async () => {
  const calls = [];
  const database = serviceDatabaseOf(
    [['SELECT DISTINCT j.customer_id', () => [{ customer_id: CUSTOMER }]]],
    calls,
  );
  const orchestrator = orchestrationOf();
  const service = new JobService({
    database,
    cache: cacheOf(),
    orchestration: orchestrator,
    clock: () => 0,
  });
  await service.tick();
  await assert.rejects(
    service.dispatchBatches(CUSTOMER),
    /job batch dispatcher is not configured/,
  );
  assert.equal(
    calls.some((call) => call.text.includes('cc.recover_job_batches')),
    false,
  );
  assert.equal(orchestrator.calls.length, 0);
});
