import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import esbuild from 'esbuild';

/** Compile the API sources for this test, as the other service suites do. */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});
const { DeviceWriteConfirm } = await import('./device-write-confirm.ts');
const { JobStart } = await import('../jobs/job-start.ts');
const { DevicePreviewFiles, devicePreviewJobId } = await import(
  './device-preview-files.ts'
);
const { previewFreezeSummary } = await import('./device-updates.ts');

/** The roots that the capacity fits of this file create. */
const roots = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const actor = '11111111-1111-4111-8111-111111111111';
const customer = 'C0123456';
const previewId = '33333333-3333-4333-8333-333333333333';
const jobId = '44444444-4444-4444-8444-444444444444';
const digest = 'a'.repeat(64);
const createdOn = '2026-12-12T10:00:00.000Z';
const RETIRING = 'DEPROVISION_REASON_RETIRING_DEVICE';

const requestOf = (overrides = {}) => ({
  actorId: actor,
  permissionVersion: 4,
  customerId: customer,
  previewId,
  manifestDigest: digest,
  typedPhrase: null,
  ...overrides,
});

const receiptOf = (overrides = {}) => ({
  jobId,
  displayId: 'UPD-001',
  status: 'accepted',
  deviceCount: 2,
  updateCount: 2,
  ...overrides,
});

/**
 * A database whose transaction marks its begin, commit, or rollback and whose statements answer a
 * route by fragment. The rollback marker stands for the PostgreSQL rollback that the integration
 * suite exercises against the real functions.
 */
