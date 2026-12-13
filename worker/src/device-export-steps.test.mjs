/**
 * The export job type of the job execution design (slice 9a scope item 3). The cases prove the
 * rules that the released worker export held (`worker/src/device-export.ts` at 7c96dae): the edit
 * cells and the row checksum, the report columns and the grid text, the CSV bytes, the file cap,
 * the one Sheet, and the create intent. The frame cases are `job-steps.test.mjs`.
 *
 * Guards of the card with a check here:
 * G4  one Sheet: a retry after the intent file creates no second Sheet and ends `interrupted`
 * G11 CSV bytes: today's bytes for the same rows, an empty export holds the header only
 * G13 outputs hold the export path and the Sheet URL, and the result projection holds no cells
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_UPDATE_FIELD_LIMITS,
  createCsvReader,
  csvRecordText,
  csvTextBytes,
  deviceEditRowChecksum,
  deviceEditUnescapeCell,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  exportPath,
} from '@campus/job-files';
import { GOOGLE_SHEET_TAB_TITLE } from '@campus/google-connection';
import {
  DEVICE_EXPORT_MAX_BYTES,
  EXPORT_FILE_NAME,
  exportJobTypes,
} from './device-export-steps.ts';

const customerId = 'C0123456';
const displayId = 'EXP-002';
const now = () => new Date('2026-10-02T00:00:00.000Z');

let location;

before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-device-export-'));
});

after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

/** One device row of the read, in the column shape of `cc.devices`. */
function deviceRow(deviceId, overrides = {}) {
  return {
    device_id: deviceId,
    serial_number: `serial-${deviceId}`,
    model: 'Chromebook 300e',
    status: 'ACTIVE',
    asset_tag: `ASSET-${deviceId}`,
    annotated_location: 'Room 12',
    annotated_user: 'person@example.org',
    notes: 'note',
    org_unit_path: '/Schools/North',
    last_contact: new Date('2026-10-01T10:00:00.000Z'),
    auto_update_through: null,
    battery_status: 'reported',
    battery_health: 'normal',
    battery_capacity_percent: 88,
    battery_reported_at: new Date('2026-10-01T09:00:00.000Z'),
    last_entity_sync: new Date('2026-10-01T09:30:00.000Z'),
    ...overrides,
  };
}

/** A database double that answers one row per requested ID it holds. */
function fakeDatabase(rows) {
  const calls = [];
  return {
    calls,
    async query(text, values) {
      calls.push({ text, values });
      // The Sheet step reads its connection credential through the 6a read.
      if (text.includes('read_job_step_connection'))
        return {
          rows: [
            {
              result: {
                outcome: 'ready',
                generation: 1,
                credentialId: 'credential-1',
                envelope: { key: 'fixture' },
              },
            },
          ],
        };
      const held = new Map(rows.map((row) => [row.device_id, row]));
      const ids = values[1];
      return {
        rows: ids.map((id) => held.get(id)).filter((row) => row !== undefined),
      };
    },
  };
}

/** A Drive double that records the create, the format, and the written rows. */
function fakeDrive(options = {}) {
  const calls = { access: [], sheets: 0, formats: [], rows: [] };
  let rowsWritten = 0;
  const client = {
    async createSheet(title) {
      calls.sheets += 1;
      if (options.createError) throw options.createError;
      calls.title = title;
      return { spreadsheetId: 'fixture-sheet', sheetId: 4 };
    },
    async setTextFormat(spreadsheetId, sheetId, columns) {
      calls.formats.push({ spreadsheetId, sheetId, columns });
    },
    async writeRows(spreadsheetId, title, columns, rows) {
      calls.wrote = { spreadsheetId, title, columns };
      for await (const cells of rows) {
        calls.rows.push(cells);
        rowsWritten += 1;
        if (options.writeError) throw options.writeError;
      }
      return rowsWritten;
    },
  };
  return {
    calls,
    async factory(access) {
      calls.access.push(access);
      return client;
    },
  };
}

