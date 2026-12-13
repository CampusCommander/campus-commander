/**
 * The sync-by-ID job types (design 7.2 rows `deviceSync` and `userSync`).
 *
 * Decision E: `fetchFromApi` reads Google only, and `updateEntityCache` writes Postgres and Redis
 * only. The cache step reads its items from the fetch results, so a Redis fault never repeats a
 * Google call. The battery and removal behaviours of the released runner stay here.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { entityEventSchema } from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import {
  GoogleConnectionError,
  CredentialError,
} from '@campus/google-connection';
import { JobStepFrame } from './job-steps.ts';
import { createSyncJobTypes } from './sync-job-types.ts';

const customerId = 'C0123456';
const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = 'execution-1';
const correlationId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-12-12T09:00:00.000Z';

/** A store that answers the sync statements and records every call. */
function fakeDatabase(options = {}) {
  const calls = [];
  const records = options.records ?? {};
  const removals = options.removals ?? {};
  const database = {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes('cc.job_google_credential'))
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: 'credential-1',
                envelope: { sealed: true },
              },
            },
          ],
        };
      if (sql.includes('cc.read_device_records')) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [
            {
              result: ids
                .filter((id) => records[id] !== undefined)
                .map((id) => ({ version: 1, record: records[id] })),
            },
          ],
        };
      }
      if (sql.includes('cc.read_user_records')) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [
            {
              result: ids
                .filter((id) => records[id] !== undefined)
                .map((id) => ({ version: 1, record: records[id] })),
            },
          ],
        };
      }
      if (sql.includes('cc.upsert_devices')) {
        for (const entry of JSON.parse(values[1]))
          records[entry.deviceId] = { ...entry, lastEntitySync: values[2] };
        return { rows: [{ result: null }] };
      }
      if (sql.includes('cc.upsert_users')) {
        for (const entry of JSON.parse(values[1]))
          records[entry.userId] = { ...entry, lastEntitySync: values[2] };
        return { rows: [{ result: null }] };
      }
      if (sql.includes('cc.upsert_device_batteries'))
        return { rows: [{ result: null }] };
      if (
        sql.includes('cc.soft_delete_devices') ||
        sql.includes('cc.soft_delete_users')
      ) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [{ result: ids.filter((id) => removals[id] === true) }],
        };
      }
      throw new Error(`unexpected statement ${sql}`);
    },
  };
  return database;
}

function fakeCache(options = {}) {
  const calls = {
    setRecords: [],
    remove: [],
    publish: [],
    extendMembers: [],
    removeMembers: [],
  };
  return {
    calls,
    async setRecords(entries) {
      calls.setRecords.push(entries);
    },
    async remove(keys) {
      calls.remove.push(keys);
    },
    async publish(channel, message) {
      const parsed = JSON.parse(message);
      // A test can fail every publication, or one event type, after the writes land (R6).
      if (
        options.publishFails === true ||
        (options.failEventType !== undefined &&
          parsed.type === options.failEventType)
      )
        throw new Error('pub/sub down');
      calls.publish.push({ channel, message: parsed });
    },
    async extendMembers(key, ids, seconds) {
      calls.extendMembers.push({ key, ids, seconds });
    },
    async removeMembers(key, ids) {
      calls.removeMembers.push({ key, ids });
    },
  };
}

function fakeReader(options = {}) {
  const calls = { device: 0, battery: 0, user: 0 };
  return {
    calls,
    get deviceCalls() {
      return calls.device;
    },
    get batteryCalls() {
      return calls.battery;
    },
    get userCalls() {
      return calls.user;
    },
    async deviceBatch(_credential, _customer, ids) {
      calls.device += 1;
      if (options.deviceFails) throw options.deviceFails;
      return {
        devices: ids
          .filter((id) => !(options.missing ?? []).includes(id))
          .map((id) => ({
            deviceId: id,
            serialNumber: `serial-${id}`,
            model: 'Model',
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          })),
        missing: options.missing ?? [],
      };
    },
    async batteryBatch(_credential, _customer, ids) {
      calls.battery += 1;
      if (options.batteryFails) throw options.batteryFails;
      return ids.map((id) => ({
        deviceId: id,
        battery: 80,
        reports: [{ at: observedAt, level: 80 }],
      }));
    },
    async userBatch(_credential, _customer, ids) {
      calls.user += 1;
      if (options.userFails) throw options.userFails;
      return {
        users: ids
          .filter((id) => !(options.missing ?? []).includes(id))
          .map((id) => ({
            userId: id,
            primaryEmail: `${id}@example.com`,
            orgUnitPath: '/Students',
            fullName: 'User One',
            customSchemas: { School: { Grade: '9' } },
          })),
        missing: options.missing ?? [],
      };
    },
  };
}

