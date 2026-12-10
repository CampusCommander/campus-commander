/**
 * The shared stream feed (design sections 5, 6, 7.3, and 9.4, card EK-B4).
 *
 * The descriptor decides the entity type, the event shapes, the extra events, and the hidden
 * failure fields, so no kit branch names an entity (eng-lead rule 2). The feed holds the only
 * entity filter of the stream (Fix 3). The base literals below come from the old twins at
 * b5165f7a, run by the command that the hand-off names.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deviceStreamEventSchema,
  userStreamEventSchema,
} from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { entityFeed, hideFailures } from './entity-stream.ts';
import { testEntity } from './test-entity.mjs';

const JOB_ID = '33333333-3333-4333-8333-333333333333';

const job = (entityType) => ({
  jobId: JOB_ID,
  customerId: 'C0123456',
  entityType,
  batchCount: 1,
  completedBatches: 0,
  failedBatches: 1,
  failure: 'quota',
  createdAt: '2026-10-06T12:00:00.000Z',
  finishedAt: '2026-10-06T12:01:00.000Z',
});

/** The device sync state of the base literals. */
const deviceSync = {
  customerId: 'C0123456',
  generation: 1,
  status: 'failed',
  observedAt: '2026-10-06T12:00:00.000Z',
  deviceCount: 10,
  failure: 'network-failure',
  telemetryFailure: 'quota',
  startedAt: '2026-10-06T11:00:00.000Z',
  checkedAt: '2026-10-06T12:00:00.000Z',
  stale: false,
};

/** The user sync state of the base literals. It carries no telemetry failure. */
const userSync = {
  customerId: 'C0123456',
  generation: 1,
  status: 'failed',
  observedAt: '2026-10-06T12:00:00.000Z',
  userCount: 5,
  failure: 'network-failure',
  startedAt: '2026-10-06T11:00:00.000Z',
  checkedAt: '2026-10-06T12:00:00.000Z',
  stale: false,
};

const batch = (entityType, ids, removedIds) => ({
  type: 'entity-batch',
  jobId: JOB_ID,
  entityType,
  batch: 0,
  batchCount: 1,
  ids,
  removedIds,
});

const deviceBatch = batch('device', ['d1', 'd2'], ['d3']);
const userBatch = batch('user', ['u1', 'u2'], ['u3']);
const itemBatch = batch('item', ['i1'], ['i2']);
const deviceFinished = { type: 'job-finished', job: job('device') };
const userFinished = { type: 'job-finished', job: job('user') };
const deviceFullSync = {
  type: 'full-sync',
  entityType: 'device',
  sync: deviceSync,
};
const userFullSync = { type: 'full-sync', entityType: 'user', sync: userSync };
const schemaChange = { type: 'schema-change', entityType: 'user' };
const jobChanged = {
  type: 'job-changed',
  jobId: JOB_ID,
  displayId: 'UPD-006',
  revision: 1,
  requestedBy: '44444444-4444-4444-8444-444444444444',
};

/** One feed of one descriptor, with the reads that the case names. */
const feedOf = (descriptor, reads = {}) =>
  entityFeed(descriptor, FULL_ACCESS, {
    seesEveryJob: false,
    visibleJob: async () => ({ failure: 'quota' }),
    sync: async () => null,
    ...reads,
  });

const DEVICE_PROJECTION = {
  customerId: 'C0123456',
  generation: 1,
  status: 'failed',
  observedAt: '2026-10-06T12:00:00.000Z',
  deviceCount: 10,
  failure: null,
  telemetryFailure: null,
  startedAt: '2026-10-06T11:00:00.000Z',
  checkedAt: '2026-10-06T12:00:00.000Z',
  stale: false,
};

const USER_PROJECTION = {
  customerId: 'C0123456',
  generation: 1,
  status: 'failed',
  observedAt: '2026-10-06T12:00:00.000Z',
  userCount: 5,
  failure: null,
  startedAt: '2026-10-06T11:00:00.000Z',
  checkedAt: '2026-10-06T12:00:00.000Z',
  stale: false,
};

