import assert from 'node:assert/strict';
import test from 'node:test';
import {
  USER_ADMIN_ROLE_LABELS,
  USER_EDIT_LINE_MAX_BYTES,
  USER_EXPORT_USER_LIMIT,
  USER_REPORT_COLUMN_LIMIT,
  USER_REPORT_FIELD_IDS,
  USER_REPORT_FIELD_LABELS,
  USER_STATUS_LABELS,
  USER_TWO_STEP_LABELS,
  userEditHeaders,
  userEditRowWithinLimit,
  userExportFileName,
  userExportJobOptionsSchema,
  userExportReceiptSchema,
  userExportRequestSchema,
  userReportCellText,
  userReportHeaders,
} from './user-export.ts';
import { csvRecordText, csvTextBytes } from './csv.ts';
import { DEVICE_IMPORT_ROW_LIMIT } from './device-import.ts';
import {
  excelRecord,
  libreOfficeRecord,
  savedFile,
  savedText,
} from './spreadsheet.fixture.mjs';
import {
  matchUserEditHeaders,
  userEditColumns,
  userEditGuardCell,
} from './user-edit-template.ts';
import { userRowSchema, userSortFieldSchema } from './users.ts';

const refuses = (schema, value, message) =>
  assert.equal(schema.safeParse(value).success, false, message);

const edit = {
  gridId: 'users',
  tabId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
  purpose: 'edit',
  sort: { field: 'fullName', direction: 'asc' },
  columns: [],
};
/** The eight visible columns of state 07. */
const report = {
  ...edit,
  purpose: 'report',
  columns: [
    'fullName',
    'primaryEmail',
    'orgUnitPath',
    'status',
    'lastLoginTime',
    'twoStep',
    'attr:Student_Data.Grade_Level',
    'attr:Student_Data.Homeroom',
  ],
};
const attributes = (length) =>
  Array.from({ length }, (_, index) => `attr:Student_Data.Field_${index}`);

test('the export request takes an edit export and a report', () => {
  assert.deepEqual(userExportRequestSchema.parse(edit), edit);
  assert.deepEqual(userExportRequestSchema.parse(report), report);
  for (const field of userSortFieldSchema.options)
    assert.equal(
      userExportRequestSchema.safeParse({
        ...edit,
        sort: { field, direction: 'desc' },
      }).success,
      true,
      `${field} sorts an export.`,
    );
  // The grid has no server sort for these two columns.
  for (const field of ['twoStep', 'adminRole'])
    refuses(userExportRequestSchema, {
      ...edit,
      sort: { field, direction: 'asc' },
    });
  refuses(userExportRequestSchema, {
    ...edit,
    sort: { field: 'fullName', direction: 'up' },
  });
  refuses(userExportRequestSchema, { ...edit, gridId: 'devices' });
  refuses(userExportRequestSchema, { ...edit, tabId: 'tab-1' });
  refuses(userExportRequestSchema, { ...edit, purpose: 'archive' });
  for (const key of Object.keys(edit)) {
    const { [key]: _, ...rest } = edit;
    refuses(userExportRequestSchema, rest, `${key} is required.`);
  }
});

test('the export request refuses a format, a schedule, and each unknown key', () => {
  for (const request of [edit, report]) {
    refuses(userExportRequestSchema, { ...request, format: 'csv' });
    refuses(userExportRequestSchema, {
      ...request,
      schedule: {
        frequency: 'daily',
        runTime: '09:00',
        startDate: '2026-12-01',
      },
    });
    refuses(userExportRequestSchema, { ...request, extra: true });
    refuses(userExportRequestSchema, {
      ...request,
      sort: { ...request.sort, extra: true },
    });
  }
});

