/**
 * A split device file never changes another device. Each case runs the real export and the real
 * import of the worker, with the text import of Excel between them. The split is the one that
 * `docs/research/user-file-spreadsheet-round-trip.md` measured ("A planted line").
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  CSV_BYTE_ORDER_MARK,
  csvRecordText,
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_REPORT_FIELD_IDS,
  deviceEditEscapeCell,
  deviceEditRowChecksum,
  deviceEditUnescapeCell,
} from '@campus/application-contracts';
import { exportPath, uploadPath } from '@campus/job-files';
import {
  inUsAscii,
  joinsNextRow,
  libreOfficeRecord,
  ordinaryTexts,
  quotedFormulas,
  readFile,
  refusedTexts,
  runningCells,
  seeded,
  splitFormulas,
  textImport,
} from '../../libs/application-contracts/src/lib/spreadsheet.fixture.mjs';
import { exportJobTypes } from './device-export-steps.ts';
import {
  IMPORT_FILE_NAME,
  importJobType,
  readSourceRecords,
} from './device-import-steps.ts';

const customerId = 'C0123456';
const now = new Date('2026-12-14T12:00:00.000Z');

/** One device, in the column shape of `cc.devices`. */
const deviceRow = (deviceId, overrides = {}) => ({
  device_id: deviceId,
  serial_number: `serial-${deviceId}`,
  model: 'Chromebook 300e',
  status: 'ACTIVE',
  asset_tag: `ASSET-${deviceId}`,
  annotated_location: 'Room 12',
  annotated_user: 'person@example.org',
  notes: 'note',
  org_unit_path: '/Schools/North',
  last_contact: null,
  auto_update_through: null,
  battery_status: 'no-report',
  battery_health: null,
  battery_capacity_percent: null,
  battery_reported_at: null,
  last_entity_sync: now,
  removed_at: null,
  ...overrides,
});
/** The columns of the texts that a person can edit, and the unit. */
const textColumns = [
  ...['asset_tag', 'annotated_location', 'annotated_user', 'notes'],
  'org_unit_path',
];

/** A job file store in memory. */
const memoryStore = () => {
  const files = new Map();
  return {
    exists: async (path) => files.has(path),
    openRead: async (path) => [files.get(path)],
    write: async (path, source) => {
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      files.set(path, Buffer.concat(chunks));
    },
  };
};
/** The database of both jobs. The person who imports can write each device. */
const databaseOf = (rows) => ({
  async query(text, values) {
    if (text.includes('read_job_step_connection'))
      return {
        rows: [
          { result: { outcome: 'ready', credentialId: 'c-1', generation: 1 } },
        ],
      };
    if (text.includes('screen_job_batch_scope'))
      return {
        rows: JSON.parse(values[2]).map(({ id, path }) => ({
          itemId: id,
          currentPath: path,
          outside: false,
        })),
      };
    const ids = new Set(values[1]);
    return { rows: rows.filter((row) => ids.has(row.device_id)) };
  },
});

/** The text of `export.csv`. A Sheet holds the same cells. */
async function exportFile(rows, options = {}) {
  const store = memoryStore();
  const [{ handlers }] = exportJobTypes({ database: databaseOf(rows) });
  const context = {
    jobId: randomUUID(),
    executionId: randomUUID(),
    customerId,
    options: { purpose: 'edit', format: 'csv', ...options },
  };
  const built = await handlers.buildExport.sendRound(
    rows.map((row) => ({ [row.device_id]: {} })),
    context,
  );
  await handlers.aggregateDataset.run(context, {
    store,
    batches: () => 1,
    result: async () => built,
  });
  const [file] = await store.openRead(
    exportPath(context.jobId, context.executionId),
  );
  return file.toString('utf8');
}

/**
 * The import of one file up to its report: the count of the unchanged rows, the Device ID cell of
 * each rejected row, the ID of each candidate row, and the change lines of each device.
 */