const DEVICE_BATCH =
  '{"type":"entity-batch","entityType":"device","ids":["d1","d2"],"removedIds":["d3"]}';
const DEVICE_JOB_FINISHED = '{"type":"job-finished","failure":"quota"}';
const DEVICE_JOB_FAILED = '{"type":"job-finished","failure":null}';
// S2: the device frame holds no entityType key.
const DEVICE_FULL_SYNC =
  '{"type":"full-sync","entityType":"device","sync":{"customerId":"C0123456","generation":1,"status":"failed","observedAt":"2026-10-06T12:00:00.000Z","deviceCount":10,"failure":"network-failure","telemetryFailure":"quota","startedAt":"2026-10-06T11:00:00.000Z","checkedAt":"2026-10-06T12:00:00.000Z","stale":false}}';
// S3 and S13: a failed read clears the hidden failure fields of the entity.
const DEVICE_FULL_SYNC_FAILED =
  '{"type":"full-sync","entityType":"device","sync":{"customerId":"C0123456","generation":1,"status":"failed","observedAt":"2026-10-06T12:00:00.000Z","deviceCount":10,"failure":null,"telemetryFailure":null,"startedAt":"2026-10-06T11:00:00.000Z","checkedAt":"2026-10-06T12:00:00.000Z","stale":false}}';
const USER_BATCH =
  '{"type":"entity-batch","entityType":"user","ids":["u1","u2"],"removedIds":["u3"]}';
const USER_JOB_FINISHED =
  '{"type":"job-finished","entityType":"user","failure":"quota"}';
const USER_JOB_FAILED =
  '{"type":"job-finished","entityType":"user","failure":null}';
const USER_FULL_SYNC =
  '{"type":"full-sync","entityType":"user","sync":{"customerId":"C0123456","generation":1,"status":"failed","observedAt":"2026-10-06T12:00:00.000Z","userCount":5,"failure":"network-failure","startedAt":"2026-10-06T11:00:00.000Z","checkedAt":"2026-10-06T12:00:00.000Z","stale":false}}';
// S3: the user frame holds no telemetryFailure key.
const USER_FULL_SYNC_FAILED =
  '{"type":"full-sync","entityType":"user","sync":{"customerId":"C0123456","generation":1,"status":"failed","observedAt":"2026-10-06T12:00:00.000Z","userCount":5,"failure":null,"startedAt":"2026-10-06T11:00:00.000Z","checkedAt":"2026-10-06T12:00:00.000Z","stale":false}}';
const USER_SCHEMA_CHANGE = '{"type":"schema-change","entityType":"user"}';

test('the feed refuses a missing scope', () => {
  const reads = {
    seesEveryJob: true,
    visibleJob: async () => null,
    sync: async () => null,
  };
  // The scope is a required argument, so a forgotten scope fails closed.
  assert.throws(() => entityFeed(testEntity), TypeError);
  assert.throws(() => entityFeed(testEntity, undefined, reads), TypeError);
  assert.throws(() => entityFeed(testEntity, null, reads), TypeError);
});

test('the feed forwards an entity batch with the ID lists of the scope', async () => {
  assert.equal(
    JSON.stringify(
      (await feedOf(deviceDescriptor).forward(deviceBatch, false)).event,
    ),
    DEVICE_BATCH,
  );
  assert.equal(
    JSON.stringify(
      (await feedOf(userDescriptor).forward(userBatch, false)).event,
    ),
    USER_BATCH,
  );
  const item = await feedOf(testEntity).forward(itemBatch, false);
  assert.deepEqual(item.event, {
    type: 'entity-batch',
    entityType: 'item',
    ids: ['i1'],
    removedIds: ['i2'],
  });
});

