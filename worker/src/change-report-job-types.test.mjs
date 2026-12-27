/**
 * The change report job types of the audit technical design section 8 (card 13). Every case runs
 * on the real job file store under a temporary root and reads the files a write job leaves, with
 * no database and no Google call.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  AUDIT_REPORT_BEFORE_LABEL,
  AUDIT_REPORT_DATA_KEYS,
  auditReportFileSchema,
  auditReportRowSchema,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  reportPath,
  resultsPath,
} from '@campus/job-files';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { changeReportJobTypes } from './change-report-job-types.ts';
import { JOB_TYPES, defineJobTypes } from './job-types.ts';
import {
  accountDirectory,
  startAccountRun,
} from './user-account-job.fixture.mjs';

const customerId = 'C0changeReport';
const base = Date.now();
const at = (offset) => new Date(base + offset).toISOString();

const definitions = changeReportJobTypes();
const device = definitions.find(
  (definition) => definition.type === 'deviceChangeReport',
);
const user = definitions.find(
  (definition) => definition.type === 'userChangeReport',
);
const reader = device.handlers.readEntityChanges;
const aggregate = device.handlers.aggregateDataset;

const prefixes = {
  deviceUpdate: 'UPD',
  deviceStatus: 'STS',
  deviceCommand: 'CMD',
  deviceImportApply: 'CHG',
  userAttributeUpdate: 'UAT',
  userAccountAction: 'UAC',
  userPasswordReset: 'UAC',
  userImportApply: 'CHG',
};
let ordinal = 0;

/** One frozen index row of card 12. */
function indexRow(overrides = {}) {
  ordinal += 1;
  const type = overrides.type ?? 'deviceUpdate';
  return {
    jobId: randomUUID(),
    executionId: randomUUID(),
    displayId: `${prefixes[type]}-${700 + ordinal}`,
    type,
    itemKey: `entity-${ordinal}`,
    batch: null,
    outcome: 'succeeded',
    recordedAt: at(2_000),
    begunAt: at(1_000),
    actorId: randomUUID(),
    ...overrides,
  };
}

let location;
let store;

before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-change-report-'));
  store = await createJobFileStore({ location });
});

after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

/** The jobConfig of one write job, with its data key. */
async function writeConfig(jobId, type, dataKey, items, extra = {}) {
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type,
      jobId,
      customerId,
      batchSize: 100,
      correlationId: randomUUID(),
      options: {},
      data: { [dataKey]: items },
      ...extra,
    },
    10_000_000,
  );
}

/** The canonical results.json of one write job. */
async function writeResults(jobId, executionId, arrays) {
  await store.writeJson(resultsPath(jobId, executionId), arrays, 10_000_000);
}

/** One batchResults file of one write job step. */
async function writeBatch(jobId, executionId, step, batch, arrays) {
  await store.writeJson(
    batchResultsPath(jobId, executionId, step, batch),
    arrays,
    10_000_000,
  );
}

/** The job step context of one `readEntityChanges` call. */
function readerContext() {
  return {
    jobId: randomUUID(),
    executionId: randomUUID(),
    customerId,
    correlationId: randomUUID(),
    displayId: 'RPT-001',
    step: 'readEntityChanges',
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options: {},
    store,
    result: async () => null,
    signal: AbortSignal.timeout(5_000),
    log: () => undefined,
  };
}

/** Read one frozen index row and answer its report row. */
async function readOne(row, key = '0') {
  const arrays = await reader.sendRound([{ [key]: row }], readerContext());
  assert.deepEqual(arrays.failure, []);
  assert.equal(arrays.success.length, 1);
  return auditReportRowSchema.parse(arrays.success[0][key]);
}

/** One valid report row for the aggregate cases. */
function reportRowOf(displayId, time) {
  return {
    displayId,
    type: 'deviceUpdate',
    actorId: randomUUID(),
    time,
    outcome: 'succeeded',
    before: {
      label: 'Baseline at job creation',
      values: {
        annotatedLocation: { state: 'value', value: 'Room 11' },
      },
    },
    after: { annotatedLocation: { state: 'value', value: 'Room 12' } },
  };
}

