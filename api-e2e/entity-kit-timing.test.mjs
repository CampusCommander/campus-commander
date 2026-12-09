import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanRecord,
  eventShape,
  EXPORT_SAMPLES,
  EXPORT_WARMUPS,
  measureExportTiming,
  measureGridPageTiming,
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