const databaseOf = (routes) => {
  const calls = [];
  const steps = [];
  const events = [];
  const query = async (text, values = []) => {
    calls.push({ text, values });
    for (const [fragment, answer] of routes) {
      if (!text.includes(fragment)) continue;
      events.push(fragment);
      return { rows: await answer(values, text) };
    }
    // The confirmation identity lock and its committed-candidate lookup (slice 11c2 R7/R9).
    if (text.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (text.includes('FROM cc.jobs')) return { rows: [] };
    throw new Error(`Unexpected statement: ${text}`);
  };
  return {
    calls,
    steps,
    events,
    connection: { query },
    async transaction(run) {
      steps.push('begin');
      try {
        const value = await run({ query });
        steps.push('commit');
        return value;
      } catch (error) {
        steps.push('rollback');
        throw error;
      }
    },
  };
};

const stagedOf = (id) => ({
  artifactId: `artifact-${id}`,
  attemptId: `attempt-${id}`,
  sizeBytes: 10,
  sha256: 'b'.repeat(64),
});

/** A planner double that answers `planImport` and records its options. */
const plannerOf = (staged, plan = { jobId, displayId: 'UPD-001' }) => {
  const calls = [];
  return {
    calls,
    async planImport(_client, input, options) {
      calls.push({ input, options });
      const descriptor = stagedOf(calls.length);
      options.staged?.push(descriptor);
      return { ...plan, files: [descriptor] };
    },
    async plan() {
      throw new Error('A stateless device confirmation calls no plan.');
    },
  };
};

const storageOf = () => {
  const discarded = [];
  return {
    discarded,
    async discardStaged(descriptor) {
      discarded.push(descriptor);
      return true;
    },
  };
};

/** A start double that answers one created row and records the launch. */
const jobStartOf = (over = {}) => {
  const calls = { create: [], launch: [] };
  return {
    calls,
    // The capacity surface of the production `JobStart` (review round 1 R4). A test pins the bytes
    // and the cap, so the refusal check is deterministic without a large jobConfig. The results
    // bound is inert by default and a test pins it for the R4c refusal (review round 3).
    maximumJobConfigBytes: over.maximumJobConfigBytes ?? 256 * 1024 * 1024,
    maximumJobResultsBytes: over.maximumJobResultsBytes ?? 1024 * 1024 * 1024,
    jobConfigBytes:
      over.jobConfigBytes ??
      ((input) => Buffer.byteLength(JSON.stringify(input), 'utf8')),
    resultBytesUpperBound: over.resultBytesUpperBound ?? (() => 0),
    async create(client, input) {
      calls.create.push({ client, input });
      if (over.create instanceof Error) throw over.create;
      return {
        jobId: input.jobId ?? jobId,
        displayId: 'UPD-001',
        batchSize: 500,
        createdAt: createdOn,
        batchConcurrency: 4,
      };
    },
    async launch(creation, input) {
      calls.launch.push({ creation, input });
      if (over.launch instanceof Error) throw over.launch;
    },
  };
};

const begin = (result) => [
  'cc.begin_device_preview_confirm',
  async () => [{ result }],
];
const finish = (result) => [
  'cc.finish_device_preview_confirm',
  async () => [{ result }],
];
const importBegin = (result) => [
  'cc.begin_device_write_confirm',
  async () => [{ result }],
];
const importFinish = (result) => [
  'cc.finish_device_write_confirm',
  async () => [{ result }],
];
const settings = (googleBatchLimit = 250) => [
  'SELECT cc.job_settings',
  async () => [{ result: { googleBatchLimit } }],
];
const createJob = (result) => ['cc.create_job', async () => [{ result }]];

const createdRow = {
  jobId,
  displayId: 'UPD-001',
  batchSize: 500,
  createdAt: createdOn,
  batchConcurrency: 4,
};

/** One eligible update field row of a preview target file. */
const fieldOf = (
  field,
  baselineValue,
  requestedValue,
  disposition = 'eligible',
) => ({ field, baselineValue, requestedValue, disposition });

/** One update target of a preview target file. */
const updateTargetOf = (ordinal, deviceId, fields, over = {}) => ({
  ordinal,
  deviceId,
  serialNumber: `SN-${deviceId}`,
  orgUnitPath: '/Schools/A',
  observedAt: '2026-12-12T09:00:00.000Z',
  disposition: fields.some((field) => field.disposition === 'eligible')
    ? 'eligible'
    : 'excluded',
  exclusionReason: null,
  fields,
  ...over,
});

/** One command or status target of a preview target file. */
const actionTargetOf = (
  ordinal,
  deviceId,
  observedStatus = 'ACTIVE',
  over = {},
) => ({
  ordinal,
  deviceId,
  serialNumber: `SN-${deviceId}`,
  orgUnitPath: '/Schools/A',
  observedStatus,
  observedAt: '2026-12-12T09:00:00.000Z',
  disposition: 'eligible',
  exclusionReason: null,
  ...over,
});

/** An in-memory slice 8a store for the preview file class. */
function memoryPreviewStore() {
  const summaries = new Map();
  const targets = new Map();
  const keyOf = (id, ordinal) => `${id}/${ordinal}`;
  return {
    summaries,
    targets,
    async writeSummary(id, value) {
      if (summaries.has(id)) throw new Error('The preview summary exists.');
      summaries.set(id, value);
    },
    async readSummary(id) {
      return summaries.get(id) ?? null;
    },
    async writeTargets(id, ordinal, value) {
      if (targets.has(keyOf(id, ordinal)))
        throw new Error('The preview target file exists.');
      targets.set(keyOf(id, ordinal), value);
    },
    async readTargets(id, ordinal) {
      return targets.get(keyOf(id, ordinal)) ?? null;
    },
    async writeJson(id, name, value, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.writeSummary(id, value);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.writeTargets(id, Number(match[1]), value);
    },
    async readJson(id, name, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.readSummary(id);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.readTargets(id, Number(match[1]));
    },
  };
}

/** Write one preview summary and its targets into a fresh in-memory store. */
async function seededPreview(targets = [], extra = {}, id = previewId) {
  const store = memoryPreviewStore();
  const previews = new DevicePreviewFiles(store);
  const action = extra.action ?? 'annotated-location';
  const summary = previewFreezeSummary({
    action,
    actionVersion: action === 'annotated-location' ? 3 : 1,
    deprovisionReason: extra.deprovisionReason ?? null,
    changes:
      extra.changes !== undefined
        ? extra.changes
        : action === 'annotated-location'
          ? []
          : null,
    targets,
    digest,
    displayId: 'PV-001',
    preparedAt: '2026-12-12T09:55:00.000Z',
    expiresAt: '2026-12-12T10:10:00.000Z',
    createdBy: actor,
    permissionVersion: 4,
    customerId: customer,
    generation: 1,
    refreshJobId: null,
    ...extra,
  });
  await previews.write(id, targets, summary);
  return { store, previews };
}

const updateSummary = [
  updateTargetOf(0, 'd1', [fieldOf('annotatedLocation', 'Room 11', 'Room 12')]),
  updateTargetOf(1, 'd2', [fieldOf('notes', null, 'New note')]),
];

test('an existing preview answers its receipt and plans nothing', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
  });
  const database = databaseOf([
    begin({
      outcome: 'existing',
      receipt: receiptOf({ displayId: 'UPD-007' }),
    }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const jobStart = jobStartOf();
  const reads = {
    calls: [],
    async readByJob(...args) {
      this.calls.push(args);
      return null;
    },
  };
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storage,
    jobStart,
    previews,
    { reads },
  ).confirm(requestOf());

  assert.deepEqual(result, {
    receipt: receiptOf({ displayId: 'UPD-007' }),
    existing: true,
  });
  assert.equal('schedule' in result.receipt, false);
  assert.deepEqual(planner.calls, []);
  assert.deepEqual(storage.discarded, []);
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(reads.calls.length, 1);
  assert.equal(reads.calls[0][2], 'UPD-007');
  const beginCall = database.calls.find((call) =>
    call.text.includes('cc.begin_device_preview_confirm'),
  );
  assert.equal(beginCall.values[3], devicePreviewJobId(previewId));
  assert.equal(beginCall.values[5], true, 'The digest matches.');
});

