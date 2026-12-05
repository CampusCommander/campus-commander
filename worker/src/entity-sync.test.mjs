import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { GoogleConnectionError } from '@campus/google-connection';
import { entityEventSchema } from '@campus/application-contracts';
import { EntitySyncBatch } from './entity-sync.ts';
import { DeviceSyncError } from './device-sync.ts';
import { EntityCacheError } from './entity-cache.ts';

const customerId = 'C0123456';
const jobId = randomUUID();
const request = { customerId, jobId, batch: 0, correlationId: randomUUID() };
const job = (extra = {}) => ({
  jobId,
  customerId,
  entityType: 'device',
  batchCount: 2,
  completedBatches: 1,
  failedBatches: 0,
  failure: null,
  createdAt: '2026-10-06T12:00:00.000Z',
  finishedAt: null,
  ...extra,
});
const device = (deviceId) => ({
  deviceId,
  serialNumber: deviceId,
  model: null,
  assetTag: null,
  orgUnitPath: '/',
  lastContact: null,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: null,
});
const record = (deviceId) => ({
  version: 1,
  record: {
    deviceId,
    serialNumber: deviceId,
    model: null,
    assetTag: null,
    orgUnitPath: '/',
    lastContact: null,
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: null,
    battery: { status: 'no-report' },
    // One hour old, so Redis keeps the record for the 23 hours it stays fresh.
    lastEntitySync: new Date(Date.now() - 3_600_000).toISOString(),
  },
});

const user = (userId) => ({
  userId,
  primaryEmail: `${userId}@example.org`,
  orgUnitPath: '/Students',
  givenName: 'Robin',
  familyName: 'Avery',
  fullName: 'Robin Avery',
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: null,
  creationTime: null,
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: { StudentInfo: { GradeLevel: 7 } },
});
const userRecord = (userId) => ({
  version: 1,
  record: {
    ...user(userId),
    // One hour old, so Redis keeps the record for the 23 hours it stays fresh.
    lastEntitySync: new Date(Date.now() - 3_600_000).toISOString(),
  },
});

const clock = new Date('2026-10-06T11:59:59.123Z');
function database({
  fail = {},
  finish = job(),
  cancels = [],
  entityType = 'device',
  ids = ['d1', 'd2', 'd3'],
  acceptedRemovals,
} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      const name = (/cc\.(\w+)/.exec(sql) ?? /(\w+)\(\)/.exec(sql))[1];
      calls.push({ name, values });
      if (name === 'clock_timestamp') return { rows: [{ result: clock }] };
      if (fail[name])
        throw Object.assign(new Error(name), {
          code: 'P0001',
          detail: fail[name],
        });
      if (name === 'job_cancel_requested') {
        const next = cancels.length > 0 ? cancels.shift() : false;
        if (next === 'fail')
          throw Object.assign(new Error(name), {
            code: 'P0001',
            detail: 'store-down',
          });
        return { rows: [{ result: next }] };
      }
      if (name === 'read_entity_sync_batch')
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: randomUUID(),
                envelope: { sealed: true },
                batchCount: 2,
                entityType,
                ids,
              },
            },
          ],
        };
      if (name === 'read_device_records')
        return { rows: [{ result: JSON.parse(values[1]).map(record) }] };
      if (name === 'read_user_records')
        return { rows: [{ result: JSON.parse(values[1]).map(userRecord) }] };
      if (name === 'soft_delete_users')
        return {
          rows: [{ result: acceptedRemovals ?? JSON.parse(values[1]) }],
        };
      if (name === 'soft_delete_devices')
        return { rows: [{ result: JSON.parse(values[1]) }] };
      if (name === 'finish_entity_sync_batch')
        return { rows: [{ result: { ...finish, entityType } }] };
      return { rows: [{ result: 1 }] };
    },
  };
}
function cache() {
  const calls = [];
  const note =
    (name) =>
    async (...args) =>
      void calls.push({ name, args });
  return {
    calls,
    setRecords: note('setRecords'),
    remove: note('remove'),
    removeMembers: note('removeMembers'),
    extendMembers: note('extendMembers'),
    increment: note('increment'),
    publish: note('publish'),
    close: async () => undefined,
  };
}
const cipher = {
  open: () => ({ subject: 'fixture@example.invalid', serviceAccount: {} }),
};
function reader({ devices = [], batteries = [], users = [], rounds = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async deviceBatch(_credential, _customer, ids, _signal, onRound) {
      calls.push({ name: 'deviceBatch', ids });
      for (let round = 0; round < rounds; round++) await onRound?.();
      const next = devices.shift();
      if (next instanceof Error) throw next;
      return next ?? { devices: ids.map(device), missing: [] };
    },
    async batteryBatch(_credential, _customer, ids) {
      calls.push({ name: 'batteryBatch', ids });
      const next = batteries.shift();
      if (next instanceof Error) throw next;
      return next ?? [];
    },
    async userBatch(_credential, _customer, ids, _signal, onRound) {
      calls.push({ name: 'userBatch', ids });
      const next = users.shift();
      if (next instanceof Error) throw next;
      return next ?? { users: ids.map(user), missing: [] };
    },
  };
}
const names = (calls) => calls.map((call) => call.name);
const noSleep = { sleep: async () => undefined, backoff: () => 0 };

