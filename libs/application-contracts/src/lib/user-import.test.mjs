import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CSV_MAX_CELL_LENGTH, createCsvReader } from './csv.ts';
import { EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH } from './edit-template-rules.ts';
import { JOB_ACCOUNT_OUTCOMES } from './jobs.ts';
import {
  USER_EDIT_REFUSAL_CODES,
  matchUserEditHeaders,
  userEditAttributeAnswer,
  userEditColumns,
  userEditNewStatusAnswer,
  userEditOrgUnitAnswer,
  userEditUserIdAnswer,
} from './user-edit-template.ts';
import {
  USER_IMPORT_ADMINISTRATOR_WARNING,
  USER_IMPORT_CHANGE_LIMIT,
  USER_IMPORT_CONFIRM_PHRASE,
  USER_IMPORT_NOT_RUN_TEXTS,
  USER_IMPORT_PAGE_SIZE,
  USER_IMPORT_REJECTIONS,
  USER_IMPORT_REJECTION_TEXTS,
  USER_IMPORT_SPLIT_ROW_TEXTS,
  USER_IMPORT_WARNING_MAX_LENGTH,
  userImportChangeRowsPageSchema,
  userImportChangeRowsQuerySchema,
  userImportChangeSchema,
  userImportExecuteAnswerSchema,
  userImportExecuteRequestSchema,
  userImportJobItemSchema,
  userImportJobOptionsSchema,
  userImportJobUsersSchema,
  userImportNotRunSchema,
  userImportOutputsSchema,
  userImportOutsideAccessText,
  userImportPlanCancelAnswerSchema,
  userImportPlanCancelRequestSchema,
  userImportReasonSchema,
  userImportReceiptSchema,
  userImportRefusedRowSchema,
  userImportReportQuerySchema,
  userImportReportRowSchema,
  userImportReportSchema,
  userImportRevalidateRequestSchema,
  userImportStepIndexSchema,
  userImportUnitRejectionText,
  userImportUploadQuerySchema,
  userImportValidatedRowSchema,
} from './user-import.ts';

const passes = (schema, value, message) =>
  assert.deepEqual(schema.parse(value), value, message);
const refuses = (schema, value, message) =>
  assert.equal(schema.safeParse(value).success, false, message);
const sum = (values) => values.reduce((total, value) => total + value, 0);

const at = '2026-11-02T14:41:00.000Z';
const jobId = '0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0';
const plan = {
  planId: '1a2b3c4d-5e6f-4081-92a3-b4c5d6e7f809',
  revision: 1,
  state: 'open',
  expiresAt: at,
  changedBy: null,
  changedAt: null,
};
const changedPlan = (state) => ({
  ...plan,
  revision: 2,
  state,
  changedBy: { id: jobId, displayName: 'Lee Tran' },
  changedAt: at,
});

// The scenario of the approved screens: IMP-001 and CHG-001.
const suspend = {
  type: 'status',
  currentValue: 'active',
  newValue: 'suspended',
};
const reactivate = {
  type: 'status',
  currentValue: 'suspended',
  newValue: 'active',
};
const move = {
  type: 'org-unit',
  currentValue: '/Students/Middle School',
  newValue: '/Students/High School',
};
const set = (label, currentValue, newValue) => ({
  type: 'attribute',
  attribute: `attr:Student_Data.${label.replaceAll(' ', '_')}`,
  label,
  currentValue,
  newValue,
});
const grade = set('Grade level', 8, 9);
const homeroom = set('Homeroom', null, '305');

const reportRow = (row, userName, values) => ({
  row,
  userId: `1000000000000000000${row}`,
  userName,
  primaryEmail: `${userName.toLowerCase().replace(' ', '.')}@example.org`,
  googleRole: null,
  changes: [],
  reasons: [],
  warnings: [],
  notRun: null,
  ...values,
});
/** The rows of state 13. */
const firstRows = [
  reportRow(2, 'Aaliyah Brooks', {
    changes: [set('Take-home approved', false, true)],
  }),
  reportRow(3, 'Aaron Whitfield', {
    googleRole: 'delegated',
    changes: [suspend],
  }),
  reportRow(4, 'Abdul Karim', { changes: [move, grade] }),
  reportRow(6, 'Adam Novak', {
    changes: [
      reactivate,
      move,
      grade,
      set('Programs', ['Band'], ['Band', 'Robotics']),
    ],
  }),
  reportRow(9, 'Aiden Murphy', { changes: [suspend] }),
  reportRow(10, 'Aisha Rahman', { changes: [set('Homeroom', '118', null)] }),
];
/** The second page. No picture shows it, so these users only complete the approved counts. */
const lastRows = [
  reportRow(12, 'Alba Reyes', { changes: [homeroom] }),
  reportRow(14, 'Amara Diallo', { changes: [homeroom] }),
  reportRow(15, 'Amir Haddad', { changes: [reactivate] }),
  reportRow(16, 'Ana Costa', { changes: [homeroom] }),
];
const report = {
  jobId,
  displayId: 'IMP-001',
  view: 'proposed',
  page: 0,
  pageCount: 2,
  total: 14,
  rows: firstRows,
  counts: {
    rows: 51,
    unchanged: 30,
    noChangeNeeded: 3,
    proposed: 10,
    rejected: 8,
  },
  refresh: { staleUsersRead: 12, oldestObservedAt: at },
  summary: {
    changes: 14,
    attributeChanges: 8,
    attributeUsers: 7,
    moves: 2,
    reactivations: 2,
    suspensions: 2,
    googleAdministrators: 1,
    suspendedAdministrators: 1,
    suspendedNames: ['Aaron Whitfield', 'Aiden Murphy'],
  },
  plan,
};

