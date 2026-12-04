import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  JOB_BATCH_FILE_LIMITS,
  jobBatchInputFileSchema,
  jobBatchManifestSchema,
} from '@campus/application-contracts';
import {
  JOB_PLAN_INPUT_MAX_BYTES,
  JOB_PLAN_MANIFEST_MAX_BYTES,
  JobPlanner,
  JobPlannerError,
} from './job-planner.ts';

const CUSTOMER = 'C0123456';
const PREVIEW = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const CONFIRMER = '33333333-3333-4333-8333-333333333333';
const CORRELATION = '44444444-4444-4444-8444-444444444444';
const DIGEST = 'a'.repeat(64);

const previewOf = (overrides = {}) => ({
  preview_id: PREVIEW,
  customer_id: CUSTOMER,
  created_by: REQUESTER,
  action: 'annotated-location',
  action_version: 3,
  manifest_digest: DIGEST,
  job_id: null,
  ...overrides,
});

const targetOf = (ordinal, overrides = {}) => ({
  ordinal,
  device_id: `device-${ordinal + 1}`,
  serial_number: `SERIAL-${ordinal + 1}`,
  org_unit_path: '/Schools/A',
  observed_value: 'ACTIVE',
  ...overrides,
});

const fieldOf = (
  ordinal,
  field,
  baselineValue,
  requestedValue,
  disposition = 'eligible',
) => ({
  ordinal,
  field,
  baseline_value: baselineValue,
  requested_value: requestedValue,
  disposition,
});

/**
 * A database that answers each statement it matches, in order, and records every call. The field
 * statement matches before the target statement, because it joins that table.
 */