/** Timers whose interval the test fires by hand. The delay of each one is recorded. */
function timers() {
  const intervals = new Map();
  const scheduled = [];
  let sequence = 0;
  const handle = {
    setInterval(callback, delay) {
      const id = ++sequence;
      intervals.set(id, { callback, delay });
      scheduled.push(delay);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
  return {
    handle,
    async fire() {
      for (const entry of [...intervals.values()]) await entry.callback();
    },
    delays() {
      return scheduled;
    },
    get count() {
      return intervals.size;
    },
  };
}

test('a batch upserts, caches, removes in-flight IDs, and publishes one event', async () => {
  const db = database();
  const redis = cache();
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({
      devices: [{ devices: [device('d1'), device('d3')], missing: ['d2'] }],
    }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'job_cancel_requested',
    'upsert_devices',
    'upsert_device_batteries',
    'soft_delete_devices',
    'read_device_records',
    'finish_entity_sync_batch',
  ]);
  assert.deepEqual(
    JSON.parse(db.calls[3].values[1]).map((d) => d.deviceId),
    ['d1', 'd3'],
  );
  assert.equal(db.calls[3].values[2], clock.toISOString());
  assert.deepEqual(JSON.parse(db.calls[5].values[1]), ['d2']);
  assert.equal(
    db.calls[5].values[2],
    clock.toISOString(),
    'The removal carries the read stamp.',
  );
  assert.deepEqual(db.calls[7].values, [customerId, jobId, 0, null]);
  assert.deepEqual(names(redis.calls), [
    'setRecords',
    'remove',
    'removeMembers',
    'publish',
  ]);
  assert.deepEqual(
    redis.calls[0].args[0].map((entry) => entry.key),
    ['cc:entity:device:C0123456:d1', 'cc:entity:device:C0123456:d3'],
  );
  assert.deepEqual(
    redis.calls[0].args[0].map((entry) => entry.seconds),
    [82800, 82800],
    'A record one hour old stays cached for 23 hours.',
  );
  assert.equal(redis.calls[0].args.length, 1);
  const stored = JSON.parse(redis.calls[0].args[0][0].value);
  assert.equal(
    stored.record.stale,
    undefined,
    'Redis stores records without stale.',
  );
  assert.equal(
    stored.version,
    1,
    'The stored value carries the entry version.',
  );
  assert.deepEqual(redis.calls[1].args[0], ['cc:entity:device:C0123456:d2']);
  assert.deepEqual(redis.calls[2].args, [
    'cc:entity-inflight:device:C0123456',
    ['d1', 'd2', 'd3'],
  ]);
  assert.equal(redis.calls[3].args[0], 'cc:entity-events:C0123456');
  assert.deepEqual(JSON.parse(redis.calls[3].args[1]), {
    type: 'entity-batch',
    jobId,
    entityType: 'device',
    batch: 0,
    batchCount: 2,
    deviceIds: ['d1', 'd3'],
    removedIds: ['d2'],
  });
  assert.deepEqual(result, {
    job: job(),
    updated: ['d1', 'd3'],
    removed: ['d2'],
    failure: null,
  });
});

test('the refresh batch publishes entity-batch before the batch finish', async () => {
  const order = [];
  const published = [];
  const db = database();
  const query = db.query.bind(db);
  db.query = async (sql, values) => {
    const result = await query(sql, values);
    order.push((/cc\.(\w+)/.exec(sql) ?? /(\w+)\(\)/.exec(sql))[1]);
    return result;
  };
  const redis = cache();
  const publish = redis.publish;
  redis.publish = async (channel, message) => {
    order.push('publish');
    published.push({ channel, message });
    return publish(channel, message);
  };
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({ devices: [{ devices: [device('d1')], missing: ['d2'] }] }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  const event = published.find(
    ({ message }) => JSON.parse(message).type === 'entity-batch',
  );
  assert.ok(event, 'The batch publishes one entity-batch event.');
  const parsed = entityEventSchema.parse(JSON.parse(event.message));
  assert.equal(parsed.type, 'entity-batch');
  assert.equal(parsed.jobId, jobId);
  assert.equal(parsed.entityType, 'device');
  assert.equal(parsed.batch, 0);
  assert.ok(parsed.batchCount > 0, 'The event carries a positive batch count.');
  assert.deepEqual(parsed.deviceIds, ['d1']);
  assert.deepEqual(parsed.removedIds, ['d2']);
  assert.ok(
    order.indexOf('publish') < order.indexOf('finish_entity_sync_batch'),
    'The publication precedes the batch finish.',
  );
  const finish = db.calls.find(
    (call) => call.name === 'finish_entity_sync_batch',
  );
  assert.deepEqual(
    finish.values,
    [customerId, jobId, 0, null],
    'The batch finish carries no devices.',
  );
  assert.equal('deviceIds' in result.job, false);
  assert.deepEqual(
    published.map(({ message }) => JSON.parse(message).type),
    ['entity-batch'],
    'The batch publishes no job-changed event.',
  );
});

test('the last batch publishes job-finished', async () => {
  const finished = job({
    completedBatches: 2,
    finishedAt: '2026-10-06T12:01:00.000Z',
  });
  const redis = cache();
  await new EntitySyncBatch(
    database({ finish: finished }),
    cipher,
    reader(),
    redis,
    noSleep,
  ).run({ ...request, batch: 1 }, AbortSignal.timeout(5000));
  assert.deepEqual(JSON.parse(redis.calls.at(-1).args[1]), {
    type: 'job-finished',
    job: finished,
  });
});

test('a Directory quota failure fails the batch without a worker retry', async () => {
  const waits = [];
  const source = reader({ devices: [new GoogleConnectionError('quota')] });
  const result = await new EntitySyncBatch(
    database({
      finish: job({ completedBatches: 0, failedBatches: 1, failure: 'quota' }),
    }),
    cipher,
    source,
    cache(),
    { backoff: () => 0, sleep: async (ms) => void waits.push(ms) },
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, 'quota');
  assert.deepEqual(names(source.calls), ['deviceBatch']);
  assert.deepEqual(waits, []);
});

test('telemetry quota errors retry in the worker until Google answers', async () => {
  const waits = [];
  const result = await new EntitySyncBatch(
    database(),
    cipher,
    reader({
      batteries: [
        new GoogleConnectionError('quota'),
        new GoogleConnectionError('quota'),
      ],
    }),
    cache(),
    {
      backoff: (attempt) => attempt * 10,
      sleep: async (ms) => void waits.push(ms),
    },
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, null);
  assert.deepEqual(waits, [0, 10]);
});

test('telemetry quota stops after 25 retries and fails the batch', async () => {
  const waits = [];
  const source = reader({
    batteries: Array.from(
      { length: 26 },
      () => new GoogleConnectionError('quota'),
    ),
  });
  const result = await new EntitySyncBatch(
    database({
      finish: job({ completedBatches: 0, failedBatches: 1, failure: 'quota' }),
    }),
    cipher,
    source,
    cache(),
    { backoff: () => 0, sleep: async (ms) => void waits.push(ms) },
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, 'quota');
  assert.equal(
    names(source.calls).filter((name) => name === 'batteryBatch').length,
    26,
  );
  assert.equal(waits.length, 25);
});

test('each batch service round extends the claim on the batch IDs', async () => {
  const redis = cache();
  await new EntitySyncBatch(
    database(),
    cipher,
    reader({ rounds: 2 }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  const extensions = redis.calls.filter(
    (call) => call.name === 'extendMembers',
  );
  assert.equal(extensions.length, 2);
  assert.deepEqual(extensions[0].args.slice(1), [['d1', 'd2', 'd3'], 120]);
});

test('a quota retry stops when the worker shuts down', async () => {
  const stopping = new AbortController();
  const runner = new EntitySyncBatch(
    database(),
    cipher,
    reader({ batteries: [new GoogleConnectionError('quota')] }),
    cache(),
    {
      backoff: () => 1,
      sleep: async () => {
        stopping.abort();
        throw new DeviceSyncError('worker-stopping');
      },
    },
  );
  await assert.rejects(
    runner.run(request, stopping.signal),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'worker-stopping',
  );
});

test('any other Google error fails the batch and frees the in-flight IDs', async () => {
  const db = database({
    finish: job({
      completedBatches: 0,
      failedBatches: 1,
      failure: 'scope-mismatch',
    }),
  });
  const redis = cache();
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({ devices: [new GoogleConnectionError('scope-mismatch')] }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'finish_entity_sync_batch',
  ]);
  assert.deepEqual(db.calls[2].values, [
    customerId,
    jobId,
    0,
    'scope-mismatch',
  ]);
  assert.deepEqual(names(redis.calls), ['removeMembers']);
  assert.equal(result.failure, 'scope-mismatch');
  assert.deepEqual(result.updated, []);
});

test('a changed job stops before Google access', async () => {
  const db = database({
    fail: { read_entity_sync_batch: 'entity-sync-changed' },
  });
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), cache(), noSleep).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'entity-sync-changed',
  );
  assert.deepEqual(names(db.calls), ['read_entity_sync_batch']);
});

