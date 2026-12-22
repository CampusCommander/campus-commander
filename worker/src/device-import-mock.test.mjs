/**
 * The import validation handlers against admin-sdk-mock 0.3.0 (design section 9, W3). The org unit
 * tree read, the Directory device read, and the telemetry read answer through the mock, so the real
 * Google clients run and no live Google call leaves the test. The database and the cache are fakes;
 * the job store is the real file store under a temporary root.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMock } from '@campuscommander/admin-sdk-mock';
import {
  GoogleDeviceReader,
  personDriveClient,
  validateServiceAccount,
} from '@campus/google-connection';
import { createJobFileStore, uploadPath } from '@campus/job-files';
import {
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  GOOGLE_CAPABILITIES,
  createCsvWriter,
  deviceEditRowChecksum,
} from '@campus/application-contracts';
import { importJobType, readSourceRecords } from './device-import-steps.ts';

const scopes = ['device-inventory', 'school-ou-references', 'drive-files'].map(
  (id) => GOOGLE_CAPABILITIES.find((capability) => capability.id === id).scope,
);
const jobId = randomUUID();
const executionId = randomUUID();
const correlationId = randomUUID();
const signal = () => AbortSignal.timeout(60_000);

let mock;
let domain;
let credential;
let reader;
let devices;
let location;

const atomic = (value) => (value instanceof Date ? value : new Date(value));
const stamp = () => new Date().toISOString();

/** One row of the template cells, built by column key. */
function cellsOf(fields = {}) {
  const cells = DEVICE_EDIT_TEMPLATE_COLUMNS.map(() => '');
  for (const [key, value] of Object.entries(fields))
    cells[
      DEVICE_EDIT_TEMPLATE_COLUMNS.findIndex((column) => column.key === key)
    ] = value ?? '';
  return cells;
}

/** One CSV file with its header row. */
function csvFile(rows) {
  const writer = createCsvWriter();
  let text =
    writer.start() +
    writer.row(DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => column.header));
  for (const cells of rows) text += writer.row(cells);
  return Buffer.from(text, 'utf8');
}

/** The database of the run: the step credential and the cached device rows. */
function database(stored, cache, outside = new Set()) {
  return {
    async query(sql, values = []) {
      if (sql.includes('screen_job_batch_scope')) {
        const items = JSON.parse(values[2]);
        return {
          rows: items.map((item) => ({
            itemId: item.id,
            currentPath: item.path,
            outside: outside.has(item.id),
          })),
        };
      }
      if (sql.includes('read_job_step_connection'))
        return {
          rows: [
            {
              result: {
                outcome: 'ready',
                generation: 1,
                credentialId: randomUUID(),
                envelope: { ciphertext: 'fixture' },
              },
            },
          ],
        };
      if (sql.includes('job_google_credential'))
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: randomUUID(),
                envelope: { ciphertext: 'fixture' },
              },
            },
          ],
        };
      if (sql.includes('clock_timestamp'))
        return { rows: [{ result: stamp() }] };
      if (sql.includes('asset_tag=ANY')) return { rows: [] };
      if (sql.includes('FROM cc.devices'))
        return {
          rows: values[1].flatMap((id) =>
            stored.has(id) ? [stored.get(id)] : [],
          ),
        };
      throw new Error(`Unexpected call: ${sql}`);
    },
    cache,
  };
}

/** The cache double of a step: every call answers nothing. */
const nullCache = new Proxy(
  {},
  {
    get: () => async () => undefined,
  },
);

before(async () => {
  mock = await startMock();
  location = await mkdtemp(join(tmpdir(), 'cc-import-mock-'));
  mock.useInProcess();
  domain = await mock.createDomain({
    tier: 'small',
    seed: 'import-validation',
  });
  const key = mock.credential(domain.customerId, scopes);
  credential = {
    serviceAccount: validateServiceAccount(key, key.client_id),
    subject: domain.adminEmail,
  };
  reader = new GoogleDeviceReader();
  const all = [];
  for await (const page of reader.devicePages(
    credential,
    domain.customerId,
    signal(),
  ))
    all.push(...page);
  assert.ok(all.length >= 3, 'The mock seeds at least three devices.');
  devices = all.slice(0, 3);
});