test('a preview of another person or another customer answers 404 before any check', async () => {
  const other = '22222222-2222-4222-8222-222222222222';
  for (const extra of [{ createdBy: other }, { customerId: 'C0999999' }]) {
    const { previews } = await seededPreview(updateSummary, extra);
    const database = databaseOf([]);
    const jobStart = jobStartOf();
    await assert.rejects(
      new DeviceWriteConfirm(
        database,
        plannerOf([]),
        storageOf(),
        jobStart,
        previews,
      ).confirm(requestOf()),
      (error) => {
        assert.equal(error.getStatus(), 404);
        assert.deepEqual(error.getResponse(), { reason: 'preview-not-found' });
        return true;
      },
    );
    assert.deepEqual(
      database.steps,
      [],
      'A foreign preview opens no transaction.',
    );
    assert.deepEqual(jobStart.calls.create, []);
  }
});

test('a mismatched digest passes false to the begin check and its refusal returns', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
  });
  const database = databaseOf([begin({ outcome: 'preview-changed' })]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf({ manifestDigest: 'b'.repeat(64) })),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse()?.reason, 'preview-changed');
      return true;
    },
  );
  const beginCall = database.calls.find((call) =>
    call.text.includes('cc.begin_device_preview_confirm'),
  );
  assert.equal(beginCall.values[5], false, 'The digest differs.');
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(jobStart.calls.create, []);
});

test('every begin refusal answers today status and reason without a plan', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
  });
  const cases = [
    [
      { outcome: 'preview-expired', expiresAt: '2026-10-19T12:00:00.000Z' },
      410,
      'preview-expired',
    ],
    [{ outcome: 'preview-changed' }, 409, 'preview-changed'],
    [{ outcome: 'preview-conflict' }, 409, 'preview-conflict'],
    [{ outcome: 'preview-unsealed' }, 409, 'preview-unsealed'],
    [{ outcome: 'connection-changed' }, 409, 'connection-changed'],
    [{ outcome: 'permission-changed' }, 409, 'permission-changed'],
    [{ outcome: 'nothing-to-update' }, 422, 'nothing-to-update'],
    [{ outcome: 'phrase-mismatch' }, 422, 'phrase-mismatch'],
    [{ outcome: 'not-found' }, 404, 'preview-not-found'],
  ];
  for (const [result, status, reason] of cases) {
    const database = databaseOf([begin(result)]);
    const planner = plannerOf([]);
    const storage = storageOf();
    const jobStart = jobStartOf();
    await assert.rejects(
      new DeviceWriteConfirm(
        database,
        planner,
        storage,
        jobStart,
        previews,
      ).confirm(requestOf()),
      (error) => {
        assert.equal(error.getStatus(), status, `${result.outcome} status.`);
        assert.equal(
          error.getResponse()?.reason,
          reason,
          `${result.outcome} reason.`,
        );
        return true;
      },
    );
    assert.deepEqual(planner.calls, [], `${result.outcome} plans nothing.`);
    assert.deepEqual(
      jobStart.calls.create,
      [],
      `${result.outcome} starts nothing.`,
    );
    assert.deepEqual(
      storage.discarded,
      [],
      `${result.outcome} stages nothing.`,
    );
    assert.deepEqual(database.steps, ['begin', 'rollback']);
    assert.equal(
      database.calls.some((call) =>
        call.text.includes('cc.finish_device_preview_confirm'),
      ),
      false,
    );
  }
});

