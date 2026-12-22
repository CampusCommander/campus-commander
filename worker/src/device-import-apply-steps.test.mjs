import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JOB_RESULT_FILE_LIMITS } from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  resultsPath,
} from '@campus/job-files';
import {
  DEVICE_IMPORT_APPLY_TYPE,
  importApplyJobType,
} from './device-import-apply-steps.ts';
import { READ_BACK_WAIT_MS } from './device-job-types.ts';
import { JobStepFrame } from './job-steps.ts';

/**
 * The three handlers of the import apply type on a fake database, reader, and publication cache
 * (slice 9c, design sections 4.6, 5.3, 5.5, 5.6, 6.2, 7.2), and registered-frame runs of the
 * production `JobStepFrame`.
 *
 * G1  the field call completes before the first status call starts
 * G3  one status call per action and reason, in the fixed action order
 * G4  `verifyApiData` waits once per batch and reads only the `unknown` parts
 * G7  `updateEntityCache` applies the verified successes and the `applied` values of failures
 * G14 a registered frame leaves a partial-only CHG execution completed-with-errors
 * G22 one device with one failed part ends completed-with-errors, not failed
 * R1  a frame-cancelled entry keeps its part disposition, completed siblings verify, and cache
 *     applies them without resending the cancelled item (review round 1)
 * R2  per-part observation times survive merging, verification, and cache projection
 * R4  every failed part keeps its Google evidence through both merger callers
 * R5  every composite failure entry fits the admitted per-item result charge
 */

let frameLocation;
before(async () => {
  frameLocation = await mkdtemp(join(tmpdir(), 'cc-import-apply-'));
});
after(async () => {
  if (frameLocation) await rm(frameLocation, { recursive: true, force: true });
});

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
      d1: {
        notes: 'new',
        status: 'DISABLED',
        observedAt,
        partObservedAt: { fields: observedAt, status: observedAt },
      },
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
    {
      d1: {
        notes: 'new',
        status: 'DISABLED',
        observedAt,
        partObservedAt: { fields: observedAt, status: observedAt },
      },
    },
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

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

test('R2: per-part observation times survive merging, verification, and cache projection', async () => {
  const t1 = '2026-12-12T10:00:00.000Z';
  const t3 = '2026-12-12T10:00:02.000Z';
  const t5 = '2026-12-12T10:00:05.000Z';
  const item = {
    d1: {
      notes: { before: 'old', requested: 'new' },
      status: { before: 'ACTIVE', action: 'disable', reason: null },
    },
  };
  const times = [new Date(t1), new Date(t3)];
  let tick = 0;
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
      answers: [statusResult('d1')],
      parts: [],
    }),
  });
  const { dependencies } = dependenciesOf({
    reader,
    now: () => times[Math.min(tick++, times.length - 1)],
  });
  const definition = importApplyJobType(dependencies);
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item],
    contextOf(),
  );
  assert.deepEqual(arrays.success, [
    {
      d1: {
        notes: 'new',
        status: 'DISABLED',
        observedAt: t3,
        partObservedAt: { fields: t1, status: t3 },
      },
    },
  ]);

  // Cache projection: one element per part, each with the time of its own response.
  const projected = [];
  const cacheDatabase = databaseOf([
    [
      'cc.apply_device_job_values',
      async (values) => {
        const entities = JSON.parse(values[3]);
        projected.push(...entities);
        return [{ result: { applied: entities.length, publication: null } }];
      },
    ],
  ]);
  const cacheDeps = dependenciesOf({ database: cacheDatabase }).dependencies;
  const cacheDefinition = importApplyJobType(cacheDeps);
  const verified = { success: arrays.success, failure: [] };
  const cached = await cacheDefinition.handlers.updateEntityCache.apply(
    arrays.success,
    contextOf({
      step: 'updateEntityCache',
      async result() {
        return verified;
      },
    }),
  );
  assert.deepEqual(cached, { success: arrays.success, failure: [] });
  assert.deepEqual(projected, [
    { deviceId: 'd1', observedAt: t1, values: { notes: 'new' } },
    { deviceId: 'd1', observedAt: t3, values: { status: 'DISABLED' } },
  ]);

  // Verification rebuild: rebuild a stored failure entry whose status part succeeded at t3 and
  // whose fields part read back at t5. Each part keeps its own time.
  const verifyReader = readerOf({
    deviceStates: (ids) =>
      ids.map((deviceId) => ({
        deviceId,
        status: 'found',
        device: observation({ deviceId, notes: 'new' }),
      })),
  });
  const verifyDeps = dependenciesOf({
    reader: verifyReader,
    now: () => new Date(t5),
  }).dependencies;
  const verifyDefinition = importApplyJobType(verifyDeps);
  const rebuilt = await verifyDefinition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          d1: {
            error: 'unknown',
            googleStatus: null,
            googleReason: 'ETIMEDOUT',
            parts: { fields: 'unknown', status: 'succeeded' },
            applied: { status: 'DISABLED' },
            observedAt: t3,
          },
        },
      ],
    },
    [item],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(rebuilt.success, [
    {
      d1: {
        notes: 'new',
        status: 'DISABLED',
        observedAt: t5,
        partObservedAt: { fields: t5, status: t3 },
      },
    },
  ]);
  assert.deepEqual(rebuilt.failure, []);
});

