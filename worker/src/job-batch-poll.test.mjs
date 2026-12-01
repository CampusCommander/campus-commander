import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  JOB_BATCH_RESULT_MAX_BYTES,
  jobBatchResultFileSchema,
} from '@campus/application-contracts';
import {
  BatchServiceError,
  GoogleConnectionError,
} from '@campus/google-connection';
import { DeviceSyncError } from './device-sync.ts';
import { JobBatchPoll } from './job-batch-poll.ts';

/**
 * The batch poll test with doubles: a fake database, a fake artifact store, and a fake Google
 * reader. The reader answers the same `deviceCommands` result that `GoogleDeviceReader` returns, so
 * the test observes the due selection, the settlements, the schedule, and the published version.
 */

const customerId = 'C0123456';
const jobId = randomUUID();
const batch = 0;
const attemptId = randomUUID();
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

/** One result item of a fixture version. */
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
    commandId: '1000001',
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    pollAfter: null,
    pollDeadlineAt: null,
    ...extra,
  };
}

/** One command item of a fixture input file. */
function commandItem(operationNumber, entityId) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [],
    baselineValue: 'ACTIVE',
    requestedValue: null,
  };
}

/** One observation of a command GET. */
function observation(state, extra = {}) {
  return {
    commandId: '1000001',
    state,
    issuedAt: at(-60_000),
    expiresAt: at(86_400_000),
    result: null,
    executedAt: null,
    errorMessage: null,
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

const cipher = {
  open: () => ({ serviceAccount: {}, subject: 'admin@example.org' }),
};

/** A ready answer of `cc.read_job_batch_run` for a poll attempt. */
function ready(resultVersion, extra = {}) {
  return {
    outcome: 'ready',
    kind: 'device-command',
    poll: true,
    generation: 1,
    credentialId: 'conn',
    envelope: { format: 1 },
    hasCredential: true,
    delegatedSubject: 'admin@example.org',
    action: 'reboot',
    resultArtifactId: `batch-result-${resultVersion}`,
    resultVersion,
    leaseExpiresAt: new Date(base + 600_000).toISOString(),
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

/** The default database routes: the run read, the settings, the audit index, and the clock. */
function routesOf({ run, publishedVersion = 2, publish = null }) {
  return [
    ['SELECT cc.read_job_batch_run', () => [{ result: run }]],
    ['SELECT cc.job_settings', () => [{ result: settings }]],
    [
      'SELECT artifact_id FROM cc.job_audit_files',
      () => [{ artifact_id: inputArtifactId }],
    ],
    ['SELECT clock_timestamp', () => [{ result: new Date(base) }]],
    [
      'SELECT cc.publish_job_batch_result',
      () =>
        publish ?? [
          {
            result: {
              outcome: 'published',
              version: publishedVersion,
              batchStatus: 'awaiting-devices',
            },
          },
        ],
    ],
  ];
}

/** A poll over the doubles. The local clock is the fixture clock, so a lease timer is exact. */
function pollOf({ run, store, reader, routes, options }) {
  const database = databaseOf(routes ?? routesOf({ run }));
  return {
    database,
    store,
    reader,
    poll: new JobBatchPoll(database, cipher, store, reader, {
      now: () => base,
      ...options,
    }),
  };
}

/** The request event of one resolved part, as GoogleBatchService reports it. */
function responseOf(id, outcome) {
  return {
    id,
    request: { id, method: 'GET', path: '/' },
    attempts: { quota: 0, transient: 0 },
    status: outcome.kind === 'success' ? 200 : 503,
    outcome,
  };
}

/**
 * Answer one round through the same `onSend` and `onResponse` hooks that `GoogleDeviceReader`
 * drives. A double that returns a result without these hooks does not model the reader.
 */
async function answered(
  options,
  polls,
  { succeeded = new Map(), failed = new Map() } = {},
) {
  await options?.onSend?.(polls.map((poll) => poll.deviceId));
  for (const [id, pages] of succeeded)
    await options?.onResponse?.(
      responseOf(id, {
        kind: 'success',
        page: pages.at(-1),
        pageIndex: 0,
        hasNextPage: false,
      }),
    );
  for (const [id, failure] of failed)
    await options?.onResponse?.(responseOf(id, { kind: 'failed', failure }));
  return { succeeded, failed };
}

test('one poll settles the due item and keeps the later item for its own wait', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
    resultItem(2, 'issued', {
      pollAfter: at(60_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1'), commandItem(2, 'device-2')],
    },
    'batch-result-1': current,
  });
  const calls = [];
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      calls.push({ polls, options });
      return answered(options, polls, {
        succeeded: new Map([
          [
            'device-1',
            [
              observation('EXECUTED_BY_CLIENT', {
                result: 'SUCCESS',
                executedAt: at(30_000),
              }),
            ],
          ],
        ]),
      });
    },
  };
  const { poll, database } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: routesOf({
      run: ready(1),
      publishedVersion: 2,
      publish: [
        {
          result: {
            outcome: 'published',
            version: 2,
            batchStatus: 'awaiting-devices',
          },
        },
      ],
    }),
  });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, {
    outcome: 'awaiting-devices',
    polled: 1,
    settled: 1,
  });
  // One GET part for the due item only, with the quota option of section 7.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].polls, [
    { deviceId: 'device-1', commandId: '1000001' },
  ]);
  assert.equal(calls[0].options.batchSize, 250);
  assert.equal(calls[0].options.quotaTimeLimitMs, 900_000);
  assert.equal(calls[0].options.maxDelayMs, 60_000);
  const published = store.document();
  assert.equal(
    published.attemptId,
    attemptId,
    'the version names the poll attempt',
  );
  assert.deepEqual(published.sending, []);
  assert.equal(jobBatchResultFileSchema.safeParse(published).success, true);
  assert.equal(published.version, 2);
  const [first, second] = published.items;
  assert.equal(first.outcome, 'succeeded');
  assert.equal(first.commandExecutedAt, at(30_000));
  assert.equal(first.pollAfter, null);
  assert.equal(first.pollCount, 1);
  assert.equal(second.outcome, 'issued');
  assert.equal(second.pollCount, undefined, 'a later item sends no GET');
  assert.equal(second.pollAfter, at(60_000), 'a later item keeps its wait');
  const publish = database.calls.find((call) =>
    call.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(publish.values[3], attemptId);
  assert.equal(publish.values[4], 2);
  assert.equal(publish.values[7], false, 'one issued item stays');
  assert.equal(publish.values[8], at(60_000), 'the earliest wait');
  assert.deepEqual(JSON.parse(publish.values[9]), [], 'no entities');
  assert.deepEqual(JSON.parse(publish.values[6]), {
    succeeded: 1,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 1,
  });
});