test('a report names 1 to 110 columns, and an edit export names none', () => {
  const all = [...USER_REPORT_FIELD_IDS, ...attributes(100)];
  assert.equal(all.length, 110);
  assert.equal(USER_REPORT_COLUMN_LIMIT, 110);
  assert.equal(
    userExportRequestSchema.safeParse({ ...report, columns: all }).success,
    true,
  );
  refuses(userExportRequestSchema, {
    ...report,
    columns: [...USER_REPORT_FIELD_IDS, ...attributes(101)],
  });
  assert.equal(
    userExportRequestSchema.safeParse({ ...report, columns: ['title'] })
      .success,
    true,
  );
  refuses(userExportRequestSchema, { ...report, columns: [] });
  refuses(userExportRequestSchema, { ...edit, columns: ['fullName'] });
});

test('a column occurs once', () => {
  for (const column of ['status', 'attr:Student_Data.Homeroom'])
    refuses(
      userExportRequestSchema,
      { ...report, columns: ['fullName', column, column] },
      `${column} occurs twice.`,
    );
  // The key of an attribute has an exact letter case.
  assert.equal(
    userExportRequestSchema.safeParse({
      ...report,
      columns: ['attr:Student_Data.Homeroom', 'attr:Student_Data.HOMEROOM'],
    }).success,
    true,
  );
});

test('an unknown column is refused', () => {
  for (const column of [
    'aliases',
    'userId',
    'twostep',
    'Student_Data.Homeroom',
    'attr:Student_Data',
    'attr:Student_Data.Home.Room',
    '__proto__',
    '',
    null,
  ])
    refuses(
      userExportRequestSchema,
      { ...report, columns: [column] },
      `${column} is no column.`,
    );
});

const field = (fieldName, displayName = fieldName) => ({
  fieldId: `fld-${fieldName}`,
  fieldName,
  displayName,
  fieldType: 'STRING',
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 1,
});
const category = (schemaName, displayName, ...fields) => ({
  schemaId: `sch-${schemaName}`,
  schemaName,
  displayName,
  etag: 'etag-1',
  fields,
  holders: 1,
  readAt: null,
});
/** Two attributes have the label `Homeroom`, and one has the label of a static column. */
const categories = [
  category(
    'Student_Data',
    'Student data',
    field('Grade_Level', 'Grade level'),
    field('Homeroom'),
  ),
  category('Bus', 'Bus', field('Room', 'Homeroom'), field('Status')),
];
const editJob = { purpose: 'edit', columns: [], categories };
const reportJob = { purpose: 'report', columns: report.columns, categories };

test('the job options hold the purpose, the columns, and the categories alone', () => {
  for (const options of [editJob, reportJob, { ...editJob, categories: [] }])
    assert.deepEqual(userExportJobOptionsSchema.parse(options), options);
  for (const options of [editJob, reportJob])
    for (const key of Object.keys(options)) {
      const { [key]: _, ...rest } = options;
      refuses(userExportJobOptionsSchema, rest, `${key} is required.`);
      refuses(
        userExportJobOptionsSchema,
        { ...options, [`${key}s`]: options[key] },
        `${key}s is no option.`,
      );
    }
  refuses(userExportJobOptionsSchema, { ...editJob, sort: edit.sort });
  refuses(userExportJobOptionsSchema, { ...editJob, columns: ['fullName'] });
  refuses(userExportJobOptionsSchema, { ...reportJob, columns: [] });
});

test('the job options of a report hold at most 110 columns, each one once', () => {
  const names = attributes(101).map((key) => key.split('.')[1]);
  const wide = [
    category(
      'Student_Data',
      'Student data',
      ...names.slice(0, 100).map((name) => field(name)),
    ),
    category('Other', 'Other', field('Field_100')),
  ];
  const columns = [...USER_REPORT_FIELD_IDS, ...attributes(100)];
  const job = { ...reportJob, categories: wide };
  assert.equal(
    userExportJobOptionsSchema.safeParse({ ...job, columns }).success,
    true,
  );
  refuses(userExportJobOptionsSchema, {
    ...job,
    columns: [...columns, 'attr:Other.Field_100'],
  });
  for (const column of ['fullName', 'attr:Student_Data.Field_1'])
    refuses(userExportJobOptionsSchema, { ...job, columns: [column, column] });
});

