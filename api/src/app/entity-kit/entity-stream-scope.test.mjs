/**
 * The stream scope of OU slice S1 (S1 design 3.2, 3.4 items 1 to 4, EC9, and kit gaps 3, 9, 11).
 *
 * Each check names its preconditions first: the coverage, the session, the rows, and the fake
 * answers. A guard whose check passes without the guard is a defect (eng-lead rule 1).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ForbiddenException } from '@nestjs/common';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { streamEvents } from '../devices/device-events.ts';
import {
  entityFeed,
  entityScopedIdsSql,
  feedReadable,
  openFeed,
  recheckFeed,
} from './entity-stream.ts';
import { FULL_ACCESS } from './entity-scope.ts';

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';

const scoped = (actions = ['devices:read'], revision = 7) => ({
  coverage: 'scoped',
  principalId: ACTOR,
  actions,
  revision,
  coversDomain: false,
});

/** One device sync state. Its times sit next to the test clock. */
const syncState = (deviceCount = 9) => {
  const now = Date.now();
  return {
    customerId: CUSTOMER,
    generation: 1,
    status: 'ready',
    observedAt: new Date(now - 60_000).toISOString(),
    deviceCount,
    failure: null,
    telemetryFailure: null,
    startedAt: new Date(now - 120_000).toISOString(),
    checkedAt: new Date(now - 60_000).toISOString(),
    stale: false,
  };
};

const batchEvent = (ids, removedIds = []) => ({
  type: 'entity-batch',
  entityType: 'device',
  ids,
  removedIds,
});

const fullSyncEvent = (sync = syncState()) => ({
  type: 'full-sync',
  entityType: 'device',
  sync,
});

/** The reads of one feed. A read that the case does not expect throws. */
function reads({
  inScope = async (ids) => ids,
  count = async (sync) => sync,
  sync = async () => null,
  seesEveryJob = false,
} = {}) {
  const calls = { inScope: [], count: [] };
  return {
    calls,
    reads: {
      seesEveryJob,
      visibleJob: async () => null,
      sync,
      inScope: async (ids) => {
        calls.inScope.push([...ids]);
        return inScope(ids);
      },
      count: async (state) => {
        calls.count.push(state);
        return count(state);
      },
    },
  };
}

/** One session with the coverage entries that the case names. */
const session = (assetCoverage = []) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: assetCoverage.map((entry) => ({
      action: entry.action,
      scope: { kind: 'district', customerId: CUSTOMER },
    })),
    assetCoverage,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

