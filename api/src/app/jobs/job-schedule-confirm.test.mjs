import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { JobFileExistsError } from '@campus/job-files';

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

const { DeviceWriteConfirm } = await import(
  '../devices/device-write-confirm.ts'
);
const { DevicePreviewFiles, devicePreviewJobId } = await import(
  '../devices/device-preview-files.ts'
);
const { previewFreezeSummary } = await import('../devices/device-updates.ts');
const { JobStart } = await import('./job-start.ts');
const { JobSchedulesService } = await import('./job-schedules.ts');
const {
  assertScheduleAdmitted,
  confirmationAttemptJobId,
  resolveConfirmSchedule,
  validateConfirmSchedule,
  writeConfirmSchedule,
} = await import('./job-schedule-confirm.ts');

const actor = '11111111-1111-4111-8111-111111111111';
const customer = 'C0123456';
const previewId = '33333333-3333-4333-8333-333333333333';
const jobId = devicePreviewJobId(previewId);
const digest = 'a'.repeat(64);
const createdOn = '2026-12-12T10:00:00.000Z';

const requestSchedule = {
  frequency: 'daily',
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
};

const scheduleRow = {
  scheduleId: '11111111-1111-4111-8111-111111111111',
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  enabled: true,
  pausedReason: null,
  lastSkip: null,
  createdAt: '2026-12-12T10:00:00.000Z',
  changedAt: '2026-12-12T10:00:00.000Z',
};

const scheduleAnswer = (displayId) => ({
  ...scheduleRow,
  displayId: 'SCH-001',
  nextRunAt: '2026-12-13T14:00:00.000Z',
  system: false,
  status: 'active',
  job: {
    displayId,
    action: 'update-device-annotations',
    entityType: 'device',
    targetCount: 2,
  },
  createdBy: { id: actor, displayName: 'Grace Hopper' },
  changedBy: null,
  pausedBy: null,
  pausedAt: null,
  lastRun: null,
});

const receiptOf = (overrides = {}) => ({
  jobId,
  displayId: 'UPD-001',
  status: 'accepted',
  deviceCount: 2,
  updateCount: 2,
  ...overrides,
});

const fieldOf = (field, baselineValue, requestedValue) => ({
  field,
  baselineValue,
  requestedValue,
  disposition: 'eligible',
});

const updateTargetOf = (ordinal, deviceId, fields) => ({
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
});

const updateSummary = [
  updateTargetOf(0, 'd1', [fieldOf('annotatedLocation', 'Room 11', 'Room 12')]),
  updateTargetOf(1, 'd2', [fieldOf('notes', null, 'New note')]),
];

