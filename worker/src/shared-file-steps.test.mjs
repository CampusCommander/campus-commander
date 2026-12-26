import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  createCsvWriter,
} from '@campus/application-contracts';
import { createJobFileStore, exportPath, uploadPath } from '@campus/job-files';
import { ExportFileJoinStep } from './device-export-steps.ts';
import {
  ImportSourceStep,
  importJobType,
  readSourceRecords,
} from './device-import-steps.ts';

/**
 * The file join and the source step under the rules of another type (Users S5-W0).
 * No production file holds this rule set: a prefixed row ID at rule index 2, five columns in a file
 * order of their own, a kept cell at index 0, an identity of two cells, and no cell check. The
 * device tests prove the device rules. S5-W2a moved the ID and the kept cell away from the places
 * of the device template, gave one ID two spellings, and guarded one refused cell.
 */

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-shared-file-steps-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

/** Rule order. `Key` is at index 2, and `Name` (the kept cell) at index 0. */
const columns = ['Name', 'Email', 'Key', 'Room', 'Sum'];
/** File order. `Key` stands at index 1, so a rule cannot read a place of the file. */
const fileColumns = ['Sum', 'Key', 'Email', 'Room', 'Name'];
const KEY_COLUMN = 2;
const KEPT_COLUMN = 0;
const SUM_COLUMN = 4;
const sumOf = (cells) =>
  `s-${createHash('sha256').update(cells.slice(0, 4).join('|')).digest('hex').slice(0, 8)}`;
/** `KEY-3.1`, `KEY-03.1`, and `KEY-003.1` are one ID: `3.1`. */
const canonicalId = (cell) => {
  const match = /^KEY-([0-9]+)\.([0-9]+)$/.exec(cell);
  if (match === null) return null;
  const part = (digits) => digits.replace(/^0+(?=[0-9])/, '');
  return `${part(match[1])}.${part(match[2])}`;
};
const reasonOf = (code, submittedValue) => ({
  code,
  column: 'Key',
  submittedValue,
  reason: `The text of ${code}.`,
});
const keyRules = {
  matchHeaders(headers) {
    const indexes = columns.map((name) => headers.indexOf(name));
    if (indexes.includes(-1))
      return { ok: false, reason: 'A column is absent.' };
    return {
      ok: true,
      warnings: ['A warning of the header.'],
      // A rule of this test reads the cells as the file holds them, guard tab included.
      cellsOf: (record) => indexes.map((index) => record.cells[index]),
    };
  },
  rowId(cells) {
    const cell = cells[KEY_COLUMN];
    if (cell === '')
      return { cell, id: null, reason: reasonOf('key-missing', null) };
    const id = canonicalId(cell);
    return id === null
      ? { cell, id: null, reason: reasonOf('key-malformed', cell) }
      : { cell, id };
  },
  repeatedId: (cell) => reasonOf('key-repeated', cell),
  checksum: {
    cell: (cells) => cells[SUM_COLUMN],
    isWellFormed: (cell) => /^s-[0-9a-f]{8}$/.test(cell),
    hash: async (cells) => sumOf(cells),
  },
  keptColumns: new Set([KEPT_COLUMN]),
  identity: ([name, email]) => ({ name, email }),
};

const csv = (headers, rows) => {
  const writer = createCsvWriter();
  const records = [headers, ...rows].map((cells) => writer.row(cells));
  return Buffer.from(writer.start() + records.join(''), 'utf8');
};
const emailOf = (name) =>
  `${name.toLowerCase().replaceAll(' ', '.')}@example.org`;
const person = (Key, Name, Room, values = {}) => ({
  Key,
  Name,
  Email: emailOf(Name),
  Room,
  ...values,
});
const signed = (row) => ({
  ...row,
  Sum: sumOf(columns.map((name) => row[name])),
});
const fileOf = (...rows) =>
  csv(
    fileColumns,
    rows.map((row) => fileColumns.map((name) => row[name] ?? '')),
  );
const identityOf = (name) => ({
  name,
  email: emailOf(name),
});

