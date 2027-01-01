import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JWT } from 'google-auth-library';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  accountDirectory,
  accountItem,
  googleError,
  holdReads,
  protectionRow,
  startAccountRun,
} from './user-account-job.fixture.mjs';
import { readBackTests, untimed } from './user-write-read-back.fixture.mjs';

/**
 * The account job type (Users S4). Each test runs the production frame, job type, and Google user
 * writer against the directory double, so a request counts on the Google side.
 */

readBackTests('account', batchDouble);

const customerId = 'C0123456';
const statusMask = 'suspended,suspensionReason,orgUnitPath';
/** The four actions that write a field, with the body and the state that Google stores. */
const sentActions = {
  suspend: {
    body: { suspended: true },
    observed: { suspended: true, suspensionReason: 'ABUSE' },
  },
  reactivate: {
    body: { suspended: false },
    observed: { suspended: false, suspensionReason: null },
  },
  'move-org-unit': {
    body: { orgUnitPath: '/Schools/B' },
    observed: {
      suspended: false,
      suspensionReason: null,
      orgUnitPath: '/Schools/B',
    },
  },
  'require-password-change': {
    body: { changePasswordAtNextLogin: true },
    observed: { changePasswordAtNextLogin: true },
    mask: 'changePasswordAtNextLogin',
  },
};
/** The three actions that change a cached column. */
const cachedActions = Object.keys(sentActions).slice(0, 3);

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-user-account-job-types-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

/** A directory whose users do not hold the new state of the action yet. */
function directoryFor(action, userIds = ['u1'], hooks = {}) {
  const directory = accountDirectory(batchDouble, userIds, hooks);
  if (action === 'reactivate')
    for (const user of directory.users.values())
      Object.assign(user, { suspended: true, suspensionReason: 'ADMIN' });
  return directory;
}
const start = ({
  action = 'suspend',
  userIds = ['u1'],
  directory = directoryFor(action, userIds),
  ...options
} = {}) =>
  startAccountRun(location, { action, userIds, directory, ...options });
const keysOf = (parts) => parts.map((part) => part.key);
/** The user ID of each request that changes a user or its sessions, in order. */
const sentUsers = ({ directory }) => [
  ...keysOf(directory.patches()),
  ...directory.signOuts(),
];
/** One action of each set of steps: the four actions with a field, and Sign out. */
const eachSet = ['suspend', 'sign-out'];
/** The user IDs that each protection read asked for. */
const protectionReads = (run) =>
  run.database
    .valuesOf('user_protection')
    .map((values) => JSON.parse(values[2]).map(({ userId }) => userId));
const cacheCalls = (run) =>
  run.database
    .valuesOf('apply_user_account_job_values')
    .map((values) => JSON.parse(values[3]));
const unavailable = { message: 'job-step-unavailable' };

test('each action sends its one field and records the new state that Google showed', async () => {
  for (const [action, { body, observed }] of Object.entries(sentActions)) {
    const directory = directoryFor(action, ['u1', 'u2']);
    // Another administrator changed both users after the preview. The state of Google decides.
    for (const user of directory.users.values()) {
      user.orgUnitPath = '/Schools/Other';
      if (action === 'suspend') user.suspensionReason = 'ABUSE';
    }
    const run = await start({ action, userIds: ['u1', 'u2'], directory });
    // The cache already holds the new state of the second user.
    run.state.cacheAnswer = () => ({ applied: 2, changed: ['u1'] });
    assert.deepEqual(
      await run.complete(),
      { status: 'completed', successCount: 2, failureCount: 0 },
      action,
    );
    assert.deepEqual(
      directory
        .patches()
        .map(({ path, query, body }) => ({ path, query, body })),
      ['u1', 'u2'].map((userId) => ({
        path: `/admin/directory/v1/users/${userId}`,
        query: {},
        body,
      })),
      action,
    );
    // The answer proves the password flag alone, so that action has no read and no wait.
    const cached = cachedActions.includes(action);
    assert.deepEqual(
      keysOf(directory.reads()),
      cached ? ['u1', 'u2'] : [],
      action,
    );
    assert.deepEqual(run.sleeps, cached ? [40_000] : [], action);
    const expected = cached
      ? { orgUnitPath: '/Schools/Other', ...observed }
      : observed;
    const { u1 } = await run.entries();
    const { observedAt, ...entry } = u1;
    assert.ok(Number.isFinite(Date.parse(observedAt)));
    assert.deepEqual(
      entry,
      {
        outcome: 'succeeded',
        googleStatus: 200,
        verifiedBy: cached ? 'read-back' : 'write-response',
        observed: expected,
      },
      action,
    );
    if (!cached) {
      assert.deepEqual(cacheCalls(run), [], 'no cached column changes');
      assert.deepEqual(run.events, [], 'no event names an unchanged user');
      continue;
    }
    assert.deepEqual(cacheCalls(run), [
      ['u1', 'u2'].map((userId) => ({ userId, observedAt, ...expected })),
    ]);
    assert.deepEqual(run.events, [
      { key: `cc:query-gen:user:${customerId}` },
      {
        channel: `cc:entity-events:${customerId}`,
        event: {
          type: 'entity-batch',
          jobId: run.jobId,
          entityType: 'user',
          batch: 0,
          batchCount: 1,
          ids: ['u1'],
          removedIds: [],
        },
      },
    ]);
  }
});

