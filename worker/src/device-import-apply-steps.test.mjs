import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVICE_IMPORT_APPLY_TYPE,
  importApplyJobType,
} from './device-import-apply-steps.ts';
import { READ_BACK_WAIT_MS } from './device-job-types.ts';

/**
 * The three handlers of the import apply type on a fake database, reader, and publication cache
 * (slice 9c, design sections 4.6, 5.3, 5.5, 5.6, 6.2, 7.2).
 *
 * G1  the field call completes before the first status call starts
 * G3  one status call per action and reason, in the fixed action order
 * G4  `verifyApiData` waits once per batch and reads only the `unknown` parts
 * G7  `updateEntityCache` applies the verified successes and the `applied` values of failures
 */

const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const customerId = 'C0123456';
const correlationId = '33333333-3333-4333-8333-333333333333';
const actor = '44444444-4444-4444-8444-444444444444';
const stamp = new Date('2026-12-12T10:00:00.000Z');
const observedAt = stamp.toISOString();
const reason = 'DEPROVISION_REASON_RETIRING_DEVICE';

const readyConnection = {
  outcome: 'ready',
  generation: 7,
  credentialId: '55555555-5555-4555-8555-555555555555',
  envelope: { ciphertext: 'envelope' },
  delegatedSubject: 'admin@example.com',
  jobBatchSize: 500,
  googleBatchLimit: 100,
  quotaTimeLimitSeconds: 300,
  quotaMaxWaitSeconds: 15,
};

const observation = (over = {}) => ({
  deviceId: 'd1',
  serialNumber: 'SN1',
  model: 'Chromebook',
  assetTag: null,
  orgUnitPath: '/Schools/A',
  lastContact: null,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  ...over,
});

const statusResult = (deviceId, outcome = 'succeeded', over = {}) => ({
  deviceId,
  result: {
    deviceId,
    outcome,
    reason: outcome === 'succeeded' ? null : 'quota',
    googleReason: outcome === 'succeeded' ? null : 'quota',
    ...over,
  },
  failure: null,
});

const contextOf = (over = {}) => ({
  jobId,
  executionId,
  customerId,
  correlationId,
  step: 'updateApiData',
  batch: 0,
  attempt: 0,
  options: { roundSize: 2 },
  signal: new AbortController().signal,
  log(value) {
    void value;
  },
  async result(step) {
    void step;
    return null;
  },
  ...over,
});

