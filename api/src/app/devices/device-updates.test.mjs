import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  ASSET_ACTIONS,
  deviceSelectionSpecSchema,
  deviceUpdatePreviewRequestSchema,
} from '@campus/application-contracts';
import { storeJsonDocument } from '../storage/json-artifact.ts';
import { authorizeAction } from '../auth/authorize-action.ts';
import {
  DeviceUpdates,
  assetTagHoldersSql,
  countOutsideRead,
  deviceWriteFunctionError,
  displayNumber,
  editPreviewInput,
  editPreviewTargets,
  manifestDigest,
  previewFreezeSummary,
  previewInput,
  previewTargets,
  staleDeviceIds,
} from './device-updates.ts';
import { DevicePreviewFiles } from './device-preview-files.ts';
import { UserPreviewFiles } from '../users/user-preview-files.ts';
import {
  parseIntCursor,
  previewTargetRow,
  targetCursor,
} from './device-update-rows.ts';

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const key = { gridId: 'devices', tabId: 't1' };
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
    assetCoverage: ASSET_ACTIONS.map((action) => ({
      action,
      coverage: 'all',
    })),
    scopeRevision: 1,
  },
  expiresAt: '2026-10-19T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const current = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  deviceCount: 1,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};
const gateRow = {
  customer_id: customer,
  generation: 1,
  coverage: 'all',
  scope_revision: 1,
  covers_domain: true,
};
const device = (id, extra = {}) => ({
  device_id: id,
  serial_number: `SN-${id}`,
  org_unit_path: '/School A',
  annotated_location: null,
  annotated_user: null,
  notes: null,
  last_entity_sync: new Date().toISOString(),
  removed_at: null,
  ...extra,
});
/** A confirmer that a preview-only test never reaches. */
const unusedConfirmations = {
  async confirm() {
    throw new Error('This test confirms nothing.');
  },
};
/** The receipt of the confirmation suite. The schema holds these five fields. */
const receipt = (overrides = {}) => ({
  jobId: '44444444-4444-4444-8444-444444444444',
  displayId: 'UPD-001',
  status: 'accepted',
  deviceCount: 2,
  updateCount: 2,
  ...overrides,
});
const location = (mode, value) =>
  value === undefined
    ? { field: 'annotatedLocation', mode }
    : { field: 'annotatedLocation', mode, value };
/** An in-memory slice 8a store for the preview file class. */
function memoryPreviewStore() {
  const summaries = new Map();
  const targets = new Map();
  const keyOf = (id, ordinal) => `${id}/${ordinal}`;
  const store = {
    summaries,
    targets,
    async writeSummary(id, value) {
      if (summaries.has(id)) throw new Error('The preview summary exists.');
      summaries.set(id, JSON.parse(JSON.stringify(value)));
    },
    async readSummary(id) {
      return summaries.get(id) ?? null;
    },
    async writeTargets(id, ordinal, value) {
      if (targets.has(keyOf(id, ordinal)))
        throw new Error('The preview target file exists.');
      targets.set(keyOf(id, ordinal), JSON.parse(JSON.stringify(value)));
    },
    async readTargets(id, ordinal) {
      return targets.get(keyOf(id, ordinal)) ?? null;
    },
    async writeJson(id, name, value, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.writeSummary(id, value);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.writeTargets(id, Number(match[1]), value);
    },
    async readJson(id, name, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.readSummary(id);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.readTargets(id, Number(match[1]));
    },
  };
  return { store, previews: new DevicePreviewFiles(store) };
}
const unusedJobStart = {
  async start() {
    throw new Error('No job starts in this unit test.');
  },
};
const cacheOf = (get = async () => selectionJson) => ({
  get,
  addMembers: async () => [],
  removeMembers: async () => undefined,
});
const previewOptions = (previews = memoryPreviewStore().previews) => ({
  previews,
  jobStart: unusedJobStart,
});
const digestOf = () => 'a'.repeat(64);
const previewId = '33333333-3333-4333-8333-333333333333';
/** Write one preview summary and its targets into a fresh in-memory store. */
async function seedPreview(targets, extra = {}, seeded = memoryPreviewStore()) {
  const summary = previewFreezeSummary({
    action: 'annotated-location',
    actionVersion: 3,
    deprovisionReason: null,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
    ],
    fieldChanges: targets.reduce(
      (count, target) =>
        count +
        (target.fields ?? []).filter(
          (field) => field.disposition === 'eligible',
        ).length,
      0,
    ),
    targets,
    outsideAccessCount: 0,
    digest: manifestDigest(targets),
    displayId: 'PV-001',
    preparedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    createdBy: actor,
    permissionVersion: 1,
    customerId: customer,
    generation: 1,
    scopeRevision: 1,
    refreshJobId: null,
    ...extra,
  });
  const written = await seeded.previews.write(previewId, targets, summary);
  return { ...seeded, written };
}

test('the preview freezes eligible, unchanged, and excluded targets', () => {
  const targets = previewTargets(
    [
      device('d1'),
      device('d2', { annotated_location: 'Room 12' }),
      device('d3', { annotated_location: 'Room 12' }),
      device('d4', { removed_at: new Date() }),
      device('bad id!'),
    ],
    [location('replace', 'Room 12')],
  );
  assert.deepEqual(
    targets.map((target) => [target.deviceId, target.disposition]),
    [
      ['d1', 'eligible'],
      ['d2', 'unchanged'],
      ['d3', 'unchanged'],
      ['d4', 'excluded'],
      ['bad id!', 'excluded'],
    ],
  );
  assert.equal(targets[3].exclusionReason, 'removed');
  assert.equal(targets[4].exclusionReason, 'invalid-device-id');
  assert.deepEqual(
    targets[0].fields,
    [
      {
        field: 'annotatedLocation',
        requestedValue: 'Room 12',
        observedValue: null,
        baselineValue: null,
        disposition: 'eligible',
      },
    ],
    'A target holds one field row per change, with its request and its baseline.',
  );
  assert.deepEqual(
    targets[1].fields[0],
    {
      field: 'annotatedLocation',
      requestedValue: 'Room 12',
      observedValue: 'Room 12',
      baselineValue: 'Room 12',
      disposition: 'unchanged',
    },
    'A selection row stores its observed value as its baseline.',
  );
});

test('a device is eligible when one of its fields changes', () => {
  const targets = previewTargets(
    [
      device('d1', { annotated_user: 'A person', notes: 'Room 12' }),
      device('d2', { annotated_user: 'A person', notes: null }),
    ],
    [
      { field: 'annotatedUser', mode: 'replace', value: 'A person' },
      { field: 'notes', mode: 'replace', value: 'Room 12' },
    ],
  );
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.fields.map((field) => field.disposition),
    ]),
    [
      ['d1', 'unchanged', ['unchanged', 'unchanged']],
      ['d2', 'eligible', ['unchanged', 'eligible']],
    ],
  );
});

test('a path compares without case', () => {
  const targets = previewTargets(
    [device('d1', { org_unit_path: '/high school' })],
    [{ field: 'orgUnitPath', mode: 'move', value: '/High School' }],
  );
  assert.equal(targets[0].disposition, 'unchanged');
  assert.equal(targets[0].fields[0].disposition, 'unchanged');
});

test('Clear makes an empty observed value unchanged and writes a null value', () => {
  const targets = previewTargets([device('d1')], [location('clear')]);
  assert.equal(targets[0].disposition, 'unchanged');
  assert.equal(targets[0].fields[0].observedValue, null);
});

test('the version 3 digest covers each eligible row request, observation, and baseline', () => {
  // A fixed selection input: two text changes on two devices.
  const changes = [
    { field: 'notes', mode: 'replace', value: 'Room 12' },
    { field: 'annotatedUser', mode: 'clear' },
  ];
  const targets = previewTargets(
    [
      device('d2', { notes: 'Room 12', annotated_user: 'A person' }),
      device('d1', { annotated_user: 'A person' }),
    ],
    changes,
  );
  const digest = manifestDigest(targets);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(digest, manifestDigest(targets));
  assert.equal(
    digest,
    createHash('sha256')
      .update(
        '{"actionVersion":3,"targets":[' +
          '["d1",[["annotatedUser",null,"A person","A person"],["notes","Room 12",null,null]]],' +
          '["d2",[["annotatedUser",null,"A person","A person"]]]]}',
      )
      .digest('hex'),
    'The canonical form holds the action version and each eligible row in contract order.',
  );
  assert.equal(
    digest,
    'e2b78bfe48e45d7663b2df6365f4ce49adcb0e353534d23ebd057bc97580418c',
    'A fixed selection input keeps its version 3 digest.',
  );
  // The digest drops the change list, because each row carries its own request.
  assert.notEqual(
    digest,
    manifestDigest(
      previewTargets([device('d1', { annotated_user: 'A person' })], changes),
    ),
  );
  // A different baseline changes the digest, even when the request and the observation stay.
  const rebound = previewTargets(
    [device('d1', { annotated_user: 'A person' })],
    changes,
  );
  rebound[0].fields[0].baselineValue = 'Someone else';
  assert.notEqual(digest, manifestDigest(rebound));
});

test('the version 3 digest of a fixed edit list covers a value per device', () => {
  const targets = [
    {
      ordinal: 0,
      deviceId: 'd2',
      serialNumber: 'SN-d2',
      orgUnitPath: '/School A',
      observedAt: null,
      disposition: 'eligible',
      exclusionReason: null,
      fields: [
        {
          field: 'notes',
          requestedValue: 'Room 12',
          observedValue: 'Room 12',
          baselineValue: 'Room 11',
          disposition: 'eligible',
        },
      ],
    },
    {
      ordinal: 1,
      deviceId: 'd1',
      serialNumber: 'SN-d1',
      orgUnitPath: '/School A',
      observedAt: null,
      disposition: 'eligible',
      exclusionReason: null,
      fields: [
        {
          field: 'annotatedAssetId',
          requestedValue: 'AT-42',
          observedValue: 'AT-41',
          baselineValue: null,
          disposition: 'eligible',
        },
      ],
    },
  ];
  assert.equal(
    manifestDigest(targets),
    createHash('sha256')
      .update(
        '{"actionVersion":3,"targets":[' +
          '["d1",[["annotatedAssetId","AT-42","AT-41",null]]],' +
          '["d2",[["notes","Room 12","Room 12","Room 11"]]]]}',
      )
      .digest('hex'),
    'The digest sorts the devices and keeps each row request, observation, and baseline.',
  );
  assert.equal(
    manifestDigest(targets),
    'df65f8b4fcf5d22f150f8252d5e71f59160f8b9a1486bb237b96805f46d9e3bf',
    'A fixed edit list keeps its version 3 digest.',
  );
});

