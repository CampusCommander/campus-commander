import assert from 'node:assert/strict';
import test from 'node:test';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import {
  DEVICE_ORG_UNIT_TREE_DENIED_MESSAGE,
  deviceOrgUnitTreeMessage,
  deviceOrgUnitTreeSchema,
} from '@campus/application-contracts';
import {
  DEVICE_ORG_UNIT_SCOPE,
  DeviceOrgUnitTreeRoute,
} from './device-org-unit-tree.ts';

/**
 * The organization unit tree of the device editor on the cached hierarchy (slice 7c1 R2,
 * Rulings 4 and 8).
 *
 * G10 a stale read answers the cache at once and never fails on a start failure.
 * G12 the tree route keeps cc.device_writer and requireDeviceUpdateActions.
 * The route keeps no Google reader and no credential.
 */

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const correlationId = '22222222-2222-4222-8222-222222222222';
const jobId = '33333333-3333-4333-8333-333333333333';
const orgUnitScope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
  },
  expiresAt: '2026-10-21T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const connected = { customerId: customer, generation: 3 };
const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const FRESH_AT = new Date(NOW - 60 * 60 * 1000).toISOString();
const STALE_AT = new Date(NOW - 25 * 60 * 60 * 1000).toISOString();
const tree = [
  {
    orgUnitId: 'id:01',
    name: 'District',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 'id:02',
    name: 'School A',
    orgUnitPath: '/School A',
    parentOrgUnitId: 'id:01',
  },
  {
    orgUnitId: 'id:03',
    name: 'Class 1',
    orgUnitPath: '/School A/Class 1',
    parentOrgUnitId: 'id:02',
  },
];
const hierarchy = (refreshedAt, failure = null) => ({
  revision: 4,
  refreshedAt,
  unitCount: 3,
  failure,
});
const emptyHierarchy = (failure) => ({
  revision: 0,
  refreshedAt: null,
  unitCount: 0,
  failure,
});
const outcome = (over = {}) => ({
  status: 'completed',
  failure: null,
  timedOut: false,
  jobId,
  ...over,
});

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  call().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

/**
 * The tree port. `connection` models cc.device_writer, `authorize` models
 * DEVICE_UPDATE_ACTIONS, and `tree`, `refresh`, and `startStale` model the cached read and the
 * directory sync.
 */
function createRoute({
  current = connected,
  authorize,
  trees = [{ hierarchy: hierarchy(FRESH_AT), units: tree }],
  refresh = async () => outcome(),
  startStale = async () => jobId,
  options = {},
} = {}) {
  const calls = {
    connection: [],
    authorize: [],
    tree: [],
    refresh: [],
    startStale: [],
  };
  let treeIndex = 0;
  const nextTree = () => {
    const value = trees[Math.min(treeIndex, trees.length - 1)];
    treeIndex += 1;
    if (value instanceof Error) throw value;
    return value;
  };
  const route = new DeviceOrgUnitTreeRoute(
    {
      connection: async (received) => {
        calls.connection.push(received);
        return typeof current === 'function' ? current(received) : current;
      },
      authorize:
        authorize ??
        (async (received, customerId, receivedCorrelation) => {
          calls.authorize.push([received, customerId, receivedCorrelation]);
        }),
      tree: async (customerId) => {
        calls.tree.push(customerId);
        return nextTree();
      },
      refresh: async (received, customerId, receivedCorrelation, deadline) => {
        calls.refresh.push([
          received,
          customerId,
          receivedCorrelation,
          deadline,
        ]);
        const value = await refresh();
        if (value instanceof Error) throw value;
        return value;
      },
      startStale: async (received, customerId, receivedCorrelation) => {
        calls.startStale.push([received, customerId, receivedCorrelation]);
        return startStale();
      },
    },
    { now: () => NOW, ...options },
  );
  return { route, calls };
}

test('a fresh cache answers granted with the cached tree and starts no job', async () => {
  const { route, calls } = createRoute();
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.scope, orgUnitScope);
  assert.equal(answer.failure, null);
  assert.deepEqual(answer.orgUnits, tree);
  assert.equal(answer.observedAt, FRESH_AT);
  assert.equal(answer.stale, false);
  assert.equal(answer.refreshJobId, null);
  assert.deepEqual(answer, deviceOrgUnitTreeSchema.parse(answer));
  assert.deepEqual(Object.keys(answer).sort(), [
    'failure',
    'observedAt',
    'orgUnits',
    'refreshJobId',
    'scope',
    'stale',
    'state',
  ]);
  assert.deepEqual(calls.authorize, [[session, customer, correlationId]]);
  assert.deepEqual(calls.tree, [customer]);
  assert.deepEqual(calls.refresh, []);
  assert.deepEqual(calls.startStale, []);
});

