import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  handleJobStepDispatch,
  handleDeviceCommandPollDispatch,
  handleDeviceExportDispatch,
  handleDeviceImportDispatch,
  handleDeviceSyncDispatch,
  handleDeviceUpdateReconcileDispatch,
  handleEntitySyncDispatch,
  handleGoogleDispatch,
  handleJobBatchDispatch,
  handleSyntheticDispatch,
  handleUserAttributeReconcileDispatch,
  handleUserAttributeUpdateDispatch,
  handleUserSchemaChangeDispatch,
  handleUserSyncDispatch,
} from './dispatch.ts';
import { DeviceSyncError } from './device-sync.ts';
import { JobStepError } from './job-steps.ts';

const secret = 'fixture-dispatch-secret-000000000000';
const customerId = 'C0123456';

/** A dispatch request with one JSON body chunk. */
function request(url, body) {
  const text = JSON.stringify(body);
  return {
    method: 'POST',
    url,
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    },
    resume() {
      /* The handler drains the body itself. */
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text);
    },
  };
}

/** The status and body of one answered dispatch. */
function response() {
  const answer = {
    status: 0,
    body: '',
    headersSent: false,
    writeHead(status) {
      answer.status = status;
      answer.headersSent = true;
    },
    end(body) {
      answer.body = body;
    },
  };
  return answer;
}

const syncRequest = () => ({
  customerId,
  syncId: randomUUID(),
  correlationId: randomUUID(),
  executionId: 'execution-1',
});
const entityRequest = () => ({
  customerId,
  jobId: randomUUID(),
  batch: 0,
  correlationId: randomUUID(),
  executionId: 'execution-1',
});

/** The full sync and the selected-device batch both answer 409, as a purged refresh does. */
test('both refresh dispatches answer 409 when the cancel stopped the run', async () => {
  const context = { secret, signal: AbortSignal.timeout(5000) };
  for (const [handler, url, build, code] of [
    [
      handleDeviceSyncDispatch,
      '/dispatch/device-sync',
      syncRequest,
      'device-sync-changed',
    ],
    [
      handleUserSyncDispatch,
      '/dispatch/user-sync',
      syncRequest,
      'user-sync-changed',
    ],
    [
      handleEntitySyncDispatch,
      '/dispatch/entity-sync-batch',
      entityRequest,
      'entity-sync-changed',
    ],
    [
      handleEntitySyncDispatch,
      '/dispatch/entity-sync-batch',
      entityRequest,
      'worker-stopping',
    ],
  ]) {
    const answer = response();
    const handled = await handler(request(url, build()), answer, context, {
      syncDevices: async () => {
        throw new DeviceSyncError(code);
      },
      syncUsers: async () => {
        throw new DeviceSyncError(code);
      },
      syncEntityBatch: async () => {
        throw new DeviceSyncError(code);
      },
    });
    assert.equal(handled, true);
    assert.equal(answer.status, 409);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
  }
});

test('the user sync dispatch answers the finished state with its execution id', async () => {
  const answer = response();
  const state = {
    customerId,
    generation: 2,
    status: 'ready',
    observedAt: '2026-10-06T12:00:00.000Z',
    userCount: 2,
    failure: null,
    startedAt: '2026-10-06T11:59:00.000Z',
    checkedAt: '2026-10-06T12:00:00.000Z',
    stale: false,
  };
  const input = syncRequest();
  const handled = await handleUserSyncDispatch(
    request('/dispatch/user-sync', input),
    answer,
    { secret, signal: AbortSignal.timeout(5000) },
    {
      syncUsers: async (received) => {
        assert.deepEqual(received, {
          customerId,
          syncId: input.syncId,
          correlationId: input.correlationId,
        });
        return state;
      },
    },
  );
  assert.equal(handled, true);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), {
    executionId: 'execution-1',
    correlationId: input.correlationId,
    status: 'completed',
    sync: state,
  });
});