function databaseOf(routes) {
  const calls = [];
  return {
    calls,
    async query(text, values = []) {
      calls.push({ text, values });
      for (const [fragment, answer] of routes)
        if (text.includes(fragment))
          return { rows: await answer(values, text) };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
}

function credentialOf() {
  const opens = [];
  return {
    opens,
    open(envelope, options) {
      opens.push({ envelope, options });
      return { subject: 'admin@example.com', accessToken: 'token' };
    },
  };
}

function readerOf(answers = {}) {
  const calls = [];
  const answer = (name, values, options) => {
    const value = answers[name];
    if (typeof value === 'function') return value(values, options);
    return value ?? [];
  };
  return {
    calls,
    async patchDevices(credential, customer, writes, signal, options) {
      calls.push({
        name: 'patchDevices',
        credential,
        customer,
        writes,
        signal,
        options,
      });
      return await answer('patchDevices', writes, options);
    },
    async changeDeviceStatus(credential, customer, changes, signal, options) {
      calls.push({
        name: 'changeDeviceStatus',
        credential,
        customer,
        changes,
        signal,
        options,
      });
      return await answer('changeDeviceStatus', changes, options);
    },
    async deviceStates(credential, customer, ids, signal, options) {
      calls.push({
        name: 'deviceStates',
        credential,
        customer,
        ids,
        signal,
        options,
      });
      return await answer('deviceStates', ids, options);
    },
    async issueDeviceCommands() {
      throw new Error('The import apply type issues no command.');
    },
    async deviceCommands() {
      throw new Error('The import apply type polls no command.');
    },
  };
}

function publicationOf() {
  const calls = [];
  return {
    calls,
    async remove(keys) {
      calls.push({ name: 'remove', keys });
    },
    async increment(key) {
      calls.push({ name: 'increment', key });
    },
    async publish(channel, message) {
      calls.push({ name: 'publish', channel, message });
    },
  };
}

const publication = {
  publicationId: 12,
  jobId,
  displayId: 'CHG-001',
  requestedBy: actor,
  revision: 2,
  statusChanged: false,
  deviceIds: ['d1'],
  removedIds: [],
  batch: 0,
  batchCount: 9,
};

function dependenciesOf(over = {}) {
  const sleeps = [];
  return {
    sleeps,
    dependencies: {
      database:
        over.database ??
        databaseOf([
          [
            'cc.read_job_step_connection',
            async () => [{ result: readyConnection }],
          ],
        ]),
      credential: over.credential ?? credentialOf(),
      reader: over.reader ?? readerOf(),
      publication: over.publication ?? publicationOf(),
      now: over.now ?? (() => stamp),
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        return true;
      },
    },
  };
}

test('the import apply type registers the three single-purpose steps', () => {
  const { dependencies } = dependenciesOf();
  const definition = importApplyJobType(dependencies);
  assert.equal(definition.type, DEVICE_IMPORT_APPLY_TYPE);
  assert.equal(definition.type, 'deviceImportApply');
  assert.equal(definition.dataKey, 'devices');
  assert.deepEqual(definition.steps, [
    'updateApiData',
    'verifyApiData',
    'updateEntityCache',
  ]);
  assert.equal(definition.resultStep, 'verifyApiData');
  assert.equal(definition.recordedOutcomeStep, 'updateApiData');
  assert.equal(typeof definition.handlers.updateApiData.sendRound, 'function');
  assert.equal(typeof definition.handlers.verifyApiData.verify, 'function');
  assert.equal(typeof definition.handlers.updateEntityCache.apply, 'function');
  assert.equal(definition.handlers.verifyApiData.input, 'updateApiData');
  assert.equal(definition.handlers.updateEntityCache.input, 'verifyApiData');
  const items = Array.from({ length: 5 }, (_, index) => ({
    [`d${index}`]: { notes: { before: null, requested: 'x' } },
  }));
  assert.deepEqual(
    definition.handlers.updateApiData
      .rounds(items, { roundSize: 2 })
      .map((group) => group.length),
    [2, 2, 1],
  );
});

test('G1 and G3: updateApiData sends fields first, then one status call per action and reason', async () => {
  const reader = readerOf({
    patchDevices: (writes) => ({
      succeeded: new Map(
        writes.map((write) => [
          write.deviceId,
          [observation({ deviceId: write.deviceId, notes: 'new' })],
        ]),
      ),
      failed: new Map(),
    }),
    changeDeviceStatus: (changes) => ({
      answers: changes.map((change) =>
        change.deviceId === 'd2'
          ? statusResult('d2', 'failed')
          : statusResult(change.deviceId),
      ),
      parts: [],
    }),
  });
  const { dependencies } = dependenciesOf({ reader });
  const definition = importApplyJobType(dependencies);
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
    {
      d2: {
        status: { before: 'ACTIVE', action: 'deprovision', reason },
      },
    },
    {
      d3: { notes: { before: 'old', requested: 'new' } },
    },
    {
      d4: { status: { before: 'DISABLED', action: 'reenable', reason: null } },
    },
    {
      d5: {
        status: {
          before: 'ACTIVE',
          action: 'deprovision',
          reason: 'DEPROVISION_REASON_UPGRADE_TRANSFER',
        },
      },
    },
  ];
  const arrays = await definition.handlers.updateApiData.sendRound(
    items,
    contextOf(),
  );
  assert.deepEqual(
    reader.calls.map((call) => call.name),
    [
      'patchDevices',
      'changeDeviceStatus',
      'changeDeviceStatus',
      'changeDeviceStatus',
      'changeDeviceStatus',
    ],
  );
  assert.deepEqual(reader.calls[0].writes, [
    { deviceId: 'd1', fields: { notes: 'new' } },
    { deviceId: 'd3', fields: { notes: 'new' } },
  ]);
  assert.deepEqual(
    reader.calls.slice(1).map((call) => call.changes),
    [
      [{ deviceId: 'd1', action: 'disable' }],
      [{ deviceId: 'd4', action: 'reenable' }],
      [{ deviceId: 'd2', action: 'deprovision', deprovisionReason: reason }],
      [
        {
          deviceId: 'd5',
          action: 'deprovision',
          deprovisionReason: 'DEPROVISION_REASON_UPGRADE_TRANSFER',
        },
      ],
    ],
  );
  assert.deepEqual(arrays.success, [
    {
      d1: { notes: 'new', status: 'DISABLED', observedAt },
    },
    { d3: { notes: 'new', observedAt } },
    { d4: { status: 'ACTIVE', observedAt } },
    { d5: { status: 'DEPROVISIONED', observedAt } },
  ]);
  assert.equal(arrays.failure.length, 1);
  const failed = arrays.failure[0].d2;
  assert.equal(typeof failed.error, 'string');
  assert.deepEqual(failed.parts, { status: 'quota' });
  assert.equal(failed.googleReason, 'quota');
});

