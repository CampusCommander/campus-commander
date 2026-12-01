import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { JobBatchRunner, jobBatchRequestSchema } from './job-batch-runner.ts';
import { DeviceSyncError } from './device-sync.ts';

/**
 * The batch runner test with doubles: a fake database, a fake artifact store, a fake cache, and a
 * fake Google reader. The reader drives the same `onSend`, `onResponse`, and `onBatch` hooks that
 * `GoogleBatchRequest` drives, so the test observes the order of the publishes and the rounds.
 */

const customerId = 'C0123456';
const jobId = randomUUID();
const attemptId = randomUUID();
const correlationId = randomUUID();
const requestedBy = randomUUID();
const inputArtifactId = 'batch-input-0';
const base = Date.parse('2026-12-01T00:00:00.000Z');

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
    commandId: null,
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    pollAfter: null,
    pollDeadlineAt: null,
    ...extra,
  };
}

/** One update item of a fixture input file. */
function updateItem(operationNumber, entityId, requestedValue = '/School B') {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [
      {
        field: 'annotatedLocation',
        baselineValue: '/School A',
        requestedValue,
      },
    ],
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
    baselineValue: null,
    requestedValue: null,
  };
}

/** One status item of a fixture input file. */
function statusItem(operationNumber, entityId) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [],
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
  };
}

function inputFile(items, batch = 0) {
  return { schemaVersion: 1, jobId, batch, items };
}

function resultFile(version, items, sending = [], batch = 0) {
  return {
    schemaVersion: 1,
    jobId,
    batch,
    attemptId,
    version,
    sending,
    items,
  };
}

/** A database that answers the batch functions and records the publish order. */
function makeDatabase(state, events) {
  const sqls = [];
  const answers = {
    'cc.claim_job_batch': () => {
      const outcome = state.busyAlways
        ? 'busy'
        : (state.claimOutcomes.shift() ?? 'claimed');
      if (outcome !== 'claimed') return { outcome };
      return {
        outcome: 'claimed',
        kind: state.kind,
        inputArtifactId,
        resultArtifactId: state.resultArtifactId,
        resultVersion: state.resultVersion,
        settings: state.settings,
      };
    },
    'cc.read_job_batch_run': () => ({
      outcome: 'ready',
      generation: 3,
      credentialId: 'credential-1',
      envelope: { fixture: true },
      delegatedSubject: 'admin@example.invalid',
      action: state.action,
      deprovisionReason: state.deprovisionReason,
    }),
    'cc.renew_job_batch_lease': () => {
      state.renewCalls += 1;
      return state.renew(state.renewCalls);
    },
    'cc.release_job_batch': () => state.release,
    'cc.record_job_batch_failure': () => state.failure,
    clock_timestamp: () => new Date((state.clockMs += 1000)),
    'cc.complete_job_publications': () => true,
  };
  function handle(sql) {
    for (const [name, answer] of Object.entries(answers))
      if (sql.includes(name)) return answer();
    throw new Error(`Unexpected SQL: ${sql}`);
  }
  return {
    sqls,
    async query(sql) {
      sqls.push(sql);
      return { rows: [{ result: handle(sql) }] };
    },
    async transaction(run) {
      return run({
        async query(sql, values) {
          sqls.push(sql);
          if (!sql.includes('cc.publish_job_batch_result'))
            return { rows: [{ result: handle(sql) }] };
          const [, job, batch, , version, artifactId, counts, final] = values;
          state.publishCalls.push({
            version,
            artifactId,
            counts,
            final,
            nextPollAt: values[8],
          });
          events.push(['publish', version]);
          if (state.publishRejection !== null)
            return {
              rows: [
                {
                  result: {
                    outcome: 'rejected',
                    reason: state.publishRejection,
                  },
                },
              ],
            };
          state.onPublish?.(version);
          const parsed = JSON.parse(counts);
          const publicationId = (state.publicationId += 1);
          return {
            rows: [
              {
                result: {
                  outcome: 'published',
                  jobId: job,
                  batch,
                  version,
                  batchStatus: final
                    ? parsed.issued > 0
                      ? 'awaiting-devices'
                      : 'settled'
                    : 'running',
                  counters: parsed,
                  cancelRequested: state.cancelRequested,
                  stopReason: state.stopReason,
                  published: state.publishedIds,
                  removed: state.removedIds,
                  publication: {
                    publicationId,
                    jobId: job,
                    displayId: 'UPD-001',
                    requestedBy,
                    revision: publicationId,
                    statusChanged: false,
                    deviceIds: state.publishedIds,
                    removedIds: state.removedIds,
                    batch,
                    batchCount: 1,
                  },
                },
              },
            ],
          };
        },
      });
    },
  };
}

