import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobDetailSchema } from '@campus/application-contracts';
import { JobRouteSwitch } from './job-route-switch.ts';

// The route switch of card B9b, with doubles. The switch reads one header and sends a pipeline job
// to the B6a, B6b, or B6c service. A missing header, a header without a `batch_count`, and a
// refusal keep today's `Jobs` method, and no double of a pipeline service runs for those jobs.

const CUSTOMER = 'C0123456';
const DISPLAY = 'UPD-007';
const CORRELATION = '33333333-3333-4333-8333-333333333333';

const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    displayName: 'Ada Lovelace',
    permissions: [],
    permissionVersion: 7,
    grants: [],
  },
  csrfToken: 'a'.repeat(64),
  expiresAt: '2026-12-02T12:00:00.000Z',
};

/** One valid detail, with the fields that the import counts replace. */
const detail = jobDetailSchema.parse({
  jobId: '11111111-1111-4111-8111-111111111111',
  displayId: DISPLAY,
  revision: 2,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 2 },
  requestedBy: { id: session.identity.id, displayName: 'Ada Lovelace' },
  createdAt: '2026-12-01T12:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  progress: {
    total: 2,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 2,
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
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  correlationId: CORRELATION,
  latestActivity: {
    at: '2026-12-01T12:05:00.000Z',
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
});

/** One valid executed import detail. A plan holds jobs and counts, so its own fields follow. */
const executedImport = jobDetailSchema.parse({
  ...detail,
  action: 'validate-device-import',
  scope: { kind: 'devices', deviceCount: 2 },
  importSource: {
    name: 'devices.csv',
    sourceType: 'csv',
    sizeBytes: 2048,
    rowsRead: 2,
    candidateRows: 2,
    tabTitle: null,
    refusalText: null,
  },
  importSummary: {
    mode: 'sync-changes',
    planState: 'executed',
    proposed: 1,
    rejected: 0,
    refusal: null,
  },
  plan: {
    planId: '99999999-9999-4999-8999-999999999999',
    revision: 3,
    state: 'executed',
    expiresAt: '2026-12-02T12:00:00.000Z',
    changedBy: { id: session.identity.id, displayName: 'Ada Lovelace' },
    changedAt: '2026-12-01T12:01:00.000Z',
  },
  executionCounts: {
    succeeded: 1,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 0,
  },
});

const counts = {
  succeeded: 2,
  failed: 0,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  pending: 0,
  notRun: 0,
};

const activity = {
  running: { count: 0, jobs: [] },
  waiting: { count: 0, jobs: [] },
  recent: { count: 0, jobs: [], nextExpiryAt: null },
  attention: false,
  seenAt: null,
  observedAt: '2026-12-01T12:10:00.000Z',
};

const operation = {
  operationId: `${DISPLAY}-1`,
  operationNumber: 1,
  deviceId: 'device-1',
  serialNumber: 'SN-1',
  orgUnitPath: '/Schools/A',
  field: null,
  operation: 'disable',
  baselineValue: null,
  requestedValue: null,
  outcome: 'unknown',
  outcomeReason: null,
  googleStatus: null,
  googleReason: null,
  observedValue: null,
  verifiedBy: null,
  commandId: null,
  commandState: null,
  commandExpiresAt: null,
  commandExecutedAt: null,
  updatedAt: '2026-12-01T12:05:00.000Z',
};

/**
 * A switch with doubles for `Jobs` and the pipeline services. `header` answers the routing read,
 * and every double records its call in `calls` (the pipeline services) or `jobsCalls` (`Jobs`).
 */
