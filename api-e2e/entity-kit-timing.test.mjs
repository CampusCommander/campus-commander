import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import os from 'node:os';
import test from 'node:test';
import {
  cleanRecord,
  cpuModelName,
  eventShape,
  EXPORT_SAMPLES,
  EXPORT_WARMUPS,
  measureExportTiming,
  measureGridPageTiming,
  measureFeedTiming,
  measureScopedReadTiming,
  measureScopedStreamTiming,
  measureAccessReadTiming,
  frameIds,
  summarize,
  timeStreamOperation,
} from './entity-kit-timing.mjs';

test('the p95 is sample 190 of 200, with the median, the minimum, and the maximum', () => {
  // A fixed mixed order of samples 1 to 200, so the summary must sort them.
  const samples = Array.from({ length: 200 }, (_, index) => index + 1).map(
    (value) => ((value * 37) % 200) + 1,
  );
  assert.deepEqual(summarize(samples), {
    p95Ms: 190,
    medianMs: 100.5,
    minMs: 1,
    maxMs: 200,
  });
});

test('the CPU model name spells the clock separator without an @', () => {
  assert.equal(
    cpuModelName('Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz'),
    'Intel(R) Xeon(R) Platinum 8370C CPU at 2.80GHz',
  );
  assert.equal(
    cpuModelName('AMD Ryzen 9 9950X3D 16-Core Processor'),
    'AMD Ryzen 9 9950X3D 16-Core Processor',
  );
});

test('the summary rounds each time to two decimals', () => {
  assert.deepEqual(summarize([1.234, 2.345, 3.456, 4.567]), {
    p95Ms: 4.57,
    medianMs: 2.9,
    minMs: 1.23,
    maxMs: 4.57,
  });
});

const accepting = (field) => ({
  safeParse: (value) => ({ success: field in value }),
});

test('the shape pick builds ids when the schema accepts ids', () => {
  const event = eventShape(accepting('ids'), {
    jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
    entityType: 'device',
    ids: ['device-1'],
  });
  assert.equal(event.type, 'entity-batch');
  assert.deepEqual(event.ids, ['device-1']);
  assert.equal('deviceIds' in event, false);
});

test('the shape pick builds deviceIds when the schema accepts deviceIds only', () => {
  const event = eventShape(
    { safeParse: (value) => ({ success: 'deviceIds' in value }) },
    {
      jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
      entityType: 'user',
      ids: ['user-1'],
    },
  );
  assert.deepEqual(event.deviceIds, ['user-1']);
  assert.equal('ids' in event, false);
});

test('the shape pick throws when the schema accepts neither shape', () => {
  assert.throws(
    () =>
      eventShape(
        { safeParse: () => ({ success: false }) },
        {
          jobId: '6f0a3b1e-3f6f-4a63-9e5a-8e1d2c4b7a90',
          entityType: 'device',
          ids: ['device-1'],
        },
      ),
    /refused the ids and deviceIds shapes of device/,
  );
});

test('the frame ID read names ids, deviceIds, and userIds', () => {
  assert.deepEqual(frameIds({ type: 'entity-batch', ids: ['a', 'b'] }), [
    'a',
    'b',
  ]);
  assert.deepEqual(frameIds({ type: 'entity-batch', deviceIds: ['c'] }), ['c']);
  assert.deepEqual(frameIds({ type: 'entity-batch', userIds: ['d'] }), ['d']);
  assert.deepEqual(frameIds({ type: 'entity-batch', ids: [1, 2] }), ['1', '2']);
  assert.equal(frameIds({ type: 'entity-batch' }), null);
});

/**
 * Run one stream operation against fake readers. The fake publish counts the
 * open readers at the moment of publication, then delivers the frame to each
 * one. The count is the number of active streams, not the number the timing
 * waits on.
 */
async function readersAtPublication(operation) {
  const active = [];
  const counts = { device: [], user: [] };
  const taken = await timeStreamOperation({
    operation,
    warmups: 1,
    samples: 2,
    openStream: async () => {
      const state = { matched: { device: 0, user: 0 }, waiters: [] };
      active.push(state);
      return state;
    },
    closeStream: (state) => {
      active.splice(active.indexOf(state), 1);
    },
    makeEvent: (entity) => ({
      type: 'entity-batch',
      entityType: entity,
      ids: ['row-1'],
    }),
    publish: async (event) => {
      counts[event.entityType].push(active.length);
      for (const state of active) {
        state.matched[event.entityType] += 1;
        for (const notify of [...state.waiters]) notify();
      }
    },
  });
  return { active: active.length, counts, taken };
}

test('stream-1 publishes to one open reader and stream-20 to twenty', async () => {
  // One warm-up round and two sample rounds per entity: three publications each.
  const one = await readersAtPublication('stream-1');
  assert.deepEqual(one.counts, { device: [1, 1, 1], user: [1, 1, 1] });
  assert.equal(one.taken.device.length, 2);
  assert.equal(one.taken.user.length, 2);
  assert.equal(one.active, 0);

  const twenty = await readersAtPublication('stream-20');
  assert.deepEqual(twenty.counts, {
    device: [20, 20, 20],
    user: [20, 20, 20],
  });
  assert.equal(twenty.taken.device.length, 2);
  assert.equal(twenty.taken.user.length, 2);
  assert.equal(twenty.active, 0);
});

test('the record guard refuses a customer ID, an email address, a URL, and a path', () => {
  const clean = {
    commit: '0bf7aba700f18184fd5ae04f07f3e2642b2e2f80',
    cpuModel: 'AMD Ryzen 9 9950X3D 16-Core Processor',
    operations: [{ operation: 'row-reads', entity: 'devices', p95Ms: 12.5 }],
  };
  assert.equal(cleanRecord(clean, 'C0exampletenant'), clean);
  assert.throws(() =>
    cleanRecord({ clean, id: 'C0exampletenant' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, user: 'person@example.org' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, url: 'https://example.test' }, 'C0exampletenant'),
  );
  assert.throws(() =>
    cleanRecord({ clean, path: '/home/reviewer/out' }, 'C0exampletenant'),
  );
});

test('T1 the grid page pass signs in as the identity and times only the two page reads', async () => {
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = await mkdtemp(join(tmpdir(), 'grid-page-timing-'));
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = folder;
  const publicOrigin = 'https://cc.example';
  const calls = [];
  const generationKeys = [];
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = target.pathname;
    calls.push({ path, method: options.method ?? 'GET' });
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['cc-oidc=1; Path=/'],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin)
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    if (path === '/api/auth/callback')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['__Host-cc-session=session; Path=/'],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({ csrfToken: 'a'.repeat(64), identity: { id: 'p-1' } });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: 'C0000001' } });
    if (path === '/api/devices/query' || path === '/api/users/query')
      return json({ page: { matching: 5, rows: [] } });
    throw new Error(`The pass called an unexpected path: ${path}`);
  };
  const record = await measureGridPageTiming({
    request,
    ca: 'ca',
    publicOrigin,
    identity: 'tech-lee',
    redis: {
      async incr(key) {
        generationKeys.push(key);
        return 1;
      },
    },
  });
  assert.equal(record.identity, 'tech-lee');
  assert.deepEqual(record.entities, { devices: 5, users: 5 });
  assert.deepEqual(
    record.operations.map((row) => `${row.operation}/${row.entity}`),
    [
      'grid-page-miss/devices',
      'grid-page-miss/users',
      'grid-page-hit/devices',
      'grid-page-hit/users',
    ],
  );
  for (const row of record.operations) {
    assert.equal(row.samples, 200);
    assert.equal(row.warmups, 10);
  }
  assert.equal(
    calls.some((call) => call.path.includes('google-connection')),
    false,
    'The pass runs no connection setup.',
  );
  assert.equal(
    calls.some((call) => call.path.endsWith('/sync') && call.method === 'POST'),
    false,
    'The pass runs no sync.',
  );
  // 2 matching reads, 2 hit warm reads, then 2 operations x 2 entities x
  // (10 warm-ups + 200 samples).
  assert.equal(
    calls.filter((call) => call.path.endsWith('/query')).length,
    2 + 2 + 2 * 2 * 210,
  );
  assert.equal(generationKeys.length, 2 * 210);
  const written = JSON.parse(
    await readFile(join(folder, 'grid-page-timing-tech-lee.json'), 'utf8'),
  );
  assert.deepEqual(written.operations, record.operations);
});

