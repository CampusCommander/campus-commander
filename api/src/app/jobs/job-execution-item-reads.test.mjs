import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  jobDetailSchema,
  jobOperationIdSchema,
  jobOperationSchema,
} from '@campus/application-contracts';
import { JobExecutionItemReads } from './job-execution-item-reads.ts';

/**
 * The detail, the operations page, and Reconcile of a new-model job with an item map entry
 * (design sections 9 and 10, slice 10b). The database double answers by a needle of the statement
 * text, so the test sees the parameters that each statement receives and the order of the reads.
 */

const JOB = '11111111-1111-4111-8111-111111111111';
const EXECUTION = '22222222-2222-4222-8222-222222222222';
const REQUESTER = '33333333-3333-4333-8333-333333333333';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = 'C0123456';
const CORRELATION = '55555555-5555-4555-8555-555555555555';
const AT = '2026-12-01T12:00:00.000Z';

/** The session that the reads take. They read the identity and its permission version only. */
const session = () => ({ identity: { id: ACTOR, permissionVersion: 7 } });

/** One job row as the visibility read answers it. */
const visibleJob = (overrides = {}) => ({
  job_id: JOB,
  display_id: 'UPD-006',
  type: 'deviceUpdate',
  action: 'annotated-location',
  target_count: 5,
  batch_size: 2,
  customer_id: CUSTOMER,
  requested_by: REQUESTER,
  changed_at: new Date(AT),
  ...overrides,
});

/** The six settled counts of one job, as the count statement answers them. */
const counts = (overrides = {}) => ({
  succeeded: 2,
  failed: 1,
  unknown: 1,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  ...overrides,
});

/** One J17 row of the operations page, as the page statement answers it. */
const operationRow = (operationNumber, fieldPosition, overrides = {}) => ({
  operation_number: operationNumber,
  field_position: fieldPosition,
  device_id: `device-${operationNumber}`,
  serial_number: `SN-${operationNumber}`,
  org_unit_path: '/Schools/A',
  field: fieldPosition === 0 ? null : 'annotatedLocation',
  baseline_value: '/A',
  field_baseline_value: '/A',
  requested_value: '/B',
  field_requested_value: '/B',
  observed_value: '/B',
  field_observed_value: '/B',
  status: 'succeeded',
  outcome_reason: null,
  google_status: null,
  google_reason: null,
  verified_by: 'read-back',
  command_id: null,
  command_state: null,
  command_expires_at: null,
  command_executed_at: null,
  updated_at: new Date(AT),
  action: 'annotated-location',
  ...overrides,
});

/** One sample row, as the samples statement answers it. */
const sampleRow = (operationNumber, overrides = {}) => ({
  operation_number: operationNumber,
  device_id: `device-${operationNumber}`,
  serial_number: `SN-${operationNumber}`,
  outcome_reason: 'device-not-found',
  google_status: 404,
  google_reason: 'notFound',
  field: 'annotatedLocation',
  requested_value: '/B',
  updated_at: new Date(AT),
  ...overrides,
});