test('the targets page reads each request and baseline from its frozen file', async () => {
  const reads = [];
  const [target] = previewTargets(
    [
      {
        device_id: 'd1',
        serial_number: 'SN-1',
        org_unit_path: '/School A',
        asset_tag: 'AT-41',
        removed_at: null,
        last_entity_sync: '2026-10-23T12:00:01.000Z',
      },
    ],
    [{ field: 'annotatedAssetId', mode: 'replace', value: 'AT-42' }],
  );
  target.fields[0].baselineValue = null;
  target.disposition = 'conflict';
  target.fields[0].disposition = 'conflict';
  const { previews } = await seedPreview([target], {
    changes: [{ field: 'annotatedAssetId', mode: 'replace', value: 'AT-42' }],
  });
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          reads.push({ text, values });
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(previews),
  );
  const page = await updates.targets(session, previewId, 'conflict');
  assert.deepEqual(page, {
    targets: [
      {
        deviceId: 'd1',
        serialNumber: 'SN-1',
        field: 'annotatedAssetId',
        observedValue: 'AT-41',
        baselineValue: null,
        approvedValue: 'AT-42',
        duplicateSerialNumber: null,
        duplicateOutsideAccess: false,
        disposition: 'conflict',
        exclusionReason: null,
      },
    ],
    nextCursor: null,
  });
  assert.deepEqual(
    reads,
    [],
    'Each row carries its own request, so the page reads no SQL preview row.',
  );
});

test('a display number keeps at least three digits without truncating 1000', () => {
  assert.equal(displayNumber('PV', 6), 'PV-006');
  assert.equal(displayNumber('UPD', 999), 'UPD-999');
  assert.equal(displayNumber('UPD', 1000), 'UPD-1000');
});

test('a targets cursor names the ordinal and the one-based field position', () => {
  // The query compares against array_position, which counts the first field as 1.
  assert.equal(targetCursor(0, 'annotatedLocation'), '0:1');
  assert.equal(targetCursor(4, 'annotatedAssetId'), '4:2');
  assert.equal(targetCursor(4, 'annotatedUser'), '4:3');
  assert.equal(targetCursor(4, 'notes'), '4:4');
  assert.equal(targetCursor(4, 'orgUnitPath'), '4:5');
  assert.equal(targetCursor(4, 'status'), null);
  assert.equal(targetCursor('4', 'notes'), null);
  assert.deepEqual(parseIntCursor('4:2'), { ordinal: 4, position: 2 });
  assert.deepEqual(parseIntCursor(undefined), { ordinal: -1, position: -1 });
  for (const cursor of ['', 'x', '1:2:3', '1:-2', '-1:2', '1.5:2'])
    assert.deepEqual(
      parseIntCursor(cursor),
      { ordinal: -1, position: -1 },
      `The cursor ${JSON.stringify(cursor)} starts at the first row.`,
    );
});

test('a target row reports its own request, observation, and baseline', () => {
  assert.deepEqual(
    previewTargetRow({
      ordinal: 0,
      deviceId: 'd1',
      serialNumber: 'SN-1',
      orgUnitPath: '/School A',
      field: 'annotatedLocation',
      requestedValue: 'Room 12',
      observedValue: 'Room 1',
      baselineValue: 'Room 1',
      disposition: 'eligible',
      exclusionReason: null,
    }),
    {
      deviceId: 'd1',
      serialNumber: 'SN-1',
      field: 'annotatedLocation',
      observedValue: 'Room 1',
      baselineValue: 'Room 1',
      approvedValue: 'Room 12',
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'eligible',
      exclusionReason: null,
    },
    'The approved value comes from the frozen row, not from a change list.',
  );
  const cleared = previewTargetRow({
    ordinal: 0,
    deviceId: 'd1',
    serialNumber: 'SN-1',
    orgUnitPath: '/School A',
    field: 'notes',
    requestedValue: null,
    observedValue: 'Room 1',
    baselineValue: 'Room 1',
    disposition: 'conflict',
    exclusionReason: null,
  });
  assert.equal(cleared.approvedValue, null, 'A Clear row approves no value.');
  assert.equal(cleared.disposition, 'conflict');
  assert.equal(cleared.baselineValue, 'Room 1');
});

test('the selection contract requires expiredAt as a timestamp or null', () => {
  const base = {
    terms: [],
    groups: [],
    added: 0,
    excluded: 0,
    selectedCount: 0,
  };
  assert.throws(
    () => deviceSelectionSpecSchema.parse(base),
    /expiredAt/,
    'An omitted expiredAt is refused.',
  );
  assert.equal(
    deviceSelectionSpecSchema.parse({ ...base, expiredAt: null }).expiredAt,
    null,
  );
  assert.equal(
    deviceSelectionSpecSchema.parse({
      ...base,
      expiredAt: '2026-10-18T12:00:00.000Z',
    }).expiredAt,
    '2026-10-18T12:00:00.000Z',
  );
  assert.throws(
    () =>
      deviceSelectionSpecSchema.parse({
        ...base,
        expiredAt: '2026-10-18T12:00:00',
      }),
    /expiredAt/,
  );
  assert.throws(
    () => deviceSelectionSpecSchema.parse({ ...base, expiredAt: 'yesterday' }),
    /expiredAt/,
  );
});

test('a missing bulk-actions grant answers 403 and audits access-denied', async () => {
  const audits = [];
  const request = {
    session: {
      ...session,
      identity: {
        ...session.identity,
        grants: [
          {
            action: 'devices:read',
            scope: { kind: 'district', customerId: customer },
          },
          {
            action: 'devices:write',
            scope: { kind: 'district', customerId: customer },
          },
        ],
      },
    },
    correlationId: '22222222-2222-4222-8222-222222222222',
  };
  await assert.rejects(
    authorizeAction(
      {
        phase: 3,
        audit: async (...args) => audits.push(args),
      },
      request.session,
      'devices:bulk-actions',
      { kind: 'district', customerId: customer },
      request.correlationId,
    ),
    (error) => {
      assert.ok(error instanceof ForbiddenException);
      assert.equal(error.getStatus(), 403);
      return true;
    },
  );
  assert.deepEqual(audits, [
    ['access-denied', request.correlationId, actor, 'devices:bulk-actions'],
  ]);
});

test('an expired selection answers 409 selection-expired with its expiry time', async () => {
  const changedAt = '2026-10-18T00:00:00.000Z';
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows: [] },
      },
      transaction: async () => ({}),
    },
    {
      get: async () =>
        JSON.stringify({
          terms: [[]],
          groups: [],
          additions: ['d1'],
          exceptions: [],
          changedAt,
        }),
    },
    unusedConfirmations,
    previewOptions(),
  );
  await assert.rejects(
    updates.preview(session, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), {
        reason: 'selection-expired',
        expiredAt: '2026-10-18T12:00:00.000Z',
      });
      return true;
    },
  );
});

test('an empty selection answers 422 nothing-selected', async () => {
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows: [] },
      },
      transaction: async () => ({}),
    },
    { get: async () => null },
    unusedConfirmations,
    previewOptions(),
  );
  await assert.rejects(
    updates.preview(session, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), { reason: 'nothing-selected' });
      return true;
    },
  );
});

test('the preview request refuses a value on Clear', () => {
  assert.throws(() =>
    deviceUpdatePreviewRequestSchema.parse({
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
      value: 'Room 12',
    }),
  );
});

test('a JSON document is staged and published as one artifact', async () => {
  const calls = [];
  const store = {
    stage: async (manifest, chunks) => {
      calls.push({ name: 'stage', manifest, chunks });
      return { ...manifest, sizeBytes: manifest.expectedSizeBytes };
    },
    publish: async (descriptor) => {
      calls.push({ name: 'publish', descriptor });
    },
  };
  const artifactId = await storeJsonDocument(store, { hello: 'world' });
  assert.equal(artifactId, calls[0].manifest.artifactId);
  const bytes = Buffer.concat(calls[0].chunks);
  assert.equal(bytes.toString(), '{"hello":"world"}\n');
  assert.equal(
    calls[0].manifest.expectedSha256,
    createHash('sha256').update(bytes).digest('hex'),
  );
  assert.equal(calls[1].name, 'publish');
});

test('the confirmation delegates to the write confirmer and answers its receipt', async () => {
  const calls = [];
  const confirmations = {
    async confirm(request) {
      calls.push(request);
      return { receipt: receipt(), existing: false };
    },
  };
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows: [] },
      },
      transaction: async () => {
        throw new Error('The write confirmer owns the transaction.');
      },
    },
    { get: async () => null },
    confirmations,
    previewOptions(),
  );
  const result = await updates.confirm(session, current, previewId, {
    manifestDigest: 'a'.repeat(64),
    acknowledged: true,
  });
  assert.deepEqual(calls, [
    {
      actorId: actor,
      permissionVersion: 1,
      customerId: customer,
      previewId,
      manifestDigest: 'a'.repeat(64),
      typedPhrase: null,
    },
  ]);
  assert.equal(result.existing, false);
  assert.equal(result.receipt.updateCount, 2);
});
test('an existing confirmation answers the stored receipt', async () => {
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows: [] },
      },
      transaction: async () => {
        throw new Error('The write confirmer owns the transaction.');
      },
    },
    { get: async () => null },
    {
      confirm: async () => ({
        receipt: receipt({ displayId: 'UPD-009' }),
        existing: true,
      }),
    },
    previewOptions(),
  );
  const result = await updates.confirm(session, current, previewId, {
    manifestDigest: 'a'.repeat(64),
    acknowledged: true,
  });
  assert.equal(result.existing, true);
  assert.equal(result.receipt.displayId, 'UPD-009');
});
test('a selection above the 100,000 cap answers 422 selection-too-large', async () => {
  const rows = Array.from({ length: 100_001 }, (_, index) => ({
    device_id: `device-${index}`,
    serial_number: `SN-${index}`,
    org_unit_path: '/School',
    observed_value: null,
    observed_at: null,
    removed_at: null,
  }));
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows },
      },
      transaction: async () => {
        throw new Error('No preview write is allowed.');
      },
    },
    {
      get: async () =>
        JSON.stringify({
          terms: [],
          groups: [],
          additions: ['device-1', 'device-2'],
          exceptions: [],
          changedAt: new Date().toISOString(),
        }),
    },
    unusedConfirmations,
    previewOptions(),
  );
  await assert.rejects(
    updates.preview(session, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.equal(error.getResponse().reason, 'selection-too-large');
      return true;
    },
  );
});