test('the family registers both report types through defineJobTypes without an index member', () => {
  assert.deepEqual(definitions.map((definition) => definition.type).sort(), [
    'deviceChangeReport',
    'userChangeReport',
  ]);
  assert.equal(device.dataKey, AUDIT_REPORT_DATA_KEYS.deviceChangeReport);
  assert.equal(user.dataKey, AUDIT_REPORT_DATA_KEYS.userChangeReport);
  assert.deepEqual(AUDIT_REPORT_DATA_KEYS, {
    deviceChangeReport: 'devices',
    userChangeReport: 'users',
  });
  for (const definition of definitions) {
    assert.deepEqual(definition.steps, ['readEntityChanges']);
    assert.equal(definition.resultStep, 'readEntityChanges');
    assert.deepEqual(definition.after, ['aggregateDataset']);
    assert.equal(definition.head, undefined);
    assert.equal(definition.tail, undefined);
    assert.equal(Object.hasOwn(definition, 'entityIndex'), false);
    assert.equal(
      typeof definition.handlers.readEntityChanges.sendRound,
      'function',
    );
    assert.equal(typeof definition.handlers.aggregateDataset.run, 'function');
  }
  defineJobTypes(...definitions);
  assert.equal(JOB_TYPES.get('deviceChangeReport'), device);
  assert.equal(JOB_TYPES.get('userChangeReport'), user);
});

test('a UPD success reports the jobConfig before values and the verified after values', async () => {
  const row = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-001',
    displayId: 'UPD-701',
  });
  await writeConfig(row.jobId, 'deviceUpdate', 'devices', [
    {
      'device-001': {
        annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
        notes: { before: null, requested: 'note' },
      },
    },
  ]);
  await writeResults(row.jobId, row.executionId, {
    success: [
      {
        'device-001': {
          annotatedLocation: 'Room 12',
          notes: 'note',
          observedAt: at(500),
        },
      },
    ],
    failure: [],
  });
  const report = await readOne(row);
  assert.deepEqual(report, {
    displayId: 'UPD-701',
    type: 'deviceUpdate',
    actorId: row.actorId,
    time: row.begunAt,
    outcome: 'succeeded',
    before: {
      label: 'Baseline at job creation',
      values: {
        annotatedLocation: { state: 'value', value: 'Room 11' },
        notes: { state: 'value', value: null },
      },
    },
    after: {
      annotatedLocation: { state: 'value', value: 'Room 12' },
      notes: { state: 'value', value: 'note' },
    },
  });
  assert.equal(report.before.label, AUDIT_REPORT_BEFORE_LABEL);
});

test('a UPD failure holds no observed value and marks every after value unavailable', async () => {
  const row = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-001',
    displayId: 'UPD-702',
    batch: 0,
    outcome: 'failed',
  });
  await writeConfig(row.jobId, 'deviceUpdate', 'devices', [
    {
      'device-001': {
        annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
        notes: { before: null, requested: 'note' },
      },
    },
  ]);
  await writeBatch(row.jobId, row.executionId, 'verifyApiData', 0, {
    success: [],
    failure: [
      {
        'device-001': {
          error: 'permission-denied',
          googleStatus: 403,
          googleReason: 'forbidden',
          observedAt: at(500),
        },
      },
    ],
  });
  const report = await readOne(row);
  assert.equal(report.outcome, 'failed');
  assert.deepEqual(report.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 11' },
    notes: { state: 'value', value: null },
  });
  assert.deepEqual(report.after, {
    annotatedLocation: { state: 'unavailable' },
    notes: { state: 'unavailable' },
  });
});

test('an STS success reports the cached before status and the verified after status', async () => {
  const row = indexRow({
    type: 'deviceStatus',
    itemKey: 'device-002',
    displayId: 'STS-701',
  });
  await writeConfig(row.jobId, 'deviceStatus', 'devices', [
    { 'device-002': { status: { before: 'ACTIVE' } } },
  ]);
  await writeResults(row.jobId, row.executionId, {
    success: [{ 'device-002': { status: 'DISABLED', observedAt: at(500) } }],
    failure: [],
  });
  const report = await readOne(row);
  assert.deepEqual(report.before, {
    label: 'Baseline at job creation',
    values: { status: { state: 'value', value: 'ACTIVE' } },
  });
  assert.deepEqual(report.after, {
    status: { state: 'value', value: 'DISABLED' },
  });
});

