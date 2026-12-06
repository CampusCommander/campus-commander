/**
 * The shared pager (design sections 5, 6.1, and 9.4, card EK-B2).
 *
 * The six hash literals are the strings that `queryHash` and `userQueryHash` printed at
 * `9906a7d8c51adafc014616fc57344b03ebce99d4` in a detached scratch worktree. The command is
 * in the card hand-off. `FULL_ACCESS` adds no key part, so the kit hash equals them.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  deviceQuerySchema,
  userQuerySchema,
} from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityPager, queryCacheHash } from './entity-pager.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { testEntity } from './test-entity.mjs';

const customerId = 'C0123456';

/** The three device inputs of the base-commit print. */
const deviceHashInputs = [
  {
    actor: ['11111111-1111-4111-8111-111111111111', 3],
    connectionGeneration: 4,
    query: deviceQuerySchema.parse({}),
  },
  {
    actor: ['11111111-1111-4111-8111-111111111111', 3],
    connectionGeneration: 4,
    query: deviceQuerySchema.parse({
      predicates: [{ field: 'notes', operator: 'isEmpty' }],
      sort: { field: 'model', direction: 'desc' },
    }),
  },
  {
    actor: ['22222222-2222-4222-8222-222222222222', 5],
    connectionGeneration: 9,
    query: deviceQuerySchema.parse({
      group: { by: ['model'], keys: ['X'] },
      offset: 100,
      limit: 50,
    }),
  },
];

/** The three user inputs of the base-commit print. */
const userHashInputs = [
  {
    actor: ['33333333-3333-4333-8333-333333333333', 1],
    connectionGeneration: 2,
    query: userQuerySchema.parse({}),
  },
  {
    actor: ['33333333-3333-4333-8333-333333333333', 1],
    connectionGeneration: 2,
    query: userQuerySchema.parse({
      predicates: [{ field: 'title', operator: 'isEmpty' }],
      sort: { field: 'primaryEmail', direction: 'desc' },
    }),
  },
  {
    actor: ['44444444-4444-4444-8444-444444444444', 7],
    connectionGeneration: 3,
    query: userQuerySchema.parse({ offset: 250, limit: 25 }),
  },
];

/** The strings that the twin hash functions printed at the base commit. */
const deviceHashes = [
  'rtSoWmLafeq7USPSjNxIxJdnfGQyINemb1WXQ4GwYZs',
  'wO8hzdNofM219b-1qancSlEFoCPDP4Uc93xMXv5Njus',
  'P9iebD-EsvACYhgVZfIPjpar4uk56gXNw0mh0gyUhZc',
];
const userHashes = [
  'VZPusj3DnlJCA4qm82MtHvVC3MCvpfjbGtl3Q_ssBtU',
  'WRuI-wDjQ5BJFgwEE8Nxqi3OV43MSocvYtwu8Tuhpqw',
  'FTe96eacLQ9nsRGWaTJKxuvO3-Un_BIwy2WfQZR_c5U',
];

/** An in-memory Redis with the calls the pager makes. Names in `fail` throw. */
function memoryCache({ fail = new Set() } = {}) {
  const strings = new Map();
  const lists = new Map();
  const calls = [];
  const guard = (name) => {
    calls.push(name);
    if (fail.has(name)) throw new Error(`${name} down`);
  };
  return {
    strings,
    lists,
    calls,
    async get(key) {
      guard('get');
      return strings.get(key) ?? null;
    },
    async getMany(keys) {
      guard('getMany');
      return keys.map((key) => strings.get(key) ?? null);
    },
    async listSlice(key, start, count) {
      guard('listSlice');
      const ids = lists.get(key)?.ids ?? [];
      return { length: ids.length, ids: ids.slice(start, start + count) };
    },
    async replaceList(key, ids, seconds) {
      guard('replaceList');
      lists.set(key, { ids: [...ids], seconds });
    },
    async remove(key) {
      guard('remove');
      lists.delete(key);
      return 1;
    },
  };
}

/** A Postgres stand-in that answers the by-IDs read of the test entity. */
function byIdRows({ known = [], versions = {}, names = {} } = {}) {
  const statements = [];
  const rows = async ({ text, values }) => {
    statements.push(text);
    if (!text.includes('AS entry_version'))
      throw new Error(`Unexpected statement: ${text}`);
    const ids = values[1];
    const supplied = values[2];
    return ids.flatMap((id, index) => {
      if (!known.includes(id)) return [];
      const current = versions[id] ?? 1;
      const matches =
        supplied[index] !== null && String(supplied[index]) === String(current);
      return [
        matches
          ? { item_id: id, entry_version: current }
          : {
              item_id: id,
              entry_version: current,
              name: names[id] ?? `Row ${id}`,
            },
      ];
    });
  };
  return { rows, statements };
}

const entry = (id, version, extra = {}) =>
  JSON.stringify({ version, record: { id, name: `Cached ${id}`, ...extra } });

test('FULL_ACCESS answers the query hash that each twin printed at the base', () => {
  deviceHashInputs.forEach((input, index) =>
    assert.equal(
      queryCacheHash(deviceDescriptor, FULL_ACCESS, input),
      deviceHashes[index],
      `device input ${index}`,
    ),
  );
  userHashInputs.forEach((input, index) =>
    assert.equal(
      queryCacheHash(userDescriptor, FULL_ACCESS, input),
      userHashes[index],
      `user input ${index}`,
    ),
  );
});