const reason = (code, column, submittedValue, text) => ({
  code,
  column,
  submittedValue,
  text,
});
/** A rejected row holds the user ID of its cell, or null for a cell without one. */
const rejectedRow = (row, userName, code, column, submittedValue, text) => ({
  ...reportRow(row, userName, {
    reasons: [reason(code, column, submittedValue, text)],
  }),
  ...(column === 'User ID' && {
    userId: submittedValue.slice('ID-'.length) || null,
  }),
});
/** The rows of state 14, with each text of the picture. */
const rejectedRows = [
  rejectedRow(
    11,
    'Alan Brennan',
    'account-protected',
    'New status',
    'SUSPENDED',
    'Used for the Google connection. An import cannot change its status or organization unit.',
  ),
  rejectedRow(
    13,
    'Alice Thornton',
    'value-invalid',
    'Grade level',
    'eight',
    'Grade level holds a whole number.',
  ),
  rejectedRow(
    17,
    'Anika Shah',
    'value-damaged',
    'Student ID',
    '4521',
    'The cell lost its leading zeros. Google holds 004521.',
  ),
  rejectedRow(
    21,
    'Benjamin Osei',
    'org-unit-unknown',
    'Organization unit',
    '/Students/Hgh School',
    'No organization unit has the path /Students/Hgh School.',
  ),
  rejectedRow(
    38,
    'Nora Vance',
    'outside-write-access',
    'User ID',
    'ID-108204417739065128843',
    'Outside your access. You do not have User Write for /Staff/District Office.',
  ),
  ...['ID-115930028461177350926', 'ID-101776520394418860257'].map((id, index) =>
    rejectedRow(
      50 + index,
      'Pat Example',
      'user-unknown',
      'User ID',
      id,
      'No user with this ID in your access.',
    ),
  ),
  rejectedRow(
    52,
    'Pat Example',
    'user-id-missing',
    'User ID',
    '',
    'This row has no User ID. Import changes existing users only.',
  ),
];
const rejectedReport = {
  ...report,
  view: 'rejected',
  pageCount: 1,
  total: 8,
  rows: rejectedRows,
};
/** The rows of state 24, with each text of the picture. */
const correctionRows = [
  rejectedRow(
    3,
    'Ahmed Hassan',
    'status-invalid',
    'New status',
    'Suspended',
    'New status accepts ACTIVE and SUSPENDED. Write the word in upper case.',
  ),
  rejectedRow(
    4,
    'Beatriz Lima',
    'clear-refused',
    'Organization unit',
    '[clear]',
    'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
  ),
  rejectedRow(
    5,
    'Conrad Fischer',
    'value-damaged',
    'Library card',
    '2.0045E+13',
    'The spreadsheet shortened this number. Write all its digits.',
  ),
  rejectedRow(
    7,
    'Diane Okoro',
    'value-invalid',
    'Charger issued',
    'TRUE',
    'Charger issued holds Yes or No.',
  ),
];
const headerRow = (warnings) => ({
  ...reportRow(1, '', { warnings }),
  row: null,
  userId: null,
  userName: null,
  primaryEmail: null,
});
const warningsReport = {
  ...report,
  view: 'warnings',
  pageCount: 1,
  total: 2,
  rows: [
    headerRow(['The column "Notes" is unknown. It stays out of every write.']),
    reportRow(3, 'Aaron Whitfield', {
      googleRole: 'delegated',
      warnings: [
        'This user is a Google administrator. Review the change before you execute.',
      ],
    }),
  ],
};
const notRun = {
  reason: 'changed-after-validation',
  text: 'Value changed after validation',
};
const notRunReport = {
  ...report,
  view: 'not-run',
  pageCount: 1,
  total: 1,
  rows: [reportRow(4, 'Abdul Karim', { changes: [move, grade], notRun })],
  plan: changedPlan('executed'),
};

const changeRow = (row, outcome, failureText = null) => {
  const { userId, userName, primaryEmail, changes } = [
    ...firstRows,
    ...lastRows,
  ].find((entry) => entry.row === row);
  return {
    row,
    userId,
    userName,
    primaryEmail,
    changes,
    outcome,
    failureText,
  };
};
const totals = (values) => ({
  all: sum(Object.values(values)),
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
  ...values,
});
const failed = changeRow(
  4,
  'failed',
  'Google denied this change for the user.',
);
const unknown = changeRow(
  10,
  'unknown',
  'The network failed before Google answered.',
);
/** The first page of state 19. */
const changeRows = {
  view: 'all',
  page: 0,
  pageCount: 2,
  total: 14,
  rows: [
    changeRow(2, 'succeeded'),
    changeRow(3, 'succeeded'),
    failed,
    changeRow(6, 'succeeded'),
    changeRow(9, 'succeeded'),
    unknown,
  ],
  totals: {
    users: totals({ succeeded: 8, failed: 1, unknown: 1 }),
    changes: totals({ succeeded: 11, failed: 2, unknown: 1 }),
  },
};

const upload = { mode: 'sync-changes', name: 'users-for-editing-EXP-001.csv' };
const receipt = {
  jobId,
  displayId: 'IMP-001',
  status: 'accepted',
  ...upload,
  sizeBytes: 12493,
};
const cancel = { planId: plan.planId, planRevision: 1 };
const execute = { ...cancel, typedPhrase: 'SUSPEND' };
const executed = {
  plan: changedPlan('executed'),
  receipt: {
    jobId,
    displayId: 'CHG-001',
    action: 'apply-user-import',
    status: 'accepted',
    userCount: 10,
  },
  notRunCount: 0,
};
/** A kept list value keeps `type` and `customType`. */
const programs = set(
  'Programs',
  [{ type: 'custom', customType: 'Club', value: 'Band' }],
  [
    { type: 'custom', customType: 'Club', value: 'Band' },
    { type: 'work', value: 'Robotics' },
  ],
);
const entry = {
  row: 6,
  primaryEmail: 'adam.novak@example.org',
  changes: [reactivate, move, grade, programs],
};
// A bare number key of 21 digits loses its last ones, so two users become one key.
const item = { '100000000000000000006': entry };

/** Each request and each answer with a full value. */
const CONTRACTS = {
  'the upload query': [userImportUploadQuerySchema, upload],
  'the upload receipt': [userImportReceiptSchema, receipt],
  'the revalidate request': [userImportRevalidateRequestSchema, {}],
  'the report query': [
    userImportReportQuerySchema,
    { view: 'rejected', page: 1 },
  ],
  'the proposed view': [userImportReportSchema, report],
  'the rejected view': [userImportReportSchema, rejectedReport],
  'the warnings view': [userImportReportSchema, warningsReport],
  'the not-run view': [userImportReportSchema, notRunReport],
  'the cancel request': [userImportPlanCancelRequestSchema, cancel],
  'the cancel answer': [
    userImportPlanCancelAnswerSchema,
    { plan: changedPlan('cancelled') },
  ],
  'the execute request': [userImportExecuteRequestSchema, execute],
  'the execute answer': [userImportExecuteAnswerSchema, executed],
  'the change rows query': [
    userImportChangeRowsQuerySchema,
    { view: 'failed', page: 1 },
  ],
  'the change rows': [userImportChangeRowsPageSchema, changeRows],
  'the job item': [userImportJobItemSchema, item],
};

/** Each copy of a value that has one unknown key in one of its objects. */
function* withUnknownKey(value) {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries())
      for (const copy of withUnknownKey(child)) yield value.with(index, copy);
  } else if (value !== null && typeof value === 'object') {
    yield { ...value, unknownKey: true };
    // A stored value is JSON of Google and no object of the contract.
    for (const [key, child] of Object.entries(value))
      if (key !== 'currentValue' && key !== 'newValue')
        for (const copy of withUnknownKey(child))
          yield { ...value, [key]: copy };
  }
}