test('each attribute column of the job options names an attribute of the categories', () => {
  for (const column of [
    'attr:Student_Data.Room',
    'attr:Student_Data.homeroom',
    'attr:Unknown.Homeroom',
    'attr:__proto__.constructor',
  ])
    refuses(
      userExportJobOptionsSchema,
      { ...reportJob, columns: ['fullName', column] },
      `${column} names no attribute.`,
    );
  refuses(userExportJobOptionsSchema, { ...reportJob, categories: [] });
  // A malformed name is a refusal of the options too, and no error of its own.
  for (const schemaName of ['Student.Data', ''])
    refuses(userExportJobOptionsSchema, {
      ...reportJob,
      categories: [...categories, { ...categories[0], schemaName }],
    });
});

test('a report header has the label of the grid, and a repeated name adds its category', () => {
  assert.deepEqual(userReportHeaders(reportJob), [
    'Name',
    'Primary\u00a0email',
    'Organization\u00a0unit',
    'Status',
    'Last\u00a0sign-in',
    '2-step\u00a0verification',
    'Grade\u00a0level',
    // The other attribute with this name is no column of the report.
    'Homeroom\u00a0·\u00a0Student\u00a0data',
  ]);
  // The grid compares the names of attributes only.
  assert.deepEqual(
    userReportHeaders({
      columns: [
        'attr:Bus.Status',
        'status',
        'attr:Bus.Room',
        'attr:Student_Data.Homeroom',
      ],
      categories,
    }),
    [
      'Status',
      'Status',
      'Homeroom\u00a0·\u00a0Bus',
      'Homeroom\u00a0·\u00a0Student\u00a0data',
    ],
  );
});

test('a report header takes no guard, so an unsafe label leaves as its key', () => {
  const header = (displayName) =>
    userReportHeaders({
      columns: ['attr:Family.Contact'],
      categories: [category('Family', 'Family', field('Contact', displayName))],
    })[0];
  for (const label of ['=1+1', '+1', '-1', '@a', '#N/A', '\tTab', '\rLine'])
    assert.equal(header(label), '[Family.Contact]', JSON.stringify(label));
  for (const sign of ['\t', ';', ':', '|', '\\', '/', '\n', '\r'])
    assert.equal(header(`a${sign}b`), '[Family.Contact]', JSON.stringify(sign));
  // A program drops the first character of these labels.
  for (const label of ['\0=1+1', '\u0001=1+1'])
    assert.equal(header(label), '[Family.Contact]', JSON.stringify(label));
  // Excel reads a first header with this start as a directive, and it then splits at the guards.
  for (const label of [
    'sep=~',
    'Sep = Student ID',
    ' SEP=,',
    's e p=x',
    '  s  e  p  =x',
  ])
    assert.equal(header(label), '[Family.Contact]', JSON.stringify(label));
  for (const label of ['Sept', 'separator', 'Step=1'])
    assert.equal(header(label), label);
  for (const label of ['2-step', '004521', 'TRUE'])
    assert.equal(header(label), label);
  // Each space of a safe label leaves as a no-break space.
  for (const [label, text] of [
    ['x sep=y', 'x\u00a0sep=y'],
    ['Room 12', 'Room\u00a012'],
    ['Lee, Ana', 'Lee,\u00a0Ana'],
    [' =1+1', '\u00a0=1+1'],
  ])
    assert.equal(header(label), text);
  assert.deepEqual(
    userReportHeaders({ columns: USER_REPORT_FIELD_IDS, categories: [] }),
    [
      'Name',
      'Primary\u00a0email',
      'Organization\u00a0unit',
      'Status',
      'Admin\u00a0role',
      'Last\u00a0sign-in',
      '2-step\u00a0verification',
      'Created',
      'Department',
      'Title',
    ],
  );
  // A repeated name adds its category, so the name of the category counts too.
  assert.deepEqual(
    userReportHeaders({
      columns: ['attr:Family.Contact', 'attr:Bus.Contact'],
      categories: [
        category('Family', 'Parent/Guardian', field('Contact')),
        category('Bus', 'Bus', field('Contact')),
      ],
    }),
    ['[Family.Contact]', 'Contact\u00a0·\u00a0Bus'],
  );
});