const changes = [
  { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
  { field: 'notes', mode: 'replace', value: 'New note' },
];

function memoryPreviewStore() {
  const summaries = new Map();
  const targets = new Map();
  const keyOf = (id, ordinal) => `${id}/${ordinal}`;
  return {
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

const rebootTargets = [
  {
    ordinal: 0,
    deviceId: 'd1',
    serialNumber: 'SN-d1',
    orgUnitPath: '/Schools/A',
    observedStatus: 'ACTIVE',
    observedAt: '2026-12-12T09:00:00.000Z',
    disposition: 'eligible',
    exclusionReason: null,
  },
];

async function seededPreview(options = {}) {
  const previews = new DevicePreviewFiles(memoryPreviewStore());
  const action = options.action ?? 'annotated-location';
  const targets =
    options.targets ??
    (action === 'annotated-location' ? updateSummary : rebootTargets);
  const summary = previewFreezeSummary({
    action,
    actionVersion: action === 'annotated-location' ? 3 : 1,
    deprovisionReason: null,
    changes: action === 'annotated-location' ? changes : null,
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
  });
  await previews.write(previewId, targets, summary);
  return previews;
}

/** One fake database with ordered statements and commit-fault support. */
function databaseOf(routes, order, state = {}) {
  const calls = [];
  const steps = [];
  const query = async (text, values = []) => {
    calls.push({ text, values });
    for (const [fragment, answer] of routes) {
      if (!text.includes(fragment)) continue;
      order?.push(`query:${fragment}`);
      return {
        rows:
          typeof answer === 'function' ? await answer(values, text) : answer,
      };
    }
    throw new Error(`Unexpected statement: ${text}`);
  };
  return {
    calls,
    steps,
    state,
    connection: { query },
    async transaction(run) {
      steps.push('begin');
      order?.push('begin');
      try {
        const value = await run({ query });
        if (state.commitError) {
          const error = state.commitError;
          state.commitError = undefined;
          order?.push('commit-failed');
          throw error;
        }
        steps.push('commit');
        order?.push('commit');
        return value;
      } catch (error) {
        steps.push('rollback');
        order?.push('rollback');
        throw error;
      }
    },
  };
}

function previewRoutes(overrides = {}) {
  const created = overrides.created ?? {
    jobId,
    displayId: 'UPD-001',
    batchSize: 500,
    createdAt: createdOn,
    batchConcurrency: 4,
  };
  const receipt = overrides.receipt ?? receiptOf();
  const schedule = overrides.schedule ?? {
    jobId,
    correlationId: '55555555-5555-4555-8555-555555555555',
    schedule: scheduleRow,
    settings: { batchConcurrency: 4 },
  };
  return [
    ['pg_advisory_xact_lock', [{ result: null }]],
    [
      'FROM cc.jobs',
      () => (overrides.committedJobs ?? []).map((id) => ({ job_id: id })),
    ],
    ['SET LOCAL idle_in_transaction_session_timeout = 0', [{ result: null }]],
    [
      'cc.begin_device_preview_confirm',
      [{ result: overrides.begin ?? { outcome: 'ready' } }],
    ],
    ['SELECT cc.job_settings', [{ result: { googleBatchLimit: 100 } }]],
    [
      'SELECT cc.create_job(',
      (values) => [{ result: { ...created, jobId: values[3] } }],
    ],
    [
      'cc.finish_device_preview_confirm',
      (values) => [
        {
          result: overrides.finish ?? {
            outcome: 'created',
            receipt: { ...receipt, jobId: values[3] },
          },
        },
      ],
    ],
    ['cc.create_job_schedule', [{ result: schedule }]],
    ['cc.lock_job_schedule_flow', [{ result: null }]],
  ];
}

function orchestrationOf(order, options = {}) {
  const calls = [];
  const record = (name, ...args) => {
    calls.push({ name, args });
    order?.push(`orchestration:${name}`);
  };
  return {
    calls,
    async deployJobFlows(limit) {
      record('deployJobFlows', limit);
      if (options.failAt === 'deployJobFlows')
        throw new Error('Kestra refused the upload.');
      return [];
    },
    async putScheduleFlow(id, document) {
      record('putScheduleFlow', id, document);
      if (options.failAt === 'putScheduleFlow')
        throw new Error('Kestra refused the upload.');
    },
    async deleteScheduleFlow(id) {
      record('deleteScheduleFlow', id);
    },
    async scheduleFlowMatches() {
      record('scheduleFlowMatches');
      return options.matches ?? true;
    },
    async startJobExecution() {
      record('startJobExecution');
      return 'execution-1';
    },
  };
}

function jobStartOf({ database, orchestration, store, order }) {
  return new JobStart({
    database,
    orchestration,
    location: '/tmp/fake-jobs',
    workflows: new Map([
      ['deviceUpdate', 'job_execution'],
      ['deviceStatus', 'job_execution'],
      ['deviceCommand', 'job_execution_poll'],
    ]),
    store: async () => store,
  });
}

function spyStore(order, options = {}) {
  const written = [];
  const files = new Map();
  return {
    written,
    async writeJson(path, value, maxBytes) {
      order?.push('writeConfig');
      if (options.failWrite) throw new Error('disk full');
      if (files.has(path)) throw new JobFileExistsError();
      files.set(path, value);
      written.push({ path, value, maxBytes });
      return { path, sizeBytes: 1, sha256: 'b'.repeat(64) };
    },
    async write() {
      throw new Error('The store writes only jobConfig here.');
    },
    async openRead() {
      throw new Error('The test opens no file.');
    },
    async readJson(path) {
      if (!files.has(path)) throw new Error('The test reads a missing file.');
      return files.get(path);
    },
    async exists(path) {
      return files.has(path);
    },
  };
}

function fakeReads(answerFor = scheduleAnswer) {
  const calls = [];
  return {
    calls,
    async readByJob(session, customerId, displayId) {
      calls.push({ session, customerId, displayId });
      return answerFor(displayId);
    },
  };
}

function captureError(fn) {
  return fn().then(
    () => {
      throw new Error('Expected a refusal.');
    },
    (error) => error,
  );
}

test('validateConfirmSchedule refuses null and a daily body with weekdays before any SQL', () => {
  assert.equal(validateConfirmSchedule(undefined), undefined);
  assert.equal(validateConfirmSchedule(requestSchedule).frequency, 'daily');
  for (const bad of [null, { ...requestSchedule, weekdays: [1] }]) {
    assert.throws(
      () => validateConfirmSchedule(bad),
      (error) => {
        assert.equal(error.getStatus(), 400);
        assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
        return true;
      },
    );
  }
});

test('resolveConfirmSchedule takes the effective customer zone and refuses an invalid saved zone', async () => {
  const clientOf = (zone) => ({
    async query() {
      return { rows: [{ result: zone }] };
    },
  });
  const resolved = await resolveConfirmSchedule(
    clientOf('America/Chicago'),
    { id: actor, permissionVersion: 4 },
    { ...requestSchedule, timeZone: undefined },
  );
  assert.equal(resolved.timeZone, 'America/Chicago');
  const error = await captureError(() =>
    resolveConfirmSchedule(
      clientOf('Not/AZone'),
      { id: actor, permissionVersion: 4 },
      { ...requestSchedule, timeZone: undefined },
    ),
  );
  assert.equal(error.getStatus(), 400);
  assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
});

test('assertScheduleAdmitted admits update, reboot, and export and refuses status and other commands', () => {
  for (const [type, action] of [
    ['deviceUpdate', 'annotated-location'],
    ['deviceCommand', 'reboot'],
    ['deviceExport', null],
  ])
    assert.doesNotThrow(() => assertScheduleAdmitted(type, action));
  for (const [type, action, expectedAction] of [
    ['deviceStatus', 'disable', 'disable'],
    ['deviceStatus', 'reenable', 'reenable'],
    ['deviceStatus', 'deprovision', 'deprovision'],
    ['deviceCommand', 'wipe-users', 'wipe-users'],
    ['deviceCommand', 'powerwash', 'powerwash'],
  ]) {
    assert.throws(
      () => assertScheduleAdmitted(type, action),
      (error) => {
        assert.equal(error.getStatus(), 409);
        assert.deepEqual(error.getResponse(), {
          error: 'job-type-unschedulable',
          type,
          action: expectedAction,
        });
        return true;
      },
    );
  }
});

test('writeConfirmSchedule runs the schedule insert, jobConfig write, both job flows, then the schedule flow on the caller client', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const creation = {
    jobId,
    displayId: 'UPD-001',
    batchSize: 500,
    createdAt: createdOn,
    batchConcurrency: 4,
  };
  const input = {
    session: { identity: { id: actor, permissionVersion: 4 } },
    jobId,
    customerId: customer,
    type: 'deviceUpdate',
    options: {
      action: 'annotated-location',
      actionVersion: 3,
      changes,
      roundSize: 100,
    },
    data: {
      devices: [
        {
          d1: {
            annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
          },
        },
      ],
    },
    targetCount: 1,
    action: 'annotated-location',
    targetOrgUnitPaths: ['/Schools/A'],
    correlationId: '66666666-6666-4666-8666-666666666666',
  };
  const written = await writeConfirmSchedule(
    { schedules, jobStart },
    database.connection,
    creation,
    input,
    { ...requestSchedule, timeZone: 'America/New_York' },
  );
  assert.deepEqual(order, [
    'query:SET LOCAL idle_in_transaction_session_timeout = 0',
    'query:cc.create_job_schedule',
    'writeConfig',
    'orchestration:deployJobFlows',
    'orchestration:putScheduleFlow',
  ]);
  assert.equal(written.scheduleId, scheduleRow.scheduleId);
  assert.equal(written.uploaded.id, `schedule-${scheduleRow.scheduleId}`);
  assert.equal(store.written.length, 1);
  assert.equal(store.written[0].value.jobId, jobId);
  assert.equal(store.written[0].value.createdBy, actor);
  const scheduleCall = database.calls.find((call) =>
    call.text.includes('cc.create_job_schedule'),
  );
  assert.equal(
    scheduleCall.values[0],
    actor,
    'The creator is the confirming person.',
  );
  assert.equal(scheduleCall.values[2], customer);
  assert.equal(scheduleCall.values[3], 'UPD-001');
  const deploy = orchestration.calls.find(
    (call) => call.name === 'deployJobFlows',
  );
  assert.deepEqual(deploy.args, [4]);
  const put = orchestration.calls.find(
    (call) => call.name === 'putScheduleFlow',
  );
  assert.equal(put.args[0], `schedule-${scheduleRow.scheduleId}`);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'startJobExecution'),
    false,
  );
});