test('each action settles a lost write answer from its masked read-back', async () => {
  for (const [action, { body, observed, mask }] of Object.entries(
    sentActions,
  )) {
    // Google stores the change, and its answer never arrives.
    const directory = directoryFor(action, ['u1'], {
      answer: (part, serve) => {
        const reply = serve();
        return part.method === 'PATCH' ? null : reply;
      },
    });
    const run = await start({ action, directory });
    if (action === 'suspend')
      directory.users.get('u1').suspensionReason = 'ABUSE';
    await run.step('updateApiData');
    assert.equal((await run.entries('updateApiData')).u1.error, 'unknown');
    await run.readBack();
    assert.deepEqual(run.sleeps, [40_000], action);
    assert.deepEqual(
      directory.patches().map((part) => part.body),
      [body],
    );
    assert.deepEqual(
      directory.reads().map(({ path, query }) => ({ path, query })),
      [
        {
          path: '/admin/directory/v1/users/u1',
          query: { fields: mask ?? statusMask },
        },
      ],
      action,
    );
    const { u1 } = await run.entries();
    assert.equal(u1.outcome, 'succeeded', action);
    assert.equal(u1.verifiedBy, 'read-back');
    const state = mask ? observed : { orgUnitPath: '/Schools/A', ...observed };
    assert.deepEqual(u1.observed, state);
    assert.deepEqual(
      cacheCalls(run),
      mask ? [] : [[{ userId: 'u1', observedAt: u1.observedAt, ...state }]],
    );
    assert.equal((await run.finalize()).status, 'completed');
  }
});

test('three read-backs that differ leave a user Unknown for each action', async () => {
  for (const action of Object.keys(sentActions)) {
    // Neither the request nor its answer arrives, so Google keeps the old state.
    const directory = directoryFor(action, ['u1'], {
      answer: (part, serve) => (part.method === 'PATCH' ? null : serve()),
    });
    const run = await start({ action, directory });
    const { status } = await run.complete();
    assert.deepEqual(
      untimed((await run.entries()).u1),
      {
        outcome: 'unknown',
        error: 'unknown',
        fallback: 'network-failure',
        googleReason: 'missing-part',
        reason: 'value-differs',
        verifiedBy: 'read-back',
      },
      action,
    );
    assert.equal(status, 'needs-review', action);
    assert.equal(run.database.execution.failure, 'network-failure');
    assert.deepEqual(run.sleeps, [40_000, 20_000, 30_000], action);
    assert.equal(directory.reads().length, 3);
    assert.equal(directory.patches().length, 1);
    assert.deepEqual(cacheCalls(run), []);
    assert.deepEqual(run.events, []);
  }
});

test('a write answer that proves nothing is Unknown and never Failed', async () => {
  const cases = [
    ['the ID of another user', 'suspend', { id: 'u2' }],
    ['the old suspended flag', 'suspend', { suspended: false }],
    ['the old suspended flag', 'reactivate', { suspended: true }],
    ['the old path', 'move-org-unit', { orgUnitPath: '/Schools/A' }],
    ['other letter case', 'move-org-unit', { orgUnitPath: '/schools/b' }],
    [
      'the old password flag',
      'require-password-change',
      { changePasswordAtNextLogin: false },
    ],
    [
      'no password flag',
      'require-password-change',
      { changePasswordAtNextLogin: undefined },
    ],
    ['no ID', 'suspend', { id: undefined }],
    ['no suspended flag', 'reactivate', { suspended: undefined }],
    ['no path', 'suspend', { orgUnitPath: undefined }],
  ];
  for (const [name, action, change] of cases) {
    const directory = directoryFor(action, ['u1'], {
      answer: (_part, serve) => {
        const reply = serve();
        return { ...reply, body: { ...reply.body, ...change } };
      },
    });
    const run = await start({ action, directory });
    await run.step('updateApiData');
    const { u1 } = await run.entries('updateApiData');
    assert.equal(u1.outcome, 'unknown', `${action}: ${name}`);
    assert.equal(u1.error, 'unknown', `${action}: ${name}`);
    assert.equal(u1.fallback, 'invalid-response', `${action}: ${name}`);
    assert.equal(Object.hasOwn(u1, 'observed'), false);
    assert.equal(directory.patches().length, 1);
  }
  // A body that is not a user.
  const directory = directoryFor('suspend', ['u1'], {
    answer: () => ({ status: 200, raw: 'not a user' }),
  });
  const run = await start({ directory });
  await run.step('updateApiData');
  const { u1 } = await run.entries('updateApiData');
  assert.deepEqual([u1.error, u1.fallback], ['unknown', 'invalid-response']);
  assert.equal(JSON.stringify(u1).includes('not a user'), false);
});

test('S4-W4: Require password change waits for a read only when its answer does not match', async () => {
  const answers = {
    'a matching answer': [{}, [], 'write-response'],
    'the ID of another user': [{ id: 'u2' }, [40_000], 'read-back'],
    'the old flag': [
      { changePasswordAtNextLogin: false },
      [40_000],
      'read-back',
    ],
  };
  for (const [name, [change, sleeps, verifiedBy]] of Object.entries(answers)) {
    const directory = directoryFor('require-password-change', ['u1'], {
      answer: (part, serve) => {
        const reply = serve();
        return part.method === 'PATCH'
          ? { ...reply, body: { ...reply.body, ...change } }
          : reply;
      },
    });
    const run = await start({ action: 'require-password-change', directory });
    assert.equal((await run.complete()).status, 'completed', name);
    assert.deepEqual(run.sleeps, sleeps, name);
    assert.equal(directory.reads().length, sleeps.length, name);
    assert.equal((await run.entries()).u1.verifiedBy, verifiedBy, name);
    assert.equal(directory.patches().length, 1, name);
  }
});

