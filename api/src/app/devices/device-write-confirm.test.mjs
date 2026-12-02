import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceWriteConfirm } from './device-write-confirm.ts';

const actor = '11111111-1111-4111-8111-111111111111';
const customer = 'C0123456';
const previewId = '33333333-3333-4333-8333-333333333333';
const jobId = '44444444-4444-4444-8444-444444444444';
const digest = 'a'.repeat(64);

const requestOf = (overrides = {}) => ({
  actorId: actor,
  permissionVersion: 4,
  customerId: customer,
  previewId,
  manifestDigest: digest,
  typedPhrase: null,
  ...overrides,
});

const receiptOf = (overrides = {}) => ({
  jobId,
  displayId: 'UPD-001',
  status: 'accepted',
  deviceCount: 2,
  updateCount: 2,
  ...overrides,
});

/**
 * A database whose transaction marks its begin, commit, or rollback and whose statements answer a
 * route by fragment. The rollback marker stands for the PostgreSQL rollback that the integration
 * suite exercises against the real functions.
 */
const databaseOf = (routes) => {
  const calls = [];
  const steps = [];
  const query = async (text, values = []) => {
    calls.push({ text, values });
    for (const [fragment, answer] of routes)
      if (text.includes(fragment)) return { rows: await answer(values, text) };
    throw new Error(`Unexpected statement: ${text}`);
  };
  return {
    calls,
    steps,
    connection: { query },
    async transaction(run) {
      steps.push('begin');
      try {
        const value = await run({ query });
        steps.push('commit');
        return value;
      } catch (error) {
        steps.push('rollback');
        throw error;
      }
    },
  };
};

const stagedOf = (id) => ({
  artifactId: `artifact-${id}`,
  attemptId: `attempt-${id}`,
  sizeBytes: 10,
  sha256: 'b'.repeat(64),
});

/** A planner double that answers `plan` and records its options. */
const plannerOf = (staged, plan = { jobId, displayId: 'UPD-001' }) => {
  const calls = [];
  return {
    calls,
    async plan(_client, input, options) {
      calls.push({ input, options });
      const descriptor = stagedOf(calls.length);
      options.staged?.push(descriptor);
      return { ...plan, files: [descriptor] };
    },
  };
};

const storageOf = () => {
  const discarded = [];
  return {
    discarded,
    async discardStaged(descriptor) {
      discarded.push(descriptor);
      return true;
    },
  };
};

const begin = (result) => [
  'cc.begin_device_write_confirm',
  async () => [{ result }],
];
const finish = (result) => [
  'cc.finish_device_write_confirm',
  async () => [{ result }],
];