/** The headers of both files, for the first attributes of one category. */
const bothHeaders = {
  edit: (attributes) => userEditHeaders([attributes]),
  report: (attributes, count) =>
    userReportHeaders({
      columns: [
        ...USER_REPORT_FIELD_IDS,
        ...attributes.fields
          .slice(0, count)
          .map(({ fieldName }) => `attr:${attributes.schemaName}.${fieldName}`),
      ],
      categories: [attributes],
    }),
};
/** The names of so many attributes, each with an equal length. */
const fieldNames = (count, end = '') =>
  Array.from({ length: count }, (_, index) => `F${100 + index}${end}`);

test('a header line of 32,758 units keeps each label, and one unit more takes the longest label alone', () => {
  for (const [file, count] of [
    ['edit', 80],
    ['report', 82],
  ]) {
    // Each quote counts twice in the file. `F105` has the longest label, and the last label has `rest` letters.
    const headersOf = (rest) =>
      bothHeaders[file](
        category(
          'S',
          'S',
          ...fieldNames(count).map((name) =>
            field(name, `${name}${'"'.repeat(name === 'F105' ? 196 : 195)}`),
          ),
          field('Last', 'x'.repeat(rest)),
        ),
      );
    const units = (rest) => csvRecordText(headersOf(rest)).length - 2;
    const rest = 32_759 - units(1);
    assert.equal(units(rest), 32_758, file);
    const whole = headersOf(rest);
    assert.equal(whole.includes('[S.F105]'), false);
    const longest = whole.findIndex((header) => header.startsWith('F105'));
    assert.deepEqual(
      headersOf(rest + 1),
      whole
        .map((header) => header.replace(/^x/, 'xx'))
        .with(longest, '[S.F105]'),
    );
  }
});

test('the longest label in the file leaves first, by its units and by its bytes', () => {
  const quotes = (count) => '"'.repeat(count);
  const letters = (count) => '学'.repeat(count);
  for (const [file, first, second, names, end] of [
    // The file holds each quote twice, so `B` is longer than the 200 letters of `A`.
    ['edit', 'x'.repeat(200), quotes(190), fieldNames(94), quotes(163)],
    ['report', 'x'.repeat(200), quotes(190), fieldNames(97), quotes(163)],
    // This line is too long by its bytes alone. `B` has more bytes than the quotes of `A`.
    [
      'edit',
      quotes(190),
      letters(200),
      fieldNames(96, 'k'.repeat(90)),
      letters(190),
    ],
  ]) {
    const headers = bothHeaders[file](
      category(
        'S',
        'S',
        field('A', first),
        field('B', second),
        ...names.map((name) => field(name, `${name.slice(0, 4)}${end}`)),
      ),
    );
    const keys = headers.filter((header) => header.startsWith('[S.'));
    assert.deepEqual(keys, ['[S.B]'], `${file}, ${names.length} more labels`);
  }
});

test('a header line above 65,534 bytes takes its longest labels too', () => {
  // `学` has three bytes, so both lines reach the bytes before the units. A report adds the name of the
  // category to an equal label.
  const letters = '学'.repeat(200);
  const labels = category(
    'S',
    letters,
    ...fieldNames(100, 'x'.repeat(60)).map((name) => field(name, letters)),
  );
  for (const [file, headersOf] of Object.entries(bothHeaders)) {
    const text = csvRecordText(headersOf(labels, 60)).slice(0, -2);
    assert.ok(text.length < 32_758, `${file}: ${text.length} units`);
    // One more label has 600 bytes in the edit file, and 1,206 bytes in a report.
    const bytes = csvTextBytes(text);
    assert.ok(bytes <= 65_534 && bytes > 64_300, `${file}: ${bytes} bytes`);
  }
});