test('a CMD row marks before notApplicable and keeps the settled value of a success or a failure', async () => {
  const successRow = indexRow({
    type: 'deviceCommand',
    itemKey: 'device-003',
    displayId: 'CMD-701',
    batch: 0,
  });
  const failureRow = indexRow({
    type: 'deviceCommand',
    itemKey: 'device-004',
    displayId: 'CMD-702',
    batch: 0,
    outcome: 'failed',
  });
  await writeConfig(successRow.jobId, 'deviceCommand', 'devices', [
    { 'device-003': {} },
  ]);
  await writeConfig(failureRow.jobId, 'deviceCommand', 'devices', [
    { 'device-004': {} },
  ]);
  const settledSuccess = {
    commandId: 'command-1',
    commandState: 'acknowledged',
    googleStatus: 200,
    googleReason: null,
    observedAt: at(400),
    commandExpiresAt: at(500),
    commandExecutedAt: at(450),
  };
  const settledFailure = {
    error: 'command-failed',
    googleStatus: 200,
    googleReason: 'The device reported a failed command.',
    observedAt: at(600),
  };
  await writeBatch(
    successRow.jobId,
    successRow.executionId,
    'pollCommands',
    0,
    { success: [{ 'device-003': settledSuccess }], failure: [] },
  );
  await writeBatch(
    failureRow.jobId,
    failureRow.executionId,
    'pollCommands',
    0,
    { success: [], failure: [{ 'device-004': settledFailure }] },
  );
  const arrays = await reader.sendRound(
    [{ 0: successRow }, { 1: failureRow }],
    readerContext(),
  );
  assert.deepEqual(arrays.failure, []);
  const ok = auditReportRowSchema.parse(arrays.success[0]['0']);
  const failed = auditReportRowSchema.parse(arrays.success[1]['1']);
  for (const report of [ok, failed]) {
    assert.deepEqual(report.before, {
      label: 'Baseline at job creation',
      values: { command: { state: 'notApplicable' } },
    });
  }
  assert.equal(ok.outcome, 'succeeded');
  assert.deepEqual(ok.after, {
    command: { state: 'value', value: settledSuccess },
  });
  assert.equal(failed.outcome, 'failed');
  assert.deepEqual(failed.after, {
    command: { state: 'value', value: settledFailure },
  });
});