function context(overrides = {}) {
  return {
    jobId,
    executionId,
    customerId,
    correlationId,
    step: 'fetchFromApi',
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options: {},
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
  };
}

function types(options = {}) {
  const database = fakeDatabase(options);
  const cache = fakeCache();
  const reader = fakeReader(options);
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const byType = new Map(definitions.map((entry) => [entry.type, entry]));
  return { byType, database, cache, reader, definitions };
}

const items = (...ids) => ids.map((id) => ({ [id]: {} }));
const fetchStep = (definition) => definition.handlers.fetchFromApi;
const cacheStep = (definition) => definition.handlers.updateEntityCache;

test('the two types follow the design row: split, fetch, cache in batch mode', () => {
  const { definitions } = types();
  assert.deepEqual(
    definitions.map((entry) => [
      entry.type,
      entry.dataKey,
      entry.steps,
      entry.resultStep,
    ]),
    [
      [
        'deviceSync',
        'devices',
        ['fetchFromApi', 'updateEntityCache'],
        'updateEntityCache',
      ],
      [
        'userSync',
        'users',
        ['fetchFromApi', 'updateEntityCache'],
        'updateEntityCache',
      ],
    ],
  );
  for (const entry of definitions) {
    assert.equal(cacheStep(entry).input, 'fetchFromApi');
    assert.equal(typeof entry.finished, 'function');
  }
});

test('a device fetch reads both Google collections and stamps the read time', async () => {
  const { byType } = types();
  const fetch = fetchStep(byType.get('deviceSync'));
  assert.deepEqual(fetch.rounds(items('d1'), {}), [items('d1')]);
  const answer = await fetch.sendRound(items('d1'), context());
  assert.deepEqual(Object.keys(answer.success[0].d1).sort(), [
    'battery',
    'deviceId',
    'model',
    'observedAt',
    'orgUnitPath',
    'reports',
    'serialNumber',
    'status',
  ]);
  assert.equal(answer.success[0].d1.observedAt, observedAt);
  assert.equal(answer.success[0].d1.battery, 80);
  assert.deepEqual(answer.failure, []);
});

test('a missing device travels as a removal success entry', async () => {
  const { byType } = types({ missing: ['d2'] });
  const fetch = fetchStep(byType.get('deviceSync'));
  const answer = await fetch.sendRound(items('d1', 'd2'), context());
  assert.deepEqual(answer.success[1], { d2: { removed: true, observedAt } });
});

test('the cache step upserts with the read observation kind and writes Redis', async () => {
  const { byType, database, cache } = types();
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d1'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  const upsert = database.calls.find((call) =>
    call.sql.includes('cc.upsert_devices'),
  );
  assert.equal(upsert.values[3], 'read');
  assert.equal(upsert.values[2], observedAt);
  assert.deepEqual(JSON.parse(upsert.values[1])[0].deviceId, 'd1');
  assert.equal(answer.failure.length, 0);
  assert.deepEqual(
    cache.calls.setRecords[0].map((entry) => entry.key),
    ['cc:entity:device:C0123456:d1'],
  );
  assert.deepEqual(cache.calls.publish[0].message.type, 'entity-batch');
  assert.deepEqual(cache.calls.publish[0].message.ids, ['d1']);
  assert.equal(cache.calls.publish[0].channel, 'cc:entity-events:C0123456');
  // The claim frees as soon as the batch outcome is recorded, so the next read dispatches it.
  assert.deepEqual(cache.calls.removeMembers, [
    { key: 'cc:entity-inflight:device:C0123456', ids: ['d1'] },
  ]);
});

test('a failed round frees the claim of its IDs', async () => {
  const { byType, cache } = types({
    deviceFails: new GoogleConnectionError('network-failure'),
  });
  const source = await fetchStep(byType.get('deviceSync')).sendRound(
    items('d1'),
    context(),
  );
  assert.deepEqual(source.failure, [{ d1: { error: 'network-failure' } }]);
  assert.deepEqual(cache.calls.removeMembers, [
    { key: 'cc:entity-inflight:device:C0123456', ids: ['d1'] },
  ]);
});

