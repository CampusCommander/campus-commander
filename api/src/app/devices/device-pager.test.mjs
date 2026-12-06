import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceQuerySchema } from '@campus/application-contracts';
import { deviceDescriptor } from './device-query.ts';
import { EntityPager, queryCacheHash } from '../entity-kit/entity-pager.ts';
import { FULL_ACCESS } from '../entity-kit/entity-scope.ts';

const customerId = 'C0123456';
const now = Date.parse('2026-10-06T12:00:00.000Z');
const actor = ['11111111-1111-4111-8111-111111111111', 3];
const query = (value = {}) => deviceQuerySchema.parse(value);
const old = new Date('2026-10-01T00:00:00.000Z');

const dbRow = (id, extra = {}) => ({
  device_id: id,
  serial_number: `S-${id}`,
  model: null,
  asset_tag: null,
  org_unit_path: '/',
  last_contact: null,
  annotated_location: null,
  annotated_user: null,
  notes: null,
  status: null,
  battery_status: 'no-report',
  battery_health: null,
  battery_capacity_percent: null,
  battery_reported_at: null,
  last_entity_sync: new Date('2026-10-06T11:00:00.000Z'),
  removed_at: null,
  ...extra,
});

const recordObject = (id) => ({
  deviceId: id,
  serialNumber: `R-${id}`,
  model: null,
  assetTag: null,
  orgUnitPath: '/',
  lastContact: null,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: null,
  battery: { status: 'no-report' },
  lastEntitySync: '2026-10-06T11:30:00.000Z',
});

const entry = (id, version, extra = {}) =>
  JSON.stringify({ version, record: { ...recordObject(id), ...extra } });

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

/** A Postgres stand-in that answers each statement by its shape. */
function database({
  ordered = ['d3', 'd1', 'd2'],
  stale = ['d2'],
  known = ordered,
  versions = {},
  support = {},
} = {}) {
  const statements = [];
  const byIdRows = [];
  const rows = async ({ text, values }) => {
    statements.push(text);
    if (text.includes('AS matching')) return [{ matching: ordered.length }];
    if (text.includes('last_entity_sync<'))
      return stale.map((id) => ({ device_id: id }));
    if (text.includes(' OFFSET ')) {
      const [offset, limit] = values.slice(-2);
      return ordered.slice(offset, offset + limit).map((id) => dbRow(id));
    }
    if (text.includes('AS entry_version')) {
      const ids = values[1];
      const supplied = values[2];
      return ids.flatMap((id, index) => {
        if (!known.includes(id)) return [];
        const current = versions[id] ?? 1;
        const matches =
          supplied[index] !== null &&
          String(supplied[index]) === String(current);
        const row = matches
          ? {
              device_id: id,
              entry_version: current,
              serial_number: null,
              ...(support[id] === undefined
                ? {}
                : { auto_update_through: support[id] }),
            }
          : {
              ...dbRow(id, stale.includes(id) ? { last_entity_sync: old } : {}),
              entry_version: current,
            };
        byIdRows.push(row);
        return [row];
      });
    }
    if (text.includes('d.device_id=ANY($2::text[])'))
      return values[1]
        .filter((id) => known.includes(id))
        .map((id) =>
          dbRow(id, stale.includes(id) ? { last_entity_sync: old } : {}),
        );
    if (text.startsWith('SELECT d.device_id'))
      return ordered.map((id) => ({ device_id: id }));
    throw new Error(`Unexpected statement: ${text}`);
  };
  return { statements, byIdRows, rows };
}

const input = (rows, value = {}, extra = {}) => ({
  customerId,
  connectionGeneration: 4,
  actor,
  query: query(value),
  selection: null,
  rows,
  now,
  ...extra,
});