test('a CHG success reports the applied field and status values', async () => {
  const row = indexRow({
    type: 'deviceImportApply',
    itemKey: 'device-005',
    displayId: 'CHG-701',
    batch: 0,
  });
  await writeConfig(row.jobId, 'deviceImportApply', 'devices', [
    {
      'device-005': {
        annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ]);
  await writeBatch(row.jobId, row.executionId, 'verifyApiData', 0, {
    success: [
      {
        'device-005': {
          annotatedLocation: 'Room 12',
          status: 'DISABLED',
          observedAt: at(500),
          partObservedAt: { fields: at(400), status: at(500) },
        },
      },
    ],
    failure: [],
  });
  const report = await readOne(row);
  assert.deepEqual(report.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 11' },
    status: { state: 'value', value: 'ACTIVE' },
  });
  assert.deepEqual(report.after, {
    annotatedLocation: { state: 'value', value: 'Room 12' },
    status: { state: 'value', value: 'DISABLED' },
  });
});

test('a CHG failure reports its applied values and marks the part without applied values unavailable', async () => {
  const row = indexRow({
    type: 'deviceImportApply',
    itemKey: 'device-006',
    displayId: 'CHG-702',
    batch: 0,
    outcome: 'failed',
  });
  await writeConfig(row.jobId, 'deviceImportApply', 'devices', [
    {
      'device-006': {
        annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ]);
  await writeBatch(row.jobId, row.executionId, 'verifyApiData', 0, {
    success: [],
    failure: [
      {
        'device-006': {
          error: 'permission-denied',
          googleStatus: 403,
          googleReason: 'forbidden',
          parts: { fields: 'permission-denied', status: 'succeeded' },
          applied: { status: 'DISABLED' },
          observedAt: at(500),
        },
      },
    ],
  });
  const report = await readOne(row);
  assert.deepEqual(report.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 11' },
    status: { state: 'value', value: 'ACTIVE' },
  });
  assert.deepEqual(report.after, {
    annotatedLocation: { state: 'unavailable' },
    status: { state: 'value', value: 'DISABLED' },
  });
});

test('a cancelled, unknown, expired, or skipped entry keeps its values and shows its outcome', async () => {
  for (const outcome of ['cancelled', 'unknown', 'expired', 'skipped']) {
    // An import row keeps its baseline and the applied part of its entry.
    const change = indexRow({ type: 'deviceImportApply', batch: 0, outcome });
    await writeConfig(change.jobId, 'deviceImportApply', 'devices', [
      {
        [change.itemKey]: {
          annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
          status: { before: 'ACTIVE', action: 'disable', reason: null },
        },
      },
    ]);
    await writeBatch(change.jobId, change.executionId, 'verifyApiData', 0, {
      success: [],
      failure: [
        {
          [change.itemKey]: {
            error: outcome,
            parts: { fields: outcome, status: 'succeeded' },
            applied: { status: 'DISABLED' },
          },
        },
      ],
    });
    const changed = await readOne(change);
    assert.equal(changed.outcome, outcome);
    assert.deepEqual(changed.before.values, {
      annotatedLocation: { state: 'value', value: 'Room 11' },
      status: { state: 'value', value: 'ACTIVE' },
    });
    assert.deepEqual(changed.after, {
      annotatedLocation: { state: 'unavailable' },
      status: { state: 'value', value: 'DISABLED' },
    });

    // A command row keeps the settled value of its entry in results.json.
    const command = indexRow({ type: 'deviceCommand', outcome });
    const settled = { error: outcome, commandId: 'command-2' };
    await writeResults(command.jobId, command.executionId, {
      success: [],
      failure: [{ [command.itemKey]: settled }],
    });
    const commanded = await readOne(command);
    assert.equal(commanded.outcome, outcome);
    assert.deepEqual(commanded.after, {
      command: { state: 'value', value: settled },
    });
  }
});

test('UAT rows read observed values, mark a null observed unavailable, and treat a missing field as an empty value', async () => {
  const rows = [
    {
      schemaName: 'School',
      fieldName: 'Year',
      before: '2025',
      requested: '2026',
    },
    {
      schemaName: 'School',
      fieldName: 'Homeroom',
      before: 'A1',
      requested: 'B2',
    },
  ];
  const baseline = {
    'attr:School.Year': { state: 'value', value: '2025' },
    'attr:School.Homeroom': { state: 'value', value: 'A1' },
  };
  const nullRow = indexRow({
    type: 'userAttributeUpdate',
    itemKey: 'user-001',
    displayId: 'UAT-701',
    outcome: 'failed',
  });
  await writeConfig(nullRow.jobId, 'userAttributeUpdate', 'users', [
    {
      'user-001': { primaryEmail: 'jdoe@example.org', rows },
    },
  ]);
  await writeResults(nullRow.jobId, nullRow.executionId, {
    success: [],
    failure: [
      {
        'user-001': {
          error: 'request-failed',
          reason: 'value-differs',
          googleStatus: 200,
          googleReason: null,
          verifiedBy: 'read-back',
          observed: null,
          observedAt: at(500),
        },
      },
    ],
  });
  const unavailable = await readOne(nullRow);
  assert.deepEqual(unavailable.before.values, baseline);
  assert.deepEqual(unavailable.after, {
    'attr:School.Year': { state: 'unavailable' },
    'attr:School.Homeroom': { state: 'unavailable' },
  });

  const presentRow = indexRow({
    type: 'userAttributeUpdate',
    itemKey: 'user-002',
    displayId: 'UAT-702',
    outcome: 'succeeded',
  });
  await writeConfig(presentRow.jobId, 'userAttributeUpdate', 'users', [
    {
      'user-002': { primaryEmail: 'jdoe@example.org', rows },
    },
  ]);
  await writeResults(presentRow.jobId, presentRow.executionId, {
    success: [
      {
        'user-002': {
          outcome: 'succeeded',
          observedAt: at(500),
          verifiedBy: 'write-response',
          observed: { School: { Year: '2026' } },
          googleStatus: 200,
        },
      },
    ],
    failure: [],
  });
  const present = await readOne(presentRow);
  assert.deepEqual(present.before.values, baseline);
  assert.deepEqual(present.after, {
    'attr:School.Year': { state: 'value', value: '2026' },
    'attr:School.Homeroom': { state: 'value', value: null },
  });
});

test('a missing source file or entry gives unavailable values without failing the item', async () => {
  const missingResult = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-010',
    displayId: 'UPD-710',
  });
  await writeConfig(missingResult.jobId, 'deviceUpdate', 'devices', [
    {
      'device-010': {
        annotatedLocation: { before: 'Room 31', requested: 'Room 32' },
      },
    },
  ]);
  const first = await readOne(missingResult);
  assert.deepEqual(first.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 31' },
  });
  assert.deepEqual(first.after, {
    annotatedLocation: { state: 'unavailable' },
  });

  const missingConfig = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-011',
    displayId: 'UPD-711',
  });
  await writeResults(missingConfig.jobId, missingConfig.executionId, {
    success: [
      { 'device-011': { annotatedLocation: 'Room 42', observedAt: at(500) } },
    ],
    failure: [],
  });
  const second = await readOne(missingConfig);
  assert.deepEqual(second.before.values, {
    annotatedLocation: { state: 'unavailable' },
  });
  assert.deepEqual(second.after, {
    annotatedLocation: { state: 'value', value: 'Room 42' },
  });

  const missingEntry = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-012',
    displayId: 'UPD-712',
  });
  await writeConfig(missingEntry.jobId, 'deviceUpdate', 'devices', [
    {
      'device-012': {
        annotatedLocation: { before: 'Room 51', requested: 'Room 52' },
      },
    },
  ]);
  await writeResults(missingEntry.jobId, missingEntry.executionId, {
    success: [
      {
        'other-device': {
          annotatedLocation: 'Room 52',
          observedAt: at(500),
        },
      },
    ],
    failure: [],
  });
  const third = await readOne(missingEntry);
  assert.deepEqual(third.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 51' },
  });
  assert.deepEqual(third.after, {
    annotatedLocation: { state: 'unavailable' },
  });
});