/** A store that records each staged version and serves the reads. */
function makeStore(events) {
  const files = new Map();
  let staged = 0;
  return {
    files,
    async openRead(artifactId) {
      const text = files.get(artifactId);
      if (text === undefined) throw new Error(`Missing artifact ${artifactId}`);
      return (async function* () {
        yield Buffer.from(text, 'utf8');
      })();
    },
    async stageStreamWithin(_client, _manifest, source) {
      const chunks = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
      const artifactId = `artifact-${(staged += 1)}`;
      files.set(artifactId, Buffer.concat(chunks).toString('utf8'));
      stateOfVersion(files.get(artifactId));
      events.push(['stage', artifactId]);
      return { artifactId, attemptId, sizeBytes: 0, sha256: '0'.repeat(64) };
    },
    async discardStaged() {
      return true;
    },
    async stageStream() {
      throw new Error('unused');
    },
    async publish() {
      throw new Error('unused');
    },
    async remove() {
      return true;
    },
    async close() {
      return undefined;
    },
  };
}

/** Read the version of one staged file, so a test can assert its content. */
function stateOfVersion(text) {
  if (typeof text !== 'string') return null;
  return JSON.parse(text);
}

/** The versions in publish order, as the store staged them. */
function stagedVersions(store) {
  return [...store.files.values()]
    .map((text) => JSON.parse(text))
    .filter((file) => typeof file.version === 'number');
}

/** A Google reader that sends each round through the same hooks. */
function makeReader(state, events) {
  const calls = [];
  const chunkSize = (options) => options.batchSize ?? 250;
  async function rounds(options, ids, signal, pageOf, partsOf) {
    for (let start = 0; start < ids.length; start += chunkSize(options)) {
      if (signal.aborted) return;
      const chunk = ids.slice(start, start + chunkSize(options));
      if (partsOf === undefined) await options.onSend(chunk);
      else await options.onSend(partsOf(chunk));
      events.push(['send', chunk]);
      calls.push(chunk);
      if (partsOf === undefined) {
        for (const id of chunk) {
          if (state.failParts?.has(id)) {
            events.push(['fail', id]);
            await options.onResponse({
              id,
              request: { id },
              attempts: { quota: 2, transient: 0 },
              status: 0,
              outcome: {
                kind: 'failed',
                failure: {
                  kind: 'quota',
                  status: 0,
                  reason: 'quota-time-limit',
                  attempts: { quota: 2, transient: 0 },
                  body: null,
                },
              },
            });
            continue;
          }
          await options.onResponse({
            id,
            request: { id },
            attempts: { quota: 0, transient: 0 },
            status: 200,
            outcome: {
              kind: 'success',
              page: pageOf(id),
              pageIndex: 0,
              hasNextPage: false,
            },
          });
        }
      } else {
        for (const part of partsOf(chunk))
          await options.onResponse({
            id: part.id,
            request: { id: part.id },
            attempts: { quota: 0, transient: 0 },
            status: 200,
            outcome: {
              kind: 'success',
              page: part.deviceIds.map((deviceId) => ({
                deviceId,
                outcome: 'succeeded',
                reason: null,
                googleReason: null,
              })),
              pageIndex: 0,
              hasNextPage: false,
            },
          });
      }
      await options.onBatch({ round: calls.length, sentCount: chunk.length });
    }
  }
  return {
    calls,
    async patchDevices(_credential, _customer, writes, signal, options) {
      state.signal = signal;
      state.roundsSeen.push({ kind: 'device-update', options });
      const ids = writes.map((write) => write.deviceId);
      await rounds(options, ids, signal, (id) => ({
        deviceId: id,
        serialNumber: `S-${id}`,
        model: null,
        assetTag: null,
        orgUnitPath: '/School A',
        lastContact: null,
        annotatedLocation:
          writes.find((write) => write.deviceId === id)?.fields
            .annotatedLocation ?? null,
        annotatedUser: null,
        notes: null,
        status: 'ACTIVE',
      }));
    },
    async issueDeviceCommands(
      _credential,
      _customer,
      commands,
      signal,
      options,
    ) {
      state.signal = signal;
      state.roundsSeen.push({ kind: 'device-command', options });
      await rounds(
        options,
        commands.map((command) => command.deviceId),
        signal,
        () => ({ commandId: '9001' }),
      );
    },
    async changeDeviceStatus(_credential, _customer, changes, signal, options) {
      state.signal = signal;
      state.roundsSeen.push({ kind: 'device-status', options });
      const deviceIds = changes.map((change) => change.deviceId);
      await rounds(
        options,
        deviceIds,
        signal,
        (id) => ({ deviceId: id }),
        () => [
          {
            id: 'status-1',
            action: changes[0].action,
            ...(changes[0].deprovisionReason === undefined
              ? {}
              : { deprovisionReason: changes[0].deprovisionReason }),
            deviceIds,
          },
        ],
      );
    },
    async deviceStates(_credential, _customer, deviceIds) {
      state.readBacks.push([...deviceIds]);
      return deviceIds.map((deviceId) => ({
        deviceId,
        status: 'found',
        device: {
          deviceId,
          serialNumber: `S-${deviceId}`,
          model: null,
          assetTag: null,
          orgUnitPath: '/School A',
          lastContact: null,
          annotatedLocation: state.readBackValue,
          annotatedUser: null,
          notes: null,
          status: state.readBackStatus,
        },
      }));
    },
  };
}

