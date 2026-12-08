/**
 * The hierarchy step of both full syncs (S1 design 3.10, E8, EC17).
 *
 * One shared case list runs every guard of Scope item 6 for a device sync and a user sync. The
 * fakes are copies of the ones in `device-sync.test.mjs` and `user-sync.test.mjs`, so this file
 * imports no factory from another test file.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { GoogleConnectionError } from '@campus/google-connection';
import { DeviceSync, DeviceSyncError } from './device-sync.ts';
import { UserSync } from './user-sync.ts';

const customerId = 'C0123456';
const request = {
  customerId,
  syncId: randomUUID(),
  correlationId: randomUUID(),
};
// One sampled test clock. Every fixture time is relative to it, so no calendar date expires.
const clock = Date.now();
const observedAt = new Date(clock).toISOString();
const startedAt = new Date(clock - 60_000).toISOString();
const deviceState = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  deviceCount: 1,
  failure: null,
  telemetryFailure: null,
  startedAt,
  checkedAt: observedAt,
  stale: false,
};
const userState = {
  customerId,
  generation: 1,
  status: 'ready',
  observedAt,
  userCount: 1,
  failure: null,
  startedAt,
  checkedAt: observedAt,
  stale: false,
};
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
  customSchemas: {},
});
/** One fixed two-unit tree. The root carries the null parent. */
const tree = [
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
const cipher = {
  open: () => ({ subject: 'fixture@example.invalid', serviceAccount: {} }),
};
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

/**
 * One fake database of the full sync path. `publishes` holds one answer per wrapper call:
 * a lease code throws it as the DETAIL, and `refused` throws without a DETAIL, which the store
 * maps to store-unavailable.
 */
function database(
  c,
  { fail = {}, publishes = [], cancels = [], onFinish } = {},
) {
  const calls = [];
  const claim = c.type === 'device' ? 'claim_device_sync' : 'claim_user_sync';
  const lease = c.type === 'device' ? 'device_sync_lease' : 'user_sync_lease';
  const removed =
    c.type === 'device'
      ? 'page_last_removed_device_ids'
      : 'page_last_removed_user_ids';
  const records =
    c.type === 'device' ? 'page_device_records' : 'page_user_records';
  return {
    calls,
    async query(sql, values) {
      const name = /cc\.(\w+)/.exec(sql)[1];
      calls.push({ name, values });
      const failure =
        name === 'publish_sync_org_units' && publishes.length > 0
          ? publishes.shift()
          : fail[name];
      if (failure === 'refused')
        throw Object.assign(new Error(name), { code: '22023' });
      if (failure)
        throw Object.assign(new Error(name), {
          code: 'P0001',
          detail: failure,
        });
      if (name === 'job_settings')
        return {
          rows: [
            {
              result: {
                batchConcurrency: 4,
                jobBatchSize: 500,
                googleBatchLimit: 250,
                quotaTimeLimitSeconds: 900,
                quotaMaxWaitSeconds: 60,
              },
            },
          ],
        };
      if (name === 'job_cancel_requested') {
        const next = cancels.length > 0 ? cancels.shift() : false;
        return { rows: [{ result: next }] };
      }
      if (name === claim)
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
      if (name === c.finish) {
        await onFinish?.();
        return { rows: [{ result: c.state }] };
      }
      if (name === lease) return { rows: [{ result: null }] };
      if (name === removed || name === records)
        return { rows: [{ result: [] }] };
      return { rows: [{ result: null }] };
    },
  };
}

/** The fake reader of one case. The pages raise the errors that they hold. */
function reading(c, { pages = c.pages(), batteries = [], treeRead } = {}) {
  const pagesOf = async function* () {
    for (const page of pages) {
      if (page instanceof Error) throw page;
      yield page;
    }
  };
  const reader = {
    readOrgUnitTree: treeRead ?? (async () => tree),
  };
  if (c.type === 'device') reader.devicePages = pagesOf;
  else reader.userPages = pagesOf;
  if (c.type === 'device')
    reader.batteryPages = async function* () {
      for (const page of batteries) {
        if (page instanceof Error) throw page;
        yield page;
      }
    };
  return reader;
}

/** A tree read that holds until its signal aborts, then raises a network failure. */
function holdingTree(c) {
  let staged;
  const started = new Promise((resolve) => (staged = resolve));
  const base = reading(c);
  return {
    started,
    reader: {
      ...base,
      readOrgUnitTree: async (_credential, _customer, signal) => {
        staged();
        await untilAborted(signal);
        throw new GoogleConnectionError('network-failure');
      },
    },
  };
}

const cases = [
  {
    type: 'device',
    finish: 'finish_device_sync',
    lease: 'device_sync_lease',
    leaseCode: 'device-sync-changed',
    state: deviceState,
    pages: () => [[device('d1')]],
    start: (db, source, redis, options) =>
      new DeviceSync(db, cipher, source, redis, options),
  },
  {
    type: 'user',
    finish: 'finish_user_sync',
    lease: 'user_sync_lease',
    leaseCode: 'user-sync-changed',
    state: userState,
    pages: () => [[user('u1')]],
    start: (db, source, redis, options) =>
      new UserSync(db, cipher, source, redis, options),
  },
];

for (const c of cases) {
  const run = (db, source, redis, options) =>
    c.start(db, source, redis, options).run(request, AbortSignal.timeout(5000));

  test(`O1 ${c.type}: the tree publish runs right before the finish call`, async () => {
    const db = database(c);
    const result = await run(db, reading(c), cache());
    assert.deepEqual(result, c.state);
    const published = db.calls.filter(
      (call) => call.name === 'publish_sync_org_units',
    );
    assert.equal(published.length, 1, 'One wrapper call.');
    assert.equal(
      names(db.calls).indexOf('publish_sync_org_units'),
      names(db.calls).indexOf(c.finish) - 1,
      'The publish comes right before the finish call.',
    );
    const claim = db.calls[0];
    assert.equal(
      claim.name,
      c.type === 'device' ? 'claim_device_sync' : 'claim_user_sync',
    );
    assert.deepEqual(published[0].values, [
      customerId,
      c.type,
      request.syncId,
      claim.values[2],
      JSON.stringify(tree),
      null,
    ]);
  });

  for (const [error, code] of [
    [new GoogleConnectionError('permission-denied'), 'permission-denied'],
    [new TypeError('the reader failed'), 'request-failed'],
  ]) {
    test(`O2 ${c.type}: a failed read records ${code} and the sync continues`, async () => {
      const db = database(c);
      const redis = cache();
      const result = await run(
        db,
        reading(c, {
          treeRead: async () => {
            throw error;
          },
        }),
        redis,
      );
      const published = db.calls.filter(
        (call) => call.name === 'publish_sync_org_units',
      );
      assert.equal(
        published.length,
        1,
        'One wrapper call records the failure.',
      );
      assert.deepEqual(published[0].values.slice(4), [null, code]);
      const finish = db.calls.find((call) => call.name === c.finish);
      assert.ok(finish, 'The finish call runs.');
      assert.equal(finish.values[3], null, 'The sync keeps a null failure.');
      assert.deepEqual(
        names(redis.calls),
        ['increment', 'publish'],
        'The Redis fill runs.',
      );
      assert.deepEqual(result, c.state);
    });
  }

  test(`O3 ${c.type}: an entity failure skips the tree`, async () => {
    const db = database(c);
    let reads = 0;
    await run(
      db,
      reading(c, {
        pages: [new GoogleConnectionError('quota')],
        treeRead: async () => {
          reads += 1;
          return tree;
        },
      }),
      cache(),
    );
    assert.equal(reads, 0, 'The step reads no tree.');
    assert.equal(
      names(db.calls).includes('publish_sync_org_units'),
      false,
      'The step makes no wrapper call.',
    );
    const finish = db.calls.find((call) => call.name === c.finish);
    assert.equal(finish.values[3], 'quota');
  });

  test(`O4 ${c.type}: a refused lease during the tree read ends the run`, async () => {
    const db = database(c, { fail: { [c.lease]: c.leaseCode } });
    const clock = timers();
    const source = holdingTree(c);
    const pending = run(db, source.reader, cache(), { timers: clock.handle });
    await source.started;
    await clock.fire(60_000);
    await assert.rejects(
      pending,
      (error) => error instanceof DeviceSyncError && error.code === c.leaseCode,
    );
    assert.equal(
      names(db.calls).filter((name) => name === c.lease).length,
      1,
      'The lease call runs once.',
    );
    assert.equal(
      names(db.calls).includes('publish_sync_org_units'),
      false,
      'A refused lease makes no wrapper call.',
    );
    assert.equal(
      names(db.calls).includes(c.finish),
      false,
      'A refused lease finishes nothing.',
    );
    assert.equal(clock.count, 0, 'Both ticks stop at the end of the run.');
  });

  test(`O5 ${c.type}: a cancel during the tree read makes no wrapper call and still finishes`, async () => {
    const db = database(c, { cancels: [true] });
    const clock = timers();
    const source = holdingTree(c);
    const pending = run(db, source.reader, cache(), { timers: clock.handle });
    await source.started;
    await clock.fire(30_000);
    assert.deepEqual(await pending, c.state);
    assert.equal(
      names(db.calls).includes('publish_sync_org_units'),
      false,
      'A cancel makes no wrapper call.',
    );
    const finish = db.calls.find((call) => call.name === c.finish);
    assert.ok(finish, 'The finish call runs.');
    assert.equal(finish.values[3], null);
    assert.equal(clock.count, 0, 'Both ticks stop at the end of the run.');
  });

  test(`O6 ${c.type}: a lease code from the wrapper ends the run`, async () => {
    const db = database(c, { publishes: [c.leaseCode] });
    await assert.rejects(
      run(db, reading(c), cache()),
      (error) => error instanceof DeviceSyncError && error.code === c.leaseCode,
    );
    assert.equal(
      names(db.calls).includes(c.finish),
      false,
      'A lease code finishes nothing.',
    );
  });

  test(`O7 ${c.type}: a refused tree records invalid-response and the sync continues`, async () => {
    const db = database(c, { publishes: ['refused'] });
    const result = await run(db, reading(c), cache());
    assert.deepEqual(result, c.state);
    const published = db.calls.filter(
      (call) => call.name === 'publish_sync_org_units',
    );
    assert.equal(published.length, 2, 'One publish and one failure record.');
    assert.deepEqual(published[0].values.slice(4), [
      JSON.stringify(tree),
      null,
    ]);
    assert.deepEqual(published[1].values.slice(4), [null, 'invalid-response']);
    assert.ok(
      names(db.calls).includes(c.finish),
      'The sync finishes after the failure record.',
    );
  });

  test(`O7 ${c.type}: a second refused call still finishes`, async () => {
    const db = database(c, { publishes: ['refused', 'refused'] });
    const result = await run(db, reading(c), cache());
    assert.deepEqual(result, c.state);
    assert.equal(
      db.calls.filter((call) => call.name === 'publish_sync_org_units').length,
      2,
      'No third wrapper call.',
    );
    assert.ok(
      names(db.calls).includes(c.finish),
      'The sync finishes after the second refusal.',
    );
  });
}

test('O3 device control: a battery failure alone still reads and publishes the tree', async () => {
  const c = cases[0];
  const db = database(c);
  const result = await c
    .start(
      db,
      reading(c, {
        batteries: [new GoogleConnectionError('permission-denied')],
      }),
      cache(),
    )
    .run(request, AbortSignal.timeout(5000));
  assert.deepEqual(result, deviceState);
  assert.equal(
    names(db.calls).filter((name) => name === 'publish_sync_org_units').length,
    1,
    'The battery failure alone does not skip the step.',
  );
  const finish = db.calls.find((call) => call.name === 'finish_device_sync');
  assert.deepEqual(finish.values.slice(3), [null, 'permission-denied']);
});
