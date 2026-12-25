import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleBatchService, QUOTA_TIME_LIMIT_REASON } from './batch.ts';
import {
  fakeGoogle,
  parseBatchRequest,
  perKey,
  testClock,
  thing,
  command,
} from './batch-fake.mjs';

const batchUrl = 'https://www.googleapis.com/batch/admin/directory_v1';
const ok = (key) => ({ status: 200, body: { name: key } });
const notFound = {
  status: 404,
  body: { error: { errors: [{ reason: 'notFound' }] } },
};
const serverError = { status: 503, body: null };
const quota = (retryAfterSeconds) => ({
  status: 429,
  body: { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } },
  ...(retryAfterSeconds === undefined
    ? {}
    : { headers: { 'Retry-After': String(retryAfterSeconds) } }),
});

/** A service on the fake clock. `random` drives every jitter draw. */
function setup(random) {
  const clock = testClock(random);
  return {
    clock,
    batch: new GoogleBatchService({
      now: clock.now,
      sleep: clock.sleep,
      random: clock.random,
    }),
  };
}

function call(google, requests, options) {
  return {
    batchUrl,
    requests,
    parse: (body) => body,
    getClient: google.getClient,
    signal: AbortSignal.timeout(5_000),
    ...(options === undefined ? {} : { options }),
  };
}

const things = (...ids) => ids.map((id) => thing(id));
const sends = (google, key) =>
  google
    .keys()
    .flat()
    .filter((sent) => sent === key).length;

test('without quotaTimeLimitMs the 26th quota answer still fails the request', async () => {
  const google = fakeGoogle(() => quota());
  const result = await setup().batch.execute(call(google, things('q')));
  const failure = result.failed.get('q');
  assert.equal(sends(google, 'q'), 26, 'The 26th answer is the final one.');
  assert.equal(failure.kind, 'quota');
  assert.equal(failure.reason, 'rateLimitExceeded');
  assert.notEqual(failure.reason, QUOTA_TIME_LIMIT_REASON);
  assert.deepEqual(failure.attempts, { quota: 25, transient: 0 });
});

test('a 900 second limit ends the call at the limit and keeps resolved results', async () => {
  const google = fakeGoogle(
    perKey({
      s: [ok('s')],
      q1: [quota(30)],
      q2: [quota(30)],
    }),
  );
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute(
    call(google, things('s', 'q1', 'q2'), {
      batchSize: 1,
      quotaTimeLimitMs: 900_000,
    }),
  );
  assert.equal(
    clock.time,
    900_000,
    'The call ends at the limit, not before it.',
  );
  assert.deepEqual(clock.waits, Array(30).fill(30_000));
  // q1 answers at 0 and every 30 seconds to 900, q2 at 0 and every 30 seconds to 870.
  // The answer at 900 seconds would retry at 930, so the call fails there.
  assert.equal(sends(google, 'q1'), 31, 'No request is sent after the limit.');
  assert.equal(sends(google, 'q2'), 30, 'No request is sent after the limit.');
  assert.equal(google.sent.length, 62);
  assert.deepEqual(result.succeeded.get('s'), [{ name: 's' }]);
  for (const id of ['q1', 'q2']) {
    const failure = result.failed.get(id);
    assert.equal(failure.kind, 'quota', id);
    assert.equal(failure.reason, QUOTA_TIME_LIMIT_REASON, id);
    assert.deepEqual(failure.attempts, { quota: 30, transient: 0 }, id);
  }
});

test('a resolved request stops the stall clock, so a long quota run does not reach the limit', async () => {
  // q answers with quota at 0, 5, ..., 125 minutes and succeeds at 130.
  // s1 to s25 succeed at 5, 10, ..., 125 minutes, and f fails at 10.
  // Each of those resolutions stops the stall clock, so no stall passes 15 minutes.
  const replies = { q: [...Array(26).fill(quota(300)), ok('q')] };
  const ids = ['q', 'f'];
  for (let minute = 1; minute <= 25; minute += 1) {
    replies[`s${minute}`] = [
      ...Array(minute).fill(quota(300)),
      ok(`s${minute}`),
    ];
    ids.push(`s${minute}`);
  }
  replies.f = [quota(300), quota(300), notFound];
  const google = fakeGoogle(perKey(replies));
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute(
    call(google, things(...ids), {
      quotaTimeLimitMs: 900_000,
      maxDelayMs: 300_000,
    }),
  );
  assert.equal(clock.time, 7_800_000);
  assert.equal(result.succeeded.size, 26);
  assert.deepEqual(result.succeeded.get('q'), [{ name: 'q' }]);
  assert.deepEqual([...result.failed.keys()], ['f']);
  assert.equal(result.failed.get('f').kind, 'not-found');
});

