/**
 * The stream scope of the Events controller (S1 design 3.4 items 1 to 4, card S1-B9).
 *
 * The harness builds the real `EventsController`, the real `openFeed` and `entityFeed` rules, and
 * the real `authorizeCoverage` rule. The services and the session store are test doubles. Each
 * check names its preconditions first: the coverage, the session, the rows, and the fake answers.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ForbiddenException } from '@nestjs/common';
import esbuild from 'esbuild';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { EventsController } = await import('./events.controller.ts');
const { authorizeCoverage } = await import('../auth/authorize-action.ts');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const JOB = '33333333-3333-4333-8333-333333333333';

const deviceScope = {
  coverage: 'scoped',
  principalId: ACTOR,
  actions: ['devices:read'],
  revision: 3,
  coversDomain: false,
};
const userScope = {
  coverage: 'scoped',
  principalId: ACTOR,
  actions: ['users:read'],
  revision: 5,
  coversDomain: false,
};

const deviceSync = {
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: '2026-12-06T12:00:00.000Z',
  deviceCount: 2,
  failure: null,
  telemetryFailure: null,
  startedAt: '2026-12-06T11:59:00.000Z',
  checkedAt: '2026-12-06T12:00:00.000Z',
  stale: false,
};
const userSync = {
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: '2026-12-06T12:00:00.000Z',
  userCount: 3,
  failure: null,
  startedAt: '2026-12-06T11:59:00.000Z',
  checkedAt: '2026-12-06T12:00:00.000Z',
  stale: false,
};

/**
 * One session. `grants` names the direct grants of the fixture, and `assetCoverage` names the
 * coverage entries that `cc.asset_coverage` answers. The two differ only in the denial case.
 */
const session = ({ grants = [], assetCoverage = [] } = {}) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants,
    assetCoverage,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** An SSE response stand-in. */
