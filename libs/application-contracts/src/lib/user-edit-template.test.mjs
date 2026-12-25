import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createCsvReader, createCsvWriter, csvRecordText } from './csv.ts';
import { deviceEditRowChecksum } from './device-edit-template.ts';
import {
  matchUserEditHeaders,
  USER_EDIT_REFUSAL_CODES,
  userEditAttributeAnswer,
  userEditAttributeCell,
  userEditChecksumIsWellFormed,
  userEditColumns,
  userEditCurrentStatusCell,
  userEditGuardCell,
  userEditNewStatusAnswer,
  userEditOrgUnitAnswer,
  userEditRowChecksum,
  userEditUnguardCell,
  userEditUserIdAnswer,
  userEditUserIdCell,
} from './user-edit-template.ts';
import { userAttributeFieldTypeSchema } from './users.ts';

const field = (fieldName, fieldType, overrides) => ({
  fieldId: `fld-${fieldName}`,
  fieldName,
  displayName: fieldName,
  fieldType,
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 1,
  ...overrides,
});
const category = (schemaName, ...fields) => ({
  schemaId: `sch-${schemaName}`,
  schemaName,
  displayName: schemaName,
  etag: 'etag-1',
  fields,
  holders: 1,
  readAt: null,
});
const studentData = category(
  'Student_Data',
  field('Student_ID', 'STRING', { displayName: 'Student ID' }),
  field('Clubs', 'STRING', { multiValued: true }),
  field('Grade', 'INT64', { displayName: 'Grade level' }),
);
const studentColumns = userEditColumns([studentData]);
const studentHeaders = studentColumns.map((column) => column.header);
const fixedHeaders = userEditColumns([]).map((column) => column.header);

/** One attribute with the label `Value`, and the calls that read and write its cell. */
const attribute = (fieldType, overrides) =>
  userEditColumns([category('Data', field('Value', fieldType, overrides))])[6]
    .attribute;
const text = attribute('STRING');
const list = attribute('STRING', { multiValued: true });
const schemasOf = (value) =>
  value === undefined ? {} : { Data: { Value: value } };
const write = (type, value) => userEditAttributeCell(schemasOf(value), type);
const read = (type, value, cell, blankChecksum = false) =>
  userEditAttributeAnswer(cell, type, schemasOf(value), blankChecksum);
const keep = { answer: 'keep' };
const clear = { answer: 'clear' };
const assign = (...value) => ({ answer: 'assign', value });
const refused = (code, reason) => ({ answer: 'refused', code, reason });
const invalid = (rule) => refused('value-invalid', `Value ${rule}.`);
const lostZeros = (digits) =>
  refused(
    'value-damaged',
    `The cell lost its leading zeros. Google holds ${digits}.`,
  );
const shortened = refused(
  'value-damaged',
  'The spreadsheet shortened this number. Write all its digits.',
);
const changedLetters = refused(
  'value-damaged',
  'The spreadsheet changed letters of this value. Write them again and save the file as CSV UTF-8.',
);
const splitRow = refused(
  'value-damaged',
  'The spreadsheet split this row. Open the CSV file itself and save it as CSV UTF-8.',
);

const readFile = (content) => {
  const reader = createCsvReader();
  return [...reader.push(content), ...reader.end()].map(({ cells }) => cells);
};
const writeFile = (columns, rows) => {
  const writer = createCsvWriter();
  const guarded = rows.map((cells) =>
    cells.map((cell, index) => userEditGuardCell(cell, columns[index].kind)),
  );
  return [
    writer.start(),
    writer.row(columns.map((column) => column.header)),
    ...guarded.map((cells) => writer.row(cells)),
  ].join('');
};
/** The cells of one user without their guard, in column order. */
const exportRow = async (columns, schemas, user = {}) => {
  const row = {
    userId: userEditUserIdCell('100000000000000000001'),
    name: 'Ana Lee',
    primaryEmail: 'ana.lee@example.org',
    currentStatus: 'ACTIVE',
    newStatus: '',
    orgUnitPath: '/Students/Grade 9',
    ...user,
  };
  const attributes = columns
    .filter((column) => column.attribute !== null)
    .map(({ key, attribute }) => [
      key,
      userEditAttributeCell(schemas, attribute),
    ]);
  const checksum = await userEditRowChecksum({ ...row, attributes });
  const cells = new Map([
    ...Object.entries({ ...row, checksum }),
    ...attributes,
  ]);
  return columns.map((column) => cells.get(column.key));
};
const matchOf = (headers, mode, columns = studentColumns) => {
  const result = matchUserEditHeaders(headers, columns, mode);
  assert.equal(result.ok, true, result.reason);
  return result.match;
};
const refusalOf = (headers, mode) => {
  const result = matchUserEditHeaders(headers, studentColumns, mode);
  assert.equal(result.ok, false);
  return result.reason;
};
/** One record of a file through its header mapping, with each guard removed once. */
const importRow = (match, record, columns = studentColumns) => {
  // A column of a removed attribute has no kind of its own, so it reads as text.
  const cellOf = ({ key, index }) => [
    key,
    userEditUnguardCell(
      record[index],
      columns.find((column) => column.key === key)?.kind ?? 'text',
    ),
  ];
  return {
    ...Object.fromEntries(match.columns.map(cellOf)),
    attributes: match.attributes.map(cellOf),
  };
};

test('the columns stand in template order, with each attribute in cache order', () => {
  const columns = userEditColumns([
    studentData,
    category('Staff', field('Badge', 'DOUBLE')),
  ]);
  assert.deepEqual(
    columns.map(({ key, header, kind }) => [key, header, kind]),
    [
      ['userId', 'User ID', 'user-id'],
      ['name', 'Name', 'text'],
      ['primaryEmail', 'Primary email', 'text'],
      ['currentStatus', 'Current status', 'text'],
      ['newStatus', 'New status', 'text'],
      ['orgUnitPath', 'Organization unit', 'text'],
      [
        'Student_Data.Student_ID',
        'Student ID [Student_Data.Student_ID]',
        'text',
      ],
      ['Student_Data.Clubs', 'Clubs [Student_Data.Clubs]', 'text'],
      ['Student_Data.Grade', 'Grade level [Student_Data.Grade]', 'number'],
      ['Staff.Badge', 'Badge [Staff.Badge]', 'number'],
      ['checksum', 'Checksum', 'checksum'],
    ],
  );
  assert.deepEqual(columns[7].attribute, {
    key: 'Student_Data.Clubs',
    schemaName: 'Student_Data',
    field: studentData.fields[1],
  });
});

test('the current status follows the precedence of the grid', () => {
  for (const [archived, suspended, status] of [
    [false, false, 'ACTIVE'],
    [false, true, 'SUSPENDED'],
    [true, false, 'ARCHIVED'],
    [true, true, 'ARCHIVED'],
  ])
    assert.equal(userEditCurrentStatusCell({ archived, suspended }), status);
});

test('no header holds a separator, because a label that a program converts or splits stays out of it', () => {
  const header = (displayName) =>
    userEditColumns([
      category('Data', field('Value', 'STRING', { displayName })),
    ])[6].header;
  for (const start of ['=', '+', '-', '@', '#', '\t', '\r', '\n'])
    assert.equal(header(`${start}Total`), '[Data.Value]', start);
  for (const sign of ['\t', ';', ':', '|', '\\', '/', '\n', '\r'])
    for (const label of [`a${sign}b`, `a, b${sign}`])
      assert.equal(header(label), '[Data.Value]', label);
  // A program drops the first character of these labels.
  for (const label of ['\0=Total', '\u0001=Total'])
    assert.equal(header(label), '[Data.Value]', JSON.stringify(label));
  for (const label of ['1st locker', 'MAR1', 'TRUE', 'a=b', 'x]', '[A.B]'])
    assert.equal(header(label), `${label} [Data.Value]`);
});