test('a scheduled update confirmation creates one job and one schedule, writes jobConfig, uploads three flows, starts no execution, and answers its schedule', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const reads = fakeReads();
  const previews = await seededPreview();
  const result = await new DeviceWriteConfirm(
    database,
    {
      async planImport() {
        throw new Error('No plan.');
      },
      async plan() {
        throw new Error('No plan.');
      },
    },
    {
      async discardStaged() {
        return true;
      },
    },
    jobStart,
    previews,
    { schedule: { schedules, jobStart }, reads },
  ).confirm({
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
    schedule: requestSchedule,
  });

  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, {
    ...receiptOf(),
    schedule: scheduleAnswer('UPD-001'),
  });
  assert.equal(reads.calls.length, 1);
  assert.equal(reads.calls[0].displayId, 'UPD-001');
  assert.equal(reads.calls[0].session.identity.id, actor);
  assert.deepEqual(order, [
    'begin',
    'query:pg_advisory_xact_lock',
    'query:FROM cc.jobs',
    'query:cc.begin_device_preview_confirm',
    'query:SELECT cc.job_settings',
    'query:SELECT cc.create_job(',
    'query:cc.finish_device_preview_confirm',
    'query:SET LOCAL idle_in_transaction_session_timeout = 0',
    'query:cc.create_job_schedule',
    'writeConfig',
    'orchestration:deployJobFlows',
    'orchestration:putScheduleFlow',
    'commit',
  ]);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'startJobExecution'),
    false,
    'The scheduled confirmation starts no Kestra execution.',
  );
  assert.equal(
    database.calls.some(
      (call) =>
        call.text.includes('cc.job_executions') ||
        call.text.includes('cc.start_job_execution'),
    ),
    false,
  );
  assert.equal(store.written.length, 1);
  assert.equal(store.written[0].value.jobId, jobId);
  assert.equal(store.written[0].value.createdBy, actor);
  const jobCall = database.calls.find((call) =>
    call.text.includes('cc.create_job('),
  );
  assert.equal(
    jobCall.values[0],
    actor,
    'The requester is the confirming person.',
  );
  assert.equal(jobCall.values[2], customer);
  const scheduleCall = database.calls.find((call) =>
    call.text.includes('cc.create_job_schedule'),
  );
  assert.equal(
    scheduleCall.values[0],
    actor,
    'The schedule creator is the confirming person.',
  );
  assert.equal(scheduleCall.values[2], customer);
  assert.equal(scheduleCall.values[3], 'UPD-001');
  assert.equal(scheduleCall.values[12], 'America/New_York');
});