test('a removal the store refuses keeps the record and evicts no key', async () => {
  const { byType, cache } = types({ missing: ['d2'], removals: {} });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  assert.deepEqual(answer.success, [{ d2: {} }]);
  assert.deepEqual(cache.calls.remove, []);
  // The event names the applied IDs only, so a refused removal publishes nothing.
  assert.deepEqual(cache.calls.publish, []);
});

test('an accepted removal evicts the key and names the ID in the event', async () => {
  const { byType, cache } = types({ missing: ['d2'], removals: { d2: true } });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  assert.deepEqual(answer.success, [{ d2: { removed: true } }]);
  assert.deepEqual(cache.calls.remove[0], ['cc:entity:device:C0123456:d2']);
  assert.deepEqual(cache.calls.publish[0].message.removedIds, ['d2']);
});

test('the removal statement carries the read stamp, never the job creation time', async () => {
  const { byType, database } = types({
    missing: ['d2'],
    removals: { d2: true },
  });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  await cacheStep(byType.get('deviceSync')).apply(source.success, context());
  const removal = database.calls.find((call) =>
    call.sql.includes('cc.soft_delete_devices'),
  );
  assert.equal(removal.values[2], observedAt);
});

test('a telemetry failure keeps the Directory data and skips the battery upsert', async () => {
  const { byType, database } = types({
    batteryFails: new GoogleConnectionError('network-failure'),
  });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d1'), context());
  assert.equal(source.success[0].d1.deviceId, 'd1');
  assert.equal(source.success[0].d1.battery, undefined);
  await cacheStep(byType.get('deviceSync')).apply(source.success, context());
  assert.equal(
    database.calls.some((call) =>
      call.sql.includes('cc.upsert_device_batteries'),
    ),
    false,
  );
});

test('a quota answer retries the Directory read and extends the claim', async () => {
  let attempts = 0;
  const database = fakeDatabase();
  const cache = fakeCache();
  const reader = {
    ...fakeReader(),
    async deviceBatch(_credential, _customer, ids, _signal, onRound) {
      attempts += 1;
      if (attempts === 1) throw new GoogleConnectionError('quota');
      if (onRound) await onRound();
      return { devices: [{ deviceId: ids[0], orgUnitPath: '/' }], missing: [] };
    },
    async batteryBatch() {
      return [];
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.equal(attempts, 2);
  assert.equal(answer.success[0].d1.deviceId, 'd1');
  assert.equal(cache.calls.extendMembers.length, 2);
  assert.equal(
    cache.calls.extendMembers[0].key,
    'cc:entity-inflight:device:C0123456',
  );
  assert.deepEqual(cache.calls.extendMembers[0].ids, ['d1']);
  assert.equal(cache.calls.extendMembers[0].seconds, 120);
});

test('a credential refusal fails every item with key-unavailable', async () => {
  const database = fakeDatabase();
  const definitions = createSyncJobTypes({
    database,
    cipher: {
      open() {
        throw new CredentialError('key-unavailable');
      },
    },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1', 'd2'), context());
  assert.deepEqual(answer.failure, [
    { d1: { error: 'key-unavailable' } },
    { d2: { error: 'key-unavailable' } },
  ]);
  assert.deepEqual(answer.success, []);
});

test('a changed connection fails every item with connection-changed', async () => {
  const database = {
    async query() {
      const error = new Error('connection');
      error.detail = 'connection-disconnected';
      throw error;
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'userSync'),
  );
  const answer = await fetch.sendRound(items('u1'), context());
  assert.deepEqual(answer.failure, [{ u1: { error: 'connection-changed' } }]);
});

test('an unknown store fault is an infrastructure fault and reaches the frame', async () => {
  const database = {
    async query() {
      throw new Error('postgres down');
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  await assert.rejects(
    fetch.sendRound(items('d1'), context()),
    /postgres down/,
  );
});

test('a user fetch keeps the raw custom schemas and stamps the read', async () => {
  const { byType } = types();
  const fetch = fetchStep(byType.get('userSync'));
  const answer = await fetch.sendRound(items('u1'), context());
  assert.equal(answer.success[0].u1.customSchemas.School.Grade, '9');
  assert.equal(answer.success[0].u1.observedAt, observedAt);
});

test('a user cache write upserts and removes the missing users', async () => {
  const { byType, database, cache } = types({
    missing: ['u2'],
    removals: { u2: true },
  });
  const fetch = fetchStep(byType.get('userSync'));
  const source = await fetch.sendRound(items('u1', 'u2'), context());
  const answer = await cacheStep(byType.get('userSync')).apply(
    source.success,
    context(),
  );
  const upsert = database.calls.find((call) =>
    call.sql.includes('cc.upsert_users'),
  );
  assert.equal(upsert.values[0], customerId);
  assert.equal(JSON.parse(upsert.values[1])[0].userId, 'u1');
  assert.equal(upsert.values[2], observedAt);
  assert.deepEqual(answer.success[1], { u2: { removed: true } });
  assert.equal(answer.success[0].u1.userId, 'u1');
  assert.equal(answer.success[0].u1.customSchemas.School.Grade, '9');
  assert.equal(cache.calls.publish[0].message.entityType, 'user');
  assert.deepEqual(cache.calls.publish[0].message.removedIds, ['u2']);
});

test('a completed execution publishes job-finished with no failure', async () => {
  const { byType, cache } = types();
  await byType.get('deviceSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'completed',
    batchCount: 2,
    completedBatches: 2,
    failedBatches: 0,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: items('d1'),
    failure: [],
    log: () => undefined,
  });
  const event = cache.calls.publish[0];
  assert.equal(event.message.type, 'job-finished');
  assert.deepEqual(event.message.job, {
    jobId,
    customerId,
    entityType: 'device',
    batchCount: 2,
    completedBatches: 2,
    failedBatches: 0,
    failure: null,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
  });
});

test('a cancelled execution reports interrupted', async () => {
  const one = types();
  await one.byType.get('deviceSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'cancelled',
    batchCount: 2,
    completedBatches: 1,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ d1: { error: 'cancelled' } }],
    log: () => undefined,
  });
  assert.equal(one.cache.calls.publish[0].message.job.failure, 'interrupted');
});

test('a failed execution names its one Google code, and a mixed failure is request-failed', async () => {
  const one = types();
  await one.byType.get('userSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'failed',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ u1: { error: 'quota' } }, { u2: { error: 'quota' } }],
    log: () => undefined,
  });
  assert.equal(one.cache.calls.publish[0].message.job.failure, 'quota');
  const mixed = types();
  await mixed.byType.get('userSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'failed',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ u1: { error: 'quota' } }, { u2: { error: 'key-unavailable' } }],
    log: () => undefined,
  });
  assert.equal(
    mixed.cache.calls.publish[0].message.job.failure,
    'request-failed',
  );
});

