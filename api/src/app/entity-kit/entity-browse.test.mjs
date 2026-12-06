/**
 * The shared browse reads (design sections 5, 6.2, and 9.4, card EK-B2).
 *
 * The page total, the grid page, the row reads, the freshness state, the detail row, and the
 * OrgUnit list take the descriptor first and the scope as a required argument.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityBrowse, inventory } from './entity-browse.ts';
import { EntityPager } from './entity-pager.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { entityInventorySql } from './entity-sql.ts';
import { testEntity } from './test-entity.mjs';

const customerId = 'C0123456';
const query = {
  predicates: [],
  sort: { field: 'name', direction: 'asc' },
  offset: 0,
  limit: 10,
};

/** An in-memory Redis with the calls that the pager makes. */
function memoryCache() {
  const strings = new Map();
  const lists = new Map();
  return {
    strings,
    lists,
    async get() {
      return null;
    },
    async getMany(keys) {
      return keys.map((key) => strings.get(key) ?? null);
    },
    async listSlice(key, start, count) {
      const ids = lists.get(key) ?? [];
      return { length: ids.length, ids: ids.slice(start, start + count) };
    },
    async replaceList(key, ids) {
      lists.set(key, [...ids]);
    },
    async remove(key) {
      lists.delete(key);
      return 1;
    },
  };
}

const browseOf = (descriptor) =>
  new EntityBrowse(descriptor, new EntityPager(descriptor, memoryCache()));

/** A read client of the test entity that records every statement in order. */
function testClient(calls) {
  return {
    async query(text, values) {
      if (text.includes('item_count')) {
        calls.push('inventory');
        return {
          rows: [
            { item_count: 3, observed_at: new Date('2026-12-01T00:00:00Z') },
          ],
        };
      }
      if (text.includes('AS matching')) {
        calls.push('count');
        return { rows: [{ matching: 1 }] };
      }
      if (text.includes('last_entity_sync<')) {
        calls.push('stale');
        return { rows: [] };
      }
      if (text.includes('AS entry_version')) {
        calls.push('by-ids');
        return { rows: [{ item_id: 'i1', entry_version: 1, name: 'Row i1' }] };
      }
      if (text.includes('SELECT i.item_id')) {
        calls.push('ids');
        return { rows: [{ item_id: 'i1' }] };
      }
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
}

test('the inventory statement of each entity keeps the bytes of its service', () => {
  assert.deepEqual(
    entityInventorySql(deviceDescriptor, FULL_ACCESS, customerId),
    {
      text: 'SELECT device_count,observed_at FROM cc.device_sync_state WHERE customer_id=$1',
      values: [customerId],
    },
  );
  assert.deepEqual(
    entityInventorySql(userDescriptor, FULL_ACCESS, customerId),
    {
      text: 'SELECT user_count,observed_at FROM cc.user_sync_state WHERE customer_id=$1',
      values: [customerId],
    },
  );
});

test('inventory answers the published total and the time of the observation', async () => {
  const calls = [];
  const filled = {
    async query(text, values) {
      calls.push(values[0]);
      return {
        rows: [
          { device_count: 7, observed_at: new Date('2026-12-01T06:30:00Z') },
        ],
      };
    },
  };
  assert.deepEqual(
    await inventory(deviceDescriptor, FULL_ACCESS, filled, customerId),
    {
      total: 7,
      observedAt: '2026-12-01T06:30:00.000Z',
    },
  );
  assert.deepEqual(calls, [customerId]);
  const empty = { query: async () => ({ rows: [] }) };
  assert.deepEqual(
    await inventory(userDescriptor, FULL_ACCESS, empty, customerId),
    {
      total: 0,
      observedAt: null,
    },
  );
});

test('every browse read refuses a missing scope', async () => {
  const browse = browseOf(testEntity);
  const calls = [];
  const client = testClient(calls);
  const selection = async () => null;
  await assert.rejects(
    inventory(testEntity, undefined, client, customerId),
    TypeError,
  );
  await assert.rejects(
    browse.page(undefined, {
      client,
      customerId,
      connectionGeneration: 1,
      actor: ['p1', 1],
      query,
      selection,
    }),
    TypeError,
  );
  await assert.rejects(
    browse.rowsById(undefined, client, customerId, ['i1']),
    TypeError,
  );
  await assert.rejects(
    browse.freshness(undefined, { client, customerId, query, selection }),
    TypeError,
  );
  await assert.rejects(
    browse.detail(undefined, client, customerId, 'i1'),
    TypeError,
  );
  await assert.rejects(
    browse.orgUnits(undefined, client, customerId),
    TypeError,
  );
  assert.deepEqual(calls, [], 'A missing scope reaches no statement.');
});

test('the page reads the total, then the stored selection, then the grid page', async () => {
  const calls = [];
  const client = testClient(calls);
  const answer = await browseOf(testEntity).page(FULL_ACCESS, {
    client,
    customerId,
    connectionGeneration: 1,
    actor: ['p1', 1],
    query,
    selection: async () => {
      calls.push('selection');
      return null;
    },
    now: 1_000,
  });
  assert.deepEqual(calls, [
    'inventory',
    'selection',
    'count',
    'stale',
    'ids',
    'by-ids',
  ]);
  assert.equal(answer.customerId, customerId);
  assert.equal(answer.total, 3);
  assert.equal(answer.observedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(answer.matching, 1);
  assert.deepEqual(answer.stale, []);
  assert.deepEqual(answer.rows, [{ id: 'i1', name: 'Row i1', stale: false }]);
});

test('freshness reads the stored selection, the stale count, and the refresh state', async () => {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      if (text.includes('AS stale')) return { rows: [{ stale: 4 }] };
      return { rows: [{ refreshing: true }] };
    },
  };
  const answer = await browseOf(testEntity).freshness(FULL_ACCESS, {
    client,
    customerId,
    query,
    selection: async () => {
      calls.push('selection');
      return null;
    },
    now: 1_000,
  });
  assert.deepEqual(answer, { stale: 4, refreshing: true });
  assert.equal(calls[0], 'selection');
  assert.match(calls[1].text, /AS stale/);
  assert.equal(
    calls[1].values.at(-1),
    '1970-01-01T00:00:00.000Z',
    'The cutoff comes from the descriptor freshness of the entity.',
  );
  assert.match(calls[2].text, /AS refreshing/);
});

test('freshness samples its default clock after the stored selection resolves', async () => {
  const start = Date.parse('2030-01-10T12:00:00.000Z');
  const realNow = Date.now;
  let clock = start;
  Date.now = () => clock;
  try {
    const calls = [];
    const client = {
      async query(text, values) {
        calls.push({ text, values });
        if (text.includes('AS stale')) return { rows: [{ stale: 0 }] };
        return { rows: [{ refreshing: false }] };
      },
    };
    // The test entity keeps no freshness window, so this copy passes the clock through.
    const descriptor = { ...testEntity, freshness: (now) => now };
    const browse = browseOf(descriptor);
    await browse.freshness(FULL_ACCESS, {
      client,
      customerId,
      query,
      selection: async () => {
        clock += 1_000;
        return null;
      },
    });
    assert.equal(
      calls[0].values.at(-1),
      '2030-01-10T12:00:01.000Z',
      'The default clock samples after the stored selection resolves.',
    );
    calls.length = 0;
    clock = start;
    await browse.freshness(FULL_ACCESS, {
      client,
      customerId,
      query,
      now: start,
      selection: async () => {
        clock += 1_000;
        return null;
      },
    });
    assert.equal(
      calls[0].values.at(-1),
      '2030-01-10T12:00:00.000Z',
      'An explicit clock keeps its value.',
    );
  } finally {
    Date.now = realNow;
  }
});

test('detail answers the built 404 reason when no row comes back', async () => {
  const browse = browseOf(testEntity);
  const empty = { query: async () => ({ rows: [] }) };
  await assert.rejects(
    browse.detail(FULL_ACCESS, empty, customerId, 'i1'),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'item-not-found' });
      return true;
    },
  );
});

