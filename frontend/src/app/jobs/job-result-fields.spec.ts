import {
  jobAccountRowSchema,
  userImportChangeRowsPageSchema,
  type JobAccountRow,
  type JobAttributeRow,
  type JobCategoryRow,
  type UserImportChange,
  type UserImportChangeRow,
  type UserImportChangeRowsPage,
} from '@campus/application-contracts';
import { describe, expect, it } from 'vitest';
import {
  ALL_CHANGES_LABEL,
  ALL_ROWS_LABEL,
  CATEGORY_PAGE_SIZE,
  FAILED_ROWS_LABEL,
  NO_CATEGORY_CHANGES,
  NO_VALUE_RESULTS,
  UNKNOWN_CHANGE_NOTE,
  UNREADABLE_VALUE,
  USER_IMPORT_PAGE_SIZE,
  VALUE_PAGE_SIZE,
  accountColumns,
  accountResultRow,
  categoryResultRow,
  categoryRowsFooter,
  jobResultKind,
  userImportResultRows,
  userImportValueText,
  valueEmptyText,
  valueResultRow,
  valueRowKey,
  valueRowsFooter,
  valueRowsShowAttribute,
} from './job-result-fields';

const categoryRow = (
  overrides: Partial<JobCategoryRow> = {},
): JobCategoryRow => ({
  change: 'rename',
  displayName: 'Grade',
  fieldType: null,
  range: null,
  holders: null,
  previousName: 'Year',
  outcome: 'succeeded',
  ...overrides,
});

const valueRow = (
  overrides: Partial<JobAttributeRow> = {},
): JobAttributeRow => ({
  operation: 7,
  userId: 'synthetic-user-1',
  userName: 'Avery Chen',
  primaryEmail: 'avery@example.org',
  attribute: 'attr:grade.name',
  displayName: 'Grade',
  currentValue: null,
  newValue: 'Seven',
  outcome: 'succeeded',
  failureText: null,
  ...overrides,
});

/** One user of a Suspend job. The contract parses each row. */
const accountRow = (overrides: Partial<JobAccountRow> = {}): JobAccountRow =>
  jobAccountRowSchema.parse({
    operation: 7,
    userId: 'synthetic-user-1',
    userName: 'Avery Chen',
    primaryEmail: 'avery@example.org',
    currentValue: false,
    newValue: true,
    outcome: 'succeeded',
    failureText: null,
    ...overrides,
  });

describe('jobResultKind', () => {
  it('names the table of the display ID before the first read', () => {
    expect(jobResultKind('CAT-014')).toBe('category');
    expect(jobResultKind('UAT-003')).toBe('value');
    expect(jobResultKind('UAC-002')).toBe('account');
    expect(jobResultKind('UPD-006')).toBe('device');
    expect(jobResultKind('REF-004')).toBe('device');
    expect(jobResultKind('CMD-002')).toBe('device');
  });
});

