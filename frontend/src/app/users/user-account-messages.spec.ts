import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  USER_ACCOUNT_PREVIEW_ACTIONS,
  type JobAccountRow,
  type JobAccountRowsPage,
  type UserAccountPreview,
  type UserAccountTarget,
} from '@campus/application-contracts';
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_CONTINUE_LABEL,
  ACCOUNT_HELP_LABEL,
  ACCOUNT_HELP_LINES,
  ACCOUNT_HELP_TITLE,
  ACCOUNT_MENU,
  ACCOUNT_NOTHING_PROPOSED_TEXT,
  ACCOUNT_TRY_AGAIN_LABEL,
  ACCOUNT_UNCLEAR_TEXT,
  accountOutcomeRow,
  accountRefusal,
  accountReviewRow,
  accountSelectedPathText,
  accountSelectedText,
  accountSubtitleText,
  administratorsText,
  confirmAdministratorsText,
  destinationNotFoundText,
  destinationOutsideText,
  isDestinationRefusal,
  outsideText,
  resultTerms,
  reviewPagerText,
  reviewTerms,
  stayOutText,
  type AccountRefusal,
} from './user-account-messages';

const target = (extra: Partial<UserAccountTarget> = {}): UserAccountTarget => ({
  userId: '110000000000000000001',
  userName: 'Ana Ruiz',
  primaryEmail: 'ana.ruiz@example.org',
  orgUnitPath: '/Staff',
  googleRole: null,
  currentValue: false,
  newValue: true,
  reason: null,
  ...extra,
});

const jobRow = (extra: Partial<JobAccountRow> = {}): JobAccountRow => ({
  operation: 1,
  userId: '110000000000000000001',
  userName: 'Ana Ruiz',
  primaryEmail: 'ana.ruiz@example.org',
  currentValue: false,
  newValue: true,
  outcome: 'succeeded',
  failureText: null,
  ...extra,
});

const totals = (
  extra: Partial<JobAccountRowsPage['totals']> = {},
): JobAccountRowsPage['totals'] => ({
  all: 20,
  succeeded: 20,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
  ...extra,
});

describe('the menu of the account actions', () => {
  it('holds the five entries in the approved order', () => {
    expect(ACCOUNT_MENU.map((action) => ACCOUNT_ACTIONS[action].label)).toEqual(
      [
        'Suspend',
        'Reactivate',
        'Move to OU',
        'Sign out',
        'Require password change',
      ],
    );
  });

  it('covers each stored preview action', () => {
    expect(new Set(ACCOUNT_MENU)).toEqual(
      new Set(USER_ACCOUNT_PREVIEW_ACTIONS),
    );
  });
});

describe('the texts of one action', () => {
  it('names the dialog', () => {
    expect(ACCOUNT_MENU.map((action) => ACCOUNT_ACTIONS[action].title)).toEqual(
      [
        'Suspend users',
        'Reactivate users',
        'Move to OU',
        'Sign out users',
        'Require password change',
      ],
    );
  });

  it.each([
    ['suspend', 'Suspend 1 user', 'Suspend 20 users'],
    ['reactivate', 'Reactivate 1 user', 'Reactivate 3 users'],
    ['move-org-unit', 'Move 1 user', 'Move 3 users'],
    ['sign-out', 'Sign out 1 user', 'Sign out 22 users'],
    [
      'require-password-change',
      'Require password change for 1 user',
      'Require password change for 22 users',
    ],
  ] as const)('names the final button of %s', (action, one, many) => {
    const { submit } = ACCOUNT_ACTIONS[action];
    expect(submit(1)).toBe(one);
    expect(submit(Number(/\d+/.exec(many)?.[0]))).toBe(many);
  });

  it('puts a thousands separator in a large count', () => {
    expect(ACCOUNT_ACTIONS.suspend.submit(12_500)).toBe('Suspend 12,500 users');
  });

  it('names the value columns, and none for Sign out', () => {
    const heads = ACCOUNT_MENU.map((action) => {
      const columns = ACCOUNT_ACTIONS[action].columns;
      return columns && [columns.current, columns.next];
    });
    expect(heads).toEqual([
      ['Current status', 'New status'],
      ['Current status', 'New status'],
      ['Current organization unit', 'New organization unit'],
      null,
      ['Password now', 'At next sign-in'],
    ]);
  });

  it('shows a line above the tabs for Reactivate, Move to OU, and Require password change alone', () => {
    expect(
      ACCOUNT_MENU.map((action) => {
        const line = ACCOUNT_ACTIONS[action].line;
        return [
          typeof line === 'function' ? line('/Students/High School') : line,
          ACCOUNT_ACTIONS[action].aside,
        ];
      }),
    ).toEqual([
      [null, null],
      ['These users can sign in to Google again.', null],
      ['These users get the Google settings of /Students/High School.', null],
      [null, null],
      [
        'The present password works until the next sign-in. Then Google asks for a new password.',
        'Reset password is different. It replaces the password now, for one user.',
      ],
    ]);
  });

  it('asks for a typed word for Suspend and Sign out alone', () => {
    expect(ACCOUNT_ACTIONS.suspend.confirm).toEqual({
      phrase: 'SUSPEND',
      text: [
        'Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data.',
        'Reactivate restores access.',
      ],
      destructive: true,
    });
    expect(ACCOUNT_ACTIONS['sign-out'].confirm).toEqual({
      phrase: 'SIGN OUT',
      text: [
        'Google signs these users out in every browser and on every device.',
        'Their password stays the same. They sign in again with it.',
      ],
      destructive: false,
    });
    expect(ACCOUNT_ACTIONS.reactivate.confirm).toBeNull();
    expect(ACCOUNT_ACTIONS['move-org-unit'].confirm).toBeNull();
    expect(ACCOUNT_ACTIONS['require-password-change'].confirm).toBeNull();
    // The API compares the same two words.
    expect(
      ACCOUNT_MENU.filter((action) => ACCOUNT_ACTIONS[action].confirm),
    ).toEqual(Object.keys(USER_ACCOUNT_CONFIRM_PHRASES));
  });
});