test('R4: every failed part keeps its Google evidence through both merger callers', async () => {
  const item = {
    d1: {
      notes: { before: 'old', requested: 'new' },
      status: { before: 'ACTIVE', action: 'disable', reason: null },
    },
  };
  // Merger caller one: the update round. Fields return unknown with ETIMEDOUT; status returns a
  // definite refusal with a Google reason. The top-level fields name fields; the status evidence
  // stays under partEvidence.
  const bothReader = readerOf({
    patchDevices: () => ({
      succeeded: new Map(),
      failed: new Map([
        [
          'd1',
          {
            kind: 'transient',
            status: 504,
            reason: 'ETIMEDOUT',
            attempts: { quota: 0, transient: 1 },
            body: null,
          },
        ],
      ]),
    }),
    changeDeviceStatus: () => ({
      answers: [
        statusResult('d1', 'failed', {
          reason: 'invalid',
          googleReason: 'status-policy-reason',
        }),
      ],
      parts: [],
    }),
  });
  const updated = await importApplyJobType(
    dependenciesOf({ reader: bothReader }).dependencies,
  ).handlers.updateApiData.sendRound([item], contextOf());
  assert.deepEqual(updated.failure, [
    {
      d1: {
        error: 'unknown',
        googleStatus: 504,
        googleReason: 'ETIMEDOUT',
        parts: { fields: 'unknown', status: 'invalid' },
        partEvidence: {
          status: { googleStatus: null, googleReason: 'status-policy-reason' },
        },
      },
    },
  ]);

  // Merger caller two: verification resolves the unknown fields part. The remaining failed status
  // part keeps its Google reason.
  const t5 = '2026-12-12T10:00:05.000Z';
  const resolved = await importApplyJobType(
    dependenciesOf({
      reader: readerOf({
        deviceStates: (ids) =>
          ids.map((deviceId) => ({
            deviceId,
            status: 'found',
            device: observation({ deviceId, notes: 'new' }),
          })),
      }),
      now: () => new Date(t5),
    }).dependencies,
  ).handlers.verifyApiData.verify(
    updated,
    [item],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(resolved.success, []);
  assert.deepEqual(resolved.failure, [
    {
      d1: {
        error: 'invalid',
        googleStatus: null,
        googleReason: 'status-policy-reason',
        parts: { fields: 'succeeded', status: 'invalid' },
        applied: { notes: 'new' },
        observedAt: t5,
      },
    },
  ]);

  // The other reconstruction branch: fields fail definitely with their Google reason and the
  // status part is unknown. The read-back resolves the status part; the field evidence stays.
  const reverseReader = readerOf({
    patchDevices: () => ({
      succeeded: new Map(),
      failed: new Map([
        [
          'd1',
          {
            kind: 'rejected',
            status: 403,
            reason: 'field-policy-reason',
            attempts: { quota: 0, transient: 0 },
            body: null,
          },
        ],
      ]),
    }),
    changeDeviceStatus: () => ({
      answers: [statusResult('d1', 'unknown')],
      parts: [],
    }),
    deviceStates: (ids) =>
      ids.map((deviceId) => ({
        deviceId,
        status: 'found',
        device: observation({ deviceId, status: 'DISABLED' }),
      })),
  });
  const reverseUpdated = await importApplyJobType(
    dependenciesOf({ reader: reverseReader }).dependencies,
  ).handlers.updateApiData.sendRound([item], contextOf());
  assert.deepEqual(reverseUpdated.failure, [
    {
      d1: {
        error: 'field-policy-reason',
        googleStatus: 403,
        googleReason: 'field-policy-reason',
        parts: { fields: 'field-policy-reason', status: 'unknown' },
        partEvidence: {
          status: { googleStatus: null, googleReason: null },
        },
      },
    },
  ]);
  const reverseResolved = await importApplyJobType(
    dependenciesOf({
      reader: reverseReader,
      now: () => new Date(t5),
    }).dependencies,
  ).handlers.verifyApiData.verify(
    reverseUpdated,
    [item],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(reverseResolved.success, []);
  assert.deepEqual(reverseResolved.failure, [
    {
      d1: {
        error: 'field-policy-reason',
        googleStatus: 403,
        googleReason: 'field-policy-reason',
        parts: { fields: 'field-policy-reason', status: 'succeeded' },
        applied: { status: 'DISABLED' },
        observedAt: t5,
      },
    },
  ]);
});

test('R5: every complete composite failure entry fits the admitted per-item charge', async () => {
  const fieldMax = `${'\u0001'.repeat(170)}aaaa`;
  const statusCodeMax = `${'\u0002'.repeat(170)}bbbb`;
  const statusReasonMax = `${'\u0003'.repeat(170)}cccc`;
  const item = {
    d1: {
      notes: { before: null, requested: 'x' },
      status: { before: 'ACTIVE', action: 'disable', reason: null },
    },
  };
  const charge =
    JOB_RESULT_FILE_LIMITS.envelopeBytes +
    jsonBytes(item) +
    JOB_RESULT_FILE_LIMITS.successMetadataBytes +
    JOB_RESULT_FILE_LIMITS.failureEntryBytes;
  assert.equal(jsonBytes(fieldMax) - 2, 1024);
  const expectBound = (value) =>
    assert.ok(jsonBytes(value) - 2 <= 512, `${jsonBytes(value) - 2} bytes`);
  const send = async (fieldsFailed, statusFailed) => {
    const reader = readerOf({
      patchDevices: () => ({
        succeeded: fieldsFailed
          ? new Map()
          : new Map([
              [
                'd1',
                [
                  observation({
                    deviceId: 'd1',
                    notes: 'x',
                  }),
                ],
              ],
            ]),
        failed: fieldsFailed
          ? new Map([
              [
                'd1',
                {
                  kind: 'rejected',
                  status: 400,
                  reason: fieldMax,
                  attempts: { quota: 0, transient: 0 },
                  body: null,
                },
              ],
            ])
          : new Map(),
      }),
      changeDeviceStatus: () => ({
        answers: [
          statusFailed
            ? statusResult('d1', 'failed', {
                reason: statusCodeMax,
                googleReason: statusReasonMax,
              })
            : statusResult('d1'),
        ],
        parts: [],
      }),
    });
    const arrays = await importApplyJobType(
      dependenciesOf({ reader }).dependencies,
    ).handlers.updateApiData.sendRound([item], contextOf());
    assert.equal(arrays.failure.length, 1);
    const entry = arrays.failure[0];
    assert.ok(
      jsonBytes(entry) <= charge,
      `entry ${jsonBytes(entry)} bytes exceeds charge ${charge}`,
    );
    return entry.d1;
  };

  const bothFailed = await send(true, true);
  assert.ok(bothFailed.parts.fields.startsWith('\u0001'));
  assert.ok(bothFailed.parts.status.startsWith('\u0002'));
  assert.ok(bothFailed.partEvidence.status.googleReason.startsWith('\u0003'));
  expectBound(bothFailed.error);
  expectBound(bothFailed.googleReason);
  expectBound(bothFailed.parts.fields);
  expectBound(bothFailed.parts.status);
  expectBound(bothFailed.partEvidence.status.googleReason);

  const fieldsSucceeded = await send(false, true);
  expectBound(fieldsSucceeded.error);
  expectBound(fieldsSucceeded.googleReason);
  expectBound(fieldsSucceeded.parts.status);
  assert.deepEqual(fieldsSucceeded.applied, { notes: 'x' });

  const fieldsFailed = await send(true, false);
  expectBound(fieldsFailed.error);
  expectBound(fieldsFailed.googleReason);
  expectBound(fieldsFailed.parts.fields);
  assert.deepEqual(fieldsFailed.applied, { status: 'DISABLED' });
});

const terminalExecution = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);
const terminalStep = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);
const terminalBatch = new Set(['succeeded', 'failed', 'cancelled']);

