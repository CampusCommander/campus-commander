/**
 * The shared refresh request on the job execution pattern (design 2.4 answer 7, design 7.2 rows
 * `deviceSync` and `userSync`).
 *
 * The descriptor decides the claim key, the job type, the data key, the two 503 reasons, and the
 * logger context, so no kit branch names an entity (eng-lead rule 2).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Logger,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityRefresh } from './entity-refresh.ts';
import { testEntity } from './test-entity.mjs';

const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    permissionVersion: 1,
  },
};
const correlation = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';

function fakes(
  descriptor,
  {
    added = (members) => members,
    startFails = false,
    purgeFails = false,
    addFails = false,
    targetsFail = false,
    targets = (ids) => ({ ids, paths: [] }),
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
  const jobStart = {
    async start(input) {
      calls.push({ name: 'start', input });
      if (startFails)
        throw new ServiceUnavailableException({
          reason: 'orchestration-unavailable',
        });
      return { jobId: JOB_ID, displayId: 'REF-001', kestraExecutionId: 'x' };
    },
  };
  const store = async (sql, values) => {
    const name = /cc\.(\w+)/.exec(sql)[1];
    calls.push({ name, values });
    if (name === 'purge_jobs' && purgeFails) throw new Error('store down');
    if (name === 'purge_jobs') return 0;
    if (name === 'sync_job_targets' && targetsFail)
      throw new Error('store down');
    if (name === 'sync_job_targets') return targets(JSON.parse(values[4]));
    return null;
  };
  return {
    calls,
    refresh: new EntityRefresh(descriptor, cache, jobStart, store),
  };
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  call.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('the claim key and the job type come from the descriptor', async () => {
  for (const [descriptor, key, type, dataKey] of [
    [
      deviceDescriptor,
      'cc:entity-inflight:device:C0123456',
      'deviceSync',
      'devices',
    ],
    [userDescriptor, 'cc:entity-inflight:user:C0123456', 'userSync', 'users'],
  ]) {
    const { calls, refresh } = fakes(descriptor);
    const jobId = await refresh.request(
      session,
      'C0123456',
      ['x1'],
      correlation,
    );
    assert.equal(jobId, JOB_ID);
    assert.deepEqual(
      calls.map((call) => call.name),
      ['purge_jobs', 'addMembers', 'sync_job_targets', 'start'],
    );
    assert.equal(calls[1].key, key);
    assert.equal(calls[1].seconds, 120);
    assert.equal(calls[2].values[3], descriptor.type);
    const input = calls[3].input;
    assert.equal(input.type, type);
    assert.deepEqual(input.options, {});
    assert.deepEqual(input.data, { [dataKey]: [{ x1: {} }] });
    assert.equal(input.targetCount, 1);
    assert.deepEqual(input.targetOrgUnitPaths, []);
    assert.equal(input.correlationId, correlation);
    assert.equal(input.customerId, 'C0123456');
    assert.equal(input.session, session);
  }
});

test('the scope answer decides the targets, the count, and the paths', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, {
    targets: () => ({ ids: ['d1', 'd2'], paths: ['/Schools/A', '/Schools/B'] }),
  });
  await refresh.request(session, 'C0123456', ['d1', 'd2', 'd3'], correlation);
  const input = calls.find((call) => call.name === 'start').input;
  assert.deepEqual(input.data, { devices: [{ d1: {} }, { d2: {} }] });
  assert.equal(input.targetCount, 2);
  assert.deepEqual(input.targetOrgUnitPaths, ['/Schools/A', '/Schools/B']);
});

test('a test entity names no sync type and answers its store reason', async () => {
  const { calls, refresh } = fakes(testEntity);
  const answer = await settle(
    refresh.request(session, 'C0123456', ['i1'], correlation),
  );
  assert.equal(answer.error instanceof ServiceUnavailableException, true);
  assert.equal(answer.error.getResponse().reason, 'item-store-unavailable');
  // The type check runs before the claim, so no ID stays claimed.
  assert.deepEqual(calls, []);
});

test('a claim store fault answers the store reason of its entity', async () => {
  for (const [descriptor, reason] of [
    [deviceDescriptor, 'device-store-unavailable'],
    [userDescriptor, 'user-store-unavailable'],
  ]) {
    const { refresh } = fakes(descriptor, { addFails: true });
    const answer = await settle(
      refresh.request(session, 'C0123456', ['x1'], correlation),
    );
    assert.equal(answer.error instanceof ServiceUnavailableException, true);
    assert.equal(answer.error.getResponse().reason, reason);
  }
});

test('a scope store fault answers the store reason and releases the claim', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, { targetsFail: true });
  const answer = await settle(
    refresh.request(session, 'C0123456', ['d1'], correlation),
  );
  assert.equal(answer.error instanceof ServiceUnavailableException, true);
  assert.equal(answer.error.getResponse().reason, 'device-store-unavailable');
  assert.equal(calls.at(-1).name, 'removeMembers');
  assert.deepEqual(calls.at(-1).members, ['d1']);
});

test('a start fault answers its own reason and releases the claim', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, { startFails: true });
  const answer = await settle(
    refresh.request(session, 'C0123456', ['d1'], correlation),
  );
  assert.equal(answer.error.getResponse().reason, 'orchestration-unavailable');
  assert.equal(calls.at(-1).name, 'removeMembers');
  assert.deepEqual(calls.at(-1).members, ['d1']);
});

test('a scope refusal of the store keeps its own status and frees the claim', async () => {
  const calls = [];
  const cache = {
    async addMembers(key, members) {
      calls.push({ name: 'addMembers', key, members });
      return [...members];
    },
    async removeMembers(key, members) {
      calls.push({ name: 'removeMembers', key, members });
    },
  };
  const jobStart = {
    async start() {
      throw new Error('A refused scope must start no job.');
    },
  };
  const store = async (sql) => {
    calls.push({ name: /cc\.(\w+)/.exec(sql)[1] });
    if (sql.includes('purge_jobs')) return 0;
    throw new ForbiddenException({ reason: 'permission-changed' });
  };
  const refresh = new EntityRefresh(deviceDescriptor, cache, jobStart, store);
  const answer = await settle(
    refresh.request(session, 'C0123456', ['d1'], correlation),
  );
  assert.equal(answer.error instanceof ForbiddenException, true);
  assert.deepEqual(answer.error.getResponse(), {
    reason: 'permission-changed',
  });
  assert.equal(calls.at(-1).name, 'removeMembers');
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
    const jobId = await refresh.request(
      session,
      'C0123456',
      ['x1'],
      correlation,
    );
    assert.equal(jobId, JOB_ID);
    assert.equal(written.length, 1);
    assert.equal(written[0].context, context);
  }
});

test('every ID already claimed answers null and starts nothing', async () => {
  const { calls, refresh } = fakes(deviceDescriptor, { added: () => [] });
  assert.equal(
    await refresh.request(session, 'C0123456', ['d1'], correlation),
    null,
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers'],
  );
});

test('no IDs answers null and runs no statement', async () => {
  const { calls, refresh } = fakes(deviceDescriptor);
  assert.equal(
    await refresh.request(session, 'C0123456', [], correlation),
    null,
  );
  assert.deepEqual(calls, []);
});

test('a page dispatch answers null when the refresh fails', async () => {
  const { refresh } = fakes(deviceDescriptor, { addFails: true });
  assert.equal(
    await refresh.dispatch(session, 'C0123456', ['d1'], correlation),
    null,
  );
});
