import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import esbuild from 'esbuild';
import { ServiceUnavailableException } from '@nestjs/common';
import { JOB_RESULT_FILE_LIMITS } from '@campus/application-contracts';
import {
  JobFileNotFoundError,
  batchResultsPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
} from '@campus/job-files';

/**
 * Execute of one import plan (slice 9c, design sections 4.6, 5.3, 5.5, 5.6, 6.2, 7.2, 8, 8.1, 10).
 * The suite runs the real `DeviceImportExecute` against a fake database, a fake `JobStart`, and an
 * in-memory job file store, so it checks the SQL it calls, the files it reads, and the answer it
 * builds.
 */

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

const { DeviceImportExecute, importApplyResultsUpperBound } = await import(
  './device-import-execute.ts'
);
const { DefiniteOrchestrationUnavailable } = await import(
  '../jobs/job-start.ts'
);

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const jobId = '44444444-4444-4444-8444-444444444444';
const executionId = '22222222-2222-4222-8222-222222222222';
const planId = '66666666-6666-4666-8666-666666666666';
const applyJobId = '77777777-7777-4777-8777-777777777777';
const applyExecutionId = '88888888-8888-4888-8888-888888888888';
const HOUR = 60 * 60 * 1000;
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs);
const observedAt = at(-HOUR).toISOString();

const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 7,
    grants: [],
    preferences: {},
  },
  expiresAt: at(HOUR).toISOString(),
  csrfToken: 'a'.repeat(64),
};
const connected = { customerId: customer, generation: 3 };

const outputsOf = (deprovision = []) => ({
  outputs: {
    counts: {
      rows: 4,
      unchanged: 0,
      noChangeNeeded: 1,
      proposed: 3,
      rejected: 0,
    },
    refresh: { staleDevicesRead: 2, oldestObservedAt: observedAt },
    changes: {
      fieldChanges: 3,
      fieldChangeDevices: 3,
      disable: 1,
      reenable: 0,
      deprovision,
    },
    warnings: 0,
    refusal: null,
    source: {
      name: 'devices.csv',
      sizeBytes: 2048,
      mode: 'sync-changes',
    },
  },
});

const storedPlan = (state, revision = state === 'open' ? 1 : 2) => ({
  planId,
  revision,
  state,
  expiresAt: at(HOUR).toISOString(),
  changedBy: state === 'open' ? null : actor,
  changedByDisplayName: state === 'open' ? null : 'Test person',
  changedAt: state === 'open' ? null : at().toISOString(),
});

const importJob = (plan = storedPlan('open'), execution = true) => ({
  jobId,
  displayId: 'IMP-500',
  visible: true,
  action: 'validate-device-import',
  execution: execution
    ? {
        executionId,
        status: 'completed',
        finishedAt: at(-HOUR).toISOString(),
      }
    : null,
  plan,
  applyJob: null,
});

/** One in-memory store with the files of one validation execution and one CHG job. */
function storeOf() {
  const files = new Map();
  return {
    files,
    write(path, value) {
      files.set(path, JSON.stringify(value));
    },
    read: {
      async readJson(path) {
        const text = files.get(path);
        if (text === undefined) throw new JobFileNotFoundError();
        return JSON.parse(text);
      },
    },
  };
}