/** The database double of one reads test. */
function database(answers = {}) {
  const calls = [];
  let executionQueries = 0;
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push({ text, values });
        if (text.includes('FROM cc.job_executions e')) {
          executionQueries += 1;
          const execution =
            typeof answers.execution === 'function'
              ? answers.execution(executionQueries)
              : answers.execution;
          return {
            rows:
              execution === undefined
                ? [{ execution_id: EXECUTION }]
                : execution === null
                  ? []
                  : [{ execution_id: execution }],
          };
        }
        if (text.includes('count(DISTINCT d.operation_number)')) {
          return { rows: [answers.counts ?? counts()] };
        }
        if (text.includes('DISTINCT ON (i.operation_number)')) {
          return { rows: answers.samples ?? [] };
        }
        if (text.includes('AND d.operation_number=$5')) {
          const operation =
            typeof answers.operation === 'function'
              ? answers.operation()
              : answers.operation;
          return { rows: operation ?? [] };
        }
        if (
          text.includes('ORDER BY d.operation_number,d.field_position LIMIT')
        ) {
          // One page as the statement answers it: the page size plus the extra row.
          const limit = Number(values[values.length - 1]);
          const rows = [];
          for (let index = 1; index <= limit; index += 1)
            rows.push(operationRow(index, 1));
          return {
            rows: answers.operations === undefined ? rows : answers.operations,
          };
        }
        if (text.includes('j.type,j.action')) {
          return {
            rows: answers.job === undefined ? [visibleJob()] : answers.job,
          };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** One base detail answer, as slice 10a's `Jobs.detail` builds it. */
function baseDetail(overrides = {}) {
  return jobDetailSchema.parse({
    jobId: JOB,
    displayId: 'UPD-006',
    revision: 4,
    action: 'update-device-annotations',
    status: 'completed-with-errors',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 5 },
    requestedBy: { id: REQUESTER, displayName: 'Ada Lovelace' },
    createdAt: AT,
    startedAt: AT,
    finishedAt: AT,
    progress: {
      total: 5,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 5,
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    failure: null,
    cancelRequest: null,
    confirmedBy: null,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: null,
    canCancel: false,
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
    correlationId: CORRELATION,
    latestActivity: {
      at: AT,
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    ...overrides,
  });
}

/** One reads service over the doubles. Every call records its own order. */
function reads({
  db = database(),
  detail = async () => baseDetail(),
  refresh = async () => null,
  loader,
  onDetail,
} = {}) {
  const order = [];
  const refreshes = [];
  const service = new JobExecutionItemReads({
    database: db,
    jobs: {
      async detail(...args) {
        order.push('detail');
        if (onDetail) await onDetail();
        return detail(...args);
      },
    },
    loader: loader ?? {
      async load(...args) {
        order.push('load');
        return { jobId: JOB, executionId: null, batches: 0, rows: 0 };
      },
    },
    refresh: {
      async request(...args) {
        refreshes.push(args);
        return refresh(...args);
      },
    },
  });
  return { service, order, refreshes, db };
}

test('the detail counts one row per operation and repeats the pending formula', async () => {
  const db = database({
    counts: counts({ succeeded: 2, failed: 1, unknown: 1 }),
    samples: [sampleRow(2), sampleRow(3)],
  });
  const { service, order } = reads({ db });
  const answer = await service.detail(session(), CUSTOMER, 'UPD-006');
  assert.equal(answer.progress.total, 5);
  assert.equal(answer.progress.succeeded, 2);
  assert.equal(answer.progress.failed, 1);
  assert.equal(answer.progress.unknown, 1);
  // 5 total minus the six settled counts.
  assert.equal(answer.progress.pending, 1);
  assert.deepEqual(order, ['load', 'detail']);
  // The slice 10a fields stay.
  assert.equal(answer.action, 'update-device-annotations');
  assert.equal(answer.correlationId, CORRELATION);
  // The two samples of the statement answer the failed line, and the unknown line is empty.
  assert.deepEqual(
    answer.latestActivity.failed.operations.map((row) => row.operationId),
    ['UPD-006-2', 'UPD-006-3'],
  );
  assert.equal(answer.latestActivity.failed.count, 1);
  assert.equal(answer.latestActivity.unknown.count, 1);
  assert.equal(answer.latestActivity.at, AT);
  // Every sample statement joins cc.jobs and applies the customer and visibility rules.
  const samples = db.calls.filter((call) =>
    call.text.includes('DISTINCT ON (i.operation_number)'),
  );
  assert.deepEqual(
    samples.map((call) => call.values),
    [
      [ACTOR, 7, CUSTOMER, 'UPD-006', 'failed'],
      [ACTOR, 7, CUSTOMER, 'UPD-006', 'unknown'],
    ],
  );
  for (const call of samples) {
    assert.match(call.text, /JOIN cc\.jobs j ON j\.job_id=i\.job_id/);
    assert.match(
      call.text,
      /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
    );
    assert.match(call.text, /j\.customer_id=\$3 AND j\.display_id=\$4/);
  }
});

test('a status sample names its status action and a field sample names none', async () => {
  const db = database({
    samples: [
      sampleRow(2, {
        field: null,
        requested_value: 'DISABLED',
        outcome_reason: null,
      }),
      sampleRow(3, { field: 'notes', requested_value: 'x' }),
    ],
  });
  const { service } = reads({ db });
  const answer = await service.detail(session(), CUSTOMER, 'UPD-006');
  assert.deepEqual(
    answer.latestActivity.failed.operations.map((row) => row.statusAction),
    ['disable', null],
  );
});

test('the operations page answers one page with a cursor of the last kept row', async () => {
  const db = database({
    operations: [operationRow(1, 1), operationRow(2, 1), operationRow(3, 1)],
  });
  const { service } = reads({ db });
  const page = await service.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    false,
    undefined,
    2,
  );
  assert.deepEqual(
    page.operations.map((row) => row.operationId),
    ['UPD-006-1-annotatedLocation', 'UPD-006-2-annotatedLocation'],
  );
  assert.equal(page.nextCursor, '2:1');
  for (const row of page.operations)
    assert.ok(jobOperationIdSchema.safeParse(row.operationId).success);
  const [statement] = db.calls.filter((call) =>
    call.text.includes('ORDER BY d.operation_number,d.field_position LIMIT'),
  );
  // The actor, the customer, the display ID, the filters, the decoded cursor, and the extra row.
  assert.deepEqual(statement.values, [
    ACTOR,
    7,
    CUSTOMER,
    'UPD-006',
    false,
    null,
    null,
    null,
    3,
  ]);
});

test('the operations page passes the attention filter, the numbers filter, and the default page size', async () => {
  const db = database({ operations: [] });
  const { service } = reads({ db });
  const page = await service.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    true,
    undefined,
    100,
    [4, 5],
  );
  assert.equal(page.nextCursor, null);
  const [statement] = db.calls.filter((call) =>
    call.text.includes('ORDER BY d.operation_number,d.field_position LIMIT'),
  );
  assert.deepEqual(statement.values, [
    ACTOR,
    7,
    CUSTOMER,
    'UPD-006',
    true,
    [4, 5],
    null,
    null,
    101,
  ]);
  // A cursor outside the form answers job-not-found, as the pipeline page does.
  await assert.rejects(
    service.operations(session(), CUSTOMER, 'UPD-006', false, 'seven:one'),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse()['reason'] === 'job-not-found',
  );
});

test('a refused caller writes no load row and reads no J17 row', async () => {
  const db = database({ job: [] });
  const { service, order } = reads({ db });
  await assert.rejects(
    service.detail(session(), CUSTOMER, 'UPD-006'),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse()['reason'] === 'job-not-found',
  );
  await assert.rejects(
    service.operations(session(), CUSTOMER, 'UPD-006'),
    (error) => error instanceof NotFoundException,
  );
  assert.deepEqual(order, []);
  assert.deepEqual(
    db.calls.map((call) => call.text.includes('j.type,j.action')),
    [true, true],
  );
});

test('Reconcile starts one deviceSync job for the one device of an unknown operation', async () => {
  const db = database({
    operation: [
      operationRow(7, 1, { status: 'unknown', outcome_reason: 'unknown' }),
    ],
  });
  const { service, refreshes } = reads({ db });
  const granted = [];
  const answer = await service.reconcile(
    session(),
    CUSTOMER,
    'UPD-006',
    7,
    CORRELATION,
    async (action) => granted.push(action),
  );
  assert.equal(answer.operationId, 'UPD-006-7-annotatedLocation');
  assert.equal(answer.outcome, 'unknown');
  assert.deepEqual(granted, ['read', 'update']);
  assert.equal(refreshes.length, 1);
  assert.deepEqual(refreshes[0], [
    session(),
    CUSTOMER,
    ['device-7'],
    CORRELATION,
  ]);
});

test('Reconcile answers even when the device is already claimed', async () => {
  const db = database({
    operation: [
      operationRow(7, 1, { status: 'unknown', field: null, action: 'reboot' }),
    ],
  });
  const { service, refreshes } = reads({ db });
  // A command operation refuses before the claim, so the case uses a status row.
  const status = database({
    operation: [
      operationRow(7, 0, {
        status: 'unknown',
        field: null,
        field_requested_value: null,
        requested_value: 'DISABLED',
        action: 'disable',
      }),
    ],
  });
  const second = reads({ db: status });
  const answer = await second.service.reconcile(
    session(),
    CUSTOMER,
    'UPD-006',
    7,
    CORRELATION,
    async () => undefined,
  );
  assert.equal(answer.operation, 'disable');
  assert.equal(second.refreshes.length, 1);
  await assert.rejects(
    service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error instanceof ConflictException &&
      error.getResponse()['reason'] === 'reconcile-unsupported',
  );
  // The command refusal starts no job.
  assert.equal(refreshes.length, 0);
});

test('Reconcile refuses a command row, a settled row, and a missing row in order', async () => {
  const command = database({
    operation: [
      operationRow(7, 0, {
        status: 'unknown',
        field: null,
        action: 'reboot',
        command_id: '111',
        command_state: 'sent',
      }),
    ],
  });
  const granted = [];
  const { service, refreshes } = reads({ db: command });
  await assert.rejects(
    service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async (action) => granted.push(action),
    ),
    (error) =>
      error instanceof ConflictException &&
      error.getResponse()['reason'] === 'reconcile-unsupported',
  );
  assert.deepEqual(granted, ['read']);
  assert.equal(refreshes.length, 0);

  const settled = database({ operation: [operationRow(7, 1)] });
  const second = reads({ db: settled });
  await assert.rejects(
    second.service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error instanceof ConflictException &&
      error.getResponse()['reason'] === 'operation-settled',
  );
  assert.equal(second.refreshes.length, 0);

  const missing = database({ operation: [] });
  const third = reads({ db: missing });
  await assert.rejects(
    third.service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse()['reason'] === 'operation-not-found',
  );
  assert.equal(third.refreshes.length, 0);
});