function sink() {
  const emitter = new EventEmitter();
  const response = {
    chunks: [],
    ended: false,
    headersSent: false,
    writableLength: 0,
    writeHead() {
      response.headersSent = true;
    },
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

/** Poll until `done()` holds or two seconds pass. */
async function until(done) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await wait(5);
}

const frames = (response) =>
  response.chunks
    .filter((chunk) => chunk.startsWith('event: '))
    .map((chunk) => ({
      name: /^event: (.+)$/m.exec(chunk)?.[1],
      data: JSON.parse(/^data: (.+)$/m.exec(chunk)?.[1] ?? 'null'),
    }));

/**
 * One open stream of the production controller. The services answer the scope of the case, and
 * they record every scoped read. The session store answers the session of the case, and the
 * coverage rule is the real one, so a denial writes its audit row.
 */
async function open({
  reader,
  deviceScopeState = deviceScope,
  userScopeState = userScope,
  deviceSyncState = deviceSync,
  userSyncState = userSync,
  userSyncError = null,
  jobCustomer = async () => CUSTOMER,
} = {}) {
  const calls = {
    authorize: [],
    readScope: [],
    scopedIds: [],
    scopedSync: [],
    audit: [],
  };
  const listeners = [];
  const devices = {
    jobVisibility: () => false,
    visibleJob: async () => null,
    sync: async () => deviceSyncState,
    readScope: async (seen) => {
      calls.readScope.push(['device', seen]);
      return deviceScopeState;
    },
    scopedIds: async (scope, customerId, ids) => {
      calls.scopedIds.push(['device', scope, customerId, [...ids]]);
      // One inside ID of each list, in input order (design EC9).
      return ids.filter((id) => id === 'd1' || id === 'd3');
    },
    scopedSync: async (seen, sync) => {
      calls.scopedSync.push(['device', seen, sync]);
      return { ...sync, deviceCount: 2 };
    },
  };
  const users = {
    sync: async () => {
      if (userSyncError) throw userSyncError;
      return userSyncState;
    },
    readScope: async (seen) => {
      calls.readScope.push(['user', seen]);
      return userScopeState;
    },
    scopedIds: async (scope, customerId, ids) => {
      calls.scopedIds.push(['user', scope, customerId, [...ids]]);
      return ids.filter((id) => id === 'u1' || id === 'u3');
    },
    scopedSync: async (seen, sync) => {
      calls.scopedSync.push(['user', seen, sync]);
      return { ...sync, userCount: 1 };
    },
  };
  const auth = {
    async authorizeCoverage(seen, action, correlationId) {
      calls.authorize.push([action, correlationId]);
      return authorizeCoverage(
        {
          phase: 3,
          audit: async (...entry) => calls.audit.push(entry),
        },
        seen,
        action,
        correlationId,
      );
    },
  };
  const controller = new EventsController(
    { customer: jobCustomer, visible: async () => true },
    devices,
    users,
    auth,
    {
      fanout: {
        async listen(customerId, listener) {
          listeners.push(listener);
          return async () => undefined;
        },
      },
    },
    { deployment: { phase: 3 } },
  );
  const response = sink();
  await controller.events(
    { session: reader, headers: {}, correlationId: JOB },
    response,
  );
  assert.equal(response.headersSent, true, 'The stream opens.');
  return { response, listeners, calls };
}

const scopedReader = session({
  assetCoverage: [
    { action: 'devices:read', coverage: 'scoped' },
    { action: 'users:read', coverage: 'scoped' },
  ],
});

test('C1 the controller wires both ports and both feeds to the scoped reads', async (t) => {
  const stream = await open({ reader: scopedReader });
  t.after(() => stream.response.disconnect());

  // Both ports authorize the read action of their entity and read the scope of one gated read.
  assert.deepEqual(
    stream.calls.authorize.map(([action]) => action),
    ['devices:read', 'users:read'],
  );
  assert.deepEqual(
    stream.calls.readScope.map(([entity]) => entity),
    ['device', 'user'],
  );
  assert.equal(stream.calls.readScope[0][1], scopedReader);

  // The device batch forwards only the in-scope IDs, and the scoped read takes the open scope.
  const [jobFeed, deviceFeed] = stream.listeners;
  assert.ok(jobFeed, 'The job feed subscribes first.');
  deviceFeed.event({
    type: 'entity-batch',
    entityType: 'device',
    ids: ['d1', 'd2'],
    removedIds: ['d3', 'd4'],
  });
  await until(() => frames(stream.response).length >= 1);
  assert.deepEqual(frames(stream.response), [
    {
      name: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['d1'],
        removedIds: ['d3'],
      },
    },
  ]);
  assert.equal(stream.calls.scopedIds.length, 1);
  const [entity, scope, customerId, ids] = stream.calls.scopedIds[0];
  assert.equal(entity, 'device');
  // The feed holds the scope that the gated read answered.
  assert.equal(scope, deviceScope);
  assert.equal(customerId, CUSTOMER);
  assert.deepEqual(ids, ['d1', 'd2', 'd3', 'd4']);

  // The full sync reads the count through the service of its own entity.
  deviceFeed.event({
    type: 'full-sync',
    entityType: 'device',
    sync: deviceSync,
  });
  await until(() => frames(stream.response).length >= 2);
  assert.equal(frames(stream.response)[1].data.sync.deviceCount, 2);
  assert.equal(stream.calls.scopedSync.length, 1);
  assert.equal(stream.calls.scopedSync[0][0], 'device');
  assert.equal(stream.calls.scopedSync[0][1], scopedReader);
  assert.deepEqual(stream.calls.scopedSync[0][2], deviceSync);

  // The users feed wires its own two readers to the users service, not to the device one.
  const userFeed = stream.listeners[2];
  assert.ok(userFeed, 'The users feed subscribes.');
  userFeed.event({
    type: 'entity-batch',
    entityType: 'user',
    ids: ['u1', 'u2'],
    removedIds: ['u3', 'u4'],
  });
  await until(() => frames(stream.response).length >= 3);
  assert.deepEqual(frames(stream.response)[2], {
    name: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'user',
      ids: ['u1'],
      removedIds: ['u3'],
    },
  });
  assert.equal(stream.calls.scopedIds.length, 2);
  const [userEntity, userScopeState, userCustomer, userIds] =
    stream.calls.scopedIds[1];
  assert.equal(userEntity, 'user');
  // The users feed holds the user scope that the gated read answered.
  assert.equal(userScopeState, userScope);
  assert.equal(userCustomer, CUSTOMER);
  assert.deepEqual(userIds, ['u1', 'u2', 'u3', 'u4']);

  userFeed.event({
    type: 'full-sync',
    entityType: 'user',
    sync: userSync,
  });
  await until(() => frames(stream.response).length >= 4);
  assert.equal(frames(stream.response)[3].data.sync.userCount, 1);
  assert.equal(stream.calls.scopedSync.length, 2);
  assert.equal(stream.calls.scopedSync[1][0], 'user');
  assert.equal(stream.calls.scopedSync[1][1], scopedReader);
  assert.deepEqual(stream.calls.scopedSync[1][2], userSync);
});

