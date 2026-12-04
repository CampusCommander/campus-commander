import assert from 'node:assert/strict';
import test from 'node:test';
import { JobBatchReconcile } from './job-batch-reconcile.ts';

const CUSTOMER = 'C0123456';
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '33333333-3333-4333-8333-333333333333';

/**
 * The batch reconcile service test with doubles: the header read, the B6a loader, the item rows,
 * the verification claim, and the flow start. The test observes the check order and every answer
 * of the card.
 */

/** The header row of a pipeline job. */
const jobRow = (overrides = {}) => ({
  job_id: JOB_ID,
  display_id: 'UPD-001',
  customer_id: CUSTOMER,
  kind: 'device-update',
  status: 'completed-with-errors',
  requested_by: REQUESTER,
  generation: 1,
  target_count: 500,
  batch_count: 2,
  revision: 4,
  changed_at: new Date('2026-11-29T12:05:00.000Z'),
  ...overrides,
});

/** One item row of `cc.job_detail_items` for an update operation. */
const updateRow = (overrides = {}) => ({
  operation_number: 3,
  field_position: 1,
  device_id: 'device-1',
  serial_number: 'S-device-1',
  org_unit_path: '/Schools/A',
  field: 'annotatedLocation',
  baseline_value: null,
  field_baseline_value: null,
  requested_value: 'Room 12',
  field_requested_value: 'Room 12',
  observed_value: null,
  field_observed_value: null,
  status: 'unknown',
  outcome_reason: 'verification-failed',
  google_status: null,
  google_reason: null,
  verified_by: null,
  command_id: null,
  command_state: null,
  command_expires_at: null,
  command_executed_at: null,
  updated_at: new Date('2026-11-29T12:04:00.000Z'),
  action: 'annotated-location',
  ...overrides,
});

/** One status item row for a disable operation. */
const statusRow = (overrides = {}) =>
  updateRow({
    field: null,
    field_position: 0,
    field_baseline_value: null,
    field_requested_value: null,
    action: 'disable',
    ...overrides,
  });

/** A database whose answers match a needle of the statement text. */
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

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-11-30T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

/** The routes of one reconcile: the item row, the batch range, and the claim. */
function routesOf({
  row = [updateRow()],
  batch = [{ batch: 1, result_version: 7 }],
  claim = { outcome: 'claimed' },
  claimError,
} = {}) {
  return [
    ['FROM cc.job_detail_items d', () => row],
    ['FROM cc.job_batches b', () => batch],
    [
      'cc.claim_job_batch_verification',
      () => {
        if (claimError) throw claimError;
        return [{ result: claim }];
      },
    ],
  ];
}

/** One service over the given doubles. */
function service({
  header = jobRow(),
  row,
  batch,
  claim,
  claimError,
  startError,
} = {}) {
  const db = database(routesOf({ row, batch, claim, claimError }));
  const checks = [];
  const starts = [];
  const loads = [];
  const reconcile = new JobBatchReconcile({
    database: db,
    jobs: {
      async header(...args) {
        checks.push(['header', ...args]);
        return header === undefined ? jobRow() : header;
      },
    },
    loader: {
      async load(customerId, jobId) {
        loads.push([customerId, jobId]);
        return { changed: [], rows: 0 };
      },
    },
    orchestration: {
      async startDeviceUpdateReconcile(input) {
        starts.push(input);
        if (startError) throw startError;
        return 'execution-1';
      },
    },
  });
  const authorize = async (check) => {
    checks.push(['authorize', check]);
  };
  return { reconcile, db, checks, starts, loads, authorize };
}

const statusOf = (error) =>
  typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
const reasonOf = (error) => error?.getResponse?.()?.reason;

test('a claimed operation starts one batch reconcile and returns the item row', async () => {
  const { reconcile, db, checks, starts, loads, authorize } = service();
  const operation = await reconcile.reconcile(
    session,
    CUSTOMER,
    'UPD-001',
    3,
    CORRELATION,
    authorize,
  );
  assert.equal(operation.operationId, 'UPD-001-3-annotatedLocation');
  assert.equal(operation.deviceId, 'device-1');
  assert.equal(operation.operation, 'replace');
  assert.equal(operation.outcome, 'unknown');
  assert.equal(operation.outcomeReason, 'verification-failed');
  // The read permission comes first, then the update permission of the field.
  assert.deepEqual(checks[0], ['authorize', 'read']);
  assert.deepEqual(
    checks.filter(([kind]) => kind === 'authorize').map(([, check]) => check),
    ['read', 'update'],
  );
  // The loader runs after the header and before the item read.
  assert.deepEqual(loads, [[CUSTOMER, JOB_ID]]);
  const [claimCall] = db.calls.filter(([text]) =>
    text.includes('cc.claim_job_batch_verification'),
  );
  assert.equal(claimCall[1][0], CUSTOMER);
  assert.equal(claimCall[1][1], JOB_ID);
  assert.equal(claimCall[1][2], 1);
  // The claim holds the version that the loader read.
  assert.equal(claimCall[1][3], 7);
  assert.match(claimCall[1][4], /^[0-9a-f-]{36}$/);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0], {
    customerId: CUSTOMER,
    jobId: JOB_ID,
    operationNumber: 3,
    batch: 1,
    verifyAttempt: claimCall[1][4],
    correlationId: CORRELATION,
  });
});

test('a hidden job or a job without a batch count answers 404 job-not-found before the loader', async () => {
  for (const header of [null, jobRow({ batch_count: null })]) {
    const { reconcile, loads, authorize } = service({ header });
    await assert.rejects(
      () =>
        reconcile.reconcile(
          session,
          CUSTOMER,
          'UPD-001',
          3,
          CORRELATION,
          authorize,
        ),
      (error) => statusOf(error) === 404 && reasonOf(error) === 'job-not-found',
    );
    assert.equal(loads.length, 0);
  }
});