test('with keys that fill the line alone, each label leaves, and the import reads each key', () => {
  // Each quote counts twice, so the labels fill the line too. Each key is longer than its label.
  const names = fieldNames(100, 'k'.repeat(196));
  const long = category(
    'S'.repeat(200),
    'S',
    ...names.map((name, index) =>
      field(name, `${100 + index}${'"'.repeat(165)}`),
    ),
  );
  const keys = names.map((name) => `[${long.schemaName}.${name}]`);
  assert.deepEqual(bothHeaders.report(long), [
    ...userReportHeaders({ columns: USER_REPORT_FIELD_IDS, categories: [] }),
    ...keys,
  ]);
  const headers = bothHeaders.edit(long);
  const fixed = userEditHeaders([]);
  assert.deepEqual(headers, [...fixed.slice(0, -1), ...keys, 'Checksum']);
  const { ok, match } = matchUserEditHeaders(headers, userEditColumns([long]));
  assert.equal(ok, true);
  assert.deepEqual(match.warnings, []);
  assert.deepEqual(
    match.attributes.map(({ key, attribute }) => [key, attribute.field]),
    long.fields.map((entry) => [
      `${long.schemaName}.${entry.fieldName}`,
      entry,
    ]),
  );
});

/** The columns of an edit file with the attributes `A`, `B`, and `C`. */
const limitColumns = userEditColumns([
  category('S', 'S', field('A'), field('B'), field('C')),
]);
const limitRow = (name, ...values) => [
  'ID-1',
  name,
  'ana.lee@example.org',
  'ACTIVE',
  '',
  '/Students',
  ...values,
  `1.${'x'.repeat(22)}`,
];
/** The bytes of a row in the file, with its guards and without its record end. */
const rowBytes = (cells, record = csvRecordText) =>
  csvTextBytes(
    record(
      cells.map((cell, index) =>
        userEditGuardCell(cell, limitColumns[index].kind),
      ),
    ),
  ) - 2;
const limited = (cells) => userEditRowWithinLimit(limitColumns, cells, 'edit');

test('a line of 65,534 bytes stays whole, and one byte more takes the longest attribute cell', () => {
  assert.equal(USER_EDIT_LINE_MAX_BYTES, 65_534);
  // The model of each program gives the bytes of the files that it saved.
  const saved = [
    ...['every-form', 'more-texts', 'signs-below-header', 'line-feed-at-end'],
  ];
  for (const name of saved)
    for (const [file, record] of [
      ['excel-utf8', excelRecord],
      ['libreoffice', libreOfficeRecord],
    ])
      assert.equal(
        savedFile(`${name}/${file}.csv`).map(record).join(''),
        savedText(`${name}/${file}.csv`).slice(1),
        `${name} ${file}`,
      );
  // The quotes around a guard and around a `;` count, and a cell has one pair at most. A separator in
  // quotes, a doubled quote, and a letter of three bytes count too.
  const values = ['Room 12', 'Lee, "Ana" 2', `Mon; ${'\u5b66'.repeat(9_000)}`];
  /** A name of so many bytes, in letters of three bytes. So the line stays far below the units. */
  const name = (bytes) =>
    `${'\u5b66'.repeat(Math.floor(bytes / 3))}${'n'.repeat(bytes % 3)}`;
  const space = 65_534 - rowBytes(limitRow('', ...values));
  const whole = limitRow(name(space), ...values);
  assert.equal(rowBytes(whole), 65_534);
  assert.deepEqual(limited(whole), whole);
  // A save adds no byte. Excel drops the quotes around the `;`, and LibreOffice those of the guard too.
  assert.equal(rowBytes(whole, excelRecord), 65_532);
  assert.equal(rowBytes(whole, libreOfficeRecord), 65_530);
  const long = limitRow(name(space + 1), ...values);
  assert.deepEqual(
    limited(long),
    limitRow(name(space + 1), 'Room 12', 'Lee, "Ana" 2', '[read only]'),
  );
});