/** Doubles that answer each call and count it. */
function countedDoubles() {
  const calls = { database: 0, cipher: 0, units: 0, drive: 0 };
  const counted =
    (name, answer) =>
    (...args) => {
      calls[name] += 1;
      return answer(...args);
    };
  const result = {
    outcome: 'ready',
    generation: 1,
    credentialId: 'credential-1',
    envelope: {},
  };
  const units = [{ orgUnitId: 'unit-1', orgUnitPath: '/School A' }];
  return {
    calls,
    database: {
      query: counted('database', async () => ({ rows: [{ result }] })),
    },
    cipher: { open: counted('cipher', () => ({})) },
    orgUnits: { readOrgUnitTree: counted('units', async () => units) },
    drive: counted('drive', async () => ({
      async *stream() {
        yield fileOf(person('KEY-1.0', 'Ada Lovelace', 'Room 1'));
      },
    })),
  };
}

/** One job over the real store. `events` holds each rules call and each read of a job file. */
async function sourceJob(upload, options = {}) {
  const real = await createJobFileStore({ location });
  const jobId = randomUUID();
  const events = [];
  if (upload !== null) await real.write(uploadPath(jobId), upload, 1 << 20);
  const store = {
    ...real,
    openRead: (path) => {
      events.push('read');
      return real.openRead(path);
    },
  };
  const context = {
    jobId,
    executionId: randomUUID(),
    customerId: 'C0example',
    options: {
      mode: 'sync-changes',
      source: { type: 'csv', name: 'keys.csv' },
      ...options,
    },
    signal: new AbortController().signal,
  };
  const doubles = countedDoubles();
  const answerOf = async (step) => {
    const answer = await step.run(context, { store });
    const entry = answer.success[0]?.['upload.csv'];
    const records = [];
    if (entry !== undefined)
      for await (const record of readSourceRecords(real, entry.records))
        records.push(record);
    return { answer, entry, records };
  };
  const call = (rules = keyRules) =>
    answerOf(
      new ImportSourceStep(doubles, async (given, mode) => {
        assert.equal(given, context);
        events.push(`rules ${mode}`);
        return rules;
      }),
    );
  return { doubles, events, answerOf, call };
}

test('a type without a cell check causes no query, no credential read, and no Google call', async () => {
  const none = { database: 0, cipher: 0, units: 0, drive: 0 };
  const job = await sourceJob(
    fileOf(
      signed(person('KEY-1.0', 'Ada Lovelace', 'Room 1')),
      person('KEY-2.0', 'Ben Carter', '/School A'),
      person('', 'Cara Diaz', 'Room 3'),
    ),
  );
  const { entry } = await job.call();
  assert.deepEqual(
    [entry.unchanged, entry.candidates, entry.rejected],
    [1, 1, 1],
  );
  assert.deepEqual(job.doubles.calls, none);

  // The control: the same doubles count the calls of the device rules and of a Drive source.
  const device = DEVICE_EDIT_TEMPLATE_COLUMNS.map(
    ({ key }) => ({ deviceId: 'dev-1', orgUnitPath: '/School A' })[key] ?? '',
  );
  const headers = DEVICE_EDIT_TEMPLATE_COLUMNS.map(({ header }) => header);
  const control = await sourceJob(csv(headers, [device]));
  await control.answerOf(importJobType(control.doubles).handlers.readSource);
  const tree = { ...none, database: 1, cipher: 1, units: 1 };
  assert.deepEqual(control.doubles.calls, tree);
  const drive = await sourceJob(null, {
    source: {
      type: 'drive-csv',
      name: 'keys.csv',
      fileId: 'file-1',
      driveSubject: 'person@example.org',
    },
  });
  assert.equal((await drive.call()).entry.candidates, 1);
  const token = { ...none, database: 1, cipher: 1, drive: 1 };
  assert.deepEqual(drive.doubles.calls, token);
});

