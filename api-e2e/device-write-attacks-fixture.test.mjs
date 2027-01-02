import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../libs/application-contracts/test-register.mjs';
import {
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  jobConfigPath,
} from '../libs/job-files/src/lib/job-files.ts';
import {
  awaitS15Completion,
  createDb,
  createJobSettings,
  createJobTerminal,
  createSeeder,
  devicePreviewJobId,
  kestraDispatchAnswers,
  noOpDispatchPassed,
  retryEvidence,
  s8UpdateRetried,
  s9ForbiddenBatchBesideSuccess,
  workerStepInvocations,
} from './device-write-attacks.mjs';
import {
  MOCK_PARTS,
  assertPartSelector,
  attackRunsInPart,
  parseAttackOnly,
  parseMockPart,
  selectPartAttacks,
} from './mock-integration-parts.mjs';

const customer = 'C0123456';

test('the mock part routes each known attack to one part and refuses an unknown part', () => {
  const known = [
    'S3',
    'S4',
    'S5',
    'S7',
    'S8',
    'S9',
    'S10.1',
    'S10.2',
    'S10.3',
    'S11',
    'S12.id-list',
    'S12.all',
    'S13.refresh',
    'S13.n',
    'S14',
    'S15.1',
    'S15.2',
    'S15.3',
    'S16',
    'S17',
  ];
  for (const id of known) {
    const parts = MOCK_PARTS.filter((part) => attackRunsInPart(id, part));
    assert.deepEqual(
      parts,
      [id.startsWith('S13.') ? 'reconcile-waits' : 'device-writes'],
      id,
    );
  }
  assert.deepEqual(
    MOCK_PARTS.filter((part) => attackRunsInPart('S99', part)),
    ['device-writes'],
  );
  const selected = (part, only) => selectPartAttacks(known, part, only);
  assert.deepEqual(selected('device-writes', []), [
    'S3',
    'S4',
    'S5',
    'S7',
    'S8',
    'S9',
    'S10.1',
    'S10.2',
    'S10.3',
    'S11',
    'S12.id-list',
    'S12.all',
    'S14',
    'S15.1',
    'S15.2',
    'S15.3',
    'S16',
    'S17',
  ]);
  assert.deepEqual(selected('reconcile-waits', []), ['S13.refresh', 'S13.n']);
  assert.deepEqual(selected('reconcile-waits', ['S13.n']), ['S13.n']);
  assert.deepEqual(selected('reconcile-waits', ['S13.n', 'S3']), ['S13.n']);
  assert.deepEqual(selected('device-writes', ['S3']), ['S3']);
  assert.deepEqual(selected('device-writes', ['S3', 'S13.refresh']), ['S3']);
  assert.deepEqual(selected(null, ['S3']), ['S3']);
  assert.deepEqual(selected(null, ['S99']), []);
  for (const [part, only] of [
    ['reconcile-waits', ['S3']],
    ['reconcile-waits', ['S3', 'S14']],
    ['reconcile-waits', ['S99']],
    ['device-writes', ['S13.refresh']],
    ['device-writes', ['S13.refresh', 'S13.n']],
  ]) {
    assert.throws(
      () => selected(part, only),
      new RegExp(`CC_MOCK_PART=${part} selects no Q1B attack`),
      `${part} refuses the empty selection ${only.join(',')}`,
    );
    assert.throws(
      () => assertPartSelector(part, only),
      new RegExp(`CC_MOCK_PART=${part} selects no Q1B attack`),
      `${part} refuses the selector ${only.join(',')} before setup`,
    );
  }
  assert.throws(
    () => selectPartAttacks(['S3', 'S14'], 'reconcile-waits', []),
    /CC_MOCK_PART=reconcile-waits selects no Q1B attack/,
  );
  for (const [part, only] of [
    ['reconcile-waits', ['S13.refresh']],
    ['reconcile-waits', ['S13.n', 'S3']],
    ['device-writes', ['S3']],
    ['device-writes', ['S3', 'S13.n']],
    [null, ['S99']],
    ['reconcile-waits', []],
  ]) {
    assert.doesNotThrow(
      () => assertPartSelector(part, only),
      `${part} allows the selection ${only.join(',')}`,
    );
  }
  assert.deepEqual(parseAttackOnly(' S3 , S13.n ,'), ['S3', 'S13.n']);
  assert.deepEqual(parseAttackOnly(''), []);
  const savedPart = process.env.CC_MOCK_PART;
  delete process.env.CC_MOCK_PART;
  try {
    assert.equal(parseMockPart(undefined), null);
    for (const part of MOCK_PARTS) assert.equal(parseMockPart(part), part);
    assert.throws(() => parseMockPart('device-write'), /CC_MOCK_PART/);
    assert.throws(() => parseMockPart(''), /CC_MOCK_PART/);
  } finally {
    if (savedPart === undefined) delete process.env.CC_MOCK_PART;
    else process.env.CC_MOCK_PART = savedPart;
  }
});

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
    'publications',
    'query',
    'resultFiles',
    'row',
    'syncState',
    'writeJobCount',
  ]);
});