test('a cache fault propagates so Kestra retries the runner', async () => {
  const db = database();
  const redis = cache();
  redis.setRecords = async () => {
    throw new EntityCacheError();
  };
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), redis, noSleep).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) => error instanceof EntityCacheError,
  );
  assert.ok(!names(db.calls).includes('finish_entity_sync_batch'));
});

test('shutdown during a Google read surfaces worker-stopping', async () => {
  const stopping = new AbortController();
  const source = reader();
  source.deviceBatch = async () => {
    stopping.abort();
    throw new GoogleConnectionError('network-failure');
  };
  const db = database();
  await assert.rejects(
    new EntitySyncBatch(db, cipher, source, cache(), noSleep).run(
      request,
      stopping.signal,
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'worker-stopping',
  );
  assert.ok(!names(db.calls).includes('finish_entity_sync_batch'));
});

test('a failed job-finished publish does not fail the batch', async () => {
  const finished = job({
    completedBatches: 2,
    finishedAt: '2026-10-06T12:01:00.000Z',
  });
  const redis = cache();
  redis.publish = async (_channel, message) => {
    if (message.includes('"job-finished"')) throw new EntityCacheError();
  };
  const result = await new EntitySyncBatch(
    database({ finish: finished }),
    cipher,
    reader(),
    redis,
    noSleep,
  ).run({ ...request, batch: 1 }, AbortSignal.timeout(5000));
  assert.ok(result.job.finishedAt);
});

test('a telemetry failure keeps the batch devices and skips the battery upsert', async () => {
  const db = database();
  const redis = cache();
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({
      devices: [{ devices: [device('d1'), device('d3')], missing: ['d2'] }],
      batteries: [new GoogleConnectionError('permission-denied')],
    }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'job_cancel_requested',
    'upsert_devices',
    'soft_delete_devices',
    'read_device_records',
    'finish_entity_sync_batch',
  ]);
  assert.deepEqual(db.calls.at(-1).values, [customerId, jobId, 0, null]);
  assert.deepEqual(names(redis.calls), [
    'setRecords',
    'remove',
    'removeMembers',
    'publish',
  ]);
  assert.equal(JSON.parse(redis.calls[3].args[1]).type, 'entity-batch');
  assert.equal(result.failure, null);
  assert.deepEqual(result.updated, ['d1', 'd3']);
  assert.deepEqual(result.removed, ['d2']);
});