test('Reconcile refuses a status action without its own grant', async () => {
  const db = database({
    operation: [
      operationRow(7, 0, {
        status: 'unknown',
        field: null,
        requested_value: 'DISABLED',
        action: 'disable',
      }),
    ],
  });
  const { service, refreshes } = reads({ db });
  await assert.rejects(
    service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async (action) => {
        if (action === 'status')
          throw new ForbiddenException({ reason: 'forbidden' });
      },
    ),
    (error) => error instanceof ForbiddenException,
  );
  assert.equal(refreshes.length, 0);
});

test('Reconcile keeps the refusal of the scope filter and maps another start fault to 503', async () => {
  const db = database({
    operation: [operationRow(7, 1, { status: 'unknown' })],
  });
  const denied = reads({
    db,
    refresh: async () => {
      throw new ForbiddenException({ reason: 'forbidden' });
    },
  });
  await assert.rejects(
    denied.service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) => error instanceof ForbiddenException,
  );

  const failed = reads({
    db: database({ operation: [operationRow(7, 1, { status: 'unknown' })] }),
    refresh: async () => {
      throw new Error('The job start failed.');
    },
  });
  await assert.rejects(
    failed.service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error.getStatus() === 503 &&
      error.getResponse()['reason'] === 'reconcile-unavailable',
  );
});