describe('categoryResultRow', () => {
  it('renders the rename row of an edit (CA state 07)', () => {
    const row = categoryResultRow(categoryRow(), 0);
    expect(row.label).toBe('Rename category');
    expect(row.tone).toBe('info');
    expect(row.attribute).toBe('Year → Grade');
    expect(row.effect).toBe('No user values change');
    expect(row.outcome).toBe('Succeeded');
    expect(row.outcomeTone).toBe('success');
  });

  it('renders a removal with the holder count and a pending outcome', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'removed',
        displayName: 'Asset tag',
        fieldType: 'STRING',
        holders: 3,
        previousName: null,
        outcome: 'pending',
      }),
      1,
    );
    expect(row.key).toBe('1-removed-Asset tag');
    expect(row.label).toBe('Remove attribute');
    expect(row.tone).toBe('error');
    expect(row.attribute).toBe('Asset tag (Text)');
    expect(row.effect).toBe('Deletes its values on 3 users');
    expect(row.outcome).toBe('Pending');
    expect(row.outcomeTone).toBe('neutral');
  });

  it('renders an added attribute', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'added',
        displayName: 'Room',
        fieldType: 'STRING',
        previousName: null,
      }),
      0,
    );
    expect(row.label).toBe('Add attribute');
    expect(row.tone).toBe('success');
    expect(row.attribute).toBe('Room (Text)');
    expect(row.effect).toBe('No user values change');
  });

  it('renders a changed attribute with its edited properties', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'changed',
        displayName: 'Grade',
        fieldType: 'STRING',
        previousName: null,
        properties: ['displayName', 'indexed'],
        outcome: 'failed',
      }),
      2,
    );
    expect(row.label).toBe('Change attribute');
    expect(row.effect).toBe('Updates display name and searchable');
    expect(row.outcome).toBe('Failed');
    expect(row.outcomeTone).toBe('error');
  });

  it('renders a range change as its own row (composition choice 8)', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'changed',
        displayName: 'Score',
        fieldType: 'INT64',
        previousName: null,
        properties: ['numericIndexingSpec'],
        range: { minValue: 1, maxValue: 5 },
        outcome: 'unknown',
      }),
      3,
    );
    expect(row.label).toBe('Set range');
    expect(row.attribute).toBe('Score 1 to 5');
    expect(row.effect).toBe('No user values change');
    expect(row.outcome).toBe('Unknown');
    expect(row.outcomeTone).toBe('warning');
  });

  it('keeps every property of a mixed range edit (R1-A)', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'changed',
        displayName: 'Score',
        fieldType: 'INT64',
        previousName: null,
        properties: ['readAccessType', 'numericIndexingSpec'],
        range: { minValue: 1, maxValue: 5 },
      }),
      4,
    );
    expect(row.label).toBe('Change attribute');
    expect(row.attribute).toBe('Score (Whole number)');
    expect(row.effect).toBe('Updates visibility and number range');
  });

  it('keeps a display name change beside a range change (R1-A)', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'changed',
        displayName: 'Score',
        fieldType: 'INT64',
        previousName: null,
        properties: ['displayName', 'numericIndexingSpec'],
        range: { minValue: 1, maxValue: 5 },
      }),
      5,
    );
    expect(row.label).toBe('Change attribute');
    expect(row.attribute).toBe('Score (Whole number)');
    expect(row.effect).toBe('Updates display name and number range');
  });

  it('reads a cleared range as a range change with no bound (R1-A)', () => {
    const row = categoryResultRow(
      categoryRow({
        change: 'changed',
        displayName: 'Score',
        fieldType: 'INT64',
        previousName: null,
        properties: ['numericIndexingSpec'],
        range: null,
      }),
      6,
    );
    expect(row.label).toBe('Set range');
    expect(row.attribute).toBe('Score with no range');
    expect(row.effect).toBe('No user values change');
  });
});

describe('valueResultRow', () => {
  it('reads an unset current value as Not set', () => {
    const row = valueResultRow(valueRow());
    expect(row.key).toBe('7:attr:grade.name');
    expect(row.attribute).toBe('Grade');
    expect(row.user).toBe('Avery Chen');
    expect(row.current).toBe('Not set');
    expect(row.currentUnset).toBe(true);
    expect(row.next).toBe('Seven');
    expect(row.nextUnset).toBe(false);
    expect(row.label).toBe('Succeeded');
    expect(row.tone).toBe('success');
    expect(row.failureText).toBeNull();
  });

  it('marks a populated current value and a removal new value', () => {
    const row = valueResultRow(
      valueRow({
        currentValue: 'Six',
        newValue: null,
      }),
    );
    expect(row.current).toBe('Six');
    expect(row.currentUnset).toBe(false);
    expect(row.next).toBe('Not set');
    expect(row.nextUnset).toBe(true);
  });

  it('reads a Yes or No value and falls back to the email', () => {
    const row = valueResultRow(
      valueRow({
        userName: null,
        currentValue: false,
        newValue: true,
        outcome: 'failed',
        failureText: 'The value must be a whole number.',
      }),
    );
    expect(row.user).toBe('avery@example.org');
    expect(row.current).toBe('No');
    expect(row.next).toBe('Yes');
    expect(row.failureText).toBe('The value must be a whole number.');
    expect(row.tone).toBe('error');
    expect(row.skipped).toBe(false);
  });

  it('passes the server skip text through and keeps Skip neutral', () => {
    const text =
      'The permission to set attributes changed before this user was written.';
    const row = valueResultRow(
      valueRow({ outcome: 'skipped', failureText: text }),
    );
    expect(row.failureText).toBe(text);
    expect(row.label).toBe('Skipped');
    expect(row.tone).toBe('neutral');
    expect(row.skipped).toBe(true);
  });
});

