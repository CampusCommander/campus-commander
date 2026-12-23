/**
 * The seven scope-clause callers and the feed callbacks of OU slice S1 (S1 design :109, 3.2).
 *
 * Each builder passes its values array, so the scoped clause binds the principal and the read
 * action. The selection reads keep the limit in its own placeholder. The inventory builder
 * refuses the scoped member, and the feed forwards no ID for it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deviceQuerySchema,
  userQuerySchema,
} from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { selectionTargetsSql, userDescriptor } from '../users/user-query.ts';
import { entityFeed } from './entity-stream.ts';
import {
  entityDetailSql,
  entityOrgUnitsSql,
  entityPageSql,
  entityRowsByIdSql,
  entitySelectionIdsSql,
  entityInventorySql,
} from './entity-sql.ts';

const customer = 'C0123456';
const principalId = '11111111-1111-4111-8111-111111111111';
const scoped = {
  coverage: 'scoped',
  principalId,
  actions: ['devices:read', 'users:read'],
  revision: 9,
  coversDomain: false,
};

const deviceSelection = {
  terms: [],
  groups: [],
  additions: [],
  exceptions: [],
};
const userSelection = { terms: [], additions: [], exceptions: [] };
const writeSession = {
  principalId,
  revision: 9,
  assetCoverage: [
    { action: 'users:write', coverage: 'scoped' },
    { action: 'users:bulk-actions', coverage: 'scoped' },
  ],
};

/** Assert one scoped statement names its two clause values in its own placeholders. */
function assertClause(statement, action) {
  const clauses = [
    ...statement.text.matchAll(
      /EXISTS\(SELECT 1 FROM cc\.access_scope_paths ([^)]*)\)/g,
    ),
  ];
  const numbers = clauses
    .map((match) => [...match[1].matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))
    .find((candidate) => statement.values[candidate[1] - 1] === action);
  assert.ok(numbers, `The statement holds the clause of ${action}.`);
  assert.equal(statement.values[0], customer);
  assert.equal(statement.values[numbers[0] - 1], principalId);
  assert.equal(statement.values[numbers[1] - 1], action);
  assert.ok(
    !statement.text.includes(principalId),
    'The text holds no principal.',
  );
  assert.ok(!statement.text.includes(action), 'The text holds no action.');
}

test('Q1: the six statement builders bind the scoped clause', () => {
  const query = deviceQuerySchema.parse({});
  const page = entityPageSql(deviceDescriptor, scoped, customer, query);
  assertClause(page.rows, 'devices:read');
  assertClause(page.count, 'devices:read');
  assertClause(
    entityRowsByIdSql(deviceDescriptor, scoped, customer, [
      { id: 'd1', version: null },
    ]),
    'devices:read',
  );
  assertClause(
    entityDetailSql(deviceDescriptor, scoped, customer, 'd1'),
    'devices:read',
  );
  assertClause(
    entityOrgUnitsSql(deviceDescriptor, scoped, customer),
    'devices:read',
  );
  assertClause(
    entitySelectionIdsSql(deviceDescriptor, scoped, customer, deviceSelection),
    'devices:read',
  );
  const targets = selectionTargetsSql(
    scoped,
    customer,
    userSelection,
    100_001,
    writeSession,
  );
  assertClause(targets, 'users:read');
  assertClause(targets, 'users:write');
  assertClause(targets, 'users:bulk-actions');
});

test('Q2: the selection reads bind the limit in the LIMIT placeholder', () => {
  for (const [statement, limitValue] of [
    [
      entitySelectionIdsSql(
        deviceDescriptor,
        scoped,
        customer,
        deviceSelection,
        42,
      ),
      42,
    ],
    [selectionTargetsSql(scoped, customer, userSelection, 7, writeSession), 7],
  ]) {
    const limit = /LIMIT \$(\d+)/.exec(statement.text);
    assert.ok(limit, 'The statement holds a bounded limit.');
    assert.equal(Number(limit[1]), statement.values.length);
    assert.equal(statement.values.at(-1), limitValue);
    const clause = /EXISTS\(SELECT 1 FROM cc\.access_scope_paths [^)]*\)/.exec(
      statement.text,
    );
    const numbers = [...clause[0].matchAll(/\$(\d+)/g)].map((match) =>
      Number(match[1]),
    );
    assert.ok(
      Math.max(...numbers) < Number(limit[1]),
      'The scope precedes the limit.',
    );
  }
});

test('Q3: the inventory builder counts the scoped page total with the grid WHERE', () => {
  const statement = entityInventorySql(deviceDescriptor, scoped, customer);
  assertClause(statement, 'devices:read');
  // The statement counts the in-scope live rows through the grid WHERE builder, so the page
  // total and the grid `matching` read one predicate (S1 design 3.6).
  assert.match(
    statement.text,
    /^SELECT \(SELECT count\(\*\)::integer FROM cc\.device_sync_state s JOIN cc\.devices d ON d\.customer_id=s\.customer_id WHERE s\.customer_id=\$1 AND d\.removed_at IS NULL AND EXISTS\(/,
  );
  assert.match(
    statement.text,
    /\) AS device_count,observed_at FROM cc\.device_sync_state WHERE customer_id=\$1$/,
  );
  const users = entityInventorySql(userDescriptor, scoped, customer);
  assertClause(users, 'users:read');
  assert.match(
    users.text,
    /\) AS user_count,observed_at FROM cc\.user_sync_state WHERE customer_id=\$1$/,
  );
});

test('F1: the feed forwards the in-scope IDs and the in-scope count of the scoped member', async () => {
  const asked = [];
  const feed = entityFeed(deviceDescriptor, scoped, {
    seesEveryJob: false,
    visibleJob: async () => null,
    sync: async () => null,
    // One read answers both lists. The removed row keeps its stored path (kit gap 9, EC9).
    inScope: async (ids) => {
      asked.push(ids);
      return ids.filter((id) => id === 'd1' || id === 'd3');
    },
    count: async (state) => ({ ...state, deviceCount: 1 }),
  });
  assert.deepEqual(
    await feed.forward(
      {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['d1', 'd2'],
        removedIds: ['d3', 'd4'],
      },
      false,
    ),
    {
      event: {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['d1'],
        removedIds: ['d3'],
      },
    },
  );
  assert.deepEqual(
    asked,
    [['d1', 'd2', 'd3', 'd4']],
    'The scoped batch runs one read of both lists.',
  );
  const state = {
    customerId: customer,
    generation: 1,
    status: 'ready',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    deviceCount: 9,
    failure: null,
    telemetryFailure: null,
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    stale: false,
  };
  assert.deepEqual(
    await feed.forward(
      { type: 'full-sync', entityType: 'device', sync: state },
      false,
    ),
    {
      event: {
        type: 'full-sync',
        entityType: 'device',
        sync: { ...state, deviceCount: 1 },
      },
    },
  );
});
