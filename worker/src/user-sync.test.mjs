import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { GoogleConnectionError } from '@campus/google-connection';
import { UserSync } from './user-sync.ts';
import { DeviceSyncError } from './device-sync.ts';
import { EntityCacheError, noEntityCache } from './entity-cache.ts';

const customerId = 'C0123456';
const request = {
  customerId,
  syncId: randomUUID(),
  correlationId: randomUUID(),
};
const state = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt: '2026-10-05T12:00:00.000Z',
  userCount: 2,
  failure: null,
  startedAt: '2026-10-05T11:59:00.000Z',
  checkedAt: '2026-10-05T12:00:00.000Z',
  stale: false,
};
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
  // The raw object is stored unchanged.
  customSchemas: { StudentInfo: { GradeLevel: 7 } },
});

function database({
  fail = {},
  onPage = () => undefined,
  removed = [],
  cancels = [],
  lease = () => undefined,
  onFinish = async () => undefined,
  settings = {
    batchConcurrency: 4,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      const name = /cc\.(\w+)/.exec(sql)[1];
      calls.push({ name, values });
      if (fail[name])
        throw Object.assign(new Error(name), {
          code: 'P0001',
          detail: fail[name],
        });
      if (name === 'job_settings') return { rows: [{ result: settings }] };
      if (name === 'user_sync_lease') {
        await lease(values);
        return { rows: [{ result: null }] };
      }
      if (name === 'job_cancel_requested') {
        const next = cancels.length > 0 ? cancels.shift() : false;
        if (next === 'fail')
          throw Object.assign(new Error(name), {
            code: 'P0001',
            detail: 'store-down',
          });
        return { rows: [{ result: next }] };
      }
      if (name === 'claim_user_sync')
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: randomUUID(),
                envelope: { sealed: true },
              },
            },
          ],
        };
      if (name === 'finish_user_sync') {
        await onFinish();
        return { rows: [{ result: state }] };
      }
      if (name === 'page_last_removed_user_ids')
        return { rows: [{ result: values[1] === '' ? removed : [] }] };
      if (name === 'page_user_records') onPage();
      if (name === 'page_user_records')
        return {
          rows: [
            { result: values[1] === '' ? [record('u1'), record('u2')] : [] },
          ],
        };
      return { rows: [{ result: 1 }] };
    },
  };
}
const record = (userId) => ({
  version: 1,
  record: {
    ...user(userId),
    // One hour old, so Redis keeps the record for the 23 hours it stays fresh.
    lastEntitySync: new Date(Date.now() - 3_600_000).toISOString(),
  },
});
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
/** The fixed two-unit tree of the hierarchy step (S1-B2). */
const orgUnitTree = [
  {
    orgUnitId: 'ou-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 'ou-students',
    name: 'Students',
    orgUnitPath: '/Students',
    parentOrgUnitId: 'ou-root',
  },
];
function reader({ users = [[user('u1'), user('u2')]] } = {}) {
  return {
    async *userPages() {
      for (const page of users) {
        if (page instanceof Error) throw page;
        yield page;
      }
    },
    async readOrgUnitTree() {
      return orgUnitTree;
    },
  };
}
const names = (calls) => calls.map((call) => call.name);

/** Timers whose interval the test fires by hand. */
function timers() {
  const intervals = new Map();
  let sequence = 0;
  const entries = (delay) =>
    [...intervals.values()].filter(
      (entry) => delay === undefined || entry.delay === delay,
    );
  return {
    handle: {
      setInterval(callback, delay) {
        const id = ++sequence;
        intervals.set(id, { callback, delay });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
    },
    async fire(delay) {
      for (const entry of entries(delay)) await entry.callback();
    },
    /** Start the callbacks of one delay without waiting for their answers. */
    start(delay) {
      return entries(delay).map((entry) => entry.callback());
    },
    get count() {
      return intervals.size;
    },
  };
}

const untilAborted = (signal) =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });

