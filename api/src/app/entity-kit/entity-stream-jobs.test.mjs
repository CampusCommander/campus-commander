/**
 * The job-finished visibility rule of the entity feed (S1 design 3.1 and 3.4; OU design 10.4).
 *
 * A holder of every job keeps the base answers. Every other caller receives a frame only for a
 * job that `cc.job_visible` shows, and a failed, timed-out, or missing read sends no frame.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { deviceDescriptor } from '../devices/device-query.ts';
import { frame, streamEvents } from '../devices/device-events.ts';
import { userDescriptor } from '../users/user-query.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { entityFeed } from './entity-stream.ts';

const JOB_ID = '33333333-3333-4333-8333-333333333333';

/** One job-finished event of the channel, with the failure that the worker recorded. */
const finished = (entityType = 'device', failure = 'network-failure') => ({
  type: 'job-finished',
  job: {
    jobId: JOB_ID,
    customerId: 'C0123456',
    entityType,
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    failure,
    createdAt: '2026-10-06T12:00:00.000Z',
    finishedAt: '2026-10-06T12:01:00.000Z',
  },
});

const batch = (entityType = 'device') => ({
  type: 'entity-batch',
  jobId: JOB_ID,
  entityType,
  batch: 0,
  batchCount: 1,
  ids: ['d1'],
  removedIds: [],
});

/** One feed of one descriptor, with the reads that the case names. */
const feedOf = (descriptor, reads = {}) =>
  entityFeed(descriptor, FULL_ACCESS, {
    seesEveryJob: false,
    visibleJob: async () => null,
    sync: async () => null,
    inScope: async (ids) => ids,
    count: async (state) => state,
    ...reads,
  });

/** An SSE response stand-in. */
function sink() {
  const emitter = new EventEmitter();
  const response = {
    chunks: [],
    ended: false,
    began: 0,
    writableLength: 0,
    write(chunk) {
      response.chunks.push(chunk);
      return true;
    },
    end() {
      response.ended = true;
    },
    once: (name, listener) => emitter.once(name, listener),
    disconnect: () => emitter.emit('close'),
  };
  return response;
}

/** One fanout stand-in that hands each event to the feed of its stream. */
const fanoutWith = (listeners) => ({
  async listen(customerId, listener) {
    listeners.push({ customerId, listener });
    return async () => {
      listeners.splice(
        listeners.findIndex((entry) => entry.listener === listener),
        1,
      );
    };
  },
});

/** Poll until `done()` holds or two seconds pass. Timers fire late on a loaded runner. */
async function until(done) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await wait(5);
}

test('U1 a visible job sends the failure that the read answers (S1 design 3.4)', async () => {
  const asked = [];
  const visible = feedOf(deviceDescriptor, {
    visibleJob: async (jobId) => {
      asked.push(jobId);
      return { failure: 'quota' };
    },
  });
  const forwarded = await visible.forward(finished(), false);
  // One read of the event job ID answers the failure, not the failure of the event.
  assert.deepEqual(asked, [JOB_ID]);
  assert.deepEqual(forwarded, {
    event: { type: 'job-finished', failure: 'quota' },
  });
  // A visible row without a failure sends null, and still never the event failure.
  const empty = feedOf(deviceDescriptor, {
    visibleJob: async () => ({ failure: null }),
  });
  assert.deepEqual(await empty.forward(finished(), false), {
    event: { type: 'job-finished', failure: null },
  });
});

test('U2 a hidden job sends no frame and leaves the stream open (S1 design 3.4)', async (t) => {
  // The feed answers null for the hidden job, and a null answer sends no frame.
  const hidden = feedOf(deviceDescriptor, {
    visibleJob: async () => null,
  });
  assert.equal(await hidden.forward(finished(), false), null);

  // Through the stream, the next entity-batch is the next frame of the open stream.
  const listeners = [];
  const response = sink();
  t.after(() => response.disconnect());
  await streamEvents(response, {
    customerId: 'C0123456',
    fanout: fanoutWith(listeners),
    feeds: [hidden],
    begin: () => undefined,
    recheck: async () => true,
    pingMs: 60_000,
  });
  listeners[0].listener.event(finished());
  listeners[0].listener.event(batch());
  await until(() => response.chunks.length > 1);
  assert.equal(
    response.chunks[1],
    frame('entity-batch', {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['d1'],
      removedIds: [],
    }),
    'The hidden job sends no frame, and the next batch is the next frame.',
  );
  assert.equal(response.ended, false, 'The stream stays open.');
  await wait(20);
  assert.equal(
    response.chunks.length,
    2,
    'No job-finished frame reaches the sink.',
  );
  assert.equal(
    response.chunks.some((chunk) => chunk.startsWith('event: job-finished')),
    false,
  );
});