test('a user that no read-back proves stays Unknown after three passes', async () => {
  const directory = directoryFor('suspend', ['u1'], {
    answer: (part, serve) => {
      serve();
      // The write answer is lost, and each read-back omits the masked fields.
      return part.method === 'PATCH' ? null : { status: 200, body: {} };
    },
  });
  const run = await start({ directory });
  assert.deepEqual(await run.complete(), {
    status: 'needs-review',
    successCount: 0,
    failureCount: 1,
  });
  const { u1 } = await run.entries();
  assert.deepEqual(
    [u1.error, u1.reason, u1.fallback],
    ['unknown', 'verification-failed', 'network-failure'],
  );
  assert.deepEqual(run.sleeps, [40_000, 20_000, 30_000]);
  assert.equal(directory.reads().length, 3);
  assert.equal(directory.patches().length, 1);
  assert.deepEqual(cacheCalls(run), []);
});

/** The connection of another account. It holds a credential, so only the outcome refuses a read. */
const otherConnection = (outcome = 'connection-changed') => ({
  outcome,
  generation: 8,
  credentialId: '66666666-6666-4666-8666-666666666666',
  envelope: { ciphertext: 'another envelope' },
  delegatedSubject: 'other@example.org',
});

test('a connection that changes before the read-back leaves a sent user Unknown', async () => {
  for (const outcome of ['connection-changed', 'execution-ended']) {
    // Google stores the change of `u1`, and its answer never arrives.
    const directory = directoryFor('suspend', ['u1', 'u2'], {
      answer: (part, serve) => {
        const reply = serve();
        return part.key === 'u1' ? null : reply;
      },
    });
    const run = await start({ userIds: ['u1', 'u2'], directory });
    await run.step('updateApiData');
    const sent = await run.entries('updateApiData');
    assert.deepEqual(
      [sent.u1.error, sent.u1.fallback, sent.u2.error, sent.u2.fallback],
      ['unknown', 'network-failure', 'unknown', 'invalid-response'],
    );
    const tokens = directory.tokens();
    run.state.connection = () => otherConnection(outcome);
    await run.readBack();
    assert.deepEqual(await run.entries(), sent, 'the recorded entries stay');
    assert.deepEqual(directory.reads(), [], outcome);
    assert.deepEqual(run.sleeps, [40_000], 'no later pass waits');
    assert.equal(directory.tokens(), tokens, 'no token of the new connection');
    assert.deepEqual(await run.finalize(), {
      status: 'needs-review',
      successCount: 0,
      failureCount: 2,
    });
    // Two different codes give the job the generic one.
    assert.equal(run.database.execution.failure, 'request-failed');
    assert.deepEqual(keysOf(directory.patches()), ['u1', 'u2']);
  }
});

test('a connection that changes between two read-back passes keeps what the first pass settled', async () => {
  // Both write answers are lost. The first pass proves `u1`, and its read of `u2` proves nothing.
  const directory = directoryFor('suspend', ['u1', 'u2'], {
    answer: (part, serve) => {
      const reply = serve();
      if (part.method === 'PATCH') return null;
      run.state.connection = () => otherConnection();
      return part.key === 'u1' ? reply : { status: 200, body: {} };
    },
  });
  const run = await start({ userIds: ['u1', 'u2'], directory });
  assert.deepEqual(await run.complete(), {
    status: 'needs-review',
    successCount: 1,
    failureCount: 1,
  });
  const { u1, u2 } = await run.entries();
  assert.deepEqual([u1.outcome, u1.verifiedBy], ['succeeded', 'read-back']);
  assert.deepEqual(
    [u2.error, u2.fallback, u2.reason],
    ['unknown', 'network-failure', 'verification-failed'],
  );
  assert.deepEqual(keysOf(directory.reads()), ['u1', 'u2'], 'one pass reads');
  assert.equal(directory.patches().length, 2);
});

test('a refusal of Google keeps its code: 403 is permission-denied, 400 and 409 are request-failed', async () => {
  const refusals = {
    u403: [403, 'forbidden', 'permission-denied'],
    u400: [400, 'invalid', 'request-failed'],
    u409: [409, 'conflict', 'request-failed'],
  };
  const userIds = Object.keys(refusals);
  const directory = directoryFor('suspend', userIds, {
    answer: (part) => googleError(...refusals[part.key]),
  });
  const run = await start({ userIds, directory });
  assert.equal((await run.complete()).status, 'failed');
  const entries = await run.entries();
  for (const [userId, [status, reason, code]] of Object.entries(refusals))
    assert.deepEqual(
      [
        entries[userId].outcome,
        entries[userId].error,
        entries[userId].googleStatus,
        entries[userId].googleReason,
      ],
      ['failed', code, status, reason],
    );
  assert.deepEqual(directory.reads(), [], 'a refusal needs no read-back');
  assert.equal(directory.patches().length, 3);
});

test('a repeated step never sends a request again that left without an answer', async () => {
  const userIds = ['u1', 'u2', 'owner'];
  const directory = directoryFor('suspend', userIds);
  const run = await start({ userIds, directory });
  const protect = (protectedIds) => {
    run.state.protection = (ids) =>
      ids.map((userId) => protectionRow(userId, protectedIds.includes(userId)));
  };
  protect(['owner']);
  // The journal takes the answer of `u2`. The worker loses the answer of `u1` after its request
  // left, and Kestra repeats the same attempt.
  const writeJson = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, maximum) => {
    if (value.answer?.deviceId === 'u1') {
      run.store.writeJson = writeJson;
      throw new Error('the job volume is not available');
    }
    return await writeJson(path, value, maximum);
  };
  await assert.rejects(run.step('updateApiData'), unavailable);
  assert.deepEqual(keysOf(directory.patches()), ['u1', 'u2']);
  // The repeat reads the protection of the user who never left, and it keeps the outcome of each
  // user who left.
  protect(userIds);
  await run.step('updateApiData');
  assert.deepEqual(protectionReads(run), [userIds, ['owner']]);
  assert.equal(directory.patches().length, 2, 'no second request');
  const { u1, u2, owner } = await run.entries('updateApiData');
  assert.deepEqual([u1.error, u1.fallback], ['unknown', 'network-failure']);
  assert.deepEqual([u2.error, u2.fallback], ['unknown', 'invalid-response']);
  assert.equal(owner.error, 'account-protected');
  await run.readBack();
  const verified = await run.entries();
  for (const userId of ['u1', 'u2'])
    assert.deepEqual(
      [verified[userId].outcome, verified[userId].verifiedBy],
      ['succeeded', 'read-back'],
    );
  assert.equal(directory.patches().length, 2);
  assert.deepEqual(keysOf(directory.reads()), ['u1', 'u2']);
});