/**
 * The fake stack of the export pass. It answers the sign-in flow, the sync, the one selection call,
 * and the export route, and records every call with its body. The export answer varies so a refusal
 * test can name one wrong part.
 */
function exportPassFake({
  publicOrigin = 'https://cc.example',
  status = 201,
  rows = 5,
  omittedCount = 0,
} = {}) {
  const calls = [];
  const json = (body, code = 200) => ({
    status: code,
    text: JSON.stringify(body),
    headers: {},
  });
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = target.pathname;
    calls.push({ path, method: options.method ?? 'GET', body: options.body });
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['cc-oidc=1; Path=/'],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin)
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    if (path === '/api/auth/callback')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['__Host-cc-session=session; Path=/'],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({ csrfToken: 'a'.repeat(64), identity: { id: 'p-1' } });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: 'C0000001' } });
    if (path === '/api/devices/selection/ops')
      return json({ selection: { spec: { terms: [] } } });
    if (path === '/api/devices/exports')
      return {
        status,
        text:
          status === 201
            ? JSON.stringify({
                jobId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
                displayId: 'EXP-001',
                status: 'accepted',
                rows,
                omittedCount,
              })
            : 'The export route failed.',
        headers: {},
      };
    throw new Error(`The pass called an unexpected path: ${path}`);
  };
  return { request, calls, publicOrigin };
}

test('T1 the export pass selects once and times only the export request', async () => {
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = await mkdtemp(join(tmpdir(), 'export-timing-'));
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = folder;
  const fake = exportPassFake({ rows: 5 });
  const record = await measureExportTiming({
    request: fake.request,
    ca: 'ca',
    publicOrigin: fake.publicOrigin,
    identity: 'tech-lee',
    expectedRows: 5,
  });
  assert.equal(record.identity, 'tech-lee');
  assert.equal(record.rows, 5);
  assert.equal(record.omittedCount, 0);
  assert.equal(record.warmups, EXPORT_WARMUPS);
  assert.equal(record.samples, EXPORT_SAMPLES);
  assert.equal(typeof record.p95Ms, 'number');
  assert.equal(typeof record.medianMs, 'number');
  const selections = fake.calls.filter(
    (call) => call.path === '/api/devices/selection/ops',
  );
  const exports = fake.calls.filter(
    (call) => call.path === '/api/devices/exports',
  );
  assert.equal(selections.length, 1, 'The pass sets the selection once.');
  assert.equal(
    exports.length,
    EXPORT_WARMUPS + EXPORT_SAMPLES,
    'The pass sends three warm-ups and forty samples.',
  );
  assert.deepEqual(selections[0].body.ops, [
    { op: 'selectAll', predicates: [] },
  ]);
  assert.equal(selections[0].body.gridId, 'devices');
  assert.deepEqual(
    {
      gridId: exports[0].body.gridId,
      tabId: exports[0].body.tabId,
      purpose: exports[0].body.purpose,
      format: exports[0].body.format,
      sort: exports[0].body.sort,
      columns: exports[0].body.columns,
    },
    {
      gridId: 'devices',
      tabId: selections[0].body.tabId,
      purpose: 'edit',
      format: 'csv',
      sort: { field: 'serialNumber', direction: 'asc' },
      columns: [],
    },
  );
  assert.ok(
    fake.calls.indexOf(selections[0]) < fake.calls.indexOf(exports[0]),
    'The selection lands before the first export.',
  );
  const written = JSON.parse(
    await readFile(join(folder, 'export-timing-tech-lee.json'), 'utf8'),
  );
  assert.deepEqual(written, record);
});

test('T1 the export pass refuses another status, another row count, and a left-out device', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = await mkdtemp(
    join(tmpdir(), 'export-timing-refusal-'),
  );
  const run = (fake) =>
    measureExportTiming({
      request: fake.request,
      ca: 'ca',
      publicOrigin: fake.publicOrigin,
      identity: 'tech-lee',
      expectedRows: 5,
    });
  await assert.rejects(
    () => run(exportPassFake({ status: 500 })),
    /The export route failed/,
    'A status other than 201 ends the run.',
  );
  await assert.rejects(
    () => run(exportPassFake({ rows: 4 })),
    /The export kept 4 rows, not 5/,
    'Another row count ends the run.',
  );
  await assert.rejects(
    () => run(exportPassFake({ omittedCount: 1 })),
    /The export left out 1 devices/,
    'A left-out device ends the run.',
  );
});

test('T1 a host whose CPU model names a clock rate passes the record guard', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = await mkdtemp(
    join(tmpdir(), 'export-timing-cpu-model-'),
  );
  // Intel Xeon hosts of the GitHub ubuntu-24.04 runner pool answer a model
  // with the clock rate after an `@`, which the record guard refused.
  const realCpus = os.cpus;
  os.cpus = () => [{ model: 'Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz' }];
  try {
    const fake = exportPassFake({ rows: 5 });
    const record = await measureExportTiming({
      request: fake.request,
      ca: 'ca',
      publicOrigin: fake.publicOrigin,
      identity: 'tech-lee',
      expectedRows: 5,
    });
    assert.equal(
      record.cpuModel,
      'Intel(R) Xeon(R) Platinum 8370C CPU at 2.80GHz',
    );
    assert.equal(record.cpuCount, 1);
  } finally {
    os.cpus = realCpus;
  }
});

/**
 * The fake review stack of the feed pass. The scoped identity answers each row of an odd page
 * index, so half of the administrator page lies inside its scope. `leak` makes the fake server
 * deliver the whole batch to the scoped reader, as a stream without a scope guard would.
 */