const databaseOf = (routes) => {
  const calls = [];
  return {
    calls,
    query: async (text, values = []) => {
      calls.push({ text, values });
      for (const [match, answer] of routes)
        if (text.includes(match)) return { rows: await answer(values, text) };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
};

/**
 * The files of one plan, with the bytes of each and the cap it was staged under. It enforces the
 * cap as the artifact store does, so a file above it fails the way the real store fails.
 */
const storageOf = ({ failOn = null } = {}) => {
  const calls = [];
  const files = new Map();
  const write = (descriptor, bytes, maxBytes) =>
    files.set(descriptor.artifactId, { bytes, maxBytes });
  return {
    calls,
    files,
    document: (artifactId) =>
      JSON.parse(files.get(artifactId).bytes.toString('utf8')),
    async storeJsonStreamWithin(_client, source, maxBytes) {
      if (failOn === calls.length + 1)
        throw new Error('The artifact store is unavailable.');
      const chunks = [];
      let size = 0;
      for await (const chunk of source) {
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
        if (size > maxBytes)
          throw new Error('Artifact exceeds its size limit.');
      }
      const bytes = Buffer.concat(chunks);
      const descriptor = {
        artifactId: randomUUID(),
        attemptId: randomUUID(),
        sizeBytes: bytes.length,
        sha256: 'b'.repeat(64),
      };
      calls.push(descriptor);
      write(descriptor, bytes, maxBytes);
      return descriptor;
    },
  };
};

const routesOf = ({
  preview,
  targets,
  fields,
  changes = [],
  batchSize = 500,
}) => [
  ['cc.job_settings(', async () => [{ settings: { jobBatchSize: batchSize } }]],
  ['FROM cc.device_update_previews', async () => [preview]],
  ['FROM cc.device_update_changes', async () => changes],
  [
    'FROM cc.device_update_target_fields',
    async () => fields.filter((row) => row.disposition === 'eligible'),
  ],
  [
    'FROM cc.device_update_preview_targets',
    async () => targets.filter((row) => row.disposition !== 'excluded'),
  ],
  [
    'cc.create_job_plan(',
    async () => [{ result: { jobId: randomUUID(), displayId: 'UPD-006' } }],
  ],
  ['cc.drop_confirmed_preview_targets(', async () => [{ result: 3 }]],
];

const inputOf = (overrides = {}) => ({
  customerId: CUSTOMER,
  previewId: PREVIEW,
  confirmerId: CONFIRMER,
  permissionVersion: 7,
  correlationId: CORRELATION,
  ...overrides,
});

test('1,001 eligible targets split into batches of 500 with items in ordinal order', async () => {
  const targets = Array.from({ length: 1001 }, (_, ordinal) =>
    targetOf(ordinal),
  );
  const fields = targets.flatMap((target) => [
    fieldOf(target.ordinal, 'notes', null, 'changed note'),
    fieldOf(target.ordinal, 'annotatedLocation', 'old', 'new'),
    fieldOf(target.ordinal, 'annotatedUser', 'old', 'new', 'unchanged'),
  ]);
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());

  assert.equal(plan.batchCount, 3);
  assert.deepEqual(
    plan.batches.map((batch) => batch.firstItem),
    [1, 501, 1001],
  );
  assert.deepEqual(
    plan.batches.map((batch) => batch.itemCount),
    [500, 500, 1],
  );
  // The target read filters the eligible rows and orders by ordinal.
  const targetSql = database.calls.find((call) =>
    call.text.includes('FROM cc.device_update_preview_targets'),
  );
  assert.match(targetSql.text, /disposition='eligible'/);
  assert.match(targetSql.text, /ORDER BY t\.ordinal/);
  const fieldSql = database.calls.find((call) =>
    call.text.includes('FROM cc.device_update_target_fields'),
  );
  assert.match(fieldSql.text, /f\.disposition='eligible'/);
  assert.match(fieldSql.text, /array_position/);

  const numbers = [];
  for (const batch of plan.batches) {
    const file = jobBatchInputFileSchema.parse(
      storage.document(batch.inputArtifactId),
    );
    assert.equal(file.batch, batch.batch);
    assert.equal(file.jobId, plan.jobId);
    assert.equal(file.items.length, batch.itemCount);
    for (const item of file.items) {
      numbers.push(item.operationNumber);
      assert.equal(item.fields.length, 2);
      assert.deepEqual(
        item.fields.map((entry) => entry.field),
        ['annotatedLocation', 'notes'],
      );
      assert.equal('baselineValue' in item, false);
      assert.equal('requestedValue' in item, false);
    }
  }
  assert.deepEqual(
    numbers,
    Array.from({ length: 1001 }, (_, index) => index + 1),
  );
  assert.equal(
    storage.files.get(plan.batches[0].inputArtifactId).maxBytes,
    JOB_PLAN_INPUT_MAX_BYTES,
  );
});

test('the manifest holds the action, its version, the ordered changes, and the plan', async () => {
  const targets = [targetOf(0), targetOf(1)];
  const fields = [
    fieldOf(0, 'notes', null, 'a note'),
    fieldOf(1, 'notes', 'old', 'new'),
  ];
  const changes = [
    { field: 'orgUnitPath', mode: 'move', value: '/Schools/B' },
    { field: 'notes', mode: 'replace', value: 'a note' },
    { field: 'annotatedUser', mode: 'clear', value: null },
  ];
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields, changes }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());
  const manifest = jobBatchManifestSchema.parse(
    storage.document(plan.manifestArtifactId),
  );

  assert.equal(manifest.action, 'annotated-location');
  assert.equal(manifest.actionVersion, 3);
  assert.deepEqual(manifest.changes, [
    { field: 'annotatedUser', mode: 'clear' },
    { field: 'notes', mode: 'replace', value: 'a note' },
    { field: 'orgUnitPath', mode: 'move', value: '/Schools/B' },
  ]);
  assert.equal(manifest.requester, REQUESTER);
  assert.equal(manifest.confirmer, CONFIRMER);
  assert.equal(manifest.digest, DIGEST);
  assert.equal(manifest.batchSize, 500);
  assert.deepEqual(
    manifest.inputArtifactIds,
    plan.batches.map((batch) => batch.inputArtifactId),
  );
  assert.equal(
    storage.files.get(plan.manifestArtifactId).maxBytes,
    JOB_PLAN_MANIFEST_MAX_BYTES,
  );
});