test('a hinted quota wait caps at maxDelayMs and spreads by up to 10 percent', async () => {
  const waits = [];
  for (const random of [0, 0.5, 0.999]) {
    const google = fakeGoogle(perKey({ a: [quota(120), ok('a')] }));
    const { batch, clock } = setup(() => random);
    const result = await batch.execute(
      call(google, things('a'), { quotaTimeLimitMs: 900_000 }),
    );
    assert.deepEqual(result.succeeded.get('a'), [{ name: 'a' }]);
    assert.equal(clock.waits.length, 1);
    waits.push(clock.waits[0]);
  }
  assert.equal(waits[0], 60_000, 'A random source of 0 adds no jitter.');
  assert.equal(waits[1], 63_000);
  for (const wait of waits) {
    assert.ok(wait >= 60_000 && wait <= 66_000, String(wait));
  }
  assert.ok(waits[2] <= 65_994, String(waits[2]));
});

test('an unhinted quota wait keeps the full jitter backoff under the limit', async () => {
  const google = fakeGoogle(
    perKey({ a: [quota(), quota(), quota(), ok('a')] }),
  );
  const { batch, clock } = setup();
  await batch.execute(call(google, things('a'), { quotaTimeLimitMs: 900_000 }));
  assert.deepEqual(clock.waits, [500, 1_000, 2_000]);
});

test('the limit leaves the transient count and the unsafe POST rule alone', async () => {
  const google = fakeGoogle(
    perKey({
      t: [serverError],
      p: [serverError],
    }),
  );
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute(
    call(google, [thing('t'), command('p')], { quotaTimeLimitMs: 900_000 }),
  );
  const transient = result.failed.get('t');
  assert.equal(sends(google, 't'), 11);
  assert.equal(transient.kind, 'transient');
  assert.deepEqual(transient.attempts, { quota: 0, transient: 10 });
  const unsafe = result.failed.get('p');
  assert.equal(sends(google, 'p'), 1);
  assert.equal(unsafe.kind, 'transient');
  assert.deepEqual(unsafe.attempts, { quota: 0, transient: 0 });
  assert.equal(
    clock.time,
    0,
    'The stall clock never starts for a transient answer.',
  );
});

test('the limit fails a request that is still in flight, and its late success does not land', async () => {
  const google = fakeGoogle(perKey({ q: [quota(30)], s: [ok('s')] }));
  const inner = google.client;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let hold = true;
  // Hold the success request until the limit sweep fails it, then let its answer arrive.
  const client = {
    async request(options) {
      if (hold && parseBatchRequest(options).some((part) => part.key === 's')) {
        hold = false;
        await held;
      }
      return inner.request(options);
    },
  };
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute({
    ...call({ getClient: async () => client }, things('q', 's'), {
      batchSize: 1,
      maxInFlight: 2,
      quotaTimeLimitMs: 900_000,
    }),
    onResponse: (event) => {
      if (
        event.outcome.kind === 'failed' &&
        event.outcome.failure.reason === QUOTA_TIME_LIMIT_REASON
      )
        release();
    },
  });
  assert.equal(clock.time, 900_000);
  assert.equal(result.succeeded.size, 0);
  assert.deepEqual([...result.failed.keys()].sort(), ['q', 's']);
  const inFlight = result.failed.get('s');
  assert.equal(inFlight.kind, 'quota');
  assert.equal(inFlight.reason, QUOTA_TIME_LIMIT_REASON);
  assert.deepEqual(inFlight.attempts, { quota: 0, transient: 0 });
});

test('the package entry exports the quota time limit reason', async () => {
  const entry = await import('@campus/google-connection');
  assert.equal(entry.QUOTA_TIME_LIMIT_REASON, 'quota-time-limit');
});

/**
 * One late answer to the request `s`, which the limit sweep must fail first.
 * Each case exercises a different path of an answer that arrives during a hook.
 */
const lateAnswers = [
  ['success', perKey({ q: [quota(1)], s: [ok('s')] }), undefined],
  ['not-found', perKey({ q: [quota(1)], s: [notFound] }), undefined],
  ['transient', perKey({ q: [quota(1)], s: [serverError] }), undefined],
  ['quota', perKey({ q: [quota(1)], s: [quota(1)] }), undefined],
  [
    'outer auth',
    perKey({ q: [quota(1)], s: [ok('s')] }),
    (_round, options) =>
      parseBatchRequest(options).some((part) => part.key === 's')
        ? {
            status: 401,
            data: { error: { errors: [{ reason: 'unauthorized' }] } },
          }
        : undefined,
  ],
];