test('FULL_ACCESS adds no cache key part after the descriptor parts', () => {
  const query = {
    predicates: [{ field: 'title', operator: 'isEmpty' }],
    sort: { field: 'title', direction: 'asc' },
    offset: 0,
    limit: 10,
  };
  const expected = createHash('sha256')
    .update(JSON.stringify(['p1', 2, 5, query.predicates, query.sort]))
    .digest('base64url');
  const descriptor = {
    cacheKeyParts: (value) => [value.predicates, value.sort],
  };
  assert.equal(
    queryCacheHash(descriptor, FULL_ACCESS, {
      actor: ['p1', 2],
      connectionGeneration: 5,
      query,
    }),
    expected,
  );
});

test('an entity without grouping adds no group key part', () => {
  const query = {
    predicates: [],
    sort: { field: 'name', direction: 'asc' },
    offset: 0,
    limit: 10,
  };
  assert.deepEqual(testEntity.cacheKeyParts(query), [
    query.predicates,
    query.sort,
  ]);
  assert.equal(
    queryCacheHash(testEntity, FULL_ACCESS, {
      actor: ['p1', 1],
      connectionGeneration: 2,
      query: { ...query, group: null },
    }),
    queryCacheHash(testEntity, FULL_ACCESS, {
      actor: ['p1', 1],
      connectionGeneration: 2,
      query,
    }),
  );
  assert.equal(
    deviceDescriptor.cacheKeyParts(deviceQuerySchema.parse({})).length,
    3,
  );
  assert.equal(
    userDescriptor.cacheKeyParts(userQuerySchema.parse({})).length,
    2,
  );
});

test('the hash refuses a missing scope', () => {
  const input = deviceHashInputs[0];
  assert.throws(
    () => queryCacheHash(deviceDescriptor, undefined, input),
    TypeError,
  );
  assert.throws(() => queryCacheHash(deviceDescriptor, null, input), TypeError);
});

test('the pager refuses a missing scope in each method', async () => {
  const cache = memoryCache();
  const pager = new EntityPager(testEntity, cache);
  const { rows } = byIdRows({ known: ['i1'] });
  await assert.rejects(
    pager.hydrate(undefined, customerId, ['i1'], rows),
    TypeError,
  );
  await assert.rejects(
    pager.hydrate(null, customerId, ['i1'], rows),
    TypeError,
  );
  await assert.rejects(
    pager.page(undefined, {
      customerId,
      connectionGeneration: 1,
      actor: ['p1', 1],
      query: {
        predicates: [],
        sort: { field: 'name', direction: 'asc' },
        offset: 0,
        limit: 10,
      },
      selection: null,
      rows,
    }),
    TypeError,
  );
  assert.deepEqual(cache.calls, [], 'A missing scope reaches no Redis call.');
});

test('hydrate serves no record for an ID that the SQL answer leaves out', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:item:C0123456:i1', entry('i1', 4));
  cache.strings.set('cc:entity:item:C0123456:i2', entry('i2', 4));
  const { rows } = byIdRows({ known: ['i1'], versions: { i1: 4 } });
  const read = await new EntityPager(testEntity, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['i1', 'i2'],
    rows,
    1_000,
  );
  assert.deepEqual(
    read.rows.map((row) => [row.id, row.name]),
    [['i1', 'Cached i1']],
  );
  assert.deepEqual(read.missing, ['i2']);
});

test('hydrate serves the record when the row carries the same entry version', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:item:C0123456:i1', entry('i1', 4));
  const { rows } = byIdRows({ known: ['i1'], versions: { i1: 4 } });
  const read = await new EntityPager(testEntity, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['i1'],
    rows,
    1_000,
  );
  assert.deepEqual(read.rows, [{ id: 'i1', name: 'Cached i1' }]);
});

test('hydrate maps the row when the entry version differs', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:item:C0123456:i1', entry('i1', 2));
  const { rows } = byIdRows({
    known: ['i1'],
    versions: { i1: 5 },
    names: { i1: 'Row i1' },
  });
  const read = await new EntityPager(testEntity, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['i1'],
    rows,
    1_000,
  );
  assert.deepEqual(read.rows, [{ id: 'i1', name: 'Row i1', stale: false }]);
});

test('hydrate keeps the request order and treats another record ID as a miss', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:item:C0123456:i1', '{not json');
  cache.strings.set('cc:entity:item:C0123456:i2', entry('other', 1));
  cache.strings.set('cc:entity:item:C0123456:i3', entry('i3', 1));
  const { rows } = byIdRows({
    known: ['i1', 'i2', 'i3'],
    versions: { i1: 1, i2: 1, i3: 1 },
  });
  const read = await new EntityPager(testEntity, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['i2', 'i3', 'i1', 'i9'],
    rows,
    1_000,
  );
  assert.deepEqual(
    read.rows.map((row) => [row.id, row.name]),
    [
      ['i2', 'Row i2'],
      ['i3', 'Cached i3'],
      ['i1', 'Row i1'],
    ],
  );
  assert.deepEqual(read.missing, ['i9']);
});

test('hydrate reads Redis for every requested ID and then one SQL statement', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:item:C0123456:i1', entry('i1', 4));
  const { rows, statements } = byIdRows({ known: ['i1'], versions: { i1: 4 } });
  await new EntityPager(testEntity, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['i1', 'i1'],
    rows,
    1_000,
  );
  assert.deepEqual(cache.calls, ['getMany']);
  assert.equal(statements.length, 1);
  assert.match(
    statements[0],
    /FROM cc\.test_items i JOIN unnest\(\$2::text\[\],\$3::bigint\[\]\)/,
  );
});
