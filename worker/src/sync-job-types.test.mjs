/**
 * The sync-by-ID job types (design 7.2 rows `deviceSync` and `userSync`).
 *
 * Decision E: `fetchFromApi` reads Google only, and `updateEntityCache` writes Postgres and Redis
 * only. The cache step reads its items from the fetch results, so a Redis fault never repeats a
 * Google call. The battery and removal behaviours of the released runner stay here.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { entityEventSchema } from '@campus/application-contracts';
import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import {
  GoogleConnectionError,
  CredentialError,
} from '@campus/google-connection';
import { JobStepFrame } from './job-steps.ts';
import { WorkerRedis } from './entity-cache.ts';
import { startRedisStub } from './redis-stub.fixture.mjs';
import { createSyncJobTypes } from './sync-job-types.ts';

const customerId = 'C0123456';
const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = 'execution-1';
const correlationId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-12-12T09:00:00.000Z';

/** Battery equality of the fake: the page values are objects or the shorthand number. */
function sameBatteryFake(left, right) {
  if (left === null || right === null) return left === right;
  if (typeof left !== 'object' || typeof right !== 'object')
    return left === right;
  if (left.status !== right.status) return false;
  if (left.status !== 'reported') return true;
  return (
    left.health === right.health &&
    Number(left.capacityPercent) === Number(right.capacityPercent) &&
    Date.parse(left.reportedAt) === Date.parse(right.reportedAt)
  );
}

/** A store that answers the sync statements and records every call. */
function fakeDatabase(options = {}) {
  const calls = [];
  const records = options.records ?? {};
  const removals = options.removals ?? {};
  let recordFailsOnce = options.recordFailsOnce === true;
  let batteryFailsOnce = options.batteryFailsOnce === true;
  let removalFailsOnce = options.removalFailsOnce === true;
  // The per-slice applied ledger of review round 4, R11. The row commits with its write.
  const appliedSlices = new Map();
  const database = {
    calls,
    records,
    removals,
    appliedSlices,
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes('cc.job_settings'))
        return {
          rows: [
            {
              result: {
                batchConcurrency: 2,
                jobBatchSize: 100,
                googleBatchLimit: 50,
                quotaTimeLimitSeconds: 60,
                quotaMaxWaitSeconds: 5,
              },
            },
          ],
        };
      if (sql.includes('cc.job_google_credential'))
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: 'credential-1',
                envelope: { sealed: true },
              },
            },
          ],
        };
      if (sql.includes('cc.read_device_batteries')) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [
            {
              result: ids
                .filter((id) => records[id] !== undefined)
                .map((id) => ({
                  deviceId: id,
                  battery: records[id].battery ?? null,
                })),
            },
          ],
        };
      }
      if (sql.includes('cc.read_device_records')) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [
            {
              result: ids
                .filter((id) => records[id] !== undefined)
                .map((id) => ({
                  version: 1,
                  record: structuredClone(records[id]),
                })),
            },
          ],
        };
      }
      if (sql.includes('cc.read_user_records')) {
        const ids = JSON.parse(values[1]);
        return {
          rows: [
            {
              result: ids
                .filter((id) => records[id] !== undefined)
                .map((id) => ({
                  version: 1,
                  record: structuredClone(records[id]),
                })),
            },
          ],
        };
      }
      if (sql.includes('cc.upsert_devices')) {
        for (const entry of JSON.parse(values[1]))
          records[entry.deviceId] = { ...entry, lastEntitySync: values[2] };
        return { rows: [{ result: null }] };
      }
      if (sql.includes('cc.upsert_users')) {
        for (const entry of JSON.parse(values[1]))
          records[entry.userId] = { ...entry, lastEntitySync: values[2] };
        return { rows: [{ result: null }] };
      }
      if (sql.includes('cc.upsert_device_batteries')) {
        // The fake writes the stored battery only when a test models the stored record (R9). The
        // read-path expectations keep the released simplification.
        if (options.batteryWrites === true)
          for (const entry of JSON.parse(values[1])) {
            const record = records[entry.deviceId];
            if (record) record.battery = entry.battery;
          }
        return { rows: [{ result: null }] };
      }
      if (sql.includes('cc.page_cached_entity_ids')) {
        const limit = Number(values[4]);
        const after = values[3];
        const ids = (options.cachedIds ?? []).filter(
          (id) => after === null || id > after,
        );
        return { rows: [{ result: ids.slice(0, limit) }] };
      }
      if (sql.includes('cc.record_full_sync')) {
        if (recordFailsOnce) {
          recordFailsOnce = false;
          throw new Error('freshness write unavailable');
        }
        return { rows: [{ result: null }] };
      }
      if (
        sql.includes('cc.device_sync_projection') ||
        sql.includes('cc.user_sync_projection')
      )
        return { rows: [{ result: options.state ?? null }] };
      if (
        sql.includes('cc.page_device_records') ||
        sql.includes('cc.page_user_records')
      ) {
        const after = values[1];
        const ids = Object.keys(records).filter(
          (id) => after === '' || id > after,
        );
        return {
          rows: [
            {
              result: ids.slice(0, Number(values[2])).map((id) => ({
                id,
                version: 1,
                record: records[id],
              })),
            },
          ],
        };
      }
      if (sql.includes('cc.read_job_execution_slices')) {
        return {
          rows: [
            {
              result: Object.fromEntries(
                [...appliedSlices.entries()].map(([key, value]) => [
                  key,
                  structuredClone(value),
                ]),
              ),
            },
          ],
        };
      }
      if (sql.includes('cc.apply_full_sync_removals')) {
        if (removalFailsOnce) {
          // The intent file already landed; the SQL write never runs.
          removalFailsOnce = false;
          throw new Error('removal write unavailable');
        }
        const slice = Number(values[3]);
        const type = values[4];
        const ids = JSON.parse(values[5]);
        const proposed = Number(values[7]);
        const key = `removal:${slice}`;
        const held = appliedSlices.get(key);
        if (held !== undefined) {
          return {
            rows: [
              {
                result: {
                  applied: true,
                  now: false,
                  proposed: held.proposed,
                  removed: held.removed,
                },
              },
            ],
          };
        }
        // A test can move the boundary of this slice before its check (review round 6, R13).
        if (options.beforeRemovalApply !== undefined)
          await options.beforeRemovalApply(ids, values);
        // The boundary check: an ID is removable only while the fake still holds its absence.
        const blocked = ids.filter((id) => removals[id] !== true);
        if (blocked.length > 0) {
          return {
            rows: [
              {
                result: {
                  applied: false,
                  now: false,
                  stale: true,
                  refused: blocked,
                },
              },
            ],
          };
        }
        if (options.removalWrites === true)
          for (const id of ids) removals[id] = false;
        calls.push({
          sql:
            type === 'device'
              ? 'cc.soft_delete_devices'
              : 'cc.soft_delete_users',
          values: [values[0], values[5], values[6]],
        });
        appliedSlices.set(key, { proposed, removed: ids.length });
        return {
          rows: [
            {
              result: {
                applied: true,
                now: true,
                proposed,
                removed: ids.length,
              },
            },
          ],
        };
      }
      if (sql.includes('cc.apply_full_sync_batteries')) {
        const slice = Number(values[3]);
        const key = `battery:${slice}`;
        const held = appliedSlices.get(key);
        if (held !== undefined) {
          return {
            rows: [
              {
                result: {
                  applied: true,
                  now: false,
                  written: held.written,
                  changed: held.changed,
                },
              },
            ],
          };
        }
        if (batteryFailsOnce) {
          batteryFailsOnce = false;
          throw new Error('battery write unavailable');
        }
        const entries = JSON.parse(values[4]);
        const before = new Map(
          JSON.parse(values[5]).map((entry) => [
            entry.deviceId,
            entry.battery ?? null,
          ]),
        );
        if (options.beforeApply !== undefined)
          await options.beforeApply(sql, values);
        // The boundary check: the stored battery must still equal the before-record.
        const moved = entries.some((entry) => {
          const record = records[entry.deviceId];
          const current =
            record === undefined ? null : (record.battery ?? null);
          return !sameBatteryFake(current, before.get(entry.deviceId) ?? null);
        });
        if (moved)
          return {
            rows: [{ result: { applied: false, now: false, stale: true } }],
          };
        const changed = entries.filter((entry) => {
          const stored = before.get(entry.deviceId);
          return (
            stored !== null &&
            stored !== undefined &&
            !sameBatteryFake(stored, entry.battery)
          );
        }).length;
        if (options.batteryWrites === true)
          for (const entry of entries) {
            const record = records[entry.deviceId];
            if (record) record.battery = entry.battery;
          }
        calls.push({ sql: 'cc.upsert_device_batteries', values });
        const written = entries.filter(
          (entry) => records[entry.deviceId] !== undefined,
        ).length;
        appliedSlices.set(key, { written, changed });
        if (options.afterApply !== undefined)
          await options.afterApply(sql, values);
        return {
          rows: [
            {
              result: {
                applied: true,
                now: true,
                written,
                changed,
              },
            },
          ],
        };
      }
      if (
        sql.includes('cc.soft_delete_devices') ||
        sql.includes('cc.soft_delete_users')
      ) {
        const ids = JSON.parse(values[1]);
        const answer = ids.filter((id) => removals[id] === true);
        // The SQL consumes the absence, so a repeated call reports nothing. A retry that ignored
        // the applied evidence would lose the confirmed removal (review round 3, R11).
        if (options.removalWrites === true)
          for (const id of answer) removals[id] = false;
        return { rows: [{ result: answer }] };
      }
      throw new Error(`unexpected statement ${sql}`);
    },
  };
  return database;
}

function fakeCache(options = {}) {
  const calls = {
    setRecords: [],
    remove: [],
    publish: [],
    extendMembers: [],
    removeMembers: [],
  };
  return {
    calls,
    async setRecords(entries) {
      calls.setRecords.push(entries);
    },
    async remove(keys) {
      calls.remove.push(keys);
    },
    async publish(channel, message) {
      const parsed = JSON.parse(message);
      // A test can fail every publication, or one event type, after the writes land (R6).
      if (
        options.publishFails === true ||
        (options.failEventType !== undefined &&
          parsed.type === options.failEventType)
      )
        throw new Error('pub/sub down');
      calls.publish.push({ channel, message: parsed });
    },
    async extendMembers(key, ids, seconds) {
      calls.extendMembers.push({ key, ids, seconds });
    },
    async removeMembers(key, ids) {
      calls.removeMembers.push({ key, ids });
    },
    async increment(key) {
      calls.increment = calls.increment ?? [];
      calls.increment.push(key);
    },
  };
}