test('C2 a session without a coverage entry receives the job feed alone after one denial row', async (t) => {
  // The sync read passes, and the direct grant is present. The identity holds no coverage entry,
  // as `cc.asset_coverage` answers for a person without scope paths.
  const reader = session({
    grants: [
      {
        action: 'devices:read',
        scope: { kind: 'district', customerId: CUSTOMER },
      },
    ],
  });
  const stream = await open({
    reader,
    userSyncError: new ForbiddenException(),
  });
  t.after(() => stream.response.disconnect());

  // The device feed is left out, and the users feed never reaches its coverage rule.
  assert.deepEqual(
    stream.calls.authorize.map(([action]) => action),
    ['devices:read'],
  );
  assert.deepEqual(
    stream.calls.readScope,
    [],
    'No scope opens the refused feed.',
  );
  assert.equal(stream.listeners.length, 1, 'Only the job feed subscribes.');
  // Exactly one audit row names the action of the refusal.
  assert.equal(stream.calls.audit.length, 1);
  assert.deepEqual(stream.calls.audit[0], [
    'access-denied',
    stream.calls.authorize[0][1],
    ACTOR,
    'devices:read',
  ]);

  // An entity event reaches no frame, and the job event after it still arrives.
  stream.listeners[0].event({
    type: 'entity-batch',
    entityType: 'device',
    ids: ['d1'],
    removedIds: [],
  });
  await wait(20);
  assert.deepEqual(frames(stream.response), []);
  assert.equal(stream.response.ended, false, 'The job-only stream stays open.');
});

test('C3 a scoped session opens both feeds without a grant and writes no audit row', async (t) => {
  const stream = await open({ reader: scopedReader });
  t.after(() => stream.response.disconnect());

  // Both entity feeds subscribe, so both open under coverage `scoped`.
  assert.equal(
    stream.listeners.length,
    3,
    'The job feed and both entity feeds.',
  );
  assert.deepEqual(stream.calls.audit, [], 'An open feed writes no audit row.');
  assert.deepEqual(
    stream.calls.authorize.map(([action]) => action),
    ['devices:read', 'users:read'],
  );
  // The device batch of the scoped session names the inside IDs alone.
  stream.listeners[1].event({
    type: 'entity-batch',
    entityType: 'device',
    ids: ['d1', 'd2'],
    removedIds: [],
  });
  await until(() => frames(stream.response).length >= 1);
  assert.deepEqual(frames(stream.response)[0].data.ids, ['d1']);
  assert.equal(stream.response.ended, false, 'Both feeds stay open.');
});

test('C4 a scoped users:read-only session opens the users feed and keeps its in-scope IDs', async (t) => {
  // The Jobs gate refuses the caller, and the Users gate names the customer (owner ruling
  // 2026-12-13). The device feed is left out after its coverage rule denies.
  const reader = session({
    assetCoverage: [{ action: 'users:read', coverage: 'scoped' }],
  });
  const stream = await open({
    reader,
    jobCustomer: async () => {
      throw new ForbiddenException({ reason: 'forbidden' });
    },
  });
  t.after(() => stream.response.disconnect());

  assert.equal(stream.listeners.length, 2, 'The job feed and the users feed.');
  assert.deepEqual(
    stream.calls.authorize.map(([action]) => action),
    ['devices:read', 'users:read'],
  );
  assert.deepEqual(
    stream.calls.readScope.map(([entity]) => entity),
    ['user'],
    'Only the users feed reads a scope.',
  );

  // The users feed forwards the in-scope IDs of both lists alone.
  stream.listeners[1].event({
    type: 'entity-batch',
    entityType: 'user',
    ids: ['u1', 'u2'],
    removedIds: ['u3', 'u4'],
  });
  await until(() => frames(stream.response).length >= 1);
  assert.deepEqual(frames(stream.response)[0], {
    name: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'user',
      ids: ['u1'],
      removedIds: ['u3'],
    },
  });
  assert.equal(stream.response.ended, false, 'The users feed stays open.');
});
