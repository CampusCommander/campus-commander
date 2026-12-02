import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  handleDeviceCommandPollDispatch,
  handleDeviceSyncDispatch,
  handleDeviceUpdateReconcileDispatch,
  handleEntitySyncDispatch,
  handleJobBatchDispatch,
  handleUserSyncDispatch,
} from './dispatch.ts';
import { DeviceSyncError } from './device-sync.ts';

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

/** The four keys of the old command poll body. */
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
        async pollDeviceCommands() {
          assert.fail('A batch body must not run the old poll.');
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

test('a body without a batch keeps the old schema and runs the old poll', async () => {
  for (const body of [
    commandPollBody(),
    // The poll flow sends the optional input as null when it is absent.
    { ...commandPollBody(), batch: null },
  ]) {
    const answer = response();
    const handled = await handleDeviceCommandPollDispatch(
      request('/dispatch/device-command-poll', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async pollDeviceCommands(received) {
          assert.deepEqual(received, {
            customerId: body.customerId,
            jobId: body.jobId,
            leaseId: body.leaseId,
            correlationId: body.correlationId,
          });
          return { outcome: 'settled', claimed: 1, settled: 1 };
        },
        async runJobBatchPoll() {
          assert.fail(
            'A body without a numeric batch must not run the batch poll.',
          );
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      executionId: body.executionId,
      correlationId: body.correlationId,
      status: 'settled',
      outcome: 'settled',
      claimed: 1,
      settled: 1,
    });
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
        async pollDeviceCommands() {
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
        async reconcileDeviceUpdate() {
          assert.fail('A batch body must not run the old reconcile.');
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

test('a body without a batch keeps the old reconcile schema', async () => {
  for (const body of [
    (() => {
      const { batch, ...rest } = batchReconcileBody();
      return { ...rest, operationNumber: 3 };
    })(),
    // The reconcile flow sends the optional input as null when it is absent.
    { ...batchReconcileBody(), batch: null, operationNumber: 3 },
  ]) {
    const answer = response();
    const handled = await handleDeviceUpdateReconcileDispatch(
      request('/dispatch/device-update-reconcile', body),
      answer,
      { secret, signal: AbortSignal.timeout(5000) },
      {
        async reconcileDeviceUpdate(received) {
          assert.deepEqual(received, {
            customerId: body.customerId,
            jobId: body.jobId,
            operationNumber: 3,
            verifyAttempt: body.verifyAttempt,
            correlationId: body.correlationId,
          });
          return { outcome: 'settled', settled: 1 };
        },
        async reconcileJobBatch() {
          assert.fail(
            'A body without a numeric batch must not run the batch reconcile.',
          );
        },
      },
    );
    assert.equal(handled, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      executionId: body.executionId,
      correlationId: body.correlationId,
      status: 'completed',
      outcome: 'settled',
      settled: 1,
    });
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
        async reconcileDeviceUpdate() {
          assert.fail('A bad body must not reach the old reconcile.');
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