function frameDatabase(rows, hooks = {}) {
  const calls = [];
  const jobs = new Map(rows.map((row) => [row.jobId, row]));
  const executions = new Map();
  const kestraIds = new Map();
  let numbers = 0;
  let writes = 0;
  let inTransaction = false;

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customer, id) => {
    const execution = executions.get(id);
    if (!execution || customer !== execution.customerId) throw refuse();
    return execution;
  };
  const batchOf = (execution, stepName, batch) =>
    [...execution.batches.values()].find(
      (entry) => entry.step === stepName && entry.batch === batch,
    );
  const stepOf = (execution, stepName) =>
    execution.steps.find((entry) => entry.name === stepName);

  const run = (name, values) => {
    switch (name) {
      case 'begin_job_execution': {
        const [customerId, jobId, , kestraExecutionId, steps] = values;
        const existing = kestraIds.get(kestraExecutionId);
        if (existing)
          return {
            executionId: existing.executionId,
            number: existing.number,
            folderPath: existing.folderPath,
            publication: null,
          };
        if (customerId !== jobs.get(jobId)?.customerId) throw refuse();
        numbers += 1;
        const id = randomUUID();
        const execution = {
          executionId: id,
          jobId,
          customerId,
          number: numbers,
          folderPath: `${jobId}/${id}`,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
            attempt: null,
            releasedAttempt: null,
          })),
          batches: new Map(),
        };
        executions.set(id, execution);
        kestraIds.set(kestraExecutionId, execution);
        writes += 1;
        return {
          executionId: id,
          number: execution.number,
          folderPath: execution.folderPath,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const [customerId, id] = values;
        const execution = executionOf(customerId, id);
        return {
          executionId: id,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const [customerId, id, stepName, counts] = values;
        const execution = executionOf(customerId, id);
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        if (step.status === 'running')
          return {
            outcome: 'running',
            statusChanged: false,
            publication: null,
          };
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt = new Date().toISOString();
        }
        step.status = 'running';
        step.batchCount = counts === null ? null : counts.length;
        step.batchesDone = counts === null ? null : 0;
        if (counts !== null)
          counts.forEach((itemCount, batch) =>
            execution.batches.set(`${stepName}:${batch}`, {
              step: stepName,
              batch,
              itemCount,
              status: 'pending',
              attempt: null,
              releasedAttempt: null,
              successCount: 0,
              failureCount: 0,
            }),
          );
        writes += 1;
        return {
          outcome: 'running',
          statusChanged: true,
          publication: { revision: writes },
        };
      }
      case 'claim_job_execution_batch': {
        const [customerId, id, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, id);
        if (terminalExecution.has(execution.status)) throw refuse();
        const step = stepOf(execution, stepName);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        hooks.onClaim?.(values, execution);
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === attempt)
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || attempt < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = attempt;
        } else {
          entry.status = 'running';
          entry.attempt = attempt;
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'begin_job_execution_send': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status)) throw refuse();
        const step = stepOf(execution, stepName);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== attempt)
          return { outcome: 'stale', cancelRequested };
        if (cancelRequested)
          return { outcome: 'cancelled', cancelRequested: true };
        entry.sendStartedAt ??= new Date().toISOString();
        entry.sendCount = (entry.sendCount ?? 0) + 1;
        return {
          outcome: 'started',
          cancelRequested: false,
          sendCount: entry.sendCount,
        };
      }
      case 'recover_job_execution_batch': {
        const [customerId, id, , batch, attempt] = values;
        const execution = executionOf(customerId, id);
        if (terminalExecution.has(execution.status))
          return { outcome: 'ended' };
        const entry = batchOf(execution, values[2], batch);
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === attempt)
          return {
            outcome: entry.releasedAttempt === attempt ? 'recovered' : 'busy',
          };
        return { outcome: 'stale' };
      }
      case 'release_job_execution_batch': {
        const [customerId, id, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, id);
        const entry = batchOf(execution, stepName, batch);
        if (entry && entry.status === 'running' && entry.attempt === attempt)
          entry.releasedAttempt = attempt;
        return { outcome: 'released' };
      }
      case 'finish_job_execution_batch': {
        const [
          customerId,
          id,
          stepName,
          batch,
          attempt,
          status,
          successCount,
          failureCount,
        ] = values;
        const execution = executionOf(customerId, id);
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== attempt)
          return { outcome: 'stale', cancelRequested };
        if (successCount + failureCount > entry.itemCount) throw refuse();
        entry.status = status;
        entry.successCount = successCount;
        entry.failureCount = failureCount;
        stepOf(execution, stepName).batchesDone += 1;
        writes += 1;
        return {
          outcome: status,
          successCount,
          failureCount,
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const [customerId, id, stepName, status] = values;
        const execution = executionOf(customerId, id);
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(status)) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(status));
        if (!legal) throw refuse();
        if (
          status === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = status;
        writes += 1;
        return { outcome: status, publication: { revision: writes } };
      }
      case 'finalize_job_execution': {
        const [customerId, id, status, successCount, failureCount, code] =
          values;
        const execution = executionOf(customerId, id);
        if (terminalExecution.has(execution.status)) {
          if (
            execution.status === status &&
            execution.successCount === successCount &&
            execution.failureCount === failureCount &&
            (execution.failure ?? null) === (code ?? null)
          )
            return { outcome: 'done', publication: null };
          throw refuse();
        }
        if (
          [
            'completed',
            'completed-with-errors',
            'cancelled',
            'needs-review',
          ].includes(status) &&
          execution.steps.some((entry) => !terminalStep.has(entry.status))
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (status === 'completed-with-errors' && failureCount === 0)
          throw refuse();
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return { outcome: 'done', status, publication: { revision: writes } };
      }
      case 'read_job_step_connection':
        return { ...readyConnection, outcome: 'ready' };
      case 'apply_device_job_values': {
        const [customerId, id, , entities] = values;
        executionOf(customerId, id);
        const parsed = JSON.parse(entities);
        hooks.applied?.push(parsed);
        return { applied: parsed.length, publication: null };
      }
      case 'record_entity_jobs': {
        const [customerId, id, rows] = values;
        executionOf(customerId, id);
        const parsed = JSON.parse(rows);
        if (!Array.isArray(parsed) || parsed.length > 1000) throw refuse();
        return parsed.length;
      }
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  return {
    calls,
    database: {
      async query(text, values = []) {
        if (text.includes('SET LOCAL idle_in_transaction_session_timeout')) {
          calls.push({ name: 'idle-deadline-exempt', values, inTransaction });
          return { rows: [] };
        }
        if (text.includes('FROM cc.jobs')) {
          calls.push({ name: 'jobs', values, inTransaction });
          const row = jobs.get(values[0]);
          if (!row || row.customerId !== values[1]) return { rows: [] };
          return {
            rows: [
              {
                jobId: row.jobId,
                customerId: row.customerId,
                displayId: row.displayId ?? 'CHG-001',
                type: row.type,
                configPath: `${row.jobId}/jobConfig.json`,
                batchSize: row.batchSize,
                createdAt: null,
              },
            ],
          };
        }
        if (text.includes('FROM cc.screen_job_batch_scope')) {
          const items = JSON.parse(values[2]);
          calls.push({
            name: 'screen_job_batch_scope',
            values,
            inTransaction,
            items,
          });
          const rows = hooks.screen
            ? hooks.screen(items, values)
            : items.map((item) => ({
                itemId: item.id,
                currentPath: item.entity === null ? null : '/',
                outside: false,
              }));
          return { rows };
        }
        const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
        if (!name) throw new Error(`unexpected query ${text}`);
        calls.push({ name, values, inTransaction });
        return { rows: [{ result: run(name, values) }] };
      },
      async transaction(work) {
        inTransaction = true;
        try {
          return await work(this);
        } finally {
          inTransaction = false;
        }
      },
    },
    executions,
  };
}