test('the last poll settles the batch and clears the next poll', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([['device-1', [observation('EXPIRED')]]]),
      });
    },
  };
  const { poll, database } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: routesOf({
      run: ready(1),
      publishedVersion: 2,
      publish: [
        {
          result: {
            outcome: 'published',
            version: 2,
            batchStatus: 'settled',
          },
        },
      ],
    }),
  });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, { outcome: 'settled', polled: 1, settled: 1 });
  const published = store.document();
  const [only] = published.items;
  assert.equal(only.outcome, 'expired');
  assert.equal(only.pollAfter, null);
  assert.equal(only.pollDeadlineAt, null);
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(call.values[7], true, 'no issued item stays');
  assert.equal(call.values[8], null);
});

test('an item past its deadline becomes unknown and sends no GET', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-5_000),
      pollDeadlineAt: at(-1_000),
      pollCount: 3,
    }),
    resultItem(2, 'issued', {
      pollAfter: at(-5_000),
      pollDeadlineAt: at(-1_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1'), commandItem(2, 'device-2')],
    },
    'batch-result-1': current,
  });
  let sends = 0;
  const reader = {
    async deviceCommands() {
      sends += 1;
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const { poll, database } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: routesOf({
      run: ready(1),
      publishedVersion: 2,
      publish: [
        {
          result: { outcome: 'published', version: 2, batchStatus: 'settled' },
        },
      ],
    }),
  });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, { outcome: 'settled', polled: 0, settled: 2 });
  assert.equal(sends, 0, 'no GET leaves for a lapsed deadline');
  const published = store.document();
  for (const item of published.items) {
    assert.equal(item.outcome, 'unknown');
    assert.equal(item.reason, 'not-observed');
    assert.equal(item.pollAfter, null);
    assert.equal(item.pollDeadlineAt, null);
  }
  assert.equal(
    published.items[0].pollCount,
    3,
    'a settled item keeps its count',
  );
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(JSON.parse(call.values[6]).unknown, 2);
  assert.equal(call.values[7], true);
});

