import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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
function database({
  devices = [],
  holders = [],
  calls = { value: 0 },
  outside = new Set(),
} = {}) {
  return {
    calls,
    async query(sql, values = []) {
      calls.value += 1;
      if (sql.includes('screen_job_batch_scope')) {
        const items = JSON.parse(values[2]);
        (calls.screen ??= []).push({
          customerId: values[0],
          executionId: values[1],
          items,
        });
        return {
          rows: items.map((item) => ({
            itemId: item.id,
            currentPath: item.path,
            outside: outside.has(item.id) || outside.has('*'),
          })),
        };
      }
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
            org_unit_path:
              device.orgUnitPath === undefined
                ? '/School A'
                : device.orgUnitPath,
            serial_number: device.serialNumber ?? null,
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
        if (sql.includes('screen_job_batch_scope')) {
          const items = JSON.parse(values[2]);
          return {
            rows: items.map((item) => ({
              itemId: item.id,
              currentPath: item.path,
              outside: false,
            })),
          };
        }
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
                serial_number: null,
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

test('csv-bounds: a device validation refuses a record past the record limit', async () => {
  const writer = createCsvWriter();
  const headerText = writer.start() + writer.row(header);
  const longCell = 'x'.repeat(16384);
  const overLength = [...Array.from({ length: 128 }, () => longCell), 'y'].join(
    ',',
  );
  const overCells = Array.from({ length: 16_385 }, () => 'a').join(',');
  const cases = [
    { name: 'length after header', text: `${headerText}${overLength}\n` },
    { name: 'cells after header', text: `${headerText}${overCells}\n` },
    { name: 'header record', text: `${overCells}\n` },
  ];
  for (const entry of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'cc-import-'));
    try {
      const store = await run(dir);
      await store.write(
        uploadPath(jobId),
        [Buffer.from(entry.text, 'utf8')],
        8 << 20,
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
      assert.equal(answer.success.length, 0, entry.name);
      assert.equal(answer.failure.length, 1, entry.name);
      const refusal = answer.failure[0][IMPORT_FILE_NAME];
      assert.equal(refusal.error, 'record-too-long', entry.name);
      assert.equal(refusal.code, 'record-too-long', entry.name);
      assert.equal(
        refusal.text,
        deviceImportRefusalText('record-too-long'),
        entry.name,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

test('S2-B6: validateRows calls the batch screen once with path, cell actions, and destination', async () => {
  const calls = { value: 0 };
  const definition = type({
    database: database({
      calls,
      devices: [
        {
          deviceId: 'dev-a',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'S'.repeat(300),
        },
        { deviceId: 'dev-b', orgUnitPath: '/School A', serialNumber: 'SN-b' },
        { deviceId: 'dev-c', orgUnitPath: '/School A', serialNumber: null },
        {
          deviceId: 'dev-d',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'SN-d',
        },
        { deviceId: 'dev-n', orgUnitPath: null, serialNumber: 'SN-n' },
      ],
    }),
  });
  const read = {
    success: [
      {
        'dev-a': {
          id: 'dev-a',
          serialNumber: 'S'.repeat(300),
          orgUnitPath: '/School A',
        },
      },
      {
        'dev-b': {
          id: 'dev-b',
          serialNumber: 'SN-b',
          orgUnitPath: '/School A',
        },
      },
      {
        'dev-c': { id: 'dev-c', serialNumber: null, orgUnitPath: '/School A' },
      },
      {
        'dev-d': {
          id: 'dev-d',
          serialNumber: 'SN-d',
          orgUnitPath: '/School A',
        },
      },
      { 'dev-n': { id: 'dev-n', serialNumber: 'SN-n', orgUnitPath: null } },
    ],
    failure: [],
  };
  const answer = await definition.handlers.validateRows.sendRound(
    [
      {
        'dev-a': {
          row: 1,
          cells: cellRow({
            deviceId: 'dev-a',
            notes: 'New',
            orgUnitPath: '/School A/New',
          }),
        },
      },
      {
        'dev-b': {
          row: 2,
          cells: cellRow({ deviceId: 'dev-b', status: 'DISABLED' }),
        },
      },
      { 'dev-c': { row: 3, cells: cellRow({ deviceId: 'dev-c' }) } },
      {
        'dev-d': {
          row: 4,
          cells: cellRow({
            deviceId: 'dev-d',
            notes: '[clear]',
            status: 'DEPROVISION:RETIRING_DEVICE',
          }),
        },
      },
      { 'dev-n': { row: 5, cells: cellRow({ deviceId: 'dev-n' }) } },
    ],
    context({}, { step: 'validateRows', result: async () => read }),
  );
  assert.equal(calls.screen.length, 1);
  assert.equal(calls.screen[0].customerId, customer);
  assert.equal(calls.screen[0].executionId, executionId);
  assert.deepEqual(calls.screen[0].items, [
    {
      id: 'dev-a',
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write'],
      path: '/School A',
      destination: '/School A/New',
    },
    {
      id: 'dev-b',
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:status'],
      path: '/School A',
    },
    {
      id: 'dev-c',
      entity: 'device',
      actions: ['devices:bulk-actions'],
      path: '/School A',
    },
    {
      id: 'dev-d',
      entity: 'device',
      actions: ['devices:bulk-actions', 'devices:write', 'devices:deprovision'],
      path: '/School A',
    },
    {
      id: 'dev-n',
      entity: 'device',
      actions: ['devices:bulk-actions'],
      path: null,
    },
  ]);
  const byId = Object.fromEntries(
    answer.success.map((entry) => [
      Object.keys(entry)[0],
      Object.values(entry)[0],
    ]),
  );
  assert.equal(byId['dev-a'].serialNumber, 'S'.repeat(256));
  assert.equal(byId['dev-a'].orgUnitPath, '/School A');
  assert.equal(byId['dev-c'].serialNumber, null);
  assert.equal(byId['dev-c'].orgUnitPath, '/School A');
  assert.equal(byId['dev-n'].serialNumber, 'SN-n');
  assert.equal(byId['dev-n'].orgUnitPath, null);
  for (const entry of answer.failure)
    assert.ok(!('serialNumber' in Object.values(entry)[0]));
});

test('S2-B6: outside wins over a failed read, a removed device, a change, a status exclusion, and a warning', async () => {
  const calls = { value: 0 };
  const definition = type({
    database: database({
      calls,
      outside: new Set([
        'dev-out',
        'dev-bad',
        'dev-removed',
        'dev-excl',
        'dev-warn',
      ]),
      devices: [
        {
          deviceId: 'dev-out',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'SN-OUT',
        },
        {
          deviceId: 'dev-in',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'SN-IN',
        },
        { deviceId: 'dev-bad', orgUnitPath: '/School A' },
        { deviceId: 'dev-removed', orgUnitPath: '/School A', removedAt: now },
        {
          deviceId: 'dev-excl',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'SN-EXCL',
          status: 'DEPROVISIONED',
        },
        {
          deviceId: 'dev-warn',
          orgUnitPath: '/School A',
          notes: 'Old',
          serialNumber: 'SN-WARN',
        },
      ],
    }),
  });
  const read = {
    success: [
      {
        'dev-out': {
          id: 'dev-out',
          serialNumber: 'SN-OUT',
          orgUnitPath: '/School A',
          status: 'ACTIVE',
          annotatedAssetId: null,
          annotatedLocation: null,
          annotatedUser: null,
          notes: 'Old',
        },
      },
      {
        'dev-in': {
          id: 'dev-in',
          serialNumber: 'SN-IN',
          orgUnitPath: '/School A',
          status: 'ACTIVE',
          annotatedAssetId: null,
          annotatedLocation: null,
          annotatedUser: null,
          notes: 'Old',
        },
      },
      {
        'dev-excl': {
          id: 'dev-excl',
          serialNumber: 'SN-EXCL',
          orgUnitPath: '/School A',
          status: 'DEPROVISIONED',
          annotatedAssetId: null,
          annotatedLocation: null,
          annotatedUser: null,
          notes: 'Old',
        },
      },
      {
        'dev-warn': {
          id: 'dev-warn',
          serialNumber: 'SN-WARN',
          orgUnitPath: '/School A',
          status: 'ACTIVE',
          annotatedAssetId: null,
          annotatedLocation: null,
          annotatedUser: null,
          notes: 'Old',
        },
      },
    ],
    failure: [{ 'dev-bad': { error: 'read-failed' } }],
  };
  const outsideCells = cellRow({
    deviceId: 'dev-out',
    notes: 'New',
    status: 'DISABLED',
    orgUnitPath: '/School A/New',
  });
  const exclusionCells = cellRow({
    deviceId: 'dev-excl',
    notes: 'Old',
    status: 'DISABLED',
  });
  const warningCells = cellRow({
    deviceId: 'dev-warn',
    notes: 'Old',
    status: 'PRE_PROVISIONED',
  });
  const answer = await definition.handlers.validateRows.sendRound(
    [
      { 'dev-out': { row: 1, cells: outsideCells } },
      {
        'dev-in': {
          row: 2,
          cells: cellRow({ deviceId: 'dev-in', notes: 'New' }),
        },
      },
      {
        'dev-bad': {
          row: 3,
          cells: cellRow({ deviceId: 'dev-bad', notes: 'New' }),
        },
      },
      {
        'dev-removed': {
          row: 4,
          cells: cellRow({ deviceId: 'dev-removed', notes: 'New' }),
        },
      },
      {
        'dev-unknown': {
          row: 5,
          cells: cellRow({ deviceId: 'dev-unknown', notes: 'New' }),
        },
      },
      {
        'dev-excl': {
          row: 6,
          cells: exclusionCells,
        },
      },
      {
        'dev-warn': {
          row: 7,
          cells: warningCells,
        },
      },
    ],
    context({}, { step: 'validateRows', result: async () => read }),
  );
  assert.deepEqual(
    calls.screen[0].items.map((item) => item.id),
    ['dev-out', 'dev-in', 'dev-bad', 'dev-removed', 'dev-excl', 'dev-warn'],
  );
  const failures = Object.fromEntries(
    answer.failure.map((entry) => [
      Object.keys(entry)[0],
      Object.values(entry)[0],
    ]),
  );
  assert.deepEqual(failures['dev-out'], {
    error: 'row-rejected',
    row: 1,
    reasons: [
      {
        column: null,
        submittedValue: null,
        reason: 'Outside your access',
      },
    ],
    read: false,
    observedAt: null,
  });
  assert.deepEqual(failures['dev-bad'].reasons, [
    { column: null, submittedValue: null, reason: 'Outside your access' },
  ]);
  assert.deepEqual(failures['dev-removed'].reasons, [
    { column: null, submittedValue: null, reason: 'Outside your access' },
  ]);
  for (const [id, row] of [
    ['dev-excl', 6],
    ['dev-warn', 7],
  ])
    assert.deepEqual(
      failures[id],
      {
        error: 'row-rejected',
        row,
        reasons: [
          {
            column: null,
            submittedValue: null,
            reason: 'Outside your access',
          },
        ],
        read: false,
        observedAt: null,
      },
      id,
    );
  assert.equal(failures['dev-bad'].read, false);
  assert.equal(failures['dev-removed'].read, false);
  assert.equal(failures['dev-unknown'].reasons[0].column, 'Device ID');
  assert.equal(
    failures['dev-unknown'].reasons[0].reason,
    'Campus Commander holds no device with this ID. Import never creates devices.',
  );
  for (const entry of [
    failures['dev-out'],
    failures['dev-bad'],
    failures['dev-removed'],
    failures['dev-excl'],
    failures['dev-warn'],
  ]) {
    for (const key of [
      'serialNumber',
      'orgUnitPath',
      'status',
      'value',
      'warnings',
      'lines',
    ])
      assert.ok(!(key in entry), key);
  }
  assert.equal(answer.success.length, 1);
  const inside = answer.success[0]['dev-in'];
  assert.equal(inside.serialNumber, 'SN-IN');
  assert.equal(inside.orgUnitPath, '/School A');
  assert.equal(inside.lines[0].field, 'notes');
});

test('S2-B6 Rule M2: every outside condition gives the same result entry except the ID and row', async () => {
  const staleAt = new Date(Date.parse(now) - 7 * 86_400_000).toISOString();
  const devices = [
    {
      deviceId: 'dev-stale',
      orgUnitPath: '/School A',
      notes: 'Old',
      serialNumber: 'SN-STALE',
      lastEntitySync: staleAt,
    },
    {
      deviceId: 'dev-failed',
      orgUnitPath: '/School A',
      serialNumber: 'SN-FAILED',
    },
    {
      deviceId: 'dev-removed',
      orgUnitPath: '/School A',
      serialNumber: 'SN-REMOVED',
      removedAt: now,
    },
    {
      deviceId: 'dev-deprov',
      orgUnitPath: '/School A',
      serialNumber: 'SN-DEPROV',
      notes: 'Old',
    },
    {
      deviceId: 'dev-equal',
      orgUnitPath: '/School A',
      serialNumber: 'SN-EQUAL',
      notes: 'Old',
    },
  ];
  const definition = type({
    database: database({
      outside: new Set(devices.map((device) => device.deviceId)),
      devices,
    }),
  });
  const read = {
    success: devices
      .filter(
        (device) => !['dev-failed', 'dev-removed'].includes(device.deviceId),
      )
      .map((device) => ({
        [device.deviceId]: {
          id: device.deviceId,
          serialNumber: device.serialNumber,
          orgUnitPath: '/School A',
          status: 'ACTIVE',
          annotatedAssetId: null,
          annotatedLocation: null,
          annotatedUser: null,
          notes: 'Old',
        },
      })),
    failure: [{ 'dev-failed': { error: 'read-failed' } }],
  };
  const answer = await definition.handlers.validateRows.sendRound(
    [
      {
        'dev-stale': {
          row: 1,
          cells: cellRow({ deviceId: 'dev-stale', notes: 'New' }),
        },
      },
      {
        'dev-failed': {
          row: 2,
          cells: cellRow({ deviceId: 'dev-failed', notes: 'New' }),
        },
      },
      {
        'dev-removed': {
          row: 3,
          cells: cellRow({ deviceId: 'dev-removed', notes: 'New' }),
        },
      },
      {
        'dev-deprov': {
          row: 4,
          cells: cellRow({
            deviceId: 'dev-deprov',
            status: 'DEPROVISION:RETIRING_DEVICE',
          }),
        },
      },
      {
        'dev-equal': {
          row: 5,
          cells: cellRow({ deviceId: 'dev-equal', notes: 'Old' }),
        },
      },
    ],
    context({}, { step: 'validateRows', result: async () => read }),
  );
  assert.equal(answer.success.length, 0);
  const entries = Object.fromEntries(
    answer.failure.map((entry) => [
      Object.keys(entry)[0],
      Object.values(entry)[0],
    ]),
  );
  const expected = {
    error: 'row-rejected',
    reasons: [
      {
        column: null,
        submittedValue: null,
        reason: 'Outside your access',
      },
    ],
    read: false,
    observedAt: null,
  };
  let row = 1;
  for (const id of devices.map((device) => device.deviceId)) {
    const { row: actualRow, ...rest } = entries[id];
    assert.equal(actualRow, row);
    assert.deepEqual(rest, expected, id);
    row += 1;
  }
  const serialized = JSON.stringify(answer);
  for (const leaked of [
    'SN-',
    'Old',
    'ACTIVE',
    'RETIRING_DEVICE',
    staleAt,
    now,
  ])
    assert.ok(!serialized.includes(leaked), leaked);
});

test('S2-B6: validateRows throws on a failed screen call and on each malformed answer', async () => {
  const devices = [{ deviceId: 'dev-a', orgUnitPath: '/School A' }];
  const item = {
    'dev-a': {
      row: 1,
      cells: cellRow({ deviceId: 'dev-a', notes: 'New' }),
    },
  };
  const read = { success: [], failure: [] };
  const base = database({ devices });
  const original = base.query.bind(base);
  const definition = () => type({ database: base });

  let calls = 0;
  base.query = async (sql, values = []) => {
    if (sql.includes('screen_job_batch_scope')) {
      calls += 1;
      throw new Error('connection lost');
    }
    return original(sql, values);
  };
  const before = calls;
  await assert.rejects(
    definition().handlers.validateRows.sendRound(
      [item],
      context({}, { step: 'validateRows', result: async () => read }),
    ),
    /connection lost/,
  );
  assert.equal(calls, before + 1);
  assert.ok(calls > 0);
  assert.equal(calls, 1, 'the step does not retry a failed screen call.');

  for (const rows of [
    [],
    [
      { itemId: 'dev-a', currentPath: '/School A', outside: false },
      { itemId: 'dev-a', currentPath: '/School A', outside: false },
    ],
    [{ itemId: 'dev-a', currentPath: 3, outside: false }],
    [{ itemId: 'dev-a', currentPath: '/School A', outside: 'no' }],
    [{ itemId: 'dev-other', currentPath: '/School A', outside: false }],
    [{ itemId: 'dev-a', outside: false }],
  ]) {
    base.query = async (sql, values = []) => {
      if (sql.includes('screen_job_batch_scope')) return { rows };
      return original(sql, values);
    };
    await assert.rejects(
      definition().handlers.validateRows.sendRound(
        [item],
        context({}, { step: 'validateRows', result: async () => read }),
      ),
      /The row scope answer (holds one row for each item|is invalid)\./,
    );
  }
});

test('finalize-memory: a kept import item holds no cell text', async () => {
  const stored = {
    assetTag: 'Old tag',
    annotatedLocation: 'Old location',
    annotatedUser: 'old@example.org',
    notes: 'Old note',
    orgUnitPath: '/Old unit',
  };
  const edited = {
    annotatedAssetId: 'New tag',
    annotatedLocation: 'New location',
    annotatedUser: 'new@example.org',
    notes: 'New note',
    orgUnitPath: '/New unit',
  };
  const definition = type({
    database: database({ devices: [{ deviceId: 'dev-a', ...stored }] }),
  });
  const cells = cellRow({ deviceId: 'dev-a', status: 'DISABLED', ...edited });
  const { success } = await definition.handlers.validateRows.sendRound(
    [{ 'dev-a': { row: 2, cells } }],
    context({}, { step: 'validateRows', result: async () => null }),
  );
  const texts = Object.values({ ...stored, ...edited });
  for (const text of texts)
    assert.ok(JSON.stringify(success).includes(text), text);
  const kept = definition.keepItem(success[0]);
  const field = { changeType: 'field', action: undefined, reason: undefined };
  assert.deepEqual(kept, {
    'dev-a': {
      row: 2,
      lines: [
        ...Array(5).fill(field),
        { changeType: 'status', action: 'disable', reason: null },
      ],
      warnings: 0,
      read: false,
      observedAt: now.toISOString(),
    },
  });
  for (const text of texts)
    assert.ok(!JSON.stringify(kept).includes(text), text);
});

test('finalize-memory: 10,000 random kept items give the same outputs, index, status, and result items', async () => {
  // A seeded source of numbers, so a failed run repeats.
  let state = 20_261_225;
  const below = (limit) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  const pick = (...list) => list[below(list.length)];
  const options = {
    mode: 'sync-changes',
    source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
  };
  /** One result batch of the real handler, for random rows of random devices. */
  const batchOf = async (prefix, size) => {
    const ids = Array.from({ length: size }, (_, index) => prefix + index);
    const devices = ids.map((deviceId) => ({
      deviceId,
      status: pick('ACTIVE', 'ACTIVE', 'DISABLED', 'DEPROVISIONED'),
      annotatedLocation: pick(null, 'Same'),
      notes: pick(null, 'Same'),
      // An unreadable time gives no observation time.
      lastEntitySync: pick(new Date(now - below(1e9)), 'none'),
      removedAt: below(20) === 0 ? now : null,
    }));
    const definition = type({ database: database({ devices }) });
    const answer = await definition.handlers.validateRows.sendRound(
      ids.map((id) => ({
        [id]: {
          row: below(50_000),
          duplicateTags: ['Twice'],
          cells: cellRow({
            deviceId: id,
            status: pick(
              ...['', '', '', 'ACTIVE', 'DISABLED', 'SHIPPED'],
              ...[
                'DEPROVISION:RETIRING_DEVICE',
                'DEPROVISION:UPGRADE_TRANSFER',
              ],
            ),
            annotatedAssetId: pick('', '', 'Once', 'Twice'),
            annotatedLocation: pick('', '', 'Same', '[clear]'),
            notes: pick('', '', 'Same', 'Other', '[clear]'),
            orgUnitPath: pick('', '', '/School A', '/School B'),
          }),
        },
      })),
      context(options, {
        step: 'validateRows',
        result: async () => ({
          success: ids.filter(() => below(3) === 0).map((id) => ({ [id]: {} })),
          failure: ids
            .filter(() => below(30) === 0)
            .map((id) => ({ [id]: {} })),
        }),
      }),
    );
    return answer;
  };
  const definition = type({ database: database() });
  /** Each answer that the last step of a job takes from its result batches. */
  const answersOf = (resultBatches) => {
    const arrays = {
      success: resultBatches.flatMap(({ success }) => success),
      failure: resultBatches.flatMap(({ failure }) => failure),
    };
    const outputs = definition.outputs({
      options,
      stepResults: new Map([['validateRows', arrays]]),
    });
    return {
      outputs,
      index: definition.stepIndex({ resultBatches }),
      status: definition.status(arrays, outputs),
      results: arrays.success.map((item) => definition.resultItem(item)),
    };
  };
  const statuses = new Set();
  let items = 0;
  for (let job = 0; job < 900; job += 1) {
    const batches = [];
    for (let batch = below(3); batch >= 0; batch -= 1)
      batches.push(await batchOf(`dev-${batch}-`, 1 + below(20)));
    const expected = answersOf(batches);
    const kept = batches.map((batch) => ({
      ...batch,
      success: batch.success.map((item) => definition.keepItem(item)),
      failure: batch.failure.map((item) => definition.keepFailure(item)),
    }));
    assert.ok(isDeepStrictEqual(answersOf(kept), expected), `job ${job}`);
    statuses.add(expected.status);
    items += expected.results.length;
  }
  assert.ok(items >= 10_000, `The run kept ${items} items.`);
  assert.equal(statuses.size, 2);
});

test('import-failure-memory: keepFailure keeps the refusal fields and drops the reasons', () => {
  const definition = type({ database: database() });
  const refusal = {
    error: 'row-rejected',
    row: 7,
    reasons: [
      {
        column: 'Status',
        submittedValue: 'x'.repeat(2_000),
        reason: 'The Status cell is not valid.',
      },
    ],
    read: true,
    observedAt: now.toISOString(),
  };
  const kept = definition.keepFailure({ 'dev-a': refusal });
  assert.deepEqual(kept, {
    'dev-a': {
      error: 'row-rejected',
      row: 7,
      read: true,
      observedAt: now.toISOString(),
    },
  });
  assert.equal('reasons' in Object.values(kept)[0], false);
  assert.ok(!JSON.stringify(kept).includes('not valid'));
  assert.ok(!JSON.stringify(kept).includes('x'.repeat(64)));
});

test('import-failure-memory: keepFailure keeps an entry without reasons whole', () => {
  const definition = type({ database: database() });
  const item = {
    'dev-b': {
      error: 'permission-denied',
      code: 'permission-denied',
      text: 'The file is not available.',
      retry: true,
    },
  };
  assert.deepEqual(definition.keepFailure(item), item);
});

test('import-failure-memory: keepItem keeps the number of warnings in the outputs', () => {
  const definition = type({ database: database() });
  const options = {
    mode: 'sync-changes',
    source: { type: 'csv', name: 'a.csv', sizeBytes: 100 },
  };
  const warnings = [
    'duplicate asset tag warning '.repeat(160),
    'second warning',
    'third',
  ];
  const success = {
    'dev-a': {
      row: 2,
      lines: [],
      warnings,
      serialNumber: 'S-1',
      orgUnitPath: '/School A',
      read: true,
      observedAt: now.toISOString(),
    },
  };
  const kept = definition.keepItem(success);
  assert.equal(Object.values(kept)[0].warnings, 3);
  assert.ok(!JSON.stringify(kept).includes('duplicate asset tag'));
  const outputs = definition.outputs({
    jobId,
    executionId,
    displayId: 'IMP-001',
    options,
    stepResults: new Map([
      [
        'readSource',
        {
          success: [
            {
              'upload.csv': {
                rows: 1,
                unchanged: 0,
                rejected: 0,
                warnings: 0,
                records: 'x',
              },
            },
          ],
          failure: [],
        },
      ],
      ['validateRows', { success: [kept], failure: [] }],
    ]),
  });
  assert.equal(outputs.warnings, 3);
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