test('the import confirmation runs its begin checks, one plan, and its finish checks', async () => {
  const database = databaseOf([
    importBegin({ outcome: 'ready' }),
    importFinish({ outcome: 'created' }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const { previews } = await seededPreview();
  const confirmations = new DeviceWriteConfirm(
    database,
    planner,
    storage,
    jobStartOf(),
    previews,
  );
  const staged = [];
  const result = await confirmations.confirmImportWithin(
    database.connection,
    {
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previews: [
        { previewId, manifestDigest: digest, typedPhrase: 'DEPROVISION' },
      ],
    },
    { staged },
  );

  assert.equal(result.plan.jobId, jobId);
  assert.equal(planner.calls.length, 1);
  assert.equal(planner.calls[0].input.customerId, customer);
  assert.deepEqual(planner.calls[0].input.previewIds, [previewId]);
  assert.equal(planner.calls[0].input.confirmerId, actor);
  assert.equal(planner.calls[0].input.permissionVersion, 4);
  assert.match(
    planner.calls[0].input.correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(planner.calls[0].options.staged, staged);
  const promiseBegin = database.calls.find((call) =>
    call.text.includes('cc.begin_device_write_confirm'),
  );
  assert.equal(promiseBegin.values[5], 'DEPROVISION');
  assert.equal(database.calls[1].values[4], jobId);
  assert.deepEqual(database.steps, []);
  assert.deepEqual(storage.discarded, []);
});

test('an import begin refusal maps its status and starts no plan', async () => {
  const database = databaseOf([importBegin({ outcome: 'preview-changed' })]);
  const planner = plannerOf([]);
  const { previews } = await seededPreview();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      planner,
      storageOf(),
      jobStartOf(),
      previews,
    ).confirmImportWithin(database.connection, {
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previews: [{ previewId, manifestDigest: digest, typedPhrase: null }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse()?.reason, 'preview-changed');
      return true;
    },
  );
  assert.deepEqual(planner.calls, []);
});

test('an update action creates the deviceUpdate job and launches it after the commit', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
  });
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(100),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf());

  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, receiptOf());
  assert.deepEqual(planner.calls, []);
  assert.equal(jobStart.calls.create.length, 1);
  const input = jobStart.calls.create[0].input;
  assert.equal(input.jobId, devicePreviewJobId(previewId));
  assert.equal(input.type, 'deviceUpdate');
  assert.equal(input.customerId, customer);
  assert.deepEqual(input.session.identity, { id: actor, permissionVersion: 4 });
  assert.deepEqual(input.options, {
    action: 'annotated-location',
    actionVersion: 3,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
    roundSize: 100,
  });
  assert.equal(input.targetCount, 2);
  assert.equal(input.action, 'annotated-location');
  assert.deepEqual(input.targetOrgUnitPaths, ['/Schools/A']);
  assert.deepEqual(input.data, {
    devices: [
      {
        d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } },
      },
      { d2: { notes: { before: null, requested: 'New note' } } },
    ],
  });
  assert.deepEqual(database.events, [
    'cc.begin_device_preview_confirm',
    'SELECT cc.job_settings',
    'cc.finish_device_preview_confirm',
  ]);
  assert.deepEqual(database.steps, ['begin', 'commit']);
  const finishCall = database.calls.at(-1);
  assert.equal(finishCall.values[3], devicePreviewJobId(previewId));
  const summaryValues = JSON.parse(finishCall.values[4]);
  assert.equal(summaryValues.action, 'annotated-location');
  assert.equal(summaryValues.actionVersion, 3);
  assert.equal(summaryValues.eligible, 2);
  assert.equal(summaryValues.conflicts, 0);
  assert.equal(jobStart.calls.launch.length, 1);
  assert.equal(jobStart.calls.launch[0].input, input);
  assert.equal(
    jobStart.calls.launch[0].creation.jobId,
    devicePreviewJobId(previewId),
  );
});

test('R4: a jobConfig above the cap is refused before the job row and the finish', async () => {
  const { previews } = await seededPreview([
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'New note')]),
  ]);
  const database = databaseOf([begin({ outcome: 'ready' }), settings()]);
  const jobStart = jobStartOf({
    jobConfigBytes: () => 8_000,
    maximumJobConfigBytes: 4_096,
  });
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 413);
      assert.deepEqual(error.getResponse(), { reason: 'selection-too-large' });
      return true;
    },
  );
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(jobStart.calls.launch, []);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.create_job')),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    false,
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
});