test('G10: a stale cache answers at once and starts one job in the background', async () => {
  const { route, calls } = createRoute({
    trees: [{ hierarchy: hierarchy(STALE_AT), units: tree }],
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.observedAt, STALE_AT);
  assert.equal(answer.stale, true);
  assert.equal(answer.refreshJobId, jobId);
  assert.deepEqual(answer.orgUnits, tree);
  assert.deepEqual(calls.refresh, [], 'a stale read never waits for the job');
  assert.deepEqual(calls.startStale, [[session, customer, correlationId]]);
});

test('a refused stale start answers the cache with no refresh job', async () => {
  const { route, calls } = createRoute({
    trees: [{ hierarchy: hierarchy(STALE_AT), units: tree }],
    startStale: async () => null,
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.stale, true);
  assert.equal(answer.refreshJobId, null);
  assert.deepEqual(answer.orgUnits, tree);
  assert.equal(calls.startStale.length, 1);
});

test('G10: a start failure never fails a stale read and logs the failure', async () => {
  const { route, calls } = createRoute({
    trees: [{ hierarchy: hierarchy(STALE_AT), units: tree }],
    startStale: async () => {
      throw new Error('kestra unavailable');
    },
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.observedAt, STALE_AT);
  assert.equal(answer.stale, true);
  assert.equal(answer.refreshJobId, null);
  assert.deepEqual(answer.orgUnits, tree);
  assert.equal(calls.startStale.length, 1);
  assert.deepEqual(calls.refresh, []);
});

test('G3: the stale flag and the start agree on both sides of the window', async () => {
  const inside = new Date(NOW - 24 * 3_600_000 + 1_000).toISOString();
  const justInside = createRoute({
    trees: [{ hierarchy: hierarchy(inside), units: tree }],
  });
  const fresh = await justInside.route.read(session, correlationId);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.refreshJobId, null);
  assert.deepEqual(justInside.calls.startStale, []);

  const past = new Date(NOW - 24 * 3_600_000 - 1_000).toISOString();
  const justPast = createRoute({
    trees: [{ hierarchy: hierarchy(past), units: tree }],
  });
  const stale = await justPast.route.read(session, correlationId);
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshJobId, jobId);
  assert.equal(justPast.calls.startStale.length, 1);
});

test('a cache that no job ever filled starts the job and waits for the first tree', async () => {
  const { route, calls } = createRoute({
    trees: [
      { hierarchy: null, units: [] },
      { hierarchy: hierarchy(FRESH_AT, null), units: tree },
    ],
    refresh: async () => outcome(),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.stale, false);
  assert.equal(answer.refreshJobId, null);
  assert.deepEqual(answer.orgUnits, tree);
  assert.equal(answer.observedAt, FRESH_AT);
  assert.equal(calls.tree.length, 2);
  assert.deepEqual(calls.refresh, [[session, customer, correlationId, 30_000]]);
  assert.deepEqual(calls.startStale, []);
});

test('G12: a person without the update actions receives 403 and reads no cache', async () => {
  const { route, calls } = createRoute({
    authorize: async () => {
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    },
  });
  await assert.rejects(route.read(session, correlationId), (error) => {
    assert.ok(error instanceof ForbiddenException);
    assert.equal(error.getStatus(), 403);
    return true;
  });
  assert.deepEqual(calls.tree, [], 'a 403 reads no cache');
  assert.deepEqual(calls.refresh, [], 'a 403 starts no job');
  assert.deepEqual(calls.startStale, []);
});

test('a person with the actions and no connection answers 409 connection-required', async () => {
  const { route, calls } = createRoute({ current: null });
  const settled = await settle(() => route.read(session, correlationId));
  assert.ok(settled.error instanceof ConflictException);
  assert.equal(settled.error.getStatus(), 409);
  assert.deepEqual(settled.error.getResponse(), {
    reason: 'connection-required',
  });
  assert.deepEqual(calls.tree, []);
  assert.deepEqual(calls.refresh, []);
});

test('the setup scope list names the organization unit read scope', () => {
  assert.equal(DEVICE_ORG_UNIT_SCOPE, orgUnitScope);
});

test('a removed organization unit scope answers denied with the cached failure', async () => {
  const failed = emptyHierarchy('delegation-not-authorized');
  const { route } = createRoute({
    trees: [
      { hierarchy: null, units: [] },
      { hierarchy: failed, units: [] },
    ],
    refresh: async () =>
      outcome({ status: 'failed', failure: 'delegation-not-authorized' }),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'denied');
  assert.equal(answer.scope, orgUnitScope);
  assert.equal(answer.failure, 'delegation-not-authorized');
  assert.equal(answer.orgUnits, null);
  assert.equal(answer.stale, false);
  assert.equal(answer.refreshJobId, null);
  assert.equal(answer.observedAt, new Date(NOW).toISOString());
  assert.equal(
    deviceOrgUnitTreeMessage(answer),
    DEVICE_ORG_UNIT_TREE_DENIED_MESSAGE,
  );
  assert.match(DEVICE_ORG_UNIT_TREE_DENIED_MESSAGE, /orgunit\.readonly/);
  assert.equal(deviceOrgUnitTreeSchema.safeParse(answer).success, true);
});

test('a cached tree with a later failed execution still answers granted (Ruling 8)', async () => {
  const { route, calls } = createRoute({
    trees: [
      {
        hierarchy: hierarchy(FRESH_AT, 'quota'),
        units: tree,
      },
    ],
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'granted');
  assert.equal(answer.failure, null);
  assert.equal(answer.orgUnits.length, tree.length);
  assert.deepEqual(calls.startStale, []);
  assert.deepEqual(calls.refresh, []);
});

test('a scope mismatch is denied the same way', async () => {
  const { route } = createRoute({
    trees: [
      { hierarchy: null, units: [] },
      { hierarchy: emptyHierarchy('scope-mismatch'), units: [] },
    ],
    refresh: async () =>
      outcome({ status: 'failed', failure: 'scope-mismatch' }),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'denied');
  assert.equal(answer.failure, 'scope-mismatch');
  assert.equal(answer.orgUnits, null);
  assert.equal(
    deviceOrgUnitTreeMessage(answer),
    DEVICE_ORG_UNIT_TREE_DENIED_MESSAGE,
  );
});

test('every other failed execution answers unavailable with its code', async () => {
  for (const code of [
    'network-failure',
    'quota',
    'permission-denied',
    'invalid-response',
  ]) {
    const { route } = createRoute({
      trees: [
        { hierarchy: null, units: [] },
        { hierarchy: emptyHierarchy(code), units: [] },
      ],
      refresh: async () => outcome({ status: 'failed', failure: code }),
    });
    const answer = await route.read(session, correlationId);
    assert.equal(answer.state, 'unavailable', code);
    assert.equal(answer.failure, code);
    assert.equal(answer.orgUnits, null);
    assert.equal(deviceOrgUnitTreeMessage(answer), null);
  }
});

test('a timeout without a tree answers unavailable network-failure', async () => {
  const { route } = createRoute({
    trees: [
      { hierarchy: null, units: [] },
      { hierarchy: null, units: [] },
    ],
    refresh: async () =>
      outcome({
        status: 'timeout',
        failure: 'network-failure',
        timedOut: true,
      }),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'unavailable');
  assert.equal(answer.failure, 'network-failure');
  assert.equal(answer.orgUnits, null);
  assert.equal(answer.observedAt, new Date(NOW).toISOString());
  assert.equal(deviceOrgUnitTreeSchema.safeParse(answer).success, true);
});

test('a code outside the tree failure set answers request-failed', async () => {
  const { route } = createRoute({
    trees: [
      { hierarchy: null, units: [] },
      { hierarchy: null, units: [] },
    ],
    refresh: async () =>
      outcome({ status: 'failed', failure: 'connection-changed' }),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'unavailable');
  assert.equal(answer.failure, 'request-failed');
});

test('a refused start on an empty cache answers unavailable request-failed', async () => {
  const { route } = createRoute({
    trees: [{ hierarchy: null, units: [] }],
    refresh: async () => new Error('start refused'),
  });
  const answer = await route.read(session, correlationId);
  assert.equal(answer.state, 'unavailable');
  assert.equal(answer.failure, 'request-failed');
  assert.equal(answer.orgUnits, null);
});