for (const [name, [schema, value]] of Object.entries(CONTRACTS))
  test(`${name} passes with a full value and refuses an unknown key`, () => {
    passes(schema, value);
    for (const copy of withUnknownKey(value)) refuses(schema, copy);
  });

test('each display ID with another prefix fails', () => {
  const prefixes = 'UPD REF CMD STS EXP IMP CAT UAT CHG RPT UAC'.split(' ');
  for (const prefix of prefixes) {
    const displayId = `${prefix}-001`;
    for (const [schema, value, own] of [
      [userImportReceiptSchema, { ...receipt, displayId }, 'IMP'],
      [userImportReportSchema, { ...report, displayId }, 'IMP'],
      [
        userImportExecuteAnswerSchema,
        { ...executed, receipt: { ...executed.receipt, displayId } },
        'CHG',
      ],
    ])
      assert.equal(schema.safeParse(value).success, prefix === own, displayId);
  }
});

test('the upload names a mode and a file', () => {
  for (const mode of ['sync-changes', 'sync-all-rows'])
    passes(userImportUploadQuerySchema, { ...upload, mode });
  refuses(userImportUploadQuerySchema, { ...upload, mode: 'sync' });
  passes(userImportUploadQuerySchema, { ...upload, name: 'x'.repeat(255) });
  for (const name of ['', 'x'.repeat(256)])
    refuses(userImportUploadQuerySchema, { ...upload, name });
  refuses(userImportRevalidateRequestSchema, { mode: 'sync-changes' });
});

test('each answer refuses a value outside its field', () => {
  for (const [schema, value, faults] of [
    [
      userImportReceiptSchema,
      receipt,
      [{ jobId: 'job-1' }, { status: 'running' }, { sizeBytes: -1 }],
    ],
    [
      userImportReportSchema,
      report,
      [
        { jobId: 'job-1' },
        { view: 'failed' },
        { page: -1 },
        { page: 0.5 },
        { pageCount: 0 },
        { pageCount: 1.5 },
        { total: -1 },
      ],
    ],
    [
      userImportExecuteAnswerSchema,
      executed,
      [{ plan: null }, { notRunCount: -1 }],
    ],
    [
      userImportChangeRowsPageSchema,
      changeRows,
      [{ view: 'rejected' }, { page: -1 }, { pageCount: 0 }],
    ],
  ])
    for (const fault of faults)
      refuses(schema, { ...value, ...fault }, JSON.stringify(fault));
});

test('the queries take their views and a page from 0', () => {
  assert.deepEqual(userImportReportQuerySchema.parse({}), {
    view: 'proposed',
    page: 0,
  });
  assert.deepEqual(userImportChangeRowsQuerySchema.parse({}), {
    view: 'all',
    page: 0,
  });
  for (const view of ['proposed', 'rejected', 'warnings', 'not-run'])
    assert.equal(userImportReportQuerySchema.parse({ view }).view, view);
  for (const schema of [
    userImportReportQuerySchema,
    userImportChangeRowsQuerySchema,
  ]) {
    assert.equal(schema.parse({ page: '2' }).page, 2);
    for (const page of ['-1', '1.5', 'abc', ['1', '2']])
      refuses(schema, { page }, `${page} is no page.`);
    refuses(schema, { view: 'unknown' });
  }
  refuses(userImportReportQuerySchema, { view: 'failed' });
  refuses(userImportChangeRowsQuerySchema, { view: 'not-run' });
});

const attribute = (label, fieldType, multiValued = false) =>
  userEditColumns([
    {
      schemaId: 'schema-1',
      schemaName: 'Student_Data',
      displayName: 'Student data',
      etag: 'etag-1',
      fields: [
        {
          fieldId: 'field-1',
          fieldName: label.replaceAll(' ', '_'),
          displayName: label,
          fieldType,
          multiValued,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 0,
        },
      ],
      holders: 0,
      readAt: null,
    },
  ]).find((column) => column.attribute !== null).attribute;
const answer = (cell, label, fieldType, stored, blankChecksum = false) =>
  userEditAttributeAnswer(
    cell,
    attribute(label, fieldType),
    { Student_Data: { [label.replaceAll(' ', '_')]: stored } },
    blankChecksum,
  );

test('each refusal of the user template is a reason with its sentence', () => {
  const refusals = [
    [
      userEditUserIdAnswer(''),
      'user-id-missing',
      'This row has no User ID. Import changes existing users only.',
    ],
    [
      userEditUserIdAnswer('100000000000000000001'),
      'user-id-malformed',
      'The User ID starts with ID- and holds 1 to 128 letters, digits, hyphens, or underscores after it.',
    ],
    [
      userEditNewStatusAnswer('Suspended'),
      'status-invalid',
      'New status accepts ACTIVE and SUSPENDED. Write the word in upper case.',
    ],
    [
      userEditNewStatusAnswer('[clear]'),
      'clear-refused',
      'New status cannot be cleared. Leave the cell blank to keep the current status.',
    ],
    [
      userEditOrgUnitAnswer('[clear]', '/Students'),
      'clear-refused',
      'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
    ],
    [
      answer('eight', 'Grade level', 'INT64', '8'),
      'value-invalid',
      'Grade level holds a whole number.',
    ],
    [
      answer('TRUE', 'Charger issued', 'BOOL', false),
      'value-invalid',
      'Charger issued holds Yes or No.',
    ],
    [
      answer('4521', 'Student ID', 'STRING', '004521'),
      'value-damaged',
      'The cell lost its leading zeros. Google holds 004521.',
    ],
    [
      answer('2.0045E+13', 'Library card', 'STRING', '20045000000001'),
      'value-damaged',
      'The spreadsheet shortened this number. Write all its digits.',
    ],
    [
      answer('Jos?', 'Nickname', 'STRING', 'José'),
      'value-damaged',
      'The spreadsheet changed letters of this value. Write them again and save the file as CSV UTF-8.',
    ],
    [
      answer('First', 'Note', 'STRING', 'First\nSecond', true),
      'value-damaged',
      'The spreadsheet split this row. Open the CSV file itself and save it as CSV UTF-8.',
    ],
  ];
  for (const [refusal, code, text] of refusals) {
    assert.deepEqual(refusal, { answer: 'refused', code, reason: text });
    passes(
      userImportReasonSchema,
      reason(refusal.code, 'Cell', 'value', refusal.reason),
    );
  }
  // The refusals above hold each code of the template.
  assert.deepEqual(
    [...new Set(refusals.map(([, code]) => code))],
    [...USER_EDIT_REFUSAL_CODES],
  );
});

