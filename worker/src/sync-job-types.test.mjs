/**
 * The sync-by-ID job types (design 7.2 rows `deviceSync` and `userSync`).
 *
 * Decision E: `fetchFromApi` reads Google only, and `updateEntityCache` writes Postgres and Redis
 * only. The cache step reads its items from the fetch results, so a Redis fault never repeats a
 * Google call. The battery and removal behaviours of the released runner stay here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GoogleConnectionError,
  CredentialError,
} from '@campus/google-connection';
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

function fakeCache() {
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
      calls.publish.push({ channel, message: JSON.parse(message) });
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
  return {
    async deviceBatch(_credential, _customer, ids) {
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
      if (options.batteryFails) throw options.batteryFails;
      return ids.map((id) => ({
        deviceId: id,
        battery: 80,
        reports: [{ at: observedAt, level: 80 }],
      }));
    },
    async userBatch(_credential, _customer, ids) {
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