test('an unknown preview answers 404 preview-not-found', async () => {
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) =>
          text.includes('cc.entity_read_scope')
            ? { rows: [gateRow] }
            : { rows: [] },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    { get: async () => null },
    unusedConfirmations,
    previewOptions(),
  );
  await assert.rejects(
    updates.previewById(session, '33333333-3333-4333-8333-333333333333'),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.equal(error.getResponse().reason, 'preview-not-found');
      return true;
    },
  );
});

const jobId = '44444444-4444-4444-8444-444444444444';
test('a preview without change rows answers no changes and its conflict count', async () => {
  let reads = 0;
  const targets = previewTargets(
    [
      {
        device_id: 'd1',
        serial_number: 'SN-1',
        org_unit_path: '/School A',
        removed_at: null,
        last_entity_sync: '2026-10-23T12:00:01.000Z',
      },
      {
        device_id: 'd2',
        serial_number: 'SN-2',
        org_unit_path: '/School A',
        removed_at: null,
        last_entity_sync: '2026-10-23T12:00:01.000Z',
      },
      {
        device_id: 'd3',
        serial_number: 'SN-3',
        org_unit_path: '/School A',
        removed_at: null,
        last_entity_sync: '2026-10-23T12:00:01.000Z',
      },
    ],
    [{ field: 'annotatedLocation', mode: 'replace', value: 'Room 12' }],
  );
  for (const target of targets.slice(1)) {
    target.fields[0].disposition = 'conflict';
    target.disposition = 'conflict';
  }
  const { previews } = await seedPreview(targets, {
    changes: null,
    fieldChanges: 3,
  });
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          reads += 1;
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(previews),
  );
  const preview = await updates.previewById(session, previewId);
  assert.equal(reads, 0, 'The answer reads the preview summary file alone.');
  assert.equal(preview.changes, null);
  assert.equal(preview.conflicts, 2);
  assert.equal(preview.fieldChanges, 3);
});

const selectionJson = JSON.stringify({
  terms: [],
  groups: [],
  additions: ['d1'],
  exceptions: [],
  changedAt: new Date().toISOString(),
});

test('the preview open function freezes every target in files', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          return { rows: [device('d1')] };
        },
      },
      transaction: async () => {
        throw new Error('No PostgreSQL preview row is written.');
      },
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const result = await updates.preview(session, current, {
    ...key,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
    ],
  });
  const open = calls.find((call) =>
    call.text.includes('cc.open_device_preview'),
  );
  assert.ok(
    open,
    'The preview open runs through the SECURITY DEFINER function.',
  );
  assert.equal(open.values[3], 'annotated-location');
  assert.equal(open.values[4], 15);
  const frozen = seeded.store.summaries.get(result.previewId);
  const targets = seeded.store.targets.get(`${result.previewId}/0`);
  assert.deepEqual(
    targets[0].fields,
    [
      {
        field: 'annotatedLocation',
        requestedValue: 'Room 12',
        observedValue: null,
        baselineValue: null,
        disposition: 'eligible',
      },
    ],
    'The frozen target file carries its request and its baseline.',
  );
  assert.deepEqual(frozen.changes, [
    { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
  ]);
  assert.equal(frozen.selected, 1);
  assert.equal(frozen.eligible, 1);
  assert.equal(frozen.stale, false);
  assert.equal(frozen.refreshJobId, null);
  assert.equal(result.displayId, 'PV-001');
  assert.equal(result.eligible, 1);
});

test('a forbidden preview open answers 403 and writes no file', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push(text);
          if (text.includes('cc.open_device_preview'))
            return { rows: [{ result: { outcome: 'forbidden' } }] };
          return { rows: [device('d1')] };
        },
      },
      transaction: async () => {
        throw new Error('No file is written after a refusal.');
      },
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  await assert.rejects(
    updates.preview(session, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 403);
      return true;
    },
  );
  assert.match(calls.join('\n'), /cc\.open_device_preview/);
  assert.equal(seeded.store.summaries.size, 0);
  assert.equal(seeded.store.targets.size, 0);
});

test('a selection that resolves to no devices answers 422 nothing-selected', async () => {
  const calls = [];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push(text);
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No preview write is allowed.');
      },
    },
    cacheOf(async () =>
      JSON.stringify({
        terms: [
          [
            {
              field: 'serialNumber',
              operator: 'startsWith',
              value: 'ZZZ-no-device',
            },
          ],
        ],
        groups: [],
        additions: [],
        exceptions: [],
        changedAt: new Date().toISOString(),
      }),
    ),
    unusedConfirmations,
    previewOptions(),
  );
  await assert.rejects(
    updates.preview(session, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), { reason: 'nothing-selected' });
      return true;
    },
  );
  assert.equal(
    calls.some((text) => text.includes('cc.open_device_preview')),
    false,
  );
});

test('the preview route names the field and its limit for every over-limit value', () => {
  // The selection key of a preview route needs a UUID tab; `key` above is for the pure helpers.
  const routeKey = {
    gridId: 'devices',
    tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  };
  const body = (field, mode, value) => ({
    ...routeKey,
    changes: [{ field, mode, value }],
  });
  const refused = (input) => {
    try {
      previewInput(input);
    } catch (failure) {
      assert.ok(
        failure instanceof BadRequestException,
        'A refused change answers with a 400.',
      );
      return failure.getResponse();
    }
    return assert.fail('The preview input accepted an over-limit value.');
  };

  // A body of 65,537 UTF-16 units answers the field label and its own limit (review R1).
  const huge = 'x'.repeat(65_537);
  const rows = [
    ['annotatedLocation', 'replace', huge, 'Annotated location', 200],
    ['annotatedUser', 'replace', huge, 'Annotated user', 100],
    ['notes', 'replace', huge, 'Notes', 500],
    [
      'orgUnitPath',
      'move',
      `/${'a'.repeat(65_536)}`,
      'Organization unit',
      4096,
    ],
  ];
  for (const [field, mode, value, label, limit] of rows) {
    const answer = refused(body(field, mode, value));
    assert.equal(answer.reason, 'invalid-change');
    assert.match(answer.message, new RegExp(label));
    assert.match(answer.message, new RegExp(String(limit)));
  }

  // The ordinary N+1 value keeps the same answer.
  const overByOne = refused(body('notes', 'replace', 'x'.repeat(501)));
  assert.equal(overByOne.reason, 'invalid-change');
  assert.equal(overByOne.message, 'Notes holds 1 to 500 characters.');

  // A supplementary character counts as one code point: 100 preview, 101 refuse.
  const fourByteCharacter = '\u{1D306}';
  const accepted = previewInput(
    body('annotatedUser', 'replace', fourByteCharacter.repeat(100)),
  );
  assert.deepEqual(accepted.changes, [
    {
      field: 'annotatedUser',
      mode: 'replace',
      value: fourByteCharacter.repeat(100),
    },
  ]);
  const refusedSupplementary = refused(
    body('annotatedUser', 'replace', fourByteCharacter.repeat(101)),
  );
  assert.equal(refusedSupplementary.reason, 'invalid-change');
  assert.equal(
    refusedSupplementary.message,
    'Annotated user holds 1 to 100 characters.',
  );
});

// ---------------------------------------------------------------------------------------------
// The edit list: fresh rows, the compare of section 4, and the duplicate warning of section 6.
// ---------------------------------------------------------------------------------------------

/** One stored row, as the fresh read leaves it in Postgres. */
const freshRow = (deviceId, extra = {}) => ({
  device_id: deviceId,
  serial_number: `SN-${deviceId}`,
  org_unit_path: '/School A',
  asset_tag: null,
  annotated_location: null,
  annotated_user: null,
  notes: null,
  removed_at: null,
  last_entity_sync: '2026-10-23T12:00:01.000Z',
  ...extra,
});
const edit = (deviceId, field, mode, value, baselineValue) =>
  value === undefined
    ? { deviceId, field, mode, baselineValue: baselineValue ?? null }
    : { deviceId, field, mode, value, baselineValue: baselineValue ?? null };

test('the edit compare takes the first match of the table: removed, invalid, unchanged, conflict, eligible', () => {
  const rows = [
    freshRow('d1', {
      removed_at: new Date('2026-10-23T11:00:00.000Z'),
      notes: 'Room 12',
    }),
    freshRow('bad id!'),
    freshRow('d2', { notes: 'Room 12' }),
    freshRow('d3', { notes: 'Room 12' }),
    freshRow('d4', { notes: 'Room 12' }),
    freshRow('d5'),
    freshRow('d6', { notes: 'Room 12' }),
  ];
  const targets = editPreviewTargets(rows, [
    edit('d1', 'notes', 'replace', 'Room 9', 'Room 12'),
    edit('bad id!', 'notes', 'replace', 'Room 9', null),
    // C equals R: Google already holds the request.
    edit('d2', 'notes', 'replace', 'Room 12', null),
    // C differs from B: the value changed since the edit began.
    edit('d3', 'notes', 'replace', 'Room 9', 'Room 9'),
    // C equals B: the edit is eligible.
    edit('d4', 'notes', 'replace', 'Room 9', 'Room 12'),
    // A null baseline and a null current value are equal.
    edit('d5', 'notes', 'replace', 'Room 9', null),
    // A current value against a null baseline is a conflict.
    edit('d6', 'notes', 'replace', 'Room 9', null),
  ]);

  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.exclusionReason,
      target.fields[0].disposition,
    ]),
    [
      ['bad id!', 'excluded', 'invalid-device-id', 'excluded'],
      ['d1', 'excluded', 'removed', 'excluded'],
      ['d2', 'unchanged', null, 'unchanged'],
      ['d3', 'conflict', null, 'conflict'],
      ['d4', 'eligible', null, 'eligible'],
      ['d5', 'eligible', null, 'eligible'],
      ['d6', 'conflict', null, 'conflict'],
    ],
  );
  assert.equal(
    targets[0].fields[0].baselineValue,
    null,
    'The row keeps the baseline that the edit carried.',
  );
  assert.equal(
    targets[1].fields[0].observedValue,
    'Room 12',
    'The row keeps the value that the fresh read observed.',
  );
  assert.deepEqual(
    targets[1].fields[0],
    {
      field: 'notes',
      requestedValue: 'Room 9',
      observedValue: 'Room 12',
      baselineValue: 'Room 12',
      disposition: 'excluded',
    },
    'An excluded device excludes every field row.',
  );
});