async function feedHarness({ leak = false } = {}) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = await mkdtemp(join(tmpdir(), 'feed-timing-'));
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = folder;
  const publicOrigin = 'https://cc.example';
  const customer = 'C0000001';
  const page = {
    device: [
      'device-0',
      'device-1',
      'device-2',
      'device-3',
      'device-4',
      'device-5',
    ],
    user: ['user-0', 'user-1', 'user-2', 'user-3', 'user-4', 'user-5'],
  };
  const field = { device: 'deviceId', user: 'userId' };
  const scope = {
    device: page.device.filter((_, index) => index % 2 === 1),
    user: page.user.filter((_, index) => index % 2 === 1),
  };
  const inside = new Set([...scope.device, ...scope.user]);
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const coverage = {
    administrator: [
      { action: 'devices:read', coverage: 'all' },
      { action: 'users:read', coverage: 'all' },
    ],
    'tech-lee': [
      { action: 'devices:read', coverage: 'scoped' },
      { action: 'users:read', coverage: 'scoped' },
    ],
  };
  let pendingIdentity = null;
  const calls = [];
  const signIns = [];
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = target.pathname;
    calls.push({
      path,
      method: options.method ?? 'GET',
      cookie: options.cookie,
    });
    if (path === '/api/auth/login') {
      pendingIdentity = null;
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['cc-oidc=1; Path=/'],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    }
    if (target.origin !== publicOrigin) {
      pendingIdentity = target.searchParams.get('review_identity');
      signIns.push(pendingIdentity);
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path === '/api/auth/callback')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [
            `__Host-cc-session=session-${pendingIdentity}; Path=/`,
          ],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session') {
      const identity = (options.cookie ?? '').replace(
        /^__Host-cc-session=session-/,
        '',
      );
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: 'p-1', assetCoverage: coverage[identity] },
      });
    }
    if (path === '/api/devices/query' || path === '/api/users/query') {
      const entity = path.includes('devices') ? 'device' : 'user';
      return json({
        page: {
          matching: page[entity].length,
          rows: page[entity].map((id) => ({ [field[entity]]: id })),
        },
      });
    }
    if (path === '/api/devices/by-ids' || path === '/api/users/by-ids') {
      const entity = path.includes('devices') ? 'device' : 'user';
      const body =
        typeof options.body === 'string'
          ? JSON.parse(options.body)
          : options.body;
      const asked = body[entity === 'device' ? 'deviceIds' : 'userIds'];
      const answered = scope[entity].filter((id) => asked.includes(id));
      return json({ rows: answered.map((id) => ({ [field[entity]]: id })) });
    }
    throw new Error(`The feed pass called an unexpected path: ${path}`);
  };
  const readers = [];
  const published = [];
  // The feed-open transport calls of the pass. The controlled clock advances by
  // the step of one open, so the measured span must equal it.
  const opens = [];
  const closes = [];
  const clock = { nanos: 0n };
  const openStep = 3_000_000n;
  const transport = {
    timeoutMs: 50,
    async openStatus({ cookie }) {
      opens.push(cookie);
      clock.nanos += openStep;
      return {
        status: 200,
        close: () => {
          closes.push(cookie);
        },
      };
    },
    openReader({ cookie, expected }) {
      const identity = String(cookie).replace(
        /^__Host-cc-session=session-/,
        '',
      );
      const state = {
        matched: { device: 0, user: 0 },
        waiters: [],
        status: 200,
        stream: { destroy: () => undefined },
        deliver(event) {
          const ids = frameIds(event);
          const wanted = expected?.[event.entityType];
          if (ids === null || !wanted) return;
          if (ids.length !== wanted.length) return;
          if (!ids.every((id, index) => id === wanted[index])) return;
          state.matched[event.entityType] += 1;
          for (const notify of [...state.waiters]) notify();
        },
      };
      state.identity = identity;
      readers.push(state);
      return state;
    },
  };
  const redis = {
    async publish(channel, payload) {
      const event = JSON.parse(payload);
      published.push({ channel, event });
      for (const reader of readers) {
        const deliver =
          leak || reader.identity !== 'tech-lee'
            ? event
            : {
                ...event,
                ids: event.ids.filter((id) => inside.has(id)),
              };
        reader.deliver(deliver);
      }
      return 1;
    },
  };
  return {
    folder,
    customer,
    publicOrigin,
    page,
    scope,
    calls,
    signIns,
    readers,
    published,
    opens,
    closes,
    clock,
    openStep,
    transport,
    redis,
    request,
  };
}

/**
 * The production frame parser over a fake HTTPS transport. The server emits the whole
 * outside-containing batch first and the matching scoped frame second, so only a
 * latched violation refuses the run (Scope 12, T2). It makes no network call.
 */
async function productionFeedHarness({ leak }) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = await mkdtemp(
    join(tmpdir(), 'feed-parser-'),
  );
  const publicOrigin = 'https://cc.example';
  const customer = 'C0000001';
  const page = {
    device: [
      'device-0',
      'device-1',
      'device-2',
      'device-3',
      'device-4',
      'device-5',
    ],
    user: ['user-0', 'user-1', 'user-2', 'user-3', 'user-4', 'user-5'],
  };
  const field = { device: 'deviceId', user: 'userId' };
  const scope = {
    device: page.device.filter((_, index) => index % 2 === 1),
    user: page.user.filter((_, index) => index % 2 === 1),
  };
  const inside = new Set([...scope.device, ...scope.user]);
  const coverage = {
    administrator: [
      { action: 'devices:read', coverage: 'all' },
      { action: 'users:read', coverage: 'all' },
    ],
    'tech-lee': [
      { action: 'devices:read', coverage: 'scoped' },
      { action: 'users:read', coverage: 'scoped' },
    ],
  };
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  let pendingIdentity = null;
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = target.pathname;
    if (path === '/api/auth/login') {
      pendingIdentity = null;
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['cc-oidc=1; Path=/'],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    }
    if (target.origin !== publicOrigin) {
      pendingIdentity = target.searchParams.get('review_identity');
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path === '/api/auth/callback')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [
            `__Host-cc-session=session-${pendingIdentity}; Path=/`,
          ],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session') {
      const identity = String(options.cookie ?? '').replace(
        /^__Host-cc-session=session-/,
        '',
      );
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: 'p-1', assetCoverage: coverage[identity] },
      });
    }
    if (path === '/api/devices/query' || path === '/api/users/query') {
      const entity = path.includes('devices') ? 'device' : 'user';
      return json({
        page: {
          matching: page[entity].length,
          rows: page[entity].map((id) => ({ [field[entity]]: id })),
        },
      });
    }
    if (path === '/api/devices/by-ids' || path === '/api/users/by-ids') {
      const entity = path.includes('devices') ? 'device' : 'user';
      return json({
        rows: scope[entity].map((id) => ({ [field[entity]]: id })),
      });
    }
    throw new Error(`The feed pass called an unexpected path: ${path}`);
  };
  const store = [];
  const counts = { outside: 0, matching: 0 };
  const previous = https.request;
  https.request = (options, callback) => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.setEncoding = () => undefined;
    const stream = new EventEmitter();
    const entry = {
      response,
      scoped: String(options.headers.cookie).endsWith('tech-lee'),
    };
    stream.end = () => {
      store.push(entry);
      callback(response);
    };
    stream.destroy = () => {
      const index = store.indexOf(entry);
      if (index >= 0) store.splice(index, 1);
      response.removeAllListeners();
    };
    return stream;
  };
  const redis = {
    async publish(channel, payload) {
      const event = JSON.parse(payload);
      for (const entry of store) {
        const emit = (frame) =>
          entry.response.emit(
            'data',
            `event: entity-batch\ndata: ${JSON.stringify(frame)}\n\n`,
          );
        if (!entry.scoped) {
          emit(event);
          continue;
        }
        // The violating frame comes first, and the matching scoped frame follows it.
        if (leak) {
          emit(event);
          counts.outside += 1;
        }
        emit({ ...event, ids: event.ids.filter((id) => inside.has(id)) });
        counts.matching += 1;
      }
      return store.length;
    },
  };
  return {
    request,
    redis,
    customer,
    publicOrigin,
    store,
    counts,
    transport: {
      timeoutMs: 100,
      openStatus: async () => ({ status: 200, close: () => undefined }),
    },
    restore: () => {
      https.request = previous;
    },
  };
}

