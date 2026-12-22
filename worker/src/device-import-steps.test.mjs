import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  createCsvWriter,
  deviceEditRowChecksum,
  deviceImportDuplicateTagWarning,
  deviceImportPermissionRejectionText,
  deviceImportRefusalText,
  deviceImportUnitRejectionText,
  freshnessCutoff,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  uploadPath,
} from '@campus/job-files';
import {
  DEVICE_IMPORT_TYPE,
  IMPORT_FILE_NAME,
  importJobType,
  readSourceRecords,
} from './device-import-steps.ts';

/**
 * The five handlers of the import validation type on a fake database and a temporary job root
 * (slice 9b scope item 11). The frame itself is covered by `job-steps.test.mjs`; this suite proves
 * the import rules that the type owns, one guard at a time.
 */

const customer = 'C0importfixture';
const jobId = randomUUID();
const executionId = randomUUID();
const now = new Date('2026-12-14T12:00:00.000Z');
const credential = {
  customerId: customer,
  credentialId: randomUUID(),
  generation: 7,
  envelope: { sealed: true },
};
const readSourceAnswer = (dir, values = {}) => ({
  ...values,
});
const signal = () => new AbortController().signal;
const column = (key) =>
  DEVICE_EDIT_TEMPLATE_COLUMNS.findIndex((entry) => entry.key === key);
const header = DEVICE_EDIT_TEMPLATE_COLUMNS.map((entry) => entry.header);
const cellRow = (values) =>
  DEVICE_EDIT_TEMPLATE_COLUMNS.map((entry) => values[entry.key] ?? '');
const checksumOf = (values) =>
  deviceEditRowChecksum({
    deviceId: values.deviceId ?? '',
    status: values.status ?? '',
    annotatedAssetId: values.annotatedAssetId ?? '',
    annotatedLocation: values.annotatedLocation ?? '',
    annotatedUser: values.annotatedUser ?? '',
    notes: values.notes ?? '',
    orgUnitPath: values.orgUnitPath ?? '',
  });
const csv = async (rows) => {
  const writer = createCsvWriter();
  const headerText = writer.start() + writer.row(header);
  let text = headerText;
  for (const values of rows) text += writer.row(cellRow(values));
  return Buffer.from(text, 'utf8');
};

/** The database double. Each query answers one device set and counts its calls. */
function database({ devices = [], holders = [], calls = { value: 0 } } = {}) {
  return {
    calls,
    async query(sql, values = []) {
      calls.value += 1;
      if (sql.includes('read_job_step_connection'))
        return {
          rows: [
            {
              result: {
                outcome: 'ready',
                generation: 7,
                credentialId: credential.credentialId,
                envelope: credential.envelope,
              },
            },
          ],
        };
      if (sql.includes('job_google_credential'))
        return {
          rows: [
            {
              result: {
                generation: 7,
                credentialId: credential.credentialId,
                envelope: credential.envelope,
              },
            },
          ],
        };
      if (sql.includes('asset_tag=ANY')) {
        const liveOnly = sql.includes('removed_at IS NULL');
        return {
          rows: liveOnly
            ? holders.filter(
                (holder) =>
                  holder.removed_at === null || holder.removed_at === undefined,
              )
            : holders,
        };
      }
      if (sql.includes('removed_at,last_entity_sync'))
        return {
          rows: devices.map((device) => ({
            device_id: device.deviceId,
            removed_at: device.removedAt ?? null,
            last_entity_sync: device.lastEntitySync ?? null,
          })),
        };
      if (sql.includes('FROM cc.devices'))
        return {
          rows: devices.map((device) => ({
            device_id: device.deviceId,
            status: device.status ?? 'ACTIVE',
            asset_tag: device.assetTag ?? null,
            annotated_location: device.annotatedLocation ?? null,
            annotated_user: device.annotatedUser ?? null,
            notes: device.notes ?? null,
            org_unit_path: device.orgUnitPath ?? '/School A',
            last_entity_sync: device.lastEntitySync ?? now,
            removed_at: device.removedAt ?? null,
          })),
        };
      return { rows: [] };
    },
  };
}

const context = (options, extras = {}) => ({
  jobId,
  executionId,
  customerId: customer,
  correlationId: randomUUID(),
  displayId: 'IMP-001',
  step: 'readSource',
  batch: 0,
  attempt: 0,
  batchCount: 1,
  options,
  signal: signal(),
  ...extras,
});

const type = (deps) =>
  importJobType({
    database: deps.database,
    cipher: deps.cipher ?? {
      open: () => credential,
    },
    orgUnits: deps.orgUnits ?? {
      readOrgUnitTree: async () => [
        { orgUnitId: 'ou-1', orgUnitPath: '/School A', parentOrgUnitId: null },
      ],
    },
    reader: deps.reader ?? {},
    cache: deps.cache ?? {},
    now: () => now,
    drive: deps.drive,
  });

const run = (dir) =>
  createJobFileStore({ location: dir }).then((store) => store);

const filesOf = (store) => ({
  store,
  own: async () => null,
  result: async () => null,
  batches: () => 1,
});

const recordsOf = async (store, entry) => {
  const records = [];
  for await (const record of readSourceRecords(store, entry.records))
    records.push(record);
  return records;
};