test('a read fault fails the item so the retry repeats it', async () => {
  const row = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-020',
    displayId: 'UPD-720',
  });
  await writeConfig(row.jobId, 'deviceUpdate', 'devices', [
    {
      'device-020': {
        annotatedLocation: { before: 'Room 61', requested: 'Room 62' },
      },
    },
  ]);
  await store.write(
    resultsPath(row.jobId, row.executionId),
    Buffer.from('{"success":[', 'utf8'),
    10_000_000,
  );
  await assert.rejects(
    reader.sendRound([{ 0: row }], readerContext()),
    (error) => error instanceof SyntaxError,
  );
});

test('a scheduled-run row keeps the job-creation baseline label and baseline values', async () => {
  const row = indexRow({
    type: 'deviceUpdate',
    itemKey: 'device-030',
    displayId: 'UPD-730',
    actorId: null,
    begunAt: at(0),
    recordedAt: at(500),
  });
  await writeConfig(
    row.jobId,
    'deviceUpdate',
    'devices',
    [
      {
        'device-030': {
          annotatedLocation: { before: 'Room 71', requested: 'Room 72' },
        },
      },
    ],
    { createdOn: at(-86_400_000) },
  );
  await writeResults(row.jobId, row.executionId, {
    success: [
      { 'device-030': { annotatedLocation: 'Room 72', observedAt: at(100) } },
    ],
    failure: [],
  });
  const report = await readOne(row);
  assert.equal(report.before.label, 'Baseline at job creation');
  assert.equal(report.before.label, AUDIT_REPORT_BEFORE_LABEL);
  assert.deepEqual(report.before.values, {
    annotatedLocation: { state: 'value', value: 'Room 71' },
  });
  assert.equal(report.actorId, null);
  assert.equal(report.time, row.begunAt);
});

/** The six account actions of one user: the job item, the success entry, and the report values. */
const status = (suspended, orgUnitPath = '/Schools/A') => ({
  observed: { suspended, suspensionReason: null, orgUnitPath },
});
const value = (content) => ({ state: 'value', value: content });
const unavailable = { state: 'unavailable' };
const notApplicable = { state: 'notApplicable' };
const accountActions = [
  {
    action: 'suspend',
    item: [false, true],
    entry: status(true),
    field: 'suspended',
    values: [value(false), value(true)],
  },
  {
    action: 'reactivate',
    item: [true, false],
    entry: status(false),
    field: 'suspended',
    values: [value(true), value(false)],
  },
  {
    action: 'move-org-unit',
    item: ['/Schools/A', '/Schools/B'],
    entry: status(false, '/Schools/B'),
    field: 'orgUnitPath',
    values: [value('/Schools/A'), value('/Schools/B')],
  },
  {
    action: 'sign-out',
    item: [null, null],
    entry: { observed: null },
    field: 'signOut',
    values: [notApplicable, notApplicable],
  },
  {
    action: 'require-password-change',
    item: [null, null],
    entry: { observed: { changePasswordAtNextLogin: true } },
    field: 'changePasswordAtNextLogin',
    values: [notApplicable, notApplicable],
  },
  // The reset leaves no job file and no result file (S4 design section 3.4).
  {
    action: 'reset-password',
    type: 'userPasswordReset',
    field: 'password',
    values: [notApplicable, notApplicable],
  },
];