function fakeReader(options = {}) {
  const calls = { device: 0, battery: 0, user: 0 };
  return {
    calls,
    get deviceCalls() {
      return calls.device;
    },
    get batteryCalls() {
      return calls.battery;
    },
    get userCalls() {
      return calls.user;
    },
    async deviceBatch(_credential, _customer, ids) {
      calls.device += 1;
      if (options.deviceFails) throw options.deviceFails;
      return {
        devices: ids
          .filter((id) => !(options.missing ?? []).includes(id))
          .map((id) => ({
            deviceId: id,
            serialNumber: `serial-${id}`,
            model: 'Model',
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          })),
        missing: options.missing ?? [],
      };
    },
    async batteryBatch(_credential, _customer, ids) {
      calls.battery += 1;
      if (options.batteryFails) throw options.batteryFails;
      return ids.map((id) => ({
        deviceId: id,
        battery: 80,
        reports: [{ at: observedAt, level: 80 }],
      }));
    },
    async devicePage(_credential, _customer, token) {
      calls.devicePage = calls.devicePage ?? [];
      calls.devicePage.push(token ?? null);
      const page = (options.devicePages ?? [])[calls.devicePage.length - 1] ?? {
        devices: [],
        next: undefined,
      };
      if (page instanceof Error) throw page;
      return { devices: page.devices ?? [], next: page.next };
    },
    async batteryPage(_credential, _customer, token) {
      calls.batteryPage = calls.batteryPage ?? [];
      calls.batteryPage.push(token ?? null);
      const page = (options.batteryPages ?? [])[
        calls.batteryPage.length - 1
      ] ?? {
        batteries: [],
        next: undefined,
      };
      if (page instanceof Error) throw page;
      return { batteries: page.batteries ?? [], next: page.next };
    },
    async userPage(_credential, _customer, token) {
      calls.userPage = calls.userPage ?? [];
      calls.userPage.push(token ?? null);
      const page = (options.userPages ?? [])[calls.userPage.length - 1] ?? {
        users: [],
        next: undefined,
      };
      if (page instanceof Error) throw page;
      return { users: page.users ?? [], next: page.next };
    },
    async userBatch(_credential, _customer, ids) {
      calls.user += 1;
      if (options.userFails) throw options.userFails;
      return {
        users: ids
          .filter((id) => !(options.missing ?? []).includes(id))
          .map((id) => ({
            userId: id,
            primaryEmail: `${id}@example.com`,
            orgUnitPath: '/Students',
            fullName: 'User One',
            customSchemas: { School: { Grade: '9' } },
          })),
        missing: options.missing ?? [],
      };
    },
  };
}

function context(overrides = {}) {
  return {
    jobId,
    executionId,
    customerId,
    correlationId,
    step: 'fetchFromApi',
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options: {},
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
  };
}

function types(options = {}) {
  const database = fakeDatabase(options);
  const cache = fakeCache();
  const reader = fakeReader(options);
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const byType = new Map(definitions.map((entry) => [entry.type, entry]));
  return { byType, database, cache, reader, definitions };
}

const state = {
  customerId,
  generation: 7,
  status: 'ready',
  observedAt,
  deviceCount: 2,
  failure: null,
  telemetryFailure: null,
  startedAt: observedAt,
  checkedAt: observedAt,
  stale: false,
};

/** The execution identity of a job file path: the store accepts UUIDs only. */
const fileExecution = '33333333-3333-4333-8333-333333333333';

/** A temporary store for the files of one full sync execution (ruling 4). */
async function listingStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'cc-full-sync-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return {
    store: await createJobFileStore({ location: await realpath(root) }),
    root,
  };
}

const listing = (store, value) =>
  store.writeJson(
    batchResultsPath(jobId, fileExecution, 'listFromApi', 0),
    value,
    4 * 1024 * 1024,
  );

const listingRound = (store, round, value) =>
  store.writeJson(
    batchResultsRoundPath(jobId, fileExecution, 'listFromApi', 0, round),
    value,
    4 * 1024 * 1024,
  );

const items = (...ids) => ids.map((id) => ({ [id]: {} }));
const fetchStep = (definition) => definition.handlers.fetchFromApi;
const cacheStep = (definition) => definition.handlers.updateEntityCache;

test('the four types follow the design rows: the sync by ID and the two full syncs', () => {
  const { definitions, byType } = types();
  assert.deepEqual(
    definitions.map((entry) => [
      entry.type,
      entry.dataKey,
      entry.steps,
      entry.resultStep,
      entry.head ?? [],
      entry.tail ?? [],
    ]),
    [
      [
        'deviceSync',
        'devices',
        ['fetchFromApi', 'updateEntityCache'],
        'updateEntityCache',
        [],
        [],
      ],
      [
        'userSync',
        'users',
        ['fetchFromApi', 'updateEntityCache'],
        'updateEntityCache',
        [],
        [],
      ],
      [
        'deviceFullSync',
        undefined,
        ['updateEntityCache'],
        'updateEntityCache',
        ['listFromApi'],
        ['aggregateDataset', 'updateEntityCacheAggregate'],
      ],
      [
        'userFullSync',
        undefined,
        ['updateEntityCache'],
        'updateEntityCache',
        ['listFromApi'],
        ['aggregateDataset', 'updateEntityCacheAggregate'],
      ],
    ],
  );
  // A batch-mode type reads the batch file of its fetch step. A full sync reads a listing page.
  assert.equal(cacheStep(byType.get('deviceSync')).input, 'fetchFromApi');
  assert.equal(cacheStep(byType.get('userSync')).input, 'fetchFromApi');
  assert.equal(cacheStep(byType.get('deviceFullSync')).input, 'listFromApi');
  assert.equal(cacheStep(byType.get('userFullSync')).input, 'listFromApi');
  for (const entry of definitions)
    assert.equal(typeof entry.finished, 'function');
});

test('a device fetch reads both Google collections and stamps the read time', async () => {
  const { byType } = types();
  const fetch = fetchStep(byType.get('deviceSync'));
  assert.deepEqual(fetch.rounds(items('d1'), {}), [items('d1')]);
  const answer = await fetch.sendRound(items('d1'), context());
  assert.deepEqual(Object.keys(answer.success[0].d1).sort(), [
    'battery',
    'deviceId',
    'model',
    'observedAt',
    'orgUnitPath',
    'reports',
    'serialNumber',
    'status',
  ]);
  assert.equal(answer.success[0].d1.observedAt, observedAt);
  assert.equal(answer.success[0].d1.battery, 80);
  assert.deepEqual(answer.failure, []);
});

test('a missing device travels as a removal success entry', async () => {
  const { byType } = types({ missing: ['d2'] });
  const fetch = fetchStep(byType.get('deviceSync'));
  const answer = await fetch.sendRound(items('d1', 'd2'), context());
  assert.deepEqual(answer.success[1], { d2: { removed: true, observedAt } });
});

test('the cache step upserts with the read observation kind and writes Redis', async () => {
  const { byType, database, cache } = types();
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d1'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  const upsert = database.calls.find((call) =>
    call.sql.includes('cc.upsert_devices'),
  );
  assert.equal(upsert.values[3], 'read');
  assert.equal(upsert.values[2], observedAt);
  assert.deepEqual(JSON.parse(upsert.values[1])[0].deviceId, 'd1');
  assert.equal(answer.failure.length, 0);
  assert.deepEqual(
    cache.calls.setRecords[0].map((entry) => entry.key),
    ['cc:entity:device:C0123456:d1'],
  );
  assert.deepEqual(cache.calls.publish[0].message.type, 'entity-batch');
  assert.deepEqual(cache.calls.publish[0].message.ids, ['d1']);
  assert.equal(cache.calls.publish[0].channel, 'cc:entity-events:C0123456');
  // The claim frees as soon as the batch outcome is recorded, so the next read dispatches it.
  assert.deepEqual(cache.calls.removeMembers, [
    { key: 'cc:entity-inflight:device:C0123456', ids: ['d1'] },
  ]);
});

test('a failed round frees the claim of its IDs', async () => {
  const { byType, cache } = types({
    deviceFails: new GoogleConnectionError('network-failure'),
  });
  const source = await fetchStep(byType.get('deviceSync')).sendRound(
    items('d1'),
    context(),
  );
  assert.deepEqual(source.failure, [{ d1: { error: 'network-failure' } }]);
  assert.deepEqual(cache.calls.removeMembers, [
    { key: 'cc:entity-inflight:device:C0123456', ids: ['d1'] },
  ]);
});

test('a removal the store refuses keeps the record and evicts no key', async () => {
  const { byType, cache } = types({ missing: ['d2'], removals: {} });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  assert.deepEqual(answer.success, [{ d2: {} }]);
  assert.deepEqual(cache.calls.remove, []);
  // The event names the applied IDs only, so a refused removal publishes nothing.
  assert.deepEqual(cache.calls.publish, []);
});

test('an accepted removal evicts the key and names the ID in the event', async () => {
  const { byType, cache } = types({ missing: ['d2'], removals: { d2: true } });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  const answer = await cacheStep(byType.get('deviceSync')).apply(
    source.success,
    context(),
  );
  assert.deepEqual(answer.success, [{ d2: { removed: true } }]);
  assert.deepEqual(cache.calls.remove[0], ['cc:entity:device:C0123456:d2']);
  assert.deepEqual(cache.calls.publish[0].message.removedIds, ['d2']);
});

test('the removal statement carries the read stamp, never the job creation time', async () => {
  const { byType, database } = types({
    missing: ['d2'],
    removals: { d2: true },
  });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d2'), context());
  await cacheStep(byType.get('deviceSync')).apply(source.success, context());
  const removal = database.calls.find((call) =>
    call.sql.includes('cc.soft_delete_devices'),
  );
  assert.equal(removal.values[2], observedAt);
});

