import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { JWT, OAuth2Client } from 'google-auth-library';
import {
  BatchServiceError,
  GoogleBatchService,
  GoogleConnectionError,
  GoogleDeviceReader,
} from '@campus/google-connection';
import { JOB_BATCH_INPUT_MAX_BYTES } from '@campus/application-contracts';
import {
  fakeGoogle,
  perKey,
  testClock,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { JobBatchRunner, jobBatchRequestSchema } from './job-batch-runner.ts';
import { EntityCacheError } from './entity-cache.ts';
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

/** One update item of a fixture input file with two field rows. */
function twoFieldItem(operationNumber, entityId) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [
      {
        field: 'annotatedLocation',
        baselineValue: '/School A',
        requestedValue: '/School B',
      },
      {
        field: 'annotatedUser',
        baselineValue: null,
        requestedValue: 'teacher@example.org',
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

/** One field item of an import batch: the item names its fields and no status action. */
function importFieldItem(
  operationNumber,
  entityId,
  requestedValue = '/School B',
) {
  return updateItem(operationNumber, entityId, requestedValue);
}

/** One status item of an import batch: the action and its reason travel on the item. */
function importStatusItem(
  operationNumber,
  entityId,
  statusAction,
  deprovisionReason,
) {
  return {
    operationNumber,
    entityId,
    serialNumber: `S-${entityId}`,
    orgUnitPath: '/School A',
    fields: [],
    baselineValue: 'ACTIVE',
    statusAction,
    ...(deprovisionReason === undefined ? {} : { deprovisionReason }),
  };
}

/** The parts of one mixed round, grouped as `statusParts` groups them. */
function importPartsOf(changes) {
  const parts = [];
  for (const change of changes) {
    if ('fields' in change) {
      parts.push({
        id: `patch:${change.deviceId}`,
        callType: 'patch',
        deviceIds: [change.deviceId],
      });
      continue;
    }
    const last = parts.at(-1);
    if (
      last?.callType === 'status' &&
      last.action === change.action &&
      last.reason === change.deprovisionReason &&
      last.deviceIds.length < 50
    ) {
      last.deviceIds.push(change.deviceId);
      continue;
    }
    parts.push({
      id: `status:${parts.filter((part) => part.callType === 'status').length + 1}`,
      callType: 'status',
      action: change.action,
      reason: change.deprovisionReason,
      deviceIds: [change.deviceId],
    });
  }
  return parts;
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
  const calls = [];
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
    'cc.release_job_batch': () => {
      state.onRelease?.();
      return state.release;
    },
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
    calls,
    async query(sql, values) {
      sqls.push(sql);
      calls.push({ sql, values });
      return { rows: [{ result: handle(sql) }] };
    },
    async transaction(run) {
      return run({
        async query(sql, values) {
          sqls.push(sql);
          calls.push({ sql, values });
          if (!sql.includes('cc.publish_job_batch_result'))
            return { rows: [{ result: handle(sql) }] };
          const [, job, batch, , version, artifactId, counts, final] = values;
          state.publishCalls.push({
            version,
            artifactId,
            counts,
            final,
            nextPollAt: values[8],
            entities: JSON.parse(values[9]),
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
    async applyDeviceChanges(_credential, _customer, changes, signal, options) {
      state.signal = signal;
      state.roundsSeen.push({ kind: 'device-import-apply', changes, options });
      for (let start = 0; start < changes.length; start += chunkSize(options)) {
        if (signal.aborted) return;
        const chunk = changes.slice(start, start + chunkSize(options));
        const parts = importPartsOf(chunk);
        await options.onSend(parts);
        events.push(['send', parts.map((part) => part.id)]);
        calls.push(parts);
        for (const part of parts) {
          const failure = state.importPartFailure?.(part) ?? null;
          if (failure !== null) {
            events.push(['fail', part.id]);
            await options.onResponse({
              id: part.id,
              request: { id: part.id },
              attempts: failure.attempts,
              status: failure.status,
              outcome: { kind: 'failed', failure },
            });
            continue;
          }
          if (part.callType === 'patch') {
            const write = chunk.find(
              (change) =>
                'fields' in change && change.deviceId === part.deviceIds[0],
            );
            await options.onResponse({
              id: part.id,
              request: { id: part.id },
              attempts: { quota: 0, transient: 0 },
              status: 200,
              outcome: {
                kind: 'success',
                page: {
                  deviceId: part.deviceIds[0],
                  serialNumber: `S-${part.deviceIds[0]}`,
                  model: null,
                  assetTag: null,
                  orgUnitPath: '/School A',
                  lastContact: null,
                  annotatedLocation: write?.fields.annotatedLocation ?? null,
                  annotatedUser: null,
                  notes: null,
                  status: 'ACTIVE',
                },
                pageIndex: 0,
                hasNextPage: false,
              },
            });
            continue;
          }
          await options.onResponse({
            id: part.id,
            request: { id: part.id },
            attempts: { quota: 0, transient: 0 },
            status: 200,
            outcome: {
              kind: 'success',
              page: part.deviceIds.map((deviceId) => ({
                deviceId,
                outcome: state.importStatusOutcome ?? 'succeeded',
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

/** One ChromeOS device answer of the production reader. */
const directoryDeviceReply = (id, extra = {}) => ({
  status: 200,
  body: {
    deviceId: id,
    serialNumber: `S-${id}`,
    orgUnitPath: '/School A',
    status: 'ACTIVE',
    annotatedLocation: extra.annotatedLocation ?? null,
  },
});

/** One 429 answer with a Retry-After hint. */
const quotaReply = (seconds) => ({
  status: 429,
  body: { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } },
  headers: { 'Retry-After': String(seconds) },
});

/**
 * The production reader and the production batch service on one fake clock. The mock token client
 * replaces the OAuth exchange, so the retry, the hinted wait, and the stall clock all run the
 * shipped code without a live Google call.
 */
function productionReader(t, answer, outer, advance) {
  const google = fakeGoogle(answer, outer === undefined ? {} : { outer });
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    return { token: 'fixture-token' };
  });
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return {
      scopes: [...this.scopes],
      expiry_date: Date.now() + 3_500_000,
    };
  });
  t.mock.method(OAuth2Client.prototype, 'request', (options) =>
    google.client.request(options),
  );
  const clock = testClock(() => 0.5);
  const sleep = advance === undefined ? clock.sleep : advance(clock);
  return {
    google,
    clock,
    sleep,
    reader: new GoogleDeviceReader({
      batch: new GoogleBatchService({
        now: clock.now,
        sleep,
        random: clock.random,
      }),
      sleep,
      backoff: () => 0,
    }),
  };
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
  assert.deepEqual(versions[0].sending, ['1', '2']);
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

test('a divergent 2xx answer settles value-differs with the observed value', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    // Google accepts the write but answers another value than the one requested. The comparison
    // fails, and the answer is still the observation that the cache must show.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 200,
      outcome: {
        kind: 'success',
        pageIndex: 0,
        hasNextPage: false,
        page: {
          deviceId: id,
          serialNumber: `S-${id}`,
          model: null,
          assetTag: null,
          orgUnitPath: '/School A',
          lastContact: null,
          annotatedLocation: '/School C',
          annotatedUser: null,
          notes: null,
          status: 'ACTIVE',
        },
      },
    });
    await options.onBatch({ round: 1, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [
      final.items[0].outcome,
      final.items[0].reason,
      final.items[0].verifiedBy,
      final.items[0].googleStatus,
    ],
    ['failed', 'value-differs', 'write-response', 200],
  );
  assert.deepEqual(final.items[0].fields, [
    { field: 'annotatedLocation', observedValue: '/School C' },
  ]);
  // J2: the cache shows the state of Google, so the observed value of the answered item is the
  // published evidence even though the comparison failed.
  assert.deepEqual(fixtureValue.state.publishCalls.at(-1).entities, [
    {
      operationNumber: 1,
      deviceId: 'd1',
      source: 'write-response',
      observedAt: new Date(base + 1000).toISOString(),
      values: { annotatedLocation: '/School C' },
    },
  ]);
});

test('a successful transient retry records its history and the returned value', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    await options.onResponse(retryEvent(id));
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 1 },
      status: 200,
      outcome: {
        kind: 'success',
        pageIndex: 0,
        hasNextPage: false,
        page: {
          deviceId: id,
          serialNumber: `S-${id}`,
          model: null,
          assetTag: null,
          orgUnitPath: '/School A',
          lastContact: null,
          annotatedLocation: '/School B',
          annotatedUser: null,
          notes: null,
          status: 'ACTIVE',
        },
      },
    });
    await options.onBatch({ round: 2, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [
      final.items[0].outcome,
      final.items[0].transientRetries,
      final.items[0].verifiedBy,
    ],
    ['succeeded', 1, 'write-response'],
  );
  assert.deepEqual(final.items[0].fields, [
    { field: 'annotatedLocation', observedValue: '/School B' },
  ]);
});

test('one PATCH per device carries both fields and returns both observations', async () => {
  const fixtureValue = fixture();
  const writesSeen = [];
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    writesSeen.push(
      writes.map((write) => ({
        deviceId: write.deviceId,
        fields: { ...write.fields },
      })),
    );
    const ids = writes.map((write) => write.deviceId);
    await options.onSend(ids);
    for (const write of writes)
      await options.onResponse({
        id: write.deviceId,
        request: { id: write.deviceId },
        attempts: { quota: 0, transient: 0 },
        status: 200,
        outcome: {
          kind: 'success',
          pageIndex: 0,
          hasNextPage: false,
          page: {
            deviceId: write.deviceId,
            serialNumber: `S-${write.deviceId}`,
            model: null,
            assetTag: null,
            orgUnitPath: '/School A',
            lastContact: null,
            annotatedLocation: write.fields.annotatedLocation ?? null,
            annotatedUser: write.fields.annotatedUser ?? null,
            notes: null,
            status: 'ACTIVE',
          },
        },
      });
    await options.onBatch({ round: 1, sentCount: ids.length });
  };
  seedInput(fixtureValue.store, inputFile([twoFieldItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  // One write leaves for the device, with both requested values in the same PATCH.
  assert.deepEqual(writesSeen, [
    [
      {
        deviceId: 'd1',
        fields: {
          annotatedLocation: '/School B',
          annotatedUser: 'teacher@example.org',
        },
      },
    ],
  ]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items[0].outcome, 'succeeded');
  assert.deepEqual(final.items[0].fields, [
    { field: 'annotatedLocation', observedValue: '/School B' },
    { field: 'annotatedUser', observedValue: 'teacher@example.org' },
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
    resultFile(1, [resultItem(1, 'pending'), resultItem(2, 'pending')], ['1']),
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

test('a lost issuance answer settles the command unknown and never issued', async () => {
  // The port of check D1 of device-command-answers.integration.mjs: the issue POST leaves the
  // worker and its answer never arrives before the call ends. The old command job that D1 built
  // no longer exists, so the runner carries the rule: the item ends unknown, and the fan-in turns
  // that settlement into needs-review.
  const fixtureValue = fixture({ kind: 'device-command', action: 'reboot' });
  seedInput(fixtureValue.store, inputFile([commandItem(1, 'd1')]));
  let sent = 0;
  fixtureValue.reader.issueDeviceCommands = async (
    _credential,
    _customer,
    commands,
    _signal,
    options,
  ) => {
    sent += 1;
    await options.onSend(commands.map((command) => command.deviceId));
    // The POST left the worker, and the call ends before its answer arrives.
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-command' }),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(sent, 1);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [
      final.items[0].outcome,
      final.items[0].reason,
      final.items[0].googleStatus,
      final.items[0].commandId,
    ],
    ['unknown', 'ambiguous', null, null],
  );
  // No HTTP answer, so no stored status and no issued command.
  assert.equal(fixtureValue.reader.calls.length, 0);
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
    resultFile(1, [resultItem(1, 'pending'), resultItem(2, 'pending')], ['1']),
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

test('more than 250 unknown targets read back in bounded rounds', async () => {
  const fixtureValue = fixture();
  const count = 501;
  const items = Array.from({ length: count }, (_, index) =>
    updateItem(index + 1, `d${index + 1}`),
  );
  seedInput(fixtureValue.store, inputFile(items));
  // Every operation of the earlier version was in flight, so each one needs the read-back.
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(
      1,
      items.map((item) => resultItem(item.operationNumber, 'pending')),
      items.map((item) => String(item.operationNumber)),
    ),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(30_000),
  );
  assert.equal(answer.outcome, 'settled');
  // The read-back cuts its targets at the legal chunk of 250, not at the old five SQL settlements.
  assert.deepEqual(
    fixtureValue.state.readBacks.map((ids) => ids.length),
    [250, 250, 1],
  );
  assert.equal(
    new Set(fixtureValue.state.readBacks.flat()).size,
    count,
    'a target was read back twice or never',
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(
    final.items.filter(
      (item) => item.outcome === 'succeeded' && item.verifiedBy === 'read-back',
    ).length,
    count,
  );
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

test('the final publication applies the cancel request that commits before its lock', async () => {
  // R5: the reader fails before any write leaves, so the attempt records network-failure. The
  // cancel request commits after that record and before the final publication takes the job lock.
  const fixtureValue = fixture({
    cancelRequested: true,
    failure: { outcome: 'recorded', failure: 'network-failure' },
    renew: () => ({
      outcome: 'renewed',
      cancelRequested: true,
      stopReason: null,
    }),
  });
  fixtureValue.reader.patchDevices = async () => {
    throw new GoogleConnectionError('network-failure');
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  const versions = stagedVersions(fixtureValue.store);
  assert.equal(versions.length, 1);
  assert.deepEqual(
    versions[0].items.map((item) => [item.outcome, item.reason]),
    [['cancelled', 'cancelled']],
  );
  assert.deepEqual(JSON.parse(fixtureValue.state.publishCalls.at(-1).counts), {
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 1,
    expired: 0,
    issued: 0,
  });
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

test('a refused part fails its operation without a read-back or a job failure', async () => {
  const refusals = [
    {
      status: 403,
      kind: 'auth',
      reason: 'forbidden',
      outcomeReason: 'forbidden',
      jobFailure: 'permission-denied',
    },
    {
      status: 400,
      kind: 'rejected',
      reason: 'badRequest',
      outcomeReason: 'badRequest',
      jobFailure: null,
    },
    {
      status: 404,
      kind: 'not-found',
      reason: 'notFound',
      outcomeReason: 'not-found',
      jobFailure: null,
    },
  ];
  for (const refusal of refusals) {
    const fixtureValue = fixture();
    let reads = 0;
    let groups = 0;
    const reader = fixtureValue.reader;
    const states = reader.deviceStates.bind(reader);
    reader.deviceStates = async (...args) => {
      reads += 1;
      return states(...args);
    };
    reader.patchDevices = async (
      _credential,
      _customer,
      writes,
      _signal,
      options,
    ) => {
      groups += 1;
      await options.onSend(writes.map((write) => write.deviceId));
      for (const write of writes)
        await options.onResponse({
          id: write.deviceId,
          request: { id: write.deviceId },
          attempts: { quota: 0, transient: 0 },
          status: refusal.status,
          outcome: {
            kind: 'failed',
            failure: {
              kind: refusal.kind,
              status: refusal.status,
              reason: refusal.reason,
              attempts: { quota: 0, transient: 0 },
              body: null,
            },
          },
        });
      await options.onBatch({ round: 1, sentCount: writes.length });
    };
    seedInput(
      fixtureValue.store,
      inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
    );
    const answer = await runnerOf(fixtureValue).run(
      requestOf(),
      AbortSignal.timeout(5000),
    );
    assert.equal(answer.outcome, 'settled', `status ${refusal.status}`);
    assert.equal(
      answer.failure,
      refusal.jobFailure,
      `status ${refusal.status}`,
    );
    assert.equal(
      reads,
      0,
      `status ${refusal.status} read a refused operation back`,
    );
    assert.equal(groups, 1, `status ${refusal.status} sent a second round`);
    const final = stagedVersions(fixtureValue.store).at(-1);
    assert.deepEqual(
      final.items.map((item) => [item.outcome, item.reason, item.googleStatus]),
      [
        ['failed', refusal.outcomeReason, refusal.status],
        ['failed', refusal.outcomeReason, refusal.status],
      ],
      `status ${refusal.status}`,
    );
  }
});

test('a Redis failure keeps the publication row for the relay', async () => {
  const fixtureValue = fixture({ publishedIds: ['d1'] });
  let increments = 0;
  fixtureValue.cache.increment = async () => {
    increments += 1;
    throw new EntityCacheError();
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  // The publication carries a device, so the cache call runs and fails. The settlement stands.
  assert.equal(increments, 2, 'the failure hook did not run');
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  // The publication row stays for the relay, so the worker completes none.
  assert.equal(
    fixtureValue.database.sqls.filter((sql) =>
      sql.includes('cc.complete_job_publications'),
    ).length,
    0,
    'the worker completed the publication row after a Redis failure',
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [['succeeded', null]],
  );
  assert.equal(fixtureValue.state.publishCalls.at(-1).final, true);
});

test('a successful publication completes the row that the relay would keep', async () => {
  // The control of the Redis case: the same device-bearing publication, with a working cache,
  // completes each committed row. Without this case the "completed none" assertion would hold
  // even when the publication never reached the cache at all.
  const fixtureValue = fixture({ publishedIds: ['d1'] });
  let increments = 0;
  fixtureValue.cache.increment = async () => {
    increments += 1;
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  assert.equal(increments, 2, 'the publication did not reach the cache');
  assert.equal(
    fixtureValue.database.sqls.filter((sql) =>
      sql.includes('cc.complete_job_publications'),
    ).length,
    2,
    'the successful publication left its row for the relay',
  );
});

test('a lost request then a refusal is read back to succeeded with the refusal kept', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    // The request leaves and its answer is lost, so the round records a retry.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 0,
      outcome: {
        kind: 'retry',
        failure: {
          kind: 'transient',
          status: 0,
          reason: 'timeout',
          attempts: { quota: 0, transient: 0 },
          body: null,
        },
        retryInMs: 1_000,
      },
    });
    // The retry then receives an auth refusal. The refusal is the failure of the attempt.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 1 },
      status: 403,
      outcome: {
        kind: 'failed',
        failure: {
          kind: 'auth',
          status: 403,
          reason: 'forbidden',
          attempts: { quota: 0, transient: 1 },
          body: null,
        },
      },
    });
    await options.onBatch({ round: 2, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5000));
  assert.equal(answer.outcome, 'settled');
  // The refusal after a lost request keeps the job failure while the read-back proves the write.
  assert.equal(answer.failure, 'permission-denied');
  assert.deepEqual(fixtureValue.state.readBacks, [['d1']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [
      final.items[0].outcome,
      final.items[0].reason,
      final.items[0].verifiedBy,
      final.items[0].transientRetries,
    ],
    ['succeeded', null, 'read-back', 1],
  );
  assert.deepEqual(final.items[0].fields, [
    { field: 'annotatedLocation', observedValue: '/School B' },
  ]);
});

test('a recorded job failure does not abort the read-back across a renewal tick', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture();
  // 031:400-402 answers every renewal with COALESCE(batch.stop_reason, job.failure), so a
  // failure that is already recorded comes back as the stop of the batch on the next tick.
  const recorded = () =>
    fixtureValue.database.calls.some(({ sql }) =>
      sql.includes('cc.record_job_batch_failure'),
    );
  fixtureValue.state.renew = () => ({
    outcome: 'renewed',
    cancelRequested: false,
    stopReason: recorded() ? 'permission-denied' : null,
  });
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    // The request applies and its answer is lost, so the round records a retry.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 0,
      outcome: {
        kind: 'retry',
        failure: {
          kind: 'transient',
          status: 0,
          reason: 'timeout',
          attempts: { quota: 0, transient: 0 },
          body: null,
        },
        retryInMs: 12_000,
      },
    });
    // The retry then meets an auth refusal. The item settles unknown and the attempt records
    // permission-denied.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 1 },
      status: 403,
      outcome: {
        kind: 'failed',
        failure: {
          kind: 'auth',
          status: 403,
          reason: 'forbidden',
          attempts: { quota: 0, transient: 1 },
          body: null,
        },
      },
    });
    await options.onBatch({ round: 2, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
    sleep: async (milliseconds, signal) => {
      fixtureValue.state.clockMs += milliseconds;
      // The 30 s lease tick of section 6.2 lands inside the 30 s read-back wait of 5.7.
      harness.fireInterval(30_000);
      await new Promise((resolve) => setImmediate(resolve));
      return !signal.aborted;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-denied');
  // A renewal that reports the recorded failure must not cancel the read-back that section
  // 6.3 places before the final version.
  assert.deepEqual(fixtureValue.state.readBacks, [['d1']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [final.items[0].outcome, final.items[0].reason, final.items[0].verifiedBy],
    ['succeeded', null, 'read-back'],
  );
  assert.deepEqual(JSON.parse(fixtureValue.state.publishCalls.at(-1).counts), {
    succeeded: 1,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 0,
  });
});

test('a renewal that answers before the failure report still reads the accepted failure back', async () => {
  // The database commits the failure before its answer reaches the worker, and the renewal
  // reads the committed row on another pool connection. Both accepted first failures are
  // exercised, so an exemption that only knows the local code cannot pass.
  for (const accepted of ['permission-denied', 'permission-changed']) {
    const harness = timerHarness();
    const fixtureValue = fixture();
    let committed = false;
    let renewalTicks = 0;
    let abortedBeforeReport = null;
    let letRenewalAnswer;
    const renewalAnswered = new Promise((resolve) => {
      letRenewalAnswer = resolve;
    });
    fixtureValue.state.failure = {
      outcome: 'recorded',
      failure: accepted,
    };
    fixtureValue.state.renew = () => ({
      outcome: 'renewed',
      cancelRequested: false,
      // 031:400-402 answers COALESCE(batch.stop_reason, job.failure). Once the report commits,
      // every renewal answers the accepted failure.
      stopReason: committed ? accepted : null,
    });
    const originalQuery = fixtureValue.database.query;
    fixtureValue.database.query = async (sql, values) => {
      const answer = originalQuery(sql, values);
      if (sql.includes('cc.record_job_batch_failure')) {
        // The function commits the failure on its connection. The lease tick reads it on
        // another connection, and its answer arrives before the recording answer.
        committed = true;
        renewalTicks = harness.fireInterval(30_000);
        if (renewalTicks === 0) letRenewalAnswer();
        await renewalAnswered;
        // One turn for periodicRenewal to take its abort decision before this answer arrives.
        await new Promise((resolve) => setImmediate(resolve));
        abortedBeforeReport = fixtureValue.state.callSignal.aborted;
      }
      const rows = await answer;
      if (sql.includes('cc.renew_job_batch_lease')) letRenewalAnswer();
      return rows;
    };
    seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
    fixtureValue.reader.patchDevices = async (
      _credential,
      _customer,
      writes,
      signal,
      options,
    ) => {
      fixtureValue.state.callSignal = signal;
      const id = writes[0].deviceId;
      await options.onSend([id]);
      // The request applies and its answer is lost, so the round records a retry.
      await options.onResponse({
        id,
        request: { id },
        attempts: { quota: 0, transient: 0 },
        status: 0,
        outcome: {
          kind: 'retry',
          failure: {
            kind: 'transient',
            status: 0,
            reason: 'timeout',
            attempts: { quota: 0, transient: 0 },
            body: null,
          },
          retryInMs: 12_000,
        },
      });
      // The retry then meets an auth refusal. The item settles unknown and the attempt reports
      // permission-denied.
      await options.onResponse({
        id,
        request: { id },
        attempts: { quota: 0, transient: 1 },
        status: 403,
        outcome: {
          kind: 'failed',
          failure: {
            kind: 'auth',
            status: 403,
            reason: 'forbidden',
            attempts: { quota: 0, transient: 1 },
            body: null,
          },
        },
      });
      await options.onBatch({ round: 2, sentCount: 1 });
    };
    const answer = await runnerOf(fixtureValue, {
      timers: harness.timers,
      sleep: async (milliseconds, signal) => {
        fixtureValue.state.clockMs += milliseconds;
        return !signal.aborted;
      },
    }).run(requestOf(), AbortSignal.timeout(5_000));
    assert.equal(renewalTicks, 1);
    // The renewal that reports this attempt's own failure must not abort the call signal, even
    // when its answer arrives before the report that names the accepted failure.
    assert.equal(abortedBeforeReport, false);
    assert.equal(answer.outcome, 'settled');
    assert.equal(answer.failure, accepted);
    assert.deepEqual(fixtureValue.state.readBacks, [['d1']]);
    const final = stagedVersions(fixtureValue.store).at(-1);
    assert.deepEqual(
      [
        final.items[0].outcome,
        final.items[0].reason,
        final.items[0].verifiedBy,
      ],
      ['succeeded', null, 'read-back'],
    );
    assert.deepEqual(
      JSON.parse(fixtureValue.state.publishCalls.at(-1).counts),
      {
        succeeded: 1,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        expired: 0,
        issued: 0,
      },
    );
  }
});

test('an invalid_scope part answer records the scope failure of the observation', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    // Google answers the part with an auth failure whose body names invalid_scope. The worker
    // must detect the scope code and forward it as its own failure of the observation.
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 403,
      outcome: {
        kind: 'failed',
        failure: {
          kind: 'auth',
          status: 403,
          reason: 'invalid_scope',
          attempts: { quota: 0, transient: 0 },
          body: { error: { errors: [{ reason: 'invalid_scope' }] } },
        },
      },
    });
    await options.onBatch({ round: 1, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'scope-mismatch');
  const recorded = fixtureValue.database.calls.find(({ sql }) =>
    sql.includes('cc.record_job_batch_failure'),
  );
  assert.ok(recorded, 'the worker recorded no job failure');
  // [customer, job, batch, attempt, failure, scope failure]
  assert.deepEqual(recorded.values.slice(4), [
    'scope-mismatch',
    'scope-mismatch',
  ]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [
      final.items[0].outcome,
      final.items[0].reason,
      final.items[0].googleStatus,
    ],
    ['failed', 'invalid_scope', 403],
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

test('a hinted quota stall retries past the old count and settles on the fake clock', async (t) => {
  const fixtureValue = fixture();
  fixtureValue.state.settings = {
    ...settings,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 1,
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const { google, clock, reader } = productionReader(
    t,
    perKey({
      d1: [
        ...Array(50).fill(quotaReply(1)),
        directoryDeviceReply('d1', { annotatedLocation: '/School B' }),
      ],
    }),
  );
  fixtureValue.reader = reader;
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [final.items[0].outcome, final.items[0].quotaRetries],
    ['succeeded', 50],
  );
  assert.equal(google.sent.length, 51, '50 retries then the success');
  assert.equal(clock.waits.length, 50);
  assert.deepEqual(
    new Set(clock.waits),
    new Set([1_050]),
    'every hinted wait is capped at one second plus five percent',
  );
});

test('a quota stall past the time limit settles the open item failed', async (t) => {
  const fixtureValue = fixture();
  fixtureValue.state.settings = {
    ...settings,
    quotaTimeLimitSeconds: 2,
    quotaMaxWaitSeconds: 1,
  };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const { google, clock, reader } = productionReader(
    t,
    perKey({
      d1: [directoryDeviceReply('d1', { annotatedLocation: '/School B' })],
      d2: Array(100).fill(quotaReply(1)),
    }),
  );
  fixtureValue.reader = reader;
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
  assert.equal(
    google.sent.flat().filter((part) => part.key === 'd2').length,
    3,
    'the retry that would pass the limit never reaches the transport',
  );
  assert.ok(
    clock.waits.every((wait) => wait <= 1_050),
    JSON.stringify(clock.waits),
  );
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

/** A timer double that a test fires by hand. */
function timerHarness() {
  const timeouts = [];
  const intervals = [];
  return {
    timeouts,
    intervals,
    timers: {
      setTimeout(handler, milliseconds) {
        const handle = { handler, milliseconds, cleared: false };
        timeouts.push(handle);
        return handle;
      },
      clearTimeout(handle) {
        if (handle) handle.cleared = true;
      },
      setInterval(handler, milliseconds) {
        const handle = { handler, milliseconds, cleared: false };
        intervals.push(handle);
        return handle;
      },
      clearInterval(handle) {
        if (handle) handle.cleared = true;
      },
    },
    fireTimeout(milliseconds) {
      for (const handle of timeouts)
        if (handle.milliseconds === milliseconds && !handle.cleared) {
          handle.cleared = true;
          handle.handler();
          return true;
        }
      return false;
    },
    fireInterval(milliseconds) {
      let fired = 0;
      for (const handle of intervals)
        if (handle.milliseconds === milliseconds && !handle.cleared) {
          handle.handler();
          fired += 1;
        }
      return fired;
    },
  };
}

/** A transient retry answer of one request. */
function retryEvent(id) {
  const attempts = { quota: 0, transient: 1 };
  return {
    id,
    request: { id },
    attempts,
    status: 503,
    outcome: {
      kind: 'retry',
      failure: {
        kind: 'transient',
        status: 503,
        reason: null,
        attempts,
        body: null,
      },
      retryInMs: 1_000,
    },
  };
}

/** The J14 failure of one request after the quota time limit. */
function quotaLimitEvent(id, attempts = { quota: 2, transient: 0 }) {
  return {
    id,
    request: { id },
    attempts,
    status: 0,
    outcome: {
      kind: 'failed',
      failure: {
        kind: 'quota',
        status: 0,
        reason: 'quota-time-limit',
        attempts,
        body: null,
      },
    },
  };
}

test('a valid input file above the old 2 MiB guess is read and settled', async () => {
  const fixtureValue = fixture();
  const value = 'x'.repeat(1_024);
  const items = Array.from({ length: 1_000 }, (_, index) => ({
    operationNumber: index + 1,
    entityId: `d${index + 1}`,
    serialNumber: `S-${index + 1}`,
    orgUnitPath: '/School A',
    fields: [
      {
        field: 'annotatedLocation',
        baselineValue: value,
        requestedValue: value,
      },
    ],
  }));
  const text = JSON.stringify(inputFile(items));
  assert.ok(
    Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024,
    'the fixture must exceed the previous 2 MiB cap',
  );
  assert.ok(Buffer.byteLength(text, 'utf8') < JOB_BATCH_INPUT_MAX_BYTES);
  fixtureValue.store.files.set(inputArtifactId, text);
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(30_000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items.length, 1_000);
  assert.deepEqual(final.items[999].fields, [
    { field: 'annotatedLocation', observedValue: value },
  ]);
});

test('a fatal batch response still waits 30 s before the read-back', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    await options.onSend(writes.map((write) => write.deviceId));
    throw new BatchServiceError(
      'malformed-response',
      'The multipart answer is malformed.',
    );
  };
  fixtureValue.state.readBackAt = null;
  const reader = fixtureValue.reader;
  const states = reader.deviceStates.bind(reader);
  reader.deviceStates = async (...args) => {
    fixtureValue.state.readBackAt = fixtureValue.state.clockMs;
    return states(...args);
  };
  const sleeps = [];
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  // The first sleep is 29 s because the database clock read after it advances one second; the
  // read-back starts at least 30 s after the request-end stamp.
  assert.ok(
    sleeps.reduce((sum, value) => sum + value, 0) >= 29_000,
    `the runner waited ${JSON.stringify(sleeps)}`,
  );
  assert.ok(
    fixtureValue.state.readBackAt > 0,
    'the read-back ran after the wait',
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items[0].outcome, 'succeeded');
  assert.equal(final.items[0].verifiedBy, 'read-back');
});

test('a fatal batch answer keeps its 2xx and reads the unanswered sibling back', async () => {
  const fixtureValue = fixture();
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const [answered, unanswered] = writes.map((write) => write.deviceId);
    await options.onSend([answered, unanswered]);
    // The first item receives its 2xx page. The second leaves and the call dies before any answer.
    await options.onResponse({
      id: answered,
      request: { id: answered },
      attempts: { quota: 0, transient: 0 },
      status: 200,
      outcome: {
        kind: 'success',
        pageIndex: 0,
        hasNextPage: false,
        page: {
          deviceId: answered,
          serialNumber: `S-${answered}`,
          model: null,
          assetTag: null,
          orgUnitPath: '/School A',
          lastContact: null,
          annotatedLocation: '/School B',
          annotatedUser: null,
          notes: null,
          status: 'ACTIVE',
        },
      },
    });
    throw new BatchServiceError(
      'malformed-response',
      'The multipart answer is malformed.',
    );
  };
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5000));
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'invalid-response');
  // Only the unanswered item needs the read-back; the answered 2xx keeps its own observation.
  assert.deepEqual(fixtureValue.state.readBacks, [['d2']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.verifiedBy]),
    [
      ['succeeded', 'write-response'],
      ['succeeded', 'read-back'],
    ],
  );
});

test('a preserved unknown result stays while a recovered sending item is read back', async () => {
  const fixtureValue = fixture();
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2'), updateItem(3, 'd3')]),
  );
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(
      1,
      [
        resultItem(1, 'unknown', { reason: 'verification-failed' }),
        resultItem(2, 'pending'),
        resultItem(3, 'pending'),
      ],
      ['2'],
    ),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(fixtureValue.state.readBacks, [['d2']]);
  assert.deepEqual(fixtureValue.reader.calls, [['d3']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason, item.verifiedBy]),
    [
      ['unknown', 'verification-failed', null],
      ['succeeded', null, 'read-back'],
      ['succeeded', null, 'write-response'],
    ],
  );
});

test('a graceful stop whose publication reads a cancel cancels the unsent items', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    onPublish: (version) => {
      if (version === 2) fixtureValue.state.cancelRequested = true;
    },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 200,
      outcome: {
        kind: 'success',
        page: {
          deviceId: id,
          serialNumber: `S-${id}`,
          orgUnitPath: '/School A',
          annotatedLocation: '/School B',
          status: 'ACTIVE',
        },
        pageIndex: 0,
        hasNextPage: false,
      },
    });
    await options.onBatch({ round: 1, sentCount: 1 });
    harness.fireTimeout(55 * 60_000);
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  const versions = stagedVersions(fixtureValue.store);
  const final = versions.at(-1);
  assert.deepEqual(final.sending, []);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['succeeded', null],
      ['cancelled', 'cancelled'],
    ],
  );
  assert.equal(
    versions.length,
    3,
    JSON.stringify(versions.map((v) => v.version)),
  );
});

test('a release that reads a cancel cancels the unsent items', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    release: { outcome: 'rejected', reason: 'cancel-requested' },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async () => {
    harness.fireTimeout(55 * 60_000);
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  assert.ok(
    fixtureValue.database.sqls.some((sql) =>
      sql.includes('cc.release_job_batch'),
    ),
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => item.outcome),
    ['cancelled', 'cancelled'],
  );
});

test('a release that reads a stop skips the unsent items with the accepted failure', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture({
    release: { outcome: 'rejected', reason: 'stopped' },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  fixtureValue.state.renew = () => ({
    outcome: 'renewed',
    cancelRequested: false,
    stopReason: 'permission-changed',
  });
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async () => {
    harness.fireTimeout(55 * 60_000);
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-changed');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['skipped', 'permission-changed'],
      ['skipped', 'permission-changed'],
    ],
  );
});

test('the accepted first job failure is the failure of the attempt', async () => {
  const fixtureValue = fixture({
    failure: { outcome: 'recorded', failure: 'permission-changed' },
  });
  fixtureValue.cipher.open = () => {
    throw new Error('cannot open');
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-changed');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [final.items[0].outcome, final.items[0].reason],
    ['skipped', 'permission-changed'],
  );
});

test('a credential failure that meets a cancel request cancels every item', async () => {
  const fixtureValue = fixture({
    failure: { outcome: 'rejected', reason: 'cancel-requested' },
  });
  fixtureValue.cipher.open = () => {
    throw new Error('cannot open');
  };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['cancelled', 'cancelled'],
      ['cancelled', 'cancelled'],
    ],
  );
});

test('a status quota stall maps the parts of the whole call', async () => {
  const fixtureValue = fixture({ kind: 'device-status', action: 'disable' });
  const items = Array.from({ length: 51 }, (_, index) =>
    statusItem(index + 1, `d${index + 1}`),
  );
  seedInput(fixtureValue.store, inputFile(items));
  fixtureValue.reader.changeDeviceStatus = async (
    _credential,
    _customer,
    changes,
    _signal,
    options,
  ) => {
    const ids = changes.map((change) => change.deviceId);
    const parts = [
      { id: 'part-1', action: 'disable', deviceIds: ids.slice(0, 50) },
      { id: 'part-2', action: 'disable', deviceIds: ids.slice(50) },
    ];
    await options.onSend(parts);
    await options.onResponse(retryEvent('part-1'));
    await options.onResponse(retryEvent('part-2'));
    // Only the first part is due for the next round; the second waits for a later retry.
    await options.onSend([parts[0]]);
    const attempts = { quota: 2, transient: 0 };
    await options.onResponse(quotaLimitEvent('part-1', attempts));
    await options.onResponse(quotaLimitEvent('part-2', attempts));
    await options.onBatch({ round: 2, sentCount: 50 });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-status' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items.length, 51);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    Array(51).fill(['failed', 'quota-time-limit']),
  );
});

test('a quota-limit failure after a transient retry is failed, not unknown', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    await options.onResponse(quotaLimitEvent(id, { quota: 1, transient: 1 }));
    await options.onBatch({ round: 1, sentCount: 1 });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [final.items[0].outcome, final.items[0].reason],
    ['failed', 'quota-time-limit'],
  );
});

test('a failed read-back settles its verification target verification-failed', async () => {
  for (const mode of ['throw', 'failed-state', 'missing-answer']) {
    const fixtureValue = fixture();
    seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
    seedCurrent(
      fixtureValue.store,
      fixtureValue.state,
      resultFile(1, [resultItem(1, 'pending')], ['1']),
    );
    fixtureValue.reader.deviceStates = async () => {
      if (mode === 'throw')
        throw new GoogleConnectionError('permission-denied');
      if (mode === 'failed-state')
        return [{ deviceId: 'd1', status: 'failed' }];
      return [];
    };
    const answer = await runnerOf(fixtureValue).run(
      requestOf(),
      AbortSignal.timeout(5_000),
    );
    assert.equal(answer.outcome, 'settled', mode);
    const final = stagedVersions(fixtureValue.store).at(-1);
    assert.deepEqual(
      [final.items[0].outcome, final.items[0].reason],
      ['unknown', 'verification-failed'],
      mode,
    );
  }
});

/** One round that ends without a 2xx answer, so the item is settled unknown. */
function ambiguousRound(options) {
  return async (_credential, _customer, writes) => {
    const ids = writes.map((write) => write.deviceId);
    await options.onSend(ids);
    await options.onResponse(retryEvent(ids[0]));
    await options.onBatch({ round: 1, sentCount: ids.length });
  };
}

test('a worker stop during the final read-back releases the batch', async () => {
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  const controller = new AbortController();
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    await ambiguousRound(options)(_credential, _customer, writes);
  };
  fixtureValue.reader.deviceStates = async () => {
    controller.abort();
    throw new GoogleConnectionError('network-failure');
  };
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), controller.signal);
  assert.equal(answer.outcome, 'released');
  assert.ok(
    fixtureValue.database.sqls.some((sql) =>
      sql.includes('cc.release_job_batch'),
    ),
  );
  const published = stagedVersions(fixtureValue.store);
  assert.deepEqual(published.at(-1).sending, []);
});

