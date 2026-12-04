import assert from 'node:assert/strict';
import test from 'node:test';
import { JobService } from './job-service.ts';

// The batch steps of the job service and the relay. Card B10a removes the hold, the device
// admission and start, and the old recovery and poll, so this suite keeps the file, category, and
// value recovery, the user-kind admission, the batch steps, and the relay.

const CUSTOMER = 'C0123456';
const JOB = '11111111-1111-4111-8111-111111111111';
const OTHER_JOB = '22222222-2222-4222-8222-222222222222';
const TOKEN = '33333333-3333-4333-8333-333333333333';
const CORRELATION = '44444444-4444-4444-8444-444444444444';
const LEASE = '66666666-6666-4666-8666-666666666666';
const REQUESTER = '55555555-5555-4555-8555-555555555555';
const DISPLAY = 'UPD-006';

/** A database that answers one programmed result for each statement it matches. */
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

const cacheOf = (overrides = {}) => {
  const calls = [];
  const record =
    (name) =>
    async (...values) => {
      calls.push({ name, values });
      return 1;
    };
  return {
    calls,
    publish: overrides.publish ?? record('publish'),
    increment: overrides.increment ?? record('increment'),
  };
};

const orchestrationOf = (overrides = {}) => {
  const calls = [];
  const call = (name, answer) => async (input) => {
    calls.push({ name, input });
    if (answer) return answer(input);
    return `${name}-execution`;
  };
  return {
    calls,
    startDeviceUpdateReconcile: call(
      'startDeviceUpdateReconcile',
      overrides.startDeviceUpdateReconcile,
    ),
    startJobBatchPoll: call('startJobBatchPoll', overrides.startJobBatchPoll),
    startUserSchemaChange: call(
      'startUserSchemaChange',
      overrides.startUserSchemaChange,
    ),
    startUserAttributeUpdate: call(
      'startUserAttributeUpdate',
      overrides.startUserAttributeUpdate,
    ),
  };
};

const admitted = (overrides = {}) => ({
  jobId: JOB,
  displayId: DISPLAY,
  dispatchToken: TOKEN,
  correlationId: CORRELATION,
  targetCount: 1,
  ...overrides,
});

const serviceOf = ({ database, cache, orchestration, storage, transaction }) =>
  new JobService({ database, cache, orchestration, storage, transaction });

/** An artifact store and transaction that no empty tick reaches. */
const batchDependencies = () => ({
  storage: {
    openRead: async () => {
      throw new Error('No artifact is read by an empty tick.');
    },
    stageStreamWithin: async () => {
      throw new Error('No artifact is staged by an empty tick.');
    },
    discardStaged: async () => true,
  },
  transaction: async () => {
    throw new Error('No transaction opens in an empty tick.');
  },
});

/**
 * One tick with one customer and no work, plus the files, starts, polls, and expiry given. Extra
 * routes let one test serve the tick and the relay from the same database.
 */
const tickDatabase = (
  {
    publications = [],
    files = [],
    schemaStarts = [],
    valueStarts = [],
    batchPolls = [],
    expire = () => [{ result: 0 }],
  } = {},
  extraRoutes = [],
) =>
  databaseOf([
    [
      'SELECT DISTINCT j.customer_id FROM cc.jobs j',
      () => [{ customer_id: CUSTOMER }],
    ],
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    [
      'SELECT cc.recover_device_file_jobs',
      () => [{ result: { failed: files } }],
    ],
    [
      'SELECT cc.recover_user_schema_change_jobs',
      () => [{ result: { starts: schemaStarts } }],
    ],
    [
      'SELECT cc.recover_user_attribute_jobs',
      () => [{ result: { starts: valueStarts } }],
    ],
    ['SELECT cc.admit_device_update_job', () => []],
    ['SELECT p.publication_id,p.job_id', () => publications],
    ['SELECT cc.complete_job_publications', () => [{ result: 1 }]],
    ['SELECT cc.recover_job_batches', () => [{ result: [] }]],
    ['SELECT cc.reserve_job_batches', () => [{ result: [] }]],
    ['SELECT cc.start_job_batch_polls', () => [{ result: batchPolls }]],
    ['SELECT cc.expire_job_details()', expire],
    ...extraRoutes,
  ]);