/** The fake database client and the records of each call. */
function databaseOf() {
  const state = {
    readResult: null,
    lockResult: { outcome: 'locked' },
    executeResult: null,
    settings: { googleBatchLimit: 50 },
    devices: new Map(),
    validationExecution: null,
    statements: [],
    deviceQueries: [],
    abandon: [],
  };
  const connection = {
    async query(text, values = []) {
      state.statements.push({ text, values });
      if (text.includes('cc.abandon_job')) {
        state.abandon.push(values);
        return { rows: [] };
      }
      throw new Error(`Unexpected connection SQL: ${text}`);
    },
  };
  const client = {
    async query(text, values = []) {
      state.statements.push({ text, values });
      if (text.includes('cc.read_import_job'))
        return { rows: [{ result: state.readResult }] };
      if (text.includes('cc.lock_import_plan'))
        return {
          rows: [
            {
              result:
                typeof state.lockResult === 'function'
                  ? state.lockResult(values)
                  : state.lockResult,
            },
          ],
        };
      if (text.includes('cc.execute_import_plan')) {
        if (state.executeResult === null)
          throw new Error('No execute result configured.');
        return {
          rows: [
            {
              result:
                typeof state.executeResult === 'function'
                  ? state.executeResult(values)
                  : state.executeResult,
            },
          ],
        };
      }
      if (text.includes('cc.job_settings'))
        return { rows: [{ result: state.settings }] };
      if (
        text.includes(
          'FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
        )
      ) {
        state.deviceQueries.push(values[1]);
        return {
          rows: values[1]
            .map((id) => state.devices.get(id))
            .filter((row) => row !== undefined),
        };
      }
      if (text.includes('FROM cc.application_principals'))
        return { rows: [{ id: actor, display_name: 'Test person' }] };
      if (
        text.includes(
          'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
        )
      )
        return {
          rows: state.validationExecution ? [state.validationExecution] : [],
        };
      throw new Error(`Unexpected SQL: ${text}`);
    },
  };
  return {
    state,
    database: {
      connection,
      async transaction(run) {
        return await run(client);
      },
    },
    client,
  };
}

/** The fake `JobStart` seam of Execute. */
function jobStartOf() {
  const state = {
    creates: [],
    launches: [],
    launchFault: null,
    maximumJobConfigBytes: 10_000_000,
    maximumJobResultsBytes: 100_000_000,
  };
  const jobStart = {
    get maximumJobConfigBytes() {
      return state.maximumJobConfigBytes;
    },
    get maximumJobResultsBytes() {
      return state.maximumJobResultsBytes;
    },
    jobConfigBytes(input, createdOn) {
      return Buffer.byteLength(
        JSON.stringify({
          type: input.type,
          createdBy: input.session.identity.id,
          createdOn,
          options: input.options,
          data: input.data,
          jobId: '0'.repeat(36),
          customerId: input.customerId,
          batchSize: 1000,
          correlationId: input.correlationId,
        }),
        'utf8',
      );
    },
    async create(client, input) {
      state.creates.push({ client, input });
      return {
        jobId: applyJobId,
        displayId: 'CHG-777',
        batchSize: 1000,
        createdAt: at().toISOString(),
        batchConcurrency: 4,
      };
    },
    async launch(creation, input) {
      state.launches.push({ creation, input });
      if (state.launchFault !== null) throw state.launchFault;
      return {
        jobId: creation.jobId,
        displayId: creation.displayId,
        kestraExecutionId: 'execution-id',
      };
    },
  };
  return { state, jobStart };
}

/** One test fixture with a validation job, files, a database, and the JobStart seam. */
function fixture() {
  const store = storeOf();
  store.write(resultsPath(jobId, executionId), outputsOf());
  const db = databaseOf();
  const start = jobStartOf();
  return {
    store,
    db,
    start,
    execute: new DeviceImportExecute(db.database, start.jobStart, store.read, {
      clock: at,
    }),
  };
}

const request = {
  planId,
  planRevision: 1,
  typedPhrase: null,
};

