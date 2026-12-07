/**
 * The shared refresh request (design section 5, the first EK-B3 Refresh row, and section 9.4).
 *
 * The descriptor decides the claim key, the job type, the two 503 reasons, and the logger
 * context, so no kit branch names an entity (eng-lead rule 2).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityRefresh } from './entity-refresh.ts';
import { testEntity } from './test-entity.mjs';

const actor = ['11111111-1111-4111-8111-111111111111', 1];
const correlation = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const job = (ids, entityType = 'device') => ({
  jobId: JOB_ID,
  customerId: 'C0123456',
  entityType,
  batchCount: Math.max(1, Math.ceil(ids.length / 100)),
  completedBatches: 0,
  failedBatches: 0,
  failure: null,
  createdAt: '2026-10-06T12:00:00.000Z',
  finishedAt: null,
});

function fakes(
  descriptor,
  {
    added = (members) => members,
    startFails = false,
    purgeFails = false,
    addFails = false,
    createFails = false,
    jobType = descriptor.type,
  } = {},
) {
  const calls = [];
  const cache = {
    async addMembers(key, members, seconds) {
      calls.push({ name: 'addMembers', key, members, seconds });
      if (addFails) throw new Error('redis down');
      return added(members);
    },
    async removeMembers(key, members) {
      calls.push({ name: 'removeMembers', key, members });
    },
  };
  const orchestration = {
    async startEntitySync(input) {
      calls.push({ name: 'startEntitySync', input });
      if (startFails) throw new Error('kestra down');
      return 'execution';
    },
  };
  const store = async (sql, values) => {
    const name = /cc\.(\w+)/.exec(sql)[1];
    calls.push({ name, values });
    if (name === 'purge_jobs' && purgeFails) throw new Error('store down');
    if (name === 'purge_jobs') return 0;
    if (name === 'create_entity_sync_job' && createFails)
      throw new Error('store down');
    if (name === 'create_entity_sync_job')
      return job(JSON.parse(values[4]), jobType);
    return job([]);
  };
  return {
    calls,
    refresh: new EntityRefresh(descriptor, cache, orchestration, store),
  };
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  call.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('the claim key and the job type come from the descriptor', async () => {
  for (const [descriptor, key, type] of [
    [deviceDescriptor, 'cc:entity-inflight:device:C0123456', 'device'],
    [userDescriptor, 'cc:entity-inflight:user:C0123456', 'user'],
  ]) {
    const { calls, refresh } = fakes(descriptor);
    const jobId = await refresh.request(actor, 'C0123456', ['x1'], correlation);
    assert.equal(jobId, JOB_ID);
    assert.equal(calls[1].key, key);
    assert.equal(calls[1].seconds, 120);
    assert.equal(calls[2].values[3], type);
  }
});

test('the test entity claims its own type and reaches its own statement', async () => {
  const { calls, refresh } = fakes(testEntity);
  const answer = await settle(
    refresh.request(actor, 'C0123456', ['i1'], correlation),
  );
  assert.equal(calls[1].key, 'cc:entity-inflight:item:C0123456');
  assert.equal(calls[2].values[3], 'item');
  // The sync job contract holds the two real entity types, so the test entity stops here.
  assert.equal(answer.error instanceof ServiceUnavailableException, true);
  assert.equal(answer.error.getResponse().reason, 'item-store-unavailable');
  assert.deepEqual(calls.at(-1).name, 'removeMembers');
});

test('a claim store fault answers the store reason of its entity', async () => {
  for (const [descriptor, reason] of [
    [deviceDescriptor, 'device-store-unavailable'],
    [userDescriptor, 'user-store-unavailable'],
    [testEntity, 'item-store-unavailable'],
  ]) {
    const { refresh } = fakes(descriptor, { addFails: true });
    const answer = await settle(
      refresh.request(actor, 'C0123456', ['x1'], correlation),
    );
    assert.equal(answer.error instanceof ServiceUnavailableException, true);
    assert.equal(answer.error.getResponse().reason, reason);
  }
});

test('a create store fault answers the store reason of its entity', async () => {
  for (const [descriptor, reason] of [
    [deviceDescriptor, 'device-store-unavailable'],
    [userDescriptor, 'user-store-unavailable'],
    [testEntity, 'item-store-unavailable'],
  ]) {
    const { calls, refresh } = fakes(descriptor, { createFails: true });
    const answer = await settle(
      refresh.request(actor, 'C0123456', ['x1'], correlation),
    );
    assert.equal(answer.error instanceof ServiceUnavailableException, true);
    assert.equal(answer.error.getResponse().reason, reason);
    // A failed create releases the claim, so the next request retries the ID.
    assert.equal(calls.at(-1).name, 'removeMembers');
    assert.deepEqual(calls.at(-1).members, ['x1']);
  }
});

test('a start fault answers orchestration-unavailable and abandons the job', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, { startFails: true });
  const answer = await settle(
    refresh.request(actor, 'C0123456', ['d1'], correlation),
  );
  assert.equal(answer.error.getResponse().reason, 'orchestration-unavailable');
  assert.deepEqual(
    calls.map((call) => call.name),
    [
      'purge_jobs',
      'addMembers',
      'create_entity_sync_job',
      'startEntitySync',
      'abandon_entity_sync_job',
      'removeMembers',
    ],
  );
  assert.equal(calls[4].values[3], JOB_ID);
});

test('a purge failure logs the context of its entity and still starts the job', async (t) => {
  const written = [];
  const original = Logger.prototype.warn;
  Logger.prototype.warn = function warn(message) {
    written.push({ context: this.context, message });
  };
  t.after(() => {
    Logger.prototype.warn = original;
  });
  for (const [descriptor, context] of [
    [deviceDescriptor, 'DeviceRefresh'],
    [userDescriptor, 'UserRefresh'],
  ]) {
    written.length = 0;
    const { refresh } = fakes(descriptor, { purgeFails: true });
    const jobId = await refresh.request(actor, 'C0123456', ['x1'], correlation);
    assert.equal(jobId, JOB_ID);
    assert.equal(written.length, 1);
    assert.equal(written[0].context, context);
  }
});

test('every ID already claimed answers null and starts nothing', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, { added: () => [] });
  assert.equal(
    await refresh.request(actor, 'C0123456', ['d1'], correlation),
    null,
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers'],
  );
});

test('no IDs answers null and runs no statement', async () => {
  const { calls, refresh } = fakes(deviceDescriptor);
  assert.equal(await refresh.request(actor, 'C0123456', [], correlation), null);
  assert.deepEqual(calls, []);
});

test('a page dispatch answers null when the refresh fails', async () => {
  const { refresh } = fakes(deviceDescriptor, { addFails: true });
  assert.equal(
    await refresh.dispatch(actor, 'C0123456', ['d1'], correlation),
    null,
  );
});