test('U3 a holder of every job keeps the base answers and runs no read (S1 design 3.4)', async () => {
  const never = async () =>
    assert.fail('A jobs holder runs no visible job read.');
  const everyJob = feedOf(deviceDescriptor, {
    seesEveryJob: true,
    visibleJob: never,
  });
  assert.deepEqual(await everyJob.forward(finished(), false), {
    event: { type: 'job-finished', failure: 'network-failure' },
  });
  assert.deepEqual(await everyJob.forward(finished(), true), {
    event: { type: 'job-finished', failure: null },
    end: true,
  });
  // A missing job ID still sends the base frame of a holder of every job.
  const noId = { type: 'job-finished', job: { entityType: 'device' } };
  assert.deepEqual(await everyJob.forward(noId, false), {
    event: { type: 'job-finished', failure: null },
  });
});

test('U4 a failed read answers null and ends the stream with no frame (S1 design 3.4)', async (t) => {
  // The failed path runs no read and answers null for a caller that reads its own jobs.
  const never = async () => assert.fail('The failed frame runs no read.');
  const feed = feedOf(deviceDescriptor, { visibleJob: never });
  assert.equal(await feed.forward(finished(), true), null);

  // A rejected read reaches `fail`, which sends no frame and ends the stream.
  const rejected = [];
  const rejectedSink = sink();
  t.after(() => rejectedSink.disconnect());
  await streamEvents(rejectedSink, {
    customerId: 'C0123456',
    fanout: fanoutWith(rejected),
    feeds: [
      feedOf(deviceDescriptor, {
        visibleJob: async () => {
          throw new Error('store down');
        },
      }),
    ],
    begin: () => undefined,
    recheck: async () => true,
    pingMs: 60_000,
  });
  rejected[0].listener.event(finished());
  await until(() => rejectedSink.ended);
  assert.equal(rejectedSink.ended, true, 'The failed read ends the stream.');
  assert.deepEqual(
    rejectedSink.chunks.filter((chunk) =>
      chunk.startsWith('event: job-finished'),
    ),
    [],
    'The failed read sends no job-finished frame.',
  );
  assert.deepEqual(rejected, [], 'The stream leaves its subscription.');

  // A read that outlives its deadline counts as failed and sends no frame either.
  const slow = [];
  const slowSink = sink();
  t.after(() => slowSink.disconnect());
  await streamEvents(slowSink, {
    customerId: 'C0123456',
    fanout: fanoutWith(slow),
    feeds: [
      feedOf(deviceDescriptor, {
        visibleJob: () => new Promise(() => undefined),
      }),
    ],
    begin: () => undefined,
    recheck: async () => true,
    pingMs: 60_000,
    readMs: 20,
  });
  slow[0].listener.event(finished());
  await until(() => slowSink.ended);
  assert.equal(slowSink.ended, true, 'The timed-out read ends the stream.');
  assert.deepEqual(
    slowSink.chunks.filter((chunk) => chunk.startsWith('event: job-finished')),
    [],
    'The timed-out read sends no job-finished frame.',
  );
});

test('U5 a job-finished event without a job ID sends no frame (S1 design 3.4)', async () => {
  const never = async () => assert.fail('A missing job ID runs no read.');
  const feed = feedOf(deviceDescriptor, { visibleJob: never });
  assert.equal(
    await feed.forward(
      { type: 'job-finished', job: { entityType: 'device' } },
      false,
    ),
    null,
  );
  assert.equal(await feed.forward({ type: 'job-finished' }, false), null);
});

/** The users feed failed-path read that must not run (U6). */
async function never() {
  assert.fail('The failed frame runs no read.');
}

test('U6 the users feed applies the same rule and names its entity (S1 design 3.4)', async () => {
  assert.deepEqual(
    await feedOf(userDescriptor, {
      visibleJob: async () => ({ failure: 'quota' }),
    }).forward(finished('user'), false),
    {
      event: { type: 'job-finished', entityType: 'user', failure: 'quota' },
    },
  );
  assert.equal(
    await feedOf(userDescriptor, { visibleJob: async () => null }).forward(
      finished('user'),
      false,
    ),
    null,
  );
  assert.equal(
    await feedOf(userDescriptor, { visibleJob: never }).forward(
      finished('user'),
      true,
    ),
    null,
  );
});
