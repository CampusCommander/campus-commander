import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import test from 'node:test';
import {
  JOB_BATCH_FILE_LIMITS,
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_BATCH_MANIFEST_PREVIEWS,
  JOB_BATCH_RESULT_MAX_BYTES,
  JOB_RESULT_FILE_LIMITS,
  JOB_RESULT_REASON_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
  boundedResultText,
  jobBatchInputFileSchema,
  jobBatchManifestSchema,
  jobBatchResultFileSchema,
  jobResultsUpperBound,
} from './job-batch-files.ts';
import { DEPROVISION_REASONS, DEVICE_UPDATE_FIELD_ORDER } from './devices.ts';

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

/** One status item of an import batch input file. */
const statusLine = (overrides = {}) =>
  item({
    fields: [],
    baselineValue: 'ACTIVE',
    requestedValue: 'DISABLED',
    statusAction: 'disable',
    ...overrides,
  });

test('an import input file holds field items and the two shapes of status item', () => {
  const parsed = jobBatchInputFileSchema.parse({
    schemaVersion: 1,
    jobId: JOB,
    batch: 0,
    items: [
      item({
        operationNumber: 1,
        fields: [
          {
            field: 'annotatedLocation',
            baselineValue: '/Schools/A',
            requestedValue: '/Schools/B',
          },
        ],
      }),
      statusLine({ operationNumber: 2 }),
      statusLine({
        operationNumber: 3,
        requestedValue: 'DEPROVISIONED',
        statusAction: 'deprovision',
        deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
      }),
    ],
  });
  assert.deepEqual(
    parsed.items.map((entry) => [entry.operationNumber, entry.statusAction]),
    [
      [1, undefined],
      [2, 'disable'],
      [3, 'deprovision'],
    ],
  );
  assert.equal(
    parsed.items[2].deprovisionReason,
    'DEPROVISION_REASON_RETIRING_DEVICE',
  );
});

test('the status keys are refused on a field item and away from a Deprovision item', () => {
  const refused = [
    // A field item carries no status action.
    item({
      fields: [
        {
          field: 'annotatedLocation',
          baselineValue: '/Schools/A',
          requestedValue: '/Schools/B',
        },
      ],
      statusAction: 'disable',
    }),
    // A reason without its Deprovision action.
    statusLine({
      statusAction: undefined,
      deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
    }),
    // A reason on a Disable item.
    statusLine({
      deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
    }),
    // A Deprovision item without its reason.
    statusLine({
      requestedValue: 'DEPROVISIONED',
      statusAction: 'deprovision',
    }),
    // An action that Google does not accept.
    statusLine({ statusAction: 'powerwash' }),
    // A reason that Google does not accept.
    statusLine({
      statusAction: 'deprovision',
      deprovisionReason: 'DEPROVISION_REASON_RETIRED',
    }),
  ];
  for (const entry of refused) {
    const parsed = jobBatchInputFileSchema.safeParse({
      schemaVersion: 1,
      jobId: JOB,
      batch: 0,
      items: [entry],
    });
    assert.equal(parsed.success, false, JSON.stringify(entry));
  }
});

/** One sealed preview of an import job manifest. */
const preview = (overrides = {}) => ({
  previewId: ARTIFACT,
  action: 'disable',
  reason: null,
  digest: DIGEST,
  ...overrides,
});

/** One import-changes manifest. */
const importManifest = (overrides = {}) => ({
  schemaVersion: 1,
  jobId: JOB,
  action: 'import-changes',
  actionVersion: 1,
  changes: [],
  requester: REQUESTER,
  confirmer: CONFIRMER,
  digest: DIGEST,
  batchSize: 500,
  inputArtifactIds: [ARTIFACT],
  previews: [preview()],
  ...overrides,
});

test('an import-changes manifest names up to seven sealed previews and no change list', () => {
  const parsed = jobBatchManifestSchema.parse(
    importManifest({
      previews: [
        preview({ action: 'annotated-location' }),
        preview({
          action: 'deprovision',
          reason: 'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT',
        }),
      ],
    }),
  );
  assert.equal(parsed.action, 'import-changes');
  assert.deepEqual(parsed.changes, []);
  assert.deepEqual(
    parsed.previews?.map((entry) => [entry.action, entry.reason]),
    [
      ['annotated-location', null],
      ['deprovision', 'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT'],
    ],
  );
  assert.equal(
    JOB_BATCH_MANIFEST_PREVIEWS,
    7,
    'the import plan holds one preview for each action and reason',
  );
});