describe('accountResultRow', () => {
  it.each(['suspend-users', 'reactivate-users'] as const)(
    'names the two status columns of %s',
    (action) => {
      expect(accountColumns(action)).toEqual({
        current: 'Current status',
        next: 'New status',
      });
    },
  );

  it('names the two organization unit columns of a move', () => {
    expect(accountColumns('move-users')).toEqual({
      current: 'Current organization unit',
      next: 'New organization unit',
    });
  });

  it.each([
    'sign-out-users',
    'require-password-change',
    'reset-password',
  ] as const)('gives %s no value column', (action) => {
    expect(accountColumns(action)).toBeNull();
  });

  it('reads the suspended flag in words', () => {
    const suspend = accountResultRow(accountRow());
    expect(suspend.current).toEqual(['Active']);
    expect(suspend.next).toEqual(['Suspended']);
    const reactivate = accountResultRow(
      accountRow({ currentValue: true, newValue: false }),
    );
    expect(reactivate.current).toEqual(['Suspended']);
    expect(reactivate.next).toEqual(['Active']);
  });

  it('breaks both paths of a move after each slash', () => {
    const row = accountResultRow(
      accountRow({
        currentValue: '/Schools/Lowell Academy/Students',
        newValue: '/Former students',
      }),
    );
    expect(row.current).toEqual(['/Schools/', 'Lowell Academy/', 'Students']);
    expect(row.next).toEqual(['/Former students']);
  });

  it('holds no value for an action without one', () => {
    const row = accountResultRow(
      accountRow({ currentValue: null, newValue: null }),
    );
    expect(row.current).toEqual([]);
    expect(row.next).toEqual([]);
  });

  it('shows the email of a user without a recorded name', () => {
    expect(accountResultRow(accountRow()).user).toBe('Avery Chen');
    expect(accountResultRow(accountRow({ userName: null })).user).toBe(
      'avery@example.org',
    );
  });

  it.each([
    ['pending', 'Pending', 'neutral', null, null],
    ['succeeded', 'Succeeded', 'success', null, null],
    [
      'failed',
      'Failed',
      'error',
      'Google refused the change.',
      'Google refused the change.',
    ],
    [
      'unknown',
      'Unknown',
      'warning',
      'The network failed before Google answered.',
      'The network failed before Google answered.',
    ],
    [
      'skipped',
      'Skipped',
      'neutral',
      'The permission for this action changed before this user was changed.',
      'The permission for this action changed before this user was changed.',
    ],
    ['cancelled', 'Cancelled', 'neutral', null, 'Not sent to Google'],
  ] as const)(
    'gives the outcome %s its chip and its line',
    (outcome, label, tone, failureText, note) => {
      const row = accountResultRow(accountRow({ outcome, failureText }));
      expect(row).toMatchObject({ label, tone, note });
    },
  );

  it('writes no text for a failure without a server text', () => {
    for (const outcome of ['failed', 'unknown', 'skipped'] as const)
      expect(accountResultRow(accountRow({ outcome })).note).toBeNull();
  });
});