test('each header text of the user template has its sentence', () => {
  const columns = userEditColumns([]);
  const headers = columns.map((column) => column.header);
  const [first, second, ...others] = headers;
  for (const [file, text] of [
    // State 10.
    [headers.slice(1), 'The file is missing the User ID column.'],
    // State 25.
    [
      headers.slice(0, -1),
      'The file is missing the Checksum column. Sync changes needs the Checksum column. Sync all rows ignores it.',
    ],
    [
      [second, first, ...others],
      'The User ID column must be the first column of the file.',
    ],
    [
      [...headers, 'Notes', 'notes'],
      'The file holds two "Notes" columns, at positions 8 and 9. Remove one.',
    ],
  ])
    assert.deepEqual(matchUserEditHeaders(file, columns), {
      ok: false,
      reason: text,
    });
  const { match } = matchUserEditHeaders(
    [...headers, 'Notes', 'Locker [Student_Data.Locker]'],
    columns,
  );
  assert.deepEqual(match.warnings, [
    'The column "Notes" is unknown. It stays out of every write.',
    'The attribute of the column "Locker [Student_Data.Locker]" no longer exists. The column changes nothing.',
  ]);
  passes(userImportReportRowSchema, headerRow(match.warnings));
});

test('each reason of this module has its sentence', () => {
  assert.deepEqual(USER_IMPORT_REJECTIONS, [
    ...USER_EDIT_REFUSAL_CODES,
    'user-id-duplicate',
    'user-unknown',
    'current-values-unavailable',
    'outside-write-access',
    'org-unit-outside',
    'org-unit-unknown',
    'status-archived',
    'account-protected',
  ]);
  assert.deepEqual(USER_IMPORT_REJECTION_TEXTS, {
    'user-id-duplicate': 'Another row uses this User ID.',
    'user-unknown': 'No user with this ID in your access.',
    'current-values-unavailable': 'Current values unavailable.',
    'org-unit-outside': 'This organization unit is outside your access.',
    'status-archived': 'This user is archived. Leave New status blank.',
    'account-protected':
      'Used for the Google connection. An import cannot change its status or organization unit.',
  });
  assert.equal(
    userImportOutsideAccessText('users:write', '/Staff/District Office'),
    'Outside your access. You do not have User Write for /Staff/District Office.',
  );
  assert.equal(
    userImportOutsideAccessText('users:bulk-actions', '/Staff'),
    'Outside your access. You do not have User Bulk Actions for /Staff.',
  );
  assert.equal(
    userImportUnitRejectionText('/Example'),
    'No organization unit has the path /Example.',
  );
  for (const code of USER_IMPORT_REJECTIONS)
    passes(userImportReasonSchema, reason(code, null, null, 'A sentence.'));
  refuses(userImportReasonSchema, reason('device-unknown', null, null, 'A.'));
  refuses(userImportReasonSchema, reason('user-unknown', null, null, ''));
});

test('a row that does not run has one of two reasons', () => {
  assert.deepEqual(USER_IMPORT_NOT_RUN_TEXTS, {
    'changed-after-validation': 'Value changed after validation',
    'no-change-needed': 'Value already matches',
  });
  for (const [code, text] of Object.entries(USER_IMPORT_NOT_RUN_TEXTS))
    passes(userImportNotRunSchema, { reason: code, text });
  refuses(userImportNotRunSchema, { reason: 'removed', text: 'Removed' });
});

test('no text says that an import never creates users', async () => {
  for (const name of ['user-export.ts', 'user-import.ts']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    assert.doesNotMatch(
      source.replace(/\s*\n[\s*/]*/g, ' '),
      /never (creat|add)|creates? no |(not|cannot) create/i,
      name,
    );
  }
});

test('a change holds two different values', () => {
  for (const change of [suspend, reactivate, move, grade, homeroom])
    passes(userImportChangeSchema, change);
  for (const change of [
    { ...suspend, newValue: 'active' },
    { ...move, newValue: move.currentValue },
    // Two paths compare without letter case, as in the template.
    { ...move, newValue: '/students/middle school' },
    { ...grade, newValue: 8 },
    set('Programs', ['Band'], ['Band']),
    set('Homeroom', null, null),
  ])
    refuses(userImportChangeSchema, change, JSON.stringify(change));
  for (const change of [
    { ...suspend, newValue: 'archived' },
    { ...suspend, currentValue: 'archived' },
    { ...move, newValue: 'Students' },
    { ...move, newValue: null },
    { ...grade, attribute: 'Student_Data.Grade_level' },
    { ...grade, label: '' },
    { ...suspend, type: 'password' },
  ])
    refuses(userImportChangeSchema, change, JSON.stringify(change));
});

test('the current value takes each stored value, and the new value follows the editor', () => {
  const breaking = [
    'x'.repeat(501),
    '   ',
    '',
    ['x'.repeat(501)],
    Array(151).fill('Band'),
    ['Band', 'Band'],
    [],
  ];
  // The entries of these values have no value that the attribute can read.
  const unreadable = [[null], { type: 'work' }, ['Chess', { type: 'work' }]];
  for (const value of [...breaking, ...unreadable]) {
    passes(userImportChangeSchema, set('Note', value, 'New text'));
    passes(userImportChangeSchema, set('Note', value, null));
  }
  passes(userImportChangeSchema, set('Note', ['Band'], 'Band'));
  // The new list drops the entry without a readable value, and the stored list keeps it.
  passes(
    userImportChangeSchema,
    set('Programs', ['Chess', { type: 'work' }], ['Chess']),
  );
  for (const value of [
    'x'.repeat(501),
    '   ',
    '',
    [],
    Array(151).fill('Band'),
    ...unreadable,
  ])
    refuses(userImportChangeSchema, set('Note', 'Old text', value));
});

test('a rejected row shows the cells of the file', () => {
  const [row] = rejectedRows;
  for (const values of [
    { userId: null },
    {
      userId: null,
      userName: 'A name of the file',
      primaryEmail: 'no address',
    },
    { userName: '', primaryEmail: '' },
    { userName: null, primaryEmail: null },
  ])
    passes(userImportReportRowSchema, { ...row, ...values });
  // The reader counts code points, so a full cell of emoji has two UTF-16 units for each one.
  for (const character of ['x', '😀']) {
    const cell = character.repeat(CSV_MAX_CELL_LENGTH);
    const [record] = createCsvReader().push(`${cell}\n`);
    assert.equal(record.cells[0], cell);
    passes(userImportReportRowSchema, {
      ...row,
      userName: cell,
      primaryEmail: cell,
      reasons: [
        reason(
          'org-unit-unknown',
          cell,
          cell,
          userImportUnitRejectionText(cell),
        ),
      ],
    });
    const long = `${cell}${character}`;
    refuses(userImportReportRowSchema, { ...row, userName: long });
    refuses(userImportReportRowSchema, { ...row, primaryEmail: long });
    for (const values of [
      { column: long },
      { submittedValue: long },
      { column: '' },
    ])
      refuses(userImportReasonSchema, { ...row.reasons[0], ...values });
  }
});