test('a tick runs the recovery, one admission, the batch steps, and the expiry pass', async () => {
  const database = tickDatabase();
  const cache = cacheOf();
  const service = serviceOf({
    database,
    cache,
    orchestration: orchestrationOf(),
    ...batchDependencies(),
  });
  await service.tick();
  const statements = database.calls.map((call) => call.text);
  const at = (match) => statements.findIndex((text) => text.includes(match));
  const order = [
    'cc.recover_device_file_jobs',
    'cc.recover_user_schema_change_jobs',
    'cc.recover_user_attribute_jobs',
    'cc.admit_device_update_job',
    'cc.recover_job_batches',
    'cc.reserve_job_batches',
    'cc.start_job_batch_polls',
    'cc.expire_job_details()',
  ].map(at);
  assert.ok(
    order.every((position) => position >= 0),
    `The tick ran every step in order: ${JSON.stringify(order)}`,
  );
  assert.deepEqual(
    [...order].sort((left, right) => left - right),
    order,
    'The tick runs its steps in the documented order.',
  );
  assert.equal(
    statements.filter((text) => text.includes('cc.admit_device_update_job'))
      .length,
    1,
    'One admission decision runs for the user kinds.',
  );
  // The hold is gone: the tick issues no Redis command on an empty customer.
  assert.deepEqual(cache.calls, []);
});

test('the customers query keeps every kind and status and reads no hold', async () => {
  const database = tickDatabase();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
  });
  assert.deepEqual(await service.customers(), [CUSTOMER]);
  const query = database.calls[0].text;
  for (const value of [
    'device-update',
    'device-command',
    'device-status',
    'device-import-apply',
    'user-schema-change',
    'user-attribute-update',
    "'accepted'",
    "'queued'",
    "'held'",
    "'running'",
    "'awaiting-devices'",
    "'device-export'",
    "'device-import'",
  ])
    assert.ok(query.includes(value), `The customer query names ${value}.`);
  assert.equal(
    /hold_written_at|hold_cleaned_at|EXISTS/.test(query),
    false,
    'The customer query holds no hold clause.',
  );
});

test('the recovery fails a lost export and a lost validation run', async () => {
  const database = tickDatabase({
    files: [
      { jobId: JOB, displayId: 'EXP-001', status: 'failed' },
      { jobId: OTHER_JOB, displayId: 'IMP-001', status: 'cancelled' },
    ],
  });
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
  });
  assert.equal(await service.recover(CUSTOMER), true);
  const call = database.calls.find(({ text }) =>
    text.includes('cc.recover_device_file_jobs'),
  );
  assert.deepEqual(call.values, [CUSTOMER]);
  // A recovered file run starts no flow. The function ends it in Failed or Cancelled.
  assert.deepEqual(orchestration.calls, []);
});

test('a failed file recovery never blocks the category recovery', async () => {
  const database = databaseOf([
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    [
      'SELECT cc.recover_device_file_jobs',
      () => {
        throw new Error('permission denied');
      },
    ],
    [
      'SELECT cc.recover_user_schema_change_jobs',
      () => [
        { result: { starts: [admitted({ kind: 'user-schema-change' })] } },
      ],
    ],
    [
      'SELECT cc.recover_user_attribute_jobs',
      () => [{ result: { starts: [] } }],
    ],
    ['SELECT p.publication_id', () => []],
  ]);
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
  });
  assert.equal(await service.recover(CUSTOMER), true);
  assert.equal(orchestration.calls[0].name, 'startUserSchemaChange');
});