test('the 55-minute stop during the final read-back releases within 15 seconds', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture();
  fixtureValue.state.onRelease = () => {
    fixtureValue.state.releaseAt = fixtureValue.state.clockMs;
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    await ambiguousRound(options)(_credential, _customer, writes);
  };
  fixtureValue.reader.deviceStates = async () => {
    throw new Error('the shutdown path must not read back');
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      harness.fireTimeout(55 * 60_000);
      fixtureValue.state.gracefulAt = fixtureValue.state.clockMs;
      return false;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'released');
  assert.ok(fixtureValue.state.releaseAt !== undefined);
  assert.ok(
    fixtureValue.state.releaseAt - fixtureValue.state.gracefulAt <= 15_000,
    `the release took ${fixtureValue.state.releaseAt - fixtureValue.state.gracefulAt} ms`,
  );
});

test('a watchdog during the final read-back releases the batch', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    await ambiguousRound(options)(_credential, _customer, writes);
  };
  fixtureValue.reader.deviceStates = async () => {
    harness.fireTimeout(150_000);
    throw new GoogleConnectionError('network-failure');
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'released');
});

test('the renewal keeps running during the final read-back', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture();
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    _signal,
    options,
  ) => {
    await ambiguousRound(options)(_credential, _customer, writes);
  };
  const states = fixtureValue.reader.deviceStates.bind(fixtureValue.reader);
  fixtureValue.reader.deviceStates = async (...args) => {
    for (let tick = 0; tick < 3; tick += 1) {
      harness.fireInterval(30_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return states(...args);
  };
  const before = fixtureValue.state.renewCalls;
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  assert.ok(
    fixtureValue.state.renewCalls >= before + 3,
    `renewals during the read-back: ${fixtureValue.state.renewCalls - before}`,
  );
});

