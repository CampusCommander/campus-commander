import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  importUsersPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
} from '@campus/job-files';
import {
  JOB_ACTION_LABELS,
  deviceImportRefusalText,
  isAuthorized,
  userExportJobOptionsSchema,
} from '@campus/application-contracts';
import {
  actionOf,
  decodeCursor,
  encodeCursor,
  executionJobSummary,
  executionLatestActivity,
  jobOperation,
  jobSummary,
  latestActivity,
  Jobs,
  operationCursor,
  operationCursorSchema,
  progressOf,
  SHOWN_STATUS_SQL,
  shownStatus,
} from './jobs.ts';
import { seesEveryJob } from './job-visibility.ts';
import { JOB_TYPE_READS } from './job-execution-reads.ts';
import { JobDetailReads } from './job-detail-reads.ts';

const REQUESTER = '22222222-2222-4222-8222-222222222222';
const ACTOR = '44444444-4444-4444-8444-444444444444';

const jobRow = (overrides = {}) => ({
  job_id: '11111111-1111-4111-8111-111111111111',
  display_id: 'REF-001',
  customer_id: 'C0123456',
  kind: 'inventory-refresh',
  scope_kind: 'devices',
  entity_type: 'device',
  status: 'completed',
  requested_by: REQUESTER,
  requested_by_name: 'Ada Lovelace',
  generation: 1,
  target_count: 3,
  target_org_unit_paths: ['/Schools/A'],
  scope_name: null,
  succeeded: 2,
  failed: 1,
  unknown: 0,
  skipped: 0,
  expired: 0,
  failure: null,
  revision: 4,
  changed_at: new Date('2026-10-06T12:05:00.000Z'),
  correlation_id: '33333333-3333-4333-8333-333333333333',
  created_at: new Date('2026-10-06T12:00:00.000Z'),
  admitted_at: null,
  started_at: new Date('2026-10-06T12:00:00.000Z'),
  finished_at: new Date('2026-10-06T12:02:00.000Z'),
  confirmed_by: null,
  changes: null,
  deprovision_reason: null,
  confirmed_by_name: null,
  preview_display_id: null,
  ...overrides,
});

const session = (grants = [], assetCoverage = []) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants,
    assetCoverage,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-10-06T13:00:00.000Z',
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
        // PostgreSQL binds by number: every parameter the text names must have a value, and every
        // value must be named. An off-by-one placeholder answers 08P01 in production.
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

/**
 * The text comparison of the pinned database's default en_US.utf8 collation. The typed file read
 * must keep the old SQL order, which PostgreSQL applies with this collation.
 */
const databaseTextOrder = (left, right) => {
  if (left === right) return 0;
  return left.localeCompare(right, 'en-US') < 0 ? -1 : 1;
};
const compareAttributeTuple = (left, right) => {
  if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
  const schema = databaseTextOrder(left.schema_name, right.schema_name);
  if (schema !== 0) return schema;
  return databaseTextOrder(left.field_name, right.field_name);
};
/**
 * The enrichment query of a typed UAT page against the pinned database's collation. The query
 * orders the rows and applies the cursor predicate in PostgreSQL, so the double does the same.
 */
const attributeDetailsQuery = (names, display) => (values) => {
  let rows = values[1].map((ordinal, index) => ({
    input_index: index + 1,
    ordinal,
    user_id: values[2][index],
    schema_name: values[3][index],
    field_name: values[4][index],
  }));
  const [cursorOrdinal, cursorSchema, cursorField] = values.slice(5, 8);
  if (cursorOrdinal !== null)
    rows = rows.filter((row) => {
      if (row.ordinal !== cursorOrdinal) return row.ordinal > cursorOrdinal;
      const schema = databaseTextOrder(row.schema_name, cursorSchema);
      if (schema !== 0) return schema > 0;
      return databaseTextOrder(row.field_name, cursorField) > 0;
    });
  rows.sort(compareAttributeTuple);
  rows = rows.slice(0, Number(values[8]));
  return rows.map((row) => ({
    input_index: row.input_index,
    user_name: names.get(row.user_id) ?? null,
    display_name:
      display.get(`${row.schema_name}.${row.field_name}`) ?? row.field_name,
  }));
};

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
  'scope_name',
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
  // The new-model columns of migrations 040 and 042.
  'type',
  'workflow',
  'config_path',
  'action',
]);

/** The columns that `x.*` expands in a job statement: the latest execution of a new-model job. */
const executionColumns = new Set([
  'execution_id',
  'execution_number',
  'execution_status',
  'execution_current_step',
  'execution_success_count',
  'execution_failure_count',
  'execution_skipped_count',
  'execution_cancelled_count',
  'execution_unknown_count',
  'execution_expired_count',
  'execution_failure',
  'execution_started_at',
  'execution_finished_at',
  'execution_cancel_requested_at',
  'execution_cancel_requested_by',
]);

/**
 * One header row as PostgreSQL returns it. Every column of `j.*` arrives. Any other column arrives
 * only when the statement names it, or when the statement expands the execution join `x.*`. A
 * database double that answers every column whatever the statement selects hides a missing
 * projection (review R1).
 */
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

test('a refresh summary reads the REF- action, its requester, and its counters', () => {
  const summary = jobSummary(jobRow());
  assert.equal(summary.action, 'refresh-inventory');
  assert.equal(summary.displayId, 'REF-001');
  assert.deepEqual(summary.requestedBy, {
    id: REQUESTER,
    displayName: 'Ada Lovelace',
  });
  assert.deepEqual(summary.progress, {
    total: 3,
    succeeded: 2,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  });
  assert.equal(summary.cancelRequest, null);
  assert.equal(summary.scope.kind, 'devices');
  assert.equal(summary.revision, 4);
});

test('the shown status of a typeless job keeps its stored status', () => {
  const old = (overrides = {}) => ({
    status: 'running',
    batch_count: 2,
    started_at: null,
    ...overrides,
  });
  // A typeless job keeps its stored running status even with an old batch count.
  assert.equal(shownStatus(old()), 'running');
  // A finished job keeps its stored outcome whatever the start column holds.
  assert.equal(shownStatus(old({ status: 'completed' })), 'completed');
  // A queued user job stores its status and keeps it.
  assert.equal(
    shownStatus(old({ status: 'queued', batch_count: null, started_at: null })),
    'queued',
  );
  // The summary and the SQL filter share the one rule.
  assert.equal(
    jobSummary(jobRow({ status: 'running', batch_count: 2, started_at: null }))
      .status,
    'running',
  );
});

test('a running full sync reports a null total and a null pending count', () => {
  const summary = jobSummary(
    jobRow({
      display_id: 'REF-007',
      scope_kind: 'all-devices',
      status: 'running',
      target_count: null,
      target_org_unit_paths: null,
      succeeded: 42,
      failed: 0,
      finished_at: null,
    }),
  );
  assert.equal(summary.progress.total, null);
  assert.equal(summary.progress.pending, null);
  assert.equal(summary.progress.succeeded, 42);
  assert.equal(summary.scope.deviceCount, null);
});

test('a write summary reads the UPD- action', () => {
  const summary = jobSummary(
    jobRow({ kind: 'device-update', display_id: 'UPD-006', status: 'failed' }),
  );
  assert.equal(summary.action, 'update-device-annotations');
});

test('an import apply summary reads the CHG- action whatever its detail row stores', () => {
  const summary = jobSummary(
    jobRow({
      kind: 'device-import-apply',
      display_id: 'CHG-003',
      action: 'import-changes',
      status: 'running',
    }),
  );
  assert.equal(summary.action, 'apply-device-import');
});

test('an import job counts its devices in its heading and its items in its progress', async () => {
  const row = jobRow({
    kind: 'device-import-apply',
    type: 'deviceImportApply',
    display_id: 'CHG-003',
    action: 'import-changes',
    status: 'running',
    // One item per eligible device, so the target count is the device count (IMP-2 addendum
    // section 2.1).
    target_count: 12,
  });
  const db = database([
    ['AS matching', [{ matching: 1, observed_at: new Date() }]],
    ['ORDER BY j.created_at DESC', (values, text) => [headerRow(text, row)]],
  ]);
  const page = await new Jobs(db).list(
    session(),
    'C0123456',
    {},
    undefined,
    50,
  );
  assert.equal(page.jobs[0].scope.deviceCount, 12);
  assert.equal(page.jobs[0].progress.total, 12);
  // The page query projects the target count that the heading and the progress both read.
  assert.match(db.calls[1][0], /j\.\*,\s*x\.\*/);

  const detailDb = database([
    ['j.display_id=$4', (values, text) => [headerRow(text, row)]],
  ]);
  const detail = await new Jobs(detailDb).detail(
    session(),
    'C0123456',
    'CHG-003',
  );
  assert.equal(detail.scope.deviceCount, 12);
  assert.equal(detail.progress.total, 12);
  // The header query reads the same row columns.
  assert.match(detailDb.calls[0][0], /j\.\*,\s*x\.\*/);
});

test('every other job keeps the item count as its heading', () => {
  // A stray device_count never changes the heading of another kind of job.
  const update = jobSummary(
    jobRow({
      kind: 'device-update',
      action: 'annotated-location',
      target_count: 6,
      device_count: 99,
    }),
  );
  assert.equal(update.scope.deviceCount, 6);
  assert.equal(update.progress.total, 6);
  const status = jobSummary(
    jobRow({
      kind: 'device-status',
      action: 'disable',
      target_count: 1,
      device_count: 99,
    }),
  );
  assert.equal(status.scope.deviceCount, 1);
});

test('a summary names the entity type that its scope counts', () => {
  // A device job counts devices.
  assert.equal(jobSummary(jobRow()).entityType, 'device');
  // A user refresh reads four users, so its count counts users (document A section 5).
  const refresh = jobSummary(
    jobRow({ display_id: 'REF-004', entity_type: 'user', target_count: 4 }),
  );
  assert.equal(refresh.action, 'refresh-inventory');
  assert.equal(refresh.entityType, 'user');
  assert.equal(refresh.scope.deviceCount, 4);
  // A full user sync shares the kind and the all-devices scope of a device full sync.
  const sync = jobSummary(
    jobRow({
      display_id: 'REF-005',
      scope_kind: 'all-devices',
      entity_type: 'user',
      target_count: null,
      finished_at: null,
    }),
  );
  assert.equal(sync.entityType, 'user');
  assert.equal(sync.scope.kind, 'all-devices');
  assert.equal(sync.scope.deviceCount, null);
});

test('the detail of a user refresh names the user entity type', async () => {
  const db = database([
    [
      'j.display_id=$4',
      [jobRow({ display_id: 'REF-004', entity_type: 'user', target_count: 4 })],
    ],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'REF-004');
  assert.equal(detail.entityType, 'user');
  assert.equal(detail.scope.deviceCount, 4);
});

/** The clock of the state 26 fixtures. Each plan expiry is compared against it. */
const STATE_26_NOW = Date.parse('2026-10-28T15:12:00.000Z');

test('an export summary carries its phase and its purpose', () => {
  const running = jobSummary(
    jobRow({
      kind: 'device-export',
      display_id: 'EXP-001',
      scope_kind: 'rows',
      status: 'running',
      target_count: 48,
      succeeded: 32,
      finished_at: null,
      phase: 'write-rows',
      phase_done: 32,
      phase_total: 48,
      export_purpose: 'edit',
    }),
    STATE_26_NOW,
  );
  assert.equal(running.action, 'export-devices');
  assert.deepEqual(running.phase, { name: 'write-rows', done: 32, total: 48 });
  assert.deepEqual(running.exportSummary, { purpose: 'edit' });
  assert.equal(running.importSummary, null);
  assert.deepEqual(running.scope, { kind: 'rows', deviceCount: 48 });

  const ready = jobSummary(
    jobRow({
      kind: 'device-export',
      display_id: 'EXP-002',
      scope_kind: 'rows',
      status: 'completed',
      target_count: 48,
      succeeded: 48,
      phase: 'prepare-download',
      phase_done: 0,
      phase_total: null,
      export_purpose: 'report',
    }),
    STATE_26_NOW,
  );
  assert.deepEqual(ready.phase, {
    name: 'prepare-download',
    done: 0,
    total: null,
  });
  assert.deepEqual(ready.exportSummary, { purpose: 'report' });
});

test('each new import row of state 26 carries the data it shows', () => {
  const rows = [
    {
      display_id: 'IMP-001',
      status: 'completed',
      target_count: 48,
      phase: 'report',
      phase_done: 11,
      phase_total: 11,
      import_mode: 'sync-changes',
      plan_state: 'executed',
      proposed: 7,
      rejected: 0,
      refusal: null,
      expected: {
        mode: 'sync-changes',
        planState: 'executed',
        proposed: 7,
        rejected: 0,
        refusal: null,
      },
    },
    {
      // The plan stays open in the store. The API derives its expiry (design section 1).
      display_id: 'IMP-002',
      status: 'completed',
      target_count: 30,
      phase: 'report',
      phase_done: 11,
      phase_total: 11,
      import_mode: 'sync-all-rows',
      plan_state: 'open',
      plan_expires_at: new Date('2026-10-28T10:15:00.000Z'),
      proposed: 11,
      rejected: 0,
      refusal: null,
      expected: {
        mode: 'sync-all-rows',
        planState: 'expired',
        proposed: 11,
        rejected: 0,
        refusal: null,
      },
    },
    {
      display_id: 'IMP-003',
      status: 'completed',
      target_count: 5,
      phase: 'report',
      phase_done: 1,
      phase_total: 1,
      import_mode: 'sync-changes',
      plan_state: 'cancelled',
      proposed: 1,
      rejected: 0,
      refusal: null,
      expected: {
        mode: 'sync-changes',
        planState: 'cancelled',
        proposed: 1,
        rejected: 0,
        refusal: null,
      },
    },
    {
      display_id: 'IMP-004',
      status: 'completed',
      target_count: 48,
      phase: 'report',
      phase_done: 0,
      phase_total: 0,
      import_mode: 'sync-changes',
      plan_state: null,
      proposed: 0,
      rejected: 0,
      refusal: null,
      expected: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
    },
    {
      display_id: 'IMP-005',
      status: 'completed-with-errors',
      target_count: 6,
      phase: 'report',
      phase_done: 0,
      phase_total: 0,
      import_mode: 'sync-changes',
      plan_state: null,
      proposed: 0,
      rejected: 4,
      refusal: null,
      expected: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 4,
        refusal: null,
      },
    },
    {
      display_id: 'IMP-006',
      status: 'failed',
      target_count: null,
      phase: 'header-check',
      phase_done: 0,
      phase_total: null,
      import_mode: 'sync-changes',
      plan_state: null,
      proposed: 0,
      rejected: 0,
      refusal: 'checksum-column-missing',
      expected: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: 'checksum-column-missing',
      },
    },
    {
      display_id: 'IMP-007',
      status: 'cancelled',
      target_count: 30,
      cancelled: 30,
      phase: 'refresh',
      phase_done: 4,
      phase_total: 12,
      import_mode: 'sync-all-rows',
      plan_state: null,
      proposed: 0,
      rejected: 0,
      refusal: null,
      expected: {
        mode: 'sync-all-rows',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
    },
  ];
  for (const { display_id, expected, ...row } of rows) {
    const summary = jobSummary(
      jobRow({ kind: 'device-import', scope_kind: 'rows', display_id, ...row }),
      STATE_26_NOW,
    );
    assert.equal(summary.action, 'validate-device-import');
    assert.deepEqual(
      summary.importSummary,
      expected,
      `${display_id} carries its import block.`,
    );
    assert.deepEqual(
      summary.phase,
      {
        name: row.phase,
        done: row.phase_done,
        total: row.phase_total,
      },
      `${display_id} carries its phase.`,
    );
    assert.equal(summary.exportSummary, null);
    assert.deepEqual(summary.scope, {
      kind: 'rows',
      deviceCount: row.target_count,
    });
  }
});

test('an open plan reads expired at its expiry and open before it', () => {
  const row = jobRow({
    kind: 'device-import',
    scope_kind: 'rows',
    display_id: 'IMP-002',
    import_mode: 'sync-all-rows',
    plan_state: 'open',
    plan_expires_at: new Date('2026-10-28T11:42:00.000Z'),
  });
  const at = (iso) => jobSummary(row, Date.parse(iso)).importSummary.planState;
  assert.equal(at('2026-10-28T11:41:59.999Z'), 'open');
  assert.equal(at('2026-10-28T11:42:00.000Z'), 'expired');
  // Execute keeps the state after the expiry, so a finished plan never reopens.
  assert.equal(
    jobSummary(
      { ...row, plan_state: 'executed' },
      Date.parse('2026-10-31T00:00:00.000Z'),
    ).importSummary.planState,
    'executed',
  );
});

test('a cursor round-trips the created time and the display ID', () => {
  const cursor = encodeCursor({
    created_at: new Date('2026-10-06T12:00:00.000Z'),
    display_id: 'UPD-006',
  });
  assert.deepEqual(decodeCursor(cursor), {
    createdAt: '2026-10-06T12:00:00.000Z',
    displayId: 'UPD-006',
  });
  assert.equal(decodeCursor(undefined), null);
  assert.throws(() => decodeCursor('not-a-cursor'), BadRequestException);
});

test('a cursor keeps the exact database time, not the rounded Date', () => {
  const cursor = encodeCursor({
    created_at: new Date('2026-10-06T12:00:00.123Z'),
    created_at_cursor: '2026-10-06T12:00:00.123900Z',
    display_id: 'REF-003',
  });
  assert.deepEqual(decodeCursor(cursor), {
    createdAt: '2026-10-06T12:00:00.123900Z',
    displayId: 'REF-003',
  });
});

