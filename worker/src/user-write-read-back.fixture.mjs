/**
 * The read-back rules of Users S4-W4 for one user write family. The test files of both families
 * register these tests, so each family proves every rule with its own job type and its own Google
 * calls. A change is Succeeded only when a read of Google showed it, at second 40 or later.
 *
 * The times come from the fixture clock. No test waits in real time.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  accountDirectory,
  googleError,
  startAccountRun,
} from './user-account-job.fixture.mjs';

/** What each family observes, what a third state looks like, and the calls that it makes. */
const families = {
  account: {
    observed: {
      suspended: false,
      suspensionReason: null,
      orgUnitPath: '/Schools/B',
    },
    third: { orgUnitPath: '/Schools/C' },
    reader: 'accountReads',
    cacheFunction: 'apply_user_account_job_values',
    // The account job never repeats a request without an answer.
    requestsOf: () => 1,
  },
  value: {
    observed: { StudentInfo: { Homeroom: 'B12' } },
    third: { customSchemas: { StudentInfo: { Homeroom: 'C7' } } },
    reader: 'valueReads',
    cacheFunction: 'apply_user_attribute_job_values',
    // The value job repeats the same values ten times after no answer, 500, 502, 503, and 504.
    requestsOf: (status) => ([0, 500].includes(status) ? 11 : 1),
  },
};

const unavailable = { message: 'job-step-unavailable' };
/** The entry of a user whose 2xx answer holds the new state. The answer proves nothing. */
const answered = {
  outcome: 'unknown',
  error: 'unknown',
  fallback: 'invalid-response',
  googleStatus: 200,
};
const waits = [40_000, 20_000, 30_000];

/** One result entry without its time. */
export function untimed(entry) {
  const rest = { ...entry };
  delete rest.observedAt;
  return rest;
}