test('a line of 32,758 units stays whole, and one unit more takes the longest attribute cell', () => {
  // An emoji has two units and four bytes, and `\u0436` has one unit and two bytes.
  const values = [
    ...['Room 12', 'Lee, "Ana" 2', `Mon; ${'\u{1f916}\u0436'.repeat(3_000)}`],
  ];
  const units = (cells) =>
    csvRecordText(
      cells.map((cell, index) =>
        userEditGuardCell(cell, limitColumns[index].kind),
      ),
    ).length - 2;
  const space = 32_758 - units(limitRow('', ...values));
  const whole = limitRow('\u0436'.repeat(space), ...values);
  assert.equal(units(whole), 32_758);
  assert.deepEqual(limited(whole), whole);
  const long = limitRow('\u0436'.repeat(space + 1), ...values);
  assert.deepEqual(
    limited(long),
    limitRow(long[1], 'Room 12', 'Lee, "Ana" 2', '[read only]'),
  );
});

test('the longest attribute cell leaves until the line fits, and no other cell of the edit file leaves', () => {
  const [a, b, c] = ['a'.repeat(16_000), '\u5b66'.repeat(8_000), 'c'];
  // `A` has the most units, and `B` has the most bytes. Each limit counts its own.
  const units = limitRow('n'.repeat(10_000), a, b, c);
  assert.deepEqual(limited(units), limitRow(units[1], '[read only]', b, c));
  const bytes = limitRow('\u5b66'.repeat(14_000), a.slice(0, 9_000), b, c);
  assert.deepEqual(
    limited(bytes),
    limitRow(bytes[1], bytes[6], '[read only]', c),
  );
  const wide = limitRow('n'.repeat(20_000), a, b, 'c'.repeat(15_000));
  assert.deepEqual(
    limited(wide),
    limitRow(wide[1], '[read only]', b, '[read only]'),
  );
  // No attribute cell makes this line short enough, and a short cell stays.
  const name = limitRow('n'.repeat(70_000), a, 'Room', '');
  assert.deepEqual(limited(name), limitRow(name[1], '[read only]', 'Room', ''));
  // No import reads a report, so its longest other cell leaves then.
  assert.deepEqual(
    userEditRowWithinLimit(limitColumns, name, 'report'),
    limitRow('[read only]', '[read only]', 'Room', ''),
  );
});

test('a list ends a line after each value, so a row with long lists stays whole', () => {
  // LibreOffice ends a line at a lone carriage return too.
  for (const end of ['\n', '\r']) {
    const values = Array.from({ length: 60 }, () => 'v'.repeat(500)).join(end);
    const lists = limitRow('Ana Lee', values, values, values);
    assert.ok(rowBytes(lists) > USER_EDIT_LINE_MAX_BYTES);
    assert.deepEqual(limited(lists), lists);
  }
  // The last line of a list, the next cell, and the first line of the next list are one line.
  const joined = limitRow(
    'Ana Lee',
    `a\n${'b'.repeat(16_000)}`,
    'c'.repeat(40_000),
    `${'d'.repeat(16_000)}\ne`,
  );
  assert.deepEqual(
    limited(joined),
    limitRow('Ana Lee', joined[6], '[read only]', joined[8]),
  );
});

/** EXP-001 of states 04 and 05: 50 selected users, 48 rows, and 2 users left out. */
const receipt = {
  jobId: '1a2b3c4d-5e6f-4081-92a3-b4c5d6e7f809',
  displayId: 'EXP-001',
  status: 'accepted',
  rows: 48,
  omittedCount: 2,
};

