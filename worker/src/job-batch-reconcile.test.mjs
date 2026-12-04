import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { entityKey, queryGenerationKey } from '@campus/application-contracts';
import { DeviceSyncError } from './device-sync.ts';
import { JobBatchReconcile } from './job-batch-reconcile.ts';

/**
 * The batch reconcile test with doubles: a fake database, a fake artifact store, a fake entity
 * cache, a fake Google reader, and a fake timer. The test observes the target selection, the
 * read-back call, the settlements, the published version, and the publication event.
 */

const customerId = 'C0123456';
const jobId = randomUUID();
const batch = 0;
const verifyAttempt = randomUUID();
const correlationId = randomUUID();
const inputArtifactId = 'batch-input-0';
const base = Date.parse('2026-12-01T00:00:00.000Z');
const at = (milliseconds) => new Date(base + milliseconds).toISOString();

const settings = {
  batchConcurrency: 4,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
};

/** The seven keys of the batch reconcile body. */
function bodyOf(operationNumber = 'all') {
  return {
    executionId: 'execution-1',
    customerId,
    jobId,
    batch,
    operationNumber,
    verifyAttempt,
    correlationId,
  };
}

/** One item of a batch input file. */
function inputItem(operationNumber, entityId, extra = {}) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [
      {
        field: 'annotatedLocation',
        baselineValue: null,
        requestedValue: 'Room 12',
      },
    ],
    ...extra,
  };
}

/** One status item of a batch input file. */
function statusItem(operationNumber, entityId, requestedValue) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [],
    baselineValue: 'ACTIVE',
    requestedValue,
  };
}

/** One settled item of a result version. */
function resultItem(operationNumber, outcome, extra = {}) {
  return {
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
    commandId: null,
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    pollAfter: null,
    pollDeadlineAt: null,
    ...extra,
  };
}

/** One device observation of a read-back GET. */
function observation(deviceId, extra = {}) {
  return {
    deviceId,
    serialNumber: `S-${deviceId}`,
    model: 'Chromebook',
    assetTag: null,
    orgUnitPath: '/School A',
    lastContact: null,
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    ...extra,
  };
}

/** A database double. Each statement matches one route and records every call. */
function databaseOf(routes) {
  const calls = [];
  const query = async (text, values = []) => {
    calls.push({ text, values });
    for (const [matches, answer] of routes) {
      if (text.includes(matches)) {
        const rows = await answer(values, text);
        return { rows: rows ?? [] };
      }
    }
    throw new Error(`Unexpected statement: ${text}`);
  };
  return {
    calls,
    query,
    async transaction(run) {
      return run({ query });
    },
  };
}