/** The validation batch files and device cache rows of the main fixture. */
function seedMainPlan(store, db) {
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [0, 0],
  });
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
    success: [
      {
        'dev-b': {
          row: 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-b',
              newValue: 'new-b',
            },
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-a': {
          row: 3,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'same',
              newValue: 'same',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-c': {
          row: 4,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-c',
              newValue: 'new-c',
            },
            {
              changeType: 'status',
              action: 'reenable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'ACTIVE',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-d': {
          row: 5,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-d',
              newValue: 'new-d',
            },
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
    ],
    failure: [],
  });
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 1), {
    success: [
      {
        'dev-e': {
          row: 6,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-e',
              newValue: 'new-e',
            },
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-f': {
          row: 7,
          lines: [
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: null,
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-g': {
          row: 8,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-g',
              newValue: 'new-g',
            },
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'DISABLED',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-h': {
          row: 9,
          lines: [
            {
              changeType: 'status',
              action: 'deprovision',
              reason: 'lost-device',
              currentValue: 'DISABLED',
              newValue: 'DEPROVISIONED',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-i': {
          row: 10,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old-i',
              newValue: 'new-i',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
      {
        'dev-j': {
          row: 11,
          lines: [
            {
              changeType: 'field',
              field: 'annotatedLocation',
              mode: 'replace',
              currentValue: 'loc-j',
              newValue: 'loc-j',
            },
            {
              changeType: 'field',
              field: 'notes',
              mode: 'clear',
              currentValue: 'clear-me',
              newValue: null,
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
    ],
    failure: [],
  });
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [4, 6],
  });
  const device = (id, fields) => ({
    device_id: id,
    serial_number: `SN-${id}`,
    org_unit_path: '/OU/Shared',
    annotated_location: null,
    asset_tag: null,
    annotated_user: null,
    notes: null,
    status: null,
    status_observed_at: null,
    last_entity_sync: observedAt,
    removed_at: null,
    ...fields,
  });
  db.state.devices.set(
    'dev-b',
    device('dev-b', { notes: 'old-b', status: 'ACTIVE' }),
  );
  db.state.devices.set(
    'dev-a',
    device('dev-a', { notes: 'same', status: 'ACTIVE' }),
  );
  db.state.devices.set(
    'dev-c',
    device('dev-c', { notes: 'old-c', status: 'ACTIVE' }),
  );
  db.state.devices.set(
    'dev-d',
    device('dev-d', { notes: 'other', status: 'ACTIVE' }),
  );
  db.state.devices.set(
    'dev-e',
    device('dev-e', {
      notes: 'old-e',
      status: 'ACTIVE',
      removed_at: at(-HOUR).toISOString(),
    }),
  );
  db.state.devices.set(
    'dev-f',
    device('dev-f', { notes: 'old-f', status: null }),
  );
  db.state.devices.set(
    'dev-g',
    device('dev-g', {
      notes: 'old-g',
      status: 'DISABLED',
      org_unit_path: '/OU/G',
    }),
  );
  db.state.devices.set(
    'dev-h',
    device('dev-h', {
      notes: 'old-h',
      status: 'DISABLED',
      org_unit_path: null,
    }),
  );
  db.state.devices.set(
    'dev-j',
    device('dev-j', {
      notes: 'clear-me',
      status: null,
      annotated_location: 'loc-j',
    }),
  );
}

test('G1 and G16: Execute builds the CHG jobConfig from the validation files in source row order', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  seedMainPlan(store, db);
  const executed = storedPlan('executed');
  db.state.executeResult = { outcome: 'executed', plan: executed };
  const answer = await execute.execute(
    session,
    connected,
    'IMP-500',
    request,
    'correlation-1',
    ['devices:write', 'devices:bulk-actions'],
  );
  assert.equal(start.state.creates.length, 1);
  assert.equal(start.state.creates[0].client, db.client);
  assert.equal(start.state.launches.length, 1);
  const input = start.state.creates[0].input;
  assert.equal(input.type, 'deviceImportApply');
  assert.equal(input.customerId, customer);
  assert.equal(input.action, 'apply-device-import');
  assert.equal(input.targetCount, 5);
  assert.equal(input.correlationId, 'correlation-1');
  assert.deepEqual(input.options, {
    roundSize: 50,
    import: { jobId, displayId: 'IMP-500', planId },
    notRun: {
      'dev-a': { notes: 'no-change-needed' },
      'dev-c': { status: 'device-active' },
      'dev-d': {
        notes: 'changed-after-validation',
        status: 'changed-after-validation',
      },
      'dev-e': { notes: 'removed', status: 'removed' },
      'dev-f': { status: 'status-unknown' },
      'dev-g': { status: 'device-disabled' },
      'dev-i': { notes: 'removed' },
      'dev-j': { annotatedLocation: 'no-change-needed' },
    },
  });
  // dev-h holds no recorded path, so the whole target path list is unknown (S3-B2).
  assert.equal(input.targetOrgUnitPaths, null);
  assert.deepEqual(input.data, {
    devices: [
      {
        'dev-b': {
          notes: { before: 'old-b', requested: 'new-b' },
          status: { before: 'ACTIVE', action: 'disable', reason: null },
        },
      },
      { 'dev-c': { notes: { before: 'old-c', requested: 'new-c' } } },
      { 'dev-g': { notes: { before: 'old-g', requested: 'new-g' } } },
      {
        'dev-h': {
          status: {
            before: 'DISABLED',
            action: 'deprovision',
            reason: 'lost-device',
          },
        },
      },
      { 'dev-j': { notes: { before: 'clear-me', requested: null } } },
    ],
    recorded: {
      'dev-b': { orgUnitPath: '/OU/Shared', serialNumber: 'SN-dev-b' },
      'dev-c': { orgUnitPath: '/OU/Shared', serialNumber: 'SN-dev-c' },
      'dev-g': { orgUnitPath: '/OU/G', serialNumber: 'SN-dev-g' },
      'dev-h': { orgUnitPath: null, serialNumber: 'SN-dev-h' },
      'dev-j': { orgUnitPath: '/OU/Shared', serialNumber: 'SN-dev-j' },
    },
  });
  assert.deepEqual(answer, {
    plan: {
      planId,
      revision: 2,
      state: 'executed',
      expiresAt: executed.expiresAt,
      changedBy: { id: actor, displayName: 'Test person' },
      changedAt: executed.changedAt,
    },
    receipts: [
      {
        jobId: applyJobId,
        displayId: 'CHG-777',
        action: 'apply-device-import',
        status: 'accepted',
        deviceCount: 5,
      },
    ],
    conflicts: 2,
    excluded: 3,
  });
  // One device query per batch, with the device IDs of that batch only (guard G19).
  assert.deepEqual(db.state.deviceQueries, [
    ['dev-b', 'dev-a', 'dev-c', 'dev-d'],
    ['dev-e', 'dev-f', 'dev-g', 'dev-h', 'dev-i', 'dev-j'],
  ]);
  const lockCall = db.state.statements.find((entry) =>
    entry.text.includes('cc.lock_import_plan'),
  );
  assert.deepEqual(lockCall.values, [
    actor,
    7,
    customer,
    jobId,
    planId,
    1,
    ['devices:write', 'devices:bulk-actions'],
  ]);
  const writeCall = db.state.statements.find((entry) =>
    entry.text.includes('cc.execute_import_plan'),
  );
  assert.deepEqual(writeCall.values, [
    actor,
    7,
    customer,
    jobId,
    planId,
    1,
    ['devices:write', 'devices:bulk-actions'],
    applyJobId,
  ]);
  // No per-row change table appears in the statements (guard G18).
  for (const entry of db.state.statements)
    for (const banned of ['cc.artifacts'])
      assert.ok(!entry.text.includes(banned), banned);
});

test('nothing-to-run: only left-out changes keep the plan open and create no row or file', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
    success: [
      {
        'dev-a': {
          row: 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'same',
              newValue: 'same',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
    ],
    failure: [],
  });
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [1],
  });
  db.state.devices.set('dev-a', {
    device_id: 'dev-a',
    notes: 'same',
    status: 'ACTIVE',
    last_entity_sync: observedAt,
    removed_at: null,
    org_unit_path: '/OU/A',
  });
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'nothing-to-run' });
      return true;
    },
  );
  assert.equal(start.state.creates.length, 0);
  assert.equal(start.state.launches.length, 0);
  assert.equal(
    db.state.statements.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    false,
  );
});