test('a telemetry failure keeps the Directory data and skips the battery upsert', async () => {
  const { byType, database } = types({
    batteryFails: new GoogleConnectionError('network-failure'),
  });
  const fetch = fetchStep(byType.get('deviceSync'));
  const source = await fetch.sendRound(items('d1'), context());
  assert.equal(source.success[0].d1.deviceId, 'd1');
  assert.equal(source.success[0].d1.battery, undefined);
  await cacheStep(byType.get('deviceSync')).apply(source.success, context());
  assert.equal(
    database.calls.some((call) =>
      call.sql.includes('cc.upsert_device_batteries'),
    ),
    false,
  );
});

test('a quota answer retries the Directory read and extends the claim', async () => {
  let attempts = 0;
  const database = fakeDatabase();
  const cache = fakeCache();
  const reader = {
    ...fakeReader(),
    async deviceBatch(_credential, _customer, ids, _signal, onRound) {
      attempts += 1;
      if (attempts === 1) throw new GoogleConnectionError('quota');
      if (onRound) await onRound();
      return { devices: [{ deviceId: ids[0], orgUnitPath: '/' }], missing: [] };
    },
    async batteryBatch() {
      return [];
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.equal(attempts, 2);
  assert.equal(answer.success[0].d1.deviceId, 'd1');
  assert.equal(cache.calls.extendMembers.length, 2);
  assert.equal(
    cache.calls.extendMembers[0].key,
    'cc:entity-inflight:device:C0123456',
  );
  assert.deepEqual(cache.calls.extendMembers[0].ids, ['d1']);
  assert.equal(cache.calls.extendMembers[0].seconds, 120);
});

test('a credential refusal fails every item with key-unavailable', async () => {
  const database = fakeDatabase();
  const definitions = createSyncJobTypes({
    database,
    cipher: {
      open() {
        throw new CredentialError('key-unavailable');
      },
    },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1', 'd2'), context());
  assert.deepEqual(answer.failure, [
    { d1: { error: 'key-unavailable' } },
    { d2: { error: 'key-unavailable' } },
  ]);
  assert.deepEqual(answer.success, []);
});

test('a changed connection fails every item with connection-changed', async () => {
  const database = {
    async query() {
      const error = new Error('connection');
      error.detail = 'connection-disconnected';
      throw error;
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'userSync'),
  );
  const answer = await fetch.sendRound(items('u1'), context());
  assert.deepEqual(answer.failure, [{ u1: { error: 'connection-changed' } }]);
});

test('an unknown store fault is an infrastructure fault and reaches the frame', async () => {
  const database = {
    async query() {
      throw new Error('postgres down');
    },
  };
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader: fakeReader(),
    cache: fakeCache(),
    now: () => new Date(observedAt),
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  await assert.rejects(
    fetch.sendRound(items('d1'), context()),
    /postgres down/,
  );
});

test('a user fetch keeps the raw custom schemas and stamps the read', async () => {
  const { byType } = types();
  const fetch = fetchStep(byType.get('userSync'));
  const answer = await fetch.sendRound(items('u1'), context());
  assert.equal(answer.success[0].u1.customSchemas.School.Grade, '9');
  assert.equal(answer.success[0].u1.observedAt, observedAt);
});

test('a user cache write upserts and removes the missing users', async () => {
  const { byType, database, cache } = types({
    missing: ['u2'],
    removals: { u2: true },
  });
  const fetch = fetchStep(byType.get('userSync'));
  const source = await fetch.sendRound(items('u1', 'u2'), context());
  const answer = await cacheStep(byType.get('userSync')).apply(
    source.success,
    context(),
  );
  const upsert = database.calls.find((call) =>
    call.sql.includes('cc.upsert_users'),
  );
  assert.equal(upsert.values[0], customerId);
  assert.equal(JSON.parse(upsert.values[1])[0].userId, 'u1');
  assert.equal(upsert.values[2], observedAt);
  assert.deepEqual(answer.success[1], { u2: { removed: true } });
  assert.equal(answer.success[0].u1.userId, 'u1');
  assert.equal(answer.success[0].u1.customSchemas.School.Grade, '9');
  assert.equal(cache.calls.publish[0].message.entityType, 'user');
  assert.deepEqual(cache.calls.publish[0].message.removedIds, ['u2']);
});

test('a completed execution publishes job-finished with no failure', async () => {
  const { byType, cache } = types();
  await byType.get('deviceSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'completed',
    batchCount: 2,
    completedBatches: 2,
    failedBatches: 0,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: items('d1'),
    failure: [],
    log: () => undefined,
  });
  const event = cache.calls.publish[0];
  assert.equal(event.message.type, 'job-finished');
  assert.deepEqual(event.message.job, {
    jobId,
    customerId,
    entityType: 'device',
    batchCount: 2,
    completedBatches: 2,
    failedBatches: 0,
    failure: null,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
  });
});

test('a cancelled execution reports interrupted', async () => {
  const one = types();
  await one.byType.get('deviceSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'cancelled',
    batchCount: 2,
    completedBatches: 1,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ d1: { error: 'cancelled' } }],
    log: () => undefined,
  });
  assert.equal(one.cache.calls.publish[0].message.job.failure, 'interrupted');
});

test('a failed execution names its one Google code, and a mixed failure is request-failed', async () => {
  const one = types();
  await one.byType.get('userSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'failed',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ u1: { error: 'quota' } }, { u2: { error: 'quota' } }],
    log: () => undefined,
  });
  assert.equal(one.cache.calls.publish[0].message.job.failure, 'quota');
  const mixed = types();
  await mixed.byType.get('userSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'failed',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    createdAt: '2026-12-12T08:59:00.000Z',
    finishedAt: '2026-12-12T09:01:00.000Z',
    success: [],
    failure: [{ u1: { error: 'quota' } }, { u2: { error: 'key-unavailable' } }],
    log: () => undefined,
  });
  assert.equal(
    mixed.cache.calls.publish[0].message.job.failure,
    'request-failed',
  );
});

/* --------------------------------------------------------------------------------------------- */
/* The production frame over a temporary job root, a fake database, and a fake Redis            */
/* --------------------------------------------------------------------------------------------- */

let jobRoot;
before(async () => {
  jobRoot = await mkdtemp(join(tmpdir(), 'cc-sync-job-types-'));
});
after(async () => {
  if (jobRoot) await rm(jobRoot, { recursive: true, force: true });
});

const frameSignal = () => AbortSignal.timeout(5_000);

/**
 * The seven 040 functions, the 041 read, and the domain statements of the two sync steps. The
 * state rules follow `worker/src/job-steps.test.mjs`: a claim that writes carries `publication`,
 * a repeat of the same attempt carries none, a terminal batch answers `done`, and a repeated
 * final summary carries no status.
 */