test('detail answers the mapped row of the descriptor', async () => {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      return { rows: [{ item_id: 'i1', label: 'Label i1' }] };
    },
  };
  assert.deepEqual(
    await browseOf(testEntity).detail(FULL_ACCESS, client, customerId, 'i1'),
    { id: 'i1', label: 'Label i1' },
  );
  assert.match(calls[0].text, /WHERE i\.customer_id=\$1 AND i\.item_id=\$2/);
  assert.deepEqual(calls[0].values, [customerId, 'i1']);
});

test('orgUnits names the count alias of the descriptor', async () => {
  const schools = {
    query: async () => ({ rows: [{ org_unit_path: '/School A', devices: 2 }] }),
  };
  assert.deepEqual(
    await browseOf(deviceDescriptor).orgUnits(FULL_ACCESS, schools, customerId),
    [{ path: '/School A', devices: 2 }],
  );
  const students = {
    query: async () => ({ rows: [{ org_unit_path: '/Students', users: 5 }] }),
  };
  assert.deepEqual(
    await browseOf(userDescriptor).orgUnits(FULL_ACCESS, students, customerId),
    [{ path: '/Students', users: 5 }],
  );
});

test('rowsById answers the hydrated rows in the request order', async () => {
  const cache = memoryCache();
  cache.strings.set(
    'cc:entity:item:C0123456:i2',
    JSON.stringify({ version: 1, record: { id: 'i2', name: 'Cached i2' } }),
  );
  const browse = new EntityBrowse(
    testEntity,
    new EntityPager(testEntity, cache),
  );
  const client = {
    async query(text, values) {
      if (!text.includes('AS entry_version'))
        throw new Error(`Unexpected statement: ${text}`);
      const ids = values[1];
      const supplied = values[2];
      return {
        rows: ids.flatMap((id, index) =>
          ['i1', 'i2'].includes(id)
            ? [
                supplied[index] === null
                  ? { item_id: id, entry_version: 1, name: `Row ${id}` }
                  : { item_id: id, entry_version: 1 },
              ]
            : [],
        ),
      };
    },
  };
  const rows = await browse.rowsById(FULL_ACCESS, client, customerId, [
    'i2',
    'i1',
    'i9',
  ]);
  assert.deepEqual(
    rows.map((row) => [row.id, row.name]),
    [
      ['i2', 'Cached i2'],
      ['i1', 'Row i1'],
    ],
  );
});