/** Write the files that one account job leaves and answer its frozen index row. */
async function accountRow(
  { action, type = 'userAccountAction', item, entry },
  { outcome = 'succeeded', jobFile = true, resultFile = true, begunAt } = {},
) {
  const row = indexRow({
    type,
    itemKey: 'user-1',
    batch: 0,
    outcome,
    ...(begunAt === undefined ? {} : { begunAt }),
  });
  if (jobFile && item !== undefined)
    await writeConfig(row.jobId, type, 'users', [
      {
        'user-1': {
          primaryEmail: 'alex@example.org',
          action,
          before: item[0],
          after: item[1],
        },
      },
    ]);
  // A failed entry holds the state that Google answered. The report shows none of it.
  if (resultFile && entry !== undefined)
    await writeBatch(row.jobId, row.executionId, 'verifyApiData', 0, {
      success:
        outcome === 'succeeded'
          ? [{ 'user-1': { ...entry, observedAt: at(500) } }]
          : [],
      failure:
        outcome === 'failed'
          ? [{ 'user-1': { ...entry, error: 'invalid-response' } }]
          : [],
    });
  return row;
}

/** The report row of one account job, as its one field on both sides. */
async function accountReport(entry, options) {
  const report = await readOne(await accountRow(entry, options));
  return { before: report.before.values, after: report.after };
}

test('a report of one user with all six account actions completes with the values of each action', async () => {
  const items = [];
  for (const [index, entry] of accountActions.entries())
    items.push({
      [index]: await accountRow(entry, { begunAt: at(1_000 - index) }),
    });
  const context = readerContext();
  const read = await reader.sendRound(items, context);
  assert.deepEqual(read.failure, []);
  assert.equal(read.success.length, 6);
  const answer = await aggregate.run(
    { ...context, step: 'aggregateDataset' },
    {
      store,
      own: async () => null,
      result: async () => read,
      batches: () => 1,
    },
  );
  assert.deepEqual(answer.failure, []);
  assert.equal(answer.success[0]['report.json'].rows, 6);
  const report = auditReportFileSchema.parse(
    await store.readJson(
      reportPath(context.jobId, context.executionId),
      10_000_000,
    ),
  );
  assert.deepEqual(
    report.rows.map(({ type, before, after: afterValues }) => ({
      type,
      before: before.values,
      after: afterValues,
    })),
    accountActions.map(({ type = 'userAccountAction', field, values }) => ({
      type,
      before: { [field]: values[0] },
      after: { [field]: values[1] },
    })),
  );
});

test('a report reads the files of a real account run', async () => {
  const cases = [
    ['suspend', 'suspended', [value(false), value(true)]],
    ['reactivate', 'suspended', [value(true), value(false)]],
    [
      'move-org-unit',
      'orgUnitPath',
      [value('/Schools/A'), value('/Schools/B')],
    ],
    [
      'require-password-change',
      'changePasswordAtNextLogin',
      [notApplicable, notApplicable],
    ],
  ];
  for (const [action, field, [beforeValue, afterValue]] of cases) {
    const userIds = ['user-1', 'user-2'];
    const directory = accountDirectory(batchDouble, userIds);
    // Google removed the second user after the preview.
    directory.users.delete('user-2');
    const run = await startAccountRun(location, { action, userIds, directory });
    await run.complete();
    // The frame writes one index row for each user, and the report reads the files of that row.
    const [[, , recorded]] = run.database.valuesOf('record_entity_jobs');
    const reports = {};
    for (const { itemKey, batch, outcome } of JSON.parse(recorded)) {
      const row = indexRow({
        jobId: run.jobId,
        executionId: run.executionId,
        type: 'userAccountAction',
        itemKey,
        batch,
        outcome,
      });
      const report = await readOne(row);
      reports[itemKey] = [report.before.values, report.after];
    }
    assert.deepEqual(
      reports,
      {
        'user-1': [{ [field]: beforeValue }, { [field]: afterValue }],
        'user-2': [
          { [field]: beforeValue },
          {
            [field]: afterValue === notApplicable ? notApplicable : unavailable,
          },
        ],
      },
      action,
    );
  }
});