test('a quota answer keeps the item issued and applies the first wait', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        failed: new Map([
          [
            'device-1',
            {
              kind: 'quota',
              status: 429,
              reason: 'rateLimitExceeded',
              attempts: { quota: 25, transient: 0 },
              body: null,
            },
          ],
        ]),
      });
    },
  };
  const { poll, database } = pollOf({ run: ready(1), store, reader });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, {
    outcome: 'awaiting-devices',
    polled: 1,
    settled: 0,
  });
  const [item] = store.document().items;
  assert.equal(item.outcome, 'issued');
  assert.equal(item.pollCount, 1);
  assert.equal(item.pollAfter, at(15_000), 'the first wait is 15 seconds');
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(call.values[8], at(15_000));
});

test('the schedule counts the polls and stores the first Google expiry', async () => {
  const current = resultFile(2, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
      pollCount: 2,
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-2': current,
  });
  const expiresAt = at(7_200_000);
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([
          ['device-1', [observation('ACKED_BY_CLIENT', { expiresAt })]],
        ]),
      });
    },
  };
  const { poll } = pollOf({ run: ready(2), store, reader });
  await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  const [item] = store.document().items;
  assert.equal(item.outcome, 'issued');
  assert.equal(item.commandState, 'acknowledged');
  assert.equal(item.pollCount, 3);
  assert.equal(item.commandExpiresAt, expiresAt);
  // The first expiry of Wipe user data and Powerwash keeps the earlier deadline; Reboot replaces
  // it with the expiry plus 24 hours.
  assert.equal(item.pollDeadlineAt, at(7_200_000 + 86_400_000));
  assert.equal(item.pollAfter, at(60_000), 'the third wait is 60 seconds');
});

test('a Wipe user data expiry keeps the earlier deadline', async () => {
  const deadline = at(30 * 86_400_000);
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: deadline,
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const expiresAt = at(40 * 86_400_000);
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([
          ['device-1', [observation('PENDING', { expiresAt })]],
        ]),
      });
    },
  };
  const { poll } = pollOf({
    run: ready(1, { action: 'wipe-users' }),
    store,
    reader,
  });
  await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  const [item] = store.document().items;
  assert.equal(
    item.pollDeadlineAt,
    deadline,
    'the earlier 30-day deadline stays',
  );
});

test('a lapsed poll lease publishes nothing', async () => {
  const store = storeOf({});
  let sends = 0;
  const reader = {
    async deviceCommands() {
      sends += 1;
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const { poll, database } = pollOf({
    run: { outcome: 'superseded' },
    store,
    reader,
    routes: [
      [
        'SELECT cc.read_job_batch_run',
        () => [{ result: { outcome: 'superseded' } }],
      ],
    ],
  });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, { outcome: 'superseded' });
  assert.equal(store.staged.length, 0);
  assert.equal(sends, 0);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.publish_job_batch_result'),
    ),
    false,
  );
});

test('a replaced attempt changes nothing and discards the staged file', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([['device-1', [observation('EXPIRED')]]]),
      });
    },
  };
  const { poll } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: routesOf({
      run: ready(1),
      publish: [{ result: { outcome: 'rejected', reason: 'superseded' } }],
    }),
  });
  const answer = await poll.run(
    {
      executionId: 'execution-1',
      customerId,
      jobId,
      batch,
      leaseId: attemptId,
      correlationId,
    },
    AbortSignal.timeout(10_000),
  );
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.deepEqual(
    store.discarded.map((entry) => entry.artifactId),
    ['staged-1'],
  );
});

test('a Google condition before any answer keeps the version and repeats the GET', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  for (const error of [
    new GoogleConnectionError('delegation-not-authorized'),
    new BatchServiceError(
      'malformed-response',
      'The batch answer is malformed.',
    ),
  ]) {
    const reader = {
      async deviceCommands() {
        throw error;
      },
    };
    const { poll, database } = pollOf({ run: ready(1), store, reader });
    const answer = await poll.run(
      {
        executionId: 'execution-1',
        customerId,
        jobId,
        batch,
        leaseId: attemptId,
        correlationId,
      },
      AbortSignal.timeout(10_000),
    );
    assert.deepEqual(answer, {
      outcome: 'awaiting-devices',
      polled: 0,
      settled: 0,
    });
    assert.equal(store.staged.length, 0, 'no version is published');
    assert.equal(
      database.calls.some((call) =>
        call.text.includes('cc.publish_job_batch_result'),
      ),
      false,
    );
  }
});