/* --------------------------------------------------------------------------------------------- */
/* The production frame over a temporary job root, a fake database, and a fake Redis            */
/* --------------------------------------------------------------------------------------------- */

let jobRoot;
before(async () => {
  jobRoot = await mkdtemp(join(tmpdir(), 'cc-sync-job-types-'));
});
after(async () => {
  if (jobRoot) await rm(jobRoot, { recursive: true, force: true });
});

const frameSignal = () => AbortSignal.timeout(5_000);

/**
 * The seven 040 functions, the 041 read, and the domain statements of the two sync steps. The
 * state rules follow `worker/src/job-steps.test.mjs`: a claim that writes carries `publication`,
 * a repeat of the same attempt carries none, a terminal batch answers `done`, and a repeated
 * final summary carries no status.
 */
function frameDatabase(options = {}) {
  const calls = [];
  const scenarioJobId = options.jobId;
  const row = {
    jobId: scenarioJobId,
    customerId,
    type: options.type ?? 'deviceSync',
    batchSize: options.batchSize ?? 500,
    createdAt: '2026-12-12T08:59:00.000Z',
  };
  const executions = new Map();
  const records = options.records ?? {};
  const removals = options.removals ?? {};
  const failOnce = new Set(options.failOnce ?? []);
  const alwaysFail = new Set(options.alwaysFail ?? []);
  let numbers = 0;
  let writes = 0;

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customer, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customer !== customerId) throw refuse();
    return execution;
  };
  const stepOf = (execution, name) =>
    execution.steps.find((entry) => entry.name === name);
  const batchOf = (execution, step, batch) =>
    [...execution.batches.values()].find(
      (entry) => entry.step === step && entry.batch === batch,
    );
  const readRecords = (json) =>
    JSON.parse(json)
      .filter((id) => records[id] !== undefined)
      .map((id) => ({ version: 1, record: records[id] }));
  const upsert = (json, stamp, key) => {
    for (const entry of JSON.parse(json))
      records[entry[key]] = { ...entry, lastEntitySync: stamp };
    return null;
  };

  const run = (name, values) => {
    if (alwaysFail.has(name)) throw new Error('database-unavailable');
    if (failOnce.has(name)) {
      failOnce.delete(name);
      throw new Error('database-unavailable');
    }
    switch (name) {
      case 'create_job_execution': {
        numbers += 1;
        const executionId = randomUUID();
        const steps = values[4];
        const execution = {
          executionId,
          jobId: scenarioJobId,
          customerId,
          number: numbers,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          successCount: 0,
          failureCount: 0,
          failure: null,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
          })),
          batches: new Map(),
        };
        executions.set(executionId, execution);
        writes += 1;
        return {
          executionId,
          number: execution.number,
          folderPath: executionId,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const execution = executionOf(values[0], values[1]);
        return {
          executionId: execution.executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const counts = values[3];
        if (!step) throw refuse();
        if (step.status === 'running') {
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === values[2])
            .sort((left, right) => left.batch - right.batch)
            .map((entry) => entry.itemCount);
          if (
            stored.length === counts.length &&
            stored.every((count, index) => count === counts[index])
          )
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          throw refuse();
        }
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.batchCount = counts.length;
        step.batchesDone = 0;
        counts.forEach((itemCount, batch) =>
          execution.batches.set(`${values[2]}:${batch}`, {
            step: values[2],
            batch,
            itemCount,
            status: 'pending',
            attempt: null,
            releasedAttempt: null,
            successCount: 0,
            failureCount: 0,
          }),
        );
        writes += 1;
        return {
          outcome: 'running',
          statusChanged: true,
          publication: { revision: writes },
        };
      }
      case 'claim_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === values[4])
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || values[4] < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = values[4];
        } else {
          entry.status = 'running';
          entry.attempt = values[4];
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'release_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!step || !entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === values[4]) {
          entry.releasedAttempt = values[4];
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!step || !entry) throw refuse();
        if (
          entry.status === 'running' &&
          entry.attempt === values[4] &&
          entry.releasedAttempt === values[4]
        ) {
          entry.releasedAttempt = null;
          writes += 1;
          return { outcome: 'recovered' };
        }
        if (entry.status === 'running' && entry.attempt === values[4])
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'finish_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (
          values[6] + values[7] > entry.itemCount ||
          (values[5] === 'succeeded' &&
            values[6] + values[7] !== entry.itemCount)
        )
          throw refuse();
        entry.status = values[5];
        entry.successCount = values[6];
        entry.failureCount = values[7];
        stepOf(execution, values[2]).batchesDone += 1;
        writes += 1;
        return {
          outcome: values[5],
          successCount: values[6],
          failureCount: values[7],
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(values[3])) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(values[3]));
        if (!legal) throw refuse();
        if (
          values[3] === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = values[3];
        writes += 1;
        return { outcome: values[3], publication: { revision: writes } };
      }
      case 'finalize_job_execution': {
        const execution = executionOf(values[0], values[1]);
        const status = values[2];
        const successCount = values[3];
        const failureCount = values[4];
        const code = values[5];
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        ) {
          if (
            execution.status === status &&
            execution.successCount === successCount &&
            execution.failureCount === failureCount &&
            (execution.failure ?? null) === (code ?? null)
          )
            return { outcome: 'done', publication: null };
          throw refuse();
        }
        if (
          (status === 'completed' || status === 'completed-with-errors') &&
          execution.steps.some(
            (entry) =>
              !['succeeded', 'failed', 'cancelled', 'skipped'].includes(
                entry.status,
              ),
          )
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (
          status === 'completed-with-errors' &&
          (successCount === 0 || failureCount === 0)
        )
          throw refuse();
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        if (status === 'failed') {
          for (const entry of execution.steps) {
            if (entry.status === 'pending') entry.status = 'skipped';
            if (entry.status === 'running') entry.status = 'failed';
          }
          for (const entry of execution.batches.values()) {
            if (entry.status === 'pending') entry.status = 'cancelled';
            if (entry.status === 'running') entry.status = 'failed';
          }
        }
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return { outcome: 'done', status, publication: { revision: writes } };
      }
      case 'job_google_credential':
        if (values[0] !== customerId || values[1] !== scenarioJobId)
          throw refuse();
        return {
          generation: 1,
          credentialId: 'credential-1',
          envelope: { sealed: true },
        };
      case 'read_device_records':
      case 'read_user_records':
        return readRecords(values[1]);
      case 'upsert_devices':
        return upsert(values[1], values[2], 'deviceId');
      case 'upsert_users':
        return upsert(values[1], values[2], 'userId');
      case 'upsert_device_batteries':
        return null;
      case 'soft_delete_devices':
      case 'soft_delete_users':
        return JSON.parse(values[1]).filter((id) => removals[id] === true);
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  const database = {
    calls,
    records,
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout'))
        return { rows: [] };
      if (text.includes('FROM cc.jobs')) {
        if (values[0] !== row.jobId || values[1] !== customerId)
          return { rows: [] };
        return {
          rows: [
            {
              jobId: row.jobId,
              customerId,
              type: row.type,
              configPath: `${row.jobId}/jobConfig.json`,
              batchSize: row.batchSize,
              createdAt: row.createdAt,
            },
          ],
        };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values });
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      return await work(database);
    },
    count(name) {
      return calls.filter((call) => call.name === name).length;
    },
    cancelJob(executionId) {
      executions.get(executionId).cancelRequested = true;
    },
    failAlways(name) {
      alwaysFail.add(name);
    },
    stateOf(executionId) {
      return executions.get(executionId);
    },
  };
  return database;
}