async function importFile(text, rows, mode = 'sync-changes') {
  const store = memoryStore();
  const context = {
    jobId: randomUUID(),
    executionId: randomUUID(),
    customerId,
    options: {
      mode,
      statusPermissions: ['disable', 'reenable', 'deprovision'],
      source: { type: 'csv', name: 'devices.csv' },
    },
    signal: new AbortController().signal,
    result: async () => ({ success: [], failure: [] }),
  };
  await store.write(uploadPath(context.jobId), [Buffer.from(text, 'utf8')]);
  const definition = importJobType({
    database: databaseOf(rows),
    cipher: { open: () => ({}) },
    orgUnits: {
      readOrgUnitTree: async () => [{ orgUnitPath: '/Schools/North' }],
    },
    reader: {},
    cache: {},
    now: () => now,
  });
  const source = await definition.handlers.readSource.run(context, { store });
  if (source.failure.length > 0)
    return { refusal: source.failure[0][IMPORT_FILE_NAME].text };
  const { unchanged, records } = source.success[0][IMPORT_FILE_NAME];
  const rejected = [];
  for await (const record of readSourceRecords(store, records))
    if (record.k === 'rejected') rejected.push(record.deviceIdCell);
  const items = await definition.splitItems({
    store,
    result: async () => source,
  });
  const { success } = await definition.handlers.validateRows.sendRound(
    items,
    context,
  );
  const changes = Object.fromEntries(
    success.flatMap((item) =>
      Object.entries(item).map(([id, { lines }]) => [
        id,
        lines.map((line) => [line.field ?? line.changeType, line.newValue]),
      ]),
    ),
  );
  return {
    unchanged,
    rejected,
    candidates: items.flatMap((item) => Object.keys(item)),
    changes,
  };
}

/** A file with other rows, as a program saves it. */
const fileOf = (rows) => CSV_BYTE_ORDER_MARK + rows.map(csvRecordText).join('');
const cellsOf = (file) => readFile(file.slice(1));

test('a planted line never changes another device after the text import of Excel', async () => {
  const other = deviceRow('device-other');
  for (const format of ['csv', 'sheet'])
    for (const column of textColumns)
      for (const planted of [
        '/Schools/North\ndevice-other,,,DISABLED,\nBack in cart 4',
        '/Schools/North\rdevice-other,,,DISABLED,\rBack in cart 4',
      ]) {
        const own = deviceRow('device-own', { [column]: planted });
        const file = await exportFile([own], { format });
        const saved = fileOf(textImport(file.slice(1)));
        const { changes, candidates, unchanged } = await importFile(saved, [
          own,
          other,
        ]);
        assert.equal(changes['device-other'], undefined, column);
        assert.deepEqual([candidates, unchanged], [[], 1], column);
      }
});

test('an import refuses a file whose first column is not Device ID', async () => {
  const rows = [deviceRow('device-1', { notes: 'Loaner\nBack in cart 4' })];
  const [deviceId, serial, ...others] = [
    ...DEVICE_EDIT_TEMPLATE_HEADERS.keys(),
  ];
  const cells = cellsOf(await exportFile(rows));
  const moved = (order) =>
    fileOf(cells.map((row) => order.map((index) => row[index])));
  for (const mode of ['sync-changes', 'sync-all-rows']) {
    assert.deepEqual(
      await importFile(moved([serial, deviceId, ...others]), rows, mode),
      {
        refusal: 'The Device ID column must be the first column of the file.',
      },
    );
    const { changes, rejected } = await importFile(
      moved([deviceId, ...others, serial]),
      rows,
      mode,
    );
    assert.deepEqual([Object.values(changes).flat(), rejected], [[], []]);
  }
});

