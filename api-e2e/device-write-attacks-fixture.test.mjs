import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  awaitS15Completion,
  createDb,
  createJobSettings,
  createJobTerminal,
  createSeeder,
  noOpDispatchPassed,
  retryEvidence,
  s9ForbiddenBatchBesideSuccess,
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
    if (text.includes('cc.job_execution_batches'))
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
  const migrator = fakeMigrator((text) => {
    if (text.includes('SELECT execution_id,folder_path'))
      return [
        {
          execution_id: 'exec-1',
          folder_path: 'job-1/exec-1',
        },
      ];
    if (text.includes('FROM cc.job_execution_batches'))
      return [
        { batch: 0, status: 'running' },
        { batch: 1, status: 'succeeded' },
        { batch: 2, status: 'failed' },
      ];
    return [];
  });
  const read = [];
  const db = createDb({
    migrator,
    customer,
    operations: fakeOperations([]).route,
    readArtifact: async (locator) => {
      read.push(locator);
      if (locator.endsWith('batchResults0.json')) return null;
      return {
        success: [
          {
            'device-1': {
              annotatedLocation: 'Room 12',
              observedAt: '2026-12-03T12:00:00.000Z',
            },
          },
        ],
        failure: [],
      };
    },
  });
  const files = await db.resultFiles('job-1');
  assert.deepEqual(read, [
    'jobs/job-1/exec-1/verifyApiData/batchResults0.json',
    'jobs/job-1/exec-1/verifyApiData/batchResults1.json',
    'jobs/job-1/exec-1/verifyApiData/batchResults2.json',
  ]);
  assert.deepEqual(
    files.map((one) => [one.batch, one.status, one.version, one.pointer]),
    [
      [0, 'running', 0, null],
      [1, 'settled', 1, 'jobs/job-1/exec-1/verifyApiData/batchResults1.json'],
      [2, 'settled', 1, 'jobs/job-1/exec-1/verifyApiData/batchResults2.json'],
    ],
  );
  assert.equal(files[0].file, null);
  assert.deepEqual(files[1].file, {
    version: 1,
    sending: [],
    items: [{ outcome: 'succeeded' }],
  });
  assert.match(migrator.queries[1].text, /FROM cc\.job_execution_batches/);
  assert.deepEqual(migrator.queries[1].values, ['exec-1']);
});

