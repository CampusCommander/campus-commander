import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  DEPROVISION_REASON_LABELS,
  DEPROVISION_REASONS,
  DEVICE_UPDATE_FIELD_LABELS,
  DEVICE_UPDATE_FIELD_LIMITS,
  deviceUpdateChangeSchema,
} from './devices.ts';
import {
  DEVICE_DEPROVISION_CODES,
  DEVICE_DEPROVISION_REASON_CODES,
  DEVICE_EDIT_CLEAR_TOKEN,
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION,
  DEVICE_IMPORT_MODES,
  DEVICE_IMPORT_MODE_DEFAULT,
  DEVICE_IMPORT_MODE_LABELS,
  DEVICE_STATUS_CELL_CODES,
  DEVICE_STATUS_CELL_REFUSAL,
  GOOGLE_DEVICE_STATUSES,
  deviceEditCanonicalFieldValue,
  deviceEditCanonicalStatusCell,
  deviceEditCanonicalValue,
  deviceEditChecksumIsWellFormed,
  deviceEditColumnRoleSchema,
  deviceEditEscapeCell,
  deviceEditFieldCellIntent,
  deviceEditFieldChange,
  deviceEditFileValue,
  deviceEditRowChecksum,
  deviceEditRowChecksumValues,
  deviceEditStatusCellIntent,
  deviceEditUnescapeCell,
  deviceImportModeSchema,
  deviceReportFileValue,
  matchDeviceEditHeaders,
} from './device-edit-template.ts';
import {
  asciiOf,
  ordinaryTexts,
  refusedTexts,
  splitFormulas,
} from './spreadsheet.fixture.mjs';

const columns = DEVICE_EDIT_TEMPLATE_COLUMNS;
const column = (key) => {
  const found = columns.find((entry) => entry.key === key);
  assert.notEqual(found, undefined);
  return found;
};
const goldenRow = {
  deviceId: 'DEV-0001',
  status: 'ACTIVE',
  annotatedAssetId: 'A-00042',
  annotatedLocation: 'Main Office',
  annotatedUser: 'jdoe@example.org',
  notes: 'Line one\nLine two',
  orgUnitPath: '/Schools/East/Main',
};
const row = (overrides) => ({ ...goldenRow, ...overrides });
const fields = [
  'annotatedAssetId',
  'annotatedLocation',
  'annotatedUser',
  'notes',
  'orgUnitPath',
];
const statusOf = (cell) => deviceEditStatusCellIntent(cell);
const changeOf = (field, cell) => deviceEditFieldChange(field, cell);

test('the template holds the ten columns of section 7.1 in template order', () => {
  assert.equal(DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION, 1);
  assert.deepEqual(
    columns.map((entry) => entry.key),
    [
      'deviceId',
      'serialNumber',
      'model',
      'status',
      'annotatedAssetId',
      'annotatedLocation',
      'annotatedUser',
      'notes',
      'orgUnitPath',
      'checksum',
    ],
  );
  assert.deepEqual(
    columns.map((entry) => entry.role),
    [
      'identity',
      'context',
      'context',
      'editable',
      'editable',
      'editable',
      'editable',
      'editable',
      'editable',
      'checksum',
    ],
  );
  assert.deepEqual(
    columns.filter((entry) => entry.checksummed).map((entry) => entry.key),
    [
      'deviceId',
      'status',
      'annotatedAssetId',
      'annotatedLocation',
      'annotatedUser',
      'notes',
      'orgUnitPath',
    ],
  );
  assert.deepEqual(DEVICE_EDIT_TEMPLATE_HEADERS, [
    'Device ID',
    'Serial number',
    'Model',
    'Status',
    'Asset tag',
    'Annotated location',
    'Annotated user',
    'Notes',
    'Organization unit',
    'Checksum',
  ]);
  for (const entry of columns)
    assert.equal(
      deviceEditColumnRoleSchema.safeParse(entry.role).success,
      true,
    );
});

test('the five field headers are the labels and the limits stay in devices.ts', () => {
  const editable = columns.filter((entry) => entry.field !== undefined);
  assert.deepEqual(
    editable.map((entry) => entry.field),
    [
      'annotatedAssetId',
      'annotatedLocation',
      'annotatedUser',
      'notes',
      'orgUnitPath',
    ],
  );
  for (const entry of editable) {
    assert.equal(entry.header, DEVICE_UPDATE_FIELD_LABELS[entry.field]);
    assert.equal(
      Number.isInteger(DEVICE_UPDATE_FIELD_LIMITS[entry.field]),
      true,
    );
    // No column copies a field rule. The change schema reads the limit.
    assert.deepEqual(Object.keys(entry).sort(), [
      'checksummed',
      'field',
      'header',
      'key',
      'role',
    ]);
  }
  assert.equal(column('status').field, undefined);
  assert.deepEqual(Object.keys(column('deviceId')).sort(), [
    'checksummed',
    'header',
    'key',
    'role',
  ]);
});

test('the import modes of section 8.5 export their schema', () => {
  assert.deepEqual(DEVICE_IMPORT_MODES, ['sync-changes', 'sync-all-rows']);
  assert.equal(DEVICE_IMPORT_MODE_DEFAULT, 'sync-changes');
  assert.deepEqual(DEVICE_IMPORT_MODE_LABELS, {
    'sync-changes': 'Sync changes',
    'sync-all-rows': 'Sync all rows',
  });
  for (const mode of DEVICE_IMPORT_MODES) {
    assert.equal(deviceImportModeSchema.safeParse(mode).success, true);
    assert.equal(DEVICE_IMPORT_MODE_LABELS[mode].length > 0, true);
  }
  for (const mode of ['sync', 'Sync changes', '', 'sync-all'])
    assert.equal(deviceImportModeSchema.safeParse(mode).success, false);
});