test('an unedited read-only cell reads as unchanged, and the token is never a value', async () => {
  const planted = '/Schools/North\ndevice-other,,,DISABLED,';
  const own = deviceRow('device-own', {
    model: planted,
    ...Object.fromEntries(textColumns.map((column) => [column, planted])),
  });
  const token = '[read only]';
  for (const format of ['csv', 'sheet']) {
    const file = await exportFile([own], { format });
    const [headers, row] = cellsOf(file);
    assert.deepEqual(row.slice(0, 9), [
      ...['device-own', 'serial-device-own', token, 'ACTIVE'],
      ...[token, token, token, token, token],
    ]);
    const plain = await importFile(file, [own]);
    assert.deepEqual([plain.unchanged, plain.rejected], [1, []]);
    const allRows = await importFile(file, [own], 'sync-all-rows');
    assert.deepEqual(allRows.changes, { 'device-own': [] });
    // A person edits one cell and leaves the tokens beside it.
    const edited = row.with(5, 'Room 14');
    const { changes } = await importFile(fileOf([headers, edited]), [own]);
    assert.deepEqual(changes['device-own'], [['annotatedLocation', 'Room 14']]);
    // A person writes over a token, also with a value that would leave as read only again.
    const written = await importFile(
      fileOf([headers, row.with(7, 'Loaner\nRepaired')]),
      [own],
    );
    assert.deepEqual(written.changes['device-own'], [
      ['notes', 'Loaner\nRepaired'],
    ]);
  }
  // A person writes the token into each column of another device.
  const device = deviceRow('device-1');
  const [headers, row] = cellsOf(await exportFile([device]));
  const typed = row.map((cell, index) =>
    index === 0 || index === 9 ? cell : token,
  );
  assert.deepEqual(await importFile(fileOf([headers, typed]), [device]), {
    unchanged: 0,
    rejected: [],
    candidates: ['device-1'],
    changes: { 'device-1': [] },
  });
});

test('a split of an export with hostile values never names another device', async () => {
  const random = seeded(20261225);
  const pick = (values) => values[Math.floor(random() * values.length)];
  // LibreOffice writes the characters outside ASCII as ASCII in an older character set, and U+F100
  // as a NUL.
  const lineParts = [
    ['\n', '\n', '\n', '\r', '\r\n', '\u2028', '\uf10d'],
    ['', '', '', ' ', '\t', '"', "'", '\u00a0', '\u201c', '\uf109', '\uf100'],
    [
      ...['device-other', 'device-2', 'DEVICE_1', 'Repaired', "'dev'ice-2"],
      ...['device\u2010other', '\uff44evice-2', '=A2', '=2:2', '+A2', '@A2'],
      ...['-0&A2', '\uff1dA2', '\0device-2', '=\u0001A2'],
      // Harmless lines keep some cells editable, so the file still splits. A quote that stays open
      // can join the `&` of a later cell to the last line of a cell.
      ...Array(9).fill('x & y'),
      ...Array(9).fill('- charger'),
      ...['\u2022 A2', '(555) 0100', '[clear] it', '1.aB3-dE5_gH7-jK9_mN1pQr'],
    ],
    ['', '', ',,,DISABLED,', ';;;DISABLED;', '\t\tDISABLED\t', '\uff0c', '"'],
  ];
  const hostile = () =>
    Array.from({ length: pick([1, 2, 3]) }, () =>
      lineParts.map(pick).join(''),
    ).join('');
  const rows = Array.from({ length: 1000 }, (_, index) =>
    deviceRow(
      `device-${index + 1}`,
      Object.fromEntries(
        ['serial_number', 'model', ...textColumns].map((column) => [
          column,
          random() < 0.4
            ? 'Room 12'
            : // An ordinary last line keeps the cell, so its other lines split the file.
              `x y${hostile()}${pick(['', '\nBack in cart 4'])}`,
        ]),
      ),
    ),
  );
  const owners = rows.map((row) => row.device_id);
  /** Whether the first cell of a row can name a device. In the column type General, a formula runs. */
  const names = ([cell]) =>
    /^(?:[\w-]{1,128}$|[=+@]|-.*&)/s.test(
      deviceEditUnescapeCell(cell.replaceAll('\0', '')),
    );
  const withChecksum = (await exportFile(rows)).slice(1);
  const withoutChecksum = readFile(withChecksum)
    .map((cells) => csvRecordText(cells.slice(0, -1)))
    .join('');
  // The same values with the formula tab alone name other devices, so this test can fail.
  const unguarded = rows
    .map((row) =>
      csvRecordText(
        [row.device_id, ...textColumns.map((column) => row[column])].map(
          (value) => deviceEditEscapeCell(value),
        ),
      ),
    )
    .join('');
  for (const [mode, content] of [
    ['sync-changes', withChecksum],
    ['sync-all-rows', withoutChecksum],
  ])
    for (const change of [(text) => text, inUsAscii])
      for (const [separators, quote] of [
        [',', '"'],
        [',;\t', '"'],
        [',', "'"],
      ]) {
        const [headers, ...split] = textImport(
          change(content),
          separators,
          quote,
        );
        assert.ok(split.length > 2500, String(split.length));
        // A diff of two long lists needs much memory, so a failure names the first difference only.
        const named = split.filter(names).map(([cell]) => cell);
        const first = named.findIndex((cell, index) => cell !== owners[index]);
        assert.ok(isDeepStrictEqual(named, owners), named[first]);
        // A planted line can hold more cells than the header. The import refuses two blank headers,
        // so this file ends each row at the last header.
        const width = headers.findLastIndex((header) => header !== '') + 1;
        const answer = await importFile(
          fileOf([headers, ...split].map((cells) => cells.slice(0, width))),
          rows,
          mode,
        );
        assert.equal(answer.refusal, undefined);
        // Each device has one row, and no other row holds a Device ID.
        const read = [
          ...answer.candidates,
          ...answer.rejected.filter((cell) => names([cell])),
        ];
        assert.equal(answer.unchanged + read.length, 1000);
        assert.equal(
          read.find((id) => !owners.includes(id)),
          undefined,
        );
        const planted = textImport(change(unguarded), separators, quote);
        assert.ok(planted.filter(names).length > 1400, separators + quote);
      }
});