describe('value row identity', () => {
  it('keys the two attribute rows of one user by operation and attribute', () => {
    const grade = valueResultRow(valueRow());
    const room = valueResultRow(
      valueRow({ attribute: 'attr:room.name', displayName: 'Room' }),
    );
    expect(grade.key).toBe('7:attr:grade.name');
    expect(room.key).toBe('7:attr:room.name');
    expect(grade.key).not.toBe(room.key);
    expect(valueRowKey(valueRow())).toBe(valueRowKey(grade.row));
    expect(valueRowKey(room.row)).toBe('7:attr:room.name');
  });

  it('shows the attribute when a result page holds more than one attribute', () => {
    expect(valueRowsShowAttribute([valueRow()])).toBe(false);
    expect(
      valueRowsShowAttribute([
        valueRow(),
        valueRow({ attribute: 'attr:room.name', displayName: 'Room' }),
      ]),
    ).toBe(true);
    expect(() => valueRowsShowAttribute([])).not.toThrow();
    expect(valueRowsShowAttribute([])).toBe(false);
  });
});

describe('result footers', () => {
  it('names the category row range of the shown page', () => {
    expect(
      categoryRowsFooter({
        pageIndex: 0,
        pageSize: CATEGORY_PAGE_SIZE,
        shown: 6,
        total: 9,
      }),
    ).toBe('1–6 of 9 changes');
    expect(
      categoryRowsFooter({
        pageIndex: 1,
        pageSize: CATEGORY_PAGE_SIZE,
        shown: 3,
        total: 9,
      }),
    ).toBe('7–9 of 9 changes');
    expect(
      categoryRowsFooter({
        pageIndex: 0,
        pageSize: CATEGORY_PAGE_SIZE,
        shown: 1,
        total: 1,
      }),
    ).toBe('1–1 of 1 change');
    // The shared form of approved state 10: "1–10 of 18 changes".
    expect(
      categoryRowsFooter({
        pageIndex: 0,
        pageSize: VALUE_PAGE_SIZE,
        shown: 10,
        total: 18,
      }),
    ).toBe('1–10 of 18 changes');
  });

  it('names the value row range of UM state 10', () => {
    expect(
      valueRowsFooter({
        pageIndex: 0,
        pageSize: VALUE_PAGE_SIZE,
        shown: 10,
        total: 18,
      }),
    ).toBe('1–10 of 18 changes');
    expect(
      valueRowsFooter({
        pageIndex: 1,
        pageSize: VALUE_PAGE_SIZE,
        shown: 8,
        total: 18,
      }),
    ).toBe('11–18 of 18 changes');
    expect(
      valueRowsFooter({
        pageIndex: 0,
        pageSize: VALUE_PAGE_SIZE,
        shown: 0,
        total: 18,
      }),
    ).toBe('0 of 18 changes');
  });

  it('names an empty table', () => {
    expect(
      categoryRowsFooter({
        pageIndex: 0,
        pageSize: CATEGORY_PAGE_SIZE,
        shown: 0,
        total: 0,
      }),
    ).toBe('0 changes');
  });
});

describe('result labels', () => {
  it('keeps the approached view labels and empty lines', () => {
    expect(ALL_ROWS_LABEL).toBe('All');
    expect(FAILED_ROWS_LABEL).toBe('Failed');
    expect(NO_CATEGORY_CHANGES).toBe('No changes recorded for this job.');
    expect(NO_VALUE_RESULTS).toBe('No results recorded for this job.');
    expect(valueEmptyText('all')).toBe(NO_VALUE_RESULTS);
    expect(valueEmptyText('failed')).toBe('No failed changes.');
  });
});