test('the recovery starts each category and value start with its own flow', async () => {
  const database = tickDatabase({
    schemaStarts: [admitted({ kind: 'user-schema-change' })],
    valueStarts: [
      admitted({
        jobId: OTHER_JOB,
        kind: 'user-attribute-update',
        dispatchToken: LEASE,
      }),
    ],
  });
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
  });
  assert.equal(await service.recover(CUSTOMER), true);
  assert.deepEqual(
    orchestration.calls.map((call) => [call.name, call.input.jobId]),
    [
      ['startUserSchemaChange', JOB],
      ['startUserAttributeUpdate', OTHER_JOB],
    ],
  );
});

test('a recovery answer without a start dispatches nothing', async () => {
  const database = tickDatabase();
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
  });
  // A cancelled lost runner ends through the finalizer, which asks for no start.
  assert.equal(await service.recover(CUSTOMER), false);
  assert.deepEqual(orchestration.calls, []);
});

const relayDatabase = (elements) =>
  databaseOf([
    [
      'SELECT DISTINCT customer_id FROM cc.job_publications',
      () => [{ customer_id: CUSTOMER }],
    ],
    ['SELECT cc.read_job_publications', () => [{ result: elements }]],
    ['SELECT cc.complete_job_publications', () => [{ result: 1 }]],
  ]);

const element = (overrides = {}) => ({
  publicationId: 1,
  jobId: JOB,
  displayId: DISPLAY,
  requestedBy: REQUESTER,
  revision: 3,
  statusChanged: false,
  deviceIds: [],
  removedIds: [],
  batch: null,
  batchCount: null,
  ...overrides,
});

test('the relay increments once per row with devices and publishes one job-changed per job', async () => {
  const database = relayDatabase([
    element({ publicationId: 1 }),
    element({ publicationId: 2 }),
    element({
      publicationId: 3,
      deviceIds: ['device-1'],
      removedIds: ['device-2'],
      batch: 0,
      batchCount: 2,
    }),
  ]);
  const cache = cacheOf();
  const service = serviceOf({
    database,
    cache,
    orchestration: orchestrationOf(),
  });
  assert.equal(await service.relay(), true);
  assert.deepEqual(
    cache.calls
      .filter((call) => call.name === 'increment')
      .map((call) => call.values),
    [[`cc:query-gen:device:${CUSTOMER}`]],
  );
  const published = cache.calls
    .filter((call) => call.name === 'publish')
    .map((call) => [call.values[0], JSON.parse(call.values[1])]);
  assert.equal(published.length, 2);
  const entity = published.find(([channel]) =>
    channel.includes('entity-events'),
  );
  assert.deepEqual(entity[1], {
    type: 'entity-batch',
    jobId: JOB,
    entityType: 'device',
    batch: 0,
    batchCount: 2,
    deviceIds: ['device-1'],
    removedIds: ['device-2'],
  });
  const job = published.find(([channel]) => channel.includes('job-events'));
  assert.deepEqual(job[1], {
    type: 'job-changed',
    jobId: JOB,
    displayId: DISPLAY,
    revision: 3,
    requestedBy: REQUESTER,
  });
  const completed = database.calls.find((call) =>
    call.text.includes('cc.complete_job_publications'),
  );
  assert.deepEqual(JSON.parse(completed.values[1]), [1, 2, 3]);
});

test('a Redis failure keeps the relay rows for the next run', async () => {
  const database = relayDatabase([element({ revision: 3 })]);
  const cache = cacheOf({
    publish: async () => {
      throw new Error('redis unavailable');
    },
  });
  const service = serviceOf({
    database,
    cache,
    orchestration: orchestrationOf(),
  });
  await service.relay();
  assert.ok(
    !database.calls.some((call) =>
      call.text.includes('cc.complete_job_publications'),
    ),
  );
});