test('G2: a partial device is one failure entry with the field part applied', async () => {
  const reader = readerOf({
    patchDevices: (writes) => ({
      succeeded: new Map(
        writes.map((write) => [
          write.deviceId,
          [observation({ deviceId: write.deviceId, notes: 'new' })],
        ]),
      ),
      failed: new Map(),
    }),
    changeDeviceStatus: () => ({
      answers: [statusResult('d1', 'failed', { reason: 'invalid' })],
      parts: [],
    }),
  });
  const { dependencies } = dependenciesOf({ reader });
  const definition = importApplyJobType(dependencies);
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  const arrays = await definition.handlers.updateApiData.sendRound(
    items,
    contextOf(),
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  const entry = arrays.failure[0].d1;
  assert.equal(typeof entry.error, 'string');
  assert.deepEqual(entry.parts, { fields: 'succeeded', status: 'invalid' });
  assert.deepEqual(entry.applied, { notes: 'new' });
});

test('G4: verifyApiData waits once per batch and reads back only the unknown parts', async () => {
  const reader = readerOf({
    deviceStates: (ids) => {
      const isStatus = ids.includes('d1') && reader.calls.length === 2;
      if (isStatus)
        return ids.map((deviceId) =>
          deviceId === 'd1'
            ? {
                deviceId,
                status: 'found',
                device: observation({ deviceId, status: 'DISABLED' }),
              }
            : { deviceId, status: 'missing' },
        );
      return ids.map((deviceId) => ({
        deviceId,
        status: 'found',
        device: observation({ deviceId, notes: 'new' }),
      }));
    },
  });
  const { dependencies, sleeps } = dependenciesOf({ reader });
  const definition = importApplyJobType(dependencies);
  const data = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
    {
      d2: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  const input = {
    success: [{ d0: { notes: 'done', observedAt } }],
    failure: [
      {
        d1: {
          error: 'unknown',
          googleStatus: null,
          googleReason: 'ETIMEDOUT',
          parts: { fields: 'unknown', status: 'unknown' },
        },
      },
      {
        d2: {
          error: 'invalid',
          googleStatus: 400,
          googleReason: 'bad',
          parts: { fields: 'succeeded', status: 'invalid' },
          applied: { notes: 'new' },
          observedAt,
        },
      },
    ],
  };
  const verified = await definition.handlers.verifyApiData.verify(
    input,
    data,
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(sleeps, [READ_BACK_WAIT_MS]);
  assert.deepEqual(
    reader.calls.map((call) => call.ids),
    [['d1'], ['d1']],
  );
  assert.deepEqual(verified.success, [
    { d0: { notes: 'done', observedAt } },
    { d1: { notes: 'new', status: 'DISABLED', observedAt } },
  ]);
  assert.equal(verified.failure.length, 1);
  assert.deepEqual(verified.failure[0], input.failure[1]);

  const calmReader = readerOf();
  const calm = dependenciesOf({ reader: calmReader });
  const calmDefinition = importApplyJobType(calm.dependencies);
  const quiet = {
    success: [{ d0: { notes: 'done', observedAt } }],
    failure: [
      {
        d2: {
          error: 'invalid',
          googleStatus: 400,
          googleReason: 'bad',
          parts: { status: 'invalid' },
        },
      },
    ],
  };
  const unchanged = await calmDefinition.handlers.verifyApiData.verify(
    quiet,
    data,
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(calm.sleeps, []);
  assert.equal(calmReader.calls.length, 0);
  assert.deepEqual(unchanged, quiet);
});

test('G2 and G7: updateEntityCache applies the verified successes and the applied values of failures', async () => {
  const publicationCache = publicationOf();
  const database = databaseOf([
    [
      'cc.apply_device_job_values',
      async () => [{ result: { applied: 2, publication } }],
    ],
    [
      'cc.complete_job_publications',
      async () => [{ result: { completed: 1 } }],
    ],
  ]);
  const { dependencies } = dependenciesOf({
    database,
    publication: publicationCache,
  });
  const definition = importApplyJobType(dependencies);
  const verified = {
    success: [{ d1: { notes: 'new', observedAt: stamp.toISOString() } }],
    failure: [
      {
        d2: {
          error: 'invalid',
          googleStatus: 400,
          googleReason: 'bad',
          parts: { fields: 'succeeded', status: 'invalid' },
          applied: { notes: 'new' },
          observedAt,
        },
      },
      {
        d3: {
          error: 'not-found',
          googleStatus: 404,
          googleReason: 'Not found',
          parts: { fields: 'not-found' },
        },
      },
    ],
  };
  const applied = await definition.handlers.updateEntityCache.apply(
    verified.success,
    contextOf({
      step: 'updateEntityCache',
      async result(step) {
        assert.equal(step, 'verifyApiData');
        return verified;
      },
    }),
  );
  assert.deepEqual(applied, {
    success: verified.success,
    failure: [],
  });
  const write = database.calls.find((call) =>
    call.text.includes('cc.apply_device_job_values'),
  );
  assert.deepEqual(write.values, [
    customerId,
    executionId,
    0,
    JSON.stringify([
      {
        deviceId: 'd1',
        observedAt: stamp.toISOString(),
        values: { notes: 'new' },
      },
      {
        deviceId: 'd2',
        observedAt,
        values: { notes: 'new' },
      },
    ]),
  ]);
  assert.equal(
    publicationCache.calls.some((call) => call.name === 'publish'),
    true,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.complete_job_publications'),
    ),
    true,
  );

  const emptyDatabase = databaseOf([]);
  const emptyDeps = dependenciesOf({ database: emptyDatabase });
  const emptyDefinitions = importApplyJobType(emptyDeps.dependencies);
  const empty = await emptyDefinitions.handlers.updateEntityCache.apply([], {
    ...contextOf({ step: 'updateEntityCache' }),
    async result() {
      return {
        success: [],
        failure: [
          {
            d9: {
              error: 'not-found',
              parts: { fields: 'not-found' },
            },
          },
        ],
      };
    },
  });
  assert.deepEqual(empty, { success: [], failure: [] });
  assert.equal(emptyDatabase.calls.length, 0);
});
