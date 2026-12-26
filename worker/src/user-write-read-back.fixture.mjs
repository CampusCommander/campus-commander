/**
 * The read-back rules of Users S4-W4 and S4-W5 for one user write family. The test files of both
 * families register these tests, so each family proves every rule with its own job type and its own
 * Google calls. A change is Succeeded only when a read of Google showed it, at second 40 or later.
 * The wait belongs to the job flow, so each poll round answers it.
 *
 * The times come from the fixture clock. No test waits in real time.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  userAccountFailureText,
  userAttributeFailureText,
} from '@campus/application-contracts';
import { batchResultsRoundPath } from '@campus/job-files';
import {
  accountDirectory,
  googleError,
  holdReads,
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
    cacheFunctions: ['apply_user_account_job_values'],
    textOf: userAccountFailureText,
    // One action for each write call of the family.
    writeActions: ['move-org-unit', 'sign-out'],
    // The account job never repeats a request without an answer.
    requestsOf: () => 1,
  },
  value: {
    observed: { StudentInfo: { Homeroom: 'B12' } },
    third: { customSchemas: { StudentInfo: { Homeroom: 'C7' } } },
    reader: 'valueReads',
    cacheFunctions: ['apply_user_attribute_job_values'],
    textOf: userAttributeFailureText,
    writeActions: ['value'],
    // The value job repeats the same values ten times after no answer, 500, 502, 503, and 504.
    requestsOf: (status) => ([0, 500].includes(status) ? 11 : 1),
  },
  import: {
    observed: {
      suspended: true,
      suspensionReason: 'ADMIN',
      orgUnitPath: '/Schools/B',
      customSchemas: { StudentInfo: { Homeroom: 'B12' } },
    },
    third: { orgUnitPath: '/Schools/C' },
    reader: 'importReads',
    cacheFunctions: [
      'apply_user_account_job_values',
      'apply_user_attribute_job_values',
    ],
    textOf: userAccountFailureText,
    writeActions: ['import'],
    // One request holds all changes of one user, and a part without an answer never repeats.
    requestsOf: () => 1,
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
  const {
    observed,
    third,
    reader,
    cacheFunctions,
    textOf,
    writeActions,
    requestsOf,
  } = families[family];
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
  /** The user and the time of each row that the cache functions got, once per pair. */
  const cached = (run) => {
    const pairs = cacheFunctions.flatMap((name) =>
      run.database.valuesOf(name).flatMap((values) => JSON.parse(values[3])),
    );
    const seen = new Set();
    return pairs
      .map(({ userId, observedAt }) => [userId, observedAt])
      .filter((pair) => {
        const key = pair.join('\u0000');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };
  /** The number of write requests that Google got for each user. */
  const requests = ({ directory }) => {
    const counts = {};
    for (const { key } of directory.writes())
      counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  };
  const isWrite = ({ method }) => method === 'PATCH' || method === 'PUT';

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
    // The first round comes 10 seconds later, and its wait is 10 seconds shorter.
    run.directory.clock.time += 10_000;
    await run.readBack();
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
      await run.readBack();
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
    /** Abort the signal argument of one read call, in the position that the family takes. */
    const abortRead = (read, values) =>
      family === 'import'
        ? read(values[0], values[1], AbortSignal.abort(expired))
        : read(values[0], values[1], values[2], AbortSignal.abort(expired));
    for (const [name, firstRead] of [
      ['the read throws', () => Promise.reject(expired)],
      [
        'the time of the chunk ends',
        (read, ...values) => abortRead(read, values),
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
        // The time limit of the quota repeats answers no status (Users S4-W5).
        ['failed', code, code === 'quota' ? undefined : status],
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
  const both = ['quick', 'slow'];
  /**
   * Where a worker or one job file stops the read-back: at the start of a wait, during the read of
   * one second, in the line of the read-back calls, or at the write of one file or of the cache.
   * `kept` names the users whose match a file already holds at that point.
   */
  const stops = {
    // The wait belongs to the job flow, so this stop finds no open request. The worker is not back
    // when the next round comes, and Kestra repeats that round.
    'during the first wait': {
      wait: 0,
      sleeps: [40_000, 15_000, 30_000],
      passes: { 45: both, 60: ['slow'], 90: ['slow'] },
    },
    'during the first wait, with a repeat after second 60': {
      wait: 0,
      pause: 35,
      shownAt: 80,
      // Two read times are over, so two reads leave at once. Only the third one waits.
      sleeps: [40_000, 0, 15_000],
      passes: { 75: both, 90: ['slow'] },
    },
    'between two passes': {
      wait: 1,
      shownAt: 80,
      sleeps: [40_000, 20_000, 25_000],
      passes: { 40: both, 65: ['slow'], 90: ['slow'] },
      kept: ['quick'],
    },
    'during the first read': {
      read: 40,
      sleeps: [40_000, 15_000, 30_000],
      passes: { 40: both, 45: both, 60: ['slow'], 90: ['slow'] },
    },
    'during a read': {
      read: 60,
      shownAt: 80,
      sleeps: [40_000, 20_000, 25_000],
      passes: { 40: both, 60: ['slow'], 65: ['slow'], 90: ['slow'] },
      kept: ['quick'],
    },
    'in the line of the read-back calls': {
      line: true,
      sleeps: [40_000, 15_000, 30_000],
      passes: { 45: both, 60: ['slow'], 90: ['slow'] },
    },
    'after a lost round file': {
      file: '/verifyApiData/batchResults0.round2.json',
      sleeps: [40_000, 15_000, 30_000],
      passes: { 40: both, 45: both, 60: ['slow'], 90: ['slow'] },
    },
    'after a lost final file': {
      file: '/verifyApiData/batchResults0.json',
      sleeps: waits,
      passes: { 40: both, 60: ['slow'], 90: ['slow'] },
      kept: both,
    },
    'after a lost cache write': {
      cache: true,
      sleeps: waits,
      passes: { 40: both, 60: ['slow'], 90: ['slow'] },
      kept: both,
    },
  };
  /** Lose the next write of one job file, as a full volume does. */
  const loseFile = ({ store }, name) => {
    const { writeJson } = store;
    store.writeJson = async (path, value, maximum) => {
      if (!path.endsWith(name)) return await writeJson(path, value, maximum);
      store.writeJson = writeJson;
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    };
  };
  /** Start four jobs, and hold each place of the read-back calls with their reads. */
  async function holdPlaces() {
    const runs = [];
    for (const userId of ['h1', 'h2', 'h3', 'h4']) {
      const run = await start([userId]);
      await run.step('updateApiData');
      run.directory.clock.time += 40_000;
      runs.push(run);
    }
    const held = holdReads(runs);
    const rounds = [];
    for (const run of runs)
      rounds.push((await run.atGate(() => run.round(0))).answer);
    return { held, rounds };
  }
  /** Run the read-back until it stops, and answer the run. */
  async function stoppedRun({ wait, read, line, file, cache, shownAt }) {
    const worker = new AbortController();
    const run = await start(both, {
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
    run.state.duringWait = () => {
      if (count === wait) worker.abort();
      count += 1;
    };
    if (file !== undefined) loseFile(run, file);
    const { cacheAnswer } = run.state;
    if (cache)
      run.state.cacheAnswer = () => {
        run.state.cacheAnswer = cacheAnswer;
        throw new Error('The cache is not available.');
      };
    const readBack = () => run.readBack({ signal: worker.signal });
    if (line) {
      const { held, rounds } = await holdPlaces();
      try {
        assert.equal(held.started.length, 4);
        const { answer } = await run.atGate(readBack);
        worker.abort();
        await assert.rejects(answer, unavailable);
        assert.deepEqual(run.directory.reads(), []);
      } finally {
        // A failed check frees the places too, so no later test waits for them.
        held.release();
        await Promise.all(rounds);
      }
    } else await assert.rejects(readBack(), unavailable);
    run.state.duringWait = undefined;
    return run;
  }
  for (const [name, stop] of Object.entries(stops))
    test(`S4-W4 ${family}: a worker that stops ${name} starts no new wait, reads no matched user again, and sends nothing`, async () => {
      const run = await stoppedRun(stop);
      // Kestra repeats the round 5 seconds later.
      run.directory.clock.time += (stop.pause ?? 5) * 1000;
      await run.readBack();
      assert.deepEqual(run.sleeps, stop.sleeps);
      assert.deepEqual(run.directory.passes(), stop.passes);
      const entries = await run.entries();
      for (const userId of both)
        assert.deepEqual(
          [entries[userId].outcome, entries[userId].verifiedBy],
          ['succeeded', 'read-back'],
        );
      assert.deepEqual(requests(run), { quick: 1, slow: 1 });
      assert.equal((await run.finalize()).status, 'completed');
    });

  test(`S4-W4 ${family}: a job whose repeats all fail keeps each match, and each other user with a 2xx answer is Unknown`, async () => {
    for (const [name, stop] of Object.entries(stops)) {
      const run = await stoppedRun(stop);
      const kept = stop.kept ?? [];
      const open = both.filter((userId) => !kept.includes(userId));
      assert.deepEqual(
        await run.finalize({ failed: true }),
        {
          status: open.length > 0 ? 'needs-review' : 'failed',
          successCount: kept.length,
          failureCount: open.length,
        },
        name,
      );
      const { success, failure } = await run.results();
      const usersOf = (entries) =>
        entries.map((entry) => Object.keys(entry)[0]).toSorted();
      assert.deepEqual([usersOf(success), usersOf(failure)], [kept, open]);
      for (const entry of success) {
        const [{ outcome, verifiedBy }] = Object.values(entry);
        assert.deepEqual(
          [outcome, verifiedBy],
          ['succeeded', 'read-back'],
          name,
        );
      }
      for (const entry of failure)
        assert.deepEqual(untimed(Object.values(entry)[0]), answered, name);
      if (!stop.cache) assert.deepEqual(cached(run), [], name);
      assert.deepEqual(requests(run), { quick: 1, slow: 1 });
    }
  });

  test(`S4-W4 ${family}: a lost final file of the write or of the read-back sends no second request`, async () => {
    for (const step of ['updateApiData', 'verifyApiData']) {
      const run = await start(both, slowUser());
      loseFile(run, `/${step}/batchResults0.json`);
      await assert.rejects(run.complete(), unavailable, step);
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

  /** The arrays of one poll round. */
  const roundFile = ({ store, jobId, executionId }, round) =>
    store.readJson(
      batchResultsRoundPath(jobId, executionId, 'verifyApiData', 0, round + 1),
      1_000_000,
    );
  /** Run one round at each second, and compare its answered wait and the users that it reads. */
  async function roundsAt(run, begun, rounds) {
    const { clock, reads } = run.directory;
    for (const [round, [second, waitSeconds, users]] of rounds.entries()) {
      clock.time = begun + second * 1000;
      const before = reads().length;
      assert.deepEqual(
        await run.round(round),
        { done: waitSeconds === 0, waitSeconds },
        `the round at second ${second}`,
      );
      const read = reads().slice(before);
      assert.deepEqual(read.map((part) => part.key).toSorted(), users);
    }
  }

  test('S4-W5: no read leaves before second 40 of the newest answer', async () => {
    // The answer of the second write round arrives 50 seconds after the first one.
    const run = await start(
      ['u1', 'u2'],
      {
        answer: (part, serve) => {
          if (isWrite(part) && part.key === 'u2') clock.time += 50_000;
          return serve();
        },
      },
      { options: { roundSize: 1 } },
    );
    const { clock } = run.directory;
    const begun = clock.time;
    await run.step('updateApiData');
    await roundsAt(run, begun, [
      [50, 40, []],
      [60, 30, []],
      [89, 1, []],
      [89.999, 1, []],
      [90, 0, ['u1', 'u2']],
    ]);
    // A first round that comes late reads in the same call.
    const late = await start(['u1']);
    await late.step('updateApiData');
    await roundsAt(late, late.directory.clock.time, [[41, 0, ['u1']]]);
  });

  test('S4-W5: the reads leave at seconds 40, 60, and 90, and then the user is Unknown', async () => {
    const run = await start(['u1'], { shows: () => 'old' });
    await run.step('updateApiData');
    const sent = (await run.entries('updateApiData')).u1;
    await roundsAt(run, run.directory.clock.time, [
      [0, 40, []],
      [40, 20, ['u1']],
      [60, 30, ['u1']],
      [90, 0, ['u1']],
      // The batch ended, so no later round reads the user again.
      [150, 0, []],
    ]);
    assert.deepEqual((await run.entries()).u1, {
      ...sent,
      reason: 'value-differs',
      verifiedBy: 'read-back',
    });
    assert.equal((await run.finalize()).status, 'needs-review');
  });

  test('S4-W5: an early round reads nothing, and a match ends the reads of its user', async () => {
    const run = await start(both, slowUser());
    await run.step('updateApiData');
    await roundsAt(run, run.directory.clock.time, [
      [0, 40, []],
      [39, 1, []],
      [40, 20, both],
      [45, 15, []],
      [59, 1, []],
      [60, 30, ['slow']],
      [61, 29, []],
      [90, 0, ['slow']],
    ]);
    // An early round changes no entry.
    for (const [round, before] of [
      [1, 0],
      [3, 2],
      [4, 2],
      [6, 5],
    ])
      assert.deepEqual(
        await roundFile(run, round),
        await roundFile(run, before),
      );
    const { quick, slow } = await run.entries();
    assert.deepEqual([quick.outcome, slow.outcome], ['succeeded', 'succeeded']);
  });

  test('S4-W5: a repeated round keeps the read times', async () => {
    const run = await stoppedRun({ read: 40, shownAt: 80 });
    const { clock } = run.directory;
    const begun = clock.time - 40_000;
    const nextRead = async (round) => {
      const [{ slow }] = (await roundFile(run, round)).issued;
      return (Date.parse(slow.pollAfter) - begun) / 1000;
    };
    // The repeat reads 5 seconds late, and the next round comes 15 seconds late.
    clock.time = begun + 45_000;
    assert.deepEqual(await run.round(1), { done: false, waitSeconds: 15 });
    assert.equal(await nextRead(1), 60);
    clock.time = begun + 75_000;
    assert.deepEqual(await run.round(2), { done: false, waitSeconds: 15 });
    assert.equal(await nextRead(2), 90);
    clock.time = begun + 90_000;
    assert.deepEqual(await run.round(3), { done: true, waitSeconds: 0 });
    assert.deepEqual(run.directory.passes(), {
      40: both,
      45: both,
      75: ['slow'],
      90: ['slow'],
    });
    assert.deepEqual(requests(run), { quick: 1, slow: 1 });
  });

  test('S4-W5: the round after a lost final file writes that file and reads no user again', async () => {
    const run = await start(['u1'], { shows: () => 'old' });
    await run.step('updateApiData');
    const { clock } = run.directory;
    const begun = clock.time;
    await roundsAt(run, begun, [
      [0, 40, []],
      [40, 20, ['u1']],
      [60, 30, ['u1']],
    ]);
    clock.time = begun + 90_000;
    loseFile(run, '/verifyApiData/batchResults0.json');
    await assert.rejects(run.round(3), unavailable);
    // Not a repeat of the round: the next one finds a round file without a waiting user.
    assert.deepEqual(await run.round(4), { done: true, waitSeconds: 0 });
    assert.equal(run.directory.reads().length, 3);
    assert.equal((await run.entries()).u1.outcome, 'unknown');
    assert.equal((await run.finalize()).status, 'needs-review');
  });

  test('S4-W5: each read without a match leaves the user Unknown with the code of its write', async () => {
    for (const [
      name,
      [hooks, reason = 'verification-failed'],
    ] of Object.entries(provesNothing)) {
      const run = await start(['u1'], hooks);
      const { clock } = run.directory;
      const begun = clock.time;
      await run.step('updateApiData');
      const sent = (await run.entries('updateApiData')).u1;
      const open = { ...sent, reason, verifiedBy: 'read-back' };
      for (const [round, [second, next]] of [
        [0, 40],
        [40, 60],
        [60, 90],
      ].entries()) {
        clock.time = begun + second * 1000;
        await run.round(round);
        const { success, failure, issued } = await roundFile(run, round);
        assert.deepEqual([success, failure], [[], []], name);
        const { pollAfter, pollCount, ...entry } = issued[0].u1;
        assert.deepEqual(entry, round === 0 ? sent : open, name);
        assert.deepEqual(
          [pollCount, Date.parse(pollAfter) - begun],
          [round, next * 1000],
          name,
        );
      }
      clock.time = begun + 90_000;
      assert.equal((await run.round(3)).done, true, name);
      assert.deepEqual(await run.entries(), { u1: open }, name);
    }
  });

  test('S4-W5: a round answers its wait and holds no request open', async () => {
    const run = await start(['u1']);
    await run.step('updateApiData');
    const { time } = run.directory.clock;
    // The signal ends a round that waits inside its request.
    assert.deepEqual(
      await run.round(0, { signal: AbortSignal.timeout(5_000) }),
      { done: false, waitSeconds: 40 },
    );
    assert.equal(run.directory.clock.time, time);
    assert.deepEqual(run.directory.reads(), []);
  });

  test('user-write-outcomes: a round ends in less than 5 seconds of real time', async () => {
    for (const failed of [undefined, true]) {
      const run = await start(['u1'], { shows: () => 'old' });
      await run.step('updateApiData');
      const { clock } = run.directory;
      const begun = clock.time;
      for (const [round, second] of [0, 40, 60, 90].entries()) {
        clock.time = begun + second * 1000;
        const started = performance.now();
        const { done } = await run.round(round, { failed });
        const milliseconds = performance.now() - started;
        assert.ok(milliseconds < 5_000, `round ${round}: ${milliseconds} ms`);
        assert.equal(done, second === 90);
      }
    }
  });

  test('user-write-outcomes: a stop between two write rounds sends the later round once, on the repeat', async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let expired = false;
    t.mock.method(AbortSignal, 'timeout', (milliseconds) =>
      expired ? AbortSignal.abort() : timeout(milliseconds),
    );
    const userIds = ['u1', 'u2', 'u3'];
    const all = { u1: 1, u2: 1, u3: 1 };
    /** The stop, the user of the round that it ends, and the requests before the repeat. */
    const cases = {
      'the worker stops': [(worker) => worker.abort(), 'u1', { u1: 1 }],
      'the time of the round ends': [() => (expired = true), 'u1', { u1: 1 }],
      'the worker stops after a 429': [
        (worker) => worker.abort(),
        'u2',
        { u1: 1, u2: 1 },
      ],
    };
    for (const [name, [stop, last, before]] of Object.entries(cases)) {
      const worker = new AbortController();
      const busy = last === 'u2';
      const run = await start(
        userIds,
        {
          answer: (part, serve) => {
            if (!isWrite(part) || part.key !== 'u2' || !busy) return serve();
            stop(worker);
            return googleError(429, 'rateLimitExceeded');
          },
        },
        { options: { roundSize: 1 } },
      );
      const { writeJson } = run.store;
      run.store.writeJson = async (path, ...values) => {
        await writeJson(path, ...values);
        if (!busy && path.endsWith('/updateApiData/batchResults0.round1.json'))
          stop(worker);
      };
      await assert.rejects(
        run.step('updateApiData', { signal: worker.signal }),
        unavailable,
        name,
      );
      assert.deepEqual(requests(run), before, name);
      run.store.writeJson = writeJson;
      expired = false;
      await run.complete();
      assert.deepEqual(requests(run), all, name);
      const entries = await run.entries();
      assert.deepEqual(
        userIds.map((userId) => entries[userId].outcome),
        ['succeeded', busy ? 'unknown' : 'succeeded', 'succeeded'],
        name,
      );
    }
  });

  test('user-write-outcomes: an Unknown user names no policy of Google', async () => {
    const run = await start(['unknown', 'refused'], {
      answer: (part, serve, round) => {
        if (!isWrite(part)) return serve();
        return part.key === 'unknown' && round === 0
          ? googleError(503, 'backendError')
          : googleError(403, 'domainPolicy');
      },
    });
    assert.equal((await run.complete()).status, 'needs-review');
    const { unknown, refused } = await run.entries();
    assert.deepEqual([unknown.outcome, refused.outcome], ['unknown', 'failed']);
    assert.equal(textOf(refused.error), 'Google policy restricts this change.');
    assert.doesNotMatch(textOf(unknown.fallback), /policy/);
    // Only the value job repeats a request after a 503, and its repeat gets the 403.
    if (family === 'value')
      assert.equal(
        textOf(unknown.fallback),
        'Campus Commander could not confirm this change in Google.',
      );
  });

  test('S4-W5: no Unknown user names a refusal of Google', async () => {
    const fault = googleError(503, 'backendError');
    /** The first write gets a 503, and the repeat of the value job gets this answer. */
    const afterFault = (status, reason) => ({
      answer: (part, serve, round) => {
        if (!isWrite(part)) return serve();
        return round === 0 ? fault : googleError(status, reason);
      },
    });
    const envelope = (status) => ({
      outer: (_round, { body }) =>
        body.includes('GET /admin') ? undefined : { status },
    });
    const cases = {
      'an unreadable 2xx answer': [
        {
          answer: (part, serve) =>
            isWrite(part) ? { status: 200, raw: 'not a user' } : serve(),
        },
      ],
      'a whole envelope with 400': [envelope(400)],
      'a whole envelope with 501': [envelope(501)],
      'a whole envelope with 520': [envelope(520)],
      'a cancel after a 503': [
        {
          answer: (part, serve) => {
            if (!isWrite(part)) return serve();
            run.database.execution.cancelRequested = true;
            return fault;
          },
        },
        true,
      ],
      'a 403 after a 503': [afterFault(403, 'forbidden'), true],
      'a 404 after a 503': [afterFault(404, 'notFound'), true],
      'a 409 after a 503': [afterFault(409, 'conflict'), true],
      'a 429 after a 503': [afterFault(429, 'rateLimitExceeded'), true],
    };
    let run;
    for (const [name, [hooks, afterRepeat]] of Object.entries(cases)) {
      run = await start(['u1'], hooks);
      assert.equal((await run.complete()).status, 'needs-review', name);
      // The account and import jobs repeat no request after a fault, so the user keeps the code
      // of the 503.
      const fallback =
        afterRepeat && family !== 'value'
          ? 'provider-unavailable'
          : 'invalid-response';
      for (const step of ['updateApiData', 'verifyApiData']) {
        const { u1 } = await run.entries(step);
        assert.deepEqual([u1.error, u1.fallback], ['unknown', fallback], name);
      }
      assert.equal(run.database.execution.failure, fallback, name);
      assert.doesNotMatch(textOf(fallback), /refused|denied/, name);
    }
  });

  test('S4-W5: a quota refusal that stays is Failed with quota', async () => {
    const refusal = googleError(429, 'rateLimitExceeded');
    // With this hint, the second answer ends the limit of 40 seconds.
    const hinted = { ...refusal, headers: { 'Retry-After': '30' } };
    const many = Array.from({ length: 250 }, (_, index) => `u${index}`);
    const cases = {
      'one user': [['u1'], { answer: () => refusal }],
      'one user with Retry-After': [['u1'], { answer: () => hinted }],
      '250 users': [many, { answer: () => refusal }],
      'the whole envelope': [['u1', 'u2'], { outer: () => ({ status: 429 }) }],
    };
    for (const action of writeActions) {
      for (const [name, [userIds, hooks]] of Object.entries(cases)) {
        const label = `${action}: ${name}`;
        const run = await start(userIds, hooks, { action });
        assert.deepEqual(
          await run.complete(),
          { status: 'failed', successCount: 0, failureCount: userIds.length },
          label,
        );
        const entries = Object.values(await run.entries());
        const isQuota = ({ outcome, error }) =>
          outcome === 'failed' && error === 'quota';
        assert.equal(entries.filter(isQuota).length, userIds.length, label);
        assert.equal(run.database.execution.failure, 'quota', label);
        assert.deepEqual(run.sleeps, [], label);
      }
      // A longer hint ends the limit with the first answer. That answer also holds a success and a
      // missing part on each side of the refusal, and it proves no refusal for them.
      const userIds = ['done1', 'gone1', 'busy', 'gone2', 'done2'];
      const run = await start(
        userIds,
        {
          answer: ({ path }, serve, round) => {
            const [, userId] = /\/users\/([^/]+)/.exec(path);
            if (userId === 'busy')
              return { ...refusal, headers: { 'Retry-After': '60' } };
            return round === 0 && userId.startsWith('gone') ? null : serve();
          },
        },
        { action },
      );
      await run.complete();
      const entries = await run.entries();
      assert.deepEqual(
        userIds.map((userId) => entries[userId].outcome),
        ['succeeded', 'unknown', 'failed', 'unknown', 'succeeded'],
        action,
      );
      assert.equal(entries.busy.error, 'quota', action);
      for (const { fallback } of [entries.gone1, entries.gone2])
        assert.doesNotMatch(textOf(fallback), /refused|denied/, action);
    }
  });
}
