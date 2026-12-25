/**
 * Unit tests of the repeated live check.
 * The fake Directory of `user-account-fixture.mjs` answers every request, so each test runs
 * without network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT,
  CLIENT_ID,
  FIRST_UNIT,
  FORBIDDEN_FIELDS,
  SUBJECT,
  TEST_USER,
  assertRestored,
  runAgainstFake,
  runCommand,
  stoppedRuns,
  target,
} from './user-account-fixture.mjs';

const { CATEGORY, SCOPES, UNKNOWN_UNIT, main, requireRequest, stopOnSignals } =
  await import('./user-account-live.mjs');
const { SERIES, repeatCheck, runRepeat, tablesOf, usage } = await import(
  './user-write-repeat-live.mjs'
);

const run = (t, options) => runAgainstFake(t, runRepeat, options);
const on = { suspended: true };
const off = { suspended: false };
const value = (One) => ({ customSchemas: { [CATEGORY]: { One } } });
/** The number of the first write of each series. Write 1 inserts the category. */
const FIRST_WRITE = { A: 2, B: 82, C: 202, D: 242, E: 282, F: 322 };

const cycleOf = (evidence, name, number) =>
  evidence.series[name].cycles[number - 1].writes;
/** The table row of a series without a late case and without an unclear write. */
const normal = (count, time) => ({
  count,
  notShownIn60Seconds: 0,
  shownLaterWithoutNewRequest: 0,
  unclear: 0,
  medianSeconds: time,
  p95Seconds: time,
  longestSeconds: time,
});