test('a command item holds an empty field list and the operation baseline', async () => {
  const targets = [targetOf(0, { observed_value: 'ACTIVE' })];
  const database = databaseOf(
    routesOf({
      preview: previewOf({ action: 'reboot', action_version: 1 }),
      targets,
      fields: [],
    }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());
  const file = jobBatchInputFileSchema.parse(
    storage.document(plan.batches[0].inputArtifactId),
  );

  assert.deepEqual(file.items, [
    {
      operationNumber: 1,
      entityId: 'device-1',
      serialNumber: 'SERIAL-1',
      orgUnitPath: '/Schools/A',
      fields: [],
      baselineValue: 'ACTIVE',
      requestedValue: null,
    },
  ]);
});

test('a status item holds the values of the operation columns', async () => {
  for (const [action, request] of [
    ['disable', 'DISABLED'],
    ['reenable', 'ACTIVE'],
    ['deprovision', 'DEPROVISIONED'],
  ]) {
    const database = databaseOf(
      routesOf({
        preview: previewOf({ action, action_version: 1 }),
        targets: [targetOf(0, { observed_value: 'ACTIVE' })],
        fields: [],
      }),
    );
    const storage = storageOf();
    const plan = await new JobPlanner(storage).plan(database, inputOf());
    const file = jobBatchInputFileSchema.parse(
      storage.document(plan.batches[0].inputArtifactId),
    );
    assert.deepEqual(file.items[0].fields, []);
    assert.equal(file.items[0].baselineValue, 'ACTIVE');
    assert.equal(file.items[0].requestedValue, request);
  }
});

test('the writer receives the plan and the drop runs last', async () => {
  const targets = [targetOf(0), targetOf(1), targetOf(2)];
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields: [] }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());
  const writer = database.calls.find((call) =>
    call.text.includes('cc.create_job_plan('),
  );
  const drop = database.calls.at(-1);

  assert.deepEqual(writer.values.slice(0, 6), [
    CUSTOMER,
    PREVIEW,
    plan.jobId,
    CONFIRMER,
    7,
    CORRELATION,
  ]);
  assert.equal(writer.values[6], plan.manifestArtifactId);
  assert.equal(writer.values[7], 500);
  assert.deepEqual(JSON.parse(writer.values[8]), [
    {
      batch: 0,
      firstItem: 1,
      itemCount: 3,
      inputArtifactId: plan.batches[0].inputArtifactId,
    },
  ]);
  assert.match(drop.text, /cc\.drop_confirmed_preview_targets\(/);
  assert.deepEqual(drop.values, [JSON.stringify([PREVIEW])]);
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.drop_confirmed_preview_targets('),
    ).length,
    1,
  );
});

test('the kept preview targets leave for the caller to drop after its link', async () => {
  const targets = [targetOf(0), targetOf(1), targetOf(2)];
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields: [] }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf(), {
    keepPreviewTargets: true,
  });

  assert.equal(plan.batchCount, 1);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.drop_confirmed_preview_targets('),
    ),
    false,
    'Execute drops every preview of the plan after its link.',
  );
});

test('a storage failure keeps the earlier staged files for the caller to discard', async () => {
  const targets = Array.from({ length: 1001 }, (_, ordinal) =>
    targetOf(ordinal),
  );
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields: [] }),
  );
  const storage = storageOf({ failOn: 2 });
  const staged = [];

  await assert.rejects(
    new JobPlanner(storage).plan(database, inputOf(), { staged }),
    /The artifact store is unavailable\./,
  );
  assert.equal(staged.length, 1);
  assert.equal(staged[0].artifactId, storage.calls[0].artifactId);
  assert.equal(
    database.calls.some((call) => call.text.includes('cc.create_job_plan(')),
    false,
  );
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.drop_confirmed_preview_targets('),
    ),
    false,
  );
});

test('a confirmed preview, an unsealed preview, and an empty preview refuse before staging', async () => {
  const cases = [
    [previewOf({ job_id: randomUUID() }), [targetOf(0)], 'preview-confirmed'],
    [previewOf({ manifest_digest: null }), [targetOf(0)], 'preview-unsealed'],
    [previewOf(), [], 'nothing-to-update'],
  ];
  for (const [preview, targets, reason] of cases) {
    const storage = storageOf();
    const database = databaseOf(routesOf({ preview, targets, fields: [] }));
    await assert.rejects(
      new JobPlanner(storage).plan(database, inputOf()),
      (error) => {
        assert.ok(error instanceof JobPlannerError);
        assert.equal(error.reason, reason);
        return true;
      },
    );
    assert.equal(storage.calls.length, 0);
  }
});

test('a preview of another customer is not found', async () => {
  const storage = storageOf();
  const database = databaseOf(
    routesOf({
      preview: previewOf({ customer_id: 'C0999999' }),
      targets: [targetOf(0)],
      fields: [],
    }),
  );
  await assert.rejects(
    new JobPlanner(storage).plan(database, inputOf()),
    (error) => {
      assert.ok(error instanceof JobPlannerError);
      assert.equal(error.reason, 'preview-not-found');
      return true;
    },
  );
  assert.equal(storage.calls.length, 0);
});