/** The fixture of one run. */
function fixture(overrides = {}) {
  const events = [];
  const state = {
    clockMs: base,
    settings,
    kind: 'device-update',
    action: 'annotated-location',
    deprovisionReason: null,
    resultArtifactId: null,
    resultVersion: 0,
    claimOutcomes: [],
    busyAlways: false,
    renewCalls: 0,
    renew: () => ({
      outcome: 'renewed',
      cancelRequested: false,
      stopReason: null,
    }),
    release: { outcome: 'released' },
    failure: { outcome: 'recorded' },
    cancelRequested: false,
    stopReason: null,
    publishRejection: null,
    publishCalls: [],
    publicationId: 0,
    publishedIds: [],
    removedIds: [],
    onPublish: null,
    signal: null,
    roundsSeen: [],
    readBacks: [],
    readBackValue: '/School B',
    readBackStatus: 'DISABLED',
    failParts: null,
    ...overrides,
  };
  const database = makeDatabase(state, events);
  const store = makeStore(events);
  const reader = makeReader(state, events);
  const cipher = {
    open: () => ({ subject: 'admin@example.invalid', serviceAccount: {} }),
  };
  const cache = {
    removed: [],
    async remove(keys) {
      state.cacheRemoved = keys;
    },
    async increment() {
      return undefined;
    },
    async publish() {
      return undefined;
    },
  };
  return { state, events, database, store, reader, cipher, cache };
}

function runnerOf(fixtureValue, options = {}) {
  return new JobBatchRunner(
    fixtureValue.database,
    fixtureValue.cipher,
    fixtureValue.store,
    fixtureValue.cache,
    fixtureValue.reader,
    {
      now: () => fixtureValue.state.clockMs,
      ...options,
    },
  );
}

function requestOf(overrides = {}) {
  return {
    executionId: 'execution-1',
    customerId,
    jobId,
    kind: 'device-update',
    batch: 0,
    attemptId,
    inputArtifactId,
    correlationId,
    ...overrides,
  };
}

/** Seed the input file into the store. */
function seedInput(store, file) {
  store.files.set(inputArtifactId, JSON.stringify(file));
}

/** Seed the current version into the store. */
function seedCurrent(store, state, file) {
  state.resultArtifactId = 'batch-result-current';
  state.resultVersion = file.version;
  store.files.set(state.resultArtifactId, JSON.stringify(file));
}

test('the request schema refuses a body that is not the eight flow keys', () => {
  assert.throws(() =>
    jobBatchRequestSchema.parse({ ...requestOf(), extra: 1 }),
  );
  assert.throws(() =>
    jobBatchRequestSchema.parse(requestOf({ kind: 'other' })),
  );
  assert.throws(() => jobBatchRequestSchema.parse(requestOf({ batch: -1 })));
  assert.throws(() =>
    jobBatchRequestSchema.parse(requestOf({ executionId: 'a b' })),
  );
  assert.equal(jobBatchRequestSchema.parse(requestOf()).batch, 0);
});