test('a device follows the first row match: excluded, then conflict, then eligible, else unchanged', () => {
  const rows = [freshRow('d1', { notes: 'N', annotated_user: 'U' })];
  const disposition = (edits) => editPreviewTargets(rows, edits)[0].disposition;

  assert.equal(
    disposition([
      edit('d1', 'annotatedUser', 'replace', 'U', null),
      edit('d1', 'notes', 'replace', 'N', null),
    ]),
    'unchanged',
  );
  assert.equal(
    disposition([
      edit('d1', 'annotatedUser', 'replace', 'U', null),
      edit('d1', 'notes', 'replace', 'Next', 'N'),
    ]),
    'eligible',
  );
  assert.equal(
    disposition([
      edit('d1', 'annotatedUser', 'replace', 'U', null),
      edit('d1', 'notes', 'replace', 'Next', 'Room 12'),
    ]),
    'conflict',
  );
});

test('the edit compare keeps text exact and compares paths without case', () => {
  const rows = [freshRow('d1', { org_unit_path: '/School A' })];
  const [target] = editPreviewTargets(rows, [
    edit('d1', 'orgUnitPath', 'move', '/school a', '/SCHOOL A'),
  ]);
  assert.equal(
    target.fields[0].disposition,
    'unchanged',
    'A path that differs only by case already holds the request.',
  );

  const [eligible] = editPreviewTargets(rows, [
    edit('d1', 'orgUnitPath', 'move', '/School B', '/school a'),
  ]);
  assert.equal(
    eligible.fields[0].disposition,
    'eligible',
    'A baseline that differs by case from the current path still equals it.',
  );

  const [text] = editPreviewTargets(
    [freshRow('d1', { notes: 'Room 12' })],
    [edit('d1', 'notes', 'replace', 'room 12', 'Room 12')],
  );
  assert.equal(
    text.fields[0].disposition,
    'eligible',
    'Text compares exactly, so a different case is a change.',
  );
});

test('a target lists one row per edit, in contract order, sorted by device ID', () => {
  const targets = editPreviewTargets(
    [freshRow('d2'), freshRow('d1')],
    [
      edit('d2', 'notes', 'replace', 'N', null),
      edit('d1', 'annotatedAssetId', 'replace', 'AT-1', null),
      edit('d2', 'annotatedLocation', 'replace', 'L', null),
      edit('d1', 'annotatedLocation', 'replace', 'L', null),
    ],
  );
  assert.deepEqual(
    targets.map((target) => target.deviceId),
    ['d1', 'd2'],
  );
  assert.deepEqual(
    targets.map((target) => target.fields.map((field) => field.field)),
    [
      ['annotatedLocation', 'annotatedAssetId'],
      ['annotatedLocation', 'notes'],
    ],
  );
  assert.deepEqual(
    targets.map((target) => target.ordinal),
    [0, 1],
  );
  assert.equal(targets[0].observedAt, '2026-10-23T12:00:01.000Z');
});

test('the edit preview freezes no change list and stores every row value', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const rows = [freshRow('d1', { notes: 'Old note' })];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          if (
            text.includes('FROM cc.devices d') &&
            !text.includes('d.serial_number')
          )
            return { rows: [{ device_id: 'd1' }] };
          if (text.includes('outside_write_scope')) return { rows };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const edits = [
    edit('d1', 'notes', 'replace', 'New note', 'Old note'),
    edit('d1', 'annotatedAssetId', 'replace', 'AT-9', null),
  ];
  const preview = await updates.editPreview(session, current, { edits });

  assert.equal(
    preview.changes,
    null,
    'An edit preview answers no change list.',
  );
  const frozen = seeded.store.summaries.get(preview.previewId);
  const targets = seeded.store.targets.get(`${preview.previewId}/0`);
  assert.equal(frozen.changes, null, 'A null change list marks an edit list.');
  assert.equal(frozen.selected, 1);
  assert.equal(frozen.eligible, 1);
  assert.equal(frozen.fieldChanges, 2);
  assert.deepEqual(
    targets,
    [
      {
        ordinal: 0,
        deviceId: 'd1',
        serialNumber: 'SN-d1',
        orgUnitPath: '/School A',
        observedAt: '2026-10-23T12:00:01.000Z',
        disposition: 'eligible',
        exclusionReason: null,
        fields: [
          {
            field: 'annotatedAssetId',
            requestedValue: 'AT-9',
            observedValue: null,
            baselineValue: null,
            disposition: 'eligible',
          },
          {
            field: 'notes',
            requestedValue: 'New note',
            observedValue: 'Old note',
            baselineValue: 'Old note',
            disposition: 'eligible',
          },
        ],
      },
    ],
    'Every row stores its request, its observation, and its baseline.',
  );
  assert.equal(
    frozen.manifestDigest,
    manifestDigest(editPreviewTargets(rows, edits)),
    'The digest covers the edit-list targets.',
  );
  assert.equal(
    calls.some(
      (call) =>
        call.text.includes('cc.open_device_preview') &&
        call.values[3] === 'annotated-location',
    ),
    true,
    'The edit preview opens one display number without storing a row.',
  );
});

test('a conflict preview is created, and only confirmation refuses it', async () => {
  const seeded = memoryPreviewStore();
  const rows = [freshRow('d1', { notes: 'Someone else' })];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          if (
            text.includes('FROM cc.devices d') &&
            !text.includes('d.serial_number')
          )
            return { rows: [{ device_id: 'd1' }] };
          if (text.includes('outside_write_scope')) return { rows };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const preview = await updates.editPreview(session, current, {
    edits: [edit('d1', 'notes', 'replace', 'New', 'Stale')],
  });
  assert.equal(preview.conflicts, 1);
  assert.equal(preview.eligible, 0);
  assert.equal(preview.fieldChanges, 0);
});

test('the edit preview input answers the first refusal with its field label', () => {
  assert.throws(
    () =>
      editPreviewInput({
        edits: [edit('d1', 'annotatedAssetId', 'clear')],
      }),
    (error) => {
      assert.ok(error instanceof BadRequestException);
      assert.deepEqual(error.getResponse(), {
        reason: 'invalid-change',
        message: 'Asset tag offers Replace only.',
      });
      return true;
    },
  );
  // An edit whose request equals its baseline changes nothing.
  assert.throws(
    () =>
      editPreviewInput({ edits: [edit('d1', 'notes', 'replace', 'N', 'N')] }),
    (error) => {
      assert.deepEqual(error.getResponse(), {
        reason: 'invalid-change',
        message: 'Notes already holds this value.',
      });
      return true;
    },
  );
  assert.deepEqual(
    editPreviewInput({
      edits: [edit('d1', 'notes', 'replace', 'N', 'Old')],
    }).edits,
    [
      {
        deviceId: 'd1',
        field: 'notes',
        mode: 'replace',
        value: 'N',
        baselineValue: 'Old',
      },
    ],
  );
});

/** One frozen Asset tag row of the targets page. */
const assetPageRow = (deviceId, requested, extra = {}) => ({
  ordinal: Number(deviceId.slice(1)) - 1,
  device_id: deviceId,
  serial_number: `SN-${deviceId}`,
  org_unit_path: '/School A',
  field: 'annotatedAssetId',
  requested_value: requested,
  observed_value: null,
  baseline_value: null,
  disposition: 'eligible',
  exclusion_reason: null,
  ...extra,
});

/** One target file record for a single-field page row. */
const targetOfPageRow = (row) => ({
  ordinal: row.ordinal,
  deviceId: row.device_id,
  serialNumber: row.serial_number,
  orgUnitPath: row.org_unit_path,
  observedAt: null,
  disposition: row.disposition,
  exclusionReason: row.exclusion_reason ?? null,
  fields: [
    {
      field: row.field,
      requestedValue: row.requested_value,
      observedValue: row.observed_value,
      baselineValue: row.baseline_value,
      disposition: row.disposition,
    },
  ],
});

/** The targets read with the duplicate lookup of addendum section 6. */
async function duplicateUpdates({
  page,
  frozen = page,
  holders,
  scopeSession = session,
}) {
  const calls = [];
  const { previews } = await seedPreview(frozen.map(targetOfPageRow));
  const database = {
    connection: {
      query: async (text, values) => {
        if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
        calls.push({ text, values });
        if (text.includes('d.asset_tag=ANY')) return { rows: holders };
        return { rows: page };
      },
    },
    transaction: async () => ({}),
  };
  const updates = new DeviceUpdates(
    database,
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(previews),
  );
  return { updates, calls, scopeSession };
}

const duplicatesOf = async (harness, limit = 100) =>
  (
    await harness.updates.targets(
      session,
      previewId,
      undefined,
      undefined,
      limit,
    )
  ).targets.map((target) => [target.deviceId, target.duplicateSerialNumber]);

const duplicateDetailsOf = async (harness, sessionUsed = session) =>
  (
    await harness.updates.targets(
      sessionUsed,
      previewId,
      undefined,
      undefined,
      100,
    )
  ).targets.map((target) => [
    target.deviceId,
    target.duplicateSerialNumber,
    target.duplicateOutsideAccess,
  ]);