/** One handler call setup: the type, a temporary store, and the context. */
async function harness(options = {}) {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const store = await createJobFileStore({ location });
  const database = fakeDatabase(options.devices ?? []);
  const drive = fakeDrive(options.drive);
  const [definition] = exportJobTypes({
    database,
    drive: drive.factory,
    now,
    maxBytes: options.maxBytes,
  });
  const context = {
    jobId,
    executionId,
    customerId,
    correlationId: randomUUID(),
    displayId,
    step: 'buildExport',
    batch: 0,
    attempt: 0,
    batchCount: 1,
    options: {
      purpose: options.purpose ?? 'edit',
      format: options.format ?? 'csv',
      columns: options.columns ?? [],
      sort: { field: 'serialNumber', direction: 'asc' },
      driveSubject: options.format === 'sheet' ? 'person@example.org' : null,
    },
    signal: AbortSignal.timeout(5_000),
    log: () => undefined,
  };
  const files = (batches) => ({
    store,
    own: async () => null,
    result: async (step, batch) => {
      const path = batchResultsPath(jobId, executionId, step, batch);
      return (await store.exists(path))
        ? await store.readJson(path, DEVICE_EXPORT_MAX_BYTES)
        : null;
    },
    batches: () => batches,
  });
  return {
    jobId,
    executionId,
    store,
    database,
    drive,
    definition,
    context,
    files,
  };
}

/** The buildExport handler of one definition. */
const buildOf = (definition) => definition.handlers.buildExport;
const aggregateOf = (definition) => definition.handlers.aggregateDataset;
const sheetOf = (definition) => definition.handlers.writeSheet;

/** One batch file of buildExport, written as the frame writes it. */
async function writeBatch(run, batch, arrays) {
  await run.store.writeJson(
    batchResultsPath(run.jobId, run.executionId, 'buildExport', batch),
    arrays,
    DEVICE_EXPORT_MAX_BYTES,
  );
  return batch + 1;
}

/** The aggregateDataset answer of one execution, written as the frame writes it. */
async function writeAggregate(run, answer) {
  await run.store.writeJson(
    batchResultsPath(run.jobId, run.executionId, 'aggregateDataset', 0),
    answer,
    DEVICE_EXPORT_MAX_BYTES,
  );
}

/** The records of one CSV byte string. */
function recordsOf(bytes) {
  const reader = createCsvReader();
  const records = [];
  for (const chunk of [bytes.toString('utf8')]) {
    for (const record of reader.push(chunk)) records.push(record);
  }
  for (const record of reader.end()) records.push(record);
  return records;
}

test('the type holds buildExport and the after steps of the format', () => {
  const [definition] = exportJobTypes({
    database: fakeDatabase([]),
    drive: fakeDrive().factory,
  });
  assert.equal(definition.type, 'deviceExport');
  assert.equal(definition.dataKey, 'devices');
  assert.deepEqual(definition.steps, ['buildExport']);
  assert.equal(definition.resultStep, 'buildExport');
  assert.deepEqual(definition.after, ['aggregateDataset', 'writeSheet']);
  assert.deepEqual(definition.afterFor({ format: 'csv' }), [
    'aggregateDataset',
  ]);
  assert.deepEqual(definition.afterFor({ format: 'sheet' }), [
    'aggregateDataset',
    'writeSheet',
  ]);
  // The projection keeps the device ID only, so results.json holds no cells (guard G13).
  assert.deepEqual(
    definition.resultItem({ 'device-9': { cells: ['a', 'b'] } }),
    { 'device-9': {} },
  );
});

test('buildExport renders the edit cells with the checksum and the escapes', async () => {
  const row = deviceRow('device-0', {
    device_id: '+155****4567',
    serial_number: 'se,rial"0',
    notes: '=SUM(A1:A2)',
    annotated_user: '@person',
  });
  const run = await harness({ devices: [row] });
  const answer = await buildOf(run.definition).sendRound(
    [{ [row.device_id]: {} }],
    run.context,
  );
  assert.equal(answer.failure.length, 0);
  assert.equal(answer.success.length, 1);
  const [id] = Object.keys(answer.success[0]);
  const cells = answer.success[0][id].cells;
  assert.equal(cells.length, 10);
  assert.deepEqual(cells.slice(0, 9), [
    '\t+155****4567',
    'se,rial"0',
    'Chromebook 300e',
    'ACTIVE',
    'ASSET-device-0',
    'Room 12',
    '\t@person',
    '\t=SUM(A1:A2)',
    '/Schools/North',
  ]);
  const expected = await deviceEditRowChecksum({
    deviceId: '+155****4567',
    status: 'ACTIVE',
    annotatedAssetId: 'ASSET-device-0',
    annotatedLocation: 'Room 12',
    annotatedUser: '@person',
    notes: '=SUM(A1:A2)',
    orgUnitPath: '/Schools/North',
  });
  assert.equal(cells[9], expected);
  assert.equal(deviceEditUnescapeCell(cells[1]), 'se,rial"0');
  // The read holds the whole batch in the order of the file.
  assert.deepEqual(run.database.calls[0].values, [
    customerId,
    ['+155****4567'],
  ]);
});