/** An artifact store double. */
function storeOf(documents) {
  const files = new Map(Object.entries(documents));
  const staged = [];
  const discarded = [];
  return {
    staged,
    discarded,
    document: (index = 0) => JSON.parse(staged[index].bytes.toString('utf8')),
    async openRead(artifactId) {
      if (!files.has(artifactId))
        throw new Error(`The artifact ${artifactId} is missing.`);
      const text = JSON.stringify(files.get(artifactId));
      return (async function* () {
        yield Buffer.from(text);
      })();
    },
    async stageStreamWithin(_client, _manifest, source) {
      const chunks = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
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
}

/** An entity cache double. */
function cacheOf() {
  const events = [];
  const removed = [];
  const increments = [];
  return {
    events,
    removed,
    increments,
    async remove(keys) {
      removed.push(...keys);
    },
    async increment(key) {
      increments.push(key);
    },
    async publish(channel, message) {
      events.push({ channel, message: JSON.parse(message) });
    },
  };
}

/** A cipher double. `broken` refuses every open. */
function cipherOf({ broken = false } = {}) {
  return {
    open: () => {
      if (broken) throw new Error('The credential does not open.');
      return { serviceAccount: {}, subject: 'admin@example.org' };
    },
  };
}

/** A timer double. The test fires the interval handler when it wants one renewal. */
function timersOf() {
  const handlers = [];
  const requests = [];
  return {
    handlers,
    requests,
    setInterval(handler, milliseconds) {
      handlers.push(handler);
      requests.push(milliseconds);
      return handlers.length;
    },
    clearInterval() {
      // The run clears the renewal timer; the double holds no timer to clear.
    },
    /** Fire every handler once and let its promise chain settle. */
    async fire() {
      for (const handler of handlers) handler();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/** A promise that one test settles by hand. */
function deferredOf() {
  let resolve;
  let reject;
  const promise = new Promise((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A ready answer of `cc.read_job_batch_verification`. */
function ready(resultVersion, extra = {}) {
  return {
    outcome: 'ready',
    kind: 'device-update',
    action: 'annotated-location',
    generation: 1,
    credentialId: 'conn',
    envelope: { format: 1 },
    hasCredential: true,
    delegatedSubject: 'admin@example.org',
    inputArtifactId,
    resultArtifactId: `batch-result-${resultVersion}`,
    resultVersion,
    settings,
    verifyLeaseExpiresAt: new Date(base + 120_000).toISOString(),
    ...extra,
  };
}

/** A result version fixture. */
function resultFile(version, items) {
  return {
    schemaVersion: 1,
    jobId,
    batch,
    attemptId: randomUUID(),
    version,
    sending: [],
    items,
  };
}

/** One publication element of a publish answer. */
function publication(extra = {}) {
  return {
    publicationId: 7,
    jobId,
    displayId: 'JOB-0001',
    requestedBy: randomUUID(),
    revision: 3,
    statusChanged: false,
    deviceIds: ['device-1'],
    removedIds: [],
    batch,
    batchCount: 2,
    ...extra,
  };
}

/** The default database routes: the verification read, the renewal, the clock, and the publish. */
function routesOf({
  run,
  publish,
  renew = { outcome: 'renewed', leaseExpiresAt: at(120_000) },
}) {
  return [
    ['SELECT cc.read_job_batch_verification', () => [{ result: run }]],
    ['SELECT cc.renew_job_batch_verification', () => [{ result: renew }]],
    ['SELECT clock_timestamp', () => [{ result: new Date(base) }]],
    [
      'SELECT cc.publish_job_batch_reconcile',
      () =>
        publish ?? [
          {
            result: {
              outcome: 'published',
              version: 3,
              batchStatus: 'settled',
              publication: publication(),
            },
          },
        ],
    ],
    [
      'SELECT cc.complete_job_publications',
      () => [{ result: { completed: 1 } }],
    ],
  ];
}

/** One reconcile over the doubles. */
function reconcileOf({ run, store, reader, routes, cache, cipher, timers }) {
  const database = databaseOf(routes ?? routesOf({ run }));
  const sharedCache = cache ?? cacheOf();
  const sharedTimers = timers ?? timersOf();
  return {
    database,
    cache: sharedCache,
    timers: sharedTimers,
    reconcile: new JobBatchReconcile(
      database,
      cipher ?? cipherOf(),
      store,
      sharedCache,
      reader,
      { timers: sharedTimers },
    ),
  };
}

test('`all` reads every unknown item back and publishes the settled version', async () => {
  const current = resultFile(2, [
    resultItem(1, 'unknown', { reason: 'verification-failed' }),
    resultItem(2, 'unknown', { reason: 'verification-failed' }),
    resultItem(3, 'succeeded', { verifiedBy: 'write-response' }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [
        inputItem(1, 'device-1'),
        inputItem(2, 'device-2'),
        inputItem(3, 'device-3'),
      ],
    },
    'batch-result-2': current,
  });
  const calls = [];
  const reader = {
    async deviceStates(_credential, customer, ids, _signal, options) {
      calls.push({ customer, ids, options });
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { annotatedLocation: 'Room 12' }),
        },
        {
          deviceId: 'device-2',
          status: 'found',
          device: observation('device-2', { annotatedLocation: 'Room 99' }),
        },
      ];
    },
  };
  const cache = cacheOf();
  const timers = timersOf();
  const { reconcile, database } = reconcileOf({
    run: ready(2),
    store,
    reader,
    cache,
    timers,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 2, settled: 2 });
  // The GET names the two unknown items and the settings of the read answer.
  assert.deepEqual(calls[0].ids, ['device-1', 'device-2']);
  assert.equal(calls[0].customer, customerId);
  assert.deepEqual(calls[0].options, {
    batchSize: 250,
    quotaTimeLimitMs: 900_000,
    maxDelayMs: 60_000,
  });
  const document = store.document();
  assert.equal(document.version, 3);
  assert.equal(document.attemptId, verifyAttempt);
  assert.deepEqual(document.sending, []);
  assert.deepEqual(
    document.items.map((item) => [
      item.operationNumber,
      item.outcome,
      item.reason,
    ]),
    [
      [1, 'succeeded', null],
      [2, 'failed', 'value-differs'],
      [3, 'succeeded', null],
    ],
  );
  assert.equal(document.items[0].verifiedBy, 'read-back');
  assert.deepEqual(document.items[0].fields, [
    { field: 'annotatedLocation', observedValue: 'Room 12' },
  ]);
  const publish = database.calls.find((call) =>
    call.text.includes('cc.publish_job_batch_reconcile'),
  );
  assert.equal(publish.values[3], verifyAttempt);
  assert.equal(publish.values[4], 3);
  assert.deepEqual(JSON.parse(publish.values[6]), {
    succeeded: 2,
    failed: 1,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 0,
  });
  assert.deepEqual(JSON.parse(publish.values[7]), [
    {
      operationNumber: 1,
      deviceId: 'device-1',
      source: 'read-back',
      observedAt: at(0),
      values: { annotatedLocation: 'Room 12' },
    },
    {
      operationNumber: 2,
      deviceId: 'device-2',
      source: 'read-back',
      observedAt: at(0),
      values: { annotatedLocation: 'Room 99' },
    },
  ]);
  // The publication of the top-level answer drives the event and the completion.
  assert.deepEqual(cache.increments, [
    queryGenerationKey('device', customerId),
  ]);
  assert.equal(cache.events[0].channel, `cc:entity-events:${customerId}`);
  assert.deepEqual(cache.events[0].message, {
    type: 'entity-batch',
    jobId,
    entityType: 'device',
    batch,
    batchCount: 2,
    deviceIds: ['device-1'],
    removedIds: [],
  });
  assert.equal(cache.events[1].message.type, 'job-changed');
  const complete = database.calls.find((call) =>
    call.text.includes('cc.complete_job_publications'),
  );
  assert.deepEqual(complete.values, [customerId, '[7]']);
});

test('a named operation reads one item and leaves the other unknown', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1'), inputItem(2, 'device-2')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
      resultItem(2, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const calls = [];
  const reader = {
    async deviceStates(_credential, _customer, ids) {
      calls.push(ids);
      return [
        {
          deviceId: 'device-2',
          status: 'found',
          device: observation('device-2', { annotatedLocation: 'Room 12' }),
        },
      ];
    },
  };
  const { reconcile, database } = reconcileOf({
    run: ready(1),
    store,
    reader,
  });
  const answer = await reconcile.run(bodyOf(2), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
  assert.deepEqual(calls, [['device-2']]);
  const document = store.document();
  assert.equal(document.items[0].outcome, 'unknown');
  assert.equal(document.items[1].outcome, 'succeeded');
  const publish = database.calls.find((call) =>
    call.text.includes('cc.publish_job_batch_reconcile'),
  );
  assert.deepEqual(
    JSON.parse(publish.values[7]).map((e) => e.operationNumber),
    [2],
  );
});

test('a numeric string operation number and an `all` request both parse', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { annotatedLocation: 'Room 12' }),
        },
      ];
    },
  };
  const { reconcile } = reconcileOf({ run: ready(1), store, reader });
  const answer = await reconcile.run(
    { ...bodyOf('1'), executionId: 'execution-2' },
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
});

test('a missing device gives failed `not-found` and a removal element', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1'), inputItem(2, 'device-2')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
      resultItem(2, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const failure = {
    kind: 'invalid-response',
    status: 0,
    reason: 'missing-part',
    attempts: { quota: 0, transient: 0 },
    body: null,
  };
  const reader = {
    async deviceStates() {
      return [
        { deviceId: 'device-1', status: 'missing' },
        { deviceId: 'device-2', status: 'failed', failure },
      ];
    },
  };
  const { reconcile, database } = reconcileOf({ run: ready(1), store, reader });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 2, settled: 1 });
  const document = store.document();
  assert.equal(document.items[0].outcome, 'failed');
  assert.equal(document.items[0].reason, 'not-found');
  assert.equal(document.items[0].googleStatus, 404);
  assert.equal(document.items[1].outcome, 'unknown');
  assert.equal(document.items[1].reason, 'verification-failed');
  const publish = database.calls.find((call) =>
    call.text.includes('cc.publish_job_batch_reconcile'),
  );
  assert.deepEqual(JSON.parse(publish.values[7]), [
    {
      operationNumber: 1,
      deviceId: 'device-1',
      source: 'read-back',
      observedAt: at(0),
      removed: true,
    },
  ]);
});

