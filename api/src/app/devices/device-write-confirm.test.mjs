import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DeviceWriteConfirm } from './device-write-confirm.ts';
import { JobStart } from '../jobs/job-start.ts';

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

/** A planner double that answers `plan` and records its options. */
const plannerOf = (staged, plan = { jobId, displayId: 'UPD-001' }) => {
  const calls = [];
  return {
    calls,
    async plan(_client, input, options) {
      calls.push({ input, options });
      const descriptor = stagedOf(calls.length);
      options.staged?.push(descriptor);
      return { ...plan, files: [descriptor] };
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
        jobId,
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
  'cc.begin_device_write_confirm',
  async () => [{ result }],
];
const finish = (result) => [
  'cc.finish_device_write_confirm',
  async () => [{ result }],
];
const preview = (action, over = {}) => [
  'FROM cc.device_update_previews',
  async () => [
    {
      action,
      action_version: 1,
      deprovision_reason: null,
      ...over,
    },
  ],
];
const settings = (googleBatchLimit = 250) => [
  'SELECT cc.job_settings',
  async () => [{ result: { googleBatchLimit } }],
];
const changes = (rows = []) => [
  'FROM cc.device_update_changes',
  async () => rows,
];
const targets = (rows) => [
  'FROM cc.device_update_preview_targets',
  async () => rows,
];
// The field query names both tables, so its route comes before the target route.
const fields = (rows) => [
  'FROM cc.device_update_target_fields',
  async () => rows,
];
const createJob = (result) => ['cc.create_job', async () => [{ result }]];
const link = () => [
  'cc.link_device_write_job',
  async () => [{ result: { outcome: 'linked' } }],
];

const createdRow = {
  jobId,
  displayId: 'UPD-001',
  batchSize: 500,
  createdAt: createdOn,
  batchConcurrency: 4,
};

/** One target of a stored preview. */
const targetOf = (ordinal, deviceId, over = {}) => ({
  ordinal,
  device_id: deviceId,
  org_unit_path: '/Schools/A',
  observed_value: 'ACTIVE',
  ...over,
});

test('an existing preview answers its receipt and plans nothing', async () => {
  const database = databaseOf([
    begin({
      outcome: 'existing',
      receipt: receiptOf({ displayId: 'UPD-007' }),
    }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storage,
    jobStart,
  ).confirm(requestOf());

  assert.deepEqual(result, {
    receipt: receiptOf({ displayId: 'UPD-007' }),
    existing: true,
  });
  assert.deepEqual(planner.calls, []);
  assert.deepEqual(storage.discarded, []);
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

test('an action outside the command family keeps the planner path and starts no job', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('wipe'),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storage,
    jobStart,
  ).confirm(requestOf());

  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, receiptOf());
  assert.match(database.calls[0].text, /cc\.begin_device_write_confirm/);
  assert.match(database.calls.at(-1).text, /cc\.finish_device_write_confirm/);
  assert.equal(planner.calls.length, 1);
  assert.equal(planner.calls[0].input.customerId, customer);
  assert.equal(planner.calls[0].input.previewId, previewId);
  assert.equal(planner.calls[0].input.confirmerId, actor);
  assert.equal(planner.calls[0].input.permissionVersion, 4);
  assert.match(
    planner.calls[0].input.correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(planner.calls[0].options.keepPreviewTargets, false);
  const finishCall = database.calls.at(-1);
  assert.deepEqual(finishCall.values.slice(0, 4), [
    actor,
    4,
    customer,
    previewId,
  ]);
  assert.equal(finishCall.values[4], jobId);
  assert.deepEqual(storage.discarded, []);
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

test('every begin refusal answers today status and reason without a plan', async () => {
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
      new DeviceWriteConfirm(database, planner, storage, jobStart).confirm(
        requestOf(),
      ),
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
        call.text.includes('cc.finish_device_write_confirm'),
      ),
      false,
    );
  }
});

test('a finish refusal rolls back and discards each staged file', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('wipe'),
    finish({ outcome: 'permission-changed' }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  await assert.rejects(
    new DeviceWriteConfirm(database, planner, storage, jobStartOf()).confirm(
      requestOf(),
    ),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse()?.reason, 'permission-changed');
      return true;
    },
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(storage.discarded, [stagedOf(1)]);
});

test('a planner failure discards the files that it staged before the throw', async () => {
  const database = databaseOf([begin({ outcome: 'ready' }), preview('wipe')]);
  const storage = storageOf();
  const planner = {
    async plan(_client, _input, options) {
      options.staged.push(stagedOf(1));
      options.staged.push(stagedOf(2));
      throw new Error('The artifact store is unavailable.');
    },
  };
  await assert.rejects(
    new DeviceWriteConfirm(database, planner, storage, jobStartOf()).confirm(
      requestOf(),
    ),
    /artifact store is unavailable/,
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(storage.discarded, [stagedOf(1), stagedOf(2)]);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_write_confirm'),
    ),
    false,
  );
});

test('confirmWithin keeps the preview targets when Execute asks it to', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('wipe'),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const confirmations = new DeviceWriteConfirm(
    database,
    planner,
    storage,
    jobStartOf(),
  );
  const staged = [];
  const result = await confirmations.confirmWithin(
    database.connection,
    requestOf({ typedPhrase: 'DEPROVISION' }),
    { staged, keepPreviewTargets: true },
  );

  assert.equal(result.existing, false);
  assert.equal(planner.calls[0].options.keepPreviewTargets, true);
  assert.equal(planner.calls[0].options.staged, staged);
  assert.equal(database.calls[0].values[5], 'DEPROVISION');
  assert.deepEqual(database.steps, []);
  assert.deepEqual(storage.discarded, []);
});