test('T1 the feed pass signs in as each identity, times the open to 200, and the publish to the frame', async () => {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const harness = await feedHarness();
  // A controlled clock: the only advance is the step of one feed open, so every
  // feed-open sample must measure the awaited transport call, not an immediate answer.
  const realHrtime = process.hrtime.bigint;
  process.hrtime.bigint = () => harness.clock.nanos;
  let records;
  try {
    records = await measureFeedTiming({
      request: harness.request,
      ca: 'ca',
      publicOrigin: harness.publicOrigin,
      redis: harness.redis,
      customerId: harness.customer,
      identities: ['administrator', 'tech-lee'],
      transport: harness.transport,
    });
  } finally {
    process.hrtime.bigint = realHrtime;
  }

  // The pass signs in as each identity once.
  assert.deepEqual(harness.signIns, ['administrator', 'tech-lee']);
  // The first page of each entity is read as the administrator, and the scoped by-ids answer
  // is read as the scoped identity.
  const queryCalls = harness.calls.filter((call) =>
    call.path.endsWith('/query'),
  );
  assert.equal(queryCalls.length, 2);
  for (const call of queryCalls)
    assert.equal(call.cookie, '__Host-cc-session=session-administrator');
  const byIdCalls = harness.calls.filter((call) =>
    call.path.endsWith('/by-ids'),
  );
  assert.equal(byIdCalls.length, 2);
  for (const call of byIdCalls)
    assert.equal(call.cookie, '__Host-cc-session=session-tech-lee');

  // The feed-open transport: every open of both identity cookies is closed, and the
  // measured span equals the controlled step of the awaited call.
  assert.equal(harness.opens.length, 2 * 2 * 210);
  assert.equal(harness.closes.length, harness.opens.length);
  for (const identity of ['administrator', 'tech-lee']) {
    const cookie = `__Host-cc-session=session-${identity}`;
    assert.equal(
      harness.opens.filter((value) => value === cookie).length,
      2 * 210,
    );
    assert.equal(
      harness.closes.filter((value) => value === cookie).length,
      2 * 210,
    );
  }
  for (const record of records) {
    for (const row of record.operations.filter(
      (entry) => entry.operation === 'feed-open',
    )) {
      assert.equal(
        row.minMs,
        3,
        'The measured span starts before the open call.',
      );
      assert.equal(row.maxMs, 3, 'The measured span ends after the open call.');
    }
  }

  assert.deepEqual(
    records.map((record) => record.identity),
    ['administrator', 'tech-lee'],
  );
  assert.deepEqual(records[0].entities.devices, {
    page: 6,
    inside: 3,
    outside: 3,
    skipped: false,
  });
  assert.deepEqual(records[1].entities.users, {
    page: 6,
    inside: 3,
    outside: 3,
    skipped: false,
  });
  for (const record of records) {
    assert.deepEqual(
      record.operations.map((row) => `${row.operation}/${row.entity}`),
      [
        'feed-open/devices',
        'feed-open/users',
        'feed-event/devices',
        'feed-event/users',
      ],
    );
    for (const row of record.operations) {
      assert.equal(row.samples, 200);
      assert.equal(row.warmups, 10);
    }
    // The record holds no customer, email, URL, or path.
    assert.equal(JSON.stringify(record).includes(harness.customer), false);
  }
  // 2 identities x 2 entities x (10 warm-ups + 200 samples) opens.
  assert.equal(
    harness.calls.filter((call) => call.path === '/api/auth/session').length,
    2,
  );
  // 2 identities x 2 entities x (10 warm-ups + 200 samples) publishes.
  assert.equal(harness.published.length, 2 * 2 * 210);
  const firstDevice = harness.published.find(
    (entry) => entry.event.entityType === 'device',
  );
  // The batch interleaves the inside IDs first: odd pages first, then even pages.
  assert.deepEqual(firstDevice.event.ids, [
    'device-1',
    'device-0',
    'device-3',
    'device-2',
    'device-5',
    'device-4',
  ]);
  assert.equal(firstDevice.channel, `cc:entity-events:${harness.customer}`);

  for (const identity of ['administrator', 'tech-lee']) {
    const written = JSON.parse(
      await readFile(
        join(harness.folder, `feed-timing-${identity}.json`),
        'utf8',
      ),
    );
    assert.deepEqual(
      written.operations,
      records.find((record) => record.identity === identity).operations,
    );
  }
});

test('T2 a scoped frame that holds an outside ID fails the pass', async () => {
  const harness = await feedHarness({ leak: true });
  await assert.rejects(
    measureFeedTiming({
      request: harness.request,
      ca: 'ca',
      publicOrigin: harness.publicOrigin,
      redis: harness.redis,
      customerId: harness.customer,
      identities: ['administrator', 'tech-lee'],
      transport: harness.transport,
    }),
    /did not arrive within 50 ms/,
  );
});

test('T2 the production parser refuses an outside frame even when a matching frame follows', async () => {
  const leak = await productionFeedHarness({ leak: true });
  try {
    await assert.rejects(
      measureFeedTiming({
        request: leak.request,
        ca: 'ca',
        publicOrigin: leak.publicOrigin,
        redis: leak.redis,
        customerId: leak.customer,
        identities: ['administrator', 'tech-lee'],
        transport: leak.transport,
      }),
      /outside the scope/,
    );
    // The matching frames did arrive after the violating ones, and the latch refused them.
    assert.ok(leak.counts.outside > 0, 'The violation frames were delivered.');
    assert.ok(
      leak.counts.matching > 0,
      'A matching frame followed the violation.',
    );
    assert.equal(leak.store.length, 0, 'Every reader closed.');
  } finally {
    leak.restore();
  }

  // The clean control: the same parser and transport, without a violating frame.
  const clean = await productionFeedHarness({ leak: false });
  try {
    const records = await measureFeedTiming({
      request: clean.request,
      ca: 'ca',
      publicOrigin: clean.publicOrigin,
      redis: clean.redis,
      customerId: clean.customer,
      identities: ['administrator', 'tech-lee'],
      transport: clean.transport,
    });
    assert.deepEqual(
      records.map((record) => record.identity),
      ['administrator', 'tech-lee'],
    );
    assert.equal(clean.counts.outside, 0);
    assert.ok(clean.counts.matching > 0, 'The matching frames were delivered.');
    assert.equal(clean.store.length, 0, 'Every reader closed.');
  } finally {
    clean.restore();
  }
});

/**
 * A fake review stack for the scoped read pass. It answers the sign-in flow, the pages,
 * the by-ids reads, the OU lists, the Fleet Status counts, and the selection routes from
 * the rows that each identity may read. `leak` adds one outside row to a by-ids answer
 * and `drop` removes one inside row. The clock advances only inside a request, so a
 * recorded sample that holds setup time shows a longer span.
 */