test('buildExport renders a report with the stored columns and the grid text', async () => {
  const row = deviceRow('device-0', {
    serial_number: '=serial-0',
    auto_update_through: '2030-06-30',
  });
  const run = await harness({
    devices: [row],
    purpose: 'report',
    columns: [
      'serialNumber',
      'status',
      'lastContact',
      'battery',
      'autoUpdateThrough',
    ],
  });
  const answer = await buildOf(run.definition).sendRound(
    [{ 'device-0': {} }],
    run.context,
  );
  const cells = answer.success[0]['device-0'].cells;
  assert.deepEqual(cells, [
    '\t=serial-0',
    'Active',
    '2026-10-01T10:00:00.000Z',
    'Normal',
    '2030-06-30',
  ]);
});

test('buildExport writes no entry for a device that the cache no longer holds', async () => {
  const run = await harness({ devices: [] });
  const answer = await buildOf(run.definition).sendRound(
    [{ 'device-missing': {} }],
    run.context,
  );
  assert.deepEqual(answer, { success: [], failure: [] });
});

test('aggregateDataset writes today bytes in batch order and answers the file facts', async () => {
  const devices = [deviceRow('device-0'), deviceRow('device-1')];
  const run = await harness({ devices });
  const build = buildOf(run.definition);
  let batches = 0;
  for (const [batch, group] of [
    [0, devices.slice(0, 1)],
    [1, devices.slice(1)],
  ]) {
    const answer = await build.sendRound(
      group.map((row) => ({ [row.device_id]: {} })),
      run.context,
    );
    batches = await writeBatch(run, batch, answer);
  }
  const answer = await aggregateOf(run.definition).run(
    run.context,
    run.files(batches),
  );
  assert.equal(answer.failure.length, 0);
  assert.equal(answer.success.length, 1);
  const facts = answer.success[0][EXPORT_FILE_NAME];
  assert.equal(facts.rows, 2);
  assert.equal(facts.columns, 10);
  const bytes = await run.store.openRead(
    exportPath(run.jobId, run.executionId),
  );
  const chunks = [];
  for await (const chunk of bytes) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  assert.equal(text.startsWith('\uFEFF'), true, 'the file starts with the BOM');
  assert.equal(text.includes('\r\n'), true, 'the records end with CRLF');
  const records = recordsOf(Buffer.from(text, 'utf8'));
  assert.equal(records.length, 3);
  assert.deepEqual(records[0].cells, [...DEVICE_EDIT_TEMPLATE_HEADERS]);
  assert.equal(records[1].cells[0], 'device-0');
  assert.equal(records[2].cells[0], 'device-1');
  assert.equal(facts.sizeBytes, Buffer.byteLength(text, 'utf8'));
  assert.equal(facts.sizeBytes, records.length > 0 ? facts.sizeBytes : 0);
});

test('a worst row takes 19,390 bytes at most and every limit writes', async () => {
  const wide = '\u{1F600}';
  const path = `/${'\u20AC'.repeat(4095)}`;
  const atLimit = (units, character) =>
    character.repeat(units / character.length);
  const row = deviceRow('device-0', {
    device_id: atLimit(128, wide),
    serial_number: atLimit(256, wide),
    model: atLimit(256, wide),
    status: atLimit(64, wide),
    asset_tag: atLimit(DEVICE_UPDATE_FIELD_LIMITS.annotatedAssetId, wide),
    annotated_location: atLimit(
      DEVICE_UPDATE_FIELD_LIMITS.annotatedLocation,
      wide,
    ),
    annotated_user: atLimit(DEVICE_UPDATE_FIELD_LIMITS.annotatedUser, wide),
    notes: atLimit(DEVICE_UPDATE_FIELD_LIMITS.notes, wide),
    org_unit_path: path,
  });
  const run = await harness({ devices: [row] });
  const answer = await buildOf(run.definition).sendRound(
    [{ [row.device_id]: {} }],
    run.context,
  );
  const cells = answer.success[0][row.device_id].cells;
  assert.equal(cells.length, 10);
  const bytes = csvTextBytes(csvRecordText(cells));
  assert.ok(bytes <= 19_390, `a worst row takes ${bytes} bytes`);
  // The row still holds every value, so the bound is not met by dropping a cell.
  assert.equal(deviceEditUnescapeCell(cells[8]), path);
  assert.equal(deviceEditUnescapeCell(cells[7]), atLimit(500, wide));
  assert.equal(deviceEditUnescapeCell(cells[4]), atLimit(256, wide));
});