test('a new worker never sends a request again that an older one recorded', async () => {
  const directory = directoryFor('suspend');
  const write = directory.writer.writeAccounts.bind(directory.writer);
  let recorded;
  const journal = new Promise((resolve) => (recorded = resolve));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  // The first worker stops right after its journal record. No later call waits here.
  let holds = true;
  directory.writer.writeAccounts = (credential, writes, signal, gate, answer) =>
    write(
      credential,
      writes,
      signal,
      async (ids) => {
        const open = await gate(ids);
        if (!holds) return open;
        holds = false;
        recorded();
        await held;
        return open;
      },
      answer,
    );
  const run = await start({ directory });
  const first = run.step('updateApiData').catch(() => undefined);
  await journal;
  assert.deepEqual(await run.step('updateApiData', { attempt: 1 }), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(directory.patches().length, 0, 'the new worker sends nothing');
  assert.equal((await run.entries('updateApiData')).u1.error, 'unknown');
  release();
  await first;
  assert.equal(directory.patches().length, 1, 'the one recorded request');
  assert.equal((await run.entries('updateApiData')).u1.error, 'unknown');
});

test('one mixed round gives each user its own outcome', async () => {
  const userIds = ['done', 'gone', 'lost', 'outside', 'connection'];
  const directory = directoryFor('suspend', userIds, {
    answer: (part, serve) => {
      const reply = serve();
      return part.method === 'PATCH' && part.key === 'lost' ? null : reply;
    },
  });
  directory.users.delete('gone');
  const run = await start({ userIds, directory });
  run.state.outside.add('outside');
  run.state.protection = (ids) =>
    ids.map((userId) => protectionRow(userId, userId === 'connection'));
  await run.step('updateApiData');
  const entries = await run.entries('updateApiData');
  assert.deepEqual(
    [entries.done.error, entries.done.fallback],
    ['unknown', 'invalid-response'],
  );
  assert.equal(entries.gone.error, 'not-found');
  assert.equal(entries.gone.googleStatus, 404);
  assert.deepEqual(
    [entries.lost.error, entries.lost.fallback],
    ['unknown', 'network-failure'],
  );
  assert.deepEqual(entries.outside, {
    error: 'skipped',
    reason: 'permission-changed',
  });
  assert.deepEqual(untimed(entries.connection), {
    error: 'account-protected',
    outcome: 'failed',
  });

  const left = ['done', 'gone', 'lost'];
  assert.deepEqual(protectionReads(run), [[...left, 'connection']]);
  assert.deepEqual(keysOf(directory.patches()), left);
  const journal = await run.journal();
  assert.deepEqual(journal.sent, left);
  assert.deepEqual(journal.answered.toSorted(), left);
  // The finish call counts one skip and two unknown users, and it names the paths of the sent users
  // alone.
  assert.deepEqual(
    run.database.valuesOf('finish_job_execution_batch')[0].slice(6),
    [0, 5, 1, left.map((userId) => `/Schools/${userId}`), 0, 2, 0],
  );

  await run.readBack();
  assert.deepEqual(keysOf(directory.reads()), ['done', 'lost']);
  assert.deepEqual(
    cacheCalls(run).map((rows) => rows.map((row) => row.userId).toSorted()),
    [['done', 'lost']],
  );
  assert.deepEqual(await run.finalize(), {
    status: 'completed-with-errors',
    successCount: 2,
    failureCount: 3,
  });
  // The audit index holds one row for each user.
  const [[, , rows]] = run.database.valuesOf('record_entity_jobs');
  assert.deepEqual(
    Object.fromEntries(
      JSON.parse(rows).map((row) => [row.entityId, row.outcome]),
    ),
    {
      done: 'succeeded',
      gone: 'failed',
      lost: 'succeeded',
      outside: 'skipped',
      connection: 'failed',
    },
  );
});

test('the protection read runs after the connection read and before the gate', async () => {
  const run = await start();
  await run.step('updateApiData');
  const names = run.database.calls.map((call) => call.name);
  const at = names.indexOf('user_protection');
  assert.equal(names[at - 1], 'read_job_step_connection');
  assert.deepEqual(names.slice(at + 1, at + 3), [
    'claim_job_execution_batch',
    'begin_job_execution_send',
  ]);
  assert.deepEqual(run.database.valuesOf('user_protection'), [
    [customerId, run.executionId, '[{"userId":"u1"}]'],
  ]);
});

test('a changed connection stops the next round before its protection read', async () => {
  for (const action of eachSet) {
    const directory = directoryFor(action, ['u1', 'u2'], {
      answer: (_part, serve) => {
        run.state.connection = () => ({ outcome: 'connection-changed' });
        return serve();
      },
    });
    const run = await start({
      action,
      userIds: ['u1', 'u2'],
      directory,
      options: { roundSize: 1 },
    });
    await run.step('updateApiData');
    const { u1, u2 } = await run.entries('updateApiData');
    assert.equal(
      u1.outcome,
      action === 'sign-out' ? 'succeeded' : 'unknown',
      action,
    );
    assert.equal(u2.error, 'connection-changed', action);
    assert.deepEqual(sentUsers(run), ['u1'], action);
    assert.deepEqual(protectionReads(run), [['u1']], action);
  }
});

test('a refused user gets no token, no request, and no journal record', async () => {
  const skipped = { error: 'skipped', reason: 'permission-changed' };
  const failed = { error: 'account-protected', outcome: 'failed' };
  const cases = [
    ['the connection account', () => [protectionRow('u1', true)], failed],
    ['an unreadable fact', () => [protectionRow('u1', null)], failed],
    [
      'two rows that disagree',
      () => [protectionRow('u1', true), protectionRow('u1', false)],
      failed,
    ],
    ['no row', () => [], skipped],
    ['the row of another user', () => [protectionRow('u2')], skipped],
    ['another letter case', () => [protectionRow('U1')], skipped],
  ];
  for (const action of [...Object.keys(sentActions), 'sign-out'])
    for (const [name, rows, expected] of cases) {
      const run = await start({ action });
      run.state.protection = rows;
      const summary = await run.complete();
      assert.equal(summary.status, 'failed', `${action}: ${name}`);
      assert.equal(
        run.database.execution.failure,
        expected === failed ? 'account-protected' : 'permission-changed',
      );
      const entry = untimed((await run.entries()).u1);
      assert.deepEqual(entry, expected, `${action}: ${name}`);
      assert.equal(run.directory.tokens(), 0, `${action}: ${name}`);
      assert.deepEqual(sentUsers(run), [], `${action}: ${name}`);
      assert.deepEqual(run.directory.reads(), []);
      assert.deepEqual(await run.journal(), { sent: [], answered: [] });
      assert.deepEqual(cacheCalls(run), []);
    }
});

test('an error of the protection read sends nothing, and the repeated step sends once', async () => {
  for (const action of eachSet) {
    const run = await start({ action, userIds: ['u1', 'u2'] });
    const { protection } = run.state;
    run.state.protection = () => {
      throw Object.assign(new Error('denied'), { code: '42501' });
    };
    await assert.rejects(run.step('updateApiData'), unavailable, action);
    assert.equal(run.directory.tokens(), 0, action);
    assert.deepEqual(sentUsers(run), [], action);
    assert.deepEqual(await run.journal(), { sent: [], answered: [] }, action);
    run.state.protection = protection;
    const { successCount, failureCount } = await run.step('updateApiData');
    assert.deepEqual(
      [successCount, failureCount],
      action === 'sign-out' ? [2, 0] : [0, 2],
      action,
    );
    assert.deepEqual(sentUsers(run), ['u1', 'u2'], action);
  }
});

test('a cancel request before the gate sends nothing', async () => {
  for (const action of eachSet) {
    const run = await start({ action, userIds: ['u1', 'u2'] });
    const { protection } = run.state;
    run.state.protection = (ids) => {
      run.database.execution.cancelRequested = true;
      return protection(ids);
    };
    await run.step('updateApiData');
    const { u1, u2 } = await run.entries('updateApiData');
    assert.deepEqual([u1.error, u2.error], ['cancelled', 'cancelled'], action);
    assert.deepEqual(sentUsers(run), [], action);
    assert.deepEqual((await run.journal()).sent, [], action);
  }
});

test('a cache call that does not apply each success user fails the step and publishes nothing', async () => {
  for (const answer of [
    null,
    { applied: 1, changed: ['u1'] },
    { applied: 2, changed: null },
    { applied: 2, changed: [7] },
  ]) {
    const run = await start({ userIds: ['u1', 'u2'] });
    run.state.cacheAnswer = () => answer;
    await run.step('updateApiData');
    await assert.rejects(run.readBack(), unavailable, JSON.stringify(answer));
    assert.deepEqual(run.events, []);
  }
});

/** The result of each sign-out answer: the job status, the entry, and the sign-outs of Google. */
const signedOut = [
  'completed',
  { outcome: 'succeeded', verifiedBy: 'write-response' },
];
const unproven = (fallback, evidence) => [
  'needs-review',
  {
    outcome: 'unknown',
    error: 'unknown',
    fallback,
    verifiedBy: 'write-response',
    ...evidence,
  },
];
const refused = (error, googleStatus, googleReason, reason = googleReason) => [
  'failed',
  {
    outcome: 'failed',
    error,
    reason,
    googleStatus,
    googleReason,
    verifiedBy: 'write-response',
  },
];
const lostAnswer = Object.assign(new Error('lost'), { code: 'ECONNRESET' });
/** The answer of Google to one sign-out. `serve` counts the sign-out on the Google side. */
const signOutCases = {
  'a 204 without a body': [{}, signedOut],
  'a 200 with a body': [
    {
      answer: (_part, serve) => {
        serve();
        return { status: 200, body: { kind: 'admin#directory#other' } };
      },
    },
    signedOut,
  ],
  'a 200 without a body': [
    {
      answer: (_part, serve) => {
        serve();
        return { status: 200 };
      },
    },
    signedOut,
  ],
  'a 404': [
    { answer: () => googleError(404, 'notFound') },
    refused('not-found', 404, 'notFound', 'Google could not find this user.'),
  ],
  'a 403': [
    { answer: () => googleError(403, 'forbidden') },
    refused('permission-denied', 403, 'forbidden'),
  ],
  'a 400': [
    { answer: () => googleError(400, 'invalid') },
    refused('request-failed', 400, 'invalid'),
  ],
  'a missing part': [
    {
      answer: (_part, serve) => {
        serve();
        return null;
      },
    },
    unproven('network-failure', { googleReason: 'missing-part' }),
  ],
  'no answer': [
    { outer: () => lostAnswer },
    unproven('network-failure', { googleReason: 'ECONNRESET' }),
  ],
  'a 503 of the part': [
    {
      answer: (_part, serve) => {
        serve();
        return googleError(503, 'backendError');
      },
    },
    unproven('provider-unavailable', {
      googleStatus: 503,
      googleReason: 'backendError',
    }),
  ],
  'a 503 of the batch': [
    { outer: () => ({ status: 503 }) },
    unproven('provider-unavailable', { googleStatus: 503 }),
  ],
  // The whole answer is no batch answer, so no part of it names the user.
  'an unreadable answer': [
    { outer: () => ({ status: 200, data: 'not a batch answer' }) },
    unproven('invalid-response', { verifiedBy: undefined }),
  ],
};

test('each answer of Google to a sign-out gives its one outcome, and nothing reads back or writes the cache', async () => {
  for (const [name, [hooks, [status, entry]]] of Object.entries(signOutCases)) {
    const directory = directoryFor('sign-out', ['u1'], hooks);
    const run = await start({ action: 'sign-out', directory });
    const reads = [];
    directory.writer.accountReads = async () => void reads.push(name);
    assert.equal((await run.complete()).status, status, name);
    const { u1 } = await run.entries();
    assert.ok(Number.isFinite(Date.parse(u1.observedAt)), name);
    assert.deepEqual(untimed(u1), JSON.parse(JSON.stringify(entry)), name);
    // One request for each user, also when its answer is lost.
    assert.deepEqual(directory.signOuts(), ['u1'], name);
    assert.deepEqual(directory.patches(), [], name);
    assert.deepEqual(reads, [], 'no read-back');
    assert.deepEqual(run.sleeps, [], 'no wait of 30 seconds');
    assert.deepEqual(cacheCalls(run), [], 'no cache write');
    assert.deepEqual(run.events, [], 'no event and no query generation');
    assert.deepEqual((await run.journal()).sent, ['u1'], name);
  }
});

test('S4-W4: each status from 500 up leaves a sign-out Unknown without a read and without a wait', async () => {
  const statuses = [500, 501, 505, 507, 508, 511, 520, 599];
  const userIds = statuses.map((status) => `u${status}`);
  // Google ends the sessions of each user, and its answer is a fault.
  const directory = directoryFor('sign-out', userIds, {
    answer: (part, serve) => {
      serve();
      return googleError(Number(/u(\d+)/.exec(part.path)[1]), 'backendError');
    },
  });
  const run = await start({ action: 'sign-out', userIds, directory });
  assert.deepEqual(await run.complete(), {
    status: 'needs-review',
    successCount: 0,
    failureCount: 8,
  });
  const entries = await run.entries();
  for (const googleStatus of statuses)
    assert.deepEqual(
      untimed(entries[`u${googleStatus}`]),
      unproven('provider-unavailable', {
        googleStatus,
        googleReason: 'backendError',
      })[1],
    );
  assert.deepEqual(directory.signOuts(), userIds, 'no second request');
  assert.deepEqual(directory.reads(), []);
  assert.deepEqual(run.sleeps, []);
});

test('a sign-out without a token for its scope is Failed and requests nothing', async (t) => {
  const scopes = [];
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    scopes.push(...this.scopes);
    throw { response: { status: 401, data: { error: 'unauthorized_client' } } };
  });
  const directory = directoryFor('sign-out', ['u1', 'u2'], { ownToken: true });
  const run = await start({
    action: 'sign-out',
    userIds: ['u1', 'u2'],
    directory,
  });
  assert.deepEqual(await run.complete(), {
    status: 'failed',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(run.database.execution.failure, 'delegation-not-authorized');
  const { u1, u2 } = await run.entries();
  for (const entry of [u1, u2])
    assert.deepEqual(untimed(entry), {
      outcome: 'failed',
      error: 'delegation-not-authorized',
    });
  assert.deepEqual(scopes, [
    'https://www.googleapis.com/auth/admin.directory.user.security',
  ]);
  assert.deepEqual(directory.signOuts(), []);
  assert.deepEqual((await run.journal()).sent, []);
  assert.equal(run.database.valuesOf('begin_job_execution_send').length, 0);
  assert.deepEqual(run.sleeps, []);
  assert.deepEqual(cacheCalls(run), []);
  assert.deepEqual(run.events, []);
});

test('a quota answer repeats a sign-out, because Google refused that request', async () => {
  const directory = directoryFor('sign-out', ['u1'], {
    answer: (_part, serve, round) =>
      round === 0 ? googleError(429, 'rateLimitExceeded') : serve(),
  });
  const run = await start({ action: 'sign-out', directory });
  assert.equal((await run.complete()).status, 'completed');
  assert.deepEqual(directory.signOuts(), ['u1', 'u1']);
  assert.deepEqual(directory.sessionsEnded, { u1: 1 });
});

test('a repeated step never signs a user out again', async () => {
  const userIds = ['u1', 'u2'];
  const directory = directoryFor('sign-out', userIds);
  const run = await start({ action: 'sign-out', userIds, directory });
  // The worker loses the answer of `u1` after its request left.
  const writeJson = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, maximum) => {
    if (value.answer?.deviceId === 'u1') {
      run.store.writeJson = writeJson;
      throw new Error('the job volume is not available');
    }
    return await writeJson(path, value, maximum);
  };
  await assert.rejects(run.step('updateApiData'), unavailable);
  assert.deepEqual(directory.sessionsEnded, { u1: 1, u2: 1 });
  // Kestra repeats the same attempt, and the poll of the read-back repeats too.
  await run.step('updateApiData');
  await run.readBack();
  await run.readBack();
  assert.deepEqual(directory.sessionsEnded, { u1: 1, u2: 1 });
  const { u1, u2 } = await run.entries();
  assert.deepEqual([u1.error, u1.fallback], ['unknown', 'network-failure']);
  assert.equal(u2.outcome, 'succeeded');
  assert.equal((await run.finalize()).status, 'needs-review');
  assert.deepEqual(run.sleeps, []);
  assert.deepEqual(directory.reads(), []);
});