test('a missing validation batch file answers 503 job-store-unavailable', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [1, 1],
  });
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
    success: [
      {
        'dev-a': {
          row: 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'same',
              newValue: 'same',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      },
    ],
    failure: [],
  });
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
  assert.equal(start.state.creates.length, 0);
});

test('G20: an old-model or invisible import job answers 404 job-not-found', async () => {
  const { db, execute } = fixture();
  db.state.readResult = null;
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'job-not-found' });
      return true;
    },
  );
  assert.equal(
    db.state.statements.some((entry) =>
      entry.text.includes('cc.lock_import_plan'),
    ),
    false,
  );
});

test('conflict, expired, missing, and forbidden lock outcomes answer their built errors', async () => {
  for (const scenario of [
    {
      result: { outcome: 'conflict', plan: storedPlan('cancelled') },
      status: 409,
      reason: 'plan-conflict',
      state: 'cancelled',
    },
    {
      result: {
        outcome: 'expired',
        plan: { ...storedPlan('open'), expiresAt: at(-1000).toISOString() },
      },
      status: 410,
      reason: 'plan-expired',
      state: 'expired',
    },
    {
      result: { outcome: 'not-found' },
      status: 404,
      reason: 'job-not-found',
      state: null,
    },
    {
      result: { outcome: 'forbidden' },
      status: 403,
      reason: null,
      state: null,
    },
    {
      result: { outcome: 'scope-changed' },
      status: 409,
      reason: 'scope-changed',
      state: null,
    },
  ]) {
    const { db, execute } = fixture();
    db.state.readResult = importJob();
    db.state.lockResult = scenario.result;
    await assert.rejects(
      () =>
        execute.execute(
          session,
          connected,
          'IMP-500',
          request,
          'correlation-1',
        ),
      (error) => {
        assert.equal(error.getStatus(), scenario.status);
        if (scenario.reason !== null) {
          const body = error.getResponse();
          assert.equal(body.reason, scenario.reason);
          if (scenario.state !== null) {
            assert.equal(body.plan.state, scenario.state);
            assert.equal(body.plan.revision, scenario.result.plan.revision);
          }
        } else {
          assert.equal(
            error.message,
            'This action requires additional permission.',
          );
        }
        return true;
      },
    );
  }
});