test('an update action creates the deviceUpdate job and launches it after the commit', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(100),
    changes([
      { field: 'annotatedLocation', mode: 'set', value: 'Room 12' },
      { field: 'notes', mode: 'set', value: 'New note' },
    ]),
    fields([
      {
        ordinal: 0,
        field: 'annotatedLocation',
        baseline_value: 'Room 11',
        requested_value: 'Room 12',
      },
      {
        ordinal: 1,
        field: 'notes',
        baseline_value: null,
        requested_value: 'New note',
      },
    ]),
    targets([targetOf(0, 'd1'), targetOf(1, 'd2')]),
    createJob(createdRow),
    link(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storageOf(),
    jobStart,
  ).confirm(requestOf());

  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, receiptOf());
  // The planner path does not run, so no manifest or batch file comes from it.
  assert.deepEqual(planner.calls, []);
  // The one create call runs inside the confirmation transaction.
  assert.equal(jobStart.calls.create.length, 1);
  const input = jobStart.calls.create[0].input;
  assert.equal(input.type, 'deviceUpdate');
  assert.equal(input.customerId, customer);
  assert.deepEqual(input.session.identity, { id: actor, permissionVersion: 4 });
  assert.deepEqual(input.options, {
    action: 'annotated-location',
    actionVersion: 1,
    changes: [
      { field: 'annotatedLocation', mode: 'set', value: 'Room 12' },
      { field: 'notes', mode: 'set', value: 'New note' },
    ],
    roundSize: 100,
  });
  assert.equal(input.targetCount, 2);
  assert.equal(input.action, 'annotated-location');
  assert.deepEqual(input.targetOrgUnitPaths, ['/Schools/A']);
  // The item order follows the target ordinal, and each item holds its before and requested
  // values (guard G13).
  assert.deepEqual(input.data, {
    devices: [
      {
        d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } },
      },
      { d2: { notes: { before: null, requested: 'New note' } } },
    ],
  });
  // The link names the preview and the created job, before the finish check.
  const linkCall = database.calls.find((call) =>
    call.text.includes('cc.link_device_write_job'),
  );
  assert.deepEqual(linkCall.values, [previewId, jobId]);
  assert.deepEqual(
    database.events.filter((name) => !name.includes('FROM')),
    [
      'cc.begin_device_write_confirm',
      'SELECT cc.job_settings',
      'cc.link_device_write_job',
      'cc.finish_device_write_confirm',
    ],
  );
  // The launch runs after the commit, once.
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(jobStart.calls.launch.length, 1);
  assert.equal(jobStart.calls.launch[0].input, input);
  assert.equal(jobStart.calls.launch[0].creation.jobId, jobId);
});

test('R4: a jobConfig above the cap is refused before the job row and the link', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([{ field: 'notes', mode: 'replace', value: 'New note' }]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'New note',
      },
    ]),
    targets([targetOf(0, 'd1')]),
  ]);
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
    ).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 413);
      assert.deepEqual(error.getResponse(), { reason: 'selection-too-large' });
      return true;
    },
  );
  // The refusal ran inside the transaction, before `cc.create_job` and the preview link.
  assert.deepEqual(jobStart.calls.create, []);
  assert.deepEqual(jobStart.calls.launch, []);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.create_job')),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.link_device_write_job'),
    ),
    false,
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
});

