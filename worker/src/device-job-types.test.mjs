import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JOB_RESULT_FILE_LIMITS,
  JOB_RESULT_REASON_MAX_BYTES,
} from '@campus/application-contracts';
import { BatchServiceError } from '@campus/google-connection';
import { deviceJobTypes } from './device-job-types.ts';
import { JOB_TYPES, defineJobTypes } from './job-types.ts';

/**
 * The device write family of the job execution design (sections 6.2, 6.5, 7.1, 7.2, and 14 slice
 * 6a). The types register through `defineJobTypes`, and each step is single purpose (owner
 * decision E):
 *
 * G6  only the successes of `verifyApiData` reach the EntityCache
 * G9  a connection read that is not `ready` sends nothing to Google
 * G2  the round size comes from the batch options only
 * G3  a batch without an `unknown` entry makes no read-back call
 */

const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const customerId = 'C0123456';
const correlationId = '33333333-3333-4333-8333-333333333333';
const actor = '44444444-4444-4444-8444-444444444444';
const stamp = new Date('2026-12-12T10:00:00.000Z');

/** The connection answer of one round. */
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

/** One device as the reader answers it. */
const observation = (over = {}) => ({
  deviceId: 'd1',
  serialNumber: 'SN1',
  model: 'Chromebook',
  assetTag: null,
  orgUnitPath: '/Schools/A',
  lastContact: null,
  annotatedLocation: 'Room 12',
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  ...over,
});

/** A context of one batch step. */
const contextOf = (over = {}) => ({
  jobId,
  executionId,
  customerId,
  correlationId,
  step: 'updateApiData',
  batch: 3,
  attempt: 0,
  options: { action: 'annotated-location', roundSize: 250 },
  signal: new AbortController().signal,
  log(value) {
    void value;
  },
  ...over,
});

/** A database double that records each call and answers by statement fragment. */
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

/** The credential double. It records each open and answers one delegated credential. */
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

/** The Google reader double. Each call records its arguments and answers the configured value. */
function readerOf(answers = {}) {
  const calls = [];
  const answer = (name, values, options) => {
    const value = answers[name];
    if (value instanceof Error) throw value;
    if (typeof value === 'function') return value(values, options);
    return value ?? (name === 'deviceStates' ? [] : null);
  };
  return {
    calls,
    async patchDevices(credential, customer, writes, signal, options) {
      calls.push({
        name: 'patchDevices',
        credential,
        customer,
        writes,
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
        options,
      });
      return await answer('changeDeviceStatus', changes, options);
    },
    async deviceStates(credential, customer, ids, signal, options) {
      calls.push({ name: 'deviceStates', credential, customer, ids, options });
      return await answer('deviceStates', ids, options);
    },
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      calls.push({
        name: 'issueDeviceCommands',
        credential,
        customer,
        commands,
        options,
      });
      return await answer('issueDeviceCommands', commands, options);
    },
    async deviceCommands(credential, customer, polls, signal, options) {
      calls.push({
        name: 'deviceCommands',
        credential,
        customer,
        polls,
        options,
      });
      return await answer('deviceCommands', polls, options);
    },
  };
}

/** The Redis publication double. */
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

/** The publication element of one committed batch. */
const publication = {
  publicationId: 12,
  jobId,
  displayId: 'UPD-001',
  requestedBy: actor,
  revision: 2,
  statusChanged: false,
  deviceIds: ['d1'],
  removedIds: [],
  batch: 3,
  batchCount: 9,
};

/** The dependencies of one family, with a pinned clock and a pinned wait. */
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

const updateItems = [
  { d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } } },
  { d2: { notes: { before: null, requested: 'New note' } } },
];

test('the family registers the three device types through defineJobTypes', () => {
  const { dependencies } = dependenciesOf();
  const definitions = deviceJobTypes(dependencies);
  assert.deepEqual(
    definitions.map((definition) => definition.type),
    ['deviceUpdate', 'deviceStatus', 'deviceCommand'],
  );
  for (const definition of definitions.slice(0, 2)) {
    assert.deepEqual(definition.steps, [
      'updateApiData',
      'verifyApiData',
      'updateEntityCache',
    ]);
    assert.equal(definition.resultStep, 'verifyApiData');
    assert.equal(definition.dataKey, 'devices');
    assert.equal(
      typeof definition.handlers.updateApiData.sendRound,
      'function',
    );
    assert.equal(typeof definition.handlers.verifyApiData.verify, 'function');
    assert.equal(
      typeof definition.handlers.updateEntityCache.apply,
      'function',
    );
  }
  const command = definitions[2];
  assert.deepEqual(command.steps, ['issueCommands', 'pollCommands']);
  assert.equal(command.pollStep, 'pollCommands');
  assert.equal(command.resultStep, 'pollCommands');
  assert.equal(command.dataKey, 'devices');
  assert.equal(typeof command.handlers.issueCommands.sendRound, 'function');
  assert.equal(typeof command.handlers.pollCommands.poll, 'function');
  assert.equal(command.handlers.pollCommands.input, 'issueCommands');
  defineJobTypes(...definitions);
  assert.equal(JOB_TYPES.get('deviceUpdate'), definitions[0]);
  assert.equal(JOB_TYPES.get('deviceStatus'), definitions[1]);
  assert.equal(JOB_TYPES.get('deviceCommand'), definitions[2]);
});