test('the feed drops every event of another entity type', async () => {
  const deviceFeed = feedOf(deviceDescriptor);
  const userFeed = feedOf(userDescriptor);
  const itemFeed = feedOf(testEntity);
  // A batch, a full sync, and a finished job of the other entity read null.
  assert.equal(await deviceFeed.forward(userBatch, false), null);
  assert.equal(await deviceFeed.forward(userFullSync, false), null);
  assert.equal(await deviceFeed.forward(userFinished, false), null);
  assert.equal(await userFeed.forward(deviceBatch, false), null);
  assert.equal(await userFeed.forward(deviceFullSync, false), null);
  assert.equal(await userFeed.forward(deviceFinished, false), null);
  // The test entity forwards no device event and no user event.
  assert.equal(await itemFeed.forward(deviceBatch, false), null);
  assert.equal(await itemFeed.forward(deviceFinished, false), null);
  assert.equal(await itemFeed.forward(deviceFullSync, false), null);
  assert.equal(await itemFeed.forward(userBatch, false), null);
  assert.equal(await itemFeed.forward(userFinished, false), null);
  assert.equal(await itemFeed.forward(userFullSync, false), null);
  assert.equal(await itemFeed.forward(schemaChange, false), null);
});

test('an event without an entity type reads null without a throw', async () => {
  // The job channel shares the stream. Its event names no entity type, so no feed takes it.
  for (const descriptor of [deviceDescriptor, userDescriptor, testEntity]) {
    assert.equal(await feedOf(descriptor).forward(jobChanged, false), null);
    assert.equal(await feedOf(descriptor).forward(jobChanged, true), null);
  }
});

test('the device frames keep their base literals', async () => {
  const feed = feedOf(deviceDescriptor);
  // A holder of jobs:read receives the sync state of the event unchanged.
  const everyJob = feedOf(deviceDescriptor, { seesEveryJob: true });
  assert.equal(
    JSON.stringify((await feed.forward(deviceFinished, false)).event),
    DEVICE_JOB_FINISHED,
  );
  assert.equal(
    JSON.stringify((await everyJob.forward(deviceFullSync, false)).event),
    DEVICE_FULL_SYNC,
  );
  // A caller that reads its own jobs receives its projection.
  const projected = feedOf(deviceDescriptor, {
    sync: async () => DEVICE_PROJECTION,
  });
  assert.equal(
    JSON.stringify((await projected.forward(deviceFullSync, false)).event),
    DEVICE_FULL_SYNC_FAILED,
  );
  assert.equal(
    JSON.stringify((await everyJob.forward(deviceFinished, true)).event),
    DEVICE_JOB_FAILED,
  );
  assert.equal(
    JSON.stringify((await feed.forward(deviceFullSync, true)).event),
    DEVICE_FULL_SYNC_FAILED,
  );
});

test('the user frames keep their base literals', async () => {
  const feed = feedOf(userDescriptor);
  const everyJob = feedOf(userDescriptor, { seesEveryJob: true });
  assert.equal(
    JSON.stringify((await feed.forward(userFinished, false)).event),
    USER_JOB_FINISHED,
  );
  assert.equal(
    JSON.stringify((await everyJob.forward(userFullSync, false)).event),
    USER_FULL_SYNC,
  );
  const projected = feedOf(userDescriptor, {
    sync: async () => USER_PROJECTION,
  });
  assert.equal(
    JSON.stringify((await projected.forward(userFullSync, false)).event),
    USER_FULL_SYNC_FAILED,
  );
  assert.equal(
    JSON.stringify((await everyJob.forward(userFinished, true)).event),
    USER_JOB_FAILED,
  );
  assert.equal(
    JSON.stringify((await feed.forward(userFullSync, true)).event),
    USER_FULL_SYNC_FAILED,
  );
});