for (const [name, answer, outer] of lateAnswers) {
  test(`an unresolved request keeps the limit failure through a late ${name} answer`, async () => {
    const google = fakeGoogle(answer, outer === undefined ? {} : { outer });
    const inner = google.client;
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let hold = true;
    const client = {
      async request(options) {
        if (
          hold &&
          parseBatchRequest(options).some((part) => part.key === 's')
        ) {
          hold = false;
          await held;
        }
        return inner.request(options);
      },
    };
    const { batch, clock } = setup(() => 0);
    const result = await batch.execute({
      ...call({ getClient: async () => client }, things('q', 's'), {
        batchSize: 1,
        maxInFlight: 2,
        quotaTimeLimitMs: 1_000,
      }),
      // The sweep notifies before this hook resumes, so the held answer lands mid-sweep.
      onResponse: async (event) => {
        if (
          event.outcome.kind === 'failed' &&
          event.outcome.failure.reason === QUOTA_TIME_LIMIT_REASON
        ) {
          release();
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    });
    assert.equal(clock.time, 1_000);
    assert.equal(sends(google, 's'), 1, 'The held request is sent once.');
    assert.equal(result.succeeded.size, 0, 'No late answer lands.');
    assert.deepEqual([...result.failed.keys()].sort(), ['q', 's']);
    const q = result.failed.get('q');
    assert.equal(q.kind, 'quota');
    assert.equal(q.reason, QUOTA_TIME_LIMIT_REASON);
    assert.deepEqual(q.attempts, { quota: 1, transient: 0 });
    const s = result.failed.get('s');
    assert.equal(
      s.kind,
      'quota',
      'The sweep owns the request before its answer.',
    );
    assert.equal(s.reason, QUOTA_TIME_LIMIT_REASON);
    assert.deepEqual(
      s.attempts,
      { quota: 0, transient: 0 },
      'A late answer schedules no retry.',
    );
  });
}

test('the limit stops a retry that an awaited send hook still holds', async () => {
  const google = fakeGoogle(perKey({ q: [quota(1)], p: [quota(1)] }));
  const inner = google.client;
  let qRequests = 0;
  let releaseQ;
  const qGate = new Promise((resolve) => {
    releaseQ = resolve;
  });
  let releaseP;
  const pGate = new Promise((resolve) => {
    releaseP = resolve;
  });
  const client = {
    async request(options) {
      if (parseBatchRequest(options).some((part) => part.key === 'q')) {
        qRequests += 1;
        if (qRequests === 2) await qGate;
      }
      return inner.request(options);
    },
  };
  let pSends = 0;
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute({
    ...call({ getClient: async () => client }, [thing('q'), command('p')], {
      batchSize: 1,
      maxInFlight: 2,
      quotaTimeLimitMs: 1_000,
    }),
    // The second POST send waits here while the limit sweep fails its request.
    onSend: async (ids) => {
      if (ids.includes('p') && (pSends += 1) === 2) {
        releaseQ();
        await pGate;
      }
    },
    onResponse: (event) => {
      if (event.id === 'p' && event.outcome.kind === 'failed') releaseP();
    },
  });
  const posts = google.sent
    .flat()
    .filter((part) => part.method === 'POST' && part.key === 'p');
  assert.equal(
    posts.length,
    1,
    'The failed POST retry never reaches the transport.',
  );
  assert.equal(clock.time, 1_000);
  assert.deepEqual([...result.failed.keys()].sort(), ['p', 'q']);
  for (const id of ['p', 'q']) {
    const failure = result.failed.get(id);
    assert.equal(failure.kind, 'quota', id);
    assert.equal(failure.reason, QUOTA_TIME_LIMIT_REASON, id);
    assert.deepEqual(failure.attempts, { quota: 1, transient: 0 }, id);
  }
});

test('the limit stops a due request while the token mint still waits', async () => {
  const google = fakeGoogle(perKey({ q: [quota(1_800)], s: [quota(2_700)] }));
  const inner = google.client;
  let releaseQuota;
  const quotaGate = new Promise((resolve) => {
    releaseQuota = resolve;
  });
  const client = {
    async request(options) {
      if (parseBatchRequest(options).some((part) => part.key === 'q'))
        await quotaGate;
      return inner.request(options);
    },
  };
  let mints = 0;
  let releaseMint;
  const mintGate = new Promise((resolve) => {
    releaseMint = resolve;
  });
  const { batch, clock } = setup(() => 0);
  const result = await batch.execute({
    ...call(
      {
        // The second mint, 45 minutes in, waits while the limit sweep fails the due request.
        getClient: async () => {
          mints += 1;
          if (mints === 2) {
            releaseQuota();
            await mintGate;
          }
          return client;
        },
      },
      things('q', 's'),
      {
        batchSize: 1,
        maxInFlight: 2,
        quotaTimeLimitMs: 3_600_000,
        maxDelayMs: 3_600_000,
      },
    ),
    onResponse: (event) => {
      if (event.outcome.kind === 'failed') releaseMint();
    },
  });
  assert.equal(clock.time, 2_700_000);
  assert.equal(
    sends(google, 's'),
    1,
    'The due request never reaches the transport.',
  );
  assert.deepEqual([...result.failed.keys()].sort(), ['q', 's']);
  const q = result.failed.get('q');
  assert.equal(q.kind, 'quota');
  assert.equal(q.reason, QUOTA_TIME_LIMIT_REASON);
  assert.deepEqual(q.attempts, { quota: 0, transient: 0 });
  const s = result.failed.get('s');
  assert.equal(s.kind, 'quota');
  assert.equal(s.reason, QUOTA_TIME_LIMIT_REASON);
  assert.deepEqual(s.attempts, { quota: 1, transient: 0 });
});

test('without quotaTimeLimitMs a held send hook keeps the legacy round and Content-ID order', async () => {
  const google = fakeGoogle(perKey({ a: [ok('a')], b: [ok('b')] }));
  let releaseA;
  const aGate = new Promise((resolve) => {
    releaseA = resolve;
  });
  let held = false;
  const { batch } = setup(() => 0);
  const rounds = [];
  const completed = [];
  const result = await batch.execute({
    ...call(google, things('a', 'b'), { batchSize: 1, maxInFlight: 2 }),
    // The first send still waits in its caller hook while the second one answers.
    onSend: async (ids) => {
      if (!held && ids.includes('a')) {
        held = true;
        await aGate;
      }
    },
    onResponse: (event) => {
      if (event.outcome.kind === 'success') completed.push(event.id);
    },
    onBatch: (event) => {
      rounds.push(event.round);
      if (rounds.length === 1) releaseA();
    },
  });
  assert.deepEqual(completed, ['b', 'a'], 'The held send answers last.');
  assert.deepEqual(
    rounds,
    [2, 1],
    'The held send keeps the round number it allocated first.',
  );
  assert.deepEqual(
    google.sent.map((round) => round.map((part) => [part.key, part.contentId])),
    [[['b', 'cc-2']], [['a', 'cc-1']]],
    'The held send keeps the Content-ID it allocated first.',
  );
  assert.deepEqual(result.succeeded.get('a'), [{ name: 'a' }]);
  assert.deepEqual(result.succeeded.get('b'), [{ name: 'b' }]);
  assert.equal(sends(google, 'a'), 1);
  assert.equal(sends(google, 'b'), 1);
});

test('S4-W5: quotaPartsLast keeps a success and a missing part behind the last quota part', async () => {
  for (const quotaPartsLast of [true, undefined]) {
    // The double answers its parts in reverse order: `q`, then `s`, and no part of `m`. The hint
    // of `q` is longer than the limit, so this one answer ends the call.
    const google = fakeGoogle(
      perKey({ s: [ok('s')], m: [null], q: [quota(2)] }),
    );
    const { batch } = setup(() => 0);
    const { succeeded, failed } = await batch.execute(
      call(google, things('s', 'm', 'q'), {
        quotaTimeLimitMs: 1_000,
        quotaPartsLast,
      }),
    );
    assert.equal(google.sent.length, 1);
    assert.deepEqual([...succeeded.keys()], quotaPartsLast ? ['s'] : []);
    assert.deepEqual(failed.get('q').attempts, { quota: 0, transient: 0 });
    // The transient attempt tells the caller that no answer refused `m`.
    assert.deepEqual(failed.get('m').attempts, {
      quota: 0,
      transient: quotaPartsLast ? 1 : 0,
    });
    for (const { kind, reason } of failed.values())
      assert.deepEqual([kind, reason], ['quota', QUOTA_TIME_LIMIT_REASON]);
  }
});