test('the export receipt holds the job and both counts', () => {
  assert.deepEqual(userExportReceiptSchema.parse(receipt), receipt);
  for (const key of Object.keys(receipt)) {
    const { [key]: _, ...rest } = receipt;
    refuses(userExportReceiptSchema, rest, `${key} is required.`);
  }
  for (const count of [-1, 1.5, '2']) {
    refuses(userExportReceiptSchema, { ...receipt, rows: count });
    refuses(userExportReceiptSchema, { ...receipt, omittedCount: count });
  }
  refuses(userExportReceiptSchema, { ...receipt, jobId: 'job-1' });
  refuses(userExportReceiptSchema, { ...receipt, status: 'running' });
  refuses(userExportReceiptSchema, { ...receipt, schedule: null });
  refuses(userExportReceiptSchema, { ...receipt, extra: true });
});

test('an export receipt carries an EXP display ID', () => {
  for (const displayId of ['IMP-001', 'CHG-001', 'UAT-001', 'EXP-1', 'exp-001'])
    refuses(userExportReceiptSchema, { ...receipt, displayId }, displayId);
});

test('both file names equal the approved names', () => {
  assert.equal(
    userExportFileName('edit', 'EXP-001'),
    'users-for-editing-EXP-001.csv',
  );
  assert.equal(
    userExportFileName('report', 'EXP-002'),
    'user-report-EXP-002.csv',
  );
});

test('an export holds as many users as an import reads rows', () => {
  assert.equal(USER_EXPORT_USER_LIMIT, 50_000);
  assert.equal(USER_EXPORT_USER_LIMIT, DEVICE_IMPORT_ROW_LIMIT);
});

const user = userRowSchema.parse({
  userId: '100000000000000000001',
  primaryEmail: 'aaliyah.brooks@example.org',
  orgUnitPath: '/Students/High School',
  givenName: 'Aaliyah',
  familyName: 'Brooks',
  fullName: 'Aaliyah Brooks',
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: '2026-10-31T15:42:00-04:00',
  creationTime: '2024-08-01T23:30:00-05:00',
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: 'Science',
  title: 'Student',
  aliases: [],
  customSchemas: {},
  lastEntitySync: '2026-11-01T10:05:00.000Z',
  stale: false,
  recordVersion: 1,
});
const cells = (row) =>
  USER_REPORT_FIELD_IDS.map((id) => userReportCellText(id, row));

test('the ten static columns have the labels of the grid', () => {
  assert.deepEqual(
    USER_REPORT_FIELD_IDS.map((id) => [id, USER_REPORT_FIELD_LABELS[id]]),
    [
      ['fullName', 'Name'],
      ['primaryEmail', 'Primary email'],
      ['orgUnitPath', 'Organization unit'],
      ['status', 'Status'],
      ['adminRole', 'Admin role'],
      ['lastLoginTime', 'Last sign-in'],
      ['twoStep', '2-step verification'],
      ['creationTime', 'Created'],
      ['department', 'Department'],
      ['title', 'Title'],
    ],
  );
  assert.deepEqual(USER_STATUS_LABELS, {
    active: 'Active',
    suspended: 'Suspended',
    archived: 'Archived',
  });
  assert.deepEqual(USER_ADMIN_ROLE_LABELS, {
    super: 'Super admin',
    delegated: 'Delegated admin',
    none: 'Not an admin',
  });
  assert.deepEqual(USER_TWO_STEP_LABELS, {
    enrolled: 'Enrolled',
    'not-enrolled': 'Not enrolled',
  });
});