test('a miss stores the whole ordered list for five minutes and pages from it', async () => {
  const cache = memoryCache();
  const read = await new EntityPager(deviceDescriptor, cache).page(
    FULL_ACCESS,
    input(database().rows, { limit: 2 }),
  );
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d3', 'd1'],
  );
  assert.equal(read.matching, 3);
  assert.deepEqual(read.stale, ['d2']);
  const [[key, stored]] = cache.lists;
  assert.match(key, /^cc:query:device:C0123456:0:[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(stored, { ids: ['d3', 'd1', 'd2'], seconds: 300 });
});

test('a hit pages the cached list, reads Redis first, and dispatches its stale rows', async () => {
  const cache = memoryCache();
  const pager = new EntityPager(deviceDescriptor, cache);
  await pager.page(FULL_ACCESS, input(database().rows, { limit: 2 }));
  cache.strings.set('cc:entity:device:C0123456:d1', entry('d1', 1));
  const db = database();
  const read = await pager.page(
    FULL_ACCESS,
    input(db.rows, { offset: 1, limit: 2 }),
  );
  assert.deepEqual(
    read.rows.map((row) => [row.deviceId, row.serialNumber, row.stale]),
    [
      ['d1', 'R-d1', false],
      ['d2', 'S-d2', true],
    ],
  );
  assert.equal(read.matching, 3);
  assert.deepEqual(
    read.stale,
    ['d2'],
    'A device that went stale is dispatched.',
  );
  assert.equal(
    db.statements.length,
    1,
    'Only the Redis miss reaches Postgres.',
  );
  assert.match(
    db.statements[0],
    /FROM cc\.device_sync_state s JOIN cc\.devices d ON d\.customer_id=s\.customer_id/,
  );
});

test('a cached record takes the stored support date from its row', async () => {
  const cache = memoryCache();
  const pager = new EntityPager(deviceDescriptor, cache);
  await pager.page(FULL_ACCESS, input(database().rows, { limit: 2 }));
  cache.strings.set('cc:entity:device:C0123456:d1', entry('d1', 1));
  const db = database({ support: { d1: '2030-06-30' } });
  const read = await pager.page(
    FULL_ACCESS,
    input(db.rows, { offset: 1, limit: 1 }),
  );
  assert.equal(read.rows[0].deviceId, 'd1');
  assert.equal(
    read.rows[0].serialNumber,
    'R-d1',
    'The cached record still serves the row.',
  );
  // A cached record cannot hold the support date, so the row read supplies it (FS2).
  assert.equal(read.rows[0].autoUpdateThrough, '2030-06-30');
});

test('the cache key covers the person, the connection, and the query shape but not paging', () => {
  const base = { actor, connectionGeneration: 4, query: query({ limit: 100 }) };
  const hash = queryCacheHash(deviceDescriptor, FULL_ACCESS, base);
  assert.equal(
    queryCacheHash(deviceDescriptor, FULL_ACCESS, {
      ...base,
      query: query({ offset: 500, limit: 50 }),
    }),
    hash,
  );
  for (const changed of [
    { ...base, actor: ['22222222-2222-4222-8222-222222222222', 3] },
    { ...base, actor: [actor[0], 4] },
    { ...base, connectionGeneration: 5 },
    { ...base, query: query({ sort: { field: 'model', direction: 'asc' } }) },
    {
      ...base,
      query: query({ predicates: [{ field: 'notes', operator: 'isEmpty' }] }),
    },
    { ...base, query: query({ group: { by: ['model'], keys: ['X'] } }) },
  ])
    assert.notEqual(
      queryCacheHash(deviceDescriptor, FULL_ACCESS, changed),
      hash,
    );
});

test('a new query generation makes earlier lists unreachable', async () => {
  const cache = memoryCache();
  const pager = new EntityPager(deviceDescriptor, cache);
  await pager.page(FULL_ACCESS, input(database().rows));
  cache.strings.set('cc:query-gen:device:C0123456', '1');
  const db = database();
  await pager.page(FULL_ACCESS, input(db.rows));
  assert.ok(db.statements.some((text) => text.includes('AS matching')));
  assert.deepEqual(
    [...cache.lists.keys()].map((key) => key.split(':')[4]),
    ['0', '1'],
  );
});

test('Show All Selected pages through Postgres without the cache', async () => {
  const cache = memoryCache();
  const db = database();
  const selection = {
    terms: [],
    groups: [],
    additions: ['d1'],
    exceptions: [],
  };
  const read = await new EntityPager(deviceDescriptor, cache).page(
    FULL_ACCESS,
    input(db.rows, { limit: 2 }, { selection }),
  );
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d3', 'd1'],
  );
  assert.equal(read.matching, 3);
  assert.deepEqual(read.stale, ['d2']);
  assert.deepEqual(cache.calls, []);
});

test('results over 100,000 devices page through Postgres without the cache', async () => {
  const cache = memoryCache();
  const ordered = Array.from({ length: 100_001 }, (_, index) => `d${index}`);
  const read = await new EntityPager(deviceDescriptor, cache).page(
    FULL_ACCESS,
    input(database({ ordered, stale: [] }).rows, { limit: 100 }),
  );
  assert.equal(read.matching, 100_001);
  assert.equal(read.rows.length, 100);
  assert.equal(cache.calls.includes('replaceList'), false);
});

test('a cached list that names an unknown device is dropped and the page reads Postgres', async () => {
  const cache = memoryCache();
  const pager = new EntityPager(deviceDescriptor, cache);
  await pager.page(FULL_ACCESS, input(database().rows));
  const [key] = cache.lists.keys();
  const read = await pager.page(
    FULL_ACCESS,
    input(database({ ordered: ['d1', 'd2'], stale: [] }).rows),
  );
  assert.ok(cache.calls.includes('remove'));
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d1', 'd2'],
  );
  assert.equal(read.matching, 2);
  assert.deepEqual(cache.lists.get(key).ids, ['d1', 'd2']);
});