function scopedReadHarness({ leak = false, drop = false } = {}) {
  const randomUUID = () => globalThis.crypto.randomUUID();
  const publicOrigin = 'https://cc.example';
  const customer = 'C0exampletenant';
  const inside = {
    device: ['device-1', 'device-2', 'device-3'],
    user: ['user-1', 'user-2', 'user-3'],
  };
  const outside = {
    device: ['device-4', 'device-5', 'device-6'],
    user: ['user-4', 'user-5', 'user-6'],
  };
  const idField = { device: 'deviceId', user: 'userId' };
  const bodyField = { device: 'deviceIds', user: 'userIds' };
  const plural = { device: 'devices', user: 'users' };
  const clock = { nanos: 0n, step: 4_000_000n };
  const calls = [];
  const signIns = [];
  let chosen = null;
  let unauthorized = 0;
  let byIdsSeen = 0;
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const identityOf = (cookie) => {
    const match = /__Host-cc-session=session-([a-z-]+)/.exec(cookie ?? '');
    return match ? match[1] : 'anonymous';
  };
  const entities = ['device', 'user'];
  const entityOfPath = (path) =>
    entities.find((entity) => path.startsWith(`/api/${plural[entity]}/`));
  const request = async (url, options = {}) => {
    clock.nanos += clock.step;
    const target = url instanceof URL ? url : new URL(String(url));
    const path = `${target.pathname}${target.search}`;
    const identity = identityOf(options.cookie);
    calls.push({ path, method: options.method ?? 'GET', identity });
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`cc-oidc=${randomUUID()}; Path=/`],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin) {
      chosen = target.searchParams.get('review_identity');
      signIns.push(chosen);
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path.startsWith('/api/auth/callback'))
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`__Host-cc-session=session-${chosen}; Path=/`],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: randomUUID() },
      });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: customer } });
    const entity = entityOfPath(path);
    if (entity === undefined)
      throw new Error(
        `The scoped read pass called an unexpected path: ${path}`,
      );
    const scoped = identity !== 'administrator';
    const readable = scoped
      ? inside[entity]
      : [...inside[entity], ...outside[entity]];
    const matching = scoped ? inside[entity].length : readable.length;
    if (path === `/api/${plural[entity]}/query`)
      return json({
        page: {
          matching,
          rows: readable.map((id) => ({ [idField[entity]]: id })),
        },
      });
    if (path === `/api/${plural[entity]}/by-ids`) {
      const sent = JSON.parse(JSON.stringify(options.body));
      const ids = sent[bodyField[entity]];
      byIdsSeen += 1;
      // The named by-ids request answers 401 once. The pass signs in again and repeats it.
      if (byIdsSeen === unauthorized)
        return { status: 401, text: 'Unauthorized', headers: {} };
      const answered = ids.filter((id) => readable.includes(id));
      if (leak) answered.push(outside[entity][0]);
      if (drop) answered.splice(0, 1);
      return json({
        rows: answered.map((id) => ({ [idField[entity]]: id })),
      });
    }
    if (path === `/api/${plural[entity]}/org-units`)
      return json({
        orgUnits:
          entity === 'device'
            ? [
                { path: '/Schools/Smith', devices: 3 },
                { path: '/Schools/Jones', devices: 3 },
              ]
            : [
                { path: '/Schools/Smith', users: 3 },
                { path: '/Schools/Jones', users: 3 },
              ],
      });
    if (path.startsWith(`/api/${plural[entity]}/fleet-status`)) {
      // The device route refuses a missing zone (device-fleet-status.ts).
      const zone = new URL(`${publicOrigin}${path}`).searchParams.get(
        'timeZone',
      );
      if (entity === 'device' && !zone)
        return json({ reason: 'invalid-time-zone' }, 400);
      return json(
        entity === 'device'
          ? {
              sync: null,
              readAt: '2026-12-10T12:00:00.000Z',
              timeZone: 'UTC',
              cutoffs: null,
              devices: null,
              orgUnits: null,
              contact: null,
              battery: null,
              autoUpdate: null,
            }
          : {
              sync: null,
              readAt: '2026-12-10T12:00:00.000Z',
              users: null,
              orgUnits: null,
            },
      );
    }
    if (path === `/api/${plural[entity]}/selection/ops`)
      return json({ selection: { selectedCount: matching } });
    if (path === `/api/${plural[entity]}/selection/resolve`) {
      const sent = JSON.parse(JSON.stringify(options.body));
      const selected = {};
      for (const id of sent.rowIds) selected[id] = true;
      return json({ selected });
    }
    throw new Error(`The scoped read pass called an unexpected path: ${path}`);
  };
  return {
    publicOrigin,
    customer,
    clock,
    calls,
    signIns,
    inside,
    outside,
    request,
    unauthorized(n) {
      unauthorized = n;
    },
  };
}

/** The folder of the timed records. One folder holds the records of the whole file. */
let sharedRecordFolder = null;
async function recordFolder(prefix) {
  if (sharedRecordFolder === null) {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    sharedRecordFolder = await mkdtemp(join(tmpdir(), prefix));
  }
  process.env.CC_ENTITY_KIT_TIMING_OUTPUT = sharedRecordFolder;
  return sharedRecordFolder;
}

/** Run one pass against a controlled clock, and answer its records. */
async function withClock(clock, body) {
  const real = process.hrtime.bigint;
  process.hrtime.bigint = () => clock.nanos;
  try {
    return await body();
  } finally {
    process.hrtime.bigint = real;
  }
}

test('T1 the scoped read pass times the five operations of both entities and fails on a leaked row', async () => {
  const folder = await recordFolder('scoped-read-timing-');
  const harness = scopedReadHarness();
  const record = await withClock(harness.clock, () =>
    measureScopedReadTiming({
      request: harness.request,
      ca: 'ca',
      publicOrigin: harness.publicOrigin,
      identity: 'tech-lee',
    }),
  );
  assert.deepEqual(
    record.operations.map((row) => `${row.operation}/${row.entity}`),
    [
      'scoped-row-reads/devices',
      'scoped-row-reads/users',
      'scoped-org-units/devices',
      'scoped-org-units/users',
      'scoped-fleet-status/devices',
      'scoped-fleet-status/users',
      'scoped-selection-change/devices',
      'scoped-selection-change/users',
      'scoped-selection-resolve/devices',
      'scoped-selection-resolve/users',
    ],
  );
  assert.equal(record.operations.length, 10);
  assert.deepEqual(record.entities.devices, {
    matching: 3,
    inside: 3,
    outside: 3,
    skipped: false,
  });
  assert.equal(record.entities.users.skipped, false);
  // The by-ids body holds the inside IDs, then the outside IDs of the administrator page.
  const byIds = harness.calls.filter(
    (call) => call.path === '/api/devices/by-ids',
  );
  assert.ok(byIds.length > 0);
  const bodyRows = record.operations.find(
    (row) => row.operation === 'scoped-row-reads' && row.entity === 'devices',
  );
  assert.equal(bodyRows.inside, 3);
  assert.equal(bodyRows.outside, 3);
  // The org-units row records the unit count of its answer.
  for (const row of record.operations.filter(
    (entry) => entry.operation === 'scoped-org-units',
  ))
    assert.equal(row.units, 2);
  // The record holds no customer, email, URL, or path.
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const written = JSON.parse(
    await readFile(join(folder, 'scoped-read-timing-tech-lee.json'), 'utf8'),
  );
  assert.equal(cleanRecord(written, harness.customer), written);

  // A by-ids answer that holds one outside row fails the pass.
  const leaked = scopedReadHarness({ leak: true });
  await assert.rejects(
    withClock(leaked.clock, () =>
      measureScopedReadTiming({
        request: leaked.request,
        ca: 'ca',
        publicOrigin: leaked.publicOrigin,
        identity: 'tech-lee',
      }),
    ),
    /by-ids answer holds|outside device row is in the answer/,
  );
  // A by-ids answer that drops one inside row fails the pass.
  const dropped = scopedReadHarness({ drop: true });
  await assert.rejects(
    withClock(dropped.clock, () =>
      measureScopedReadTiming({
        request: dropped.request,
        ca: 'ca',
        publicOrigin: dropped.publicOrigin,
        identity: 'tech-lee',
      }),
    ),
    /by-ids answer holds|inside device row is missing from the answer/,
  );
});