test('a request equal to another device Asset tag names that serial number', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2')],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd3',
        serial_number: 'SN-d3',
        in_scope: true,
      },
    ],
  });
  assert.deepEqual(await duplicatesOf(harness), [['d1', 'SN-d3']]);
  assert.deepEqual(
    harness.calls.find((call) => call.text.includes('d.asset_tag=ANY')).values,
    [customer, ['AT-2']],
    'The lookup asks the index for the requested tag alone.',
  );
});

test('a swap of two Asset tags names no device', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2'), assetPageRow('d2', 'AT-1')],
    holders: [
      {
        asset_tag: 'AT-1',
        device_id: 'd1',
        serial_number: 'SN-d1',
        in_scope: true,
      },
      {
        asset_tag: 'AT-2',
        device_id: 'd2',
        serial_number: 'SN-d2',
        in_scope: true,
      },
    ],
  });
  assert.deepEqual(await duplicatesOf(harness), [
    ['d1', null],
    ['d2', null],
  ]);
});

test('a device that this preview moves to another tag holds no duplicate', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2')],
    frozen: [assetPageRow('d1', 'AT-2'), assetPageRow('d2', 'AT-9')],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd2',
        serial_number: 'SN-d2',
        in_scope: true,
      },
    ],
  });
  assert.deepEqual(
    await duplicatesOf(harness, 1),
    [['d1', null]],
    'The frozen target outside the requested page still clears the duplicate.',
  );
});

test('another row of the preview with the same request counts as a duplicate', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2'), assetPageRow('d2', 'AT-2')],
    holders: [],
  });
  assert.deepEqual(await duplicatesOf(harness), [
    ['d1', 'SN-d2'],
    ['d2', 'SN-d1'],
  ]);
});

test('the duplicate warning never fills a non-Asset row or a blocked row', async () => {
  const harness = await duplicateUpdates({
    page: [
      {
        ...assetPageRow('d1', null),
        field: 'notes',
        requested_value: 'Room 9',
        disposition: 'conflict',
      },
      assetPageRow('d2', 'AT-2', { disposition: 'unchanged' }),
    ],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd3',
        serial_number: 'SN-d3',
        in_scope: true,
      },
    ],
  });
  assert.deepEqual(await duplicatesOf(harness), [
    ['d1', null],
    ['d2', null],
  ]);
  assert.equal(
    harness.calls.some((call) => call.text.includes('d.asset_tag=ANY')),
    false,
    'No lookup runs when the page holds no eligible Asset tag request.',
  );
});

test('Ruling 6: staleDeviceIds keeps unchanged and status-excluded targets and skips removed and invalid IDs', () => {
  const now = Date.parse('2026-12-12T12:00:00.000Z');
  const old = '2026-12-10T00:00:00.000Z';
  const fresh = '2026-12-12T11:00:00.000Z';
  const targets = [
    {
      deviceId: 'a',
      disposition: 'eligible',
      exclusionReason: null,
      observedAt: old,
    },
    {
      deviceId: 'b',
      disposition: 'unchanged',
      exclusionReason: null,
      observedAt: old,
    },
    {
      deviceId: 'c',
      disposition: 'excluded',
      exclusionReason: 'device-active',
      observedAt: old,
    },
    {
      deviceId: 'd',
      disposition: 'conflict',
      exclusionReason: null,
      observedAt: null,
    },
    {
      deviceId: 'e',
      disposition: 'eligible',
      exclusionReason: null,
      observedAt: fresh,
    },
    {
      deviceId: 'f',
      disposition: 'excluded',
      exclusionReason: 'removed',
      observedAt: old,
    },
    {
      deviceId: 'g',
      disposition: 'excluded',
      exclusionReason: 'invalid-device-id',
      observedAt: old,
    },
  ];
  assert.deepEqual(staleDeviceIds(targets, now), ['a', 'b', 'c', 'd']);
});

test('a stale selection refreshes eligible and unchanged targets except removed and invalid IDs', async () => {
  const calls = [];
  const events = [];
  const dispatched = [];
  const seeded = memoryPreviewStore();
  const job = '77777777-7777-4777-8777-777777777777';
  const staleAt = '2020-01-01T00:00:00.000Z';
  const freshAt = new Date().toISOString();
  const rows = [
    device('d1', { last_entity_sync: staleAt, notes: null }),
    device('d2', { last_entity_sync: freshAt, notes: null }),
    device('d3', { last_entity_sync: staleAt, notes: 'Same' }),
    device('d4', {
      last_entity_sync: staleAt,
      notes: null,
      removed_at: '2020-02-01T00:00:00.000Z',
    }),
    device('bad id', { last_entity_sync: staleAt, notes: null }),
  ];
  const state = JSON.stringify({
    terms: [],
    groups: [],
    additions: ['d1', 'd2', 'd3', 'd4', 'bad id'],
    exceptions: [],
    changedAt: freshAt,
  });
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          if (text.includes('cc.open_device_preview')) {
            events.push('open');
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: freshAt,
                    expiresAt: new Date(Date.now() + 900_000).toISOString(),
                  },
                },
              ],
            };
          }
          return { rows };
        },
      },
      transaction: async () => {
        throw new Error('No PostgreSQL preview row is written.');
      },
    },
    cacheOf(async () => state),
    unusedConfirmations,
    {
      ...previewOptions(seeded.previews),
      refresh: {
        dispatch: async (...args) => {
          events.push('dispatch');
          dispatched.push(args);
          return job;
        },
      },
    },
  );
  const result = await updates.preview(
    session,
    current,
    {
      ...key,
      changes: [{ field: 'notes', mode: 'replace', value: 'Same' }],
    },
    'corr-stale',
  );
  assert.deepEqual(dispatched, [
    [session, customer, ['d1', 'd3'], 'corr-stale'],
  ]);
  assert.deepEqual(
    events,
    ['open', 'dispatch'],
    'The preview opens once, then starts one refresh for its stale targets.',
  );
  assert.equal(result.stale, true);
  assert.equal(result.refreshJobId, job);
  const frozen = seeded.store.summaries.get(result.previewId);
  assert.equal(frozen.stale, true);
  assert.equal(frozen.refreshJobId, job);
  const read = await updates.previewById(session, result.previewId);
  assert.equal(
    read.refreshJobId,
    job,
    'GET answers the stored refresh job ID.',
  );
  assert.equal(frozen.oldestObservedAt, staleAt);
  const targets = seeded.store.targets.get(`${result.previewId}/0`);
  assert.equal(
    targets.find((target) => target.deviceId === 'd3').disposition,
    'unchanged',
  );
  assert.equal(
    calls.some((call) =>
      /(?:INSERT\s+INTO|UPDATE\s+cc\.|DELETE\s+FROM)/i.test(call.text),
    ),
    false,
    'No preview row is written to the database.',
  );
});

test('a failed refresh start leaves the stale preview readable without a refresh job ID', async () => {
  const dispatched = [];
  const seeded = memoryPreviewStore();
  const freshAt = new Date().toISOString();
  const state = JSON.stringify({
    terms: [],
    groups: [],
    additions: ['d1'],
    exceptions: [],
    changedAt: freshAt,
  });
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: freshAt,
                    expiresAt: new Date(Date.now() + 900_000).toISOString(),
                  },
                },
              ],
            };
          return {
            rows: [
              device('d1', { last_entity_sync: '2020-01-01T00:00:00.000Z' }),
            ],
          };
        },
      },
      transaction: async () => {
        throw new Error('No PostgreSQL preview row is written.');
      },
    },
    cacheOf(async () => state),
    unusedConfirmations,
    {
      ...previewOptions(seeded.previews),
      refresh: {
        dispatch: async (...args) => {
          dispatched.push(args);
          return null;
        },
      },
    },
  );
  const result = await updates.preview(session, current, {
    ...key,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
    ],
  });
  assert.equal(dispatched.length, 1);
  assert.equal(result.stale, true);
  assert.equal(result.refreshJobId, null);
  const frozen = seeded.store.summaries.get(result.previewId);
  assert.equal(frozen.stale, true);
  assert.equal(frozen.refreshJobId, null);
  assert.ok(seeded.store.targets.get(`${result.previewId}/0`));
});

test('a fresh selection starts no refresh', async () => {
  let dispatched = 0;
  const seeded = memoryPreviewStore();
  const freshAt = new Date().toISOString();
  const state = JSON.stringify({
    terms: [],
    groups: [],
    additions: ['d1'],
    exceptions: [],
    changedAt: freshAt,
  });
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: freshAt,
                    expiresAt: new Date(Date.now() + 900_000).toISOString(),
                  },
                },
              ],
            };
          return { rows: [device('d1', { last_entity_sync: freshAt })] };
        },
      },
      transaction: async () => {
        throw new Error('No PostgreSQL preview row is written.');
      },
    },
    cacheOf(async () => state),
    unusedConfirmations,
    {
      ...previewOptions(seeded.previews),
      refresh: {
        dispatch: async () => {
          dispatched += 1;
          throw new Error('A fresh preview starts no refresh.');
        },
      },
    },
  );
  const result = await updates.preview(session, current, {
    ...key,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
    ],
  });
  assert.equal(dispatched, 0);
  assert.equal(result.stale, false);
  assert.equal(result.refreshJobId, null);
});

test('another creator reads 404 and an expired preview answers 410 with expiresAt', async () => {
  const database = {
    connection: {
      query: async (text) =>
        text.includes('cc.entity_read_scope')
          ? { rows: [gateRow] }
          : { rows: [] },
    },
    transaction: async () => {
      throw new Error('No write is allowed.');
    },
  };
  const other = await seedPreview([], {
    createdBy: '22222222-2222-4222-8222-222222222222',
  });
  const otherUpdates = new DeviceUpdates(
    database,
    { get: async () => null },
    unusedConfirmations,
    previewOptions(other.previews),
  );
  await assert.rejects(
    otherUpdates.previewById(session, previewId),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.equal(error.getResponse().reason, 'preview-not-found');
      return true;
    },
  );
  const expiredAt = '2020-01-01T00:00:00.000Z';
  const expired = await seedPreview([], { expiresAt: expiredAt });
  const expiredUpdates = new DeviceUpdates(
    database,
    { get: async () => null },
    unusedConfirmations,
    previewOptions(expired.previews),
  );
  for (const call of [
    () => expiredUpdates.previewById(session, previewId),
    () => expiredUpdates.targets(session, previewId, undefined, undefined, 100),
  ]) {
    await assert.rejects(call, (error) => {
      assert.equal(error.getStatus(), 410);
      assert.deepEqual(error.getResponse(), {
        reason: 'preview-expired',
        expiresAt: expiredAt,
      });
      return true;
    });
  }
});