test('an unavailable database makes the relay wait for the next run', async () => {
  const database = {
    calls: [],
    connection: {
      query: async () => {
        throw new Error('database unavailable');
      },
    },
  };
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
  });
  assert.equal(await service.relay(), true);
});

test('one relay run executes at a time', async () => {
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const database = databaseOf([
    [
      'SELECT DISTINCT customer_id FROM cc.job_publications',
      async () => {
        await blocked;
        return [];
      },
    ],
  ]);
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
  });
  const first = service.relay();
  assert.equal(await service.relay(), false);
  release();
  assert.equal(await first, true);
});

test('a terminal job-changed runs one dispatch pass and the admission, and another status runs no admission', async () => {
  const database = databaseOf([
    ['SELECT 1 FROM cc.jobs j WHERE', () => [{ '?column?': 1 }]],
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    ['SELECT cc.admit_device_update_job', () => [{ result: null }]],
    ['SELECT p.publication_id,p.job_id', () => []],
    ['SELECT cc.reserve_job_batches', () => [{ result: [] }]],
  ]);
  const cache = cacheOf();
  const service = serviceOf({
    database,
    cache,
    orchestration: orchestrationOf(),
    ...batchDependencies(),
  });
  await service.changed(CUSTOMER, JOB);
  // The event runs the dispatch pass, then the admission sees the freed write slot.
  const statements = database.calls.map((call) => call.text);
  const dispatch = statements.findIndex((text) =>
    text.includes('cc.reserve_job_batches'),
  );
  const admission = statements.findIndex((text) =>
    text.includes('cc.admit_device_update_job'),
  );
  assert.ok(dispatch >= 0, 'The event ran the dispatch pass.');
  assert.ok(admission > dispatch, 'The admission follows the dispatch pass.');
  assert.equal(
    statements.filter((text) => text.includes('cc.admit_device_update_job'))
      .length,
    1,
  );
  // No hold command runs.
  assert.deepEqual(cache.calls, []);
  const changedQuery = database.calls.find((call) =>
    call.text.includes('SELECT 1 FROM cc.jobs j WHERE'),
  );
  assert.ok(changedQuery.text.includes("'user-schema-change'"));
  assert.deepEqual(changedQuery.values, [CUSTOMER, JOB]);

  // A job that keeps its write slot changes nothing.
  const idle = databaseOf([
    ['SELECT 1 FROM cc.jobs j WHERE', () => []],
    ['SELECT cc.reserve_job_batches', () => [{ result: [] }]],
  ]);
  const idleOrchestration = orchestrationOf();
  await serviceOf({
    database: idle,
    cache: cacheOf(),
    orchestration: idleOrchestration,
    ...batchDependencies(),
  }).changed(CUSTOMER, JOB);
  assert.equal(
    idle.calls.some((call) => call.text.includes('cc.admit_device_update_job')),
    false,
  );
  assert.deepEqual(idleOrchestration.calls, []);
});

/** Reject when a promise outlasts `ms`, so a lock regression fails the test and never hangs it. */
const within = async (promise, ms, message) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

test('a slow tick never delays the relay', async () => {
  let finishStart;
  const starting = new Promise((resolve) => {
    finishStart = resolve;
  });
  let enterStart;
  const entered = new Promise((resolve) => {
    enterStart = resolve;
  });
  // One instance serves both calls, so the tick and the relay share the admission lock.
  const database = tickDatabase(
    { schemaStarts: [admitted({ kind: 'user-schema-change' })] },
    [
      [
        'SELECT DISTINCT customer_id FROM cc.job_publications',
        () => [{ customer_id: CUSTOMER }],
      ],
      ['SELECT cc.read_job_publications', () => [{ result: [element()] }]],
    ],
  );
  const orchestration = orchestrationOf({
    startUserSchemaChange: async () => {
      enterStart();
      await starting;
      return 'execution-1';
    },
  });
  const cache = cacheOf();
  const service = serviceOf({
    database,
    cache,
    orchestration,
    ...batchDependencies(),
  });
  const tick = service.tick();
  try {
    // The held category start owns the lock until it is released, and the relay shares no lock
    // with it, so the relay completes while the start waits.
    await within(entered, 2000, 'The tick reached the held category start.');
    assert.equal(
      await within(
        service.relay(),
        2000,
        'The relay waited for the tick lock.',
      ),
      true,
    );
    assert.ok(cache.calls.some((call) => call.name === 'publish'));
  } finally {
    // Release the start and let the tick finish, so a failed assertion leaks no pending work.
    finishStart();
    await within(tick, 2000, 'The tick finished after the start was released.');
  }
});