test('U1 the scoped ID builder binds the customer, the batch IDs, and the scope values', () => {
  const ids = ['d1', 'd2'];
  const statement = entityScopedIdsSql(
    deviceDescriptor,
    scoped(),
    CUSTOMER,
    ids,
  );
  // The customer is $1 and the batch IDs are $2. The scope clause appends its own values.
  assert.match(statement.text, /^SELECT d\.device_id FROM /);
  assert.match(
    statement.text,
    /WHERE s\.customer_id=\$1 AND d\.device_id=ANY\(\$2::text\[\]\) AND EXISTS\(/,
  );
  assert.equal(statement.values[0], CUSTOMER);
  assert.equal(statement.values[1], ids);
  assert.equal(statement.values[2], ACTOR);
  assert.equal(statement.values[3], 'devices:read');
  assert.equal(statement.values.length, 4);
  // No session value enters the text, and the statement holds no `removed_at` condition.
  assert.ok(!statement.text.includes(CUSTOMER));
  assert.ok(!statement.text.includes(ACTOR));
  assert.ok(!statement.text.includes('devices:read'));
  assert.ok(!statement.text.includes('removed_at'));
  // The users entity reads its own ID column and its own scope column.
  const users = entityScopedIdsSql(
    userDescriptor,
    scoped(['users:read']),
    CUSTOMER,
    ['u1'],
  );
  assert.match(users.text, /SELECT u\.user_id FROM /);
  assert.match(users.text, /s\.org_unit_path=u\.org_unit_path/);
  // FULL_ACCESS adds no clause and no value.
  const all = entityScopedIdsSql(deviceDescriptor, FULL_ACCESS, CUSTOMER, ids);
  assert.equal(all.values.length, 2);
  assert.ok(!all.text.includes('EXISTS'));
  assert.match(
    all.text,
    /WHERE s\.customer_id=\$1 AND d\.device_id=ANY\(\$2::text\[\]\)$/,
  );
  // A scope without the read action refuses before it builds a statement.
  assert.throws(
    () =>
      entityScopedIdsSql(
        deviceDescriptor,
        scoped(['users:read']),
        CUSTOMER,
        ids,
      ),
    TypeError,
  );
});

test('U2 a scoped batch runs one in-scope read and forwards only the answered IDs in input order', async () => {
  const probe = reads({
    // The answer names every input ID but two, in another order, plus one ID that no list
    // holds. A reversed or unfiltered forward cannot match this answer.
    inScope: async () => ['d7', 'd5', 'd3', 'd1', 'x9'],
  });
  const forward = entityFeed(deviceDescriptor, scoped(), probe.reads).forward;

  const forwarded = await forward(
    batchEvent(['d1', 'd2', 'd5'], ['d3', 'd4', 'd7']),
    false,
  );

  assert.deepEqual(forwarded, {
    event: {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['d1', 'd5'],
      removedIds: ['d3', 'd7'],
    },
  });
  // One read, with the IDs of `ids` followed by the IDs of `removedIds`, in input order.
  assert.deepEqual(probe.calls.inScope, [['d1', 'd2', 'd5', 'd3', 'd4', 'd7']]);
  // Rows the answer does not name keep their exclusion, and the answer-only ID adds nothing.
  assert.ok(!forwarded.event.ids.includes('d2'));
  assert.ok(!forwarded.event.ids.includes('d4'));
  assert.ok(!forwarded.event.ids.includes('x9'));
  assert.ok(!forwarded.event.removedIds.includes('x9'));
});

test('U3 full access runs no in-scope read and no count, and keeps each base frame', async () => {
  const probe = reads({
    inScope: async () => {
      throw new Error('FULL_ACCESS reads no in-scope ID.');
    },
    count: async () => {
      throw new Error('FULL_ACCESS reads no count.');
    },
  });
  const forward = entityFeed(
    deviceDescriptor,
    FULL_ACCESS,
    probe.reads,
  ).forward;
  const batch = batchEvent(['d1'], ['d2']);

  assert.deepEqual(await forward(batch, false), {
    event: {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['d1'],
      removedIds: ['d2'],
    },
  });

  // The three full sync branches, each equal to its base frame.
  const sync = syncState();
  const hidden = { ...sync, failure: null, telemetryFailure: null };
  assert.deepEqual(await forward(fullSyncEvent(sync), false), {
    event: { type: 'full-sync', entityType: 'device', sync: hidden },
  });
  const everyJob = reads({ seesEveryJob: true });
  assert.deepEqual(
    await entityFeed(deviceDescriptor, FULL_ACCESS, everyJob.reads).forward(
      fullSyncEvent(sync),
      false,
    ),
    { event: { type: 'full-sync', entityType: 'device', sync } },
  );
  assert.deepEqual(await forward(fullSyncEvent(sync), true), {
    event: { type: 'full-sync', entityType: 'device', sync: hidden },
    end: true,
  });
  assert.deepEqual(probe.calls.inScope, []);
  assert.deepEqual(probe.calls.count, []);
  assert.deepEqual(everyJob.calls.count, []);
});

test('U4 a scoped batch without an in-scope ID sends no frame, and full access keeps one', async () => {
  const outside = reads({ inScope: async () => [] });
  const scopedFeed = entityFeed(
    deviceDescriptor,
    scoped(),
    outside.reads,
  ).forward;
  assert.equal(await scopedFeed(batchEvent(['d1'], ['d2']), false), null);

  // A scoped batch with an empty input sends no frame either.
  assert.equal(await scopedFeed(batchEvent([], []), false), null);

  // A FULL_ACCESS batch of two empty lists keeps its frame.
  const all = reads({
    inScope: async () => {
      throw new Error('FULL_ACCESS reads no in-scope ID.');
    },
  });
  const fullFeed = entityFeed(deviceDescriptor, FULL_ACCESS, all.reads).forward;
  assert.deepEqual(await fullFeed(batchEvent([], []), false), {
    event: {
      type: 'entity-batch',
      entityType: 'device',
      ids: [],
      removedIds: [],
    },
  });
  assert.deepEqual(all.calls.inScope, []);
});

test('U5 each full sync branch sends the count of the scoped read, never the channel count', async () => {
  // The channel names 9 devices. The in-scope read answers 2, and the channel count stays out.
  const probe = reads({
    count: async (state) => ({ ...state, deviceCount: 2 }),
  });
  const feed = entityFeed(deviceDescriptor, scoped(), probe.reads);
  const sync = syncState(9);

  const channelBranch = await feed.forward(fullSyncEvent(sync), false);
  assert.equal(channelBranch.event.sync.deviceCount, 2);

  const everyJob = reads({
    seesEveryJob: true,
    count: async (state) => ({ ...state, deviceCount: 2 }),
  });
  const holderBranch = await entityFeed(
    deviceDescriptor,
    scoped(),
    everyJob.reads,
  ).forward(fullSyncEvent(sync), false);
  assert.equal(holderBranch.event.sync.deviceCount, 2);

  const failedBranch = await feed.forward(fullSyncEvent(sync), true);
  assert.equal(failedBranch.event.sync.deviceCount, 2);
  assert.equal(failedBranch.end, true);

  // The count reads the sync of each branch: the hidden-failure state of the channel branch and
  // of the failed branch. The holder branch counts the channel state (above).
  const hidden = { ...sync, failure: null, telemetryFailure: null };
  assert.deepEqual(probe.calls.count, [hidden, hidden]);
  assert.deepEqual(everyJob.calls.count, [sync]);
});

/** An SSE response stand-in. */
function sink() {
  const emitter = new EventEmitter();
  const response = {
    chunks: [],
    ended: false,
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

/** Poll until `done()` holds or two seconds pass. Timers fire late on a loaded runner. */
async function until(done) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await wait(5);
}

/** One open stream of the feed under test, with the channel listener that the stream holds. */
async function openStreamOf(forward) {
  const listeners = [];
  const response = sink();
  const started = await streamEvents(response, {
    customerId: CUSTOMER,
    fanout: {
      async listen(customerId, listener) {
        listeners.push(listener);
        return async () => undefined;
      },
    },
    feeds: [
      {
        listener: {
          channel: (customerId) => `entity-events:${customerId}`,
          parse: (message) => JSON.parse(message),
        },
        forward,
      },
    ],
    begin: () => undefined,
    recheck: async () => true,
    pingMs: 60_000,
  });
  assert.equal(started, true);
  return { response, listeners };
}

test('U6 a failed in-scope read sends no batch frame and ends the stream', async (t) => {
  const probe = reads({
    inScope: async () => {
      throw new Error('device-store-unavailable');
    },
  });
  const { response, listeners } = await openStreamOf(
    entityFeed(deviceDescriptor, scoped(), probe.reads).forward,
  );
  t.after(() => response.disconnect());

  listeners[0].event(batchEvent(['d1'], ['d2']));

  await until(() => response.ended);
  assert.equal(response.ended, true, 'The failed read ends the stream.');
  assert.deepEqual(
    response.chunks.filter((chunk) => chunk.startsWith('event: ')),
    [],
    'No frame carries the input lists.',
  );
});

test('U6 a failed count sends no full sync frame and ends the stream', async (t) => {
  const probe = reads({
    count: async () => {
      throw new Error('device-store-unavailable');
    },
  });
  const { response, listeners } = await openStreamOf(
    entityFeed(deviceDescriptor, scoped(), probe.reads).forward,
  );
  t.after(() => response.disconnect());

  listeners[0].event(fullSyncEvent(syncState()));

  await until(() => response.ended);
  assert.equal(response.ended, true, 'The failed count ends the stream.');
  assert.deepEqual(
    response.chunks.filter((chunk) => chunk.startsWith('event: ')),
    [],
    'No frame carries the channel count.',
  );
});

/** One open-feed port with the answers of the case. */
function port({
  syncState_ = { customerId: CUSTOMER },
  authorize = async () => 'all',
  scope = async () => FULL_ACCESS,
  syncError = null,
} = {}) {
  const calls = { order: [], authorize: [], scope: [] };
  return {
    calls,
    port: {
      async sync() {
        calls.order.push('sync');
        if (syncError) throw syncError;
        return syncState_;
      },
      async authorize(seen, action, customerId, correlationId) {
        calls.order.push('authorize');
        calls.authorize.push([action, customerId, correlationId]);
        return authorize(seen, action, customerId, correlationId);
      },
      async scope(seen) {
        calls.order.push('scope');
        calls.scope.push(seen);
        return scope(seen);
      },
    },
  };
}

test('U7 the open feed authorizes the customer ID after the sync read and holds both answers', async () => {
  const scope = scoped();
  const probe = port({
    authorize: async () => 'scoped',
    scope: async () => scope,
  });
  const reader = session([{ action: 'devices:read', coverage: 'scoped' }]);

  const opened = await openFeed(
    deviceDescriptor,
    probe.port,
    reader,
    CUSTOMER,
    CORRELATION,
  );

  assert.deepEqual(opened, {
    sync: { customerId: CUSTOMER },
    scope,
    coverage: 'scoped',
  });
  // The sync read comes first, then the coverage rule, then the one gated read of the scope.
  assert.deepEqual(probe.calls.order, ['sync', 'authorize', 'scope']);
  // The customer ID replaces the district resource of the audit rule.
  assert.deepEqual(probe.calls.authorize, [
    ['devices:read', CUSTOMER, CORRELATION],
  ]);
  assert.deepEqual(probe.calls.scope, [reader]);

  // A refusal of the coverage rule answers null and reads no scope.
  const denied = port({
    authorize: async () => {
      throw new ForbiddenException();
    },
  });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      denied.port,
      reader,
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(denied.calls.order, ['sync', 'authorize']);
});

test('U8 a null scope, a refused scope, and an unknown coverage each answer null', async () => {
  const reader = session([{ action: 'devices:read', coverage: 'all' }]);

  const nullScope = port({ scope: async () => null });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      nullScope.port,
      reader,
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );

  const refused = port({
    scope: async () => {
      throw new ForbiddenException();
    },
  });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      refused.port,
      reader,
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );

  // An unknown coverage never opens the feed as full access.
  const unknown = port({ authorize: async () => 'partial' });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      unknown.port,
      reader,
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(unknown.calls.order, ['sync', 'authorize']);

  // Every other error throws, so a store failure refuses the stream.
  const failed = port({
    scope: async () => {
      throw new Error('device-store-unavailable');
    },
  });
  await assert.rejects(
    () =>
      openFeed(deviceDescriptor, failed.port, reader, CUSTOMER, CORRELATION),
    /device-store-unavailable/,
  );
});