test('a complete run sends the cycles of the six series in order and restores the user', async (t) => {
  const result = await run(t, { lagMs: 1500 });
  const { evidence, written, directory } = result;
  assert.equal(evidence.outcome, 'completed');
  assert.equal(evidence.status, 'passed');
  assertRestored(result, 'complete run');

  const times = (count, cycle) =>
    Array.from({ length: count }, (_, index) => cycle(index + 1)).flat();
  const patch = (data) => ['PATCH', data];
  assert.deepEqual(
    directory.writes.slice(1).map(({ method, data }) => [method, data]),
    [
      ...times(40, () => [patch(on), patch(off)]),
      ...times(40, () => [patch(on), patch(on), patch(off)]),
      ...times(20, () => [patch(on), patch(off)]),
      ...times(20, () => [
        patch({ orgUnitPath: '/' }),
        patch({ orgUnitPath: FIRST_UNIT }),
      ]),
      ...times(20, (number) => [
        patch(value(`value ${number}`)),
        patch(value(`other value ${number}`)),
      ]),
      ...times(5, () => [['PUT', { ...on, orgUnitPath: UNKNOWN_UNIT }]]),
      patch(off),
      patch({ orgUnitPath: FIRST_UNIT }),
      ['PUT', { customSchemas: { [CATEGORY]: { One: null, Two: null } } }],
      ['DELETE', undefined],
    ],
  );
  assert.equal(directory.mostOpen(), 1, 'one request at a time');

  // Each request passes the guard of the first script and carries the one scope of its resource.
  for (const call of directory.calls) {
    requireRequest(call, target);
    const scope = call.path.endsWith('/orgunits')
      ? SCOPES.units
      : call.path.includes('/schemas')
        ? SCOPES.schemas
        : SCOPES.user;
    assert.equal(call.scope, scope, `${call.method} ${call.path}`);
    for (const name of FORBIDDEN_FIELDS)
      assert.ok(!JSON.stringify(call.data ?? {}).includes(name));
  }

  for (const [name, { count }] of Object.entries(SERIES)) {
    const { planned, endedBy, cycles } = evidence.series[name];
    assert.deepEqual([planned, endedBy], [count, 'count'], name);
    assert.equal(cycles.length, count, name);
  }
  // With a lag of 1.5 seconds, the third read is the first one that shows a change.
  assert.deepEqual(evidence.tables.A, {
    all: normal(80, 2),
    suspend: normal(40, 2),
    reactivate: normal(40, 2),
  });
  // The second Suspend has no read, so the table does not count it.
  assert.deepEqual(evidence.tables.B, {
    all: normal(80, 2),
    suspend: normal(40, 2),
    'suspend again': normal(0, null),
    reactivate: normal(40, 2),
  });
  // The first two reads of a cycle show the active user from before it, so this time is no proof.
  assert.deepEqual(evidence.tables.C.all, normal(20, 0));
  // Each cycle of series C is read until second 60.
  for (const { writes } of evidence.series.C.cycles)
    assert.equal(writes[1].goodReads, 61);
  assert.deepEqual(evidence.tables.D.all, normal(40, 2));
  assert.deepEqual(evidence.tables.E.all, normal(40, 2));
  assert.deepEqual(evidence.tables.F, {
    count: 5,
    readsWithChange: 0,
    readsWithOtherEtag: 0,
    goodReads: 5 * 91,
    failedReads: 0,
    shortestReadSeconds: 90,
  });

  assert.deepEqual(cycleOf(evidence, 'B', 1), [
    {
      write: 'suspend',
      httpStatus: 200,
      errorReason: null,
      answerHolds: true,
      answerEtagChanged: true,
      firstShownAfterSeconds: 2,
      shownAfterSeconds: 2,
      oldStateUntilSeconds: 1,
      goodReads: 3,
      failedReads: 0,
      readsBack: 0,
      lastReadEtag: 'different',
    },
    {
      write: 'suspend again',
      httpStatus: 200,
      errorReason: null,
      answerHolds: true,
      answerEtagChanged: false,
    },
    {
      write: 'reactivate',
      httpStatus: 200,
      errorReason: null,
      answerHolds: true,
      answerEtagChanged: true,
      firstShownAfterSeconds: 2,
      shownAfterSeconds: 2,
      oldStateUntilSeconds: 1,
      // The last write of a cycle is read for 10 more seconds.
      goodReads: 13,
      failedReads: 0,
      readsBack: 0,
      lastReadEtag: 'different',
    },
  ]);

  assert.deepEqual(written, evidence);
  const text = JSON.stringify(written);
  for (const part of [
    'real-',
    'Real',
    CLIENT_ID,
    ACCOUNT.customerId,
    'sandbox',
  ])
    assert.ok(!text.includes(part), `the evidence holds no ${part}`);
  assert.ok(!text.includes('etag-'), 'the evidence holds no etag');
});

test('each stop comes before the first write of a series', async (t) => {
  for (const [reason, options] of stoppedRuns()) {
    const { evidence, directory, warnings } = await run(t, options);
    assert.equal(evidence.outcome, reason);
    assert.equal(evidence.status, 'stopped', reason);
    assert.equal(evidence.restored, null, reason);
    assert.deepEqual(directory.writes, [], reason);
    assert.deepEqual(warnings, [], reason);
  }
});

test('a body that the guard refuses never leaves a series, and the restore runs', async (t) => {
  const bodies = [
    ...FORBIDDEN_FIELDS.map((name) => ({ ...on, [name]: 'x' })),
    { customSchemas: { CcOther: { One: 'x' } } },
    { customSchemas: { [CATEGORY]: { Other: 'x' } } },
    {},
  ];
  for (const [name, refused] of [
    ['A', false],
    ['F', true],
  ])
    for (const data of bodies) {
      const cycle = t.mock.method(SERIES[name], 'cycle', () => [
        { write: 'broken', data, refused },
      ]);
      const result = await run(t);
      cycle.mock.restore();
      const label = `${name} ${JSON.stringify(data)}`;
      assert.equal(result.evidence.outcome, 'request-refused', label);
      assertRestored(result, label);
      const { writes } = result.directory;
      assert.ok(
        writes.every(
          (call) => JSON.stringify(call.data) !== JSON.stringify(data),
        ),
        label,
      );
    }
});