test('the row of an unknown user tells nothing about a stored user', () => {
  const unknownRows = rejectedRows.filter(
    ({ reasons: [{ code }] }) => code === 'user-unknown',
  );
  assert.equal(unknownRows.length, 2);
  for (const row of unknownRows)
    for (const googleRole of ['super', 'delegated'])
      refuses(userImportReportRowSchema, { ...row, googleRole });
});

test('the row number starts at 2, and the header row has none', () => {
  passes(userImportReportRowSchema, headerRow(['A warning.']));
  for (const row of [1, 0, -1, 2.5, '2'])
    refuses(userImportReportRowSchema, { ...firstRows[0], row });
});

const manyChanges = (count) =>
  [
    suspend,
    move,
    ...Array.from({ length: count }, (_, index) =>
      set(`Field ${index}`, null, index),
    ),
  ].slice(0, count);

test('a report row holds at most 102 changes, and a rejected row holds none', () => {
  assert.equal(USER_IMPORT_CHANGE_LIMIT, 102);
  const [row] = firstRows;
  passes(userImportReportRowSchema, { ...row, changes: manyChanges(102) });
  refuses(userImportReportRowSchema, { ...row, changes: manyChanges(103) });
  refuses(userImportReportRowSchema, {
    ...rejectedRows[0],
    changes: [suspend],
  });
});

test('both header warnings of a full cell fit into a row', () => {
  const columns = userEditColumns([]);
  const warningsOf = (header) => {
    const [record] = createCsvReader().push(
      `${[...columns.map((column) => column.header), header].join(',')}\n`,
    );
    const { ok, match } = matchUserEditHeaders(record.cells, columns);
    assert.equal(ok, true);
    assert.equal(match.warnings.length, 1);
    return match.warnings[0];
  };
  const lengths = ['x', '😀'].map((character) => {
    const unknownHeader = character.repeat(CSV_MAX_CELL_LENGTH);
    const key = '[Gone.Field]';
    const removed = `${character.repeat(CSV_MAX_CELL_LENGTH - key.length)}${key}`;
    return [unknownHeader, removed].map((header) => {
      const warning = warningsOf(header);
      passes(userImportReportRowSchema, headerRow([warning]));
      return [...warning].length;
    });
  });
  assert.deepEqual(lengths, [
    [EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH, USER_IMPORT_WARNING_MAX_LENGTH],
    [EDIT_UNKNOWN_HEADER_WARNING_MAX_LENGTH, USER_IMPORT_WARNING_MAX_LENGTH],
  ]);
  for (const warning of ['', 'x'.repeat(USER_IMPORT_WARNING_MAX_LENGTH + 1)])
    refuses(userImportReportRowSchema, headerRow([warning]));
});

test('the approved numbers of states 13 to 16 are one report', () => {
  const second = { ...report, page: 1, rows: lastRows };
  passes(userImportReportSchema, second);
  assert.deepEqual(
    [report, second].map(({ rows }) => sum(rows.map((r) => r.changes.length))),
    [10, 4],
  );
  // The rows of both pages give the counts and the summary of the answer.
  const rows = [...firstRows, ...lastRows];
  const changes = rows.flatMap((row) => row.changes);
  const count = (list, test) => list.filter(test).length;
  const isAdministrator = (row) => row.googleRole !== null;
  const suspended = rows.filter((row) => row.changes.includes(suspend));
  assert.deepEqual(
    [report.counts.proposed, report.total, report.counts.rejected],
    [rows.length, changes.length, rejectedRows.length],
  );
  assert.deepEqual(report.summary, {
    changes: changes.length,
    attributeChanges: count(changes, ({ type }) => type === 'attribute'),
    attributeUsers: count(rows, (row) =>
      row.changes.some(({ type }) => type === 'attribute'),
    ),
    moves: count(changes, (change) => change === move),
    reactivations: count(changes, (change) => change === reactivate),
    suspensions: suspended.length,
    googleAdministrators: count(rows, isAdministrator),
    suspendedAdministrators: count(suspended, isAdministrator),
    suspendedNames: suspended.map((row) => row.userName),
  });
});

/** The summary of a plan without a change. */
const noChanges = {
  changes: 0,
  attributeChanges: 0,
  attributeUsers: 0,
  moves: 0,
  reactivations: 0,
  suspensions: 0,
  googleAdministrators: 0,
  suspendedAdministrators: 0,
  suspendedNames: [],
};

test('the plan states 21 to 24 pass', () => {
  const counts = (rows, unchanged, noChangeNeeded, proposed, rejected) => ({
    rows,
    unchanged,
    noChangeNeeded,
    proposed,
    rejected,
  });
  const empty = {
    ...report,
    displayId: 'IMP-004',
    pageCount: 1,
    total: 0,
    rows: [],
    counts: counts(48, 48, 0, 0, 0),
    refresh: { staleUsersRead: 0, oldestObservedAt: null },
    summary: noChanges,
    plan: null,
  };
  for (const answer of [
    {
      ...report,
      displayId: 'IMP-002',
      total: 18,
      rows: [2, 3, 5, 6, 8].map((row) =>
        reportRow(row, 'Carla Mendes', { changes: [move, homeroom] }),
      ),
      counts: counts(30, 0, 21, 9, 0),
      summary: {
        ...noChanges,
        changes: 18,
        attributeChanges: 9,
        attributeUsers: 9,
        moves: 9,
      },
      plan: { ...plan, state: 'expired' },
    },
    {
      ...report,
      displayId: 'IMP-003',
      pageCount: 1,
      total: 2,
      rows: [5, 9].map((row) =>
        reportRow(row, 'Abigail Chen', {
          changes: [set('Homeroom', '214', '216')],
        }),
      ),
      counts: counts(12, 9, 1, 2, 0),
      summary: {
        ...noChanges,
        changes: 2,
        attributeChanges: 2,
        attributeUsers: 2,
      },
      plan: changedPlan('cancelled'),
    },
    empty,
    {
      ...empty,
      displayId: 'IMP-005',
      view: 'rejected',
      total: 4,
      rows: correctionRows,
      counts: counts(6, 2, 0, 0, 4),
      refresh: { staleUsersRead: 2, oldestObservedAt: at },
    },
  ])
    passes(userImportReportSchema, answer, answer.displayId);
});