test('an export of ordinary values keeps each byte of the file before the guard', async () => {
  const random = seeded(20261226);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const texts = [
    ...['Room 12', 'device-9', '=1+1', '+1 555 0100', '-A2', '@desk', '\tx'],
    ...['Zo\u00eb \u{1F916}', ' North', 'say "hi", twice', "'x'", '[clear]'],
    ...['a,b;c\td', 'North ', '004521', '\u2022', ''],
  ];
  const laterLines = [
    ...['Screen replaced', 'Back in cart 4, shelf 2', '- charger missing'],
    ...['\u2022 charger missing', '* charger', '(555) 0100', '3/4/2026'],
    ...['Status: broken', '  '],
  ];
  // As the last line, each of these two opens a quote in the text import.
  const middleLines = [...laterLines, '', 'x y,device-9,,DISABLED,'];
  const text = () => {
    if (random() < 0.1) return null;
    const count = pick([0, 0, 1, 2, 3]);
    const later = Array.from({ length: count }, (_, index) =>
      pick(index === count - 1 ? laterLines : middleLines),
    );
    return [pick(texts), ...later].join(pick(['\n', '\r\n']));
  };
  const rows = Array.from({ length: 10000 }, (_, index) =>
    deviceRow(`device-${index}`, {
      ...Object.fromEntries(textColumns.map((column) => [column, text()])),
      org_unit_path: text() || '/',
      status: pick(['ACTIVE', 'DISABLED', 'DEPROVISIONED', null]),
    }),
  );
  // The rule before the guard: a tab before each formula start, and a checksum of each value.
  const expected = [DEVICE_EDIT_TEMPLATE_HEADERS];
  for (const row of rows) {
    const checksum = await deviceEditRowChecksum({
      deviceId: row.device_id,
      status: row.status,
      annotatedAssetId: row.asset_tag,
      annotatedLocation: row.annotated_location,
      annotatedUser: row.annotated_user,
      notes: row.notes,
      orgUnitPath: row.org_unit_path,
    });
    expected.push(
      [
        ...[row.device_id, row.serial_number, row.model, row.status],
        ...textColumns.map((column) => row[column]),
      ]
        .map((value) => value ?? '')
        .map((value) => (/^[=+\-@\t\r]/.test(value) ? `\t${value}` : value))
        .concat(checksum),
    );
  }
  const file = await exportFile(rows);
  assert.equal(file === fileOf(expected), true);
  const answer = await importFile(file, rows);
  assert.deepEqual([answer.unchanged, answer.rejected], [10000, []]);
});