test('T2 a scoped read sample covers its request only, with 200 samples for each run entity', async () => {
  const folder = await recordFolder('scoped-read-clock-');
  const harness = scopedReadHarness();
  // The 21st by-ids request is the first recorded sample of scoped-row-reads: ten warm-up
  // rounds of two entities come first. A 401 there proves the span leaves out the repeat.
  harness.unauthorized(21);
  const record = await withClock(harness.clock, () =>
    measureScopedReadTiming({
      request: harness.request,
      ca: 'ca',
      publicOrigin: harness.publicOrigin,
      identity: 'tech-lee',
    }),
  );
  // Every sample spans exactly one request: no setup read and no 401 repeat adds time.
  for (const row of record.operations) {
    assert.equal(
      row.minMs,
      4,
      `${row.operation}/${row.entity} starts at the request.`,
    );
    assert.equal(
      row.maxMs,
      4,
      `${row.operation}/${row.entity} ends at the request.`,
    );
    assert.equal(row.samples, 200);
    assert.equal(row.warmups, 10);
  }
  // The 401 answer repeated one sample after a new sign-in outside the timed span.
  assert.ok(
    harness.signIns.filter((value) => value === 'tech-lee').length >= 2,
    'The 401 answer signed in again.',
  );
  // The 20 setup reads and the 6 warm-ups stay outside the 2,000 recorded samples.
  assert.equal(record.operations.length, 10);
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const written = JSON.parse(
    await readFile(join(folder, 'scoped-read-timing-tech-lee.json'), 'utf8'),
  );
  assert.equal(written.operations.length, 10);
});

test('T3 the reader count of one stream operation opens exactly that many readers', async () => {
  const active = [];
  const counts = { device: [], user: [] };
  const open = async (readers) => {
    counts.device.length = 0;
    counts.user.length = 0;
    return timeStreamOperation({
      operation: readers === undefined ? 'stream-20' : 'scoped-stream-100',
      ...(readers === undefined ? {} : { readers }),
      warmups: 1,
      samples: 2,
      openStream: async () => {
        const state = { matched: { device: 0, user: 0 }, waiters: [] };
        active.push(state);
        return state;
      },
      closeStream: (state) => active.splice(active.indexOf(state), 1),
      makeEvent: (entity) => ({
        type: 'entity-batch',
        entityType: entity,
        ids: ['row-1'],
      }),
      publish: async (event) => {
        counts[event.entityType].push(active.length);
        for (const state of active) {
          state.matched[event.entityType] += 1;
          for (const notify of [...state.waiters]) notify();
        }
      },
    });
  };
  await open(100);
  assert.deepEqual(counts, {
    device: [100, 100, 100],
    user: [100, 100, 100],
  });
  assert.equal(active.length, 0);
  await open(20);
  assert.deepEqual(counts, { device: [20, 20, 20], user: [20, 20, 20] });
  // Without a reader count the operation name decides it.
  await open(undefined);
  assert.deepEqual(counts, { device: [20, 20, 20], user: [20, 20, 20] });
  await assert.rejects(
    timeStreamOperation({
      operation: 'stream-1',
      readers: 0,
      openStream: async () => {
        throw new Error('No reader opens for a zero count.');
      },
      closeStream: () => undefined,
      makeEvent: () => ({}),
      publish: async () => undefined,
    }),
    /opens at least one reader/,
  );
});

test('T4 every scoped reader holds its own session, and an outside frame at a reader fails the pass', async () => {
  const { randomUUID } = await import('node:crypto');
  const publicOrigin = 'https://cc.example';
  const customer = 'C0exampletenant';
  const inside = {
    device: ['device-1', 'device-2', 'device-3'],
    user: ['user-1', 'user-2', 'user-3'],
  };
  const outside = {
    device: ['device-4', 'device-5'],
    user: ['user-4', 'user-5'],
  };
  const plural = { device: 'devices', user: 'users' };
  const idField = { device: 'deviceId', user: 'userId' };
  const bodyField = { device: 'deviceIds', user: 'userIds' };
  const signIns = [];
  let chosen = null;
  let issued = 0;
  let sessions = null;
  const opened = [];
  const json = (body) => ({
    status: 200,
    text: JSON.stringify(body),
    headers: {},
  });
  const identityOf = (cookie) => {
    const match = /__Host-cc-session=session-([a-z-]+)/.exec(cookie ?? '');
    return match ? match[1] : 'anonymous';
  };
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = `${target.pathname}${target.search}`;
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`cc-oidc=${randomUUID()}; Path=/`],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin) {
      chosen = target.searchParams.get('review_identity');
      signIns.push(chosen);
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path.startsWith('/api/auth/callback'))
      return {
        status: 303,
        text: '',
        headers: {
          // Each sign-in issues its own session token, as the server issues one.
          'set-cookie': [
            `__Host-cc-session=session-${chosen}~${(issued += 1)}; Path=/`,
          ],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: randomUUID() },
      });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: customer } });
    const entity = Object.keys(plural).find((name) =>
      path.startsWith(`/api/${plural[name]}/`),
    );
    const scoped = identityOf(options.cookie) !== 'administrator';
    const rows = scoped
      ? inside[entity]
      : [...inside[entity], ...outside[entity]];
    if (path === `/api/${plural[entity]}/query`)
      return json({
        page: {
          matching: rows.length,
          rows: rows.map((id) => ({ [idField[entity]]: id })),
        },
      });
    if (path === `/api/${plural[entity]}/by-ids`) {
      const sent = JSON.parse(JSON.stringify(options.body));
      const answered = sent[bodyField[entity]].filter((id) =>
        rows.includes(id),
      );
      return json({ rows: answered.map((id) => ({ [idField[entity]]: id })) });
    }
    throw new Error(
      `The scoped stream pass called an unexpected path: ${path}`,
    );
  };
  const transport = () => ({
    timeoutMs: 100,
    openReader: async ({ cookie, expected, refuseOutside }) => {
      const state = {
        cookie,
        expected,
        refuseOutside,
        matched: { device: 0, user: 0 },
        waiters: [],
        violations: [],
        status: 200,
        stream: { destroy: () => undefined },
      };
      opened.push(state);
      return state;
    },
  });
  // The frames carry the inside IDs only, as the scoped stream answers them.
  const fakeRedis = (leak) => ({
    async publish(_channel, text) {
      const event = JSON.parse(text);
      const entity = event.entityType;
      for (const reader of [...opened]) {
        const outsideIds = leak
          ? event.ids
              .filter((value) => !reader.expected[entity].includes(value))
              .slice(0, 1)
          : [];
        if (outsideIds.length > 0) {
          reader.violations.push({ entityType: entity, ids: outsideIds });
          for (const notify of [...reader.waiters]) notify();
          continue;
        }
        reader.matched[entity] += 1;
        for (const notify of [...reader.waiters]) notify();
      }
    },
  });
  sessions = [2];
  const record = await withClock({ nanos: 0n, step: 1_000_000n }, () =>
    measureScopedStreamTiming({
      request,
      ca: 'ca',
      publicOrigin,
      redis: fakeRedis(false),
      customerId: customer,
      identity: 'tech-lee',
      sessions,
      transport: transport(),
    }),
  );
  // One sign-in per reader, and every reader carries its own cookie.
  const readerCookies = opened.map((reader) => reader.cookie);
  assert.equal(readerCookies.length, 2);
  assert.equal(new Set(readerCookies).size, 2);
  assert.equal(signIns.filter((value) => value === 'tech-lee').length, 3);
  assert.equal(record.operations.length, 2);
  for (const row of record.operations) {
    assert.equal(row.sessions, 2);
    assert.equal(row.inside, 3);
    assert.equal(row.outside, 2);
    assert.equal(row.samples, 200);
  }
  // The frames stay inside the scope of each reader.
  for (const reader of opened) assert.equal(reader.violations.length, 0);

  // A frame with one outside ID at a reader fails the pass.
  opened.length = 0;
  await assert.rejects(
    withClock({ nanos: 0n, step: 1_000_000n }, () =>
      measureScopedStreamTiming({
        request,
        ca: 'ca',
        publicOrigin,
        redis: fakeRedis(true),
        customerId: customer,
        identity: 'tech-lee',
        sessions,
        transport: transport(true),
      }),
    ),
    /outside the scope/,
  );
});