test('series C finds a lost Reactivate behind the copy from before the cycle', async (t) => {
  // The reads show the first Suspend after 40 seconds, and Google never stores the Reactivate.
  // Until then each read shows the active user from before the cycle.
  const result = await run(t, {
    delayMs: (number) => (number === FIRST_WRITE.C ? 40_000 : 0),
    fault: (number) => number === FIRST_WRITE.C + 1 && 'ignored',
  });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'old copy');
  const [, entry] = cycleOf(result.evidence, 'C', 1);
  assert.equal(entry.answerHolds, true);
  assert.equal(entry.firstShownAfterSeconds, 0);
  assert.equal(entry.shownAfterSeconds, null);
  assert.equal(entry.oldStateUntilSeconds, 360);
  // The reads at second 40 to 60, and 30 later ones.
  assert.equal(entry.readsBack, 51);
  assert.equal(entry.secondRequest.shownAfterSeconds, 0);
  assert.equal(result.evidence.tables.C.all.notShownIn60Seconds, 1);
});

test('a state that shows late has no second request', async (t) => {
  // Write 3 is the first Reactivate. Its state shows after 100 seconds.
  const result = await run(t, {
    delayMs: (number) => (number === 3 ? 100_000 : 0),
  });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'late');
  const [, entry] = cycleOf(result.evidence, 'A', 1);
  assert.equal(entry.answerHolds, true);
  assert.equal(entry.firstShownAfterSeconds, 100);
  assert.equal(entry.shownAfterSeconds, 100);
  assert.equal(entry.oldStateUntilSeconds, 90);
  // 61 reads in 60 seconds, then the reads at 70 to 100 seconds, and one for the hold.
  assert.equal(entry.goodReads, 66);
  assert.equal(entry.secondRequest, undefined);
  assert.deepEqual(result.directory.writes[3].data, on);
  const { all, reactivate } = result.evidence.tables.A;
  assert.deepEqual(reactivate, {
    ...normal(40, 0),
    count: 40,
    notShownIn60Seconds: 1,
    shownLaterWithoutNewRequest: 1,
  });
  assert.equal(all.count, 80);
  assert.equal(all.notShownIn60Seconds, 1);
});

test('a state that never shows gets the same request once, after 6 minutes of reads', async (t) => {
  // Google confirms write 3 and does not store it.
  const result = await run(t, {
    sameEtag: true,
    fault: (number) => number === 3 && 'ignored',
  });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'lost');
  const [, entry] = cycleOf(result.evidence, 'A', 1);
  assert.equal(entry.httpStatus, 200);
  assert.equal(entry.answerHolds, true);
  assert.equal(entry.shownAfterSeconds, null);
  assert.equal(entry.oldStateUntilSeconds, 360);
  assert.equal(entry.goodReads, 91);
  assert.equal(entry.lastReadEtag, 'different');
  assert.equal(entry.secondRequest.httpStatus, 200);
  assert.equal(entry.secondRequest.shownAfterSeconds, 0);
  assert.equal(entry.secondRequest.lastReadEtag, 'equal');

  const { calls, writes } = result.directory;
  assert.deepEqual([writes[2].data, writes[3].data], [off, off]);
  assert.equal(writes[3].now - writes[2].now, 360_000);
  const between = calls.slice(
    calls.indexOf(writes[2]) + 1,
    calls.indexOf(writes[3]),
  );
  assert.ok(between.every((call) => call.method === 'GET'));
  assert.deepEqual(
    between.slice(1).map((call, index) => call.now - between[index].now),
    [...Array(60).fill(1000), ...Array(30).fill(10_000)],
  );
  const { reactivate } = result.evidence.tables.A;
  assert.equal(reactivate.count, 40);
  assert.equal(reactivate.notShownIn60Seconds, 1);
  assert.equal(reactivate.shownLaterWithoutNewRequest, 0);
  // The next cycle starts from the first state.
  assert.deepEqual(writes[4].data, on);
});