test('an unedited row stays unchanged with a space for the guard, and in a Sheet', async () => {
  const values = ['=NOW()', ' =NOW()', '  - bag', '\t=x', '\t =x', ' North'];
  const rows = values.map((value, index) =>
    deviceRow(`device-${index}`, {
      asset_tag: value,
      notes: `${value}\nBack in cart 4`,
    }),
  );
  const csv = await exportFile(rows);
  const sheet = await exportFile(rows, { format: 'sheet' });
  assert.deepEqual(
    cellsOf(sheet).map((cells) => cells[4]),
    [
      'Asset tag',
      '=NOW()',
      '\t =NOW()',
      '\t  - bag',
      '\t\t=x',
      '\t\t =x',
      ' North',
    ],
  );
  for (const file of [csv, sheet]) {
    const { unchanged, rejected } = await importFile(file, rows);
    assert.deepEqual([unchanged, rejected], [6, []]);
  }
  // Excel reads each tab of an .ods file as a space. The tab of a value is a limit of the record.
  const spaces = csv.replaceAll('\t', ' ');
  const { changes } = await importFile(spaces, rows);
  assert.deepEqual(Object.keys(changes), ['device-3', 'device-4']);
});

test('a report keeps a line that names a device, because no import reads it', async () => {
  const notes = 'Loaner\ndevice-other,,,DISABLED,\nBack in cart 4';
  const rows = [deviceRow('device-own', { notes })];
  const columns = [...DEVICE_REPORT_FIELD_IDS];
  const file = await exportFile(rows, { purpose: 'report', columns });
  assert.equal(cellsOf(file)[1][columns.indexOf('notes')], notes);
  for (const mode of ['sync-changes', 'sync-all-rows'])
    assert.match(
      (await importFile(file, rows, mode)).refusal,
      /^The file is missing the Device ID/,
    );
});

/** The options of both files. */
const files = {
  'edit file': {},
  report: { purpose: 'report', columns: [...DEVICE_REPORT_FIELD_IDS] },
};
/** The cells of one column of a file, without the header. */
const columnOf = (file, header) => {
  const [headers, ...rows] = cellsOf(file);
  return rows.map((cells) => cells[headers.indexOf(header)]);
};

for (const [name, location, user, cell = '[read only]'] of [
  ...splitFormulas,
  // The guard of a device cell read the first cell of a later line, and a report read no later line.
  ['on a later line', 'x\n=HYPERLINK(A2&A3)\ny', 'none'],
  [
    'in the second cell of a later line',
    'Loaner bag\nx y,=HYPERLINK(A2&A3),z\nBack in cart 4',
    'none',
  ],
  [
    'behind a dash on a later line',
    'Loaner bag\n-HYPERLINK(A2)\nBack in cart 4',
    'none',
  ],
  ...quotedFormulas.map((row) => [...row, deviceEditEscapeCell(row[1])]),
])
  for (const [title, options] of Object.entries(files))
    test(`Excel runs no formula ${name} in the ${title} of devices`, async () => {
      const rows = [
        ...[1, 2, 3].map((number) => deviceRow(`device-${number}`)),
        deviceRow('device-4', {
          annotated_location: location,
          annotated_user: user,
        }),
      ];
      const file = await exportFile(rows, options);
      assert.deepEqual(runningCells(file.slice(1)), []);
      assert.deepEqual(columnOf(file, 'Annotated location'), [
        ...['Room 12', 'Room 12', 'Room 12'],
        cell,
      ]);
      // The cell with one line stays, because the quotes around it hold.
      assert.equal(columnOf(file, 'Annotated user')[3], user);
      // The same cells without the rule run the formula, so this test can fail.
      const older = ['x', `\t${location}`, user, 'x'];
      assert.ok(runningCells(libreOfficeRecord(older)).length);
    });