test('R4: a supported confirmation above 64 MiB passes the capacity check and commits', async () => {
  // The preview domain permits long field values. The confirmation now measures the jobConfig
  // with the production `JobStart` function and the shared contract cap, so a supported input that
  // the old 64 MiB writer refused reaches `cc.create_job` and the link (review round 1 R4). The
  // matching writer and worker-load regressions are the 65 MiB tests of `job-start.test.mjs` and
  // `job-steps.test.mjs`.
  const wide = 'x'.repeat(65 * 1024 * 1024);
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([{ field: 'notes', mode: 'set', value: wide }]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: wide,
      },
    ]),
    targets([targetOf(0, 'd1')]),
    link(),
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
  assert.equal(input.data.devices[0].d1.notes.requested, wide);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.link_device_write_job'),
    ),
    true,
  );
});

test('R4a: the exact stored bytes fit and one byte less refuses before the row', async () => {
  // Review round 2 R4a: the preflight must count the newline of the stored file. A confirmation
  // whose jobConfig fits at exactly the file size commits; one byte less refuses 413 before
  // `cc.create_job` and the preview link, so no unusable link stays behind.
  const location = await mkdtemp(join(tmpdir(), 'cc-confirm-cap-'));
  roots.push(location);
  const routes = () => [
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([{ field: 'notes', mode: 'set', value: 'New note' }]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'New note',
      },
    ]),
    targets([targetOf(0, 'd1')]),
    createJob({ ...createdRow, batchSize: 1000 }),
    link(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ];
  const serviceOf = (database, cap) => {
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
      confirm: new DeviceWriteConfirm(
        database,
        plannerOf([]),
        storageOf(),
        start,
      ),
    };
  };

  // The capture run measures the one input that the confirmation builds.
  const capture = serviceOf(databaseOf(routes()));
  await capture.confirm.confirm(requestOf());
  assert.equal(capture.inputs.length, 1);
  const bytes = capture.start.jobConfigBytes(
    capture.inputs[0],
    '1970-01-01T00:00:00.000Z',
  );

  // The file that the real store writes is exactly the measured size.
  const fitDatabase = databaseOf(routes());
  const fit = serviceOf(fitDatabase, bytes);
  const result = await fit.confirm.confirm(requestOf());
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

  // One byte less refuses inside the transaction, before the job row and the link.
  const shortDatabase = databaseOf(routes());
  const short = serviceOf(shortDatabase, bytes - 1);
  await assert.rejects(short.confirm.confirm(requestOf()), (error) => {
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
      call.text.includes('cc.link_device_write_job'),
    ),
    false,
  );
  assert.deepEqual(shortDatabase.steps, ['begin', 'rollback']);
});

test('R4c: the aggregate results bound refuses before the job row and the link', async () => {
  // Review round 3 R4c. The confirmation measures the aggregate results file together with the
  // jobConfig. An exact-fit results bound commits; one byte less refuses 413 inside the
  // transaction, before `cc.create_job` and the preview link.
  const routes = () => [
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([{ field: 'notes', mode: 'set', value: 'New note' }]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'New note',
      },
    ]),
    targets([targetOf(0, 'd1')]),
    createJob({ ...createdRow, batchSize: 1000 }),
    link(),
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

  // The capture run measures the bound that the confirmation computes for its one input.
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
  ).confirm(requestOf());
  assert.equal(measured.length, 1);
  const bound = measured[0];
  assert.ok(
    bound > production.jobConfigBytes(capture.calls.create[0].input, createdOn),
  );

  // The exact bound fits and commits the link.
  const fitDatabase = databaseOf(routes());
  const fit = startOf(fitDatabase, bound);
  const result = await new DeviceWriteConfirm(
    fitDatabase,
    plannerOf([]),
    storageOf(),
    fit,
  ).confirm(requestOf());
  assert.equal(result.existing, false);
  assert.equal(fit.calls.create.length, 1);
  assert.equal(
    fitDatabase.calls.some((call) =>
      call.text.includes('cc.link_device_write_job'),
    ),
    true,
  );

  // One byte less refuses before the job row and the link.
  const shortDatabase = databaseOf(routes());
  const short = startOf(shortDatabase, bound - 1);
  await assert.rejects(
    new DeviceWriteConfirm(
      shortDatabase,
      plannerOf([]),
      storageOf(),
      short,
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
      call.text.includes('cc.link_device_write_job'),
    ),
    false,
  );
  assert.deepEqual(shortDatabase.steps, ['begin', 'rollback']);
});