/** One job, its jobConfig file, and the production frame over the fakes. */
async function frameScenario(over = {}) {
  const scenarioJobId = over.jobId ?? randomUUID();
  const type = over.type ?? 'deviceSync';
  const dataKey = type === 'deviceSync' ? 'devices' : 'users';
  const batchSize = over.batchSize ?? 500;
  const dataItems = over.items ?? items('d1');
  const database = frameDatabase({
    jobId: scenarioJobId,
    type,
    batchSize,
    records: over.records,
    removals: over.removals,
    failOnce: over.failOnce,
    alwaysFail: over.alwaysFail,
  });
  const cache = fakeCache(over.cacheOptions ?? {});
  const reader = over.reader ?? fakeReader(over.readerOptions ?? {});
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const store = await createJobFileStore({ location: jobRoot });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: () => new Date('2026-12-12T09:01:00.000Z'),
  });
  await store.writeJson(
    jobConfigPath(scenarioJobId),
    {
      type,
      createdBy: correlationId,
      createdOn: observedAt,
      options: {},
      data: { [dataKey]: dataItems },
      jobId: scenarioJobId,
      customerId,
      batchSize,
      correlationId,
    },
    1_000_000,
  );
  return {
    jobId: scenarioJobId,
    type,
    frame,
    database,
    cache,
    reader,
    store,
    dataItems,
  };
}