test('a quota-stalled final read-back keeps the renewal running on the fake clock', async (t) => {
  const harness = timerHarness();
  const fixtureValue = fixture();
  fixtureValue.state.settings = {
    ...settings,
    quotaTimeLimitSeconds: 3600,
    quotaMaxWaitSeconds: 60,
  };
  seedInput(fixtureValue.store, inputFile([updateItem(1, 'd1')]));
  // A malformed write answer stamps the sent item without settling it. The final read-back then
  // stalls on hinted quota answers for 50 rounds before it finds the device.
  let boundary = 0;
  const { clock, sleep, reader, google } = productionReader(
    t,
    perKey({
      d1: [
        ...Array(50).fill(quotaReply(30)),
        directoryDeviceReply('d1', { annotatedLocation: '/School B' }),
      ],
    }),
    (round) =>
      round === 0
        ? {
            status: 200,
            headers: { 'content-type': 'text/html' },
            data: '<html>',
          }
        : undefined,
    (fakeClock) => async (milliseconds, signal) => {
      const progressed = await fakeClock.sleep(milliseconds, signal);
      const reached = Math.floor(fakeClock.time / 30_000);
      while (boundary < reached) {
        boundary += 1;
        harness.fireInterval(30_000);
      }
      return progressed;
    },
  );
  fixtureValue.reader = reader;
  const before = fixtureValue.state.renewCalls;
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
    sleep: async (milliseconds, signal) => {
      await sleep(milliseconds, signal);
      return !signal.aborted;
    },
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    [final.items[0].outcome, final.items[0].verifiedBy],
    ['succeeded', 'read-back'],
  );
  assert.equal(
    google.sent.flat().filter((part) => part.key === 'd1').length,
    52,
    'the write, then the 50 quota-stalled GET rounds and the success',
  );
  assert.ok(
    fixtureValue.state.renewCalls - before >= 50,
    `renewals during the quota stall: ${fixtureValue.state.renewCalls - before}`,
  );
  assert.ok(clock.time >= 50 * 30_000, `virtual stall time: ${clock.time}`);
});