function frameDatabase(options = {}) {
  const calls = [];
  const scenarioJobId = options.jobId;
  const row = {
    jobId: scenarioJobId,
    customerId,
    type: options.type ?? 'deviceSync',
    batchSize: options.batchSize ?? 500,
    createdAt: '2026-12-12T08:59:00.000Z',
  };
  const executions = new Map();
  const records = options.records ?? {};
  const removals = options.removals ?? {};
  const failOnce = new Set(options.failOnce ?? []);
  const alwaysFail = new Set(options.alwaysFail ?? []);
  let numbers = 0;
  let writes = 0;

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customer, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customer !== customerId) throw refuse();
    return execution;
  };
  const stepOf = (execution, name) =>
    execution.steps.find((entry) => entry.name === name);
  const batchOf = (execution, step, batch) =>
    [...execution.batches.values()].find(
      (entry) => entry.step === step && entry.batch === batch,
    );
  const readRecords = (json) =>
    JSON.parse(json)
      .filter((id) => records[id] !== undefined)
      .map((id) => ({ version: 1, record: records[id] }));
  const upsert = (json, stamp, key) => {
    for (const entry of JSON.parse(json))
      records[entry[key]] = { ...entry, lastEntitySync: stamp };
    return null;
  };

  const run = (name, values) => {
    if (alwaysFail.has(name)) throw new Error('database-unavailable');
    if (failOnce.has(name)) {
      failOnce.delete(name);
      throw new Error('database-unavailable');
    }
    switch (name) {
      case 'begin_job_execution':
      case 'create_job_execution': {
        numbers += 1;
        const executionId = randomUUID();
        const steps = values[4];
        const execution = {
          executionId,
          jobId: scenarioJobId,
          customerId,
          number: numbers,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          successCount: 0,
          failureCount: 0,
          failure: null,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
            attempt: null,
            releasedAttempt: null,
          })),
          batches: new Map(),
        };
        executions.set(executionId, execution);
        writes += 1;
        return {
          executionId,
          number: execution.number,
          folderPath: executionId,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const execution = executionOf(values[0], values[1]);
        return {
          executionId: execution.executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const counts = values[3];
        if (!step) throw refuse();
        if (step.status === 'running') {
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === values[2])
            .sort((left, right) => left.batch - right.batch)
            .map((entry) => entry.itemCount);
          if (
            stored.length === counts.length &&
            stored.every((count, index) => count === counts[index])
          )
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          throw refuse();
        }
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.batchCount = counts.length;
        step.batchesDone = 0;
        counts.forEach((itemCount, batch) =>
          execution.batches.set(`${values[2]}:${batch}`, {
            step: values[2],
            batch,
            itemCount,
            status: 'pending',
            attempt: null,
            releasedAttempt: null,
            successCount: 0,
            failureCount: 0,
          }),
        );
        writes += 1;
        return {
          outcome: 'running',
          statusChanged: true,
          publication: { revision: writes },
        };
      }
      case 'claim_job_execution_single': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.batchCount !== null) throw refuse();
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        )
          return { outcome: 'ended' };
        if (step.status === 'running') {
          if (
            step.releasedAttempt !== null &&
            step.releasedAttempt !== undefined &&
            values[3] >= step.attempt
          ) {
            step.attempt = values[3];
            step.releasedAttempt = null;
            step.claimToken = values[4];
            writes += 1;
            return { outcome: 'recovered' };
          }
          return { outcome: 'busy' };
        }
        if (step.status !== 'pending') return { outcome: 'done' };
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.attempt = values[3];
        step.releasedAttempt = null;
        step.claimToken = values[4];
        writes += 1;
        return { outcome: 'started', publication: { revision: writes } };
      }
      case 'release_job_execution_single': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step) throw refuse();
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        )
          return { outcome: 'ended' };
        if (
          step.status === 'running' &&
          step.batchCount === null &&
          step.attempt === values[3] &&
          step.claimToken === values[4]
        ) {
          step.releasedAttempt = values[3];
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'claim_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === values[4])
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || values[4] < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = values[4];
        } else {
          entry.status = 'running';
          entry.attempt = values[4];
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'release_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!step || !entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === values[4]) {
          entry.releasedAttempt = values[4];
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!step || !entry) throw refuse();
        if (
          entry.status === 'running' &&
          entry.attempt === values[4] &&
          entry.releasedAttempt === values[4]
        ) {
          entry.releasedAttempt = null;
          writes += 1;
          return { outcome: 'recovered' };
        }
        if (entry.status === 'running' && entry.attempt === values[4])
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'finish_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (
          values[6] + values[7] > entry.itemCount ||
          (values[5] === 'succeeded' &&
            values[6] + values[7] !== entry.itemCount)
        )
          throw refuse();
        entry.status = values[5];
        entry.successCount = values[6];
        entry.failureCount = values[7];
        stepOf(execution, values[2]).batchesDone += 1;
        writes += 1;
        return {
          outcome: values[5],
          successCount: values[6],
          failureCount: values[7],
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(values[3])) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(values[3]));
        if (!legal) throw refuse();
        if (
          values[3] === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = values[3];
        writes += 1;
        return { outcome: values[3], publication: { revision: writes } };
      }
      case 'finalize_job_execution': {
        const execution = executionOf(values[0], values[1]);
        const status = values[2];
        const successCount = values[3];
        const failureCount = values[4];
        const code = values[5];
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        ) {
          if (
            execution.status === status &&
            execution.successCount === successCount &&
            execution.failureCount === failureCount &&
            (execution.failure ?? null) === (code ?? null)
          )
            return { outcome: 'done', publication: null };
          throw refuse();
        }
        if (
          (status === 'completed' || status === 'completed-with-errors') &&
          execution.steps.some(
            (entry) =>
              !['succeeded', 'failed', 'cancelled', 'skipped'].includes(
                entry.status,
              ),
          )
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (
          status === 'completed-with-errors' &&
          (successCount === 0 || failureCount === 0)
        )
          throw refuse();
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        if (status === 'failed') {
          for (const entry of execution.steps) {
            if (entry.status === 'pending') entry.status = 'skipped';
            if (entry.status === 'running') entry.status = 'failed';
          }
          for (const entry of execution.batches.values()) {
            if (entry.status === 'pending') entry.status = 'cancelled';
            if (entry.status === 'running') entry.status = 'failed';
          }
        }
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return { outcome: 'done', status, publication: { revision: writes } };
      }
      case 'job_google_credential':
        if (values[0] !== customerId || values[1] !== scenarioJobId)
          throw refuse();
        return {
          generation: 1,
          credentialId: 'credential-1',
          envelope: { sealed: true },
        };
      case 'job_settings':
        return {
          batchConcurrency: 2,
          jobBatchSize: 100,
          googleBatchLimit: 50,
          quotaTimeLimitSeconds: 60,
          quotaMaxWaitSeconds: 5,
        };
      case 'read_device_records':
      case 'read_user_records':
        return readRecords(values[1]);
      case 'upsert_devices':
        return upsert(values[1], values[2], 'deviceId');
      case 'upsert_users':
        return upsert(values[1], values[2], 'userId');
      case 'upsert_device_batteries':
        if (options.batteryWrites === true)
          for (const entry of JSON.parse(values[1])) {
            const record = records[entry.deviceId];
            if (record) record.battery = entry.battery;
          }
        return null;
      case 'soft_delete_devices':
      case 'soft_delete_users':
        return JSON.parse(values[1]).filter((id) => removals[id] === true);
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  const database = {
    calls,
    records,
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout'))
        return { rows: [] };
      if (text.includes('FROM cc.jobs')) {
        if (values[0] !== row.jobId || values[1] !== customerId)
          return { rows: [] };
        return {
          rows: [
            {
              jobId: row.jobId,
              customerId,
              type: row.type,
              configPath: `${row.jobId}/jobConfig.json`,
              batchSize: row.batchSize,
              createdAt: row.createdAt,
            },
          ],
        };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values });
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      return await work(database);
    },
    count(name) {
      return calls.filter((call) => call.name === name).length;
    },
    cancelJob(executionId) {
      executions.get(executionId).cancelRequested = true;
    },
    failAlways(name) {
      alwaysFail.add(name);
    },
    stateOf(executionId) {
      return executions.get(executionId);
    },
  };
  return database;
}

/** One job, its jobConfig file, and the production frame over the fakes. */
async function frameScenario(over = {}) {
  const scenarioJobId = over.jobId ?? randomUUID();
  const type = over.type ?? 'deviceSync';
  const dataKey = type === 'deviceSync' ? 'devices' : 'users';
  const batchSize = over.batchSize ?? 500;
  const dataItems = over.items ?? items('d1');
  const database = frameDatabase({
    jobId: scenarioJobId,
    type,
    batchSize,
    records: over.records,
    removals: over.removals,
    failOnce: over.failOnce,
    alwaysFail: over.alwaysFail,
  });
  const cache = over.cache ?? fakeCache(over.cacheOptions ?? {});
  const reader = over.reader ?? fakeReader(over.readerOptions ?? {});
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache,
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const store = await createJobFileStore({ location: jobRoot });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: () => new Date('2026-12-12T09:01:00.000Z'),
  });
  await store.writeJson(
    jobConfigPath(scenarioJobId),
    {
      type,
      createdBy: correlationId,
      createdOn: observedAt,
      options: {},
      data: { [dataKey]: dataItems },
      jobId: scenarioJobId,
      customerId,
      batchSize,
      correlationId,
    },
    1_000_000,
  );
  return {
    jobId: scenarioJobId,
    type,
    frame,
    database,
    cache,
    reader,
    store,
    dataItems,
  };
}