after(async () => {
  await mock?.close();
  if (location) await rm(location, { recursive: true, force: true });
});

test('the parse, the stale read, the Google refresh, and the compare round trip', async () => {
  const [changed, mistyped, unchanged] = devices;
  const stored = new Map(
    devices.map((device) => [
      device.deviceId,
      {
        device_id: device.deviceId,
        status: 'ACTIVE',
        asset_tag: device.assetTag ?? null,
        annotated_location: 'Stale room',
        annotated_user: device.annotatedUser ?? null,
        notes: 'Stale note',
        org_unit_path: device.orgUnitPath,
        serial_number: device.serialNumber ?? null,
        // An old stamp makes every candidate stale (design section 6, step 8).
        last_entity_sync: new Date('2026-01-01T00:00:00.000Z'),
        removed_at: null,
      },
    ]),
  );
  const tree = await reader.readOrgUnitTree(
    credential,
    domain.customerId,
    signal(),
  );
  const mistypedUnit = '/Schools/Not-A-Real-Unit';
  assert.equal(
    tree.some(
      (unit) => unit.orgUnitPath.toLowerCase() === mistypedUnit.toLowerCase(),
    ),
    false,
  );
  const unchangedChecksum = await deviceEditRowChecksum({
    deviceId: unchanged.deviceId,
    status: '',
    annotatedAssetId: '',
    annotatedLocation: '',
    annotatedUser: '',
    notes: '',
    orgUnitPath: '',
  });
  const store = await createJobFileStore({ location });
  await store.write(
    uploadPath(jobId),
    [
      csvFile([
        cellsOf({
          deviceId: changed.deviceId,
          // The location that Google holds arrives fresh from the read, so the row proposes no
          // change. The stale cache holds another value.
          annotatedLocation: changed.annotatedLocation,
          orgUnitPath: changed.orgUnitPath,
        }),
        cellsOf({ deviceId: mistyped.deviceId, orgUnitPath: mistypedUnit }),
        cellsOf({
          deviceId: unchanged.deviceId,
          checksum: unchangedChecksum,
        }),
      ]),
    ],
    1 << 20,
  );
  const deps = {
    database: database(stored, nullCache),
    cache: nullCache,
    reader,
    orgUnits: reader,
    cipher: { open: () => credential },
    drive: (access, subject, runSignal) =>
      personDriveClient(access, subject, runSignal),
    now: () => new Date('2026-12-14T12:00:00.000Z'),
  };
  const definition = importJobType(deps);
  const options = {
    mode: 'sync-changes',
    statusPermissions: [],
    source: { type: 'csv', name: 'devices.csv', sizeBytes: 100 },
  };
  const context = (step, extras = {}) => ({
    jobId,
    executionId,
    customerId: domain.customerId,
    correlationId,
    displayId: 'IMP-001',
    step,
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options,
    signal: signal(),
    ...extras,
  });
  const files = {
    store,
    own: async () => null,
    result: async () => null,
    batches: () => 1,
  };

  const source = await definition.handlers.readSource.run(
    context('readSource'),
    files,
  );
  assert.equal(source.failure.length, 0);
  const entry = source.success[0]['upload.csv'];
  assert.equal(entry.rows, 3);
  assert.equal(entry.unchanged, 1);
  assert.equal(entry.candidates, 1);
  assert.equal(entry.rejected, 1);
  assert.equal(entry.rejectedReasons, 1);
  const records = [];
  for await (const record of readSourceRecords(store, entry.records))
    records.push(record);
  assert.deepEqual(
    records
      .filter((record) => record.k === 'candidate')
      .map((record) => record.deviceId),
    [changed.deviceId],
  );
  assert.equal(records.find((record) => record.k === 'rejected').row, 3);

  const items = await definition.splitItems(
    { ...files, result: async () => source },
    options,
  );
  assert.deepEqual(
    items.map((item) => Object.keys(item)[0]),
    [changed.deviceId],
  );

  const stale = await definition.handlers.selectStale.sendRound(
    items,
    context('selectStale'),
  );
  assert.equal(stale.success[0][changed.deviceId].stale, true);

  const fetched = await definition.handlers.fetchFromApi.sendRound(
    items,
    context('fetchFromApi'),
  );
  assert.equal(fetched.failure.length, 0);
  const observed = fetched.success[0][changed.deviceId];
  assert.equal(observed.deviceId, changed.deviceId);
  // The cache takes the fresh observation, as `deviceCache` writes it.
  const cached = stored.get(changed.deviceId);
  cached.status = observed.status;
  cached.asset_tag = observed.assetTag;
  cached.annotated_location = observed.annotatedLocation;
  cached.annotated_user = observed.annotatedUser;
  cached.notes = observed.notes;
  cached.org_unit_path = observed.orgUnitPath;
  cached.last_entity_sync = atomic(observed.observedAt);

  const compared = await definition.handlers.validateRows.sendRound(
    items,
    context('validateRows', {
      result: async (step) => (step === 'fetchFromApi' ? fetched : null),
    }),
  );
  assert.equal(compared.failure.length, 0);
  const row = compared.success[0][changed.deviceId];
  // The stale room proposes nothing, because the read replaced it with the Google value.
  assert.deepEqual(
    row.lines.filter((line) => line.field === 'annotatedLocation'),
    [],
  );
  assert.equal(row.read, true);
});