test('the four reason codes derive from DEPROVISION_REASONS with their labels', () => {
  assert.deepEqual(DEPROVISION_REASONS, [
    'DEPROVISION_REASON_RETIRING_DEVICE',
    'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT',
    'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
    'DEPROVISION_REASON_UPGRADE_TRANSFER',
  ]);
  assert.deepEqual(
    DEVICE_DEPROVISION_CODES.map((entry) => entry.code),
    [
      'RETIRING_DEVICE',
      'DIFFERENT_MODEL_REPLACEMENT',
      'SAME_MODEL_REPLACEMENT',
      'UPGRADE_TRANSFER',
    ],
  );
  assert.deepEqual(DEVICE_DEPROVISION_REASON_CODES, [
    'RETIRING_DEVICE',
    'DIFFERENT_MODEL_REPLACEMENT',
    'SAME_MODEL_REPLACEMENT',
    'UPGRADE_TRANSFER',
  ]);
  for (const entry of DEVICE_DEPROVISION_CODES) {
    assert.equal(`DEPROVISION_REASON_${entry.code}`, entry.reason);
    assert.equal(entry.label, DEPROVISION_REASON_LABELS[entry.reason]);
  }
});

test('a golden vector pins the checksum of one fixed row', async () => {
  const input =
    '[1,"DEV-0001","ACTIVE","A-00042","Main Office","jdoe@example.org","Line one\\nLine two","/schools/east/main"]';
  const digest = createHash('sha256').update(input, 'utf8').digest();
  const firstBytes = digest.subarray(0, 16);
  assert.equal(firstBytes.toString('base64url').length, 22);
  const expected = `1.${firstBytes.toString('base64url')}`;
  assert.equal(DEVICE_EDIT_TEMPLATE_SCHEMA_VERSION, 1);
  assert.equal(JSON.stringify(deviceEditRowChecksumValues(goldenRow)), input);
  assert.deepEqual(deviceEditRowChecksumValues(goldenRow), JSON.parse(input));
  assert.equal(await deviceEditRowChecksum(goldenRow), expected);
  assert.equal(expected.length, 24);
  assert.equal(/^1\.[A-Za-z0-9_-]{22}$/.test(expected), true);
  assert.equal(deviceEditChecksumIsWellFormed(expected), true);
});

test('canonical text unifies line ends and Unicode and keeps inner spaces', () => {
  assert.equal(deviceEditCanonicalValue(''), '');
  assert.equal(deviceEditCanonicalValue('   '), '');
  assert.equal(deviceEditCanonicalValue('\t\r\n'), '');
  assert.equal(
    deviceEditCanonicalValue('Line one\r\nLine two'),
    'Line one\nLine two',
  );
  assert.equal(
    deviceEditCanonicalValue('Line one\rLine two'),
    'Line one\nLine two',
  );
  assert.equal(
    deviceEditCanonicalValue('Line one\nLine two'),
    'Line one\nLine two',
  );
  assert.equal(deviceEditCanonicalValue('Cafe\u0301'), 'Caf\u00e9');
  assert.equal(deviceEditCanonicalValue(' Room 12 '), ' Room 12 ');
  assert.equal(
    deviceEditCanonicalValue('He said "hello", twice.'),
    'He said "hello", twice.',
  );
  assert.equal(deviceEditCanonicalValue('0001234'), '0001234');
  // The Status cell keeps its letter case and drops its outer spaces.
  assert.equal(deviceEditCanonicalStatusCell(' ACTIVE '), 'ACTIVE');
  assert.equal(deviceEditCanonicalStatusCell(' active '), 'active');
  // An Organization unit path compares without case.
  assert.equal(
    deviceEditCanonicalFieldValue('orgUnitPath', '/Schools/East/Main'),
    '/schools/east/main',
  );
  assert.equal(
    deviceEditCanonicalFieldValue('annotatedLocation', ' Main Office '),
    ' Main Office ',
  );
});

test('NFC and NFD, CRLF and CR and LF, and path case give one checksum', async () => {
  const base = await deviceEditRowChecksum(goldenRow);
  assert.equal(
    base,
    await deviceEditRowChecksum(row({ notes: 'Line one\r\nLine two' })),
  );
  assert.equal(
    base,
    await deviceEditRowChecksum(row({ notes: 'Line one\rLine two' })),
  );
  assert.equal(
    base,
    await deviceEditRowChecksum(row({ notes: 'Line one\nLine two' })),
  );
  assert.equal(
    base,
    await deviceEditRowChecksum(row({ orgUnitPath: '/schools/EAST/main' })),
  );
  assert.equal(
    base,
    await deviceEditRowChecksum(row({ orgUnitPath: '/SCHOOLS/EAST/MAIN' })),
  );
  const composed = await deviceEditRowChecksum(row({ notes: 'Caf\u00e9' }));
  const decomposed = await deviceEditRowChecksum(row({ notes: 'Cafe\u0301' }));
  assert.equal(composed, decomposed);
  assert.notEqual(
    composed,
    await deviceEditRowChecksum(row({ notes: 'Cafe' })),
  );
  // A four-byte character takes part in the digest and a trailing space counts.
  const music = '\u{1D306}';
  assert.equal(
    await deviceEditRowChecksum(row({ notes: music })),
    await deviceEditRowChecksum(row({ notes: music })),
  );
  assert.notEqual(
    await deviceEditRowChecksum(row({ notes: music })),
    await deviceEditRowChecksum(row({ notes: `${music} ` })),
  );
});