test('a second request that does not show ends the run', async (t) => {
  const result = await run(t, {
    fault: (number) => [84, 85].includes(number) && 'ignored',
  });
  assert.equal(result.evidence.outcome, 'B-1-reactivate-not-shown');
  assert.equal(result.evidence.status, 'failed');
  assertRestored(result, 'not shown');
  assert.equal(result.directory.writes.length, 85 + 3);
});

test('three late cases end their series, and the next series runs', async (t) => {
  // Each write of the first two cycles of a series is late.
  for (const name of ['A', 'D']) {
    const first = FIRST_WRITE[name];
    const result = await run(t, {
      delayMs: (number) => (number >= first && number < first + 4 ? 70_000 : 0),
    });
    const { series, tables, status } = result.evidence;
    assert.equal(status, 'passed', name);
    assertRestored(result, name);
    assert.equal(series[name].endedBy, 'three late cases');
    // The cycle of the third case runs to its end, so the user has the first state again.
    assert.equal(series[name].cycles.length, 2);
    assert.equal(tables[name].all.notShownIn60Seconds, 4);
    assert.equal(tables[name].all.medianSeconds, null);
    for (const [other, { endedBy }] of Object.entries(series))
      if (other !== name) assert.equal(endedBy, 'count', other);
  }
  // Exactly three cases end it, and two do not.
  for (const [late, endedBy, cycles] of [
    [[2, 3, 4], 'three late cases', 2],
    [[2, 3], 'count', 40],
  ]) {
    const { evidence } = await run(t, {
      delayMs: (number) => (late.includes(number) ? 70_000 : 0),
    });
    assert.equal(evidence.series.A.endedBy, endedBy);
    assert.equal(evidence.series.A.cycles.length, cycles);
  }
});

test('a failed read never counts as a state that does not show', async (t) => {
  // After write 2 the reads fail from second 1 to second 85. The state shows after 1.5 seconds.
  let since;
  const during = (from, to) => ({
    lagMs: 1500,
    onWrite: (number, call) => number === 2 && (since = call.now),
    readFault: (call, written, now) =>
      written === 2 && now - since >= from && now - since <= to && 503,
  });
  const gap = await run(t, during(1000, 85_000));
  assert.equal(gap.evidence.status, 'passed');
  const [entry] = cycleOf(gap.evidence, 'A', 1);
  assert.equal(entry.shownAfterSeconds, 90);
  assert.equal(entry.oldStateUntilSeconds, 0);
  assert.equal(entry.goodReads, 2);
  assert.equal(entry.failedReads, 62);
  assert.deepEqual(gap.evidence.tables.A.suspend, {
    ...normal(40, 2),
    unclear: 1,
  });

  // A failed read keeps the hold, and the watch ends with a good read only.
  let last;
  const held = await run(t, {
    onWrite: (number, call) => number === 3 && (last = call.now),
    readFault: (call, written, now) =>
      written === 3 && [4000, 10_000].includes(now - last) && 503,
  });
  const [, kept] = cycleOf(held.evidence, 'A', 1);
  assert.equal(kept.shownAfterSeconds, 0);
  assert.deepEqual([kept.goodReads, kept.failedReads], [10, 2]);

  // Without a good read at the end, the run ends and restores.
  const silent = await run(t, during(1000, Infinity));
  assert.equal(silent.evidence.outcome, 'A-1-suspend-without-read');
  assert.equal(silent.evidence.tables.A.all.notShownIn60Seconds, 0);
  assertRestored(silent, 'no read');
  assert.equal(silent.directory.writes[2].now - since, 420_000);
  // No read at all has no relation to the answer.
  const none = await run(t, during(0, Infinity));
  assert.equal(none.evidence.outcome, 'A-1-suspend-without-read');
  const [unread] = cycleOf(none.evidence, 'A', 1);
  assert.deepEqual([unread.goodReads, unread.lastReadEtag], [0, null]);
});