test('a status item compares the status of its action', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [
        statusItem(1, 'device-1', 'DISABLED'),
        statusItem(2, 'device-2', 'DISABLED'),
      ],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
      resultItem(2, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { status: 'DISABLED' }),
        },
        {
          deviceId: 'device-2',
          status: 'found',
          device: observation('device-2', { status: 'ACTIVE' }),
        },
      ];
    },
  };
  const { reconcile, database } = reconcileOf({
    run: ready(1, { kind: 'device-status' }),
    store,
    reader,
  });
  await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  const document = store.document();
  assert.deepEqual(
    document.items.map((item) => item.outcome),
    ['succeeded', 'failed'],
  );
  const publish = database.calls.find((call) =>
    call.text.includes('cc.publish_job_batch_reconcile'),
  );
  assert.deepEqual(
    JSON.parse(publish.values[7]).map((element) => element.values),
    [{ status: 'DISABLED' }, { status: 'ACTIVE' }],
  );
});

test('a superseded read publishes nothing', async () => {
  const store = storeOf({});
  const reader = {
    async deviceStates() {
      assert.fail('A superseded read must not send a GET.');
    },
  };
  const cache = cacheOf();
  const { reconcile, database } = reconcileOf({
    run: { outcome: 'superseded' },
    store,
    reader,
    cache,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'superseded' });
  assert.equal(store.staged.length, 0);
  assert.equal(cache.events.length, 0);
  assert.equal(
    database.calls.some((call) => call.text.includes('publish_job_batch')),
    false,
  );
});

