/**
 * The classification helpers of the batch pipeline. The write-path suite of the old worker batch
 * path left with that path (card B10b). The runner, the poll, and the read-back own the behaviour
 * that ran through it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCommandPoll, classifyWrite } from './device-update.ts';

/** One claimed operation of the write path, with its one annotatedLocation field row. */
const op = (number, deviceId, value = `Room ${number}`) => ({
  operationNumber: number,
  deviceId,
  serialNumber: `serial-${number}`,
  baselineValue: null,
  requestedValue: value,
  fields: [
    { field: 'annotatedLocation', baselineValue: null, requestedValue: value },
  ],
});

/**
 * One poll observation whose state the test names. Both stamps sit relative to the test clock, so
 * the case passes on every future CI run.
 */
const day = 24 * 60 * 60 * 1000;
const executedAt = new Date(Date.now() - 7 * day).toISOString();
const expiresAt = new Date(Date.now() + 7 * day).toISOString();
const pollObservation = (state, extra = {}) => ({
  commandId: '4100000001',
  state,
  issuedAt: null,
  expiresAt,
  result: null,
  executedAt: null,
  errorMessage: null,
  ...extra,
});

test('classification covers each row of section 7.1', () => {
  const tracked = (extra = {}) => ({
    operation: op(1, 'd1'),
    sent: false,
    succeeded: false,
    observed: null,
    status: null,
    attempts: { quota: 0, transient: 0 },
    final: null,
    settled: false,
    ...extra,
  });
  const failed = (
    kind,
    status,
    reason,
    attempts = { quota: 0, transient: 0 },
  ) => ({
    kind,
    status,
    reason,
    attempts,
    body: null,
  });
  const run = (entry, stop = null) => classifyWrite(entry, stop).outcome;

  assert.deepEqual(
    run(
      tracked({
        succeeded: true,
        status: 200,
        observed: { annotatedLocation: 'Normalized Room 1' },
        attempts: { quota: 0, transient: 1 },
      }),
    ),
    {
      operationNumber: 1,
      outcome: 'failed',
      outcomeReason: 'value-differs',
      verifiedBy: 'write-response',
      googleStatus: 200,
      googleReason: null,
      quotaRetries: 0,
      transientRetries: 1,
      values: { annotatedLocation: 'Normalized Room 1' },
    },
  );
  // A 2xx body that names the requested value verifies the write by its response.
  assert.deepEqual(
    run(
      tracked({
        succeeded: true,
        status: 200,
        observed: { annotatedLocation: 'Room 1' },
      }),
    ),
    {
      operationNumber: 1,
      outcome: 'succeeded',
      verifiedBy: 'write-response',
      googleStatus: 200,
      googleReason: null,
      quotaRetries: 0,
      transientRetries: 0,
      values: { annotatedLocation: 'Room 1' },
    },
  );
  // A 2xx body without the field reads null, so a requested value differs (section 4).
  assert.deepEqual(run(tracked({ succeeded: true, status: 200 })), {
    operationNumber: 1,
    outcome: 'failed',
    outcomeReason: 'value-differs',
    verifiedBy: 'write-response',
    googleStatus: 200,
    googleReason: null,
    quotaRetries: 0,
    transientRetries: 0,
    values: { annotatedLocation: null },
  });
  assert.deepEqual(
    run(tracked({ sent: true, final: failed('rejected', 403, 'forbidden') })),
    {
      operationNumber: 1,
      outcome: 'failed',
      googleStatus: 403,
      googleReason: 'forbidden',
      quotaRetries: 0,
      transientRetries: 0,
      outcomeReason: 'forbidden',
    },
  );
  assert.equal(
    run(tracked({ sent: true, final: failed('not-found', 404, 'notFound') }))
      .outcomeReason,
    'not-found',
  );
  assert.equal(
    run(
      tracked({ sent: true, final: failed('quota', 429, 'rateLimitExceeded') }),
    ).outcomeReason,
    'quota',
  );
  const transient = run(
    tracked({
      sent: true,
      final: failed('transient', 503, 'backendError', {
        quota: 0,
        transient: 2,
      }),
    }),
  );
  assert.equal(transient.outcome, 'unknown');
  assert.equal(transient.outcomeReason, 'ambiguous');
  assert.equal(
    run(tracked({ sent: true, final: failed('invalid-response', 200, null) }))
      .outcomeReason,
    'invalid-response',
  );
  // A request left the worker and no event arrived.
  const lost = run(tracked({ sent: true }));
  assert.equal(lost.outcome, 'unknown');
  assert.equal(lost.outcomeReason, 'ambiguous');
  // No request left the worker and the job continues.
  assert.equal(run(tracked()).outcome, 'pending');
  // No request left the worker and the job stops.
  assert.equal(run(tracked(), 'permission-denied').outcome, 'skipped');
  // A mint failure with no request: skipped under the stop, unknown after a send.
  const mint = failed('auth', 0, 'network-failure');
  assert.equal(
    run(tracked({ final: mint }), 'network-failure').outcome,
    'skipped',
  );
  assert.equal(
    run(tracked({ sent: true, final: mint }), 'network-failure').outcome,
    'unknown',
  );
});