test('a command poll is scheduled from the final settlement, not its round', async () => {
  const fixtureValue = fixture({ kind: 'device-command', action: 'reboot' });
  seedInput(
    fixtureValue.store,
    inputFile([commandItem(1, 'd1'), commandItem(2, 'd2')]),
  );
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  const reader = fixtureValue.reader;
  const issue = reader.issueDeviceCommands.bind(reader);
  reader.issueDeviceCommands = async (...args) => {
    const [credential, customer, commands, signal, options] = args;
    let rounds = 0;
    return issue(credential, customer, commands, signal, {
      ...options,
      onSend: async (ids) => {
        rounds += 1;
        if (rounds === 2) {
          fixtureValue.state.clockMs += 60_000;
          fixtureValue.state.secondRoundAt = fixtureValue.state.clockMs;
        }
        return options.onSend(ids);
      },
    });
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-command' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'awaiting-devices');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.equal(final.items[0].outcome, 'issued');
  assert.ok(
    Date.parse(final.items[0].pollAfter) >=
      fixtureValue.state.secondRoundAt + 15_000,
    `pollAfter ${final.items[0].pollAfter}, second round at ${fixtureValue.state.secondRoundAt}`,
  );
  assert.equal(
    fixtureValue.state.publishCalls.at(-1).nextPollAt,
    final.items[0].pollAfter,
  );
});

test('a preserved status unknown stays while a recovered status item is read back', async () => {
  const fixtureValue = fixture({ kind: 'device-status', action: 'disable' });
  fixtureValue.state.readBackStatus = 'DISABLED';
  seedInput(
    fixtureValue.store,
    inputFile([statusItem(1, 'd1'), statusItem(2, 'd2')]),
  );
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(
      1,
      [
        resultItem(1, 'unknown', { reason: 'verification-failed' }),
        resultItem(2, 'pending'),
      ],
      ['2'],
    ),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-status' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(fixtureValue.state.readBacks, [['d2']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason, item.verifiedBy]),
    [
      ['unknown', 'verification-failed', null],
      ['succeeded', null, 'read-back'],
    ],
  );
});