test('another column order, another label, and no label give the same row and checksum', async () => {
  const schemas = {
    Student_Data: { Student_ID: '004521', Clubs: ['Chess', 'Art'], Grade: 9 },
  };
  const row = await exportRow(studentColumns, schemas);
  const [headers, record] = readFile(writeFile(studentColumns, [row]));
  const relabel = (label) =>
    headers.map((header) => header.replace(/^.* (?=\[)/, label));
  for (const [file, cells] of [
    [headers, record],
    // User ID stays first, and each other column can move.
    [
      [headers[0], ...headers.slice(1).reverse()],
      [record[0], ...record.slice(1).reverse()],
    ],
    [relabel('Another label '), record],
    [relabel(''), record],
    [headers.map((header) => `\t ${header.replace('User', 'USER')} `), record],
  ]) {
    const { checksum, attributes, ...fixed } = importRow(matchOf(file), cells);
    assert.deepEqual(
      new Map(attributes),
      new Map([
        ['Student_Data.Student_ID', '004521'],
        ['Student_Data.Clubs', 'Chess\nArt'],
        ['Student_Data.Grade', '9'],
      ]),
    );
    assert.equal(await userEditRowChecksum({ ...fixed, attributes }), checksum);
  }
});

test('an attribute header matches by its last bracket in the exact letter case', () => {
  const key = 'Student_Data.Student_ID';
  const mapping = (header) =>
    matchOf([...fixedHeaders, header]).attributes.map((column) => [
      column.key,
      column.attribute?.field.fieldName,
    ]);
  for (const header of [
    `Locker [A.B] [${key}]`,
    `x] [${key}] `,
    `[${key}] moved label`,
  ])
    assert.deepEqual(mapping(header), [[key, 'Student_ID']], header);
  for (const [header, other] of [
    [`Student ID [${key.toLowerCase()}]`, key.toLowerCase()],
    [`Student ID [${key}] [A.B]`, 'A.B'],
  ])
    assert.deepEqual(mapping(header), [[other, undefined]], header);
  for (const header of [
    'Student ID',
    'Student ID [old]',
    `Student ID [ ${key} ]`,
    `Student ID [${key}`,
    `Student ID [${key}.x]`,
    `Student ID [${'a'.repeat(201)}.b]`,
  ])
    assert.deepEqual(mapping(header), [], header);
});

test('two columns with one key and two equal headers refuse the file', () => {
  const duplicate = (label, first, second) =>
    `The file holds two "${label}" columns, at positions ${first} and ${second}. Remove one.`;
  for (const mode of ['sync-changes', 'sync-all-rows'])
    for (const [added, reason] of [
      [
        ['Old ID [Student_Data.Student_ID]'],
        duplicate('Student ID [Student_Data.Student_ID]', 7, 11),
      ],
      [['A [Gone.X]', 'B [Gone.X]'], duplicate('A [Gone.X]', 11, 12)],
      [['\t user id '], duplicate('User ID', 1, 11)],
      [['Notes', 'NOTES'], duplicate('Notes', 11, 12)],
    ])
      assert.equal(refusalOf([...studentHeaders, ...added], mode), reason);
  // One key in another letter case is another key.
  assert.equal(
    matchOf([...studentHeaders, 'A [student_data.Student_ID]']).attributes
      .length,
    4,
  );
});

test('a missing fixed column refuses the file, and a missing attribute column does not', () => {
  const without = (left) => studentHeaders.filter((header) => header !== left);
  for (const header of fixedHeaders.slice(0, -1))
    for (const mode of ['sync-changes', 'sync-all-rows'])
      assert.equal(
        refusalOf(without(header), mode),
        `The file is missing the ${header} column.`,
      );
  assert.equal(
    refusalOf(without('Checksum')),
    'The file is missing the Checksum column. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  const open = matchOf(without('Checksum'), 'sync-all-rows');
  assert.equal(
    open.columns.some((column) => column.key === 'checksum'),
    false,
  );
  assert.deepEqual(matchOf(fixedHeaders).attributes, []);
});

test('a file whose first column is not User ID is refused', () => {
  const [userId, ...others] = studentHeaders;
  for (const mode of ['sync-changes', 'sync-all-rows'])
    for (const headers of [
      [others[0], userId, ...others.slice(1)],
      ['Notes', userId, ...others],
      ['', userId, ...others],
      [...others, userId],
    ])
      assert.equal(
        refusalOf(headers, mode),
        'The User ID column must be the first column of the file.',
        headers.join(),
      );
  assert.equal(matchOf(['\t user id ', ...others]).columns[0].index, 0);
});

test('a removed attribute and an unknown column give one warning each', () => {
  const match = matchOf([
    ...fixedHeaders,
    'Notes',
    '\tStudent ID [Gone.Student_ID]',
    'Room [old]',
  ]);
  assert.deepEqual(match.warnings, [
    'The column "Notes" is unknown. It stays out of every write.',
    'The attribute of the column "Student ID [Gone.Student_ID]" no longer exists. The column changes nothing.',
    'The column "Room [old]" is unknown. It stays out of every write.',
  ]);
  assert.deepEqual(match.unknown, [
    { header: 'Notes', index: 7 },
    { header: 'Room [old]', index: 9 },
  ]);
  assert.deepEqual(match.attributes, [
    { key: 'Gone.Student_ID', index: 8, attribute: null },
  ]);
});

const takesGuard = (cells, kind) => {
  for (const cell of cells)
    assert.equal(userEditGuardCell(cell, kind), `\t${cell}`, cell);
};
const takesNoGuard = (cells, kind) => {
  for (const cell of cells)
    assert.equal(userEditGuardCell(cell, kind), cell, cell);
};

test('the guard covers each formula start', () => {
  takesGuard(['=A', '+A', '-A', '@a', '\ta', '\ra', '\t']);
});

test('the guard covers each text with a digit', () => {
  takesGuard(['004521', 'MAR1', 'sept2', '3/4', 'Room 12', 'a\nb2', '\u0663']);
  // A short number stays plain in a number attribute only.
  takesGuard(['1234']);
});

test('the guard covers true, false, and #', () => {
  takesGuard(['TRUE', 'true', 'False', '#N/A', '#a']);
});

test('a number takes the guard from 12 characters, in exponent form, and with a minus sign', () => {
  takesNoGuard(
    ['0', '12', '3.1', '0.5', '12345678901', '123456789.5'],
    'number',
  );
  takesGuard(['123456789012', '1234567890.5'], 'number');
  takesGuard(['1e+21', '1.5e-7', '-1', '-0.5'], 'number');
  // A rejected row can hold a number that a program rewrites, and a list is no number.
  takesGuard(['007', '3.10', '1.', '.5', '+5', '5\n7'], 'number');
});

test('a cell that no program changes takes no guard', async () => {
  takesNoGuard(['', 'Ana Lee', 'a=b', 'a#', 'truely', 'Zo\u00eb', 'A\nB']);
  takesNoGuard(['ACTIVE', 'SUSPENDED', 'ARCHIVED', 'Yes', 'No']);
  takesNoGuard(['[clear]', '[read only]']);
  const checksum = `1.${'aB3-dE5_gH7'.repeat(2)}`;
  takesNoGuard(['ID-123456789012345678901', 'ID-a1'], 'user-id');
  takesNoGuard([checksum], 'checksum');
  // The same forms hold a digit in each other column, and a damaged form keeps no exception.
  takesGuard(['ID-1', checksum]);
  takesGuard(['1.23457E+20', '=ID-1', 'ID-1 2'], 'user-id');
  takesGuard([`${checksum}x`, '=1'], 'checksum');
});

test('the reader removes exactly one tab', () => {
  for (const value of ['\tNorth', '\t\t', '\t004521', '=1', 'North', ''])
    assert.equal(userEditUnguardCell(userEditGuardCell(value), 'text'), value);
  assert.equal(userEditUnguardCell('\tNorth', 'text'), 'North');
  assert.equal(userEditUnguardCell('North\t', 'text'), 'North\t');
});

test('the reader takes one space as the guard when the rest of the cell needs the guard', () => {
  // Excel reads the guard tab of an .ods file as a space.
  const read = (cell, kind = 'text') => userEditUnguardCell(cell, kind);
  for (const value of ['004521', '=NOW()', ' =NOW()', '  1', 'TRUE', 'ID-9'])
    assert.equal(read(` ${value}`), value);
  assert.equal(read(' 123456789012', 'number'), '123456789012');
  // Each other space is a part of the value.
  for (const value of [' North', '  North', ' Red ', ' ', '  ', ' \nNorth'])
    assert.equal(read(value), value);
  // These forms take no guard in their own columns, so no guard became this space.
  const checksum = `1.${'aB3-dE5_gH7'.repeat(2)}`;
  assert.equal(read(' ID-9', 'user-id'), ' ID-9');
  assert.equal(read(' 12', 'number'), ' 12');
  assert.equal(read(` ${checksum}`, 'checksum'), ` ${checksum}`);
});

test('the guard covers a text that needs it behind spaces, so the reader keeps the spaces', () => {
  const cells = [' =NOW()', '  +A', ' -A', ' @home', ' #a', '  true', ' \tA'];
  takesGuard(cells);
  for (const cell of cells)
    assert.equal(userEditUnguardCell(`\t${cell}`, 'text'), cell);
  takesNoGuard([' North', '  North ', ' ', ' a=b', ' \nNorth']);
});

const storedValues = {
  STRING: [
    // A formula stands first, because a list with a formula on a later line is read only.
    '=1+1',
    'Cafe\u0301',
    'Caf\u00e9',
    'Robotics \u{1F916}',
    '6" ruler',
    'Lee, Ana',
    '\tNorth',
    '123456789012345678901',
    'TRUE',
  ],
  INT64: [0, 12, -12, 12345678901, 123456789012, Number.MIN_SAFE_INTEGER],
  DOUBLE: [0.5, 3.1, -3.1, 1234567890.5, 12345678901.25],
  BOOL: [true, false],
  DATE: ['2026-12-24', '2024-02-29'],
  EMAIL: ['ana.lee@example.org', 'jdoe1@example.org'],
  PHONE: ['+1 555 0100', '(555) 0100', '004521'],
};

test('each value of each type passes the file unchanged, and an unedited row reads Keep', async () => {
  assert.deepEqual(
    Object.keys(storedValues),
    userAttributeFieldTypeSchema.options,
  );
  for (const [type, values] of Object.entries(storedValues)) {
    const columns = userEditColumns([
      category(
        'Data',
        ...values.map((_, index) => field(`One_${index}`, type)),
        field('Many', type, { multiValued: true }),
      ),
    ]);
    const Data = Object.fromEntries([
      ...values.map((value, index) => [`One_${index}`, value]),
      ['Many', values.map((value) => ({ value, type: 'work' }))],
    ]);
    const row = await exportRow(columns, { Data });
    const [headers, record] = readFile(writeFile(columns, [row]));
    const match = matchOf(headers, 'sync-changes', columns);
    const { checksum, attributes, ...fixed } = importRow(
      match,
      record,
      columns,
    );
    assert.deepEqual(
      record.map((cell, index) =>
        userEditUnguardCell(cell, columns[index].kind),
      ),
      row,
    );
    assert.equal(await userEditRowChecksum({ ...fixed, attributes }), checksum);
    for (const [position, { attribute }] of match.attributes.entries()) {
      const cell = attributes[position][1];
      const value = values[position];
      const read = (schemas) =>
        userEditAttributeAnswer(cell, attribute, schemas, false);
      assert.deepEqual(read({ Data }), keep, `${type} ${cell}`);
      assert.deepEqual(
        read({}),
        assign(...(value === undefined ? values : [value])),
        `${type} ${cell}`,
      );
    }
  }
});

test('a list with a line end in a value leaves as read only', () => {
  for (const value of ['a\nb', 'a\rb', 'a\r\nb'])
    assert.equal(write(list, ['Chess', { value }]), '[read only]');
  assert.equal(write(list, ['Chess', 'Art']), 'Chess\nArt');
  // One text can hold a line feed. The record measured no carriage return in a cell.
  assert.equal(write(text, 'a\nb'), 'a\nb');
  assert.equal(write(text, 'a\r\nb'), '[read only]');
});

test('a cell above the cell limit leaves as read only, with its guard counted', () => {
  assert.equal(write(text, 'x'.repeat(16384)).length, 16384);
  assert.equal(write(text, 'x'.repeat(16385)), '[read only]');
  // An emoji counts once.
  const emoji = '\u{1F916}'.repeat(5000);
  assert.equal(write(text, emoji + 'x'.repeat(11384)).length, 21384);
  assert.equal(write(text, emoji + 'x'.repeat(11385)), '[read only]');
  assert.equal(write(text, `1${'x'.repeat(16382)}`).length, 16383);
  assert.equal(write(text, `1${'x'.repeat(16383)}`), '[read only]');
  const long = Array.from({ length: 150 }, () => 'x'.repeat(500));
  assert.equal(write(list, long), '[read only]');
  // The reader takes each cell at the limit, the guard included.
  for (const value of ['x'.repeat(16384), `1${'x'.repeat(16382)}`])
    assert.equal(
      readFile(csvRecordText([userEditGuardCell(write(text, value))]))[0][0]
        .length,
      16384,
    );
});

test('a cell above 32,768 bytes leaves as read only, with its guard counted', () => {
  // Excel saves such a cell blank. From 32,759 UTF-16 units it also starts a new row behind it.
  const cases = [
    ['\u00e9'.repeat(16383), '\u00e9', '\u5b66'],
    ['\u5b66'.repeat(10922), 'xx', 'xxx'],
    ['\u{1F916}'.repeat(8191), 'xxxx', 'xxxxx'],
    // The guard tab is one more byte.
    [`1${'\u5b66'.repeat(10922)}`, '', 'x'],
  ];
  for (const [start, fits, above] of cases) {
    assert.equal(write(text, start + fits), start + fits);
    assert.equal(write(text, start + above), '[read only]');
    assert.equal(write(list, [start + fits]), start + fits);
    assert.equal(write(list, [start + above]), '[read only]');
  }
  // Each value of these lists is within the limits of the value editor.
  const names = (count) => Array(count).fill('\u5b66'.repeat(480));
  assert.equal(write(list, names(22)).length, 10581);
  assert.equal(write(list, names(23)), '[read only]');
});

test('a line above 16,367 characters leaves as read only when its cell holds a second line', () => {
  // LibreOffice breaks such a line into two. A cell with one line has no such limit.
  const line = 'x'.repeat(16367);
  for (const [fits, above] of [
    [`A\n${line}`, `A\n${line}x`],
    [`${line}\nA`, `${line}x\nA`],
    // The guard tab is one more character of the first line.
    [`1${line.slice(2)}\nA`, `1${line.slice(1)}\nA`],
    // An emoji counts twice.
    [`A\n\u{1F916}${line.slice(2)}`, `A\n\u{1F916}${line.slice(1)}`],
  ]) {
    assert.equal(write(text, fits), fits);
    assert.equal(write(text, above), '[read only]');
    assert.equal(write(list, fits.split('\n')), fits);
    assert.equal(write(list, above.split('\n')), '[read only]');
  }
});

test('a stored clear or read only token leaves as read only', () => {
  for (const token of [
    '[clear]',
    ' [CLEAR] ',
    '[read only]',
    '[Read Only]\t',
  ]) {
    assert.equal(write(text, token), '[read only]', token);
    assert.equal(write(list, [token]), '[read only]', token);
    assert.equal(write(list, ['Chess', token]), '[read only]', token);
  }
  assert.equal(write(text, '[ clear ]'), '[ clear ]');
  // A split row leaves the first line of a text alone in its cell, and that line must not clear.
  assert.equal(write(text, '[Clear]\nlater'), '[read only]');
});

test('a value or an entry that the attribute cannot read leaves as read only', () => {
  const numbers = attribute('INT64', { multiValued: true });
  assert.equal(write(attribute('INT64'), '9007199254740993'), '[read only]');
  assert.equal(write(attribute('INT64'), 'eight'), '[read only]');
  assert.equal(write(attribute('DOUBLE'), 'x'), '[read only]');
  assert.equal(write(attribute('BOOL'), 'yes'), '[read only]');
  assert.equal(write(text, { type: 'work' }), '[read only]');
  assert.equal(write(numbers, [5, 'eight']), '[read only]');
  assert.equal(write(list, ['Chess', { type: 'work' }]), '[read only]');
  assert.equal(write(list, [null]), '[read only]');
  // A list does not fit an attribute of one value.
  assert.equal(write(text, ['Chess', 'Art']), '[read only]');
  assert.equal(write(text, ['Chess']), 'Chess');
});

test('a stored text that reads blank leaves as read only, and no value leaves an empty cell', () => {
  for (const blank of ['', ' ', '\t', '\n']) {
    assert.equal(write(text, blank), '[read only]', JSON.stringify(blank));
    assert.equal(write(list, ['Chess', blank]), '[read only]');
  }
  for (const none of [undefined, null, []]) {
    assert.equal(write(text, none), '');
    assert.equal(write(list, none), '');
  }
});

test('a cell with a later line that can name another user leaves as read only', () => {
  const starts = ['', '\t', '  ', '"', "'", ' "\t', '\u00a0'];
  const lines = [
    ...starts.flatMap((start) => [`${start}ID-5`, `${start}id-5,,,,SUSPENDED`]),
    // Excel runs these lines, and the result can be the User ID of another row.
    ...[
      '=A2',
      '+A2',
      '@CHAR(73)&"D-5"',
      '=2:2',
      '+2:2',
      '"=A2',
      ' =A2',
      '=1+1',
    ],
    // A comma starts the next cell of the split row.
    ...['x,ID-5', 'x, =A2'],
  ];
  for (const line of lines) {
    assert.equal(write(list, ['Chess', line]), '[read only]', line);
    assert.equal(write(list, ['Chess', line, 'Art']), '[read only]', line);
    assert.equal(write(text, `Chess\n${line}`), '[read only]', line);
    // The first line stays in its own column, so a value with one line stays editable.
    assert.equal(write(text, line), line);
    assert.equal(write(list, [line, 'Chess']), `${line}\nChess`);
  }
  // A phone number, a number with a sign, and `ID-` inside a text name no user.
  for (const line of ['+1 (555) 010-0100', '-0.5', 'COVID-19', 'Old ID-5'])
    assert.equal(write(list, ['Chess', line]), `Chess\n${line}`);
  const decimals = attribute('DOUBLE', { multiValued: true });
  assert.equal(write(decimals, [0.5, -3.1, -1.5e-7]), '0.5\n-3.1\n-1.5e-7');
});

test('a text with a character that a program drops leaves as read only', () => {
  // Excel and LibreOffice drop a NUL, and an .ods file drops the others too.
  for (const dropped of ['\0', '\u0001', '\u001f', '\ufffe', '\uffff'])
    for (const value of [
      // The rest names another user after a split.
      ...[`${dropped}ID-5`, `I${dropped}D-5`, `ID${dropped}-5`].map(
        (line) => `Chess\n${line}`,
      ),
      // The rest runs as a formula, clears the value, or is another text.
      ...[`${dropped}=A`, `${dropped}[clear]`, `Blue${dropped}`],
    ]) {
      const name = JSON.stringify(value);
      assert.equal(write(text, value), '[read only]', name);
      assert.equal(write(list, value.split('\n')), '[read only]', name);
      assert.equal(userEditGuardCell(value), '[read only]', name);
    }
  // No program dropped a tab, or the joiner of an emoji.
  for (const value of ['Blue\tRed', '\u{1F469}\u200d\u{1F4BB}'])
    assert.equal(write(text, value), value);
});

test('the guard covers a planted line in a name and in an organization unit', async () => {
  for (const end of ['\n', '\r', '\r\n'])
    for (const line of ['ID-5,,,,SUSPENDED', '=A2'])
      for (const cell of [`Ana${end}${line}`, `/Students${end}${line}${end}A`])
        assert.equal(userEditGuardCell(cell), '[read only]', cell);
  assert.equal(userEditGuardCell('Ana\nLee'), 'Ana\nLee');
  assert.equal(userEditGuardCell('/Students\nA 1'), '\t/Students\nA 1');
  // The import then keeps the unit, so an unedited row still changes nothing.
  for (const cell of ['[read only]', ' [READ ONLY] '])
    assert.deepEqual(userEditOrgUnitAnswer(cell, '/Students\n=A2'), keep);
  // The checksum covers the unit as the file holds it.
  const user = { name: 'Ana\nID-5', orgUnitPath: '/Students\n=A2' };
  const row = await exportRow(studentColumns, {}, user);
  const [headers, record] = readFile(writeFile(studentColumns, [row]));
  const { checksum, ...cells } = importRow(matchOf(headers), record);
  assert.deepEqual(
    [cells.name, cells.orgUnitPath],
    ['[read only]', '[read only]'],
  );
  assert.equal(await userEditRowChecksum(cells), checksum);
});

const everyType = userAttributeFieldTypeSchema.options.flatMap((type) => [
  attribute(type),
  attribute(type, { multiValued: true }),
]);

test('row 1: a blank cell and a read only cell keep the value', () => {
  for (const type of everyType)
    for (const cell of ['', ' ', '\r\n', '[read only]', ' [READ ONLY] '])
      for (const value of [undefined, '004521', ['a\nb']])
        assert.deepEqual(read(type, value, cell), keep, cell);
});

test('row 2: a cell equal to its export stays, before any value check', () => {
  const range = { minValue: 0, maxValue: 12 };
  const cases = [
    [text, 'x'.repeat(501)],
    [text, '2.0045E+13'],
    [text, 'a\nb'],
    [attribute('INT64', { numericIndexingSpec: range }), 13],
    [attribute('DOUBLE'), 1e21],
    [attribute('DOUBLE'), 1.5e-7],
    [attribute('DATE'), '2024-1-5'],
    [attribute('EMAIL'), 'robin'],
    [attribute('PHONE'), '1.23E+15'],
    [list, ['Chess', 'Chess']],
    [list, Array.from({ length: 151 }, (_, index) => `P${index}`)],
    [list, ['Chess', 'x'.repeat(501)]],
  ];
  for (const [type, value] of cases) {
    const cell = write(type, value);
    assert.notEqual(cell, '[read only]');
    assert.deepEqual(read(type, value, cell), keep, cell);
    assert.notDeepEqual(read(type, undefined, `${cell}\n${cell}`), keep);
  }
  // Both sides are canonical text.
  assert.deepEqual(read(text, 'Cafe\u0301', 'Caf\u00e9'), keep);
  assert.deepEqual(read(list, ['Chess', 'Art'], 'Chess\r\nArt'), keep);
});

test('row 3: a clear token clears a value, and keeps no value', () => {
  for (const type of everyType)
    for (const cell of ['[clear]', ' [CLEAR] ']) {
      assert.deepEqual(read(type, 'x\ry', cell), clear);
      assert.deepEqual(read(type, '1', cell), clear);
      for (const none of [undefined, null, []])
        assert.deepEqual(read(type, none, cell), keep);
    }
  // Rows 2 and 3: a stored token exports as read only, so its text still clears.
  assert.deepEqual(read(text, '[clear]', '[clear]'), clear);
});

test('row 4: a cell that lost its leading zeros is refused', () => {
  const phone = attribute('PHONE');
  assert.deepEqual(read(text, '004521', '4521'), lostZeros('004521'));
  assert.deepEqual(read(phone, '0123', '123'), lostZeros('0123'));
  assert.deepEqual(read(text, '000', '0'), lostZeros('000'));
  assert.deepEqual(read(list, ['004521'], '4521'), lostZeros('004521'));
  assert.deepEqual(read(list, ['Art', '004521'], '4521'), lostZeros('004521'));
  // A user without a value passes, and so does another number.
  assert.deepEqual(read(text, undefined, '4521'), assign('4521'));
  assert.deepEqual(read(text, '004521', '4522'), assign('4522'));
  assert.deepEqual(read(text, '00A', 'A'), assign('A'));
  // A list cell with two lines skips rows 4 and 5.
  assert.deepEqual(
    read(list, ['004521'], '4521\n1.23E+15'),
    assign('4521', '1.23E+15'),
  );
});

test('row 5: a short number form is refused', () => {
  const types = ['STRING', 'PHONE', 'INT64', 'DOUBLE'];
  for (const cell of [
    '2.0045E+13',
    '1,23E+15',
    '1.23456789012346E+020',
    '1E+12',
    '-1.23457E+11',
    '1.2345678901234568e+20',
  ])
    for (const type of types) {
      // Rows 5 and 6: a number type refuses the form too, and the first match decides.
      assert.deepEqual(read(attribute(type), undefined, cell), shortened);
      assert.deepEqual(
        read(attribute(type, { multiValued: true }), undefined, cell),
        shortened,
      );
    }
  // A person types these texts, and no program writes them.
  for (const cell of ['1E5', 'B12E+15', 'E+15', '1.23E+15 kg'])
    assert.deepEqual(read(text, undefined, cell), assign(cell));
});

test('a cell that holds ? for a letter of the stored value is refused', () => {
  const name = 'Zo\u00eb Wa\u0142\u0119sa \u{1F916}\u{1F916}';
  for (const cell of [
    // Excel writes two signs for an emoji, and LibreOffice writes one.
    'Zo? Wa??sa ????',
    'Zo? Wa??sa ??',
    // A later save as CSV UTF-8 keeps each letter that the first format held.
    'Zo\u00eb Wa??sa ????',
    'Zo\u00eb Wa\u0142?sa \u{1F916}\u{1F916}',
  ]) {
    // An email attribute has a check that refuses each of these cells, and this rule comes first.
    for (const type of ['STRING', 'PHONE', 'EMAIL'])
      assert.deepEqual(read(attribute(type), name, cell), changedLetters, cell);
    assert.deepEqual(
      read(list, ['Art', name], `Chess\n${cell}`),
      changedLetters,
      cell,
    );
  }
  // A question mark that replaced no letter is a text of its own.
  assert.deepEqual(read(text, 'Who?', 'Who?'), keep);
  for (const [stored, cell] of [
    ['Whom', 'Who?'],
    ['O\u00f9?', 'O\u00fb?'],
    [name, 'Zo? Wa??sa'],
    [name, 'Zo? Wa??sa ?????'],
    [undefined, 'Wa??sa'],
  ])
    assert.deepEqual(read(text, stored, cell), assign(cell), cell);
});

test('a cell that holds a stored value in the wrong encoding is refused', () => {
  // Excel reads a CSV file without a byte order mark as Windows-1252.
  const cases = [
    ['Zo\u00eb', 'Zo\u00c3\u00ab'],
    ['O\u2019Brien', 'O\u00e2\u20ac\u2122Brien'],
    ['Wa\u0142\u0119sa', 'Wa\u00c5\u201a\u00c4\u2122sa'],
    ['\u{1F916}', '\u00f0\u0178\u00a4\u2013'],
  ];
  for (const [stored, cell] of cases) {
    // An email attribute has a check that refuses each of these cells, and this rule comes first.
    for (const type of ['STRING', 'PHONE', 'EMAIL'])
      assert.deepEqual(
        read(attribute(type), stored, cell),
        changedLetters,
        cell,
      );
    assert.deepEqual(
      read(list, ['Art', stored], `Chess\n${cell}`),
      changedLetters,
      cell,
    );
  }
  // A text without such a letter has the same bytes in both encodings, so it is no damage.
  assert.deepEqual(
    read(list, ['Art', 'Chess'], 'Art\nMusic'),
    assign('Art', 'Music'),
  );
  // Another text, a part of the text, and a user without a value pass.
  for (const [stored, cell] of [
    ['Zoe', 'Zo\u00c3\u00ab'],
    ['Zo\u00eb', 'Zo\u00c3'],
    [undefined, 'Zo\u00c3\u00ab'],
  ])
    assert.deepEqual(read(text, stored, cell), assign(cell), cell);
});

test('row 6: each other cell runs through the checks of the value editor', () => {
  const yesNo = attribute('BOOL');
  for (const [type, cell, rule] of [
    ['STRING', 'x'.repeat(501), 'holds 1 to 500 characters'],
    ['INT64', 'eight', 'holds a whole number'],
    ['DOUBLE', '1,5', 'holds a decimal number'],
    ['BOOL', 'TRUE', 'holds Yes or No'],
    ['DATE', '12/24/2026', 'holds a date as YYYY-MM-DD'],
    ['EMAIL', 'robin', 'holds an email address'],
    ['PHONE', 'x'.repeat(501), 'holds 1 to 500 characters'],
  ])
    assert.deepEqual(read(attribute(type), undefined, cell), invalid(rule));
  for (const cell of ['Yes', 'yes', 'YES'])
    assert.deepEqual(read(yesNo, undefined, cell), assign(true));
  assert.deepEqual(read(yesNo, true, 'no'), assign(false));
  // In a list, each line is one value, and empty lines drop out.
  assert.deepEqual(
    read(list, undefined, '\nChess\r\n\r\n Art\r \rZo\u00eb\n'),
    assign('Chess', ' Art', 'Zo\u00eb'),
  );
  assert.deepEqual(
    read(list, ['Art'], 'Chess\nChess'),
    invalid('holds each value once'),
  );
  const many = Array.from({ length: 151 }, (_, index) => `P${index}`);
  assert.deepEqual(
    read(list, undefined, many.join('\n')),
    invalid('holds at most 150 values'),
  );
  // Rows 6 and 7: an edited cell that breaks a rule is refused, also when it equals the value.
  const range = { minValue: 10, maxValue: 20 };
  assert.deepEqual(
    read(attribute('DOUBLE', { numericIndexingSpec: range }), 5, '5.0'),
    invalid('holds a value from 10 to 20'),
  );
});

test('row 7: a checked value that equals the stored value stays', () => {
  assert.deepEqual(read(attribute('BOOL'), true, 'YES'), keep);
  assert.deepEqual(read(attribute('DOUBLE'), 3.1, '3.10'), keep);
  assert.deepEqual(read(list, ['Chess', 'Art'], 'Chess\n\nArt\n'), keep);
  assert.deepEqual(read(list, ['Cafe\u0301', 'B'], 'Caf\u00e9\n\nB'), keep);
  // The stored list holds one more entry that nobody can read, so this cell is an edit.
  assert.deepEqual(read(list, ['Chess', null], 'Chess'), assign('Chess'));
});

test('row 8: each other checked value is assigned', () => {
  assert.deepEqual(read(text, 'Blue', ' Red '), assign(' Red '));
  assert.deepEqual(read(text, 'Blue', 'Red\nGreen'), assign('Red\nGreen'));
  // The word is a value of its own type in a yes or no attribute only.
  assert.deepEqual(read(text, 'Blue', 'Yes'), assign('Yes'));
  assert.deepEqual(read(text, 'Blue', 'Cafe\u0301'), assign('Cafe\u0301'));
  assert.deepEqual(read(attribute('INT64'), 8, '9'), assign(9));
  assert.deepEqual(read(attribute('DATE'), null, '2026-01-02'), {
    answer: 'assign',
    value: ['2026-01-02'],
  });
  assert.deepEqual(read(list, ['Art', 'Chess'], 'Chess\nArt'), {
    answer: 'assign',
    value: ['Chess', 'Art'],
  });
});

test('a split row refuses a list that it cut, and keeps each other answer', () => {
  const clubs = ['Chess', 'Robotics'];
  assert.deepEqual(read(list, clubs, 'Chess', true), splitRow);
  assert.deepEqual(read(list, undefined, 'Chess\nArt', true), splitRow);
  assert.deepEqual(read(list, ['Chess'], 'Chess', true), keep);
  assert.deepEqual(read(list, clubs, '[clear]', true), clear);
  assert.deepEqual(read(list, ['0045', '1'], '45', true), lostZeros('0045'));
  assert.deepEqual(read(text, 'Blue', 'Red', true), assign('Red'));
  assert.deepEqual(read(attribute('INT64'), 8, '9', true), assign(9));
  // The split cuts one text with a line feed in the same way.
  assert.deepEqual(
    read(text, 'Line one\nLine two', 'Line one', true),
    splitRow,
  );
});

test('a User ID cell needs its prefix and its form', () => {
  const missing = refused(
    'user-id-missing',
    'This row has no User ID. Import changes existing users only.',
  );
  const malformed = refused(
    'user-id-malformed',
    'The User ID starts with ID- and holds 1 to 128 letters, digits, hyphens, or underscores after it.',
  );
  for (const userId of ['123456789012345678901', 'a_B-1', 'x'.repeat(128)])
    assert.deepEqual(userEditUserIdAnswer(userEditUserIdCell(userId)), {
      answer: 'user',
      userId,
    });
  for (const cell of ['', ' '])
    assert.deepEqual(userEditUserIdAnswer(cell), missing);
  for (const cell of [
    '123456789012345678901',
    '1.23457E+20',
    'ID-',
    'id-1',
    ' ID-1',
    'ID-1\n',
    'ID-a b',
    `ID-${'x'.repeat(129)}`,
  ])
    assert.deepEqual(userEditUserIdAnswer(cell), malformed, cell);
});

test('New status takes two words in upper case', () => {
  const other = refused(
    'status-invalid',
    'New status accepts ACTIVE and SUSPENDED. Write the word in upper case.',
  );
  for (const cell of ['', '  '])
    assert.deepEqual(userEditNewStatusAnswer(cell), keep);
  for (const value of ['ACTIVE', 'SUSPENDED'])
    assert.deepEqual(userEditNewStatusAnswer(` ${value} `), {
      answer: 'assign',
      value,
    });
  for (const cell of ['Suspended', 'active', 'ARCHIVED', '[read only]'])
    assert.deepEqual(userEditNewStatusAnswer(cell), other, cell);
});

test('an organization unit compares without letter case', () => {
  const path = '/Students/Grade 9';
  for (const cell of ['', ' ', path, '/STUDENTS/grade 9'])
    assert.deepEqual(userEditOrgUnitAnswer(cell, path), keep, cell);
  assert.deepEqual(userEditOrgUnitAnswer('/Students/Grade 10', path), {
    answer: 'assign',
    value: '/Students/Grade 10',
  });
});

test('a split that cuts a unit path at its line end keeps the unit', () => {
  for (const end of ['\n', '\r', '\r\n'])
    for (const cell of ['/Students', '/STUDENTS', `/Students${end}A`])
      assert.deepEqual(
        userEditOrgUnitAnswer(cell, `/Students${end}A${end}B`),
        keep,
      );
  assert.deepEqual(userEditOrgUnitAnswer('/Student', '/Students\nA'), {
    answer: 'assign',
    value: '/Student',
  });
});

test('New status and Organization unit refuse a clear token', () => {
  for (const cell of ['[clear]', ' [CLEAR] ']) {
    assert.deepEqual(
      userEditNewStatusAnswer(cell),
      refused(
        'clear-refused',
        'New status cannot be cleared. Leave the cell blank to keep the current status.',
      ),
    );
    assert.deepEqual(
      userEditOrgUnitAnswer(cell, '/Students'),
      refused(
        'clear-refused',
        'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
      ),
    );
  }
  assert.deepEqual(USER_EDIT_REFUSAL_CODES, [
    'user-id-missing',
    'user-id-malformed',
    'status-invalid',
    'clear-refused',
    'value-invalid',
    'value-damaged',
  ]);
});

const goldenRow = {
  userId: 'ID-100000000000000000001',
  newStatus: ' SUSPENDED ',
  orgUnitPath: '/Students/Grade 9',
  attributes: [
    ['Data.a', 'Cafe\u0301\r\nArt'],
    ['Data.B', '  '],
    ['Data._c', '004521'],
  ],
};

test('one golden vector pins the input of the checksum', async () => {
  // The code unit order puts B before _ and _ before a.
  const input =
    '[1,"user","ID-100000000000000000001","SUSPENDED","/students/grade 9",["Data.B",""],["Data._c","004521"],["Data.a","Caf\u00e9\\nArt"]]';
  const digest = createHash('sha256').update(input, 'utf8').digest();
  const checksum = await userEditRowChecksum(goldenRow);
  assert.equal(checksum, `1.${digest.subarray(0, 16).toString('base64url')}`);
  assert.equal(userEditChecksumIsWellFormed(checksum), true);
  assert.equal(userEditChecksumIsWellFormed(checksum.slice(0, -1)), false);
});

test('one changed letter in a cell, a key, or the User ID changes the checksum', async () => {
  const [first, ...others] = goldenRow.attributes;
  const rows = [
    goldenRow,
    { ...goldenRow, userId: 'ID-100000000000000000002' },
    { ...goldenRow, userId: '' },
    { ...goldenRow, newStatus: '' },
    { ...goldenRow, orgUnitPath: '/Students/Grade 8' },
    { ...goldenRow, attributes: [['Data.a', 'Cafe\r\nArt'], ...others] },
    { ...goldenRow, attributes: [['Data.b', first[1]], ...others] },
    // A value that moves to its neighbor is a change.
    {
      ...goldenRow,
      attributes: [first, ['Data.B', '004521'], ['Data._c', '']],
    },
    // The hash covers a column of a removed attribute.
    { ...goldenRow, attributes: goldenRow.attributes.slice(1) },
  ];
  const checksums = await Promise.all(rows.map(userEditRowChecksum));
  assert.equal(new Set(checksums).size, rows.length);
  assert.equal(
    await userEditRowChecksum({
      ...goldenRow,
      orgUnitPath: '/STUDENTS/grade 9',
    }),
    checksums[0],
  );
});

test('a line feed at the end of a unit path plays no part in the checksum', async () => {
  // LibreOffice drops one at the end of a cell in each save.
  const checksumOf = (orgUnitPath) =>
    userEditRowChecksum({ ...goldenRow, orgUnitPath });
  const checksum = await checksumOf('/Students');
  for (const end of ['\n', '\n\n', '\r\n', '\r'])
    assert.equal(await checksumOf(`/Students${end}`), checksum);
  // Each other line feed is a part of the path, and so is a space.
  for (const path of ['/Students\nA', '/Students\n ', '/Students ', '/'])
    assert.notEqual(await checksumOf(path), checksum, path);
  assert.notEqual(
    await checksumOf('/Students\nA'),
    await checksumOf('/StudentsA'),
  );
});

test('a device row and a user row with equal texts give two checksums', async () => {
  const cells = ['a', 'b', 'c', 'd'];
  const [annotatedAssetId, annotatedLocation, annotatedUser, notes] = cells;
  const row = { orgUnitPath: '/Students' };
  assert.notEqual(
    await deviceEditRowChecksum({
      ...row,
      deviceId: 'ID-1',
      status: 'ACTIVE',
      annotatedAssetId,
      annotatedLocation,
      annotatedUser,
      notes,
    }),
    await userEditRowChecksum({
      ...row,
      userId: 'ID-1',
      newStatus: 'ACTIVE',
      attributes: cells.map((cell) => [`Data.${cell}`, cell]),
    }),
  );
});

test('a removed attribute keeps the checksum of its rows', async () => {
  const schemas = { Student_Data: { Student_ID: '004521', Grade: 9 } };
  const row = await exportRow(studentColumns, schemas);
  const [headers, record] = readFile(writeFile(studentColumns, [row]));
  const later = userEditColumns([
    category('Student_Data', studentData.fields[2]),
  ]);
  const match = matchOf(headers, 'sync-changes', later);
  assert.equal(match.warnings.length, 2);
  // Excel reads each guard tab of an .ods file as a space.
  const spaced = record.map((cell) => cell.replace(/^\t/, ' '));
  assert.notDeepEqual(spaced, record);
  for (const saved of [record, spaced]) {
    const { checksum, ...cells } = importRow(match, saved, later);
    assert.equal(await userEditRowChecksum(cells), checksum);
  }
});

test('a category and an attribute with the name of an object member hold own values only', () => {
  const names = ['__proto__', 'constructor', 'toString'];
  const columns = userEditColumns(
    names.map((name) =>
      category(
        name,
        ...[...names, 'name'].map((entry) => field(entry, 'STRING')),
      ),
    ),
  );
  const attributes = columns.filter((column) => column.attribute !== null);
  const empty = [{}, ...names.map((name) => JSON.parse(`{"${name}":{}}`))];
  for (const schemas of empty)
    for (const { key, attribute } of attributes)
      assert.equal(userEditAttributeCell(schemas, attribute), '', key);
  const own = JSON.parse('{"__proto__":{"constructor":"004521"}}');
  const headers = columns.map((column) => column.header);
  for (const { key, attribute } of matchOf(headers, 'sync-changes', columns)
    .attributes) {
    const held = key === '__proto__.constructor';
    assert.equal(userEditAttributeCell(own, attribute), held ? '004521' : '');
    assert.deepEqual(
      userEditAttributeAnswer('4521', attribute, own, false),
      held ? lostZeros('004521') : assign('4521'),
      key,
    );
  }
  // A header with such a name and no bracket is an unknown column.
  assert.equal(matchOf([...fixedHeaders, ...names]).unknown.length, 3);
});

test('a hostile label and a header of 16,384 characters keep their key', () => {
  const labels = [']', '[A.B]', '[', 'a\nb', '=1+1', '","', 'User ID'];
  const columns = userEditColumns([
    category(
      'Data',
      ...labels.map((displayName, index) =>
        field(`V${index}`, 'STRING', { displayName }),
      ),
    ),
  ]);
  const [headers] = readFile(writeFile(columns, []));
  assert.deepEqual(
    matchOf(headers, 'sync-changes', columns).attributes.map(({ key }) => key),
    labels.map((_, index) => `Data.V${index}`),
  );
  const long = Array.from({ length: 200 }, (_, index) => {
    const key = `[Student_Data.V${index}]`;
    return '['.repeat(16384 - key.length) + key;
  });
  const match = matchOf([...fixedHeaders, ...long, 'x'.repeat(16384)]);
  assert.equal(match.attributes.length, 200);
  assert.equal(match.unknown.length, 1);
});

const folder = new URL(
  '../../test-data/user-file-round-trip/',
  import.meta.url,
);
/** Decode one saved file as the import does: UTF-8, and a refusal of each other byte. */
const savedText = (name) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    readFileSync(new URL(name, folder)),
  );
const savedFile = (name) => readFile(savedText(name));
const roundTrip = category(
  'Round_Trip',
  field('Plain_Form', 'STRING'),
  field('Guarded_Form', 'STRING'),
  field('Locker', 'STRING'),
);
/** The attribute and the stored value of one case, by the group of the record. */
const caseOf = (id, value) => {
  if (id.startsWith('date-')) return [attribute('DATE'), value];
  if (id.startsWith('number-')) return [attribute('DOUBLE'), value];
  if (id.startsWith('text-phone')) return [attribute('PHONE'), value];
  if (id.startsWith('list-') && !id.startsWith('list-one-line'))
    return [list, value.split('\n')];
  // An export writes neither token, and an empty cell holds no value.
  if (/^(?:token-|empty)/.test(id)) return [text, undefined];
  return [text, value];
};
const invalidDate = invalid('holds a date as YYYY-MM-DD');
/**
 * Each plain cell of `every-form/` that a program changed. A cell with `assign` lost its guard, and
 * its new text is one that a person can type, so no rule can tell the two apart.
 */
const changedCells = {
  source: {},
  excel: {
    'id-21-digits': shortened,
    'text-leading-zeros': lostZeros('004521'),
    'text-16-digits': shortened,
    'text-exponent': shortened,
    'text-mar1': assign('1-Mar'),
    'text-sept2': assign('2-Sep'),
    'text-1-hyphen-2': assign('2-Jan'),
    'text-3-slash-4': assign('4-Mar'),
    'text-dollar': assign('$5 '),
    'date-2026-12-24': invalidDate,
    'date-2026-01-02': invalidDate,
    'number-3.10': keep,
    'number-16-digits': shortened,
    'formula-equals': assign('2'),
    'formula-plus': assign('1'),
  },
  libreoffice: {
    'id-21-digits': shortened,
    'text-leading-zeros': lostZeros('004521'),
    'text-16-digits': shortened,
    'text-short-number': assign('1230000000000000'),
    'text-exponent': assign('100000'),
    'number-3.10': keep,
    'formula-plus': assign('1'),
  },
  textImport: {
    'list-2-values': splitRow,
    'list-2-digit-values': splitRow,
    'list-50-values': splitRow,
    'list-value-with-comma': splitRow,
  },
};
const everyForm = {
  'every-form/source.csv': 'source',
  'every-form/excel-utf8.csv': 'excel',
  'every-form/excel-utf8-edited.csv': 'excel',
  'every-form/excel-text-import.csv': 'textImport',
  'every-form/excel-text-import-edited.csv': 'textImport',
  'every-form/libreoffice.csv': 'libreoffice',
  'every-form/libreoffice-edited.csv': 'libreoffice',
  'every-form/libreoffice-text-import.csv': 'source',
  'every-form/libreoffice-text-import-edited.csv': 'source',
  'every-form-quoted-guard/source.csv': 'source',
  'every-form-quoted-guard/excel-utf8.csv': 'excel',
  'every-form-quoted-guard/libreoffice.csv': 'libreoffice',
};
const source = new Map(
  savedFile('every-form/source.csv').map((cells) => [cells[0], cells]),
);

test('the saved files of both programs keep each guarded cell, and each changed plain cell has its answer', () => {
  for (const [name, program] of Object.entries(everyForm)) {
    const [headers, ...records] = savedFile(name);
    const { attributes } = matchOf(
      [...fixedHeaders, ...headers.slice(1)],
      'sync-changes',
      userEditColumns([roundTrip]),
    );
    assert.deepEqual(
      attributes.map(({ attribute }) => attribute.field.fieldName),
      ['Plain_Form', 'Guarded_Form'],
    );
    const changed = {};
    const pieces = [];
    for (const [id, plain, guarded] of records) {
      if (!source.has(id)) {
        pieces.push(id);
        continue;
      }
      const [, plainSource, guardedSource] = source.get(id);
      const [type, value] = caseOf(id, plainSource);
      const [, guardedValue] = caseOf(
        id,
        userEditUnguardCell(guardedSource, 'text'),
      );
      // The guarded cell is the last one. It is blank in each row that the text import split.
      const split = guarded === '' && id !== 'empty';
      const answer = (cell, stored) =>
        read(type, stored, userEditUnguardCell(cell, 'text'), split);
      assert.deepEqual(answer(guarded, guardedValue), keep, `${name} ${id}`);
      // The plain long text leaves no room for its guard, so an export never writes it.
      if (plain !== plainSource) changed[id] = answer(plain, value);
      else if (id !== 'long-16384')
        assert.deepEqual(answer(plain, value), keep, `${name} ${id}`);
    }
    assert.deepEqual(changed, {
      ...changedCells[program],
      ...(name.includes('-edited') ? { 'edited-row': assign('After') } : {}),
    });
    // Each later piece of a split row starts with a list value, so it names no user.
    assert.equal(pieces.length, program === 'textImport' ? 104 : 0);
    for (const piece of pieces)
      assert.equal(userEditUserIdAnswer(piece).code, 'user-id-malformed');
  }
  for (const cell of ['1.23457E+20', '1.23456789012346E+020'])
    assert.equal(userEditUserIdAnswer(cell).code, 'user-id-malformed');
});

test('the guard keeps each of the 882 texts, and covers each text that a program changed', () => {
  const [, ...texts] = savedFile('more-texts/source.csv');
  assert.equal(texts.length, 882);
  // The counts of `assign` name the limit: these texts lost their guard and look typed.
  for (const [name, counts] of [
    ['more-texts/source.csv', {}],
    ['more-texts/excel-utf8.csv', { zeros: 4, short: 46, assign: 325 }],
    ['more-texts/libreoffice.csv', { zeros: 4, short: 17, assign: 38 }],
  ]) {
    const [, ...saved] = savedFile(name);
    const found = {};
    for (const [index, [, value]] of texts.entries()) {
      const [, plain, guarded] = saved[index];
      const answer = (cell) =>
        read(text, value, userEditUnguardCell(cell, 'text'));
      assert.deepEqual(answer(guarded), keep, value);
      if (plain === value) continue;
      assert.equal(userEditGuardCell(value), `\t${value}`);
      const { answer: kind, reason = '' } = answer(plain);
      const label = reason.includes('zeros')
        ? 'zeros'
        : reason.includes('shortened')
          ? 'short'
          : kind;
      found[label] = (found[label] ?? 0) + 1;
    }
    assert.deepEqual(found, counts, name);
  }
});

/**
 * Each planted line that a program turned into the User ID of a new row, by its case name. For the
 * two files of `look-alikes/`, LibreOffice saved the source in US-ASCII, and Excel split that file.
 */
const plantedFiles = {
  // The column type Text runs no formula, and the column type General runs each one.
  'planted-lines/excel-text-import.csv':
    'line tab quote last-line name name-return unit',
  'planted-lines/excel-text-import-general.csv':
    'line tab quote equals plus at quote-equals cell-reference row-reference last-line name name-return unit',
  // The text delimiter ', with "Trim spaces" and "Evaluate formulas".
  'planted-lines/libreoffice-text-delimiter.csv':
    'line tab space apostrophes equals space-equals cell-reference row-reference last-line name name-return unit',
  'look-alikes/libreoffice-us-ascii-excel-text-import.csv':
    'control wide-letters roman-letters private-letters wide-hyphen private-hyphen hyphen-2010 hyphen-2011 hyphen-2012 hyphen-2013 hyphen-2014 hyphen-2015 hyphen-2022 hyphen-2023 hyphen-2024 hyphen-2027 hyphen-2043 quote-201c quote-201d quote-201e quote-201f quote-2033 quote-2036 quote-ff02 quote-f122 private-tab private-nul line-separator paragraph-separator private-line-feed private-return name unit',
  'look-alikes/libreoffice-us-ascii-excel-text-import-general.csv':
    'control wide-letters roman-letters private-letters wide-hyphen private-hyphen hyphen-2010 hyphen-2011 hyphen-2012 hyphen-2013 hyphen-2014 hyphen-2015 hyphen-2022 hyphen-2023 hyphen-2024 hyphen-2027 hyphen-2043 quote-201c quote-201d quote-201e quote-201f quote-2033 quote-2036 quote-ff02 quote-f122 private-tab private-nul wide-equals private-equals wide-plus private-plus wide-at private-at line-separator paragraph-separator private-line-feed private-return name unit',
};
/**
 * The cases that the guard leaves editable, by folder. They name no user. The last case of
 * `planted-lines/` has one line, and the cases of `look-alikes/` are ordinary text.
 */
const openCases = {
  'planted-lines': 'phone phone-hyphens one-line',
  'look-alikes': 'bullet dash curly-quotes minus-sign',
};

/** The saved user files. Each one has its own test below. */
const userFiles = [
  'cell-limits/source.csv',
  'cell-limits/excel-utf8.csv',
  'cell-limits/libreoffice.csv',
  'guard-as-a-space/source.csv',
  'guard-as-a-space/excel-ods.csv',
  'guard-as-a-space/libreoffice-ods-excel.csv',
  'line-feed-at-end/source.csv',
  'line-feed-at-end/excel-utf8.csv',
  'line-feed-at-end/libreoffice.csv',
  'look-alike-characters/source.csv',
  'look-alike-characters/libreoffice-us-ascii.csv',
  'lost-letters/source.csv',
  'lost-letters/excel-comma.csv',
  'lost-letters/excel-no-mark.csv',
  'lost-letters/libreoffice-windows-1252.csv',
  'signs-below-header/source.csv',
  'signs-below-header/excel-utf8.csv',
  'signs-below-header/libreoffice.csv',
  'signs-below-header/libreoffice-second-save.csv',
  'signs-in-every-line/source.csv',
  'signs-in-every-line/libreoffice.csv',
];

test('each other saved file reads as the record says', () => {
  const lockers = ['004521', '2026-12-24', '123456789012345678901'];
  const damaged = [lostZeros('004521'), keep, shortened];
  const kept = [keep, keep, keep];
  const lockerFiles = {
    'tab-below-header/source.csv': kept,
    'tab-below-header/excel-comma.csv': kept,
    'tab-below-header/excel-utf8.csv': kept,
    'tab-below-header/excel-utf8-second-save.csv': kept,
    'tab-below-header/libreoffice.csv': kept,
    'tab-below-header/libreoffice-second-save.csv': kept,
    // The split moved each value under a blank header, so the mapped cell is blank.
    'tab-below-header/libreoffice-separated-by.csv': kept,
    'tab-in-every-line/source.csv': kept,
    // A guard in the header line lets LibreOffice split each guarded cell.
    'tab-in-every-line/libreoffice.csv': damaged,
    'tab-in-every-line-quoted/source.csv': kept,
    'tab-in-every-line-quoted/excel-utf8.csv': kept,
    'tab-in-every-line-quoted/libreoffice.csv': kept,
    'tab-in-every-line-quoted/libreoffice-separated-by.csv': kept,
    'tab-in-every-line-quoted/libreoffice-second-save.csv': damaged,
  };
  for (const [name, expected] of Object.entries(lockerFiles)) {
    const [headers, ...records] = savedFile(name);
    const [locker] = matchOf(
      [...fixedHeaders, ...headers],
      'sync-changes',
      userEditColumns([roundTrip]),
    ).attributes;
    assert.equal(locker.attribute.field.fieldName, 'Locker', name);
    const cells = records.map(
      (record) => record[locker.index - fixedHeaders.length],
    );
    assert.deepEqual(
      cells.map((cell, index) =>
        read(text, lockers[index], userEditUnguardCell(cell, 'text')),
      ),
      expected,
      name,
    );
    assert.equal(
      cells.every((cell) => cell === ''),
      name === 'tab-below-header/libreoffice-separated-by.csv',
    );
  }
  const refusedFiles = {
    'every-form/excel-comma.csv': { name: 'TypeError' },
    'every-form/excel-comma-edited.csv': { name: 'TypeError' },
    'long-cell/source.csv': { code: 'cell-too-long' },
    'long-cell/excel-utf8.csv': { code: 'cell-too-long' },
    'long-cell/libreoffice.csv': { code: 'cell-too-long' },
  };
  for (const [name, error] of Object.entries(refusedFiles))
    assert.throws(() => savedFile(name), error, name);
  // A split at the spaces breaks each fixed header, so the header match refuses the file.
  const spaces = ['source', 'libreoffice'].map(
    (name) => `space-in-every-line/${name}.csv`,
  );
  for (const name of spaces)
    assert.match(refusalOf(savedFile(name)[0]), /is missing the User ID, /);
  assert.deepEqual(
    readdirSync(folder, { recursive: true })
      .filter((name) => name.endsWith('.csv'))
      .sort(),
    [
      ...Object.keys(everyForm),
      ...Object.keys(lockerFiles),
      ...Object.keys(refusedFiles),
      ...spaces,
      'more-texts/source.csv',
      'more-texts/excel-utf8.csv',
      'more-texts/libreoffice.csv',
      ...Object.keys(openCases).map((name) => `${name}/source.csv`),
      ...Object.keys(plantedFiles),
      ...userFiles,
    ].sort(),
  );
});

/** The answers of each row of a saved user file, beside the stored values of its users. */
const savedAnswers = (name, columns, stored) => {
  const [headers, ...records] = savedFile(name);
  const { attributes } = matchOf(headers, 'sync-changes', columns);
  return records.map((record, row) =>
    attributes.map(({ attribute, index }) =>
      userEditAttributeAnswer(
        userEditUnguardCell(record[index], 'text'),
        attribute,
        { School: stored[row] },
        false,
      ),
    ),
  );
};

test('LibreOffice splits a file at a sign in every line, so no header of an export holds one', async () => {
  const label = (name, displayName) => field(name, 'STRING', { displayName });
  const columns = userEditColumns([
    category(
      'School',
      label('Homeroom', 'Homeroom'),
      label('Guardian', 'Parent/Guardian'),
      label('Pickup', 'Pickup: gate'),
      label('Shirt', 'Shirt|Jacket'),
      label('Shoes', 'Shoes; boots'),
      label('Share', 'Share\\Folder'),
    ),
  ]);
  // Each row holds each of the five signs once, as the labels do.
  const ana = {
    Homeroom: 'Rivera',
    Guardian: 'Kim Lee',
    Pickup: 'Gate: north',
    Shirt: 'Small|Large',
    Shoes: 'Red; blue',
    Share: 'Home\\Ana',
  };
  const leo = {
    Homeroom: 'Patel',
    Guardian: 'Eva Diaz',
    Pickup: 'Gate: south',
    Shirt: 'Medium|Medium',
    Shoes: 'Black; grey',
    Share: 'Home\\Leo',
  };
  const answersOf = (name) => savedAnswers(name, columns, [ana, leo]);
  // The labels stand in the header of this source. The split damaged each row without a sign of it.
  assert.deepEqual(answersOf('signs-in-every-line/libreoffice.csv'), [
    [
      assign('Students'),
      keep,
      assign(' north'),
      assign('Large'),
      assign(' blue'),
      assign('Ana'),
    ],
    [
      assign('Staff'),
      keep,
      assign(' south'),
      assign('Medium'),
      assign(' grey'),
      assign('Leo'),
    ],
  ]);
  const rows = [
    await exportRow(
      columns,
      { School: ana },
      { userId: 'ID-1001', orgUnitPath: '/Students' },
    ),
    await exportRow(
      columns,
      { School: leo },
      {
        userId: 'ID-1002',
        name: 'Leo Diaz',
        primaryEmail: 'leo.diaz@example.org',
        orgUnitPath: '/Staff',
      },
    ),
  ];
  assert.equal(
    writeFile(columns, rows),
    savedText('signs-below-header/source.csv'),
  );
  const kept = Array(6).fill(keep);
  for (const name of userFiles.filter((file) => file.startsWith('signs-below')))
    assert.deepEqual(answersOf(name), [kept, kept], name);
});

test('LibreOffice drops a line feed at the end of a cell, so such a text leaves as read only', async () => {
  const notes = ['Blue\n', 'Blue\n\n', 'sept2\n', 'Blue\nRed', '\nBlue'];
  const cellsOf = (name) =>
    savedFile(`line-feed-at-end/${name}.csv`)
      .slice(1, 6)
      .map((cells) => userEditUnguardCell(cells[6], 'text'));
  for (const name of ['source', 'excel-utf8'])
    assert.deepEqual(cellsOf(name), notes, name);
  assert.deepEqual(cellsOf('libreoffice'), [
    'Blue',
    'Blue\n',
    'sept2',
    'Blue\nRed',
    '\nBlue',
  ]);
  assert.deepEqual(
    notes.map((note) => write(text, note)),
    ['[read only]', '[read only]', '[read only]', 'Blue\nRed', '\nBlue'],
  );
  // The last user has such a unit path. It stays editable, and the row keeps its checksum.
  const columns = userEditColumns([
    category('School', field('Note', 'STRING')),
  ]);
  for (const [name, path] of [
    ['source', '/Students\n'],
    ['excel-utf8', '/Students\n'],
    ['libreoffice', '/Students'],
  ]) {
    const [headers, ...records] = savedFile(`line-feed-at-end/${name}.csv`);
    const match = matchOf(headers, 'sync-changes', columns);
    const { checksum, ...cells } = importRow(match, records[5], columns);
    assert.equal(cells.orgUnitPath, path, name);
    assert.deepEqual(userEditOrgUnitAnswer(path, '/Students\n'), keep, name);
    assert.equal(await userEditRowChecksum(cells), checksum, name);
  }
});

test('Excel saves a long cell blank and LibreOffice breaks a long line, so both leave as read only', () => {
  const [source, excel, libreOffice] = [
    'source',
    'excel-utf8',
    'libreoffice',
  ].map((name) =>
    savedFile(`cell-limits/${name}.csv`)
      .slice(1)
      .map(([, cell, room]) => {
        assert.equal(room, 'Rivera', name);
        return cell;
      }),
  );
  const [bytes, moreBytes, line, longLine, oneLine] = source;
  assert.deepEqual(
    [bytes, moreBytes].map((cell) => new TextEncoder().encode(cell).length),
    [32768, 32769],
  );
  assert.deepEqual(excel, [bytes, '', line, longLine, oneLine]);
  const broken = `${longLine.slice(0, -1)}\nx`;
  assert.deepEqual(libreOffice, [bytes, moreBytes, line, broken, oneLine]);
  assert.deepEqual(
    source.map((cell) => write(text, cell)),
    [bytes, '[read only]', line, '[read only]', oneLine],
  );
});

test('Excel reads the guard tab of an .ods file as a space, and the unedited file changes nothing', async () => {
  const columns = userEditColumns([
    category(
      'School',
      field('Student_ID', 'STRING', { displayName: 'Student ID' }),
      field('Badge', 'STRING'),
      field('Clubs', 'STRING', { multiValued: true }),
      field('Phone', 'PHONE'),
      field('Birthday', 'DATE'),
      field('Account', 'INT64'),
      field('Balance', 'DOUBLE'),
      field('Note', 'STRING'),
    ),
  ]);
  const people = [
    [
      {
        userId: 'ID-1001',
        primaryEmail: 'ana.lee1@example.org',
        orgUnitPath: '/Students/Grade 9',
      },
      {
        Student_ID: '004521',
        Badge: 'ID-1234',
        Clubs: ['Team 7', 'Art'],
        Phone: '+1 555 0100',
        Birthday: '2010-04-02',
        Account: 123456789012,
        Balance: -3.1,
        Note: ' =NOW()',
      },
    ],
    [
      {
        userId: 'ID-1002',
        name: 'Leo Diaz',
        primaryEmail: 'leo.diaz@example.org',
        orgUnitPath: '/Staff',
      },
      {
        Student_ID: 'MAR1',
        Badge: 'TRUE',
        Clubs: ['Chess', 'Robotics'],
        Phone: '(555) 0101',
        Account: 9,
        Balance: 0.5,
        Note: '=1+1',
      },
    ],
    [
      {
        userId: 'ID-1003',
        name: 'Mia Chen',
        primaryEmail: 'mia.chen@example.org',
        orgUnitPath: '/Staff',
      },
      {
        Student_ID: 'A\t1',
        Badge: 'Blue ',
        Clubs: ['Eva  Diaz', ' Kim Lee'],
        Note: ' North',
      },
    ],
  ];
  const rows = await Promise.all(
    people.map(([user, School]) => exportRow(columns, { School }, user)),
  );
  assert.equal(
    writeFile(columns, rows),
    savedText('guard-as-a-space/source.csv'),
  );
  // The named limit is the third user. Excel also reads the tab of a value as a space. It drops
  // more spaces when LibreOffice wrote the .ods file.
  const kept = Array(8).fill(keep);
  for (const [name, limits] of [
    ['excel-ods', [assign('A 1'), ...kept.slice(1)]],
    [
      'libreoffice-ods-excel',
      [
        assign('A 1'),
        assign('Blue'),
        assign('Eva Diaz', 'Kim Lee'),
        ...kept.slice(3),
      ],
    ],
  ]) {
    const [headers, ...records] = savedFile(`guard-as-a-space/${name}.csv`);
    assert.equal(records.flat().includes(' 004521'), true);
    const match = matchOf(headers, 'sync-changes', columns);
    for (const [row, record] of records.entries()) {
      const [user, School] = people[row];
      const cells = importRow(match, record, columns);
      assert.deepEqual(
        match.attributes.map(({ attribute }, position) =>
          userEditAttributeAnswer(
            cells.attributes[position][1],
            attribute,
            { School },
            false,
          ),
        ),
        row < 2 ? kept : limits,
        `${name} ${user.userId}`,
      );
      assert.deepEqual(
        userEditOrgUnitAnswer(cells.orgUnitPath, user.orgUnitPath),
        keep,
      );
      assert.equal(
        (await userEditRowChecksum(cells)) === cells.checksum,
        row < 2,
      );
    }
  }
});

test('Excel and LibreOffice change letters, and the import refuses each such cell', () => {
  const columns = userEditColumns([
    category(
      'School',
      field('Guardian', 'STRING'),
      field('Clubs', 'STRING', { multiValued: true }),
    ),
  ]);
  const stored = [
    {
      Guardian: 'Nguy\u1ec5n Th\u1ecb Lan',
      Clubs: ['Chess', 'Robotics \u{1F916}'],
    },
    { Guardian: 'Wa\u0142\u0119sa', Clubs: ['Art'] },
    { Guardian: 'Y\u0131ld\u0131z', Clubs: ['Chess'] },
    { Guardian: 'Kim Lee', Clubs: ['Chess'] },
  ];
  assert.deepEqual(
    savedAnswers('lost-letters/source.csv', columns, stored),
    stored.map(() => [keep, keep]),
  );
  // The first two files hold ? for a letter. They are plain ASCII, so the reader accepts them. For
  // the third one, Excel opened the source without its byte order mark and saved it as CSV UTF-8.
  for (const name of [
    'excel-comma',
    'libreoffice-windows-1252',
    'excel-no-mark',
  ])
    assert.deepEqual(
      savedAnswers(`lost-letters/${name}.csv`, columns, stored),
      [
        [changedLetters, changedLetters],
        [changedLetters, keep],
        [changedLetters, keep],
        [keep, keep],
      ],
      name,
    );
});

test('each planted line that named a user in a saved file leaves as read only', () => {
  const nameOf = ([userId]) => userId.slice('ID-'.length);
  const rowsOf = (folder) => savedFile(`${folder}/source.csv`).slice(1);
  for (const [name, expected] of Object.entries(plantedFiles)) {
    const rows = rowsOf(name.split('/')[0]);
    const [, ...records] = savedFile(name);
    const named = [];
    let owner = 0;
    for (const [cell] of records)
      if (cell === rows[owner]?.[0]) owner += 1;
      else if (
        userEditUserIdAnswer(userEditUnguardCell(cell, 'user-id')).answer ===
        'user'
      )
        named.push(nameOf(rows[owner - 1]));
    assert.equal(owner, rows.length);
    assert.equal(named.join(' '), expected, name);
  }
  // The guard also closes the lines that only another program or another column order opens.
  for (const [folder, expected] of Object.entries(openCases)) {
    const open = rowsOf(folder).filter((cells) =>
      cells.every(
        (cell) =>
          userEditGuardCell(userEditUnguardCell(cell, 'text')) !==
          '[read only]',
      ),
    );
    assert.equal(open.map(nameOf).join(' '), expected, folder);
  }
});

/** Each character that LibreOffice writes as another ASCII character in US-ASCII. */
const [lookAlikes, asciiCells] = ['source', 'libreoffice-us-ascii'].map(
  (name) => savedFile(`look-alike-characters/${name}.csv`).slice(1),
);
const asciiOf = new Map(
  lookAlikes.map(([, cell], index) => [cell[1], asciiCells[index][1][1]]),
);
/** A file as LibreOffice saves it in US-ASCII: it changes the characters, and then it quotes the cells. */
const inUsAscii = (content) =>
  readFile(content)
    .map((cells) =>
      csvRecordText(
        cells.map((cell) =>
          cell.replace(/\P{ASCII}/gu, (character) =>
            // U+F100 becomes a NUL, and Excel drops it.
            character === '\uf100' ? '' : (asciiOf.get(character) ?? '?'),
          ),
        ),
      ),
    )
    .join('');

test('a planted line with a look-alike character at any place leaves as read only', () => {
  const formsOf = (ascii) =>
    [...asciiOf].filter(([, to]) => to === ascii).map(([from]) => from);
  let count = 0;
  for (const cell of [
    ...['Art\nID-5', 'Art\rID-5', 'Art\nid-5', 'Art\n\t"\' ID-5'],
    ...['Art\nx,ID-5', 'Art\n=A2', 'Art\n+A2', 'Art\n@A2'],
  ])
    for (const [index, ascii] of [...cell].entries())
      for (const form of formsOf(ascii)) {
        const planted = cell.slice(0, index) + form + cell.slice(index + 1);
        const name = JSON.stringify(planted);
        assert.equal(userEditGuardCell(planted), '[read only]', name);
        count += 1;
      }
  assert.deepEqual(
    lookAlikes.map(([id]) => id),
    asciiCells.map(([id]) => id),
  );
  assert.equal(asciiOf.size, 251);
  assert.ok(count > 200, String(count));
  // Both forms of a cell count. A wide comma ends the signed number in the second form only.
  assert.equal(userEditGuardCell('Art\n+1\uff0cA2'), '[read only]');
  assert.equal(userEditGuardCell('Art\n+1,Art'), '\tArt\n+1,Art');
  // An ordinary later line stays editable. LibreOffice writes the bullet and the dash as a hyphen.
  for (const line of [
    '\u2022 Art',
    '\u2013 Art',
    '\u201cArt\u201d',
    '\uff29\uff24',
  ])
    assert.equal(write(list, ['Chess', line]), `Chess\n${line}`);
  // A value with one line stays editable too, as it does in ASCII.
  for (const line of ['\uff29\uff24\u20105', '\uff1dA2', '\u2160\u216e-5'])
    assert.equal(write(list, [line, 'Chess']), `${line}\nChess`);
});

/**
 * The text import of Excel: each line is one row, and each row ends at the last filled column of the
 * file. A quote opens a cell at its start only, and the text after the closing quote joins the cell.
 */
const textImport = (content) => {
  const rows = content
    .split(/\r\n?|\n/)
    .slice(0, -1)
    .map((line) => {
      const cells = [];
      for (let index = 0; index <= line.length; index += 1) {
        const [taken, quoted = '', rest] =
          /^(?:"((?:[^"]|"")*)"?)?([^,]*)/.exec(line.slice(index));
        cells.push(quoted.replaceAll('""', '"') + rest);
        index += taken.length;
      }
      return cells;
    });
  const width = Math.max(
    ...rows.map((cells) => cells.findLastIndex((cell) => cell !== '') + 1),
  );
  return rows.map((cells) =>
    Array.from({ length: width }, (_, index) => cells[index] ?? ''),
  );
};

