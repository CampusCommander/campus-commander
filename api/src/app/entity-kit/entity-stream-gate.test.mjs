/**
 * The open rule, the no-audit probe, and the gate statement of the entity kit (design section 5,
 * the five gate steps, and section 6, N8 and N9, card EK-B4).
 *
 * The descriptor names the read action and the gate statement, so no kit branch names an entity
 * (eng-lead rule 2). The gate table of Scope item 8 keeps each entity rule on its descriptor.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ForbiddenException } from '@nestjs/common';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { feedReadable, openFeed } from './entity-stream.ts';
import { FULL_ACCESS } from './entity-scope.ts';

const CUSTOMER = 'C0123456';
const OTHER = 'C0999999';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '22222222-2222-4222-8222-222222222222';

/** One session with the grants that the case names. */
const session = (grants = []) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants,
    // Each asset grant of the case holds the equal coverage entry (S1 design EC2).
    assetCoverage: grants
      .filter((grant) => ASSET_ACTIONS.includes(grant.action))
      .map((grant) => ({ action: grant.action, coverage: 'all' })),
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});
const platformGrant = (action) => ({
  action,
  scope: { kind: 'platform' },
});

/**
 * One open-feed port. `authorize` answers the coverage entry of the session, as
 * `AuthService.authorizeCoverage` does, `scope` answers one gated read, and all three reads
 * record their order.
 */
function port({
  syncState = { customerId: CUSTOMER },
  syncError = null,
  authorizeError = null,
  coverage = 'all',
  scopeState = FULL_ACCESS,
  scopeError = null,
} = {}) {
  const calls = { order: [], sync: [], authorize: [], scope: [] };
  return {
    calls,
    port: {
      async sync(seen) {
        calls.order.push('sync');
        calls.sync.push(seen);
        if (syncError) throw syncError;
        return typeof syncState === 'function' ? syncState(seen) : syncState;
      },
      async authorize(seen, action, customerId, correlationId) {
        calls.order.push('authorize');
        calls.authorize.push([action, customerId, correlationId]);
        if (authorizeError) throw authorizeError;
        if (
          !seen.identity.assetCoverage.some((entry) => entry.action === action)
        )
          throw new ForbiddenException();
        return coverage;
      },
      async scope(seen) {
        calls.order.push('scope');
        calls.scope.push(seen);
        if (scopeError) throw scopeError;
        return typeof scopeState === 'function' ? scopeState(seen) : scopeState;
      },
    },
  };
}

test('openFeed answers FULL_ACCESS and reads the sync state before authorize', async () => {
  const probe = port();
  const reader = session([platformGrant('devices:read')]);

  const opened = await openFeed(
    deviceDescriptor,
    probe.port,
    reader,
    CUSTOMER,
    CORRELATION,
  );

  assert.deepEqual(opened, {
    sync: { customerId: CUSTOMER },
    scope: FULL_ACCESS,
    coverage: 'all',
  });
  assert.equal(opened.scope, FULL_ACCESS);
  // The sync read comes first, then the coverage rule, then the one gated read of the scope.
  assert.deepEqual(probe.calls.order, ['sync', 'authorize', 'scope']);
  assert.deepEqual(probe.calls.authorize, [
    ['devices:read', CUSTOMER, CORRELATION],
  ]);
});

test('each descriptor asks the read action of its own entity', async () => {
  const devices = session([platformGrant('devices:read')]);
  const users = session([platformGrant('users:read')]);

  const deviceProbe = port();
  const device = await openFeed(
    deviceDescriptor,
    deviceProbe.port,
    devices,
    CUSTOMER,
    CORRELATION,
  );
  assert.equal(device.scope, FULL_ACCESS);
  assert.deepEqual(deviceProbe.calls.authorize, [
    ['devices:read', CUSTOMER, CORRELATION],
  ]);

  const userProbe = port();
  const user = await openFeed(
    userDescriptor,
    userProbe.port,
    users,
    CUSTOMER,
    CORRELATION,
  );
  assert.equal(user.scope, FULL_ACCESS);
  assert.deepEqual(userProbe.calls.authorize, [
    ['users:read', CUSTOMER, CORRELATION],
  ]);

  // A session with only the other action opens neither feed.
  assert.equal(
    await openFeed(deviceDescriptor, port().port, users, CUSTOMER, CORRELATION),
    null,
  );
  assert.equal(
    await openFeed(userDescriptor, port().port, devices, CUSTOMER, CORRELATION),
    null,
  );
});