describe('the lines of the dialog', () => {
  it('names the help panel and its six approved lines', () => {
    expect(ACCOUNT_HELP_LABEL).toBe('Help for account actions');
    expect(ACCOUNT_HELP_TITLE).toBe('Account actions');
    expect(ACCOUNT_HELP_LINES).toEqual([
      'Suspend blocks sign-in to Google. Google does not delete the data.',
      'Reactivate lets a suspended user sign in again.',
      'Move to OU changes the organization unit and the Google settings that come with it.',
      'Sign out ends every Google session. The password stays the same.',
      'Require password change keeps the present password until the next sign-in. Then Google asks for a new password.',
      'Reset password replaces the password now, for one user.',
    ]);
  });

  it('names the buttons and the line of an empty proposal', () => {
    expect(ACCOUNT_CONTINUE_LABEL).toBe('Continue to confirmation');
    expect(ACCOUNT_TRY_AGAIN_LABEL).toBe('Try again');
    expect(ACCOUNT_NOTHING_PROPOSED_TEXT).toBe('No user needs this change.');
  });

  it.each([
    [accountSelectedText, '1 selected user', '25,000 selected users', 25_000],
    [
      administratorsText,
      '1 proposed user is a Google administrator. Review this user before you continue.',
      '2 proposed users are Google administrators. Review these users before you continue.',
      2,
    ],
    [
      outsideText,
      '1 selected user is outside your access and is left out of the job. The list does not show this user.',
      '2 selected users are outside your access and are left out of the job. The list does not show them.',
      2,
    ],
    [
      confirmAdministratorsText,
      '1 of these users is a Google administrator.',
      '2 of these users are Google administrators.',
      2,
    ],
    [
      stayOutText,
      '1 excluded user stays out of the job.',
      '5 excluded users stay out of the job.',
      5,
    ],
  ])('counts one and more in %o', (text, one, many, count) => {
    expect(text(1)).toBe(one);
    expect(text(count)).toBe(many);
    expect(text(1_200)).toContain('1,200 ');
  });

  it('asks for the same preview after an unclear confirm', () => {
    expect(ACCOUNT_UNCLEAR_TEXT).toBe(
      'Campus Commander did not confirm the job. The job may have started. Retry the confirmation to keep the same preview.',
    );
  });

  it('names the chosen destination and the review subtitle', () => {
    expect(accountSelectedPathText('/Students/High School')).toBe(
      'Selected: /Students/High School',
    );
    expect(accountSubtitleText(6)).toBe('6 selected users');
    expect(accountSubtitleText(6, '/Students/High School')).toBe(
      '6 selected users · /Students/High School',
    );
  });
});