test('a user file that the text import split never cuts a list without a refusal', async () => {
  for (const folder of ['every-form', 'planted-lines'])
    assert.deepEqual(
      textImport(savedText(`${folder}/source.csv`).slice(1)),
      savedFile(`${folder}/excel-text-import.csv`),
    );
  // The same split of a file in US-ASCII. Excel drops the NUL.
  assert.deepEqual(
    textImport(inUsAscii(savedText('look-alikes/source.csv'))),
    savedFile('look-alikes/libreoffice-us-ascii-excel-text-import.csv'),
  );
  const schemas = {
    Student_Data: { Student_ID: '004521', Clubs: ['Chess', 'Art'], Grade: 9 },
  };
  const answersOf = async (columns, mode) => {
    const row = await exportRow(columns, schemas);
    const saved = textImport(writeFile(columns, [row]).slice(1));
    const [headers, first, second] = readFile(
      saved.map(csvRecordText).join(''),
    );
    const match = matchOf(headers, mode);
    const cells = importRow(match, first);
    assert.equal(userEditUserIdAnswer(cells.userId).answer, 'user');
    assert.equal(
      userEditUserIdAnswer(importRow(match, second).userId).code,
      'user-id-malformed',
    );
    return match.attributes.map(({ attribute }, position) =>
      userEditAttributeAnswer(
        cells.attributes[position][1],
        attribute,
        schemas,
        cells.checksum === '',
      ),
    );
  };
  assert.deepEqual(await answersOf(studentColumns), [keep, splitRow, keep]);
  // The named limit: without a Checksum column after the list, a file has no sign of the split.
  const [userId, ...others] = studentColumns;
  const checksum = others.pop();
  for (const [columns, mode] of [
    [[userId, ...others], 'sync-all-rows'],
    [[userId, checksum, ...others], 'sync-changes'],
  ])
    assert.deepEqual(await answersOf(columns, mode), [
      keep,
      assign('Chess'),
      keep,
    ]);
});