test('Reconcile keeps the original job and its rows unchanged', async () => {
  const db = database({
    operation: [operationRow(7, 1, { status: 'unknown' })],
  });
  const { service } = reads({ db });
  await service.reconcile(
    session(),
    CUSTOMER,
    'UPD-006',
    7,
    CORRELATION,
    async () => undefined,
  );
  // The only statements are the visibility read, the page-row read, and the load statements.
  const writes = db.calls.filter(
    (call) =>
      call.text.includes('UPDATE') ||
      call.text.includes('INSERT') ||
      call.text.includes('DELETE'),
  );
  assert.deepEqual(writes, []);
});

test('R3: detail samples bound outcomeReason and googleReason independently within the wire limits', async () => {
  const db = database({
    counts: counts({ failed: 3, unknown: 0 }),
    samples: [
      sampleRow(2, { outcome_reason: 'r'.repeat(65), google_reason: null }),
      sampleRow(3, { outcome_reason: null, google_reason: 'g'.repeat(257) }),
      sampleRow(4, {
        outcome_reason: 'quota',
        google_reason: 'denied',
      }),
    ],
  });
  const { service } = reads({ db });
  const answer = await service.detail(session(), CUSTOMER, 'UPD-006');
  const rows = answer.latestActivity.failed.operations;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].outcomeReason, 'r'.repeat(64));
  assert.equal(rows[0].googleReason, null);
  assert.equal(rows[1].outcomeReason, null);
  assert.equal(rows[1].googleReason, 'g'.repeat(256));
  assert.equal(rows[2].outcomeReason, 'quota');
  assert.equal(rows[2].googleReason, 'denied');
});