test('a new worker never signs a user out again that an older one recorded', async () => {
  const directory = directoryFor('sign-out');
  const signOut = directory.writer.signOutUsers.bind(directory.writer);
  // The first worker stops right after its journal record.
  let stopped = false;
  directory.writer.signOutUsers = (credential, userIds, signal, gate, answer) =>
    signOut(
      credential,
      userIds,
      signal,
      async (ids) => {
        const open = await gate(ids);
        if (stopped) return open;
        stopped = true;
        throw new Error('the worker stops');
      },
      answer,
    );
  const run = await start({ action: 'sign-out', directory });
  const writeJson = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, maximum) => {
    if (stopped && value.answer) throw new Error('the worker stops');
    return await writeJson(path, value, maximum);
  };
  await assert.rejects(run.step('updateApiData'), unavailable);
  assert.deepEqual(await run.journal(), { sent: ['u1'], answered: [] });
  run.store.writeJson = writeJson;
  await run.step('updateApiData', { attempt: 1 });
  assert.deepEqual(directory.signOuts(), []);
  assert.equal((await run.entries('updateApiData')).u1.error, 'unknown');
});

test('user-write-outcomes: a stopped sign-out job keeps each accepted user', async () => {
  const userIds = ['accepted', 'lost'];
  /** The job file that no attempt can write. */
  const stops = {
    'before the first poll': 'none',
    'at the file of the write round': 'updateApiData/batchResults0.round1.json',
    'at the final file of the write': 'updateApiData/batchResults0.json',
    'at the file of a poll round': 'verifyApiData/batchResults0.round1.json',
    'at the final file of the polls': 'verifyApiData/batchResults0.json',
  };
  for (const action of ['sign-out', 'require-password-change'])
    for (const [place, file] of Object.entries(stops))
      for (const polls of [false, true]) {
        const name = `${action}: ${place}, ${polls ? 'with' : 'without'} polls`;
        const directory = directoryFor(action, userIds, {
          answer: (part, serve) =>
            part.path.includes('/lost') ? null : serve(),
        });
        const run = await start({ action, userIds, directory });
        run.refuseWrites((path) => path.endsWith(file));
        for (const attempt of [0, 1, 2])
          await run.step('updateApiData', { attempt }).catch(() => undefined);
        if (file.startsWith('verifyApiData'))
          await run.round(0).catch(() => undefined);
        if (polls) await run.endFailed();
        else await run.finalize({ failed: true });
        const { success, failure } = await run.results();
        assert.deepEqual(success.map(Object.keys), [['accepted']], name);
        assert.equal(success[0].accepted.verifiedBy, 'write-response', name);
        assert.deepEqual(
          failure.map(({ lost }) => lost.outcome),
          ['unknown'],
          name,
        );
        assert.deepEqual(sentUsers(run), userIds, `${name}: one request each`);
      }
});