async function startRun(scenario) {
  const execution = await scenario.frame.run(
    {
      step: 'begin',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    frameSignal(),
  );
  await scenario.frame.run(
    {
      step: 'split',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId: execution.executionId,
    },
    frameSignal(),
  );
  return execution.executionId;
}

async function stepCall(
  scenario,
  executionId,
  step,
  batch = 0,
  attempt = 0,
  failed = false,
) {
  return await scenario.frame.run(
    {
      step,
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
      batch,
      attempt,
      ...(failed ? { failed: true } : {}),
    },
    frameSignal(),
  );
}

const resultFile = (scenario, executionId, step, batch = 0) =>
  scenario.store.readJson(
    batchResultsPath(scenario.jobId, executionId, step, batch),
    1_000_000,
  );

test('G3: fetchFromApi reads Google only, and updateEntityCache calls no Google method', async () => {
  const scenario = await frameScenario();
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  // The read step wrote no EntityCache row, no battery row, no removal, and no Redis key.
  assert.equal(scenario.database.count('upsert_devices'), 0);
  assert.equal(scenario.database.count('upsert_device_batteries'), 0);
  assert.equal(scenario.database.count('read_device_records'), 0);
  assert.equal(scenario.database.count('soft_delete_devices'), 0);
  assert.deepEqual(scenario.cache.calls.setRecords, []);
  assert.deepEqual(scenario.cache.calls.publish, []);
  assert.equal(scenario.reader.deviceCalls, 1);
  await stepCall(scenario, executionId, 'updateEntityCache');
  // The write step called no Google method and wrote the row and the Redis record.
  assert.equal(scenario.reader.deviceCalls, 1);
  assert.equal(scenario.reader.batteryCalls, 1);
  assert.equal(scenario.database.count('upsert_devices'), 1);
  assert.equal(scenario.database.records.d1.model, 'Model');
  assert.equal(scenario.cache.calls.setRecords.length, 1);
});

test('G6: the success entry holds each changed field and no unchanged field', async () => {
  const stored = {
    deviceId: 'd1',
    serialNumber: 'serial-d1',
    model: 'Old model',
    orgUnitPath: '/Schools/A',
    status: 'ACTIVE',
    lastEntitySync: '2026-12-01T00:00:00.000Z',
  };
  const scenario = await frameScenario({ records: { d1: { ...stored } } });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  const file = await resultFile(scenario, executionId, 'updateEntityCache');
  // Model changed and the observation stamp moved. Every other field stayed, and the raw Google
  // observation (serialNumber, orgUnitPath, status) is not a changed field.
  assert.deepEqual(file.success, [
    { d1: { model: 'Model', lastEntitySync: observedAt } },
  ]);
});

test('G7: a replay of a finished cache batch applies nothing and publishes nothing', async () => {
  const scenario = await frameScenario();
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  const first = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.equal(first.outcome, 'succeeded');
  const replay = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(replay, {
    outcome: 'done',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(scenario.database.count('upsert_devices'), 1);
  assert.equal(scenario.cache.calls.publish.length, 1);
});

test('G10: a cancel before the cache batch applies writes no row, no key, and no event', async () => {
  for (const [type, dataId, key] of [
    ['deviceSync', 'd1', 'upsert_devices'],
    ['userSync', 'u1', 'upsert_users'],
  ]) {
    const scenario = await frameScenario({ type, items: items(dataId) });
    const executionId = await startRun(scenario);
    await stepCall(scenario, executionId, 'fetchFromApi');
    // The fetch completed, then the cancel arrived, then the cache batch was called.
    scenario.database.cancelJob(executionId);
    const answer = await stepCall(scenario, executionId, 'updateEntityCache');
    // The released frame answers a cache batch `succeeded`; the cancelled failure entry and the
    // final summary carry the cancellation (guard G10, review round 1 R3).
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(scenario.database.count(key), 0);
    assert.deepEqual(scenario.cache.calls.setRecords, []);
    assert.deepEqual(scenario.cache.calls.publish, []);
    const file = await resultFile(scenario, executionId, 'updateEntityCache');
    assert.deepEqual(file.failure, [{ [dataId]: { error: 'cancelled' } }]);
    assert.deepEqual(file.success, []);
  }
});

test('G10: an earlier applied batch keeps its result when a later batch is cancelled', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  const applied = await stepCall(scenario, executionId, 'updateEntityCache', 0);
  assert.equal(applied.outcome, 'succeeded');
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  scenario.database.cancelJob(executionId);
  const cancelled = await stepCall(
    scenario,
    executionId,
    'updateEntityCache',
    1,
  );
  assert.equal(cancelled.outcome, 'succeeded');
  const kept = await resultFile(scenario, executionId, 'updateEntityCache', 0);
  assert.deepEqual(kept.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  assert.equal(scenario.cache.calls.setRecords.length, 1);
  assert.equal(scenario.cache.calls.publish.length, 1);
  assert.deepEqual(scenario.cache.calls.publish[0].message.ids, ['d1']);
});

test('G12: the entity-batch and job-finished events pass the production event schema', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  await stepCall(scenario, executionId, 'updateEntityCache', 0);
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  await stepCall(scenario, executionId, 'updateEntityCache', 1);
  const batch = scenario.cache.calls.publish.find(
    (entry) => entry.message.type === 'entity-batch',
  );
  assert.equal(batch.message.batchCount, 2);
  assert.deepEqual(entityEventSchema.parse(batch.message), batch.message);
  await stepCall(scenario, executionId, 'finalize');
  const finished = scenario.cache.calls.publish.find(
    (entry) => entry.message.type === 'job-finished',
  );
  assert.deepEqual(entityEventSchema.parse(finished.message), finished.message);
  // The missing batchCount of the G12 mutation fails this same parse.
  const { batchCount: _omitted, ...withoutCount } = batch.message;
  assert.equal(entityEventSchema.safeParse(withoutCount).success, false);
});

test('R4: a fetched item whose cache batch failed is a failure, and an applied batch stays', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  // Batch zero applies before the injected fault reaches batch one.
  await stepCall(scenario, executionId, 'updateEntityCache', 0);
  scenario.database.failAlways('upsert_devices');
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  await assert.rejects(
    () => stepCall(scenario, executionId, 'updateEntityCache', 1),
    (error) => error.statusCode === 503,
  );
  const answer = await stepCall(scenario, executionId, 'finalize', 0, 0, true);
  assert.equal(answer.status, 'failed');
  assert.equal(answer.successCount, 1);
  assert.equal(answer.failureCount, 1);
  const file = await scenario.store.readJson(
    resultsPath(scenario.jobId, executionId),
    1_000_000,
  );
  // The applied batch keeps its changed-field result; the fetched item that never applied is a
  // failure, never the raw Google observation.
  assert.deepEqual(file.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  assert.deepEqual(file.failure, [{ d2: { error: 'interrupted' } }]);
  const summary = scenario.database.calls.find(
    (call) => call.name === 'finalize_job_execution',
  );
  assert.deepEqual(summary.values.slice(2), ['failed', 1, 1, 'interrupted']);
});

test('R6: an event publication fault changes no answer of an applied cache batch', async () => {
  const scenario = await frameScenario({
    cacheOptions: { publishFails: true },
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  const answer = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(answer, {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(scenario.database.count('upsert_devices'), 1);
  const file = await resultFile(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(file.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  // The control publishes the same event when the channel answers.
  const control = await frameScenario();
  const controlExecution = await startRun(control);
  await stepCall(control, controlExecution, 'fetchFromApi');
  await stepCall(control, controlExecution, 'updateEntityCache');
  assert.equal(control.cache.calls.publish.length, 1);
});

test('R8: a recovered final summary runs the finish hook once, and a replay runs none', async () => {
  const scenario = await frameScenario({
    failOnce: ['finalize_job_execution'],
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  // The first finalize writes results.json, then its summary fails.
  await assert.rejects(
    () => stepCall(scenario, executionId, 'finalize'),
    (error) => error.statusCode === 503,
  );
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    0,
  );
  // The retry reads the file, completes the summary, and publishes the finish event.
  const recovered = await stepCall(scenario, executionId, 'finalize');
  assert.equal(recovered.status, 'completed');
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    1,
  );
  // An ordinary replay of the final execution writes no second event.
  await stepCall(scenario, executionId, 'finalize');
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    1,
  );
});

test('R8: a hook publication fault changes no answer of the finalize', async () => {
  const scenario = await frameScenario({
    cacheOptions: { failEventType: 'job-finished' },
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  const answer = await stepCall(scenario, executionId, 'finalize');
  assert.deepEqual(answer, {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
});

test('R5: an exhausted telemetry quota budget fails the round without a second Directory read', async () => {
  let deviceCalls = 0;
  let batteryCalls = 0;
  let sleeps = 0;
  const reader = {
    ...fakeReader(),
    async deviceBatch(_credential, _customer, ids) {
      deviceCalls += 1;
      return {
        devices: ids.map((id) => ({ deviceId: id, orgUnitPath: '/' })),
        missing: [],
      };
    },
    async batteryBatch() {
      batteryCalls += 1;
      throw new GoogleConnectionError('quota');
    },
  };
  const database = fakeDatabase();
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache: fakeCache(),
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => {
      sleeps += 1;
    },
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.deepEqual(answer.failure, [{ d1: { error: 'quota' } }]);
  // One Directory read and one telemetry budget: 26 calls and 25 waits, never 676 calls.
  assert.equal(deviceCalls, 1);
  assert.equal(batteryCalls, 26);
  assert.equal(sleeps, 25);
});

test('R5: a transient telemetry quota answer still lands the batteries', async () => {
  let batteryCalls = 0;
  const reader = {
    ...fakeReader(),
    async batteryBatch(_credential, _customer, ids) {
      batteryCalls += 1;
      if (batteryCalls === 1) throw new GoogleConnectionError('quota');
      return ids.map((id) => ({ deviceId: id, battery: 80, reports: [] }));
    },
  };
  const definitions = createSyncJobTypes({
    database: fakeDatabase(),
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache: fakeCache(),
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.equal(batteryCalls, 2);
  assert.equal(answer.success[0].d1.battery, 80);
  assert.deepEqual(answer.failure, []);
});