/** A seeded generator, so each run builds the same values. */
const seeded = (state) => () => {
  state = (state + 0x6d2b79f5) | 0;
  let next = Math.imul(state ^ (state >>> 15), 1 | state);
  next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
  return ((next ^ (next >>> 14)) >>> 0) / 2 ** 32;
};
/**
 * Whether a cell can name a user. In the column type General, Excel runs a formula, and each
 * formula with a function or a reference can give the User ID of another row. Both programs drop a
 * NUL.
 */
const namesUser = (cell) => {
  const read = cell.replaceAll('\0', '');
  return (
    /^[=+@-].*[\p{L}:]/u.test(read) ||
    userEditUserIdAnswer(userEditUnguardCell(read, 'user-id')).answer === 'user'
  );
};

test('the reader returns each cell of the writer, also when a space took the place of the guard', () => {
  const random = seeded(20261225);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const parts = [
    ...[' ', ' ', '\t', '\n', '=', '+', '-', '@', '#', '.', 'E+15'],
    ...['1', '004521', 'ID-', 'true', 'North'],
  ];
  let guarded = 0;
  for (let round = 0; round < 10000; round += 1) {
    const length = pick([1, 2, 3, 4]);
    const cell = Array.from({ length }, () => pick(parts)).join('');
    for (const kind of ['text', 'number', 'user-id', 'checksum']) {
      const written = userEditGuardCell(cell, kind);
      if (written === '[read only]') continue;
      const name = JSON.stringify([cell, kind]);
      assert.equal(userEditUnguardCell(written, kind), cell, name);
      if (written === cell) continue;
      guarded += 1;
      assert.equal(userEditUnguardCell(` ${cell}`, kind), cell, name);
    }
  }
  assert.ok(guarded > 10000, String(guarded));
});

