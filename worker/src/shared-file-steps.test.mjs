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
 * The file join and the source step under the rules of another type (Users S5-W0). No production
 * file holds this rule set: a prefixed row ID, five columns in a file order of their own, an
 * identity of two cells, and no cell check. The device tests prove the device rules.
 */

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-shared-file-steps-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

const columns = ['Key', 'Name', 'Email', 'Room', 'Sum'];
const fileColumns = ['Sum', 'Room', 'Key', 'Email', 'Name'];
const sumOf = (cells) =>
  `s-${createHash('sha256').update(cells.slice(0, 4).join('|')).digest('hex').slice(0, 8)}`;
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
      cellsOf: (record) => indexes.map((index) => record.cells[index]),
    };
  },
  rowId([cell]) {
    if (cell === '')
      return { cell, id: null, reason: reasonOf('key-missing', null) };
    const id = /^KEY-([0-9]+)$/.exec(cell)?.[1];
    return id === undefined
      ? { cell, id: null, reason: reasonOf('key-malformed', cell) }
      : { cell, id };
  },
  repeatedId: (cell) => reasonOf('key-repeated', cell),
  checksum: {
    cell: (cells) => cells[4],
    isWellFormed: (cell) => /^s-[0-9a-f]{8}$/.test(cell),
    hash: async (cells) => sumOf(cells),
  },
  keptColumns: new Set([3]),
  identity: ([, name, email]) => ({ name, email }),
};

const csv = (headers, rows) => {
  const writer = createCsvWriter();
  const records = [headers, ...rows].map((cells) => writer.row(cells));
  return Buffer.from(writer.start() + records.join(''), 'utf8');
};
const person = (Key, Name, Room, values = {}) => ({
  Key,
  Name,
  Email: `${Name.toLowerCase()}@example.org`,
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
  email: `${name.toLowerCase()}@example.org`,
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
        yield fileOf(person('KEY-1', 'Ada', 'Room 1'));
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
      signed(person('KEY-1', 'Ada', 'Room 1')),
      person('KEY-2', 'Ben', '/School A'),
      person('', 'Cara', 'Room 3'),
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
      person('', 'Ada', 'Room 1'),
      person('17', 'Ben', 'Room 2'),
      person('KEY-3', 'Cara', 'Room 3'),
      person('KEY-4', 'Dan', 'Room 4'),
      signed(person('KEY-3', 'Eve', 'Room 5')),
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
    rejected(2, '', 'Ada', reasonOf('key-missing', null)),
    rejected(3, '17', 'Ben', reasonOf('key-malformed', '17')),
    rejected(4, 'KEY-3', 'Cara', reasonOf('key-repeated', 'KEY-3')),
    {
      k: 'candidate',
      deviceId: '4',
      row: 5,
      cells: ['', '', '', 'Room 4', ''],
    },
    rejected(6, 'KEY-3', 'Eve', reasonOf('key-repeated', 'KEY-3')),
  ]);
  assert.equal(entry.rejected, 4);
  assert.equal(entry.rejectedReasons, 4);
});

test('the hash of the rule decides which row is unchanged, in Sync changes only', async () => {
  const same = signed(person('KEY-1', 'Ada', 'Room 1'));
  const rows = [
    same,
    { ...same, Key: 'KEY-2' },
    person('KEY-3', 'Cara', 'Room 3', { Sum: '1.not-of-this-type' }),
  ];
  const changes = await (await sourceJob(fileOf(...rows))).call();
  assert.equal(changes.entry.unchanged, 1);
  assert.deepEqual(
    changes.records.map(({ k, deviceId, row }) => [k, deviceId, row]),
    [
      ['warning', null, null],
      ['candidate', '2', 3],
      ['warning', '3', 4],
      ['candidate', '3', 4],
    ],
  );
  const job = await sourceJob(fileOf(...rows), { mode: 'sync-all-rows' });
  const all = await job.call();
  assert.equal(all.entry.unchanged, 0);
  assert.equal(all.entry.candidates, 3);
  assert.equal(job.events[0], 'rules sync-all-rows');
});

test('a header refusal carries the reason of the rule', async () => {
  const job = await sourceJob(csv(['Key', 'Name'], [['KEY-1', 'Ada']]));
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
      person('17', 'Ada', 'Room 1'),
      person('KEY-2', 'Ben', 'Room 2'),
      person('KEY-2', 'Cara', ''),
    ),
  );
  const { records } = await job.call({
    ...keyRules,
    checkCells: async (cells) =>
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
      signed(person('KEY-1', 'Ada', 'Room 1')),
      person('KEY-2', 'Ben', 'Room 2'),
      person('17', 'Cara', 'Room 3'),
    ),
  );
  const first = await job.call();
  assert.deepEqual(job.events, ['rules sync-changes', 'read', 'read']);
  job.events.length = 0;
  // The second call refuses each ID, so only the stored records can give the first answer.
  const second = await job.call({
    ...keyRules,
    rowId: ([cell]) => ({ cell, id: null, reason: reasonOf('other', cell) }),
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
  // One byte below the whole file, and one byte below the byte order mark with the header.
  for (const limit of [sizeBytes - 1, 12])
    assert.deepEqual(await fileAt(limit), {
      answer: {
        success: [],
        failure: [{ aggregateDataset: { error: 'export-too-large' } }],
      },
      text: null,
    });
});