test('a clear and a blank give two checksums, and a clear token has one form', async () => {
  const blank = await deviceEditRowChecksum(row({ notes: '' }));
  const clear = await deviceEditRowChecksum(
    row({ notes: DEVICE_EDIT_CLEAR_TOKEN }),
  );
  assert.notEqual(blank, clear);
  assert.equal(clear, await deviceEditRowChecksum(row({ notes: '[CLEAR]' })));
  assert.equal(
    clear,
    await deviceEditRowChecksum(row({ notes: '  [Clear]  ' })),
  );
  assert.notEqual(
    await deviceEditRowChecksum(row({ notes: '[ clear ]' })),
    clear,
  );
  assert.equal(
    deviceEditRowChecksumValues(row({ notes: '[CLEAR]' }))[6],
    DEVICE_EDIT_CLEAR_TOKEN,
  );
});

test('the status cell changes the checksum and a blank does not add a value', async () => {
  const active = await deviceEditRowChecksum(row({ status: 'ACTIVE' }));
  assert.notEqual(
    active,
    await deviceEditRowChecksum(row({ status: 'DISABLED' })),
  );
  assert.notEqual(
    active,
    await deviceEditRowChecksum(row({ status: 'DEPROVISIONED' })),
  );
  assert.equal(
    active,
    await deviceEditRowChecksum(row({ status: ' ACTIVE ' })),
  );
  assert.notEqual(
    await deviceEditRowChecksum(row({ status: 'active' })),
    active,
  );
  assert.equal(deviceEditRowChecksumValues(row({ status: '' }))[2], '');
});

test('a null cell is empty text at the canonical boundary (section 8.2)', async () => {
  // Section 8.2: null, empty text, and spaces only become empty text.
  assert.equal(deviceEditCanonicalValue(null), '');
  assert.equal(deviceEditCanonicalStatusCell(null), '');
  for (const field of fields)
    assert.equal(deviceEditCanonicalFieldValue(field, null), '', field);
  const emptyRow = {
    deviceId: 'DEV-0001',
    status: null,
    annotatedAssetId: null,
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    orgUnitPath: null,
  };
  assert.deepEqual(deviceEditRowChecksumValues(emptyRow), [
    1,
    'DEV-0001',
    '',
    '',
    '',
    '',
    '',
    '',
  ]);
  // A null cell, an empty cell, and a spaces-only cell give one checksum.
  const goldenBlank = await deviceEditRowChecksum(row({ notes: '' }));
  assert.equal(await deviceEditRowChecksum(row({ notes: null })), goldenBlank);
  assert.equal(await deviceEditRowChecksum(row({ notes: '   ' })), goldenBlank);
  for (const field of fields) {
    const empty = await deviceEditRowChecksum(row({ [field]: '' }));
    assert.equal(
      await deviceEditRowChecksum(row({ [field]: null })),
      empty,
      field,
    );
    assert.equal(
      await deviceEditRowChecksum(row({ [field]: ' \t ' })),
      empty,
      field,
    );
    // The clear token keeps its own value in every position.
    assert.notEqual(
      await deviceEditRowChecksum(row({ [field]: DEVICE_EDIT_CLEAR_TOKEN })),
      empty,
      field,
    );
  }
  const blankStatus = await deviceEditRowChecksum(row({ status: '' }));
  assert.equal(await deviceEditRowChecksum(row({ status: null })), blankStatus);
  assert.equal(
    await deviceEditRowChecksum(row({ status: '   ' })),
    blankStatus,
  );
  assert.equal(deviceEditRowChecksumValues(row({ status: null }))[2], '');
});

test('a row with quotes, commas, and leading zeros keeps its values', async () => {
  const special = row({
    annotatedAssetId: '0001234',
    annotatedLocation: 'Room 12, Building A',
    notes: 'He said "hello", twice.\nRoom 12.',
  });
  assert.deepEqual(deviceEditRowChecksumValues(special), [
    1,
    'DEV-0001',
    'ACTIVE',
    '0001234',
    'Room 12, Building A',
    'jdoe@example.org',
    'He said "hello", twice.\nRoom 12.',
    '/schools/east/main',
  ]);
  const cell = await deviceEditRowChecksum(special);
  assert.equal(deviceEditChecksumIsWellFormed(cell), true);
  assert.equal(
    cell,
    await deviceEditRowChecksum(
      row({ ...special, notes: 'He said "hello", twice.\nRoom 12.' }),
    ),
  );
});

test('each row of the status table maps to its effect', () => {
  assert.deepEqual(statusOf(''), {
    ok: true,
    intent: { intent: 'none', status: null },
  });
  assert.deepEqual(statusOf('   '), {
    ok: true,
    intent: { intent: 'none', status: null },
  });
  assert.deepEqual(statusOf(' ACTIVE '), {
    ok: true,
    intent: { intent: 'reenable' },
  });
  assert.deepEqual(statusOf('DISABLED'), {
    ok: true,
    intent: { intent: 'disable' },
  });
  for (const status of GOOGLE_DEVICE_STATUSES) {
    const result = statusOf(status);
    assert.equal(result.ok, true, status);
    if (status === 'ACTIVE')
      assert.equal(result.intent.intent, 'reenable', status);
    else if (status === 'DISABLED')
      assert.equal(result.intent.intent, 'disable', status);
    else {
      assert.deepEqual(result.intent, { intent: 'none', status }, status);
    }
  }
  for (const entry of DEVICE_DEPROVISION_CODES) {
    assert.deepEqual(statusOf(`DEPROVISION:${entry.code}`), {
      ok: true,
      intent: { intent: 'deprovision', reason: entry.reason },
    });
    assert.deepEqual(statusOf(`  DEPROVISION:${entry.code} `), {
      ok: true,
      intent: { intent: 'deprovision', reason: entry.reason },
    });
  }
});