test('a missing operation row answers 404 operation-not-found', async () => {
  const { reconcile, authorize, starts } = service({ row: [] });
  await assert.rejects(
    () =>
      reconcile.reconcile(
        session,
        CUSTOMER,
        'UPD-001',
        3,
        CORRELATION,
        authorize,
      ),
    (error) =>
      statusOf(error) === 404 && reasonOf(error) === 'operation-not-found',
  );
  assert.equal(starts.length, 0);
});

test('a command operation answers 409 reconcile-unsupported', async () => {
  for (const action of ['reboot', 'wipe-users', 'powerwash']) {
    const { reconcile, checks, authorize, starts } = service({
      row: [statusRow({ action })],
    });
    await assert.rejects(
      () =>
        reconcile.reconcile(
          session,
          CUSTOMER,
          'UPD-001',
          3,
          CORRELATION,
          authorize,
        ),
      (error) =>
        statusOf(error) === 409 && reasonOf(error) === 'reconcile-unsupported',
    );
    // No permission allows a command reconcile.
    assert.deepEqual(
      checks.filter(([kind]) => kind === 'authorize').map(([, check]) => check),
      ['read'],
    );
    assert.equal(starts.length, 0);
  }
});

test('each operation kind takes its own permission', async () => {
  for (const [action, check] of [
    ['disable', 'status'],
    ['reenable', 'status'],
    ['deprovision', 'deprovision'],
    ['annotated-location', 'update'],
  ]) {
    const { reconcile, checks, authorize } = service({
      row:
        action === 'annotated-location'
          ? [updateRow()]
          : [statusRow({ action })],
    });
    await reconcile.reconcile(
      session,
      CUSTOMER,
      'UPD-001',
      3,
      CORRELATION,
      authorize,
    );
    assert.deepEqual(
      checks.filter(([kind]) => kind === 'authorize').map(([, value]) => value),
      ['read', check],
    );
  }
});

test('an import Re-enable row takes status authority, not update authority', async () => {
  // The planner writes ACTIVE for Re-enable (job-planner.ts STATUS_REQUEST). A row of the one
  // import job must authorize the status check, so the reconcile of the item takes the status
  // permission (review R1).
  const { reconcile, checks, starts, authorize } = service({
    header: jobRow({
      display_id: 'CHG-001',
      kind: 'device-import-apply',
    }),
    row: [
      statusRow({
        action: 'import-changes',
        requested_value: 'ACTIVE',
      }),
    ],
  });
  await reconcile.reconcile(
    session,
    CUSTOMER,
    'CHG-001',
    3,
    CORRELATION,
    authorize,
  );
  assert.deepEqual(
    checks.filter(([kind]) => kind === 'authorize').map(([, value]) => value),
    ['read', 'status'],
  );
  assert.equal(starts.length, 1);
});

test('a settled operation answers 409 operation-settled after its permission', async () => {
  for (const status of ['succeeded', 'failed', 'skipped']) {
    const { reconcile, checks, authorize, starts } = service({
      row: [updateRow({ status })],
    });
    await assert.rejects(
      () =>
        reconcile.reconcile(
          session,
          CUSTOMER,
          'UPD-001',
          3,
          CORRELATION,
          authorize,
        ),
      (error) =>
        statusOf(error) === 409 && reasonOf(error) === 'operation-settled',
    );
    assert.deepEqual(
      checks.filter(([kind]) => kind === 'authorize').map(([, value]) => value),
      ['read', 'update'],
    );
    assert.equal(starts.length, 0);
  }
});

test('a held batch starts no flow and returns the operation', async () => {
  const { reconcile, starts, authorize } = service({
    claim: { outcome: 'held' },
  });
  const operation = await reconcile.reconcile(
    session,
    CUSTOMER,
    'UPD-001',
    3,
    CORRELATION,
    authorize,
  );
  assert.equal(operation.operationId, 'UPD-001-3-annotatedLocation');
  assert.equal(starts.length, 0);
});

test('a rejected claim answers 409 operation-settled', async () => {
  for (const claim of [
    { outcome: 'rejected', reason: 'not-settled' },
    { outcome: 'rejected', reason: 'version-changed' },
  ]) {
    const { reconcile, authorize, starts } = service({ claim });
    await assert.rejects(
      () =>
        reconcile.reconcile(
          session,
          CUSTOMER,
          'UPD-001',
          3,
          CORRELATION,
          authorize,
        ),
      (error) =>
        statusOf(error) === 409 && reasonOf(error) === 'operation-settled',
    );
    assert.equal(starts.length, 0);
  }
});

test('a failed flow start answers 503 reconcile-unavailable', async () => {
  const { reconcile, authorize } = service({
    startError: new Error('Kestra is down.'),
  });
  await assert.rejects(
    () =>
      reconcile.reconcile(
        session,
        CUSTOMER,
        'UPD-001',
        3,
        CORRELATION,
        authorize,
      ),
    (error) =>
      statusOf(error) === 503 && reasonOf(error) === 'reconcile-unavailable',
  );
});

test('a refused claim answers its status through the shared translate', async () => {
  const { reconcile, authorize } = service({
    claimError: Object.assign(new Error('The claim was refused.'), {
      code: '42501',
    }),
  });
  await assert.rejects(
    () =>
      reconcile.reconcile(
        session,
        CUSTOMER,
        'UPD-001',
        3,
        CORRELATION,
        authorize,
      ),
    (error) => statusOf(error) === 403,
  );
});
