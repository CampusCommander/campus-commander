import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { jobBatchInputFileSchema } from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { JobDetailLoader } from './job-detail-loader.ts';
import { JobDetailReads } from './job-detail-reads.ts';
import { JobPlanner } from './job-planner.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const LINKED = '22222222-2222-4222-8222-222222222222';
const REQUESTER = '33333333-3333-4333-8333-333333333333';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = 'C0123456';

/** The columns `j.*` expands in a job statement. */
const jobColumns = new Set([
  'job_id',
  'display_id',
  'customer_id',
  'kind',
  'scope_kind',
  'entity_type',
  'status',
  'requested_by',
  'generation',
  'target_count',
  'target_org_unit_paths',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'expired',
  'cancelled',
  'cancel_requested_at',
  'cancel_requested_by',
  'phase',
  'phase_done',
  'phase_total',
  'failure',
  'revision',
  'changed_at',
  'correlation_id',
  'created_at',
  'admitted_at',
  'started_at',
  'finished_at',
  'batch_count',
  // The new-model columns of migrations 040 and 042.
  'type',
  'workflow',
  'config_path',
  'action',
]);

/** The columns that `x.*` expands: the latest execution of a new-model job. */
const executionColumns = new Set([
  'execution_id',
  'execution_number',
  'execution_status',
  'execution_current_step',
  'execution_success_count',
  'execution_failure_count',
  'execution_failure',
  'execution_started_at',
  'execution_finished_at',
  'execution_cancel_requested_at',
  'execution_cancel_requested_by',
]);

/** One job row as PostgreSQL returns it, projected on the columns of the statement. */
function jobRow(overrides = {}) {
  return {
    job_id: JOB,
    display_id: 'UPD-006',
    customer_id: CUSTOMER,
    kind: 'device-update',
    scope_kind: 'devices',
    entity_type: 'device',
    status: 'running',
    requested_by: REQUESTER,
    requested_by_name: 'Ada Lovelace',
    generation: 1,
    target_count: 3,
    target_org_unit_paths: ['/Schools/A'],
    succeeded: 1,
    failed: 1,
    unknown: 1,
    skipped: 0,
    expired: 0,
    failure: null,
    revision: 4,
    changed_at: new Date('2026-12-01T12:00:00.000Z'),
    correlation_id: '55555555-5555-4555-8555-555555555555',
    created_at: new Date('2026-12-01T11:59:00.000Z'),
    admitted_at: new Date('2026-12-01T11:59:01.000Z'),
    started_at: new Date('2026-12-01T11:59:02.000Z'),
    finished_at: null,
    batch_count: 2,
    confirmed_by: null,
    changes: null,
    deprovision_reason: null,
    confirmed_by_name: null,
    preview_display_id: null,
    ...overrides,
  };
}

/** The header row of one statement: the `j.*` columns and the columns that the text names. */
function headerRow(text, stored) {
  const expandsExecution = text.includes('x.*');
  return Object.fromEntries(
    Object.entries(stored).filter(
      ([column]) =>
        jobColumns.has(column) ||
        (expandsExecution && executionColumns.has(column)) ||
        new RegExp(`\\b${column}\\b`).test(text),
    ),
  );
}

const session = () => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-01T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