test('a read that goes back to the old state is counted, and the hold starts again', async (t) => {
  let since;
  const { evidence } = await run(t, {
    onWrite: (number, call) => number === 3 && (since = call.now),
    view: (user, written, now) =>
      written === 3 && [3000, 5000].includes(now - since)
        ? { ...user, ...on }
        : user,
  });
  const [, entry] = cycleOf(evidence, 'A', 1);
  assert.equal(entry.firstShownAfterSeconds, 0);
  assert.equal(entry.shownAfterSeconds, 6);
  assert.equal(entry.oldStateUntilSeconds, 5);
  assert.equal(entry.readsBack, 2);
  assert.equal(entry.goodReads, 17);
});

test('a 403, a 412, and a 429 end the run at a write and at a read', async (t) => {
  for (const status of [403, 412, 429]) {
    const atWrite = await run(t, {
      // An error can name the user. The evidence never does.
      reason: `quota of ${TEST_USER}`,
      fault: (number) => number === FIRST_WRITE.C && status,
    });
    assert.equal(atWrite.evidence.outcome, `http-${status}`);
    assert.deepEqual(atWrite.written.stoppedBy, {
      at: 'C-1-suspend',
      request: 'write',
      httpStatus: status,
      errorReason: 'quota of test-user@example.org',
    });
    assertRestored(atWrite, `write ${status}`);
    // The next write is the first call of the restore.
    assert.equal(cycleOf(atWrite.evidence, 'C', 1)[0].httpStatus, status);
    assert.deepEqual(atWrite.directory.writes[FIRST_WRITE.C].data, off);
    assert.equal(atWrite.directory.writes.length, FIRST_WRITE.C + 3);

    const atUpdate = await run(t, {
      fault: (number) => number === FIRST_WRITE.F && status,
    });
    assert.equal(atUpdate.evidence.outcome, `http-${status}`);
    assert.equal(atUpdate.evidence.stoppedBy.at, 'F-1-refused update');
    assertRestored(atUpdate, `update ${status}`);

    for (const name of ['A', 'F']) {
      let failed = 0;
      const atRead = await run(t, {
        readFault: (call, written) =>
          written === FIRST_WRITE[name] && (failed += 1) === 1 && status,
      });
      assert.equal(atRead.evidence.outcome, `http-${status}`, name);
      assert.equal(atRead.evidence.stoppedBy.request, 'read');
      assertRestored(atRead, `read ${name} ${status}`);
    }
  }
});

test('a stop in each series restores the user', async (t) => {
  for (const [name, first] of Object.entries(FIRST_WRITE)) {
    const items = SERIES[name].cycle({ first: ACCOUNT, other: '/' }, 1);
    for (const [index, item] of items.entries()) {
      const at = first + index;
      for (const fault of ['lost', 'late', 'dropped', 'thrown', 500]) {
        const label = `${name}-1-${item.write}: ${fault}`;
        const result = await run(t, {
          lagMs: 2000,
          lateMs: 90_000,
          fault: (number) => number === at && fault,
        });
        assert.equal(
          result.evidence.outcome,
          `${name}-1-${item.write}-${item.refused ? 'not-refused' : 'without-answer'}`,
        );
        assert.equal(result.evidence.status, 'failed', label);
        assertRestored(result, label);
      }

      const events = new EventEmitter();
      const stopped = await run(t, {
        onWrite: (number) => number === at && events.emit('SIGTERM'),
        run: { stopSignal: stopOnSignals(events) },
      });
      assert.equal(stopped.evidence.outcome, 'stop-SIGTERM');
      assertRestored(stopped, `${name}-1-${item.write}: signal`);
      assert.deepEqual(stopped.directory.writes[at].data, off);
    }

    let written = 0;
    let thrown = false;
    const broken = await run(t, {
      onWrite: (number) => (written = number),
      onSleep: () => {
        if (thrown || written < first) return;
        thrown = true;
        throw new TypeError('broken wait');
      },
    });
    assert.equal(broken.evidence.outcome, 'TypeError', name);
    assertRestored(broken, `${name}: thrown error`);
  }
});