test('S2-B6: a scoped Execute leaves a device that moved after validation unrecorded and untargeted', async () => {
  const seed = (store, db) => {
    store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
      version: 1,
      proposedLines: [2],
    });
    store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
      success: [
        {
          'dev-b': {
            row: 2,
            lines: [
              {
                changeType: 'field',
                field: 'notes',
                mode: 'replace',
                currentValue: 'old-b',
                newValue: 'new-b',
              },
            ],
            warnings: [],
            serialNumber: 'SN-dev-b',
            orgUnitPath: '/OU/Validated',
          },
        },
        {
          'dev-c': {
            row: 3,
            lines: [
              {
                changeType: 'field',
                field: 'notes',
                mode: 'replace',
                currentValue: 'old-c',
                newValue: 'new-c',
              },
            ],
            warnings: [],
            serialNumber: 'SN-dev-c',
            orgUnitPath: '/OU/Shared',
          },
        },
      ],
      failure: [],
    });
    const device = (id, overrides) => ({
      device_id: id,
      serial_number: `SN-${id}`,
      org_unit_path: '/OU/Shared',
      annotated_location: null,
      asset_tag: null,
      annotated_user: null,
      notes: `old-${id.slice(-1)}`,
      status: 'ACTIVE',
      status_observed_at: null,
      last_entity_sync: observedAt,
      removed_at: null,
      ...overrides,
    });
    db.state.devices.set(
      'dev-b',
      device('dev-b', { org_unit_path: '/OU/Outside' }),
    );
    db.state.devices.set(
      'dev-c',
      device('dev-c', { org_unit_path: '/OU/Shared' }),
    );
  };
  const scopedSession = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [{ action: 'devices:write', coverage: 'scoped' }],
    },
  };
  for (const [name, actorSession, expectMoved] of [
    ['scoped', scopedSession, true],
    [
      'all',
      {
        ...session,
        identity: {
          ...session.identity,
          assetCoverage: [{ action: 'devices:write', coverage: 'all' }],
        },
      },
      false,
    ],
  ]) {
    const { store, db, start, execute } = fixture();
    db.state.readResult = importJob();
    seed(store, db);
    db.state.executeResult = {
      outcome: 'executed',
      plan: storedPlan('executed'),
    };
    const answer = await execute.execute(
      actorSession,
      connected,
      'IMP-500',
      request,
      'correlation-1',
      ['devices:write', 'devices:bulk-actions'],
    );
    const input = start.state.creates[0].input;
    if (expectMoved) {
      assert.equal(name, 'scoped');
      assert.equal(input.targetCount, 1);
      assert.deepEqual(Object.keys(input.data.recorded), ['dev-c']);
      assert.deepEqual(Object.keys(input.data.devices[0]), ['dev-c']);
      assert.deepEqual(input.options.notRun, {
        'dev-b': { notes: 'changed-after-validation' },
      });
      assert.deepEqual(input.targetOrgUnitPaths, ['/OU/Shared']);
      assert.ok(!JSON.stringify(input.data.recorded).includes('/OU/Outside'));
      assert.ok(
        !JSON.stringify(input.targetOrgUnitPaths).includes('/OU/Outside'),
      );
      assert.equal(answer.receipts[0].deviceCount, 1);
    } else {
      assert.equal(name, 'all');
      assert.equal(input.targetCount, 2);
      assert.deepEqual(Object.keys(input.data.recorded).sort(), [
        'dev-b',
        'dev-c',
      ]);
      assert.deepEqual(input.targetOrgUnitPaths, ['/OU/Outside', '/OU/Shared']);
      assert.deepEqual(input.options.notRun, {});
      assert.deepEqual(input.data.recorded['dev-b'], {
        orgUnitPath: '/OU/Outside',
        serialNumber: 'SN-dev-b',
      });
    }
  }
});