test('an account row without a success entry holds its before value alone', async () => {
  for (const entry of accountActions)
    for (const options of [{ outcome: 'failed' }, { resultFile: false }])
      assert.deepEqual(
        await accountReport(entry, options),
        {
          before: { [entry.field]: entry.values[0] },
          after: {
            [entry.field]:
              entry.values[1].state === 'value' ? unavailable : notApplicable,
          },
        },
        `${entry.action} ${JSON.stringify(options)}`,
      );
});

test('an account row without its job file breaks no report and invents no value', async () => {
  for (const entry of accountActions) {
    const written =
      entry.values[1].state === 'value'
        ? {
            suspended: value(entry.entry.observed.suspended),
            orgUnitPath: value(entry.entry.observed.orgUnitPath),
          }
        : null;
    // The success entry names the two actions without a value. For the three others it holds both
    // written columns, and no file names the one that the job changed.
    assert.deepEqual(
      await accountReport(entry, { jobFile: false }),
      written === null
        ? {
            before: { [entry.field]: notApplicable },
            after: { [entry.field]: notApplicable },
          }
        : {
            before: { suspended: unavailable, orgUnitPath: unavailable },
            after: written,
          },
      entry.action,
    );
    // Without both files, only the type is known. The reset has one action.
    assert.deepEqual(
      await accountReport(entry, { jobFile: false, resultFile: false }),
      entry.action === 'reset-password'
        ? {
            before: { [entry.field]: notApplicable },
            after: { [entry.field]: notApplicable },
          }
        : { before: {}, after: {} },
      entry.action,
    );
  }
});

test('S5-B6 a change report of one user import shows three before and after pairs for each outcome', async () => {
  const value = (nested) => ({ state: 'value', value: nested });
  const unavailable = { state: 'unavailable' };
  const before = {
    suspended: value(false),
    orgUnitPath: value('/Schools/A'),
    'attr:School.Year': value('2025'),
  };
  const after = {
    suspended: value(true),
    orgUnitPath: value('/Schools/B'),
    'attr:School.Year': value('2026'),
  };
  const item = {
    row: 2,
    primaryEmail: 'u1@example.org',
    changes: [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
      { type: 'org-unit', currentValue: '/Schools/A', newValue: '/Schools/B' },
      {
        type: 'attribute',
        attribute: 'attr:School.Year',
        label: 'Year',
        currentValue: '2025',
        newValue: '2026',
      },
    ],
  };
  for (const outcome of [
    'succeeded',
    'failed',
    'unknown',
    'skipped',
    'cancelled',
    'expired',
  ]) {
    const jobId = randomUUID();
    const executionId = randomUUID();
    await writeConfig(jobId, 'userImportApply', 'users', [{ u1: item }]);
    const entry =
      outcome === 'succeeded'
        ? { u1: { outcome: 'succeeded' } }
        : {
            u1: {
              error:
                outcome === 'unknown'
                  ? 'unknown'
                  : outcome === 'skipped'
                    ? 'skipped'
                    : outcome === 'cancelled'
                      ? 'cancelled'
                      : outcome === 'expired'
                        ? 'expired'
                        : 'not-found',
              outcome: outcome === 'cancelled' ? 'failed' : outcome,
              // A failed or unknown user never shows an applied value as saved.
              applied: { orgUnitPath: '/Schools/B' },
            },
          };
    await writeResults(jobId, executionId, {
      success: outcome === 'succeeded' ? [entry] : [],
      failure: outcome === 'succeeded' ? [] : [entry],
    });
    const row = indexRow({
      jobId,
      executionId,
      type: 'userImportApply',
      itemKey: 'u1',
      outcome,
    });
    const report = await readOne(row);
    assert.deepEqual(report.before.values, before, outcome);
    assert.deepEqual(
      report.after,
      outcome === 'succeeded'
        ? after
        : {
            suspended: unavailable,
            orgUnitPath: unavailable,
            'attr:School.Year': unavailable,
          },
      outcome,
    );
  }
});