/** One page, then a read that ends only when the run signal aborts. */
function stallingReader() {
  let staged;
  const started = new Promise((resolve) => (staged = resolve));
  return {
    started,
    async *userPages(_credential, _customer, signal) {
      yield [user('u1'), user('u2')];
      staged();
      await untilAborted(signal);
      throw new GoogleConnectionError('network-failure');
    },
  };
}

/** An async iterable that runs one read and yields no page. */
function emptyRead(read) {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await read();
        return { done: true, value: undefined };
      },
    }),
  };
}

/** A read that stages no page. It waits until the test releases it, then raises quota. */
function quotaReader() {
  let started;
  const begun = new Promise((resolve) => (started = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return {
    started: begun,
    release,
    userPages: () =>
      emptyRead(async () => {
        started();
        await gate;
        throw new GoogleConnectionError('quota');
      }),
  };
}

/** A read that stages no page and ends when the test releases it. */
function holdingReader() {
  let started;
  const begun = new Promise((resolve) => (started = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return {
    started: begun,
    release,
    userPages: () =>
      emptyRead(async () => {
        started();
        await gate;
      }),
  };
}

test('stages every page, publishes the sync, and fills Redis with user records', async () => {
  const db = database();
  const redis = cache();
  const result = await new UserSync(db, cipher, reader(), redis).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(result, state);
  assert.deepEqual(names(db.calls), [
    'claim_user_sync',
    'job_settings',
    'stage_users',
    'publish_sync_org_units',
    'finish_user_sync',
    'page_last_removed_user_ids',
    'page_user_records',
    'page_user_records',
  ]);
  const stage = db.calls.find((call) => call.name === 'stage_users');
  assert.deepEqual(stage.values.slice(0, 3), [
    customerId,
    request.syncId,
    stage.values[2],
  ]);
  assert.deepEqual(
    JSON.parse(stage.values[3]).map((entry) => entry.userId),
    ['u1', 'u2'],
  );
  assert.deepEqual(JSON.parse(stage.values[3])[0].customSchemas, {
    StudentInfo: { GradeLevel: 7 },
  });
  assert.deepEqual(db.calls[6].values, [customerId, '', 1000]);
  assert.deepEqual(db.calls[7].values, [customerId, 'u2', 1000]);
  assert.deepEqual(names(redis.calls), ['setRecords', 'increment', 'publish']);
  assert.deepEqual(
    redis.calls[0].args[0].map((entry) => entry.key),
    ['cc:entity:user:C0123456:u1', 'cc:entity:user:C0123456:u2'],
  );
  assert.deepEqual(
    redis.calls[0].args[0].map((entry) => entry.seconds),
    [82800, 82800],
  );
  assert.deepEqual(redis.calls[1].args, ['cc:query-gen:user:C0123456']);
  assert.deepEqual(JSON.parse(redis.calls[2].args[1]), {
    type: 'full-sync',
    entityType: 'user',
    sync: state,
  });
});

test('a page failure records the failure and writes no records', async () => {
  const db = database();
  const redis = cache();
  await new UserSync(
    db,
    cipher,
    reader({
      users: [[user('u1')], new GoogleConnectionError('permission-denied')],
    }),
    redis,
  ).run(request, AbortSignal.timeout(5000));
  const finish = db.calls.find((call) => call.name === 'finish_user_sync');
  assert.deepEqual(finish.values.slice(3), ['permission-denied']);
  assert.deepEqual(names(redis.calls), ['publish']);
});

test('a second attempt for the same sync stops before Google access', async () => {
  const db = database({ fail: { claim_user_sync: 'user-sync-claimed' } });
  await assert.rejects(
    new UserSync(db, cipher, reader(), cache()).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'user-sync-claimed',
  );
  assert.deepEqual(names(db.calls), ['claim_user_sync']);
});

test('a lost lease stops staging and never publishes', async () => {
  const db = database({ fail: { stage_users: 'user-sync-changed' } });
  await assert.rejects(
    new UserSync(db, cipher, reader(), cache()).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'user-sync-changed',
  );
  assert.equal(names(db.calls).includes('finish_user_sync'), false);
});

test('a full sync deletes the cached records of the users it removed', async () => {
  const db = database({ removed: ['r1', 'r2'] });
  const redis = cache();
  await new UserSync(db, cipher, reader(), redis).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(names(redis.calls), [
    'remove',
    'setRecords',
    'increment',
    'publish',
  ]);
  assert.deepEqual(redis.calls[0].args[0], [
    'cc:entity:user:C0123456:r1',
    'cc:entity:user:C0123456:r2',
  ]);
});

test('a Redis fault after publication does not fail the sync', async () => {
  const db = database();
  const redis = cache();
  redis.setRecords = async (...args) => {
    redis.calls.push({ name: 'setRecords', args });
    throw new EntityCacheError();
  };
  const result = await new UserSync(db, cipher, reader(), redis).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(result, state);
  assert.ok(names(db.calls).includes('finish_user_sync'));
  assert.deepEqual(names(redis.calls), ['setRecords', 'publish']);
});

test('the no-op cache lets a full sync publish without Redis', async () => {
  const db = database();
  const result = await new UserSync(db, cipher, reader(), noEntityCache).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(result, state);
  assert.ok(names(db.calls).includes('finish_user_sync'));
});

test('the cancel tick aborts the stalled read and the raising finish leaves Redis untouched', async () => {
  const db = database({
    cancels: [true],
    fail: { finish_user_sync: 'user-sync-changed' },
  });
  const redis = cache();
  const clock = timers();
  const source = stallingReader();
  const run = new UserSync(db, cipher, source, redis, {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await source.started;
  await clock.fire();
  await assert.rejects(
    run,
    (error) =>
      error instanceof DeviceSyncError && error.code === 'user-sync-changed',
  );
  assert.deepEqual(names(db.calls), [
    'claim_user_sync',
    'job_settings',
    'stage_users',
    'job_cancel_requested',
    'finish_user_sync',
  ]);
  assert.deepEqual(names(redis.calls), []);
  assert.equal(clock.count, 0, 'The tick stops at the end of the run.');
});

test('the lease tick renews the run every 60 seconds and a quota stop records quota', async () => {
  const db = database();
  const clock = timers();
  const source = quotaReader();
  const run = new UserSync(db, cipher, source, cache(), {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await source.started;
  for (let tick = 0; tick < 25; tick++) await clock.fire(60_000);
  const claim = db.calls.find((call) => call.name === 'claim_user_sync');
  const renewals = db.calls.filter((call) => call.name === 'user_sync_lease');
  assert.equal(renewals.length, 25, 'One renewal per tick.');
  for (const renewal of renewals)
    assert.deepEqual(
      renewal.values,
      claim.values,
      'The renewal carries the lease of the run.',
    );
  assert.equal(
    names(db.calls).includes('stage_users'),
    false,
    'A quota wait stages no page.',
  );
  source.release();
  assert.deepEqual(await run, state);
  const finish = db.calls.find((call) => call.name === 'finish_user_sync');
  assert.deepEqual(finish.values.slice(3), ['quota']);
  assert.equal(clock.count, 0, 'Both ticks stop at the end of the run.');
  const counted = db.calls.length;
  await clock.fire();
  assert.equal(
    db.calls.length,
    counted,
    'No tick calls the store after the finish.',
  );
});

test('a refused renewal aborts the read and sends no finish', async () => {
  const db = database({ fail: { user_sync_lease: 'user-sync-changed' } });
  const clock = timers();
  const source = stallingReader();
  const run = new UserSync(db, cipher, source, cache(), {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await source.started;
  await clock.fire(60_000);
  await assert.rejects(
    run,
    (error) =>
      error instanceof DeviceSyncError && error.code === 'user-sync-changed',
  );
  assert.equal(
    names(db.calls).includes('finish_user_sync'),
    false,
    'A refused renewal finishes nothing.',
  );
  assert.equal(
    names(db.calls).filter((name) => name === 'stage_users').length,
    1,
    'No stage follows the abort.',
  );
  assert.equal(clock.count, 0, 'Both ticks stop at the end of the run.');
});

test('a failed renewal rejects with store-unavailable and sends no finish', async () => {
  const db = database({ fail: { user_sync_lease: 'store-down' } });
  const clock = timers();
  const source = stallingReader();
  const run = new UserSync(db, cipher, source, cache(), {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await source.started;
  await clock.fire(60_000);
  await assert.rejects(
    run,
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
  assert.equal(names(db.calls).includes('finish_user_sync'), false);
});

test('a tick sends no second renewal while one is open, and a late refusal changes nothing', async () => {
  let release;
  const open = new Promise((resolve) => (release = resolve));
  const db = database({
    lease: () =>
      open.then(() => {
        throw Object.assign(new Error('user_sync_lease'), {
          code: 'P0001',
          detail: 'user-sync-changed',
        });
      }),
  });
  const clock = timers();
  const source = holdingReader();
  const run = new UserSync(db, cipher, source, cache(), {
    timers: clock.handle,
  }).run(request, AbortSignal.timeout(5000));
  await source.started;
  const count = () =>
    names(db.calls).filter((name) => name === 'user_sync_lease').length;
  const pending = clock.start(60_000);
  assert.equal(count(), 1, 'The first tick renews once.');
  await clock.fire(60_000);
  assert.equal(count(), 1, 'No second call while the first renewal is open.');
  source.release();
  assert.deepEqual(await run, state);
  assert.equal(names(db.calls).includes('finish_user_sync'), true);
  release();
  await Promise.all(pending);
  assert.equal(count(), 1, 'A renewal answer after the stop changes nothing.');
  const counted = db.calls.length;
  await clock.fire();
  assert.equal(
    db.calls.length,
    counted,
    'No tick calls the store after the finish.',
  );
  assert.equal(clock.count, 0);
});

test('the run reads the job settings once after its claim and passes both wait limits to the page read', async () => {
  const db = database({
    settings: {
      batchConcurrency: 4,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 1_200,
      quotaMaxWaitSeconds: 30,
    },
  });
  const seen = [];
  const reading = {
    async *userPages(_credential, _customer, _signal, quota) {
      seen.push(quota);
      yield [user('u1')];
    },
  };
  await new UserSync(db, cipher, reading, cache()).run(
    request,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(seen, [{ quotaTimeLimitMs: 1_200_000, maxDelayMs: 30_000 }]);
  const reads = db.calls.filter((call) => call.name === 'job_settings');
  assert.equal(reads.length, 1, 'One settings read per run.');
  assert.deepEqual(reads[0].values, [customerId]);
  assert.equal(
    names(db.calls).indexOf('job_settings'),
    1,
    'The read follows the claim and comes before every page call.',
  );
});

test('a failed settings read rejects with store-unavailable without a page or a finish', async () => {
  const db = database({ fail: { job_settings: 'store-down' } });
  const clock = timers();
  let read = 0;
  const reading = {
    async *userPages() {
      read += 1;
      yield [];
    },
  };
  await assert.rejects(
    new UserSync(db, cipher, reading, cache(), {
      timers: clock.handle,
    }).run(request, AbortSignal.timeout(5000)),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
  assert.equal(read, 0, 'The run reads no page.');
  assert.equal(
    names(db.calls).includes('finish_user_sync'),
    false,
    'The run sends no finish.',
  );
  assert.deepEqual(names(db.calls), ['claim_user_sync', 'job_settings']);
  assert.equal(clock.count, 0, 'Both ticks stop at the end of the run.');
});

test('a malformed settings answer rejects with store-unavailable', async () => {
  const db = database({ settings: { batchConcurrency: 4 } });
  await assert.rejects(
    new UserSync(db, cipher, reader(), cache()).run(
      request,
      AbortSignal.timeout(5000),
    ),
    (error) =>
      error instanceof DeviceSyncError && error.code === 'store-unavailable',
  );
  assert.equal(
    names(db.calls).includes('finish_user_sync'),
    false,
    'A malformed answer finishes nothing.',
  );
  assert.equal(names(db.calls).includes('stage_users'), false);
});