test('a superseded, stopped, busy, or done claim sends nothing', async () => {
  for (const outcome of ['superseded', 'stopped', 'busy', 'done']) {
    const fixtureValue = fixture({
      claimOutcomes: outcome === 'busy' ? [] : [outcome],
      busyAlways: outcome === 'busy',
    });
    seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
    // A busy claim sleeps 10 s; the fake clock passes the 45-minute limit at once.
    const answer = await runnerOf(fixtureValue, {
      sleep: async () => {
        fixtureValue.state.clockMs += 45 * 60_000;
        return true;
      },
    }).run(requestOf(), AbortSignal.timeout(5000));
    assert.deepEqual(answer, { outcome });
    assert.deepEqual(fixtureValue.reader.calls, []);
    assert.deepEqual(fixtureValue.state.publishCalls, []);
  }
});

test('a busy claim polls every 10 seconds until the claim succeeds', async () => {
  const fixtureValue = fixture({ claimOutcomes: ['busy', 'busy', 'claimed'] });
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const sleeps = [];
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5000));
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(sleeps, [10_000, 10_000]);
});

test('a claim with another kind answers input-mismatch and sends nothing', async () => {
  const fixtureValue = fixture({ kind: 'device-status', action: 'disable' });
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(answer, { outcome: 'input-mismatch' });
  assert.deepEqual(fixtureValue.reader.calls, []);
});

test('an update batch publishes the round version before the round leaves and settles', async () => {
  const fixtureValue = fixture({ publishedIds: ['d1', 'd2'] });
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  // The first publish precedes the first send.
  const firstPublish = fixtureValue.events.findIndex(
    (one) => one[0] === 'publish',
  );
  const firstSend = fixtureValue.events.findIndex((one) => one[0] === 'send');
  assert.ok(
    firstPublish >= 0 && firstSend > firstPublish,
    JSON.stringify(fixtureValue.events),
  );
  const versions = stagedVersions(fixtureValue.store);
  assert.equal(versions.length, 2);
  assert.deepEqual(versions[0].sending, ['d1', 'd2']);
  assert.deepEqual(
    versions[0].items.map((item) => item.outcome),
    ['pending', 'pending'],
  );
  assert.deepEqual(versions[1].sending, []);
  assert.deepEqual(
    versions[1].items.map((item) => item.outcome),
    ['succeeded', 'succeeded'],
  );
  assert.equal(versions[1].items[0].reason, null);
  assert.equal(versions[1].attemptId, attemptId);
  // The quota bounds of the claim settings reach the Google call.
  const options = fixtureValue.state.roundsSeen[0].options;
  assert.equal(options.batchSize, 250);
  assert.equal(options.quotaTimeLimitMs, 900_000);
  assert.equal(options.maxDelayMs, 60_000);
});

test('the final version carries the write-response observation', async () => {
  const seen = [];
  const fixtureValue = fixture({ publishedIds: ['d1'] });
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const runner = new JobBatchRunner(
    fixtureValue.database,
    fixtureValue.cipher,
    fixtureValue.store,
    fixtureValue.cache,
    fixtureValue.reader,
    { now: () => fixtureValue.state.clockMs, log: () => undefined },
  );
  // Record the p_entities argument of each publish.
  const transaction = fixtureValue.database.transaction.bind(
    fixtureValue.database,
  );
  fixtureValue.database.transaction = (run) =>
    transaction((client) => {
      const query = client.query.bind(client);
      client.query = (sql, values) => {
        if (sql.includes('publish_job_batch_result'))
          seen.push(JSON.parse(values[9]));
        return query(sql, values);
      };
      return run(client);
    });
  await runner.run(requestOf(), AbortSignal.timeout(5000));
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], []);
  assert.deepEqual(seen[1], [
    {
      operationNumber: 1,
      deviceId: 'd1',
      source: 'write-response',
      observedAt: new Date(base + 1000).toISOString(),
      values: { annotatedLocation: '/School B' },
    },
  ]);
});