/** The widest encoding of a string of `units` UTF-16 units: every unit escapes as `\uXXXX`. */
const widestString = (units) => '\u0001'.repeat(units);
/** The encoded bytes of one JSON string of `units` escaped units, with its quotes. */
const encodedUnits = (units) => units * 6 + 2;

test('the file caps hold the widest documents that the file schemas permit', () => {
  // One input item at every bound of the input file schema, in contract order.
  const item = {
    operationNumber: 100_000,
    entityId: widestString(JOB_BATCH_FILE_LIMITS.entityIdUnits),
    serialNumber: widestString(JOB_BATCH_FILE_LIMITS.serialNumberUnits),
    orgUnitPath: `/${widestString(JOB_BATCH_FILE_LIMITS.pathUnits - 1)}`,
    fields: [
      'annotatedLocation',
      'annotatedAssetId',
      'annotatedUser',
      'notes',
      'orgUnitPath',
    ].map((field) => ({
      field,
      baselineValue: widestString(JOB_BATCH_FILE_LIMITS.valueUnits),
      requestedValue: widestString(JOB_BATCH_FILE_LIMITS.valueUnits),
    })),
  };
  const oneItemFile = {
    schemaVersion: 1,
    jobId: randomUUID(),
    batch: 99_999,
    items: [item],
  };
  assert.equal(jobBatchInputFileSchema.safeParse(oneItemFile).success, true);
  const oneItemBytes = Buffer.byteLength(JSON.stringify(oneItemFile)) + 1;
  const itemBytes = Buffer.byteLength(JSON.stringify(item));
  // Each further item costs its encoding and one comma. The envelope stays the same.
  const inputBound =
    oneItemBytes + (JOB_BATCH_FILE_LIMITS.itemsPerBatch - 1) * (itemBytes + 1);
  assert.ok(
    JOB_PLAN_INPUT_MAX_BYTES >= inputBound,
    `input cap ${JOB_PLAN_INPUT_MAX_BYTES} is below ${inputBound}`,
  );

  // One manifest at every bound: five ordered changes at their field limits, and one artifact ID
  // at the schema width. Each further ID costs its encoding and one comma.
  const oneIdManifest = {
    schemaVersion: 1,
    jobId: randomUUID(),
    action: 'annotated-location',
    actionVersion: 2_147_483_647,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: widestString(200) },
      { field: 'annotatedAssetId', mode: 'replace', value: widestString(256) },
      { field: 'annotatedUser', mode: 'replace', value: widestString(100) },
      { field: 'notes', mode: 'replace', value: widestString(500) },
      {
        field: 'orgUnitPath',
        mode: 'move',
        value: `/${widestString(4095)}`,
      },
    ],
    requester: randomUUID(),
    confirmer: randomUUID(),
    digest: 'a'.repeat(64),
    batchSize: JOB_BATCH_FILE_LIMITS.batchSize,
    inputArtifactIds: [widestString(JOB_BATCH_FILE_LIMITS.artifactIdUnits)],
  };
  assert.equal(jobBatchManifestSchema.safeParse(oneIdManifest).success, true);
  const oneIdBytes = Buffer.byteLength(JSON.stringify(oneIdManifest)) + 1;
  const idBytes = encodedUnits(JOB_BATCH_FILE_LIMITS.artifactIdUnits);
  const manifestBound =
    oneIdBytes + (JOB_BATCH_FILE_LIMITS.manifestArtifacts - 1) * (idBytes + 1);
  assert.ok(
    JOB_PLAN_MANIFEST_MAX_BYTES >= manifestBound,
    `manifest cap ${JOB_PLAN_MANIFEST_MAX_BYTES} is below ${manifestBound}`,
  );
});