test('the tick expires the job detail rows once, after the customer work', async () => {
  const database = tickDatabase();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
    ...batchDependencies(),
  });
  await service.tick();
  const expired = database.calls.filter((call) =>
    call.text.includes('cc.expire_job_details'),
  );
  // One pass covers every customer, so a tick with two customers still calls once.
  assert.equal(expired.length, 1);
  const lastBatchStep = database.calls.findLastIndex((call) =>
    call.text.includes('cc.start_job_batch_polls'),
  );
  assert.ok(database.calls.indexOf(expired[0]) > lastBatchStep);
});

test('a failed expiry pass leaves the customer work done for the next tick', async () => {
  const database = tickDatabase({
    expire: () => {
      throw new Error('job detail expiry unavailable');
    },
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
    ...batchDependencies(),
  });
  await service.tick();
  // The failed step does not undo the dispatch pass of the same tick.
  assert.ok(
    database.calls.some((call) => call.text.includes('cc.reserve_job_batches')),
  );
});

test('the tick starts one batch poll flow for each due batch after the dispatch pass', async () => {
  const attempt = '77777777-7777-4777-8777-777777777777';
  const correlation = '88888888-8888-4888-8888-888888888888';
  const database = tickDatabase({
    batchPolls: [
      {
        customerId: CUSTOMER,
        jobId: JOB,
        batch: 3,
        pollAttempt: attempt,
        correlationId: correlation,
      },
    ],
  });
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
    ...batchDependencies(),
  });
  await service.tick();
  const started = orchestration.calls.filter(
    (call) => call.name === 'startJobBatchPoll',
  );
  assert.deepEqual(
    started.map((call) => call.input),
    [
      {
        customerId: CUSTOMER,
        jobId: JOB,
        batch: 3,
        leaseId: attempt,
        correlationId: correlation,
      },
    ],
  );
  const dispatchAt = database.calls.findIndex((call) =>
    call.text.includes('cc.reserve_job_batches'),
  );
  const pollAt = database.calls.findIndex((call) =>
    call.text.includes('cc.start_job_batch_polls'),
  );
  assert.ok(dispatchAt >= 0, 'The tick ran the dispatch pass.');
  assert.ok(
    pollAt > dispatchAt,
    'The batch poll starts after the dispatcher pass.',
  );
});

test('a failed batch poll start leaves the lease to lapse and starts the rest', async () => {
  const database = tickDatabase({
    batchPolls: [
      {
        customerId: CUSTOMER,
        jobId: JOB,
        batch: 0,
        pollAttempt: LEASE,
        correlationId: CORRELATION,
      },
      {
        customerId: CUSTOMER,
        jobId: OTHER_JOB,
        batch: 1,
        pollAttempt: LEASE,
        correlationId: CORRELATION,
      },
      // A row without an attempt names no lease, so it starts no flow.
      {
        customerId: CUSTOMER,
        jobId: JOB,
        batch: 2,
        pollAttempt: '',
        correlationId: CORRELATION,
      },
    ],
  });
  const orchestration = orchestrationOf({
    startJobBatchPoll: async (input) => {
      if (input.jobId === JOB) throw new Error('kestra unavailable');
      return 'batch-poll-execution-2';
    },
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
    ...batchDependencies(),
  });
  await service.tick();
  const started = orchestration.calls.filter(
    (call) => call.name === 'startJobBatchPoll',
  );
  assert.deepEqual(
    started.map((call) => call.input.batch),
    [0, 1],
    'The failed start stops no sibling row, and the row without an attempt starts no flow.',
  );
});

