/**
 * The shared Refresh Selected (design section 5, the fourth EK-B3 Refresh row, and section 9.4).
 *
 * The scope is a required argument, and `FULL_ACCESS` adds no statement, no parameter, and no
 * ID filter. The two `BASE` literals come from the old twins at 1871825e, which built their
 * statement with `entitySelectionIdsSql(descriptor, FULL_ACCESS, customerId, state)`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConflictException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { selectionStorageKey } from './entity-selection.ts';
import {
  MAX_SELECTION_REFRESH,
  EntitySelectionRefresh,
  selectionRefreshStatus,
} from './entity-selection-refresh.ts';
import { testEntity } from './test-entity.mjs';

const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    permissionVersion: 4,
  },
};
const customer = 'C0123456';
const correlation = '22222222-2222-4222-8222-222222222222';
const key = { gridId: 'items', tabId: 'tab' };
const actor = [session.identity.id, session.identity.permissionVersion];

/** The two base statements, printed by the old twins at 1871825e. */
const BASE = {
  device: {
    text: 'SELECT d.device_id,d.serial_number,d.org_unit_path,d.annotated_location,d.annotated_user,d.notes,d.status,d.status_observed_at,d.last_entity_sync,d.removed_at FROM cc.device_sync_state s JOIN cc.devices d ON d.customer_id=s.customer_id WHERE s.customer_id=$1 AND ((d.removed_at IS NULL AND d.model ILIKE $2) OR d.device_id=ANY($3::text[])) AND NOT d.device_id=ANY($4::text[]) ORDER BY d.device_id LIMIT $5',
    values: [customer, '%Latitude%', ['d1'], ['d2'], 100_001],
  },
  user: {
    text: 'SELECT u.user_id,u.removed_at FROM cc.user_sync_state s JOIN cc.users u ON u.customer_id=s.customer_id WHERE s.customer_id=$1 AND ((u.removed_at IS NULL AND lower(u.department)=lower($2)) OR u.user_id=ANY($3::text[])) AND NOT u.user_id=ANY($4::text[]) ORDER BY u.user_id LIMIT $5',
    values: [customer, 'Science', ['u1'], ['u2'], 100_001],
  },
};

const deviceState = {
  terms: [[{ field: 'model', operator: 'contains', value: 'Latitude' }]],
  groups: [],
  additions: ['d1'],
  exceptions: ['d2'],
};
const userState = {
  terms: [[{ field: 'department', operator: 'equals', value: 'Science' }]],
  additions: ['u1'],
  exceptions: ['u2'],
};

function fakes(
  descriptor,
  { raw, rows = [], getFails = false, queryFails = false } = {},
) {
  const calls = { keys: [], statements: [], dispatches: [] };
  const cache = {
    async get(name) {
      calls.keys.push(name);
      if (getFails) throw new Error('redis down');
      return raw ?? null;
    },
  };
  const database = {
    async transaction(run) {
      return run({
        async query(text, values) {
          calls.statements.push({ text, values });
          if (queryFails) throw new Error('store down');
          return { rows };
        },
      });
    },
  };
  const refresh = {
    async request(actorPair, customerId, ids, correlationId) {
      calls.dispatches.push({ actorPair, customerId, ids, correlationId });
      return 'job-1';
    },
  };
  return {
    calls,
    refresh: new EntitySelectionRefresh(descriptor, database, cache, refresh),
  };
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  Promise.resolve(call).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('a new job answers 201 and an all-claimed selection answers 200', () => {
  assert.equal(selectionRefreshStatus({ jobId: 'job-1', selected: 3 }), 201);
  assert.equal(selectionRefreshStatus({ jobId: null, selected: 3 }), 200);
});

test('the test entity resolves its selection and starts one job', async () => {
  const state = {
    terms: [],
    additions: ['i1', 'i2'],
    exceptions: [],
  };
  const { calls, refresh } = fakes(testEntity, {
    raw: JSON.stringify(state),
    rows: [
      { item_id: 'i2' },
      { item_id: 'i1' },
      { item_id: 'i3', removed_at: '2026-01-01T00:00:00.000Z' },
      { item_id: 'not a plain id!' },
    ],
  });
  const answer = await refresh.request(
    FULL_ACCESS,
    session,
    customer,
    key,
    correlation,
  );
  assert.deepEqual(answer, { jobId: 'job-1', selected: 2 });
  assert.deepEqual(calls.keys, [
    'cc:item-selection:' + '11111111-1111-4111-8111-111111111111:items:tab',
  ]);
  assert.equal(calls.statements.length, 1);
  assert.deepEqual(calls.statements[0].values, [
    customer,
    ['i1', 'i2'],
    100_001,
  ]);
  // The removed row and the non-plain ID stay out of the job, as the preview does.
  assert.deepEqual(calls.dispatches, [
    {
      actorPair: actor,
      customerId: customer,
      ids: ['i2', 'i1'],
      correlationId: correlation,
    },
  ]);
});

test('a device group alone starts a job', async () => {
  const group = {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: ['/A'] }],
    by: ['orgUnitPath'],
    route: ['/A'],
  };
  const state = { terms: [], groups: [group], additions: [], exceptions: [] };
  const { calls, refresh } = fakes(deviceDescriptor, {
    raw: JSON.stringify(state),
    rows: [{ device_id: 'd1' }],
  });
  const answer = await refresh.request(
    FULL_ACCESS,
    session,
    customer,
    key,
    correlation,
  );
  assert.deepEqual(answer, { jobId: 'job-1', selected: 1 });
  assert.equal(calls.statements.length, 1);
});