test('each rejected row holds the reason of its rule with the code, and its identity', async () => {
  const job = await sourceJob(
    fileOf(
      person('', 'Ada Lovelace', 'Room 1'),
      person('17', 'Ben Carter', 'Room 2'),
      person('KEY-3.1', 'Cara Diaz', 'Room 3'),
      person('KEY-4.0', 'Dan Kwan', 'Room 4'),
      signed(person('KEY-03.1', 'Eve Hart', 'Room 5')),
    ),
  );
  const { entry, records } = await job.call();
  const rejected = (row, deviceIdCell, name, reason) => ({
    k: 'rejected',
    row,
    deviceIdCell,
    reasons: [reason],
    identity: identityOf(name),
  });
  assert.deepEqual(records, [
    {
      k: 'warning',
      row: null,
      deviceId: null,
      warning: 'A warning of the header.',
    },
    rejected(2, '', 'Ada Lovelace', reasonOf('key-missing', null)),
    rejected(3, '17', 'Ben Carter', reasonOf('key-malformed', '17')),
    rejected(
      4,
      'KEY-3.1',
      'Cara Diaz',
      reasonOf('key-repeated', 'KEY-3.1'),
    ),
    {
      k: 'candidate',
      deviceId: '4.0',
      row: 5,
      cells: ['Dan Kwan', '', '', '', ''],
    },
    rejected(
      6,
      'KEY-03.1',
      'Eve Hart',
      reasonOf('key-repeated', 'KEY-03.1'),
    ),
  ]);
  assert.equal(entry.rejected, 4);
  assert.equal(entry.rejectedReasons, 4);
});

test('the hash of the rule decides which row is unchanged, in Sync changes only', async () => {
  const same = signed(person('KEY-1.0', 'Ada Lovelace', 'Room 1'));
  const rows = [
    same,
    { ...same, Key: 'KEY-2.0' },
    person('KEY-3.1', 'Cara Diaz', 'Room 3', { Sum: '1.not-of-this-type' }),
  ];
  const changes = await (await sourceJob(fileOf(...rows))).call();
  assert.equal(changes.entry.unchanged, 1);
  assert.deepEqual(
    changes.records.map(({ k, deviceId, row }) => [k, deviceId, row]),
    [
      ['warning', null, null],
      ['candidate', '2.0', 3],
      ['warning', '3.1', 4],
      ['candidate', '3.1', 4],
    ],
  );
  const job = await sourceJob(fileOf(...rows), { mode: 'sync-all-rows' });
  const all = await job.call();
  assert.equal(all.entry.unchanged, 0);
  assert.equal(all.entry.candidates, 3);
  assert.equal(job.events[0], 'rules sync-all-rows');
});

test('a header refusal carries the reason of the rule', async () => {
  const job = await sourceJob(csv(['Key', 'Name'], [['KEY-1.0', 'Ada Lovelace']]));
  const { answer } = await job.call();
  assert.deepEqual(answer, {
    success: [],
    failure: [
      {
        'upload.csv': {
          error: 'header-refused',
          code: 'header-refused',
          text: 'A column is absent.',
        },
      },
    ],
  });
});

test('a cell check adds its reasons after the ID and before the repeated ID', async () => {
  const job = await sourceJob(
    fileOf(
      person('17', 'Ada Lovelace', 'Room 1'),
      person('KEY-2.0', 'Ben Carter', 'Room 2'),
      person('KEY-2.0', 'Cara Diaz', ''),
    ),
  );
  const { records } = await job.call({
    ...keyRules,
    checkCells: async (cells) =>
      // Rule index 3 holds the Room cell.
      cells[3] === '' ? [] : [reasonOf('room', cells[3])],
  });
  assert.deepEqual(
    records.slice(1).map((record) => record.reasons.map(({ code }) => code)),
    [['key-malformed', 'room'], ['room', 'key-repeated'], ['key-repeated']],
  );
});