test('aggregateDataset joins the batch rows newest first and a retry writes no second file', async () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const rows = [
    { ordinal: 0, row: reportRowOf('UPD-801', at(-3_000)) },
    { ordinal: 1, row: reportRowOf('UPD-802', at(-1_000)) },
    { ordinal: 2, row: reportRowOf('UPD-803', at(-2_000)) },
  ];
  await writeBatch(jobId, executionId, 'readEntityChanges', 0, {
    success: [{ 0: rows[0].row }],
    failure: [],
  });
  await writeBatch(jobId, executionId, 'readEntityChanges', 1, {
    success: [{ 1: rows[1].row }, { 2: rows[2].row }],
    failure: [],
  });
  const context = {
    ...readerContext(),
    jobId,
    executionId,
    step: 'aggregateDataset',
    displayId: 'RPT-002',
  };
  const files = {
    store,
    own: async () => null,
    result: async (step, batch) => {
      if (step !== 'readEntityChanges') return null;
      const path = batchResultsPath(jobId, executionId, step, batch);
      return (await store.exists(path))
        ? await store.readJson(path, 10_000_000)
        : null;
    },
    batches: (step) => (step === 'readEntityChanges' ? 2 : 0),
  };
  const first = await aggregate.run(context, files);
  assert.deepEqual(first.failure, []);
  assert.equal(first.success.length, 1);
  const facts = first.success[0]['report.json'];
  assert.equal(facts.rows, 3);
  const path = reportPath(jobId, executionId);
  const raw = await readFile(join(location, 'jobs', path), 'utf8');
  assert.ok(raw.endsWith('\n'));
  assert.equal(facts.sizeBytes, Buffer.byteLength(raw, 'utf8'));
  const report = auditReportFileSchema.parse(JSON.parse(raw));
  assert.deepEqual(
    report.rows.map((entry) => entry.displayId),
    ['UPD-802', 'UPD-803', 'UPD-801'],
  );
  assert.deepEqual(report.rows, [rows[1].row, rows[2].row, rows[0].row]);

  const folder = join(location, 'jobs', jobId, executionId);
  const filesBefore = (await readdir(folder)).sort();
  assert.deepEqual(filesBefore, ['readEntityChanges', 'report.json']);
  const second = await aggregate.run(context, files);
  assert.deepEqual(second, first);
  assert.equal(await readFile(join(location, 'jobs', path), 'utf8'), raw);
  assert.deepEqual((await readdir(folder)).sort(), filesBefore);
});

test('aggregateDataset orders rows inside one millisecond by their full timestamp precision', async () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const second = at(0).slice(0, 19);
  const rows = [
    { ordinal: 0, row: reportRowOf('UPD-811', `${second}.000100Z`) },
    { ordinal: 1, row: reportRowOf('UPD-812', `${second}.000900Z`) },
    { ordinal: 2, row: reportRowOf('UPD-813', `${second}.000500Z`) },
  ];
  await writeBatch(jobId, executionId, 'readEntityChanges', 0, {
    success: [{ 0: rows[0].row }, { 1: rows[1].row }],
    failure: [],
  });
  await writeBatch(jobId, executionId, 'readEntityChanges', 1, {
    success: [{ 2: rows[2].row }],
    failure: [],
  });
  const context = {
    ...readerContext(),
    jobId,
    executionId,
    step: 'aggregateDataset',
    displayId: 'RPT-003',
  };
  const files = {
    store,
    own: async () => null,
    result: async (step, batch) => {
      if (step !== 'readEntityChanges') return null;
      const path = batchResultsPath(jobId, executionId, step, batch);
      return (await store.exists(path))
        ? await store.readJson(path, 10_000_000)
        : null;
    },
    batches: (step) => (step === 'readEntityChanges' ? 2 : 0),
  };
  const result = await aggregate.run(context, files);
  assert.deepEqual(result.failure, []);
  const report = auditReportFileSchema.parse(
    await store.readJson(reportPath(jobId, executionId), 10_000_000),
  );
  assert.deepEqual(
    report.rows.map((entry) => entry.displayId),
    ['UPD-812', 'UPD-813', 'UPD-811'],
  );
  assert.deepEqual(report.rows, [rows[1].row, rows[2].row, rows[0].row]);
});

test('OU access: the two change report types hold no item actions', () => {
  assert.deepEqual(
    definitions.map((definition) => [definition.type, definition.itemActions]),
    [
      ['deviceChangeReport', null],
      ['userChangeReport', null],
    ],
  );
});