test('a version other than the one that the read answers publishes nothing', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-2': resultFile(3, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      assert.fail('A moved version must not send a GET.');
    },
  };
  const { reconcile } = reconcileOf({ run: ready(2), store, reader });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'version-changed' });
  assert.equal(store.staged.length, 0);
});

test('a fenced renewal aborts the call and publishes nothing', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const timers = timersOf();
  const reader = {
    async deviceStates() {
      await timers.fire();
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { annotatedLocation: 'Room 12' }),
        },
      ];
    },
  };
  const cache = cacheOf();
  const { reconcile, database } = reconcileOf({
    run: ready(1),
    store,
    reader,
    cache,
    timers,
    routes: routesOf({
      run: ready(1),
      renew: { outcome: 'fenced' },
    }),
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.equal(store.staged.length, 0);
  assert.equal(cache.events.length, 0);
  assert.equal(
    database.calls.some((call) => call.text.includes('publish_job_batch')),
    false,
  );
});

/**
 * A reader whose GET starts one renewal and answers its observation first. The renewal route waits
 * on a gate that opens after the final GET has settled the item, so the renewal lands while the run
 * drains it. `renewAnswer` is the renewal result, or an Error that the statement throws.
 */
function heldRenewalOf(renewAnswer) {
  const gate = deferredOf();
  const timers = timersOf();
  let publishCalls = 0;
  const routes = [
    ['SELECT cc.read_job_batch_verification', () => [{ result: ready(1) }]],
    [
      'SELECT cc.renew_job_batch_verification',
      async () => {
        await gate.promise;
        if (renewAnswer instanceof Error) throw renewAnswer;
        return [{ result: renewAnswer }];
      },
    ],
    ['SELECT clock_timestamp', () => [{ result: new Date(base) }]],
    [
      'SELECT cc.publish_job_batch_reconcile',
      () => {
        publishCalls += 1;
        return [
          {
            result: {
              outcome: 'published',
              version: 2,
              publication: publication(),
            },
          },
        ];
      },
    ],
    [
      'SELECT cc.complete_job_publications',
      () => [{ result: { completed: 1 } }],
    ],
  ];
  const reader = {
    async deviceStates() {
      timers.handlers[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Open the gate on the next turn, after this GET returned and the item settled.
      setTimeout(() => gate.resolve(), 0);
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { annotatedLocation: 'Room 12' }),
        },
      ];
    },
  };
  return { routes, reader, timers, publishCalls: () => publishCalls };
}

