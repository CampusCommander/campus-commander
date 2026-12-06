import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceStreamEventSchema, entityEventSchema } from './entity-cache.ts';
import { userStreamEventSchema } from './users.ts';

const at = '2026-12-06T12:00:00.000Z';

const deviceSync = {
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt: at,
  deviceCount: 2,
  failure: null,
  telemetryFailure: null,
  startedAt: at,
  checkedAt: at,
  stale: false,
};

const userSync = {
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt: at,
  userCount: 3,
  failure: null,
  startedAt: at,
  checkedAt: at,
  stale: false,
};

const channelBatch = (entityType, ids) => ({
  type: 'entity-batch',
  jobId: '33333333-3333-4333-8333-333333333333',
  entityType,
  batch: 0,
  batchCount: 1,
  ids,
  removedIds: [],
});

const streamBatch = (entityType, ids) => ({
  type: 'entity-batch',
  entityType,
  ids,
  removedIds: [],
});

test('one batch shape carries the ids of both entities', () => {
  const device = entityEventSchema.parse(channelBatch('device', ['d1', 'd2']));
  const user = entityEventSchema.parse(channelBatch('user', ['u1']));
  assert.deepEqual(device.ids, ['d1', 'd2']);
  assert.deepEqual(user.ids, ['u1']);
  assert.equal(device.entityType, 'device');
  assert.equal(user.entityType, 'user');
});

test('a batch that names an old id field is refused', () => {
  const { ids: _ids, ...channel } = channelBatch('device', []);
  assert.equal(
    entityEventSchema.safeParse({ ...channel, deviceIds: ['d1'] }).success,
    false,
  );
  assert.equal(
    entityEventSchema.safeParse({
      ...channel,
      entityType: 'user',
      userIds: ['u1'],
    }).success,
    false,
  );
  const { ids: _streamIds, ...stream } = streamBatch('device', []);
  assert.equal(
    deviceStreamEventSchema.safeParse({ ...stream, deviceIds: ['d1'] }).success,
    false,
  );
  assert.equal(
    userStreamEventSchema.safeParse({
      ...stream,
      entityType: 'user',
      userIds: ['u1'],
    }).success,
    false,
  );
});

const retiredSyncType = ['user', 'full', 'sync'].join('-');

test('the old user sync event type is refused', () => {
  assert.equal(
    entityEventSchema.safeParse({ type: retiredSyncType, sync: userSync })
      .success,
    false,
  );
  assert.equal(
    userStreamEventSchema.safeParse({
      type: retiredSyncType,
      entityType: 'user',
      sync: userSync,
    }).success,
    false,
  );
});

test('one full sync shape carries the entity type', () => {
  assert.deepEqual(
    entityEventSchema.parse({
      type: 'full-sync',
      entityType: 'device',
      sync: deviceSync,
    }),
    { type: 'full-sync', entityType: 'device', sync: deviceSync },
  );
  assert.deepEqual(
    entityEventSchema.parse({
      type: 'full-sync',
      entityType: 'user',
      sync: userSync,
    }),
    { type: 'full-sync', entityType: 'user', sync: userSync },
  );
  assert.equal(
    entityEventSchema.safeParse({ type: 'full-sync', sync: deviceSync })
      .success,
    false,
  );
});

test('a full sync parses only with the sync state of its entity', () => {
  assert.equal(
    entityEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'device',
      sync: userSync,
    }).success,
    false,
  );
  assert.equal(
    entityEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'user',
      sync: deviceSync,
    }).success,
    false,
  );
  assert.equal(
    deviceStreamEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'device',
      sync: userSync,
    }).success,
    false,
  );
  assert.equal(
    userStreamEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'user',
      sync: deviceSync,
    }).success,
    false,
  );
  assert.equal(
    deviceStreamEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'device',
      sync: deviceSync,
    }).success,
    true,
  );
  assert.equal(
    userStreamEventSchema.safeParse({
      type: 'full-sync',
      entityType: 'user',
      sync: userSync,
    }).success,
    true,
  );
});

test('each stream schema keeps its own batch and full sync shape', () => {
  assert.deepEqual(
    deviceStreamEventSchema.parse(streamBatch('device', ['d1'])),
    {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['d1'],
      removedIds: [],
    },
  );
  assert.deepEqual(userStreamEventSchema.parse(streamBatch('user', ['u1'])), {
    type: 'entity-batch',
    entityType: 'user',
    ids: ['u1'],
    removedIds: [],
  });
  assert.equal(
    deviceStreamEventSchema.safeParse(streamBatch('user', ['u1'])).success,
    true,
    'The device stream schema carries the entity type of a shared batch.',
  );
  assert.equal(
    userStreamEventSchema.safeParse(streamBatch('device', ['d1'])).success,
    false,
    'The users stream schema accepts user batches alone.',
  );
});