async function frameRun({
  items,
  batchSize = items.length,
  roundSize = 1,
  reader,
  hooks = {},
}) {
  const job = randomUUID();
  const customer = 'C0123456';
  const correlation = randomUUID();
  const db = frameDatabase(
    [
      {
        jobId: job,
        customerId: customer,
        type: DEVICE_IMPORT_APPLY_TYPE,
        batchSize,
      },
    ],
    hooks,
  );
  const store = await createJobFileStore({ location: frameLocation });
  const { dependencies } = dependenciesOf({
    database: db.database,
    reader: reader ?? readerOf(),
  });
  const frame = new JobStepFrame({
    database: db.database,
    store,
    types: new Map([
      [DEVICE_IMPORT_APPLY_TYPE, importApplyJobType(dependencies)],
    ]),
    now: () => stamp,
  });
  await store.writeJson(
    `${job}/jobConfig.json`,
    {
      type: DEVICE_IMPORT_APPLY_TYPE,
      jobId: job,
      customerId: customer,
      batchSize,
      correlationId: correlation,
      options: { roundSize },
      data: { devices: items },
    },
    10_000_000,
  );
  const call = (body) =>
    frame.run(
      {
        jobId: job,
        customerId: customer,
        correlationId: correlation,
        ...body,
      },
      AbortSignal.timeout(5_000),
    );
  const started = await call({
    step: 'begin',
    kestraExecutionId: randomUUID(),
  });
  const id = started.executionId;
  const split = await call({ step: 'split', executionId: id });
  return {
    db,
    store,
    job,
    started,
    execution: id,
    split,
    batch: (step, batch = 0, attempt = 0) =>
      call({ step, executionId: id, batch, attempt }),
    finalize: () => call({ step: 'finalize', executionId: id }),
    hooks,
  };
}