/** One unknown item, its input, and its current result version. */
function oneUnknownStore() {
  return storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
}

test('a renewal that answers fenced after the final GET publishes nothing', async () => {
  const store = oneUnknownStore();
  const held = heldRenewalOf({ outcome: 'fenced' });
  const cache = cacheOf();
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader: held.reader,
    cache,
    timers: held.timers,
    routes: held.routes,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.equal(store.staged.length, 0);
  assert.equal(store.discarded.length, 0);
  assert.equal(held.publishCalls(), 0);
  assert.equal(cache.events.length, 0);
  assert.deepEqual(held.timers.requests, [30_000]);
});

test('a renewal that fails after the final GET publishes nothing', async () => {
  const store = oneUnknownStore();
  const held = heldRenewalOf(new Error('the renewal statement failed'));
  const cache = cacheOf();
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader: held.reader,
    cache,
    timers: held.timers,
    routes: held.routes,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.equal(store.staged.length, 0);
  assert.equal(store.discarded.length, 0);
  assert.equal(held.publishCalls(), 0);
  assert.equal(cache.events.length, 0);
  assert.deepEqual(held.timers.requests, [30_000]);
});

test('a renewal that finishes after the final GET still publishes the settled version', async () => {
  const store = oneUnknownStore();
  const held = heldRenewalOf({
    outcome: 'renewed',
    leaseExpiresAt: at(150_000),
  });
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader: held.reader,
    timers: held.timers,
    routes: held.routes,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
  assert.equal(store.staged.length, 1);
  assert.equal(held.publishCalls(), 1);
  assert.deepEqual(held.timers.requests, [30_000]);
});

test('a rejected publish discards the staged version and answers attempt-fenced', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', { annotatedLocation: 'Room 12' }),
        },
      ];
    },
  };
  const cache = cacheOf();
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader,
    cache,
    routes: routesOf({
      run: ready(1),
      publish: [{ result: { outcome: 'rejected', reason: 'lease-expired' } }],
    }),
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.equal(store.staged.length, 1);
  assert.equal(store.discarded.length, 1);
  assert.equal(cache.events.length, 0);
});

test('a batch without an unknown item publishes nothing', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'succeeded', { verifiedBy: 'write-response' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      assert.fail('A settled batch must not send a GET.');
    },
  };
  const { reconcile } = reconcileOf({ run: ready(1), store, reader });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, {
    outcome: 'nothing-to-do',
    verified: 0,
    settled: 0,
  });
  assert.equal(store.staged.length, 0);
});

test('a credential that does not open keeps every target unknown and publishes it', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1'), inputItem(2, 'device-2')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
      resultItem(2, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      assert.fail('A closed credential must not send a GET.');
    },
  };
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader,
    cipher: cipherOf({ broken: true }),
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 2, settled: 0 });
  const document = store.document();
  assert.deepEqual(
    document.items.map((item) => [item.outcome, item.reason]),
    [
      ['unknown', 'verification-failed'],
      ['unknown', 'verification-failed'],
    ],
  );
});