test('a scheduled confirmation without timeZone stores the customer effective zone', async () => {
  const order = [];
  const routes = previewRoutes();
  routes.splice(1, 0, [
    'cc.job_schedule_time_zone',
    [{ result: 'America/Chicago' }],
  ]);
  const database = databaseOf(routes, order);
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const { timeZone: _omitted, ...withoutZone } = requestSchedule;
  await new DeviceWriteConfirm(
    database,
    {
      async planImport() {
        throw new Error('No plan.');
      },
      async plan() {
        throw new Error('No plan.');
      },
    },
    {
      async discardStaged() {
        return true;
      },
    },
    jobStart,
    previews,
    { schedule: { schedules, jobStart }, reads: fakeReads() },
  ).confirm({
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
    schedule: withoutZone,
  });
  const scheduleCall = database.calls.find((call) =>
    call.text.includes('cc.create_job_schedule'),
  );
  assert.equal(scheduleCall.values[12], 'America/Chicago');
});

test('a Kestra fault during a scheduled confirmation answers 503 orchestration-unavailable and rolls everything back', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestration = orchestrationOf(order, { failAt: 'putScheduleFlow' });
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const error = await captureError(() =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm({
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previewId,
      manifestDigest: digest,
      typedPhrase: null,
      schedule: requestSchedule,
    }),
  );
  assert.equal(error.getStatus(), 503);
  assert.deepEqual(error.getResponse(), { error: 'orchestration-unavailable' });
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'startJobExecution'),
    false,
  );
  assert.equal(
    orchestration.calls.some((call) => call.name === 'deleteScheduleFlow'),
    false,
  );
  // The jobConfig file of the rolled-back ID is kept; all rows rolled back.
  assert.equal(store.written.length, 1);
  assert.equal(store.written[0].value.jobId, jobId);
});