test('the preview job count reads the job ID derived from the preview', async () => {
  const previewId = '11111111-1111-4111-8111-111111111111';
  for (const count of [0, 1, 2]) {
    const migrator = fakeMigrator((text) => {
      if (text.includes('SELECT count(*)::integer AS count FROM cc.jobs'))
        return [{ count }];
      return [];
    });
    const db = createDb({
      migrator,
      customer,
      operations: fakeOperations([]).route,
    });
    assert.equal(await db.writeJobCount(previewId), count);
    assert.equal(migrator.queries.length, 1);
    assert.match(
      migrator.queries[0].text,
      /FROM cc\.jobs j\s+WHERE j\.job_id=\$1/,
    );
    assert.deepEqual(migrator.queries[0].values, [
      '37c3bbe2-aa48-5388-accc-d15b8eddf3e6',
    ]);
  }
});

test('the preview job ID helper matches the API derived job ID', async () => {
  const product = await import(
    '../api/src/app/devices/device-preview-files.ts'
  );
  for (const previewId of [
    '11111111-1111-4111-8111-111111111111',
    '6f0c4f8a-9d1e-4d55-9a2a-3c5e7b1f2a44',
  ])
    assert.equal(
      devicePreviewJobId(previewId),
      product.devicePreviewJobId(previewId),
    );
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
  const db = resultDb([resultRow()], {
    success: [
      {
        'device-1': {
          annotatedLocation: 'Room 12',
          observedAt: '2026-12-03T12:00:00.000Z',
        },
      },
    ],
    failure: [],
  });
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
          refreshJobId: null,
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

/** The production frame, store and echo job type, loaded after the TypeScript path hook. */
const loadWorkerFrame = async () => {
  const [{ JobStepError, JobStepFrame }, echo] = await Promise.all([
    import('../worker/src/job-steps.ts'),
    import('../worker/src/job-step-echo.fixture.ts'),
  ]);
  return { JobStepError, JobStepFrame, ...echo };
};

/** One fake SQL state machine for the S8 batch claim and finish boundary. */
const s8Database = () => {
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '22222222-2222-4222-8222-222222222222';
  const customerId = 'C0123456';
  const calls = [];
  const terminal = new Set(['succeeded', 'failed', 'cancelled']);
  const execution = {
    executionId,
    jobId,
    customerId,
    status: 'running',
    startedAt: null,
    cancelRequested: false,
    steps: [
      {
        name: 'updateApiData',
        position: 0,
        status: 'running',
        batchCount: 1,
        batchesDone: 0,
      },
    ],
  };
  const batch = {
    status: 'pending',
    attempt: null,
    itemCount: 2,
    successCount: 0,
    failureCount: 0,
  };
  let writes = 0;
  const result = (value) => ({ rows: [{ result: value }] });
  const database = {
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout'))
        return { rows: [] };
      if (text.includes('FROM cc.jobs'))
        return {
          rows: [
            {
              jobId,
              customerId,
              displayId: 'UPD-001-1',
              type: 'deviceUpdate',
              configPath: `${jobId}/jobConfig.json`,
              batchSize: 2,
              createdAt: null,
            },
          ],
        };
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      calls.push({ name, values });
      switch (name) {
        case 'read_job_execution':
          return result({
            executionId,
            jobId,
            status: execution.status,
            startedAt: execution.startedAt,
            cancelRequested: execution.cancelRequested,
            steps: execution.steps.map((entry) => ({ ...entry })),
          });
        case 'claim_job_execution_batch': {
          const attempt = Number(values[4]);
          if (terminal.has(batch.status))
            return result({
              outcome: 'done',
              successCount: batch.successCount,
              failureCount: batch.failureCount,
              cancelRequested: false,
            });
          if (batch.status === 'running') {
            if (batch.attempt === attempt)
              return result({ outcome: 'running', cancelRequested: false });
            if (batch.attempt === null || attempt < batch.attempt)
              return result({ outcome: 'stale', cancelRequested: false });
            batch.attempt = attempt;
          } else {
            batch.status = 'running';
            batch.attempt = attempt;
          }
          writes += 1;
          return result({
            outcome: 'running',
            cancelRequested: false,
            publication: { revision: writes },
          });
        }
        case 'finish_job_execution_batch': {
          const [, , , , attempt, status, successCount, failureCount] = values;
          if (terminal.has(batch.status))
            return result({
              outcome: 'done',
              successCount: batch.successCount,
              failureCount: batch.failureCount,
              cancelRequested: false,
            });
          if (batch.status !== 'running' || batch.attempt !== attempt)
            return result({ outcome: 'stale', cancelRequested: false });
          if (
            successCount + failureCount > batch.itemCount ||
            (status === 'succeeded' &&
              successCount + failureCount !== batch.itemCount)
          )
            throw new Error('the batch counts are invalid');
          batch.status = status;
          batch.successCount = successCount;
          batch.failureCount = failureCount;
          execution.steps[0].batchesDone += 1;
          writes += 1;
          return result({
            outcome: status,
            successCount,
            failureCount,
            cancelRequested: false,
            publication: { revision: writes },
          });
        }
        case 'release_job_execution_batch':
          return result({ outcome: 'stale' });
        default:
          throw new Error(`unexpected SQL function ${name}`);
      }
    },
    async transaction(work) {
      return await work(database);
    },
  };
  return {
    database,
    batch,
    calls,
    jobId,
    executionId,
    customerId,
    countOf: (name) => calls.filter((call) => call.name === name).length,
  };
};

/** One real frame over the real write-once store and the S8 fake state machine. */
const s8Scenario = async () => {
  const {
    JobStepError,
    JobStepFrame,
    createEchoJobType,
    echoItem,
    echoJobConfig,
  } = await loadWorkerFrame();
  const root = await mkdtemp(join(tmpdir(), 'cc-s8-fence-'));
  const state = s8Database();
  const store = await createJobFileStore({ location: root });
  const spy = { sent: [], applied: [], roundCalls: 0 };
  const items = [echoItem(1), echoItem(2)];
  const correlationId = '33333333-3333-4333-8333-333333333333';
  await store.writeJson(
    jobConfigPath(state.jobId),
    echoJobConfig({
      jobId: state.jobId,
      customerId: state.customerId,
      batchSize: 2,
      roundSize: 2,
      items,
      correlationId,
    }),
    1_000_000,
  );
  await store.writeJson(
    batchPath(state.jobId, state.executionId, 'updateApiData', 0),
    { batch: 0, items },
    1_000_000,
  );
  const types = new Map([['deviceUpdate', createEchoJobType(spy)]]);
  const roundPath = batchResultsRoundPath(
    state.jobId,
    state.executionId,
    'updateApiData',
    0,
    1,
  );
  const canonicalPath = batchResultsPath(
    state.jobId,
    state.executionId,
    'updateApiData',
    0,
  );
  const base = {
    step: 'updateApiData',
    customerId: state.customerId,
    jobId: state.jobId,
    correlationId,
    executionId: state.executionId,
    batch: 0,
  };
  const frameFor = (frameStore) =>
    new JobStepFrame({ database: state.database, store: frameStore, types });
  return {
    root,
    state,
    store,
    spy,
    roundPath,
    canonicalPath,
    base,
    frameFor,
    JobStepError,
  };
};

// `job-steps.ts:919` persists the original round; the takeover finishes the batch and writes
// the canonical file; the original's finish fence claim sees the terminal row and answers done
// without writing (`job-steps.ts:923,3258-3261`).
test('S8 fence: a late owner after its round persists answers done without a second write', async () => {
  const run = await s8Scenario();
  try {
    let roundPersisted;
    const persisted = new Promise((resolve) => {
      roundPersisted = resolve;
    });
    let releaseOriginal;
    const gate = new Promise((resolve) => {
      releaseOriginal = resolve;
    });
    let intercepted = false;
    const wrapped = Object.create(run.store);
    wrapped.writeJson = async (target, value, maxBytes) => {
      await run.store.writeJson(target, value, maxBytes);
      if (!intercepted && target === run.roundPath) {
        intercepted = true;
        roundPersisted();
        await gate;
      }
    };
    const frame = run.frameFor(wrapped);
    const original = frame.run(
      { ...run.base, attempt: 0 },
      AbortSignal.timeout(5_000),
    );
    await persisted;
    assert.equal(await run.store.exists(run.roundPath), true);
    assert.equal(await run.store.exists(run.canonicalPath), false);
    const takeover = await frame.run(
      { ...run.base, attempt: 1 },
      AbortSignal.timeout(5_000),
    );
    const canonicalBefore = await run.store.readJson(
      run.canonicalPath,
      1_000_000,
    );
    releaseOriginal();
    const originalAnswer = await original;
    assert.deepEqual(takeover, {
      outcome: 'succeeded',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(originalAnswer, {
      outcome: 'done',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(
      await run.store.readJson(run.canonicalPath, 1_000_000),
      canonicalBefore,
    );
    assert.equal(run.state.countOf('finish_job_execution_batch'), 1);
    assert.deepEqual(run.state.batch, {
      status: 'succeeded',
      attempt: 1,
      itemCount: 2,
      successCount: 2,
      failureCount: 0,
    });
    assert.equal(run.spy.roundCalls, 1);
    assert.deepEqual(run.spy.sent, ['echo-0001', 'echo-0002']);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

// The takeover owns the immutable round path; the held original's writeRound refuses with
// 409 `job-file-conflict` (`job-steps.ts:919,3313-3322`).
test('S8 round conflict: a held owner after the takeover round answers 409 job-file-conflict', async () => {
  const run = await s8Scenario();
  try {
    let roundSent;
    const sent = new Promise((resolve) => {
      roundSent = resolve;
    });
    let releaseOriginal;
    const gate = new Promise((resolve) => {
      releaseOriginal = resolve;
    });
    run.spy.afterRound = async (round) => {
      if (round !== 1) return;
      roundSent();
      await gate;
    };
    const frame = run.frameFor(run.store);
    const original = frame.run(
      { ...run.base, attempt: 0 },
      AbortSignal.timeout(5_000),
    );
    const refused = assert.rejects(original, (error) => {
      assert.equal(error instanceof run.JobStepError, true);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'job-file-conflict');
      return true;
    });
    await sent;
    const takeover = await frame.run(
      { ...run.base, attempt: 1 },
      AbortSignal.timeout(5_000),
    );
    const canonicalBefore = await run.store.readJson(
      run.canonicalPath,
      1_000_000,
    );
    releaseOriginal();
    await refused;
    assert.deepEqual(takeover, {
      outcome: 'succeeded',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(
      await run.store.readJson(run.canonicalPath, 1_000_000),
      canonicalBefore,
    );
    assert.equal(run.state.countOf('finish_job_execution_batch'), 1);
    assert.deepEqual(run.state.batch, {
      status: 'succeeded',
      attempt: 1,
      itemCount: 2,
      successCount: 2,
      failureCount: 0,
    });
    assert.equal(run.spy.roundCalls, 2);
    assert.deepEqual(run.spy.sent, [
      'echo-0001',
      'echo-0002',
      'echo-0001',
      'echo-0002',
    ]);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test('S8 adapter keeps the step value and attempt history of the update retry', () => {
  const detail = {
    taskRunList: [
      {
        taskId: 'steps',
        value: null,
        state: { current: 'SUCCESS', histories: [{ state: 'SUCCESS' }] },
        attempts: [],
        taskRunList: [
          {
            taskId: 'step',
            value: 'updateApiData',
            state: {
              current: 'SUCCESS',
              histories: [
                { state: 'CREATED' },
                { state: 'RUNNING' },
                { state: 'FAILED' },
                { state: 'RUNNING' },
                { state: 'SUCCESS' },
              ],
            },
            attempts: [
              { state: { current: 'FAILED' } },
              { state: { current: 'SUCCESS' } },
            ],
            outputs: {
              body: '{"outcome":"done","successCount":2,"failureCount":0}',
            },
          },
          {
            taskId: 'step',
            value: 'verifyApiData',
            state: { current: 'SUCCESS', histories: [{ state: 'SUCCESS' }] },
            attempts: [{ state: { current: 'SUCCESS' } }],
            outputs: {
              body: '{"outcome":"succeeded","successCount":2,"failureCount":0}',
            },
          },
        ],
      },
    ],
  };
  const answers = kestraDispatchAnswers(detail);
  assert.deepEqual(
    answers.map((one) => [one.step, one.attempts, one.body]),
    [
      [
        'updateApiData',
        ['FAILED', 'SUCCESS'],
        { outcome: 'done', successCount: 2, failureCount: 0 },
      ],
      [
        'verifyApiData',
        ['SUCCESS'],
        { outcome: 'succeeded', successCount: 2, failureCount: 0 },
      ],
    ],
  );
  assert.equal(s8UpdateRetried(answers[0]), true);
  assert.equal(
    s8UpdateRetried({
      ...answers[0],
      attempts: [],
      history: [],
      state: 'SUCCESS',
    }),
    false,
  );
  assert.equal(
    s8UpdateRetried({
      ...answers[0],
      attempts: ['SUCCESS'],
      history: ['SUCCESS'],
    }),
    false,
  );
  assert.equal(s8UpdateRetried({ ...answers[0], step: null }), false);
});

// The worker logs one line per step call: start, answer, or refusal
// (`worker/src/job-steps.ts:375-381,3418-3437`).
test('S8 worker log evidence separates the held refusal from retry and stale answers', () => {
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '22222222-2222-4222-8222-222222222222';
  const prefix = `job-step step=updateApiData job=${jobId} execution=${executionId} batch=0`;
  const log = [
    `${prefix} attempt=0 correlation=c-1 start`,
    `${prefix} attempt=0 correlation=c-1 refused status=409 error=job-file-conflict cause=23505`,
    `${prefix} attempt=0 correlation=c-1 done {"outcome":"stale","successCount":0,"failureCount":0}`,
    `${prefix} attempt=1 correlation=c-1 done {"outcome":"succeeded","successCount":2,"failureCount":0}`,
    `${prefix} attempt=1 correlation=c-1 done {"outcome":"done","successCount":2,"failureCount":0}`,
    `job-step step=verifyApiData job=${jobId} execution=${executionId} batch=0 attempt=0 correlation=c-1 done {"outcome":"succeeded","successCount":2,"failureCount":0}`,
    `job-step step=updateApiData job=other execution=${executionId} batch=0 attempt=0 correlation=c-1 refused status=409 error=job-file-conflict cause=23505`,
  ].join('\n');
  const records = workerStepInvocations(log, { jobId, executionId });
  assert.deepEqual(records, [
    { kind: 'start', attempt: 0 },
    { kind: 'refused', attempt: 0, status: 409, error: 'job-file-conflict' },
    {
      kind: 'answer',
      attempt: 0,
      body: { outcome: 'stale', successCount: 0, failureCount: 0 },
    },
    {
      kind: 'answer',
      attempt: 1,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    },
    {
      kind: 'answer',
      attempt: 1,
      body: { outcome: 'done', successCount: 2, failureCount: 0 },
    },
  ]);
});