test('a failed read sends its frame and then ends the stream', async () => {
  // A holder of every job keeps the base answer of the failed job path.
  const everyJob = (descriptor) => feedOf(descriptor, { seesEveryJob: true });
  const cases = [
    [deviceDescriptor, deviceFinished, DEVICE_JOB_FAILED],
    [deviceDescriptor, deviceFullSync, DEVICE_FULL_SYNC_FAILED],
    [userDescriptor, userFinished, USER_JOB_FAILED],
    [userDescriptor, userFullSync, USER_FULL_SYNC_FAILED],
  ];
  for (const [descriptor, event, frame] of cases) {
    const feed =
      event.type === 'job-finished' ? everyJob(descriptor) : feedOf(descriptor);
    const forwarded = await feed.forward(event, true);
    assert.equal(forwarded.end, true);
    assert.equal(JSON.stringify(forwarded.event), frame);
  }
  // A caller that reads its own jobs receives no job-finished frame after a failed read.
  assert.equal(
    await feedOf(deviceDescriptor).forward(deviceFinished, true),
    null,
  );
  assert.equal(await feedOf(userDescriptor).forward(userFinished, true), null);
});

test('an extra event carries no read, and a failed read ends the stream', async () => {
  const reads = { seesEveryJob: true, sync: async () => null };
  const feed = feedOf(userDescriptor, {
    ...reads,
    visibleJob: async () => assert.fail('The extra event reads no failure.'),
  });
  assert.equal(
    JSON.stringify((await feed.forward(schemaChange, false)).event),
    USER_SCHEMA_CHANGE,
  );
  assert.deepEqual(await feed.forward(schemaChange, true), {
    event: JSON.parse(USER_SCHEMA_CHANGE),
    end: true,
  });
  // The device feed and the test entity carry no extra event.
  assert.equal(
    await feedOf(deviceDescriptor).forward(schemaChange, false),
    null,
  );
  assert.equal(await feedOf(testEntity).forward(schemaChange, false), null);
});

test('FULL_ACCESS forwards each batch ID list and each sync state unchanged', async () => {
  const device = await feedOf(deviceDescriptor, {
    seesEveryJob: true,
  }).forward(deviceFullSync, false);
  assert.deepEqual(device.event.sync, deviceSync);
  const user = await feedOf(userDescriptor, { seesEveryJob: true }).forward(
    userFullSync,
    false,
  );
  assert.deepEqual(user.event.sync, userSync);
  const deviceIds = await feedOf(deviceDescriptor).forward(deviceBatch, false);
  assert.deepEqual(deviceIds.event.ids, deviceBatch.ids);
  assert.deepEqual(deviceIds.event.removedIds, deviceBatch.removedIds);
  const userIds = await feedOf(userDescriptor).forward(userBatch, false);
  assert.deepEqual(userIds.event.ids, userBatch.ids);
  assert.deepEqual(userIds.event.removedIds, userBatch.removedIds);
});

test('each forwarded event passes the stream schema of its own entity', async () => {
  const deviceFrames = [
    (await feedOf(deviceDescriptor).forward(deviceBatch, false)).event,
    (await feedOf(deviceDescriptor).forward(deviceFinished, false)).event,
    (await feedOf(deviceDescriptor).forward(deviceFullSync, false)).event,
    (
      await feedOf(deviceDescriptor, { seesEveryJob: true }).forward(
        deviceFinished,
        true,
      )
    ).event,
    (await feedOf(deviceDescriptor).forward(deviceFullSync, true)).event,
  ];
  for (const frame of deviceFrames)
    assert.equal(deviceStreamEventSchema.safeParse(frame).success, true);
  // A device frame is not a user frame, and the reverse.
  assert.equal(userStreamEventSchema.safeParse(deviceFrames[1]).success, false);
  const userFrames = [
    (await feedOf(userDescriptor).forward(userBatch, false)).event,
    (await feedOf(userDescriptor).forward(userFinished, false)).event,
    (await feedOf(userDescriptor).forward(userFullSync, false)).event,
    (await feedOf(userDescriptor).forward(schemaChange, false)).event,
  ];
  for (const frame of userFrames)
    assert.equal(userStreamEventSchema.safeParse(frame).success, true);
  assert.equal(deviceStreamEventSchema.safeParse(userFrames[1]).success, false);
  // The feed parses each event with the schema of its descriptor, so a malformed frame never
  // reaches the browser and a wrong schema never sends a frame.
  await assert.rejects(() =>
    feedOf(deviceDescriptor).forward(
      { ...deviceBatch, ids: ['x'.repeat(129)] },
      false,
    ),
  );
  await assert.rejects(() =>
    feedOf(userDescriptor).forward(
      {
        type: 'full-sync',
        entityType: 'user',
        sync: { customerId: 'C0123456', generation: 1 },
      },
      false,
    ),
  );
});