test('a quota answer from telemetry still retries and writes batteries', async () => {
  const db = database();
  const source = reader({
    batteries: [
      new GoogleConnectionError('quota'),
      [{ deviceId: 'd1', battery: { status: 'no-report' }, reports: [] }],
    ],
  });
  const result = await new EntitySyncBatch(
    db,
    cipher,
    source,
    cache(),
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, null);
  assert.equal(
    names(source.calls).filter((name) => name === 'batteryBatch').length,
    2,
  );
  const upsert = db.calls.find(
    (call) => call.name === 'upsert_device_batteries',
  );
  assert.deepEqual(
    JSON.parse(upsert.values[1]).map((b) => b.deviceId),
    ['d1'],
  );
});

test('the freshness stamp comes from Postgres before the Directory read', async () => {
  const db = database();
  const source = reader();
  const deviceBatch = source.deviceBatch;
  source.deviceBatch = async (...args) => {
    db.calls.push({ name: 'deviceBatch', values: [] });
    return deviceBatch(...args);
  };
  await new EntitySyncBatch(db, cipher, source, cache(), noSleep).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(names(db.calls).slice(0, 5), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'deviceBatch',
    'job_cancel_requested',
    'upsert_devices',
  ]);
  const upsert = db.calls.find((call) => call.name === 'upsert_devices');
  assert.equal(upsert.values[2], clock.toISOString());
});