test('R6: the registered import type keeps found, missing, and failed devices apart on mixed batch parts', async () => {
  const group = [
    { 'dev-a': { row: 2 } },
    { 'dev-b': { row: 3 } },
    { 'dev-fail': { row: 4 } },
  ];
  const readerWithBatch = new GoogleDeviceReader({
    batch: {
      async execute(call) {
        assert.deepEqual(
          call.requests.map((request) => request.id),
          ['dev-a', 'dev-b', 'dev-fail'],
        );
        return {
          succeeded: new Map([
            [
              'dev-a',
              [
                {
                  deviceId: 'dev-a',
                  status: 'ACTIVE',
                  orgUnitPath: '/School A',
                },
              ],
            ],
          ]),
          failed: new Map([
            [
              'dev-b',
              {
                kind: 'not-found',
                status: 404,
                reason: null,
                attempts: { quota: 0, transient: 0 },
                body: null,
              },
            ],
            [
              'dev-fail',
              {
                kind: 'rejected',
                status: 403,
                reason: null,
                attempts: { quota: 0, transient: 0 },
                body: null,
              },
            ],
          ]),
        };
      },
    },
  });
  const dependencyDatabase = {
    async query(sql) {
      if (sql.includes('job_google_credential'))
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: randomUUID(),
                envelope: { ciphertext: 'fixture' },
              },
            },
          ],
        };
      throw new Error(`Unexpected call: ${sql}`);
    },
  };
  const definition = importJobType({
    database: dependencyDatabase,
    cipher: { open: () => credential },
    orgUnits: { readOrgUnitTree: async () => [] },
    reader: readerWithBatch,
    cache: nullCache,
    now: () => new Date('2026-12-14T12:00:00.000Z'),
  });
  const answer = await definition.handlers.fetchFromApi.sendRound(group, {
    jobId,
    executionId,
    customerId: domain.customerId,
    correlationId,
    displayId: 'IMP-001',
    step: 'fetchFromApi',
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options: { mode: 'sync-changes', statusPermissions: [] },
    signal: signal(),
  });
  assert.equal(answer.success.length, 2);
  assert.equal(answer.failure.length, 1);
  const found = answer.success.find((item) => item['dev-a'])?.['dev-a'];
  assert.equal(found?.deviceId, 'dev-a');
  assert.equal(found?.observedAt, '2026-12-14T12:00:00.000Z');
  const missing = answer.success.find((item) => item['dev-b'])?.['dev-b'];
  assert.equal(missing?.removed, true);
  assert.equal(missing?.observedAt, '2026-12-14T12:00:00.000Z');
  assert.deepEqual(answer.failure[0], {
    'dev-fail': { error: 'permission-denied' },
  });
});