test('a command item in sending becomes unknown and is never sent again', async () => {
  const fixtureValue = fixture({ kind: 'device-command', action: 'reboot' });
  seedInput(
    fixtureValue.store,
    inputFile([commandItem(1, 'd1'), commandItem(2, 'd2')]),
  );
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(1, [resultItem(1, 'pending'), resultItem(2, 'pending')], ['d1']),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-command' }),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'awaiting-devices');
  assert.deepEqual(fixtureValue.reader.calls, [['d2']]);
  const versions = stagedVersions(fixtureValue.store);
  const final = versions[versions.length - 1];
  assert.equal(final.items[0].outcome, 'unknown');
  assert.equal(final.items[0].reason, 'interrupted');
  assert.equal(final.items[1].outcome, 'issued');
  assert.equal(final.items[1].commandId, '9001');
  assert.equal(final.items[1].commandState, 'pending-delivery');
  // The batch poll starts at the earliest issued item, and the final publish names it.
  assert.equal(
    fixtureValue.state.publishCalls.at(-1).nextPollAt,
    final.items[1].pollAfter,
  );
});

test('a Reboot command gets a 7-day watch window', async () => {
  const fixtureValue = fixture({
    kind: 'device-command',
    action: 'reboot',
  });
  seedInput(fixtureValue.store, inputFile([commandItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-command' }),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'awaiting-devices');
  const item = stagedVersions(fixtureValue.store).at(-1).items[0];
  assert.equal(item.outcome, 'issued');
  const windowMs = Date.parse(item.pollDeadlineAt) - Date.parse(item.pollAfter);
  assert.ok(
    windowMs > 6.99 * 86_400_000 && windowMs <= 7 * 86_400_000,
    `a Reboot watch window is 7 days, saw ${windowMs}`,
  );
});

test('a status batch holds at most 250 items in a round', async () => {
  const fixtureValue = fixture({ kind: 'device-status', action: 'disable' });
  const items = Array.from({ length: 600 }, (_, index) =>
    statusItem(index + 1, `d${index + 1}`),
  );
  seedInput(fixtureValue.store, inputFile(items));
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-status' }),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  // A status part carries up to 50 devices. Without the runner's own cut, the service would put
  // the whole batch in one round, so the version would hold 600 items in `sending`.
  const seen = fixtureValue.state.roundsSeen.filter(
    (round) => round.kind === 'device-status',
  );
  assert.equal(seen.length, 3);
  const versions = stagedVersions(fixtureValue.store);
  assert.equal(versions.length, 4);
  assert.deepEqual(
    versions.slice(0, 3).map((file) => file.sending.length),
    [250, 250, 100],
  );
  assert.deepEqual(versions[3].sending, []);
  assert.deepEqual(
    versions[3].items.map((item) => item.outcome),
    Array(600).fill('succeeded'),
  );
});

test('an update item in sending is read back before the next round', async () => {
  const fixtureValue = fixture();
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(1, [resultItem(1, 'pending'), resultItem(2, 'pending')], ['d1']),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  // The interrupted item takes the read-back, and only the other item goes to Google.
  assert.deepEqual(fixtureValue.state.readBacks, [['d1']]);
  assert.deepEqual(fixtureValue.reader.calls, [['d2']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items[0].outcome, 'succeeded');
  assert.equal(final.items[0].verifiedBy, 'read-back');
  assert.equal(final.items[1].outcome, 'succeeded');
  assert.equal(final.items[1].verifiedBy, 'write-response');
});

test('a renew that reads a cancel request stops the next round', async () => {
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    renew: () => ({
      outcome: 'renewed',
      cancelRequested: true,
      stopReason: null,
    }),
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2', '/School C')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(fixtureValue.reader.calls, [['d1']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => item.outcome),
    ['succeeded', 'cancelled'],
  );
  assert.equal(final.items[1].reason, 'cancelled');
});

test('a renew that reads a stop ends the unsent items skipped with the failure', async () => {
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    renew: () => ({
      outcome: 'renewed',
      cancelRequested: false,
      stopReason: 'permission-changed',
    }),
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2', '/School C')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-changed');
  assert.deepEqual(fixtureValue.reader.calls, [['d1']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['succeeded', null],
      ['skipped', 'permission-changed'],
    ],
  );
});

test('a publish that reads a cancel request keeps the round at home', async () => {
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    onPublish: (version) => {
      if (version === 2) fixtureValue.state.cancelRequested = true;
    },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2', '/School C')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  // Only the first round left; the second publish stopped before any request.
  assert.deepEqual(fixtureValue.reader.calls, [['d1']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => item.outcome),
    ['succeeded', 'cancelled'],
  );
});

test('a rejected publish answers attempt-fenced without a send', async () => {
  const fixtureValue = fixture({ publishRejection: 'lease-expired' });
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(answer, { outcome: 'attempt-fenced' });
  assert.deepEqual(fixtureValue.reader.calls, []);
});

test('a credential that cannot open records key-unavailable and skips every item', async () => {
  const fixtureValue = fixture();
  fixtureValue.cipher.open = () => {
    throw new Error('cannot open');
  };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'key-unavailable');
  assert.deepEqual(fixtureValue.reader.calls, []);
  assert.ok(
    fixtureValue.database.sqls.some((sql) =>
      sql.includes('cc.record_job_batch_failure'),
    ),
  );
  const versions = stagedVersions(fixtureValue.store);
  assert.deepEqual(
    versions.at(-1).items.map((item) => [item.outcome, item.reason]),
    [
      ['skipped', 'key-unavailable'],
      ['skipped', 'key-unavailable'],
    ],
  );
});

test('the 55-minute timer publishes an empty sending list and releases the batch', async () => {
  const timeouts = [];
  const timers = {
    setTimeout(handler, milliseconds) {
      const handle = { handler, milliseconds, cleared: false };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
    setInterval() {
      return { interval: true };
    },
    clearInterval() {
      return undefined;
    },
  };
  const fire = (milliseconds) => {
    for (const handle of timeouts)
      if (handle.milliseconds === milliseconds && !handle.cleared) {
        handle.cleared = true;
        handle.handler();
      }
  };
  const fixtureValue = fixture();
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const reader = fixtureValue.reader;
  reader.patchDevices = async () => {
    fire(55 * 60_000);
  };
  const releases = [];
  fixtureValue.database.query = (sql, values) => {
    fixtureValue.database.sqls.push(sql);
    if (sql.includes('cc.release_job_batch')) releases.push(values);
    const answer = sql.includes('cc.claim_job_batch')
      ? {
          outcome: 'claimed',
          kind: 'device-update',
          inputArtifactId,
          resultArtifactId: null,
          resultVersion: 0,
          settings,
        }
      : sql.includes('cc.read_job_batch_run')
        ? {
            outcome: 'ready',
            generation: 3,
            credentialId: 'c',
            envelope: {},
            action: 'annotated-location',
          }
        : sql.includes('cc.release_job_batch')
          ? { outcome: 'released' }
          : sql.includes('clock_timestamp')
            ? new Date((fixtureValue.state.clockMs += 1000))
            : true;
    return Promise.resolve({ rows: [{ result: answer }] });
  };
  const answer = await runnerOf(fixtureValue, { timers }).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(answer, { outcome: 'released', versions: 1 });
  assert.equal(releases.length, 1);
  const versions = stagedVersions(fixtureValue.store);
  assert.equal(versions.length, 1);
  assert.deepEqual(versions[0].sending, []);
  assert.deepEqual(
    versions[0].items.map((item) => item.outcome),
    ['pending', 'pending'],
  );
});

test('a quota stall past the time limit fails the open items with quota-time-limit', async () => {
  const fixtureValue = fixture({ failParts: new Set(['d2']) });
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['succeeded', null],
      ['failed', 'quota-time-limit'],
    ],
  );
  // No retry count ended the call: the one round carried both items.
  assert.deepEqual(fixtureValue.reader.calls, [['d1', 'd2']]);
});

