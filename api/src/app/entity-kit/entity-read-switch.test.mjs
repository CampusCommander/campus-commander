/**
 * The read scope switch of the gated read (S1 design 3.1 item 5, 3.2, 3.3, 3.6; EC1, EC10).
 *
 * The gate row names the coverage, so the switch reads it once and hands every read its scope.
 * Any answer outside `all` and `scoped` stops the read before it runs. A scoped page total keeps
 * the grid WHERE, so the page total equals the grid `matching` (section 3.6).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { entityRead } from './entity-read.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { entityInventorySql } from './entity-sql.ts';
import { testEntity } from './test-entity.mjs';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';

const customer = 'C0123456';
const actor = ['f1e2d3c4-0000-4000-8000-000000000001', 7];

function clientOf(rows) {
  const statements = [];
  return {
    statements,
    async query(text, values) {
      statements.push({ text, values });
      return { rows };
    },
  };
}

function gateRow(over = {}) {
  return {
    customer_id: customer,
    generation: 7,
    coverage: 'scoped',
    scope_revision: 4,
    covers_domain: false,
    ...over,
  };
}

test('R1 coverage all hands run the frozen FULL_ACCESS object', async () => {
  let seen = null;
  const answer = await entityRead(
    testEntity,
    clientOf([gateRow({ coverage: 'all', covers_domain: true })]),
    actor,
    async (_client, _customerId, _generation, scope) => {
      seen = scope;
      return 'ran';
    },
    'empty',
  );
  assert.equal(answer, 'ran');
  assert.equal(seen, FULL_ACCESS);
});

test('R1 a scoped row builds the member of S1 design 3.2', async () => {
  let seen = null;
  await entityRead(
    testEntity,
    clientOf([gateRow({ covers_domain: true, scope_revision: '4' })]),
    actor,
    async (_client, _customerId, _generation, scope) => {
      seen = scope;
    },
    'empty',
  );
  assert.deepEqual(seen, {
    coverage: 'scoped',
    principalId: actor[0],
    actions: [testEntity.readAction],
    revision: 4,
    coversDomain: true,
  });
});

test('R1 an unknown coverage, a non-string principal, and a bad revision stop the read', async () => {
  const cases = [
    ['an unknown coverage', gateRow({ coverage: 'ou' })],
    ['a missing coverage', gateRow({ coverage: undefined })],
    ['a null coverage', gateRow({ coverage: null })],
    ['a revision of 0', gateRow({ scope_revision: 0 })],
    ['a revision that is not a number', gateRow({ scope_revision: 'x' })],
  ];
  for (const [name, row] of cases) {
    let ran = false;
    await assert.rejects(
      entityRead(
        testEntity,
        clientOf([row]),
        actor,
        async () => {
          ran = true;
        },
        'empty',
      ),
      TypeError,
      name,
    );
    assert.equal(ran, false, name);
  }
  let ran = false;
  await assert.rejects(
    entityRead(
      testEntity,
      clientOf([gateRow()]),
      [42, 7],
      async () => {
        ran = true;
      },
      'empty',
    ),
    TypeError,
  );
  assert.equal(ran, false);
});

test('R1 a gate row without a customer answers empty before any switch', async () => {
  const client = clientOf([{ customer_id: null }]);
  let ran = false;
  const answer = await entityRead(
    testEntity,
    client,
    actor,
    async () => {
      ran = true;
    },
    'empty',
  );
  assert.equal(answer, 'empty');
  assert.equal(ran, false);
});

test('R2 both gate statements name cc.entity_read_scope with five columns and bind two values', () => {
  const expected = (type) =>
    `SELECT r.customer_id,r.generation,r.coverage,r.scope_revision,r.covers_domain FROM cc.entity_read_scope($1,$2,'${type}') r`;
  assert.equal(deviceDescriptor.gateSql, expected('device'));
  assert.equal(userDescriptor.gateSql, expected('user'));
  for (const descriptor of [deviceDescriptor, userDescriptor]) {
    assert.equal(descriptor.gateSql.includes('$3'), false);
  }
});

test('R3 the FULL_ACCESS page total keeps the base statement', () => {
  const device = entityInventorySql(deviceDescriptor, FULL_ACCESS, customer);
  assert.equal(
    device.text,
    'SELECT device_count,observed_at FROM cc.device_sync_state WHERE customer_id=$1',
  );
  assert.deepEqual(device.values, [customer]);
  const user = entityInventorySql(userDescriptor, FULL_ACCESS, customer);
  assert.equal(
    user.text,
    'SELECT user_count,observed_at FROM cc.user_sync_state WHERE customer_id=$1',
  );
  assert.deepEqual(user.values, [customer]);
});

test('R3 the scoped page total holds the grid WHERE and no session value', () => {
  const scope = {
    coverage: 'scoped',
    principalId: 'f1e2d3c4-0000-4000-8000-000000000001',
    actions: ['devices:read'],
    revision: 2,
    coversDomain: false,
  };
  const statement = entityInventorySql(deviceDescriptor, scope, customer);
  assert.equal(statement.values[0], customer);
  assert.equal(statement.values[1], scope.principalId);
  assert.equal(statement.values[2], 'devices:read');
  assert.match(statement.text, /^SELECT \(SELECT count\(\*\)::integer FROM /);
  assert.match(statement.text, /cc\.access_scope_paths/);
  assert.match(statement.text, /s\.org_unit_path=d\.org_unit_path/);
  assert.match(
    statement.text,
    /AS device_count,observed_at FROM cc\.device_sync_state WHERE customer_id=\$1$/,
  );
  assert.equal(statement.text.includes(scope.principalId), false);
  assert.equal(statement.text.includes('devices:read'), false);

  const userScope = { ...scope, actions: ['users:read'] };
  const users = entityInventorySql(userDescriptor, userScope, customer);
  assert.match(
    users.text,
    /AS user_count,observed_at FROM cc\.user_sync_state WHERE customer_id=\$1$/,
  );
  assert.deepEqual(users.values, [customer, scope.principalId, 'users:read']);
});

test('R3 an unknown coverage throws through the page total', () => {
  assert.throws(
    () =>
      entityInventorySql(
        deviceDescriptor,
        { coverage: 'ou', principalId: 'p', actions: [], revision: 1 },
        customer,
      ),
    TypeError,
  );
});