test('U9 the no-audit rule reads the identity coverage alone', () => {
  const entry = { action: 'devices:read', coverage: 'all' };
  const granted = session([entry]);
  assert.equal(feedReadable(deviceDescriptor, 3, granted, CUSTOMER), true);

  // A district grant without the coverage entry opens nothing.
  const withoutEntry = session([]);
  withoutEntry.identity.grants = [
    {
      action: 'devices:read',
      scope: { kind: 'district', customerId: CUSTOMER },
    },
  ];
  assert.equal(
    feedReadable(deviceDescriptor, 3, withoutEntry, CUSTOMER),
    false,
  );

  // Another action opens nothing.
  assert.equal(feedReadable(userDescriptor, 3, granted, CUSTOMER), false);
  // A coverage entry of another action leaves the device feed closed.
  assert.equal(
    feedReadable(
      deviceDescriptor,
      3,
      session([{ action: 'users:read', coverage: 'all' }]),
      CUSTOMER,
    ),
    false,
  );
  // Outside phase 3 the rule answers false.
  assert.equal(feedReadable(deviceDescriptor, 2, granted, CUSTOMER), false);
  assert.equal(
    feedReadable(deviceDescriptor, undefined, granted, CUSTOMER),
    false,
  );
  // Every asset action of the catalog holds a coverage entry of its own.
  for (const action of ASSET_ACTIONS)
    assert.equal(
      feedReadable(
        deviceDescriptor,
        3,
        session([{ action, coverage: 'all' }]),
        CUSTOMER,
      ),
      action === 'devices:read',
    );
});

