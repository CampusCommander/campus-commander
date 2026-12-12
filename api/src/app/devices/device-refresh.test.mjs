/**
 * The device sync-by-ID refresh on the job execution pattern (design 7.2 row `deviceSync`).
 * The shared behaviour lives in entity-refresh.test.mjs; this file pins the device descriptor.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { EntityRefresh } from '../entity-kit/entity-refresh.ts';
import { deviceDescriptor } from './device-query.ts';

const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    permissionVersion: 1,
  },
};
const customer = 'C0123456';
const correlation = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';

function fakes({
  added = (members) => members,
  startFails = false,
  purgeFails = false,
  addFails = false,
  scopeFails = false,
} = {}) {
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
    if (name === 'sync_job_targets' && scopeFails)
      throw new Error('store down');
    if (name === 'sync_job_targets')
      return { ids: JSON.parse(values[4]), paths: ['/Schools/A'] };
    throw new Error(`unexpected statement ${sql}`);
  };
  return {
    calls,
    refresh: new EntityRefresh(deviceDescriptor, cache, jobStart, store),
  };
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  call().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('stale IDs start one deviceSync job with the claimed IDs', async () => {
  const ids = Array.from({ length: 250 }, (_, index) => `d${index}`);
  const { calls, refresh } = fakes();
  const jobId = await refresh.dispatch(session, customer, ids, correlation);
  assert.equal(jobId, JOB_ID);
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers', 'sync_job_targets', 'start'],
  );
  assert.equal(calls[1].key, 'cc:entity-inflight:device:C0123456');
  assert.equal(calls[1].seconds, 120);
  assert.equal(calls[2].values[3], 'device');
  const input = calls[3].input;
  assert.equal(input.type, 'deviceSync');
  assert.equal(input.targetCount, 250);
  assert.deepEqual(input.targetOrgUnitPaths, ['/Schools/A']);
  assert.equal(input.data.devices.length, 250);
});

test('overlapping stale queries dispatch each device once', async () => {
  const { calls, refresh } = fakes({
    added: (members) => members.filter((id) => id === 'd9'),
  });
  await refresh.dispatch(session, customer, ['d1', 'd9'], correlation);
  assert.deepEqual(JSON.parse(calls[2].values[4]), ['d9']);
});

test('nothing new means no job', async () => {
  const { calls, refresh } = fakes({ added: () => [] });
  assert.equal(
    await refresh.dispatch(session, customer, ['d1'], correlation),
    null,
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers'],
  );
});

test('a failed flow start frees the IDs', async () => {
  const { calls, refresh } = fakes({ startFails: true });
  assert.equal(
    await refresh.dispatch(session, customer, ['d1'], correlation),
    null,
  );
  assert.equal(calls.at(-1).name, 'removeMembers');
});

test('dispatch purges old jobs for the customer before it claims IDs', async () => {
  const { calls, refresh } = fakes();
  await refresh.dispatch(session, customer, ['d1'], correlation);
  assert.equal(calls[0].name, 'purge_jobs');
  assert.deepEqual(calls[0].values, [customer, 100]);
});

test('a purge failure does not stop the job', async () => {
  const { calls, refresh } = fakes({ purgeFails: true });
  assert.equal(
    await refresh.dispatch(session, customer, ['d1'], correlation),
    JOB_ID,
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers', 'sync_job_targets', 'start'],
  );
});

test('an explicit request answers null when every ID is in flight', async () => {
  const { calls, refresh } = fakes({ added: () => [] });
  assert.equal(
    await refresh.request(session, customer, ['d1', 'd2'], correlation),
    null,
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers'],
    'Every ID is claimed, so no job is created.',
  );
});

test('an explicit request creates a job with the newly claimed IDs only', async () => {
  const { calls, refresh } = fakes({
    added: (members) => members.filter((id) => id === 'd9'),
  });
  assert.equal(
    await refresh.request(session, customer, ['d1', 'd9'], correlation),
    JOB_ID,
  );
  assert.deepEqual(JSON.parse(calls[2].values[4]), ['d9']);
  assert.deepEqual(calls[3].input.data, { devices: [{ d9: {} }] });
  assert.equal(calls[3].input.targetCount, 1);
});

test('a flow start failure answers 503 and frees the claims', async () => {
  const { calls, refresh } = fakes({ startFails: true });
  const answer = await settle(() =>
    refresh.request(session, customer, ['d1'], correlation),
  );
  assert.ok(answer.error instanceof ServiceUnavailableException);
  assert.equal(answer.error.getStatus(), 503);
  assert.deepEqual(answer.error.getResponse(), {
    reason: 'orchestration-unavailable',
  });
  assert.equal(calls.at(-1).name, 'removeMembers');
  assert.deepEqual(calls.at(-1).members, ['d1']);
});

test('a Redis failure answers 503 device-store-unavailable', async () => {
  const { calls, refresh } = fakes({ addFails: true });
  const answer = await settle(() =>
    refresh.request(session, customer, ['d1'], correlation),
  );
  assert.ok(answer.error instanceof ServiceUnavailableException);
  assert.equal(answer.error.getStatus(), 503);
  assert.deepEqual(answer.error.getResponse(), {
    reason: 'device-store-unavailable',
  });
  assert.deepEqual(
    calls.map((call) => call.name),
    ['purge_jobs', 'addMembers'],
  );
});

test('a scope failure answers 503 and frees the claims', async () => {
  const { calls, refresh } = fakes({ scopeFails: true });
  const answer = await settle(() =>
    refresh.request(session, customer, ['d1'], correlation),
  );
  assert.ok(answer.error instanceof ServiceUnavailableException);
  assert.equal(answer.error.getResponse().reason, 'device-store-unavailable');
  assert.equal(calls.at(-1).name, 'removeMembers');
  assert.deepEqual(calls.at(-1).members, ['d1']);
});