test('an import move records the source path and the destination once', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [2],
  });
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
    success: [
      {
        'dev-b': {
          row: 2,
          lines: [
            {
              changeType: 'field',
              field: 'orgUnitPath',
              mode: 'move',
              currentValue: '/OU/Smith',
              newValue: '/OU/Jones',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev-b',
          orgUnitPath: '/OU/Smith',
        },
      },
      {
        'dev-c': {
          row: 3,
          lines: [
            {
              changeType: 'field',
              field: 'orgUnitPath',
              mode: 'move',
              currentValue: '/OU/Smith',
              newValue: '/OU/Jones',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev-c',
          orgUnitPath: '/OU/Smith',
        },
      },
    ],
    failure: [],
  });
  const device = (id) => ({
    device_id: id,
    serial_number: `SN-${id}`,
    org_unit_path: '/OU/Smith',
    annotated_location: null,
    asset_tag: null,
    annotated_user: null,
    notes: null,
    status: 'ACTIVE',
    status_observed_at: null,
    last_entity_sync: observedAt,
    removed_at: null,
  });
  db.state.devices.set('dev-b', device('dev-b'));
  db.state.devices.set('dev-c', device('dev-c'));
  db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  await execute.execute(
    session,
    connected,
    'IMP-500',
    request,
    'correlation-1',
  );
  const input = start.state.creates[0].input;
  assert.equal(input.type, 'deviceImportApply');
  assert.deepEqual(input.targetOrgUnitPaths, ['/OU/Smith', '/OU/Jones']);
  assert.deepEqual(input.data.recorded, {
    'dev-b': { orgUnitPath: '/OU/Smith', serialNumber: 'SN-dev-b' },
    'dev-c': { orgUnitPath: '/OU/Smith', serialNumber: 'SN-dev-c' },
  });
});

test('a plan with a Deprovision needs the exact trimmed phrase before the lock', async () => {
  const { store, db, execute } = fixture();
  db.state.readResult = importJob();
  store.write(
    resultsPath(jobId, executionId),
    outputsOf([{ reason: 'DEPROVISION_REASON_RETIRING_DEVICE', devices: 1 }]),
  );
  db.state.lockResult = { outcome: 'conflict', plan: storedPlan('open') };
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), { reason: 'phrase-mismatch' });
      return true;
    },
  );
  assert.equal(
    db.state.statements.some((entry) =>
      entry.text.includes('cc.lock_import_plan'),
    ),
    false,
  );
  await assert.rejects(
    () =>
      execute.execute(
        session,
        connected,
        'IMP-500',
        { ...request, typedPhrase: 'not-the-phrase' },
        'correlation-1',
      ),
    (error) => {
      assert.equal(error.getStatus(), 422);
      return true;
    },
  );
  await assert.rejects(
    () =>
      execute.execute(
        session,
        connected,
        'IMP-500',
        { ...request, typedPhrase: '  DEPROVISION  ' },
        'correlation-1',
      ),
    (error) => {
      assert.equal(error.getStatus(), 409);
      return true;
    },
  );
  assert.equal(
    db.state.statements.filter((entry) =>
      entry.text.includes('cc.lock_import_plan'),
    ).length,
    1,
  );
});