test('an empty export writes the header row only', async () => {
  const run = await harness();
  const answer = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  const facts = answer.success[0][EXPORT_FILE_NAME];
  assert.equal(facts.rows, 0);
  assert.equal(facts.columns, DEVICE_EDIT_TEMPLATE_HEADERS.length);
  const stream = await run.store.openRead(
    exportPath(run.jobId, run.executionId),
  );
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const records = recordsOf(Buffer.concat(chunks));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].cells, [...DEVICE_EDIT_TEMPLATE_HEADERS]);
});

test('an export past the cap answers export-too-large and keeps no file', async () => {
  // A header above the cap refuses before any row.
  const narrow = await harness({ maxBytes: 64 });
  const first = await aggregateOf(narrow.definition).run(
    narrow.context,
    narrow.files(0),
  );
  assert.deepEqual(first.failure, [
    { aggregateDataset: { error: 'export-too-large' } },
  ]);
  assert.equal(
    await narrow.store.exists(exportPath(narrow.jobId, narrow.executionId)),
    false,
  );

  // A row above the cap refuses after the header and removes the partial file.
  const run = await harness({ maxBytes: 200 });
  await run.store.writeJson(
    batchResultsPath(run.jobId, run.executionId, 'buildExport', 0),
    { success: [{ 'device-0': { cells: ['x'.repeat(128)] } }], failure: [] },
    DEVICE_EXPORT_MAX_BYTES,
  );
  const aggregated = await aggregateOf(run.definition).run(
    run.context,
    run.files(1),
  );
  assert.deepEqual(aggregated.failure, [
    { aggregateDataset: { error: 'export-too-large' } },
  ]);
  assert.equal(
    await run.store.exists(exportPath(run.jobId, run.executionId)),
    false,
    'the store removes the partial file',
  );
});

test('aggregateDataset keeps the one file when a retry finds it', async () => {
  const run = await harness();
  const first = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  const path = exportPath(run.jobId, run.executionId);
  const stream = await run.store.openRead(path);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const before = Buffer.concat(chunks);
  const second = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  assert.deepEqual(second, first);
  const again = await run.store.openRead(path);
  const after = [];
  for await (const chunk of again) after.push(chunk);
  assert.deepEqual(Buffer.concat(after), before, 'the winner bytes stay');
});

test('writeSheet creates one Sheet with the tab, the TEXT format, and the CSV rows', async () => {
  const run = await harness({
    format: 'sheet',
    devices: [deviceRow('device-0')],
  });
  const build = buildOf(run.definition);
  const answer = await build.sendRound([{ 'device-0': {} }], run.context);
  await writeBatch(run, 0, answer);
  const aggregate = await aggregateOf(run.definition).run(
    run.context,
    run.files(1),
  );
  await writeAggregate(run, aggregate);
  const sheet = await sheetOf(run.definition).run(run.context, run.files(1));
  assert.equal(sheet.failure.length, 0);
  const [spreadsheetId] = Object.keys(sheet.success[0]);
  assert.equal(spreadsheetId, 'fixture-sheet');
  assert.deepEqual(sheet.success[0][spreadsheetId], {
    sheetUrl: 'https://docs.google.com/spreadsheets/d/fixture-sheet/edit',
    rows: 1,
    columns: DEVICE_EDIT_TEMPLATE_HEADERS.length,
  });
  assert.equal(run.drive.calls.sheets, 1);
  assert.equal(run.drive.calls.title, 'devices-for-editing-EXP-002');
  assert.deepEqual(run.drive.calls.formats, [
    {
      spreadsheetId: 'fixture-sheet',
      sheetId: 4,
      columns: DEVICE_EDIT_TEMPLATE_HEADERS.length,
    },
  ]);
  assert.equal(run.drive.calls.wrote.title, GOOGLE_SHEET_TAB_TITLE);
  assert.deepEqual(run.drive.calls.rows[0], [...DEVICE_EDIT_TEMPLATE_HEADERS]);
  assert.equal(run.drive.calls.rows.length, 2);
  // The credential and the frozen subject reach the factory.
  assert.equal(run.drive.calls.access.length, 1);
  assert.equal(run.drive.calls.access[0].subject, 'person@example.org');
});