test('a shutdown publication that reads a stop skips the unsent items', async () => {
  const harness = timerHarness();
  const fixtureValue = fixture({
    publishedIds: ['d1'],
    onPublish: (version) => {
      if (version === 1) fixtureValue.state.stopReason = 'permission-changed';
    },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async () => {
    harness.fireTimeout(55 * 60_000);
  };
  const answer = await runnerOf(fixtureValue, {
    timers: harness.timers,
  }).run(requestOf(), AbortSignal.timeout(5_000));
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-changed');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['skipped', 'permission-changed'],
      ['skipped', 'permission-changed'],
    ],
  );
});

test('a competing failure uses the accepted first failure and keeps resolved items', async () => {
  const fixtureValue = fixture({
    failure: { outcome: 'recorded', failure: 'permission-changed' },
  });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 1 };
  seedInput(
    fixtureValue.store,
    inputFile([updateItem(1, 'd1'), updateItem(2, 'd2')]),
  );
  fixtureValue.reader.patchDevices = async (
    _credential,
    _customer,
    writes,
    signal,
    options,
  ) => {
    const id = writes[0].deviceId;
    await options.onSend([id]);
    await options.onResponse({
      id,
      request: { id },
      attempts: { quota: 0, transient: 0 },
      status: 200,
      outcome: {
        kind: 'success',
        page: {
          deviceId: id,
          serialNumber: `S-${id}`,
          orgUnitPath: '/School A',
          annotatedLocation: '/School B',
          status: 'ACTIVE',
        },
        pageIndex: 0,
        hasNextPage: false,
      },
    });
    await options.onBatch({ round: 1, sentCount: 1 });
    throw new GoogleConnectionError('network-failure');
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf(),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, 'permission-changed');
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['succeeded', null],
      ['skipped', 'permission-changed'],
    ],
  );
});