test('an item that does not fit its job throws before a request', async () => {
  const cases = {
    'another action': ['reactivate', accountItem('u1', 'suspend')],
    'Suspend to active': [
      'suspend',
      accountItem('u1', 'suspend', { after: false }),
    ],
    'Suspend to a path': [
      'suspend',
      accountItem('u1', 'suspend', { after: '/Schools/B' }),
    ],
    'Reactivate to suspended': [
      'reactivate',
      accountItem('u1', 'reactivate', { after: true }),
    ],
    'Move to nothing': [
      'move-org-unit',
      accountItem('u1', 'move-org-unit', { after: null }),
    ],
    'Move to an empty path': [
      'move-org-unit',
      accountItem('u1', 'move-org-unit', { after: '' }),
    ],
    'a password change with a value': [
      'require-password-change',
      accountItem('u1', 'require-password-change', { after: true }),
    ],
    'a sign-out with a value': [
      'sign-out',
      accountItem('u1', 'sign-out', { after: true }),
    ],
    'a sign-out job with an item of Suspend': [
      'sign-out',
      accountItem('u1', 'suspend'),
    ],
    'an item of Sign out in a Suspend job': [
      'suspend',
      accountItem('u1', 'sign-out'),
    ],
    'an extra field': [
      'suspend',
      accountItem('u1', 'suspend', { recoveryEmail: 'other@example.org' }),
    ],
    'reset-password': [
      'reset-password',
      {
        u1: {
          primaryEmail: 'u1@example.org',
          action: 'reset-password',
          before: null,
          after: null,
        },
      },
    ],
  };
  for (const [name, [action, item]] of Object.entries(cases)) {
    const run = await start({ action, items: [item] });
    await assert.rejects(run.step('updateApiData'), unavailable, name);
    assert.equal(run.directory.tokens(), 0, name);
    assert.deepEqual(sentUsers(run), [], name);
    assert.deepEqual(await run.journal(), { sent: [], answered: [] }, name);
  }
});