test('the preview list belongs to an import-changes manifest, and the list has bounds', () => {
  const refused = [
    // An import-changes manifest without its previews.
    jobBatchManifestSchema.safeParse(importManifest({ previews: undefined })),
    // An import-changes manifest with a change list.
    jobBatchManifestSchema.safeParse(
      importManifest({
        changes: [{ field: 'notes', mode: 'replace', value: 'a note' }],
      }),
    ),
    // Another action with a preview list.
    jobBatchManifestSchema.safeParse({
      schemaVersion: 1,
      jobId: JOB,
      action: 'disable',
      actionVersion: 1,
      changes: [],
      requester: REQUESTER,
      confirmer: CONFIRMER,
      digest: DIGEST,
      batchSize: 500,
      inputArtifactIds: [ARTIFACT],
      previews: [preview()],
    }),
    // An empty preview list.
    jobBatchManifestSchema.safeParse(importManifest({ previews: [] })),
    // Eight previews.
    jobBatchManifestSchema.safeParse(
      importManifest({
        previews: Array.from({ length: 8 }, (_, index) =>
          preview({ previewId: `${String(index)}${ARTIFACT.slice(1)}` }),
        ),
      }),
    ),
    // A digest that is not 64 hexadecimal characters.
    jobBatchManifestSchema.safeParse(
      importManifest({ previews: [preview({ digest: 'a'.repeat(63) })] }),
    ),
    // An action that no preview runs.
    jobBatchManifestSchema.safeParse(
      importManifest({ previews: [preview({ action: 'import-changes' })] }),
    ),
  ];
  assert.deepEqual(
    refused.map((parsed) => parsed.success),
    refused.map(() => false),
  );
});

test('the input bound covers the status keys at their largest encoding', () => {
  // The widest JSON encoding of one string of `units` UTF-16 units: a control character takes six
  // bytes, and the quotes take two.
  const widest = (units) => units * 6 + 2;
  const longestField = Math.max(
    ...DEVICE_UPDATE_FIELD_ORDER.map((field) => field.length),
  );
  const longestReason = Math.max(
    ...DEPROVISION_REASONS.map((reason) => reason.length),
  );
  const fieldEntry =
    '{"field":'.length +
    widest(longestField) +
    ',"baselineValue":'.length +
    widest(JOB_BATCH_FILE_LIMITS.valueUnits) +
    ',"requestedValue":'.length +
    widest(JOB_BATCH_FILE_LIMITS.valueUnits) +
    '}'.length;
  const fields =
    ',"fields":['.length +
    DEVICE_UPDATE_FIELD_ORDER.length * fieldEntry +
    (DEVICE_UPDATE_FIELD_ORDER.length - 1) +
    ']'.length;
  const statusKeys =
    ',"statusAction":'.length +
    widest('deprovision'.length) +
    ',"deprovisionReason":'.length +
    widest(longestReason);
  const itemBytes =
    '{"operationNumber":'.length +
    10 +
    ',"entityId":'.length +
    widest(JOB_BATCH_FILE_LIMITS.entityIdUnits) +
    ',"serialNumber":'.length +
    widest(JOB_BATCH_FILE_LIMITS.serialNumberUnits) +
    ',"orgUnitPath":'.length +
    widest(JOB_BATCH_FILE_LIMITS.pathUnits) +
    fields +
    statusKeys +
    '}'.length;
  const envelope =
    '{"schemaVersion":1,"jobId":'.length +
    widest(36) +
    ',"batch":'.length +
    10 +
    ',"items":['.length +
    JOB_BATCH_FILE_LIMITS.itemsPerBatch * itemBytes +
    (JOB_BATCH_FILE_LIMITS.itemsPerBatch - 1) +
    ']}\n'.length;
  assert.ok(
    JOB_BATCH_INPUT_MAX_BYTES >= envelope,
    `the input bound counts the status action and the Deprovision reason of every item: ${JOB_BATCH_INPUT_MAX_BYTES} < ${envelope}`,
  );
});
/** The UTF-8 bytes of the JSON encoding that the store writes for one value. */
const encoded = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

test('R4d: the results cap is the capacity of the one-string writer and reader', () => {
  // Review round 4 R4d. `writeJson` serializes the whole document with `JSON.stringify`, and
  // `readJson` decodes the whole file into one string. The runtime holds at most
  // `MAX_STRING_LENGTH` UTF-16 units in one string, so a larger file has no valid encode or
  // decode. A UTF-8 byte count is never below its UTF-16 unit count, so a byte cap at that value
  // bounds both steps. The check reads the runtime capacity, not a copied number.
  assert.equal(JOB_RESULTS_MAX_BYTES, constants.MAX_STRING_LENGTH);
  assert.equal(JOB_RESULTS_MAX_BYTES, 2 ** 29 - 24);
  assert.ok(JOB_RESULTS_MAX_BYTES > 256 * 1024 * 1024);
});