test('writeSheet creates no second Sheet when the intent file exists', async () => {
  const run = await harness({ format: 'sheet' });
  // A first call whose create answer was lost leaves the intent and no result.
  const failing = fakeDrive({ createError: new Error('lost answer') });
  const [definition] = exportJobTypes({
    database: run.database,
    drive: failing.factory,
    now,
  });
  const aggregate = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  await writeAggregate(run, aggregate);
  const first = await sheetOf(definition).run(run.context, run.files(1));
  assert.deepEqual(first.failure, [
    { writeSheet: { error: 'sheet-write-failed' } },
  ]);
  assert.equal(failing.calls.sheets, 1);
  const retried = await sheetOf(run.definition).run(run.context, run.files(1));
  assert.deepEqual(retried.failure, [{ writeSheet: { error: 'interrupted' } }]);
  assert.equal(run.drive.calls.sheets, 0, 'the retry creates no Sheet');
});

test('writeSheet answers drive-unavailable when the credential cannot mint', async () => {
  const run = await harness();
  const [definition] = exportJobTypes({
    database: run.database,
    drive: async () => {
      throw new Error('no credential');
    },
    now,
  });
  const aggregate = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  await writeAggregate(run, aggregate);
  const answer = await sheetOf(definition).run(
    {
      ...run.context,
      options: {
        ...run.context.options,
        format: 'sheet',
        driveSubject: 'person@example.org',
      },
    },
    run.files(1),
  );
  assert.deepEqual(answer.failure, [
    { writeSheet: { error: 'drive-unavailable' } },
  ]);
});

test('the outputs hold the export path, the size, and the Sheet URL', async () => {
  const run = await harness();
  const [definition] = exportJobTypes({
    database: run.database,
    drive: fakeDrive().factory,
    now,
  });
  const stepResults = new Map([
    [
      'aggregateDataset',
      {
        success: [{ 'export.csv': { rows: 2, columns: 10, sizeBytes: 400 } }],
        failure: [],
      },
    ],
  ]);
  const outputs = definition.outputs({
    jobId: run.jobId,
    executionId: run.executionId,
    displayId,
    options: { purpose: 'edit', format: 'csv' },
    stepResults,
  });
  assert.deepEqual(outputs, {
    exportPath: exportPath(run.jobId, run.executionId),
    sizeBytes: 400,
    rows: 2,
    columns: 10,
    sheetUrl: null,
  });
  // A Sheet export answers the Sheet facts and a null size.
  const sheetRun = await harness({ format: 'sheet' });
  const [sheetType] = exportJobTypes({
    database: sheetRun.database,
    drive: fakeDrive().factory,
    now,
  });
  const sheetOutputs = sheetType.outputs({
    jobId: sheetRun.jobId,
    executionId: sheetRun.executionId,
    displayId,
    options: { purpose: 'edit', format: 'sheet' },
    stepResults: new Map([
      [
        'aggregateDataset',
        {
          success: [{ 'export.csv': { rows: 2, columns: 10, sizeBytes: 400 } }],
          failure: [],
        },
      ],
      [
        'writeSheet',
        {
          success: [
            {
              'sheet-1': {
                sheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-1/edit',
                rows: 1,
                columns: 10,
              },
            },
          ],
          failure: [],
        },
      ],
    ]),
  });
  assert.equal(sheetOutputs.sizeBytes, null);
  assert.equal(sheetOutputs.rows, 1);
  assert.equal(
    sheetOutputs.sheetUrl,
    'https://docs.google.com/spreadsheets/d/sheet-1/edit',
  );
});

test('results.json holds the exported device IDs without cells', async () => {
  const run = await harness();
  assert.deepEqual(
    run.definition.resultItem({ 'device-0': { cells: ['a'] } }),
    { 'device-0': {} },
  );
});