test('a jobConfig file fault during a scheduled confirmation answers 503 job-store-unavailable and uploads no flow', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestration = orchestrationOf(order);
  const store = spyStore(order, { failWrite: true });
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const error = await captureError(() =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm({
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previewId,
      manifestDigest: digest,
      typedPhrase: null,
      schedule: requestSchedule,
    }),
  );
  assert.equal(error.getStatus(), 503);
  assert.deepEqual(error.getResponse(), { reason: 'job-store-unavailable' });
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'deployJobFlows'),
    false,
  );
  const scheduleCall = database.calls.find((call) =>
    call.text.includes('cc.create_job_schedule'),
  );
  assert.ok(
    scheduleCall,
    'The schedule insert ran before the jobConfig write.',
  );
});

test('a commit fault after a scheduled upload deletes the schedule flow once and answers 503', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order, {
    commitError: new Error('commit failed'),
  });
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const error = await captureError(() =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm({
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previewId,
      manifestDigest: digest,
      typedPhrase: null,
      schedule: requestSchedule,
    }),
  );
  assert.equal(error.getStatus(), 503);
  assert.deepEqual(error.getResponse(), {
    error: 'schedule-store-unavailable',
  });
  assert.deepEqual(
    orchestration.calls.map((call) => call.name),
    [
      'deployJobFlows',
      'putScheduleFlow',
      'scheduleFlowMatches',
      'scheduleFlowMatches',
      'deleteScheduleFlow',
    ],
  );
  assert.equal(
    orchestration.calls.filter((call) => call.name === 'deleteScheduleFlow')
      .length,
    1,
  );
  assert.deepEqual(database.steps, ['begin', 'rollback', 'begin', 'commit']);
});

