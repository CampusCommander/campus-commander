import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest and TypeScript syntax of the API sources.
 * Compile the `api/src` TypeScript for this test only, as `events-route.test.mjs` does.
 */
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
const { deviceDescriptor } = await import('../devices/device-query.ts');
const { userDescriptor } = await import('../users/user-query.ts');
const { entityFeed } = await import('../entity-kit/entity-stream.ts');
const { FULL_ACCESS } = await import('../entity-kit/entity-scope.ts');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const JOB = '33333333-3333-4333-8333-333333333333';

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

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: ['jobs:read', 'devices:read', 'users:read'].map((action) => ({
      action,
      scope: { kind: 'district', customerId: CUSTOMER },
    })),
    // Each asset grant of the fixture holds the equal coverage entry (S1 design EC2).
    assetCoverage: [
      { action: 'devices:read', coverage: 'all' },
      { action: 'users:read', coverage: 'all' },
    ],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-06T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

const deviceBatch = {
  type: 'entity-batch',
  jobId: JOB,
  entityType: 'device',
  batch: 0,
  batchCount: 1,
  ids: ['d1'],
  removedIds: [],
};

const userBatch = { ...deviceBatch, entityType: 'user', ids: ['u1'] };

const deviceFullSync = {
  type: 'full-sync',
  entityType: 'device',
  sync: deviceSync,
};

const userFullSync = {
  type: 'full-sync',
  entityType: 'user',
  sync: userSync,
};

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
    writeHead(status) {
      response.began = status;
    },
    once: (name, listener) => emitter.once(name, listener),
    disconnect: () => emitter.emit('close'),
  };
  return response;
}

/** The frames of one stream, without the retry line and the pings. */
const frames = (response) =>
  response.chunks
    .filter((chunk) => chunk.startsWith('event: '))
    .map((chunk) => ({
      name: /^event: (.+)$/m.exec(chunk)?.[1],
      data: JSON.parse(/^data: (.+)$/m.exec(chunk)?.[1] ?? 'null'),
    }));

async function until(done) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await wait(5);
}

/**
 * One open stream of the controller, with the entity channel subscriptions in feed order:
 * the device feed first, the users feed second.
 */
async function openStream() {
  const listeners = [];
  const controller = new EventsController(
    { customer: async () => CUSTOMER, visible: async () => true },
    {
      jobVisibility: () => true,
      visibleJob: async () => null,
      sync: async () => deviceSync,
      // Both feeds open under the coverage of the read action, on the scope of one gated read.
      readScope: async () => FULL_ACCESS,
      scopedIds: async (ids) => ids,
      scopedSync: async (_session, sync) => sync,
    },
    {
      sync: async () => userSync,
      readScope: async () => FULL_ACCESS,
      scopedIds: async (ids) => ids,
      scopedSync: async (_session, sync) => sync,
    },
    { authorizeCoverage: async () => 'all' },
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
    { session, correlationId: JOB, headers: {} },
    response,
  );
  assert.equal(response.began, 200);
  return {
    response,
    listeners,
    publish(channel, event) {
      const parsed = channel.parse(JSON.stringify(event));
      assert.ok(parsed, 'The channel schema accepts the event.');
      channel.event(parsed);
    },
  };
}

test('a batch reaches the feed of its own entity alone', async (t) => {
  const stream = await openStream();
  t.after(() => stream.response.disconnect());
  const [deviceFeed, userFeed] = stream.listeners.slice(1);

  stream.publish(deviceFeed, userBatch);
  stream.publish(userFeed, userBatch);
  await until(() => frames(stream.response).length >= 1);
  await wait(50);
  assert.deepEqual(frames(stream.response), [
    {
      name: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'user',
        ids: ['u1'],
        removedIds: [],
      },
    },
  ]);

  stream.publish(deviceFeed, deviceBatch);
  stream.publish(userFeed, deviceBatch);
  await until(() => frames(stream.response).length >= 2);
  await wait(50);
  assert.deepEqual(frames(stream.response).slice(1), [
    {
      name: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['d1'],
        removedIds: [],
      },
    },
  ]);
});

test('a full sync reaches the feed of its own entity alone', async (t) => {
  const stream = await openStream();
  t.after(() => stream.response.disconnect());
  const [deviceFeed, userFeed] = stream.listeners.slice(1);

  stream.publish(deviceFeed, userFullSync);
  stream.publish(userFeed, userFullSync);
  await until(() => frames(stream.response).length >= 1);
  await wait(50);
  assert.deepEqual(frames(stream.response), [
    { name: 'full-sync', data: userFullSync },
  ]);

  stream.publish(deviceFeed, deviceFullSync);
  stream.publish(userFeed, deviceFullSync);
  await until(() => frames(stream.response).length >= 2);
  await wait(50);
  assert.deepEqual(frames(stream.response).slice(1), [
    { name: 'full-sync', data: deviceFullSync },
  ]);
});

test('each forward function returns null for the event of the other entity', async () => {
  const reads = { visibleJob: async () => null, sync: async () => null };
  const forwardDevice = entityFeed(deviceDescriptor, FULL_ACCESS, {
    seesEveryJob: true,
    ...reads,
  }).forward;
  const forwardUser = entityFeed(userDescriptor, FULL_ACCESS, {
    seesEveryJob: true,
    ...reads,
  }).forward;
  assert.equal(await forwardDevice(userFullSync, false), null);
  assert.equal(
    await forwardDevice(
      { ...userBatch, jobId: JOB, batch: 0, batchCount: 1 },
      false,
    ),
    null,
  );
  assert.equal(await forwardDevice(userBatch, false), null);
  assert.equal(await forwardUser(deviceFullSync, false), null);
  assert.equal(await forwardUser(deviceBatch, false), null);
  assert.deepEqual(await forwardDevice(deviceFullSync, false), {
    event: deviceFullSync,
  });
  assert.deepEqual(await forwardUser(userFullSync, false), {
    event: userFullSync,
  });
});
