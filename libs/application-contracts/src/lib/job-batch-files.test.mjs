import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JOB_BATCH_RESULT_MAX_BYTES,
  jobBatchInputFileSchema,
  jobBatchManifestSchema,
  jobBatchResultFileSchema,
} from './job-batch-files.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const CONFIRMER = '33333333-3333-4333-8333-333333333333';
const ARTIFACT = '44444444-4444-4444-8444-444444444444';
const DIGEST = 'a'.repeat(64);

const item = (overrides = {}) => ({
  operationNumber: 1,
  entityId: 'device-1',
  serialNumber: 'SERIAL-1',
  orgUnitPath: '/Schools/A',
  fields: [],
  ...overrides,
});

test('the three file shapes accept the documents of the addendum', () => {
  const manifest = jobBatchManifestSchema.parse({
    schemaVersion: 1,
    jobId: JOB,
    action: 'annotated-location',
    actionVersion: 3,
    changes: [
      { field: 'annotatedUser', mode: 'clear' },
      { field: 'notes', mode: 'replace', value: 'a note' },
      { field: 'orgUnitPath', mode: 'move', value: '/Schools/B' },
    ],
    requester: REQUESTER,
    confirmer: CONFIRMER,
    digest: DIGEST,
    batchSize: 500,
    inputArtifactIds: [ARTIFACT],
  });
  assert.equal(manifest.action, 'annotated-location');

  const input = jobBatchInputFileSchema.parse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 2,
    items: [
      item({
        operationNumber: 1001,
        fields: [
          {
            field: 'annotatedLocation',
            baselineValue: 'old',
            requestedValue: 'new',
          },
          { field: 'notes', baselineValue: null, requestedValue: 'note' },
        ],
      }),
      item({
        operationNumber: 1002,
        fields: [],
        baselineValue: 'ACTIVE',
        requestedValue: 'DISABLED',
      }),
    ],
  });
  assert.equal(input.items.length, 2);

  const result = jobBatchResultFileSchema.parse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 2,
    attemptId: ARTIFACT,
    version: 1,
    sending: ['1001'],
    items: [
      {
        operationNumber: 1001,
        outcome: 'succeeded',
        reason: null,
        googleStatus: 200,
        googleReason: null,
        quotaRetries: 0,
        transientRetries: 1,
        observedAt: new Date().toISOString(),
        verifiedBy: 'write-response',
        fields: [
          { field: 'annotatedLocation', observedValue: 'new' },
          { field: 'notes', observedValue: 'note' },
        ],
      },
      {
        operationNumber: 1002,
        outcome: 'issued',
        quotaRetries: 0,
        transientRetries: 0,
        pollCount: 3,
        fields: [],
        commandId: '1234',
        commandState: 'pending-delivery',
        pollAfter: new Date().toISOString(),
        pollDeadlineAt: new Date().toISOString(),
      },
    ],
  });
  assert.equal(result.version, 1);
  assert.equal(result.items[1].pollCount, 3);
});

test('a field list that leaves the contract order is refused', () => {
  const unordered = jobBatchInputFileSchema.safeParse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    items: [
      item({
        fields: [
          { field: 'notes', baselineValue: null, requestedValue: 'note' },
          {
            field: 'annotatedLocation',
            baselineValue: null,
            requestedValue: 'new',
          },
        ],
      }),
    ],
  });
  assert.equal(unordered.success, false);
  const result = jobBatchResultFileSchema.safeParse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    attemptId: ARTIFACT,
    version: 1,
    sending: [],
    items: [
      {
        operationNumber: 1,
        outcome: 'succeeded',
        quotaRetries: 0,
        transientRetries: 0,
        fields: [
          { field: 'notes', observedValue: 'note' },
          { field: 'annotatedUser', observedValue: 'user' },
        ],
      },
    ],
  });
  assert.equal(result.success, false);
});

test('an update item carries no item-level value', () => {
  const update = jobBatchInputFileSchema.safeParse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    items: [
      item({
        fields: [
          {
            field: 'annotatedLocation',
            baselineValue: null,
            requestedValue: 'new',
          },
        ],
        baselineValue: 'old',
      }),
    ],
  });
  assert.equal(update.success, false);
});

test('the result bound holds one thousand items with their poll counts', () => {
  const items = Array.from({ length: 1_000 }, (_, index) => ({
    operationNumber: index + 1,
    outcome: 'issued',
    reason: null,
    googleStatus: null,
    googleReason: null,
    quotaRetries: 0,
    transientRetries: 0,
    pollCount: 999_999_999,
    observedAt: null,
    verifiedBy: null,
    fields: [],
    commandId: '4100000001',
    commandState: 'pending-delivery',
    commandExpiresAt: null,
    commandExecutedAt: null,
    pollAfter: '2026-12-01T00:00:15.000Z',
    pollDeadlineAt: '2026-12-08T00:00:00.000Z',
  }));
  const file = jobBatchResultFileSchema.parse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    attemptId: ARTIFACT,
    version: 2,
    sending: [],
    items,
  });
  assert.ok(
    Buffer.byteLength(JSON.stringify(file), 'utf8') <
      JOB_BATCH_RESULT_MAX_BYTES,
    'the result bound counts the poll count of every item',
  );
});

test('a manifest requires the sealed digest and the batch inputs', () => {
  for (const overrides of [
    { digest: 'not-a-digest' },
    { inputArtifactIds: [] },
    { action: 'unknown-action' },
  ]) {
    const parsed = jobBatchManifestSchema.safeParse({
      schemaVersion: 1,
      jobId: JOB,
      action: 'annotated-location',
      actionVersion: 3,
      changes: [],
      requester: REQUESTER,
      confirmer: CONFIRMER,
      digest: DIGEST,
      batchSize: 500,
      inputArtifactIds: [ARTIFACT],
      ...overrides,
    });
    assert.equal(parsed.success, false);
  }
});