// The refresh path is a current observation. A list stays list, because stage_devices calls it (5.8).
test('a refresh read records the read observation kind', async () => {
  const db = database();
  await new EntitySyncBatch(db, cipher, reader(), cache(), noSleep).run(
    request,
    AbortSignal.timeout(5000),
  );
  const upsert = db.calls.find((call) => call.name === 'upsert_devices');
  assert.equal(upsert.values[3], 'read');
});

test('a telemetry quota sleep extends the batch claim on its in-flight IDs', async () => {
  const redis = cache();
  const waits = [];
  await new EntitySyncBatch(
    database(),
    cipher,
    reader({ batteries: [new GoogleConnectionError('quota')] }),
    redis,
    {
      backoff: () => 0,
      sleep: async () => void waits.push(redis.calls.length),
    },
  ).run(request, AbortSignal.timeout(5000));
  const extended = redis.calls.filter((call) => call.name === 'extendMembers');
  assert.equal(extended.length, 1);
  assert.deepEqual(extended[0].args, [
    'cc:entity-inflight:device:C0123456',
    ['d1', 'd2', 'd3'],
    120,
  ]);
  assert.deepEqual(
    waits.map((count) => redis.calls[count - 1].name),
    ['extendMembers'],
    'The extension precedes its sleep.',
  );
});