test('the job options admit the five stored actions, two sources, and 1 to 250 users a round', async () => {
  const { definition } = await start();
  const parse = (over) =>
    definition.handlers.updateApiData.rounds([], {
      source: 'selection',
      action: 'suspend',
      roundSize: 250,
      ...over,
    });
  for (const over of [
    ...[...Object.keys(sentActions), 'sign-out'].map((action) => ({ action })),
    { source: 'one-user' },
    { roundSize: 1 },
  ])
    assert.deepEqual(parse(over), []);
  for (const over of [
    { action: 'reset-password' },
    { action: 'archive' },
    { source: 'edit-list' },
    { roundSize: 0 },
    { roundSize: 251 },
    { roundSize: 1.5 },
    { destination: '/Schools/B' },
  ])
    assert.throws(() => parse(over), { name: 'ZodError' });
});

test('the scope screen gets the actions, the recorded path, and the destination of a move', async () => {
  for (const [source, actions] of [
    ['selection', ['users:write', 'users:bulk-actions']],
    ['one-user', ['users:write']],
  ])
    for (const action of [...Object.keys(sentActions), 'sign-out']) {
      const run = await start({ action, source });
      await run.step('updateApiData');
      const [[, , items]] = run.database.valuesOf('screen_job_batch_scope');
      assert.deepEqual(
        JSON.parse(items),
        [
          {
            id: 'u1',
            entity: 'user',
            actions,
            path: '/Schools/A',
            ...(action === 'move-org-unit'
              ? { destination: '/Schools/B' }
              : {}),
          },
        ],
        `${source}: ${action}`,
      );
      // The screened destination is the path that the request holds.
      if (action === 'move-org-unit')
        assert.deepEqual(run.directory.patches()[0].body, {
          orgUnitPath: '/Schools/B',
        });
    }
});