test('another refusal of a change ends the run', async (t) => {
  const result = await run(t, { fault: (number) => number === 2 && 400 });
  assert.equal(result.evidence.outcome, 'A-1-suspend-refused');
  assertRestored(result, 'refused');
});

test('a change that Google keeps from a refused update is counted and reversed', async (t) => {
  const result = await run(t, { keepsStatus: true, lagMs: 1500 });
  assert.equal(result.evidence.outcome, 'F-1-refused update-changed');
  assertRestored(result, 'kept status');
  assert.deepEqual(result.evidence.tables.F, {
    count: 1,
    readsWithChange: 89,
    readsWithOtherEtag: 0,
    goodReads: 91,
    failedReads: 0,
    shortestReadSeconds: 90,
  });
});

test('a change of one kept field alone after a refused update ends the run', async (t) => {
  for (const change of [
    { suspended: true },
    { suspensionReason: 'ADMIN' },
    { orgUnitPath: '/' },
    { customSchemas: { [CATEGORY]: { One: 'x' } } },
  ]) {
    const result = await run(t, {
      view: (user, written) =>
        written === FIRST_WRITE.F ? { ...user, ...change } : user,
    });
    const [name] = Object.keys(change);
    assert.equal(result.evidence.outcome, 'F-1-refused update-changed', name);
    assertRestored(result, name);
  }
});

test('the run starts no cycle of the series A to E after 75 minutes', async (t) => {
  // Each state shows after 55 seconds, and the hold ends at second 70. A cycle of series A then
  // lasts 125 seconds, and 36 cycles start in 75 minutes.
  const result = await run(t, {
    delayMs: (number) => (number < 82 ? 55_000 : 0),
  });
  const { series, status, durationMs } = result.evidence;
  assert.equal(status, 'passed');
  assertRestored(result, 'time limit');
  assert.equal(series.A.endedBy, 'time limit');
  assert.equal(series.A.cycles.length, 36);
  for (const name of ['B', 'C', 'D', 'E'])
    assert.deepEqual(
      [series[name].endedBy, series[name].cycles],
      ['time limit', []],
    );
  assert.equal(series.F.endedBy, 'count');
  assert.ok(durationMs < 2 * 60 * 60_000);
});

/** Clients with a token that ends after `lifeMs`. The first `failures` renewals fail. */
const expiringClients = (lifeMs, failures = 0) => {
  let renewals = 0;
  return ({ request, clock }) => ({
    clientFor: async (scope) => {
      const since = clock();
      if (since > 0 && (renewals += 1) <= failures)
        throw new Error('credential-rejected');
      return {
        request: async (call) => {
          if (clock() - since < lifeMs) return await request(scope, call);
          throw Object.assign(new Error('expired'), {
            response: { status: 401, data: {} },
          });
        },
      };
    },
  });
};

test('a client renews its token, and a failed renewal keeps the client', async (t) => {
  // The first renewal of each of the three clients fails.
  const result = await run(t, {
    delayMs: (number) => (number < 82 ? 55_000 : 0),
    run: expiringClients(3_600_000, 3),
  });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'renewed');
  // The run lasts longer than one token.
  assert.ok(result.evidence.durationMs > 3_600_000);
  const failed = result.evidence.series.A.cycles
    .flatMap(({ writes }) => writes)
    .filter((entry) => entry.failedReads > 0);
  assert.deepEqual(failed, []);
});

test('the restore renews a client that ended in the last cycle', async (t) => {
  // Cycle 14 starts at minute 28, before the renewal. Its second write never shows, and the token
  // ends at minute 40, in the reads after the second request.
  const result = await run(t, {
    delayMs: (number) => (number < 29 ? 55_000 : 0),
    fault: (number) => [29, 30].includes(number) && 'ignored',
    run: expiringClients(2_400_000),
  });
  assert.equal(result.evidence.outcome, 'A-14-reactivate-without-read');
  assertRestored(result, 'renewed in the restore');
  assert.equal(result.evidence.cleanup[0].httpStatus, 200);
});