test('a retry recovers the records file, and each call takes its rules once before a read', async () => {
  const job = await sourceJob(
    fileOf(
      signed(person('KEY-1.0', 'Ada Lovelace', 'Room 1')),
      person('KEY-2.0', 'Ben Carter', 'Room 2'),
      person('17', 'Cara Diaz', 'Room 3'),
    ),
  );
  const first = await job.call();
  assert.deepEqual(job.events, ['rules sync-changes', 'read', 'read']);
  job.events.length = 0;
  // The second call refuses each ID, so only the stored records can give the first answer.
  const second = await job.call({
    ...keyRules,
    rowId: (cells) => ({
      cell: cells[KEY_COLUMN],
      id: null,
      reason: reasonOf('other', cells[KEY_COLUMN]),
    }),
  });
  assert.deepEqual(second, first);
  assert.deepEqual(job.events, ['rules sync-changes', 'read', 'read', 'read']);
  assert.deepEqual(first.entry, {
    rows: 3,
    unchanged: 1,
    candidates: 1,
    rejected: 1,
    rejectedReasons: 1,
    warnings: 1,
    records: first.entry.records,
  });
  assert.deepEqual(Object.values(job.doubles.calls), [0, 0, 0, 0]);
});

test('S5-W2a the test type puts the ID at index 2, keeps cell 0, joins two spellings of one ID, and keeps the guard tab of a refused cell', async () => {
  assert.equal(columns[2], 'Key');
  assert.equal(fileColumns.indexOf('Key') !== 2, true);
  assert.equal(canonicalId('KEY-3.1'), canonicalId('KEY-03.1'));
  assert.deepEqual(keyRules.keptColumns, new Set([0]));
  const job = await sourceJob(
    fileOf(
      person('KEY-1.0', 'Cara Diaz', 'Room 3'),
      person('KEY-3.1', 'Eve Hart', 'Room 5'),
      signed(person('KEY-03.1', 'Fay Moon', 'Room 6')),
      person('\tKEY-7.0', 'Gus Reed', 'Room 7'),
    ),
  );
  const { records } = await job.call();
  assert.deepEqual(records.slice(1), [
    {
      k: 'candidate',
      deviceId: '1.0',
      row: 2,
      cells: ['Cara Diaz', '', '', '', ''],
    },
    {
      k: 'rejected',
      row: 3,
      deviceIdCell: 'KEY-3.1',
      reasons: [reasonOf('key-repeated', 'KEY-3.1')],
      identity: identityOf('Eve Hart'),
    },
    {
      k: 'rejected',
      row: 4,
      deviceIdCell: 'KEY-03.1',
      reasons: [reasonOf('key-repeated', 'KEY-03.1')],
      identity: identityOf('Fay Moon'),
    },
    {
      k: 'rejected',
      row: 5,
      deviceIdCell: '\tKEY-7.0',
      reasons: [reasonOf('key-malformed', '\tKEY-7.0')],
      identity: identityOf('Gus Reed'),
    },
  ]);
  assert.equal(records[4].deviceIdCell.startsWith('\t'), true);
});

test('the join writes the headers of the type and stops at the given limit', async () => {
  const store = await createJobFileStore({ location });
  const batches = [
    { success: [{ 1: { cells: ['KEY-1', 'Größe'] } }], failure: [] },
    { success: [{ 2: { cells: ['KEY-2', 'a, b'] } }], failure: [] },
  ];
  const fileAt = async (maxBytes) => {
    const context = {
      jobId: randomUUID(),
      executionId: randomUUID(),
      options: { names: ['Key', 'Room'] },
    };
    const path = exportPath(context.jobId, context.executionId);
    const files = {
      store,
      result: async (step, batch) =>
        step === 'buildExport' ? batches[batch] : null,
      batches: () => batches.length,
    };
    const step = new ExportFileJoinStep((options) => options.names, maxBytes);
    const answer = await step.run(context, files);
    if (!(await store.exists(path))) return { answer, text: null };
    const chunks = await (await store.openRead(path)).toArray();
    return { answer, text: Buffer.concat(chunks).toString('utf8') };
  };
  const text = '\uFEFFKey,Room\r\nKEY-1,Größe\r\nKEY-2,"a, b"\r\n';
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  assert.deepEqual(await fileAt(sizeBytes), {
    answer: {
      success: [{ 'export.csv': { rows: 2, columns: 2, sizeBytes } }],
      failure: [],
    },
    text,
  });
  // One byte below the whole file, and one below the byte order mark with the header.
  for (const limit of [sizeBytes - 1, 12])
    assert.deepEqual(await fileAt(limit), {
      answer: {
        success: [],
        failure: [{ aggregateDataset: { error: 'export-too-large' } }],
      },
      text: null,
    });
});