test('R3: operations rows keep the exact bounds and an ordinary row verbatim', async () => {
  const db = database({
    operations: [
      operationRow(1, 1, {
        outcome_reason: 'r'.repeat(65),
        google_reason: null,
      }),
      operationRow(2, 1, {
        outcome_reason: null,
        google_reason: 'g'.repeat(257),
      }),
      operationRow(3, 1, {
        outcome_reason: 'r'.repeat(64),
        google_reason: 'g'.repeat(256),
      }),
      operationRow(4, 1, {
        outcome_reason: 'quota',
        google_reason: 'denied',
      }),
    ],
  });
  const { service } = reads({ db });
  const page = await service.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    false,
    undefined,
    100,
  );
  assert.equal(page.operations[0].outcomeReason, 'r'.repeat(64));
  assert.equal(page.operations[0].googleReason, null);
  assert.equal(page.operations[1].outcomeReason, null);
  assert.equal(page.operations[1].googleReason, 'g'.repeat(256));
  assert.equal(page.operations[2].outcomeReason, 'r'.repeat(64));
  assert.equal(page.operations[2].googleReason, 'g'.repeat(256));
  assert.equal(page.operations[3].outcomeReason, 'quota');
  assert.equal(page.operations[3].googleReason, 'denied');
});

test('R3: Reconcile bounds a long Google reason inside the unchanged wire schema', async () => {
  const db = database({
    operation: [
      operationRow(7, 1, {
        status: 'unknown',
        outcome_reason: 'unknown',
        google_reason: 'g'.repeat(257),
      }),
    ],
  });
  const { service } = reads({ db });
  const answer = await service.reconcile(
    session(),
    CUSTOMER,
    'UPD-006',
    7,
    CORRELATION,
    async () => undefined,
  );
  assert.equal(answer.outcomeReason, 'unknown');
  assert.equal(answer.googleReason, 'g'.repeat(256));
  assert.equal(jobOperationSchema.safeParse(answer).success, true);
});

test('R4: detail retries when a new execution appears before and during the reads', async () => {
  const E1 = EXECUTION;
  const E2 = '66666666-6666-4666-8666-666666666666';
  const db = database({
    // Attempt 1: pre-load E1, then the new execution appears before any count.
    execution: (call) => (call === 1 ? E1 : E2),
    counts: counts({ unknown: 0 }),
  });
  const loads = [];
  let detailCalls = 0;
  const loader = {
    async load() {
      loads.push('load');
      return {
        jobId: JOB,
        executionId: loads.length === 1 ? null : E2,
        batches: loads.length === 1 ? 0 : 1,
        rows: loads.length === 1 ? 0 : 1,
      };
    },
  };
  const { service } = reads({
    db,
    loader,
    detail: async () => {
      detailCalls += 1;
      return baseDetail({
        status: detailCalls === 1 ? 'completed-with-errors' : 'queued',
      });
    },
  });
  const answer = await service.detail(session(), CUSTOMER, 'UPD-006');
  assert.equal(answer.status, 'queued');
  assert.equal(answer.progress.unknown, 0);
  assert.equal(loads.length, 2);
  assert.equal(detailCalls, 2);
  // The mismatch refuses before any count or sample statement runs.
  assert.equal(
    db.calls.filter((call) =>
      call.text.includes('count(DISTINCT d.operation_number)'),
    ).length,
    1,
  );
});