test('a Status cell that holds no code rejects and names the code list', () => {
  for (const cell of [
    'DISABLD',
    'DEPROVISION:FOO',
    '[clear]',
    '[CLEAR]',
    'ENABLED',
  ]) {
    const result = statusOf(cell);
    assert.equal(result.ok, false, cell);
    assert.equal(result.reason, DEVICE_STATUS_CELL_REFUSAL, cell);
    for (const name of [
      'ACTIVE',
      'DISABLED',
      'DEPROVISION:',
      ...DEVICE_DEPROVISION_REASON_CODES,
    ])
      assert.equal(result.reason.includes(name), true, `${cell} names ${name}`);
  }
  // An export-only Google value requests nothing and does not reject.
  assert.deepEqual(statusOf('DEPROVISIONED'), {
    ok: true,
    intent: { intent: 'none', status: 'DEPROVISIONED' },
  });
});

test('a Status cell that differs only by letter case leads with the upper-case code', () => {
  const reason = (code) =>
    `Status codes are upper case. Write ${code}. ${DEVICE_STATUS_CELL_REFUSAL}`;
  for (const [cell, code] of [
    ['active', 'ACTIVE'],
    ['Active', 'ACTIVE'],
    ['Disabled', 'DISABLED'],
    ['deprovision:retiring_device', 'DEPROVISION:RETIRING_DEVICE'],
  ]) {
    const result = statusOf(cell);
    assert.equal(result.ok, false, cell);
    assert.equal(result.reason, reason(code), cell);
  }
  // A Google status in another letter case also names its upper-case form.
  assert.equal(statusOf('deprovisioned').reason, reason('DEPROVISIONED'));
});

test('a Status cell that holds DEPROVISION alone names the missing reason code', () => {
  for (const cell of [
    'DEPROVISION',
    'DEPROVISION:',
    'deprovision',
    ' deprovision: ',
  ]) {
    const result = statusOf(cell);
    assert.equal(result.ok, false, cell);
    assert.equal(
      result.reason,
      `DEPROVISION needs a reason code. ${DEVICE_STATUS_CELL_REFUSAL}`,
      cell,
    );
  }
});

test('a Status cell that names no known code keeps the code list alone', () => {
  for (const cell of ['DISABLD', 'DEPROVISION:FOO', '[clear]', 'ENABLED']) {
    const result = statusOf(cell);
    assert.equal(result.ok, false, cell);
    assert.equal(result.reason, DEVICE_STATUS_CELL_REFUSAL, cell);
  }
});

test('the Status cell codes of section 7.5 are listed for the import sheet', () => {
  assert.deepEqual(DEVICE_STATUS_CELL_CODES, [
    'ACTIVE',
    'DISABLED',
    'DEPROVISION:<reason code>',
  ]);
  assert.equal(
    DEVICE_STATUS_CELL_REFUSAL.includes('DEPROVISION:<reason code>'),
    true,
  );
});

test('a field cell keeps, clears, or assigns (section 7.3)', () => {
  assert.deepEqual(deviceEditFieldCellIntent(''), { intent: 'keep' });
  assert.deepEqual(deviceEditFieldCellIntent('   '), { intent: 'keep' });
  assert.deepEqual(deviceEditFieldCellIntent('[clear]'), { intent: 'clear' });
  assert.deepEqual(deviceEditFieldCellIntent('[CLEAR]'), { intent: 'clear' });
  assert.deepEqual(deviceEditFieldCellIntent(' [Clear] '), { intent: 'clear' });
  assert.deepEqual(deviceEditFieldCellIntent(' Room 12 '), {
    intent: 'assign',
    value: ' Room 12 ',
  });
  assert.deepEqual(deviceEditFieldCellIntent('[ clear ]'), {
    intent: 'assign',
    value: '[ clear ]',
  });
});

test('a read-only cell keeps the stored value in each editable column', () => {
  for (const token of ['[read only]', ' [READ ONLY] ', '[Read only]\n']) {
    assert.deepEqual(deviceEditFieldCellIntent(token), { intent: 'keep' });
    for (const field of fields)
      assert.deepEqual(changeOf(field, token), { ok: true, change: null });
    assert.deepEqual(statusOf(token), {
      ok: true,
      intent: { intent: 'none', status: null },
    });
  }
  // A text with the token in it is a value.
  assert.deepEqual(deviceEditFieldCellIntent('[read only] Room 12'), {
    intent: 'assign',
    value: '[read only] Room 12',
  });
  assert.equal(statusOf('[read only] ACTIVE').ok, false);
});