/** One ping of the device feed with the coverage of the open feed. */
function ping({
  next = session([{ action: 'devices:read', coverage: 'all' }]),
  coverage = 'all',
} = {}) {
  return recheckFeed(deviceDescriptor, {
    auth: {
      async authenticate() {
        return next;
      },
    },
    reads: {
      coverage,
      async current() {
        return { customerId: CUSTOMER };
      },
      jobVisibility() {
        return false;
      },
    },
    cookie: 'sid=abc',
    correlationId: CORRELATION,
    customerId: CUSTOMER,
    seesEveryJob: false,
  });
}

test('U10 the ping refuses each change of coverage and keeps the stream while it holds', async () => {
  // The coverage holds.
  const kept = await ping();
  assert.equal(kept.allowed, true);
  assert.equal(kept.session.identity.id, ACTOR);

  // A scoped entry on an open full-access feed refuses.
  assert.equal(
    (
      await ping({
        next: session([{ action: 'devices:read', coverage: 'scoped' }]),
      })
    ).allowed,
    false,
  );
  // An open scoped feed refuses when the entry turns to `all`.
  assert.equal((await ping({ coverage: 'scoped' })).allowed, false);
  // A missing entry refuses.
  assert.equal((await ping({ next: session([]) })).allowed, false);
  // Another action holds no entry of the read action.
  assert.equal(
    (await ping({ next: session([{ action: 'users:read', coverage: 'all' }]) }))
      .allowed,
    false,
  );
  // A scoped entry on an open scoped feed holds.
  assert.equal(
    (
      await ping({
        next: session([{ action: 'devices:read', coverage: 'scoped' }]),
        coverage: 'scoped',
      })
    ).allowed,
    true,
  );
});

// The job feed keeps its base answers: a job event carries no ID, no path, and no count.
test('J1 a job-finished event reads neither the scope nor the count', async () => {
  const probe = reads({
    seesEveryJob: true,
    inScope: async () => {
      throw new Error('A job event reads no in-scope ID.');
    },
    count: async () => {
      throw new Error('A job event reads no count.');
    },
  });
  const forward = entityFeed(deviceDescriptor, scoped(), probe.reads).forward;
  const event = {
    type: 'job-finished',
    job: { jobId: JOB, entityType: 'device', failure: 'quota' },
  };
  assert.deepEqual(await forward(event, false), {
    event: { type: 'job-finished', failure: 'quota' },
  });
});