test('openFeed answers null on a ForbiddenException of either read', async () => {
  // The protected sync read denies a caller without the action before authorize runs.
  const deniedSync = port({ syncError: new ForbiddenException() });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      deniedSync.port,
      session([platformGrant('jobs:read')]),
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(deniedSync.calls.authorize, []);
  // The audit rule denies a caller that the sync read let through.
  const deniedAuthorize = port({ authorizeError: new ForbiddenException() });
  assert.equal(
    await openFeed(
      userDescriptor,
      deniedAuthorize.port,
      session([platformGrant('devices:read')]),
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(deniedAuthorize.calls.order, ['sync', 'authorize']);
});

test('openFeed refuses a store failure of either read', async () => {
  const syncFailure = port({
    syncError: new Error('device-store-unavailable'),
  });
  await assert.rejects(
    () =>
      openFeed(
        deviceDescriptor,
        syncFailure.port,
        session([platformGrant('devices:read')]),
        CUSTOMER,
        CORRELATION,
      ),
    /device-store-unavailable/,
  );
  assert.deepEqual(syncFailure.calls.authorize, []);
  const authorizeFailure = port({
    authorizeError: new Error('audit-store-unavailable'),
  });
  await assert.rejects(
    () =>
      openFeed(
        deviceDescriptor,
        authorizeFailure.port,
        session([platformGrant('devices:read')]),
        CUSTOMER,
        CORRELATION,
      ),
    /audit-store-unavailable/,
  );
});

test('openFeed answers null without authorize for the sync of another customer', async () => {
  const probe = port({ syncState: { customerId: OTHER } });
  assert.equal(
    await openFeed(
      deviceDescriptor,
      probe.port,
      session([platformGrant('devices:read')]),
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(probe.calls.authorize, []);
  // A customer without a sync reads null the same way.
  const missing = port({ syncState: null });
  assert.equal(
    await openFeed(
      userDescriptor,
      missing.port,
      session([platformGrant('users:read')]),
      CUSTOMER,
      CORRELATION,
    ),
    null,
  );
  assert.deepEqual(missing.calls.authorize, []);
});

test('feedReadable asks the read action of its descriptor without an audit row', () => {
  const devices = session([platformGrant('devices:read')]);
  const users = session([platformGrant('users:read')]);
  assert.equal(feedReadable(deviceDescriptor, 3, devices, CUSTOMER), true);
  assert.equal(feedReadable(userDescriptor, 3, users, CUSTOMER), true);
  // A session with only the other action reads false.
  assert.equal(feedReadable(deviceDescriptor, 3, users, CUSTOMER), false);
  assert.equal(feedReadable(userDescriptor, 3, devices, CUSTOMER), false);
  // A platform grant covers every customer, and a grant of another customer opens nothing.
  assert.equal(
    feedReadable(
      deviceDescriptor,
      3,
      session([{ action: 'devices:read', scope: { kind: 'platform' } }]),
      CUSTOMER,
    ),
    true,
  );
  // The coverage entry is the whole rule, so the customer decides nothing here (S1 design 3.4).
  assert.equal(feedReadable(userDescriptor, 3, users, OTHER), true);
  // jobs:read and jobs:manage open no entity feed.
  assert.equal(
    feedReadable(
      deviceDescriptor,
      3,
      session([platformGrant('jobs:read')]),
      CUSTOMER,
    ),
    false,
  );
  assert.equal(
    feedReadable(
      userDescriptor,
      3,
      session([platformGrant('jobs:manage')]),
      CUSTOMER,
    ),
    false,
  );
  // Authorization applies in phase 3 only, as `authorizeAction` decides it.
  assert.equal(feedReadable(deviceDescriptor, 2, devices, CUSTOMER), false);
  assert.equal(feedReadable(userDescriptor, undefined, users, CUSTOMER), false);
});

test('each gate statement calls the one gate with the type of its entity', () => {
  assert.equal(
    deviceDescriptor.gateSql,
    "SELECT r.customer_id,r.generation,r.coverage,r.scope_revision,r.covers_domain FROM cc.entity_read_scope($1,$2,'device') r",
  );
  assert.equal(
    userDescriptor.gateSql,
    "SELECT r.customer_id,r.generation,r.coverage,r.scope_revision,r.covers_domain FROM cc.entity_read_scope($1,$2,'user') r",
  );
  // The value list stays the actor pair, so every route keeps its values.
  assert.equal(deviceDescriptor.gateSql.match(/\$\d/g).join(','), '$1,$2');
  assert.equal(userDescriptor.gateSql.match(/\$\d/g).join(','), '$1,$2');
});