test('a split of an export with hostile values never names another user', async () => {
  const random = seeded(20261224);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const parts = [
    ...['ID-5', 'id-5', '=A2', '=2:2', '+A2', '@A2', '-A2', ',,,,SUSPENDED,,'],
    ...['\0', 'I\0D-5', 'I\uf100D-5'],
    // LibreOffice writes these as ASCII in an older character set.
    ...['\uff29\uff24\u20105', 'ID\uff0d5', '\uff1dA2', '\u2028', '\uf10d'],
    ...['\u201c', '\uf109', '\uff0c'],
    ...['\n', '\n', '\n', '\r', '\t', ' ', '\u00a0', '"', "'", ',', 'Chess'],
    ...['1.aB3-dE5_gH7-jK9_mN1pQr', '[clear]', '+1 555 0100', '004521'],
  ];
  const hostile = () =>
    Array.from({ length: pick([1, 2, 3, 4, 5]) }, () => pick(parts)).join('');
  const types = Object.entries(storedValues);
  const columns = userEditColumns([
    category(
      'Data',
      ...types.map(([type]) => field(`One_${type}`, type)),
      ...types.map(([type]) =>
        field(`Many_${type}`, type, { multiValued: true }),
      ),
    ),
  ]);
  let planted = 0;
  let disguised = 0;
  let pieces = 0;
  for (let round = 0; round < 1000; round += 1) {
    // A one-line value stays editable, and a split can move it to another column. So each second
    // round gives each cell a harmless first line, and then no column may name a user.
    const harmless = round % 2 === 1;
    const below = (value) => (harmless ? `Art\n${value}` : value);
    const value = (values) => (random() < 0.3 ? pick(values) : hostile());
    const Data = Object.fromEntries([
      ...types.map(([type, values]) => [`One_${type}`, below(value(values))]),
      ...types.map(([type, values]) => [
        `Many_${type}`,
        [
          ...(harmless ? ['Art'] : []),
          ...Array.from({ length: pick([1, 2, 3, 4]) }, () => value(values)),
        ],
      ]),
    ]);
    const user = {
      name: below(hostile()),
      orgUnitPath: `/${below(hostile())}`,
    };
    const row = await exportRow(columns, { Data }, user);
    // With and without the Checksum column, which stands last.
    for (const width of [columns.length, columns.length - 1]) {
      const file = writeFile(columns.slice(0, width), [row.slice(0, width)]);
      // As it is, and after a save of LibreOffice in US-ASCII.
      for (const saved of [file.slice(1), inUsAscii(file.slice(1))]) {
        const [, , ...later] = textImport(saved);
        pieces += later.length;
        const named = later
          .flatMap((cells) => (harmless ? cells : cells.slice(0, 1)))
          .filter(namesUser);
        assert.deepEqual(named, [], JSON.stringify([user, Data]));
      }
    }
    // The same values without the guard name users, so this test can fail.
    const plain = csvRecordText(['', user.name, Data.Many_STRING.join('\n')]);
    const namedIn = (content) =>
      textImport(content)
        .slice(1)
        .filter(([cell]) => namesUser(cell)).length;
    planted += namedIn(plain);
    disguised += namedIn(inUsAscii(plain)) - namedIn(plain);
  }
  assert.ok(planted > 400 && pieces > 4000, `${planted} ${pieces}`);
  assert.ok(disguised > 200, String(disguised));
});
