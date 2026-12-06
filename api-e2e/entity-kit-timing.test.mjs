import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanRecord,
  eventShape,
  frameIds,
  summarize,
  timeStreamOperation,
} from './entity-kit-timing.mjs';

test('the p95 is sample 190 of 200, with the median, the minimum, and the maximum', () => {
  // A fixed mixed order of samples 1 to 200, so the summary must sort them.
  const samples = Array.from({ length: 200 }, (_, index) => index + 1).map(
    (value) => ((value * 37) % 200) + 1,
  );
  assert.deepEqual(summarize(samples), {
    p95Ms: 190,
    medianMs: 100.5,
    minMs: 1,
    maxMs: 200,
  });
});

test('the summary rounds each time to two decimals', () => {
  assert.deepEqual(summarize([1.234, 2.345, 3.456, 4.567]), {
    p95Ms: 4.57,
    medianMs: 2.9,
    minMs: 1.23,
    maxMs: 4.57,
  });
});

const accepting = (field) => ({
  safeParse: (value) => ({ success: field in value }),
});

test('the shape pick builds ids when the schema accepts ids', () => {
  const event = eventShape(accepting('ids'), {
    jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
    entityType: 'device',
    ids: ['device-1'],
  });
  assert.equal(event.type, 'entity-batch');
  assert.deepEqual(event.ids, ['device-1']);
  assert.equal('deviceIds' in event, false);
});

test('the shape pick builds deviceIds when the schema accepts deviceIds only', () => {
  const event = eventShape(
    { safeParse: (value) => ({ success: 'deviceIds' in value }) },
    {
      jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
      entityType: 'user',
      ids: ['user-1'],
    },
  );
  assert.deepEqual(event.deviceIds, ['user-1']);
  assert.equal('ids' in event, false);
});

test('the shape pick throws when the schema accepts neither shape', () => {
  assert.throws(
    () =>
      eventShape(
        { safeParse: () => ({ success: false }) },
        {
          jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
          entityType: 'device',
          ids: ['device-1'],
        },
      ),
    /refused the ids and deviceIds shapes of device/,
  );
});

test('the frame ID read names ids, deviceIds, and userIds', () => {
  assert.deepEqual(frameIds({ type: 'entity-batch', ids: ['a', 'b'] }), [
    'a',
    'b',
  ]);
  assert.deepEqual(frameIds({ type: 'entity-batch', deviceIds: ['c'] }), ['c']);
  assert.deepEqual(frameIds({ type: 'entity-batch', userIds: ['d'] }), ['d']);
  assert.deepEqual(frameIds({ type: 'entity-batch', ids: [1, 2] }), ['1', '2']);
  assert.equal(frameIds({ type: 'entity-batch' }), null);
});

/**
 * Run one stream operation against fake readers. The fake publish counts the
 * open readers at the moment of publication, then delivers the frame to each
 * one. The count is the number of active streams, not the number the timing
 * waits on.
 */
async function readersAtPublication(operation) {
  const active = [];
  const counts = { device: [], user: [] };
  const taken = await timeStreamOperation({
    operation,
    warmups: 1,
    samples: 2,
    openStream: async () => {
      const state = { matched: { device: 0, user: 0 }, waiters: [] };
      active.push(state);
      return state;
    },
    closeStream: (state) => {
      active.splice(active.indexOf(state), 1);
    },
    makeEvent: (entity) => ({
      type: 'entity-batch',
      entityType: entity,
      ids: ['row-1'],
    }),
    publish: async (event) => {
      counts[event.entityType].push(active.length);
      for (const state of active) {
        state.matched[event.entityType] += 1;
        for (const notify of [...state.waiters]) notify();
      }
    },
  });
  return { active: active.length, counts, taken };
}

test('stream-1 publishes to one open reader and stream-20 to twenty', async () => {
  // One warm-up round and two sample rounds per entity: three publications each.
  const one = await readersAtPublication('stream-1');
  assert.deepEqual(one.counts, { device: [1, 1, 1], user: [1, 1, 1] });
  assert.equal(one.taken.device.length, 2);
  assert.equal(one.taken.user.length, 2);
  assert.equal(one.active, 0);

  const twenty = await readersAtPublication('stream-20');
  assert.deepEqual(twenty.counts, {
    device: [20, 20, 20],
    user: [20, 20, 20],
  });
  assert.equal(twenty.taken.device.length, 2);
  assert.equal(twenty.taken.user.length, 2);
  assert.equal(twenty.active, 0);
});

test('the record guard refuses a customer ID, an email address, a URL, and a path', () => {
  const clean = {
    commit: '0bf7aba700f18184fd5ae04f07f3e2642b2e2f80',
    cpuModel: 'AMD Ryzen 9 9950X3D 16-Core Processor',
    operations: [{ operation: 'row-reads', entity: 'devices', p95Ms: 12.5 }],
  };
  assert.equal(cleanRecord(clean, 'C0exampletenant'), clean);
  assert.throws(() =>
    cleanRecord({ clean, id: 'C0exampletenant' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, user: 'person@example.org' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, url: 'https://example.test' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, path: '/home/reviewer/out' }, 'C0exampletenant'),
  );
});