test('a mixed import batch sends every item of a round in one request', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  seedInput(
    fixtureValue.store,
    inputFile([
      importFieldItem(1, 'd1'),
      importStatusItem(2, 'd1', 'disable'),
      importStatusItem(3, 'd2', 'disable'),
      importStatusItem(4, 'd3', 'reenable'),
      importStatusItem(
        5,
        'd4',
        'deprovision',
        'DEPROVISION_REASON_RETIRING_DEVICE',
      ),
      importStatusItem(
        6,
        'd5',
        'deprovision',
        'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT',
      ),
      importFieldItem(7, 'd6'),
    ]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.equal(answer.failure, null);
  // One round and one request, whatever the call types of its items.
  assert.equal(fixtureValue.state.roundsSeen.length, 1);
  assert.equal(fixtureValue.state.roundsSeen[0].kind, 'device-import-apply');
  assert.equal(fixtureValue.state.roundsSeen[0].changes.length, 7);
  assert.equal(fixtureValue.reader.calls.length, 1);
  // One PATCH part per field item, and one status part per action and reason.
  const parts = fixtureValue.reader.calls[0];
  assert.deepEqual(
    parts.map((part) => [part.id, part.callType, part.deviceIds]),
    [
      ['patch:d1', 'patch', ['d1']],
      ['patch:d6', 'patch', ['d6']],
      ['status:1', 'status', ['d1', 'd2']],
      ['status:2', 'status', ['d3']],
      ['status:3', 'status', ['d5']],
      ['status:4', 'status', ['d4']],
    ],
  );
  // A status part carries one action and one reason.
  assert.deepEqual(
    parts
      .filter((part) => part.callType === 'status')
      .map((part) => [part.action, part.reason ?? null]),
    [
      ['disable', null],
      ['reenable', null],
      ['deprovision', 'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT'],
      ['deprovision', 'DEPROVISION_REASON_RETIRING_DEVICE'],
    ],
  );
  // The round version lists operation numbers in part order. A device that holds a field item
  // and a status item contributes two numbers.
  const versions = stagedVersions(fixtureValue.store);
  assert.deepEqual(versions[0].sending, ['1', '7', '2', '3', '4', '6', '5']);
  assert.deepEqual(
    versions[0].items.map((item) => item.outcome),
    Array(7).fill('pending'),
  );
  const final = versions.at(-1);
  assert.deepEqual(final.sending, []);
  assert.deepEqual(
    final.items.map((item) => [item.operationNumber, item.outcome]),
    [
      [1, 'succeeded'],
      [2, 'succeeded'],
      [3, 'succeeded'],
      [4, 'succeeded'],
      [5, 'succeeded'],
      [6, 'succeeded'],
      [7, 'succeeded'],
    ],
  );
  // Each item keeps the entity value of its own type: fields for a field item, status for a
  // status item, of the action that item names.
  assert.deepEqual(
    fixtureValue.state.publishCalls
      .at(-1)
      .entities.map((element) => [
        element.operationNumber,
        element.deviceId,
        element.values,
      ]),
    [
      [1, 'd1', { annotatedLocation: '/School B' }],
      [2, 'd1', { status: 'DISABLED' }],
      [3, 'd2', { status: 'DISABLED' }],
      [4, 'd3', { status: 'ACTIVE' }],
      [5, 'd4', { status: 'DEPROVISIONED' }],
      [6, 'd5', { status: 'DEPROVISIONED' }],
      [7, 'd6', { annotatedLocation: '/School B' }],
    ],
  );
});

test('a mixed import batch cuts rounds at the limit and keeps one request in flight', async (t) => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 4 };
  seedInput(
    fixtureValue.store,
    inputFile([
      importFieldItem(1, 'd1'),
      importStatusItem(2, 'd2', 'disable'),
      importFieldItem(3, 'd3'),
      importStatusItem(4, 'd4', 'disable'),
      importFieldItem(5, 'd5'),
      importStatusItem(6, 'd6', 'disable'),
      importFieldItem(7, 'd7'),
      importStatusItem(8, 'd8', 'disable'),
      importFieldItem(9, 'd9'),
      importStatusItem(10, 'd10', 'disable'),
    ]),
  );
  const { google, reader } = productionReader(t, (part) =>
    part.method === 'PATCH'
      ? directoryDeviceReply(part.key, {
          annotatedLocation: part.body.annotatedLocation,
        })
      : {
          status: 200,
          body: {
            changeChromeOsDeviceStatusResults: part.body.deviceIds.map(
              (deviceId) => ({ deviceId, response: {} }),
            ),
          },
        },
  );
  fixtureValue.reader = reader;
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(
    stagedVersions(fixtureValue.store)
      .at(-1)
      .items.map((item) => item.outcome),
    Array(10).fill('succeeded'),
  );
  // Three rounds of four, four, and two items. The status part of a round carries both devices.
  assert.equal(google.sent.length, 3);
  assert.deepEqual(
    google.sent.map((parts) => parts.length),
    [3, 3, 2],
  );
  const itemCount = (parts) =>
    parts.reduce(
      (total, part) =>
        total + (part.method === 'PATCH' ? 1 : part.body.deviceIds.length),
      0,
    );
  assert.deepEqual(google.sent.map(itemCount), [4, 4, 2]);
  // One call keeps one request in flight.
  assert.equal(google.state.maxActive, 1);
  const versions = stagedVersions(fixtureValue.store);
  assert.deepEqual(
    versions.map((version) => version.sending),
    [['1', '3', '2', '4'], ['5', '7', '6', '8'], ['9', '10'], []],
  );
});