test('ordinary device values with a semicolon, a comma, or two lines stay in both files', async () => {
  const texts = [
    ...ordinaryTexts,
    'Loaner bag\n- charger missing; cable ok\n- 2 keys, room 12',
  ];
  const rows = [...texts, ...refusedTexts].map((annotated_location, index) =>
    deviceRow(`device-${index}`, { annotated_location }),
  );
  for (const options of Object.values(files))
    assert.deepEqual(
      columnOf(await exportFile(rows, options), 'Annotated location'),
      [
        // A text that starts with a sign takes the guard tab, as before.
        ...texts.map((text) => (text.startsWith('+') ? `\t${text}` : text)),
        ...refusedTexts.map(() => '[read only]'),
      ],
    );
  // Nobody edited the file, so it asks for no change. A token never becomes a value.
  const file = await exportFile(rows);
  const { unchanged, rejected } = await importFile(file, rows);
  assert.deepEqual([unchanged, rejected], [rows.length, []]);
  const all = await importFile(file, rows, 'sync-all-rows');
  assert.equal(all.candidates.length, rows.length);
  assert.deepEqual(Object.values(all.changes).flat(), []);
});

test('10,000 random devices with separators and formulas read as unchanged, and Excel runs none', async () => {
  const random = seeded(20261227);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const parts = [
    ...[';', ';', ',', ',', '"', '\n', '\n', '\r', '\r\n', ' ', '\t', "'"],
    ...['=HYPERLINK(A2&A3)', '+HYPERLINK(A2)', '-HYPERLINK(A2)'],
    ...['@HYPERLINK(A2)', 'x y', 'Room 4', '- charger missing', '+1 555 0100'],
    // These parts complete a formula only when a split joins them.
    ...['+', '- charger /', '+5', ',5', '&CONCAT(A:A);', '&HYPERLINK(A2&A3)'],
  ];
  const text = () =>
    Array.from({ length: pick([0, 1, 2, 3, 4, 5, 6]) }, () => pick(parts)).join(
      '',
    );
  const texts = textColumns.filter((column) => column !== 'org_unit_path');
  const rows = Array.from({ length: 10000 }, (_, index) =>
    deviceRow(
      `device-${index}`,
      Object.fromEntries(
        ['serial_number', 'model', ...texts].map((column) => [column, text()]),
      ),
    ),
  );
  const edit = await exportFile(rows);
  for (const file of [edit, await exportFile(rows, files.report)]) {
    const running = runningCells(file.slice(1));
    assert.equal(running.length, 0, running[0]);
    // At `;`, no row takes the next one, so no cell grows to the cut of Excel.
    const joined = cellsOf(file).find((row) =>
      joinsNextRow(csvRecordText(row)),
    );
    assert.equal(joined, undefined);
  }
  const { unchanged, rejected } = await importFile(edit, rows);
  assert.deepEqual([unchanged, rejected], [10000, []]);
  // With each row compared, the unedited file still asks for no change.
  const all = await importFile(edit, rows, 'sync-all-rows');
  assert.equal(all.candidates.length, 10000);
  assert.equal(
    Object.values(all.changes).find((lines) => lines.length > 0),
    undefined,
  );
  // Most cells stay, and the values without the rule run formulas, so this test can fail.
  const stays = cellsOf(edit)
    .flat()
    .filter((cell) => cell !== '[read only]').length;
  assert.ok(stays > 70000, String(stays));
  const plain = rows.map((row) =>
    libreOfficeRecord(['x', ...texts.map((column) => row[column]), 'x']),
  );
  assert.ok(runningCells(plain.join('')).length > 5000);
});