describe('the counts of the review', () => {
  const preview = { selected: 25, proposed: 20, excluded: 5, outside: 2 };

  it('adds the proposed and the excluded users up to the selected users', () => {
    expect(reviewTerms(preview)).toEqual([
      { label: 'Users', count: 25, tone: '' },
      { label: 'Proposed', count: 20, tone: '' },
      { label: 'Excluded', count: 5, tone: '' },
    ]);
  });

  it('leaves the Excluded term out at 0, and names one user', () => {
    expect(reviewTerms({ selected: 1, proposed: 1, excluded: 0 })).toEqual([
      { label: 'User', count: 1, tone: '' },
      { label: 'Proposed', count: 1, tone: '' },
    ]);
  });

  it('names the range of each view', () => {
    // The All list holds no user outside the access, so its total is 25 minus 2.
    expect(reviewPagerText('all', preview, 1, 10)).toBe('1–10 of 23 users');
    expect(reviewPagerText('all', preview, 21, 3)).toBe('21–23 of 23 users');
    expect(reviewPagerText('proposed', preview, 1, 10)).toBe(
      '1–10 of 20 proposed changes',
    );
    expect(reviewPagerText('excluded', preview, 1, 3)).toBe(
      '1–3 rows · 5 excluded',
    );
  });

  it('names one row and no row', () => {
    const one: Pick<
      UserAccountPreview,
      'selected' | 'proposed' | 'excluded' | 'outside'
    > = { selected: 2, proposed: 1, excluded: 1, outside: 1 };
    expect(reviewPagerText('all', one, 1, 1)).toBe('1–1 of 1 user');
    expect(reviewPagerText('proposed', one, 1, 1)).toBe(
      '1–1 of 1 proposed change',
    );
    expect(reviewPagerText('excluded', one, 1, 1)).toBe('1–1 row · 1 excluded');
    // Each excluded user can be outside the access. The list then names none.
    expect(reviewPagerText('excluded', one, 1, 0)).toBe('0 rows · 1 excluded');
    expect(
      reviewPagerText('all', { ...one, selected: 1, proposed: 0 }, 1, 0),
    ).toBe('0 of 0 users');
  });
});

describe('one row of the review', () => {
  it('reads the status in words', () => {
    expect(accountReviewRow('suspend', target())).toEqual({
      userId: '110000000000000000001',
      user: 'Ana Ruiz',
      email: 'ana.ruiz@example.org',
      current: 'Active',
      next: 'Suspended',
      excluded: null,
      role: null,
      outcome: null,
    });
    expect(
      accountReviewRow(
        'reactivate',
        target({ currentValue: true, newValue: false }),
      ),
    ).toMatchObject({ current: 'Suspended', next: 'Active' });
  });

  it('names what Require password change does to the password', () => {
    expect(
      accountReviewRow(
        'require-password-change',
        target({ currentValue: null, newValue: null }),
      ),
    ).toMatchObject({
      current: 'Stays the same',
      next: 'New password required',
    });
  });

  it('shows the email of a user without a name', () => {
    expect(accountReviewRow('sign-out', target({ userName: null })).user).toBe(
      'ana.ruiz@example.org',
    );
  });

  it.each([
    ['super', 'Super admin'],
    ['delegated', 'Delegated admin'],
  ] as const)('names the %s role of a proposed user', (googleRole, label) => {
    expect(accountReviewRow('suspend', target({ googleRole }))).toMatchObject({
      role: label,
      excluded: null,
    });
  });

  it.each([
    ['outside-write-scope', 'Excluded · Outside your access'],
    ['connection-account', 'Excluded · Used for the Google connection'],
    ['already-suspended', 'Excluded · Already suspended'],
    ['already-active', 'Excluded · Already active'],
    ['already-in-org-unit', 'Excluded · Already in this organization unit'],
  ] as const)('names the reason %s', (reason, text) => {
    // An excluded administrator shows the reason in place of the role.
    expect(
      accountReviewRow('suspend', target({ reason, googleRole: 'super' })),
    ).toMatchObject({ excluded: text, role: null, next: null });
  });

  it('shows the current and the new organization unit of a move', () => {
    expect(
      accountReviewRow(
        'move-org-unit',
        target({
          orgUnitPath: '/Students/Middle School',
          currentValue: '/Students/Middle School',
          newValue: '/Students/High School',
        }),
      ),
    ).toMatchObject({
      current: '/Students/Middle School',
      next: '/Students/High School',
      excluded: null,
    });
    expect(
      accountReviewRow(
        'move-org-unit',
        target({
          orgUnitPath: '/Students/High School',
          currentValue: '/Students/High School',
          newValue: null,
          reason: 'already-in-org-unit',
        }),
      ),
    ).toMatchObject({
      current: '/Students/High School',
      next: null,
      excluded: 'Excluded · Already in this organization unit',
    });
  });
});