test('a lost mixed round reads the device once for its field item and its status item', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  seedInput(
    fixtureValue.store,
    inputFile([
      importFieldItem(1, 'd1'),
      importStatusItem(2, 'd1', 'disable'),
      importFieldItem(3, 'd2'),
    ]),
  );
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(
      1,
      [
        resultItem(1, 'pending'),
        resultItem(2, 'pending'),
        resultItem(3, 'pending'),
      ],
      ['1', '2'],
    ),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  // One read of the device that holds two interrupted items. Its `sending` list names operation
  // numbers, so each item becomes unknown with `interrupted`.
  assert.deepEqual(fixtureValue.state.readBacks, [['d1']]);
  // Each interrupted item settles by its own type, and only the untouched item goes to Google.
  assert.deepEqual(
    fixtureValue.reader.calls.map((parts) => parts.map((part) => part.id)),
    [['patch:d2']],
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [
      item.operationNumber,
      item.outcome,
      item.verifiedBy,
    ]),
    [
      [1, 'succeeded', 'read-back'],
      [2, 'succeeded', 'read-back'],
      [3, 'succeeded', 'write-response'],
    ],
  );
});

test('a terminal item inside sending keeps its result while the interrupted items read back first', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  // The read-back observes values that differ from the request, so a terminal item that recovery
  // re-verifies cannot pass by accident.
  fixtureValue.state.readBackValue = '/School C';
  fixtureValue.state.readBackStatus = 'ACTIVE';
  seedInput(
    fixtureValue.store,
    inputFile([
      importFieldItem(1, 'd1'),
      importStatusItem(2, 'd2', 'disable'),
      importStatusItem(3, 'd3', 'disable'),
      importFieldItem(4, 'd4'),
    ]),
  );
  // Item 3 is terminal in this version, and its operation number also sits in `sending`. Only a
  // `pending` item of `sending` is interrupted (Acceptance 4), so the complete result of item 3
  // stays as it is.
  const terminal = resultItem(3, 'succeeded', {
    googleStatus: 200,
    quotaRetries: 1,
    transientRetries: 2,
    observedAt: new Date(base - 60_000).toISOString(),
    verifiedBy: 'write-response',
  });
  seedCurrent(
    fixtureValue.store,
    fixtureValue.state,
    resultFile(
      1,
      [
        resultItem(1, 'pending'),
        resultItem(2, 'pending'),
        terminal,
        resultItem(4, 'pending'),
      ],
      ['1', '2', '3'],
    ),
  );
  // The read-back of the interrupted items runs before the untouched item leaves.
  const order = [];
  const readStates = fixtureValue.reader.deviceStates.bind(fixtureValue.reader);
  fixtureValue.reader.deviceStates = async (...args) => {
    order.push('read-back');
    return readStates(...args);
  };
  const applyChanges = fixtureValue.reader.applyDeviceChanges.bind(
    fixtureValue.reader,
  );
  fixtureValue.reader.applyDeviceChanges = async (...args) => {
    order.push('send');
    return applyChanges(...args);
  };
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  assert.deepEqual(order, ['read-back', 'send']);
  // One read of the interrupted devices. Item 3 is no verification target of this attempt.
  assert.deepEqual(fixtureValue.state.readBacks, [['d1', 'd2']]);
  // Only the untouched item goes to Google.
  assert.deepEqual(
    fixtureValue.reader.calls.map((parts) => parts.map((part) => part.id)),
    [['patch:d4']],
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  // The terminal item keeps every piece of its evidence.
  assert.deepEqual(
    final.items.find((item) => item.operationNumber === 3),
    terminal,
  );
  assert.deepEqual(
    final.items.map((item) => [
      item.operationNumber,
      item.outcome,
      item.reason,
      item.verifiedBy,
    ]),
    [
      [1, 'failed', 'value-differs', 'read-back'],
      [2, 'failed', 'value-differs', 'read-back'],
      [3, 'succeeded', null, 'write-response'],
      [4, 'succeeded', null, 'write-response'],
    ],
  );
});