test('R1: a frame-cancelled round keeps its entry, verifies completed siblings, and applies only them', async () => {
  const items = [
    { d1: { notes: { before: 'old', requested: 'new' } } },
    { d2: { notes: { before: 'old', requested: 'new' } } },
  ];
  let updateClaims = 0;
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
    deviceStates: () => {
      throw new Error('verifyApiData read back a cancelled or confirmed item.');
    },
  });
  const run = await frameRun({
    items,
    batchSize: 2,
    roundSize: 1,
    reader,
    hooks: {
      applied: [],
      onClaim(values, execution) {
        if (values[2] !== 'updateApiData') return;
        updateClaims += 1;
        if (updateClaims === 3) execution.cancelRequested = true;
      },
    },
  });
  assert.deepEqual(run.split, {
    batches: [0],
    steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 1,
  });
  const updateFile = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'updateApiData', 0),
    10_000_000,
  );
  assert.deepEqual(updateFile.success, [{ d1: { notes: 'new', observedAt } }]);
  assert.deepEqual(updateFile.failure, [{ d2: { error: 'cancelled' } }]);

  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(
    reader.calls.filter((call) => call.name === 'patchDevices').length,
    1,
  );
  assert.equal(
    reader.calls.filter((call) => call.name === 'deviceStates').length,
    0,
  );
  const verifyFile = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    10_000_000,
  );
  assert.deepEqual(verifyFile.success, [{ d1: { notes: 'new', observedAt } }]);
  assert.deepEqual(verifyFile.failure, [
    {
      d2: {
        error: 'cancelled',
        googleStatus: null,
        googleReason: null,
        parts: { fields: 'cancelled' },
      },
    },
  ]);

  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(run.hooks.applied, [
    [{ deviceId: 'd1', observedAt, values: { notes: 'new' } }],
  ]);
  assert.deepEqual(await run.finalize(), {
    status: 'cancelled',
    successCount: 1,
    failureCount: 1,
  });
  const results = await run.store.readJson(
    resultsPath(run.job, run.execution),
    10_000_000,
  );
  assert.equal(results.status, 'cancelled');
});

test('R3: a gate read fault keeps the field answer and recovers the status part after a cancelled retry', async () => {
  // Review round 3 R3. Import apply inherits the device handler journal. The field call answered
  // before the status send admission failed. After the cancellation the retry must keep the
  // field part, keep the unresolved status send unknown, and read the status back in verify.
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  const reader = readerOf({
    patchDevices: async (writes, options) => {
      await options?.onSend?.(writes.map((write) => write.deviceId));
      const page = observation({ deviceId: 'd1', notes: 'new' });
      await options?.onResponse?.({
        id: 'd1',
        request: { id: 'd1' },
        attempts: { quota: 0, transient: 0 },
        status: 200,
        outcome: { kind: 'success', page },
      });
      return { succeeded: new Map([['d1', [page]]]), failed: new Map() };
    },
    changeDeviceStatus: async (changes, options) => {
      const part = {
        id: 'status-1',
        action: changes[0].action,
        deviceIds: changes.map((change) => change.deviceId),
      };
      await options?.onSend?.([part]);
      return { answers: [], parts: [part] };
    },
    deviceStates: (ids) =>
      ids.map((id) => ({
        deviceId: id,
        status: 'found',
        device: observation({ deviceId: id, status: 'DISABLED' }),
      })),
  });
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    reader,
    hooks: { applied: [] },
  });
  const originalQuery = run.db.database.query.bind(run.db.database);
  let admissions = 0;
  run.db.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  await assert.rejects(run.batch('updateApiData'), (error) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'job-step-unavailable');
    return true;
  });
  assert.equal(admissions, 2, 'the status part failed before admission');
  run.db.executions.get(run.execution).cancelRequested = true;
  run.db.database.query = originalQuery;
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(
    reader.calls.filter((call) => call.name === 'patchDevices').length,
    1,
    'the cancelled retry sent no second field call',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'updateApiData', 0),
    10_000_000,
  );
  assert.equal(written.success.length, 0);
  assert.equal(written.failure.length, 1);
  const failed = written.failure[0].d1;
  assert.equal(failed.error, 'unknown');
  assert.deepEqual(failed.parts, { fields: 'succeeded', status: 'unknown' });
  assert.deepEqual(failed.applied, { notes: 'new' });

  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    reader.calls
      .filter((call) => call.name === 'deviceStates')
      .map((call) => call.ids),
    [['d1']],
    'verification read back only the unresolved status part',
  );
  const verified = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    10_000_000,
  );
  assert.equal(verified.success[0].d1.notes, 'new');
  assert.equal(verified.success[0].d1.status, 'DISABLED');

  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(run.hooks.applied.length, 1);
  const applied = Object.assign(
    {},
    ...run.hooks.applied[0].map((item) => item.values),
  );
  assert.equal(applied.notes, 'new');
  assert.equal(applied.status, 'DISABLED');
  assert.deepEqual(await run.finalize(), {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
});