describe('user import result rows', () => {
  const suspend: UserImportChange = {
    type: 'status',
    currentValue: 'active',
    newValue: 'suspended',
  };
  const reactivate: UserImportChange = {
    type: 'status',
    currentValue: 'suspended',
    newValue: 'active',
  };
  const move: UserImportChange = {
    type: 'org-unit',
    currentValue: '/Students/Middle School',
    newValue: '/Alumni',
  };
  const attribute = (
    key: string,
    label: string,
    currentValue: unknown,
    newValue: unknown,
  ): UserImportChange =>
    ({
      type: 'attribute',
      attribute: key,
      label,
      currentValue,
      newValue,
    }) as UserImportChange;

  const changeRow = (
    changes: UserImportChange[],
    overrides: Partial<UserImportChangeRow> = {},
  ): UserImportChangeRow => ({
    row: 2,
    userId: 'synthetic-user-1',
    userName: 'Avery Chen',
    primaryEmail: 'avery@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes,
    ...overrides,
  });

  /** A page whose totals add up, parsed by the contract so every double is valid. */
  const pageOf = (
    rows: UserImportChangeRow[],
    overrides: Partial<UserImportChangeRowsPage> = {},
  ): UserImportChangeRowsPage => {
    const users = {
      all: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    };
    const changes = { ...users };
    for (const row of rows) {
      users.all++;
      users[row.outcome]++;
      for (let index = 0; index < row.changes.length; index++) {
        changes.all++;
        changes[row.outcome]++;
      }
    }
    return userImportChangeRowsPageSchema.parse({
      view: 'all',
      page: 0,
      pageCount: 1,
      total: changes.all,
      rows,
      totals: { users, changes },
      ...overrides,
    });
  };

  it('reads every stored value form and marks an unreadable entry alone and in a list (23)', () => {
    expect(userImportValueText('Band')).toBe('Band');
    expect(userImportValueText(8)).toBe('8');
    expect(userImportValueText(true)).toBe('Yes');
    expect(userImportValueText(false)).toBe('No');
    expect(userImportValueText(['Band', 'Robotics', true, 9])).toBe(
      'Band, Robotics, Yes, 9',
    );
    expect(userImportValueText(null)).toBe('Not set');
    expect(userImportValueText({ nested: { a: 1 } })).toBe(UNREADABLE_VALUE);
    expect(userImportValueText([{ nested: { a: 1 } }])).toBe(UNREADABLE_VALUE);
    expect(userImportValueText(['Band', { bad: 1 }])).toBe(
      'Band, Unreadable value',
    );
    expect(userImportValueText([['Band']])).toBe(UNREADABLE_VALUE);
    expect(userImportValueText([null])).toBe(UNREADABLE_VALUE);
    expect(UNREADABLE_VALUE).toBe('Unreadable value');
    for (const value of [{ bad: 1 }, ['Band', { bad: 1 }], [['Band']]]) {
      const text = userImportValueText(value);
      expect(text).not.toContain('[object Object]');
      expect(text).not.toContain('{"');
    }
  });

  it('shows each change as its chip and keeps the note once under the first line of the user', () => {
    const row = changeRow([suspend, move]);
    const lines = userImportResultRows(pageOf([row]).rows);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      first: true,
      label: 'Suspend',
      tone: 'warning',
      current: ['Active'],
      next: ['Suspended'],
      outcome: 'Succeeded',
    });
    expect(lines[1]).toMatchObject({
      first: false,
      label: 'Move',
      tone: 'neutral',
      current: ['/Students/', 'Middle School'],
      next: ['/Alumni'],
    });
    expect(lines[0].user).toBe('Avery Chen');
    expect(lines[1].user).toBe('Avery Chen');
    expect(lines[0].row.primaryEmail).toBe('avery@example.org');
    expect(lines[1].row.primaryEmail).toBe('avery@example.org');

    const unknown = userImportResultRows(
      pageOf([
        changeRow([suspend, attribute('attr:grade.name', 'Grade', '7', '8')], {
          outcome: 'unknown',
          failureText: null,
        }),
      ]).rows,
    );
    expect(unknown[0].note).toBe('Google did not confirm this change.');
    expect(unknown[0].noteTone).toBe('warning');
    expect(unknown[1].note).toBeNull();
    const reactivated = userImportResultRows(
      pageOf([changeRow([reactivate])]).rows,
    );
    expect(reactivated[0]).toMatchObject({
      label: 'Reactivate',
      tone: 'success',
      current: ['Suspended'],
      next: ['Active'],
    });
  });

  it('gives each of the six outcomes its chip and its own text with and without a server text', () => {
    const cases = [
      ['pending', 'Pending', 'neutral', null, null],
      ['succeeded', 'Succeeded', 'success', null, null],
      ['failed', 'Failed', 'error', null, null],
      [
        'unknown',
        'Unknown',
        'warning',
        null,
        'Google did not confirm this change.',
      ],
      ['skipped', 'Skipped', 'neutral', null, null],
      ['cancelled', 'Cancelled', 'neutral', null, 'Not sent to Google'],
    ] as const;
    for (const [outcome, label, tone, failureText, note] of cases) {
      const line = userImportResultRows(
        pageOf([changeRow([suspend], { outcome, failureText })]).rows,
      )[0];
      expect(line).toMatchObject({ outcome: label, outcomeTone: tone, note });
    }
    const texts = [
      ['pending', null],
      ['succeeded', null],
      ['failed', 'Google refused the change.'],
      ['unknown', 'Google refused the change.'],
      ['skipped', 'Google refused the change.'],
      ['cancelled', 'Not sent to Google'],
    ] as const;
    for (const [outcome, note] of texts) {
      const line = userImportResultRows(
        pageOf([
          changeRow([suspend], {
            outcome,
            failureText: 'Google refused the change.',
          }),
        ]).rows,
      )[0];
      expect(line.note).toBe(note);
    }
    const failed = userImportResultRows(
      pageOf([changeRow([suspend], { outcome: 'failed' })]).rows,
    )[0];
    const unknown = userImportResultRows(
      pageOf([changeRow([suspend], { outcome: 'unknown' })]).rows,
    )[0];
    expect(unknown.outcomeTone).toBe('warning');
    expect(unknown.outcomeTone).not.toBe(failed.outcomeTone);
    expect(unknown.outcome).toBe('Unknown');
    expect(unknown.outcome).not.toBe(failed.outcome);
  });

  it('refuses an expired outcome in the answer schema (22)', () => {
    const valid = pageOf([changeRow([suspend])]);
    const raw = JSON.parse(JSON.stringify(valid));
    raw.rows[0].outcome = 'expired';
    expect(userImportChangeRowsPageSchema.safeParse(raw).success).toBe(false);
    expect(
      userImportChangeRowsPageSchema.safeParse({
        ...JSON.parse(JSON.stringify(valid)),
        rows: [
          {
            ...JSON.parse(JSON.stringify(valid.rows[0])),
            outcome: 'expired',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('reads statuses as words, paths in slash parts, booleans, lists, and cleared values', () => {
    const booleanLine = userImportResultRows(
      pageOf([changeRow([attribute('attr:school.bus', 'Bus', false, true)])])
        .rows,
    )[0];
    expect(booleanLine).toMatchObject({
      label: 'Bus',
      tone: 'neutral',
      current: ['No'],
      next: ['Yes'],
      currentUnset: false,
      nextUnset: false,
    });
    const listLine = userImportResultRows(
      pageOf([
        changeRow([
          attribute(
            'attr:school.clubs',
            'Clubs',
            ['Band'],
            ['Band', 'Robotics'],
          ),
        ]),
      ]).rows,
    )[0];
    expect(listLine.current).toEqual(['Band']);
    expect(listLine.next).toEqual(['Band, Robotics']);
    const numberLine = userImportResultRows(
      pageOf([changeRow([attribute('attr:school.grade', 'Grade', 8, 9)])]).rows,
    )[0];
    expect(numberLine.current).toEqual(['8']);
    expect(numberLine.next).toEqual(['9']);
    const cleared = userImportResultRows(
      pageOf([changeRow([attribute('attr:school.room', 'Room', '204', null)])])
        .rows,
    )[0];
    expect(cleared).toMatchObject({
      current: ['204'],
      currentUnset: false,
      next: ['Clear value'],
      nextUnset: true,
    });
    const set = userImportResultRows(
      pageOf([changeRow([attribute('attr:school.room', 'Room', null, '204')])])
        .rows,
    )[0];
    expect(set).toMatchObject({
      current: ['Not set'],
      currentUnset: true,
      next: ['204'],
      nextUnset: false,
    });
    const bad = userImportResultRows(
      pageOf([
        changeRow([
          attribute('attr:school.meta', 'Meta', { nested: 1 }, 'clean'),
        ]),
      ]).rows,
    )[0];
    expect(bad).toMatchObject({
      current: ['Unreadable value'],
      next: ['clean'],
    });
    const badList = userImportResultRows(
      pageOf([
        changeRow([
          attribute('attr:school.meta', 'Meta', ['Band', { bad: 1 }], 'Band'),
        ]),
      ]).rows,
    )[0];
    expect(badList.current).toEqual(['Band, Unreadable value']);
  });

  it('names the category under the label when one user has two attributes with one label (24)', () => {
    const lines = userImportResultRows(
      pageOf([
        changeRow([
          attribute('attr:school.locker', 'Locker', 'A1', 'B2'),
          attribute('attr:district.locker', 'Locker', 'C3', 'D4'),
        ]),
      ]).rows,
    );
    expect(lines.map((line) => line.label)).toEqual(['Locker', 'Locker']);
    expect(lines.map((line) => line.attributeKey)).toEqual([
      'school',
      'district',
    ]);
    expect(lines.map((line) => line.tone)).toEqual(['neutral', 'neutral']);
    const distinct = userImportResultRows(
      pageOf([
        changeRow([
          attribute('attr:school.locker', 'Locker', 'A1', 'B2'),
          attribute('attr:school.room', 'Room', 'C3', 'D4'),
        ]),
      ]).rows,
    );
    expect(distinct.map((line) => line.attributeKey)).toEqual([null, null]);
  });

  it('keeps the category on both sides of a page edge for two equal labels', () => {
    const first = changeRow([attribute('attr:school.room', 'Room', '1', '2')], {
      row: 2,
    });
    const second = changeRow(
      [attribute('attr:district.room', 'Room', '3', '4')],
      { row: 2 },
    );
    const pageOne = userImportResultRows([first], { page: 0, pageCount: 2 });
    const pageTwo = userImportResultRows([second], { page: 1, pageCount: 2 });
    expect(pageOne.map((line) => line.attributeKey)).toEqual(['school']);
    expect(pageTwo.map((line) => line.attributeKey)).toEqual(['district']);
    // Returning to the first page rebuilds the same page and keeps its hint.
    expect(
      userImportResultRows([first], { page: 0, pageCount: 2 })[0].attributeKey,
    ).toBe('school');
    // A single page has no split edge, so a unique label keeps no category.
    expect(
      userImportResultRows([first], { page: 0, pageCount: 1 })[0].attributeKey,
    ).toBeNull();
    expect(userImportResultRows([first])[0].attributeKey).toBeNull();
  });

  it('keeps the first line of a user repeated when a page holds their later change', () => {
    const page = pageOf([
      changeRow([attribute('attr:school.room', 'Room', '1', '2')], { row: 9 }),
    ]);
    const lines = userImportResultRows(page.rows);
    expect(lines).toHaveLength(1);
    expect(lines[0].first).toBe(true);
    expect(lines[0].user).toBe('Avery Chen');
    expect(lines[0].row.primaryEmail).toBe('avery@example.org');
  });

  it('labels the change footer and the All tab', () => {
    expect(ALL_CHANGES_LABEL).toBe('All');
    expect(USER_IMPORT_PAGE_SIZE).toBe(10);
    expect(UNKNOWN_CHANGE_NOTE).toBe('Google did not confirm this change.');
    expect(
      valueRowsFooter({
        pageIndex: 0,
        pageSize: USER_IMPORT_PAGE_SIZE,
        shown: 10,
        total: 14,
      }),
    ).toBe('1–10 of 14 changes');
    expect(
      valueRowsFooter({
        pageIndex: 1,
        pageSize: USER_IMPORT_PAGE_SIZE,
        shown: 4,
        total: 14,
      }),
    ).toBe('11–14 of 14 changes');
  });
});