test('a store failure is a 503 condition, and the result bound counts pollCount', async () => {
  // `JOB_BATCH_RESULT_MAX_BYTES` must hold a full item that carries `pollCount`.
  const item = resultItem(1, 'issued', {
    pollCount: 999_999_999,
    reason: 'r'.repeat(1024),
    googleReason: 'g'.repeat(1024),
  });
  const text = JSON.stringify(
    resultFile(
      1,
      Array.from({ length: 1_000 }, () => item),
    ),
  );
  assert.ok(
    Buffer.byteLength(text, 'utf8') < JOB_BATCH_RESULT_MAX_BYTES,
    'one thousand items with every field fit the result bound',
  );
  const store = storeOf({});
  const reader = {
    async deviceCommands() {
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const { poll } = pollOf({
    run: ready(1, { resultArtifactId: 'missing-result' }),
    store,
    reader,
  });
  await assert.rejects(
    poll.run(
      {
        executionId: 'execution-1',
        customerId,
        jobId,
        batch,
        leaseId: attemptId,
        correlationId,
      },
      AbortSignal.timeout(10_000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
});

/** Two due command items in one batch, with their input file and result version. */
function twoItemPoll(overrides = {}) {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
    resultItem(2, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
      commandId: '1000002',
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1'), commandItem(2, 'device-2')],
    },
    'batch-result-1': current,
    ...(overrides.documents ?? {}),
  });
  return { current, store };
}

const pollRequest = {
  executionId: 'execution-1',
  customerId,
  jobId,
  batch,
  leaseId: attemptId,
  correlationId,
};

test('a later reader failure keeps the answers that already arrived (R2)', async () => {
  for (const later of ['thrown', 'final']) {
    const { store } = twoItemPoll();
    const reader = {
      async deviceCommands(_credential, _customer, polls, _signal, options) {
        await options.onSend?.(polls.map((poll) => poll.deviceId));
        await options.onResponse?.(
          responseOf('device-1', {
            kind: 'success',
            page: observation('EXECUTED_BY_CLIENT', {
              result: 'SUCCESS',
              executedAt: at(1_000),
            }),
            pageIndex: 0,
            hasNextPage: false,
          }),
        );
        if (later === 'thrown')
          throw new BatchServiceError(
            'malformed-response',
            'The batch answer is malformed.',
          );
        await options.onResponse?.(
          responseOf('device-2', {
            kind: 'failed',
            failure: {
              kind: 'invalid-response',
              status: 200,
              reason: 'parse-failed',
              attempts: { quota: 0, transient: 0 },
              body: null,
            },
          }),
        );
        return { succeeded: new Map(), failed: new Map() };
      },
    };
    const { poll } = pollOf({ run: ready(1), store, reader });
    const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
    assert.deepEqual(
      answer,
      { outcome: 'awaiting-devices', polled: 2, settled: 1 },
      `the ${later} sibling keeps the first success`,
    );
    const published = store.document();
    assert.equal(published.version, 2);
    assert.equal(published.items[0].outcome, 'succeeded');
    assert.equal(published.items[0].pollCount, 1);
    assert.equal(published.items[1].outcome, 'issued');
    assert.equal(
      published.items[1].pollCount,
      1,
      'the unanswered item counts its sent GET',
    );
    assert.equal(published.items[1].pollAfter, at(15_000));
  }
});

test('a deadline that elapses during the GET settles in the same publication (R3)', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(1_000),
      // A later poll keeps the stored deadline; only the first Google expiry moves it.
      commandExpiresAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([['device-1', [observation('PENDING')]]]),
      });
    },
  };
  let clockReads = 0;
  const { poll, database } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: [
      ['SELECT cc.read_job_batch_run', () => [{ result: ready(1) }]],
      ['SELECT cc.job_settings', () => [{ result: settings }]],
      [
        'SELECT artifact_id FROM cc.job_audit_files',
        () => [{ artifact_id: inputArtifactId }],
      ],
      [
        'SELECT clock_timestamp',
        () => {
          clockReads += 1;
          // The pre-GET sweep sees the deadline ahead. The call returns after it.
          return [{ result: new Date(clockReads === 1 ? base : base + 2_000) }];
        },
      ],
      [
        'SELECT cc.publish_job_batch_result',
        () => [
          {
            result: {
              outcome: 'published',
              version: 2,
              batchStatus: 'settled',
            },
          },
        ],
      ],
    ],
  });
  const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
  assert.deepEqual(answer, { outcome: 'settled', polled: 1, settled: 1 });
  const [item] = store.document().items;
  assert.equal(item.outcome, 'unknown');
  assert.equal(item.reason, 'not-observed');
  assert.equal(item.pollAfter, null);
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(call.values[7], true);
  assert.equal(JSON.parse(call.values[6]).unknown, 1);
});