test('Ruling 8: a repeated Execute answers the stored receipt and reads no validation file', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob(storedPlan('executed'));
  db.state.lockResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
    applyJob: { jobId: applyJobId, displayId: 'CHG-007', targetCount: 3 },
  };
  store.write(jobConfigPath(applyJobId), {
    type: 'deviceImportApply',
    jobId: applyJobId,
    customerId: customer,
    options: {
      roundSize: 50,
      notRun: {
        'dev-a': { notes: 'no-change-needed' },
        'dev-b': { status: 'device-disabled' },
        'dev-c': { notes: 'changed-after-validation' },
      },
    },
    data: { devices: [{ 'dev-x': {} }, { 'dev-y': {} }, { 'dev-z': {} }] },
    batchSize: 2,
  });
  db.state.validationExecution = {
    execution_id: applyExecutionId,
    status: 'running',
  };
  const answer = await execute.execute(
    session,
    connected,
    'IMP-500',
    { planId, planRevision: 1, typedPhrase: null },
    'correlation-1',
  );
  assert.equal(start.state.creates.length, 0);
  assert.equal(start.state.launches.length, 0);
  assert.equal(
    db.state.statements.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    false,
  );
  assert.deepEqual(answer.receipts, [
    {
      jobId: applyJobId,
      displayId: 'CHG-007',
      action: 'apply-device-import',
      status: 'accepted',
      deviceCount: 3,
    },
  ]);
  assert.equal(answer.conflicts, 1);
  assert.equal(answer.excluded, 1);
  assert.equal(answer.plan.state, 'executed');
  assert.equal(answer.plan.revision, 2);
});

test('a definite start refusal answers 503 and calls cc.abandon_job for the CHG row', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  seedMainPlan(store, db);
  db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  start.state.launchFault = new DefiniteOrchestrationUnavailable();
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'orchestration-unavailable',
      });
      return true;
    },
  );
  assert.equal(start.state.creates.length, 1);
  assert.deepEqual(db.state.abandon, [[actor, 7, customer, applyJobId]]);
});

test('an uncertain start fault keeps the CHG row and does not call cc.abandon_job', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  seedMainPlan(store, db);
  db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  start.state.launchFault = new ServiceUnavailableException({
    reason: 'orchestration-unavailable',
  });
  await assert.rejects(
    () =>
      execute.execute(session, connected, 'IMP-500', request, 'correlation-1'),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'orchestration-unavailable',
      });
      return true;
    },
  );
  assert.equal(start.state.creates.length, 1);
  assert.deepEqual(db.state.abandon, []);
});

test('the jobConfig and results bounds answer 413 selection-too-large before the CHG row', async () => {
  for (const cap of ['config', 'results']) {
    const { store, db, start, execute } = fixture();
    db.state.readResult = importJob();
    seedMainPlan(store, db);
    db.state.executeResult = {
      outcome: 'executed',
      plan: storedPlan('executed'),
    };
    if (cap === 'config') start.state.maximumJobConfigBytes = 1;
    else start.state.maximumJobResultsBytes = 1;
    await assert.rejects(
      () =>
        execute.execute(
          session,
          connected,
          'IMP-500',
          request,
          'correlation-1',
        ),
      (error) => {
        assert.equal(error.getStatus(), 413);
        assert.deepEqual(error.getResponse(), {
          reason: 'selection-too-large',
        });
        return true;
      },
    );
    assert.equal(start.state.creates.length, 0);
    assert.equal(start.state.launches.length, 0);
  }
});