test('a 30,000-batch manifest passes the manifest cap that the store enforces', async () => {
  const targets = Array.from({ length: 30_000 }, (_, ordinal) =>
    targetOf(ordinal),
  );
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields: [], batchSize: 1 }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());

  assert.equal(plan.batchCount, 30_000);
  const manifestFile = storage.files.get(plan.manifestArtifactId);
  // The old 1 MiB cap refused this document. The enforcing store now accepts it.
  assert.ok(
    manifestFile.bytes.length > 1024 * 1024,
    `manifest holds ${manifestFile.bytes.length} bytes`,
  );
  assert.equal(manifestFile.maxBytes, JOB_PLAN_MANIFEST_MAX_BYTES);
  const manifest = jobBatchManifestSchema.parse(
    storage.document(plan.manifestArtifactId),
  );
  assert.equal(manifest.inputArtifactIds.length, 30_000);
  assert.deepEqual(
    manifest.inputArtifactIds.slice(0, 2),
    plan.batches.slice(0, 2).map((batch) => batch.inputArtifactId),
  );
});

test('a 1,000-item wide update batch passes the input cap that the store enforces', async () => {
  const wide = 'é'.repeat(JOB_BATCH_FILE_LIMITS.valueUnits);
  const targets = Array.from({ length: 1000 }, (_, ordinal) =>
    targetOf(ordinal),
  );
  const fields = targets.flatMap((target) =>
    [
      'annotatedLocation',
      'annotatedAssetId',
      'annotatedUser',
      'notes',
      'orgUnitPath',
    ].map((field) =>
      fieldOf(
        target.ordinal,
        field,
        wide,
        field === 'orgUnitPath' ? `/${wide.slice(1)}` : wide,
      ),
    ),
  );
  const database = databaseOf(
    routesOf({ preview: previewOf(), targets, fields, batchSize: 1000 }),
  );
  const storage = storageOf();
  const plan = await new JobPlanner(storage).plan(database, inputOf());

  assert.equal(plan.batchCount, 1);
  const file = storage.files.get(plan.batches[0].inputArtifactId);
  // The old 64 MiB cap refused this document. The enforcing store now accepts it.
  assert.ok(
    file.bytes.length > 64 * 1024 * 1024,
    `input file holds ${file.bytes.length} bytes`,
  );
  assert.equal(file.maxBytes, JOB_PLAN_INPUT_MAX_BYTES);
  const parsed = jobBatchInputFileSchema.parse(
    storage.document(plan.batches[0].inputArtifactId),
  );
  assert.equal(parsed.items.length, 1000);
  assert.ok(parsed.items.every((item) => item.fields.length === 5));
});

const FIELD_PREVIEW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEPROVISION_PREVIEW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RETIRING = 'DEPROVISION_REASON_RETIRING_DEVICE';

/**
 * The routes of one import plan: two sealed previews, four eligible targets in the order of the
 * link, and the create call of the one job.
 */
const importRoutesOf = ({
  previewOverrides = {},
  targetOverrides = [],
  jobId = null,
} = {}) => [
  ['cc.job_settings(', async () => [{ settings: { jobBatchSize: 500 } }]],
  [
    'p.manifest_digest,p.job_id',
    async () => [
      {
        preview_id: FIELD_PREVIEW,
        customer_id: CUSTOMER,
        created_by: REQUESTER,
        action: 'annotated-location',
        deprovision_reason: null,
        action_version: 1,
        manifest_digest: DIGEST,
        job_id: jobId,
        ...previewOverrides,
      },
      {
        preview_id: DEPROVISION_PREVIEW,
        customer_id: CUSTOMER,
        created_by: REQUESTER,
        action: 'deprovision',
        deprovision_reason: RETIRING,
        action_version: 1,
        manifest_digest: DIGEST,
        job_id: null,
      },
    ],
  ],
  // The field statement matches first, because it joins the target table.
  [
    'JOIN cc.device_update_preview_targets t',
    async () => [
      {
        preview_id: FIELD_PREVIEW,
        ordinal: 0,
        field: 'notes',
        baseline_value: 'Room 1',
        requested_value: 'Room 2',
      },
      {
        preview_id: FIELD_PREVIEW,
        ordinal: 1,
        field: 'notes',
        baseline_value: 'Room 3',
        requested_value: 'Room 4',
      },
    ],
  ],
  [
    'FROM cc.device_update_preview_targets t',
    async () => [
      {
        preview_id: FIELD_PREVIEW,
        ordinal: 0,
        device_id: 'device-1',
        serial_number: 'SERIAL-1',
        org_unit_path: '/Schools/A',
        observed_value: null,
        action: 'annotated-location',
        deprovision_reason: null,
      },
      {
        preview_id: DEPROVISION_PREVIEW,
        ordinal: 0,
        device_id: 'device-1',
        serial_number: 'SERIAL-1',
        org_unit_path: '/Schools/A',
        observed_value: 'ACTIVE',
        action: 'deprovision',
        deprovision_reason: RETIRING,
      },
      {
        preview_id: FIELD_PREVIEW,
        ordinal: 1,
        device_id: 'device-2',
        serial_number: 'SERIAL-2',
        org_unit_path: '/Schools/A',
        observed_value: null,
        action: 'annotated-location',
        deprovision_reason: null,
      },
      {
        preview_id: DEPROVISION_PREVIEW,
        ordinal: 1,
        device_id: 'device-3',
        serial_number: 'SERIAL-3',
        org_unit_path: '/Schools/B',
        observed_value: 'ACTIVE',
        action: 'deprovision',
        deprovision_reason: RETIRING,
      },
      ...targetOverrides,
    ],
  ],
  [
    'cc.create_import_job_plan(',
    async () => [{ result: { displayId: 'CHG-001', deviceCount: 3 } }],
  ],
];