test('a field change passes deviceUpdateChangeSchema or returns its reason', () => {
  assert.deepEqual(changeOf('notes', ''), { ok: true, change: null });
  const assign = changeOf('notes', 'Room 12\nSecond line');
  assert.deepEqual(assign, {
    ok: true,
    change: {
      field: 'notes',
      mode: 'replace',
      value: 'Room 12\nSecond line',
    },
  });
  assert.equal(deviceUpdateChangeSchema.safeParse(assign.change).success, true);
  const spaced = changeOf('annotatedUser', ' Room 12 ');
  assert.deepEqual(spaced.change.value, ' Room 12 ');
  for (const field of ['annotatedLocation', 'annotatedUser', 'notes']) {
    const clear = changeOf(field, '[clear]');
    assert.deepEqual(clear, { ok: true, change: { field, mode: 'clear' } });
    assert.equal(
      deviceUpdateChangeSchema.safeParse(clear.change).success,
      true,
    );
  }
  for (const field of ['annotatedAssetId', 'orgUnitPath']) {
    const clear = changeOf(field, '[clear]');
    assert.equal(clear.ok, false, field);
    assert.equal(
      clear.reason.includes(DEVICE_UPDATE_FIELD_LABELS[field]),
      true,
    );
    assert.equal(clear.reason.includes('cannot be cleared'), true);
  }
  const move = changeOf('orgUnitPath', '/Schools/East/Main');
  assert.deepEqual(move, {
    ok: true,
    change: {
      field: 'orgUnitPath',
      mode: 'move',
      value: '/Schools/East/Main',
    },
  });
  assert.equal(deviceUpdateChangeSchema.safeParse(move.change).success, true);
  const noPath = changeOf('orgUnitPath', 'Schools/East');
  assert.equal(noPath.ok, false);
  assert.equal(noPath.reason.includes('Organization unit'), true);
  assert.equal(noPath.reason.includes('starts with /'), true);
  // The limits come from DEVICE_UPDATE_FIELD_LIMITS.
  for (const field of [
    'annotatedAssetId',
    'annotatedLocation',
    'annotatedUser',
    'notes',
    'orgUnitPath',
  ]) {
    const limit = DEVICE_UPDATE_FIELD_LIMITS[field];
    const atLimit =
      field === 'orgUnitPath' ? `/${'a'.repeat(limit - 1)}` : 'a'.repeat(limit);
    const overLimit =
      field === 'orgUnitPath' ? `/${'a'.repeat(limit)}` : 'a'.repeat(limit + 1);
    assert.equal(changeOf(field, atLimit).ok, true, field);
    const refused = changeOf(field, overLimit);
    assert.equal(refused.ok, false, field);
    assert.equal(refused.reason.includes(String(limit)), true, field);
  }
});

test('a clear of Asset tag or Organization unit reads its own reason', () => {
  assert.deepEqual(changeOf('annotatedAssetId', '[clear]'), {
    ok: false,
    reason:
      'Asset tag cannot be cleared. Write a new tag, or leave the cell blank to keep the current tag.',
  });
  assert.deepEqual(changeOf('orgUnitPath', '[clear]'), {
    ok: false,
    reason:
      'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
  });
  // A clear token in any letter case gives the same reason, as the cell intent does.
  assert.deepEqual(
    changeOf('annotatedAssetId', ' [CLEAR] '),
    changeOf('annotatedAssetId', '[clear]'),
  );
  // Every other refusal keeps the schema message, with no added sentence.
  const tagLimit = DEVICE_UPDATE_FIELD_LIMITS.annotatedAssetId;
  const pathLimit = DEVICE_UPDATE_FIELD_LIMITS.orgUnitPath;
  assert.deepEqual(changeOf('annotatedAssetId', 'a'.repeat(tagLimit + 1)), {
    ok: false,
    reason: `Asset tag holds 1 to ${tagLimit} characters.`,
  });
  assert.deepEqual(changeOf('orgUnitPath', 'Schools/East'), {
    ok: false,
    reason: `Organization unit needs a path that starts with / and holds at most ${pathLimit} characters.`,
  });
});

test('the formula escape round trip restores each value', () => {
  for (const value of [
    '=SUM(A1:A2)',
    '+1',
    '-1',
    '@example.org',
    '\tHello',
    '\rHello',
    '\r\nHello',
    '\t\tHello',
    '-2,000',
  ])
    assert.equal(
      deviceEditUnescapeCell(deviceEditEscapeCell(value)),
      value,
      value,
    );
  for (const value of ['=SUM(A1:A2)', '+1', '-1', '@x', '\tHello', '\rHello'])
    assert.equal(deviceEditEscapeCell(value), `\t${value}`, value);
  assert.equal(deviceEditEscapeCell('Room 12'), 'Room 12');
  assert.equal(deviceEditEscapeCell(''), '');
  assert.equal(deviceEditUnescapeCell('Room 12'), 'Room 12');
  assert.equal(deviceEditUnescapeCell(''), '');
  // A value that a person starts with a tab and another character stays unchanged.
  assert.equal(deviceEditUnescapeCell('\tHello'), '\tHello');
  assert.equal(deviceEditUnescapeCell('\t'), '\t');
  // The export tab of a value that starts with a tab is removed once.
  assert.equal(deviceEditUnescapeCell('\t\tHello'), '\tHello');
});

test('the reader takes one leading space for the guard, and the writer keeps each stored space', () => {
  const values = ['=NOW()', '+1', '-1', '@x', '-A2', ' =NOW()', '  - bag'];
  for (const value of values) {
    const cell = deviceEditEscapeCell(value);
    assert.equal(cell, `\t${value}`);
    // Excel reads the tab of an .ods file as a space.
    for (const read of [cell, ` ${value}`])
      assert.equal(deviceEditUnescapeCell(read), value, JSON.stringify(read));
  }
  // A space before another text is a part of the value.
  for (const value of [' North', '  Room 12', ' ', ' [clear]', ' #1']) {
    assert.equal(deviceEditEscapeCell(value), value);
    assert.equal(deviceEditUnescapeCell(value), value);
  }
});

/** A cell with one line between two harmless lines. */
const between = (line) => `Loaner\n${line}\nBack in cart 4`;