test('a first expiry in the past settles the item in the same publication (R3)', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-1_000),
      pollDeadlineAt: at(86_400_000),
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, _signal, options) {
      return answered(options, polls, {
        succeeded: new Map([
          [
            'device-1',
            [observation('PENDING', { expiresAt: at(-172_800_000) })],
          ],
        ]),
      });
    },
  };
  const { poll } = pollOf({
    run: ready(1),
    store,
    reader,
    routes: routesOf({
      run: ready(1),
      publish: [
        {
          result: { outcome: 'published', version: 2, batchStatus: 'settled' },
        },
      ],
    }),
  });
  const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
  assert.deepEqual(answer, { outcome: 'settled', polled: 1, settled: 1 });
  const [item] = store.document().items;
  assert.equal(item.outcome, 'unknown');
  assert.equal(item.reason, 'not-observed');
  assert.equal(
    item.commandExpiresAt,
    at(-172_800_000),
    'the first expiry stays as evidence',
  );
});

test('a thrown answer with no observation still settles the elapsed deadline (R3)', async () => {
  // The item deadline is ahead before the call. The reader crosses it and then throws without
  // any `onResponse`, so only the final clock read can settle the item (review R3).
  for (const sent of [true, false]) {
    const current = resultFile(1, [
      resultItem(1, 'issued', {
        pollAfter: at(-1_000),
        pollDeadlineAt: at(1_000),
        commandExpiresAt: at(86_400_000),
      }),
    ]);
    const store = storeOf({
      [inputArtifactId]: {
        schemaVersion: 1,
        jobId,
        batch,
        items: [commandItem(1, 'device-1')],
      },
      'batch-result-1': current,
    });
    let clock = base;
    const reader = {
      async deviceCommands(_credential, _customer, polls, _signal, options) {
        if (sent) await options.onSend?.(polls.map((poll) => poll.deviceId));
        // The deadline elapses while the reader runs, and Google answers nothing.
        clock = base + 2_000;
        throw new BatchServiceError(
          'malformed-response',
          'The batch answer is malformed.',
        );
      },
    };
    const { poll, database } = pollOf({
      run: ready(1),
      store,
      reader,
      routes: [
        ['SELECT cc.read_job_batch_run', () => [{ result: ready(1) }]],
        ['SELECT cc.job_settings', () => [{ result: settings }]],
        [
          'SELECT artifact_id FROM cc.job_audit_files',
          () => [{ artifact_id: inputArtifactId }],
        ],
        ['SELECT clock_timestamp', () => [{ result: new Date(clock) }]],
        [
          'SELECT cc.publish_job_batch_result',
          () => [
            {
              result: {
                outcome: 'published',
                version: 2,
                batchStatus: 'settled',
              },
            },
          ],
        ],
      ],
    });
    const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
    assert.deepEqual(
      answer,
      { outcome: 'settled', polled: sent ? 1 : 0, settled: 1 },
      sent
        ? 'the sent GET counts and the final sweep settles the item'
        : 'a failure before the send still settles the item',
    );
    const published = store.document();
    assert.equal(published.version, 2);
    const [item] = published.items;
    assert.equal(item.outcome, 'unknown');
    assert.equal(item.reason, 'not-observed');
    assert.equal(item.pollAfter, null, 'the next poll is cleared');
    assert.equal(item.pollDeadlineAt, null);
    assert.equal(item.pollCount ?? 0, sent ? 1 : 0);
    const call = database.calls.find((entry) =>
      entry.text.includes('cc.publish_job_batch_result'),
    );
    assert.equal(call.values[7], true, 'the version is final');
    assert.deepEqual(JSON.parse(call.values[6]), {
      succeeded: 0,
      failed: 0,
      unknown: 1,
      skipped: 0,
      cancelled: 0,
      expired: 0,
      issued: 0,
    });
    assert.equal(call.values[8], null, 'no next poll is scheduled');
  }
});