test('R1: a cancelled higher-attempt retry keeps the field answer and the earlier status send unknown', async () => {
  // Review R1 of t_8fe52097. Attempt 0 answered the field part and journaled the status send
  // before the status admission failed. The cancelled retry runs at attempt 1. The field answer
  // stays, the earlier status send stays unknown instead of cancelled, and verification reads the
  // status back without a second field or status request.
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  let statusCalls = 0;
  const reader = readerOf({
    patchDevices: async (writes, options) => {
      await options?.onSend?.(writes.map((write) => write.deviceId));
      const page = observation({ deviceId: 'd1', notes: 'new' });
      await options?.onResponse?.({
        id: 'd1',
        request: { id: 'd1' },
        attempts: { quota: 0, transient: 0 },
        status: 200,
        outcome: { kind: 'success', page },
      });
      return { succeeded: new Map([['d1', [page]]]), failed: new Map() };
    },
    changeDeviceStatus: async (changes, options) => {
      statusCalls += 1;
      const part = {
        id: 'status-1',
        action: changes[0].action,
        deviceIds: changes.map((change) => change.deviceId),
      };
      await options?.onSend?.([part]);
      return { answers: [], parts: [part] };
    },
    deviceStates: (ids) =>
      ids.map((id) => ({
        deviceId: id,
        status: 'found',
        device: observation({ deviceId: id, status: 'DISABLED' }),
      })),
  });
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    reader,
    hooks: { applied: [] },
  });
  const originalQuery = run.db.database.query.bind(run.db.database);
  let admissions = 0;
  run.db.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  await assert.rejects(run.batch('updateApiData'), (error) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'job-step-unavailable');
    return true;
  });
  assert.equal(admissions, 2, 'the status part failed before admission');
  run.db.executions.get(run.execution).cancelRequested = true;
  run.db.database.query = originalQuery;
  assert.deepEqual(await run.batch('updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(
    reader.calls.filter((call) => call.name === 'patchDevices').length,
    1,
    'the cancelled higher attempt sent no second field call',
  );
  assert.equal(
    statusCalls,
    1,
    'the cancelled higher attempt sent no second status call',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'updateApiData', 0),
    10_000_000,
  );
  assert.equal(written.success.length, 0);
  assert.equal(written.failure.length, 1);
  const failed = written.failure[0].d1;
  assert.equal(failed.error, 'unknown');
  assert.deepEqual(failed.parts, { fields: 'succeeded', status: 'unknown' });
  assert.deepEqual(failed.applied, { notes: 'new' });

  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    reader.calls
      .filter((call) => call.name === 'deviceStates')
      .map((call) => call.ids),
    [['d1']],
    'verification read back only the unresolved status part',
  );
  const verified = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    10_000_000,
  );
  assert.equal(verified.success[0].d1.notes, 'new');
  assert.equal(verified.success[0].d1.status, 'DISABLED');

  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(run.hooks.applied.length, 1);
  const applied = Object.assign(
    {},
    ...run.hooks.applied[0].map((item) => item.values),
  );
  assert.equal(applied.notes, 'new');
  assert.equal(applied.status, 'DISABLED');
  assert.deepEqual(await run.finalize(), {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
});

test('R1: the reconstruction loop keeps a frame-cancelled entry while resolving an unknown sibling', async () => {
  const items = [
    { d1: { notes: { before: 'old', requested: 'new' } } },
    {
      d2: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
    { d3: { notes: { before: 'old', requested: 'new' } } },
  ];
  let updateClaims = 0;
  const reader = readerOf({
    patchDevices: (writes) => ({
      succeeded: new Map(
        writes
          .filter((write) => write.deviceId === 'd1')
          .map((write) => [
            write.deviceId,
            [observation({ deviceId: write.deviceId, notes: 'new' })],
          ]),
      ),
      failed: new Map(
        writes
          .filter((write) => write.deviceId === 'd2')
          .map((write) => [
            write.deviceId,
            {
              kind: 'transient',
              status: 504,
              reason: 'ETIMEDOUT',
              attempts: { quota: 0, transient: 1 },
              body: null,
            },
          ]),
      ),
    }),
    changeDeviceStatus: (changes) => ({
      answers: changes.map((change) => statusResult(change.deviceId)),
      parts: [],
    }),
    deviceStates: (ids) =>
      ids.map((deviceId) => ({
        deviceId,
        status: 'found',
        device: observation({ deviceId, notes: 'new' }),
      })),
  });
  const run = await frameRun({
    items,
    batchSize: 3,
    roundSize: 2,
    reader,
    hooks: {
      applied: [],
      onClaim(values, execution) {
        if (values[2] !== 'updateApiData') return;
        updateClaims += 1;
        if (updateClaims === 3) execution.cancelRequested = true;
      },
    },
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 2,
  });
  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'cancelled',
    successCount: 2,
    failureCount: 1,
  });
  assert.deepEqual(
    reader.calls.filter((call) => call.name === 'deviceStates')[0].ids,
    ['d2'],
  );
  const verifyFile = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    10_000_000,
  );
  assert.deepEqual(verifyFile.success, [
    { d1: { notes: 'new', observedAt } },
    {
      d2: {
        notes: 'new',
        status: 'DISABLED',
        observedAt,
        partObservedAt: { fields: observedAt, status: observedAt },
      },
    },
  ]);
  assert.deepEqual(verifyFile.failure, [
    {
      d3: {
        error: 'cancelled',
        googleStatus: null,
        googleReason: null,
        parts: { fields: 'cancelled' },
      },
    },
  ]);
  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 1,
  });
  assert.deepEqual(run.hooks.applied, [
    [
      { deviceId: 'd1', observedAt, values: { notes: 'new' } },
      { deviceId: 'd2', observedAt, values: { notes: 'new' } },
      { deviceId: 'd2', observedAt, values: { status: 'DISABLED' } },
    ],
  ]);
  assert.deepEqual(await run.finalize(), {
    status: 'cancelled',
    successCount: 2,
    failureCount: 1,
  });
});