test('a value with a later line that can name a device leaves as read only', () => {
  for (const line of [
    ...['device-9', 'DEVICE_9', '9', 'Repaired', '2026-03-01', '-----'],
    // A program can drop spaces, tabs, and quotes.
    ...['\tdevice-9', ' device-9 ', '\u00a0device-9', '"device-9', '\'"dev'],
    ...["'device-9'", "'dev'ice-9", '" \' device-9 \' "'],
    // The rest of the line plays no part, also with another separator and with a checksum.
    ...['device-9,,,DISABLED,', 'device-9 ,x', "'device-9',,,DISABLED,"],
    ...['device-9;;;DISABLED;', 'device-9\t\t\tDISABLED\t', 'device-9 \t On'],
    'device-9,,,DISABLED,,,,,,1.aB3-dE5_gH7-jK9_mN1pQr',
    // A program that merges separators can drop those at the start of the line.
    ...[',device-9,x,x,DISABLED,', ' ;; "device-9"', ',=A2', ",'- bag"],
    // A formula that can give the text of another cell.
    ...['=A2', '=2:2', '+A2', '@CHAR(50)', ' =A2', '"=A2', "'='A2"],
    ...['-0&A2', '- 0 & A2', '--4&"a9"', "'-IF(1,0)&A2'"],
    // As the quote sign, the apostrophe joins the next cells of the row to the formula.
    ...["'--LEN(", "'- bag", '"\' -4', "'\u2022 bag"],
    // The cost: these lines name no device, and nothing tells them from an ID or a formula.
    ...['Returned, hinge broken', 'INC-0042', '\u2022', "Can't"],
    ...['+1 555 0100', '@front desk', '- keys & charger'],
  ])
    for (const value of [
      between(line),
      `Loaner\r${line}`,
      `Loaner\r\n${line}`,
      `\n${line}`,
    ])
      assert.equal(
        deviceEditFileValue(value),
        '[read only]',
        JSON.stringify(value),
      );
});

test('an ordinary value of several lines stays in the file', () => {
  for (const line of [
    ...['Screen replaced', 'Back in cart 4, shelf 2', 'Room 12; shelf 2'],
    ...['- charger missing', '\u2022 charger missing', '\u2013 no charger'],
    ...['* charger', '\u2014 \u2014', '(555) 0100', '3/4/2026', '50%'],
    ...['Status: broken', 'Returned.', 'a/b', 'Zo\u00eb', '', '  ', '"', ','],
    // Device ID is the first column, so only the first cell of a line can name a device.
    ...['x y,device-9,,DISABLED,', ', and no charger'],
  ]) {
    const value = between(line);
    assert.equal(deviceEditFileValue(value), value, JSON.stringify(line));
  }
  // The first line never starts a row.
  for (const value of ['device-9', 'device-9,,,DISABLED,\nRoom 12', '=A2', ''])
    assert.equal(deviceEditFileValue(value), value);
});

test('a value that a split can run as a formula leaves as read only, also in a report', () => {
  const holds = (value, expected) => {
    for (const write of [deviceEditFileValue, deviceReportFileValue])
      assert.equal(write(value), expected, JSON.stringify(value));
  };
  for (const value of [
    ...splitFormulas.map(([, text]) => text),
    ...refusedTexts,
    // A dash line with an operator behind its last word joins the next cell.
    ...['Loaner bag\n- charger -', 'Loaner bag\n- charger /'],
  ])
    holds(value, '[read only]');
  for (const value of ordinaryTexts) holds(value, value);
  // The text import runs a formula in each cell of a later line, not only in the first one.
  for (const line of [
    ...['=A2', '+A2', '@A2', ' "=A2', 'x y,=A2', 'x y, "=A2,z', 'x y;+A2'],
    // Tab can end a cell too.
    ...['x y\t=A2', 'x y\t"+A2\tz'],
    // At `;` alone, the line is one cell up to its first `;`, so a comma stands inside the formula.
    ...['+5,5&A2', '- charger,OFFSET(A2,1,0)', '- charger,A2'],
    // The cost of that rule: a comma between two numbers with a sign.
    '-0.5, +1 555 0100',
    // With a minus sign: a cell, a function, another sheet, and a program.
    ...[
      '-A2',
      '- A2',
      '--A2',
      '- room A2',
      'x y,-A2,z',
      '- A:A',
      '- \uff21\uff12',
    ],
    ...[
      '-SUM(A2:A3)',
      '- NOW()',
      "-'S'!A1",
      '-S!A1',
      "-x|'y'!A1",
      '-"x"',
      '-[1]',
    ],
    // A look-alike comma, a look-alike sign, and a look-alike line end before the cell.
    ...['x y\uff0c=A2', 'x y,\uff1dA2', '- x\u2028A2'],
    // An apostrophe behind a space opens the name of a sheet, also in the next cell.
    ...["- x 's", "- 's", "- x's 's"],
  ])
    for (const value of [between(line), `x y\r${line}`, `\n${line}\nx y`])
      holds(value, '[read only]');
  // Excel reads these words as names and shows #NAME?, or it keeps the text.
  for (const line of [
    ...['- charger missing', '- charger', '- charger missing; cable ok'],
    ...['  - charger missing', '- 2 keys', '- room 12', "- it's broken"],
    ...['- w/o case, hinge ok', '- hinge-side crack.', '- Cafe\u0301'],
    ...['- \u5b66', '- charger missing, screen cracked', "- the kids' bag"],
    ...["- the 90's bag", "- Cafe\u0301's bag", '- charger\tcable'],
  ])
    holds(between(line), between(line));
  // No import reads a report, so it keeps a line that names a device.
  const reported = ['device-9,,,DISABLED,x', '+1 555 0100, ask for Ana'];
  for (const line of reported.map(between)) {
    assert.equal(deviceReportFileValue(line), line);
    assert.equal(deviceEditFileValue(line), '[read only]');
  }
});