/** A page of rows that each hold the same values. */
const pageOf = (view, length, values) => ({
  ...report,
  view,
  rows: Array.from({ length }, (_, index) =>
    reportRow(index + 2, 'Abigail Chen', values),
  ),
});

test('a proposed page holds at most ten changes', () => {
  passes(userImportReportSchema, pageOf('proposed', 10, { changes: [move] }));
  refuses(userImportReportSchema, pageOf('proposed', 11, { changes: [move] }));
  // One user fills a page, and the rest of the user stands on the next one.
  const changes = manyChanges(102);
  const pages = Array.from({ length: 11 }, (_, page) =>
    changes.slice(page * USER_IMPORT_PAGE_SIZE, (page + 1) * 10),
  );
  assert.equal(pages.flat().length, 102);
  for (const part of pages)
    passes(userImportReportSchema, pageOf('proposed', 1, { changes: part }));
  refuses(
    userImportReportSchema,
    pageOf('proposed', 1, { changes: changes.slice(0, 11) }),
  );
  refuses(
    userImportReportSchema,
    pageOf('proposed', 6, { changes: [move, homeroom] }),
  );
});

test('each other view stops at ten entries', () => {
  const { reasons } = rejectedRows[0];
  for (const [view, values] of [
    ['rejected', { reasons: [...reasons, ...reasons] }],
    ['warnings', { warnings: ['A warning.'] }],
    ['not-run', { notRun, changes: [move, homeroom] }],
  ]) {
    passes(userImportReportSchema, pageOf(view, 10, values), view);
    refuses(userImportReportSchema, pageOf(view, 11, values), view);
  }
  // The header row has one warning for each unknown column.
  const header = (length) => ({
    ...warningsReport,
    rows: [headerRow(Array(length).fill('A warning.'))],
  });
  passes(userImportReportSchema, header(10));
  refuses(userImportReportSchema, header(11));
});

test('each row of a page holds an entry of its view', () => {
  for (const view of ['proposed', 'rejected', 'warnings', 'not-run'])
    refuses(userImportReportSchema, pageOf(view, 1, {}), view);
});

test('the summary adds up, and it names at most ten suspended users', () => {
  for (const key of [
    'changes',
    'attributeChanges',
    'moves',
    'reactivations',
    'suspensions',
  ])
    refuses(
      userImportReportSchema,
      {
        ...report,
        summary: { ...report.summary, [key]: report.summary[key] + 1 },
      },
      key,
    );
  // A plan that suspends twelve users names the first ten.
  const named = (length) => ({
    ...report,
    summary: {
      ...noChanges,
      changes: 12,
      suspensions: 12,
      suspendedNames: Array(length).fill('Aiden Murphy'),
    },
  });
  passes(userImportReportSchema, named(10));
  refuses(userImportReportSchema, named(11));
  refuses(userImportReportSchema, {
    ...report,
    counts: { ...report.counts, rows: 52 },
  });
});

test('the plan requests take a revision and the phrase of Suspend', () => {
  assert.equal(USER_IMPORT_CONFIRM_PHRASE, 'SUSPEND');
  for (const typedPhrase of [null, 'x'.repeat(64)])
    passes(userImportExecuteRequestSchema, { ...execute, typedPhrase });
  refuses(userImportExecuteRequestSchema, {
    ...execute,
    typedPhrase: 'x'.repeat(65),
  });
  refuses(userImportExecuteRequestSchema, cancel, 'The phrase is required.');
  for (const [schema, request] of [
    [userImportPlanCancelRequestSchema, cancel],
    [userImportExecuteRequestSchema, execute],
  ])
    for (const values of [{ planRevision: 0 }, { planId: 'plan-1' }])
      refuses(schema, { ...request, ...values });
});

test('an execute answer without a user fails', () => {
  for (const values of [
    { userCount: 0 },
    { jobId: 'job-1' },
    { action: 'apply-device-import' },
    { status: 'running' },
  ])
    refuses(userImportExecuteAnswerSchema, {
      ...executed,
      receipt: { ...executed.receipt, ...values },
    });
});

/** State 20: the Failed view holds the Unknown change too. */
const failedRows = {
  ...changeRows,
  view: 'failed',
  pageCount: 1,
  total: 3,
  rows: [failed, unknown],
};

test('the approved numbers of states 18 to 20 pass', () => {
  passes(userImportChangeRowsPageSchema, {
    ...changeRows,
    rows: [
      ...changeRows.rows.slice(0, 4),
      changeRow(9, 'pending'),
      changeRow(10, 'pending'),
    ],
    totals: {
      users: totals({ succeeded: 3, failed: 1, pending: 6 }),
      changes: totals({ succeeded: 6, failed: 2, pending: 6 }),
    },
  });
  const second = {
    ...changeRows,
    page: 1,
    rows: lastRows.map(({ row }) => changeRow(row, 'succeeded')),
  };
  passes(userImportChangeRowsPageSchema, second);
  passes(userImportChangeRowsPageSchema, failedRows);
  // The rows of both pages give the totals of the answer.
  const rows = [...changeRows.rows, ...second.rows];
  const counted = (weight) =>
    totals(
      Object.fromEntries(
        ['succeeded', 'failed', 'unknown'].map((outcome) => [
          outcome,
          sum(rows.filter((row) => row.outcome === outcome).map(weight)),
        ]),
      ),
    );
  assert.deepEqual(changeRows.totals, {
    users: counted(() => 1),
    changes: counted((row) => row.changes.length),
  });
});

test('both totals of the change rows add up', () => {
  for (const unit of ['users', 'changes'])
    for (const outcome of ['all', ...JOB_ACCOUNT_OUTCOMES]) {
      const counts = changeRows.totals[unit];
      refuses(
        userImportChangeRowsPageSchema,
        {
          ...changeRows,
          totals: {
            ...changeRows.totals,
            [unit]: { ...counts, [outcome]: counts[outcome] + 1 },
          },
        },
        `${unit} ${outcome}`,
      );
    }
});

test('the failed view holds Failed and Unknown', () => {
  for (const outcome of ['succeeded', 'skipped', 'cancelled', 'pending'])
    refuses(
      userImportChangeRowsPageSchema,
      { ...failedRows, rows: [failed, changeRow(2, outcome)] },
      outcome,
    );
  // The total of a view without the Unknown change is wrong.
  refuses(userImportChangeRowsPageSchema, { ...failedRows, total: 2 });
  refuses(userImportChangeRowsPageSchema, { ...changeRows, total: 3 });
});