test('a failed claim extension does not stop a quota retry or a batch round', async () => {
  const redis = cache();
  redis.extendMembers = async () => {
    throw new EntityCacheError();
  };
  const result = await new EntitySyncBatch(
    database(),
    cipher,
    reader({ batteries: [new GoogleConnectionError('quota')], rounds: 1 }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, null);
  assert.deepEqual(result.updated, ['d1', 'd2', 'd3']);
});

test('the cancel tick ends a telemetry quota wait', async () => {
  const clock = timers();
  const redis = cache();
  let extended;
  const extension = new Promise((resolve) => (extended = resolve));
  const extend = redis.extendMembers;
  redis.extendMembers = async (...args) => {
    await extend(...args);
    extended();
  };
  const db = database({ cancels: [true] });
  const run = new EntitySyncBatch(
    db,
    cipher,
    reader({ batteries: [new GoogleConnectionError('quota')] }),
    redis,
    { backoff: () => 60_000, timers: clock.handle },
  ).run(request, AbortSignal.timeout(60_000));
  await extension;
  await clock.fire();
  await assert.rejects(
    run,
    (error) =>
      error instanceof DeviceSyncError && error.code === 'worker-stopping',
  );
  assert.equal(names(db.calls).includes('finish_entity_sync_batch'), false);
  assert.deepEqual(
    names(redis.calls),
    ['extendMembers'],
    'The wait ends without another read or a recorded batch.',
  );
  assert.deepEqual(clock.delays(), [30_000]);
  assert.equal(clock.count, 0, 'The tick stops at the end of the batch.');
});

test('the cancel tick aborts a stalled Directory read and the batch records nothing', async () => {
  const clock = timers();
  let entered;
  const started = new Promise((resolve) => (entered = resolve));
  const source = reader();
  source.deviceBatch = async (_credential, _customer, _ids, signal) => {
    entered();
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve, { once: true });
    });
    throw new GoogleConnectionError('network-failure');
  };
  const db = database({ cancels: [true] });
  const redis = cache();
  const run = new EntitySyncBatch(db, cipher, source, redis, {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await started;
  await clock.fire();
  await assert.rejects(
    run,
    (error) =>
      error instanceof DeviceSyncError && error.code === 'worker-stopping',
  );
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'job_cancel_requested',
  ]);
  assert.deepEqual(redis.calls, []);
});

test('a cancel read before the upsert stores nothing', async () => {
  const db = database({ cancels: [true] });
  const redis = cache();
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), redis, noSleep).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'entity-sync-changed',
  );
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'job_cancel_requested',
  ]);
  assert.deepEqual(redis.calls, []);
});

test('an earlier batch keeps its writes and records after a later batch is cancelled', async () => {
  const db = database({ cancels: [false, true] });
  const redis = cache();
  const first = await new EntitySyncBatch(
    db,
    cipher,
    reader(),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(first.failure, null);
  assert.equal(
    names(db.calls).filter((name) => name === 'upsert_devices').length,
    1,
  );
  assert.equal(
    names(db.calls).filter((name) => name === 'finish_entity_sync_batch')
      .length,
    1,
  );
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), redis, noSleep).run(
      { ...request, batch: 1 },
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'entity-sync-changed',
  );
  assert.equal(
    names(db.calls).filter((name) => name === 'upsert_devices').length,
    1,
    'The cancelled batch stores nothing.',
  );
  assert.equal(
    names(db.calls).filter((name) => name === 'finish_entity_sync_batch')
      .length,
    1,
    'The cancelled batch records nothing.',
  );
});

test('a failed cancel read fails the batch without a store', async () => {
  const db = database({ cancels: ['fail'] });
  const redis = cache();
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), redis, noSleep).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
  assert.equal(names(db.calls).includes('upsert_devices'), false);
  assert.equal(names(db.calls).includes('finish_entity_sync_batch'), false);
  assert.deepEqual(redis.calls, []);
});