test('R4: a supported confirmation above 64 MiB passes the capacity check and commits', async () => {
  const widePath = `/${'x'.repeat(4095)}`;
  const wideNote = 'n'.repeat(500);
  const wideTag = 't'.repeat(256);
  const targets = Array.from({ length: 15_000 }, (_, index) =>
    updateTargetOf(String(index).padStart(5, '0'), `d${index}`, [
      fieldOf('annotatedAssetId', null, wideTag),
      fieldOf('notes', null, wideNote),
      fieldOf('orgUnitPath', null, widePath),
    ]),
  );
  const { previews } = await seededPreview(targets, {
    changes: [
      { field: 'annotatedAssetId', mode: 'replace', value: wideTag },
      { field: 'notes', mode: 'replace', value: wideNote },
      { field: 'orgUnitPath', mode: 'move', value: widePath },
    ],
  });
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const production = new JobStart({
    database,
    orchestration: { startJobExecution: async () => ({ id: 'kestra' }) },
    location: '/unused',
    installerBatchConcurrency: 4,
  });
  const jobStart = jobStartOf({
    maximumJobConfigBytes: production.maximumJobConfigBytes,
    jobConfigBytes: (input, createdOn) =>
      production.jobConfigBytes(input, createdOn),
  });
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf());
  assert.equal(result.existing, false);
  assert.equal(jobStart.calls.create.length, 1);
  const input = jobStart.calls.create[0].input;
  assert.ok(
    production.jobConfigBytes(input, createdOn) > 64 * 1024 * 1024,
    'the supported confirmation writes above 64 MiB',
  );
  assert.ok(
    production.jobConfigBytes(input, createdOn) <=
      production.maximumJobConfigBytes,
  );
  assert.equal(input.data.devices[0].d0.notes.requested, wideNote);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    true,
  );
});

test('R4a: the exact stored bytes fit and one byte less refuses before the row', async () => {
  const location = await mkdtemp(join(tmpdir(), 'cc-confirm-cap-'));
  roots.push(location);
  const target = [
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'New note')]),
  ];
  const ids = [
    previewId,
    '55555555-5555-4555-8555-555555555555',
    '66666666-6666-4666-8666-666666666666',
  ];
  const routes = () => [
    begin({ outcome: 'ready' }),
    settings(),
    createJob({ ...createdRow, batchSize: 1000 }),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ];
  const serviceOf = (database, cap, id, previews) => {
    const start = new JobStart({
      database,
      orchestration: { startJobExecution: async () => 'kestra' },
      location,
      installerBatchConcurrency: 4,
      ...(cap === undefined ? {} : { maximumJobConfigBytes: cap }),
    });
    const inputs = [];
    const creations = [];
    const create = start.create.bind(start);
    start.create = async (client, input) => {
      inputs.push(input);
      const creation = await create(client, input);
      creations.push(creation);
      return creation;
    };
    return {
      start,
      inputs,
      creations,
      request: requestOf({ previewId: id }),
      confirm: new DeviceWriteConfirm(
        database,
        plannerOf([]),
        storageOf(),
        start,
        previews,
      ),
    };
  };

  const captureSeeded = await seededPreview(target, {}, ids[0]);
  const capture = serviceOf(
    databaseOf(routes()),
    undefined,
    ids[0],
    captureSeeded.previews,
  );
  await capture.confirm.confirm(capture.request);
  assert.equal(capture.inputs.length, 1);
  const bytes = capture.start.jobConfigBytes(
    capture.inputs[0],
    '1970-01-01T00:00:00.000Z',
  );

  const fitDatabase = databaseOf(routes());
  const fitSeeded = await seededPreview(target, {}, ids[1]);
  const fit = serviceOf(fitDatabase, bytes, ids[1], fitSeeded.previews);
  const result = await fit.confirm.confirm(fit.request);
  assert.equal(result.existing, false);
  assert.equal(fit.inputs.length, 1);
  assert.equal(
    (
      await stat(
        join(location, 'jobs', fit.creations[0].jobId, 'jobConfig.json'),
      )
    ).size,
    bytes,
  );

  const shortDatabase = databaseOf(routes());
  const shortSeeded = await seededPreview(target, {}, ids[2]);
  const short = serviceOf(
    shortDatabase,
    bytes - 1,
    ids[2],
    shortSeeded.previews,
  );
  await assert.rejects(short.confirm.confirm(short.request), (error) => {
    assert.equal(error.getStatus(), 413);
    assert.deepEqual(error.getResponse(), { reason: 'selection-too-large' });
    return true;
  });
  assert.deepEqual(short.inputs, []);
  assert.equal(
    shortDatabase.calls.some((call) => call.text.includes('cc.create_job')),
    false,
  );
  assert.equal(
    shortDatabase.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    false,
  );
  assert.deepEqual(shortDatabase.steps, ['begin', 'rollback']);
});