/** Register the tests of one family. A fixture names no Google double, so the caller passes it. */
export function readBackTests(family, batchDouble) {
  const { observed, third, reader, cacheFunction, requestsOf } =
    families[family];
  let location;
  before(async () => {
    location = await mkdtemp(join(tmpdir(), 'cc-user-read-back-'));
  });
  after(async () => {
    if (location) await rm(location, { recursive: true, force: true });
  });

  const start = (userIds, hooks, options) =>
    startAccountRun(location, {
      family,
      action: 'move-org-unit',
      userIds,
      directory: accountDirectory(batchDouble, userIds, hooks),
      ...options,
    });
  /** The time of a second after the start of a test, as an entry holds it. */
  const clockOf = ({ directory }) => {
    const { time } = directory.clock;
    return (second) => new Date(time + second * 1000).toISOString();
  };
  /** The user and the time of each row that the cache function got. */
  const cached = (run) =>
    run.database
      .valuesOf(cacheFunction)
      .flatMap((values) => JSON.parse(values[3]))
      .map(({ userId, observedAt }) => [userId, observedAt]);
  /** The number of write requests that Google got for each user. */
  const requests = ({ directory }) => {
    const counts = {};
    for (const { key } of directory.patches())
      counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  };
  const isWrite = ({ method }) => method === 'PATCH';

  test(`S4-W4 ${family}: the reads leave at seconds 40, 60, and 90, and only for the users without a match`, async () => {
    const showsAt = { first: 1, second: 47, third: 61, never: 91 };
    const userIds = Object.keys(showsAt);
    const run = await start(userIds, {
      shows: (userId, second) => (second < showsAt[userId] ? 'old' : undefined),
    });
    const at = clockOf(run);
    assert.deepEqual(await run.complete(), {
      status: 'needs-review',
      successCount: 3,
      failureCount: 1,
    });
    // Each answer of Google holds the new state, and no answer makes a user Succeeded.
    const sent = await run.entries('updateApiData');
    for (const userId of userIds)
      assert.deepEqual(sent[userId], { ...answered, observedAt: at(0) });
    assert.deepEqual(run.directory.passes(), {
      40: ['first', 'never', 'second', 'third'],
      60: ['never', 'second', 'third'],
      90: ['never', 'third'],
    });
    assert.equal(run.directory.reads().length, 9);
    assert.deepEqual(run.sleeps, waits);
    // The result, the cache write, and the event take the state and the time of the read.
    const entries = await run.entries();
    const shown = [
      ['first', at(40)],
      ['second', at(60)],
      ['third', at(90)],
    ];
    for (const [userId, observedAt] of shown)
      assert.deepEqual(entries[userId], {
        outcome: 'succeeded',
        observedAt,
        googleStatus: 200,
        verifiedBy: 'read-back',
        observed,
      });
    assert.deepEqual(entries.never, {
      ...sent.never,
      reason: 'value-differs',
      verifiedBy: 'read-back',
    });
    assert.deepEqual(cached(run).sort(), shown);
    assert.deepEqual(run.events[1].event.ids.toSorted(), [
      'first',
      'second',
      'third',
    ]);
    assert.deepEqual(requests(run), {
      first: 1,
      second: 1,
      third: 1,
      never: 1,
    });
  });

  test(`S4-W4 ${family}: the seconds count from the newest answer of the batch`, async () => {
    // The answer of the second round arrives 50 seconds after the answer of the first round.
    const run = await start(
      ['u1', 'u2'],
      {
        answer: (part, serve) => {
          if (isWrite(part) && part.key === 'u2')
            run.directory.clock.time += 50_000;
          return serve();
        },
      },
      { options: { roundSize: 1 } },
    );
    const at = clockOf(run);
    await run.step('updateApiData');
    const { u1, u2 } = await run.entries('updateApiData');
    assert.deepEqual([u1.observedAt, u2.observedAt], [at(0), at(50)]);
    // The read-back step starts 10 seconds later, and its wait is 10 seconds shorter.
    run.directory.clock.time += 10_000;
    await run.step('verifyApiData');
    assert.deepEqual(run.sleeps, [30_000]);
    assert.equal((await run.entries()).u1.observedAt, at(90));
    assert.equal(run.directory.reads().length, 2);
  });

  test(`S4-W4 ${family}: a missing, an invalid, or a future answer time counts as now`, async () => {
    const hour = 3_600_000;
    for (const observedAt of [
      ...[undefined, null, '', 'no time', 1],
      new Date(Date.now() + hour).toISOString(),
    ]) {
      const run = await start(['u1', 'u2']);
      await run.step('updateApiData');
      const { readJson } = run.store;
      run.store.readJson = async (path, maximum) => {
        const value = await readJson(path, maximum);
        if (path.endsWith('/updateApiData/batchResults0.json'))
          value.failure[0].u1.observedAt = observedAt;
        return value;
      };
      // The valid time of the other user is 15 seconds old, and it does not shorten the wait.
      run.directory.clock.time += 15_000;
      await run.step('verifyApiData');
      assert.deepEqual(run.sleeps, [40_000], String(observedAt));
      assert.deepEqual(run.directory.passes(), { 55: ['u1', 'u2'] });
    }
  });

  test(`S4-W4 ${family}: a state that goes back and returns is Succeeded from the second read`, async () => {
    const run = await start(['u1'], {
      shows: (_userId, second) =>
        second >= 20 && second < 45 ? 'old' : undefined,
    });
    const at = clockOf(run);
    assert.equal((await run.complete()).status, 'completed');
    assert.deepEqual(run.directory.passes(), { 40: ['u1'], 60: ['u1'] });
    const { u1 } = await run.entries();
    assert.deepEqual([u1.outcome, u1.observedAt], ['succeeded', at(60)]);
  });

  /** One answer to each read, and the reason that it adds to the user. */
  const readAnswer = (reply) => (part, serve) =>
    isWrite(part) ? serve() : reply;
  const provesNothing = {
    'the old state': [{ shows: () => 'old' }, 'value-differs'],
    'a third state': [{ shows: () => third }, 'value-differs'],
    'a 404': [{ answer: readAnswer(googleError(404, 'notFound')) }],
    'a 403': [{ answer: readAnswer(googleError(403, 'forbidden')) }],
    'a 429 that stays': [
      { answer: readAnswer(googleError(429, 'rateLimitExceeded')) },
    ],
    'a 503 that stays': [
      { answer: readAnswer(googleError(503, 'backendError')) },
    ],
    'a missing part': [{ answer: readAnswer(null) }],
    'an unreadable answer': [
      { answer: readAnswer({ status: 200, raw: 'not a user' }) },
    ],
    'no answer': [
      {
        outer: (_round, { body }) =>
          body.includes('GET /admin')
            ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
            : undefined,
      },
    ],
  };
  test(`S4-W4 ${family}: no read makes a user Failed, and the user keeps the code of its write`, async () => {
    for (const [
      name,
      [hooks, reason = 'verification-failed'],
    ] of Object.entries(provesNothing))
      for (const [answer, fallback] of [
        ['a matching answer', 'invalid-response'],
        ['a lost answer', 'network-failure'],
      ]) {
        const label = `${answer}, then ${name}`;
        const lost = fallback === 'network-failure';
        const reply = hooks.answer ?? ((_part, serve) => serve());
        const run = await start(['u1'], {
          ...hooks,
          answer: (part, serve) => {
            const given = reply(part, serve);
            return lost && isWrite(part) ? null : given;
          },
        });
        const { status } = await run.complete();
        assert.equal(status, 'needs-review', label);
        const sent = (await run.entries('updateApiData')).u1;
        assert.equal(sent.fallback, fallback, label);
        // The entry of the write stays, also without `observed`. The read adds two fields.
        assert.deepEqual(
          (await run.entries()).u1,
          { ...sent, reason, verifiedBy: 'read-back' },
          label,
        );
        assert.equal(Object.hasOwn(sent, 'observed'), false, label);
        assert.equal(run.database.execution.failure, fallback, label);
        assert.deepEqual(run.sleeps, waits, label);
        if (hooks.outer === undefined)
          assert.deepEqual(
            run.directory.passes(),
            { 40: ['u1'], 60: ['u1'], 90: ['u1'] },
            label,
          );
        assert.deepEqual(requests(run), { u1: requestsOf(lost ? 0 : 200) });
        assert.deepEqual(cached(run), [], label);
        assert.deepEqual(run.events, [], label);
      }
  });

  test(`S4-W4 ${family}: the users of a chunk without an answer stay for the next pass, and the other chunk goes on`, async () => {
    const userIds = Array.from({ length: 251 }, (_, index) => `u${index}`);
    const expired = new DOMException('The time ended.', 'TimeoutError');
    for (const [name, firstRead] of [
      ['the read throws', () => Promise.reject(expired)],
      [
        'the time of the chunk ends',
        (read, credential, ids, mask) =>
          read(credential, ids, mask, AbortSignal.abort(expired)),
      ],
    ]) {
      const run = await start(userIds);
      const { writer } = run.directory;
      const read = writer[reader].bind(writer);
      const chunks = [];
      writer[reader] = (...values) => {
        chunks.push(values[1].length);
        return chunks.length === 1
          ? firstRead(read, ...values)
          : read(...values);
      };
      assert.equal((await run.complete()).successCount, 251, name);
      assert.deepEqual(chunks, [250, 1, 250], name);
      assert.deepEqual(run.sleeps, [40_000, 20_000], name);
      assert.equal(run.directory.passes()[60].length, 250, name);
    }
  });

  test(`S4-W4 ${family}: a refusal of Google is Failed without a read and without a wait`, async () => {
    const refusals = {
      u400: [400, 'invalid', 'request-failed'],
      u403: [403, 'forbidden', 'permission-denied'],
      u404: [404, 'notFound', 'not-found'],
      u409: [409, 'conflict', 'request-failed'],
      u412: [412, 'conditionNotMet', 'request-failed'],
      u429: [429, 'rateLimitExceeded', 'quota'],
    };
    const userIds = Object.keys(refusals);
    const run = await start(userIds, {
      answer: ({ key }) => googleError(refusals[key][0], refusals[key][1]),
    });
    assert.deepEqual(await run.complete(), {
      status: 'failed',
      successCount: 0,
      failureCount: 6,
    });
    const entries = await run.entries();
    for (const [userId, [status, , code]] of Object.entries(refusals))
      assert.deepEqual(
        [
          entries[userId].outcome,
          entries[userId].error,
          entries[userId].googleStatus,
        ],
        ['failed', code, status],
      );
    assert.deepEqual(run.directory.reads(), []);
    assert.deepEqual(run.sleeps, []);
  });

  test(`S4-W4 ${family}: each status from 500 up is Unknown, and the read decides`, async () => {
    const statuses = [500, 501, 505, 507, 508, 511, 520, 599];
    const userIds = statuses.map((status) => `u${status}`);
    // Google answers a fault after it stored the change, and also when it stored nothing.
    for (const stored of [true, false]) {
      const run = await start(userIds, {
        answer: (part, serve) => {
          if (!isWrite(part)) return serve();
          if (stored) serve();
          return googleError(Number(part.key.slice(1)), 'backendError');
        },
      });
      assert.deepEqual(await run.complete(), {
        status: stored ? 'completed' : 'needs-review',
        successCount: stored ? 8 : 0,
        failureCount: stored ? 0 : 8,
      });
      const sent = await run.entries('updateApiData');
      const entries = await run.entries();
      for (const status of statuses) {
        const userId = `u${status}`;
        assert.deepEqual(untimed(sent[userId]), {
          outcome: 'unknown',
          error: 'unknown',
          fallback: 'provider-unavailable',
          googleStatus: status,
          googleReason: 'backendError',
          verifiedBy: 'write-response',
        });
        assert.equal(entries[userId].verifiedBy, 'read-back');
        assert.equal(
          entries[userId].outcome,
          stored ? 'succeeded' : 'unknown',
          userId,
        );
        // No such answer gets a repeat that it did not have before.
        assert.equal(requests(run)[userId], requestsOf(status), userId);
      }
    }
  });

  /** `quick` shows at once, and `slow` shows at second 61 or at the named second. */
  const slowUser = (shownAt = 61) => ({
    shows: (userId, second) =>
      userId === 'slow' && second < shownAt ? 'old' : undefined,
  });
  /** Stop the worker at one second of a wait, or during the read of one second. */
  const stops = {
    'during the first wait': {
      wait: [0, 10],
      sleeps: [40_000, 25_000, 20_000, 30_000],
      passes: { 40: ['quick', 'slow'], 60: ['slow'], 90: ['slow'] },
    },
    'during the first wait, with a repeat after second 60': {
      wait: [0, 10],
      pause: 65,
      shownAt: 80,
      // Two passes are over, so both start at once. Only the third one waits.
      sleeps: [40_000, 15_000],
      passes: { 75: ['quick', 'slow'], 90: ['slow'] },
    },
    'between two passes': {
      wait: [1, 5],
      sleeps: [40_000, 20_000, 10_000, 30_000],
      passes: { 40: ['quick', 'slow'], 60: ['slow'], 90: ['slow'] },
    },
    'during a read': {
      read: 60,
      sleeps: [40_000, 20_000, 25_000],
      passes: { 40: ['quick', 'slow'], 60: ['slow'], 90: ['slow'] },
    },
  };
  /** Run the read-back step until its worker stops, and answer the run. */
  async function stoppedRun({ wait, read, shownAt }) {
    const worker = new AbortController();
    const run = await start(['quick', 'slow'], {
      ...slowUser(shownAt),
      answer: (part, serve) => {
        if (part.method === 'GET' && read !== undefined && clock.time >= stopAt)
          worker.abort();
        return serve();
      },
    });
    const { clock } = run.directory;
    const stopAt = clock.time + (read ?? 0) * 1000;
    await run.step('updateApiData');
    let count = 0;
    if (wait !== undefined)
      run.state.duringWait = () => {
        if (count === wait[0]) {
          clock.time += wait[1] * 1000;
          worker.abort();
        }
        count += 1;
      };
    await assert.rejects(
      run.step('verifyApiData', { signal: worker.signal }),
      unavailable,
    );
    run.state.duringWait = undefined;
    return run;
  }
  for (const [name, stop] of Object.entries(stops))
    test(`S4-W4 ${family}: a worker that stops ${name} starts no new wait, reads no matched user again, and sends nothing`, async () => {
      const run = await stoppedRun(stop);
      // Kestra repeats the step 5 seconds later.
      run.directory.clock.time += (stop.pause ?? 5) * 1000;
      await run.step('verifyApiData');
      assert.deepEqual(run.sleeps, stop.sleeps);
      assert.deepEqual(run.directory.passes(), stop.passes);
      const reads = run.directory.reads().map((part) => part.key);
      assert.equal(reads.filter((userId) => userId === 'quick').length, 1);
      const entries = await run.entries();
      for (const userId of ['quick', 'slow'])
        assert.deepEqual(
          [entries[userId].outcome, entries[userId].verifiedBy],
          ['succeeded', 'read-back'],
        );
      assert.deepEqual(requests(run), { quick: 1, slow: 1 });
    });

  test(`S4-W4 ${family}: a job whose repeats all fail leaves each user with a 2xx answer Unknown`, async () => {
    for (const [name, stop] of Object.entries(stops)) {
      const run = await stoppedRun(stop);
      assert.deepEqual(
        await run.finalize({ failed: true }),
        { status: 'needs-review', successCount: 0, failureCount: 2 },
        name,
      );
      // A kept pass file can hold the match of `quick`. Only the final file makes it Succeeded.
      const { success, failure } = await run.results();
      assert.deepEqual(success, []);
      for (const entry of failure)
        assert.deepEqual(untimed(Object.values(entry)[0]), answered, name);
      assert.deepEqual(cached(run), []);
      assert.deepEqual(requests(run), { quick: 1, slow: 1 });
    }
  });

  test(`S4-W4 ${family}: a lost final file of the write or of the read-back sends no second request`, async () => {
    for (const step of ['updateApiData', 'verifyApiData']) {
      const run = await start(['quick', 'slow'], slowUser());
      const { writeJson } = run.store;
      run.store.writeJson = async (path, value, maximum) => {
        if (!path.endsWith(`/${step}/batchResults0.json`))
          return await writeJson(path, value, maximum);
        run.store.writeJson = writeJson;
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      };
      if (step === 'verifyApiData') await run.step('updateApiData');
      await assert.rejects(run.step(step), unavailable, step);
      assert.equal((await run.complete()).status, 'completed', step);
      assert.deepEqual(requests(run), { quick: 1, slow: 1 }, step);
      assert.deepEqual(
        run.directory.passes(),
        { 40: ['quick', 'slow'], 60: ['slow'], 90: ['slow'] },
        step,
      );
      assert.equal(run.directory.reads().length, 4, step);
      assert.deepEqual(run.sleeps, waits, step);
    }
  });
}