test('after a Kestra fault the same scheduled confirmation identity creates a new job ID, writes its matching jobConfig, and keeps the former file', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestrationOptions = { failAt: 'putScheduleFlow' };
  const orchestration = orchestrationOf(order, orchestrationOptions);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const confirm = () =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm({
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previewId,
      manifestDigest: digest,
      typedPhrase: null,
      schedule: requestSchedule,
    });
  const first = await captureError(confirm);
  assert.equal(first.getStatus(), 503);
  assert.deepEqual(first.getResponse(), { error: 'orchestration-unavailable' });
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.equal(
    store.written.length,
    1,
    'The rolled-back job ID keeps its one jobConfig file.',
  );
  assert.equal(store.written[0].value.jobId, jobId);
  const firstCorrelation = store.written[0].value.correlationId;
  orchestrationOptions.failAt = undefined;
  const second = await confirm();
  const committedId = second.receipt.jobId;
  assert.equal(second.existing, false);
  assert.notEqual(
    committedId,
    jobId,
    'The retry creates a new job ID and leaves the former file as an orphan.',
  );
  assert.deepEqual(second.receipt.schedule, scheduleAnswer('UPD-001'));
  assert.deepEqual(database.steps, [
    'begin',
    'rollback',
    'begin',
    'rollback',
    'begin',
    'commit',
  ]);
  assert.equal(store.written.length, 2);
  assert.equal(store.written[0].path, `${jobId}/jobConfig.json`);
  assert.equal(store.written[1].path, `${committedId}/jobConfig.json`);
  assert.equal(await store.exists(`${jobId}/jobConfig.json`), true);
  const createCalls = database.calls.filter((call) =>
    call.text.includes('SELECT cc.create_job('),
  );
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[0].values[3], jobId);
  assert.equal(createCalls[1].values[3], committedId);
  const config = store.written[1].value;
  assert.equal(config.jobId, committedId);
  assert.equal(config.customerId, customer);
  assert.equal(config.createdBy, createCalls[1].values[0]);
  assert.equal(config.correlationId, createCalls[1].values[8]);
  assert.notEqual(config.correlationId, firstCorrelation);
  assert.deepEqual(config.data.devices, [
    {
      d1: {
        annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
      },
    },
    { d2: { notes: { before: null, requested: 'New note' } } },
  ]);
  assert.deepEqual(
    store.written[0].value.data.devices,
    config.data.devices,
    'The orphan file keeps the rolled-back job targets.',
  );
  assert.equal(
    orchestration.calls.filter((call) => call.name === 'putScheduleFlow')
      .length,
    2,
  );
  assert.equal(
    orchestration.calls.some((call) => call.name === 'startJobExecution'),
    false,
  );
});

test('a scheduled Reboot confirmation retry after a Kestra fault uses a new job ID and writes its matching jobConfig', async () => {
  const order = [];
  const database = databaseOf(previewRoutes(), order);
  const orchestrationOptions = { failAt: 'putScheduleFlow' };
  const orchestration = orchestrationOf(order, orchestrationOptions);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview({ action: 'reboot' });
  const request = {
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
    schedule: requestSchedule,
  };
  const confirm = () =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm(request);
  const first = await captureError(confirm);
  assert.equal(first.getStatus(), 503);
  assert.deepEqual(first.getResponse(), { error: 'orchestration-unavailable' });
  assert.equal(store.written.length, 1);
  assert.equal(store.written[0].value.type, 'deviceCommand');
  assert.equal(store.written[0].value.options.action, 'reboot');
  assert.deepEqual(store.written[0].value.data.devices, [{ d1: {} }]);
  orchestrationOptions.failAt = undefined;
  const second = await confirm();
  const committedId = second.receipt.jobId;
  assert.equal(second.existing, false);
  assert.notEqual(committedId, jobId);
  assert.deepEqual(second.receipt.schedule, scheduleAnswer('UPD-001'));
  assert.deepEqual(database.steps, [
    'begin',
    'rollback',
    'begin',
    'rollback',
    'begin',
    'commit',
  ]);
  const createCalls = database.calls.filter((call) =>
    call.text.includes('SELECT cc.create_job('),
  );
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[0].values[3], jobId);
  assert.equal(createCalls[1].values[3], committedId);
  assert.equal(createCalls[1].values[4], 'deviceCommand');
  assert.equal(createCalls[1].values[10], 'reboot');
  assert.equal(store.written.length, 2);
  const config = store.written[1].value;
  assert.equal(store.written[1].path, `${committedId}/jobConfig.json`);
  assert.equal(config.jobId, committedId);
  assert.equal(config.createdBy, createCalls[1].values[0]);
  assert.equal(config.correlationId, createCalls[1].values[8]);
  assert.equal(config.type, 'deviceCommand');
  assert.equal(config.options.action, 'reboot');
  assert.deepEqual(config.data.devices, [{ d1: {} }]);
  assert.equal(await store.exists(`${jobId}/jobConfig.json`), true);
});