test('each static cell gives its text for a user with and without a value', () => {
  // Both times stand in UTC, whatever offset the row carries.
  assert.deepEqual(cells(user), [
    'Aaliyah Brooks',
    'aaliyah.brooks@example.org',
    '/Students/High School',
    'Active',
    'Not an admin',
    '2026-10-31T19:42:00.000Z',
    'Enrolled',
    '2024-08-02T04:30:00.000Z',
    'Science',
    'Student',
  ]);
  assert.deepEqual(
    cells({
      ...user,
      fullName: null,
      suspended: true,
      lastLoginTime: null,
      twoStepEnrolled: false,
      isDelegatedAdmin: true,
      creationTime: null,
      department: null,
      title: null,
    }),
    [
      '',
      'aaliyah.brooks@example.org',
      '/Students/High School',
      'Suspended',
      'Delegated admin',
      'Never',
      'Not enrolled',
      '',
      '',
      '',
    ],
  );
  // The precedence of the grid: Archived over Suspended, and Super admin over Delegated admin.
  const both = {
    ...user,
    archived: true,
    suspended: true,
    isAdmin: true,
    isDelegatedAdmin: true,
  };
  assert.equal(userReportCellText('status', both), 'Archived');
  assert.equal(userReportCellText('adminRole', both), 'Super admin');
});

test('an attribute cell gives its values in order, with Yes and No', () => {
  const row = {
    ...user,
    customSchemas: {
      Student_Data: {
        Student_ID: '004521',
        Grade_Level: 8,
        Zero: 0,
        Charger: true,
        Take_Home: false,
        Spaces: '   ',
        Empty: '',
        Missing: null,
        Long: 'x'.repeat(501),
        Programs: [
          { type: 'custom', customType: 'Club', value: 'Robotics' },
          { type: 'work', value: 'Band' },
          { value: true },
          { value: 3 },
        ],
        One: [{ value: 'Band' }],
        None: [],
        Unreadable: ['Chess', { type: 'work' }, null],
      },
    },
  };
  const cell = (name) => userReportCellText(`attr:Student_Data.${name}`, row);
  assert.equal(cell('Student_ID'), '004521');
  assert.equal(cell('Grade_Level'), '8');
  assert.equal(cell('Zero'), '0');
  assert.equal(cell('Charger'), 'Yes');
  assert.equal(cell('Take_Home'), 'No');
  assert.equal(cell('Spaces'), '   ');
  assert.equal(cell('Long'), 'x'.repeat(501));
  assert.equal(cell('Programs'), 'Robotics, Band, Yes, 3');
  assert.equal(cell('One'), 'Band');
  // An entry without a value has no text.
  assert.equal(cell('Unreadable'), 'Chess');
  for (const name of ['Empty', 'Missing', 'None', 'Unknown'])
    assert.equal(cell(name), '', name);
  assert.equal(userReportCellText('attr:Unknown.Student_ID', row), '');
});

test('an attribute cell reads own properties only', () => {
  // An inherited category, an inherited attribute, and an inherited value of a list entry.
  for (const customSchemas of [
    Object.create({ Data: { ID: 'inherited' } }),
    { Data: Object.create({ ID: 'inherited' }) },
    { Data: { ID: [Object.create({ value: 'inherited' })] } },
  ])
    assert.equal(
      userReportCellText('attr:Data.ID', { ...user, customSchemas }),
      '',
    );
  // Google allows each of these names, and each one also stands on the prototype of an object.
  for (const key of ['attr:constructor.name', 'attr:__proto__.constructor'])
    assert.equal(userReportCellText(key, user), '', key);
  const row = userRowSchema.parse(
    JSON.parse(
      JSON.stringify(user).replace(
        '"customSchemas":{}',
        '"customSchemas":{"Data":{},"__proto__":{"constructor":"own","toString":[{"value":"kept"}]}}',
      ),
    ),
  );
  assert.equal(userReportCellText('attr:Data.constructor', row), '');
  assert.equal(userReportCellText('attr:__proto__.constructor', row), 'own');
  assert.equal(userReportCellText('attr:__proto__.toString', row), 'kept');
});