async function startRun(scenario) {
  const execution = await scenario.frame.run(
    {
      step: 'begin',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    frameSignal(),
  );
  await scenario.frame.run(
    {
      step: 'split',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId: execution.executionId,
    },
    frameSignal(),
  );
  return execution.executionId;
}

async function stepCall(
  scenario,
  executionId,
  step,
  batch = 0,
  attempt = 0,
  failed = false,
) {
  return await scenario.frame.run(
    {
      step,
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
      batch,
      attempt,
      ...(failed ? { failed: true } : {}),
    },
    frameSignal(),
  );
}

const resultFile = (scenario, executionId, step, batch = 0) =>
  scenario.store.readJson(
    batchResultsPath(scenario.jobId, executionId, step, batch),
    1_000_000,
  );

test('G3: fetchFromApi reads Google only, and updateEntityCache calls no Google method', async () => {
  const scenario = await frameScenario();
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  // The read step wrote no EntityCache row, no battery row, no removal, and no Redis key.
  assert.equal(scenario.database.count('upsert_devices'), 0);
  assert.equal(scenario.database.count('upsert_device_batteries'), 0);
  assert.equal(scenario.database.count('read_device_records'), 0);
  assert.equal(scenario.database.count('soft_delete_devices'), 0);
  assert.deepEqual(scenario.cache.calls.setRecords, []);
  assert.deepEqual(scenario.cache.calls.publish, []);
  assert.equal(scenario.reader.deviceCalls, 1);
  await stepCall(scenario, executionId, 'updateEntityCache');
  // The write step called no Google method and wrote the row and the Redis record.
  assert.equal(scenario.reader.deviceCalls, 1);
  assert.equal(scenario.reader.batteryCalls, 1);
  assert.equal(scenario.database.count('upsert_devices'), 1);
  assert.equal(scenario.database.records.d1.model, 'Model');
  assert.equal(scenario.cache.calls.setRecords.length, 1);
});

test('G6: the success entry holds each changed field and no unchanged field', async () => {
  const stored = {
    deviceId: 'd1',
    serialNumber: 'serial-d1',
    model: 'Old model',
    orgUnitPath: '/Schools/A',
    status: 'ACTIVE',
    lastEntitySync: '2026-12-01T00:00:00.000Z',
  };
  const scenario = await frameScenario({ records: { d1: { ...stored } } });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  const file = await resultFile(scenario, executionId, 'updateEntityCache');
  // Model changed and the observation stamp moved. Every other field stayed, and the raw Google
  // observation (serialNumber, orgUnitPath, status) is not a changed field.
  assert.deepEqual(file.success, [
    { d1: { model: 'Model', lastEntitySync: observedAt } },
  ]);
});

test('G7: a replay of a finished cache batch applies nothing and publishes nothing', async () => {
  const scenario = await frameScenario();
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  const first = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.equal(first.outcome, 'succeeded');
  const replay = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(replay, {
    outcome: 'done',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(scenario.database.count('upsert_devices'), 1);
  assert.equal(scenario.cache.calls.publish.length, 1);
});

test('G10: a cancel before the cache batch applies writes no row, no key, and no event', async () => {
  for (const [type, dataId, key] of [
    ['deviceSync', 'd1', 'upsert_devices'],
    ['userSync', 'u1', 'upsert_users'],
  ]) {
    const scenario = await frameScenario({ type, items: items(dataId) });
    const executionId = await startRun(scenario);
    await stepCall(scenario, executionId, 'fetchFromApi');
    // The fetch completed, then the cancel arrived, then the cache batch was called.
    scenario.database.cancelJob(executionId);
    const answer = await stepCall(scenario, executionId, 'updateEntityCache');
    // The released frame answers a cache batch `succeeded`; the cancelled failure entry and the
    // final summary carry the cancellation (guard G10, review round 1 R3).
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(scenario.database.count(key), 0);
    assert.deepEqual(scenario.cache.calls.setRecords, []);
    assert.deepEqual(scenario.cache.calls.publish, []);
    const file = await resultFile(scenario, executionId, 'updateEntityCache');
    assert.deepEqual(file.failure, [{ [dataId]: { error: 'cancelled' } }]);
    assert.deepEqual(file.success, []);
  }
});

test('G10: an earlier applied batch keeps its result when a later batch is cancelled', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  const applied = await stepCall(scenario, executionId, 'updateEntityCache', 0);
  assert.equal(applied.outcome, 'succeeded');
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  scenario.database.cancelJob(executionId);
  const cancelled = await stepCall(
    scenario,
    executionId,
    'updateEntityCache',
    1,
  );
  assert.equal(cancelled.outcome, 'succeeded');
  const kept = await resultFile(scenario, executionId, 'updateEntityCache', 0);
  assert.deepEqual(kept.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  assert.equal(scenario.cache.calls.setRecords.length, 1);
  assert.equal(scenario.cache.calls.publish.length, 1);
  assert.deepEqual(scenario.cache.calls.publish[0].message.ids, ['d1']);
});

test('G12: the entity-batch and job-finished events pass the production event schema', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  await stepCall(scenario, executionId, 'updateEntityCache', 0);
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  await stepCall(scenario, executionId, 'updateEntityCache', 1);
  const batch = scenario.cache.calls.publish.find(
    (entry) => entry.message.type === 'entity-batch',
  );
  assert.equal(batch.message.batchCount, 2);
  assert.deepEqual(entityEventSchema.parse(batch.message), batch.message);
  await stepCall(scenario, executionId, 'finalize');
  const finished = scenario.cache.calls.publish.find(
    (entry) => entry.message.type === 'job-finished',
  );
  assert.deepEqual(entityEventSchema.parse(finished.message), finished.message);
  // The missing batchCount of the G12 mutation fails this same parse.
  const { batchCount: _omitted, ...withoutCount } = batch.message;
  assert.equal(entityEventSchema.safeParse(withoutCount).success, false);
});

test('R4: a fetched item whose cache batch failed is a failure, and an applied batch stays', async () => {
  const scenario = await frameScenario({
    batchSize: 1,
    items: items('d1', 'd2'),
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi', 0);
  // Batch zero applies before the injected fault reaches batch one.
  await stepCall(scenario, executionId, 'updateEntityCache', 0);
  scenario.database.failAlways('upsert_devices');
  await stepCall(scenario, executionId, 'fetchFromApi', 1);
  await assert.rejects(
    () => stepCall(scenario, executionId, 'updateEntityCache', 1),
    (error) => error.statusCode === 503,
  );
  const answer = await stepCall(scenario, executionId, 'finalize', 0, 0, true);
  assert.equal(answer.status, 'failed');
  assert.equal(answer.successCount, 1);
  assert.equal(answer.failureCount, 1);
  const file = await scenario.store.readJson(
    resultsPath(scenario.jobId, executionId),
    1_000_000,
  );
  // The applied batch keeps its changed-field result; the fetched item that never applied is a
  // failure, never the raw Google observation.
  assert.deepEqual(file.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  assert.deepEqual(file.failure, [{ d2: { error: 'interrupted' } }]);
  const summary = scenario.database.calls.find(
    (call) => call.name === 'finalize_job_execution',
  );
  assert.deepEqual(summary.values.slice(2), [
    'failed',
    1,
    1,
    'interrupted',
    0,
    0,
    0,
    0,
  ]);
});

test('R6: an event publication fault changes no answer of an applied cache batch', async () => {
  const scenario = await frameScenario({
    cacheOptions: { publishFails: true },
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  const answer = await stepCall(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(answer, {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(scenario.database.count('upsert_devices'), 1);
  const file = await resultFile(scenario, executionId, 'updateEntityCache');
  assert.deepEqual(file.success, [
    {
      d1: {
        deviceId: 'd1',
        serialNumber: 'serial-d1',
        model: 'Model',
        orgUnitPath: '/Schools/A',
        status: 'ACTIVE',
        lastEntitySync: observedAt,
      },
    },
  ]);
  // The control publishes the same event when the channel answers.
  const control = await frameScenario();
  const controlExecution = await startRun(control);
  await stepCall(control, controlExecution, 'fetchFromApi');
  await stepCall(control, controlExecution, 'updateEntityCache');
  assert.equal(control.cache.calls.publish.length, 1);
});

test('R8: a recovered final summary runs the finish hook once, and a replay runs none', async () => {
  const scenario = await frameScenario({
    failOnce: ['finalize_job_execution'],
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  // The first finalize writes results.json, then its summary fails.
  await assert.rejects(
    () => stepCall(scenario, executionId, 'finalize'),
    (error) => error.statusCode === 503,
  );
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    0,
  );
  // The retry reads the file, completes the summary, and publishes the finish event.
  const recovered = await stepCall(scenario, executionId, 'finalize');
  assert.equal(recovered.status, 'completed');
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    1,
  );
  // An ordinary replay of the final execution writes no second event.
  await stepCall(scenario, executionId, 'finalize');
  assert.equal(
    scenario.cache.calls.publish.filter(
      (entry) => entry.message.type === 'job-finished',
    ).length,
    1,
  );
});

test('R8: a hook publication fault changes no answer of the finalize', async () => {
  const scenario = await frameScenario({
    cacheOptions: { failEventType: 'job-finished' },
  });
  const executionId = await startRun(scenario);
  await stepCall(scenario, executionId, 'fetchFromApi');
  await stepCall(scenario, executionId, 'updateEntityCache');
  const answer = await stepCall(scenario, executionId, 'finalize');
  assert.deepEqual(answer, {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
});

test('R5: an exhausted telemetry quota budget fails the round without a second Directory read', async () => {
  let deviceCalls = 0;
  let batteryCalls = 0;
  let sleeps = 0;
  const reader = {
    ...fakeReader(),
    async deviceBatch(_credential, _customer, ids) {
      deviceCalls += 1;
      return {
        devices: ids.map((id) => ({ deviceId: id, orgUnitPath: '/' })),
        missing: [],
      };
    },
    async batteryBatch() {
      batteryCalls += 1;
      throw new GoogleConnectionError('quota');
    },
  };
  const database = fakeDatabase();
  const definitions = createSyncJobTypes({
    database,
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache: fakeCache(),
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => {
      sleeps += 1;
    },
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.deepEqual(answer.failure, [{ d1: { error: 'quota' } }]);
  // One Directory read and one telemetry budget: 26 calls and 25 waits, never 676 calls.
  assert.equal(deviceCalls, 1);
  assert.equal(batteryCalls, 26);
  assert.equal(sleeps, 25);
});

test('R5: a transient telemetry quota answer still lands the batteries', async () => {
  let batteryCalls = 0;
  const reader = {
    ...fakeReader(),
    async batteryBatch(_credential, _customer, ids) {
      batteryCalls += 1;
      if (batteryCalls === 1) throw new GoogleConnectionError('quota');
      return ids.map((id) => ({ deviceId: id, battery: 80, reports: [] }));
    },
  };
  const definitions = createSyncJobTypes({
    database: fakeDatabase(),
    cipher: { open: () => ({ token: 'delegated' }) },
    reader,
    cache: fakeCache(),
    now: () => new Date(observedAt),
    backoff: () => 1,
    sleep: async () => undefined,
  });
  const fetch = fetchStep(
    definitions.find((entry) => entry.type === 'deviceSync'),
  );
  const answer = await fetch.sendRound(items('d1'), context());
  assert.equal(batteryCalls, 2);
  assert.equal(answer.success[0].d1.battery, 80);
  assert.deepEqual(answer.failure, []);
});

/* --------------------------------------------------------------------------------------------- */
/* The full sync types: the listing, the aggregate, the cache aggregate, and the finished hook   */
/* --------------------------------------------------------------------------------------------- */

const device = (id) => ({
  deviceId: id,
  serialNumber: `serial-${id}`,
  model: 'Model',
  orgUnitPath: '/Schools/A',
  status: 'ACTIVE',
});

const battery = (id) => ({
  deviceId: id,
  battery: 80,
  reports: [{ at: observedAt, level: 80 }],
});

test('the device listing reads the device pages, then the battery pages', async (t) => {
  const { store } = await listingStore(t);
  const { byType, reader } = types({
    devicePages: [
      { devices: [device('d1')], next: 'p2' },
      { devices: [device('d2')], next: undefined },
    ],
    batteryPages: [{ batteries: [battery('d1')], next: undefined }],
  });
  const list = byType.get('deviceFullSync').handlers.listFromApi;
  const first = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: null,
    cursor: undefined,
    round: 1,
  });
  assert.equal(first.next, 'p2');
  assert.equal(first.success[0].d1.observedAt, observedAt);
  assert.deepEqual(first.cursor, { phase: 'device', observedAt });
  const second = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: 'p2',
    cursor: first.cursor,
    round: 2,
  });
  // Resume: the second call sends the token of the first page, never page 1 again (G5).
  assert.deepEqual(reader.calls.devicePage, [null, 'p2']);
  assert.equal(second.next, null);
  assert.equal(second.continues, true);
  assert.deepEqual(second.cursor, { phase: 'battery', observedAt });
  const third = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: null,
    cursor: second.cursor,
    round: 3,
  });
  assert.deepEqual(third.success, [
    { d1: { battery: 80, reports: [{ at: observedAt, level: 80 }] } },
  ]);
  assert.deepEqual(reader.calls.batteryPage, [null]);
  assert.equal(reader.calls.device, 0);
});

test('the user listing reads the user pages and no battery page', async (t) => {
  const { store } = await listingStore(t);
  const { byType, reader } = types({
    userPages: [
      {
        users: [{ userId: 'u1', primaryEmail: 'u1@example.org' }],
        next: undefined,
      },
    ],
  });
  const list = byType.get('userFullSync').handlers.listFromApi;
  const page = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: null,
    cursor: undefined,
    round: 1,
  });
  assert.equal(page.next, null);
  assert.equal(page.success[0].u1.observedAt, observedAt);
  assert.deepEqual(reader.calls.userPage, [null]);
  assert.equal(reader.calls.batteryPage, undefined);
});

test('the listing summary names the page counts and the pages that hold an entity', async (t) => {
  const { store } = await listingStore(t);
  const { byType } = types();
  const list = byType.get('deviceFullSync').handlers.listFromApi;
  const answer = await list.summary({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    pages: [
      {
        round: 1,
        success: [{ d1: {} }, { d2: {} }],
        failure: [],
        next: 'p2',
        cursor: { phase: 'device', observedAt },
        continues: false,
      },
      {
        round: 2,
        success: [],
        failure: [],
        next: null,
        cursor: { phase: 'device', observedAt },
        continues: true,
      },
      {
        round: 3,
        success: [{ d1: { battery: 80 } }],
        failure: [],
        next: null,
        cursor: { phase: 'battery', observedAt },
        continues: false,
      },
      {
        round: 4,
        success: [],
        failure: [],
        next: null,
        cursor: { phase: 'battery', observedAt },
        continues: false,
      },
    ],
  });
  assert.deepEqual(answer.success, [
    {
      [customerId]: {
        observedAt,
        devicePages: 2,
        batteryPages: 2,
        pageRounds: [1],
        pageSizes: [2],
      },
    },
  ]);
});

test('G11: the listing summary carries the battery outcome of the battery pages', async (t) => {
  const { store } = await listingStore(t);
  const { byType } = types();
  const list = byType.get('deviceFullSync').handlers.listFromApi;
  const answer = await list.summary({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    pages: [
      {
        round: 1,
        success: [{ d1: {} }],
        failure: [],
        next: null,
        cursor: { phase: 'device', observedAt },
        continues: true,
      },
      {
        round: 2,
        success: [],
        failure: [],
        next: null,
        cursor: {
          phase: 'battery',
          observedAt,
          telemetryFailure: 'permission-denied',
        },
        continues: false,
      },
    ],
  });
  // The battery page follows the device page, so its code reaches the summary entry.
  assert.deepEqual(answer.success, [
    {
      [customerId]: {
        observedAt,
        devicePages: 1,
        batteryPages: 1,
        pageRounds: [1],
        pageSizes: [1],
        telemetryFailure: 'permission-denied',
      },
    },
  ]);
});

test('G1: a failed listing plans no batch and its cache aggregate starts nothing', async (t) => {
  const { store } = await listingStore(t);
  const { byType } = types();
  const definition = byType.get('deviceFullSync');
  await listing(store, {
    success: [],
    failure: [{ [customerId]: { error: 'quota' } }],
  });
  assert.deepEqual(
    await definition.plan({ store, jobId, executionId: fileExecution }),
    { counts: [], groups: null },
  );
  await assert.rejects(
    definition.handlers.updateEntityCacheAggregate.apply(
      [{ d1: { removed: true } }],
      context({
        step: 'updateEntityCacheAggregate',
        store,
        executionId: fileExecution,
      }),
    ),
    /listing ended without a summary/,
  );
});

test('G2 and G3: the aggregate names the absent entities and removes them at the listing start', async (t) => {
  const { store } = await listingStore(t);
  const start = '2026-12-12T08:00:00.000Z';
  const { byType, database, cache, reader } = types({
    cachedIds: ['d1', 'd9'],
    removals: { d9: true },
    records: { d1: { deviceId: 'd1' }, d2: { deviceId: 'd2' } },
  });
  const definition = byType.get('deviceFullSync');
  await listing(store, {
    success: [
      {
        [customerId]: {
          observedAt: start,
          devicePages: 1,
          batteryPages: 0,
          pageRounds: [1],
          pageSizes: [1],
        },
      },
    ],
    failure: [],
  });
  await listingRound(store, 1, {
    success: [{ d1: {} }],
    failure: [],
    next: null,
    cursor: { phase: 'device', observedAt: start },
  });
  const aggregate = await definition.handlers.aggregateDataset.run(
    context({ step: 'aggregateDataset', store, executionId: fileExecution }),
  );
  // Only the cached entity that the listing does not hold travels as a removal.
  assert.deepEqual(aggregate.success, [{ d9: { removed: true } }]);
  // The aggregate calls no Google method and writes no cache key (G3).
  assert.equal(reader.calls.devicePage, undefined);
  assert.equal(cache.calls.remove.length, 0);
  assert.equal(cache.calls.publish.length, 0);
  assert.equal(
    database.calls.filter((call) => call.sql.includes('soft_delete')).length,
    0,
  );

  const applied = await definition.handlers.updateEntityCacheAggregate.apply(
    aggregate.success,
    context({
      step: 'updateEntityCacheAggregate',
      store,
      batchSize: 100,
      executionId: fileExecution,
    }),
  );
  assert.deepEqual(applied.success, [{ d9: { removed: true } }]);
  const deleteCall = database.calls.find((call) =>
    call.sql.includes('cc.soft_delete_devices'),
  );
  // The removal passes the listing start, never the time of this call (G2).
  assert.equal(deleteCall.values[2], start);
  const record = database.calls.find((call) =>
    call.sql.includes('cc.record_full_sync'),
  );
  assert.deepEqual(record.values, [customerId, jobId, start, null]);
  assert.deepEqual(cache.calls.remove, [[`cc:entity:device:${customerId}:d9`]]);
  assert.equal(cache.calls.increment.length, 1);
});

test('G11: a battery page failure keeps the device data and records the telemetry code', async (t) => {
  const { store } = await listingStore(t);
  const failure = new GoogleConnectionError('network-failure');
  const built = types({
    devicePages: [{ devices: [device('d1')], next: undefined }],
    batteryPages: [failure],
  });
  const definition = built.byType.get('deviceFullSync');
  const list = definition.handlers.listFromApi;
  const first = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: null,
    cursor: undefined,
    round: 1,
  });
  assert.equal(first.success.length, 1);
  const second = await list.read({
    ...context({ step: 'listFromApi', store, executionId: fileExecution }),
    token: null,
    cursor: first.cursor,
    round: 2,
  });
  // The device page landed. The battery page holds no entry and names its code.
  assert.deepEqual(second.success, []);
  assert.deepEqual(second.cursor, {
    phase: 'battery',
    observedAt,
    telemetryFailure: 'network-failure',
  });
  const start = '2026-12-12T08:00:00.000Z';
  await listing(store, {
    success: [
      {
        [customerId]: {
          observedAt: start,
          devicePages: 1,
          batteryPages: 1,
          pageRounds: [1],
          pageSizes: [1],
          telemetryFailure: 'network-failure',
        },
      },
    ],
    failure: [],
  });
  await listingRound(store, 1, {
    success: [{ d1: {} }],
    failure: [],
    next: null,
    cursor: { phase: 'device', observedAt: start },
  });
  // The battery page holds no entry, so the stored battery fields stay untouched.
  await listingRound(store, 2, {
    success: [],
    failure: [],
    next: null,
    cursor: {
      phase: 'battery',
      observedAt: start,
      telemetryFailure: 'network-failure',
    },
  });
  await definition.handlers.updateEntityCacheAggregate.apply(
    [],
    context({
      step: 'updateEntityCacheAggregate',
      store,
      executionId: fileExecution,
    }),
  );
  const record = built.database.calls.find((call) =>
    call.sql.includes('cc.record_full_sync'),
  );
  assert.deepEqual(record.values, [
    customerId,
    jobId,
    start,
    'network-failure',
  ]);
  // No battery statement ran, so the stored battery fields stay.
  assert.equal(
    built.database.calls.filter((call) =>
      call.sql.includes('cc.upsert_device_batteries'),
    ).length,
    0,
  );
});

test('the finished hook publishes full-sync with the projection of the type', async () => {
  const { byType, cache } = types({ state });
  await byType.get('deviceFullSync').finished({
    jobId,
    executionId,
    customerId,
    correlationId,
    status: 'completed',
    batchCount: 1,
    completedBatches: 1,
  });
  const published = cache.calls.publish[0];
  assert.equal(published.channel, `cc:entity-events:${customerId}`);
  assert.deepEqual(published.message, {
    type: 'full-sync',
    entityType: 'device',
    sync: state,
  });
  assert.equal(entityEventSchema.safeParse(published.message).success, true);
});

test('the failure code of a full sync follows the listing code and the job set', () => {
  const { byType } = types();
  const definition = byType.get('deviceFullSync');
  assert.equal(definition.failureCode('completed', []), null);
  assert.equal(definition.failureCode('cancelled', []), 'interrupted');
  assert.equal(
    definition.failureCode('failed', [{ d1: { error: 'key-unavailable' } }]),
    'key-unavailable',
  );
  // A code outside the job failure set answers the general code (ruling 6).
  assert.equal(
    definition.failureCode('failed', [{ d1: { error: 'not-a-code' } }]),
    'request-failed',
  );
});

test('R2: a cancelled cache aggregate applies no removal and publishes no freshness', async (t) => {
  const { store } = await listingStore(t);
  const start = '2026-12-12T08:00:00.000Z';
  const { byType, database, cache } = types({
    cachedIds: ['d1', 'd9'],
    removals: { d9: true },
    records: { d1: { deviceId: 'd1' }, d2: { deviceId: 'd2' } },
    batteryWrites: true,
    batteryPages: [{ batteries: [battery('d1')], next: undefined }],
  });
  const definition = byType.get('deviceFullSync');
  await listing(store, {
    success: [
      {
        [customerId]: {
          observedAt: start,
          devicePages: 1,
          batteryPages: 1,
          pageRounds: [1, 2],
          pageSizes: [1, 1],
        },
      },
    ],
    failure: [],
  });
  await listingRound(store, 1, {
    success: [{ d1: {} }],
    failure: [],
    next: null,
    cursor: { phase: 'device', observedAt: start },
  });
  await listingRound(store, 2, {
    success: [{ d1: { battery: 80, reports: [{ at: start, level: 80 }] } }],
    failure: [],
    next: null,
    cursor: { phase: 'battery', observedAt: start },
  });
  const applied = await definition.handlers.updateEntityCacheAggregate.apply(
    [{ d9: { removed: true } }],
    context({
      step: 'updateEntityCacheAggregate',
      store,
      executionId: fileExecution,
      cancelRequested: true,
    }),
  );
  // The cancelled step reports one failure and no success of its own.
  assert.deepEqual(applied, {
    success: [],
    failure: [{ [customerId]: { error: 'cancelled' } }],
  });
  const statement = (needle) =>
    database.calls.filter((call) => call.sql.includes(needle)).length;
  assert.equal(statement('cc.soft_delete_devices'), 0);
  assert.equal(statement('cc.upsert_device_batteries'), 0);
  assert.equal(statement('cc.record_full_sync'), 0);
  assert.equal(cache.calls.remove.length, 0);
  assert.equal((cache.calls.increment ?? []).length, 0);
});

test('R9: the aggregate reports a battery change and never an unchanged battery', async (t) => {
  const start = '2026-12-12T08:00:00.000Z';
  const answer = async (stored) => {
    const { store } = await listingStore(t);
    const built = types({
      cachedIds: ['d9'],
      removals: { d9: true },
      records: { d1: { deviceId: 'd1', battery: stored } },
      batteryWrites: true,
      batteryPages: [{ batteries: [battery('d1')], next: undefined }],
    });
    const definition = built.byType.get('deviceFullSync');
    await listing(store, {
      success: [
        {
          [customerId]: {
            observedAt: start,
            devicePages: 1,
            batteryPages: 1,
            pageRounds: [1, 2],
            pageSizes: [1, 1],
          },
        },
      ],
      failure: [],
    });
    await listingRound(store, 1, {
      success: [{ d1: {} }],
      failure: [],
      next: null,
      cursor: { phase: 'device', observedAt: start },
    });
    await listingRound(store, 2, {
      success: [{ d1: { battery: 80, reports: [{ at: start, level: 80 }] } }],
      failure: [],
      next: null,
      cursor: { phase: 'battery', observedAt: start },
    });
    return await definition.handlers.updateEntityCacheAggregate.apply(
      [{ d9: { removed: true } }],
      context({
        step: 'updateEntityCacheAggregate',
        store,
        executionId: fileExecution,
      }),
    );
  };
  const changed = await answer(40);
  // The battery delta travels under the device it changed, beside the removal.
  assert.deepEqual(changed.success, [
    { d9: { removed: true } },
    { d1: { battery: 80 } },
  ]);
  const unchanged = await answer(80);
  assert.deepEqual(unchanged.success, [{ d9: { removed: true } }]);
});

/**
 * The fixture of an aggregate step that applies one removal and one battery change. The fake
 * database consumes the absence and writes the battery, so a retry that ignored the applied
 * evidence would report an empty delta (review round 3, R11).
 */
async function aggregateFixture(t, over = {}) {
  const { store } = await listingStore(t);
  const start = '2026-12-12T08:00:00.000Z';
  const built = types({
    cachedIds: ['d9'],
    removals: { d9: true },
    removalWrites: true,
    records: { d1: { deviceId: 'd1', battery: 40 } },
    batteryWrites: true,
    batteryPages: [{ batteries: [battery('d1')], next: undefined }],
    ...over,
  });
  const definition = built.byType.get('deviceFullSync');
  // The input file of the aggregate step names the absent entity, so the errors-branch recovery
  // reads the same input that the flow would have written.
  await store.writeJson(
    batchResultsPath(jobId, fileExecution, 'aggregateDataset', 0),
    { success: [{ d9: { removed: true } }], failure: [] },
    1_000_000,
  );
  await listing(store, {
    success: [
      {
        [customerId]: {
          observedAt: start,
          devicePages: 1,
          batteryPages: 1,
          pageRounds: [1, 2],
          pageSizes: [1, 1],
        },
      },
    ],
    failure: [],
  });
  await listingRound(store, 1, {
    success: [{ d1: {} }],
    failure: [],
    next: null,
    cursor: { phase: 'device', observedAt: start },
  });
  await listingRound(store, 2, {
    success: [{ d1: { battery: 80, reports: [{ at: start, level: 80 }] } }],
    failure: [],
    next: null,
    cursor: { phase: 'battery', observedAt: start },
  });
  const base = context({
    step: 'updateEntityCacheAggregate',
    store,
    executionId: fileExecution,
    batchSize: 100,
  });
  return { store, built, definition, base };
}

const aggregateRecovery = (store) => ({
  jobId,
  executionId: fileExecution,
  customerId,
  step: 'updateEntityCacheAggregate',
  batchSize: 100,
  store,
});

const aggregateStatement = (built, needle) =>
  built.database.calls.filter((call) => call.sql.includes(needle)).length;

/** A store whose named evidence round fails once, after the SQL of that slice committed. */
const refuseEvidenceRound = (store, round) => {
  let refuse = true;
  return {
    ...store,
    async writeJson(path, value, maxBytes) {
      if (refuse && path.endsWith(`batchResults0.round${round}.json`)) {
        refuse = false;
        throw new Error('evidence write unavailable');
      }
      return await store.writeJson(path, value, maxBytes);
    },
  };
};

test('R11: an interrupted freshness write keeps the removal and the battery delta', async (t) => {
  const { built, definition, base } = await aggregateFixture(t, {
    recordFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /freshness write unavailable/,
  );
  // Both SQL writes committed before the later failure.
  assert.equal(built.database.records.d1.battery, 80);
  assert.equal(aggregateStatement(built, 'cc.soft_delete_devices'), 1);
  // The retry reads the slice evidence: it repeats no removal and keeps both applied outcomes.
  const retried = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(retried, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(aggregateStatement(built, 'cc.soft_delete_devices'), 1);
  assert.equal(aggregateStatement(built, 'cc.record_full_sync'), 2);
});

test('R11: the errors branch composes the applied outcomes from the slice evidence', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t, {
    recordFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /freshness write unavailable/,
  );
  // No final, no applied file: only the per-slice evidence remains. The recovery reads it without
  // a second removal or battery write.
  const recovered = await handler.recoverApplied(aggregateRecovery(store));
  assert.deepEqual(recovered, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(aggregateStatement(built, 'cc.soft_delete_devices'), 1);
  assert.equal(aggregateStatement(built, 'cc.upsert_device_batteries'), 1);
});

test('R11: a lost result write recovers the committed removal from the ledger', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t);
  const flaky = refuseEvidenceRound(store, 3);
  const handler = definition.handlers.updateEntityCacheAggregate;
  const contextOnFlaky = { ...base, store: flaky };
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], contextOnFlaky),
    /evidence write unavailable/,
  );
  // A later presence restores the entity before the retry. The ledger keeps this execution's
  // committed removal, so the retry repeats no delete and reports the removal (review round 4).
  built.database.records.d9 = { deviceId: 'd9', battery: 20 };
  const retried = await handler.apply(
    [{ d9: { removed: true } }],
    contextOnFlaky,
  );
  assert.deepEqual(retried, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(aggregateStatement(built, 'cc.soft_delete_devices'), 1);
});

test('R11: the errors branch keeps a committed removal that a later presence revived', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t);
  const flaky = refuseEvidenceRound(store, 3);
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], { ...base, store: flaky }),
    /evidence write unavailable/,
  );
  built.database.records.d9 = { deviceId: 'd9', battery: 20 };
  const recovered = await handler.recoverApplied(aggregateRecovery(flaky));
  assert.deepEqual(recovered, {
    success: [{ d9: { removed: true } }],
    failure: [],
  });
});