test('G14 and G22: a completed frame with one failed part ends completed-with-errors', async () => {
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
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
      answers: [
        statusResult('d1', 'failed', {
          reason: 'invalid',
          googleReason: 'status-policy-reason',
        }),
      ],
      parts: [],
    }),
    deviceStates: () => {
      throw new Error(
        'no part is unknown, so verifyApiData reads nothing back.',
      );
    },
  });
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    reader,
    hooks: { applied: [] },
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(run.hooks.applied, [
    [{ deviceId: 'd1', observedAt, values: { notes: 'new' } }],
  ]);
  assert.deepEqual(await run.finalize(), {
    status: 'completed-with-errors',
    successCount: 0,
    failureCount: 1,
  });
  const results = await run.store.readJson(
    resultsPath(run.job, run.execution),
    10_000_000,
  );
  assert.deepEqual(results.failure, [
    {
      d1: {
        error: 'invalid',
        googleStatus: null,
        googleReason: 'status-policy-reason',
        parts: { fields: 'succeeded', status: 'invalid' },
        applied: { notes: 'new' },
        observedAt,
      },
    },
  ]);
});

test('G22: Unknown precedence stays needs-review when every part is unknown', async () => {
  const items = [
    { d1: { status: { before: 'ACTIVE', action: 'disable', reason: null } } },
  ];
  const reader = readerOf({
    changeDeviceStatus: () => ({
      answers: [statusResult('d1', 'unknown')],
      parts: [],
    }),
    deviceStates: (ids) =>
      ids.map((deviceId) => ({ deviceId, status: 'failed' })),
  });
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    reader,
    hooks: { applied: [] },
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(run.hooks.applied, []);
  assert.deepEqual(await run.finalize(), {
    status: 'needs-review',
    successCount: 0,
    failureCount: 1,
  });
});

test('OU access: the import apply item actions name the entity, the permissions, and a move destination', () => {
  const { dependencies } = dependenciesOf();
  const definition = importApplyJobType(dependencies);
  assert.equal(typeof definition.itemActions, 'function');
  const move = {
    d1: {
      notes: { before: 'old', requested: 'new' },
      orgUnitPath: { before: '/Schools/A', requested: '/Schools/B' },
    },
  };
  assert.deepEqual(definition.itemActions(move, {}), {
    entity: 'device',
    actions: ['devices:bulk-actions', 'devices:write'],
    destination: '/Schools/B',
  });
  assert.deepEqual(
    definition.itemActions(
      {
        d1: {
          notes: { before: 'old', requested: 'new' },
          status: { before: 'ACTIVE', action: 'disable', reason: null },
        },
      },
      {},
    ),
    {
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write', 'devices:status'],
    },
  );
  assert.deepEqual(
    definition.itemActions(
      {
        d1: {
          status: { before: 'ACTIVE', action: 'deprovision', reason },
        },
      },
      {},
    ),
    {
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:deprovision'],
    },
  );
  assert.deepEqual(
    definition.itemActions(
      {
        d1: {
          status: { before: 'DISABLED', action: 'reenable', reason: null },
        },
      },
      {},
    ),
    {
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:status'],
    },
  );
});

test('OU access: a fully skipped import item stays skipped with its reason and the run ends permission-changed', async () => {
  const items = [
    { d1: { status: { before: 'ACTIVE', action: 'disable', reason: null } } },
  ];
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    hooks: {
      applied: [],
      screen: (screenItems) =>
        screenItems.map((item) => ({
          itemId: item.id,
          currentPath: '/Schools/A',
          outside: true,
        })),
    },
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const update = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(update.failure, [
    { d1: { error: 'skipped', reason: 'permission-changed' } },
  ]);
  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const verified = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    1_000_000,
  );
  assert.equal(verified.failure[0].d1.error, 'skipped');
  assert.equal(verified.failure[0].d1.reason, 'permission-changed');
  assert.deepEqual(verified.failure[0].d1.parts, {
    status: 'skipped',
  });
  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(run.hooks.applied, []);
  const finalized = await run.finalize();
  assert.equal(finalized.status, 'completed-with-errors');
  assert.equal(finalized.successCount, 0);
  assert.equal(finalized.failureCount, 1);
  assert.equal(
    run.db.executions.get(run.execution).failure,
    'permission-changed',
  );
});