test('the recorded map counts in the jobConfig bound before the CHG row', async () => {
  const first = fixture();
  first.db.state.readResult = importJob();
  seedMainPlan(first.store, first.db);
  first.db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  await first.execute.execute(
    session,
    connected,
    'IMP-500',
    request,
    'correlation-1',
  );
  const input = first.start.state.creates[0].input;
  const createdOn = at().toISOString();
  const fullBytes = first.start.jobStart.jobConfigBytes(input, createdOn);
  const withoutMap = first.start.jobStart.jobConfigBytes(
    { ...input, data: { devices: input.data.devices } },
    createdOn,
  );
  assert.ok(withoutMap < fullBytes, 'The map adds bytes to the jobConfig.');

  const second = fixture();
  second.db.state.readResult = importJob();
  seedMainPlan(second.store, second.db);
  second.db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  second.start.state.maximumJobConfigBytes = withoutMap;
  await assert.rejects(
    () =>
      second.execute.execute(
        session,
        connected,
        'IMP-500',
        request,
        'correlation-1',
      ),
    (error) => {
      assert.equal(error.getStatus(), 413);
      assert.deepEqual(error.getResponse(), { reason: 'selection-too-large' });
      return true;
    },
  );
  assert.equal(second.start.state.creates.length, 0);
  assert.equal(second.start.state.launches.length, 0);
});

test('the results bound charges each item its success entry plus one failure entry', () => {
  const item = { 'dev-a': { notes: { before: 'a', requested: 'b' } } };
  const bytes = importApplyResultsUpperBound([item]);
  assert.equal(
    bytes,
    JOB_RESULT_FILE_LIMITS.envelopeBytes +
      Buffer.byteLength(JSON.stringify(item), 'utf8') +
      JOB_RESULT_FILE_LIMITS.successMetadataBytes +
      JOB_RESULT_FILE_LIMITS.failureEntryBytes,
  );
  assert.equal(
    importApplyResultsUpperBound([]),
    JOB_RESULT_FILE_LIMITS.envelopeBytes,
  );
});

test('G19: Execute of a 50,000-row plan reads one device page and answers under 20 seconds', async () => {
  const { store, db, start, execute } = fixture();
  db.state.readResult = importJob();
  const count = 50_000;
  const success = [];
  for (let index = 0; index < count; index += 1) {
    const deviceId = `dev-${String(index).padStart(5, '0')}`;
    success.push({
      [deviceId]: {
        row: index + 2,
        lines: [
          {
            changeType: 'field',
            field: 'notes',
            mode: 'replace',
            currentValue: 'old',
            newValue: 'new',
          },
        ],
        warnings: [],
        serialNumber: null,
        orgUnitPath: null,
      },
    });
    db.state.devices.set(deviceId, {
      device_id: deviceId,
      serial_number: `SN${index}`,
      org_unit_path: '/Schools/A',
      annotated_location: null,
      asset_tag: null,
      annotated_user: null,
      notes: 'old',
      status: 'ACTIVE',
      status_observed_at: null,
      last_entity_sync: null,
      removed_at: null,
    });
  }
  store.write(stepIndexPath(jobId, executionId, 'validateRows'), {
    version: 1,
    proposedLines: [count],
  });
  store.write(batchResultsPath(jobId, executionId, 'validateRows', 0), {
    success,
    failure: [],
  });
  db.state.executeResult = {
    outcome: 'executed',
    plan: storedPlan('executed'),
  };
  start.state.maximumJobConfigBytes = 100_000_000;
  start.state.maximumJobResultsBytes = 2 ** 29;
  const startedAt = performance.now();
  const answer = await execute.execute(
    session,
    connected,
    'IMP-500',
    request,
    'correlation-1',
    ['devices:write', 'devices:bulk-actions'],
  );
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 20_000, `Execute took ${elapsed} ms.`);
  assert.equal(start.state.creates[0].input.targetCount, count);
  assert.equal(db.state.deviceQueries.length, 1);
  assert.equal(db.state.deviceQueries[0].length, count);
  assert.equal(answer.receipts[0].deviceCount, count);
});