const importInput = (previewIds) => ({
  customerId: CUSTOMER,
  previewIds,
  confirmerId: CONFIRMER,
  permissionVersion: 1,
  correlationId: CORRELATION,
});

test('planImport stages field and status items in the order of the link', async () => {
  const database = databaseOf(importRoutesOf());
  const storage = storageOf();
  const plan = await new JobPlanner(storage).planImport(
    database,
    importInput([FIELD_PREVIEW, DEPROVISION_PREVIEW]),
  );

  assert.equal(plan.targetCount, 4);
  assert.equal(plan.deviceCount, 3);
  assert.equal(plan.batchCount, 1);
  assert.deepEqual(plan.previews, [
    {
      previewId: FIELD_PREVIEW,
      action: 'annotated-location',
      reason: null,
      digest: DIGEST,
    },
    {
      previewId: DEPROVISION_PREVIEW,
      action: 'deprovision',
      reason: RETIRING,
      digest: DIGEST,
    },
  ]);
  const file = jobBatchInputFileSchema.parse(
    storage.document(plan.batches[0].inputArtifactId),
  );
  assert.deepEqual(
    file.items.map((item) => ({
      operationNumber: item.operationNumber,
      entityId: item.entityId,
      statusAction: item.statusAction ?? null,
      deprovisionReason: item.deprovisionReason ?? null,
      fields: item.fields.map((field) => field.field),
    })),
    [
      {
        operationNumber: 1,
        entityId: 'device-1',
        statusAction: null,
        deprovisionReason: null,
        fields: ['notes'],
      },
      {
        operationNumber: 2,
        entityId: 'device-1',
        statusAction: 'deprovision',
        deprovisionReason: RETIRING,
        fields: [],
      },
      {
        operationNumber: 3,
        entityId: 'device-2',
        statusAction: null,
        deprovisionReason: null,
        fields: ['notes'],
      },
      {
        operationNumber: 4,
        entityId: 'device-3',
        statusAction: 'deprovision',
        deprovisionReason: RETIRING,
        fields: [],
      },
    ],
  );
  const manifest = jobBatchManifestSchema.parse(
    storage.document(plan.manifestArtifactId),
  );
  assert.equal(manifest.action, 'import-changes');
  assert.deepEqual(manifest.previews, plan.previews);
  const written = database.calls.find((call) =>
    call.text.includes('cc.create_import_job_plan('),
  );
  assert.deepEqual(written.values.slice(0, 6), [
    CUSTOMER,
    JSON.stringify([FIELD_PREVIEW, DEPROVISION_PREVIEW]),
    plan.jobId,
    CONFIRMER,
    1,
    CORRELATION,
  ]);
  assert.equal(written.values[6], plan.manifestArtifactId);
  assert.equal(written.values[7], 500);
});

test('planImport refuses a preview that already holds a job', async () => {
  const database = databaseOf(
    importRoutesOf({ previewOverrides: { job_id: randomUUID() } }),
  );
  const storage = storageOf();
  await assert.rejects(
    new JobPlanner(storage).planImport(
      database,
      importInput([FIELD_PREVIEW, DEPROVISION_PREVIEW]),
    ),
    (error) => {
      assert.ok(error instanceof JobPlannerError);
      assert.equal(error.reason, 'preview-confirmed');
      return true;
    },
  );
  assert.equal(storage.calls.length, 0, 'no file stages before the refusal.');
});