test('the evidence of each complete cycle is in the file before the next cycle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-user-write-repeat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'evidence.json');
  const seen = [];
  await run(t, {
    run: { output },
    onWrite: (number) => {
      if ([4, 6, 84].includes(number))
        seen.push(JSON.parse(readFileSync(output, 'utf8')));
    },
  });
  assert.deepEqual(
    seen.map(({ status, series }) => [status, series.A.cycles.length]),
    [
      ['unfinished', 1],
      ['unfinished', 2],
      ['unfinished', 40],
    ],
  );
  assert.equal(seen[1].tables.A.all.count, 4);
  assert.ok(!JSON.stringify(seen).includes('Real'));
});

test('a domain with one unit has no series D', async (t) => {
  const result = await run(t, { units: [FIRST_UNIT] });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'one unit');
  assert.equal(result.evidence.series.D.endedBy, 'one unit');
  assert.deepEqual(result.evidence.series.D.cycles, []);
});

test('a table counts the confirmed writes with reads and takes observed times', () => {
  const entry = (shownAfterSeconds, more = {}) => ({
    write: 'suspend',
    answerHolds: true,
    goodReads: 1,
    oldStateUntilSeconds: null,
    shownAfterSeconds,
    ...more,
  });
  const writes = [
    ...Array.from({ length: 20 }, (_, index) => entry(20 - index)),
    entry(60),
    entry(61, { oldStateUntilSeconds: 60 }),
    entry(null, { oldStateUntilSeconds: 360 }),
    entry(80, { oldStateUntilSeconds: 59 }),
    entry(null, { oldStateUntilSeconds: 3 }),
    // Not confirmed, and without a read.
    entry(1, { answerHolds: false }),
    { write: 'suspend', answerHolds: true },
  ];
  const { A } = tablesOf({
    A: {
      cycles: [
        { cycle: 1, writes: writes.slice(0, 9) },
        { writes: writes.slice(9) },
      ],
    },
  });
  assert.deepEqual(A.all, {
    count: 25,
    notShownIn60Seconds: 2,
    shownLaterWithoutNewRequest: 1,
    unclear: 2,
    medianSeconds: 11,
    p95Seconds: 20,
    longestSeconds: 60,
  });
});

test('the command line shares the usage, the stop signal, and the exit code', async (t) => {
  const passed = await runCommand(t, main, repeatCheck);
  assert.equal(passed.exitCode, undefined);
  assert.equal(passed.printed.status, 'passed');
  assert.equal(passed.printed.tables.A.all.count, 80);
  const stopped = await runCommand(t, main, repeatCheck, {
    onWrite: (number) => number === 3 && process.kill(process.pid, 'SIGTERM'),
  });
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.printed.outcome, 'stop-SIGTERM');
  assert.equal(stopped.directory.state().user.suspended, false);

  const dir = await mkdtemp(join(tmpdir(), 'cc-user-write-repeat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.json');
  await writeFile(keyFile, 'KEYTEXT is not JSON');
  const register = '../../libs/application-contracts/test-register.mjs';
  const script = (...values) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        new URL(register, import.meta.url).href,
        fileURLToPath(new URL('./user-write-repeat-live.mjs', import.meta.url)),
        ...values,
      ],
      { encoding: 'utf8', cwd: dir },
    );
  const bare = script(keyFile, SUBJECT, CLIENT_ID);
  assert.equal(bare.status, 2);
  assert.ok(bare.stderr.includes(usage));
  assert.match(usage, /user-write-repeat-live\.mjs/);
  const broken = script(keyFile, SUBJECT, CLIENT_ID, TEST_USER);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /The check failed: SyntaxError/);
  assert.ok(!`${broken.stdout}${broken.stderr}`.includes('KEYTEXT'));
});