test('the customers read names the awaiting-devices status', async () => {
  const database = tickDatabase();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
  });
  await service.customers();
  assert.match(database.calls[0].text, /awaiting-devices/);
});

/** The closing batch of one fan-out job, as `cc.recover_job_batches` answers it. */
const closingBatchOf = (overrides = {}) => ({
  customerId: CUSTOMER,
  jobId: JOB,
  displayId: DISPLAY,
  kind: 'device-update',
  batch: 0,
  itemCount: 2,
  closeReason: 'finished',
  inputArtifactId: 'batch-input-0',
  resultArtifactId: 'batch-result-2',
  resultVersion: 2,
  ...overrides,
});

/** The two files of one closed batch. The second item waits in `sending`. */
const closingFiles = () => ({
  'batch-input-0': {
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    items: [1, 2].map((operationNumber) => ({
      operationNumber,
      entityId: `device-${operationNumber}`,
      serialNumber: `S-device-${operationNumber}`,
      orgUnitPath: '/Schools/A',
      fields: [
        {
          field: 'annotatedLocation',
          baselineValue: null,
          requestedValue: 'Room 12',
        },
      ],
    })),
  },
  'batch-result-2': {
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    attemptId: '77777777-7777-4777-8777-777777777777',
    version: 2,
    sending: ['2'],
    items: [1, 2].map((operationNumber) => ({
      operationNumber,
      outcome: 'pending',
      reason: null,
      googleStatus: null,
      googleReason: null,
      quotaRetries: 0,
      transientRetries: 0,
      observedAt: null,
      verifiedBy: null,
      fields: [],
      commandId: null,
      commandState: null,
      commandExpiresAt: null,
      commandExecutedAt: null,
      pollAfter: null,
      pollDeadlineAt: null,
    })),
  },
});

/** The storage and transaction of one closing write. */
const closingDependencies = (files) => ({
  storage: {
    async openRead(artifactId) {
      const text = JSON.stringify(files[artifactId]);
      return (async function* () {
        yield Buffer.from(text);
      })();
    },
    async storeJsonStreamWithin() {
      return {
        artifactId: 'staged-1',
        attemptId: '88888888-8888-4888-8888-888888888888',
        sizeBytes: 1,
        sha256: 'a'.repeat(64),
      };
    },
    async discardStaged() {
      return true;
    },
  },
  transaction: async (run) =>
    run({
      async query() {
        return { rows: [{ result: { outcome: 'closed' } }] };
      },
    }),
});

/** One tick whose closing write ends one batch with the given batch row answer. */
const closingTick = (batchRow, claim = { outcome: 'claimed' }) =>
  databaseOf([
    [
      'SELECT DISTINCT j.customer_id FROM cc.jobs j',
      () => [{ customer_id: CUSTOMER }],
    ],
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    ['SELECT cc.recover_device_file_jobs', () => [{ result: { failed: [] } }]],
    [
      'SELECT cc.recover_user_schema_change_jobs',
      () => [{ result: { starts: [] } }],
    ],
    [
      'SELECT cc.recover_user_attribute_jobs',
      () => [{ result: { starts: [] } }],
    ],
    ['SELECT cc.admit_device_update_job', () => []],
    ['SELECT p.publication_id,p.job_id', () => []],
    ['SELECT cc.recover_job_batches', () => [{ result: [closingBatchOf()] }]],
    ['SELECT cc.close_job_batch', () => [{ result: { outcome: 'closed' } }]],
    ['SELECT j.kind,b.result_version,b.unknown', () => [batchRow]],
    ['SELECT cc.claim_job_batch_verification', () => [{ result: claim }]],
    ['SELECT cc.reserve_job_batches', () => [{ result: [] }]],
    ['SELECT cc.start_job_batch_polls', () => [{ result: [] }]],
    ['SELECT cc.expire_job_details()', () => [{ result: 0 }]],
  ]);