test('a user batch upserts users, caches them, removes the missing ones, and publishes a user event', async () => {
  const db = database({ entityType: 'user', ids: ['u1', 'u2', 'u3'] });
  const redis = cache();
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({
      users: [{ users: [user('u1'), user('u3')], missing: ['u2'] }],
    }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.deepEqual(names(db.calls), [
    'read_entity_sync_batch',
    'clock_timestamp',
    'job_cancel_requested',
    'upsert_users',
    'soft_delete_users',
    'read_user_records',
    'finish_entity_sync_batch',
  ]);
  assert.deepEqual(
    JSON.parse(db.calls[3].values[1]).map((entry) => entry.userId),
    ['u1', 'u3'],
  );
  assert.deepEqual(
    JSON.parse(db.calls[3].values[1])[0].customSchemas,
    { StudentInfo: { GradeLevel: 7 } },
    'The raw customSchemas answer is stored unchanged.',
  );
  assert.deepEqual(db.calls[4].values, [
    customerId,
    JSON.stringify(['u2']),
    '2026-10-06T11:59:59.123Z',
  ]);
  assert.deepEqual(
    redis.calls[0].args[0].map((entry) => entry.key),
    ['cc:entity:user:C0123456:u1', 'cc:entity:user:C0123456:u3'],
  );
  assert.deepEqual(redis.calls[1].args[0], ['cc:entity:user:C0123456:u2']);
  const event = entityEventSchema.parse(JSON.parse(redis.calls.at(-1).args[1]));
  assert.deepEqual(event, {
    type: 'entity-batch',
    jobId,
    entityType: 'user',
    batch: 0,
    batchCount: 2,
    deviceIds: ['u1', 'u3'],
    removedIds: ['u2'],
  });
  assert.deepEqual(result.updated, ['u1', 'u3']);
  assert.deepEqual(result.removed, ['u2']);
  assert.equal(
    names(db.calls).includes('upsert_device_batteries'),
    false,
    'A user batch reads no telemetry.',
  );
});

test('a user batch reports and caches only the removals the store accepted', async () => {
  const db = database({
    entityType: 'user',
    ids: ['u1', 'u2'],
    acceptedRemovals: [],
  });
  const redis = cache();
  const result = await new EntitySyncBatch(
    db,
    cipher,
    reader({ users: [{ users: [user('u1')], missing: ['u2'] }] }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  assert.equal(result.failure, null);
  assert.deepEqual(result.updated, ['u1']);
  assert.deepEqual(
    result.removed,
    [],
    'A 404 that the store refuses is not a removal.',
  );
  assert.deepEqual(
    names(redis.calls),
    ['setRecords', 'removeMembers', 'publish'],
    'A refused removal evicts no cache key.',
  );
  const event = entityEventSchema.parse(JSON.parse(redis.calls.at(-1).args[1]));
  assert.deepEqual(event, {
    type: 'entity-batch',
    jobId,
    entityType: 'user',
    batch: 0,
    batchCount: 2,
    deviceIds: ['u1'],
    removedIds: [],
  });
});

test('a user batch that Google refuses records the failure and publishes no event', async () => {
  const db = database({ entityType: 'user', ids: ['u1', 'u2'] });
  const redis = cache();
  await new EntitySyncBatch(
    db,
    cipher,
    reader({ users: [new GoogleConnectionError('quota')] }),
    redis,
    noSleep,
  ).run(request, AbortSignal.timeout(5000));
  const finish = db.calls.find(
    (call) => call.name === 'finish_entity_sync_batch',
  );
  assert.deepEqual(finish.values.slice(3), ['quota']);
  assert.deepEqual(names(redis.calls), ['removeMembers']);
  assert.deepEqual(redis.calls[0].args, [
    'cc:entity-inflight:user:C0123456',
    ['u1', 'u2'],
  ]);
});

test('a user batch with a lost lease stops before any user write', async () => {
  const db = database({
    entityType: 'user',
    ids: ['u1', 'u2'],
    fail: { upsert_users: 'entity-sync-changed' },
  });
  await assert.rejects(
    new EntitySyncBatch(db, cipher, reader(), cache(), noSleep).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'entity-sync-changed',
  );
  assert.equal(names(db.calls).includes('finish_entity_sync_batch'), false);
});