test('R11: a later battery observation does not replace the committed delta', async (t) => {
  const { built, definition, base } = await aggregateFixture(t, {
    recordFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /freshness write unavailable/,
  );
  // Another observation writes a newer capacity before the retry.
  built.database.records.d1.battery = 20;
  const retried = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(retried, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(aggregateStatement(built, 'cc.upsert_device_batteries'), 1);
});

test('R11: an unexecuted battery intent claims no later observation', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t, {
    batteryFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /battery write unavailable/,
  );
  built.database.records.d1.battery = 20;
  const recovered = await handler.recoverApplied(aggregateRecovery(store));
  assert.deepEqual(recovered, {
    success: [{ d9: { removed: true } }],
    failure: [],
  });
});

test('R11: an unconfirmed proposal is never an applied removal in the evidence', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t, {
    removals: { d9: false },
    recordFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /freshness write unavailable/,
  );
  const recovered = await handler.recoverApplied(aggregateRecovery(store));
  assert.deepEqual(recovered, {
    success: [{ d9: {} }, { d1: { battery: 80 } }],
    failure: [],
  });
});

test('R11: an unexecuted removal intent claims no removal', async (t) => {
  const { store, definition, base } = await aggregateFixture(t, {
    removalFailsOnce: true,
  });
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /removal write unavailable/,
  );
  // The intent names d9, but this execution's delete never ran. The recovery reports no removal,
  // even though the cached row is still absent (review round 4, R11).
  const recovered = await handler.recoverApplied(aggregateRecovery(store));
  assert.deepEqual(recovered, {
    success: [{ d9: {} }],
    failure: [],
  });
});