test('the edit preview refuses an unknown device before opening a preview or writing a file', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  await assert.rejects(
    updates.editPreview(session, current, {
      edits: [edit('d9', 'notes', 'replace', 'New', 'Old')],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.equal(error.getResponse().reason, 'unknown-device');
      assert.deepEqual(error.getResponse().deviceIds, ['d9']);
      return true;
    },
  );
  assert.equal(calls.length, 2);
  assert.match(
    calls.find(
      (call) =>
        call.text.includes('FROM cc.devices d') &&
        !call.text.includes('d.serial_number'),
    ).text,
    /SELECT d\.device_id FROM cc\.devices d/,
  );
  assert.equal(seeded.store.summaries.size, 0);
  assert.equal(seeded.store.targets.size, 0);
});

test('the edit preview answers 503 when the inventory check or the row read fails', async () => {
  for (const failing of ['inventory', 'rows']) {
    const calls = [];
    const seeded = memoryPreviewStore();
    const updates = new DeviceUpdates(
      {
        connection: {
          query: async (text, values) => {
            if (text.includes('cc.entity_read_scope'))
              return { rows: [gateRow] };
            calls.push({ text, values });
            if (
              text.includes('FROM cc.devices d') &&
              !text.includes('d.serial_number')
            ) {
              if (failing === 'inventory')
                throw new Error('The database is gone.');
              return { rows: [{ device_id: 'd1' }] };
            }
            if (text.includes('outside_write_scope'))
              throw new Error('The database is gone.');
            if (text.includes('cc.open_device_preview'))
              throw new Error('The preview must not open.');
            return { rows: [] };
          },
        },
        transaction: async () => {
          throw new Error('No write is allowed.');
        },
      },
      cacheOf(async () => null),
      unusedConfirmations,
      previewOptions(seeded.previews),
    );
    await assert.rejects(
      updates.editPreview(session, current, {
        edits: [edit('d1', 'notes', 'replace', 'New', 'Old')],
      }),
      (error) => {
        assert.equal(error.getStatus(), 503);
        assert.equal(error.getResponse().reason, 'device-store-unavailable');
        return true;
      },
    );
    assert.equal(calls.length, failing === 'inventory' ? 1 : 2);
    assert.equal(
      calls.some((call) => call.text.includes('cc.open_device_preview')),
      false,
    );
    assert.equal(seeded.store.summaries.size, 0);
    assert.equal(seeded.store.targets.size, 0);
  }
});

test('the edit preview reads its stored rows with the fresh-read columns after the inventory check', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const rows = [freshRow('d1', { notes: 'Old note' })];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          if (
            text.includes('FROM cc.devices d') &&
            !text.includes('d.serial_number')
          )
            return { rows: [{ device_id: 'd1' }] };
          if (text.includes('outside_write_scope')) return { rows };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 900_000).toISOString(),
                  },
                },
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const result = await updates.editPreview(session, current, {
    edits: [edit('d1', 'notes', 'replace', 'New note', 'Old note')],
  });
  assert.equal(result.selected, 1);
  const deviceQueries = calls.filter(
    (call) =>
      call.text.includes('FROM cc.devices') &&
      !call.text.includes('cc.open_device_preview'),
  );
  assert.equal(
    deviceQueries.length,
    2,
    'One inventory check and one row read.',
  );
  assert.match(
    deviceQueries[0].text,
    /^SELECT d\.device_id FROM cc\.devices d/,
  );
  assert.equal(
    deviceQueries[1].text,
    `SELECT d.device_id,d.serial_number,d.org_unit_path,d.asset_tag,
                d.annotated_location,d.annotated_user,d.notes,d.removed_at,d.last_entity_sync,
                NOT (TRUE) AS outside_write_scope
                FROM cc.devices d
                WHERE d.customer_id=$1 AND d.device_id=ANY($2::text[])
                ORDER BY d.device_id`,
  );
  assert.deepEqual(deviceQueries[1].values, [customer, ['d1']]);
  const open = calls.findIndex((call) =>
    call.text.includes('cc.open_device_preview'),
  );
  assert.ok(open > 1, 'The open call follows both reads.');
  const frozen = seeded.store.summaries.get(result.previewId);
  assert.equal(
    frozen.oldestObservedAt,
    freshRow('d1').last_entity_sync,
    'The frozen observation time comes from the stored row.',
  );
});

/**
 * Review round 1 R1: a 1,000-target update chunk holds three copies of a 400-code-point
 * supplementary-character Notes value per target and exceeds the shared store's 4 MiB default.
 */
test('an update preview of 1,000 targets at the stored Notes bound writes and reads through the real store', async () => {
  const location = await mkdtemp(join(tmpdir(), 'cc-device-updates-boundary-'));
  try {
    // The stored Notes value sits at the 4,096 UTF-16 unit read bound and the requested value
    // at the 500-code-point write limit, both as four-byte supplementary characters.
    const stored = '😀'.repeat(2048);
    const requested = '😎'.repeat(500);
    assert.equal(stored.length, 4096);
    assert.equal(Buffer.byteLength(stored, 'utf8'), 8192);
    assert.equal([...requested].length, 500);
    const rows = Array.from({ length: 1000 }, (_, index) =>
      device(`d${String(index).padStart(4, '0')}`, { notes: stored }),
    );
    let answerRows = rows;
    const updates = new DeviceUpdates(
      {
        connection: {
          query: async (text) => {
            if (text.includes('cc.entity_read_scope'))
              return { rows: [gateRow] };
            if (text.includes('cc.open_device_preview'))
              return {
                rows: [
                  {
                    result: {
                      outcome: 'opened',
                      displayId: 'PV-001',
                      preparedAt: new Date().toISOString(),
                      expiresAt: new Date(Date.now() + 900_000).toISOString(),
                    },
                  },
                ],
              };
            return { rows: answerRows };
          },
        },
        transaction: async () => {
          throw new Error('No preview row is written.');
        },
      },
      cacheOf(async () => selectionJson),
      unusedConfirmations,
      previewOptions(new DevicePreviewFiles(new UserPreviewFiles(location))),
    );
    const preview = await updates.preview(session, current, {
      ...key,
      changes: [{ field: 'notes', mode: 'replace', value: requested }],
    });
    assert.equal(preview.selected, 1000);
    assert.equal(preview.eligible, 1000);
    const file = join(location, 'previews', preview.previewId, 'targets0.json');
    assert.ok(
      (await stat(file)).size > 4 * 1024 * 1024,
      'The frozen chunk exceeds the shared store default of 4 MiB.',
    );
    const page = await updates.targets(
      session,
      preview.previewId,
      undefined,
      undefined,
      100,
    );
    assert.equal(page.targets.length, 100);
    assert.equal(page.targets[0].observedValue, stored);
    assert.equal(page.targets[0].approvedValue, requested);
    assert.notEqual(page.nextCursor, null);

    // The ordinary control: a 100-target selection keeps working.
    answerRows = rows.slice(0, 100);
    const control = await updates.preview(session, current, {
      ...key,
      changes: [{ field: 'notes', mode: 'replace', value: requested }],
    });
    assert.equal(control.selected, 100);
    assert.equal(control.eligible, 100);
    const controlPage = await updates.targets(
      session,
      control.previewId,
      undefined,
      undefined,
      100,
    );
    assert.equal(controlPage.targets.length, 100);
    assert.equal(controlPage.nextCursor, null);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

/**
 * Review round 1 R1: 500 schema-valid edits with the stored Notes value at the accepted 4,096
 * UTF-16 unit read bound exceed the shared store's 4 MiB default.
 */
test('an edit preview of 500 targets at the stored Notes read bound writes and reads through the real store', async () => {
  const location = await mkdtemp(join(tmpdir(), 'cc-device-edit-boundary-'));
  try {
    const stored = '😀'.repeat(2048);
    assert.equal(
      stored.length,
      4096,
      'The stored Notes value is at the 4,096-unit bound.',
    );
    assert.equal(Buffer.byteLength(stored, 'utf8'), 8192);
    const rows = Array.from({ length: 500 }, (_, index) =>
      freshRow(`d${String(index).padStart(4, '0')}`, {
        notes: stored,
        last_entity_sync: new Date().toISOString(),
      }),
    );
    const edits = editPreviewInput({
      edits: rows.map((row) =>
        edit(row.device_id, 'notes', 'replace', 'New note', 'Old note'),
      ),
    }).edits;
    let answerRows = rows;
    const updates = new DeviceUpdates(
      {
        connection: {
          query: async (text) => {
            if (text.includes('cc.entity_read_scope'))
              return { rows: [gateRow] };
            if (text.includes('cc.open_device_preview'))
              return {
                rows: [
                  {
                    result: {
                      outcome: 'opened',
                      displayId: 'PV-002',
                      preparedAt: new Date().toISOString(),
                      expiresAt: new Date(Date.now() + 900_000).toISOString(),
                    },
                  },
                ],
              };
            if (
              text.includes('FROM cc.devices d') &&
              !text.includes('d.serial_number')
            )
              return {
                rows: answerRows.map((row) => ({ device_id: row.device_id })),
              };
            if (text.includes('outside_write_scope'))
              return { rows: answerRows };
            return { rows: [] };
          },
        },
        transaction: async () => {
          throw new Error('No preview row is written.');
        },
      },
      cacheOf(async () => null),
      unusedConfirmations,
      previewOptions(new DevicePreviewFiles(new UserPreviewFiles(location))),
    );
    const preview = await updates.editPreview(session, current, { edits });
    assert.equal(preview.selected, 500);
    assert.equal(preview.conflicts, 500);
    const file = join(location, 'previews', preview.previewId, 'targets0.json');
    assert.ok(
      (await stat(file)).size > 4 * 1024 * 1024,
      'The frozen chunk exceeds the shared store default of 4 MiB.',
    );
    const page = await updates.targets(
      session,
      preview.previewId,
      'conflict',
      undefined,
      100,
    );
    assert.equal(page.targets.length, 100);
    assert.equal(page.targets[0].observedValue, stored);
    assert.equal(page.targets[0].baselineValue, 'Old note');
    assert.equal(page.targets[0].approvedValue, 'New note');
    assert.equal(page.targets[0].disposition, 'conflict');

    // The ordinary control: a two-device edit preview keeps working.
    answerRows = rows.slice(0, 2);
    const control = await updates.editPreview(session, current, {
      edits: edits.slice(0, 2),
    });
    assert.equal(control.selected, 2);
    assert.equal(control.conflicts, 2);
    const controlPage = await updates.targets(
      session,
      control.previewId,
      undefined,
      undefined,
      100,
    );
    assert.equal(controlPage.targets.length, 2);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('the session coverage scopes the duplicate lookup and keeps an outside serial out', async () => {
  const scoped = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'all' },
      ],
    },
  };
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2')],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd3',
        serial_number: null,
        in_scope: false,
      },
    ],
    scopeSession: scoped,
  });
  const result = await harness.updates.targets(
    scoped,
    previewId,
    undefined,
    undefined,
    100,
  );
  assert.deepEqual(
    result.targets.map((target) => target.duplicateOutsideAccess),
    [true],
  );
  assert.equal(result.targets[0].duplicateSerialNumber, null);
  const lookup = harness.calls.find((call) =>
    call.text.includes('d.asset_tag=ANY'),
  );
  assert.deepEqual(lookup.values, [customer, ['AT-2'], actor, 'devices:read']);
  assert.match(lookup.text, /cc\.access_scope_paths/);
});