test('OU access: an import item with one skipped part and one part that ran ends failed with permission-changed and its part codes', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const definition = importApplyJobType(dependencies);
  const journal = {
    async read() {
      return {
        sent: new Set(['fields\u0000d1']),
        sentByAttempt: new Set(),
        answers: new Map([['fields\u0000d1', { notes: 'new', observedAt }]]),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const item = {
    d1: {
      notes: { before: 'old', requested: 'new' },
      status: { before: 'ACTIVE', action: 'disable', reason: null },
    },
  };
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item],
    contextOf({
      cancelRequested: true,
      stop: 'permission-changed',
      journal,
    }),
  );
  assert.equal(
    reader.calls.length,
    0,
    'a stopped round sends no provider request',
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  const entry = arrays.failure[0].d1;
  assert.equal(entry.error, 'permission-changed');
  assert.deepEqual(entry.parts, { fields: 'succeeded', status: 'skipped' });
  assert.deepEqual(entry.applied, { notes: 'new' });
  assert.equal(entry.observedAt, observedAt);
  const verified = await definition.handlers.verifyApiData.verify(
    arrays,
    [item],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(verified.failure, arrays.failure);
});

test('OU access: an import part still unknown after the read-back keeps the item unknown and the run needs review', async () => {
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
      answers: [statusResult('d1', 'unknown')],
      parts: [],
    }),
    deviceStates: (ids) =>
      ids.map((deviceId) => ({ deviceId, status: 'failed' })),
  });
  const items = [
    {
      d1: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  const run = await frameRun({
    items,
    batchSize: 1,
    roundSize: 1,
    reader,
    hooks: { applied: [] },
  });
  assert.deepEqual(await run.batch('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await run.batch('verifyApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const verified = await run.store.readJson(
    batchResultsPath(run.job, run.execution, 'verifyApiData', 0),
    1_000_000,
  );
  assert.equal(verified.failure[0].d1.error, 'unknown');
  assert.deepEqual(verified.failure[0].d1.parts, {
    fields: 'succeeded',
    status: 'unknown',
  });
  assert.deepEqual(await run.batch('updateEntityCache'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(run.hooks.applied.length, 1);
  const finalized = await run.finalize();
  assert.equal(finalized.status, 'needs-review');
  assert.equal(finalized.successCount, 0);
  assert.equal(finalized.failureCount, 1);
});

test('OU access: one sent part of an import item adds its run path and a skipped item adds none', async () => {
  const items = [
    { d1: { notes: { before: 'old', requested: 'new' } } },
    {
      d2: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
    {
      d3: {
        notes: { before: 'old', requested: 'new' },
        status: { before: 'ACTIVE', action: 'disable', reason: null },
      },
    },
  ];
  const paths = {
    d1: '/Schools/North',
    d2: '/Schools/South',
    d3: '/Schools/East',
  };
  const run = await frameRun({
    items,
    batchSize: 3,
    roundSize: 3,
    hooks: {
      applied: [],
      screen: (screenItems) =>
        screenItems.map((item) => ({
          itemId: item.id,
          currentPath: paths[item.id],
          outside: false,
        })),
    },
  });
  await run.store.writeJson(
    batchResultsPath(run.job, run.execution, 'updateApiData', 0),
    {
      success: [{ d1: { notes: 'new', observedAt } }],
      failure: [
        {
          d2: {
            error: 'permission-changed',
            googleStatus: null,
            googleReason: null,
            parts: { fields: 'succeeded', status: 'skipped' },
            applied: { notes: 'new' },
            observedAt,
          },
        },
        { d3: { error: 'skipped', reason: 'permission-changed' } },
      ],
    },
    1_000_000,
  );
  await run.batch('verifyApiData');
  const finishCalls = run.db.calls.filter(
    (call) => call.name === 'finish_job_execution_batch',
  );
  const finish = finishCalls.at(-1).values;
  assert.deepEqual(finish.slice(6, 9), [1, 2, 1]);
  assert.deepEqual(finish[9], ['/Schools/North', '/Schools/South']);
  const screenCalls = run.db.calls.filter(
    (call) => call.name === 'screen_job_batch_scope',
  );
  assert.deepEqual(
    screenCalls.at(-1).items.map((item) => item.id),
    ['d1', 'd2'],
  );
});

test('OU access: a skipped part and an unknown sent part keep the item unknown', async () => {
  const reader = readerOf();
  const { dependencies } = dependenciesOf({ reader });
  const definition = importApplyJobType(dependencies);
  const journal = {
    async read() {
      return {
        sent: new Set(['status\u0000d1']),
        sentByAttempt: new Set(),
        answers: new Map(),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const item = {
    d1: {
      notes: { before: 'old', requested: 'new' },
      status: { before: 'ACTIVE', action: 'disable', reason: null },
    },
  };
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item],
    contextOf({
      cancelRequested: true,
      stop: 'permission-changed',
      journal,
    }),
  );
  assert.equal(
    reader.calls.length,
    0,
    'a stopped round sends no provider request',
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  const entry = arrays.failure[0].d1;
  assert.equal(entry.error, 'unknown');
  assert.deepEqual(entry.parts, { fields: 'skipped', status: 'unknown' });
});
