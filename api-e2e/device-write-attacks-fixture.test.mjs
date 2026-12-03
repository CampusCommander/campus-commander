import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDb,
  createJobSettings,
  createSeeder,
} from './device-write-attacks.mjs';

const customer = 'C0123456';

/** A stand-in migrator: records every query and answers the scripted rows. */
const fakeMigrator = (rows = () => []) => {
  const queries = [];
  return {
    queries,
    async query(text, values = []) {
      queries.push({ text, values });
      return { rows: rows(text, values) };
    },
  };
};

/** A stand-in operations route: answers one page and records the display IDs. */
const fakeOperations = (operations) => {
  const displayIds = [];
  return {
    displayIds,
    async route(displayId) {
      displayIds.push(displayId);
      return { operations, nextCursor: null };
    },
  };
};

test('the fixture database API exposes every helper the attacks call', () => {
  const db = createDb({
    migrator: fakeMigrator(),
    customer,
    operations: fakeOperations([]).route,
    readArtifact: async () => ({ items: [] }),
  });
  assert.deepEqual(Object.keys(db).sort(), [
    'batches',
    'device',
    'job',
    'jobByDisplay',
    'operations',
    'overlay',
    'publications',
    'query',
    'resultFiles',
    'row',
    'syncState',
    'writeJobCount',
  ]);
});

test('the operation helper reads the route and names the batch of each operation', async () => {
  const operations = fakeOperations([
    {
      operationId: 'UPD-003-7-annotatedLocation',
      field: 'annotatedLocation',
      deviceId: 'device-7',
      serialNumber: 'SERIAL-7',
      outcome: 'succeeded',
      outcomeReason: null,
      googleStatus: 200,
      googleReason: null,
      verifiedBy: 'write-response',
      observedValue: 'Room 12',
      requestedValue: 'Room 12',
      baselineValue: null,
      updatedAt: '2026-12-03T12:00:00.000Z',
    },
  ]);
  const migrator = fakeMigrator((text) => {
    if (text.includes('SELECT display_id FROM cc.jobs'))
      return [{ display_id: 'UPD-003-1' }];
    if (text.includes('FROM cc.job_batches'))
      return [
        { batch: 0, first_item: 1, item_count: 2 },
        { batch: 1, first_item: 3, item_count: 5 },
      ];
    return [];
  });
  const db = createDb({ migrator, customer, operations: operations.route });
  const rows = await db.operations('job-1');
  assert.deepEqual(operations.displayIds, ['UPD-003-1']);
  assert.deepEqual(rows, [
    {
      operation_number: 7,
      batch: 1,
      field: 'annotatedLocation',
      device_id: 'device-7',
      serial_number: 'SERIAL-7',
      status: 'succeeded',
      outcome_reason: null,
      google_status: 200,
      google_reason: null,
      verified_by: 'write-response',
      observed_value: 'Room 12',
      requested_value: 'Room 12',
      baseline_value: null,
      updated_at: '2026-12-03T12:00:00.000Z',
    },
  ]);
});

test('the result-file helper reads the final file of each batch in order', async () => {
  const migrator = fakeMigrator(() => [
    { batch: 1, result_version: 3, locator: 'b1.attempt-1' },
    { batch: 0, result_version: 2, locator: 'b0.attempt-1' },
  ]);
  const read = [];
  const db = createDb({
    migrator,
    customer,
    operations: fakeOperations([]).route,
    readArtifact: async (locator) => {
      read.push(locator);
      return { items: [{ operationNumber: 1, outcome: 'succeeded' }] };
    },
  });
  const files = await db.resultFiles('job-1');
  assert.deepEqual(read, ['b1.attempt-1', 'b0.attempt-1']);
  assert.deepEqual(
    files.map((one) => [one.batch, one.version]),
    [
      [1, 3],
      [0, 2],
    ],
  );
  assert.match(migrator.queries[0].text, /FROM cc\.job_batches/);
  assert.deepEqual(migrator.queries[0].values, ['job-1']);
});

/** A stand-in API that records each JSON request and answers the routes by path. */
const fakeApi = ({ settings, eligible }) => {
  const calls = [];
  return {
    calls,
    async json(session, path, options = {}) {
      calls.push({ path, options });
      if (path === '/api/job-settings' && options.method !== 'POST')
        return settings;
      if (path === '/api/job-settings') {
        settings = { ...settings, revision: settings.revision + 1 };
        return settings;
      }
      if (path === '/api/devices/selection/ops') return { selected: eligible };
      if (path === '/api/devices/updates/previews')
        return {
          previewId: 'preview-1',
          manifestDigest: 'digest-1',
          eligible,
        };
      if (path.endsWith('/confirm'))
        return { jobId: 'job-1', displayId: 'UPD-001-1' };
      throw new Error(`The fake API received the unexpected path ${path}.`);
    },
  };
};

const settingsState = (overrides = {}) => ({
  revision: 3,
  settings: null,
  effective: {
    batchConcurrency: 4,
    jobBatchSize: 500,
    googleBatchLimit: 100,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
    ...overrides,
  },
});