test('an existing preview answers its receipt and plans nothing', async () => {
  const database = databaseOf([
    begin({
      outcome: 'existing',
      receipt: receiptOf({ displayId: 'UPD-007' }),
    }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storage,
  ).confirm(requestOf());

  assert.deepEqual(result, {
    receipt: receiptOf({ displayId: 'UPD-007' }),
    existing: true,
  });
  assert.deepEqual(planner.calls, []);
  assert.deepEqual(storage.discarded, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

test('a ready preview runs the begin, the planner, and the finish in order', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const result = await new DeviceWriteConfirm(
    database,
    planner,
    storage,
  ).confirm(requestOf());

  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, receiptOf());
  assert.match(database.calls[0].text, /cc\.begin_device_write_confirm/);
  assert.match(database.calls.at(-1).text, /cc\.finish_device_write_confirm/);
  assert.equal(planner.calls.length, 1);
  assert.equal(planner.calls[0].input.customerId, customer);
  assert.equal(planner.calls[0].input.previewId, previewId);
  assert.equal(planner.calls[0].input.confirmerId, actor);
  assert.equal(planner.calls[0].input.permissionVersion, 4);
  assert.match(
    planner.calls[0].input.correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(planner.calls[0].options.keepPreviewTargets, false);
  const finishCall = database.calls.at(-1);
  assert.deepEqual(finishCall.values.slice(0, 4), [
    actor,
    4,
    customer,
    previewId,
  ]);
  assert.equal(finishCall.values[4], jobId);
  assert.deepEqual(storage.discarded, []);
  assert.deepEqual(database.steps, ['begin', 'commit']);
});

test('every begin refusal answers today status and reason without a plan', async () => {
  const cases = [
    [
      { outcome: 'preview-expired', expiresAt: '2026-10-19T12:00:00.000Z' },
      410,
      'preview-expired',
    ],
    [{ outcome: 'preview-changed' }, 409, 'preview-changed'],
    [{ outcome: 'preview-conflict' }, 409, 'preview-conflict'],
    [{ outcome: 'preview-unsealed' }, 409, 'preview-unsealed'],
    [{ outcome: 'connection-changed' }, 409, 'connection-changed'],
    [{ outcome: 'permission-changed' }, 409, 'permission-changed'],
    [{ outcome: 'nothing-to-update' }, 422, 'nothing-to-update'],
    [{ outcome: 'phrase-mismatch' }, 422, 'phrase-mismatch'],
    [{ outcome: 'not-found' }, 404, 'preview-not-found'],
  ];
  for (const [result, status, reason] of cases) {
    const database = databaseOf([begin(result)]);
    const planner = plannerOf([]);
    const storage = storageOf();
    await assert.rejects(
      new DeviceWriteConfirm(database, planner, storage).confirm(requestOf()),
      (error) => {
        assert.equal(error.getStatus(), status, `${result.outcome} status.`);
        assert.equal(
          error.getResponse()?.reason,
          reason,
          `${result.outcome} reason.`,
        );
        return true;
      },
    );
    assert.deepEqual(planner.calls, [], `${result.outcome} plans nothing.`);
    assert.deepEqual(
      storage.discarded,
      [],
      `${result.outcome} stages nothing.`,
    );
    assert.deepEqual(database.steps, ['begin', 'rollback']);
    assert.equal(
      database.calls.some((call) =>
        call.text.includes('cc.finish_device_write_confirm'),
      ),
      false,
    );
  }
});

test('a finish refusal rolls back and discards each staged file', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    finish({ outcome: 'permission-changed' }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  await assert.rejects(
    new DeviceWriteConfirm(database, planner, storage).confirm(requestOf()),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse()?.reason, 'permission-changed');
      return true;
    },
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(storage.discarded, [stagedOf(1)]);
});

test('a planner failure discards the files that it staged before the throw', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const storage = storageOf();
  const planner = {
    async plan(_client, _input, options) {
      options.staged.push(stagedOf(1));
      options.staged.push(stagedOf(2));
      throw new Error('The artifact store is unavailable.');
    },
  };
  await assert.rejects(
    new DeviceWriteConfirm(database, planner, storage).confirm(requestOf()),
    /artifact store is unavailable/,
  );
  assert.deepEqual(database.steps, ['begin', 'rollback']);
  assert.deepEqual(storage.discarded, [stagedOf(1), stagedOf(2)]);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.finish_device_write_confirm'),
    ),
    false,
  );
});

test('confirmWithin keeps the preview targets when Execute asks it to', async () => {
  const database = databaseOf([
    begin({ outcome: 'ready' }),
    finish({ outcome: 'created', receipt: receiptOf() }),
  ]);
  const planner = plannerOf([]);
  const storage = storageOf();
  const confirmations = new DeviceWriteConfirm(database, planner, storage);
  const staged = [];
  const result = await confirmations.confirmWithin(
    database.connection,
    requestOf({ typedPhrase: 'DEPROVISION' }),
    { staged, keepPreviewTargets: true },
  );

  assert.equal(result.existing, false);
  assert.equal(planner.calls[0].options.keepPreviewTargets, true);
  assert.equal(planner.calls[0].options.staged, staged);
  assert.equal(database.calls[0].values[5], 'DEPROVISION');
  assert.deepEqual(database.steps, []);
  assert.deepEqual(storage.discarded, []);
});