test('a schedule SQL refusal in a scheduled confirmation maps to its 409 refusal and rolls back', async () => {
  const order = [];
  const routes = previewRoutes().map(([fragment, answer]) =>
    fragment === 'cc.create_job_schedule'
      ? [
          fragment,
          () => {
            throw Object.assign(new Error('The schedule insert refused.'), {
              code: '22023',
              detail: 'job-type-unschedulable|deviceCommand|wipe-users',
            });
          },
        ]
      : [fragment, answer],
  );
  const database = databaseOf(routes, order);
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const schedules = new JobSchedulesService(
    { deployment: { phase: 3 } },
    database,
    undefined,
    orchestration,
  );
  const previews = await seededPreview();
  const error = await captureError(() =>
    new DeviceWriteConfirm(
      database,
      {
        async planImport() {
          throw new Error('No plan.');
        },
        async plan() {
          throw new Error('No plan.');
        },
      },
      {
        async discardStaged() {
          return true;
        },
      },
      jobStart,
      previews,
      { schedule: { schedules, jobStart }, reads: fakeReads() },
    ).confirm({
      actorId: actor,
      permissionVersion: 4,
      customerId: customer,
      previewId,
      manifestDigest: digest,
      typedPhrase: null,
      schedule: requestSchedule,
    }),
  );
  assert.equal(error.getStatus(), 409);
  assert.deepEqual(error.getResponse(), {
    error: 'job-type-unschedulable',
    type: 'deviceCommand',
    action: 'wipe-users',
  });
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'deployJobFlows'),
    false,
  );
  assert.equal(store.written.length, 0);
});

test('a repeated scheduled confirmation answers the stored job and schedule, writes no second schedule, and uploads no flow', async () => {
  const order = [];
  const existingReceipt = receiptOf({ displayId: 'UPD-007' });
  const database = databaseOf(
    previewRoutes({
      begin: { outcome: 'existing', receipt: existingReceipt },
    }),
    order,
  );
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  let created = 0;
  const schedules = {
    async createOnClient() {
      created += 1;
      throw new Error('A repeat creates no schedule.');
    },
    async discardUploaded() {
      throw new Error('A repeat discards no flow.');
    },
    translate(error) {
      throw error;
    },
  };
  const reads = fakeReads((displayId) => scheduleAnswer(displayId));
  const previews = await seededPreview();
  const result = await new DeviceWriteConfirm(
    database,
    {
      async planImport() {
        throw new Error('No plan.');
      },
      async plan() {
        throw new Error('No plan.');
      },
    },
    {
      async discardStaged() {
        return true;
      },
    },
    jobStart,
    previews,
    { schedule: { schedules, jobStart }, reads },
  ).confirm({
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
    schedule: requestSchedule,
  });
  assert.equal(result.existing, true);
  assert.deepEqual(result.receipt, {
    ...existingReceipt,
    schedule: scheduleAnswer('UPD-007'),
  });
  assert.equal(created, 0);
  assert.equal(store.written.length, 0);
  assert.deepEqual(orchestration.calls, []);
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.create_job_schedule'),
    ).length,
    0,
  );
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

test('a repeated scheduled update confirmation without a schedule key answers its stored schedule', async () => {
  const order = [];
  const existingReceipt = receiptOf({ displayId: 'UPD-007' });
  const database = databaseOf(
    previewRoutes({
      begin: { outcome: 'existing', receipt: existingReceipt },
    }),
    order,
  );
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  let created = 0;
  const schedules = {
    async createOnClient() {
      created += 1;
      throw new Error('A repeat creates no schedule.');
    },
    async discardUploaded() {
      throw new Error('A repeat discards no flow.');
    },
    translate(error) {
      throw error;
    },
  };
  const reads = fakeReads((displayId) => scheduleAnswer(displayId));
  const previews = await seededPreview();
  const result = await new DeviceWriteConfirm(
    database,
    {
      async planImport() {
        throw new Error('No plan.');
      },
      async plan() {
        throw new Error('No plan.');
      },
    },
    {
      async discardStaged() {
        return true;
      },
    },
    jobStart,
    previews,
    { schedule: { schedules, jobStart }, reads },
  ).confirm({
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
  });
  assert.equal(result.existing, true);
  assert.deepEqual(result.receipt, {
    ...existingReceipt,
    schedule: scheduleAnswer('UPD-007'),
  });
  assert.equal(reads.calls.length, 1);
  assert.equal(reads.calls[0].displayId, 'UPD-007');
  assert.equal(created, 0);
  assert.equal(store.written.length, 0);
  assert.deepEqual(orchestration.calls, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.create_job_schedule')),
    false,
  );
});