test('a command issue classifies its accepted, refused, and lost answers', () => {
  const tracked = (extra = {}) => ({
    operation: op(1, 'd1'),
    sent: true,
    succeeded: false,
    observed: null,
    commandId: null,
    status: null,
    attempts: { quota: 0, transient: 0 },
    final: null,
    settled: false,
    ...extra,
  });
  const failed = (
    kind,
    status,
    reason,
    attempts = { quota: 0, transient: 0 },
  ) => ({ kind, status, reason, attempts, body: null });
  const run = (entry) => classifyWrite(entry, null, true).outcome;
  assert.deepEqual(
    run(tracked({ succeeded: true, status: 200, commandId: '4100000001' })),
    {
      operationNumber: 1,
      outcome: 'issued',
      commandId: '4100000001',
      googleStatus: 200,
      googleReason: null,
      quotaRetries: 0,
      transientRetries: 0,
    },
  );
  // A success without a command ID cannot be stored as issued (section 3).
  const unreadable = run(tracked({ succeeded: true, status: 200 }));
  assert.equal(unreadable.outcome, 'unknown');
  assert.equal(unreadable.outcomeReason, 'invalid-response');
  // A 503 part tells nothing about whether Google stored the command.
  const transient = run(
    tracked({ final: failed('transient', 503, 'backendError') }),
  );
  assert.equal(transient.outcome, 'unknown');
  assert.equal(transient.outcomeReason, 'ambiguous');
  // A final quota answer fails the operation. It never repeats the POST.
  const quota = run(
    tracked({ final: failed('quota', 429, 'rateLimitExceeded') }),
  );
  assert.equal(quota.outcome, 'failed');
  assert.equal(quota.outcomeReason, 'quota');
  // A sent POST with no answer stays ambiguous and stores no HTTP status (fix D1).
  const lost = run(tracked());
  assert.equal(lost.outcome, 'unknown');
  assert.equal(lost.outcomeReason, 'ambiguous');
  assert.equal(lost.googleStatus, null);
});

test('each row of the poll settlement table classifies as section 4 step 9 says', () => {
  const operation = { operationNumber: 7 };
  const run = (state, extra, failure = null) =>
    classifyCommandPoll(operation, pollObservation(state, extra), failure);
  const failed = (status, kind = 'transient') => ({
    kind,
    status,
    reason: 'backendError',
    attempts: { quota: 0, transient: 10 },
    body: null,
  });
  assert.deepEqual(run('PENDING'), {
    operationNumber: 7,
    outcome: 'pending',
    commandState: 'pending-delivery',
    commandExpiresAt: expiresAt,
  });
  assert.equal(run('SENT_TO_CLIENT').commandState, 'sent');
  assert.equal(run('ACKED_BY_CLIENT').commandState, 'acknowledged');
  assert.deepEqual(
    run('EXECUTED_BY_CLIENT', {
      result: 'SUCCESS',
      executedAt: executedAt,
    }),
    {
      operationNumber: 7,
      outcome: 'succeeded',
      googleStatus: 200,
      commandExecutedAt: executedAt,
      commandExpiresAt: expiresAt,
    },
  );
  // DEVICE-02: no command result forbids a success. The command stays acknowledged.
  assert.deepEqual(run('EXECUTED_BY_CLIENT', { result: null }), {
    operationNumber: 7,
    outcome: 'pending',
    commandState: 'acknowledged',
    commandExpiresAt: expiresAt,
  });
  assert.deepEqual(
    run('EXECUTED_BY_CLIENT', {
      result: 'FAILURE',
      errorMessage: 'The device failed to execute the command.',
    }),
    {
      operationNumber: 7,
      outcome: 'failed',
      outcomeReason: 'command-failed',
      googleStatus: 200,
      googleReason: 'The device failed to execute the command.',
      commandExpiresAt: expiresAt,
    },
  );
  assert.equal(run('EXPIRED').outcome, 'expired');
  // D14: a reported IGNORED result settles failed with command-failed, as FAILURE does.
  assert.deepEqual(run('EXECUTED_BY_CLIENT', { result: 'IGNORED' }), {
    operationNumber: 7,
    outcome: 'failed',
    outcomeReason: 'command-failed',
    googleStatus: 200,
    googleReason: null,
    commandExpiresAt: expiresAt,
  });
  // D14: STATE_UNSPECIFIED and another unknown state value keep the unknown default.
  assert.deepEqual(run('STATE_UNSPECIFIED'), {
    operationNumber: 7,
    outcome: 'unknown',
    outcomeReason: 'unrecognized-state',
    googleStatus: 200,
    commandExpiresAt: expiresAt,
  });
  // D14: CANCELLED settles failed with command-cancelled for every command type.
  assert.deepEqual(run('CANCELLED'), {
    operationNumber: 7,
    outcome: 'failed',
    outcomeReason: 'command-cancelled',
    googleStatus: 200,
    commandExpiresAt: expiresAt,
  });
  assert.deepEqual(run('SOMETHING_NEW'), {
    operationNumber: 7,
    outcome: 'unknown',
    outcomeReason: 'unrecognized-state',
    googleStatus: 200,
    commandExpiresAt: expiresAt,
  });
  assert.deepEqual(
    classifyCommandPoll(operation, null, failed(404, 'not-found')),
    {
      operationNumber: 7,
      outcome: 'unknown',
      outcomeReason: 'command-not-found',
      googleStatus: 404,
      googleReason: null,
    },
  );
  for (const failure of [
    failed(429, 'quota'),
    failed(503, 'transient'),
    failed(403, 'rejected'),
    failed(200, 'invalid-response'),
  ])
    assert.equal(
      classifyCommandPoll(operation, null, failure),
      null,
      `${failure.kind} changes nothing`,
    );
});