test('a refused aggregation stops the Sheet step before any Drive call', async () => {
  // Review R8: the released aggregate refusal keeps its code, and no orphan Sheet exists.
  const run = await harness({ format: 'sheet', maxBytes: 64 });
  const refused = await aggregateOf(run.definition).run(
    run.context,
    run.files(0),
  );
  assert.deepEqual(refused.failure, [
    { aggregateDataset: { error: 'export-too-large' } },
  ]);
  await writeAggregate(run, refused);
  const sheet = await sheetOf(run.definition).run(run.context, run.files(1));
  assert.deepEqual(sheet.failure, [
    { writeSheet: { error: 'export-too-large' } },
  ]);
  assert.equal(run.drive.calls.sheets, 0, 'no Sheet is created');
  assert.equal(run.drive.calls.access.length, 0, 'no credential is read');
});

test('an interrupted aggregation stops the Sheet step as interrupted', async () => {
  // No aggregate result file: the execution lost the step, so the Sheet step ends interrupted.
  const run = await harness({ format: 'sheet' });
  const sheet = await sheetOf(run.definition).run(run.context, run.files(0));
  assert.deepEqual(sheet.failure, [{ writeSheet: { error: 'interrupted' } }]);
  assert.equal(run.drive.calls.sheets, 0);
});

test('the outputs hold exactly the keys of the export outputs schema', () => {
  assert.deepEqual(
    ['columns', 'exportPath', 'rows', 'sheetUrl', 'sizeBytes'].sort(),
    Object.keys(
      exportJobTypes({
        database: fakeDatabase([]),
        drive: fakeDrive().factory,
      })[0].outputs({
        jobId: '11111111-1111-4111-8111-111111111111',
        executionId: '22222222-2222-4222-8222-222222222222',
        displayId,
        options: { purpose: 'edit', format: 'csv' },
        stepResults: new Map([
          [
            'aggregateDataset',
            {
              success: [
                { 'export.csv': { rows: 0, columns: 10, sizeBytes: 40 } },
              ],
              failure: [],
            },
          ],
        ]),
      }),
    ).sort(),
    'The P4 reader rejects any other key (review R6).',
  );
});

test('G11: the whole export file holds today bytes for edit, report, and no rows', async () => {
  // Review R9: compare complete bytes, so a quote-rule change fails even though values stay.
  const readAll = async (run) => {
    const chunks = [];
    for await (const chunk of await run.store.openRead(
      exportPath(run.jobId, run.executionId),
    ))
      chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  };
  const run = await harness({ devices: [deviceRow('device-0')] });
  const answer = await buildOf(run.definition).sendRound(
    [{ 'device-0': {} }],
    run.context,
  );
  await writeBatch(run, 0, answer);
  await aggregateOf(run.definition).run(run.context, run.files(1));
  assert.equal(
    await readAll(run),
    '\uFEFFDevice ID,Serial number,Model,Status,Asset tag,Annotated location,' +
      'Annotated user,Notes,Organization unit,Checksum\r\n' +
      'device-0,serial-device-0,Chromebook 300e,ACTIVE,ASSET-device-0,Room 12,' +
      'person@example.org,note,/Schools/North,1.A2EGhUv4KY32LFE1FUrDTQ\r\n',
    'the edit export holds the released bytes',
  );
  const report = await harness({
    devices: [deviceRow('device-0')],
    purpose: 'report',
    columns: [
      'serialNumber',
      'status',
      'lastContact',
      'battery',
      'autoUpdateThrough',
    ],
  });
  const reportAnswer = await buildOf(report.definition).sendRound(
    [{ 'device-0': {} }],
    report.context,
  );
  await writeBatch(report, 0, reportAnswer);
  await aggregateOf(report.definition).run(report.context, report.files(1));
  assert.equal(
    await readAll(report),
    '\uFEFFSerial,Status,Device contact,Battery,Auto-update expiration\r\n' +
      'serial-device-0,Active,2026-10-01T10:00:00.000Z,Normal,\r\n',
    'the report export holds the released bytes',
  );
  const empty = await harness();
  await aggregateOf(empty.definition).run(empty.context, empty.files(0));
  assert.equal(
    await readAll(empty),
    '\uFEFFDevice ID,Serial number,Model,Status,Asset tag,Annotated location,' +
      'Annotated user,Notes,Organization unit,Checksum\r\n',
    'an empty export holds the header record only',
  );
});