test('the list applies every filter, the keyset, and the page limit', async () => {
  const db = database([
    [
      'AS matching',
      [{ matching: 2, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    [
      'ORDER BY j.created_at DESC',
      [jobRow({ display_id: 'REF-002' }), jobRow({ display_id: 'REF-001' })],
    ],
  ]);
  const jobs = new Jobs(db);
  const cursor = encodeCursor({
    created_at: new Date('2026-10-06T11:00:00.000Z'),
    display_id: 'REF-009',
  });
  const page = await jobs.list(
    session(),
    'C0123456',
    {
      status: ['failed', 'completed'],
      action: ['refresh-inventory'],
      requestedBy: [REQUESTER],
      createdFrom: '2026-10-01T00:00:00.000Z',
      createdTo: '2026-10-09T00:00:00.000Z',
      finishedFrom: '2026-10-01T00:00:00.000Z',
      finishedTo: '2026-10-09T00:00:00.000Z',
    },
    cursor,
    10,
  );
  assert.equal(page.matching, 2);
  assert.equal(page.nextCursor, null);
  assert.equal(page.observedAt, '2026-10-06T12:10:00.000Z');
  assert.deepEqual(
    page.jobs.map((job) => job.displayId),
    ['REF-002', 'REF-001'],
  );
  const [counted] = db.calls;
  assert.ok(
    counted[0].includes(
      'cc.job_in_view(job_viewer.state,j.requested_by,j.target_org_unit_paths)',
    ),
  );
  assert.ok(
    counted[0].includes(
      "job_viewer AS MATERIALIZED (SELECT cc.job_viewer($1,$2,ARRAY['jobs:read','jobs:manage']) AS state)",
    ),
  );
  assert.ok(counted[0].includes('CROSS JOIN job_viewer'));
  // The status filter compares the shown status of both models: a typeless row compares its
  // stored status, and a new-model row reads its latest execution (slice 10a).
  assert.ok(counted[0].includes(`${SHOWN_STATUS_SQL}=ANY($4::text[])`));
  assert.ok(counted[0].includes('j.kind=ANY($5::text[])'));
  assert.ok(counted[0].includes('j.requested_by=ANY($6::uuid[])'));
  assert.ok(counted[0].includes('j.created_at>=$7::timestamptz'));
  assert.deepEqual(counted[1].slice(0, 3), [ACTOR, 1, 'C0123456']);
  assert.deepEqual(counted[1][3], ['failed', 'completed']);
  assert.deepEqual(counted[1][4], ['inventory-refresh']);
  const [paged, pagedValues] = db.calls[1];
  assert.ok(paged.includes('(j.created_at,j.display_id)<'));
  assert.equal(pagedValues.at(-1), 11);
});

test('the list filters by each entity type and by both', async () => {
  const rows = [
    jobRow({ display_id: 'REF-004', entity_type: 'user', target_count: 4 }),
    jobRow({ display_id: 'REF-001', entity_type: 'device' }),
  ];
  const page = async (entityType) => {
    const db = database([
      [
        'AS matching',
        [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
      ],
      ['ORDER BY j.created_at DESC', rows],
    ]);
    const answer = await new Jobs(db).list(
      session(),
      'C0123456',
      { entityType },
      undefined,
      10,
    );
    return { answer, db };
  };

  // A user filter, a device filter, and both values each reach the stored column.
  const cases = [
    [['user'], ['user']],
    [['device'], ['device']],
    [
      ['user', 'device'],
      ['user', 'device'],
    ],
  ];
  for (const [filter, stored] of cases) {
    const { answer, db } = await page(filter);
    const [counted, countedValues] = db.calls[0];
    const [paged, pagedValues] = db.calls[1];
    assert.ok(counted.includes('j.entity_type=ANY($4::text[])'), filter.join());
    assert.ok(!counted.includes('false'), 'A filter matches stored jobs.');
    assert.deepEqual(countedValues[3], stored);
    assert.ok(paged.includes('j.entity_type=ANY($4::text[])'), filter.join());
    assert.deepEqual(pagedValues[3], stored);
    assert.deepEqual(
      answer.jobs.map((job) => job.entityType),
      ['user', 'device'],
    );
  }
});

test('the list answers a next cursor when more rows exist', async () => {
  const rows = Array.from({ length: 3 }, (_, index) =>
    jobRow({
      display_id: `REF-00${3 - index}`,
      created_at: new Date(`2026-10-06T12:0${3 - index}:00.000Z`),
    }),
  );
  const db = database([
    ['AS matching', [{ matching: 9, observed_at: new Date() }]],
    ['ORDER BY j.created_at DESC', rows],
  ]);
  const page = await new Jobs(db).list(session(), 'C0123456', {}, undefined, 2);
  assert.equal(page.jobs.length, 2);
  assert.deepEqual(decodeCursor(page.nextCursor), {
    createdAt: '2026-10-06T12:02:00.000Z',
    displayId: 'REF-002',
  });
});

test('the list joins no file-job tables and a typeless row carries no export or import block', async () => {
  const db = database([
    [
      'AS matching',
      [{ matching: 2, observed_at: new Date('2026-10-28T15:12:00.000Z') }],
    ],
    [
      'ORDER BY j.created_at DESC',
      [
        jobRow({
          kind: 'device-import',
          display_id: 'IMP-002',
          scope_kind: 'rows',
          status: 'completed',
          target_count: 30,
        }),
        jobRow({
          kind: 'device-export',
          display_id: 'EXP-001',
          scope_kind: 'rows',
          status: 'completed',
          target_count: 48,
          succeeded: 48,
        }),
      ],
    ],
  ]);
  const page = await new Jobs(db).list(
    session(),
    'C0123456',
    { action: ['export-devices', 'validate-device-import'] },
    undefined,
    50,
  );
  assert.deepEqual(
    page.jobs.map((job) => job.displayId),
    ['IMP-002', 'EXP-001'],
  );
  assert.equal(page.jobs[0].importSummary, null);
  assert.equal(page.jobs[1].exportSummary, null);
  const [counted, countedValues] = db.calls[0];
  assert.ok(counted.includes('j.kind=ANY($4::text[])'));
  assert.deepEqual(countedValues[3], ['device-export', 'device-import']);
  const [paged, pagedValues] = db.calls[1];
  assert.ok(!paged.includes('export_purpose'));
  assert.ok(!paged.includes('import_mode'));
  assert.deepEqual(pagedValues[3], ['device-export', 'device-import']);
});

test('the detail answers no write join fields and passes empty samples to Latest activity', async () => {
  const db = database([
    [
      'j.display_id=$4',
      [
        jobRow({
          kind: 'device-update',
          display_id: 'UPD-006',
          status: 'needs-review',
          target_count: 300,
          succeeded: 297,
          failed: 1,
          unknown: 2,
        }),
      ],
    ],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'UPD-006');
  assert.equal(detail.displayId, 'UPD-006');
  // Until the cancel route lands, every detail reports no request and no cancelled count.
  assert.equal(detail.cancelRequest, null);
  assert.equal(detail.progress.cancelled, 0);
  // The details of the dropped write rows answer empty for a typeless row.
  assert.equal(detail.confirmedBy, null);
  assert.equal(detail.previewDisplayId, null);
  assert.equal(detail.changes, null);
  // The counters come from the header, and the page samples are empty (card B10a item 3).
  assert.equal(detail.latestActivity.at, '2026-10-06T12:05:00.000Z');
  assert.equal(detail.latestActivity.failed.count, 1);
  assert.deepEqual(detail.latestActivity.failed.operations, []);
  assert.equal(detail.latestActivity.unknown.count, 2);
  assert.deepEqual(detail.latestActivity.unknown.operations, []);
});

test('a typeless export row carries no file and no Sheet link', async () => {
  for (const stored of [
    jobRow({
      kind: 'device-export',
      display_id: 'EXP-001',
      scope_kind: 'rows',
      status: 'completed',
      target_count: 48,
      succeeded: 48,
      phase: 'prepare-download',
      phase_done: 0,
      phase_total: null,
      export_purpose: 'edit',
      export_format: 'csv',
      file_name: 'devices-for-editing-EXP-001.csv',
      file_size_bytes: 7987,
      file_row_count: 48,
      file_column_count: 10,
      file_expires_at: new Date('2026-11-27T15:31:00.000Z'),
      spreadsheet_id: null,
    }),
    jobRow({
      kind: 'device-export',
      display_id: 'EXP-002',
      scope_kind: 'rows',
      status: 'completed',
      target_count: 48,
      succeeded: 48,
      phase: 'create-sheet',
      phase_done: 0,
      phase_total: null,
      export_purpose: 'edit',
      export_format: 'sheet',
      file_name: 'Devices for editing EXP-002',
      file_size_bytes: null,
      file_row_count: 48,
      file_column_count: 10,
      file_expires_at: null,
      spreadsheet_id: '1Abc_def-ghi',
    }),
  ]) {
    const db = database([
      ['j.display_id=$4', (values, text) => [headerRow(text, stored)]],
      ['WHERE job_id=$1 AND status=$2', []],
    ]);
    const detail = await new Jobs(db).detail(
      session(),
      'C0123456',
      stored.display_id,
    );
    assert.equal(detail.exportFile, null);
    assert.equal(detail.exportSummary, null);
    assert.equal(detail.importSource, null);
    assert.equal(detail.plan, null);
    assert.equal(detail.planJobs, null);
    assert.equal(detail.executionCounts, null);
    const [header] = db.calls;
    assert.ok(!header[0].includes('export_format'));
    assert.ok(!header[0].includes('spreadsheet_id'));
  }
});

test('a typeless import row carries no source, no plan, and no summary', async () => {
  const stored = jobRow({
    kind: 'device-import',
    display_id: 'IMP-010',
    scope_kind: 'rows',
    status: 'failed',
    target_count: null,
    phase: 'drive-read',
    phase_done: 0,
    phase_total: null,
    import_mode: 'sync-changes',
    source_type: 'drive-sheet',
    source_name: 'Devices for editing',
    source_tab_title: 'Devices',
    source_size_bytes: 21504,
    rows_read: 48,
    candidate_rows: 13,
    refusal: null,
    refusal_text: null,
    plan_id: '77777777-7777-4777-8777-777777777777',
    plan_revision: 1,
    plan_state: 'open',
    plan_expires_at: new Date(Date.now() + 3_600_000),
    plan_changed_by: null,
    plan_changed_at: null,
    proposed: 7,
    rejected: 0,
  });
  const db = database([
    ['j.display_id=$4', (values, text) => [headerRow(text, stored)]],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'IMP-010');
  assert.equal(detail.importSummary, null);
  assert.equal(detail.importSource, null);
  assert.equal(detail.plan, null);
  assert.equal(detail.exportFile, null);
  const [header] = db.calls;
  assert.ok(!header[0].includes('i.source_type'));
  assert.ok(!header[0].includes('i.plan_state'));
});

test('a typeless validation row carries no source and no open plan', async () => {
  const stored = jobRow({
    kind: 'device-import',
    display_id: 'IMP-001',
    scope_kind: 'rows',
    status: 'completed',
    target_count: 48,
    phase: 'report',
    phase_done: 11,
    phase_total: 11,
    import_mode: 'sync-changes',
    source_type: 'csv',
    source_name: 'devices-for-editing-EXP-001.csv',
    source_tab_title: null,
    source_size_bytes: 7987,
    rows_read: 48,
    candidate_rows: 13,
    refusal: null,
    refusal_text: null,
    plan_id: '77777777-7777-4777-8777-777777777777',
    plan_revision: 1,
    plan_state: 'open',
    plan_expires_at: new Date(Date.now() + 3_600_000),
    plan_changed_by: null,
    plan_changed_at: null,
    proposed: 7,
    rejected: 0,
  });
  const db = database([
    ['j.display_id=$4', (values, text) => [headerRow(text, stored)]],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'IMP-001');
  assert.equal(detail.importSummary, null);
  assert.equal(detail.importSource, null);
  assert.equal(detail.plan, null);
  assert.equal(detail.exportFile, null);
  assert.equal(detail.planJobs, null);
  assert.equal(detail.executionCounts, null);
});

test('a typeless import detail carries no summary block and reads one header', async () => {
  const stored = jobRow({
    kind: 'device-import',
    display_id: 'IMP-008',
    scope_kind: 'rows',
    status: 'completed',
    target_count: 48,
    succeeded: 39,
    failed: 2,
    phase: 'report',
    phase_done: 11,
    phase_total: 11,
    import_mode: 'sync-changes',
    source_name: 'devices-for-editing-EXP-001.csv',
    source_size_bytes: 7987,
    rows_read: 48,
    candidate_rows: 11,
    refusal: null,
    refusal_text: null,
    plan_id: null,
    plan_revision: null,
    plan_state: null,
    plan_expires_at: null,
    plan_changed_by: null,
    plan_changed_at: null,
    proposed: 7,
    rejected: 2,
  });
  const db = database([
    ['j.display_id=$4', (values, text) => [headerRow(text, stored)]],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const jobs = new Jobs(db);
  const detail = await jobs.detail(session(), 'C0123456', 'IMP-008');
  assert.equal(detail.importSummary, null);
  assert.equal(detail.importSource, null);
  assert.equal(detail.plan, null);
  assert.equal(
    'cancel' in jobs,
    false,
    'Jobs holds no typeless cancel (removal C Ruling 4).',
  );
  const headers = db.calls.filter(([text]) => text.includes('j.display_id=$4'));
  assert.equal(headers.length, 1, 'Detail reads one header.');
  for (const [text] of headers) assert.ok(!text.includes('import_mode'));
});

test('a typeless executed import row carries no plan, no jobs, and no counts', async () => {
  const stored = jobRow({
    kind: 'device-import',
    display_id: 'IMP-001',
    scope_kind: 'rows',
    status: 'completed',
    target_count: 13,
    phase: 'report',
    phase_done: 11,
    phase_total: 11,
    import_mode: 'sync-changes',
    source_name: 'devices-for-editing-EXP-001.csv',
    source_size_bytes: 7987,
    rows_read: 48,
    candidate_rows: 13,
    refusal: null,
    refusal_text: null,
    plan_id: '77777777-7777-4777-8777-777777777777',
    plan_revision: 2,
    plan_state: 'executed',
    plan_expires_at: new Date(Date.now() - 3_600_000),
    plan_changed_by: ACTOR,
    plan_changed_by_name: 'Review administrator',
    plan_changed_at: new Date(Date.now() - 3_600_000),
    proposed: 11,
    rejected: 0,
  });
  const db = database([
    ['j.display_id=$4', (values, text) => [headerRow(text, stored)]],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'IMP-001');
  assert.equal(detail.plan, null);
  assert.equal(detail.planJobs, null);
  assert.equal(detail.executionCounts, null);
  assert.equal(detail.importSummary, null);
});

test('a write job of an import answers no import link', async () => {
  const db = database([
    [
      'j.display_id=$4',
      [
        jobRow({
          kind: 'device-status',
          display_id: 'STS-002',
          action: 'reenable',
          status: 'failed',
          target_count: 1,
          succeeded: 0,
          failed: 1,
        }),
      ],
    ],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'STS-002');
  assert.equal(detail.action, 'reenable-devices');
  assert.equal(detail.importDisplayId, null);
  assert.equal(detail.planJobs, null);
  assert.equal(detail.executionCounts, null);
});

test('an update job of an import answers no import link', async () => {
  const db = database([
    [
      'j.display_id=$4',
      [
        jobRow({
          kind: 'device-update',
          display_id: 'UPD-001',
          action: 'annotated-location',
          status: 'completed',
          target_count: 6,
          succeeded: 6,
        }),
      ],
    ],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'UPD-001');
  assert.equal(detail.action, 'update-device-annotations');
  assert.equal(detail.importDisplayId, null);
});

test('an unknown or purged job answers 404', async () => {
  const db = database([['j.display_id=$4', []]]);
  await assert.rejects(
    new Jobs(db).detail(session(), 'C0123456', 'UPD-999'),
    (error) => error instanceof NotFoundException,
  );
});

test('a Powerwash job detail answers powerwash-devices and REMOTE_POWERWASH', async () => {
  const row = jobRow({
    kind: 'device-command',
    display_id: 'CMD-002',
    action: 'powerwash',
    status: 'awaiting-devices',
    target_count: 1,
  });
  const db = database([['j.display_id=$4', [row]]]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'CMD-002');
  assert.equal(detail.action, 'powerwash-devices');
  assert.equal(detail.commandType, 'REMOTE_POWERWASH');
  assert.equal(detail.statusAction, null);
  assert.equal(detail.deprovisionReason, null);
  assert.ok(
    db.calls[0][0].includes('j.display_id=$4'),
    'The header reads the stored action with the job row.',
  );
});

test('a typeless job detail keeps its fields and carries no dropped preview reason', async () => {
  const row = jobRow({
    kind: 'device-status',
    display_id: 'STS-002',
    action: null,
    status: 'completed',
    target_count: 2,
    succeeded: 2,
  });
  const db = database([['j.display_id=$4', [row]]]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'STS-002');
  assert.equal(detail.displayId, 'STS-002');
  assert.equal(detail.status, 'completed');
  assert.equal(detail.progress.total, 2);
  assert.equal(detail.action, 'update-device-annotations');
  assert.equal(detail.statusAction, null);
  assert.equal(detail.commandType, null);
  assert.equal(detail.deprovisionReason, null);
  assert.equal(detail.previewDisplayId, null);
});

test('the operations route schema accepts the cursor format the route answers', () => {
  // The service answers "<operation>:<fieldPosition>", with position 0 for a command or status row.
  assert.equal(operationCursorSchema.parse('1:0'), '1:0');
  assert.equal(operationCursorSchema.parse('1002:4'), '1002:4');
  for (const cursor of ['3', '3:0:1', 'x:0', '3:-1', ''])
    assert.equal(
      operationCursorSchema.safeParse(cursor).success,
      false,
      `The route must refuse ${cursor}.`,
    );
});

test('each annotation row reports its own replace or clear mode', () => {
  const row = (field, requested, mode = 'replace') => ({
    operation_number: 4,
    device_id: 'd4',
    serial_number: 'C0A1-0004',
    org_unit_path: '/Schools/A',
    status: 'succeeded',
    action: 'annotated-location',
    mode,
    field,
    baseline_value: 'Room 1',
    requested_value: 'Room 4',
    field_baseline_value: 'Room 1',
    field_requested_value: requested,
    field_observed_value: requested,
    field_position: 1,
    observed_value: null,
    verified_by: 'write-response',
    updated_at: new Date('2026-10-06T12:04:00.000Z'),
  });
  assert.equal(
    jobOperation(row('annotatedLocation', 'Room 4'), 'UPD-006').operation,
    'replace',
  );
  // A null request is Clear, whatever the job-wide header says (addendum section 2).
  assert.equal(
    jobOperation(row('notes', null, 'replace'), 'UPD-006').operation,
    'clear',
  );
  assert.equal(
    jobOperation(row('annotatedLocation', 'Room 4', 'clear'), 'UPD-006')
      .operation,
    'replace',
  );
  assert.equal(
    jobOperation(row('orgUnitPath', '/Schools/B'), 'UPD-006').operation,
    'move',
  );
  // A command and a status row keep the name of their action.
  assert.equal(
    jobOperation({ ...row(null, null), action: 'reboot' }, 'CMD-001').operation,
    'reboot',
  );
  assert.equal(
    jobOperation({ ...row(null, 'DISABLED'), action: 'disable' }, 'STS-002')
      .operation,
    'disable',
  );
  // A status row of the one import job names its action by the value that it requests.
  for (const [requested, operation] of [
    ['DISABLED', 'disable'],
    ['ACTIVE', 'reenable'],
    ['DEPROVISIONED', 'deprovision'],
  ])
    assert.equal(
      jobOperation(
        {
          ...row(null, null),
          action: 'import-changes',
          requested_value: requested,
        },
        'CHG-003',
      ).operation,
      operation,
      `${requested} names ${operation}.`,
    );
});

test('a field row reads its own values and names its field position', () => {
  const row = {
    operation_number: 12,
    device_id: 'd12',
    serial_number: 'C0A1-0012',
    org_unit_path: '/Schools/A',
    status: 'succeeded',
    action: 'annotated-location',
    mode: 'replace',
    field: 'orgUnitPath',
    baseline_value: 'Room 1',
    requested_value: 'Room 12',
    field_baseline_value: '/Schools/A',
    field_requested_value: '/Schools/B',
    field_observed_value: '/Schools/B',
    field_position: 4,
    observed_value: null,
    verified_by: 'write-response',
    updated_at: new Date('2026-10-06T12:04:00.000Z'),
  };
  assert.deepEqual(jobOperation(row, 'UPD-006'), {
    operationId: 'UPD-006-12-orgUnitPath',
    deviceId: 'd12',
    serialNumber: 'C0A1-0012',
    orgUnitPath: '/Schools/A',
    field: 'orgUnitPath',
    operation: 'move',
    baselineValue: '/Schools/A',
    requestedValue: '/Schools/B',
    observedValue: '/Schools/B',
    outcome: 'succeeded',
    outcomeReason: null,
    googleStatus: null,
    googleReason: null,
    verifiedBy: 'write-response',
    commandId: null,
    commandState: null,
    commandExecutedAt: null,
    commandExpiresAt: null,
    updatedAt: '2026-10-06T12:04:00.000Z',
  });
  assert.equal(operationCursor(row), '12:4');
});

/** A fake Reconcile authorizer. The granted checks stand in for the caller's actions. */
function authorizer(grants) {
  const checks = [];
  const authorize = async (check) => {
    checks.push(check);
    if (!grants.includes(check))
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
  };
  authorize.checks = checks;
  return authorize;
}

test('reconcile refuses a caller without jobs:read before it reads the job', async () => {
  const db = database([]);
  const authorize = authorizer(['update', 'status']);
  await assert.rejects(
    new Jobs(db).reconcile(
      session(),
      'C0123456',
      'UPD-001',
      1,
      '55555555-5555-4555-8555-555555555555',
      authorize,
    ),
    (error) => error instanceof ForbiddenException && error.getStatus() === 403,
  );
  assert.deepEqual(authorize.checks, ['read']);
  assert.deepEqual(db.calls, []);
});

test('reconcile of a job that is not a value job answers operation-not-found', async () => {
  for (const kind of [
    'device-update',
    'device-status',
    'device-command',
    'user-attribute-update',
  ]) {
    const db = database([
      [
        'p.display_name AS requested_by_name',
        [
          jobRow(
            kind === 'user-attribute-update'
              ? { kind, type: 'userAttributeUpdate' }
              : { kind },
          ),
        ],
      ],
    ]);
    const authorize = authorizer(['read', 'update', 'status']);
    await assert.rejects(
      new Jobs(db).reconcile(
        session(),
        'C0123456',
        'UPD-001',
        1,
        '55555555-5555-4555-8555-555555555555',
        authorize,
      ),
      (error) =>
        error instanceof NotFoundException &&
        error.getResponse().reason === 'operation-not-found',
      `A ${kind} job holds no operation row.`,
    );
    // The read permission comes first, and the refusal reads one header.
    assert.deepEqual(authorize.checks, ['read']);
    assert.equal(db.calls.length, 1);
    // No claim and no read-back of the old path runs.
    assert.equal(
      db.calls.some(([text]) =>
        text.includes('claim_device_update_verification'),
      ),
      false,
    );
    assert.equal(
      db.calls.some(
        ([text]) =>
          text.includes('user_attribute_update') ||
          text.includes('user_attribute_preview'),
      ),
      false,
      `A ${kind} job reads no legacy user value table.`,
    );
  }
});

test('the seen answer returns the stored time', async () => {
  const db = database([
    [
      'cc.record_job_activity_seen',
      [{ seen_at: new Date('2026-10-06T12:08:00.000Z') }],
    ],
  ]);
  const seen = await new Jobs(db).seen(session());
  assert.equal(seen.seenAt, '2026-10-06T12:08:00.000Z');
});

test('the requesters answer reads the prefix and caps the list', async () => {
  const db = database([
    [
      'FROM cc.application_principals p',
      [{ id: REQUESTER, display_name: 'Ada Lovelace' }],
    ],
  ]);
  const requesters = await new Jobs(db).requesters(
    session(),
    'C0123456',
    'Ada',
    20,
  );
  assert.deepEqual(requesters.requesters, [
    { id: REQUESTER, displayName: 'Ada Lovelace' },
  ]);
  const [, values] = db.calls[0];
  assert.equal(values[3], 'Ada');
  assert.equal(values[4], 20);
});

test('an unauthorized caller answers 403 and a missing connection answers 503', async () => {
  const denied = new Jobs({
    connection: {
      async query() {
        throw Object.assign(new Error('denied'), { code: '42501' });
      },
    },
  });
  await assert.rejects(
    denied.customer(session()),
    (error) => error instanceof ForbiddenException,
  );
  const empty = new Jobs({
    connection: {
      async query() {
        return { rows: [] };
      },
    },
  });
  await assert.rejects(empty.customer(session()));
});

test('the visibility check reads cc.job_visible by job ID with the requester and paths', async () => {
  const JOB = '11111111-1111-4111-8111-111111111111';
  const texts = [];
  const answer = async (rows) => {
    const db = {
      connection: {
        async query(text, values) {
          texts.push([text, values]);
          return { rows };
        },
      },
    };
    return new Jobs(db).visible(session(), 'C0123456', JOB);
  };
  assert.equal(await answer([]), false);
  assert.equal(await answer([{ visible: 1 }]), true);
  assert.equal(texts.length, 2);
  for (const [text, values] of texts) {
    assert.deepEqual(values, [ACTOR, 1, 'C0123456', JOB]);
    assert.match(
      text,
      /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
    );
    assert.match(text, /j\.job_id=\$4/);
    assert.match(text, /j\.deleted_at IS NULL/);
  }
  // An unknown or malformed job ID answers false without a read.
  assert.equal(
    await answer([]).then(() =>
      new Jobs({
        connection: {
          async query() {
            throw new Error('read');
          },
        },
      }).visible(session(), 'C0123456', 'not-a-uuid'),
    ),
    false,
  );
});

test('a dispatched operation reads pending on the page', () => {
  const operation = jobOperation(
    {
      operation_number: 3,
      device_id: 'd3',
      serial_number: 'C0A1-0003',
      org_unit_path: '/Schools/A',
      field: 'annotatedLocation',
      field_baseline_value: 'Room 3',
      field_requested_value: null,
      status: 'dispatched',
      outcome_reason: null,
      google_status: null,
      google_reason: null,
      observed_value: null,
      verified_by: null,
      updated_at: new Date('2026-10-06T12:00:00.000Z'),
    },
    'UPD-006',
  );
  assert.equal(operation.outcome, 'pending');
  assert.equal(operation.operation, 'clear');
});

const commandOperationRow = (overrides = {}) => ({
  operation_number: 4,
  device_id: 'd4',
  serial_number: 'C0A1-0004',
  org_unit_path: '/Schools/A',
  action: 'reboot',
  mode: null,
  baseline_value: 'ACTIVE',
  requested_value: null,
  status: 'issued',
  outcome_reason: null,
  google_status: null,
  google_reason: null,
  observed_value: null,
  verified_by: null,
  command_id: '4100000001',
  command_state: 'acknowledged',
  command_expires_at: new Date('2026-10-28T12:00:00.000Z'),
  command_executed_at: null,
  updated_at: new Date('2026-10-21T12:00:00.000Z'),
  ...overrides,
});

test('each command and status operation row names its own operation word', () => {
  for (const [action, word] of [
    ['reboot', 'reboot'],
    ['wipe-users', 'wipe-users'],
    ['powerwash', 'powerwash'],
    ['disable', 'disable'],
    ['reenable', 'reenable'],
    ['deprovision', 'deprovision'],
  ])
    assert.equal(
      jobOperation(commandOperationRow({ action }), 'CMD-006').operation,
      word,
      `${action} reads ${word}.`,
    );
});

test('an issued command exposes its last observation and keeps the command id', () => {
  const operation = jobOperation(commandOperationRow(), 'CMD-006');
  assert.equal(operation.operation, 'reboot');
  assert.equal(operation.outcome, 'pending');
  assert.equal(operation.commandId, '4100000001');
  assert.equal(operation.commandState, 'acknowledged');
  assert.equal(operation.commandExpiresAt, '2026-10-28T12:00:00.000Z');
});

test('a settled command hides the last observation and keeps the stored command id', () => {
  for (const outcome of ['succeeded', 'failed', 'expired', 'unknown']) {
    const operation = jobOperation(
      commandOperationRow({ status: outcome }),
      'CMD-006',
    );
    assert.equal(operation.outcome, outcome);
    assert.equal(operation.commandState, null, `${outcome} reads null`);
    assert.equal(operation.commandId, '4100000001');
  }
});

test('each command and status action filter narrows its stored action in both queries', async () => {
  const selections = [
    {
      action: ['disable-devices'],
      stored: ['disable'],
      kinds: ['device-status'],
    },
    {
      action: ['reenable-devices'],
      stored: ['reenable'],
      kinds: ['device-status'],
    },
    {
      action: ['deprovision-devices'],
      stored: ['deprovision'],
      kinds: ['device-status'],
    },
    {
      action: ['disable-devices', 'reenable-devices'],
      stored: ['disable', 'reenable'],
      kinds: ['device-status'],
    },
    {
      action: ['reboot-devices'],
      stored: ['reboot'],
      kinds: ['device-command'],
    },
    {
      action: ['powerwash-devices'],
      stored: ['powerwash'],
      kinds: ['device-command'],
    },
    {
      action: ['wipe-user-data'],
      stored: ['wipe-users'],
      kinds: ['device-command'],
    },
    {
      action: ['reboot-devices', 'powerwash-devices'],
      stored: ['reboot', 'powerwash'],
      kinds: ['device-command'],
    },
    {
      action: ['reboot-devices', 'disable-devices'],
      stored: ['reboot', 'disable'],
      kinds: ['device-command', 'device-status'],
    },
    {
      action: ['refresh-inventory'],
      stored: null,
      kinds: ['inventory-refresh'],
    },
    {
      action: ['refresh-inventory', 'reboot-devices'],
      stored: ['reboot'],
      kinds: ['inventory-refresh', 'device-command'],
    },
    {
      action: ['suspend-users'],
      stored: ['suspend'],
      kinds: ['user-account-action'],
    },
    {
      action: ['reactivate-users'],
      stored: ['reactivate'],
      kinds: ['user-account-action'],
    },
    {
      action: ['move-users'],
      stored: ['move-org-unit'],
      kinds: ['user-account-action'],
    },
    {
      action: ['sign-out-users'],
      stored: ['sign-out'],
      kinds: ['user-account-action'],
    },
    {
      action: ['require-password-change'],
      stored: ['require-password-change'],
      kinds: ['user-account-action'],
    },
    {
      action: ['reset-password'],
      stored: ['reset-password'],
      kinds: ['user-password-reset'],
    },
    {
      action: ['suspend-users', 'reset-password'],
      stored: ['suspend', 'reset-password'],
      kinds: ['user-account-action', 'user-password-reset'],
    },
  ];
  for (const selection of selections) {
    const db = database([
      ['AS matching', [{ matching: 0, observed_at: new Date() }]],
      ['ORDER BY j.created_at DESC', []],
    ]);
    await new Jobs(db).list(
      session(),
      'C0123456',
      { action: selection.action },
      undefined,
      100,
    );
    assert.equal(db.calls.length, 2);
    for (const [index, [text, values]] of db.calls.entries()) {
      assert.deepEqual(values[3], selection.kinds);
      const named = selection.stored === null ? 4 : 5;
      assert.equal(values.length, named + (index === 1 ? 1 : 0));
      if (selection.stored === null) {
        assert.equal(
          text.includes('u.action='),
          false,
          'An update or refresh action needs no detail predicate.',
        );
      } else {
        assert.ok(
          text.includes(
            "(j.kind NOT IN ('device-command','device-status','user-account-action') OR j.action=ANY($5::text[]))",
          ),
        );
        assert.deepEqual(values[4], selection.stored);
      }
    }
  }
});

test('the filter reboot-devices excludes a Powerwash job', async () => {
  const db = database([
    ['AS matching', [{ matching: 1, observed_at: new Date() }]],
    [
      'ORDER BY j.created_at DESC',
      [
        jobRow({
          kind: 'device-command',
          action: 'reboot',
          display_id: 'CMD-001',
        }),
      ],
    ],
  ]);
  const page = await new Jobs(db).list(
    session(),
    'C0123456',
    { action: ['reboot-devices'] },
    undefined,
    100,
  );
  assert.deepEqual(
    page.jobs.map((job) => job.action),
    ['reboot-devices'],
  );
  // The kind selects every command job, and the stored action removes the Powerwash job.
  assert.ok(db.calls[0][0].includes('j.action=ANY($5::text[])'));
  assert.deepEqual(db.calls[0][1][4], ['reboot']);
  assert.deepEqual(db.calls[1][1][4], ['reboot']);
});

/** The six account actions of S4 design section 1: the stored action, the public one, its label. */
const accountActions = [
  ['suspend', 'suspend-users', 'Suspend users'],
  ['reactivate', 'reactivate-users', 'Reactivate users'],
  ['move-org-unit', 'move-users', 'Move users'],
  ['sign-out', 'sign-out-users', 'Sign out users'],
  [
    'require-password-change',
    'require-password-change',
    'Require password change',
  ],
  ['reset-password', 'reset-password', 'Reset password'],
];
const accountRows = accountActions.map(([stored], index) =>
  jobRow({
    display_id: `UAC-00${index + 1}`,
    kind:
      stored === 'reset-password'
        ? 'user-password-reset'
        : 'user-account-action',
    entity_type: 'user',
    action: stored,
  }),
);

test('a list with one job of each account action shows six labels', async () => {
  const db = database([
    ['AS matching', [{ matching: 6, observed_at: new Date() }]],
    ['ORDER BY j.created_at DESC', accountRows],
  ]);
  const page = await new Jobs(db).list(
    session(),
    'C0123456',
    {},
    undefined,
    100,
  );
  assert.deepEqual(
    page.jobs.map((job) => [job.action, JOB_ACTION_LABELS[job.action]]),
    accountActions.map(([, action, label]) => [action, label]),
  );
});

test('each account action filter sends its stored action and admits its own job alone', async () => {
  for (const [index, [stored, action]] of accountActions.entries()) {
    const db = database([
      ['AS matching', [{ matching: 1, observed_at: new Date() }]],
      ['ORDER BY j.created_at DESC', []],
    ]);
    await new Jobs(db).list(
      session(),
      'C0123456',
      { action: [action] },
      undefined,
      100,
    );
    assert.equal(db.calls.length, 2);
    // Read the predicate of each query and apply it to the six rows. Without the kind of the five
    // actions in its list, the filter Suspend users also admits a Reactivate job.
    for (const [text, values] of db.calls) {
      const [, list] =
        /\(j\.kind NOT IN \(([^)]*)\) OR j\.action=ANY\(\$5::text\[\]\)\)/.exec(
          text,
        );
      const narrowed = list.split(',').map((kind) => kind.replaceAll("'", ''));
      assert.deepEqual(values[4], [stored]);
      assert.deepEqual(
        accountRows.filter(
          (row) =>
            values[3].includes(row.kind) &&
            (!narrowed.includes(row.kind) || values[4].includes(row.action)),
        ),
        [accountRows[index]],
        action,
      );
    }
  }
});

test('Latest activity keeps the counters from the header, not from the samples', () => {
  const activity = latestActivity(
    jobRow({ failed: 260, unknown: 40 }),
    [
      {
        operation_number: 1,
        device_id: 'd1',
        serial_number: 'C0A1-0001',
        outcome_reason: 'quota',
        google_status: 429,
        google_reason: 'rateLimitExceeded',
        updated_at: new Date('2026-10-06T12:00:00.000Z'),
      },
    ],
    [],
    'UPD-006',
  );
  assert.equal(activity.failed.count, 260);
  assert.equal(activity.unknown.count, 40);
  assert.equal(activity.failed.operations.length, 1);
  assert.equal(activity.unknown.operations.length, 0);
});

test('a failed status sample names its action, and a field or command sample names none', () => {
  const row = (overrides) => ({
    operation_number: 2,
    device_id: 'd2',
    serial_number: 'C0A1-0002',
    outcome_reason: 'google-invalid-request',
    google_status: 400,
    google_reason: 'The request is invalid.',
    updated_at: new Date('2026-10-06T12:00:00.000Z'),
    ...overrides,
  });
  const activity = latestActivity(
    jobRow({ failed: 3 }),
    [
      row({ requested_value: 'DISABLED' }),
      row({ field: 'notes', requested_value: 'Room 2' }),
      row({ requested_value: null }),
    ],
    [],
    'CHG-003',
  );
  assert.deepEqual(
    activity.failed.operations.map((operation) => operation.statusAction),
    ['disable', null, null],
  );
  // The three status actions of an import job, and the command row of another job.
  for (const [requested, action] of [
    ['ACTIVE', 'reenable'],
    ['DEPROVISIONED', 'deprovision'],
  ])
    assert.equal(
      latestActivity(
        jobRow({ failed: 1 }),
        [row({ requested_value: requested })],
        [],
        'CHG-003',
      ).failed.operations[0].statusAction,
      action,
      `${requested} names ${action}.`,
    );
});

const CANCEL_AT = new Date('2026-10-26T12:06:00.000Z');

/** A header row of a job that a person asked to cancel. */
const cancelledRow = (overrides = {}) =>
  jobRow({
    status: 'cancelled',
    finished_at: new Date('2026-10-26T12:06:05.000Z'),
    cancel_requested_at: CANCEL_AT,
    cancel_requested_by: REQUESTER,
    cancel_requested_by_name: 'Ada Lovelace',
    ...overrides,
  });

test('a summary maps the cancelled counter and the stored cancel request', () => {
  const summary = jobSummary(
    cancelledRow({
      kind: 'device-update',
      display_id: 'UPD-004',
      target_count: 8,
      succeeded: 3,
      failed: 1,
      unknown: 0,
      cancelled: 2,
    }),
  );
  assert.equal(summary.status, 'cancelled');
  assert.equal(summary.progress.cancelled, 2);
  // An operation that never left the worker has settled, so it is not pending.
  assert.equal(summary.progress.pending, 2);
  assert.deepEqual(summary.cancelRequest, {
    at: CANCEL_AT.toISOString(),
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
});

test('a summary without a request answers a null cancel request', () => {
  assert.equal(jobSummary(jobRow()).cancelRequest, null);
});

test('the list joins the person of the stored cancel request', async () => {
  const db = database([
    ['AS matching', [{ matching: 1, observed_at: new Date() }]],
    ['ORDER BY j.created_at DESC', [cancelledRow({ display_id: 'UPD-004' })]],
  ]);
  const page = await new Jobs(db).list(
    session(),
    'C0123456',
    {},
    undefined,
    50,
  );
  assert.deepEqual(page.jobs[0].cancelRequest, {
    at: CANCEL_AT.toISOString(),
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  const [paged] = db.calls.at(-1);
  assert.ok(
    paged.includes(
      'LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by',
    ),
    'The list reads the cancel person of each row.',
  );
  assert.ok(paged.includes('cb.display_name AS cancel_requested_by_name'));
});

test('the detail carries the cancel request of its header', async () => {
  const db = database([
    ['p.display_name AS requested_by_name', [cancelledRow()]],
    ['WHERE job_id=$1 AND status=$2', []],
  ]);
  const detail = await new Jobs(db).detail(session(), 'C0123456', 'REF-001');
  assert.deepEqual(detail.cancelRequest, {
    at: CANCEL_AT.toISOString(),
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  const [header] = db.calls;
  assert.ok(
    header[0].includes(
      'LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by',
    ),
  );
});

test('seesEveryJob answers true for coverage all of jobs:read or jobs:manage alone', () => {
  const reader = (...assetCoverage) => session([], assetCoverage);
  for (const action of ['jobs:read', 'jobs:manage']) {
    assert.equal(
      seesEveryJob(reader({ action, coverage: 'all' })),
      true,
      `${action} coverage all sees every job.`,
    );
    assert.equal(
      seesEveryJob(reader({ action, coverage: 'scoped' })),
      false,
      `${action} coverage scoped sees only its jobs.`,
    );
  }
  // Another action with coverage all, or no coverage, does not see every job.
  assert.equal(
    seesEveryJob(reader({ action: 'devices:read', coverage: 'all' })),
    false,
  );
  assert.equal(seesEveryJob(session()), false);
  // A district or platform grant without coverage all is not the rule in TypeScript.
  // The SQL rule reads the grant scope and gives a root collection every job.
  assert.equal(
    seesEveryJob(
      session([{ action: 'jobs:manage', scope: { kind: 'platform' } }]),
    ),
    false,
  );
});

test('seesEveryJob answers true for audit:read at platform scope alone', () => {
  const platform = { kind: 'platform' };
  const audit = session(
    [{ action: 'audit:read', scope: platform }],
    [{ action: 'devices:read', coverage: 'all' }],
  );
  assert.equal(seesEveryJob(audit), true);
  // A district audit:read grant is not platform scope, and no coverage entry is audit:read.
  assert.equal(
    seesEveryJob(
      session([
        {
          action: 'audit:read',
          scope: { kind: 'district', customerId: 'C0123456' },
        },
      ]),
    ),
    false,
  );
  // A district resource check refuses a platform-only action.
  assert.equal(
    isAuthorized(audit.identity.grants, 'audit:read', {
      kind: 'district',
      customerId: 'C0123456',
    }),
    false,
  );
});

test('readCustomer admits an audit reader and customer refuses it', async () => {
  const forbidden = (message) => () => {
    throw Object.assign(new Error(message), { code: '42501' });
  };
  const audit = session([
    { action: 'audit:read', scope: { kind: 'platform' } },
  ]);
  const db = database([
    ['cc.job_reader', forbidden('Job read authority is required.')],
    ['cc.entity_job_reader', forbidden('User read authority is required.')],
    ['cc.audit_reader', [{ customer_id: 'C0123456' }]],
  ]);
  assert.equal(await new Jobs(db).readCustomer(audit), 'C0123456');
  assert.ok(
    db.calls.some(([text]) => text.includes('cc.audit_reader')),
    'The Audit gate names the customer after the Jobs and Users gates refuse.',
  );
  // No write route admits audit:read: customer keeps the Jobs gate alone.
  const writeDb = database([
    ['cc.job_reader', forbidden('Job read authority is required.')],
  ]);
  await assert.rejects(
    new Jobs(writeDb).customer(audit),
    (error) => error instanceof ForbiddenException,
  );
  assert.equal(
    writeDb.calls.some(([text]) => text.includes('cc.audit_reader')),
    false,
    'The write admission never asks the Audit gate.',
  );
  // A caller with none of the read actions keeps today's 403.
  const noneDb = database([
    ['cc.job_reader', forbidden('Job read authority is required.')],
    ['cc.entity_job_reader', forbidden('User read authority is required.')],
    ['cc.audit_reader', forbidden('Audit read authority is required.')],
  ]);
  await assert.rejects(
    new Jobs(noneDb).readCustomer(session()),
    (error) => error instanceof ForbiddenException,
  );
});

// ---------------------------------------------------------------------------------------------
// Slice 10a: the job list and the job detail read the latest execution of a new-model job.
// ---------------------------------------------------------------------------------------------

const EXECUTION_ID = '55555555-5555-4555-8555-555555555555';

/**
 * One new-model job row: the job columns of `j.*` and the latest-execution columns of `x.*`.
 * The old status and counters stay `accepted` and 0, as migration 042 writes them.
 */
const executionJobRow = (overrides = {}) => ({
  ...jobRow({
    display_id: 'UPD-010',
    kind: 'device-update',
    action: 'annotated-location',
    status: 'accepted',
    target_count: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    started_at: null,
    finished_at: null,
  }),
  type: 'deviceUpdate',
  workflow: 'job_execution',
  config_path: '11111111-1111-4111-8111-111111111111/jobConfig.json',
  batch_count: null,
  execution_id: EXECUTION_ID,
  execution_number: 1,
  execution_status: 'running',
  execution_current_step: 'updateApiData',
  execution_success_count: 0,
  execution_failure_count: 0,
  execution_skipped_count: 0,
  execution_failure: null,
  execution_started_at: new Date('2026-10-06T12:00:05.000Z'),
  execution_finished_at: null,
  execution_cancel_requested_at: null,
  execution_cancel_requested_by: null,
  execution_cancel_requested_by_name: null,
  execution_steps: [],
  ...overrides,
});

test('a new-model summary maps every row of ruling 3 onto the contract', () => {
  const summary = jobSummary(
    executionJobRow({
      // The result step of the type carries the batch sums (guard G9).
      execution_steps: [
        {
          step_name: 'updateApiData',
          position: 1,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-10-06T12:00:05.000Z'),
          item_total: 3,
          items_finished: 1,
          success_sum: 1,
          failure_sum: 0,
        },
        {
          step_name: 'verifyApiData',
          position: 2,
          status: 'running',
          batch_count: 1,
          started_at: new Date('2026-10-06T12:00:06.000Z'),
          item_total: 2,
          items_finished: 1,
          success_sum: 2,
          failure_sum: 1,
        },
      ],
      execution_cancel_requested_at: new Date('2026-10-06T12:03:00.000Z'),
      execution_cancel_requested_by: REQUESTER,
      execution_cancel_requested_by_name: 'Ada Lovelace',
    }),
  );
  // Status, both times, the failure, and the cancel request read the execution.
  assert.equal(summary.status, 'running');
  assert.equal(summary.startedAt, '2026-10-06T12:00:05.000Z');
  assert.equal(summary.finishedAt, null);
  assert.equal(summary.failure, null);
  assert.deepEqual(summary.cancelRequest, {
    at: '2026-10-06T12:03:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  // The total keeps its rule, the two counts read the result step alone, and the other four
  // counters stay 0 (open point 3). `pending` keeps its formula.
  assert.deepEqual(summary.progress, {
    total: 3,
    succeeded: 2,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  });
  // The phase is null outside an export or a validation action (guard G10).
  assert.equal(summary.phase, null);
  assert.equal(summary.exportSummary, null);
  assert.equal(summary.importSummary, null);
  // Every identity and label field keeps the rule of the job row.
  assert.equal(summary.jobId, '11111111-1111-4111-8111-111111111111');
  assert.equal(summary.displayId, 'UPD-010');
  assert.equal(summary.revision, 4);
  assert.equal(summary.action, 'update-device-annotations');
  assert.equal(summary.entityType, 'device');
  assert.deepEqual(summary.scope, { kind: 'devices', deviceCount: 3 });
  assert.deepEqual(summary.requestedBy, {
    id: REQUESTER,
    displayName: 'Ada Lovelace',
  });
  assert.equal(summary.createdAt, '2026-10-06T12:00:00.000Z');
});

test('each execution status shows its contract status, and no execution shows accepted', () => {
  for (const status of [
    'queued',
    'running',
    'awaiting-devices',
    'completed',
    'completed-with-errors',
    'failed',
    'needs-review',
    'cancelled',
  ])
    assert.equal(
      jobSummary(executionJobRow({ execution_status: status })).status,
      status,
    );
  // Guard G3: the stored `accepted` column of a new-model row never shows while an execution
  // exists, whatever the row stores.
  assert.equal(
    jobSummary(
      executionJobRow({ status: 'accepted', execution_status: 'queued' }),
    ).status,
    'queued',
  );
  const none = jobSummary(
    executionJobRow({
      execution_id: null,
      execution_status: null,
      execution_current_step: null,
      execution_success_count: null,
      execution_failure_count: null,
      execution_started_at: null,
      execution_finished_at: null,
    }),
  );
  assert.equal(none.status, 'accepted');
  assert.equal(none.startedAt, null);
  assert.equal(none.finishedAt, null);
  assert.equal(none.progress.succeeded, 0);
  assert.equal(none.progress.failed, 0);
});

test('a terminal execution answers its own counts and its failure code', () => {
  const summary = jobSummary(
    executionJobRow({
      target_count: 10,
      execution_status: 'completed-with-errors',
      execution_success_count: 7,
      execution_failure_count: 2,
      execution_failure: 'network-failure',
      execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
      // The step sums must not decide a terminal execution.
      execution_steps: [
        {
          step_name: 'verifyApiData',
          position: 2,
          status: 'succeeded',
          batch_count: 1,
          started_at: new Date('2026-10-06T12:00:06.000Z'),
          item_total: 10,
          items_finished: 10,
          success_sum: 99,
          failure_sum: 0,
        },
      ],
    }),
  );
  assert.equal(summary.status, 'completed-with-errors');
  assert.equal(summary.finishedAt, '2026-10-06T12:05:00.000Z');
  assert.equal(summary.failure, 'network-failure');
  assert.deepEqual(summary.progress, {
    total: 10,
    succeeded: 7,
    failed: 2,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 1,
  });
});

test('a phase entry outside an export or validation action answers no phase', () => {
  // Guard G10: the mutation answers a phase for every action with a phases entry. The contract
  // refine of jobSummarySchema refuses a phase outside the two file actions.
  const reads = {
    deviceUpdate: {
      resultStep: 'verifyApiData',
      phases: { updateApiData: 'write-rows' },
    },
  };
  const row = executionJobRow({
    execution_status: 'running',
    execution_current_step: 'updateApiData',
    execution_steps: [
      {
        step_name: 'updateApiData',
        position: 1,
        status: 'running',
        batch_count: 2,
        started_at: new Date('2026-10-06T12:00:05.000Z'),
        item_total: 6,
        items_finished: 3,
        success_sum: 3,
        failure_sum: 0,
      },
    ],
  });
  const summary = executionJobSummary(row, reads);
  assert.equal(summary.phase, null);
});

test('a row without a type answers the summary of the old pipeline unchanged', () => {
  const summary = jobSummary(jobRow(), Date.parse('2026-10-07T00:00:00.000Z'));
  assert.deepEqual(summary, {
    jobId: '11111111-1111-4111-8111-111111111111',
    displayId: 'REF-001',
    revision: 4,
    action: 'refresh-inventory',
    status: 'completed',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 3 },
    requestedBy: { id: REQUESTER, displayName: 'Ada Lovelace' },
    createdAt: '2026-10-06T12:00:00.000Z',
    startedAt: '2026-10-06T12:00:00.000Z',
    finishedAt: '2026-10-06T12:02:00.000Z',
    progress: {
      total: 3,
      succeeded: 2,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    failure: null,
    cancelRequest: null,
  });
  // A row with the new-model columns at null takes the same branch.
  assert.deepEqual(jobSummary(jobRow({ type: null })), summary);
});

test('a refresh of organization units or custom attribute categories names what it reads', () => {
  const refresh = (type, entityType, succeeded) =>
    jobSummary(
      executionJobRow({
        display_id: 'REF-005',
        kind: 'inventory-refresh',
        type,
        entity_type: entityType,
        action: null,
        scope_kind: 'all-devices',
        target_count: null,
        execution_status: 'completed',
        execution_success_count: succeeded,
        execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
      }),
    );
  for (const succeeded of [0, 1, 8]) {
    const units = refresh('orgUnitSync', 'device', succeeded);
    assert.equal(units.refreshOf, 'organization-units');
    // The entity type stays, because the Entity type filter reads the same column.
    assert.equal(units.entityType, 'device');
    const categories = refresh('userSchemaSync', 'user', succeeded);
    assert.equal(categories.refreshOf, 'custom-attribute-categories');
    assert.equal(categories.entityType, 'user');
  }
  // A refresh of devices or users is named by its entity type alone.
  for (const [type, entityType] of [
    ['deviceFullSync', 'device'],
    ['deviceSync', 'device'],
    ['userFullSync', 'user'],
    ['userSync', 'user'],
  ])
    assert.equal('refreshOf' in refresh(type, entityType, 8), false, type);
});

test('a typed row names its stored action and every category row reads the stored column', () => {
  // A typed category row reads the stored `cc.jobs.action`; its plan row is absent (review R1).
  assert.equal(
    jobSummary(
      executionJobRow({
        kind: 'user-schema-change',
        type: 'userSchemaChange',
        action: 'edit-category',
      }),
    ).action,
    'edit-category',
  );
  // A category row reads the stored action, typed or not.
  assert.equal(
    jobSummary(
      jobRow({
        kind: 'user-schema-change',
        action: 'delete-category',
      }),
    ).action,
    'delete-category',
  );
  // A category row without a stored category action answers the released default.
  assert.equal(
    jobSummary(
      jobRow({
        kind: 'user-schema-change',
        action: null,
      }),
    ).action,
    'update-device-annotations',
  );
  // An old write row reads the stored `cc.jobs.action`, as a typed row does.
  assert.equal(
    jobSummary(
      jobRow({
        kind: 'device-command',
        action: 'powerwash',
      }),
    ).action,
    'powerwash-devices',
  );
  // An old write row without a stored action answers the released default.
  assert.equal(
    jobSummary(
      jobRow({
        kind: 'device-command',
        action: null,
      }),
    ).action,
    'update-device-annotations',
  );
  // A typed write row reads `cc.jobs.action`.
  assert.equal(
    jobSummary(
      executionJobRow({
        kind: 'device-status',
        type: 'deviceStatus',
        action: 'deprovision',
      }),
    ).action,
    'deprovision-devices',
  );
});

test('no job of the two account kinds reads as a device update', () => {
  for (const [index, [, action]] of accountActions.entries()) {
    const { kind, action: stored } = accountRows[index];
    assert.equal(jobSummary(accountRows[index]).action, action);
    assert.equal(
      executionJobSummary(executionJobRow({ kind, action: stored })).action,
      action,
    );
    // A direct `cc.create_job` call can store another action or none.
    for (const other of ['annotated-location', null])
      assert.ok(
        accountActions.some(
          ([, known]) =>
            known === jobSummary(jobRow({ kind, action: other })).action,
        ),
        `${kind} ${other}`,
      );
  }
});

test('Latest activity of a new-model job reads the mapped counts before finalization', () => {
  const steps = [
    {
      step_name: 'updateApiData',
      position: 1,
      status: 'running',
      batch_count: 1,
      started_at: new Date('2026-10-06T12:00:05.000Z'),
      item_total: 3,
      items_finished: 1,
      success_sum: 1,
      failure_sum: 0,
    },
    {
      step_name: 'verifyApiData',
      position: 2,
      status: 'running',
      batch_count: 1,
      started_at: new Date('2026-10-06T12:00:06.000Z'),
      item_total: 3,
      items_finished: 1,
      success_sum: 2,
      failure_sum: 1,
    },
  ];
  // A running execution holds no finalized counters, so the result step of the type decides.
  const running = executionJobRow({
    execution_status: 'running',
    execution_success_count: 0,
    execution_failure_count: 0,
    execution_steps: steps,
  });
  assert.equal(jobSummary(running).progress.failed, 1);
  assert.equal(executionLatestActivity(running).failed.count, 1);
  assert.equal(executionLatestActivity(running).unknown.count, 0);
  assert.deepEqual(executionLatestActivity(running).failed.operations, []);
  // A terminal execution counts its own two counters.
  const terminal = executionJobRow({
    execution_status: 'completed-with-errors',
    execution_success_count: 2,
    execution_failure_count: 1,
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
  });
  assert.equal(executionLatestActivity(terminal).failed.count, 1);
  // A job without an execution counts nothing.
  const created = executionJobRow({
    execution_id: null,
    execution_status: null,
    execution_success_count: null,
    execution_failure_count: null,
    execution_started_at: null,
  });
  assert.equal(executionLatestActivity(created).failed.count, 0);
  // The injected type map names the result step.
  assert.equal(
    executionLatestActivity(running, {
      deviceUpdate: { resultStep: 'updateApiData' },
    }).failed.count,
    0,
  );
});

test('the list reads no file for a page of new-model rows', async () => {
  let reads = 0;
  const db = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', [executionJobRow()]],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, {
    store: async () => {
      reads += 1;
      throw new Error('the list read a job file');
    },
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.equal(page.jobs.length, 1);
  assert.equal(page.jobs[0].status, 'running');
  assert.equal(reads, 0, 'the list reads no file');
});

test('a detail reads results.json only for a terminal export that sets exportOutputs', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-export-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  await store.writeJson(
    jobConfigPath(jobId),
    { options: { purpose: 'edit', format: 'csv' } },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, EXECUTION_ID),
    {
      outputs: {
        exportPath: `${jobId}/${EXECUTION_ID}/export.csv`,
        sizeBytes: 2048,
        rows: 12,
        columns: 5,
        sheetUrl: null,
      },
    },
    1024 * 1024,
  );
  const stored = executionJobRow({
    type: 'deviceExport',
    kind: 'device-export',
    action: 'export-devices',
    scope_kind: 'rows',
    target_count: 12,
    execution_status: 'completed',
    execution_success_count: 12,
    execution_failure_count: 0,
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
    file_visible: true,
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, {
    location,
    store: factory,
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  const detail = await jobs.detail(session(), 'C0123456', 'UPD-010');
  assert.deepEqual(detail.exportSummary, { purpose: 'edit' });
  assert.deepEqual(detail.exportFile, {
    name: 'devices-for-editing-UPD-010.csv',
    format: 'csv',
    sizeBytes: 2048,
    rows: 12,
    columns: 5,
    expiresAt: null,
    sheetUrl: null,
    canDownload: true,
  });
  // The latest activity counts read the execution, and hold no sample.
  assert.equal(detail.latestActivity.failed.count, 0);
  assert.equal(detail.latestActivity.unknown.count, 0);
  assert.deepEqual(detail.latestActivity.failed.operations, []);
  // Review R3: a failed execution that wrote no outputs opens its detail with no file.
  const failedExecution = '66666666-6666-4666-8666-666666666666';
  await store.writeJson(
    resultsPath(jobId, failedExecution),
    {
      status: 'failed',
      success: [],
      failure: [{ 'device-1': { error: 'export-too-large' } }],
    },
    1024 * 1024,
  );
  stored.execution_id = failedExecution;
  stored.execution_status = 'failed';
  stored.execution_failure = 'export-too-large';
  const failed = await jobs.detail(session(), 'C0123456', 'UPD-010');
  assert.equal(failed.exportFile, null);
  assert.equal(failed.status, 'failed');
});

test('a failed export with present malformed outputs answers 503 from the detail', async (t) => {
  // Review R3 round 2: the failed detail keeps a legitimate no-artifact result readable, but a
  // results file that claims outputs it cannot validate is a store fault at the detail boundary.
  const location = await mkdtemp(
    join(tmpdir(), 'jobs-detail-export-malformed-'),
  );
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  await store.writeJson(
    jobConfigPath(jobId),
    { options: { purpose: 'edit', format: 'csv' } },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, EXECUTION_ID),
    {
      status: 'failed',
      success: [],
      failure: [{ 'device-1': { error: 'export-too-large' } }],
      outputs: {
        exportPath: `${jobId}/${EXECUTION_ID}/export.csv`,
        sizeBytes: null,
        rows: 'wrong',
        columns: 5,
        sheetUrl: null,
      },
    },
    1024 * 1024,
  );
  const stored = executionJobRow({
    type: 'deviceExport',
    kind: 'device-export',
    action: 'export-devices',
    scope_kind: 'rows',
    target_count: 12,
    execution_status: 'failed',
    execution_failure: 'export-too-large',
    execution_success_count: 0,
    execution_failure_count: 12,
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, {
    location,
    store: factory,
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  await assert.rejects(
    jobs.detail(session(), 'C0123456', 'UPD-010'),
    (error) => {
      assert.equal(error.getStatus?.(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('a terminal job of another type reads no file', async () => {
  let reads = 0;
  const stored = executionJobRow({
    execution_status: 'completed',
    execution_success_count: 3,
    execution_failure_count: 0,
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, {
    store: async () => {
      reads += 1;
      throw new Error('a non-export job read a file');
    },
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  const detail = await jobs.detail(session(), 'C0123456', 'UPD-010');
  assert.equal(detail.exportFile, null);
  assert.equal(reads, 0, 'a job of another type reads no file');
});

test('a missing results.json answers 503 from the export detail', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-missing-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const stored = executionJobRow({
    type: 'deviceExport',
    kind: 'device-export',
    action: 'export-devices',
    scope_kind: 'rows',
    target_count: 12,
    execution_status: 'completed',
    execution_success_count: 12,
    execution_failure_count: 0,
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, {
    location,
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  await assert.rejects(
    jobs.detail(session(), 'C0123456', 'UPD-010'),
    (error) => {
      assert.equal(error.getStatus?.(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Slice 10a review E1: the Deprovision detail reads its reason from jobConfig.json alone.
// ---------------------------------------------------------------------------------------------

const DEPROVISION_REASON = 'DEPROVISION_REASON_RETIRING_DEVICE';

/** One new-model Deprovision job row, with no old detail row and a null old reason column. */
const deprovisionJobRow = (overrides = {}) =>
  executionJobRow({
    display_id: 'STS-900',
    kind: 'device-status',
    type: 'deviceStatus',
    action: 'deprovision',
    scope_kind: 'devices',
    ...overrides,
  });

/** The two statements of a detail read: the header and the step states. */
const deprovisionDatabase = (stored) =>
  database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);

test('a new-model Deprovision detail reads its reason from jobConfig', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-deprovision-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const stored = deprovisionJobRow();
  await (
    await factory()
  ).writeJson(
    jobConfigPath(stored.job_id),
    {
      type: 'deviceStatus',
      options: {
        action: 'deprovision',
        deprovisionReason: DEPROVISION_REASON,
        roundSize: 250,
      },
      data: { devices: [] },
    },
    64 * 1024 * 1024,
  );
  const jobs = new Jobs(deprovisionDatabase(stored), {
    location,
    store: factory,
  });
  const detail = await jobs.detail(session(), 'C0123456', 'STS-900');
  assert.equal(detail.action, 'deprovision-devices');
  assert.equal(detail.statusAction, 'deprovision');
  assert.equal(detail.deprovisionReason, DEPROVISION_REASON);
});

test('a new-model Deprovision detail answers 503 when jobConfig is missing', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-deprovision-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const stored = deprovisionJobRow();
  const jobs = new Jobs(deprovisionDatabase(stored), {
    location,
    store: () => createJobFileStore({ location }),
  });
  await assert.rejects(
    jobs.detail(session(), 'C0123456', 'STS-900'),
    (error) => {
      assert.equal(error.getStatus?.(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('a new-model Deprovision detail answers 503 when jobConfig holds no valid reason', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-deprovision-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const stored = deprovisionJobRow();
  await (
    await factory()
  ).writeJson(
    jobConfigPath(stored.job_id),
    { type: 'deviceStatus', options: { deprovisionReason: 'NOT_A_REASON' } },
    64 * 1024 * 1024,
  );
  const jobs = new Jobs(deprovisionDatabase(stored), {
    location,
    store: factory,
  });
  await assert.rejects(
    jobs.detail(session(), 'C0123456', 'STS-900'),
    (error) => {
      assert.equal(error.getStatus?.(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'job-store-unavailable',
      });
      return true;
    },
  );
});

test('the header of a new-model Deprovision job reads no file', async () => {
  let reads = 0;
  const stored = deprovisionJobRow();
  const jobs = new Jobs(deprovisionDatabase(stored), {
    store: async () => {
      reads += 1;
      throw new Error('the header read a job file');
    },
  });
  const header = await jobs.header(session(), 'C0123456', 'STS-900');
  assert.equal(header['action'], 'deprovision');
  assert.equal(reads, 0, 'the header reads no file');
});

test('a new-model export summary carries the purpose of its jobConfig', () => {
  // Review R6: a report export must reach the formatter as `Report ready`, and the export dialog
  // restores its purpose from the same summary.
  const summary = jobSummary(
    executionJobRow({
      type: 'deviceExport',
      kind: 'device-export',
      action: 'export-devices',
      scope_kind: 'rows',
      export_purpose: 'report',
    }),
  );
  assert.deepEqual(summary.action, 'export-devices');
  assert.deepEqual(summary.exportSummary, { purpose: 'report' });
  const bare = jobSummary(
    executionJobRow({
      type: 'deviceExport',
      kind: 'device-export',
      action: 'export-devices',
      scope_kind: 'rows',
    }),
  );
  assert.equal(
    bare.exportSummary,
    null,
    'A row without an attached purpose keeps a null summary.',
  );
});

test('a list of export rows carries the purpose from each jobConfig', async (t) => {
  // Review R6: the export dialog and the formatter read the purpose on the list answer.
  const location = await mkdtemp(join(tmpdir(), 'jobs-list-export-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  await store.writeJson(
    jobConfigPath(jobId),
    {
      options: { purpose: 'report', format: 'csv', columns: ['serialNumber'] },
    },
    1024 * 1024,
  );
  const db = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    [
      'ORDER BY j.created_at DESC',
      [
        executionJobRow({
          job_id: jobId,
          display_id: 'EXP-004',
          type: 'deviceExport',
          kind: 'device-export',
          action: 'export-devices',
          scope_kind: 'rows',
          target_count: 3,
        }),
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, {
    location,
    store: factory,
    reads: { deviceExport: { resultStep: 'buildExport', exportOutputs: true } },
  });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.deepEqual(page.jobs[0].exportSummary, { purpose: 'report' });
});

// Slice 11c1: the schedule link of a Jobs row (Ruling 11).
test('a job summary carries schedule only when the row has one (G9)', () => {
  const scheduled = jobSummary(
    executionJobRow({ schedule_display_id: 'SCH-012' }),
  );
  assert.deepEqual(scheduled.schedule, { displayId: 'SCH-012' });
  const plain = jobSummary(executionJobRow());
  assert.equal('schedule' in plain, false);
});

// Slice 11c1: the executions page (Ruling 9, guard G10).
const executionRow = (overrides = {}) => ({
  execution_id: EXECUTION_ID,
  number: 3,
  trigger: 'schedule',
  status: 'completed',
  failure: null,
  success_count: 2,
  failure_count: 0,
  skipped_count: 0,
  current_step: null,
  created_at: '2026-10-06T12:00:00.000Z',
  started_at: '2026-10-06T12:00:05.000Z',
  finished_at: '2026-10-06T12:01:00.000Z',
  type: 'deviceUpdate',
  kind: 'device-update',
  target_count: 2,
  ...overrides,
});

function executionsDatabase(
  rows,
  { visible = true, jobType = 'deviceUpdate', steps = [] } = {},
) {
  return database([
    [
      'AS observed_at',
      () =>
        visible
          ? [
              {
                job_id: '11111111-1111-4111-8111-111111111111',
                type: jobType,
                observed_at: '2026-10-06T12:10:00.000Z',
              },
            ]
          : [],
    ],
    ['AS matching', [{ matching: rows.length }]],
    [
      'ORDER BY e.number DESC',
      (values) => {
        const limit = Number(values.at(-1));
        const cursorAt = values.length === 6 ? Number(values[4]) : null;
        return rows
          .filter((row) => cursorAt === null || row.number < cursorAt)
          .slice(0, limit);
      },
    ],
    ['FROM cc.job_execution_steps s', steps],
  ]);
}

test('the executions page is newest first, keyset paged, and maps the 10a progress (G10)', async () => {
  const rows = [
    executionRow({ number: 3, status: 'running', finished_at: null }),
    executionRow({
      number: 2,
      status: 'completed-with-errors',
      success_count: 1,
      failure_count: 1,
      failure: 'connection-changed',
      created_at: '2026-10-05T12:00:00.000Z',
      started_at: '2026-10-05T12:00:05.000Z',
      finished_at: '2026-10-05T12:01:00.000Z',
    }),
  ];
  const steps = [
    {
      execution_id: EXECUTION_ID,
      step_name: 'verifyApiData',
      position: 2,
      status: 'running',
      batch_count: 2,
      started_at: '2026-10-06T12:00:06.000Z',
      item_total: 2,
      items_finished: 1,
      success_sum: 1,
      failure_sum: 1,
    },
  ];
  const db = executionsDatabase(rows, { steps });
  const jobs = new Jobs(db, { reads: JOB_TYPE_READS });
  const first = await jobs.executions(
    session(),
    'C0123456',
    'UPD-010',
    undefined,
    1,
  );
  assert.equal(first.matching, 2);
  assert.equal(first.observedAt, '2026-10-06T12:10:00.000Z');
  assert.equal(first.nextCursor, '3');
  assert.deepEqual(first.executions[0], {
    number: 3,
    trigger: 'schedule',
    status: 'running',
    progress: {
      total: 2,
      succeeded: 1,
      failed: 1,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    failure: null,
    createdAt: '2026-10-06T12:00:00.000Z',
    startedAt: '2026-10-06T12:00:05.000Z',
    finishedAt: null,
  });
  // The statelessly fake page keeps the newest row only; cursor 3 returns row 2.
  const second = await jobs.executions(
    session(),
    'C0123456',
    'UPD-010',
    '3',
    1,
  );
  assert.deepEqual(
    second.executions.map((entry) => entry.number),
    [2],
  );
  assert.equal(second.nextCursor, null);
  assert.deepEqual(db.calls.at(-1)[1], [
    ACTOR,
    1,
    'C0123456',
    '11111111-1111-4111-8111-111111111111',
    3,
    2,
  ]);
  assert.match(
    db.calls[0][0],
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  assert.match(
    db.calls[2][0],
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  assert.match(
    db.calls[3][0],
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  // A terminal execution counts its own two counters and its failure text.
  const terminal = await new Jobs(
    executionsDatabase([rows[1]], { steps: [] }),
    { reads: JOB_TYPE_READS },
  ).executions(session(), 'C0123456', 'UPD-010', undefined, 50);
  assert.equal(terminal.executions[0].progress.succeeded, 1);
  assert.equal(terminal.executions[0].progress.failed, 1);
  assert.equal(terminal.executions[0].failure, 'connection-changed');
  assert.equal(terminal.executions[0].finishedAt, '2026-10-05T12:01:00.000Z');
});

test('FX-3: a running command job counts the pollCommands batch row in the list, the activity panel, and the executions list', async () => {
  // The job page detail counts the 20 items of the newest pollCommands round file: 2 succeeded,
  // 18 pending (`job-execution-items.ts`, `job-execution-item-reads.ts`). While the batch stays
  // open, the list summary, the Activity panel, and the executions list answer the same counts.
  const jobPageProgress = progressOf(20, {
    succeeded: 2,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
  });
  const steps = [
    {
      execution_id: EXECUTION_ID,
      step_name: 'issueCommands',
      position: 0,
      status: 'succeeded',
      batch_count: 1,
      started_at: new Date('2026-10-06T12:00:05.000Z'),
      item_total: 20,
      items_finished: 20,
      success_sum: 20,
      failure_sum: 0,
    },
    {
      execution_id: EXECUTION_ID,
      step_name: 'pollCommands',
      position: 1,
      status: 'running',
      batch_count: 1,
      started_at: new Date('2026-10-06T12:00:06.000Z'),
      item_total: 20,
      items_finished: 0,
      success_sum: 2,
      failure_sum: 0,
    },
  ];
  const row = executionJobRow({
    display_id: 'CMD-001',
    kind: 'device-command',
    action: 'reboot',
    type: 'deviceCommand',
    target_count: 20,
    execution_status: 'running',
    execution_current_step: 'pollCommands',
    execution_steps: steps,
  });
  const listDb = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', [row]],
    ['FROM cc.job_execution_steps s', steps],
  ]);
  const list = await new Jobs(listDb, {
    store: async () => {
      throw new Error('the list read a job file');
    },
  }).list(session(), 'C0123456', {}, undefined, 50);
  assert.deepEqual(list.jobs[0].progress, jobPageProgress);

  const activityDb = database([
    [
      'SELECT clock_timestamp() AS now',
      [{ now: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    ['SELECT seen_at FROM cc.job_activity_seen', []],
    [
      "j.status IN ('running','awaiting-devices')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 1 }] : [row],
    ],
    [
      "j.status IN ('accepted','queued','held')",
      (values, text) =>
        text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
    ],
    [
      'min(COALESCE(j.execution_finished_at, j.finished_at))',
      [{ count: 0, next_expiry_at: null }],
    ],
    ['ORDER BY COALESCE(j.execution_finished_at, j.finished_at) DESC', []],
    ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
    ['FROM cc.job_execution_steps s', steps],
  ]);
  const activity = await new JobDetailReads({ database: activityDb }).activity(
    session(),
    'C0123456',
  );
  assert.deepEqual(activity.running.jobs[0].progress, jobPageProgress);

  const executionsDb = executionsDatabase(
    [
      executionRow({
        type: 'deviceCommand',
        kind: 'device-command',
        status: 'running',
        success_count: 0,
        failure_count: 0,
        finished_at: null,
        current_step: 'pollCommands',
        target_count: 20,
      }),
    ],
    { steps, jobType: 'deviceCommand' },
  );
  const executions = await new Jobs(executionsDb, {
    reads: JOB_TYPE_READS,
  }).executions(session(), 'C0123456', 'CMD-001', undefined, 50);
  assert.deepEqual(executions.executions[0].progress, jobPageProgress);
});

test('the Jobs list, bell, job page, and executions page show the same succeeded, failed, unknown, skipped, expired, and cancelled counts for an ended execution', async () => {
  const now = new Date('2026-10-06T12:10:00.000Z');
  // The stored failure total holds each item without a success. The last case gives each count its
  // own value, so no count can stand in for another one.
  for (const [status, stored, expected] of [
    [
      'cancelled',
      {
        success_count: 38,
        failure_count: 10,
        skipped_count: 0,
        cancelled_count: 8,
        unknown_count: 1,
        expired_count: 0,
      },
      {
        total: 48,
        succeeded: 38,
        failed: 1,
        unknown: 1,
        skipped: 0,
        expired: 0,
        cancelled: 8,
        pending: 0,
      },
    ],
    [
      'completed-with-errors',
      {
        success_count: 20,
        failure_count: 28,
        skipped_count: 5,
        cancelled_count: 11,
        unknown_count: 3,
        expired_count: 7,
      },
      {
        total: 48,
        succeeded: 20,
        failed: 2,
        unknown: 3,
        skipped: 5,
        expired: 7,
        cancelled: 11,
        pending: 0,
      },
    ],
  ]) {
    const row = executionJobRow({
      target_count: 48,
      execution_status: status,
      execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
      ...Object.fromEntries(
        Object.entries(stored).map(([name, value]) => [
          `execution_${name}`,
          value,
        ]),
      ),
    });
    const db = database([
      ['AS matching', [{ matching: 1, observed_at: now }]],
      ['ORDER BY j.created_at DESC', [row]],
      ['FROM cc.job_execution_steps s', []],
      [
        'p.display_name AS requested_by_name',
        (values, text) => [headerRow(text, row)],
      ],
    ]);
    const jobs = new Jobs(db, { reads: JOB_TYPE_READS });
    const list = await jobs.list(session(), 'C0123456', {}, undefined, 50);
    assert.deepEqual(list.jobs[0].progress, expected, status);
    const detail = await jobs.detail(session(), 'C0123456', 'UPD-010');
    assert.deepEqual(detail.progress, expected, status);
    assert.equal(detail.latestActivity.failed.count, expected.failed, status);
    assert.equal(detail.latestActivity.unknown.count, expected.unknown, status);

    const activityDb = database([
      ['SELECT clock_timestamp() AS now', [{ now }]],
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
        'min(COALESCE(j.execution_finished_at, j.finished_at))',
        [{ count: 1, next_expiry_at: now }],
      ],
      ['ORDER BY COALESCE(j.execution_finished_at, j.finished_at) DESC', [row]],
      ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: true }]],
      ['FROM cc.job_execution_steps s', []],
    ]);
    const activity = await new JobDetailReads({
      database: activityDb,
      reads: JOB_TYPE_READS,
    }).activity(session(), 'C0123456');
    assert.deepEqual(activity.recent.jobs[0].progress, expected, status);

    const executions = await new Jobs(
      executionsDatabase([
        executionRow({ status, target_count: 48, ...stored }),
      ]),
      { reads: JOB_TYPE_READS },
    ).executions(session(), 'C0123456', 'UPD-010', undefined, 50);
    assert.deepEqual(executions.executions[0].progress, expected, status);
  }
});

test('the Jobs list, job page, and executions page show the same running counts from the result step', async () => {
  const steps = [
    {
      execution_id: EXECUTION_ID,
      step_name: 'verifyApiData',
      position: 2,
      status: 'running',
      batch_count: 1,
      started_at: '2026-10-06T12:00:06.000Z',
      item_total: 20,
      items_finished: 20,
      success_sum: 5,
      failure_sum: 15,
      skipped_sum: 2,
      cancelled_sum: 5,
      unknown_sum: 3,
      expired_sum: 4,
    },
  ];
  const stored = executionJobRow({
    target_count: 20,
    execution_current_step: 'verifyApiData',
    execution_steps: steps,
  });
  const expected = {
    total: 20,
    succeeded: 5,
    failed: 1,
    unknown: 3,
    skipped: 2,
    expired: 4,
    cancelled: 5,
    pending: 0,
  };
  const listDb = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', [stored]],
    ['FROM cc.job_execution_steps s', steps],
  ]);
  const list = await new Jobs(listDb, { reads: JOB_TYPE_READS }).list(
    session(),
    'C0123456',
    {},
    undefined,
    50,
  );
  assert.deepEqual(list.jobs[0].progress, expected);

  const detailDb = database([
    ['FROM cc.job_execution_steps s', steps],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const detail = await new Jobs(detailDb, { reads: JOB_TYPE_READS }).detail(
    session(),
    'C0123456',
    'UPD-010',
  );
  assert.deepEqual(detail.progress, expected);

  const execution = executionRow({
    status: 'running',
    finished_at: null,
    success_count: 0,
    failure_count: 0,
    skipped_count: 0,
    target_count: 20,
  });
  const executionsDb = executionsDatabase([execution], { steps });
  const executions = await new Jobs(executionsDb, {
    reads: JOB_TYPE_READS,
  }).executions(session(), 'C0123456', 'UPD-010', undefined, 50);
  assert.deepEqual(executions.executions[0].progress, expected);
});

test('a running account job and a running value job show the counts of an ended verifyApiData batch', async () => {
  // Batch 0 of two batches ended its read-back. The send step already ended for all 20 users.
  const stepOf = (name, position, counts) => ({
    execution_id: EXECUTION_ID,
    step_name: name,
    position,
    batch_count: 2,
    started_at: new Date('2026-10-06T12:00:06.000Z'),
    item_total: 20,
    ...counts,
  });
  const steps = [
    stepOf('updateApiData', 0, {
      status: 'succeeded',
      items_finished: 20,
      success_sum: 15,
      failure_sum: 5,
      skipped_sum: 2,
    }),
    stepOf('verifyApiData', 1, {
      status: 'running',
      items_finished: 10,
      success_sum: 6,
      failure_sum: 4,
      skipped_sum: 1,
    }),
  ];
  for (const [type, kind, action, displayId] of [
    ['userAccountAction', 'user-account-action', 'suspend', 'UAC-001'],
    ['userAttributeUpdate', 'user-attribute-update', null, 'UAT-001'],
  ]) {
    const row = executionJobRow({
      display_id: displayId,
      kind,
      action,
      type,
      entity_type: 'user',
      target_count: 20,
      execution_current_step: 'verifyApiData',
      execution_steps: steps,
    });
    const expected = {
      total: 20,
      succeeded: 6,
      failed: 3,
      unknown: 0,
      skipped: 1,
      expired: 0,
      cancelled: 0,
      pending: 10,
    };
    const now = new Date('2026-10-06T12:10:00.000Z');
    const db = database([
      ['AS matching', [{ matching: 1, observed_at: now }]],
      ['ORDER BY j.created_at DESC', [row]],
      ['FROM cc.job_execution_steps s', steps],
      [
        'p.display_name AS requested_by_name',
        (values, text) => [headerRow(text, row)],
      ],
    ]);
    const jobs = new Jobs(db);
    const list = await jobs.list(session(), 'C0123456', {}, undefined, 50);
    assert.deepEqual(list.jobs[0].progress, expected, type);
    const detail = await jobs.detail(session(), 'C0123456', displayId);
    assert.deepEqual(detail.progress, expected, type);

    const activityDb = database([
      ['SELECT clock_timestamp() AS now', [{ now }]],
      ['SELECT seen_at FROM cc.job_activity_seen', []],
      [
        "j.status IN ('running','awaiting-devices')",
        (values, text) =>
          text.includes('count(*)::int AS count') ? [{ count: 1 }] : [row],
      ],
      [
        "j.status IN ('accepted','queued','held')",
        (values, text) =>
          text.includes('count(*)::int AS count') ? [{ count: 0 }] : [],
      ],
      [
        'min(COALESCE(j.execution_finished_at, j.finished_at))',
        [{ count: 0, next_expiry_at: null }],
      ],
      ['ORDER BY COALESCE(j.execution_finished_at, j.finished_at) DESC', []],
      ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
      ['FROM cc.job_execution_steps s', steps],
    ]);
    const activity = await new JobDetailReads({
      database: activityDb,
    }).activity(session(), 'C0123456');
    assert.deepEqual(activity.running.jobs[0].progress, expected, type);

    // A terminal job keeps its own counters.
    const ended = jobSummary({
      ...row,
      execution_status: 'completed-with-errors',
      execution_success_count: 13,
      execution_failure_count: 7,
      execution_skipped_count: 2,
      execution_finished_at: now,
    }).progress;
    assert.deepEqual(
      [ended.succeeded, ended.failed, ended.skipped],
      [13, 5, 2],
      type,
    );
  }
});

test('S5-B3 kinds', async () => {
  for (const [kind, stored, action] of [
    ['user-export', 'export-users', 'export-users'],
    ['user-import', 'sync-changes', 'validate-user-import'],
    ['user-import-apply', 'import-changes', 'apply-user-import'],
  ]) {
    assert.equal(actionOf({ kind, action: stored }), action);
    const db = database([
      ['AS matching', [{ matching: 0, observed_at: new Date() }]],
      ['ORDER BY j.created_at DESC', []],
    ]);
    await new Jobs(db).list(
      session(),
      'C0123456',
      { action: [action] },
      undefined,
      100,
    );
    assert.equal(db.calls.length, 2);
    // The kind has one action, so no stored action narrows it.
    for (const [text, values] of db.calls) {
      assert.deepEqual(values[3], [kind], action);
      assert.equal(text.includes('j.action=ANY('), false, action);
    }
  }
});

test('S5-B3 stored user export', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-user-export-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const files = { location, store: async () => store };
  const now = new Date();
  // The list, the activity panel, and the page of one stored job row.
  const answersOf = async (row) => {
    const running = row.execution_finished_at === null;
    const steps = ['FROM cc.job_execution_steps s', row.execution_steps];
    const list = await new Jobs(
      database([
        ['AS matching', [{ matching: 1, observed_at: now }]],
        ['ORDER BY j.created_at DESC', () => [{ ...row }]],
        steps,
      ]),
      files,
    ).list(session(), 'C0123456', {}, undefined, 50);
    const section = (holds) => (values, text) =>
      text.includes('count(*)::int AS count')
        ? [{ count: holds ? 1 : 0, next_expiry_at: null }]
        : holds
          ? [{ ...row }]
          : [];
    const activity = await new JobDetailReads({
      ...files,
      database: database([
        ['SELECT clock_timestamp() AS now', [{ now }]],
        ['SELECT seen_at FROM cc.job_activity_seen', []],
        ['SELECT EXISTS(SELECT 1 FROM cc.jobs j', [{ attention: false }]],
        ["j.status IN ('running','awaiting-devices')", section(running)],
        ["j.status IN ('accepted','queued','held')", section(false)],
        ['COALESCE(j.execution_finished_at, j.finished_at)', section(!running)],
        steps,
      ]),
    }).activity(session(), 'C0123456');
    const detail = await new Jobs(
      database([
        steps,
        [
          'p.display_name AS requested_by_name',
          (values, text) => [headerRow(text, row)],
        ],
      ]),
      files,
    ).detail(session(), 'C0123456', row.display_id);
    const shown = running ? activity.running : activity.recent;
    return { list: list.jobs[0], panel: shown.jobs[0], page: detail };
  };
  for (const [displayId, options, name] of [
    [
      'EXP-001',
      { purpose: 'edit', columns: [], categories: [] },
      'users-for-editing-EXP-001.csv',
    ],
    [
      'EXP-002',
      { purpose: 'report', columns: ['primaryEmail'], categories: [] },
      'user-report-EXP-002.csv',
    ],
  ]) {
    const jobId = `11111111-1111-4111-8111-111111111${displayId.slice(-3)}`;
    // The options hold no format, as the export route writes them.
    await store.writeJson(
      jobConfigPath(jobId),
      {
        batchSize: 2,
        options: userExportJobOptionsSchema.parse(options),
        data: {
          users: [{ 'user-1': {} }, { 'user-2': {} }, { 'user-3': {} }],
          recorded: { 'user-1': { orgUnitPath: '/Schools/A' } },
        },
      },
      1024 * 1024,
    );
    const build = {
      execution_id: EXECUTION_ID,
      step_name: 'buildExport',
      position: 1,
      status: 'running',
      batch_count: 2,
      started_at: now,
      item_total: 3,
      items_finished: 2,
      success_sum: 1,
      failure_sum: 1,
      skipped_sum: 1,
      cancelled_sum: 0,
      unknown_sum: 0,
      expired_sum: 0,
    };
    const join = {
      ...build,
      step_name: 'aggregateDataset',
      position: 2,
      batch_count: 1,
      item_total: 1,
      items_finished: 0,
      success_sum: 0,
      failure_sum: 0,
      skipped_sum: 0,
    };
    const built = {
      ...build,
      status: 'succeeded',
      items_finished: 3,
      success_sum: 2,
    };
    const row = executionJobRow({
      job_id: jobId,
      display_id: displayId,
      type: 'userExport',
      kind: 'user-export',
      action: 'export-users',
      entity_type: 'user',
      scope_kind: 'rows',
      target_count: 3,
      execution_current_step: 'buildExport',
      execution_steps: [build],
      file_visible: true,
    });
    const finished = {
      ...row,
      execution_status: 'completed-with-errors',
      execution_current_step: null,
      execution_finished_at: now,
      execution_success_count: 2,
      execution_failure_count: 1,
      execution_skipped_count: 1,
      execution_steps: [
        built,
        { ...join, status: 'succeeded', items_finished: 1 },
      ],
    };
    await store.writeJson(
      resultsPath(jobId, EXECUTION_ID),
      {
        outputs: {
          exportPath: `${jobId}/${EXECUTION_ID}/export.csv`,
          sizeBytes: 2048,
          rows: 2,
          columns: 7,
          sheetUrl: null,
        },
      },
      1024 * 1024,
    );
    const noItems = { failed: 0, unknown: 0, expired: 0, cancelled: 0 };
    let page;
    for (const [state, stored, phase, progress] of [
      [
        'the rows',
        row,
        { name: 'write-rows', done: 2, total: 3 },
        { ...noItems, total: 3, succeeded: 1, skipped: 1, pending: 1 },
      ],
      [
        'the join',
        {
          ...row,
          execution_current_step: 'aggregateDataset',
          execution_steps: [built, join],
        },
        { name: 'prepare-download', done: 0, total: null },
        { ...noItems, total: 3, succeeded: 2, skipped: 1, pending: 0 },
      ],
      [
        'the end',
        finished,
        { name: 'prepare-download', done: 1, total: null },
        { ...noItems, total: 3, succeeded: 2, skipped: 1, pending: 0 },
      ],
    ]) {
      const answers = await answersOf(stored);
      for (const [place, answer] of Object.entries(answers)) {
        const label = `${displayId}, ${state}, ${place}`;
        assert.equal(answer.action, 'export-users', label);
        assert.equal(answer.entityType, 'user', label);
        assert.deepEqual(
          answer.exportSummary,
          { purpose: options.purpose },
          label,
        );
        assert.deepEqual(answer.phase, phase, label);
        assert.deepEqual(answer.progress, progress, label);
      }
      page = answers.page;
    }
    const file = {
      name,
      format: 'csv',
      sizeBytes: 2048,
      rows: 2,
      columns: 7,
      expiresAt: null,
      sheetUrl: null,
      canDownload: true,
    };
    assert.deepEqual(page.exportFile, file);
    // A person without the file still sees its name and its facts.
    const refused = await answersOf({ ...finished, file_visible: false });
    assert.deepEqual(refused.page.exportFile, { ...file, canDownload: false });
    await assert.rejects(
      new Jobs(
        targetsDatabase({ job_id: jobId, type: 'userExport' }),
        files,
      ).targets(session(), 'C0123456', displayId, undefined, 50),
      (error) => {
        assert.equal(error.getStatus(), 409);
        assert.deepEqual(error.getResponse(), {
          reason: 'job-targets-unavailable',
        });
        return true;
      },
    );
  }
});

test('no source file under api/src names cc.devices or cc.users', async () => {
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const offenders = [];
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.includes('.test.')) continue;
      const text = await readFile(full, 'utf8');
      if (/cc\.(devices|users)\b/.test(text)) offenders.push(full);
    }
  };
  await walk(directory);
  assert.deepEqual(offenders, []);
});

/** An export execution read and a call of the one file rule, both with their opening parenthesis. */
const exportExecutionRead =
  /\bcc\.(?:read_export_execution|read_user_export_execution)\b/;
const jobFileVisibleCall = /\bjobFileVisibleSql\s*\(/;

/**
 * The API source files that call an export execution read without calling `jobFileVisibleSql`.
 * A file that imports the name alone keeps the read without the rule, so a call is required.
 * Both the source check and its planted test run this walk.
 */
async function exportReadersWithoutFileRule(directory) {
  const offenders = [];
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.includes('.test.') || !entry.name.endsWith('.ts'))
        continue;
      const text = await readFile(full, 'utf8');
      if (exportExecutionRead.test(text) && !jobFileVisibleCall.test(text))
        offenders.push(full);
    }
  };
  await walk(directory);
  return offenders;
}

const userImportRead = /\bcc\.read_import_job\b/;

/**
 * The files under `api/src/app/users/` that call `cc.read_import_job` without calling
 * `jobFileVisibleSql`. The device import routes use the function with their own file rule, so the
 * walk stays inside the user routes (card S5-B7 guard 44).
 */
async function userImportReadersWithoutFileRule(directory) {
  const offenders = [];
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.includes('.test.') || !entry.name.endsWith('.ts'))
        continue;
      const relative = full.slice(directory.length).replaceAll('\\', '/');
      if (!relative.startsWith('/app/users/')) continue;
      const text = await readFile(full, 'utf8');
      if (userImportRead.test(text) && !jobFileVisibleCall.test(text))
        offenders.push(full);
    }
  };
  await walk(directory);
  return offenders;
}

test('no source file under api/src repeats the job visibility SQL, writes its own path test, or keeps jobReadable', async () => {
  const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
  const visibilityFile = fileURLToPath(
    new URL('./job-visibility.ts', import.meta.url),
  );
  const named = [];
  const pathTests = [];
  const legacyRule = [];
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.includes('.test.') || !entry.name.endsWith('.ts'))
        continue;
      const text = await readFile(full, 'utf8');
      if (
        full !== visibilityFile &&
        /cc\.(job_visible|job_viewer|job_in_view|job_file_visible)\b/.test(text)
      )
        named.push(full);
      if (
        full !== visibilityFile &&
        text.includes('access_scope_paths') &&
        text.includes('target_org_unit_paths')
      )
        pathTests.push(full);
      if (/\bjobReadable\b/.test(text)) legacyRule.push(full);
    }
  };
  await walk(sourceRoot);
  // S5-B3/S5-B5: the read of an export execution and the one file rule share a statement.
  const readWithoutRule = await exportReadersWithoutFileRule(sourceRoot);
  // S5-B7: a user import read keeps the file rule in the same statement too.
  const importReadWithoutRule =
    await userImportReadersWithoutFileRule(sourceRoot);
  assert.deepEqual(
    named,
    [],
    'job-visibility.ts holds every visibility SQL text',
  );
  assert.deepEqual(pathTests, [], 'no API file writes its own job path test');
  assert.deepEqual(legacyRule, [], 'jobReadable is gone');
  assert.ok(
    isDeepStrictEqual(readWithoutRule, []),
    'Every API caller of an export read calls jobFileVisibleSql in the same statement.',
  );
  assert.ok(
    isDeepStrictEqual(importReadWithoutRule, []),
    'Every user import caller of cc.read_import_job calls jobFileVisibleSql in the same statement.',
  );
});

test('S5-B5 source check a planted caller of the read function without jobFileVisibleSql fails', async () => {
  // The shared rule of the walk above, on a planted tree. Each read function has a bare caller and
  // a caller that only names the rule in an unused import; both are offenders. The two callers of
  // the rule are not.
  const directory = await mkdtemp(join(tmpdir(), 'cc-jobs-source-'));
  try {
    const planted = [
      [
        'bare-export.ts',
        "export const sql = 'SELECT cc.read_export_execution($1)';\n",
      ],
      [
        'bare-user.ts',
        "export const sql = 'SELECT cc.read_user_export_execution($1)';\n",
      ],
      [
        'name-only.ts',
        "import { jobFileVisibleSql } from './job-visibility';\nexport const sql = 'SELECT cc.read_user_export_execution($1)';\n",
      ],
    ];
    const compliant = [
      [
        'called-export.ts',
        "import { jobFileVisibleSql } from './job-visibility';\nexport const sql = `SELECT cc.read_export_execution($1) WHERE ${jobFileVisibleSql({})}`;\n",
      ],
      [
        'called-user.ts',
        "import { jobFileVisibleSql } from './job-visibility';\nexport const sql = `SELECT cc.read_user_export_execution($1) WHERE ${jobFileVisibleSql({})}`;\n",
      ],
    ];
    const offenders = [];
    for (const [name, text] of planted) {
      const path = join(directory, name);
      await writeFile(path, text);
      offenders.push(path);
    }
    for (const [name, text] of compliant)
      await writeFile(join(directory, name), text);
    assert.ok(
      isDeepStrictEqual(
        (await exportReadersWithoutFileRule(directory)).sort(),
        offenders.sort(),
      ),
      'The source check flags a caller of a read function without a jobFileVisibleSql call.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('S5-B7 source check a planted user import reader without jobFileVisibleSql fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-jobs-user-import-'));
  try {
    const users = join(directory, 'app', 'users');
    await mkdir(users, { recursive: true });
    const planted = [
      ['bare.ts', "export const sql = 'SELECT cc.read_import_job($1)';\\n"],
      [
        'named.ts',
        "import { jobFileVisibleSql } from './job-visibility';\\nexport const sql = 'SELECT cc.read_import_job($1)';\\n",
      ],
    ];
    const offenders = [];
    for (const [name, text] of planted) {
      const path = join(users, name);
      await writeFile(path, text);
      offenders.push(path);
    }
    await writeFile(
      join(users, 'called.ts'),
      "import { jobFileVisibleSql } from './job-visibility';\\nexport const sql = `SELECT cc.read_import_job($1) WHERE ${jobFileVisibleSql({})}`;\\n",
    );
    await writeFile(
      join(directory, 'app', 'other.ts'),
      "export const sql = 'SELECT cc.read_import_job($1)';\\n",
    );
    assert.ok(
      isDeepStrictEqual(
        (await userImportReadersWithoutFileRule(directory)).sort(),
        offenders.sort(),
      ),
      'The S5-B7 source check flags a user route that reads imports without the file rule.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an invisible or missing job answers 404 job-not-found and a job without type an empty page', async () => {
  const invisible = executionsDatabase([], { visible: false });
  await assert.rejects(
    new Jobs(invisible, { reads: JOB_TYPE_READS }).executions(
      session(),
      'C0123456',
      'UPD-010',
      undefined,
      50,
    ),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse().reason === 'job-not-found',
  );
  const old = executionsDatabase([], { jobType: null });
  const page = await new Jobs(old, { reads: JOB_TYPE_READS }).executions(
    session(),
    'C0123456',
    'UPD-010',
    undefined,
    50,
  );
  assert.deepEqual(
    { ...page, observedAt: undefined },
    {
      executions: [],
      matching: 0,
      nextCursor: null,
      observedAt: undefined,
    },
  );
  assert.equal(old.calls.length, 1);
});

// Slice 11c1: the target devices page (Ruling 10, guard G11).
function targetsDatabase(job, devices = []) {
  return database([
    ['j.display_id=$4', job === null ? [] : [job]],
    ['FROM cc.devices d', devices],
  ]);
}

test('the targets page answers the recorded values, pages by index, and reads no cc.devices row (G11)', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-targets-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const jobId = '11111111-1111-4111-8111-111111111111';
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  await store.writeJson(
    jobConfigPath(jobId),
    {
      data: {
        devices: [{ 'dev-1': {} }, { 'dev-2': {} }, { 'dev-3': {} }],
        recorded: {
          'dev-1': { serialNumber: 'SN-1', orgUnitPath: '/Schools/A' },
          'dev-2': { serialNumber: 'SN-2', orgUnitPath: '/Schools/B' },
        },
      },
    },
    1024 * 1024,
  );
  const db = targetsDatabase({ job_id: jobId, type: 'deviceUpdate' }, [
    {
      device_id: 'dev-2',
      serial_number: 'SN-CURRENT',
      org_unit_path: '/Schools/New',
    },
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const first = await jobs.targets(
    session(),
    'C0123456',
    'UPD-010',
    undefined,
    2,
  );
  assert.deepEqual(first, {
    targets: [
      { deviceId: 'dev-1', serialNumber: 'SN-1', orgUnitPath: '/Schools/A' },
      { deviceId: 'dev-2', serialNumber: 'SN-2', orgUnitPath: '/Schools/B' },
    ],
    matching: 3,
    nextCursor: '2',
  });
  assert.equal(db.calls.length, 1, 'The target read queries no inventory row.');
  assert.equal(
    db.calls.some(([text]) => text.includes('cc.devices')),
    false,
  );
  const second = await jobs.targets(session(), 'C0123456', 'UPD-010', '2', 2);
  assert.deepEqual(second, {
    targets: [{ deviceId: 'dev-3', serialNumber: null, orgUnitPath: null }],
    matching: 3,
    nextCursor: null,
  });
});

test('a sync of requested devices answers IDs with a null serial number and a null path', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-targets-sync-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const jobId = '11111111-1111-4111-8111-111111111111';
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  await store.writeJson(
    jobConfigPath(jobId),
    { data: { devices: [{ 'dev-1': {} }, { 'dev-2': {} }] } },
    1024 * 1024,
  );
  const jobs = new Jobs(
    targetsDatabase({ job_id: jobId, type: 'deviceSync' }),
    {
      location,
      store: factory,
    },
  );
  assert.deepEqual(
    await jobs.targets(session(), 'C0123456', 'UPD-010', undefined, 50),
    {
      targets: [
        { deviceId: 'dev-1', serialNumber: null, orgUnitPath: null },
        { deviceId: 'dev-2', serialNumber: null, orgUnitPath: null },
      ],
      matching: 2,
      nextCursor: null,
    },
  );
});

test('a full sync job, a job without devices, and a broken store answer their refusals (G11)', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-targets-bad-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const jobId = '11111111-1111-4111-8111-111111111111';
  const factory = () => createJobFileStore({ location });
  let reads = 0;
  const store = async (root) => {
    reads += 1;
    return factory();
  };
  const jobs = (db) => new Jobs(db, { location, store });
  const expectStatus = async (promise, status, reason) => {
    await assert.rejects(promise, (error) => {
      assert.equal(error.getStatus?.(), status);
      assert.equal(error.getResponse().reason, reason);
      return true;
    });
  };
  // Neither job holds a target list. A reset writes no job file at all.
  for (const type of ['deviceFullSync', 'userPasswordReset'])
    await expectStatus(
      jobs(targetsDatabase({ job_id: jobId, type })).targets(
        session(),
        'C0123456',
        'UPD-010',
        undefined,
        50,
      ),
      409,
      'job-targets-unavailable',
    );
  assert.equal(reads, 0, 'neither job reads a file');
  await (
    await factory()
  ).writeJson(jobConfigPath(jobId), { data: { users: [] } }, 1024 * 1024);
  await expectStatus(
    jobs(targetsDatabase({ job_id: jobId, type: 'deviceUpdate' })).targets(
      session(),
      'C0123456',
      'UPD-010',
      undefined,
      50,
    ),
    409,
    'job-targets-unavailable',
  );
  // A missing file and a throwing store factory both answer 503.
  const missingId = '22222222-2222-4222-8222-222222222222';
  await expectStatus(
    jobs(targetsDatabase({ job_id: missingId, type: 'deviceUpdate' })).targets(
      session(),
      'C0123456',
      'UPD-010',
      undefined,
      50,
    ),
    503,
    'job-store-unavailable',
  );
  await expectStatus(
    new Jobs(targetsDatabase({ job_id: jobId, type: 'deviceUpdate' }), {
      location,
      store: async () => {
        throw new Error('down');
      },
    }).targets(session(), 'C0123456', 'UPD-010', undefined, 50),
    503,
    'job-store-unavailable',
  );
  await expectStatus(
    jobs(targetsDatabase(null)).targets(
      session(),
      'C0123456',
      'UPD-010',
      undefined,
      50,
    ),
    404,
    'job-not-found',
  );
  assert.equal(reads, 2, 'an invisible job reads no file');
});

test('the targets of a user job with recorded names answer 409, and a malformed device record keeps 503', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-targets-user-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const recorded = {
    'user-1': { name: 'Example User', orgUnitPath: '/Schools/A' },
  };
  for (const [index, [type, dataKey, status, reason]] of [
    ['userAccountAction', 'users', 409, 'job-targets-unavailable'],
    ['userAttributeUpdate', 'users', 409, 'job-targets-unavailable'],
    // A name is no part of a device record.
    ['deviceUpdate', 'devices', 503, 'job-store-unavailable'],
  ].entries()) {
    const jobId = `${index + 1}1111111-1111-4111-8111-111111111111`;
    await store.writeJson(
      jobConfigPath(jobId),
      { data: { [dataKey]: [{ 'user-1': {} }], recorded } },
      1024 * 1024,
    );
    await assert.rejects(
      new Jobs(targetsDatabase({ job_id: jobId, type }), {
        location,
        store: async () => store,
      }).targets(session(), 'C0123456', 'UAC-001', undefined, 50),
      (error) => {
        assert.equal(error.getStatus(), status, type);
        assert.deepEqual(error.getResponse(), { reason }, type);
        return true;
      },
    );
  }
});

test('the Jobs list reads no job file (G11)', async () => {
  let reads = 0;
  const db = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    ['ORDER BY j.created_at DESC', [executionJobRow()]],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, {
    location: '/unused',
    store: async () => {
      reads += 1;
      throw new Error('the list read a job file');
    },
  });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.equal(page.jobs.length, 1);
  assert.equal(reads, 0);
});

test('the Jobs list reads no job file for a schedule-linked row (G11)', async () => {
  let reads = 0;
  const db = database([
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    [
      'ORDER BY j.created_at DESC',
      [executionJobRow({ schedule_display_id: 'SCH-012' })],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, {
    location: '/unused',
    store: async () => {
      reads += 1;
      throw new Error('the list read a job file');
    },
  });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.equal(page.jobs.length, 1);
  assert.equal(page.jobs[0].schedule.displayId, 'SCH-012');
  assert.equal(reads, 0, 'a schedule-linked row reads no file');
});

test('a typed CAT detail reads its category block from jobConfig', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-typed-cat-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const now = new Date();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const fieldTypes = JSON.parse(
    '{"Homeroom":"STRING","__proto__":"STRING","OldRoom":"INT64"}',
  );
  const body = {
    schemaName: 'StudentInfo',
    displayName: 'Student details',
    fields: [
      {
        fieldId: 'f-1',
        fieldName: 'Homeroom',
        displayName: 'Homeroom',
        fieldType: 'STRING',
        numericIndexingSpec: { minValue: 1, maxValue: 12 },
      },
      {
        fieldId: 'f-2',
        fieldName: '__proto__',
        displayName: 'Prototype',
        fieldType: 'STRING',
        numericIndexingSpec: null,
      },
    ],
  };
  const changes = [
    {
      fieldId: 'f-1',
      fieldName: 'Homeroom',
      displayName: 'Homeroom',
      change: 'changed',
      properties: ['numericIndexingSpec'],
    },
    {
      fieldId: 'f-2',
      fieldName: '__proto__',
      displayName: 'Prototype',
      change: 'added',
      properties: [],
    },
    {
      fieldId: 'f-3',
      fieldName: 'OldRoom',
      displayName: 'Old room',
      change: 'removed',
      properties: [],
      holders: 1,
    },
  ];
  const options = {
    action: 'edit-category',
    schemaName: 'StudentInfo',
    displayName: 'Student details',
    body,
    changes,
    fieldTypes,
    previousName: 'Student info',
    scopeName: 'Student details',
  };
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userSchemaChange',
      jobId,
      batchSize: 500,
      options,
      data: { categories: [] },
    },
    1024 * 1024,
  );
  const stored = executionJobRow({
    job_id: jobId,
    display_id: 'CAT-001',
    kind: 'user-schema-change',
    entity_type: 'user',
    scope_kind: 'rows',
    type: 'userSchemaChange',
    action: 'edit-category',
    target_count: 1,
    succeeded: 1,
    failed: 0,
    execution_id: EXECUTION_ID,
    execution_status: 'completed',
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_started_at: now,
    execution_finished_at: now,
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const completed = await jobs.detail(session(), 'C0123456', 'CAT-001');
  assert.deepEqual(completed.category, {
    scopeName: 'Student details',
    previousName: 'Student info',
    rows: [
      {
        change: 'rename',
        displayName: 'Student details',
        fieldType: null,
        range: null,
        holders: null,
        previousName: 'Student info',
        properties: [],
        outcome: 'succeeded',
      },
      {
        change: 'changed',
        displayName: 'Homeroom',
        fieldType: 'STRING',
        range: { minValue: 1, maxValue: 12 },
        holders: null,
        previousName: null,
        properties: ['numericIndexingSpec'],
        outcome: 'succeeded',
      },
      {
        change: 'added',
        displayName: 'Prototype',
        fieldType: 'STRING',
        range: null,
        holders: null,
        previousName: null,
        properties: [],
        outcome: 'succeeded',
      },
      {
        change: 'removed',
        displayName: 'Old room',
        fieldType: 'INT64',
        range: null,
        holders: 1,
        previousName: null,
        properties: [],
        outcome: 'succeeded',
      },
    ],
    total: 4,
    nextCursor: null,
  });

  const pageOne = await jobs.detail(session(), 'C0123456', 'CAT-001', {
    cursor: '0',
    limit: '2',
  });
  assert.deepEqual(
    pageOne.category.rows.map((row) => row.change),
    ['changed', 'added'],
  );
  assert.equal(pageOne.category.total, 4);
  assert.equal(pageOne.category.nextCursor, '2');
  const pageTwo = await jobs.detail(session(), 'C0123456', 'CAT-001', {
    cursor: '2',
    limit: '2',
  });
  assert.deepEqual(
    pageTwo.category.rows.map((row) => row.change),
    ['removed'],
  );
  assert.equal(pageTwo.category.nextCursor, null);
  await assert.rejects(
    () => jobs.detail(session(), 'C0123456', 'CAT-001', { limit: '201' }),
    (error) =>
      error instanceof BadRequestException &&
      error.getResponse().reason === 'invalid-request',
  );

  stored.execution_status = 'running';
  stored.execution_finished_at = null;
  const running = await jobs.detail(session(), 'C0123456', 'CAT-001');
  assert.deepEqual(
    running.category.rows.map((row) => row.outcome),
    ['pending', 'pending', 'pending', 'pending'],
  );
  stored.execution_status = 'failed';
  const failed = await jobs.detail(session(), 'C0123456', 'CAT-001');
  assert.deepEqual(
    failed.category.rows.map((row) => row.outcome),
    ['failed', 'failed', 'failed', 'failed'],
  );

  const missingLocation = await mkdtemp(
    join(tmpdir(), 'jobs-typed-cat-missing-'),
  );
  t.after(() => rm(missingLocation, { recursive: true, force: true }));
  const missing = new Jobs(db, {
    location: missingLocation,
    store: () => createJobFileStore({ location: missingLocation }),
  });
  await assert.rejects(
    () => missing.detail(session(), 'C0123456', 'CAT-001'),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'job-store-unavailable',
  );

  let storeCalls = 0;
  const hidden = new Jobs(
    database([['p.display_name AS requested_by_name', []]]),
    {
      location,
      store: async () => {
        storeCalls += 1;
        return store;
      },
    },
  );
  await assert.rejects(
    () => hidden.detail(session(), 'C0123456', 'CAT-001'),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse().reason === 'job-not-found',
  );
  assert.equal(storeCalls, 0, 'the header read comes before the file read');
});

test('a typed CAT list row keeps its scope name from job metadata', () => {
  const now = new Date();
  const typed = executionJobRow({
    kind: 'user-schema-change',
    entity_type: 'user',
    display_id: 'CAT-010',
    type: 'userSchemaChange',
    action: 'create-category',
    target_count: 1,
    scope_name: 'Student details',
    target_org_unit_paths: null,
    execution_status: 'completed',
    execution_started_at: now,
    execution_finished_at: now,
  });
  const summary = jobSummary(typed);
  assert.deepEqual(summary.category, { scopeName: 'Student details' });
  // SC17: a category named like an OrgUnit path answers its scope_name, not the path column.
  const pathNamed = executionJobRow({
    kind: 'user-schema-change',
    entity_type: 'user',
    display_id: 'CAT-013',
    type: 'userSchemaChange',
    action: 'create-category',
    target_count: 1,
    scope_name: '/Schools/Smith',
    target_org_unit_paths: null,
    execution_status: 'completed',
    execution_started_at: now,
    execution_finished_at: now,
  });
  assert.deepEqual(jobSummary(pathNamed).category, {
    scopeName: '/Schools/Smith',
  });
  // SC17: a path-looking value in the old path column is never read as the category name.
  const pathOnly = executionJobRow({
    kind: 'user-schema-change',
    entity_type: 'user',
    display_id: 'CAT-012',
    type: 'userSchemaChange',
    action: 'create-category',
    target_count: 1,
    scope_name: null,
    target_org_unit_paths: ['/Schools/Smith'],
    execution_status: 'completed',
    execution_started_at: now,
    execution_finished_at: now,
  });
  assert.equal('category' in jobSummary(pathOnly), false);
  // A typeless category row reads no plan row and carries no category block.
  const typeless = jobRow({
    kind: 'user-schema-change',
    entity_type: 'user',
    display_id: 'CAT-011',
    action: 'create-category',
    target_count: 1,
    status: 'completed',
    started_at: now,
    finished_at: now,
  });
  assert.equal('category' in jobSummary(typeless), false);
  assert.equal(
    'category' in
      jobSummary(
        executionJobRow({
          kind: 'user-attribute-update',
          entity_type: 'user',
          action: null,
          type: 'userAttributeUpdate',
          target_org_unit_paths: ['Student details'],
        }),
      ),
    false,
  );
});

test('a typed UAT page reads its rows and outcomes from the job files', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-typed-uat-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const realStore = await factory();
  const now = new Date();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const users = [
    {
      'user-a': {
        primaryEmail: 'a@example.org',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Grade',
            before: 9,
            requested: 10,
          },
          {
            schemaName: 'StudentInfo',
            fieldName: 'Homeroom',
            before: 'A',
            requested: 'B',
          },
        ],
      },
    },
    {
      'user-b': {
        primaryEmail: 'b@example.org',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Nickname',
            before: null,
            requested: 'Bee',
          },
        ],
      },
    },
    {
      'user-c': {
        primaryEmail: 'c@example.org',
        rows: [
          {
            schemaName: 'StaffInfo',
            fieldName: 'Department',
            before: 'Math',
            requested: 'Science',
          },
          {
            schemaName: 'StudentInfo',
            fieldName: 'Grade',
            before: 1,
            requested: 2,
          },
        ],
      },
    },
  ];
  await realStore.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userAttributeUpdate',
      jobId,
      batchSize: 2,
      options: { rowCount: 5 },
      data: {
        users,
        recorded: {
          'user-a': { name: 'Alice Example', orgUnitPath: '/Schools/Old' },
          'user-b': { name: 'Bob Example', orgUnitPath: '/Schools/Old' },
        },
      },
    },
    1024 * 1024,
  );
  await realStore.writeJson(
    batchPath(jobId, EXECUTION_ID, 'updateApiData', 0),
    { batch: 0, users: users.slice(0, 2) },
    1024 * 1024,
  );
  await realStore.writeJson(
    batchPath(jobId, EXECUTION_ID, 'updateApiData', 1),
    { batch: 1, users: users.slice(2) },
    1024 * 1024,
  );
  await realStore.writeJson(
    resultsPath(jobId, EXECUTION_ID),
    {
      jobId,
      executionId: EXECUTION_ID,
      success: [{ 'user-a': { outcome: 'succeeded' } }],
      failure: [
        {
          'user-b': {
            outcome: 'failed',
            error: 'not-found',
            googleReason: 'notFound',
          },
        },
        {
          'user-c': {
            outcome: 'unknown',
            error: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    1024 * 1024,
  );

  const batchReads = [];
  const trackedStore = {
    write: realStore.write.bind(realStore),
    writeJson: realStore.writeJson.bind(realStore),
    openRead: realStore.openRead.bind(realStore),
    readJson: async (path, maximumBytes) => {
      batchReads.push(path);
      return realStore.readJson(path, maximumBytes);
    },
    exists: realStore.exists.bind(realStore),
  };
  const stored = executionJobRow({
    job_id: jobId,
    display_id: 'UAT-001',
    kind: 'user-attribute-update',
    entity_type: 'user',
    scope_kind: 'rows',
    type: 'userAttributeUpdate',
    action: null,
    target_count: 3,
    succeeded: 0,
    failed: 0,
    execution_id: EXECUTION_ID,
    execution_status: 'completed-with-errors',
    execution_success_count: 1,
    execution_failure_count: 1,
    execution_started_at: now,
    execution_finished_at: now,
  });
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
    [
      'FROM unnest($2::int[]',
      attributeDetailsQuery(
        new Map([
          ['user-a', 'Alice Current'],
          ['user-b', 'Bob Current'],
          ['user-c', 'Carol Current'],
        ]),
        new Map([
          ['StudentInfo.Grade', 'Grade level'],
          ['StudentInfo.Homeroom', 'Home room'],
          ['StudentInfo.Nickname', 'Nickname label'],
          ['StaffInfo.Department', 'Work department'],
        ]),
      ),
    ],
  ]);
  const jobs = new Jobs(db, {
    location,
    store: async () => trackedStore,
  });
  const expectedRows = [
    {
      operation: 1,
      userId: 'user-a',
      userName: 'Alice Example',
      primaryEmail: 'a@example.org',
      attribute: 'attr:StudentInfo.Grade',
      displayName: 'Grade level',
      currentValue: 9,
      newValue: 10,
      outcome: 'succeeded',
      failureText: null,
    },
    {
      operation: 1,
      userId: 'user-a',
      userName: 'Alice Example',
      primaryEmail: 'a@example.org',
      attribute: 'attr:StudentInfo.Homeroom',
      displayName: 'Home room',
      currentValue: 'A',
      newValue: 'B',
      outcome: 'succeeded',
      failureText: null,
    },
    {
      operation: 2,
      userId: 'user-b',
      userName: 'Bob Example',
      primaryEmail: 'b@example.org',
      attribute: 'attr:StudentInfo.Nickname',
      displayName: 'Nickname label',
      currentValue: null,
      newValue: 'Bee',
      outcome: 'failed',
      failureText: 'Google could not find this user.',
    },
    {
      operation: 3,
      userId: 'user-c',
      userName: null,
      primaryEmail: 'c@example.org',
      attribute: 'attr:StaffInfo.Department',
      displayName: 'Work department',
      currentValue: 'Math',
      newValue: 'Science',
      outcome: 'unknown',
      failureText: 'The network failed before Google answered.',
    },
  ];
  const firstPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-001',
    'all',
    undefined,
    4,
  );
  assert.deepEqual(firstPage, {
    rows: expectedRows,
    totals: { all: 5, failed: 1 },
    nextCursor: '2:StaffInfo.Department',
  });
  assert.equal(
    db.calls.some(([text]) => text.includes('cc.users')),
    false,
    'The value rows read no cc.users name.',
  );

  batchReads.length = 0;
  const nextPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-001',
    'all',
    '2:StaffInfo.Department',
    2,
  );
  assert.deepEqual(
    nextPage.rows.map((row) => `${row.operation}:${row.attribute}`),
    ['3:attr:StudentInfo.Grade'],
  );
  assert.equal(nextPage.nextCursor, null);
  assert.deepEqual(
    nextPage.totals,
    { all: 5, failed: 1 },
    'the failed total stays the user failed rows, not the rows of its batch',
  );
  assert.equal(
    batchReads.some(
      (path) => path === batchPath(jobId, EXECUTION_ID, 'updateApiData', 0),
    ),
    false,
    'a page from the cursor opens no batch file before it',
  );
  assert.ok(
    batchReads.includes(batchPath(jobId, EXECUTION_ID, 'updateApiData', 1)),
  );

  const failedPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-001',
    'failed',
    undefined,
    100,
  );
  assert.deepEqual(
    failedPage.rows.map((row) => row.userId),
    ['user-b'],
  );
  assert.deepEqual(failedPage.totals, { all: 5, failed: 1 });
  assert.equal(failedPage.nextCursor, null);
  assert.deepEqual(failedPage.rows[0], expectedRows[2]);

  const missingLocation = await mkdtemp(
    join(tmpdir(), 'jobs-typed-uat-missing-'),
  );
  t.after(() => rm(missingLocation, { recursive: true, force: true }));
  const missing = new Jobs(db, {
    location: missingLocation,
    store: () => createJobFileStore({ location: missingLocation }),
  });
  await assert.rejects(
    () =>
      missing.attributeRows(
        session(),
        'C0123456',
        'UAT-001',
        'all',
        undefined,
        100,
      ),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'job-store-unavailable',
  );

  let storeCalls = 0;
  const hidden = new Jobs(
    database([['p.display_name AS requested_by_name', []]]),
    {
      location,
      store: async () => {
        storeCalls += 1;
        return trackedStore;
      },
    },
  );
  await assert.rejects(
    () =>
      hidden.attributeRows(
        session(),
        'C0123456',
        'UAT-001',
        'all',
        undefined,
        100,
      ),
    (error) =>
      error instanceof NotFoundException &&
      error.getResponse().reason === 'job-not-found',
  );
  assert.equal(storeCalls, 0, 'the header read comes before the file read');

  await assert.rejects(
    () =>
      jobs.attributeRows(
        session(),
        'C0123456',
        'UAT-001',
        'all',
        'bad-cursor',
        100,
      ),
    (error) =>
      error instanceof BadRequestException &&
      error.getResponse().reason === 'invalid-cursor',
  );
});

test('a typed UAT page keeps mixed-case field order and labels', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-typed-uat-fields-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const now = new Date();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const users = [
    {
      'user-a': {
        primaryEmail: 'a@example.org',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Zebra',
            before: 'old-z',
            requested: 'new-z',
          },
          {
            schemaName: 'StudentInfo',
            fieldName: 'apple',
            before: 'old-a',
            requested: 'new-a',
          },
        ],
      },
    },
    {
      'user-b': {
        primaryEmail: 'b@example.org',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Zebra',
            before: 'fail-z',
            requested: 'next-z',
          },
          {
            schemaName: 'StudentInfo',
            fieldName: 'apple',
            before: 'fail-a',
            requested: 'next-a',
          },
        ],
      },
    },
  ];
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userAttributeUpdate',
      jobId,
      batchSize: 500,
      options: { rowCount: 4 },
      data: { users },
    },
    1024 * 1024,
  );
  await store.writeJson(
    batchPath(jobId, EXECUTION_ID, 'updateApiData', 0),
    { batch: 0, users },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, EXECUTION_ID),
    {
      jobId,
      executionId: EXECUTION_ID,
      success: [{ 'user-a': { outcome: 'succeeded' } }],
      failure: [
        {
          'user-b': {
            outcome: 'failed',
            error: 'not-found',
            googleReason: 'notFound',
          },
        },
      ],
    },
    1024 * 1024,
  );
  const stored = executionJobRow({
    job_id: jobId,
    display_id: 'UAT-020',
    kind: 'user-attribute-update',
    entity_type: 'user',
    scope_kind: 'rows',
    type: 'userAttributeUpdate',
    action: null,
    target_count: 2,
    succeeded: 1,
    failed: 1,
    execution_id: EXECUTION_ID,
    execution_status: 'completed-with-errors',
    execution_success_count: 1,
    execution_failure_count: 1,
    execution_started_at: now,
    execution_finished_at: now,
  });
  const names = new Map([
    ['user-a', 'Alice Example'],
    ['user-b', 'Bob Example'],
  ]);
  const display = new Map([
    ['StudentInfo.apple', 'Apple label'],
    ['StudentInfo.Zebra', 'Zebra label'],
  ]);
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
    ['FROM unnest($2::int[]', attributeDetailsQuery(names, display)],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const firstPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-020',
    'all',
    undefined,
    4,
  );
  assert.deepEqual(
    firstPage.rows.map((entry) => entry.displayName),
    ['Apple label', 'Zebra label', 'Apple label', 'Zebra label'],
  );

  const typedPages = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const typed = await jobs.attributeRows(
      session(),
      'C0123456',
      'UAT-020',
      'all',
      cursor,
      1,
    );
    typedPages.push(
      `${typed.rows[0]?.displayName}:${typed.rows[0]?.attribute}`,
    );
    cursor = typed.nextCursor ?? undefined;
    if (typed.nextCursor === null) break;
  }
  assert.deepEqual(typedPages, [
    'Apple label:attr:StudentInfo.apple',
    'Zebra label:attr:StudentInfo.Zebra',
    'Apple label:attr:StudentInfo.apple',
    'Zebra label:attr:StudentInfo.Zebra',
  ]);

  const failedPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-020',
    'failed',
    undefined,
    100,
  );
  assert.deepEqual(
    failedPage.rows.map((entry) => entry.displayName),
    ['Apple label', 'Zebra label'],
  );
});

test('a typed UAT page keeps mixed-case schema order and cursor pages', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-typed-uat-schemas-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const now = new Date();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const users = [
    {
      'user-a': {
        primaryEmail: 'a@example.org',
        rows: [
          {
            schemaName: 'ZInfo',
            fieldName: 'Grade',
            before: 1,
            requested: 2,
          },
          {
            schemaName: 'aInfo',
            fieldName: 'Grade',
            before: 3,
            requested: 4,
          },
        ],
      },
    },
    {
      'user-b': {
        primaryEmail: 'b@example.org',
        rows: [
          {
            schemaName: 'ZInfo',
            fieldName: 'Grade',
            before: 5,
            requested: 6,
          },
          {
            schemaName: 'aInfo',
            fieldName: 'Grade',
            before: 7,
            requested: 8,
          },
        ],
      },
    },
  ];
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userAttributeUpdate',
      jobId,
      batchSize: 500,
      options: { rowCount: 4 },
      data: { users },
    },
    1024 * 1024,
  );
  await store.writeJson(
    batchPath(jobId, EXECUTION_ID, 'updateApiData', 0),
    { batch: 0, users },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, EXECUTION_ID),
    {
      jobId,
      executionId: EXECUTION_ID,
      success: [{ 'user-a': { outcome: 'succeeded' } }],
      failure: [
        {
          'user-b': {
            outcome: 'failed',
            error: 'not-found',
            googleReason: 'notFound',
          },
        },
      ],
    },
    1024 * 1024,
  );
  const stored = executionJobRow({
    job_id: jobId,
    display_id: 'UAT-030',
    kind: 'user-attribute-update',
    entity_type: 'user',
    scope_kind: 'rows',
    type: 'userAttributeUpdate',
    action: null,
    target_count: 2,
    succeeded: 1,
    failed: 1,
    execution_id: EXECUTION_ID,
    execution_status: 'completed-with-errors',
    execution_success_count: 1,
    execution_failure_count: 1,
    execution_started_at: now,
    execution_finished_at: now,
  });
  const names = new Map([
    ['user-a', 'Alice Example'],
    ['user-b', 'Bob Example'],
  ]);
  const display = new Map([
    ['aInfo.Grade', 'Lower schema label'],
    ['ZInfo.Grade', 'Upper schema label'],
  ]);
  const db = database([
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
    ['FROM unnest($2::int[]', attributeDetailsQuery(names, display)],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const firstPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-030',
    'all',
    undefined,
    4,
  );
  assert.deepEqual(
    firstPage.rows.map((entry) => entry.displayName),
    [
      'Lower schema label',
      'Upper schema label',
      'Lower schema label',
      'Upper schema label',
    ],
  );

  const typedPages = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const typed = await jobs.attributeRows(
      session(),
      'C0123456',
      'UAT-030',
      'all',
      cursor,
      1,
    );
    typedPages.push(
      `${typed.rows[0]?.displayName}:${typed.rows[0]?.attribute}`,
    );
    cursor = typed.nextCursor ?? undefined;
    if (typed.nextCursor === null) break;
  }
  assert.deepEqual(typedPages, [
    'Lower schema label:attr:aInfo.Grade',
    'Upper schema label:attr:ZInfo.Grade',
    'Lower schema label:attr:aInfo.Grade',
    'Upper schema label:attr:ZInfo.Grade',
  ]);

  const failedPage = await jobs.attributeRows(
    session(),
    'C0123456',
    'UAT-030',
    'failed',
    undefined,
    100,
  );
  assert.deepEqual(
    failedPage.rows.map((entry) => entry.displayName),
    ['Lower schema label', 'Upper schema label'],
  );
});

const validationOutputs = {
  counts: {
    rows: 4,
    unchanged: 1,
    noChangeNeeded: 0,
    proposed: 2,
    rejected: 1,
  },
  refresh: {
    staleDevicesRead: 2,
    oldestObservedAt: '2026-10-06T12:00:00.000Z',
  },
  changes: {
    fieldChanges: 1,
    fieldChangeDevices: 1,
    disable: 1,
    reenable: 0,
    deprovision: [],
  },
  warnings: 2,
  refusal: null,
  source: { name: 'devices.csv', sizeBytes: 2048, mode: 'sync-changes' },
};

const validationJobRow = (overrides = {}) =>
  executionJobRow({
    type: 'deviceImportValidate',
    display_id: 'IMP-500',
    kind: 'device-import',
    action: 'sync-changes',
    scope_kind: 'rows',
    target_count: null,
    execution_status: 'completed',
    execution_finished_at: new Date('2026-10-06T12:05:00.000Z'),
    ...overrides,
  });

test('a new-model validation summary reads its mode, counts, refusal, and plan state', () => {
  const now = Date.parse('2026-10-06T13:06:00.000Z');
  const summary = jobSummary(
    validationJobRow({ import_outputs: validationOutputs }),
    now,
  );
  assert.equal(summary.action, 'validate-device-import');
  assert.deepEqual(summary.importSummary, {
    mode: 'sync-changes',
    planState: 'expired',
    proposed: 2,
    rejected: 1,
    refusal: null,
  });

  const open = jobSummary(
    validationJobRow({
      execution_finished_at: new Date('2026-10-06T12:30:00.000Z'),
      import_outputs: validationOutputs,
    }),
    now,
  );
  assert.equal(open.importSummary.planState, 'open');

  const cancelled = jobSummary(
    validationJobRow({
      import_plan_state: 'cancelled',
      import_outputs: validationOutputs,
    }),
    now,
  );
  assert.equal(cancelled.importSummary.planState, 'cancelled');

  const noProposal = jobSummary(
    validationJobRow({
      import_outputs: {
        ...validationOutputs,
        counts: {
          rows: 1,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 0,
          rejected: 1,
        },
      },
    }),
    now,
  );
  assert.equal(noProposal.importSummary.planState, null);
  assert.equal(noProposal.importSummary.rejected, 1);

  const refused = jobSummary(
    validationJobRow({
      execution_status: 'failed',
      execution_finished_at: null,
      import_outputs: {
        ...validationOutputs,
        counts: {
          rows: 0,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 0,
          rejected: 0,
        },
        refusal: { code: 'header-refused', text: 'The header is wrong.' },
      },
    }),
    now,
  );
  assert.equal(refused.importSummary.planState, null);
  assert.equal(refused.importSummary.refusal, 'header-refused');

  const pending = jobSummary(
    validationJobRow({
      execution_status: 'running',
      execution_finished_at: null,
    }),
  );
  assert.deepEqual(pending.importSummary, {
    mode: 'sync-changes',
    planState: null,
    proposed: 0,
    rejected: 0,
    refusal: null,
  });
});

test('a list of validation rows carries the import facts from the job files', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-list-import-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '55555555-5555-4555-8555-555555555555';
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'deviceImportValidate',
      options: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          name: 'devices.csv',
          path: `${jobId}/upload.csv`,
        },
      },
      data: { devices: [] },
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    { outputs: validationOutputs },
    1024 * 1024,
  );
  const db = database([
    ['SELECT cc.read_import_job', [{ result: { plan: { state: 'open' } } }]],
    [
      'AS matching',
      [{ matching: 1, observed_at: new Date('2026-10-06T12:10:00.000Z') }],
    ],
    [
      'ORDER BY j.created_at DESC',
      [
        validationJobRow({
          job_id: jobId,
          execution_id: executionId,
          execution_current_step: null,
          execution_finished_at: new Date(Date.now() - 30 * 60 * 1000),
        }),
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.deepEqual(page.jobs[0].importSummary, {
    mode: 'sync-changes',
    planState: 'open',
    proposed: 2,
    rejected: 1,
    refusal: null,
  });
});

test('a validation detail names a Drive source and a failed source refusal', async () => {
  for (const variant of [
    {
      status: 'completed',
      source: {
        type: 'drive-sheet',
        name: 'devices-for-editing',
        sizeBytes: null,
        tabTitle: 'Devices',
      },
      error: null,
    },
    {
      status: 'failed',
      source: {
        type: 'csv',
        name: 'devices.csv',
        sizeBytes: 2048,
        path: '44444444-4444-4444-8444-444444444444/upload.csv',
      },
      error: 'request-failed',
    },
  ]) {
    const location = await mkdtemp(
      join(tmpdir(), 'jobs-detail-import-variant-'),
    );
    try {
      const factory = () => createJobFileStore({ location });
      const store = await factory();
      const jobId = '44444444-4444-4444-8444-444444444444';
      const executionId = '55555555-5555-4555-8555-555555555555';
      await store.writeJson(
        jobConfigPath(jobId),
        {
          type: 'deviceImportValidate',
          options: { mode: 'sync-changes', source: variant.source },
          data: { devices: [] },
        },
        1024 * 1024,
      );
      const outputs =
        variant.status === 'failed'
          ? {
              ...validationOutputs,
              counts: {
                rows: 0,
                unchanged: 0,
                noChangeNeeded: 0,
                proposed: 0,
                rejected: 0,
              },
              refresh: { staleDevicesRead: 0, oldestObservedAt: null },
              changes: {
                fieldChanges: 0,
                fieldChangeDevices: 0,
                disable: 0,
                reenable: 0,
                deprovision: [],
              },
              warnings: 0,
              refusal: {
                code: 'ragged-record',
                text: deviceImportRefusalText('ragged-record'),
              },
            }
          : validationOutputs;
      await store.writeJson(
        resultsPath(jobId, executionId),
        { outputs },
        1024 * 1024,
      );
      const stored = validationJobRow({
        job_id: jobId,
        execution_id: executionId,
        execution_current_step: null,
        execution_status: variant.status,
        execution_failure: variant.error,
        execution_failure_count: variant.status === 'failed' ? 1 : 1,
        execution_success_count: variant.status === 'failed' ? 0 : 2,
      });
      const db = database([
        ['SELECT cc.read_import_job', [{ result: { plan: null } }]],
        ['FROM cc.job_execution_steps s', []],
        [
          'p.display_name AS requested_by_name',
          (values, text) => [headerRow(text, stored)],
        ],
      ]);
      const jobs = new Jobs(db, { location, store: factory });
      const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
      assert.equal(detail.importSource.name, variant.source.name);
      assert.equal(detail.importSource.sourceType, variant.source.type);
      assert.equal(
        detail.importSource.tabTitle,
        'tabTitle' in variant.source ? variant.source.tabTitle : null,
      );
      assert.equal(
        detail.importSource.refusalText,
        variant.status === 'failed'
          ? deviceImportRefusalText('ragged-record')
          : null,
      );
      assert.equal(detail.plan, null);
    } finally {
      await rm(location, { recursive: true, force: true });
    }
  }
});

test('a validation detail hydrates its source and plan from jobConfig, results, and the import read', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-import-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '55555555-5555-4555-8555-555555555555';
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'deviceImportValidate',
      options: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          name: 'devices.csv',
          path: `${jobId}/upload.csv`,
          sizeBytes: 2048,
        },
      },
      data: { devices: [] },
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    { outputs: validationOutputs },
    1024 * 1024,
  );
  const stored = validationJobRow({
    job_id: jobId,
    execution_id: executionId,
    execution_current_step: null,
  });
  const plan = {
    planId: executionId,
    revision: 1,
    state: 'open',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    changedBy: null,
    changedByDisplayName: null,
    changedAt: null,
  };
  const db = database([
    ['SELECT cc.read_import_job', [{ result: { plan } }]],
    ['FROM cc.job_execution_steps s', []],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
  assert.deepEqual(detail.importSource, {
    name: 'devices.csv',
    sourceType: 'csv',
    sizeBytes: 2048,
    rowsRead: 4,
    candidateRows: 3,
    tabTitle: null,
    refusalText: null,
  });
  assert.deepEqual(detail.plan, {
    planId: executionId,
    revision: 1,
    state: 'open',
    expiresAt: plan.expiresAt,
    changedBy: null,
    changedAt: null,
  });
});

test('a CHG row in the list carries action apply-device-import', async () => {
  const now = new Date();
  const db = database([
    ['AS matching', [{ matching: 1, observed_at: now }]],
    [
      'ORDER BY j.created_at DESC',
      [
        executionJobRow({
          job_id: '66666666-6666-4666-8666-666666666666',
          display_id: 'CHG-777',
          kind: 'device-import-apply',
          type: 'deviceImportApply',
          action: 'apply-device-import',
          target_count: 2,
          execution_status: 'running',
          execution_started_at: now,
        }),
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, { location: '/tmp', store: async () => undefined });
  const page = await jobs.list(session(), 'C0123456', {}, undefined, 50);
  assert.equal(page.jobs.length, 1);
  assert.equal(page.jobs[0].displayId, 'CHG-777');
  assert.equal(page.jobs[0].action, 'apply-device-import');
  assert.equal(page.jobs[0].scope.deviceCount, 2);
});

test('a validation detail of an executed plan reads its CHG job and outcome counts', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-detail-import-apply-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const executionId = '55555555-5555-4555-8555-555555555555';
  const applyJobId = '66666666-6666-4666-8666-666666666666';
  const applyExecutionId = '77777777-7777-4777-8777-777777777777';
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'deviceImportValidate',
      options: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          name: 'devices.csv',
          path: `${jobId}/upload.csv`,
          sizeBytes: 2048,
        },
      },
      data: { devices: [] },
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    { outputs: validationOutputs },
    1024 * 1024,
  );
  await store.writeJson(
    stepIndexPath(jobId, executionId, 'validateRows'),
    { version: 1, proposedLines: [2] },
    1024 * 1024,
  );
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'validateRows', 0),
    {
      success: [
        {
          'dev-a': {
            row: 2,
            lines: [
              {
                changeType: 'field',
                field: 'notes',
                mode: 'replace',
                currentValue: 'old-a',
                newValue: 'new-a',
              },
            ],
            warnings: [],
            serialNumber: 'SN-a',
            orgUnitPath: '/Schools/A',
          },
        },
        {
          'dev-b': {
            row: 3,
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
            serialNumber: 'SN-b',
            orgUnitPath: '/Schools/B',
          },
        },
      ],
      failure: [],
    },
    1024 * 1024,
  );
  await store.writeJson(
    jobConfigPath(applyJobId),
    {
      type: 'deviceImportApply',
      batchSize: 1000,
      options: {
        notRun: { 'dev-b': { notes: 'changed-after-validation' } },
      },
      data: {
        devices: [
          { 'dev-a': { notes: { before: 'old-a', requested: 'new-a' } } },
        ],
      },
    },
    1024 * 1024,
  );
  await store.writeJson(
    batchResultsPath(applyJobId, applyExecutionId, 'verifyApiData', 0),
    {
      success: [
        {
          'dev-a': {
            notes: 'new-a',
            observedAt: '2026-10-06T12:06:00.000Z',
          },
        },
      ],
      failure: [],
    },
    1024 * 1024,
  );
  const plan = {
    planId: executionId,
    revision: 2,
    state: 'executed',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    changedBy: ACTOR,
    changedByDisplayName: 'Grace Hopper',
    changedAt: new Date().toISOString(),
  };
  const stored = validationJobRow({
    job_id: jobId,
    execution_id: executionId,
    execution_current_step: null,
    execution_finished_at: new Date(Date.now() - 30 * 60 * 1000),
  });
  const applyRow = executionJobRow({
    job_id: applyJobId,
    display_id: 'CHG-777',
    kind: 'device-import-apply',
    type: 'deviceImportApply',
    action: 'apply-device-import',
    target_count: 1,
    execution_id: applyExecutionId,
    execution_status: 'running',
    execution_current_step: 'verifyApiData',
    execution_success_count: 1,
    execution_failure_count: 0,
    execution_finished_at: null,
  });
  const db = database([
    [
      'SELECT cc.read_import_job',
      [
        {
          result: {
            jobId,
            displayId: 'IMP-500',
            type: 'deviceImportValidate',
            requestedBy: REQUESTER,
            visible: true,
            action: 'sync-changes',
            plan,
            execution: {
              executionId,
              number: 1,
              status: 'completed',
              finishedAt: stored.execution_finished_at.toISOString(),
              folder: jobId,
            },
            applyJob: {
              jobId: applyJobId,
              displayId: 'CHG-777',
              targetCount: 1,
            },
          },
        },
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
    ['j.job_id=$1 AND j.customer_id=$2', [applyRow]],
    [
      'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1',
      [{ execution_id: applyExecutionId, status: 'running' }],
    ],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
  assert.equal(detail.plan?.state, 'executed');
  assert.equal(detail.planJobs?.length, 1);
  assert.equal(detail.planJobs?.[0]?.displayId, 'CHG-777');
  assert.equal(detail.planJobs?.[0]?.action, 'apply-device-import');
  assert.equal(detail.planJobs?.[0]?.scope.deviceCount, 1);
  assert.deepEqual(detail.executionCounts, {
    succeeded: 1,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 1,
  });
});

const userValidationOutputs = {
  counts: {
    rows: 3,
    unchanged: 1,
    noChangeNeeded: 0,
    proposed: 2,
    rejected: 0,
  },
  refresh: {
    staleUsersRead: 2,
    oldestObservedAt: '2026-12-01T12:00:00.000Z',
  },
  summary: {
    changes: 2,
    attributeChanges: 1,
    attributeUsers: 1,
    moves: 1,
    reactivations: 0,
    suspensions: 0,
    googleAdministrators: 0,
    suspendedAdministrators: 0,
    suspendedNames: [],
  },
  warnings: 0,
  refusal: null,
  source: { name: 'users.csv', sizeBytes: 1024, mode: 'sync-changes' },
};

const userValidationPlan = (state, expiresAt) => ({
  planId: '55555555-5555-4555-8555-555555555555',
  revision: 1,
  state,
  expiresAt,
  changedBy: null,
  changedByDisplayName: null,
  changedAt: null,
});

/** Write the files of one user validation job. */
async function writeUserValidation(location, jobId, executionId, outputs) {
  const store = await createJobFileStore({ location });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: 'userImportValidate',
      options: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          name: 'users.csv',
          path: `${jobId}/upload.csv`,
          sizeBytes: 1024,
        },
        categories: [],
      },
      data: { users: [] },
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(jobId, executionId),
    { outputs },
    1024 * 1024,
  );
  return store;
}

test('S5-B6 the validation page reads open, cancelled, and expired plans of a user import', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-user-validation-plans-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const now = Date.now();
  const variants = [
    {
      state: 'open',
      plan: userValidationPlan(
        'open',
        new Date(now + 30 * 60 * 1000).toISOString(),
      ),
      finishedAt: new Date(now - 30 * 60 * 1000),
      expected: 'open',
    },
    {
      state: 'cancelled',
      plan: userValidationPlan(
        'cancelled',
        new Date(now + 30 * 60 * 1000).toISOString(),
      ),
      finishedAt: new Date(now - 30 * 60 * 1000),
      expected: 'cancelled',
    },
    {
      state: 'expired',
      plan: userValidationPlan(
        'open',
        new Date(now - 30 * 60 * 1000).toISOString(),
      ),
      finishedAt: new Date(now - 2 * 60 * 60 * 1000),
      expected: 'expired',
    },
  ];
  for (const variant of variants) {
    const jobId = randomUUID();
    const executionId = randomUUID();
    await writeUserValidation(
      location,
      jobId,
      executionId,
      userValidationOutputs,
    );
    const stored = validationJobRow({
      job_id: jobId,
      execution_id: executionId,
      kind: 'user-import',
      type: 'userImportValidate',
      execution_current_step: null,
      execution_finished_at: variant.finishedAt,
    });
    const db = database([
      [
        'SELECT cc.read_import_job',
        [{ result: { plan: variant.plan, applyJob: null } }],
      ],
      ['FROM cc.job_execution_steps s', []],
      [
        'p.display_name AS requested_by_name',
        (values, text) => [headerRow(text, stored)],
      ],
    ]);
    const jobs = new Jobs(db, { location, store: factory });
    const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
    assert.equal(detail.action, 'validate-user-import');
    assert.equal(detail.plan?.state, variant.expected, variant.state);
    assert.equal(
      detail.importSummary?.planState,
      variant.expected,
      variant.state,
    );
    assert.equal(detail.importSummary?.mode, 'sync-changes');
    assert.equal(detail.importSummary?.proposed, 2);
    assert.deepEqual(detail.importSource, {
      name: 'users.csv',
      sourceType: 'csv',
      sizeBytes: 1024,
      rowsRead: 3,
      candidateRows: 2,
      tabTitle: null,
      refusalText: null,
    });
  }
});

test('S5-B6 a user validation page reads a refusal, a null count, and no proposed row', async (t) => {
  const location = await mkdtemp(
    join(tmpdir(), 'jobs-user-validation-states-'),
  );
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const refusalText = deviceImportRefusalText('ragged-record');
  const variants = [
    {
      name: 'refusal',
      outputs: {
        ...userValidationOutputs,
        counts: {
          rows: 0,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 0,
          rejected: 0,
        },
        refusal: { code: 'ragged-record', text: refusalText },
      },
      check(detail) {
        assert.equal(detail.importSummary?.refusal, 'ragged-record');
        assert.equal(detail.importSource?.refusalText, refusalText);
        assert.equal(detail.importSummary?.planState, null);
        assert.equal(detail.plan, null);
      },
    },
    {
      name: 'null counts',
      outputs: { ...userValidationOutputs, counts: null },
      check(detail) {
        assert.equal(detail.importSummary?.proposed, 0);
        assert.equal(detail.importSummary?.rejected, 0);
        assert.equal(detail.importSummary?.planState, null);
        assert.equal(detail.importSource?.rowsRead, 0);
        assert.equal(detail.importSource?.candidateRows, 0);
        assert.equal(detail.plan, null);
      },
    },
    {
      name: 'no proposed row',
      outputs: {
        ...userValidationOutputs,
        counts: {
          rows: 2,
          unchanged: 1,
          noChangeNeeded: 0,
          proposed: 0,
          rejected: 1,
        },
      },
      check(detail) {
        assert.equal(detail.importSummary?.proposed, 0);
        assert.equal(detail.importSummary?.rejected, 1);
        assert.equal(detail.importSummary?.planState, null);
        assert.equal(detail.plan, null);
      },
    },
  ];
  for (const variant of variants) {
    const jobId = randomUUID();
    const executionId = randomUUID();
    await writeUserValidation(location, jobId, executionId, variant.outputs);
    const stored = validationJobRow({
      job_id: jobId,
      execution_id: executionId,
      kind: 'user-import',
      type: 'userImportValidate',
      execution_current_step: null,
      file_visible: true,
    });
    const db = database([
      [
        'SELECT cc.read_import_job',
        [
          {
            result: {
              plan: userValidationPlan(
                'open',
                new Date(Date.now() + 600000).toISOString(),
              ),
              applyJob: null,
            },
          },
        ],
      ],
      ['FROM cc.job_execution_steps s', []],
      [
        'p.display_name AS requested_by_name',
        (values, text) => [headerRow(text, stored)],
      ],
    ]);
    const jobs = new Jobs(db, { location, store: factory });
    const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
    assert.equal(detail.action, 'validate-user-import', variant.name);
    variant.check(detail);
  }
});

test('S5-B6 a user validation page reads the executed plan and its weighted counts', async (t) => {
  const location = await mkdtemp(
    join(tmpdir(), 'jobs-user-validation-executed-'),
  );
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const applyJobId = randomUUID();
  const applyExecutionId = randomUUID();
  await writeUserValidation(
    location,
    jobId,
    executionId,
    userValidationOutputs,
  );
  await store.writeJson(
    importUsersPath(applyJobId),
    {
      version: 1,
      notRun: 3,
      users: [
        { userId: 'u1', userName: 'Example One', changes: 1 },
        { userId: 'u2', userName: null, changes: 2 },
      ],
    },
    1024 * 1024,
  );
  await store.writeJson(
    resultsPath(applyJobId, applyExecutionId),
    {
      jobId: applyJobId,
      executionId: applyExecutionId,
      status: 'failed',
      success: [{ u1: { outcome: 'succeeded' } }],
      failure: [{ u2: { error: 'not-found' } }],
    },
    1024 * 1024,
  );
  const stored = validationJobRow({
    job_id: jobId,
    execution_id: executionId,
    kind: 'user-import',
    type: 'userImportValidate',
    execution_current_step: null,
    execution_finished_at: new Date(Date.now() - 30 * 60 * 1000),
    file_visible: true,
  });
  const plan = userValidationPlan(
    'executed',
    new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  );
  const applyRow = executionJobRow({
    job_id: applyJobId,
    display_id: 'CHG-777',
    kind: 'user-import-apply',
    type: 'userImportApply',
    action: 'apply-user-import',
    target_count: 2,
    execution_id: applyExecutionId,
    execution_status: 'failed',
    execution_current_step: null,
    execution_success_count: 1,
    execution_failure_count: 2,
    execution_finished_at: new Date().toISOString(),
  });
  const db = database([
    [
      'SELECT cc.read_import_job',
      [
        {
          result: {
            jobId,
            displayId: 'IMP-500',
            type: 'userImportValidate',
            plan,
            applyJob: {
              jobId: applyJobId,
              displayId: 'CHG-777',
              targetCount: 2,
            },
          },
        },
      ],
    ],
    ['FROM cc.job_execution_steps s', []],
    ['j.job_id=$1 AND j.customer_id=$2', [applyRow]],
    [
      'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1',
      [{ execution_id: applyExecutionId, status: 'failed' }],
    ],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
  ]);
  const jobs = new Jobs(db, { location, store: factory });
  const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
  assert.equal(detail.action, 'validate-user-import');
  assert.equal(detail.plan?.state, 'executed');
  assert.equal(detail.planJobs?.length, 1);
  assert.equal(detail.planJobs?.[0]?.displayId, 'CHG-777');
  assert.equal(detail.planJobs?.[0]?.action, 'apply-user-import');
  assert.deepEqual(detail.executionCounts, {
    succeeded: 1,
    failed: 2,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 3,
  });
});

test('S5-B8 job detail hides report facts of a refused and of an executed user validation without file visibility', async (t) => {
  const location = await mkdtemp(
    join(tmpdir(), 'jobs-user-validation-hidden-'),
  );
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  const store = await factory();
  const refusalText = 'The uploaded file has a ragged header: hidden-cell';
  const outputs = {
    ...userValidationOutputs,
    refusal: { code: 'ragged-record', text: refusalText },
  };
  for (const state of ['refused', 'executed']) {
    for (const [who, visible] of [
      ['requester', true],
      ['B', true],
      ['C', false],
      ['D', false],
    ]) {
      const jobId = randomUUID();
      const executionId = randomUUID();
      const applyJobId = randomUUID();
      const applyExecutionId = randomUUID();
      await writeUserValidation(location, jobId, executionId, outputs);
      if (state === 'executed') {
        await store.writeJson(
          importUsersPath(applyJobId),
          {
            version: 1,
            notRun: 7,
            users: [{ userId: 'u1', userName: 'Example One', changes: 1 }],
          },
          1024 * 1024,
        );
        await store.writeJson(
          resultsPath(applyJobId, applyExecutionId),
          {
            jobId: applyJobId,
            executionId: applyExecutionId,
            status: 'failed',
            success: [],
            failure: [{ u1: { error: 'not-found' } }],
          },
          1024 * 1024,
        );
      }
      const stored = validationJobRow({
        job_id: jobId,
        execution_id: executionId,
        kind: 'user-import',
        type: 'userImportValidate',
        execution_current_step: null,
        execution_finished_at: new Date(Date.now() - 30 * 60 * 1000),
        file_visible: visible,
      });
      const plan =
        state === 'executed'
          ? userValidationPlan(
              'executed',
              new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            )
          : null;
      const applyRow =
        state === 'executed'
          ? executionJobRow({
              job_id: applyJobId,
              display_id: 'CHG-777',
              kind: 'user-import-apply',
              type: 'userImportApply',
              action: 'apply-user-import',
              target_count: 1,
              execution_id: applyExecutionId,
              execution_status: 'failed',
              execution_current_step: null,
              execution_success_count: 0,
              execution_failure_count: 1,
              execution_finished_at: new Date().toISOString(),
            })
          : null;
      const db = database([
        [
          'SELECT cc.read_import_job',
          [
            {
              result: {
                jobId,
                displayId: 'IMP-500',
                type: 'userImportValidate',
                plan,
                applyJob:
                  state === 'executed'
                    ? {
                        jobId: applyJobId,
                        displayId: 'CHG-777',
                        targetCount: 1,
                      }
                    : null,
              },
            },
          ],
        ],
        ['FROM cc.job_execution_steps s', []],
        ['j.job_id=$1 AND j.customer_id=$2', applyRow ? [applyRow] : []],
        [
          'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1',
          state === 'executed'
            ? [{ execution_id: applyExecutionId, status: 'failed' }]
            : [],
        ],
        [
          'p.display_name AS requested_by_name',
          (values, text) => [headerRow(text, stored)],
        ],
      ]);
      const jobs = new Jobs(db, { location, store: factory });
      const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
      if (visible) {
        assert.equal(
          detail.importSource?.refusalText,
          refusalText,
          `${state} ${who}: refusalText is visible.`,
        );
        if (state === 'executed') {
          assert.equal(detail.plan?.state, 'executed');
          assert.equal(detail.executionCounts?.notRun, 7);
          assert.equal(detail.executionCounts?.failed, 1);
        } else {
          assert.equal(detail.plan, null);
          assert.equal(detail.executionCounts, null);
        }
      } else {
        assert.equal(
          detail.importSource?.refusalText,
          null,
          `${state} ${who}: refusalText is hidden.`,
        );
        assert.equal(detail.executionCounts, null);
        assert.equal(JSON.stringify(detail).includes(refusalText), false);
      }
    }
  }
});

test('S5-B6 a validation page passes the type of its row to cc.read_import_job', async (t) => {
  const location = await mkdtemp(join(tmpdir(), 'jobs-user-validation-type-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const factory = () => createJobFileStore({ location });
  for (const variant of [
    {
      type: 'userImportValidate',
      kind: 'user-import',
      action: 'validate-user-import',
      expected: 'userImportValidate',
    },
    {
      type: 'deviceImportValidate',
      kind: 'device-import',
      action: 'validate-device-import',
      expected: 'deviceImportValidate',
    },
  ]) {
    const jobId = randomUUID();
    const executionId = randomUUID();
    if (variant.type === 'userImportValidate')
      await writeUserValidation(
        location,
        jobId,
        executionId,
        userValidationOutputs,
      );
    else {
      const store = await factory();
      await store.writeJson(
        jobConfigPath(jobId),
        {
          type: 'deviceImportValidate',
          options: {
            mode: 'sync-changes',
            source: {
              type: 'csv',
              name: 'devices.csv',
              path: `${jobId}/upload.csv`,
              sizeBytes: 2048,
            },
          },
          data: { devices: [] },
        },
        1024 * 1024,
      );
      await store.writeJson(
        resultsPath(jobId, executionId),
        { outputs: validationOutputs },
        1024 * 1024,
      );
    }
    const stored = validationJobRow({
      job_id: jobId,
      execution_id: executionId,
      kind: variant.kind,
      type: variant.type,
      execution_current_step: null,
      execution_finished_at: new Date(Date.now() - 30 * 60 * 1000),
    });
    const plan = userValidationPlan(
      'open',
      new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    );
    const seen = [];
    const db = database([
      [
        'SELECT cc.read_import_job',
        (values) => {
          seen.push(values);
          return [
            {
              result: {
                plan:
                  values.length === 5 &&
                  values[3] === 'IMP-500' &&
                  values[4] === variant.expected
                    ? plan
                    : null,
              },
            },
          ];
        },
      ],
      ['FROM cc.job_execution_steps s', []],
      [
        'p.display_name AS requested_by_name',
        (values, text) => [headerRow(text, stored)],
      ],
    ]);
    const jobs = new Jobs(db, { location, store: factory });
    const detail = await jobs.detail(session(), 'C0123456', 'IMP-500');
    assert.equal(detail.action, variant.action);
    assert.equal(detail.plan?.state, 'open', variant.type);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, 5);
    assert.equal(seen[0][4], variant.expected);
    assert.ok(
      db.calls.some(
        ([text, values]) =>
          text.includes('cc.read_import_job') && values[4] === variant.expected,
      ),
    );
  }
});

test('S5-B6 a change job page links its validation job and holds no notRun field', async () => {
  const applyJobId = randomUUID();
  const applyExecutionId = randomUUID();
  const stored = executionJobRow({
    job_id: applyJobId,
    display_id: 'CHG-777',
    kind: 'user-import-apply',
    type: 'userImportApply',
    action: 'apply-user-import',
    target_count: 2,
    execution_id: applyExecutionId,
    execution_status: 'completed',
    execution_current_step: null,
    execution_finished_at: new Date(),
  });
  const db = database([
    ['cc.read_import_job', [{ display_id: 'IMP-500' }]],
    [
      'p.display_name AS requested_by_name',
      (values, text) => [headerRow(text, stored)],
    ],
    ['FROM cc.job_execution_steps s', []],
  ]);
  const jobs = new Jobs(db, {
    location: '/tmp',
    store: async () => undefined,
  });
  const detail = await jobs.detail(session(), 'C0123456', 'CHG-777');
  assert.equal(detail.action, 'apply-user-import');
  assert.equal(detail.importDisplayId, 'IMP-500');
  assert.equal(detail.plan, null);
  assert.equal(detail.planJobs, null);
  assert.equal(detail.executionCounts, null);
  assert.equal(detail.importSource, null);
  assert.equal(JSON.stringify(detail).includes('notRun'), false);
});