test('T5 the access read pass reaches each E4 limit before its first timed sample', async () => {
  const { randomUUID } = await import('node:crypto');
  const publicOrigin = 'https://cc.example';
  const customer = 'C0exampletenant';
  const units = [
    {
      orgUnitId: 'unit-1',
      orgUnitPath: '/Schools/Smith',
      name: 'Smith',
      parentOrgUnitId: null,
    },
    {
      orgUnitId: 'unit-2',
      orgUnitPath: '/Schools/Jones',
      name: 'Jones',
      parentOrgUnitId: null,
    },
  ];
  const state = {
    roles: [
      {
        roleId: randomUUID(),
        name: 'Platform Admin',
        builtin: 'platform-admin',
        permissionCount: 16,
        assignmentCount: 0,
        revision: 1,
      },
      {
        roleId: randomUUID(),
        name: 'Asset Super Admin',
        builtin: 'asset-super-admin',
        permissionCount: 16,
        assignmentCount: 0,
        revision: 1,
      },
      {
        roleId: randomUUID(),
        name: 'Building Technician',
        builtin: null,
        permissionCount: 7,
        assignmentCount: 1,
        revision: 1,
      },
    ],
    collections: [],
    assignments: [],
  };
  const roleId = state.roles[2].roleId;
  const scopedId = randomUUID();
  state.assignments.push({
    assignmentId: randomUUID(),
    principalId: scopedId,
    roleId,
    collectionId: randomUUID(),
  });
  const failures = { roles: 0, collections: 0, assignments: 0 };
  const clock = { nanos: 0n, step: 2_000_000n };
  const writes = [];
  const reads = [];
  let chosen = null;
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const identityOf = (cookie) => {
    const match = /__Host-cc-session=session-([a-z-]+)/.exec(cookie ?? '');
    return match ? match[1] : 'anonymous';
  };
  const collectionItems = () =>
    state.collections.map((item) => ({
      collectionId: item.collectionId,
      name: item.name,
      entryCount: 1,
      missingCount: 0,
      paths: ['/Schools/Smith'],
      deviceCount: 0,
      assignmentCount: 0,
      revision: 1,
    }));
  const assignmentRows = (principalId) =>
    state.assignments
      .filter(
        (item) => principalId === undefined || item.principalId === principalId,
      )
      .map((item) => ({
        assignmentId: item.assignmentId,
        principal: {
          id: item.principalId,
          displayName: 'Lee Tran',
          enabled: true,
        },
        role: {
          roleId: item.roleId,
          name: 'Building Technician',
          builtin: null,
        },
        collection: {
          collectionId: item.collectionId,
          name: 'Timing collection',
        },
        source: 'assignment',
      }));
  const request = async (url, options = {}) => {
    clock.nanos += clock.step;
    const target = url instanceof URL ? url : new URL(String(url));
    const path = `${target.pathname}${target.search}`;
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`cc-oidc=${randomUUID()}; Path=/`],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin) {
      chosen = target.searchParams.get('review_identity');
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path.startsWith('/api/auth/callback'))
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`__Host-cc-session=session-${chosen}; Path=/`],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({ csrfToken: 'a'.repeat(64), identity: { id: scopedId } });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: customer } });
    const method = options.method ?? 'GET';
    if (method === 'POST') {
      writes.push(path);
      const body = JSON.parse(JSON.stringify(options.body));
      if (path === '/api/access/roles') {
        if (failures.roles > 0 && state.roles.length >= 5) {
          failures.roles -= 1;
          return json({ reason: 'limit-reached' }, 400);
        }
        state.roles.push({
          roleId: randomUUID(),
          name: body.name,
          builtin: null,
          permissionCount: body.permissions.length,
          assignmentCount: 0,
          revision: 1,
        });
        return json(
          { receiptId: randomUUID(), correlationId: randomUUID() },
          201,
        );
      }
      if (path === '/api/access/collections') {
        state.collections.push({
          collectionId: randomUUID(),
          name: body.name,
        });
        return json(
          { receiptId: randomUUID(), correlationId: randomUUID() },
          201,
        );
      }
      if (path === '/api/access/assignments') {
        if (failures.assignments > 0 && state.assignments.length >= 10) {
          failures.assignments -= 1;
          return json({ reason: 'limit-reached' }, 400);
        }
        if (state.assignments.length >= 50)
          return json({ reason: 'limit-reached' }, 400);
        state.assignments.push({
          assignmentId: randomUUID(),
          principalId: body.principalId,
          roleId: body.roleId,
          collectionId: body.collectionId,
        });
        return json(
          { receiptId: randomUUID(), correlationId: randomUUID() },
          201,
        );
      }
      throw new Error(`The access read pass wrote an unexpected path: ${path}`);
    }
    reads.push(path);
    if (path === '/api/access/roles')
      return json({ items: state.roles.slice(0, 200) });
    if (path === '/api/access/collections')
      return json({ items: collectionItems().slice(0, 500) });
    if (path === '/api/access/org-units')
      return json({ hierarchy: null, units });
    if (path.startsWith('/api/access/assignments')) {
      const query = new URL(`${publicOrigin}${path}`).searchParams;
      const principalId = query.get('principalId') ?? undefined;
      const rows = assignmentRows(principalId);
      return json({ total: rows.length, items: rows.slice(0, 100) });
    }
    if (path === '/api/access/me') {
      const identity = identityOf(options.cookie);
      return json({
        assetCoverage: [],
        scopeRevision: 1,
        assignments:
          identity === 'administrator'
            ? []
            : state.assignments.map(() => ({
                roleName: 'Building Technician',
                collectionName: 'Timing collection',
              })),
      });
    }
    throw new Error(`The access read pass read an unexpected path: ${path}`);
  };
  const folder = await recordFolder('access-read-timing-');
  const record = await withClock(clock, () =>
    measureAccessReadTiming({
      request,
      ca: 'ca',
      publicOrigin,
      scopedIdentity: 'tech-lee',
    }),
  );

  // Every list reached its E4 maximum before the first timed sample.
  assert.equal(record.counts.roles, 200);
  assert.equal(record.counts.collections, 500);
  assert.equal(record.counts.assignments, 50);
  assert.equal(state.roles.length, 200);
  assert.equal(state.collections.length, 500);
  assert.equal(state.assignments.length, 50);
  const firstRead = reads.length;
  // The setup wrote 197 roles, 500 collections, and 49 assignments before the timing.
  assert.equal(writes.length, 746);
  assert.ok(firstRead > 0, 'The setup read each list once.');
  // The six rows: five as the administrator and one as the scoped identity, last.
  assert.deepEqual(
    record.operations.map((row) => `${row.operation}/${row.identity}`),
    [
      'access-roles/administrator',
      'access-collections/administrator',
      'access-assignments/administrator',
      'access-org-units/administrator',
      'access-me/administrator',
      'access-me/tech-lee',
    ],
  );
  for (const row of record.operations) {
    assert.equal(row.samples, 200);
    assert.equal(row.minMs, 2, 'The sample covers the read only.');
    assert.equal(row.maxMs, 2, 'The sample covers the read only.');
  }
  assert.equal(firstRead >= 0, true);
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const written = JSON.parse(
    await readFile(join(folder, 'access-read-timing.json'), 'utf8'),
  );
  assert.equal(written.counts.roles, 200);
  assert.equal(cleanRecord(written, customer), written);
});