const saveCalls = (calls) =>
  calls.filter(
    (one) => one.path === '/api/job-settings' && one.options.method === 'POST',
  );

test('the seeder creates the job through the preview and confirm routes', async () => {
  const api = fakeApi({ settings: settingsState(), eligible: 2 });
  const seedJob = createSeeder({
    db: { batches: async () => [], job: async () => undefined },
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  const seeded = await seedJob({
    devices: ['device-1', 'device-2'],
    value: 'Room 12',
    waitForStart: false,
  });

  assert.deepEqual(seeded, {
    jobId: 'job-1',
    displayId: 'UPD-001-1',
    previewId: 'preview-1',
    batchCount: 1,
    executionId: null,
  });
  const selection = api.calls.find(
    (one) => one.path === '/api/devices/selection/ops',
  );
  assert.deepEqual(selection.options.body.ops, [
    { op: 'select', ids: ['device-1', 'device-2'] },
  ]);
  const previewCall = api.calls.find(
    (one) => one.path === '/api/devices/updates/previews',
  );
  assert.deepEqual(previewCall.options.body.changes, [
    { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
  ]);
  const confirmCall = api.calls.find((one) => one.path.endsWith('/confirm'));
  assert.deepEqual(confirmCall.options.body, {
    manifestDigest: 'digest-1',
    acknowledged: true,
  });
  assert.equal(saveCalls(api.calls).length, 0);
});

test('the seeder saves and restores the batch size when the batch count differs', async () => {
  const settings = settingsState();
  const api = fakeApi({ settings, eligible: 2 });
  const seedJob = createSeeder({
    db: { batches: async () => [], job: async () => undefined },
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  await seedJob({
    devices: ['device-1', 'device-2'],
    value: 'Room 12',
    batchSize: 1,
    waitForStart: false,
  });

  const saves = saveCalls(api.calls);
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[0].options.body.settings, {
    ...settings.effective,
    batchConcurrency: null,
    jobBatchSize: 1,
  });
  assert.deepEqual(saves[1].options.body.settings, {
    ...settings.effective,
    batchConcurrency: null,
  });
  assert.equal(saves[0].options.body.expectedRevision, 3);
  assert.equal(saves[1].options.body.expectedRevision, 4);
});

test('the seeder restores the saved revision when the customer saved one', async () => {
  const saved = {
    batchConcurrency: 2,
    jobBatchSize: 500,
    googleBatchLimit: 100,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  };
  const settings = { ...settingsState(), settings: saved };
  const api = fakeApi({ settings, eligible: 2 });
  const seedJob = createSeeder({
    db: { batches: async () => [], job: async () => undefined },
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  await seedJob({
    devices: ['device-1', 'device-2'],
    value: 'Room 12',
    batchSize: 1,
    waitForStart: false,
  });
  const saves = saveCalls(api.calls);
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[1].options.body.settings, saved);
  assert.equal(saves[1].options.body.expectedRevision, 4);
});

test('the seeder refuses a preview whose eligible count differs', async () => {
  const api = fakeApi({ settings: settingsState(), eligible: 1 });
  const seedJob = createSeeder({
    db: { batches: async () => [], job: async () => undefined },
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  await assert.rejects(
    seedJob({
      devices: ['device-1', 'device-2'],
      value: 'Room 12',
      waitForStart: false,
    }),
    /The preview holds 1 eligible devices, not 2\./,
  );
  assert.equal(
    api.calls.some((one) => one.path.endsWith('/confirm')),
    false,
  );
});

test('the seeder waits for the first started batch and returns its execution', async () => {
  const api = fakeApi({ settings: settingsState(), eligible: 2 });
  const seedJob = createSeeder({
    db: {
      batches: async () => [
        { batch: 0, status: 'pending', execution_id: null },
        { batch: 1, status: 'running', execution_id: 'execution-2' },
      ],
      job: async () => ({ status: 'running' }),
    },
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  const seeded = await seedJob({
    devices: ['device-1', 'device-2'],
    value: 'Room 12',
  });
  assert.equal(seeded.executionId, 'execution-2');
  assert.equal(seeded.batchCount, 1);
});

test('the settings helper reads and saves through the production routes', async () => {
  const settings = settingsState();
  const api = fakeApi({ settings, eligible: 2 });
  const helper = createJobSettings({
    api,
    session: { cookie: 'cookie', csrfToken: 'csrf' },
    customer,
  });
  const state = await helper.read();
  assert.equal(state.revision, 3);
  assert.deepEqual(helper.snapshot(state), {
    ...settings.effective,
    batchConcurrency: null,
  });
  await helper.save(state, settings.effective);
  const [save] = saveCalls(api.calls);
  assert.equal(save.options.body.customerId, customer);
  assert.equal(save.options.body.expectedRevision, 3);
  assert.match(save.options.body.requestId, /^[0-9a-f-]{36}$/);
});