test('a look-alike character at any place of a planted line counts as its ASCII character', () => {
  const formsOf = (ascii) =>
    [...asciiOf].filter(([, to]) => to === ascii).map(([from]) => from);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let count = 0;
  for (const value of [
    `x y\n${letters}_${letters.toLowerCase()}-0123456789`,
    ...['x y\rdevice-9,x', 'x y\ndevice-9;x', 'x y\ndevice-9\tOn it'],
    ...[
      'x y\n\t"\' device-9',
      'x y\n=A2',
      'x y\n+A2',
      'x y\n@A2',
      'x y\n-0&A2',
    ],
  ])
    for (const [index, ascii] of [...value].entries())
      for (const form of formsOf(ascii)) {
        const planted = value.slice(0, index) + form + value.slice(index + 1);
        const name = JSON.stringify(planted);
        assert.equal(deviceEditFileValue(planted), '[read only]', name);
        count += 1;
      }
  assert.ok(count > 300, String(count));
  // A look-alike line end can stand inside a formula, with another look-alike behind it.
  for (const end of '\u2028\u2029\uf10a\uf10d')
    for (const line of [`-(1)${end}\uff06A2`, `\uf109\uff0d(1)${end}&A2`])
      assert.equal(
        deviceEditFileValue(`x y\n${line}`),
        '[read only]',
        JSON.stringify(line),
      );
  // U+F100 becomes a NUL, and Excel drops it.
  assert.equal(deviceEditFileValue('x y\ndev\uf100ice-9'), '[read only]');
  // A value with one line stays, as it does in ASCII.
  assert.equal(deviceEditFileValue('device\u20109'), 'device\u20109');
});

test('a value that a program drops, or a part of it, leaves as read only', () => {
  for (const code of [0, 1, 8, 11, 12, 14, 31, 127, 133, 159, 0xfffe, 0xffff])
    for (const value of [
      `${String.fromCharCode(code)}=NOW()`,
      `Room ${String.fromCharCode(code)}12`,
      `x y\ndev${String.fromCharCode(code)}ice-9`,
    ])
      assert.equal(deviceEditFileValue(value), '[read only]', String(code));
  for (const value of ['Room\t12', 'Room 12\r\nShelf 2', 'Room\u200b12'])
    assert.equal(deviceEditFileValue(value), value);
  // Excel keeps 32,768 UTF-8 bytes of a cell, with the guard tab.
  const bytes = (count) => '\u5b66'.repeat(count / 3);
  for (const [value, stays] of [
    [`ab${bytes(32766)}`, true],
    [`abc${bytes(32766)}`, false],
    [`=${bytes(32766)}`, true],
    [`=b${bytes(32766)}`, false],
    [` =${bytes(32766)}`, false],
  ])
    assert.equal(deviceEditFileValue(value), stays ? value : '[read only]');
});

const templateHeaders = DEVICE_EDIT_TEMPLATE_HEADERS;