test('a duplicate inside the read scope names its serial and clears the outside flag', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2')],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd3',
        serial_number: 'SN-d3',
        in_scope: true,
      },
      {
        asset_tag: 'AT-2',
        device_id: 'd4',
        serial_number: null,
        in_scope: false,
      },
    ],
  });
  assert.deepEqual(await duplicateDetailsOf(harness), [['d1', 'SN-d3', false]]);
});

test('an all-coverage person gets no duplicate outside access answer', async () => {
  const harness = await duplicateUpdates({
    page: [assetPageRow('d1', 'AT-2')],
    holders: [
      {
        asset_tag: 'AT-2',
        device_id: 'd3',
        serial_number: 'SN-d3',
        in_scope: true,
      },
    ],
  });
  assert.deepEqual(await duplicateDetailsOf(harness), [['d1', 'SN-d3', false]]);
});

test('assetTagHoldersSql scopes serials through coverageTestClause', () => {
  const all = assetTagHoldersSql(customer, ['AT-2'], session);
  assert.deepEqual(all.values, [customer, ['AT-2']]);
  assert.match(all.text, /CASE WHEN TRUE THEN d\.serial_number/);
  assert.match(all.text, /\(TRUE\) AS in_scope/);

  const scopedSession = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [{ action: 'devices:read', coverage: 'scoped' }],
    },
  };
  const scoped = assetTagHoldersSql(customer, ['AT-2'], scopedSession);
  assert.deepEqual(scoped.values, [customer, ['AT-2'], actor, 'devices:read']);
  assert.match(scoped.text, /cc\.access_scope_paths/);

  const missing = assetTagHoldersSql(customer, ['AT-2'], {
    ...session,
    identity: { ...session.identity, assetCoverage: [] },
  });
  assert.match(missing.text, /CASE WHEN FALSE THEN d\.serial_number/);
  assert.match(missing.text, /\(FALSE\) AS in_scope/);
  assert.deepEqual(missing.values, [customer, ['AT-2']]);
});

test('countOutsideRead counts unique selected IDs the scoped read omitted but not domain people', () => {
  const readScope = (covers) => ({
    coverage: 'scoped',
    principalId: actor,
    actions: ['devices:read'],
    revision: 3,
    coversDomain: covers,
  });
  assert.equal(
    countOutsideRead(
      readScope(false),
      [{ device_id: 'd1' }],
      ['d1', 'gone', 'gone', 'outside', 'exception'],
      ['exception'],
    ),
    2,
  );
  assert.equal(countOutsideRead(readScope(true), [], ['gone', 'outside']), 0);
  assert.equal(
    countOutsideRead(
      { ...readScope(false), coverage: 'all', actions: [] },
      [],
      ['gone'],
    ),
    0,
  );
});

test('the M2 count adds one to selected and excluded with no outside identifier stored', async () => {
  const seeded = memoryPreviewStore();
  const calls = [];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope'))
            return {
              rows: [
                {
                  ...gateRow,
                  coverage: 'scoped',
                  scope_revision: 3,
                  covers_domain: false,
                },
              ],
            };
          calls.push({ text, values });
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          if (text.includes('FROM cc.device_sync_state'))
            return {
              rows: [
                device('d1', { outside_write_scope: false }),
                device('d2', { outside_write_scope: true }),
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () =>
      JSON.stringify({
        terms: [],
        groups: [],
        additions: ['d1', 'd2', 'd3-outside'],
        exceptions: [],
        changedAt: new Date().toISOString(),
      }),
    ),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const scoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
      ],
    },
  };
  const result = await updates.preview(scoped, current, {
    ...key,
    changes: [
      { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
    ],
  });
  assert.equal(result.selected, 3);
  assert.equal(result.eligible, 1);
  assert.equal(result.excluded, 2);
  const summary = seeded.store.summaries.get(result.previewId);
  assert.equal(summary.selected, 3);
  assert.equal(summary.excluded, 2);
  assert.equal(summary.scopeRevision, 3);
  assert.equal(JSON.stringify(summary).includes('d3-outside'), false);
  assert.equal(
    JSON.stringify([...seeded.store.targets.values()]).includes('d3-outside'),
    false,
  );
  const selection = calls.find((call) =>
    call.text.includes('FROM cc.device_sync_state'),
  );
  assert.match(selection.text, /cc\.access_scope_paths/);
  assert.ok(selection.values.includes('devices:read'));
  assert.ok(selection.values.includes('devices:write'));
  assert.ok(selection.values.includes('devices:bulk-actions'));
  assert.ok(selection.values.includes(actor));
});

test('a scoped selection of outside, deleted, and crafted IDs gives the same answer', async () => {
  const run = async (id) => {
    const seeded = memoryPreviewStore();
    const updates = new DeviceUpdates(
      {
        connection: {
          query: async (text) => {
            if (text.includes('cc.entity_read_scope'))
              return {
                rows: [
                  {
                    ...gateRow,
                    coverage: 'scoped',
                    scope_revision: 3,
                    covers_domain: false,
                  },
                ],
              };
            if (text.includes('cc.open_device_preview'))
              return {
                rows: [
                  {
                    result: {
                      outcome: 'opened',
                      displayId: 'PV-001',
                      preparedAt: '2026-10-23T12:00:00.000Z',
                      expiresAt: '2026-10-23T12:15:00.000Z',
                    },
                  },
                ],
              };
            return { rows: [] };
          },
        },
        transaction: async () => ({}),
      },
      cacheOf(async () =>
        JSON.stringify({
          terms: [],
          groups: [],
          additions: [id],
          exceptions: [],
          changedAt: new Date().toISOString(),
        }),
      ),
      unusedConfirmations,
      previewOptions(seeded.previews),
    );
    const scoped = {
      ...session,
      identity: {
        ...session.identity,
        scopeRevision: 3,
        assetCoverage: [
          { action: 'devices:read', coverage: 'scoped' },
          { action: 'devices:bulk-actions', coverage: 'scoped' },
          { action: 'devices:write', coverage: 'scoped' },
        ],
      },
    };
    const result = await updates.preview(scoped, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    });
    const summary = seeded.store.summaries.get(result.previewId);
    return {
      selected: summary.selected,
      eligible: summary.eligible,
      excluded: summary.excluded,
      conflicts: summary.conflicts,
      targets: [...seeded.store.targets.values()],
      response: JSON.stringify(result),
    };
  };
  const deleted = await run('deleted-id');
  const outside = await run('outside-id');
  const crafted = await run('crafted-id');
  assert.equal(deleted.selected, 1);
  assert.equal(deleted.excluded, 1);
  assert.deepEqual(deleted.targets, []);
  assert.deepEqual(outside.targets, []);
  assert.deepEqual(crafted.targets, []);
  for (const answer of [deleted, outside, crafted])
    assert.deepEqual(
      {
        selected: answer.selected,
        eligible: answer.eligible,
        excluded: answer.excluded,
        conflicts: answer.conflicts,
      },
      {
        selected: deleted.selected,
        eligible: deleted.eligible,
        excluded: deleted.excluded,
        conflicts: deleted.conflicts,
      },
    );
  for (const [answer, id] of [
    [deleted, 'deleted-id'],
    [outside, 'outside-id'],
    [crafted, 'crafted-id'],
  ])
    assert.equal(answer.response.includes(id), false);
});

test('a scoped selection with no rows and no outside count answers nothing-selected', async () => {
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope'))
            return {
              rows: [
                {
                  ...gateRow,
                  coverage: 'scoped',
                  scope_revision: 3,
                  covers_domain: false,
                },
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () =>
      JSON.stringify({
        terms: [
          [
            {
              field: 'serialNumber',
              operator: 'startsWith',
              value: 'ZZZ-no-device',
            },
          ],
        ],
        groups: [],
        additions: [],
        exceptions: [],
        changedAt: new Date().toISOString(),
      }),
    ),
    unusedConfirmations,
    previewOptions(),
  );
  const scoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
      ],
    },
  };
  await assert.rejects(
    updates.preview(scoped, current, {
      ...key,
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), { reason: 'nothing-selected' });
      return true;
    },
  );
});