test('a repeated run-now confirmation without a schedule answers no schedule key', async () => {
  const order = [];
  const existingReceipt = receiptOf({ displayId: 'UPD-008' });
  const database = databaseOf(
    previewRoutes({
      begin: { outcome: 'existing', receipt: existingReceipt },
    }),
    order,
  );
  const orchestration = orchestrationOf(order);
  const store = spyStore(order);
  const jobStart = jobStartOf({ database, orchestration, store, order });
  const reads = fakeReads(() => null);
  const previews = await seededPreview();
  const result = await new DeviceWriteConfirm(
    database,
    {
      async planImport() {
        throw new Error('No plan.');
      },
      async plan() {
        throw new Error('No plan.');
      },
    },
    {
      async discardStaged() {
        return true;
      },
    },
    jobStart,
    previews,
    { reads },
  ).confirm({
    actorId: actor,
    permissionVersion: 4,
    customerId: customer,
    previewId,
    manifestDigest: digest,
    typedPhrase: null,
  });
  assert.equal(result.existing, true);
  assert.deepEqual(result.receipt, existingReceipt);
  assert.equal('schedule' in result.receipt, false);
  assert.equal(reads.calls.length, 1);
  assert.equal(reads.calls[0].displayId, 'UPD-008');
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

for (const action of ['annotated-location', 'reboot']) {
  test(`a committed fresh-ID ${action} confirmation recovers before preview expiry, with or without the schedule key`, async () => {
    const committedId = confirmationAttemptJobId(jobId, 1);
    for (const withSchedule of [true, false]) {
      const order = [];
      const existingReceipt = receiptOf({ displayId: 'UPD-009' });
      const routes = previewRoutes({ committedJobs: [committedId] }).map(
        ([fragment, answer]) =>
          fragment === 'cc.begin_device_preview_confirm'
            ? [
                fragment,
                (values) => [
                  {
                    result:
                      values[3] === committedId
                        ? { outcome: 'existing', receipt: existingReceipt }
                        : {
                            outcome: 'preview-expired',
                            expiresAt: '2026-12-12T10:10:00.000Z',
                          },
                  },
                ],
              ]
            : [fragment, answer],
      );
      const database = databaseOf(routes, order);
      const orchestration = orchestrationOf(order);
      const store = spyStore(order);
      const jobStart = jobStartOf({ database, orchestration, store, order });
      let created = 0;
      const schedules = {
        async createOnClient() {
          created += 1;
          throw new Error('A repeat creates no schedule.');
        },
        async discardUploaded() {
          throw new Error('A repeat discards no flow.');
        },
        translate(error) {
          throw error;
        },
      };
      const reads = fakeReads((displayId) => scheduleAnswer(displayId));
      const previews = await seededPreview({ action });
      const result = await new DeviceWriteConfirm(
        database,
        {
          async planImport() {
            throw new Error('No plan.');
          },
          async plan() {
            throw new Error('No plan.');
          },
        },
        {
          async discardStaged() {
            return true;
          },
        },
        jobStart,
        previews,
        { schedule: { schedules, jobStart }, reads },
      ).confirm({
        actorId: actor,
        permissionVersion: 4,
        customerId: customer,
        previewId,
        manifestDigest: digest,
        typedPhrase: null,
        ...(withSchedule ? { schedule: requestSchedule } : {}),
      });
      assert.equal(result.existing, true);
      assert.deepEqual(result.receipt, {
        ...existingReceipt,
        schedule: scheduleAnswer('UPD-009'),
      });
      assert.equal(created, 0);
      assert.equal(store.written.length, 0);
      const beginCall = database.calls.find((call) =>
        call.text.includes('cc.begin_device_preview_confirm'),
      );
      assert.equal(
        beginCall.values[3],
        committedId,
        'The committed candidate is passed to the begin check before preview expiry.',
      );
      assert.equal(
        database.calls.some((call) =>
          call.text.includes('SELECT cc.create_job('),
        ),
        false,
      );
      assert.deepEqual(database.steps, ['begin', 'commit']);
      assert.equal(reads.calls.length, 1);
      assert.equal(reads.calls[0].displayId, 'UPD-009');
    }
  });
}