test('a page of change rows holds at most ten changes', () => {
  const rowsOf = (length, changes) => ({
    ...changeRows,
    rows: Array.from({ length }, (_, index) => ({
      ...changeRows.rows[0],
      row: index + 2,
      changes,
    })),
  });
  passes(userImportChangeRowsPageSchema, rowsOf(10, [move]));
  refuses(userImportChangeRowsPageSchema, rowsOf(11, [move]));
  passes(userImportChangeRowsPageSchema, rowsOf(1, manyChanges(10)));
  refuses(userImportChangeRowsPageSchema, rowsOf(1, manyChanges(11)));
  refuses(userImportChangeRowsPageSchema, rowsOf(1, []));
});

test('the change rows tell nothing about a row that does not run', () => {
  const [row] = changeRows.rows;
  for (const answer of [
    { ...changeRows, notRunCount: 1 },
    { ...changeRows, totals: { ...changeRows.totals, notRun: 1 } },
    { ...changeRows, rows: [{ ...row, notRun }] },
    { ...changeRows, rows: [{ ...row, notRun: null }] },
    { ...changeRows, rows: [{ ...row, row: null }] },
    { ...changeRows, rows: [{ ...row, userId: null }] },
    { ...changeRows, rows: [{ ...row, outcome: 'not-run' }] },
  ])
    refuses(userImportChangeRowsPageSchema, answer);
});

test('a job item names one user', () => {
  refuses(userImportJobItemSchema, {});
  refuses(userImportJobItemSchema, { ...item, '100000000000000000009': entry });
  refuses(userImportJobItemSchema, { ['1'.repeat(129)]: entry });
  // An own `__proto__` key counts as a user.
  const hidden = JSON.parse(
    `{"__proto__":${JSON.stringify(entry)},"100000000000000000006":${JSON.stringify(entry)}}`,
  );
  assert.equal(Object.keys(hidden).length, 2);
  refuses(userImportJobItemSchema, hidden);
});

test('a job item holds each change once and at most 102 of them', () => {
  const itemOf = (changes) => ({
    '100000000000000000006': { ...entry, changes },
  });
  for (const twice of [
    [suspend, reactivate],
    [move, { ...move, newValue: '/Staff' }],
    [grade, set('Grade level', 8, 10)],
  ])
    refuses(userImportJobItemSchema, itemOf(twice), JSON.stringify(twice));
  passes(userImportJobItemSchema, itemOf(manyChanges(102)));
  refuses(userImportJobItemSchema, itemOf(manyChanges(103)));
  refuses(userImportJobItemSchema, itemOf([]));
  refuses(userImportJobItemSchema, itemOf([set('Programs', null, null)]));
  for (const values of [{ row: 1 }, { row: null }, { primaryEmail: 'no' }])
    refuses(userImportJobItemSchema, {
      '100000000000000000006': { ...entry, ...values },
    });
});

/* ---- S5-W2a: the job file contracts of a validation ---- */

const jobCategories = [
  {
    schemaId: 'sch-1',
    schemaName: 'Student_Data',
    displayName: 'Student Data',
    etag: 'etag-1',
    fields: [
      {
        fieldId: 'fld-1',
        fieldName: 'Grade',
        displayName: 'Grade level',
        fieldType: 'INT64',
        multiValued: false,
        indexed: true,
        readAccessType: 'ADMINS_AND_SELF',
        numericIndexingSpec: { minValue: 1, maxValue: 12 },
        holders: 4,
      },
    ],
    holders: 4,
    readAt: at,
  },
];
const jobOptions = {
  mode: 'sync-changes',
  source: {
    type: 'csv',
    path: `jobs/${jobId}/upload.csv`,
    name: 'users-for-editing-EXP-001.csv',
    sizeBytes: 12493,
  },
  categories: jobCategories,
};
const validatedRow = {
  row: 2,
  read: true,
  userName: 'Aaliyah Brooks',
  primaryEmail: 'aaliyah.brooks@example.org',
  orgUnitPath: '/Students/Middle School',
  googleRole: 'delegated',
  changes: [suspend, move, grade],
  warnings: [USER_IMPORT_ADMINISTRATOR_WARNING],
  observedAt: at,
};
const refusedRow = {
  row: 3,
  read: true,
  error: 'row-rejected',
  userName: 'Aaron Whitfield',
  primaryEmail: 'aaron.whitfield@example.org',
  reasons: [
    reason(
      'user-unknown',
      'User ID',
      'ID-100000000000000000003',
      'No user with this ID in your access.',
    ),
  ],
  observedAt: at,
};
const stepIndex = {
  version: 1,
  batches: [
    { firstRow: 2, changes: 14, rejected: 8, warnings: 3 },
    { firstRow: null, changes: 0, rejected: 0, warnings: 0 },
  ],
};
const importOutputs = {
  counts: report.counts,
  refresh: report.refresh,
  summary: report.summary,
  warnings: 3,
  refusal: {
    code: 'header-refused',
    text: 'The file is missing these columns: User ID.',
  },
  source: {
    name: 'users-for-editing-EXP-001.csv',
    sizeBytes: 12493,
    mode: 'sync-changes',
  },
};

/** The five shapes of the job files of a validation, each with a full value. */
const FILE_CONTRACTS = {
  'the job options': [userImportJobOptionsSchema, jobOptions],
  'a validated row': [userImportValidatedRowSchema, validatedRow],
  'a refused row': [userImportRefusedRowSchema, refusedRow],
  'the step index': [userImportStepIndexSchema, stepIndex],
  'the outputs': [userImportOutputsSchema, importOutputs],
};

for (const [name, [schema, value]] of Object.entries(FILE_CONTRACTS))
  test(`S5-W2a ${name} passes with a full value and refuses an unknown field`, () => {
    passes(schema, value);
    let copies = 0;
    for (const copy of withUnknownKey(value)) {
      refuses(schema, copy);
      copies += 1;
    }
    assert.ok(copies > 0, 'The example holds an object.');
  });

test('S5-W2a the job options hold a mode, a csv source, and the frozen categories', () => {
  passes(userImportJobOptionsSchema, { ...jobOptions, mode: 'sync-all-rows' });
  for (const fault of [
    { mode: 'sync' },
    { source: { ...jobOptions.source, type: 'drive-csv' } },
    { source: { ...jobOptions.source, path: '' } },
    { source: { ...jobOptions.source, path: 'x'.repeat(513) } },
    { source: { ...jobOptions.source, name: '' } },
    { source: { ...jobOptions.source, sizeBytes: -1 } },
    { categories: [{ ...jobCategories[0], fields: [] }] },
    { categories: [{ ...jobCategories[0], etag: '' }] },
  ])
    refuses(
      userImportJobOptionsSchema,
      { ...jobOptions, ...fault },
      JSON.stringify(fault).slice(0, 80),
    );
});