test('a transient answer on a status part is final and the read-back settles it', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  fixtureValue.state.importPartFailure = (part) =>
    part.callType === 'status'
      ? {
          kind: 'transient',
          status: 503,
          reason: null,
          attempts: { quota: 0, transient: 1 },
          body: null,
        }
      : null;
  seedInput(
    fixtureValue.store,
    inputFile([importFieldItem(1, 'd1'), importStatusItem(2, 'd2', 'disable')]),
  );
  const answer = await runnerOf(fixtureValue, {
    sleep: async (milliseconds) => {
      fixtureValue.state.clockMs += milliseconds;
      return true;
    },
  }).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  // A status POST never repeats on a transient answer, so the item waits for the read-back.
  assert.deepEqual(
    fixtureValue.reader.calls.map((parts) => parts.map((part) => part.id)),
    [['patch:d1', 'status:1']],
  );
  assert.deepEqual(fixtureValue.state.readBacks, [['d2']]);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [
      item.operationNumber,
      item.outcome,
      item.verifiedBy,
    ]),
    [
      [1, 'succeeded', 'write-response'],
      [2, 'succeeded', 'read-back'],
    ],
  );
});

test('a quota stall past the limit fails the field item and the status item', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  fixtureValue.state.importPartFailure = () => ({
    kind: 'quota',
    status: 0,
    reason: 'quota-time-limit',
    attempts: { quota: 2, transient: 0 },
    body: null,
  });
  seedInput(
    fixtureValue.store,
    inputFile([importFieldItem(1, 'd1'), importStatusItem(2, 'd2', 'disable')]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  // A quota stop is not a job failure, and a failed item is never read back.
  assert.equal(answer.failure, null);
  assert.deepEqual(fixtureValue.state.readBacks, []);
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.outcome, item.reason]),
    [
      ['failed', 'quota-time-limit'],
      ['failed', 'quota-time-limit'],
    ],
  );
});

test('a cancel request during a mixed round keeps the unsent items at home', async () => {
  const fixtureValue = fixture({ kind: 'device-import-apply' });
  fixtureValue.state.settings = { ...settings, googleBatchLimit: 2 };
  fixtureValue.state.onPublish = (version) => {
    if (version === 2) fixtureValue.state.cancelRequested = true;
  };
  seedInput(
    fixtureValue.store,
    inputFile([
      importFieldItem(1, 'd1'),
      importStatusItem(2, 'd2', 'disable'),
      importFieldItem(3, 'd3'),
      importStatusItem(4, 'd4', 'disable'),
    ]),
  );
  const answer = await runnerOf(fixtureValue).run(
    requestOf({ kind: 'device-import-apply' }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(answer.outcome, 'settled');
  // Only the first round left, so one request holds four parts of two items each.
  assert.deepEqual(
    fixtureValue.reader.calls.map((parts) => parts.map((part) => part.id)),
    [['patch:d1', 'status:1']],
  );
  const final = stagedVersions(fixtureValue.store).at(-1);
  assert.deepEqual(
    final.items.map((item) => [item.operationNumber, item.outcome]),
    [
      [1, 'succeeded'],
      [2, 'succeeded'],
      [3, 'cancelled'],
      [4, 'cancelled'],
    ],
  );
});