test('a malformed result document answers store-unavailable and publishes nothing', async () => {
  const store = storeOf({});
  store.openRead = async (artifactId) =>
    (async function* () {
      yield Buffer.from(
        artifactId === inputArtifactId ? '{"schemaVersion":1' : '{}',
      );
    })();
  const reader = {
    async deviceStates() {
      assert.fail('A malformed document must not send a GET.');
    },
  };
  const { reconcile } = reconcileOf({ run: ready(1), store, reader });
  await assert.rejects(
    () => reconcile.run(bodyOf('all'), AbortSignal.timeout(5000)),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
  assert.equal(store.staged.length, 0);
});

test('the request refuses a missing batch and an unknown key', async () => {
  const store = storeOf({});
  const reader = {};
  const { reconcile } = reconcileOf({ run: ready(1), store, reader });
  for (const body of [
    { ...bodyOf('all'), batch: undefined },
    { ...bodyOf('all'), extra: true },
    { ...bodyOf('all'), verifyAttempt: 'not-a-uuid' },
  ]) {
    await assert.rejects(() => reconcile.run(body, AbortSignal.timeout(5000)));
  }
  assert.equal(store.staged.length, 0);
});

test('the entity key of a removal names the device of this customer', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [inputItem(1, 'device-1')],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'verification-failed' }),
    ]),
  });
  const reader = {
    async deviceStates() {
      return [{ deviceId: 'device-1', status: 'missing' }];
    },
  };
  const cache = cacheOf();
  const { reconcile } = reconcileOf({
    run: ready(1),
    store,
    reader,
    cache,
    routes: routesOf({
      run: ready(1),
      publish: [
        {
          result: {
            outcome: 'published',
            version: 2,
            publication: publication({
              deviceIds: [],
              removedIds: ['device-1'],
            }),
          },
        },
      ],
    }),
  });
  await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(cache.removed, [
    entityKey('device', customerId, 'device-1'),
  ]);
  assert.equal(cache.events[0].message.removedIds[0], 'device-1');
});

test('an import batch settles a field item and a status item of one device on one read', async () => {
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [
        inputItem(1, 'device-1'),
        {
          operationNumber: 2,
          entityId: 'device-1',
          serialNumber: 'S-device-1',
          orgUnitPath: '/School A',
          fields: [],
          baselineValue: 'ACTIVE',
          statusAction: 'disable',
        },
      ],
    },
    'batch-result-1': resultFile(1, [
      resultItem(1, 'unknown', { reason: 'interrupted' }),
      resultItem(2, 'unknown', { reason: 'interrupted' }),
    ]),
  });
  const calls = [];
  const reader = {
    async deviceStates(_credential, customer, ids, _signal, options) {
      calls.push({ customer, ids, options });
      return [
        {
          deviceId: 'device-1',
          status: 'found',
          device: observation('device-1', {
            annotatedLocation: 'Room 12',
            status: 'DISABLED',
          }),
        },
      ];
    },
  };
  const { reconcile } = reconcileOf({
    run: ready(1, { kind: 'device-import-apply', action: null }),
    store,
    reader,
  });
  const answer = await reconcile.run(bodyOf('all'), AbortSignal.timeout(5000));
  assert.deepEqual(answer, { outcome: 'settled', verified: 2, settled: 2 });
  // One read of the device that holds a field item and a status item.
  assert.deepEqual(calls[0].ids, ['device-1']);
  const document = store.document();
  // Each item settles by the rule of its own type: the field item compares its fields, and the
  // status item compares the status of the action it names.
  assert.deepEqual(
    document.items.map((item) => [
      item.operationNumber,
      item.outcome,
      item.reason,
      item.verifiedBy,
    ]),
    [
      [1, 'succeeded', null, 'read-back'],
      [2, 'succeeded', null, 'read-back'],
    ],
  );
  assert.deepEqual(document.items[0].fields, [
    { field: 'annotatedLocation', observedValue: 'Room 12' },
  ]);
  assert.deepEqual(document.items[1].fields, []);
});