test('header matching maps each column behind Device ID in any order, letter case, and padding', () => {
  const direct = matchDeviceEditHeaders(templateHeaders);
  assert.equal(direct.ok, true);
  assert.deepEqual(
    direct.match.columns.map((entry) => entry.key),
    columns.map((entry) => entry.key),
  );
  assert.deepEqual(
    direct.match.columns.map((entry) => entry.index),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.deepEqual(direct.match.unknown, []);
  assert.deepEqual(direct.match.warnings, []);
  const [deviceId, ...others] = templateHeaders;
  const reordered = [deviceId, ...others.reverse()].map((header, index) =>
    index % 2 === 0 ? ` ${header.toUpperCase()} ` : header.toLowerCase(),
  );
  const shuffled = matchDeviceEditHeaders(reordered);
  assert.equal(shuffled.ok, true);
  for (const [position, entry] of shuffled.match.columns.entries()) {
    assert.equal(entry.key, columns[position].key);
    assert.equal(
      entry.index,
      position === 0 ? 0 : templateHeaders.length - position,
    );
  }
  // A byte order mark on the first header stays outside the match.
  const marked = templateHeaders.map((header, index) =>
    index === 0 ? `\uFEFF${header}` : header,
  );
  assert.equal(matchDeviceEditHeaders(marked).ok, true);
});

test('header matching refuses a file whose first column is not Device ID', () => {
  const [deviceId, serial, ...others] = templateHeaders;
  for (const headers of [
    [serial, deviceId, ...others],
    [...others, serial, deviceId],
    ['Grade', ...templateHeaders],
    ['', ...templateHeaders],
  ])
    for (const mode of DEVICE_IMPORT_MODES)
      assert.deepEqual(matchDeviceEditHeaders(headers, mode), {
        ok: false,
        reason: 'The Device ID column must be the first column of the file.',
      });
});

test('header matching refuses a missing column and names it', () => {
  const missingModel = matchDeviceEditHeaders(
    templateHeaders.filter((header) => header !== 'Model'),
  );
  assert.equal(missingModel.ok, false);
  assert.equal(missingModel.reason, 'The file is missing the Model column.');
  const missingChecksum = matchDeviceEditHeaders(templateHeaders.slice(0, -1));
  assert.equal(missingChecksum.ok, false);
  assert.equal(
    missingChecksum.reason,
    'The file is missing the Checksum column. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  const misspelled = matchDeviceEditHeaders(
    templateHeaders.map((header) =>
      header === 'Asset tag' ? 'Assett tag' : header,
    ),
  );
  assert.equal(misspelled.ok, false);
  assert.equal(misspelled.reason.includes('Asset tag'), true);
  const sparse = matchDeviceEditHeaders(['Device ID', 'Status', 'Checksum']);
  assert.equal(sparse.ok, false);
  assert.equal(
    sparse.reason,
    'The file is missing the Serial number, Model, Asset tag, Annotated location, Annotated user, Notes, and Organization unit columns.',
  );
});

test('a two-name missing list joins with and, and a longer list keeps the serial comma', () => {
  const without = (...headers) =>
    matchDeviceEditHeaders(
      templateHeaders.filter((header) => !headers.includes(header)),
    );
  const two = without('Device ID', 'Checksum');
  assert.equal(two.ok, false);
  assert.equal(
    two.reason,
    'The file is missing the Device ID and Checksum columns. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  const three = without('Device ID', 'Status', 'Checksum');
  assert.equal(three.ok, false);
  assert.equal(
    three.reason,
    'The file is missing the Device ID, Status, and Checksum columns. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  // A missing Checksum alone adds the mode sentence after the missing-column sentence.
  const checksum = without('Checksum');
  assert.equal(checksum.ok, false);
  assert.equal(
    checksum.reason,
    'The file is missing the Checksum column. Sync changes needs the Checksum column. Sync all rows ignores it.',
  );
  // Sync all rows ignores the Checksum column, so the same file passes the match.
  const allRows = matchDeviceEditHeaders(
    templateHeaders.filter((header) => header !== 'Checksum'),
    'sync-all-rows',
  );
  assert.equal(allRows.ok, true);
});

test('header matching refuses a duplicate header', () => {
  const duplicate = matchDeviceEditHeaders([...templateHeaders, 'Status']);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason.includes('Status'), true);
  assert.equal(duplicate.reason.includes('two'), true);
  assert.equal(duplicate.reason.includes('Remove one'), true);
  const byCase = matchDeviceEditHeaders(['device id', ...templateHeaders]);
  assert.equal(byCase.ok, false);
  assert.equal(byCase.reason.includes('Device ID'), true);
});

test('header matching refuses an unknown duplicate header in both modes', () => {
  for (const mode of [undefined, 'sync-changes', 'sync-all-rows']) {
    const identical = matchDeviceEditHeaders(
      [...templateHeaders, 'Grade', 'Grade'],
      mode,
    );
    assert.equal(identical.ok, false, String(mode));
    assert.equal(
      identical.reason,
      'The file holds two "Grade" columns, at positions 11 and 12. Remove one.',
      String(mode),
    );
    const byCase = matchDeviceEditHeaders(
      [...templateHeaders, ' Grade ', 'gRaDe'],
      mode,
    );
    assert.equal(byCase.ok, false, String(mode));
    assert.equal(byCase.reason.includes('Grade'), true);
    assert.equal(byCase.reason.includes('positions 11 and 12'), true);
    const blank = matchDeviceEditHeaders([...templateHeaders, '', '  '], mode);
    assert.equal(blank.ok, false, String(mode));
    assert.equal(blank.reason.includes('positions 11 and 12'), true);
    // One unknown column stays accepted, warned, and out of the mapping.
    const single = matchDeviceEditHeaders(
      [...templateHeaders, ' Grade '],
      mode,
    );
    assert.equal(single.ok, true, String(mode));
    assert.deepEqual(single.match.unknown, [{ header: ' Grade ', index: 10 }]);
    assert.equal(single.match.warnings.length, 1);
    assert.equal(
      single.match.columns.some((entry) => entry.header === ' Grade '),
      false,
    );
  }
});

test('header matching warns on an unknown column and keeps it out of the mapping', () => {
  const result = matchDeviceEditHeaders([...templateHeaders, 'Grade']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.match.unknown, [{ header: 'Grade', index: 10 }]);
  assert.equal(result.match.warnings.length, 1);
  assert.equal(result.match.warnings[0].includes('Grade'), true);
  assert.equal(
    result.match.columns.some((entry) => entry.header === 'Grade'),
    false,
  );
  assert.equal(result.match.columns.length, 10);
  const [deviceId, ...others] = templateHeaders;
  const spaced = matchDeviceEditHeaders([deviceId, '  Grade  ', ...others]);
  assert.equal(spaced.ok, true);
  assert.deepEqual(spaced.match.unknown, [{ header: '  Grade  ', index: 1 }]);
});

test('Checksum is optional in sync-all-rows only', () => {
  const withoutChecksum = templateHeaders.slice(0, -1);
  assert.equal(
    matchDeviceEditHeaders(withoutChecksum, 'sync-changes').ok,
    false,
  );
  const allRows = matchDeviceEditHeaders(withoutChecksum, 'sync-all-rows');
  assert.equal(allRows.ok, true);
  assert.deepEqual(
    allRows.match.columns.map((entry) => entry.key),
    [
      'deviceId',
      'serialNumber',
      'model',
      'status',
      'annotatedAssetId',
      'annotatedLocation',
      'annotatedUser',
      'notes',
      'orgUnitPath',
    ],
  );
  assert.equal(
    matchDeviceEditHeaders(templateHeaders, 'sync-all-rows').ok,
    true,
  );
  assert.equal(
    matchDeviceEditHeaders([...withoutChecksum, ' Extra '], 'sync-changes').ok,
    false,
  );
});

test('a checksum cell is well formed or malformed (section 8.3)', async () => {
  const cell = await deviceEditRowChecksum(goldenRow);
  assert.equal(deviceEditChecksumIsWellFormed(cell), true);
  assert.equal(deviceEditChecksumIsWellFormed(cell.slice(0, -1)), false);
  assert.equal(deviceEditChecksumIsWellFormed(`${cell}A`), false);
  assert.equal(deviceEditChecksumIsWellFormed(cell.replace('1.', '2.')), false);
  assert.equal(deviceEditChecksumIsWellFormed(''), false);
  assert.equal(deviceEditChecksumIsWellFormed('malformed'), false);
  assert.equal(deviceEditChecksumIsWellFormed(` ${cell}`), false);
  assert.equal(deviceEditChecksumIsWellFormed(`1.${'A'.repeat(22)}`), true);
  assert.equal(deviceEditChecksumIsWellFormed(`1.${'A'.repeat(21)}`), false);
  assert.equal(deviceEditChecksumIsWellFormed(`1.${'A'.repeat(23)}`), false);
  assert.equal(deviceEditChecksumIsWellFormed(`1.${'A'.repeat(21)}+`), false);
  assert.equal(deviceEditChecksumIsWellFormed(`1.${'A'.repeat(21)}-`), true);
});