test('a closing write with an unknown item starts one `all` reconcile of the batch', async () => {
  const database = closingTick({
    kind: 'device-update',
    result_version: 2,
    unknown: 1,
  });
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
    ...closingDependencies(closingFiles()),
  });
  await service.tick();
  const started = orchestration.calls.filter(
    (call) => call.name === 'startDeviceUpdateReconcile',
  );
  assert.equal(started.length, 1);
  assert.equal(started[0].input.customerId, CUSTOMER);
  assert.equal(started[0].input.jobId, JOB);
  assert.equal(started[0].input.operationNumber, 'all');
  assert.equal(started[0].input.batch, 0);
  assert.match(
    started[0].input.verifyAttempt,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.match(
    started[0].input.correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  // The claim holds the batch row version and the attempt of the started flow.
  const claim = database.calls.find((call) =>
    call.text.includes('cc.claim_job_batch_verification'),
  );
  assert.equal(claim.values[0], CUSTOMER);
  assert.equal(claim.values[1], JOB);
  assert.equal(claim.values[2], 0);
  assert.equal(claim.values[3], 2);
  assert.equal(claim.values[4], started[0].input.verifyAttempt);
});

test('a closing write of the one import job starts its one `all` reconcile', async () => {
  // The import job holds field and status items, so one `all` reconcile covers every operation
  // (IMP-2 addendum section 14 E6).
  const database = closingTick({
    kind: 'device-import-apply',
    result_version: 3,
    unknown: 2,
  });
  const orchestration = orchestrationOf();
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
    ...closingDependencies(closingFiles()),
  });
  await service.tick();
  const started = orchestration.calls.filter(
    (call) => call.name === 'startDeviceUpdateReconcile',
  );
  assert.equal(started.length, 1);
  assert.equal(started[0].input.jobId, JOB);
  assert.equal(started[0].input.operationNumber, 'all');
});

test('a closing write starts no reconcile without an unknown item, for a command, or when held', async () => {
  for (const [batchRow, claim] of [
    [{ kind: 'device-update', result_version: 2, unknown: 0 }, undefined],
    [{ kind: 'device-command', result_version: 2, unknown: 1 }, undefined],
    [
      { kind: 'device-status', result_version: 2, unknown: 1 },
      { outcome: 'held' },
    ],
  ]) {
    const database = closingTick(batchRow, claim);
    const orchestration = orchestrationOf();
    const service = serviceOf({
      database,
      cache: cacheOf(),
      orchestration,
      ...closingDependencies(closingFiles()),
    });
    await service.tick();
    assert.equal(
      orchestration.calls.filter(
        (call) => call.name === 'startDeviceUpdateReconcile',
      ).length,
      0,
      `no reconcile for ${JSON.stringify(batchRow)} and ${JSON.stringify(claim)}`,
    );
  }
});

test('a failed reconcile start after a closing write stops no later step', async () => {
  const database = closingTick({
    kind: 'device-status',
    result_version: 2,
    unknown: 1,
  });
  const orchestration = orchestrationOf({
    startDeviceUpdateReconcile: async () => {
      throw new Error('kestra unavailable');
    },
  });
  const service = serviceOf({
    database,
    cache: cacheOf(),
    orchestration,
    ...closingDependencies(closingFiles()),
  });
  await service.tick();
  // The failure is not retried, and the dispatcher and poll passes still run.
  assert.ok(
    database.calls.some((call) => call.text.includes('cc.reserve_job_batches')),
  );
  assert.ok(
    database.calls.some((call) =>
      call.text.includes('cc.start_job_batch_polls'),
    ),
  );
});