describe('the results', () => {
  it('counts from the totals of the rows', () => {
    expect(
      resultTerms(totals({ succeeded: 18, failed: 1, unknown: 1 })),
    ).toEqual([
      { label: 'changes', count: 20, tone: '' },
      { label: 'Succeeded', count: 18, tone: 'success' },
      { label: 'Failed', count: 1, tone: 'error' },
      { label: 'Unknown', count: 1, tone: 'warning' },
    ]);
  });

  it('shows Succeeded and Failed at 0, and each other outcome above 0', () => {
    expect(resultTerms(totals()).map(({ label }) => label)).toEqual([
      'changes',
      'Succeeded',
      'Failed',
    ]);
    expect(
      resultTerms(
        totals({
          all: 4,
          succeeded: 0,
          unknown: 1,
          skipped: 1,
          cancelled: 1,
          pending: 1,
        }),
      ).map(({ label, count }) => `${count} ${label}`),
    ).toEqual([
      '4 changes',
      '0 Succeeded',
      '0 Failed',
      '1 Unknown',
      '1 Skipped',
      '1 Cancelled',
      '1 Pending',
    ]);
  });

  it('names one change', () => {
    expect(resultTerms(totals({ all: 1, succeeded: 1 }))[0]).toEqual({
      label: 'change',
      count: 1,
      tone: '',
    });
  });

  it('keeps the reason and the warning tone of an Unknown row', () => {
    expect(
      accountOutcomeRow(
        jobRow({
          outcome: 'unknown',
          failureText: 'The network failed before Google answered.',
        }),
      ),
    ).toMatchObject({
      user: 'Ana Ruiz',
      email: 'ana.ruiz@example.org',
      current: 'Active',
      next: 'Suspended',
      outcome: {
        label: 'Unknown',
        tone: 'warning',
        note: 'The network failed before Google answered.',
      },
    });
  });

  it('shows no value and the email for a row without either', () => {
    expect(
      accountOutcomeRow(
        jobRow({ userName: null, currentValue: null, newValue: null }),
      ),
    ).toMatchObject({ user: 'ana.ruiz@example.org', current: '', next: '' });
  });
});

describe('a refusal', () => {
  const refusals: readonly [AccountRefusal, string, boolean][] = [
    [
      'selection-expired',
      'Your selection expired. Select the users again.',
      false,
    ],
    ['nothing-selected', 'The selection holds no users.', false],
    [
      'selection-too-large',
      'The selection holds more than 100,000 users. Select fewer users.',
      false,
    ],
    ['forbidden', 'You do not have permission to change these accounts.', true],
    [
      'scope-changed',
      'Your access changed after this preview was prepared. Prepare a new preview.',
      true,
    ],
    ['preview-expired', 'The preview expired. Prepare a new preview.', true],
    ['preview-changed', 'The preview changed. Prepare a new preview.', true],
    [
      'not-connected',
      'Google Workspace is not connected. Open the Google connection and try again.',
      true,
    ],
    ['nothing-to-update', 'No user needs this change.', true],
    [
      'phrase-mismatch',
      'Campus Commander could not prepare the preview. Try again.',
      true,
    ],
    [
      'unavailable',
      'Campus Commander could not prepare the preview. Try again.',
      true,
    ],
  ];

  it.each(refusals)('%s has its text', (refusal, text, again) => {
    expect(accountRefusal(refusal)).toEqual({ text, again });
    // These dialogs change an account. They save nothing and name no attribute.
    expect(text).not.toMatch(/save|attribute/i);
  });

  it('names the path of a destination refusal, and marks both as final', () => {
    const path = '/Students/High School';
    expect(destinationOutsideText(path)).toBe(
      'You cannot move users to /Students/High School. Choose an organization unit in your access.',
    );
    expect(destinationNotFoundText(path)).toBe(
      '/Students/High School is no longer in Google. Choose another organization unit.',
    );
    expect(accountRefusal('destination-outside-scope', path)).toEqual({
      text: destinationOutsideText(path),
      again: false,
    });
    expect(accountRefusal('destination-not-found', path)).toEqual({
      text: destinationNotFoundText(path),
      again: false,
    });
    expect(isDestinationRefusal('destination-outside-scope')).toBe(true);
    expect(isDestinationRefusal('destination-not-found')).toBe(true);
    expect(isDestinationRefusal('scope-changed')).toBe(false);
  });
});