test('R4c: the aggregate results bound refuses before the job row and the finish', async () => {
  const { previews } = await seededPreview([
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'New note')]),
  ]);
  const routes = () => [
    begin({ outcome: 'ready' }),
    settings(),
    createJob({ ...createdRow, batchSize: 1000 }),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ];
  const production = new JobStart({
    database: databaseOf(routes()),
    orchestration: { startJobExecution: async () => 'kestra' },
    location: '/unused',
    installerBatchConcurrency: 4,
  });
  const startOf = (database, cap) =>
    jobStartOf({
      jobConfigBytes: (input, createdOn) =>
        production.jobConfigBytes(input, createdOn),
      resultBytesUpperBound: (input) => production.resultBytesUpperBound(input),
      ...(cap === undefined ? {} : { maximumJobResultsBytes: cap }),
    });

  const measured = [];
  const capture = startOf(databaseOf(routes()));
  const boundOf = capture.resultBytesUpperBound;
  capture.resultBytesUpperBound = (input) => {
    const value = boundOf(input);
    measured.push(value);
    return value;
  };
  await new DeviceWriteConfirm(
    databaseOf(routes()),
    plannerOf([]),
    storageOf(),
    capture,
    previews,
  ).confirm(requestOf());
  assert.equal(measured.length, 1);
  const bound = measured[0];
  assert.ok(
    bound > production.jobConfigBytes(capture.calls.create[0].input, createdOn),
  );

  const fitDatabase = databaseOf(routes());
  const fit = startOf(fitDatabase, bound);
  const result = await new DeviceWriteConfirm(
    fitDatabase,
    plannerOf([]),
    storageOf(),
    fit,
    previews,
  ).confirm(requestOf());
  assert.equal(result.existing, false);
  assert.equal(fit.calls.create.length, 1);
  assert.equal(
    fitDatabase.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    true,
  );

  const shortDatabase = databaseOf(routes());
  const short = startOf(shortDatabase, bound - 1);
  await assert.rejects(
    new DeviceWriteConfirm(
      shortDatabase,
      plannerOf([]),
      storageOf(),
      short,
      previews,
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 413);
      assert.deepEqual(error.getResponse(), { reason: 'selection-too-large' });
      return true;
    },
  );
  assert.deepEqual(short.calls.create, []);
  assert.equal(
    shortDatabase.calls.some((call) => call.text.includes('cc.create_job')),
    false,
  );
  assert.equal(
    shortDatabase.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    false,
  );
  assert.deepEqual(shortDatabase.steps, ['begin', 'rollback']);
});

test('G13: a target without an eligible field is no item of the job', async () => {
  const targets = [
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'New note')]),
    updateTargetOf(1, 'd2', []),
  ];
  targets[1].disposition = 'eligible';
  const { previews } = await seededPreview(targets);
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const jobStart = jobStartOf();
  await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf());
  const input = jobStart.calls.create[0].input;
  assert.equal(input.targetCount, 1);
  assert.deepEqual(input.data, {
    devices: [{ d1: { notes: { before: null, requested: 'New note' } } }],
  });
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('device_update_preview_targets'),
    ),
    false,
    'The eligible rows come from the preview target files.',
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('device_update_target_fields'),
    ),
    false,
  );
});

test('G12: jobConfig holds only eligible targets and eligible fields, never excluded ones', async () => {
  const targets = [
    updateTargetOf(0, 'd1', [
      fieldOf('annotatedLocation', 'Room 1', 'Room 2'),
      fieldOf('notes', 'Same', 'Other', 'unchanged'),
    ]),
    updateTargetOf(
      1,
      'd2',
      [fieldOf('annotatedLocation', 'Room 1', 'Room 2', 'excluded')],
      { disposition: 'excluded', exclusionReason: 'removed' },
    ),
    updateTargetOf(2, 'd3', [fieldOf('notes', 'Same', 'Same', 'unchanged')], {
      disposition: 'unchanged',
    }),
  ];
  const { previews } = await seededPreview(targets, {
    changes: [{ field: 'annotatedLocation', mode: 'replace', value: 'Room 2' }],
  });
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(250),
    finish({
      outcome: 'created',
      receipt: receiptOf({ deviceCount: 1, updateCount: 1 }),
    }),
  ]);
  const jobStart = jobStartOf();
  await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf());

  const input = jobStart.calls.create[0].input;
  assert.deepEqual(input.data, {
    devices: [
      { d1: { annotatedLocation: { before: 'Room 1', requested: 'Room 2' } } },
    ],
  });
  const summaryValues = JSON.parse(
    database.calls.find((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ).values[4],
  );
  assert.equal(summaryValues.eligible, 1);
  assert.equal(summaryValues.conflicts, 0);
});