test('a Redis fault pages through Postgres', async () => {
  const db = database();
  const read = await new EntityPager(
    deviceDescriptor,
    memoryCache({ fail: new Set(['get']) }),
  ).page(FULL_ACCESS, input(db.rows, { limit: 2 }));
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d3', 'd1'],
  );
  assert.equal(read.matching, 3);
  assert.ok(db.statements.some((text) => text.includes(' OFFSET ')));
});

test('hydration keeps the requested order and treats unreadable records as misses', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:device:C0123456:d1', '{not json');
  cache.strings.set('cc:entity:device:C0123456:d2', entry('other', 1));
  cache.strings.set('cc:entity:device:C0123456:d3', entry('d3', 1));
  const read = await new EntityPager(deviceDescriptor, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['d2', 'd3', 'd1', 'd9'],
    database().rows,
    now,
  );
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d2', 'd3', 'd1'],
  );
  assert.equal(read.rows[1].serialNumber, 'R-d3');
  assert.equal(read.rows[0].serialNumber, 'S-d2');
  assert.deepEqual(read.missing, ['d9']);
});

test('a Redis fault during hydration reads every device from Postgres', async () => {
  const read = await new EntityPager(
    deviceDescriptor,
    memoryCache({ fail: new Set(['getMany']) }),
  ).hydrate(FULL_ACCESS, customerId, ['d1'], database().rows, now);
  assert.equal(read.rows[0].serialNumber, 'S-d1');
});

test('after a listSlice fault the request never calls replaceList or getMany', async () => {
  const cache = memoryCache({ fail: new Set(['listSlice']) });
  const read = await new EntityPager(deviceDescriptor, cache).page(
    FULL_ACCESS,
    input(database().rows, { limit: 2 }),
  );
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d3', 'd1'],
  );
  assert.equal(cache.calls.includes('replaceList'), false);
  assert.equal(cache.calls.includes('getMany'), false);
});

test('a replaceList fault skips getMany and still returns Postgres rows', async () => {
  const cache = memoryCache({ fail: new Set(['replaceList']) });
  const read = await new EntityPager(deviceDescriptor, cache).page(
    FULL_ACCESS,
    input(database().rows, { limit: 2 }),
  );
  assert.deepEqual(
    read.rows.map((row) => row.deviceId),
    ['d3', 'd1'],
  );
  assert.equal(read.matching, 3);
  assert.equal(cache.calls.includes('getMany'), false);
});

test('the fault guard is per request', async () => {
  const cache = memoryCache({ fail: new Set(['listSlice']) });
  const pager = new EntityPager(deviceDescriptor, cache);
  await pager.page(FULL_ACCESS, input(database().rows));
  const before = cache.calls.filter((name) => name === 'get').length;
  await pager.page(FULL_ACCESS, input(database().rows));
  assert.equal(cache.calls.filter((name) => name === 'get').length, before + 1);
});

test('an entry at the current version serves its record and the statement returns no row columns', async () => {
  const cache = memoryCache();
  const version = 4;
  cache.strings.set('cc:entity:device:C0123456:d1', entry('d1', version));
  const db = database({ versions: { d1: version } });
  const read = await new EntityPager(deviceDescriptor, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['d1'],
    db.rows,
    now,
  );
  assert.equal(read.rows[0].serialNumber, 'R-d1');
  assert.equal(read.missing.length, 0);
  assert.equal(db.byIdRows.length, 1, 'The current version reads once.');
  assert.equal(
    db.byIdRows[0].serial_number,
    null,
    'A current entry adds no row columns.',
  );
});

test('a current entry past its freshness reads stale true from the entry', async () => {
  const cache = memoryCache();
  const version = 4;
  cache.strings.set(
    'cc:entity:device:C0123456:d1',
    entry('d1', version, { lastEntitySync: '2026-10-01T00:00:00.000Z' }),
  );
  const db = database({ versions: { d1: version } });
  const read = await new EntityPager(deviceDescriptor, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['d1'],
    db.rows,
    now,
  );
  assert.equal(read.rows[0].serialNumber, 'R-d1');
  assert.equal(read.rows[0].stale, true);
});

test('an unreadable entry, an entry of another device, and an entry without a version read Postgres', async () => {
  const cache = memoryCache();
  cache.strings.set('cc:entity:device:C0123456:d1', '{not json');
  cache.strings.set(
    'cc:entity:device:C0123456:d2',
    JSON.stringify({ version: 1, record: recordObject('other') }),
  );
  cache.strings.set(
    'cc:entity:device:C0123456:d3',
    JSON.stringify({ record: recordObject('d3') }),
  );
  const read = await new EntityPager(deviceDescriptor, cache).hydrate(
    FULL_ACCESS,
    customerId,
    ['d1', 'd2', 'd3'],
    database({ versions: { d1: 1, d2: 1, d3: 1 } }).rows,
    now,
  );
  assert.deepEqual(
    read.rows.map((row) => row.serialNumber),
    ['S-d1', 'S-d2', 'S-d3'],
  );
});