function arrange({
  header,
  jobsAnswer = detail,
  counts: countsAnswer = null,
  itemReads,
} = {}) {
  const calls = [];
  const jobsCalls = [];
  const executionCalls = [];
  const executionCancelCalls = [];
  const jobs = {
    header: async (...args) => {
      jobsCalls.push(['header', ...args]);
      return header;
    },
    detail: async (...args) => {
      jobsCalls.push(['detail', ...args]);
      return jobsAnswer;
    },
    operations: async (...args) => {
      jobsCalls.push(['operations', ...args]);
      return { operations: [], nextCursor: null };
    },
    cancel: async (...args) => {
      jobsCalls.push(['cancel', ...args]);
      return { displayId: DISPLAY, status: 'cancelled' };
    },
    reconcile: async (...args) => {
      jobsCalls.push(['reconcile', ...args]);
      return operation;
    },
  };
  const reads = {
    detail: async (...args) => {
      calls.push(['detail', ...args]);
      return detail;
    },
    operations: async (...args) => {
      calls.push(['operations', ...args]);
      return { operations: [], nextCursor: null };
    },
    activity: async (...args) => {
      calls.push(['activity', ...args]);
      return activity;
    },
    importCounts: async (...args) => {
      calls.push(['importCounts', ...args]);
      return countsAnswer;
    },
  };
  const batchCancel = {
    cancel: async (...args) => {
      calls.push(['cancel', ...args]);
      return { displayId: DISPLAY, status: 'cancelled' };
    },
  };
  const batchReconcile = {
    reconcile: async (...args) => {
      calls.push(['reconcile', ...args]);
      return operation;
    },
  };
  const executionCancel = {
    cancel: async (...args) => {
      executionCancelCalls.push(args);
      return { displayId: DISPLAY, status: 'cancelled' };
    },
  };
  // The new-model reads of a job with an item map entry (slice 10b). They record in their own
  // list, so the released-read assertions of the tests above stay exact.
  const executionReads = {
    detail: async (...args) => {
      executionCalls.push(['detail', ...args]);
      return detail;
    },
    operations: async (...args) => {
      executionCalls.push(['operations', ...args]);
      return { operations: [], nextCursor: null };
    },
    reconcile: async (...args) => {
      executionCalls.push(['reconcile', ...args]);
      return operation;
    },
  };
  return {
    switch: new JobRouteSwitch({
      jobs,
      reads,
      batchCancel,
      executionCancel,
      batchReconcile,
      executionReads,
      ...(itemReads === undefined ? {} : { itemReads }),
    }),
    calls,
    jobsCalls,
    executionCalls,
    executionCancelCalls,
  };
}

test('a pipeline detail reads the detail table and never the old job read', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: 2 },
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});

  assert.deepEqual(answer, detail);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['detail'],
  );
  assert.deepEqual(calls[0][1], session);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header'],
  );
});

test('a heading without batch_count keeps the old detail read and the old order', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: null },
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});

  assert.deepEqual(answer, detail);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'detail'],
  );
});

test('a missing heading keeps the old detail refusal', async () => {
  const notFound = Object.assign(new Error('The job is not found.'), {
    status: 404,
  });
  const routes = new JobRouteSwitch({
    jobs: {
      header: async () => undefined,
      detail: async () => {
        throw notFound;
      },
      operations: async () =>
        assert.fail('A missing job reached the old read.'),
      cancel: async () => assert.fail('A missing job reached the old cancel.'),
      reconcile: async () =>
        assert.fail('A missing job reached the old reconcile.'),
    },
    reads: {
      detail: async () =>
        assert.fail('A missing job reached the pipeline read.'),
      operations: async () =>
        assert.fail('A missing job reached the pipeline read.'),
      activity: async () =>
        assert.fail('A missing job reached the pipeline read.'),
      importCounts: async () =>
        assert.fail('A missing job reached the pipeline read.'),
    },
    batchCancel: {
      cancel: async () =>
        assert.fail('A missing job reached the batch cancel.'),
    },
    batchReconcile: {
      reconcile: async () =>
        assert.fail('A missing job reached the batch reconcile.'),
    },
  });

  await assert.rejects(routes.detail(session, CUSTOMER, DISPLAY, {}), notFound);
});

test('an executed import takes its counts from the detail table', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: null },
    jobsAnswer: executedImport,
    counts,
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});

  assert.deepEqual(answer.executionCounts, counts);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['importCounts'],
  );
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'detail'],
  );
});

test('a new-model import detail keeps its CHG counts and asks no pipeline count read', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { type: 'deviceImportValidate', batch_count: null },
    jobsAnswer: executedImport,
    counts,
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});

  assert.deepEqual(answer.executionCounts, executedImport.executionCounts);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'detail'],
  );
});

test('a new-model CHG job cancel reaches the execution cancel route', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
    executionCancelCalls,
  } = arrange({
    header: { type: 'deviceImportApply', batch_count: null },
  });

  const answer = await routes.cancel(session, CUSTOMER, DISPLAY, CORRELATION);

  assert.deepEqual(answer, { displayId: DISPLAY, status: 'cancelled' });
  assert.deepEqual(executionCancelCalls, [
    [session, CUSTOMER, DISPLAY, CORRELATION],
  ]);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header'],
  );
});

