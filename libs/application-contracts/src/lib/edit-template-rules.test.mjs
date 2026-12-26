import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { csvRecordText } from './csv.ts';
import * as device from './device-edit-template.ts';
import * as rules from './edit-template-rules.ts';
import { joinsNextRow, ordinaryTexts } from './spreadsheet.fixture.mjs';

const columns = [
  { key: 'id', header: 'Row ID' },
  { key: 'note', header: 'Note' },
  { key: 'checksum', header: 'Checksum' },
];
const match = (headers, mode = 'sync-changes', nameOf) =>
  rules.matchEditHeaders(headers, columns, mode, nameOf);

test('the device module exports the shared rules, so each rule stands once', () => {
  for (const [deviceName, name] of [
    ['DEVICE_IMPORT_MODES', 'EDIT_IMPORT_MODES'],
    ['DEVICE_IMPORT_MODE_LABELS', 'EDIT_IMPORT_MODE_LABELS'],
    ['DEVICE_IMPORT_MODE_DEFAULT', 'EDIT_IMPORT_MODE_DEFAULT'],
    ['deviceImportModeSchema', 'editImportModeSchema'],
    ['DEVICE_EDIT_CLEAR_TOKEN', 'EDIT_CLEAR_TOKEN'],
    ['deviceEditCanonicalValue', 'editCanonicalText'],
    [
      'DEVICE_EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH',
      'EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH',
    ],
    [
      'DEVICE_EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH',
      'EDIT_DUPLICATE_HEADER_REFUSAL_MAX_LENGTH',
    ],
  ]) {
    assert.notEqual(rules[name], undefined, name);
    assert.equal(device[deviceName], rules[name], deviceName);
  }
});

test('the header match maps each column list in any order behind the first column, letter case, and padding', () => {
  assert.deepEqual(match([' row id ', 'Grade', 'CHECKSUM', 'note']), {
    ok: true,
    match: {
      columns: [
        { key: 'id', header: 'Row ID', index: 0 },
        { key: 'note', header: 'Note', index: 3 },
        { key: 'checksum', header: 'Checksum', index: 2 },
      ],
      unknown: [{ header: 'Grade', index: 1 }],
      warnings: ['The column "Grade" is unknown. It stays out of every write.'],
    },
  });
  // A missing column and two equal headers come first, because the person repairs them first.
  for (const [headers, reason] of [
    [
      ['Note', 'Row ID', 'Checksum'],
      'The Row ID column must be the first column of the file.',
    ],
    [['Note', 'Row ID'], 'The file is missing the Checksum column.'],
    [['Note', 'Row ID', 'Row ID'], 'The file holds two "Row ID" columns'],
  ])
    assert.equal(match(headers).reason.startsWith(reason), true, reason);
});

test('the header match refuses a missing column and two equal headers', () => {
  const reason = (headers, mode) => {
    const result = match(headers, mode);
    assert.equal(result.ok, false);
    return result.reason;
  };
  assert.equal(
    reason(['Note', 'Checksum']),
    'The file is missing the Row ID column.',
  );
  assert.equal(
    reason(['Row ID']),
    'The file is missing the Note and Checksum columns. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  assert.equal(
    reason(['Row ID'], 'sync-all-rows'),
    'The file is missing the Note column.',
  );
  assert.equal(match(['Row ID', 'Note'], 'sync-all-rows').ok, true);
  assert.equal(
    reason(['Row ID', 'Note', 'Checksum', ' note ']),
    'The file holds two "Note" columns, at positions 2 and 4. Remove one.',
  );
  assert.equal(
    reason(['Row ID', 'Grade', 'Note', 'Checksum', 'GRADE']),
    'The file holds two "Grade" columns, at positions 2 and 5. Remove one.',
  );
});

test('a template gives a header its own name, and two headers with one name are duplicates', () => {
  const nameOf = (header) => /<(.+)>/.exec(header)?.[1] ?? null;
  const headers = ['Row ID', 'Note', 'Checksum'];
  assert.equal(
    match([...headers, 'A <x>', 'B <x>'], 'sync-changes', nameOf).reason,
    'The file holds two "A <x>" columns, at positions 4 and 5. Remove one.',
  );
  // An own name keeps its letter case, and each other header follows the common rule.
  const apart = match([...headers, 'A <x>', 'A <X>'], 'sync-changes', nameOf);
  assert.deepEqual(
    apart.match.unknown.map((column) => column.index),
    [3, 4],
  );
});