test('T5 a limit answer before the E4 maximum, or a short list after it, fails the access read pass', async () => {
  const { randomUUID } = await import('node:crypto');
  const publicOrigin = 'https://cc.example';
  const customer = 'C0exampletenant';
  let chosen = null;
  const roles = [
    {
      roleId: randomUUID(),
      name: 'Platform Admin',
      builtin: 'platform-admin',
      permissionCount: 16,
      assignmentCount: 0,
      revision: 1,
    },
    {
      roleId: randomUUID(),
      name: 'Building Technician',
      builtin: null,
      permissionCount: 7,
      assignmentCount: 1,
      revision: 1,
    },
  ];
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = `${target.pathname}${target.search}`;
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`cc-oidc=${randomUUID()}; Path=/`],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin) {
      chosen = target.searchParams.get('review_identity');
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path.startsWith('/api/auth/callback'))
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`__Host-cc-session=session-${chosen}; Path=/`],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: randomUUID() },
      });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: customer } });
    if (path === '/api/access/roles' && (options.method ?? 'GET') === 'POST')
      return json({ reason: 'limit-reached' }, 400);
    if (path === '/api/access/roles') return json({ items: roles });
    throw new Error(`The access read pass reached an unexpected path: ${path}`);
  };
  // The role limit answers before the list reaches it.
  await assert.rejects(
    measureAccessReadTiming({
      request,
      ca: 'ca',
      publicOrigin,
      scopedIdentity: 'tech-lee',
    }),
    /limit-reached before the E4 maximum/,
  );

  // A list that stays short after the setup fails the pass.
  const short = [
    {
      roleId: randomUUID(),
      name: 'Platform Admin',
      builtin: 'platform-admin',
      permissionCount: 16,
      assignmentCount: 0,
      revision: 1,
    },
  ];
  const shortRequest = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = `${target.pathname}${target.search}`;
    if (path === '/api/auth/login')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`cc-oidc=${randomUUID()}; Path=/`],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    if (target.origin !== publicOrigin)
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    if (path.startsWith('/api/auth/callback'))
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [`__Host-cc-session=session-${chosen}; Path=/`],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session')
      return json({
        csrfToken: 'a'.repeat(64),
        identity: { id: randomUUID() },
      });
    if (path === '/api/devices/sync')
      return json({ sync: { customerId: customer } });
    if (path === '/api/access/roles' && (options.method ?? 'GET') === 'POST')
      return json(
        { receiptId: randomUUID(), correlationId: randomUUID() },
        201,
      );
    // The list never grows past one row.
    if (path === '/api/access/roles') return json({ items: short });
    throw new Error(`The access read pass reached an unexpected path: ${path}`);
  };
  await assert.rejects(
    measureAccessReadTiming({
      request: shortRequest,
      ca: 'ca',
      publicOrigin,
      scopedIdentity: 'tech-lee',
    }),
    /role list does not hold the E4 maximum/,
  );
});

test('T6 each new record passes the record guard and refuses a customer, a mail address, a URL, and a path', async () => {
  const customer = 'C0exampletenant';
  const clean = {
    commit: '0bf7aba700f18184fd5ae04f07f3e2642b2e2f80',
    cpuModel: 'AMD Ryzen 9 9950X3D 16-Core Processor',
    operations: [
      { operation: 'scoped-row-reads', entity: 'devices', p95Ms: 12.5 },
      { operation: 'scoped-stream-100', entity: 'users', p95Ms: 3.5 },
      { operation: 'access-me', identity: 'tech-lee', p95Ms: 2.5 },
    ],
  };
  assert.equal(cleanRecord(clean, customer), clean);
  for (const value of [
    { id: customer },
    { user: 'person@example.org' },
    { url: 'https://example.test' },
    { path: '/home/reviewer/out' },
  ])
    assert.throws(() => cleanRecord({ clean, ...value }, customer));
  // The three records of the timing run hold none of those values.
  const folder =
    process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? 'dist/client-review';
  const { readdir, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const names = (await readdir(folder)).filter(
    (name) =>
      /^(scoped-read-timing|scoped-stream-timing|access-read-timing)/.test(
        name,
      ) && name.endsWith('.json'),
  );
  assert.ok(names.length >= 2, 'The earlier passes wrote their records.');
  for (const name of names) {
    const value = JSON.parse(await readFile(join(folder, name), 'utf8'));
    assert.equal(typeof value.commit, 'string', `${name} names its commit.`);
    assert.equal(cleanRecord(value, customer), value);
  }
});

test('T7 the medium branch runs the access read last, after the scoped stream and the scoped reads', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(
    new URL('./auth.test.mjs', import.meta.url),
    'utf8',
  );
  const feed = source.indexOf('const feedRecords = await measureFeedTiming(');
  assert.ok(feed > 0, 'The timing branch runs the feed pass.');
  const guard = source.indexOf("if (scenario !== 'ou-access') {", feed);
  assert.ok(guard > feed, 'A medium-branch guard follows the feed pass.');
  const scopedRead = source.indexOf('measureScopedReadTiming({', guard);
  const scopedStream = source.indexOf('measureScopedStreamTiming({', guard);
  const accessRead = source.indexOf('measureAccessReadTiming({', guard);
  const end = source.indexOf('\n          return;', guard);
  assert.ok(end > guard, 'The medium-branch guard sits before the return.');
  assert.ok(
    scopedRead > guard &&
      scopedStream > scopedRead &&
      accessRead > scopedStream &&
      end > accessRead,
    'The access read follows the scoped stream, which follows the scoped reads.',
  );
  // The `ou-access` branch keeps its own passes and its own order.
  const ouBranch = source.indexOf("if (scenario === 'ou-access')", 0);
  if (ouBranch > 0) {
    const afterOu = source.slice(ouBranch, guard);
    assert.equal(afterOu.includes('measureScopedReadTiming'), false);
    assert.equal(afterOu.includes('measureAccessReadTiming'), false);
  }
});