test('another import keeps today’s counts when no change links a pipeline job', async () => {
  const { switch: routes } = arrange({
    header: { batch_count: null },
    jobsAnswer: executedImport,
    counts: null,
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});

  assert.deepEqual(answer, executedImport);
});

test('a pipeline job takes the operations read with the route arguments', async () => {
  const { switch: routes, calls } = arrange({ header: { batch_count: 2 } });

  await routes.operations(session, CUSTOMER, DISPLAY, true, '1:1', 5, [1, 2]);

  assert.deepEqual(calls, [
    ['operations', session, CUSTOMER, DISPLAY, true, '1:1', 5, [1, 2]],
  ]);
});

test('a job without a batch answers the empty operations page', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: null },
  });

  const answer = await routes.operations(
    session,
    CUSTOMER,
    DISPLAY,
    false,
    undefined,
    100,
    undefined,
  );

  assert.deepEqual(answer, { operations: [], nextCursor: null });
  assert.deepEqual(calls, [], 'The empty page reads no pipeline service.');
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header'],
    'The empty page reads one header and no operation row.',
  );
});

test('a job without a batch answers job-not-found for a cursor outside the route domain', async () => {
  for (const cursor of ['3', '3:0:1', 'x:0', '0:0', '3:-1']) {
    const { switch: routes } = arrange({ header: { batch_count: null } });
    await assert.rejects(
      routes.operations(
        session,
        CUSTOMER,
        DISPLAY,
        false,
        cursor,
        100,
        undefined,
      ),
      (error) => error?.getResponse?.().reason === 'job-not-found',
      `The cursor ${cursor} must be refused.`,
    );
  }
});

test('a missing heading answers job-not-found on the operations route', async () => {
  const { switch: routes } = arrange({ header: undefined });
  await assert.rejects(
    routes.operations(session, CUSTOMER, DISPLAY, false, '1:0', 100, undefined),
    (error) => error?.getResponse?.().reason === 'job-not-found',
  );
});

test('a pipeline cancel uses the batch cancel, and another job the old cancel', async () => {
  const pipeline = arrange({ header: { batch_count: 2 } });
  await pipeline.switch.cancel(session, CUSTOMER, DISPLAY, CORRELATION);
  assert.deepEqual(pipeline.calls, [
    ['cancel', session, CUSTOMER, DISPLAY, CORRELATION],
  ]);

  const old = arrange({ header: { batch_count: null } });
  await old.switch.cancel(session, CUSTOMER, DISPLAY, CORRELATION);
  assert.deepEqual(old.calls, []);
  assert.deepEqual(
    old.jobsCalls.map(([name]) => name),
    ['header', 'cancel'],
  );
});

test('a reconcile checks the read before the routing read and then uses the batch service', async () => {
  const order = [];
  const calls = [];
  const routes = new JobRouteSwitch({
    jobs: {
      header: async () => {
        order.push('header');
        return { batch_count: 2 };
      },
      detail: async () => assert.fail('A reconcile reached the detail read.'),
      operations: async () =>
        assert.fail('A reconcile reached the operations read.'),
      cancel: async () => assert.fail('A reconcile reached the cancel.'),
      reconcile: async () =>
        assert.fail('A pipeline job reached the old reconcile.'),
    },
    reads: {
      detail: async () => assert.fail('A reconcile reached the detail read.'),
      operations: async () =>
        assert.fail('A reconcile reached the operations read.'),
      activity: async () =>
        assert.fail('A reconcile reached the activity read.'),
      importCounts: async () =>
        assert.fail('A reconcile reached the counts read.'),
    },
    batchCancel: {
      cancel: async () => assert.fail('A reconcile reached the cancel.'),
    },
    batchReconcile: {
      reconcile: async (...args) => {
        calls.push(args);
        return operation;
      },
    },
  });
  const authorize = async (action) => {
    order.push(`authorize:${action}`);
  };

  await routes.reconcile(
    session,
    CUSTOMER,
    DISPLAY,
    1,
    CORRELATION,
    { startDeviceUpdateReconcile: async () => 'flow' },
    authorize,
  );

  assert.deepEqual(order, ['authorize:read', 'header']);
  assert.deepEqual(calls, [
    [session, CUSTOMER, DISPLAY, 1, CORRELATION, authorize],
  ]);
});