test('the checksum holds the version and 16 digest bytes of the values', async () => {
  const lists = [
    [1],
    [2, 'user', ['Student_Data.Student_ID', '004521']],
    [1, 'Zo\u00eb', '\u{1F916}', '6" ruler, "x"\n', null],
    ...Array.from({ length: 40 }, (_, index) => [1, `row ${index}`]),
  ];
  for (const values of lists) {
    const digest = createHash('sha256')
      .update(JSON.stringify(values), 'utf8')
      .digest();
    const checksum = await rules.editRowChecksum(values);
    assert.equal(
      checksum,
      `${values[0]}.${digest.subarray(0, 16).toString('base64url')}`,
    );
    assert.equal(rules.editChecksumIsWellFormed(values[0], checksum), true);
    assert.equal(rules.editChecksumIsWellFormed(3, checksum), false);
  }
  for (const payload of ['A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}+`])
    assert.equal(rules.editChecksumIsWellFormed(1, `1.${payload}`), false);
});

test('the canonical text, the clear token, and the formula starts are the device rules', () => {
  assert.equal(
    rules.editCanonicalText('Cafe\u0301\r\nx\ry '),
    'Caf\u00e9\nx\ny ',
  );
  for (const blank of [null, '', '  ', '\t\r\n'])
    assert.equal(rules.editCanonicalText(blank), '');
  for (const token of ['[clear]', ' [CLEAR] '])
    assert.equal(rules.isEditClearToken(token), true);
  for (const other of [null, '', '[ clear ]', 'clear'])
    assert.equal(rules.isEditClearToken(other), false);
  for (const start of ['=', '+', '-', '@', '\t', '\r'])
    assert.equal(rules.FORMULA_START.test(`${start}a`), true, start);
  for (const other of ['a=', ' =a', '#a', '1', ''])
    assert.equal(rules.FORMULA_START.test(other), false, other);
});

test('a split runs a formula behind a semicolon, and behind an end that opens a quote', () => {
  const holds = (expected, cells) => {
    for (const cell of cells)
      assert.equal(rules.editSplitRuns(cell), expected, JSON.stringify(cell));
  };
  // A program can drop the spaces, tabs, and quotes before the formula.
  for (const start of ['', ' ', '\t', '"', "'", ' "\t'])
    for (const sign of ['=', '+', '-', '@']) {
      const part = `${start}${sign}A2`;
      holds(true, [`x;${part}`, `x;y;${part};z`, `x\ny;${part}\nz`]);
    }
  // Only quotes stand between the closing quote and the last separator or the last line end.
  for (const end of [
    ...['\n', '\r', '\r\n', '\nx,', '\rx;', '\nx,y,', '\n,', '\n\t', '\nx\t'],
  ])
    holds(true, [`Room 4${end}`, `Room 4${end}"`, `Room 4${end}""`]);
  // At `;`, a cell with one line opens a quote too. The model gives the same answer.
  for (const cell of [
    ';',
    'x;',
    'x;"',
    'x;""',
    'x;;',
    'x;y;',
    '=A2;',
    'x;+;',
  ]) {
    holds(true, [cell]);
    assert.equal(joinsNextRow(csvRecordText(['a', cell, 'b'])), true, cell);
  }
  holds(false, ordinaryTexts);
  // A phone number and a number with a sign are no formula.
  holds(false, ['x; +1 (555) 010-0100', 'x;-0.5', 'x;-1.5e-7', ';#1']);
  // The guard covers the start of a cell. At a comma and at a tab, a cell with one line keeps its quotes.
  holds(false, ['=A2', '=A2;x', '', 'x,', 'x,"', '"', 'x,=A2,y', 'x\t']);
  // Excel opened no quote behind another character, or on a line in the middle.
  holds(false, ['x\n ', 'x\ny, ', "x\n'", 'x\n"y', 'x\ny,"z', 'x\ny\tz']);
  for (const cell of [
    'x; ',
    'x;\t',
    "x;'",
    'x;y"',
    'x;"y',
    'x; "',
    'x;\u00a0',
  ]) {
    holds(false, [cell]);
    assert.equal(joinsNextRow(csvRecordText(['a', cell, 'b'])), false, cell);
  }
  holds(false, [
    '\nx',
    'x\n\ny',
    'x\ny,\nz',
    'x\ny;\nz',
    'x\n"\nz',
    'x\n\t\ny',
  ]);
});

test('a split joins the last part of a cell to the next cell when an operator ends it', () => {
  const holds = (expected, cells) => {
    for (const cell of cells)
      assert.equal(rules.editSplitRuns(cell), expected, JSON.stringify(cell));
  };
  for (const start of [';', '\n', '\r', '; ', '\n\t', ';"', "\n'", 'y;x\n'])
    for (const last of ['+', '-', '+ ', '-5+', '+5 / ', '-(', '+(5)-', '-----'])
      holds(true, [`x${start}${last}`]);
  // On the last line of a device cell, words can stand behind the sign.
  holds(true, ['x\n- a /', 'x\n- a -', "x\n- a'", 'x\n- a, b -', 'x\n+5,(']);
  // The closing quote of the cell ends each of these formulas: `+5","` is no formula.
  holds(false, ['x;+5', 'x; +(5)', 'x;+5. ', 'x\n-0.5', 'x;-1e5', 'x\n+5\t5']);
  holds(false, ['x\n- a', 'x\n- a ', 'x\n- \u5b66', 'x\n- Cafe\u0301']);
  // Only the last part meets the next cell, and the first part never starts a cell.
  holds(false, ['x;+;y', 'x\n+\ny', 'x\r-\ry', '+', 'x +', 'x,+']);
  holds(false, ['x;+5;y-', 'x;-5;+5', 'x\n+5\ny-', 'x\n+5\r-5']);
});

test('a later line starts a formula up to its first semicolon, also across a comma', () => {
  // With a decimal comma, `5,5` is one number.
  for (const line of ['+5,5&A2', '-,5&A2', ' "+5,5&A2', '=A2, x', '+1-555,&A2'])
    for (const rest of ['', ';', ';y', ';=A2'])
      assert.equal(rules.editLineStart(line + rest), line);
  for (const line of [
    ...['x,=A2', '', 'x;=A2', ';=A2', '+5', '+5;=A2', '-0.5;x,y'],
    // Excel reads no formula with a space between two digits.
    ...['+1 555 0100, ask for Ana', '+1 555,5&A2', ' "-1.5 5&A2', '+(1)2  3,x'],
  ])
    assert.equal(rules.editLineStart(line), '', line);
  // A space in another place ends no number.
  for (const line of ['+ 1,5&A2', '+1 ,5&A2', '+1 (5),5&A2', '+x 1 5&A2'])
    assert.equal(rules.editLineStart(line), line);
});