test('R4e: the encoded bound keeps the largest reason inside the failure allowance', () => {
  // Review round 4 R4e. One HTTP refusal copies the Google reason into `error` and
  // `googleReason`, so a failure entry holds two variable strings. Both take the shared encoded
  // bound, and the widest entry (widest entity ID, status, stamp, labels, and both strings) stays
  // inside the per-entry allowance that the start path uses.
  const reason = boundedResultText('\u0001'.repeat(1024));
  assert.ok(
    encoded(reason) - 2 <= JOB_RESULT_REASON_MAX_BYTES,
    `the bounded reason encodes ${encoded(reason) - 2} bytes, above the ${JOB_RESULT_REASON_MAX_BYTES}-byte bound`,
  );
  // The bound keeps the longest prefix, so a full encoded bound stays within one unit of it.
  assert.ok(encoded(reason) - 2 > JOB_RESULT_REASON_MAX_BYTES - 6);
  assert.equal(boundedResultText('badRequest'), 'badRequest');
  const id = 'i'.repeat(JOB_BATCH_FILE_LIMITS.entityIdUnits);
  const entry = {
    [id]: {
      error: reason,
      googleStatus: 599,
      googleReason: reason,
      observedAt: '2026-12-12T10:00:00.000Z',
      verifiedBy: 'read-back',
      connection: 'execution-ended',
    },
  };
  assert.ok(
    encoded(entry) <= JOB_RESULT_FILE_LIMITS.failureEntryBytes,
    `the widest failure entry encodes ${encoded(entry)} bytes, above the ${JOB_RESULT_FILE_LIMITS.failureEntryBytes}-byte allowance`,
  );
});

test('R4d: the success allowance covers the observation stamp', () => {
  const id = 'i'.repeat(JOB_BATCH_FILE_LIMITS.entityIdUnits);
  const added =
    encoded({ [id]: { notes: 'x', observedAt: '2026-12-12T10:00:00.000Z' } }) -
    encoded({ [id]: { notes: 'x' } });
  assert.ok(
    added <= JOB_RESULT_FILE_LIMITS.successMetadataBytes,
    `one success entry adds ${added} bytes, above the ${JOB_RESULT_FILE_LIMITS.successMetadataBytes}-byte allowance`,
  );
});

test('R4d: the upper bound charges the larger entry shape of every item', () => {
  const items = [
    { d1: { notes: { before: null, requested: 'New note' } } },
    { d2: { notes: { before: 'Old', requested: 'Newer note' } } },
  ];
  const expected =
    JOB_RESULT_FILE_LIMITS.envelopeBytes +
    items.reduce(
      (sum, item) =>
        sum +
        Math.max(
          encoded(item) + JOB_RESULT_FILE_LIMITS.successMetadataBytes,
          JOB_RESULT_FILE_LIMITS.failureEntryBytes,
        ),
      0,
    );
  assert.equal(jobResultsUpperBound(items), expected);
  assert.equal(jobResultsUpperBound([]), JOB_RESULT_FILE_LIMITS.envelopeBytes);
  // The envelope allowance holds the two identities, the longest status, and the two stamps.
  const envelope = {
    jobId: 'j'.repeat(36),
    executionId: 'e'.repeat(36),
    status: 'completed-with-errors',
    startedAt: '2026-12-12T10:00:00.000Z',
    finishedAt: '2026-12-12T10:00:01.000Z',
    success: [],
    failure: [],
  };
  assert.ok(encoded(envelope) <= JOB_RESULT_FILE_LIMITS.envelopeBytes);
});

test('R4d: the supported 88,000-item result stays admitted and maximum items cannot be', () => {
  // The preserved above-256-MiB control: 88,000 Note items of 500 control characters admit
  // 270,424,227 bytes of results. Every item measures the same, so the bound of the control
  // stays under the cap.
  const note = '\u0001'.repeat(500);
  const item = { 'dev-00001': { notes: { before: null, requested: note } } };
  const perItem = Math.max(
    encoded(item) + JOB_RESULT_FILE_LIMITS.successMetadataBytes,
    JOB_RESULT_FILE_LIMITS.failureEntryBytes,
  );
  assert.ok(
    88_000 * perItem + JOB_RESULT_FILE_LIMITS.envelopeBytes <=
      JOB_RESULTS_MAX_BYTES,
    `the 88,000-item control bounds to ${88_000 * perItem} bytes, above the cap`,
  );
  // The largest item that the input schema permits cannot run at the largest admitted item
  // count: its results would exceed the string capacity of the writer.
  const value = '\u0001'.repeat(4096);
  const fields = Object.fromEntries(
    DEVICE_UPDATE_FIELD_ORDER.map((field) => [
      field,
      { before: value, requested: value },
    ]),
  );
  const widest = { ['i'.repeat(JOB_BATCH_FILE_LIMITS.entityIdUnits)]: fields };
  assert.ok(
    JOB_RESULT_FILE_LIMITS.items *
      (encoded(widest) + JOB_RESULT_FILE_LIMITS.successMetadataBytes) >
      JOB_RESULTS_MAX_BYTES,
  );
});
