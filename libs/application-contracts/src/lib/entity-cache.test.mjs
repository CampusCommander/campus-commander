import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENTITY_FRESHNESS_HOURS,
  ENTITY_EVENTS_PING_SECONDS,
  QUERY_CACHE_MAX_IDS,
  QUERY_CACHE_SECONDS,
  entityEventSchema,
  entityKey,
  entitySyncBatchRequestSchema,
  entitySyncJobSchema,
  freshnessCutoff,
  inflightKey,
  isStale,
  queryGenerationKey,
  entityEventsChannel,
  queryCacheKey,
} from './entity-cache.ts';

const now = Date.parse('2026-10-06T12:00:00.000Z');

test('devices are stale 24 hours after their last Google read', () => {
  assert.equal(ENTITY_FRESHNESS_HOURS.device, 24);
  assert.equal(
    freshnessCutoff('device', now).toISOString(),
    '2026-10-05T12:00:00.000Z',
  );
  assert.equal(isStale('device', '2026-10-05T12:00:00.000Z', now), false);
  assert.equal(isStale('device', '2026-10-05T11:59:59.999Z', now), true);
});

test('redis names carry the entity type and customer', () => {
  assert.equal(
    entityKey('device', 'C0123456', 'd1'),
    'cc:entity:device:C0123456:d1',
  );
  assert.equal(
    queryGenerationKey('device', 'C0123456'),
    'cc:query-gen:device:C0123456',
  );
  assert.equal(
    inflightKey('device', 'C0123456'),
    'cc:entity-inflight:device:C0123456',
  );
  assert.equal(entityEventsChannel('C0123456'), 'cc:entity-events:C0123456');
});

test('batch requests coerce the Kestra loop value to a number', () => {
  const request = entitySyncBatchRequestSchema.parse({
    customerId: 'C0123456',
    jobId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6b',
    batch: '3',
    correlationId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6c',
  });
  assert.equal(request.batch, 3);
  assert.equal(
    entitySyncBatchRequestSchema.safeParse({ ...request, batch: -1 }).success,
    false,
  );
});

test('events are a discriminated union', () => {
  const job = {
    jobId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6b',
    customerId: 'C0123456',
    entityType: 'device',
    batchCount: 2,
    completedBatches: 1,
    failedBatches: 1,
    failure: 'quota',
    createdAt: '2026-10-06T12:00:00.000Z',
    finishedAt: '2026-10-06T12:01:00.000Z',
  };
  assert.deepEqual(entitySyncJobSchema.parse(job), job);
  assert.equal(
    entityEventSchema.parse({ type: 'job-finished', job }).type,
    'job-finished',
  );
  assert.equal(
    entityEventSchema.parse({
      type: 'entity-batch',
      jobId: job.jobId,
      entityType: 'device',
      batch: 0,
      batchCount: 2,
      ids: ['d1'],
      removedIds: [],
    }).ids[0],
    'd1',
  );
  assert.equal(entityEventSchema.safeParse({ type: 'other' }).success, false);
});

test('the Redis record schema accepts cc.device_record output without removedAt and rejects stale', async () => {
  const { deviceRecordSchema } = await import('./devices.ts');
  const record = {
    deviceId: 'synthetic-device-0',
    serialNumber: 'C0A1-0000',
    model: 'Lenovo 100e Gen 4',
    assetTag: 'HS-0400',
    orgUnitPath: '/School A',
    lastContact: '2026-10-05T12:00:00+00:00',
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: {
      status: 'reported',
      health: 'replace-soon',
      capacityPercent: 78,
      reportedAt: '2026-10-05T13:50:00+00:00',
    },
    lastEntitySync: '2026-10-06T12:00:00.123456+00:00',
  };
  assert.deepEqual(deviceRecordSchema.parse(record), record);
  assert.equal(
    deviceRecordSchema.safeParse({ ...record, stale: false }).success,
    false,
  );
  assert.equal(
    deviceRecordSchema.safeParse({ ...record, removedAt: null }).success,
    false,
  );
});

test('the Redis entry schema carries the entry version and a record without removedAt', async () => {
  const { entityEntrySchema } = await import('./entity-cache.ts');
  assert.ok(entityEntrySchema, 'entityEntrySchema exists');
  const record = {
    deviceId: 'synthetic-device-0',
    serialNumber: 'C0A1-0000',
    model: 'Lenovo 100e Gen 4',
    assetTag: 'HS-0400',
    orgUnitPath: '/School A',
    lastContact: '2026-10-05T12:00:00+00:00',
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: {
      status: 'reported',
      health: 'replace-soon',
      capacityPercent: 78,
      reportedAt: '2026-10-05T13:50:00+00:00',
    },
    lastEntitySync: '2026-10-06T12:00:00.123456+00:00',
  };
  const entry = { version: 1, record };
  assert.deepEqual(entityEntrySchema.parse(entry), entry);
  assert.equal(
    entityEntrySchema.safeParse({ version: 1, record: null }).success,
    false,
  );
  assert.equal(
    entityEntrySchema.safeParse({ version: 0, record }).success,
    false,
  );
  assert.equal(entityEntrySchema.safeParse({ version: 1 }).success, false);
  assert.equal(
    entityEntrySchema.safeParse({
      version: 1,
      record: { ...record, removedAt: null },
    }).success,
    false,
  );
});