test('a poll lease deadline ends the GET round and publishes the captured answer (R1)', async () => {
  const { store } = twoItemPoll();
  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  const reader = {
    async deviceCommands(_credential, _customer, polls, signal, options) {
      await options.onSend?.(polls.map((poll) => poll.deviceId));
      await options.onResponse?.(
        responseOf('device-1', {
          kind: 'success',
          page: observation('EXECUTED_BY_CLIENT', {
            result: 'SUCCESS',
            executedAt: at(1_000),
          }),
          pageIndex: 0,
          hasNextPage: false,
        }),
      );
      const aborted = new Promise((resolve) => {
        if (signal.aborted) resolve(undefined);
        else
          signal.addEventListener('abort', () => resolve(undefined), {
            once: true,
          });
      });
      enteredResolve(undefined);
      // The production service fails the waiting part as aborted once the signal fires.
      await aborted;
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  let timerHandler = null;
  let timerDelay = null;
  let cleared = 0;
  const { poll } = pollOf({
    run: ready(1, { leaseExpiresAt: at(10_000) }),
    store,
    reader,
    options: {
      setTimeout: (handler, milliseconds) => {
        timerHandler = handler;
        timerDelay = milliseconds;
        return { timer: 1 };
      },
      clearTimeout: () => {
        cleared += 1;
      },
    },
  });
  const running = poll.run(pollRequest, AbortSignal.timeout(10_000));
  await entered;
  assert.equal(
    timerDelay,
    5_000,
    'the call ends one publish margin before the lease',
  );
  timerHandler();
  const answer = await running;
  assert.deepEqual(answer, {
    outcome: 'awaiting-devices',
    polled: 2,
    settled: 1,
  });
  assert.equal(cleared, 1);
  const published = store.document();
  assert.equal(published.items[0].outcome, 'succeeded');
  assert.equal(published.items[1].outcome, 'issued');
  assert.equal(
    published.items[1].pollCount,
    1,
    'the stalled item counted its sent GET',
  );
});

test('a credential-free read still settles an overdue item and sends no GET (R4)', async () => {
  const current = resultFile(1, [
    resultItem(1, 'issued', {
      pollAfter: at(-5_000),
      pollDeadlineAt: at(-1_000),
      pollCount: 4,
    }),
  ]);
  const store = storeOf({
    [inputArtifactId]: {
      schemaVersion: 1,
      jobId,
      batch,
      items: [commandItem(1, 'device-1')],
    },
    'batch-result-1': current,
  });
  let sends = 0;
  const reader = {
    async deviceCommands() {
      sends += 1;
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const { poll, database } = pollOf({
    run: ready(1, {
      hasCredential: false,
      credentialId: undefined,
      envelope: undefined,
      generation: undefined,
    }),
    store,
    reader,
    routes: routesOf({
      run: ready(1, {
        hasCredential: false,
        credentialId: undefined,
        envelope: undefined,
        generation: undefined,
      }),
      publish: [
        {
          result: { outcome: 'published', version: 2, batchStatus: 'settled' },
        },
      ],
    }),
  });
  const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
  assert.deepEqual(answer, { outcome: 'settled', polled: 0, settled: 1 });
  assert.equal(sends, 0, 'no credential means no Google request');
  const [item] = store.document().items;
  assert.equal(item.outcome, 'unknown');
  assert.equal(item.reason, 'not-observed');
  assert.equal(item.pollCount, 4, 'a settlement without a GET keeps the count');
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.publish_job_batch_result'),
  );
  assert.equal(JSON.parse(call.values[6]).unknown, 1);
});

test('a lease with no time left sends no GET and publishes no version', async () => {
  const { store } = twoItemPoll();
  let sends = 0;
  const reader = {
    async deviceCommands() {
      sends += 1;
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const { poll, database } = pollOf({
    run: ready(1, { leaseExpiresAt: at(4_000) }),
    store,
    reader,
  });
  const answer = await poll.run(pollRequest, AbortSignal.timeout(10_000));
  assert.deepEqual(answer, {
    outcome: 'awaiting-devices',
    polled: 0,
    settled: 0,
  });
  assert.equal(sends, 0);
  assert.equal(store.staged.length, 0);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.publish_job_batch_result'),
    ),
    false,
  );
});