test('S5-W2a a validated row holds the stored values, its changes, and the read time', () => {
  passes(userImportValidatedRowSchema, {
    ...validatedRow,
    googleRole: null,
    changes: [],
    warnings: [],
  });
  passes(userImportValidatedRowSchema, {
    ...validatedRow,
    read: false,
    userName: null,
    changes: [set('Homeroom', null, '305')],
  });
  for (const fault of [
    { row: 1 },
    { row: null },
    { read: 'yes' },
    { userName: 42 },
    { primaryEmail: 'no' },
    { orgUnitPath: 'Students' },
    { orgUnitPath: null },
    { googleRole: 'admin' },
    { changes: manyChanges(103) },
    { warnings: [''] },
    { x: null, warnings: ['x'.repeat(USER_IMPORT_WARNING_MAX_LENGTH + 1)] },
    { observedAt: null },
    { error: 'row-rejected' },
  ])
    refuses(
      userImportValidatedRowSchema,
      { ...validatedRow, ...fault },
      JSON.stringify(fault).slice(0, 80),
    );
});

test('S5-W2a a refused row holds the cells of the file and at least one reason', () => {
  passes(userImportRefusedRowSchema, { ...refusedRow, observedAt: null });
  passes(userImportRefusedRowSchema, {
    ...refusedRow,
    read: false,
    userName: '',
    primaryEmail: '',
    reasons: [
      reason(
        'user-id-missing',
        'User ID',
        null,
        'This row has no User ID. Import changes existing users only.',
      ),
    ],
  });
  for (const fault of [
    { error: 'failed' },
    { reasons: [] },
    { userName: null },
    { primaryEmail: null },
    { userName: 7 },
    { read: 'true' },
    { row: 1 },
    { something: 1 },
  ])
    refuses(
      userImportRefusedRowSchema,
      { ...refusedRow, ...fault },
      JSON.stringify(fault).slice(0, 80),
    );
});

test('S5-W2a the step index holds the four values of one batch and only version 1', () => {
  for (const fault of [
    { version: 2 },
    { version: '1' },
    { batches: [{ firstRow: 1, changes: 0, rejected: 0, warnings: 0 }] },
    { batches: [{ firstRow: null, changes: -1, rejected: 0, warnings: 0 }] },
    { batches: [{ firstRow: null, changes: 0, rejected: 0 }] },
    { batches: [{ firstRow: 2, changes: 1.5, rejected: 0, warnings: 0 }] },
  ])
    refuses(
      userImportStepIndexSchema,
      { ...stepIndex, ...fault },
      JSON.stringify(fault).slice(0, 80),
    );
  passes(userImportStepIndexSchema, { version: 1, batches: [] });
});

test('S5-W2a the outputs hold the counts, the refresh, the summary, and one source', () => {
  passes(userImportOutputsSchema, { ...importOutputs, counts: null });
  passes(userImportOutputsSchema, { ...importOutputs, refusal: null });
  passes(userImportOutputsSchema, {
    ...importOutputs,
    refusal: {
      code: 'source-expired',
      text: 'The uploaded file is no longer stored.',
    },
  });
  passes(userImportOutputsSchema, {
    ...importOutputs,
    source: { ...importOutputs.source, mode: 'sync-all-rows' },
  });
  for (const fault of [
    { counts: { ...report.counts, proposed: 11 } },
    { counts: { ...report.counts, unchanged: -1 } },
    { refresh: { staleUsersRead: -1, oldestObservedAt: null } },
    { summary: { ...report.summary, googleAdministrators: -1 } },
    { warnings: -1 },
    { refusal: { code: 'other', text: 'No.' } },
    { refusal: { code: 'header-refused', text: '' } },
    { refusal: { code: 'header-refused' } },
    { source: { ...importOutputs.source, name: '' } },
    { source: { ...importOutputs.source, mode: 'sync' } },
    { source: { ...importOutputs.source, sizeBytes: -1 } },
  ])
    refuses(
      userImportOutputsSchema,
      { ...importOutputs, ...fault },
      JSON.stringify(fault).slice(0, 80),
    );
});

test('S5-B6 importUsers.json is strict and names each user once with at least one change', () => {
  const valid = {
    version: 1,
    notRun: 2,
    users: [
      { userId: 'user-1', userName: 'Lee Tran', changes: 3 },
      { userId: 'user-2', userName: null, changes: 1 },
    ],
  };
  passes(userImportJobUsersSchema, valid);
  refuses(
    userImportJobUsersSchema,
    { ...valid, extra: true },
    'an extra root key',
  );
  refuses(
    userImportJobUsersSchema,
    { ...valid, version: 2 },
    'another version',
  );
  refuses(
    userImportJobUsersSchema,
    { ...valid, users: [{ ...valid.users[0], changes: 0 }] },
    'no change',
  );
  refuses(
    userImportJobUsersSchema,
    {
      ...valid,
      users: [valid.users[0], valid.users[0]],
    },
    'a repeated user',
  );
  refuses(
    userImportJobUsersSchema,
    {
      ...valid,
      users: [{ ...valid.users[0], values: { Year: '2026' } }],
    },
    'an attribute value in the file',
  );
  refuses(
    userImportJobUsersSchema,
    { ...valid, notRun: -1 },
    'a negative notRun',
  );
});

test('S5-W2a the split row texts and the administrator warning hold their drafted words', () => {
  assert.deepEqual(USER_IMPORT_SPLIT_ROW_TEXTS, {
    outsideColumns:
      'This row has a value outside the columns. Open the CSV file with the comma as its only separator.',
    blankUnit:
      'The Organization unit cell is blank, and the file has an unknown column. Write the unit path, and open the CSV file with the comma as its only separator.',
  });
  assert.equal(
    USER_IMPORT_ADMINISTRATOR_WARNING,
    'This user is a Google administrator. Review the change before you execute.',
  );
  passes(userImportReasonSchema, {
    code: 'value-damaged',
    column: null,
    submittedValue: 'tail',
    text: USER_IMPORT_SPLIT_ROW_TEXTS.outsideColumns,
  });
  passes(userImportReasonSchema, {
    code: 'value-damaged',
    column: 'Organization unit',
    submittedValue: null,
    text: USER_IMPORT_SPLIT_ROW_TEXTS.blankUnit,
  });
});