test('the stored selection read uses the key of its entity', async () => {
  for (const [descriptor, prefix] of [
    [deviceDescriptor, 'cc:device-selection:'],
    [userDescriptor, 'cc:user-selection:'],
    [testEntity, 'cc:item-selection:'],
  ]) {
    const { calls, refresh } = fakes(descriptor, { raw: null });
    await settle(
      refresh.request(FULL_ACCESS, session, customer, key, correlation),
    );
    assert.deepEqual(calls.keys, [
      selectionStorageKey(descriptor, session.identity.id, key),
    ]);
    assert.equal(calls.keys[0].startsWith(prefix), true);
  }
});

test('each entity answers its own 503 store reason', async () => {
  for (const [descriptor, reason] of [
    [deviceDescriptor, 'device-store-unavailable'],
    [userDescriptor, 'user-store-unavailable'],
    [testEntity, 'item-store-unavailable'],
  ]) {
    const failingRead = fakes(descriptor, { getFails: true });
    const readAnswer = await settle(
      failingRead.refresh.request(
        FULL_ACCESS,
        session,
        customer,
        key,
        correlation,
      ),
    );
    assert.equal(readAnswer.error instanceof ServiceUnavailableException, true);
    assert.equal(readAnswer.error.getResponse().reason, reason);

    const failingQuery = fakes(descriptor, {
      raw: JSON.stringify({ terms: [], additions: ['x1'], exceptions: [] }),
      queryFails: true,
    });
    const queryAnswer = await settle(
      failingQuery.refresh.request(
        FULL_ACCESS,
        session,
        customer,
        key,
        correlation,
      ),
    );
    assert.equal(
      queryAnswer.error instanceof ServiceUnavailableException,
      true,
    );
    assert.equal(queryAnswer.error.getResponse().reason, reason);
  }
});

test('a lapsed selection answers 409 with its expiry time', async () => {
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const { calls, refresh } = fakes(testEntity, {
    raw: JSON.stringify({
      terms: [],
      additions: ['i1'],
      exceptions: [],
      changedAt: '2029-12-31T11:00:00.000Z',
    }),
  });
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const answer = await settle(
      refresh.request(FULL_ACCESS, session, customer, key, correlation),
    );
    assert.equal(answer.error instanceof ConflictException, true);
    assert.deepEqual(answer.error.getResponse(), {
      reason: 'selection-expired',
      expiredAt: '2029-12-31T23:00:00.000Z',
    });
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(
    calls.statements,
    [],
    'An expired selection runs no statement.',
  );
  assert.deepEqual(calls.dispatches, [], 'An expired selection starts no job.');
});

test('an empty selection answers 422 nothing-selected', async () => {
  const { calls, refresh } = fakes(testEntity, {
    raw: JSON.stringify({ terms: [], additions: [], exceptions: [] }),
  });
  const answer = await settle(
    refresh.request(FULL_ACCESS, session, customer, key, correlation),
  );
  assert.equal(answer.error instanceof UnprocessableEntityException, true);
  assert.equal(answer.error.getResponse().reason, 'nothing-selected');
  assert.deepEqual(calls.statements, []);
});

test('a selection over the refresh bound answers 422 selection-too-large', async () => {
  assert.equal(MAX_SELECTION_REFRESH, 100_000);
  const rows = new Array(MAX_SELECTION_REFRESH + 1);
  const { calls, refresh } = fakes(testEntity, {
    raw: JSON.stringify({ terms: [], additions: ['i1'], exceptions: [] }),
    rows,
  });
  const answer = await settle(
    refresh.request(FULL_ACCESS, session, customer, key, correlation),
  );
  assert.equal(answer.error instanceof UnprocessableEntityException, true);
  assert.equal(answer.error.getResponse().reason, 'selection-too-large');
  assert.deepEqual(calls.dispatches, []);
});

test('a selection whose rows all left answers 422 nothing-selected', async () => {
  const { refresh } = fakes(testEntity, {
    raw: JSON.stringify({ terms: [], additions: ['i1'], exceptions: [] }),
    rows: [{ item_id: 'i1', removed_at: '2026-01-01T00:00:00.000Z' }],
  });
  const answer = await settle(
    refresh.request(FULL_ACCESS, session, customer, key, correlation),
  );
  assert.equal(answer.error instanceof UnprocessableEntityException, true);
  assert.equal(answer.error.getResponse().reason, 'nothing-selected');
});

test('the request refuses a missing, undefined, or null scope', async () => {
  const { calls, refresh } = fakes(testEntity, { raw: null });
  for (const scope of [undefined, null]) {
    await assert.rejects(
      refresh.request(scope, session, customer, key, correlation),
      TypeError,
    );
  }
  await assert.rejects(refresh.request(), TypeError);
  assert.deepEqual(calls.keys, [], 'A refused scope reads no stored value.');
  assert.deepEqual(calls.statements, [], 'A refused scope runs no statement.');
});

test('FULL_ACCESS runs the base statement of each entity', async () => {
  for (const [descriptor, state, base] of [
    [deviceDescriptor, deviceState, BASE.device],
    [userDescriptor, userState, BASE.user],
  ]) {
    const { calls, refresh } = fakes(descriptor, {
      raw: JSON.stringify(state),
      rows: [],
    });
    const answer = await settle(
      refresh.request(FULL_ACCESS, session, customer, key, correlation),
    );
    // Every row was removed from the store, so this answer is the empty one.
    assert.equal(answer.error.getResponse().reason, 'nothing-selected');
    assert.equal(calls.statements.length, 1, 'FULL_ACCESS adds no statement.');
    assert.deepEqual(calls.statements[0], base);
  }
});