test('R11: a record that moves before the battery write is read at the boundary', async (t) => {
  // Another observation writes 20 between the before-record file and the SQL. The boundary check
  // answers stale, so the first write applies nothing and the retry writes the listing value from
  // the new before-record. The result is this execution's 80, never the later 20 (review round 5).
  const state = {};
  let moved = false;
  const { built, definition, base } = await aggregateFixture(t, {
    beforeApply: async (sql) => {
      if (!moved && sql.includes('cc.apply_full_sync_batteries')) {
        moved = true;
        state.database.records.d1.battery = 20;
      }
    },
  });
  state.database = built.database;
  const handler = definition.handlers.updateEntityCacheAggregate;
  const applied = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(applied, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(state.database.records.d1.battery, 80);
  // The stale attempt wrote no row. Only the retry reached the upsert.
  assert.equal(aggregateStatement(built, 'cc.upsert_device_batteries'), 1);
  assert.equal(aggregateStatement(built, 'cc.apply_full_sync_batteries'), 2);
  assert.deepEqual(built.database.appliedSlices.get('battery:0'), {
    written: 1,
    changed: 1,
  });
});

test('R11: a later battery observation stays out of an ordinary result', async (t) => {
  // The battery write commits 80. Another observation then writes 20 before the worker computes its
  // result. The result is computed from the verified before-record and the intent, so no read-back
  // can claim the later value.
  const state = {};
  const { built, definition, base } = await aggregateFixture(t, {
    afterApply: async (sql) => {
      if (sql.includes('cc.apply_full_sync_batteries'))
        state.database.records.d1.battery = 20;
    },
  });
  state.database = built.database;
  const handler = definition.handlers.updateEntityCacheAggregate;
  const applied = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(applied, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(state.database.records.d1.battery, 20);
});

test('R12: the applied ledger of a refusal holds counts and the files hold the IDs', async (t) => {
  const { store, built, definition, base } = await aggregateFixture(t);
  // A newer presence reaches the cached entity before the delete. The boundary check refuses it.
  built.database.removals.d9 = false;
  const handler = definition.handlers.updateEntityCacheAggregate;
  const applied = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(applied.success, [{ d9: {} }, { d1: { battery: 80 } }]);
  // The SQL row names counts only; no entity ID enters the execution state.
  assert.deepEqual(built.database.appliedSlices.get('removal:0'), {
    proposed: 1,
    removed: 0,
  });
  assert.deepEqual(built.database.appliedSlices.get('battery:0'), {
    written: 1,
    changed: 1,
  });
  // The per-item refusal evidence is the job file: the narrowed intent names the refused ID.
  const stale = await store.readJson(
    batchResultsRoundPath(
      jobId,
      fileExecution,
      'updateEntityCacheAggregate',
      0,
      6,
    ),
    1_000_000,
  );
  assert.deepEqual(stale, {
    kind: 'removals',
    slice: 0,
    attempt: 1,
    ids: [],
    refused: ['d9'],
  });
});

test('R11 and R13: a battery slice that moves at every attempt refuses once and finishes on retry', async (t) => {
  // Review round 6, R13. The boundary moves before each of nine calls. The first invocation answers
  // a retryable failure after its bounded answers, but it writes the refreshed before-record of the
  // refused answer. The competing writes stop, and the next invocation finishes from that evidence.
  const state = {};
  let moved = 0;
  const { built, definition, base, store } = await aggregateFixture(t, {
    beforeApply: async (sql) => {
      if (!sql.includes('cc.apply_full_sync_batteries')) return;
      if (moved >= 9) return;
      moved += 1;
      state.database.records.d1.battery =
        Number(state.database.records.d1.battery ?? 0) + 1;
    },
  });
  state.database = built.database;
  const handler = definition.handlers.updateEntityCacheAggregate;
  await assert.rejects(
    handler.apply([{ d9: { removed: true } }], base),
    /changed at every attempt/,
  );
  assert.equal(moved, 9);
  assert.equal(aggregateStatement(built, 'cc.apply_full_sync_batteries'), 9);
  // The evidence of every refused answer landed, including the ninth answer that refused the run.
  for (let index = 0; index < 9; index += 1) {
    const stale = await store.readJson(
      batchResultsRoundPath(
        jobId,
        fileExecution,
        'updateEntityCacheAggregate',
        0,
        6 + index,
      ),
      1_000_000,
    );
    assert.equal(stale.attempt, index + 1);
    assert.equal(stale.kind, 'batteries');
    assert.equal(stale.before[0].battery, 41 + index);
  }
  const applied = await handler.apply([{ d9: { removed: true } }], base);
  assert.deepEqual(applied, {
    success: [{ d9: { removed: true } }, { d1: { battery: 80 } }],
    failure: [],
  });
  assert.equal(state.database.records.d1.battery, 80);
  assert.deepEqual(built.database.appliedSlices.get('battery:0'), {
    written: 1,
    changed: 1,
  });
});

/**
 * The aggregate step of one full type whose input is one removal slice. The listing summary names
 * the listing start and holds no page, so every input ID is a removal candidate (review round 6,
 * R13).
 */
async function removalAggregateFixture(t, type, ids, over = {}) {
  const { store } = await listingStore(t);
  const start = '2026-12-12T08:00:00.000Z';
  const removals = Object.fromEntries(ids.map((id) => [id, true]));
  const built = types({ removals, removalWrites: true, ...over });
  await listing(store, {
    success: [
      {
        [customerId]: {
          observedAt: start,
          devicePages: 0,
          batteryPages: 0,
          pageRounds: [],
          pageSizes: [],
        },
      },
    ],
    failure: [],
  });
  const base = context({
    step: 'updateEntityCacheAggregate',
    store,
    executionId: fileExecution,
    batchSize: 100,
  });
  return { store, built, definition: built.byType.get(type), base };
}

/** One removal slice that refuses nine stale answers, then finishes on the next invocation. */
async function assertRemovalSettles(t, fixture, ids) {
  const { store, built, definition, base } = fixture;
  const handler = definition.handlers.updateEntityCacheAggregate;
  const entries = ids.map((id) => ({ [id]: {} }));
  await assert.rejects(
    handler.apply(entries, base),
    /changed at every attempt/,
  );
  assert.equal(aggregateStatement(built, 'cc.apply_full_sync_removals'), 9);
  // The ninth refused answer keeps the narrowed intent and the refusals, so the next invocation
  // starts from it (review round 6, R13).
  const last = await store.readJson(
    batchResultsRoundPath(
      jobId,
      fileExecution,
      'updateEntityCacheAggregate',
      0,
      4 + 8,
    ),
    1_000_000,
  );
  assert.deepEqual(last, {
    kind: 'removals',
    slice: 0,
    attempt: 9,
    ids: [ids[9]],
    refused: ids.slice(0, 9),
  });
  const applied = await handler.apply(entries, base);
  assert.deepEqual(applied, {
    success: ids.map((id, index) => ({
      [id]: index === ids.length - 1 ? { removed: true } : {},
    })),
    failure: [],
  });
  assert.equal(aggregateStatement(built, 'cc.apply_full_sync_removals'), 10);
  assert.deepEqual(built.database.appliedSlices.get('removal:0'), {
    proposed: 10,
    removed: 1,
  });
}

test('R13: a device removal slice whose boundary settles on retry finishes', async (t) => {
  // Review round 6, R13. Nine different IDs come back before the nine calls. The first invocation
  // refuses after its bounded answers and keeps the narrowed intent of the ninth answer. The next
  // invocation removes the last ID from that evidence.
  const ids = Array.from({ length: 10 }, (_, index) => `d${index}`);
  let moved = 0;
  const state = { built: undefined };
  const fixture = await removalAggregateFixture(t, 'deviceFullSync', ids, {
    beforeRemovalApply: async () => {
      if (moved >= 9) return;
      state.built.database.removals[ids[moved]] = false;
      moved += 1;
    },
  });
  state.built = fixture.built;
  await assertRemovalSettles(t, fixture, ids);
  assert.equal(moved, 9);
});

test('R13: a user removal slice whose boundary settles on retry finishes', async (t) => {
  const ids = Array.from({ length: 10 }, (_, index) => `u${index}`);
  let moved = 0;
  const state = { built: undefined };
  const fixture = await removalAggregateFixture(t, 'userFullSync', ids, {
    beforeRemovalApply: async () => {
      if (moved >= 9) return;
      state.built.database.removals[ids[moved]] = false;
      moved += 1;
    },
  });
  state.built = fixture.built;
  await assertRemovalSettles(t, fixture, ids);
  assert.equal(moved, 9);
});

/* --------------------------------------------------------------------------------------------- */
/* Parallel full-sync cache batches on one WorkerRedis                                           */
/* --------------------------------------------------------------------------------------------- */

const user = (id) => ({
  userId: id,
  primaryEmail: `${id}@example.org`,
  orgUnitPath: '/Students',
  fullName: 'User One',
});

async function fullSyncCacheBatches(t, type, readerOptions) {
  const stub = await startRedisStub();
  const connection = {
    url: `redis://127.0.0.1:${stub.port}`,
    tls: null,
  };
  connection['password'] = 'example-test-password';
  const cache = new WorkerRedis(connection);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  const scenario = await frameScenario({
    type,
    readerOptions,
    cache,
  });
  const begun = await scenario.frame.run(
    {
      step: 'begin',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    frameSignal(),
  );
  const executionId = begun.executionId;
  const list = await scenario.frame.run(
    {
      step: 'listFromApi',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
    },
    frameSignal(),
  );
  assert.equal(list.outcome, 'succeeded');
  const split = await scenario.frame.run(
    {
      step: 'split',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
    },
    frameSignal(),
  );
  assert.deepEqual(split.batches, [0, 1]);
  return { scenario, executionId, stub };
}

test('two parallel device full-sync batches on one shared WorkerRedis both succeed', async (t) => {
  const firstPage = Array.from({ length: 300 }, (_, index) =>
    device(`d1-${index}`),
  );
  const secondPage = Array.from({ length: 300 }, (_, index) =>
    device(`d2-${index}`),
  );
  const { scenario, executionId, stub } = await fullSyncCacheBatches(
    t,
    'deviceFullSync',
    {
      devicePages: [
        { devices: firstPage, next: 'p2' },
        { devices: secondPage, next: undefined },
      ],
    },
  );
  const [first, second] = await Promise.all([
    stepCall(scenario, executionId, 'updateEntityCache', 0, 0),
    stepCall(scenario, executionId, 'updateEntityCache', 1, 0),
  ]);
  assert.deepEqual(first, {
    outcome: 'succeeded',
    successCount: 300,
    failureCount: 0,
  });
  assert.deepEqual(second, {
    outcome: 'succeeded',
    successCount: 300,
    failureCount: 0,
  });
  assert.equal(stub.stats.setCount, 600);
});

test('two parallel user full-sync batches of 500 users on one shared WorkerRedis both succeed', async (t) => {
  const firstPage = Array.from({ length: 500 }, (_, index) =>
    user(`u1-${index}`),
  );
  const secondPage = Array.from({ length: 500 }, (_, index) =>
    user(`u2-${index}`),
  );
  const { scenario, executionId, stub } = await fullSyncCacheBatches(
    t,
    'userFullSync',
    {
      userPages: [
        { users: firstPage, next: 'p2' },
        { users: secondPage, next: undefined },
      ],
    },
  );
  const [first, second] = await Promise.all([
    stepCall(scenario, executionId, 'updateEntityCache', 0, 0),
    stepCall(scenario, executionId, 'updateEntityCache', 1, 0),
  ]);
  assert.deepEqual(first, {
    outcome: 'succeeded',
    successCount: 500,
    failureCount: 0,
  });
  assert.deepEqual(second, {
    outcome: 'succeeded',
    successCount: 500,
    failureCount: 0,
  });
  assert.equal(stub.stats.setCount, 1000);
});

test('OU access: the four sync types hold no item actions', () => {
  const { definitions } = types();
  assert.deepEqual(
    definitions.map((definition) => [definition.type, definition.itemActions]),
    [
      ['deviceSync', null],
      ['userSync', null],
      ['deviceFullSync', null],
      ['userFullSync', null],
    ],
  );
});