test('R4: operations retries when a new execution appears after the load', async () => {
  const E1 = EXECUTION;
  const E2 = '66666666-6666-4666-8666-666666666666';
  const db = database({
    // Attempt 1: pre-load E1, then the new execution appears before the page query.
    execution: (call) => (call === 1 ? E1 : E2),
    operations: [operationRow(1, 1, { status: 'pending' })],
  });
  let loads = 0;
  const loader = {
    async load() {
      loads += 1;
      return {
        jobId: JOB,
        executionId: loads === 1 ? null : E2,
        batches: loads === 1 ? 0 : 1,
        rows: loads === 1 ? 0 : 1,
      };
    },
  };
  const { service } = reads({ db, loader });
  const page = await service.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    false,
    undefined,
    100,
  );
  assert.equal(loads, 2);
  assert.deepEqual(
    page.operations.map((operation) => operation.outcome),
    ['pending'],
  );
  assert.equal(
    db.calls.filter((call) =>
      call.text.includes('ORDER BY d.operation_number,d.field_position LIMIT'),
    ).length,
    1,
  );
});

test('R4: Reconcile retries when a new execution appears after the load', async () => {
  const E1 = EXECUTION;
  const E2 = '66666666-6666-4666-8666-666666666666';
  const db = database({
    execution: (call) => (call <= 2 ? E1 : E2),
    operation: [operationRow(7, 1, { status: 'pending' })],
  });
  let loads = 0;
  const loader = {
    async load() {
      loads += 1;
      return {
        jobId: JOB,
        executionId: loads === 1 ? null : E2,
        batches: loads === 1 ? 0 : 1,
        rows: loads === 1 ? 0 : 1,
      };
    },
  };
  const { service, refreshes } = reads({ db, loader });
  await assert.rejects(
    service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error instanceof ConflictException &&
      error.getResponse()['reason'] === 'operation-settled',
  );
  assert.equal(loads, 2);
  assert.equal(refreshes.length, 0);
});

test('R4: Reconcile retries when a new execution appears before the refresh callback', async () => {
  const E1 = EXECUTION;
  const E2 = '66666666-6666-4666-8666-666666666666';
  let operationCalls = 0;
  const db = database({
    // Attempt 1: three checks see E1, then the pre-refresh check sees E2.
    execution: (call) => (call <= 3 ? E1 : E2),
    operation: () => {
      operationCalls += 1;
      return operationCalls === 1
        ? [operationRow(7, 1, { status: 'unknown' })]
        : [operationRow(7, 1, { status: 'pending' })];
    },
  });
  let loads = 0;
  const loader = {
    async load() {
      loads += 1;
      return {
        jobId: JOB,
        executionId: loads === 1 ? null : E2,
        batches: loads === 1 ? 0 : 1,
        rows: loads === 1 ? 0 : 1,
      };
    },
  };
  const { service, refreshes } = reads({ db, loader });
  await assert.rejects(
    service.reconcile(
      session(),
      CUSTOMER,
      'UPD-006',
      7,
      CORRELATION,
      async () => undefined,
    ),
    (error) =>
      error instanceof ConflictException &&
      error.getResponse()['reason'] === 'operation-settled',
  );
  assert.equal(loads, 2);
  assert.equal(operationCalls, 2);
  assert.equal(refreshes.length, 0);
});