test('another job hands the reconcile to Jobs.reconcile with the orchestration service', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: null },
  });
  const authorize = async () => undefined;
  const orchestration = { startDeviceUpdateReconcile: async () => 'flow' };

  await routes.reconcile(
    session,
    CUSTOMER,
    DISPLAY,
    1,
    CORRELATION,
    orchestration,
    authorize,
  );

  assert.deepEqual(calls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'reconcile'],
  );
  assert.equal(jobsCalls[1][6], orchestration);
  assert.equal(jobsCalls[1][7], authorize);
});

test('the activity route reads one list for every job', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
  } = arrange({
    header: { batch_count: 2 },
  });

  const answer = await routes.activity(session, CUSTOMER);

  assert.deepEqual(answer, activity);
  assert.deepEqual(calls, [['activity', session, CUSTOMER]]);
  assert.deepEqual(jobsCalls, []);
});

test('a new-model job with an item map entry sends the detail and the page to the execution reads', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
    executionCalls,
  } = arrange({
    // A new-model job holds a type and no batch count.
    header: { type: 'deviceUpdate', batch_count: null },
  });

  const answer = await routes.detail(session, CUSTOMER, DISPLAY, {});
  assert.deepEqual(answer, detail);
  const page = await routes.operations(
    session,
    CUSTOMER,
    DISPLAY,
    true,
    '1:1',
    10,
    [2, 3],
  );
  assert.deepEqual(page, { operations: [], nextCursor: null });

  assert.deepEqual(executionCalls, [
    ['detail', session, CUSTOMER, DISPLAY, {}],
    ['operations', session, CUSTOMER, DISPLAY, true, '1:1', 10, [2, 3]],
  ]);
  assert.deepEqual(calls, []);
  // The released read answers neither route for this job.
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'header'],
  );
});

test('a new-model job without an item map entry keeps the released detail and page', async () => {
  const {
    switch: routes,
    jobsCalls,
    executionCalls,
  } = arrange({
    header: { type: 'deviceExport', batch_count: null },
  });

  await routes.detail(session, CUSTOMER, DISPLAY, {});
  const page = await routes.operations(session, CUSTOMER, DISPLAY);
  assert.deepEqual(page, { operations: [], nextCursor: null });
  assert.deepEqual(executionCalls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    // A new-model job without an entry answers the empty page of slice 10a.
    ['header', 'detail', 'header'],
  );
});

test('a pipeline job of an item type keeps the pipeline table', async () => {
  const {
    switch: routes,
    calls,
    executionCalls,
  } = arrange({
    header: { type: 'deviceUpdate', batch_count: 2 },
  });

  await routes.detail(session, CUSTOMER, DISPLAY, {});
  assert.deepEqual(
    calls.map(([name]) => name),
    ['detail'],
  );
  assert.deepEqual(executionCalls, []);
});

test('the item map is a parameter, so another family routes its own type', async () => {
  const {
    switch: routes,
    jobsCalls,
    executionCalls,
  } = arrange({
    header: { type: 'deviceImport' },
    itemReads: {
      deviceImport: { kind: 'command', steps: ['issueCommands'], evidence: [] },
    },
  });

  await routes.detail(session, CUSTOMER, DISPLAY, {});
  await routes.operations(session, CUSTOMER, DISPLAY);
  assert.deepEqual(
    executionCalls.map(([name]) => name),
    ['detail', 'operations'],
  );
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header', 'header'],
  );
});

test('a new-model job with an item map entry hands Reconcile to the execution read', async () => {
  const {
    switch: routes,
    calls,
    jobsCalls,
    executionCalls,
  } = arrange({
    header: { type: 'deviceUpdate', batch_count: null },
  });
  const authorize = async () => undefined;
  const orchestration = { startDeviceUpdateReconcile: async () => 'flow' };

  await routes.reconcile(
    session,
    CUSTOMER,
    DISPLAY,
    7,
    CORRELATION,
    orchestration,
    authorize,
  );

  assert.deepEqual(executionCalls, [
    ['reconcile', session, CUSTOMER, DISPLAY, 7, CORRELATION, authorize],
  ]);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    jobsCalls.map(([name]) => name),
    ['header'],
  );
});