/** The eight keys of the job batch flow body. */
const jobBatchBody = () => ({
  executionId: 'execution-1',
  customerId,
  jobId: randomUUID(),
  kind: 'device-update',
  batch: 0,
  attemptId: randomUUID(),
  inputArtifactId: 'batch-input-0',
  correlationId: randomUUID(),
});

test('the job batch dispatch answers every runner outcome with 200', async () => {
  for (const outcome of [
    'superseded',
    'stopped',
    'busy',
    'done',
    'input-mismatch',
    'settled',
    'awaiting-devices',
    'released',
    'attempt-fenced',
  ]) {
    const answer = response();
    const body = jobBatchBody();
    const handled = await handleJobBatchDispatch(
      request('/dispatch/job-batch', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async runJobBatch(received) {
          assert.deepEqual(received, body);
          return { outcome, failure: null, versions: 1 };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      executionId: body.executionId,
      correlationId: body.correlationId,
      status: outcome,
      outcome,
      failure: null,
      versions: 1,
    });
  }
});

test('a bad job batch body answers 400 and never reaches the runner', async () => {
  for (const body of [
    { ...jobBatchBody(), extra: true },
    { ...jobBatchBody(), kind: 'device-export' },
    { ...jobBatchBody(), batch: -1 },
    { ...jobBatchBody(), jobId: 'not-a-uuid' },
  ]) {
    const answer = response();
    let called = false;
    const handled = await handleJobBatchDispatch(
      request('/dispatch/job-batch', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async runJobBatch() {
          called = true;
          return { outcome: 'settled' };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 400);
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
    assert.equal(called, false);
  }
});

test('a store failure of the job batch answers 503', async () => {
  const answer = response();
  const handled = await handleJobBatchDispatch(
    request('/dispatch/job-batch', jobBatchBody()),
    answer,
    { secret, signal: AbortSignal.timeout(5000) },
    {
      async runJobBatch() {
        throw new DeviceSyncError('store-unavailable');
      },
    },
  );
  assert.equal(handled, true);
  assert.equal(answer.status, 503);
  assert.deepEqual(JSON.parse(answer.body), { error: 'store-unavailable' });
});

test('the job batch dispatch refuses another route and another method', async () => {
  const answer = response();
  const handled = await handleJobBatchDispatch(
    request('/dispatch/device-export', jobBatchBody()),
    answer,
    { secret, signal: AbortSignal.timeout(5000) },
    {},
  );
  assert.equal(handled, false);
  const wrongMethod = {
    ...request('/dispatch/job-batch', jobBatchBody()),
    method: 'GET',
  };
  const second = response();
  assert.equal(
    await handleJobBatchDispatch(
      wrongMethod,
      second,
      { secret, signal: AbortSignal.timeout(5000) },
      {},
    ),
    false,
  );
  assert.equal(second.status, 0);
});

/** The four keys of a poll body. `batch` is the only other key the route accepts. */
const commandPollBody = () => ({
  executionId: 'execution-1',
  customerId,
  jobId: randomUUID(),
  leaseId: randomUUID(),
  correlationId: randomUUID(),
});

test('a numeric batch runs the job batch poll and answers its outcome', async () => {
  for (const outcome of [
    'superseded',
    'attempt-fenced',
    'settled',
    'awaiting-devices',
  ]) {
    const answer = response();
    const body = { ...commandPollBody(), batch: 4 };
    const handled = await handleDeviceCommandPollDispatch(
      request('/dispatch/device-command-poll', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async runJobBatchPoll(received) {
          assert.deepEqual(received, body);
          return { outcome, polled: 2, settled: 1 };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      executionId: body.executionId,
      correlationId: body.correlationId,
      status: outcome,
      outcome,
      polled: 2,
      settled: 1,
    });
  }
});

test('a poll body without a numeric batch answers 400 and reaches no poll', async () => {
  for (const body of [
    commandPollBody(),
    // A null value names no batch either.
    { ...commandPollBody(), batch: null },
  ]) {
    const answer = response();
    let called = false;
    const handled = await handleDeviceCommandPollDispatch(
      request('/dispatch/device-command-poll', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async runJobBatchPoll() {
          called = true;
          return { outcome: 'settled' };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 400);
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
    assert.equal(called, false);
  }
});

test('a bad batch poll body answers 400 and never reaches a poll', async () => {
  for (const body of [
    { ...commandPollBody(), batch: 4, extra: true },
    { ...commandPollBody(), batch: -1 },
    { ...commandPollBody(), batch: 4, leaseId: 'not-a-uuid' },
  ]) {
    const answer = response();
    let called = false;
    const handled = await handleDeviceCommandPollDispatch(
      request('/dispatch/device-command-poll', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async runJobBatchPoll() {
          called = true;
          return { outcome: 'settled' };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 400);
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
    assert.equal(called, false);
  }
});

test('a store failure of the batch poll answers 503', async () => {
  const answer = response();
  const body = { ...commandPollBody(), batch: 0 };
  const handled = await handleDeviceCommandPollDispatch(
    request('/dispatch/device-command-poll', body),
    answer,
    { secret, signal: AbortSignal.timeout(5000) },
    {
      async runJobBatchPoll() {
        throw new DeviceSyncError('store-unavailable');
      },
    },
  );
  assert.equal(handled, true);
  assert.equal(answer.status, 503);
  assert.deepEqual(JSON.parse(answer.body), { error: 'store-unavailable' });
});

/** The seven keys of the batch reconcile body. */
const batchReconcileBody = () => ({
  executionId: 'execution-1',
  customerId,
  jobId: randomUUID(),
  batch: 0,
  operationNumber: 'all',
  verifyAttempt: randomUUID(),
  correlationId: randomUUID(),
});

test('a numeric batch runs the batch reconcile and answers its outcome', async () => {
  for (const outcome of [
    'superseded',
    'version-changed',
    'nothing-to-do',
    'attempt-fenced',
    'settled',
  ]) {
    const answer = response();
    const body = batchReconcileBody();
    const handled = await handleDeviceUpdateReconcileDispatch(
      request('/dispatch/device-update-reconcile', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async reconcileJobBatch(received) {
          assert.deepEqual(received, body);
          return { outcome, verified: 2, settled: 1 };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      executionId: body.executionId,
      correlationId: body.correlationId,
      status: outcome,
      outcome,
      verified: 2,
      settled: 1,
    });
  }
});

test('a reconcile body without a numeric batch answers 400 and reaches no read', async () => {
  for (const body of [
    (() => {
      const { batch, ...rest } = batchReconcileBody();
      return { ...rest, operationNumber: 3 };
    })(),
    // A null value names no batch either.
    { ...batchReconcileBody(), batch: null, operationNumber: 3 },
    // Kestra renders the INT input as a JSON number, so text is a bad payload.
    { ...batchReconcileBody(), batch: '3', operationNumber: 3 },
  ]) {
    const answer = response();
    let called = false;
    const handled = await handleDeviceUpdateReconcileDispatch(
      request('/dispatch/device-update-reconcile', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async reconcileJobBatch() {
          called = true;
          return { outcome: 'settled' };
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 400);
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
    assert.equal(called, false);
  }
});

test('a bad batch reconcile body answers 400 and never reaches a reconcile', async () => {
  for (const body of [
    { ...batchReconcileBody(), extra: true },
    { ...batchReconcileBody(), batch: -1 },
    { ...batchReconcileBody(), verifyAttempt: 'not-a-uuid' },
    { ...batchReconcileBody(), operationNumber: 'ALL' },
  ]) {
    const answer = response();
    const handled = await handleDeviceUpdateReconcileDispatch(
      request('/dispatch/device-update-reconcile', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async reconcileJobBatch() {
          assert.fail('A bad body must not reach the batch reconcile.');
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 400);
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
  }
});

test('a store failure of the batch reconcile answers 503', async () => {
  const answer = response();
  const handled = await handleDeviceUpdateReconcileDispatch(
    request('/dispatch/device-update-reconcile', batchReconcileBody()),
    answer,
    { secret, signal: AbortSignal.timeout(5000) },
    {
      async reconcileJobBatch() {
        throw new DeviceSyncError('store-unavailable');
      },
    },
  );
  assert.equal(handled, true);
  assert.equal(answer.status, 503);
  assert.deepEqual(JSON.parse(answer.body), { error: 'store-unavailable' });
});

/** The identity keys of one job step body (design 6.1, J8). */
const jobStepIdentity = () => ({
  customerId,
  jobId: randomUUID(),
  correlationId: randomUUID(),
});

const jobStepBeginBody = () => ({
  step: 'begin',
  ...jobStepIdentity(),
  kestraExecutionId: 'kestra-execution-1',
});

const jobStepSplitBody = () => ({
  step: 'split',
  ...jobStepIdentity(),
  executionId: randomUUID(),
});

const jobStepBatchBody = () => ({
  step: 'updateApiData',
  ...jobStepIdentity(),
  executionId: randomUUID(),
  batch: 0,
  attempt: 0,
});

const jobStepFinalizeBody = () => ({
  step: 'finalize',
  ...jobStepIdentity(),
  executionId: randomUUID(),
});

test('the job step dispatch answers every step form with 200', async () => {
  const answers = [
    [{ executionId: randomUUID(), number: 2 }],
    [
      {
        batches: [0, 1],
        steps: ['updateApiData', 'updateEntityCache'],
      },
    ],
    [{ outcome: 'succeeded', successCount: 2, failureCount: 1 }],
    [{ status: 'completed-with-errors', successCount: 2, failureCount: 1 }],
  ];
  const bodies = [
    jobStepBeginBody(),
    jobStepSplitBody(),
    jobStepBatchBody(),
    jobStepFinalizeBody(),
    { ...jobStepFinalizeBody(), failed: true },
  ];
  for (const body of bodies) {
    const answer = response();
    const expected = answers[bodies.indexOf(body)] ?? answers[3];
    let called = false;
    const handled = await handleJobStepDispatch(
      request('/dispatch/job-step', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async run(received, signal) {
          called = true;
          assert.deepEqual(received, body);
          assert.ok(signal instanceof AbortSignal);
          return expected;
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), expected);
    assert.equal(called, true);
  }
});

test('G1: a job step without the bearer token answers 401 and reaches no frame', async () => {
  const answer = response();
  let called = false;
  const body = jobStepSplitBody();
  const text = JSON.stringify(body);
  const anonymous = {
    ...request('/dispatch/job-step', body),
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    },
  };
  assert.equal(
    await handleJobStepDispatch(
      anonymous,
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async run() {
          called = true;
          return {};
        },
      },
    ),
    true,
  );
  assert.equal(answer.status, 401);
  assert.deepEqual(JSON.parse(answer.body), { error: 'unauthorized' });
  assert.equal(called, false);
});

test('a job step without a JSON content type answers 415 and reaches no frame', async () => {
  const answer = response();
  let called = false;
  const plain = request('/dispatch/job-step', jobStepSplitBody());
  plain.headers['content-type'] = 'text/plain';
  assert.equal(
    await handleJobStepDispatch(
      plain,
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async run() {
          called = true;
          return {};
        },
      },
    ),
    true,
  );
  assert.equal(answer.status, 415);
  assert.deepEqual(JSON.parse(answer.body), {
    error: 'application-json-required',
  });
  assert.equal(called, false);
});

test('an off-contract job step body answers 400 and never reaches the frame', async () => {
  const bodies = [
    { ...jobStepBeginBody(), extra: true },
    { ...jobStepBeginBody(), executionId: randomUUID() },
    (() => {
      const { kestraExecutionId, ...rest } = jobStepBeginBody();
      return rest;
    })(),
    { ...jobStepSplitBody(), failed: true },
    { ...jobStepFinalizeBody(), failed: false },
    { ...jobStepBatchBody(), batch: -1 },
    { ...jobStepBatchBody(), attempt: '0' },
    { ...jobStepBatchBody(), step: 'not-a-step' },
    { ...jobStepBatchBody(), step: 'split' },
    { step: 'begin', ...jobStepIdentity(), kestraExecutionId: 'bad id!' },
  ];
  for (const body of bodies) {
    const answer = response();
    let called = false;
    assert.equal(
      await handleJobStepDispatch(
        request('/dispatch/job-step', body),
        answer,
        { secret, signal: AbortSignal.timeout(5000) },
        {
          async run() {
            called = true;
            return {};
          },
        },
      ),
      true,
    );
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.deepEqual(JSON.parse(answer.body), { error: 'invalid-payload' });
    assert.equal(called, false);
  }
});

test('a job step frame refusal answers its status and code', async () => {
  for (const [statusCode, code] of [
    [409, 'job-state-refused'],
    [409, 'execution-ended'],
    [409, 'step-busy'],
    [503, 'job-step-unavailable'],
    [404, 'job-not-found'],
  ]) {
    const answer = response();
    const error = new JobStepError(statusCode, code);
    assert.equal(
      await handleJobStepDispatch(
        request('/dispatch/job-step', jobStepBatchBody()),
        answer,
        { secret, signal: AbortSignal.timeout(5000) },
        {
          async run() {
            throw error;
          },
        },
      ),
      true,
    );
    assert.equal(answer.status, statusCode);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
  }
});

test('a job step failure without a frame code answers 503', async () => {
  const answer = response();
  assert.equal(
    await handleJobStepDispatch(
      request('/dispatch/job-step', jobStepBatchBody()),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async run() {
          throw new Error('database-unavailable');
        },
      },
    ),
    true,
  );
  assert.equal(answer.status, 503);
  assert.deepEqual(JSON.parse(answer.body), { error: 'job-step-unavailable' });
});

test('the job step dispatch refuses another route and another method', async () => {
  const answer = response();
  assert.equal(
    await handleJobStepDispatch(
      request('/dispatch/job-batch', jobStepBatchBody()),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {},
    ),
    false,
  );
  const wrongMethod = {
    ...request('/dispatch/job-step', jobStepBatchBody()),
    method: 'GET',
  };
  assert.equal(
    await handleJobStepDispatch(
      wrongMethod,
      response(),
      { secret, signal: AbortSignal.timeout(5000) },
      {},
    ),
    false,
  );
});

/** Every dispatch handler of the worker. The removed routes must find none of them. */
const handlers = [
  handleSyntheticDispatch,
  handleGoogleDispatch,
  handleDeviceSyncDispatch,
  handleUserSyncDispatch,
  handleEntitySyncDispatch,
  handleUserSchemaChangeDispatch,
  handleUserAttributeUpdateDispatch,
  handleUserAttributeReconcileDispatch,
  handleDeviceExportDispatch,
  handleDeviceImportDispatch,
  handleJobBatchDispatch,
  handleJobStepDispatch,
  handleDeviceUpdateReconcileDispatch,
  handleDeviceCommandPollDispatch,
];

test('an unclaimed dispatch path answers as any unknown path does', async () => {
  // The removed batch and finish routes are gone from the router, so no handler claims their
  // path. The route table holds no line that names them, and each handler leaves an unclaimed
  // path to the worker, which answers 404 not-found.
  const body = {
    customerId,
    jobId: randomUUID(),
    dispatchToken: randomUUID(),
    batch: 0,
    correlationId: randomUUID(),
  };
  for (const handler of handlers) {
    const answer = response();
    const handled = await handler(
      request('/dispatch/unclaimed-route', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {},
    );
    assert.equal(handled, false, `${handler.name} claimed the unclaimed path`);
    assert.equal(answer.status, 0);
    assert.equal(answer.headersSent, false);
  }
});