test('a status action creates the deviceStatus job with the frozen action', async () => {
  const { previews, store } = await seededPreview(
    [
      actionTargetOf(0, 'd1', 'ACTIVE'),
      actionTargetOf(1, 'd2', 'DISABLED'),
      actionTargetOf(2, 'd3', 'DEPROVISIONED', {
        disposition: 'excluded',
        exclusionReason: 'device-deprovisioned',
      }),
    ],
    { action: 'deprovision', deprovisionReason: RETIRING, changes: null },
  );
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(250),
    finish({ outcome: 'created', receipt: receiptOf({ updateCount: 2 }) }),
  ]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf({ typedPhrase: 'DEPROVISION' }));

  assert.deepEqual(result.receipt, receiptOf({ updateCount: 2 }));
  const beginCall = database.calls.find((call) =>
    call.text.includes('cc.begin_device_preview_confirm'),
  );
  assert.equal(beginCall.values[6], 'DEPROVISION');
  const input = jobStart.calls.create[0].input;
  assert.equal(input.type, 'deviceStatus');
  assert.equal(input.action, 'deprovision');
  assert.deepEqual(input.options, {
    action: 'deprovision',
    deprovisionReason: RETIRING,
    roundSize: 250,
  });
  assert.deepEqual(input.data, {
    devices: [
      { d1: { status: { before: 'ACTIVE' } } },
      { d2: { status: { before: 'DISABLED' } } },
    ],
  });
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.device_update_changes'),
    ),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.device_update_target_fields'),
    ),
    false,
  );
  const summaryValues = JSON.parse(
    database.calls.find((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ).values[4],
  );
  assert.equal(summaryValues.action, 'deprovision');
  assert.equal(summaryValues.eligible, 2);
  assert.equal(store.summaries.get(previewId).deprovisionReason, RETIRING);
});

test('a refused create rolls back every row and starts nothing', async () => {
  const { previews } = await seededPreview([
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'x')]),
  ]);
  const database = databaseOf([begin({ outcome: 'ready' }), settings()]);
  const refused = new Error('The job creation was refused.');
  const jobStart = jobStartOf({ create: refused });
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf()),
    (error) => {
      // `JobStart.create` owns the answer of a refusal (job-start.test.mjs).
      assert.equal(error, refused);
      return true;
    },
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_preview_confirm'),
    ),
    false,
  );
  assert.deepEqual(jobStart.calls.launch, []);
});

test('a failed finish rolls back the created row and starts no job', async () => {
  const { previews } = await seededPreview([
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'x')]),
  ]);
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(),
    finish({ outcome: 'preview-changed' }),
  ]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse()?.reason, 'preview-changed');
      return true;
    },
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(jobStart.calls.launch, []);
});

test('a failed launch answers 503 and leaves the committed job row', async () => {
  const { previews } = await seededPreview([
    updateTargetOf(0, 'd1', [fieldOf('notes', null, 'x')]),
  ]);
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const jobStart = jobStartOf({
    launch: new Error('orchestration-unavailable'),
  });
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf()),
    /orchestration-unavailable/,
  );
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(jobStart.calls.launch.length, 1);
});

test('a preview whose stored target holds no value answers nothing-to-update', async () => {
  const targets = [updateTargetOf(0, 'd1', [])];
  targets[0].disposition = 'eligible';
  const { previews } = await seededPreview(targets);
  const database = databaseOf([begin({ outcome: 'ready' }), settings()]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.equal(error.getResponse()?.reason, 'nothing-to-update');
      return true;
    },
  );
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(database.steps, ['begin', 'rollback']);
});

test('a command action creates the deviceCommand job with the frozen action', async () => {
  const { previews } = await seededPreview(
    [actionTargetOf(0, 'd1', 'ACTIVE'), actionTargetOf(1, 'd2', 'ACTIVE')],
    { action: 'powerwash', changes: null },
  );
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(100),
    finish({ outcome: 'created', receipt: receiptOf({ updateCount: 2 }) }),
  ]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf({ typedPhrase: 'POWERWASH' }));

  assert.deepEqual(result.receipt, receiptOf({ updateCount: 2 }));
  const input = jobStart.calls.create[0].input;
  assert.equal(input.type, 'deviceCommand');
  assert.equal(input.action, 'powerwash');
  assert.deepEqual(input.options, { action: 'powerwash', roundSize: 100 });
  assert.deepEqual(input.data, { devices: [{ d1: {} }, { d2: {} }] });
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.device_update_changes'),
    ),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.device_update_target_fields'),
    ),
    false,
  );
});

test('a preview store read failure answers 503 device-store-unavailable', async () => {
  const database = databaseOf([]);
  const broken = new DevicePreviewFiles({
    async writeSummary() {
      throw new Error('The store is unavailable.');
    },
    async writeJson() {
      throw new Error('The store is unavailable.');
    },
    async readSummary() {
      throw new Error('The store is unavailable.');
    },
    async readJson() {
      return null;
    },
  });
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStartOf(),
      broken,
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.equal(error.getResponse()?.reason, 'device-store-unavailable');
      return true;
    },
  );
  assert.deepEqual(database.steps, []);
});