test('outside-write-scope wins over removed and invalid reasons in both target builders', () => {
  const rows = [
    device('bad id!', {
      outside_write_scope: true,
      removed_at: new Date(),
    }),
  ];
  const preview = previewTargets(rows, [
    { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
  ]);
  assert.equal(preview[0].disposition, 'excluded');
  assert.equal(preview[0].exclusionReason, 'outside-write-scope');
  const editTargets = editPreviewTargets(rows, [
    edit('bad id!', 'notes', 'replace', 'Next', null),
  ]);
  assert.equal(editTargets[0].disposition, 'excluded');
  assert.equal(editTargets[0].exclusionReason, 'outside-write-scope');
});

test('the edit preview counts an outside or deleted ID without storing it', async () => {
  const run = async (id) => {
    const seeded = memoryPreviewStore();
    const calls = [];
    const updates = new DeviceUpdates(
      {
        connection: {
          query: async (text, values) => {
            if (text.includes('cc.entity_read_scope'))
              return {
                rows: [
                  {
                    ...gateRow,
                    coverage: 'scoped',
                    scope_revision: 3,
                    covers_domain: false,
                  },
                ],
              };
            calls.push({ text, values });
            if (text.includes('cc.open_device_preview'))
              return {
                rows: [
                  {
                    result: {
                      outcome: 'opened',
                      displayId: 'PV-001',
                      preparedAt: '2026-10-23T12:00:00.000Z',
                      expiresAt: '2026-10-23T12:15:00.000Z',
                    },
                  },
                ],
              };
            if (
              text.includes('FROM cc.devices d') &&
              !text.includes('d.serial_number')
            )
              return { rows: [] };
            return { rows: [] };
          },
        },
        transaction: async () => ({}),
      },
      cacheOf(async () => null),
      unusedConfirmations,
      previewOptions(seeded.previews),
    );
    const scoped = {
      ...session,
      identity: {
        ...session.identity,
        scopeRevision: 3,
        assetCoverage: [
          { action: 'devices:read', coverage: 'scoped' },
          { action: 'devices:bulk-actions', coverage: 'scoped' },
          { action: 'devices:write', coverage: 'scoped' },
        ],
      },
    };
    const result = await updates.editPreview(scoped, current, {
      edits: [edit(id, 'notes', 'replace', 'Next', null)],
    });
    const summary = seeded.store.summaries.get(result.previewId);
    return { summary, calls, seeded, result };
  };
  const deleted = await run('deleted-id');
  const outside = await run('outside-id');
  const crafted = await run('crafted-id');
  for (const answer of [deleted, outside, crafted]) {
    assert.equal(answer.summary.selected, 1);
    assert.equal(answer.summary.excluded, 1);
    assert.deepEqual([...answer.seeded.store.targets.values()], []);
  }
  for (const [answer, id] of [
    [deleted, 'deleted-id'],
    [outside, 'outside-id'],
    [crafted, 'crafted-id'],
  ])
    assert.equal(JSON.stringify(answer.summary).includes(id), false);
  assert.equal(
    deleted.calls.some((call) => call.text.includes('cc.open_device_preview')),
    true,
  );
  assert.equal(
    deleted.calls
      .find(
        (call) =>
          call.text.includes('FROM cc.devices d') &&
          !call.text.includes('d.serial_number'),
      )
      .text.includes('cc.access_scope_paths'),
    true,
    'The scoped known check carries its scope clause.',
  );
  const deviceReads = deleted.calls.filter(
    (call) =>
      call.text.includes('FROM cc.devices d') &&
      !call.text.includes('cc.open_device_preview') &&
      !call.text.includes('cc.entity_read_scope'),
  );
  assert.equal(deviceReads.length, 2, 'One known check and one row read.');
  for (const query of deviceReads) {
    assert.match(query.text, /cc\.access_scope_paths/);
    assert.ok(query.values.includes('devices:read'));
  }
});

test('a whole-domain person with a scoped asset coverage keeps 422 unknown-device', async () => {
  let opened = false;
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope'))
            return {
              rows: [
                {
                  ...gateRow,
                  coverage: 'scoped',
                  scope_revision: 3,
                  covers_domain: true,
                },
              ],
            };
          if (text.includes('cc.open_device_preview')) opened = true;
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(),
  );
  const sessionScoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
      ],
    },
  };
  await assert.rejects(
    updates.editPreview(sessionScoped, current, {
      edits: [edit('ghost', 'notes', 'replace', 'Next', null)],
    }),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), {
        reason: 'unknown-device',
        deviceIds: ['ghost'],
      });
      return true;
    },
  );
  assert.equal(opened, false);
});

test('the move rule refuses the first destination outside the write scope and writes no file', async () => {
  const calls = [];
  const staged = [];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          calls.push({ text, values });
          if (text.includes('FROM (VALUES'))
            return {
              rows: [
                { ord: 0, allowed: true },
                { ord: 1, allowed: false },
              ],
            };
          return { rows: [] };
        },
      },
      transaction: async () => {
        staged.push('unexpected');
      },
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(),
  );
  const writeScoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'devices:bulk-actions', coverage: 'all' },
        { action: 'devices:write', coverage: 'scoped' },
      ],
    },
  };
  await assert.rejects(
    updates.preview(writeScoped, current, {
      ...key,
      changes: [
        { field: 'orgUnitPath', mode: 'move', value: '/Schools/Smith/Staff' },
        {
          field: 'orgUnitPath',
          mode: 'move',
          value: '/Schools/Jones/Students',
        },
      ],
    }),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), {
        reason: 'destination-outside-scope',
        orgUnitPath: '/Schools/Jones/Students',
      });
      assert.equal(
        JSON.stringify(error.getResponse()).includes('/Schools/Smith'),
        false,
      );
      return true;
    },
  );
  const destination = calls.find((call) => call.text.includes('FROM (VALUES'));
  assert.deepEqual(destination.values.slice(0, 2), [
    '/Schools/Smith/Staff',
    '/Schools/Jones/Students',
  ]);
  assert.ok(destination.values.includes('devices:write'));
  assert.ok(destination.values.includes(actor));
  assert.equal(destination.values.includes('devices:bulk-actions'), false);
  assert.equal(staged.length, 0);
});

test('the edit preview refuses a destination outside the write scope and calls no gate', async () => {
  const calls = [];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          calls.push({ text, values });
          return { rows: [{ ord: 0, allowed: false }] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(),
  );
  const writeScoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'devices:bulk-actions', coverage: 'all' },
        { action: 'devices:write', coverage: 'scoped' },
      ],
    },
  };
  await assert.rejects(
    updates.editPreview(writeScoped, current, {
      edits: [edit('d1', 'orgUnitPath', 'move', '/Schools/Jones', null)],
    }),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), {
        reason: 'destination-outside-scope',
        orgUnitPath: '/Schools/Jones',
      });
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text.includes('cc.entity_read_scope'), false);
});

test('a missing write coverage refuses the first destination without a path query', async () => {
  const calls = [];
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          calls.push({ text, values });
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(),
  );
  const withoutWrite = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'devices:bulk-actions', coverage: 'all' },
      ],
    },
  };
  await assert.rejects(
    updates.preview(withoutWrite, current, {
      ...key,
      changes: [
        { field: 'orgUnitPath', mode: 'move', value: '/Schools/Jones' },
      ],
    }),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), {
        reason: 'destination-outside-scope',
        orgUnitPath: '/Schools/Jones',
      });
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test('the move rule compares the destination without a bulk scope', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push(text);
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          if (text.includes('FROM cc.device_sync_state'))
            return { rows: [device('d1', { outside_write_scope: true })] };
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const writeAll = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'devices:write', coverage: 'all' },
      ],
    },
  };
  const result = await updates.preview(writeAll, current, {
    ...key,
    changes: [{ field: 'orgUnitPath', mode: 'move', value: '/Schools/Jones' }],
  });
  assert.equal(result.eligible, 0);
  assert.equal(result.excluded, 1);
  assert.equal(
    calls.some((text) => text.includes('FROM (VALUES')),
    false,
  );
  assert.equal(
    seeded.store.targets.get(`${result.previewId}/0`)[0].exclusionReason,
    'outside-write-scope',
  );
});

test('a scoped write coverage row makes a destination writable', async () => {
  const calls = [];
  const seeded = memoryPreviewStore();
  const updates = new DeviceUpdates(
    {
      connection: {
        query: async (text, values) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          calls.push({ text, values });
          if (text.includes('FROM (VALUES'))
            return { rows: [{ ord: 0, allowed: true }] };
          if (text.includes('cc.open_device_preview'))
            return {
              rows: [
                {
                  result: {
                    outcome: 'opened',
                    displayId: 'PV-001',
                    preparedAt: '2026-10-23T12:00:00.000Z',
                    expiresAt: '2026-10-23T12:15:00.000Z',
                  },
                },
              ],
            };
          if (text.includes('FROM cc.device_sync_state'))
            return { rows: [device('d1', { outside_write_scope: false })] };
          return { rows: [] };
        },
      },
      transaction: async () => ({}),
    },
    cacheOf(async () => selectionJson),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const writeScoped = {
    ...session,
    identity: {
      ...session.identity,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
      ],
    },
  };
  const result = await updates.preview(writeScoped, current, {
    ...key,
    changes: [{ field: 'orgUnitPath', mode: 'move', value: '/Schools/Smith' }],
  });
  assert.equal(result.eligible, 1);
  const destination = calls.find((call) => call.text.includes('FROM (VALUES'));
  assert.deepEqual(destination.values[0], '/Schools/Smith');
  assert.ok(destination.values.includes('devices:write'));
});

test('stored preview reads answer 409 scope-changed after the scope revision moves', async () => {
  const targets = previewTargets(
    [device('d1')],
    [{ field: 'annotatedLocation', mode: 'replace', value: 'Room 12' }],
  );
  const seeded = await seedPreview(targets, { scopeRevision: 2 });
  const updates = new DeviceUpdates(
    {
      connection: { query: async () => ({ rows: [] }) },
      transaction: async () => ({}),
    },
    cacheOf(async () => null),
    unusedConfirmations,
    previewOptions(seeded.previews),
  );
  const moved = {
    ...session,
    identity: { ...session.identity, scopeRevision: 3 },
  };
  for (const call of [
    () => updates.previewById(moved, previewId),
    () => updates.targets(moved, previewId),
  ]) {
    await assert.rejects(call(), (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'scope-changed' });
      return true;
    });
  }
});

test('deviceWriteFunctionError maps scope-changed to 409', () => {
  assert.throws(
    () => deviceWriteFunctionError({ outcome: 'scope-changed' }),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'scope-changed' });
      return true;
    },
  );
});