/** Start `count` jobs of both families, send each one, and move its clock to its first read. */
async function dueRuns(count) {
  const runs = [];
  for (let index = 0; index < count; index += 1) {
    const run = await start({ family: index % 2 === 0 ? 'account' : 'value' });
    await run.step('updateApiData');
    run.directory.clock.time += 40_000;
    runs.push(run);
  }
  return runs;
}
/** Start the due round of each run, one after the other, and answer the promise of each round. */
async function arrive(runs, options) {
  const rounds = [];
  for (const run of runs)
    rounds.push((await run.atGate(() => run.round(0, options))).answer);
  return rounds;
}
const ended = { done: true, waitSeconds: 0 };

test('S4-W5: twelve due jobs run at most four read calls together', async (t) => {
  const runs = await dueRuns(12);
  const held = holdReads(runs);
  // A failed check frees the places too, so no later test waits for them.
  t.after(held.release);
  const rounds = await arrive(runs);
  assert.deepEqual(held.started, [0, 1, 2, 3]);
  held.release();
  for (const round of rounds) assert.deepEqual(await round, ended);
  assert.deepEqual(held.started, [...runs.keys()], 'the order of arrival');
  assert.equal(held.most, 4);
  for (const run of runs)
    assert.equal((await run.finalize()).status, 'completed');
});

test('S4-W5: a failed, a timed out, and an aborted read free their place', async (t) => {
  const { timeout } = AbortSignal;
  /** Each started limit of 25 seconds. The test ends it, so no test waits. */
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    if (milliseconds !== 25_000) return timeout.call(AbortSignal, milliseconds);
    limits.push(new AbortController());
    return limits.at(-1).signal;
  });
  const lost = new Error('The read got no answer.');
  const next = { done: false, waitSeconds: 20 };
  for (const [name, aborted, answer] of [
    ['failed', false, next],
    ['timed out', true, next],
    ['aborted', true],
    ['without a connection'],
  ])
    for (const run of await dueRuns(2)) {
      const worker = new AbortController();
      const { writer } = run.directory;
      let seen;
      writer.accountReads = writer.valueReads = async (...values) => {
        if (name === 'timed out') limits.at(-1).abort();
        if (name === 'aborted') worker.abort();
        seen = values.at(-1).aborted;
        throw lost;
      };
      if (name === 'without a connection')
        run.state.connection = () => {
          throw lost;
        };
      const round = run.round(0, { signal: worker.signal });
      if (answer === undefined) await assert.rejects(round, unavailable, name);
      else assert.deepEqual(await round, answer, name);
      assert.equal(seen, aborted, name);
    }

  // Each place is free again. Four calls hold them, and four calls leave the line before their
  // connection read.
  const holders = await dueRuns(4);
  const held = holdReads(holders);
  t.after(held.release);
  const rounds = await arrive(holders);
  assert.deepEqual(held.started, [0, 1, 2, 3]);
  const started = limits.length;
  const stop = new AbortController();
  const inLine = await dueRuns(4);
  const stopped = await arrive(inLine, { signal: stop.signal });
  stop.abort();
  for (const round of stopped) await assert.rejects(round, unavailable);
  for (const run of inLine)
    assert.equal(run.database.valuesOf('read_job_step_connection').length, 1);
  assert.equal(limits.length, started, 'the 25 seconds start after the line');
  held.release();
  for (const round of rounds) assert.deepEqual(await round, ended);
  // Kestra repeats the stopped rounds.
  for (const run of inLine) assert.deepEqual(await run.round(0), ended);
});

test('the type names its steps, its result step, and its audit index', async () => {
  const { definition } = await start();
  const { handlers, itemActions, executionFailure, ...fields } = definition;
  assert.deepEqual(fields, {
    type: 'userAccountAction',
    entityIndex: {},
    dataKey: 'users',
    steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
    pollStep: 'verifyApiData',
    resultStep: 'verifyApiData',
    recordedOutcomeStep: 'updateApiData',
    userWrite: true,
  });
  assert.deepEqual(Object.keys(handlers), fields.steps);
  assert.equal(typeof itemActions, 'function');
  assert.equal(typeof executionFailure, 'function');
});

test('the worker registers the account type beside the value type, and no reset type', async () => {
  const source = await readFile(
    new URL('./google-connection.ts', import.meta.url),
    'utf8',
  );
  const frame = source.slice(
    source.indexOf('private stepFrame()'),
    source.indexOf('async runJobStep('),
  );
  assert.match(
    frame,
    /defineJobTypes\(\s*\.\.\.userAttributeJobTypes\(userWrites\),\s*\.\.\.userAccountJobTypes\(userWrites\),\s*\.\.\.userImportApplyJobTypes\(userWrites\),\s*\);/,
  );
  assert.equal(source.includes('userPasswordReset'), false);
});