test('a Wipe user data command gets a 30-day watch window', async () => {
  const fixtureValue = fixture({
    kind: 'device-command',
    action: 'wipe-users',
  });
  seedInput(fixtureValue.store, inputFile([commandItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-command' }),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'awaiting-devices');
  const final = stagedVersions(fixtureValue.store).at(-1);
  const item = final.items[0];
  assert.equal(item.outcome, 'issued');
  const windowMs = Date.parse(item.pollDeadlineAt) - Date.parse(item.pollAfter);
  assert.ok(
    windowMs > 29.9 * 86_400_000 && windowMs <= 30 * 86_400_000,
    `a Wipe user data watch window is 30 days, saw ${windowMs}`,
  );
});

test('another input artifact answers input-mismatch and sends nothing', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ inputArtifactId: 'batch-input-9' }),
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(answer, { outcome: 'input-mismatch' });
  assert.deepEqual(fixtureValue.reader.calls, []);
  assert.deepEqual(stagedVersions(fixtureValue.store), []);
});

test('a store failure during the publish answers a store error', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.database.transaction = async () => {
    const error = new Error('connection lost');
    error.code = '08006';
    throw error;
  };
  await assert.rejects(
    runnerOf(fixtureValue).run(requestOf(), AbortSignal.timeout(5000)),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
});