const bytesOf = async (store, path) => {
  const chunks = [];
  for await (const chunk of await store.openRead(path)) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const writeRecords = async (store, records) => {
  const text =
    [
      '[',
      ...records.map(
        (record, index) => `${index === 0 ? '' : ','}${JSON.stringify(record)}`,
      ),
      ']',
    ].join('\n') + '\n';
  await store.write(
    batchPath(jobId, executionId, 'readSource', 0),
    [Buffer.from(text, 'utf8')],
    1 << 20,
  );
};

const tests = [];
const test = (name, body) => tests.push({ name, body });

test('G11: a refused header answers one failure entry with the refusal code and text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    await store.write(
      uploadPath(jobId),
      [Buffer.from('Wrong,Header\n1,2\n', 'utf8')],
      1024,
    );
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({ mode: 'sync-changes', source: { type: 'csv', name: 'a.csv' } }),
      filesOf(store),
    );
    assert.equal(answer.success.length, 0);
    assert.equal(answer.failure.length, 1);
    assert.equal(answer.failure[0][IMPORT_FILE_NAME].error, 'header-refused');
    assert.equal(typeof answer.failure[0][IMPORT_FILE_NAME].text, 'string');
    assert.ok(answer.failure[0][IMPORT_FILE_NAME].text.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readSource parses candidates, the unchanged checksum row, and a cell rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const unchanged = {
      deviceId: 'dev-b',
      annotatedLocation: 'Lab 2',
      orgUnitPath: '/School A',
    };
    const rows = [
      {
        deviceId: 'dev-a',
        annotatedLocation: 'Lab 1',
        orgUnitPath: '/School A',
      },
      { ...unchanged, checksum: await checksumOf(unchanged) },
      {
        deviceId: 'dev-c',
        status: 'DISABLED',
        orgUnitPath: '/School A',
      },
    ];
    await store.write(uploadPath(jobId), [await csv(rows)], 1 << 20);
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({
        mode: 'sync-changes',
        statusPermissions: [],
        source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
      }),
      filesOf(store),
    );
    const entry = answer.success[0][IMPORT_FILE_NAME];
    assert.equal(answer.failure.length, 0);
    assert.equal(entry.rows, 3);
    assert.equal(entry.unchanged, 1);
    assert.equal(entry.candidates, 1);
    assert.equal(entry.rejected, 1);
    assert.equal(entry.rejectedReasons, 1);
    const records = await recordsOf(store, entry);
    const candidates = records.filter((record) => record.k === 'candidate');
    const rejected = records.filter((record) => record.k === 'rejected');
    assert.deepEqual(
      candidates.map((candidate) => candidate.deviceId),
      ['dev-a'],
    );
    assert.equal(candidates[0].row, 2);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].row, 4);
    assert.equal(
      rejected[0].reasons[0].reason,
      deviceImportPermissionRejectionText('disable'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readSource rejects every occurrence of a duplicated device id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    await store.write(
      uploadPath(jobId),
      [
        await csv([
          { deviceId: 'dev-a', orgUnitPath: '/School A' },
          { deviceId: 'dev-a', orgUnitPath: '/School A' },
        ]),
      ],
      1 << 20,
    );
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({ mode: 'sync-changes', source: { type: 'csv', name: 'a.csv' } }),
      filesOf(store),
    );
    const entry = answer.success[0][IMPORT_FILE_NAME];
    assert.equal(entry.candidates, 0);
    assert.equal(entry.rejected, 2);
    const rejected = (await recordsOf(store, entry)).filter(
      (record) => record.k === 'rejected',
    );
    assert.deepEqual(
      rejected.map((row) => row.row),
      [2, 3],
    );
    for (const row of rejected)
      assert.equal(row.reasons[0].reason, 'Another row uses this Device ID.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readSource rejects a unit path outside the OrgUnit tree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    await store.write(
      uploadPath(jobId),
      [await csv([{ deviceId: 'dev-a', orgUnitPath: '/Missing' }])],
      1 << 20,
    );
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({ mode: 'sync-changes', source: { type: 'csv', name: 'a.csv' } }),
      filesOf(store),
    );
    const entry = answer.success[0][IMPORT_FILE_NAME];
    assert.equal(entry.candidates, 0);
    assert.equal(entry.rejected, 1);
    const rejected = (await recordsOf(store, entry)).find(
      (record) => record.k === 'rejected',
    );
    assert.equal(
      rejected.reasons[0].reason,
      deviceImportUnitRejectionText('/Missing'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('G10: a Drive source writes upload.csv once, and a retry reads no Drive file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    let reads = 0;
    const rows = [
      header,
      cellRow({ deviceId: 'dev-a', orgUnitPath: '/School A' }),
    ];
    const definition = type({
      database: database(),
      drive: async () => ({
        readTab: async () => {
          reads += 1;
          return {
            title: 'Devices',
            rows: async function* () {
              for (const row of rows) yield row;
            },
          };
        },
        stream: async function* () {
          yield Buffer.alloc(0);
          throw new Error('The fake Drive stream is not used.');
        },
      }),
    });
    const options = {
      mode: 'sync-changes',
      source: {
        type: 'drive-sheet',
        name: 'Devices',
        fileId: 'file-1',
        tabId: 2,
        tabTitle: 'Devices',
        driveSubject: 'admin@example.org',
      },
    };
    const first = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(first.failure.length, 0);
    assert.equal(reads, 1);
    assert.equal(first.success[0][IMPORT_FILE_NAME].candidates, 1);
    const firstRecords = await recordsOf(
      store,
      first.success[0][IMPORT_FILE_NAME],
    );
    assert.equal(
      firstRecords.find((record) => record.k === 'candidate').deviceId,
      'dev-a',
    );
    const second = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(second.failure.length, 0);
    assert.equal(reads, 1);
    assert.deepEqual(
      second.success[0][IMPORT_FILE_NAME],
      first.success[0][IMPORT_FILE_NAME],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('splitItems answers one item per candidate row in file order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const cellsA = cellRow({ deviceId: 'dev-a' });
    const cellsB = cellRow({ deviceId: 'dev-b' });
    await writeRecords(store, [
      { k: 'candidate', deviceId: 'dev-a', row: 4, cells: cellsA },
      { k: 'candidate', deviceId: 'dev-b', row: 9, cells: cellsB },
    ]);
    const definition = type({ database: database() });
    const items = await definition.splitItems(
      {
        store,
        result: async () => ({
          success: [
            {
              [IMPORT_FILE_NAME]: {
                rows: 2,
                unchanged: 0,
                candidates: 2,
                rejected: 0,
                rejectedReasons: 0,
                warnings: 0,
                records: batchPath(jobId, executionId, 'readSource', 0),
              },
            },
          ],
          failure: [],
        }),
      },
      {},
    );
    assert.deepEqual(items, [
      { 'dev-a': { row: 4, cells: cellsA } },
      { 'dev-b': { row: 9, cells: cellsB } },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('G1/G2: selectStale marks a device stale by its age and not by a Google call', async () => {
  const calls = { value: 0 };
  const definition = type({
    database: database({
      calls,
      devices: [
        { deviceId: 'dev-fresh', lastEntitySync: now },
        {
          deviceId: 'dev-stale',
          lastEntitySync: new Date(now.getTime() - 30 * 86_400_000),
        },
        { deviceId: 'dev-removed', removedAt: now },
      ],
    }),
  });
  const atomic = freshnessCutoff('device', now.getTime());
  assert.ok(atomic instanceof Date);
  const answer = await definition.handlers.selectStale.sendRound(
    [
      { 'dev-fresh': {} },
      { 'dev-stale': {} },
      { 'dev-removed': {} },
      { 'dev-missing': {} },
    ],
    context({}, { step: 'selectStale' }),
  );
  const byId = Object.fromEntries(
    answer.success.map((entry) => Object.entries(entry)[0]),
  );
  assert.equal(byId['dev-fresh'].stale, false);
  assert.equal(byId['dev-stale'].stale, true);
  assert.equal(byId['dev-removed'].stale, false);
  assert.equal(byId['dev-missing'].stale, false);
});

test('G4: validateRows rejects a failed read, an unknown device, and a removed device', async () => {
  const calls = { value: 0 };
  const definition = type({
    database: database({
      calls,
      devices: [
        { deviceId: 'dev-ok', assetTag: null },
        { deviceId: 'dev-removed', removedAt: now },
      ],
    }),
  });
  const cells = cellRow({ deviceId: 'dev-ok', annotatedAssetId: 'TAG-1' });
  const read = {
    success: [{ 'dev-ok': { id: 'dev-ok', serialNumber: 'SN' } }],
    failure: [{ 'dev-bad': { error: 'read-failed' } }],
  };
  const items = [
    { 'dev-ok': { row: 1, cells } },
    { 'dev-bad': { row: 2, cells } },
    { 'dev-unknown': { row: 3, cells } },
    { 'dev-removed': { row: 4, cells } },
  ];
  const answer = await definition.handlers.validateRows.sendRound(
    items,
    context({}, { step: 'validateRows', result: async () => read }),
  );
  assert.equal(answer.success.length, 1);
  assert.equal(answer.failure.length, 3);
  const reasons = Object.fromEntries(
    answer.failure.map((entry) => [
      Object.keys(entry)[0],
      entry[Object.keys(entry)[0]].reasons[0].reason,
    ]),
  );
  assert.equal(reasons['dev-bad'], 'Current values unavailable.');
  assert.equal(
    reasons['dev-unknown'],
    'Campus Commander holds no device with this ID. Import never creates devices.',
  );
  assert.equal(reasons['dev-removed'], 'Google no longer returns this device.');
  const success = answer.success[0]['dev-ok'];
  assert.equal(success.lines[0].field, 'annotatedAssetId');
  assert.equal(success.lines[0].newValue, 'TAG-1');
  assert.equal(success.read, true);
});

test('G4: validateRows warns when another live device holds the asset tag', async () => {
  const definition = type({
    database: database({
      devices: [
        { deviceId: 'dev-a', assetTag: null },
        { deviceId: 'dev-b', assetTag: null },
      ],
      holders: [
        { device_id: 'dev-a', asset_tag: 'TAG-1' },
        { device_id: 'dev-b', asset_tag: 'TAG-1' },
      ],
    }),
  });
  const cells = cellRow({ deviceId: 'dev-a', annotatedAssetId: 'TAG-1' });
  const answer = await definition.handlers.validateRows.sendRound(
    [
      { 'dev-a': { row: 1, cells } },
      {
        'dev-b': {
          row: 2,
          cells: cellRow({ deviceId: 'dev-b', annotatedAssetId: 'TAG-1' }),
        },
      },
    ],
    context(
      {},
      {
        step: 'validateRows',
        result: async () => ({ success: [], failure: [] }),
      },
    ),
  );
  assert.equal(answer.success.length, 2);
  for (const entry of answer.success)
    assert.ok(
      Object.values(entry)[0].warnings.includes(
        deviceImportDuplicateTagWarning('TAG-1'),
      ),
    );
});

test('duplicate Asset tag ignores a removed holder device', async () => {
  const definition = type({
    database: database({
      devices: [{ deviceId: 'dev-a', assetTag: null }],
      holders: [
        {
          device_id: 'dev-removed',
          asset_tag: 'TAG-1',
          removed_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    }),
  });
  const answer = await definition.handlers.validateRows.sendRound(
    [
      {
        'dev-a': {
          row: 1,
          cells: cellRow({ deviceId: 'dev-a', annotatedAssetId: 'TAG-1' }),
        },
      },
    ],
    context(
      {},
      {
        step: 'validateRows',
        result: async () => ({ success: [], failure: [] }),
      },
    ),
  );
  const entry = answer.success[0]['dev-a'];
  assert.equal(entry.lines[0].newValue, 'TAG-1');
  assert.deepEqual(entry.warnings, []);
});

test('G6/G12: real handlers produce the counts, refresh, and status of the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const observedAt = '2026-12-14T11:00:00.000Z';
    const devices = [
      {
        deviceId: 'dev-a',
        assetTag: null,
        notes: 'Old note',
        orgUnitPath: '/School A',
        lastEntitySync: new Date(observedAt),
      },
      {
        deviceId: 'dev-fail',
        assetTag: null,
        notes: 'Old note',
        orgUnitPath: '/School A',
        lastEntitySync: new Date(observedAt),
      },
      {
        deviceId: 'dev-c',
        assetTag: null,
        notes: '',
        orgUnitPath: '/School A',
        lastEntitySync: new Date(observedAt),
      },
    ];
    const holders = [{ device_id: 'dev-x', asset_tag: 'TAG-9' }];
    const definition = type({ database: database({ devices, holders }) });
    await store.write(
      uploadPath(jobId),
      [
        await csv([
          {
            deviceId: 'dev-a',
            annotatedAssetId: 'TAG-9',
            notes: 'New note',
            orgUnitPath: '/School A',
          },
          {
            deviceId: 'dev-fail',
            notes: 'New note',
            orgUnitPath: '/School A',
          },
          {
            deviceId: 'dev-c',
            orgUnitPath: '/School A',
            checksum: await checksumOf({
              deviceId: 'dev-c',
              orgUnitPath: '/School A',
            }),
          },
          { deviceId: 'dev-d', orgUnitPath: '/Missing' },
        ]),
      ],
      1 << 20,
    );
    const options = {
      mode: 'sync-changes',
      statusPermissions: [],
      source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
    };
    const read = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(read.failure.length, 0);
    const source = { success: read.success, failure: [] };
    const items = await definition.splitItems(
      { ...filesOf(store), result: async () => source },
      options,
    );
    const fetched = {
      success: [{ 'dev-a': { observedAt } }],
      failure: [{ 'dev-fail': { error: 'permission-denied' } }],
    };
    const result = await definition.handlers.validateRows.sendRound(
      items,
      context(options, {
        step: 'validateRows',
        result: async (step) => (step === 'fetchFromApi' ? fetched : null),
      }),
    );
    assert.equal(result.success.length, 1);
    assert.equal(result.failure.length, 1);
    const failure = result.failure[0]['dev-fail'];
    assert.equal(failure.read, true);
    assert.equal(failure.observedAt, null);
    const outputs = definition.outputs({
      jobId,
      executionId,
      displayId: 'IMP-001',
      options,
      stepResults: new Map([
        ['readSource', source],
        ['validateRows', result],
      ]),
    });
    assert.deepEqual(outputs.counts, {
      rows: 4,
      unchanged: 1,
      noChangeNeeded: 0,
      proposed: 1,
      rejected: 2,
    });
    assert.equal(
      outputs.counts.rows,
      outputs.counts.unchanged +
        outputs.counts.noChangeNeeded +
        outputs.counts.proposed +
        outputs.counts.rejected,
    );
    assert.deepEqual(outputs.refresh, {
      staleDevicesRead: 2,
      oldestObservedAt: observedAt,
    });
    assert.equal(outputs.changes.fieldChanges, 2);
    assert.equal(outputs.changes.fieldChangeDevices, 1);
    assert.equal(outputs.warnings, 1);
    assert.equal(outputs.refusal, null);
    assert.equal(outputs.source.name, 'a.csv');
    assert.equal(definition.status(result, outputs), 'completed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R7: a rejected comparison row keeps its read and observation metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const observedAt = '2026-12-14T09:00:00.000Z';
    const definition = type({
      database: database({
        devices: [
          {
            deviceId: 'dev-compare',
            status: 'ACTIVE',
            assetTag: null,
            notes: 'Old note',
            orgUnitPath: '/School A',
            lastEntitySync: new Date(observedAt),
          },
        ],
      }),
    });
    await store.write(
      uploadPath(jobId),
      [
        await csv([
          {
            deviceId: 'dev-compare',
            status: 'DEPROVISION:RETIRING_DEVICE',
            notes: 'New note',
            orgUnitPath: '/School A',
          },
        ]),
      ],
      1 << 20,
    );
    const options = {
      mode: 'sync-changes',
      statusPermissions: ['deprovision'],
      source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
    };
    const read = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(read.failure.length, 0);
    const source = { success: read.success, failure: [] };
    const items = await definition.splitItems(
      { ...filesOf(store), result: async () => source },
      options,
    );
    const fetched = {
      success: [{ 'dev-compare': { observedAt } }],
      failure: [],
    };
    const result = await definition.handlers.validateRows.sendRound(
      items,
      context(options, {
        step: 'validateRows',
        result: async (step) => (step === 'fetchFromApi' ? fetched : null),
      }),
    );
    assert.equal(result.success.length, 0);
    assert.equal(result.failure.length, 1);
    const failure = result.failure[0]['dev-compare'];
    assert.equal(failure.read, true);
    assert.equal(failure.observedAt, observedAt);
    const outputs = definition.outputs({
      jobId,
      executionId,
      displayId: 'IMP-001',
      options,
      stepResults: new Map([
        ['readSource', source],
        ['validateRows', result],
      ]),
    });
    assert.deepEqual(outputs.refresh, {
      staleDevicesRead: 1,
      oldestObservedAt: observedAt,
    });
    assert.equal(outputs.counts.rejected, 1);
    assert.equal(outputs.counts.proposed, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('G12: a file with a proposed row and a rejected row ends completed', async () => {
  const definition = type({ database: database() });
  const outputs = {
    counts: {
      rows: 2,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 1,
      rejected: 1,
    },
  };
  assert.equal(
    definition.status({ success: [], failure: [] }, outputs),
    'completed',
  );
  // A file whose every candidate row rejects holds no proposal and keeps its report.
  assert.equal(
    definition.status(
      { success: [], failure: [] },
      {
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 0,
          rejected: 2,
        },
      },
    ),
    'completed-with-errors',
  );
});

test('outputs answer the refusal of a refused read', async () => {
  const definition = type({ database: database() });
  const outputs = definition.outputs({
    jobId,
    executionId,
    displayId: 'IMP-001',
    options: {
      mode: 'sync-changes',
      source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
    },
    stepResults: new Map([
      [
        'readSource',
        {
          success: [],
          failure: [
            {
              [IMPORT_FILE_NAME]: {
                error: 'header-refused',
                code: 'header-refused',
                text: deviceImportRefusalText('header-refused', 'A reason.'),
              },
            },
          ],
        },
      ],
    ]),
  });
  assert.deepEqual(outputs.refusal, {
    code: 'header-refused',
    text: deviceImportRefusalText('header-refused', 'A reason.'),
  });
});

test('the type keeps the design names of the frame', () => {
  const definition = type({ database: database() });
  assert.equal(definition.type, DEVICE_IMPORT_TYPE);
  assert.equal(definition.dataKey, 'devices');
  assert.deepEqual(definition.before, ['readSource']);
  assert.deepEqual(definition.steps, [
    'selectStale',
    'fetchFromApi',
    'updateEntityCache',
    'validateRows',
  ]);
  assert.equal(definition.resultStep, 'validateRows');
  assert.equal(definition.after, undefined);
  assert.deepEqual(
    definition.handlers.fetchFromApi.pick({ stale: true }),
    true,
  );
  assert.deepEqual(
    definition.handlers.fetchFromApi.pick({ stale: false }),
    false,
  );
});

test('G18: validateRows writes no per-row row to PostgreSQL', async () => {
  const queries = [];
  const definition = type({
    database: {
      async query(sql, values = []) {
        queries.push({ sql, values });
        if (sql.includes('FROM cc.devices'))
          return {
            rows: [
              {
                device_id: 'dev-1',
                status: 'ACTIVE',
                asset_tag: null,
                annotated_location: null,
                annotated_user: null,
                notes: null,
                org_unit_path: '/School A',
                last_entity_sync: now,
                removed_at: null,
              },
            ],
          };
        return { rows: [] };
      },
    },
  });
  const handler = definition.handlers.validateRows;
  assert.equal(typeof handler.sendRound, 'function');
  const cells = cellRow({ deviceId: 'dev-1', status: 'ACTIVE' });
  const answer = await handler.sendRound(
    [{ 'dev-1': { row: 2, cells } }],
    context(
      {
        mode: 'sync-changes',
        source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
      },
      {
        step: 'validateRows',
        result: async (step) =>
          step === 'fetchFromApi'
            ? {
                success: [
                  {
                    'dev-1': {
                      status: 'ACTIVE',
                      last_entity_sync: now.toISOString(),
                    },
                  },
                ],
                failure: [],
              }
            : null,
      },
    ),
  );
  assert.equal(answer.success.length + answer.failure.length, 1);
  const forbidden = ['cc.artifacts'];
  for (const query of queries) {
    assert.match(query.sql.trim(), /^SELECT/i, query.sql);
    for (const table of forbidden)
      assert.equal(query.sql.includes(table), false, query.sql);
  }
});

test('G19: the resultItem projection keeps a 50,000-row results.json under 8 MiB', async () => {
  const definition = type({ database: database() });
  assert.equal(
    typeof definition.resultItem,
    'function',
    'The type projects every result item before finalize writes results.json.',
  );
  const projected = [];
  for (let index = 0; index < 50_000; index += 1) {
    projected.push(
      definition.resultItem({
        [`dev-${index}`]: {
          row: index + 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'a long current value',
              newValue: 'a long new value '.repeat(20),
            },
          ],
          warnings: [],
        },
      }),
    );
  }
  const document = {
    status: 'completed',
    success: projected,
    failure: [],
    outputs: {
      counts: {
        rows: 50_000,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 50_000,
        rejected: 0,
      },
      refresh: { staleDevicesRead: 0, oldestObservedAt: null },
      changes: {
        fieldChanges: 50_000,
        fieldChangeDevices: 50_000,
        disable: 0,
        reenable: 0,
        deprovision: [],
      },
      warnings: 0,
      refusal: null,
      source: { name: 'a.csv', sizeBytes: 100, mode: 'sync-changes' },
    },
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(document), 'utf8') < 8 * 1024 * 1024,
    'results.json stays under 8 MiB.',
  );
});

test('R3: CSV parser refusals answer the refusal code and text, and a valid file stays valid', async () => {
  const writer = createCsvWriter();
  const headerText = writer.start() + writer.row(header);
  const cases = [
    { code: 'ragged-record', body: 'dev-a\n' },
    { code: 'malformed-quote', body: 'dev-a,b"ad\n' },
    { code: 'unterminated-quote', body: '"dev-a\n' },
    { code: 'cell-too-long', body: `dev-a,${'x'.repeat(16385)}\n` },
  ];
  for (const entry of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
    try {
      const store = await run(dir);
      await store.write(
        uploadPath(jobId),
        [Buffer.from(headerText + entry.body, 'utf8')],
        1 << 20,
      );
      const definition = type({ database: database() });
      const answer = await definition.handlers.readSource.run(
        context({
          mode: 'sync-changes',
          statusPermissions: [],
          source: { type: 'csv', name: 'a.csv' },
        }),
        filesOf(store),
      );
      assert.equal(answer.success.length, 0);
      assert.equal(answer.failure.length, 1);
      const refusal = answer.failure[0][IMPORT_FILE_NAME];
      assert.equal(refusal.error, entry.code);
      assert.equal(refusal.code, entry.code);
      assert.equal(refusal.text, deviceImportRefusalText(entry.code));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    await store.write(
      uploadPath(jobId),
      [await csv([{ deviceId: 'dev-a', orgUnitPath: '/School A' }])],
      1 << 20,
    );
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({
        mode: 'sync-changes',
        statusPermissions: [],
        source: { type: 'csv', name: 'a.csv' },
      }),
      filesOf(store),
    );
    assert.equal(answer.failure.length, 0);
    assert.equal(answer.success[0][IMPORT_FILE_NAME].candidates, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R10: a 6,000-candidate source with 16,384-NUL cells streams bounded chunks', async () => {
  const writer = createCsvWriter();
  const headerLine = writer.start() + writer.row(header);
  const deviceIdColumn = column('deviceId');
  const modelColumn = column('model');
  const sourceChunks = async function* () {
    yield Buffer.from(headerLine, 'utf8');
    let chunk = '';
    for (let index = 0; index < 6_000; index += 1) {
      const cells = DEVICE_EDIT_TEMPLATE_COLUMNS.map(() => '');
      cells[deviceIdColumn] = `dev-${index}`;
      cells[modelColumn] = '\0'.repeat(16_384);
      chunk += writer.row(cells);
      if (chunk.length >= 1_000_000) {
        yield Buffer.from(chunk, 'utf8');
        chunk = '';
      }
    }
    if (chunk.length > 0) yield Buffer.from(chunk, 'utf8');
  };
  let writtenBytes = 0;
  let largestChunk = 0;
  let chunks = 0;
  const streamingStore = {
    exists: async (path) => path === uploadPath(jobId),
    openRead: async () => sourceChunks(),
    write: async (_path, source) => {
      assert.equal(typeof source, 'object');
      assert.notEqual(source[Symbol.asyncIterator], undefined);
      for await (const chunk of source) {
        assert.ok(Buffer.isBuffer(chunk));
        writtenBytes += chunk.length;
        largestChunk = Math.max(largestChunk, chunk.length);
        chunks += 1;
      }
      return { bytes: writtenBytes };
    },
  };
  const definition = type({
    database: database(),
    reader: { deviceStates: async () => [] },
  });
  const answer = await definition.handlers.readSource.run(
    context({
      mode: 'sync-changes',
      statusPermissions: [],
      source: { type: 'csv', name: 'a.csv', sizeBytes: 98_435_008 },
    }),
    filesOf(streamingStore),
  );
  assert.equal(answer.failure.length, 0);
  const entry = answer.success[0][IMPORT_FILE_NAME];
  assert.equal(entry.rows, 6_000);
  assert.equal(entry.candidates, 6_000);
  // The escaped NUL Model cells make one whole JSON document about 590 million string units. The
  // record file keeps only the checked columns in bounded chunks, so no whole-document string
  // exists and the accepted source parses.
  assert.ok(writtenBytes > 100_000, String(writtenBytes));
  assert.ok(writtenBytes < 20_000_000, String(writtenBytes));
  assert.ok(chunks > 1, String(chunks));
  assert.ok(largestChunk < 200_000, String(largestChunk));
});

test('R6: fetchFromApi keeps a found observation, a missing device, and one failed read apart', async () => {
  const observedAt = '2026-12-14T12:00:00.000Z';
  const definition = type({
    database: database(),
    reader: {
      deviceStates: async () => [
        {
          deviceId: 'dev-a',
          status: 'found',
          device: {
            deviceId: 'dev-a',
            status: 'ACTIVE',
            orgUnitPath: '/School A',
          },
        },
        { deviceId: 'dev-b', status: 'missing' },
        {
          deviceId: 'dev-fail',
          status: 'failed',
          failure: {
            kind: 'rejected',
            status: 403,
            reason: 'forbidden',
            attempts: { quota: 0, transient: 0 },
            body: null,
          },
        },
      ],
    },
    cache: { removeMembers: async () => undefined },
  });
  const answer = await definition.handlers.fetchFromApi.sendRound(
    [{ 'dev-a': {} }, { 'dev-b': {} }, { 'dev-fail': {} }],
    context(
      { mode: 'sync-changes', source: { type: 'csv', name: 'a.csv' } },
      { step: 'fetchFromApi' },
    ),
  );
  assert.deepEqual(answer.failure, [
    { 'dev-fail': { error: 'permission-denied' } },
  ]);
  const found = answer.success.find((entry) => 'dev-a' in entry)['dev-a'];
  assert.equal(found.deviceId, 'dev-a');
  assert.equal(found.status, 'ACTIVE');
  assert.equal(found.observedAt, observedAt);
  const missing = answer.success.find((entry) => 'dev-b' in entry)['dev-b'];
  assert.deepEqual(missing, { removed: true, observedAt });
});

test('R8: same-file duplicate Asset tags warn in one batch and across a batch boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    await writeRecords(store, [
      {
        k: 'candidate',
        deviceId: 'dev-a',
        row: 2,
        cells: cellRow({
          deviceId: 'dev-a',
          annotatedAssetId: 'TAG-7',
          orgUnitPath: '/School A',
        }),
      },
      {
        k: 'candidate',
        deviceId: 'dev-b',
        row: 3,
        cells: cellRow({
          deviceId: 'dev-b',
          annotatedAssetId: 'TAG-7',
          orgUnitPath: '/School A',
        }),
      },
    ]);
    const definition = type({
      database: database({
        devices: [
          { deviceId: 'dev-a', assetTag: null },
          { deviceId: 'dev-b', assetTag: null },
        ],
      }),
    });
    const items = await definition.splitItems(
      {
        store,
        result: async () => ({
          success: [
            {
              [IMPORT_FILE_NAME]: {
                rows: 2,
                unchanged: 0,
                candidates: 2,
                rejected: 0,
                rejectedReasons: 0,
                warnings: 0,
                records: batchPath(jobId, executionId, 'readSource', 0),
              },
            },
          ],
          failure: [],
        }),
      },
      {},
    );
    assert.deepEqual(items[0]['dev-a'].duplicateTags, ['TAG-7']);
    assert.deepEqual(items[1]['dev-b'].duplicateTags, ['TAG-7']);
    const options = {
      mode: 'sync-changes',
      statusPermissions: [],
      source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
    };
    const send = (group, batch) =>
      definition.handlers.validateRows.sendRound(
        group,
        context(options, {
          step: 'validateRows',
          batch,
          result: async () => ({ success: [], failure: [] }),
        }),
      );
    const oneBatch = await send(items, 0);
    assert.equal(oneBatch.failure.length, 0);
    for (const entry of oneBatch.success)
      assert.ok(
        Object.values(entry)[0].warnings.includes(
          deviceImportDuplicateTagWarning('TAG-7'),
        ),
      );
    const first = await send([items[0]], 0);
    const second = await send([items[1]], 1);
    for (const answer of [first, second]) {
      assert.equal(answer.failure.length, 0);
      assert.ok(
        Object.values(answer.success[0])[0].warnings.includes(
          deviceImportDuplicateTagWarning('TAG-7'),
        ),
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R11: the row limit stops at the first excess record before the tail is read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const writer = createCsvWriter();
    let text = writer.start() + writer.row(header);
    for (let index = 0; index <= 50_000; index += 1)
      text += writer.row(
        cellRow({ deviceId: `dev-${index}`, orgUnitPath: '/School A' }),
      );
    const chunk = Buffer.from(text, 'utf8');
    let tailRead = false;
    const streamingStore = {
      ...store,
      exists: async (path) =>
        path === uploadPath(jobId) ? true : store.exists(path),
      openRead: async (path) => {
        if (path !== uploadPath(jobId)) return store.openRead(path);
        return (async function* () {
          yield chunk;
          tailRead = true;
          throw new Error('The tail of the source must stay unread.');
        })();
      },
    };
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({
        mode: 'sync-changes',
        statusPermissions: [],
        source: { type: 'csv', name: 'a.csv' },
      }),
      filesOf(streamingStore),
    );
    assert.equal(tailRead, false);
    assert.equal(answer.failure.length, 1);
    assert.equal(answer.failure[0][IMPORT_FILE_NAME].code, 'too-many-rows');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R11: a file at the exact row limit parses through', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const writer = createCsvWriter();
    const chunks = [];
    let text = writer.start() + writer.row(header);
    for (let index = 0; index < 50_000; index += 1) {
      text += writer.row(
        cellRow({ deviceId: `dev-${index}`, orgUnitPath: '/School A' }),
      );
      if ((index + 1) % 1000 === 0) {
        chunks.push(Buffer.from(text, 'utf8'));
        text = '';
      }
    }
    if (text.length > 0) chunks.push(Buffer.from(text, 'utf8'));
    const streamingStore = {
      ...store,
      exists: async (path) =>
        path === uploadPath(jobId) ? true : store.exists(path),
      openRead: async (path) => {
        if (path !== uploadPath(jobId)) return store.openRead(path);
        return (async function* () {
          for (const chunk of chunks) yield chunk;
        })();
      },
    };
    const definition = type({ database: database() });
    const answer = await definition.handlers.readSource.run(
      context({
        mode: 'sync-changes',
        statusPermissions: [],
        source: { type: 'csv', name: 'a.csv' },
      }),
      filesOf(streamingStore),
    );
    assert.equal(answer.failure.length, 0);
    const entry = answer.success[0][IMPORT_FILE_NAME];
    assert.equal(entry.rows, 50_000);
    assert.equal(entry.candidates, 50_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const replayScenario = async (scenario) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
  try {
    const store = await run(dir);
    const unchanged = {
      deviceId: 'dev-unchanged',
      notes: 'same',
      orgUnitPath: '/School A',
    };
    const rows = [
      { ...unchanged, checksum: await checksumOf(unchanged) },
      { deviceId: 'dev-retry', notes: 'new note', orgUnitPath: '/School A' },
    ];
    await store.write(uploadPath(jobId), [await csv(rows)], 1 << 20);
    let healthy = scenario.first;
    let treeCalls = 0;
    const definition = type({
      database: database({
        devices: [
          {
            deviceId: 'dev-retry',
            notes: 'old note',
            orgUnitPath: '/School A',
          },
        ],
      }),
      orgUnits: {
        readOrgUnitTree: async () => {
          treeCalls += 1;
          if (!healthy) throw new Error('offline tree refusal');
          return [
            {
              orgUnitId: 'ou-1',
              orgUnitPath: '/School A',
              parentOrgUnitId: null,
            },
          ];
        },
      },
    });
    const options = {
      mode: 'sync-changes',
      statusPermissions: [],
      source: { type: 'csv', name: 'review.csv', sizeBytes: 200 },
    };
    const first = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(first.failure.length, 0, scenario.name);
    const firstEntry = first.success[0][IMPORT_FILE_NAME];
    assert.equal(firstEntry.rows, 2, scenario.name);
    assert.equal(firstEntry.unchanged, 1, scenario.name);
    assert.equal(firstEntry.candidates, scenario.candidates, scenario.name);
    assert.equal(firstEntry.rejected, scenario.rejected, scenario.name);
    const recordBytes = await bytesOf(store, firstEntry.records);
    assert.equal(
      await store.exists(batchResultsPath(jobId, executionId, 'readSource', 0)),
      false,
      'The frame has not yet published the readSource result.',
    );
    // The retry runs at the record-publication/result-publication boundary.
    healthy = scenario.retry;
    const second = await definition.handlers.readSource.run(
      context(options),
      filesOf(store),
    );
    assert.equal(second.failure.length, 0, scenario.name);
    const secondEntry = second.success[0][IMPORT_FILE_NAME];
    assert.deepEqual(secondEntry, firstEntry, scenario.name);
    assert.equal(
      treeCalls,
      1,
      'The retry recovers the retained records and reads no OrgUnit tree.',
    );
    assert.deepEqual(
      await bytesOf(store, secondEntry.records),
      recordBytes,
      'The immutable records file is unchanged by the retry.',
    );
    const records = await recordsOf(store, secondEntry);
    const candidateRecords = records.filter(
      (record) => record.k === 'candidate',
    ).length;
    assert.equal(
      secondEntry.candidates,
      candidateRecords,
      'The answer counts the retained candidate records.',
    );
    assert.equal(
      secondEntry.rejected,
      records.filter((record) => record.k === 'rejected').length,
      'The answer counts the retained rejected records.',
    );
    const source = { success: second.success, failure: [] };
    const items = await definition.splitItems(
      { ...filesOf(store), result: async () => source },
      options,
    );
    assert.equal(items.length, candidateRecords, scenario.name);
    const comparison =
      items.length === 0
        ? { success: [], failure: [] }
        : await definition.handlers.validateRows.sendRound(
            items,
            context(options, {
              step: 'validateRows',
              result: async (step) =>
                step === 'fetchFromApi'
                  ? {
                      success: [
                        { 'dev-retry': { observedAt: now.toISOString() } },
                      ],
                      failure: [],
                    }
                  : null,
            }),
          );
    const outputs = definition.outputs({
      jobId,
      executionId,
      displayId: 'IMP-001',
      options,
      stepResults: new Map([
        ['readSource', source],
        ['validateRows', comparison],
      ]),
    });
    assert.equal(
      outputs.counts.rows,
      outputs.counts.unchanged +
        outputs.counts.noChangeNeeded +
        outputs.counts.proposed +
        outputs.counts.rejected,
      scenario.name,
    );
    assert.equal(outputs.counts.rejected, scenario.rejected, scenario.name);
    assert.equal(outputs.counts.proposed, items.length, scenario.name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test('R12: refused then recovered tree recovers the retained snapshot', () =>
  replayScenario({
    name: 'refused then recovered tree',
    first: false,
    retry: true,
    candidates: 0,
    rejected: 1,
  }));

test('R12: accepted then missing unit recovers the retained snapshot', () =>
  replayScenario({
    name: 'accepted then missing unit',
    first: true,
    retry: false,
    candidates: 1,
    rejected: 0,
  }));

test('R12: same-answer replay control keeps the retained snapshot', () =>
  replayScenario({
    name: 'same-answer control',
    first: true,
    retry: true,
    candidates: 1,
    rejected: 0,
  }));

test('the validateRows index counts the proposed lines of every batch', () => {
  const definition = type({ database: database() });
  const line = {
    changeType: 'field',
    field: 'notes',
    mode: 'replace',
    currentValue: 'old',
    newValue: 'new',
  };
  const index = definition.stepIndex({
    jobId,
    executionId,
    displayId: 'IMP-001',
    options: {},
    stepResults: new Map(),
    resultBatches: [
      {
        success: [
          { 'dev-a': { row: 2, lines: [line, line], warnings: [] } },
          { 'dev-b': { row: 3, lines: [], warnings: [] } },
        ],
        failure: [{ 'dev-c': { error: 'row-rejected' } }],
      },
      {
        success: [{ 'dev-d': { row: 4, lines: [line], warnings: [] } }],
        failure: [],
      },
    ],
  });
  assert.deepEqual(index, { version: 1, proposedLines: [2, 1] });
});

let failed = 0;
for (const { name, body } of tests) {
  try {
    await body();
    console.log(`ok ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${name}\n${error.stack}`);
  }
}
if (failed > 0) process.exitCode = 1;
else console.log(`${tests.length}/${tests.length} import handler tests pass`);

test('OU access: the device import validation type holds no item actions', () => {
  const definition = type({ database: database() });
  assert.equal(definition.itemActions, null);
});
