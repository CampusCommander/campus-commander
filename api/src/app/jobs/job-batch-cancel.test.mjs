import assert from 'node:assert/strict';
import test from 'node:test';
import { JobBatchCancel } from './job-batch-cancel.ts';

const CUSTOMER = 'C0123456';
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = '33333333-3333-4333-8333-333333333333';

/** One job header, with every column the header query selects. */
const jobRow = (overrides = {}) => ({
  job_id: JOB_ID,
  display_id: 'UPD-001',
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
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  cancel_requested_at: null,
  cancel_requested_by: null,
  cancel_requested_by_name: null,
  failure: null,
  revision: 4,
  changed_at: new Date('2026-11-29T12:05:00.000Z'),
  correlation_id: CORRELATION,
  created_at: new Date('2026-11-29T12:00:00.000Z'),
  admitted_at: null,
  started_at: new Date('2026-11-29T12:00:00.000Z'),
  finished_at: null,
  confirmed_by: null,
  action: 'annotated-location',
  changes: null,
  deprovision_reason: null,
  confirmed_by_name: null,
  preview_display_id: null,
  ...overrides,
});

/** The stored request of a job that a person asked to cancel. */
const request = {
  cancel_requested_at: new Date('2026-11-29T12:06:00.000Z'),
  cancel_requested_by: REQUESTER,
  cancel_requested_by_name: 'Ada Lovelace',
};

/**
 * A database whose answers match a needle of the statement text. Every call is recorded. The
 * bind-count check mirrors the other job tests: PostgreSQL refuses a statement whose placeholders
 * and values disagree.
 */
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

/** A database for one cancel: the function, and nothing else. */
function cancelDatabase({ outcome = 'requested', error } = {}) {
  return database([
    [
      'cc.request_job_batch_cancel',
      () => {
        if (error) throw error;
        return [{ result: { outcome } }];
      },
    ],
  ]);
}

/** A refusal of `cc.request_job_batch_cancel`, as PostgreSQL raises it (design section 1). */
const refusal = (reason) =>
  Object.assign(new Error('The cancel was refused.'), {
    code: 'P0001',
    detail: reason,
  });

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

/** One service over the given database and header answer. */
function service(db, header) {
  const headerCalls = [];
  const cancel = new JobBatchCancel({
    database: db,
    jobs: {
      async header(...args) {
        headerCalls.push(args);
        return header === undefined ? jobRow() : header;
      },
    },
  });
  return { cancel, headerCalls };
}

const statusOf = (error) =>
  typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
const bodyOf = (error) => error?.getResponse?.();