test('G2: the rounds depend only on the batch options', () => {
  const { dependencies } = dependenciesOf();
  const [update] = deviceJobTypes(dependencies);
  const items = Array.from({ length: 5 }, (_, index) => ({
    [`d${index}`]: { notes: { before: null, requested: 'x' } },
  }));
  assert.deepEqual(
    update.handlers.updateApiData
      .rounds(items, { roundSize: 2 })
      .map((group) => group.length),
    [2, 2, 1],
  );
  // A missing and an out-of-range value take the Google maximum of 250.
  assert.deepEqual(
    update.handlers.updateApiData
      .rounds(items, { roundSize: 400 })
      .map((group) => group.length),
    [5],
  );
});

test('updateApiData sends the requested values of one round', async () => {
  const reader = readerOf({
    patchDevices: {
      succeeded: new Map([['d1', [observation()]]]),
      failed: new Map(),
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateApiData.sendRound(
    [updateItems[0]],
    contextOf(),
  );
  assert.equal(reader.calls.length, 1);
  assert.deepEqual(reader.calls[0].writes, [
    { deviceId: 'd1', fields: { annotatedLocation: 'Room 12' } },
  ]);
  // The live quota bounds of the connection read travel to the call.
  assert.deepEqual(
    {
      batchSize: reader.calls[0].options.batchSize,
      quotaTimeLimitMs: reader.calls[0].options.quotaTimeLimitMs,
      maxDelayMs: reader.calls[0].options.maxDelayMs,
    },
    {
      batchSize: 100,
      quotaTimeLimitMs: 300_000,
      maxDelayMs: 15_000,
    },
  );
  // The round hands the reader its per-response hook, so a completion can keep its own time
  // (review round 1 R3).
  assert.equal(typeof reader.calls[0].options.onResponse, 'function');
  assert.deepEqual(arrays.success, [
    { d1: { annotatedLocation: 'Room 12', observedAt: stamp.toISOString() } },
  ]);
  assert.deepEqual(arrays.failure, []);
});

test('updateApiData fails an item that Google answers with another value', async () => {
  const reader = readerOf({
    patchDevices: {
      succeeded: new Map([
        ['d1', [observation({ annotatedLocation: 'Room 99' })]],
      ]),
      failed: new Map(),
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateApiData.sendRound(
    [updateItems[0]],
    contextOf(),
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  assert.equal(arrays.failure[0].d1.error, 'value-differs');
});

test('updateApiData marks a lost answer unknown so the read-back settles it', async () => {
  const lost = {
    kind: 'transient',
    status: 0,
    reason: 'ETIMEDOUT',
    attempts: { quota: 0, transient: 0 },
    body: null,
  };
  const reader = readerOf({
    patchDevices: {
      succeeded: new Map(),
      failed: new Map([['d1', lost]]),
    },
    deviceStates: [
      {
        deviceId: 'd1',
        status: 'found',
        device: observation({ annotatedLocation: 'Room 12' }),
      },
    ],
  });
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateApiData.sendRound(
    [updateItems[0]],
    contextOf(),
  );
  // The results file carries `unknown`, not the internal ambiguity reason: the verify step
  // filters on that code (design 5.6, guard G3).
  assert.deepEqual(arrays.failure, [
    { d1: { error: 'unknown', googleStatus: null, googleReason: 'ETIMEDOUT' } },
  ]);
  const verified = await update.handlers.verifyApiData.verify(
    arrays,
    [updateItems[0]],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(verified.success, [
    { d1: { annotatedLocation: 'Room 12', observedAt: stamp.toISOString() } },
  ]);
  assert.deepEqual(verified.failure, []);
});

test('updateApiData opens the credential of the round', async () => {
  const reader = readerOf({
    patchDevices: { succeeded: new Map(), failed: new Map() },
  });
  const credential = credentialOf();
  const { dependencies } = dependenciesOf({ reader, credential });
  const [update] = deviceJobTypes(dependencies);
  await update.handlers.updateApiData.sendRound([updateItems[0]], contextOf());
  assert.deepEqual(credential.opens, [
    {
      envelope: readyConnection.envelope,
      options: {
        recordId: readyConnection.credentialId,
        customerId,
        generation: readyConnection.generation,
      },
    },
  ]);
});

test('G1: updateApiData writes no cache row', async () => {
  const reader = readerOf({
    patchDevices: { succeeded: new Map(), failed: new Map() },
  });
  const database = databaseOf([
    ['cc.read_job_step_connection', async () => [{ result: readyConnection }]],
  ]);
  const { dependencies } = dependenciesOf({ reader, database });
  const [update] = deviceJobTypes(dependencies);
  await update.handlers.updateApiData.sendRound(updateItems, contextOf());
  // Owner decision E: the API step writes no EntityCache row. The only database call of the round
  // is the connection read, so a cache write here fails this check.
  assert.deepEqual(
    database.calls.filter((call) =>
      call.text.includes('cc.apply_device_job_values'),
    ),
    [],
  );
  for (const call of database.calls)
    assert.match(call.text, /cc\.read_job_step_connection/);
  assert.equal(reader.calls.length, 1);
});

test('G9: a connection that is not ready sends nothing and fails each item', async () => {
  for (const outcome of ['connection-changed', 'execution-ended']) {
    const reader = readerOf({
      patchDevices: { succeeded: new Map(), failed: new Map() },
    });
    const database = databaseOf([
      ['cc.read_job_step_connection', async () => [{ result: { outcome } }]],
    ]);
    const { dependencies } = dependenciesOf({ reader, database });
    const [update] = deviceJobTypes(dependencies);
    const arrays = await update.handlers.updateApiData.sendRound(
      updateItems,
      contextOf(),
    );
    assert.equal(reader.calls.length, 0, `${outcome} sends nothing.`);
    assert.deepEqual(arrays.success, [], `${outcome} answers no success.`);
    assert.equal(arrays.failure.length, 2, `${outcome} fails each item.`);
    assert.equal(arrays.failure[0].d1.error, 'connection-changed');
    assert.equal(arrays.failure[0].d1.connection, outcome);
  }
});

test('updateApiData of the status type sends the frozen action and reason', async () => {
  const reader = readerOf({
    changeDeviceStatus: {
      answers: [
        {
          deviceId: 'd1',
          result: {
            deviceId: 'd1',
            outcome: 'succeeded',
            reason: null,
            googleReason: null,
          },
          failure: null,
        },
      ],
      parts: [],
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const [, status] = deviceJobTypes(dependencies);
  const arrays = await status.handlers.updateApiData.sendRound(
    [{ d1: { status: { before: 'ACTIVE' } } }],
    contextOf({
      step: 'updateApiData',
      options: {
        action: 'deprovision',
        deprovisionReason: 'Graduated',
        roundSize: 250,
      },
    }),
  );
  assert.deepEqual(reader.calls[0].changes, [
    { deviceId: 'd1', action: 'deprovision', deprovisionReason: 'Graduated' },
  ]);
  assert.deepEqual(arrays.success, [
    { d1: { status: 'DEPROVISIONED', observedAt: stamp.toISOString() } },
  ]);
});

test('updateApiData of the status type refuses an action that it does not know', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const [, status] = deviceJobTypes(dependencies);
  await assert.rejects(
    status.handlers.updateApiData.sendRound(
      [{ d1: { status: { before: 'ACTIVE' } } }],
      contextOf({ options: { action: 'wipe' } }),
    ),
    /status action is invalid/,
  );
  assert.equal(reader.calls.length, 0);
});

test('G3: verifyApiData makes no read-back when no item is unknown', async () => {
  const reader = readerOf();
  const { dependencies, sleeps } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const input = {
    success: [{ d1: { annotatedLocation: 'Room 12' } }],
    failure: [{ d2: { error: 'value-differs' } }],
  };
  const verified = await update.handlers.verifyApiData.verify(
    input,
    [],
    contextOf(),
  );
  assert.deepEqual(verified, input);
  assert.equal(reader.calls.length, 0);
  assert.deepEqual(sleeps, []);
});

test('G4: verifyApiData waits and settles each unknown item from the read-back', async () => {
  const reader = readerOf({
    deviceStates: [
      { deviceId: 'd1', status: 'found', device: observation() },
      {
        deviceId: 'd2',
        status: 'found',
        device: observation({ deviceId: 'd2', notes: 'Other' }),
      },
      { deviceId: 'd3', status: 'missing' },
    ],
  });
  const { dependencies, sleeps } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const verified = await update.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        { d1: { error: 'unknown' } },
        { d2: { error: 'unknown' } },
        { d3: { error: 'unknown' } },
      ],
    },
    [
      {
        d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } },
      },
      { d2: { notes: { before: null, requested: 'New note' } } },
      { d3: { notes: { before: null, requested: 'Removed' } } },
    ],
    contextOf({ options: { action: 'annotated-location', roundSize: 250 } }),
  );
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(reader.calls[0].ids, ['d1', 'd2', 'd3']);
  // The matching value settles; the other value and the missing device fail with a code.
  assert.deepEqual(verified.success, [
    { d1: { annotatedLocation: 'Room 12', observedAt: stamp.toISOString() } },
  ]);
  assert.deepEqual(
    verified.failure.map((entry) => Object.values(entry)[0].error),
    ['value-differs', 'not-found'],
  );
});

test('verifyApiData keeps an item unknown when the read-back cannot run', async () => {
  const reader = readerOf({
    deviceStates: new Error('Google is unavailable.'),
  });
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const verified = await update.handlers.verifyApiData.verify(
    { success: [], failure: [{ d1: { error: 'unknown' } }] },
    [{ d1: { notes: { before: null, requested: 'New note' } } }],
    contextOf(),
  );
  assert.deepEqual(verified.failure, [{ d1: { error: 'unknown' } }]);
});

test('R2: each read-back chunk reads the connection again', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    let reads = 0;
    const database = databaseOf([
      [
        'cc.read_job_step_connection',
        async () => [
          {
            result:
              reads++ === 0
                ? readyConnection
                : { outcome: 'connection-changed' },
          },
        ],
      ],
    ]);
    const reader = readerOf({
      deviceStates: (ids) =>
        ids.map((deviceId) => ({
          deviceId,
          status: 'found',
          device: observation({
            deviceId,
            status: 'DISABLED',
            annotatedLocation: 'Room 12',
          }),
        })),
    });
    const { dependencies } = dependenciesOf({ database, reader });
    const definitions = deviceJobTypes(dependencies);
    const definition =
      type === 'deviceUpdate' ? definitions[0] : definitions[1];
    const entries = Array.from({ length: 251 }, (_, index) => ({
      [`d${index}`]: { error: 'unknown' },
    }));
    const data = entries.map((entry) => {
      const id = Object.keys(entry)[0];
      return type === 'deviceUpdate'
        ? {
            [id]: {
              annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
            },
          }
        : { [id]: { status: { before: 'ACTIVE' } } };
    });
    const verified = await definition.handlers.verifyApiData.verify(
      { success: [], failure: entries },
      data,
      contextOf({
        step: 'verifyApiData',
        options:
          type === 'deviceUpdate'
            ? { action: 'annotated-location', roundSize: 250 }
            : { action: 'disable', roundSize: 250 },
      }),
    );
    // The replacement reads again before the second chunk and sends nothing for it.
    assert.equal(
      reader.calls.length,
      1,
      `${type}: the replaced chunk sends nothing`,
    );
    assert.equal(reader.calls[0].ids.length, 250);
    assert.equal(verified.success.length, 250);
    assert.equal(verified.failure.length, 1);
    assert.equal(verified.failure[0].d250.error, 'connection-changed');
    assert.equal(verified.failure[0].d250.connection, 'connection-changed');
  }
});

test('R3: a completed write keeps its own answer time while a sibling retries', async () => {
  const times = [
    new Date('2026-12-12T10:00:00.000Z'),
    new Date('2026-12-12T10:00:30.000Z'),
    new Date('2026-12-12T10:01:00.000Z'),
  ];
  let tick = 0;
  const now = () => times[Math.min(tick++, times.length - 1)];
  const reader = readerOf({
    patchDevices: async (_writes, options) => {
      // d1 answers at 10:00:00, d2 at 10:00:30, and the call returns at 10:01:00.
      options.onResponse({
        id: 'd1',
        outcome: {
          kind: 'success',
          page: observation(),
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      options.onResponse({
        id: 'd2',
        outcome: {
          kind: 'success',
          page: observation({ deviceId: 'd2', notes: 'New note' }),
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      return {
        succeeded: new Map([
          ['d1', [observation()]],
          ['d2', [observation({ deviceId: 'd2', notes: 'New note' })]],
        ]),
        failed: new Map(),
      };
    },
  });
  const { dependencies } = dependenciesOf({ reader, now });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateApiData.sendRound(
    [
      {
        d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } },
      },
      { d2: { notes: { before: null, requested: 'New note' } } },
    ],
    contextOf(),
  );
  // The old aggregate stamp would give both entries 10:01:00.
  assert.deepEqual(arrays.success, [
    {
      d1: { annotatedLocation: 'Room 12', observedAt: times[0].toISOString() },
    },
    { d2: { notes: 'New note', observedAt: times[1].toISOString() } },
  ]);
});

test('R3: a completed status part keeps its own answer time while a sibling retries', async () => {
  const times = [
    new Date('2026-12-12T10:00:00.000Z'),
    new Date('2026-12-12T10:00:30.000Z'),
    new Date('2026-12-12T10:01:00.000Z'),
  ];
  let tick = 0;
  const now = () => times[Math.min(tick++, times.length - 1)];
  const answer = (deviceId) => ({
    deviceId,
    result: {
      deviceId,
      outcome: 'succeeded',
      reason: null,
      googleReason: null,
    },
    failure: null,
  });
  const reader = readerOf({
    changeDeviceStatus: async (_changes, options) => {
      options.onResponse({
        id: 'part-1',
        outcome: {
          kind: 'success',
          page: [answer('d1').result],
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      options.onResponse({
        id: 'part-2',
        outcome: {
          kind: 'success',
          page: [answer('d2').result],
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      return { answers: [answer('d1'), answer('d2')], parts: [] };
    },
  });
  const { dependencies } = dependenciesOf({ reader, now });
  const [, status] = deviceJobTypes(dependencies);
  const arrays = await status.handlers.updateApiData.sendRound(
    [
      { d1: { status: { before: 'ACTIVE' } } },
      { d2: { status: { before: 'ACTIVE' } } },
    ],
    contextOf({ options: { action: 'disable', roundSize: 250 } }),
  );
  assert.deepEqual(arrays.success, [
    { d1: { status: 'DISABLED', observedAt: times[0].toISOString() } },
    { d2: { status: 'DISABLED', observedAt: times[1].toISOString() } },
  ]);
});

test('G6: updateEntityCache applies the successes only and publishes them', async () => {
  const cache = publicationOf();
  const database = databaseOf([
    ['cc.read_job_step_connection', async () => [{ result: readyConnection }]],
    [
      'cc.apply_device_job_values',
      async () => [{ result: { applied: 2, publication } }],
    ],
    [
      'cc.complete_job_publications',
      async () => [{ result: { completed: 1 } }],
    ],
  ]);
  const { dependencies } = dependenciesOf({ database, publication: cache });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateEntityCache.apply(
    [
      { d1: { annotatedLocation: 'Room 12', observedAt: stamp.toISOString() } },
      { d2: { notes: 'New note', observedAt: stamp.toISOString() } },
    ],
    contextOf({ step: 'updateEntityCache' }),
  );
  const apply = database.calls.find((call) =>
    call.text.includes('cc.apply_device_job_values'),
  );
  assert.deepEqual(apply.values, [
    customerId,
    executionId,
    3,
    JSON.stringify([
      {
        deviceId: 'd1',
        observedAt: stamp.toISOString(),
        values: { annotatedLocation: 'Room 12' },
      },
      {
        deviceId: 'd2',
        observedAt: stamp.toISOString(),
        values: { notes: 'New note' },
      },
    ]),
  ]);
  assert.equal(arrays.success.length, 2);
  // The publication reaches Redis after the commit, and its row completes.
  assert.deepEqual(
    cache.calls.map((call) => call.name),
    ['increment', 'publish', 'publish'],
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.complete_job_publications'),
    ),
    true,
  );
});

test('updateEntityCache writes nothing when every item failed', async () => {
  const database = databaseOf([
    ['cc.read_job_step_connection', async () => [{ result: readyConnection }]],
  ]);
  const { dependencies } = dependenciesOf({ database });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateEntityCache.apply([], contextOf());
  assert.deepEqual(arrays, { success: [], failure: [] });
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.apply_device_job_values'),
    ),
    false,
  );
});

/** The UTF-8 bytes of the JSON encoding that the results writer stores for one value. */
const encodedBytes = (value) =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

test('R4e: a Google refusal keeps both reason strings inside the failure allowance', async () => {
  // Review round 4 R4e. An HTTP 400 copies the raw Google reason into `error` and
  // `googleReason`, so one failure entry holds two variable strings. The classifier regressions
  // below produce the entry through the production handlers of both types, and the entry stays
  // inside the per-item allowance that the start path admits against.
  const reason = '\u0001'.repeat(1024);
  const rejected = {
    kind: 'rejected',
    status: 400,
    reason,
    attempts: { quota: 0, transient: 0 },
    body: {},
  };
  const cases = [
    {
      type: 'deviceUpdate',
      item: {
        d1: { annotatedLocation: { before: 'Room 11', requested: 'Room 12' } },
      },
      context: contextOf(),
      reader: readerOf({
        patchDevices: {
          succeeded: new Map(),
          failed: new Map([['d1', rejected]]),
        },
      }),
    },
    {
      type: 'deviceStatus',
      item: { d1: { status: { before: 'ACTIVE' } } },
      context: contextOf({ options: { action: 'disable', roundSize: 250 } }),
      reader: readerOf({
        changeDeviceStatus: {
          answers: [
            {
              deviceId: 'd1',
              result: {
                deviceId: 'd1',
                outcome: 'failed',
                reason,
                googleReason: reason,
              },
              failure: null,
            },
          ],
          parts: [],
        },
      }),
    },
  ];
  for (const { type, item, context, reader } of cases) {
    const { dependencies } = dependenciesOf({ reader });
    const definition = deviceJobTypes(dependencies).find(
      (entry) => entry.type === type,
    );
    const arrays = await definition.handlers.updateApiData.sendRound(
      [item],
      context,
    );
    assert.equal(arrays.success.length, 0, type);
    assert.equal(arrays.failure.length, 1, type);
    const [entry] = arrays.failure;
    assert.equal(typeof entry.d1.error, 'string', type);
    assert.equal(typeof entry.d1.googleReason, 'string', type);
    for (const value of [entry.d1.error, entry.d1.googleReason])
      assert.ok(
        encodedBytes(value) - 2 <= JOB_RESULT_REASON_MAX_BYTES,
        `${type}: one reason encodes ${encodedBytes(value) - 2} bytes`,
      );
    const itemBytes = encodedBytes(item);
    assert.ok(
      encodedBytes(entry) <=
        Math.max(
          itemBytes + JOB_RESULT_FILE_LIMITS.successMetadataBytes,
          JOB_RESULT_FILE_LIMITS.failureEntryBytes,
        ),
      `${type}: the entry encodes ${encodedBytes(entry)} bytes above its admitted allowance`,
    );
  }
});

test('R4e: an ordinary refusal keeps its reason text and stays inside the allowance', async () => {
  // The control: a short Google reason is not truncated, and its entry is inside the same
  // allowance that admits the job.
  const rejected = {
    kind: 'rejected',
    status: 400,
    reason: 'badRequest',
    attempts: { quota: 0, transient: 0 },
    body: {},
  };
  const reader = readerOf({
    patchDevices: {
      succeeded: new Map(),
      failed: new Map([['d1', rejected]]),
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const arrays = await update.handlers.updateApiData.sendRound(
    [updateItems[0]],
    contextOf(),
  );
  assert.deepEqual(arrays.failure, [
    {
      d1: {
        error: 'badRequest',
        googleStatus: 400,
        googleReason: 'badRequest',
      },
    },
  ]);
  assert.ok(
    encodedBytes(arrays.failure[0]) <= JOB_RESULT_FILE_LIMITS.failureEntryBytes,
  );
});

/**
 * The command type of the family (card 6b scope item 2, design 7.2). `issueCommands` is the only
 * step that sends a command (guard G2), and `pollCommands` ports the released batch poll: the due
 * selection, the delay list, the GET round limit, the expiry extension, and `classifyCommandPoll`.
 */
const commandOptions = (action = 'reboot') => ({ action, roundSize: 250 });

/** One issued entry of the poll tests, due at the pinned clock. */
const issuedEntry = (deviceId, over = {}) => ({
  [deviceId]: {
    commandId: `cmd-${deviceId}`,
    commandState: 'pending-delivery',
    observedAt: stamp.toISOString(),
    pollAfter: '2026-12-12T09:59:00.000Z',
    pollDeadlineAt: '2026-12-19T10:00:00.000Z',
    pollCount: 0,
    ...over,
  },
});

/** One issued entry as the issue step writes it: the first poll is 15 s after the issue. */
const issueEntry = (deviceId, over = {}) => ({
  [deviceId]: {
    commandId: `cmd-${deviceId}`,
    commandState: 'pending-delivery',
    observedAt: stamp.toISOString(),
    pollAfter: '2026-12-12T10:00:15.000Z',
    pollDeadlineAt: '2026-12-19T10:00:00.000Z',
    pollCount: 0,
    ...over,
  },
});

/** One command observation as Google answers it. */
const commandObservation = (over = {}) => ({
  commandId: 'cmd-d1',
  state: 'PENDING',
  issuedAt: '2026-12-12T09:59:00.000Z',
  expiresAt: null,
  result: null,
  executedAt: null,
  errorMessage: null,
  ...over,
});

/**
 * A reader double for `deviceCommands` that fires the send and answer hooks of every poll, as the
 * production reader does. Each poll answers the observation or the failure that `answers` returns.
 */
function commandReader(answers) {
  return readerOf({
    deviceCommands: (polls, options) => {
      const succeeded = new Map();
      const failed = new Map();
      for (const poll of polls) {
        const answer = answers(poll);
        if (answer === null || answer === undefined) continue;
        options.onSend([poll.deviceId]);
        if (answer.kind !== undefined) {
          failed.set(poll.deviceId, answer);
          options.onResponse({
            id: poll.deviceId,
            outcome: { kind: 'failed', failure: answer },
          });
        } else {
          succeeded.set(poll.deviceId, [answer]);
          options.onResponse({
            id: poll.deviceId,
            outcome: { kind: 'success', page: answer },
          });
        }
      }
      return { succeeded, failed };
    },
  });
}

function commandOf(definitions) {
  return definitions.find((definition) => definition.type === 'deviceCommand');
}

test('issueCommands sends the command of the action and writes the issued entry', async () => {
  const reader = readerOf({
    issueDeviceCommands: (commands, options) => {
      for (const command of commands)
        options.onResponse({
          id: command.deviceId,
          outcome: {
            kind: 'success',
            page: { commandId: `cmd-${command.deviceId}` },
          },
        });
      return {
        succeeded: new Map(
          commands.map((command) => [
            command.deviceId,
            [{ commandId: `cmd-${command.deviceId}` }],
          ]),
        ),
        failed: new Map(),
      };
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.issueCommands.sendRound(
    [{ d1: {} }, { d2: {} }],
    contextOf({
      step: 'issueCommands',
      options: commandOptions('reboot'),
    }),
  );
  assert.deepEqual(reader.calls[0].commands, [
    { deviceId: 'd1', commandType: 'REBOOT' },
    { deviceId: 'd2', commandType: 'REBOOT' },
  ]);
  assert.deepEqual(arrays.success, []);
  assert.deepEqual(arrays.failure, []);
  assert.deepEqual(arrays.issued, [issueEntry('d1'), issueEntry('d2')]);
});

test('issueCommands takes the 30-day window for Wipe user data and Powerwash', async () => {
  const reader = readerOf({
    issueDeviceCommands: (commands) => ({
      succeeded: new Map(
        commands.map((command) => [command.deviceId, [{ commandId: 'cmd-1' }]]),
      ),
      failed: new Map(),
    }),
  });
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  for (const action of ['wipe-users', 'powerwash']) {
    const arrays = await command.handlers.issueCommands.sendRound(
      [{ d1: {} }],
      contextOf({ step: 'issueCommands', options: commandOptions(action) }),
    );
    assert.equal(
      arrays.issued[0].d1.pollDeadlineAt,
      '2027-01-11T10:00:00.000Z',
      action,
    );
  }
});

test('issueCommands fails a refused command with its code', async () => {
  const reader = readerOf({
    issueDeviceCommands: () => ({
      succeeded: new Map(),
      failed: new Map([
        [
          'd1',
          {
            kind: 'not-found',
            status: 404,
            reason: null,
            attempts: { quota: 0, transient: 0 },
          },
        ],
      ]),
    }),
  });
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.issueCommands.sendRound(
    [{ d1: {} }],
    contextOf({ step: 'issueCommands', options: commandOptions() }),
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.issued, undefined);
  assert.equal(arrays.failure[0].d1.error, 'not-found');
  assert.equal(arrays.failure[0].d1.googleStatus, 404);
});

test('issueCommands sends nothing through a replaced connection', async () => {
  const reader = readerOf();
  const database = databaseOf([
    [
      'cc.read_job_step_connection',
      async () => [{ result: { outcome: 'connection-changed' } }],
    ],
  ]);
  const { dependencies } = dependenciesOf({ reader, database });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.issueCommands.sendRound(
    [{ d1: {} }],
    contextOf({ step: 'issueCommands', options: commandOptions() }),
  );
  assert.equal(reader.calls.length, 0);
  assert.equal(arrays.failure[0].d1.error, 'connection-changed');
});

test('R2: a poll keeps the answers that arrived before a Google condition', async () => {
  const reader = readerOf({
    deviceCommands: async (polls, options) => {
      options.onSend([polls[0].deviceId]);
      options.onResponse({
        id: polls[0].deviceId,
        outcome: {
          kind: 'success',
          page: commandObservation({
            commandId: polls[0].commandId,
            state: 'EXECUTED_BY_CLIENT',
            result: 'SUCCESS',
            executedAt: stamp.toISOString(),
          }),
        },
      });
      options.onSend([polls[1].deviceId]);
      throw new BatchServiceError(
        'malformed-response',
        'The multipart answer is malformed.',
      );
    },
  });
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: [issuedEntry('d1'), issuedEntry('d2')],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  // The answer that arrived before the condition stays, and the unanswered item waits a round.
  assert.deepEqual(
    arrays.success.map((entry) => Object.keys(entry)[0]),
    ['d1'],
  );
  assert.deepEqual(
    arrays.issued.map((entry) => Object.keys(entry)[0]),
    ['d2'],
  );
});

test('G2: pollCommands never issues a command', async () => {
  const reader = commandReader(() =>
    commandObservation({ state: 'ACKED_BY_CLIENT' }),
  );
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    { success: [], failure: [], issued: [issuedEntry('d1')] },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  assert.equal(
    reader.calls.filter((call) => call.name === 'issueDeviceCommands').length,
    0,
  );
  assert.equal(arrays.issued.length, 1);
});

test('G3: a poll round reads only the due issued items', async () => {
  const reader = commandReader(() => commandObservation());
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: [
        issuedEntry('due', { pollAfter: '2026-12-12T09:59:00.000Z' }),
        issuedEntry('later', { pollAfter: '2026-12-12T10:05:00.000Z' }),
      ],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  assert.deepEqual(
    reader.calls[0].polls.map((poll) => poll.deviceId),
    ['due'],
  );
  assert.deepEqual(
    arrays.issued.map((entry) => Object.keys(entry)[0]),
    ['due', 'later'],
  );
});

test('G6: a cancel request leaves an issued command to its polls', async () => {
  const reader = commandReader(() =>
    commandObservation({ state: 'ACKED_BY_CLIENT' }),
  );
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [{ d0: { error: 'cancelled' } }],
      issued: [issuedEntry('d1')],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  // The unsent device is cancelled, and Google still holds the command of the issued one.
  assert.deepEqual(
    reader.calls[0].polls.map((poll) => poll.deviceId),
    ['d1'],
  );
  assert.equal(arrays.issued.length, 1);
  assert.equal(arrays.failure[0].d0.error, 'cancelled');
});

test('G3: a poll round reads at most 250 items', async () => {
  const reader = commandReader((poll) =>
    commandObservation({
      commandId: poll.commandId,
      state: 'EXECUTED_BY_CLIENT',
      result: 'SUCCESS',
    }),
  );
  const database = databaseOf([
    [
      'cc.read_job_step_connection',
      async () => [{ result: { ...readyConnection, googleBatchLimit: 250 } }],
    ],
  ]);
  const { dependencies } = dependenciesOf({ reader, database });
  const command = commandOf(deviceJobTypes(dependencies));
  const issued = Array.from({ length: 260 }, (_, index) =>
    issuedEntry(`d${index}`),
  );
  const arrays = await command.handlers.pollCommands.poll(
    { success: [], failure: [], issued },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  assert.equal(reader.calls[0].polls.length, 250);
  assert.equal(arrays.success.length, 250);
  assert.equal(arrays.issued.length, 10);
});

test('G4: a past-deadline item settles expired without a GET', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: [
        issuedEntry('d1', {
          pollDeadlineAt: '2026-12-12T09:59:00.000Z',
        }),
      ],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 2 },
  );
  assert.equal(reader.calls.length, 0);
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure[0].d1.error, 'expired');
  assert.equal(arrays.issued, undefined);
});

test('pollCommands settles an executed command as a success', async () => {
  const reader = commandReader(() =>
    commandObservation({
      state: 'EXECUTED_BY_CLIENT',
      result: 'SUCCESS',
      executedAt: '2026-12-12T09:59:30.000Z',
    }),
  );
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: [issuedEntry('d1', { pollCount: 3 })],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 3 },
  );
  assert.equal(arrays.issued, undefined);
  assert.deepEqual(arrays.success, [
    {
      d1: {
        commandId: 'cmd-d1',
        commandState: 'pending-delivery',
        googleStatus: 200,
        googleReason: null,
        observedAt: stamp.toISOString(),
        commandExpiresAt: null,
        commandExecutedAt: '2026-12-12T09:59:30.000Z',
      },
    },
  ]);
});

test('pollCommands settles a failed, expired, and cancelled command with its code', async () => {
  const answers = {
    d1: commandObservation({
      state: 'EXECUTED_BY_CLIENT',
      result: 'FAILURE',
      errorMessage: 'boom',
    }),
    d2: commandObservation({ state: 'EXPIRED' }),
    d3: commandObservation({ state: 'CANCELLED' }),
  };
  const reader = commandReader((poll) => answers[poll.deviceId]);
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: ['d1', 'd2', 'd3'].map((id) => issuedEntry(id)),
    },
    { ...contextOf({ step: 'pollCommands' }), round: 1 },
  );
  assert.deepEqual(
    arrays.failure.map((entry) => [
      Object.keys(entry)[0],
      Object.values(entry)[0].error,
    ]),
    [
      ['d1', 'command-failed'],
      ['d2', 'expired'],
      ['d3', 'command-cancelled'],
    ],
  );
});

test('pollCommands keeps a transient failure issued with its next wait', async () => {
  const reader = commandReader(() => ({
    kind: 'quota',
    status: 429,
    reason: null,
    attempts: { quota: 3, transient: 0 },
  }));
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    { success: [], failure: [], issued: [issuedEntry('d1')] },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  assert.deepEqual(arrays.failure, []);
  assert.equal(arrays.issued.length, 1);
  assert.equal(arrays.issued[0].d1.pollCount, 1);
  // The count 1 delay of the schedule is 15 s, so the next poll lands at the pinned clock plus 15.
  assert.equal(arrays.issued[0].d1.pollAfter, '2026-12-12T10:00:15.000Z');
});

test('R3: a deadline that elapses during the GET settles in the same poll', async () => {
  let clock = 0;
  const now = () => new Date(stamp.getTime() + (clock++ === 0 ? 0 : 3_600_000));
  const reader = commandReader(() => commandObservation({ state: 'PENDING' }));
  const { dependencies } = dependenciesOf({ reader, now });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    {
      success: [],
      failure: [],
      issued: [
        issuedEntry('d1', {
          pollDeadlineAt: new Date(stamp.getTime() + 1_800_000).toISOString(),
        }),
      ],
    },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  // The item was due when the round started and past its deadline when the GET answered.
  assert.equal(reader.calls[0].polls.length, 1);
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure[0].d1.error, 'expired');
  assert.equal(arrays.issued, undefined);
});

test('pollCommands stores the first expiry and moves the deadline by one day', async () => {
  const expiresAt = '2026-12-12T10:00:30.000Z';
  const reader = commandReader(() => commandObservation({ expiresAt }));
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const arrays = await command.handlers.pollCommands.poll(
    { success: [], failure: [], issued: [issuedEntry('d1')] },
    { ...contextOf({ step: 'pollCommands' }), round: 0 },
  );
  assert.equal(arrays.issued[0].d1.commandExpiresAt, expiresAt);
  assert.equal(arrays.issued[0].d1.pollDeadlineAt, '2026-12-13T10:00:30.000Z');
  // The 15 s delay is earlier than the expiry poll at 10:01:30, so the delay stays.
  assert.equal(arrays.issued[0].d1.pollAfter, '2026-12-12T10:00:15.000Z');
});

test('OU access: the device family item actions name the entity, each permission, and a move destination', () => {
  const { dependencies } = dependenciesOf();
  const [update, status, command] = deviceJobTypes(dependencies);
  assert.equal(typeof update.itemActions, 'function');
  assert.deepEqual(
    update.itemActions(
      {
        d1: { orgUnitPath: { before: '/Schools/A', requested: '/Schools/B' } },
      },
      {},
    ),
    {
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write'],
      destination: '/Schools/B',
    },
  );
  assert.deepEqual(
    update.itemActions(
      { d1: { notes: { before: null, requested: 'New note' } } },
      {},
    ),
    { entity: 'device', actions: ['devices:bulk-actions', 'devices:write'] },
  );
  const statusActions = [
    ['disable', 'devices:status'],
    ['reenable', 'devices:status'],
    ['deprovision', 'devices:deprovision'],
  ];
  for (const [action, permission] of statusActions) {
    assert.deepEqual(
      status.itemActions({ d1: { status: { before: 'ACTIVE' } } }, { action }),
      {
        entity: 'device',
        actions: ['devices:bulk-actions', permission],
      },
      action,
    );
  }
  const commandActions = [
    ['reboot', 'devices:commands'],
    ['wipe-users', 'devices:wipe'],
    ['powerwash', 'devices:wipe'],
  ];
  for (const [action, permission] of commandActions) {
    assert.deepEqual(
      command.itemActions({ d1: {} }, { action }),
      {
        entity: 'device',
        actions: ['devices:bulk-actions', permission],
      },
      action,
    );
  }
  assert.throws(() =>
    status.itemActions({ d1: {} }, { action: 'not-an-action' }),
  );
  assert.throws(() =>
    command.itemActions({ d1: {} }, { action: 'not-an-action' }),
  );
});

test('OU access: the update handler settles a stopped round without a request', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const [update] = deviceJobTypes(dependencies);
  const skipped = await update.handlers.updateApiData.sendRound(
    updateItems,
    contextOf({ cancelRequested: true, stop: 'permission-changed' }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(skipped, {
    success: [],
    failure: [
      { d1: { error: 'skipped', reason: 'permission-changed' } },
      { d2: { error: 'skipped', reason: 'permission-changed' } },
    ],
  });
  const journal = {
    async read() {
      return {
        sent: new Set(['d1']),
        sentByAttempt: new Set(['d1']),
        answers: new Map([
          ['d2', { notes: 'New note', observedAt: stamp.toISOString() }],
        ]),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const settled = await update.handlers.updateApiData.sendRound(
    updateItems,
    contextOf({ cancelRequested: true, stop: 'permission-changed', journal }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(settled.success, [
    { d2: { notes: 'New note', observedAt: stamp.toISOString() } },
  ]);
  assert.equal(settled.failure.length, 1);
  assert.equal(settled.failure[0].d1.error, 'unknown');
});

test('OU access: the status handler settles a stopped round without a request', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const [, status] = deviceJobTypes(dependencies);
  const items = [
    { d1: { status: { before: 'ACTIVE' } } },
    { d2: { status: { before: 'ACTIVE' } } },
  ];
  const skipped = await status.handlers.updateApiData.sendRound(
    items,
    contextOf({
      step: 'updateApiData',
      options: { action: 'disable', roundSize: 250 },
      cancelRequested: true,
      stop: 'permission-changed',
    }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(skipped, {
    success: [],
    failure: [
      { d1: { error: 'skipped', reason: 'permission-changed' } },
      { d2: { error: 'skipped', reason: 'permission-changed' } },
    ],
  });
  const journal = {
    async read() {
      return {
        sent: new Set(['d1']),
        sentByAttempt: new Set(['d1']),
        answers: new Map([
          ['d2', { status: 'DISABLED', observedAt: stamp.toISOString() }],
        ]),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const settled = await status.handlers.updateApiData.sendRound(
    items,
    contextOf({
      step: 'updateApiData',
      options: { action: 'disable', roundSize: 250 },
      cancelRequested: true,
      stop: 'permission-changed',
      journal,
    }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(settled.success, [
    { d2: { status: 'DISABLED', observedAt: stamp.toISOString() } },
  ]);
  assert.equal(settled.failure[0].d1.error, 'unknown');
});

test('OU access: the command handler settles a stopped round without a request', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const command = commandOf(deviceJobTypes(dependencies));
  const skipped = await command.handlers.issueCommands.sendRound(
    [{ d1: {} }, { d2: {} }],
    contextOf({
      step: 'issueCommands',
      options: commandOptions('reboot'),
      cancelRequested: true,
      stop: 'permission-changed',
    }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(skipped.success, []);
  assert.deepEqual(skipped.failure, [
    { d1: { error: 'skipped', reason: 'permission-changed' } },
    { d2: { error: 'skipped', reason: 'permission-changed' } },
  ]);
  const journal = {
    async read() {
      return {
        sent: new Set(['d1']),
        sentByAttempt: new Set(['d1']),
        answers: new Map([['d2', issueEntry('d2').d2]]),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const settled = await command.handlers.issueCommands.sendRound(
    [{ d1: {} }, { d2: {} }, { d3: {} }],
    contextOf({
      step: 'issueCommands',
      options: commandOptions('reboot'),
      cancelRequested: true,
      stop: 'permission-changed',
      journal,
    }),
  );
  assert.deepEqual(reader.calls, []);
  assert.deepEqual(settled.issued, [issueEntry('d2')]);
  assert.deepEqual(settled.failure, [
    { d1: { error: 'ambiguous' } },
    { d3: { error: 'skipped', reason: 'permission-changed' } },
  ]);
});