test('query cache names carry the query generation and expire after five minutes', () => {
  assert.equal(QUERY_CACHE_SECONDS, 300);
  assert.equal(QUERY_CACHE_MAX_IDS, 100_000);
  assert.equal(ENTITY_EVENTS_PING_SECONDS, 25);
  assert.equal(
    queryCacheKey('device', 'C0123456', '7', 'abc'),
    'cc:query:device:C0123456:7:abc',
  );
});

test('users are stale 24 hours after their last Google read', async () => {
  const { ENTITY_CACHE_SECONDS, entityTypeSchema } = await import(
    './entity-cache.ts'
  );
  assert.equal(ENTITY_FRESHNESS_HOURS.user, 24);
  assert.equal(ENTITY_CACHE_SECONDS.user, ENTITY_FRESHNESS_HOURS.user * 3600);
  assert.equal(isStale('user', '2026-10-05T12:00:00.000Z', now), false);
  assert.equal(isStale('user', '2026-10-05T11:59:59.999Z', now), true);
  assert.equal(
    entityKey('user', 'C0123456', '107000000000000000001'),
    'cc:entity:user:C0123456:107000000000000000001',
  );
  assert.equal(
    queryGenerationKey('user', 'C0123456'),
    'cc:query-gen:user:C0123456',
  );
  assert.equal(
    inflightKey('user', 'C0123456'),
    'cc:entity-inflight:user:C0123456',
  );
  assert.equal(
    queryCacheKey('user', 'C0123456', '7', 'abc'),
    'cc:query:user:C0123456:7:abc',
  );
  assert.deepEqual(entityTypeSchema.options, ['device', 'user']);
});

test('a user refresh job carries the entity type user', async () => {
  const { entityTypeSchema } = await import('./entity-cache.ts');
  assert.deepEqual(entityTypeSchema.parse('user'), 'user');
  const job = {
    jobId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6b',
    customerId: 'C0123456',
    entityType: 'user',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 0,
    failure: null,
    createdAt: '2026-11-16T12:00:00.000Z',
    finishedAt: null,
  };
  assert.deepEqual(entitySyncJobSchema.parse(job), job);
  assert.equal(
    entityEventSchema.parse({
      type: 'entity-batch',
      jobId: job.jobId,
      entityType: 'user',
      batch: 0,
      batchCount: 1,
      ids: [],
      removedIds: [],
    }).entityType,
    'user',
  );
});

test('the user Redis entry keeps the raw customSchemas and the sync event carries the state', async () => {
  const { userEntrySchema } = await import('./entity-cache.ts');
  const record = {
    userId: '107000000000000000001',
    primaryEmail: 'robin.avery@example.org',
    orgUnitPath: '/School A',
    givenName: 'Robin',
    familyName: 'Avery',
    fullName: 'Robin Avery',
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: null,
    creationTime: '2026-08-01T12:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: { StudentInfo: { GradeLevel: 7 } },
    lastEntitySync: '2026-10-06T12:00:00.000Z',
  };
  const entry = { version: 1, record };
  assert.deepEqual(userEntrySchema.parse(entry), entry);
  assert.equal(
    userEntrySchema.safeParse({ version: 0, record }).success,
    false,
  );
  assert.equal(
    userEntrySchema.safeParse({ ...entry, removedAt: null }).success,
    false,
  );
  const sync = {
    customerId: 'C0123456',
    generation: 1,
    status: 'ready',
    observedAt: '2026-10-06T12:00:00.000Z',
    userCount: 1,
    failure: null,
    startedAt: '2026-10-06T11:59:00.000Z',
    checkedAt: '2026-10-06T12:00:00.000Z',
    stale: false,
  };
  assert.deepEqual(
    entityEventSchema.parse({ type: 'full-sync', entityType: 'user', sync }),
    {
      type: 'full-sync',
      entityType: 'user',
      sync,
    },
  );
});

test('the Devices stream schema drops job IDs, batch counters, and the job record', async () => {
  const { deviceStreamEventSchema } = await import('./entity-cache.ts');
  const batch = {
    type: 'entity-batch',
    entityType: 'device',
    ids: ['d1'],
    removedIds: [],
  };
  assert.deepEqual(deviceStreamEventSchema.parse(batch), batch);
  for (const extra of [
    { jobId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6b' },
    { batch: 0 },
    { batchCount: 1 },
  ])
    assert.equal(
      deviceStreamEventSchema.safeParse({ ...batch, ...extra }).success,
      false,
    );
  const job = {
    jobId: '7f5f3b2e-2d4e-4f7a-9b1a-1c2d3e4f5a6b',
    customerId: 'C0123456',
    entityType: 'device',
    batchCount: 2,
    completedBatches: 1,
    failedBatches: 1,
    failure: 'quota',
    createdAt: '2026-10-06T12:00:00.000Z',
    finishedAt: '2026-10-06T12:01:00.000Z',
  };
  assert.equal(
    deviceStreamEventSchema.safeParse({ type: 'job-finished', job }).success,
    false,
  );
  assert.equal(
    deviceStreamEventSchema.safeParse({ type: 'job-finished', failure: null })
      .success,
    true,
  );
  assert.equal(
    deviceStreamEventSchema.safeParse({
      type: 'job-finished',
      failure: 'quota',
    }).success,
    true,
  );
  assert.equal(
    deviceStreamEventSchema.safeParse({
      type: 'job-changed',
      jobId: job.jobId,
      displayId: 'UPD-006',
      revision: 1,
      requestedBy: job.jobId,
    }).success,
    false,
  );
});