/** A database whose answers match a needle of the statement text. Every call is recorded. */
function database(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        const used = new Set(
          [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
        );
        const highest = used.size ? Math.max(...used) : 0;
        if (used.size !== highest || highest !== values.length)
          throw Object.assign(
            new Error(
              `bind message supplies ${values.length} parameters, but prepared statement requires ${highest}`,
            ),
            { code: '08P01' },
          );
        for (const [needle, answer] of routes) {
          if (text.includes(needle))
            return {
              rows:
                typeof answer === 'function' ? answer(values, text) : answer,
            };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

const statements = (db) => db.calls.map(([text]) => text);

/** The loader over the same database. Its begin answers no changed batch, so the table is warm. */
function loaderOf(
  db,
  store = {
    reads: [],
    openReadWithin: () => assert.fail('no file read'),
  },
) {
  return new JobDetailLoader({
    database: db,
    transaction: (run) => run(db.connection),
    storage: store,
  });
}

/** The routes of a warm load: begin answers no changed batch, and finish sets the read time. */
const warmLoaderRoutes = () => [
  ['cc.begin_job_detail_load', []],
  ['cc.finish_job_detail_load', [{ result: '2026-12-01T12:00:01.000Z' }]],
];

/** The job row that the service reads before it loads. */
const pipelineRow = (overrides = {}) =>
  headerRow('j.batch_count,j.changed_at,j.failed,j.unknown', jobRow(overrides));

test('detail loads first, then answers the header with the samples of the table', async () => {
  const failed = [
    {
      operation_number: 4,
      field_position: 1,
      device_id: 'device-4',
      serial_number: 'SN-4',
      outcome_reason: 'google-permission-denied',
      google_status: 403,
      google_reason: 'The caller lacks the permission.',
      updated_at: new Date('2026-12-01T12:02:00.000Z'),
    },
  ];
  const unknown = [
    {
      operation_number: 2,
      device_id: 'device-2',
      serial_number: 'SN-2',
      outcome_reason: null,
      google_status: null,
      google_reason: null,
      updated_at: new Date('2026-12-01T12:01:00.000Z'),
    },
  ];
  const db = database([
    ['j.batch_count,j.changed_at,j.failed,j.unknown', [pipelineRow()]],
    ...warmLoaderRoutes(),
    [
      'LEFT JOIN cc.device_update_jobs u',
      (values, text) => [headerRow(text, jobRow())],
    ],
    [
      'FROM cc.job_detail_items i',
      (values) => (values[1] === 'failed' ? failed : unknown),
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const detail = await reads.detail(session(), CUSTOMER, 'UPD-006');
  const order = statements(db);
  // The visibility read and the load come before the header read.
  assert.match(order[0], /j\.batch_count,j\.changed_at/);
  assert.match(order[1], /cc\.begin_job_detail_load/);
  assert.match(order[2], /cc\.finish_job_detail_load/);
  assert.match(order[3], /LEFT JOIN cc\.device_update_jobs u/);
  // The samples read the table, not the old operations table.
  assert.equal(
    order.filter((text) => text.includes('FROM cc.job_detail_items i')).length,
    2,
  );
  assert.deepEqual(
    detail.latestActivity.failed.operations.map((operation) => [
      operation.operationId,
      operation.deviceId,
      operation.serialNumber,
      operation.outcomeReason,
      operation.googleStatus,
    ]),
    [['UPD-006-4', 'device-4', 'SN-4', 'google-permission-denied', 403]],
  );
  assert.deepEqual(detail.latestActivity.unknown.operations, [
    {
      operationId: 'UPD-006-2',
      deviceId: 'device-2',
      serialNumber: 'SN-2',
      updatedAt: '2026-12-01T12:01:00.000Z',
    },
  ]);
  // The counters come from the header, never from the samples.
  assert.equal(detail.latestActivity.failed.count, 1);
  assert.equal(detail.latestActivity.unknown.count, 1);
});

test('a failed status sample names its action, and a field or command sample names none', async () => {
  const sample = (overrides) => ({
    device_id: 'device-2',
    serial_number: 'SN-2',
    outcome_reason: 'google-invalid-request',
    google_status: 400,
    google_reason: 'The request is invalid.',
    updated_at: new Date('2026-12-01T12:02:00.000Z'),
    ...overrides,
  });
  const failed = [
    sample({
      operation_number: 3,
      field_position: 0,
      field: null,
      requested_value: 'ACTIVE',
    }),
    sample({
      operation_number: 4,
      field_position: 1,
      field: 'notes',
      requested_value: 'Room 4',
    }),
    sample({
      operation_number: 5,
      field_position: 0,
      field: null,
      requested_value: null,
    }),
  ];
  const header = jobRow({
    kind: 'device-import-apply',
    display_id: 'CHG-003',
    action: 'import-changes',
    target_count: 13,
    device_count: 12,
    failed: 3,
  });
  const db = database([
    [
      'j.batch_count,j.changed_at,j.failed,j.unknown',
      [
        pipelineRow({
          kind: 'device-import-apply',
          display_id: 'CHG-003',
          action: 'import-changes',
        }),
      ],
    ],
    ...warmLoaderRoutes(),
    [
      'LEFT JOIN cc.device_update_jobs u',
      (values, text) => [headerRow(text, header)],
    ],
    [
      'FROM cc.job_detail_items i',
      (values) => (values[1] === 'failed' ? failed : []),
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const detail = await reads.detail(session(), CUSTOMER, 'CHG-003');
  assert.deepEqual(
    detail.latestActivity.failed.operations.map((operation) => [
      operation.operationId,
      operation.statusAction,
    ]),
    [
      ['CHG-003-3', 'reenable'],
      ['CHG-003-4', null],
      ['CHG-003-5', null],
    ],
  );
  // The detail heading of the import job counts devices, and its progress counts items.
  assert.equal(detail.scope.deviceCount, 12);
  assert.equal(detail.progress.total, 13);
  // The samples statement reads the item type and the value that names a status action.
  const [[sampleSql]] = db.calls.filter(([text]) =>
    text.includes('FROM cc.job_detail_items i'),
  );
  assert.match(sampleSql, /i\.field/);
  assert.match(sampleSql, /i\.requested_value/);
});

test('detail answers one header snapshot when the header moves during the load', async () => {
  // The visibility read sees a settled count of zero. The header moves while the load runs, and
  // the header that `Jobs.detail` reads after the load is the one snapshot of the answer.
  const before = pipelineRow({
    failed: 0,
    unknown: 0,
    changed_at: new Date('2026-12-01T12:00:00.000Z'),
  });
  const after = jobRow({
    failed: 1,
    unknown: 0,
    changed_at: new Date('2026-12-01T12:10:00.000Z'),
  });
  const failed = [
    {
      operation_number: 4,
      device_id: 'device-4',
      serial_number: 'SN-4',
      outcome_reason: 'google-permission-denied',
      google_status: 403,
      google_reason: 'The caller lacks the permission.',
      updated_at: new Date('2026-12-01T12:09:00.000Z'),
    },
  ];
  const db = database([
    ['j.batch_count,j.changed_at,j.failed,j.unknown', [before]],
    ...warmLoaderRoutes(),
    [
      'LEFT JOIN cc.device_update_jobs u',
      (values, text) => [headerRow(text, after)],
    ],
    [
      'FROM cc.job_detail_items i',
      (values) => (values[1] === 'failed' ? failed : []),
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const detail = await reads.detail(session(), CUSTOMER, 'UPD-006');
  // The counters and the time name the header that the response carries, not the earlier read.
  assert.equal(detail.progress.failed, 1);
  assert.equal(detail.latestActivity.failed.count, 1);
  assert.equal(detail.latestActivity.unknown.count, 0);
  assert.equal(detail.latestActivity.at, '2026-12-01T12:10:00.000Z');
  assert.equal(detail.latestActivity.failed.operations.length, 1);
  assert.equal(
    detail.latestActivity.failed.operations[0].operationId,
    'UPD-006-4',
  );
});

test('detail answers 404 for a job without a batch count and loads nothing', async () => {
  const db = database([
    [
      'j.batch_count,j.changed_at,j.failed,j.unknown',
      [pipelineRow({ batch_count: null })],
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  await assert.rejects(
    () => reads.detail(session(), CUSTOMER, 'UPD-006'),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(
    statements(db).filter((text) => text.includes('cc.begin_job_detail_load'))
      .length,
    0,
  );
});

test('a caller outside the job visibility answers 404 and loads nothing', async () => {
  const db = database([['j.batch_count,j.changed_at,j.failed,j.unknown', []]]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  await assert.rejects(
    () =>
      reads.operations(session(), CUSTOMER, 'UPD-006', false, undefined, 100),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(
    statements(db).filter((text) => text.includes('cc.begin_job_detail_load'))
      .length,
    0,
  );
});

test('a refused detail table read answers forbidden', async () => {
  const db = database([
    ['j.batch_count,j.changed_at,j.failed,j.unknown', [pipelineRow()]],
    ...warmLoaderRoutes(),
    [
      'LEFT JOIN cc.device_update_jobs u',
      () => {
        throw Object.assign(new Error('permission denied'), { code: '42501' });
      },
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  await assert.rejects(
    () => reads.detail(session(), CUSTOMER, 'UPD-006'),
    (error) => error instanceof ForbiddenException,
  );
});

test('operations pages by operation number and position', async () => {
  const rows = [
    {
      operation_number: 4,
      field_position: 1,
      device_id: 'device-4',
      serial_number: 'SN-4',
      org_unit_path: '/Schools/A',
      field: 'annotatedLocation',
      baseline_value: '/Schools/A',
      requested_value: '/Schools/B',
      observed_value: '/Schools/B',
      field_baseline_value: '/Schools/A',
      field_requested_value: '/Schools/B',
      field_observed_value: '/Schools/B',
      status: 'succeeded',
      outcome_reason: null,
      google_status: 200,
      google_reason: null,
      verified_by: 'read-back',
      command_id: null,
      command_state: null,
      command_expires_at: null,
      command_executed_at: null,
      updated_at: new Date('2026-12-01T12:02:00.000Z'),
      action: 'annotated-location',
    },
    {
      operation_number: 4,
      field_position: 4,
      device_id: 'device-4',
      serial_number: 'SN-4',
      org_unit_path: '/Schools/A',
      field: 'notes',
      baseline_value: 'old',
      requested_value: 'new',
      observed_value: 'new',
      field_baseline_value: 'old',
      field_requested_value: 'new',
      field_observed_value: 'new',
      status: 'succeeded',
      outcome_reason: null,
      google_status: 200,
      google_reason: null,
      verified_by: 'read-back',
      command_id: null,
      command_state: null,
      command_expires_at: null,
      command_executed_at: null,
      updated_at: new Date('2026-12-01T12:02:00.000Z'),
      action: 'annotated-location',
    },
  ];
  const db = database([
    ['j.batch_count,j.changed_at,j.failed,j.unknown', [pipelineRow()]],
    ...warmLoaderRoutes(),
    ['FROM cc.job_detail_items d', rows],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  // One row over the limit answers the cursor of the last returned row.
  const first = await reads.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    true,
    '2:0',
    1,
    [4],
  );
  assert.equal(first.operations.length, 1);
  assert.equal(first.operations[0].operationId, 'UPD-006-4-annotatedLocation');
  assert.equal(first.operations[0].baselineValue, '/Schools/A');
  assert.equal(first.operations[0].requestedValue, '/Schools/B');
  assert.equal(first.operations[0].observedValue, '/Schools/B');
  assert.equal(first.nextCursor, '4:1');
  const page = db.calls.find(([text]) =>
    text.includes('FROM cc.job_detail_items d'),
  );
  // Attention, the number list, the cursor, and one over the page size reach the statement.
  assert.deepEqual(page[1].slice(4), [true, [4], 2, 0, 2]);
});

test('operations keeps the default of 100 and the limit of 1,000', async () => {
  const db = database([
    ['j.batch_count,j.changed_at,j.failed,j.unknown', [pipelineRow()]],
    ...warmLoaderRoutes(),
    ['FROM cc.job_detail_items d', []],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  await reads.operations(session(), CUSTOMER, 'UPD-006');
  await reads.operations(
    session(),
    CUSTOMER,
    'UPD-006',
    false,
    undefined,
    5000,
  );
  const pages = db.calls
    .filter(([text]) => text.includes('FROM cc.job_detail_items d'))
    .map(([, values]) => values[8]);
  assert.deepEqual(pages, [101, 1001]);
});

test('a planned import Re-enable row reads the reenable operation', async () => {
  // The row comes from a real planImport call, so its requested value is the one that the planner
  // writes (`STATUS_REQUEST` in job-planner.ts). A hand-written fixture could hide a mismatch
  // between the planner and the read, as the ENABLED/ACTIVE defect did (review R1).
  const PREVIEW = '66666666-6666-4666-8666-666666666666';
  const files = new Map();
  const storage = {
    async storeJsonStreamWithin(_client, source) {
      const chunks = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const artifactId = randomUUID();
      files.set(artifactId, bytes);
      return {
        artifactId,
        attemptId: randomUUID(),
        sizeBytes: bytes.length,
        sha256: 'b'.repeat(64),
      };
    },
  };
  const plannerDb = database([
    ['cc.job_settings(', [{ settings: { jobBatchSize: 500 } }]],
    [
      'FROM cc.device_update_previews p',
      [
        {
          preview_id: PREVIEW,
          customer_id: CUSTOMER,
          created_by: REQUESTER,
          action: 'reenable',
          deprovision_reason: null,
          action_version: 1,
          manifest_digest: 'a'.repeat(64),
          job_id: null,
        },
      ],
    ],
    ['FROM cc.device_update_target_fields f', []],
    [
      'FROM cc.device_update_preview_targets t',
      [
        {
          preview_id: PREVIEW,
          ordinal: 0,
          device_id: 'device-1',
          serial_number: 'SN-1',
          org_unit_path: '/Schools/A',
          observed_value: 'DISABLED',
          action: 'reenable',
          deprovision_reason: null,
        },
      ],
    ],
    [
      'cc.create_import_job_plan(',
      [{ result: { displayId: 'CHG-001', deviceCount: 1 } }],
    ],
  ]);
  const plan = await new JobPlanner(storage).planImport(
    { query: plannerDb.connection.query },
    {
      customerId: CUSTOMER,
      previewIds: [PREVIEW],
      confirmerId: ACTOR,
      permissionVersion: 1,
      correlationId: '77777777-7777-4777-8777-777777777777',
    },
  );
  const input = jobBatchInputFileSchema.parse(
    JSON.parse(files.get(plan.batches[0].inputArtifactId).toString('utf8')),
  );
  const item = input.items[0];
  assert.equal(item.statusAction, 'reenable');
  assert.equal(item.requestedValue, 'ACTIVE');
  const db = database([
    [
      'j.batch_count,j.changed_at,j.failed,j.unknown',
      [
        pipelineRow({
          display_id: plan.displayId,
          kind: 'device-import-apply',
          batch_count: 1,
        }),
      ],
    ],
    ...warmLoaderRoutes(),
    [
      'FROM cc.job_detail_items d',
      [
        {
          operation_number: item.operationNumber,
          field_position: 0,
          device_id: item.entityId,
          serial_number: item.serialNumber,
          org_unit_path: item.orgUnitPath,
          field: null,
          baseline_value: item.baselineValue,
          requested_value: item.requestedValue,
          observed_value: null,
          field_baseline_value: null,
          field_requested_value: null,
          field_observed_value: null,
          status: 'pending',
          outcome_reason: null,
          google_status: null,
          google_reason: null,
          verified_by: null,
          command_id: null,
          command_state: null,
          command_expires_at: null,
          command_executed_at: null,
          updated_at: new Date('2026-12-01T12:02:00.000Z'),
          action: 'import-changes',
        },
      ],
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const page = await reads.operations(session(), CUSTOMER, plan.displayId);
  assert.equal(page.operations.length, 1);
  assert.equal(page.operations[0].operation, 'reenable');
  assert.equal(page.operations[0].operationId, `${plan.displayId}-1`);
  assert.equal(page.operations[0].requestedValue, 'ACTIVE');
});

test('a running pipeline job without a claim waits, and every waiting job shares one order', async () => {
  const old = jobRow({
    job_id: '66666666-6666-4666-8666-666666666666',
    display_id: 'REF-001',
    kind: 'inventory-refresh',
    batch_count: null,
    target_count: 12,
  });
  const unclaimed = jobRow({
    display_id: 'CHG-001',
    kind: 'device-import-apply',
    action: 'import-changes',
    status: 'running',
    started_at: null,
    target_count: 12,
    device_count: 9,
  });
  const claimed = jobRow({
    display_id: 'UPD-008',
    status: 'running',
    started_at: new Date('2026-12-01T12:00:00.000Z'),
  });
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count')
          ? [{ count: 1 }]
          : [headerRow(text, claimed)],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count')
          ? [{ count: 2 }]
          : [headerRow(text, old), headerRow(text, unclaimed)],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 1, next_expiry_at: new Date('2026-12-02T12:00:00.000Z') }],
    ],
    [
      'ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC',
      (values, text) => [
        headerRow(text, {
          ...old,
          finished_at: new Date('2026-12-01T12:04:00.000Z'),
          status: 'completed',
        }),
      ],
    ],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const activity = await reads.activity(session(), CUSTOMER);
  // The claimed job is the only running job, and the run count matches its rows.
  assert.deepEqual(
    activity.running.jobs.map((job) => job.displayId),
    ['UPD-008'],
  );
  assert.equal(activity.running.count, 1);
  // The unclaimed pipeline job sits in Waiting with the old job, in the statement order. Its
  // heading counts devices and its progress counts items (IMP-2 addendum section 7).
  assert.deepEqual(
    activity.waiting.jobs.map((job) => job.displayId),
    ['REF-001', 'CHG-001'],
  );
  assert.equal(activity.waiting.count, 2);
  const importJob = activity.waiting.jobs.find(
    (job) => job.displayId === 'CHG-001',
  );
  assert.equal(importJob.scope.deviceCount, 9);
  assert.equal(importJob.progress.total, 12);
  // Each activity list projects the distinct device count of the detail row.
  const lists = statements(db).filter((text) =>
    text.includes('LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id'),
  );
  assert.equal(lists.length, 3);
  for (const text of lists) assert.match(text, /u\.device_count/);
  const [runningCount] = db.calls.filter(([text]) =>
    text.includes("j.status IN ('running','awaiting-devices')"),
  );
  assert.match(
    runningCount[0],
    /NOT \(j\.batch_count IS NOT NULL AND j\.started_at IS NULL\)/,
  );
  const [waitingList] = db.calls.filter(
    ([text]) =>
      text.includes("j.status IN ('accepted','queued','held')") &&
      !text.includes('count(*)'),
  );
  assert.match(
    waitingList[0],
    /OR \(j\.status='running' AND j\.batch_count IS NOT NULL AND j\.started_at IS NULL\)/,
  );
  assert.match(waitingList[0], /ORDER BY j\.created_at ASC, j\.display_id ASC/);
  assert.ok(
    !waitingList[0].includes('j.batch_count IS NULL THEN'),
    'A waiting job is never ordered by the engine that runs it.',
  );
});

test('the activity panel attaches the export purpose in every bucket', async (t) => {
  // Review R6: the panel reads its own SQL rows and maps each bucket, so the purpose must come
  // from jobConfig before the mapping. A helper over an already hydrated row does not cover it.
  const location = await mkdtemp(join(tmpdir(), 'jobs-activity-export-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const config = (purpose) => ({ options: { purpose, format: 'csv' } });
  const runningJob = '81111111-1111-4111-8111-111111111111';
  const waitingJob = '82222222-2222-4222-8222-222222222222';
  const recentJob = '83333333-3333-4333-8333-333333333333';
  await store.writeJson(
    jobConfigPath(runningJob),
    config('report'),
    1024 * 1024,
  );
  await store.writeJson(jobConfigPath(waitingJob), config('edit'), 1024 * 1024);
  await store.writeJson(
    jobConfigPath(recentJob),
    config('report'),
    1024 * 1024,
  );
  const exportRow = (jobId, displayId, overrides = {}) =>
    jobRow({
      job_id: jobId,
      display_id: displayId,
      kind: 'device-export',
      scope_kind: 'rows',
      type: 'deviceExport',
      action: 'export-devices',
      workflow: 'job_execution',
      status: 'accepted',
      target_count: 2,
      batch_count: null,
      started_at: null,
      finished_at: null,
      export_purpose: null,
      ...overrides,
    });
  const running = exportRow(runningJob, 'EXP-001', {
    execution_id: '91111111-1111-4111-9111-111111111111',
    execution_number: 1,
    execution_status: 'running',
    execution_current_step: 'buildExport',
    execution_success_count: 0,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: new Date('2026-12-01T12:00:00.000Z'),
    execution_finished_at: null,
    execution_cancel_requested_at: null,
    execution_cancel_requested_by: null,
  });
  const waiting = exportRow(waitingJob, 'EXP-002', { execution_id: null });
  const recent = exportRow(recentJob, 'EXP-003', {
    execution_id: '93333333-3333-4333-8333-333333333333',
    execution_number: 1,
    execution_status: 'completed',
    execution_success_count: 2,
    execution_failure_count: 0,
    execution_failure: null,
    execution_started_at: new Date('2026-12-01T12:00:00.000Z'),
    execution_finished_at: new Date('2026-12-01T12:04:00.000Z'),
    execution_cancel_requested_at: null,
    execution_cancel_requested_by: null,
  });
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count')
          ? [{ count: 1 }]
          : [headerRow(text, running)],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count')
          ? [{ count: 1 }]
          : [headerRow(text, waiting)],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 1, next_expiry_at: new Date('2026-12-02T12:04:00.000Z') }],
    ],
    [
      'ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC',
      (values, text) => [headerRow(text, recent)],
    ],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const reads = new JobDetailReads({
    database: db,
    loader: loaderOf(db),
    location,
    store: () => createJobFileStore({ location }),
  });
  const activity = await reads.activity(session(), CUSTOMER);
  assert.deepEqual(
    activity.running.jobs.map((job) => job.exportSummary),
    [{ purpose: 'report' }],
    'The running bucket keeps the report purpose.',
  );
  assert.deepEqual(
    activity.waiting.jobs.map((job) => job.exportSummary),
    [{ purpose: 'edit' }],
    'The waiting bucket keeps the edit purpose.',
  );
  assert.deepEqual(
    activity.recent.jobs.map((job) => job.exportSummary),
    [{ purpose: 'report' }],
    'The recent bucket keeps the report purpose.',
  );
});

test('the import report reads each change outcome from the detail table', async () => {
  const db = database([
    [
      "AND j.kind='device-import'",
      [{ job_id: JOB, display_id: 'IMP-001', visible: true }],
    ],
    ['SELECT DISTINCT c.linked_job_id AS job_id', [{ job_id: LINKED }]],
    ['cc.begin_job_detail_load', []],
    ['cc.finish_job_detail_load', [{ result: '2026-12-01T12:00:01.000Z' }]],
    [
      'SELECT count(*)::int AS total FROM cc.device_import_changes WHERE job_id=$1',
      [{ total: 2 }],
    ],
    [
      'SELECT count(*)::int AS total FROM cc.device_import_changes c',
      [{ total: 1 }],
    ],
    [
      'count(*) FILTER (WHERE c.linked_job_id IS NULL)::int AS not_run',
      [
        {
          not_run: 1,
          succeeded: 0,
          failed: 1,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
      ],
    ],
    [
      'LEFT JOIN LATERAL (\n    SELECT i.outcome',
      [
        {
          source_row: 2,
          device_id: 'device-2',
          serial_number: '\t=SN-2',
          change_type: 'field',
          field: 'notes',
          mode: 'replace',
          status_action: null,
          deprovision_reason: null,
          current_value: 'old',
          new_value: 'new',
          not_run_reason: null,
          linked_display_id: 'UPD-006',
          operation_number: 4,
          operation_status: 'failed',
        },
        {
          source_row: 3,
          device_id: 'device-3',
          serial_number: 'SN-3',
          change_type: 'status',
          field: null,
          mode: null,
          status_action: 'disable',
          deprovision_reason: null,
          current_value: 'ENABLED',
          new_value: 'DISABLED',
          not_run_reason: 'removed',
          linked_display_id: null,
          operation_number: null,
          operation_status: null,
        },
      ],
    ],
    [
      '\n  JOIN LATERAL (\n    SELECT i.outcome',
      [
        {
          source_row: 2,
          device_id: 'device-2',
          serial_number: '\t=SN-2',
          change_type: 'field',
          field: 'notes',
          mode: 'replace',
          status_action: null,
          deprovision_reason: null,
          current_value: 'old',
          new_value: 'new',
          not_run_reason: null,
          linked_display_id: 'UPD-006',
          operation_number: 4,
          operation_status: 'failed',
        },
      ],
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  const report = await reads.importReport(session(), CUSTOMER, 'IMP-001', 0);
  // The outcomes read the table, and the serial number is unescaped.
  assert.deepEqual(
    report.changes.lines.map((line) => [
      line.row,
      line.serialNumber,
      line.outcome,
      line.jobDisplayId,
    ]),
    [
      [2, '=SN-2', 'failed', 'UPD-006'],
      [3, 'SN-3', null, null],
    ],
  );
  assert.deepEqual(report.changes.lines[1].change, {
    type: 'status',
    action: 'disable',
    reason: null,
    currentValue: 'ENABLED',
    newValue: 'DISABLED',
  });
  assert.deepEqual(report.changes.lines[1].notRun, {
    reason: 'removed',
    text: 'Removed from inventory',
  });
  assert.deepEqual(
    report.failed.lines.map((line) => line.row),
    [2],
  );
  assert.equal(report.changes.total, 2);
  assert.equal(report.failed.total, 1);
  // An unlinked change counts as not run alone. It never counts as pending.
  const counts = db.calls.find(([text]) =>
    text.includes('count(*) FILTER (WHERE c.linked_job_id IS NULL)'),
  );
  assert.match(
    counts[0],
    /c\.linked_job_id IS NOT NULL\s+AND \(o\.outcome IS NULL OR o\.outcome IN \('pending','issued'\)\)/,
  );
  assert.deepEqual(report.executionCounts, {
    succeeded: 0,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 1,
  });
  // The linked pipeline job loaded before any change line read.
  const order = statements(db);
  assert.ok(
    order.indexOf('SELECT DISTINCT c.linked_job_id AS job_id') <
      order.findIndex((text) => text.includes('LEFT JOIN LATERAL (')),
  );
});

test('an import that is not visible answers 404 and loads nothing', async () => {
  const db = database([
    [
      "AND j.kind='device-import'",
      [{ job_id: JOB, display_id: 'IMP-001', visible: false }],
    ],
  ]);
  const reads = new JobDetailReads({ database: db, loader: loaderOf(db) });
  await assert.rejects(
    () => reads.importReport(session(), CUSTOMER, 'IMP-001', 0),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(
    statements(db).filter((text) => text.includes('cc.begin_job_detail_load'))
      .length,
    0,
  );
});

// ---------------------------------------------------------------------------------------------
// Slice 10a: the Job detail activity panel reads the execution of a new-model job.
//
// The panel keeps one statement per list, for both models (ruling 2). A new-model row answers the
// status, both times, and the two counts of its latest execution. A running row counts the batch
// sums of the result step of its type, which the panel reads in the same query as the list page.
// ---------------------------------------------------------------------------------------------

const RUNNING_EXECUTION = '66666666-6666-4666-8666-666666666666';
const FINISHED_EXECUTION = '77777777-7777-4777-8777-777777777777';

/** One new-model job row: the job columns and the latest-execution columns of `x.*`. */
const newModelRow = (overrides = {}) => ({
  job_id: '88888888-8888-4888-8888-888888888888',
  display_id: 'UPD-010',
  customer_id: CUSTOMER,
  kind: 'device-update',
  type: 'deviceUpdate',
  workflow: 'job_execution',
  config_path: '88888888-8888-4888-8888-888888888888/jobConfig.json',
  scope_kind: 'devices',
  entity_type: 'device',
  // Migration 042 writes the old columns once; nothing updates them.
  status: 'accepted',
  batch_count: null,
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 3,
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  failure: null,
  revision: 4,
  changed_at: new Date('2026-12-01T12:00:30.000Z'),
  correlation_id: '99999999-9999-4999-8999-999999999999',
  created_at: new Date('2026-12-01T11:59:00.000Z'),
  admitted_at: new Date('2026-12-01T11:59:01.000Z'),
  started_at: null,
  finished_at: null,
  execution_id: RUNNING_EXECUTION,
  execution_number: 1,
  execution_status: 'running',
  execution_current_step: 'updateApiData',
  execution_success_count: 0,
  execution_failure_count: 1,
  execution_failure: null,
  execution_started_at: new Date('2026-12-01T12:00:02.000Z'),
  execution_finished_at: null,
  execution_cancel_requested_at: null,
  execution_cancel_requested_by: null,
  action: null,
  ...overrides,
});

test('the activity panel counts and times a new-model row from its latest execution', async () => {
  const running = newModelRow();
  const finished = newModelRow({
    job_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    display_id: 'UPD-011',
    execution_id: FINISHED_EXECUTION,
    execution_status: 'completed-with-errors',
    execution_current_step: null,
    execution_success_count: 5,
    execution_failure_count: 2,
    execution_finished_at: new Date('2026-12-01T12:03:00.000Z'),
  });
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 1 }] : [running],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 1, next_expiry_at: new Date('2026-12-02T12:03:00.000Z') }],
    ],
    [
      'ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC',
      [finished],
    ],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
    [
      'FROM cc.job_execution_steps s',
      [
        // The result step of deviceUpdate alone decides the two counts while it runs (G9).
        {
          execution_id: RUNNING_EXECUTION,
          step_name: 'updateApiData',
          position: 1,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-12-01T12:00:02.000Z'),
          item_total: 3,
          items_finished: 1,
          success_sum: 1,
          failure_sum: 0,
        },
        {
          execution_id: RUNNING_EXECUTION,
          step_name: 'verifyApiData',
          position: 2,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-12-01T12:00:03.000Z'),
          item_total: 2,
          items_finished: 1,
          success_sum: 2,
          failure_sum: 1,
        },
      ],
    ],
  ]);
  const reads = new JobDetailReads({ database: db });
  const activity = await reads.activity(session(), CUSTOMER);

  // Running: the status, the start time, and the two counts of the latest execution.
  assert.deepEqual(
    activity.running.jobs.map((job) => job.displayId),
    ['UPD-010'],
  );
  const now = activity.running.jobs[0];
  assert.equal(now.status, 'running');
  assert.equal(now.startedAt, '2026-12-01T12:00:02.000Z');
  assert.equal(now.finishedAt, null);
  assert.deepEqual(now.progress, {
    total: 3,
    succeeded: 2,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  });
  // Recent: the end time of the execution, and its own two counts.
  assert.deepEqual(
    activity.recent.jobs.map((job) => job.displayId),
    ['UPD-011'],
  );
  const done = activity.recent.jobs[0];
  assert.equal(done.status, 'completed-with-errors');
  assert.equal(done.finishedAt, '2026-12-01T12:03:00.000Z');
  assert.equal(done.progress.succeeded, 5);
  assert.equal(done.progress.failed, 2);
  assert.equal(done.cancelRequest, null);
  assert.equal(activity.attention, false);

  // The panel reads the step states of its rows in one query, as the list page does.
  const stepCalls = db.calls.filter(([text]) =>
    text.includes('FROM cc.job_execution_steps s'),
  );
  assert.equal(stepCalls.length, 1);
  assert.deepEqual(stepCalls[0][1].at(-1), [
    RUNNING_EXECUTION,
    FINISHED_EXECUTION,
  ]);

  // A new-model row sits in Running or Waiting by the status of its execution, and an old row
  // keeps the pipeline rule (ruling 2).
  const [runningList] = db.calls.find(
    ([text]) =>
      text.includes("j.status IN ('running','awaiting-devices')") &&
      !text.includes('count(*)'),
  );
  assert.ok(
    runningList.includes(
      'LEFT JOIN LATERAL (\n  SELECT e.execution_id AS execution_id',
    ),
    'Running joins the latest execution.',
  );
  assert.ok(
    runningList.includes(
      "OR (j.type IS NOT NULL AND (CASE WHEN j.type IS NOT NULL THEN COALESCE(x.execution_status,'accepted') WHEN j.status='running' AND j.batch_count IS NOT NULL AND j.started_at IS NULL THEN 'queued' ELSE j.status END) IN ('running','awaiting-devices'))",
    ),
    'A new-model row joins Running by the status of its latest execution.',
  );
  const [waitingList] = db.calls.find(
    ([text]) =>
      text.includes("j.status IN ('accepted','queued','held')") &&
      !text.includes('count(*)'),
  );
  assert.ok(
    waitingList.includes(
      "OR (j.type IS NOT NULL AND (CASE WHEN j.type IS NOT NULL THEN COALESCE(x.execution_status,'accepted') WHEN j.status='running' AND j.batch_count IS NOT NULL AND j.started_at IS NULL THEN 'queued' ELSE j.status END) IN ('accepted','queued','held'))",
    ),
    'A new-model row joins Waiting by the status of its latest execution.',
  );
  // The count query of each list joins the execution too, so its count matches its list.
  const runningCount = db.calls.find(
    ([text]) =>
      text.includes("j.status IN ('running','awaiting-devices')") &&
      text.includes('count(*)'),
  );
  assert.ok(runningCount[0].includes('e.execution_id AS execution_id'));
});

test('a new-model row without an execution shows accepted and counts nothing', async () => {
  const created = newModelRow({
    execution_id: null,
    execution_status: null,
    execution_current_step: null,
    execution_success_count: null,
    execution_failure_count: null,
    execution_started_at: null,
    execution_finished_at: null,
  });
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 1 }] : [created],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 0, next_expiry_at: null }],
    ],
    ['ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC', []],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
  ]);
  const reads = new JobDetailReads({ database: db });
  const activity = await reads.activity(session(), CUSTOMER);
  // No row holds an execution, so the panel reads no step state.
  assert.equal(
    db.calls.filter(([text]) => text.includes('FROM cc.job_execution_steps s'))
      .length,
    0,
  );
  const job = activity.waiting.jobs[0];
  assert.equal(job.status, 'accepted');
  assert.equal(job.startedAt, null);
  assert.equal(job.finishedAt, null);
  assert.equal(job.progress.succeeded, 0);
  assert.equal(job.progress.failed, 0);
  assert.equal(job.progress.pending, 3);
});

test('the activity panel hydrates a new-model validation row from its job files', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-activity-import-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const jobId = '84444444-4444-4444-8444-444444444444';
  const executionId = '94444444-4444-4444-9444-444444444444';
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'deviceImportValidate',
      options: {
        mode: 'sync-changes',
        source: { type: 'csv', name: 'devices.csv', sizeBytes: 2048 },
      },
      data: { devices: [] },
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    {
      outputs: {
        counts: {
          rows: 4,
          unchanged: 1,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 1,
        },
        refresh: { staleDevicesRead: 0, oldestObservedAt: null },
        changes: {
          fieldChanges: 1,
          fieldChangeDevices: 1,
          disable: 1,
          reenable: 0,
          deprovision: [],
        },
        warnings: 0,
        refusal: null,
        source: { name: 'devices.csv', sizeBytes: 2048, mode: 'sync-changes' },
      },
    },
    1024 * 1024,
  );
  const recent = newModelRow({
    job_id: jobId,
    display_id: 'IMP-010',
    kind: 'device-import',
    type: 'deviceImportValidate',
    workflow: 'job_execution',
    action: 'sync-changes',
    target_count: null,
    execution_id: executionId,
    execution_status: 'completed',
    execution_current_step: null,
    execution_success_count: 1,
    execution_failure_count: 1,
    execution_finished_at: new Date(Date.now() - 1_000),
  });
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 1, next_expiry_at: new Date('2026-12-02T12:03:00.000Z') }],
    ],
    [
      'ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC',
      (values, text) => [headerRow(text, recent)],
    ],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const reads = new JobDetailReads({
    database: db,
    location,
    store: () => createJobFileStore({ location }),
  });
  const activity = await reads.activity(session(), CUSTOMER);
  assert.deepEqual(activity.recent.jobs[0].importSummary, {
    mode: 'sync-changes',
    planState: 'open',
    proposed: 2,
    rejected: 1,
    refusal: null,
  });
});

test('the activity panel applies the scheduled-without-execution rule to every query and reads no file (G9)', async () => {
  let reads = 0;
  const db = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-12-01T12:05:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      'min(COALESCE(x.execution_finished_at, j.finished_at))',
      [{ count: 0, next_expiry_at: null }],
    ],
    ['ORDER BY COALESCE(x.execution_finished_at, j.finished_at) DESC', []],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
  ]);
  const readsService = new JobDetailReads({
    database: db,
    location: '/unused',
    store: async () => {
      reads += 1;
      throw new Error('the activity panel read a job file');
    },
  });
  const activity = await readsService.activity(session(), CUSTOMER);
  assert.equal(activity.running.count, 0);
  assert.equal(activity.waiting.count, 0);
  assert.equal(activity.recent.count, 0);
  assert.equal(reads, 0, 'the activity panel reads no file');
  const visibility = db.calls.filter(([text]) =>
    text.includes('cc.job_visible($1,$2,$3,j.requested_by)'),
  );
  assert.ok(visibility.length >= 7);
  for (const [text] of visibility)
    assert.ok(
      text.includes(
        'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
      ),
      text,
    );
});