test('the result-file helper reads the job store path beneath jobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cc-result-files-'));
  try {
    const relative = 'job-1/exec-1/verifyApiData/batchResults0.json';
    const folder = join(root, 'jobs', 'job-1', 'exec-1', 'verifyApiData');
    await mkdir(folder, { recursive: true });
    // The worker writes `{ success, failure }` beneath `<artifacts.location>/jobs/`
    // (`worker/src/job-steps.ts:3243-3270`, `libs/job-files/src/lib/job-files.ts:381-405`).
    await writeFile(
      join(root, 'jobs', relative),
      JSON.stringify({
        success: [
          {
            'device-1': {
              annotatedLocation: 'Room 12',
              observedAt: '2026-12-03T12:00:00.000Z',
            },
          },
        ],
        failure: [],
      }),
    );
    const db = createDb({
      migrator: fakeMigrator((text) => {
        if (text.includes('SELECT execution_id,folder_path'))
          return [{ execution_id: 'exec-1', folder_path: 'job-1/exec-1' }];
        if (text.includes('FROM cc.job_execution_batches'))
          return [{ batch: 0, status: 'succeeded' }];
        return [];
      }),
      customer,
      operations: fakeOperations([]).route,
      artifactsRoot: root,
    });
    const files = await db.resultFiles('job-1');
    assert.equal(files.length, 1);
    assert.equal(files[0].pointer, `jobs/${relative}`);
    assert.deepEqual(files[0].file, {
      version: 1,
      sending: [],
      items: [{ outcome: 'succeeded' }],
    });
    const evidence = retryEvidence({ job: { status: 'completed' }, files });
    assert.equal(evidence.status, 'unavailable');
    assert.equal('quota' in evidence, false);
    assert.equal('transient' in evidence, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('S9 accepts the forbidden batch in either arrival order', () => {
  const operations = (forbiddenBatch, successBatch) => [
    {
      operation_number: 1,
      batch: forbiddenBatch,
      status: 'failed',
      outcome_reason: 'forbidden',
      google_status: 403,
    },
    {
      operation_number: 2,
      batch: successBatch,
      status: 'succeeded',
      outcome_reason: null,
      google_status: 200,
    },
  ];
  const batches = (forbiddenBatch, successBatch) => [
    {
      batch: forbiddenBatch,
      status: 'succeeded',
      succeeded: 0,
      failed: 1,
    },
    {
      batch: successBatch,
      status: 'succeeded',
      succeeded: 1,
      failed: 0,
    },
  ];
  assert.equal(
    s9ForbiddenBatchBesideSuccess({
      batches: batches(0, 1),
      operations: operations(0, 1),
    }),
    true,
  );
  assert.equal(
    s9ForbiddenBatchBesideSuccess({
      batches: batches(1, 0),
      operations: operations(1, 0),
    }),
    true,
  );
  assert.equal(
    s9ForbiddenBatchBesideSuccess({
      batches: [
        { batch: 0, status: 'succeeded', succeeded: 1, failed: 1 },
        { batch: 1, status: 'succeeded', succeeded: 0, failed: 0 },
      ],
      operations: operations(0, 0),
    }),
    false,
  );
});

/** One batch row of the result-file read, with a pointer unless one is overridden. */
const resultRow = (overrides = {}) => ({
  batch: 0,
  status: 'succeeded',
  ...overrides,
});

/** A final batch result file, with no round in flight and no pending item. */
const resultFile = (overrides = {}) => ({
  version: 1,
  sending: [],
  items: [{ outcome: 'succeeded', observedAt: '2026-12-03T12:00:00.000Z' }],
  ...overrides,
});

/** The fixture database around one scripted batch row and one artifact file. */
const resultDb = (rows, file) =>
  createDb({
    migrator: fakeMigrator((text) => {
      if (text.includes('SELECT execution_id,folder_path'))
        return [{ execution_id: 'exec-1', folder_path: 'job-1/exec-1' }];
      return rows;
    }),
    customer,
    operations: fakeOperations([]).route,
    readArtifact: async (locator) => {
      const match = /batchResults(\d+)\.json$/.exec(locator);
      const batch = Number(match?.[1] ?? 0);
      const row = rows.find((one) => Number(one.batch) === batch);
      if (row?.status === 'cancelled') return null;
      return file;
    },
  });

test('S4 passes a real no-op dispatch answer', () => {
  assert.equal(
    noOpDispatchPassed([
      { taskId: 'dispatch', state: 'SUCCESS', body: { outcome: 'done' } },
    ]),
    true,
  );
});

test('S4 rejects a processed dispatch answer', () => {
  assert.equal(
    noOpDispatchPassed([
      { taskId: 'dispatch', state: 'SUCCESS', body: { outcome: 'settled' } },
    ]),
    false,
  );
  assert.equal(
    noOpDispatchPassed([
      {
        taskId: 'dispatch',
        state: 'FAILED',
        body: { outcome: 'attempt-fenced' },
      },
    ]),
    false,
  );
});

test('S4 rejects a missing dispatch answer', () => {
  assert.equal(noOpDispatchPassed([]), false);
  assert.equal(noOpDispatchPassed([{ taskId: 'dispatch', body: null }]), false);
});

test('S16 sums retry counts from the final version of every batch', async () => {
  const db = resultDb(
    [
      resultRow({ batch: 0, result_version: 2, locator: 'b0.v2' }),
      resultRow({
        batch: 1,
        status: 'cancelled',
        result_version: 0,
        result_artifact_id: null,
        artifact_id: null,
        locator: null,
      }),
    ],
    {
      version: 2,
      sending: [],
      items: [
        { outcome: 'succeeded', quotaRetries: 6, transientRetries: 0 },
        { outcome: 'failed', quotaRetries: 3, transientRetries: 1 },
      ],
    },
  );
  const files = await db.resultFiles('job-1');
  assert.deepEqual(retryEvidence({ job: { status: 'completed' }, files }), {
    status: 'final',
    quota: 9,
    transient: 1,
    operations: 2,
    versions: [2],
  });
});

test('S16 reports unavailable when production result entries omit retry counters', async () => {
  // `successValues` writes the observed value and stamp without retry counters
  // (`worker/src/device-job-types.ts:1396-1423`).
  const db = resultDb(
    [resultRow()],
    {
      success: [
        {
          'device-1': {
            annotatedLocation: 'Room 12',
            observedAt: '2026-12-03T12:00:00.000Z',
          },
        },
      ],
      failure: [],
    },
  );
  const files = await db.resultFiles('job-1');
  const evidence = retryEvidence({ job: { status: 'completed' }, files });
  assert.equal(evidence.status, 'unavailable');
  assert.match(evidence.reason, /omits quotaRetries or transientRetries/);
  assert.equal('quota' in evidence, false);
  assert.equal('transient' in evidence, false);
});

test('S16 records unavailable evidence after the terminal wait fails', async () => {
  const db = resultDb([resultRow()], resultFile());
  const files = await db.resultFiles('job-1');
  const evidence = retryEvidence({
    job: null,
    files,
    waitError: 'The job job-1 did not end within 600000 ms.',
  });
  assert.equal(evidence.status, 'unavailable');
  assert.match(evidence.reason, /did not end within 600000 ms/);
  assert.equal('quota' in evidence, false);
  assert.equal('transient' in evidence, false);
});

test('S16 records incomplete evidence for an unfinished batch', async () => {
  const db = resultDb(
    [resultRow({ batch: 0, status: 'running' })],
    resultFile({
      sending: ['request-1'],
      items: [{ outcome: 'pending', quotaRetries: 0, transientRetries: 0 }],
    }),
  );
  const files = await db.resultFiles('job-1');
  const evidence = retryEvidence({ job: { status: 'completed' }, files });
  assert.equal(evidence.status, 'incomplete');
  assert.match(evidence.reason, /Batch 0 is running, not final/);
  assert.equal('quota' in evidence, false);
});

test('S16 records incomplete evidence for a round version still in flight', async () => {
  const db = resultDb(
    [resultRow({ batch: 0 })],
    resultFile({ sending: ['request-1'] }),
  );
  const files = await db.resultFiles('job-1');
  const evidence = retryEvidence({ job: { status: 'completed' }, files });
  assert.equal(evidence.status, 'incomplete');
  assert.match(evidence.reason, /still lists a sending request/);
});

test('S16 records incomplete evidence for a missing result pointer', async () => {
  const db = resultDb([resultRow({ batch: 0, status: 'succeeded' })], null);
  const files = await db.resultFiles('job-1');
  const evidence = retryEvidence({ job: { status: 'completed' }, files });
  assert.equal(evidence.status, 'incomplete');
  assert.match(evidence.reason, /without a result file/);
});

/** A wait that reads once and throws when the read finds nothing. */
const immediateWait = async (label, read) => {
  const value = await read();
  if (!value) throw new Error(`${label} did not happen within the timeout.`);
  return value;
};

/** A recorder that keeps the boundary checks and observations without a service. */
const recording = () => {
  const checks = [];
  const observations = {};
  return {
    checks,
    observations,
    check(label, condition, detail) {
      checks.push({ label, pass: Boolean(condition), detail });
    },
    observe(name, value) {
      observations[name] = value;
    },
  };
};

/** One settled and one open batch of H, as the completion boundary reads them. */
const s15Batches = () => [
  {
    batch: 0,
    status: 'settled',
    settled_at: '2026-12-03T12:00:00.000Z',
    close_reason: null,
  },
  { batch: 1, status: 'pending', settled_at: null, close_reason: null },
];

test('S15.2 rejects an unfinished H beside a completed J', async () => {
  const rec = recording();
  const db = {
    job: async (jobId) =>
      jobId === 'job-h'
        ? { status: 'running', succeeded: 0 }
        : { status: 'completed', succeeded: 2 },
    batches: async () => s15Batches(),
  };
  await assert.rejects(
    awaitS15Completion({
      rec,
      db,
      jobTerminal: createJobTerminal({ readJob: db.job, wait: immediateWait }),
      wait: immediateWait,
      jobHId: 'job-h',
      jobJId: 'job-j',
    }),
    /The job job-h did not end/,
  );
  assert.deepEqual(
    rec.checks.map((one) => [one.label, one.pass]),
    [['J then runs to completion beside the throttled job', true]],
  );
  assert.equal('jobH' in rec.observations, false);
});

test('S15.2 accepts a terminal H that did not succeed', async () => {
  const rec = recording();
  const db = {
    job: async (jobId) =>
      jobId === 'job-h'
        ? { status: 'failed', succeeded: 1, failed: 1 }
        : { status: 'completed', succeeded: 2 },
    batches: async () => [
      ...s15Batches().slice(0, 1),
      {
        batch: 1,
        status: 'skipped',
        settled_at: '2026-12-03T12:01:00.000Z',
        close_reason: 'job-failed',
      },
    ],
  };
  const result = await awaitS15Completion({
    rec,
    db,
    jobTerminal: createJobTerminal({ readJob: db.job, wait: immediateWait }),
    wait: immediateWait,
    jobHId: 'job-h',
    jobJId: 'job-j',
  });
  assert.equal(result.jobH.status, 'failed');
  assert.deepEqual(rec.observations.jobH, {
    status: 'failed',
    batches: [
      [0, 'settled', null],
      [1, 'skipped', 'job-failed'],
    ],
  });
  assert.deepEqual(
    rec.checks.map((one) => [one.label, one.pass]),
    [['J then runs to completion beside the throttled job', true]],
  );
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
        { batch: 0, status: 'pending', claimed_at: null, execution_id: null },
        {
          batch: 1,
          status: 'running',
          claimed_at: '2026-12-03T12:00:00.000Z',
          execution_id: 'execution-2',
        },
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