test('the batch cancel answers 200 with the summary and passes the actor and permission version', async () => {
  const db = cancelDatabase({
    row: {
      status: 'cancelled',
      cancelled: 3,
      finished_at: new Date('2026-11-29T12:06:01.000Z'),
      revision: 5,
      ...request,
    },
  });
  const { cancel, headerCalls } = service(
    db,
    jobRow({
      status: 'cancelled',
      cancelled: 3,
      finished_at: new Date('2026-11-29T12:06:01.000Z'),
      revision: 5,
      ...request,
    }),
  );

  const summary = await cancel.cancel(
    session,
    CUSTOMER,
    'UPD-001',
    CORRELATION,
  );

  assert.equal(summary.displayId, 'UPD-001');
  assert.equal(summary.status, 'cancelled');
  assert.equal(summary.revision, 5);
  assert.deepEqual(summary.progress, {
    total: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 3,
    pending: 0,
  });
  assert.deepEqual(summary.cancelRequest, {
    at: '2026-11-29T12:06:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  // The SQL function decides. The service passes the caller, its permission version, the customer,
  // the display ID, and the correlation ID.
  const [call] = db.calls.filter(([text]) =>
    text.includes('cc.request_job_batch_cancel'),
  );
  assert.deepEqual(call[1], [ACTOR, 1, CUSTOMER, 'UPD-001', CORRELATION]);
  assert.equal(
    db.calls.filter(([text]) => text.includes('cc.request_job_cancel')).length,
    0,
    'The batch service never calls the job cancel.',
  );
  assert.equal(headerCalls.length, 1);
  assert.deepEqual(headerCalls[0], [session, CUSTOMER, 'UPD-001']);
});

test('a repeated request answers the current summary', async () => {
  const db = cancelDatabase({ outcome: 'repeated' });
  const { cancel, headerCalls } = service(
    db,
    jobRow({
      status: 'cancelled',
      cancelled: 2,
      finished_at: new Date('2026-11-29T12:07:00.000Z'),
      ...request,
    }),
  );

  const summary = await cancel.cancel(
    session,
    CUSTOMER,
    'UPD-001',
    CORRELATION,
  );

  assert.equal(summary.status, 'cancelled');
  assert.deepEqual(summary.cancelRequest, {
    at: '2026-11-29T12:06:00.000Z',
    by: { id: REQUESTER, displayName: 'Ada Lovelace' },
  });
  assert.equal(headerCalls.length, 1);
});

test('each refusal answers its status and reason and reads no summary', async () => {
  const cases = [
    ['job-not-found', 404],
    ['cancel-not-permitted', 403],
    ['job-finished', 409],
    ['nothing-to-stop', 409],
  ];
  for (const [reason, status] of cases) {
    const db = cancelDatabase({ error: refusal(reason) });
    const { cancel, headerCalls } = service(db);

    await assert.rejects(
      () => cancel.cancel(session, CUSTOMER, 'UPD-001', CORRELATION),
      (error) => {
        assert.equal(statusOf(error), status, reason);
        assert.deepEqual(bodyOf(error), { reason }, reason);
        return true;
      },
    );
    assert.equal(
      headerCalls.length,
      0,
      `A ${reason} refusal reads no summary.`,
    );
  }
});

test('a denied execution answers 403 and an unexpected failure answers 503', async () => {
  const denied = service(
    cancelDatabase({
      error: Object.assign(new Error('permission denied'), { code: '42501' }),
    }),
  );
  await assert.rejects(
    () => denied.cancel.cancel(session, CUSTOMER, 'UPD-001', CORRELATION),
    (error) => {
      assert.equal(statusOf(error), 403);
      assert.deepEqual(bodyOf(error), { reason: 'forbidden' });
      return true;
    },
  );
  assert.equal(denied.headerCalls.length, 0);

  // A job without batches answers 22023, and card B9 routes it to the job cancel. Until then the
  // service reports the store as unavailable and changes nothing.
  const unsupported = service(
    cancelDatabase({
      error: Object.assign(new Error('The job holds no batches.'), {
        code: '22023',
      }),
    }),
  );
  await assert.rejects(
    () => unsupported.cancel.cancel(session, CUSTOMER, 'UPD-001', CORRELATION),
    (error) => {
      assert.equal(statusOf(error), 503);
      assert.deepEqual(bodyOf(error), { reason: 'job-store-unavailable' });
      return true;
    },
  );
  assert.equal(unsupported.headerCalls.length, 0);
});

test('an answer without a stored request answers 503 and reads no summary', async () => {
  for (const result of [{ outcome: 'something-else' }, null, {}]) {
    const db = database([['cc.request_job_batch_cancel', [{ result }]]]);
    const { cancel, headerCalls } = service(db);
    await assert.rejects(
      () => cancel.cancel(session, CUSTOMER, 'UPD-001', CORRELATION),
      (error) => {
        assert.equal(statusOf(error), 503);
        assert.deepEqual(bodyOf(error), { reason: 'job-store-unavailable' });
        return true;
      },
    );
    assert.equal(headerCalls.length, 0);
  }
});

test('a header that the reader cannot see answers 404', async () => {
  const db = cancelDatabase();
  const headerCalls = [];
  const empty = new JobBatchCancel({
    database: db,
    jobs: {
      async header(...args) {
        headerCalls.push(args);
        return undefined;
      },
    },
  });

  await assert.rejects(
    () => empty.cancel(session, CUSTOMER, 'UPD-001', CORRELATION),
    (error) => {
      assert.equal(statusOf(error), 404);
      assert.deepEqual(bodyOf(error), { reason: 'job-not-found' });
      return true;
    },
  );
  assert.equal(headerCalls.length, 1);
  assert.equal(
    db.calls.filter(([text]) => text.includes('cc.request_job_batch_cancel'))
      .length,
    1,
  );
});