test('the command type registers the poll workflow', async () => {
  const { JOB_WORKFLOWS } = await import('../../app/jobs/job-workflows.ts');
  assert.equal(JOB_WORKFLOWS.get('deviceCommand'), 'job_execution_poll');
  assert.equal(JOB_WORKFLOWS.get('deviceUpdate'), 'job_execution');
  assert.equal(JOB_WORKFLOWS.get('deviceStatus'), 'job_execution');
});

test('a null schedule is refused with 400 before any SQL call', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [{ field: 'notes', mode: 'replace', value: 'New note' }],
  });
  const database = databaseOf([]);
  const planner = plannerOf([]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      planner,
      storageOf(),
      jobStart,
      previews,
    ).confirm(requestOf({ schedule: null })),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
      return true;
    },
  );
  assert.deepEqual(database.steps, []);
  assert.deepEqual(planner.calls, []);
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(jobStart.calls.launch, []);
});

test('a schedule on a status action refuses 409 job-type-unschedulable before SQL', async () => {
  const { previews } = await seededPreview([actionTargetOf(0, 'd1')], {
    action: 'disable',
  });
  const database = databaseOf([]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(
      requestOf({
        schedule: {
          frequency: 'daily',
          runTime: '09:00',
          timeZone: 'America/New_York',
          startDate: '2026-12-01',
        },
      }),
    ),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), {
        error: 'job-type-unschedulable',
        type: 'deviceStatus',
        action: 'disable',
      });
      return true;
    },
  );
  assert.deepEqual(database.steps, []);
  assert.deepEqual(jobStart.calls.create, []);
});

test('a schedule on a non-Reboot command refuses 409 job-type-unschedulable before SQL', async () => {
  const { previews } = await seededPreview([actionTargetOf(0, 'd1')], {
    action: 'wipe-users',
  });
  const database = databaseOf([]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
      previews,
    ).confirm(
      requestOf({
        typedPhrase: 'WIPE USERS',
        schedule: {
          frequency: 'daily',
          runTime: '09:00',
          timeZone: 'America/New_York',
          startDate: '2026-12-01',
        },
      }),
    ),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), {
        error: 'job-type-unschedulable',
        type: 'deviceCommand',
        action: 'wipe-users',
      });
      return true;
    },
  );
  assert.deepEqual(database.steps, []);
});

test('a scheduled confirmation with a daily rule that names weekdays refuses 400 invalid-schedule before any SQL call', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [{ field: 'notes', mode: 'replace', value: 'New note' }],
  });
  const database = databaseOf([]);
  const planner = plannerOf([]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      planner,
      storageOf(),
      jobStart,
      previews,
    ).confirm(
      requestOf({
        schedule: {
          frequency: 'daily',
          weekdays: [1],
          runTime: '09:00',
          timeZone: 'America/New_York',
          startDate: '2026-12-01',
        },
      }),
    ),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
      return true;
    },
  );
  assert.deepEqual(database.steps, []);
  assert.deepEqual(database.calls, []);
  assert.deepEqual(planner.calls, []);
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(jobStart.calls.launch, []);
});

test('a run-now confirmation answers no schedule key', async () => {
  const { previews } = await seededPreview(updateSummary, {
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
      { field: 'notes', mode: 'replace', value: 'New note' },
    ],
  });
  let launched = 0;
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    settings(250),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const jobStart = jobStartOf();
  jobStart.launch = async () => {
    launched += 1;
  };
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
    previews,
  ).confirm(requestOf());
  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, receiptOf());
  assert.equal(Object.hasOwn(result.receipt, 'schedule'), false);
  assert.equal(launched, 1);
});

test('a repeated Reboot confirmation without a schedule key answers its stored schedule', async () => {
  const { previews } = await seededPreview([actionTargetOf(0, 'd1')], {
    action: 'reboot',
  });
  const storedReceipt = receiptOf({ displayId: 'CMD-004' });
  const database = databaseOf([
    begin({ outcome: 'existing', receipt: storedReceipt }),
  ]);
  const calls = [];
  const storedSchedule = {
    scheduleId: '77777777-7777-4777-8777-777777777777',
    displayId: 'SCH-009',
  };
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStartOf(),
    previews,
    {
      reads: {
        async readByJob(sessionArg, customerId, displayId) {
          calls.push({ session: sessionArg, customerId, displayId });
          return storedSchedule;
        },
      },
    },
  ).confirm(requestOf());
  assert.equal(result.existing, true);
  assert.deepEqual(result.receipt, {
    ...storedReceipt,
    schedule: storedSchedule,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].displayId, 'CMD-004');
  assert.equal(calls[0].customerId, customer);
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.create_job_schedule')),
    false,
  );
});