test('G13: a target without an eligible field is no item of the job', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([{ field: 'notes', mode: 'set', value: 'New note' }]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'New note',
      },
    ]),
    targets([targetOf(0, 'd1'), targetOf(1, 'd2')]),
    createJob(createdRow),
    link(),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const jobStart = jobStartOf();
  await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
  ).confirm(requestOf());
  const input = jobStart.calls.create[0].input;
  assert.equal(input.targetCount, 1);
  assert.deepEqual(input.data, {
    devices: [{ d1: { notes: { before: null, requested: 'New note' } } }],
  });
  // The read asks the database for eligible rows only: a target or field with another disposition
  // never reaches the jobConfig (guard G13).
  const targetRead = database.calls.find((call) =>
    call.text.includes('FROM cc.device_update_preview_targets t'),
  );
  assert.match(targetRead.text, /t\.disposition='eligible'/);
  const fieldRead = database.calls.find((call) =>
    call.text.includes('FROM cc.device_update_target_fields f'),
  );
  assert.match(fieldRead.text, /t\.disposition='eligible'/);
  assert.match(fieldRead.text, /f\.disposition='eligible'/);
});

test('a status action creates the deviceStatus job with the frozen action', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('deprovision', { deprovision_reason: 'Graduated' }),
    settings(250),
    targets([
      targetOf(0, 'd1', { observed_value: 'ACTIVE' }),
      targetOf(1, 'd2', { observed_value: 'DISABLED' }),
    ]),
    createJob(createdRow),
    link(),
    finish({ outcome: 'created', receipt: receiptOf({ updateCount: 2 }) }),
  ]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
  ).confirm(requestOf({ typedPhrase: 'DEPROVISION' }));

  assert.deepEqual(result.receipt, receiptOf({ updateCount: 2 }));
  const input = jobStart.calls.create[0].input;
  assert.equal(input.type, 'deviceStatus');
  assert.equal(input.action, 'deprovision');
  assert.deepEqual(input.options, {
    action: 'deprovision',
    deprovisionReason: 'Graduated',
    roundSize: 250,
  });
  assert.deepEqual(input.data, {
    devices: [
      { d1: { status: { before: 'ACTIVE' } } },
      { d2: { status: { before: 'DISABLED' } } },
    ],
  });
  // A status preview reads no field change and no target field.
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

test('a refused create rolls back every row and starts nothing', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'x',
      },
    ]),
    targets([targetOf(0, 'd1')]),
  ]);
  const refused = new Error('The job creation was refused.');
  const jobStart = jobStartOf({ create: refused });
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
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
      call.text.includes('cc.link_device_write_job'),
    ),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_write_confirm'),
    ),
    false,
  );
  assert.deepEqual(jobStart.calls.launch, []);
});

test('a failed finish rolls back the created row and starts no job', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'x',
      },
    ]),
    targets([targetOf(0, 'd1')]),
    createJob(createdRow),
    link(),
    finish({ outcome: 'preview-changed' }),
  ]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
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
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([]),
    fields([
      {
        ordinal: 0,
        field: 'notes',
        baseline_value: null,
        requested_value: 'x',
      },
    ]),
    targets([targetOf(0, 'd1')]),
    createJob(createdRow),
    link(),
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
    ).confirm(requestOf()),
    /orchestration-unavailable/,
  );
  // The confirmation committed first, so a repeat answers `existing` from the preview.
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(jobStart.calls.launch.length, 1);
});

test('a preview whose stored target holds no value answers nothing-to-update', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('annotated-location'),
    settings(),
    changes([]),
    fields([]),
    targets([targetOf(0, 'd1')]),
  ]);
  const jobStart = jobStartOf();
  await assert.rejects(
    new DeviceWriteConfirm(
      database,
      plannerOf([]),
      storageOf(),
      jobStart,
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
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    preview('powerwash'),
    settings(100),
    targets([
      targetOf(0, 'd1', { observed_value: 'ACTIVE' }),
      targetOf(1, 'd2', { observed_value: 'ACTIVE' }),
    ]),
    createJob(createdRow),
    link(),
    finish({ outcome: 'created', receipt: receiptOf({ updateCount: 2 }) }),
  ]);
  const jobStart = jobStartOf();
  const result = await new DeviceWriteConfirm(
    database,
    plannerOf([]),
    storageOf(),
    jobStart,
  ).confirm(requestOf({ typedPhrase: 'POWERWASH' }));

  assert.deepEqual(result.receipt, receiptOf({ updateCount: 2 }));
  const input = jobStart.calls.create[0].input;
  assert.equal(input.type, 'deviceCommand');
  assert.equal(input.action, 'powerwash');
  assert.deepEqual(input.options, { action: 'powerwash', roundSize: 100 });
  // A command item holds the device ID only: the command has no payload.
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

test('the command type registers the poll workflow', async () => {
  const { JOB_WORKFLOWS } = await import('../../app/jobs/job-workflows.ts');
  assert.equal(JOB_WORKFLOWS.get('deviceCommand'), 'job_execution_poll');
  assert.equal(JOB_WORKFLOWS.get('deviceUpdate'), 'job_execution');
  assert.equal(JOB_WORKFLOWS.get('deviceStatus'), 'job_execution');
});