test('the visible job read runs in the place of its twin', async () => {
  const asked = [];
  const feed = feedOf(deviceDescriptor, {
    visibleJob: async (jobId) => {
      asked.push(jobId);
      return { failure: 'quota' };
    },
  });
  const forwarded = await feed.forward(deviceFinished, false);
  assert.deepEqual(asked, [JOB_ID]);
  assert.equal(JSON.stringify(forwarded.event), DEVICE_JOB_FINISHED);
  // A holder of jobs:read reads the failure of the event and runs no read.
  const everyJob = feedOf(deviceDescriptor, {
    seesEveryJob: true,
    visibleJob: async () => assert.fail('A jobs holder reads no failure.'),
  });
  assert.equal(
    JSON.stringify((await everyJob.forward(deviceFinished, false)).event),
    DEVICE_JOB_FINISHED,
  );
});

test('the sync read runs once when the caller reads its own jobs', async () => {
  let reads = 0;
  const feed = feedOf(deviceDescriptor, {
    sync: async () => {
      reads += 1;
      return DEVICE_PROJECTION;
    },
  });
  const forwarded = await feed.forward(deviceFullSync, false);
  assert.equal(reads, 1);
  assert.deepEqual(forwarded.event.sync, DEVICE_PROJECTION);
  // A holder of jobs:read takes the sync state of the event and runs no read.
  const everyJob = feedOf(deviceDescriptor, {
    seesEveryJob: true,
    sync: async () => assert.fail('A jobs holder reads no sync.'),
  });
  assert.deepEqual(
    (await everyJob.forward(deviceFullSync, false)).event.sync,
    deviceSync,
  );
});

test('a failed read runs no read and catches no read error', async () => {
  const feed = feedOf(deviceDescriptor, {
    visibleJob: async () => assert.fail('The failed frame runs no read.'),
    sync: async () => assert.fail('The failed frame runs no read.'),
  });
  // A caller that reads its own jobs receives no job-finished frame after a failed read.
  assert.equal(await feed.forward(deviceFinished, true), null);
  assert.equal(
    JSON.stringify((await feed.forward(deviceFullSync, true)).event),
    DEVICE_FULL_SYNC_FAILED,
  );
  // A read error escapes the feed. `streamEvents` handles a timed-out read.
  const failing = feedOf(deviceDescriptor, {
    visibleJob: async () => {
      throw new Error('store down');
    },
  });
  await assert.rejects(
    () => failing.forward(deviceFinished, false),
    /store down/,
  );
});

test('hideFailures clears the fields of its descriptor alone', () => {
  const device = hideFailures(deviceDescriptor, deviceSync);
  assert.equal(device.failure, null);
  assert.equal(device.telemetryFailure, null);
  const user = hideFailures(userDescriptor, userSync);
  assert.equal(user.failure, null);
  assert.equal('telemetryFailure' in user, false);
  // The user rule keeps a telemetry field that a device state carries.
  assert.equal(
    hideFailures(userDescriptor, deviceSync).telemetryFailure,
    'quota',
  );
  assert.equal(hideFailures(testEntity, { failure: 'quota' }).failure, null);
});
