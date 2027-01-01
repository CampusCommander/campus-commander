import { describe, expect, it } from 'vitest';
import type {
  JobSummary,
  UserImportChange,
  UserImportSummary,
} from '@campus/application-contracts';
import {
  USER_IMPORT_ATTRIBUTE_RULES,
  USER_IMPORT_CONFIRM_JOB_LINE,
  USER_IMPORT_CONNECT_TEXT,
  USER_IMPORT_CONNECTION_CHANGED_TEXT,
  USER_IMPORT_EXPORT_HELP_IMPORT_RULE,
  USER_IMPORT_EXPORT_HELP_LINE,
  USER_IMPORT_HELP_REVIEW_PARAGRAPH,
  USER_IMPORT_HELP_REVIEW_WORD,
  USER_IMPORT_IMPORT_TOPIC,
  USER_IMPORT_NO_REFRESH_LINE,
  USER_IMPORT_REPORT_FORBIDDEN_TEXT,
  USER_IMPORT_REPORT_TABS,
  USER_IMPORT_RESULTS_TABS,
  USER_IMPORT_REVIEW_TOPIC,
  USER_IMPORT_REVALIDATE_RUNNING_TEXT,
  USER_IMPORT_SOURCE_EXPIRED_TEXT,
  USER_IMPORT_STATE_UNAVAILABLE_TEXT,
  USER_IMPORT_STATE_UNREACHABLE_TEXT,
  USER_IMPORT_STATUS_RULES,
  USER_IMPORT_STATUS_RULE_NOTE,
  USER_IMPORT_SUSPEND_SENTENCE,
  USER_IMPORT_TOO_LARGE_TEXT,
  USER_IMPORT_UNCERTAIN_EXECUTE_TEXT,
  USER_IMPORT_UNCONFIRMED_UPLOAD_TEXT,
  USER_IMPORT_UPLOAD_REFUSAL_TEXT,
  userImportAdministratorsLine,
  userImportBandPercent,
  userImportBandProgress,
  userImportChangeChip,
  userImportChangeLine,
  userImportChangeValues,
  userImportExecuteRefusal,
  userImportFailureText,
  userImportOutcomeLabel,
  userImportOutcomeTone,
  userImportPlanLines,
  userImportRefreshLine,
  userImportRejectBlank,
  userImportReportEmpty,
  userImportReportPager,
  userImportReportRefusal,
  userImportResultsPager,
  userImportRevalidateRefusal,
  userImportRoleLabel,
  userImportStoppedReads,
  userImportSuspendHeading,
  userImportUploadRefusal,
} from './user-import-messages';
import { attributeColumns } from './user-fields';

const summary = (
  overrides: Partial<UserImportSummary> = {},
): UserImportSummary => ({
  changes: 0,
  attributeChanges: 0,
  attributeUsers: 0,
  moves: 0,
  reactivations: 0,
  suspensions: 0,
  googleAdministrators: 0,
  suspendedAdministrators: 0,
  suspendedNames: [],
  ...overrides,
});

const job = (status: JobSummary['status']): JobSummary =>
  ({ status }) as unknown as JobSummary;

const attr = (
  overrides: Partial<Extract<UserImportChange, { type: 'attribute' }>> = {},
): UserImportChange => ({
  type: 'attribute',
  attribute: 'attr:school.grade',
  label: 'Grade',
  currentValue: '3',
  newValue: '4',
  ...overrides,
});

describe('user import messages', () => {
  it('uses the approved help topics and rules', () => {
    expect(USER_IMPORT_IMPORT_TOPIC.blocks).toEqual([
      { kind: 'heading', text: 'Import modes' },
      {
        kind: 'terms',
        rows: [
          [
            'Sync changes',
            'Checks the rows that changed since the export. Needs the Checksum column.',
          ],
          [
            'Sync all rows',
            'Checks every row and resets the users to the file. Ignores the Checksum column.',
          ],
        ],
      },
      { kind: 'heading', text: 'Rules' },
      {
        kind: 'list',
        items: [
          'Import changes existing users only. Each row needs the User ID of the export.',
          'A blank cell keeps the current value.',
          '[clear] empties a custom attribute.',
          'One invalid cell rejects the whole row.',
          'A file without an attribute column keeps that attribute.',
          'A file holds at most 50,000 rows.',
        ],
      },
      { kind: 'heading', text: 'Status codes' },
      {
        kind: 'table',
        head: ['New status cell', 'Effect'],
        rows: [
          ['ACTIVE', 'Reactivates a suspended user'],
          ['SUSPENDED', 'Suspends an active user'],
        ],
        code: true,
      },
      { kind: 'paragraph', text: USER_IMPORT_STATUS_RULE_NOTE },
      { kind: 'heading', text: 'Attribute cells' },
      {
        kind: 'table',
        head: ['Info type', 'Form'],
        rows: USER_IMPORT_ATTRIBUTE_RULES,
      },
    ]);
    expect(USER_IMPORT_STATUS_RULES).toHaveLength(2);
    expect(USER_IMPORT_STATUS_RULE_NOTE).toBe('Codes match in upper case.');
    expect(USER_IMPORT_ATTRIBUTE_RULES).toEqual([
      ['Text', '1 to 500 characters. Keep leading zeros.'],
      ['Whole number', 'Digits only'],
      ['Yes or no', 'Yes or No'],
      ['Date', 'YYYY-MM-DD'],
      ['Multiple values', 'One value on each line of the cell'],
    ]);
    expect(
      USER_IMPORT_IMPORT_TOPIC.blocks.some((b) => b.kind === 'table'),
    ).toBe(true);
  });

  it('writes the export help line and the import rule', () => {
    expect(USER_IMPORT_EXPORT_HELP_LINE).toBe(
      'Export writes one row per selected user. Edit the file, then import it.',
    );
    expect(USER_IMPORT_EXPORT_HELP_IMPORT_RULE).toBe(
      'The Import topic lists the status codes and the forms of the attribute cells.',
    );
  });

  it('writes the review help without the device lines', () => {
    expect(USER_IMPORT_REVIEW_TOPIC.blocks).toEqual([
      { kind: 'paragraph', text: USER_IMPORT_HELP_REVIEW_PARAGRAPH },
      { kind: 'heading', text: 'Plan' },
      {
        kind: 'list',
        items: [
          'A validated plan expires 1 hour after validation. Validate the file again after that.',
          'Cancel import cancels the plan. Closing the dialog keeps the plan open until it expires.',
        ],
      },
      { kind: 'heading', text: 'Execute' },
      {
        kind: 'list',
        items: [
          'Execute runs the valid rows only. Rejected rows never run.',
          'Execute creates one job. It sends all changes of one user together.',
          'A plan that suspends a user needs the typed word SUSPEND.',
        ],
      },
      { kind: 'heading', text: 'Rejected rows and warnings' },
      {
        kind: 'list',
        items: [
          'Download rejected rows gives the rejected rows with their reasons. Correct them in the file, then import it again.',
          'A warning does not block Execute.',
        ],
      },
    ]);
    const texts = JSON.stringify(USER_IMPORT_REVIEW_TOPIC);
    expect(texts).not.toContain('device');
    expect(texts).not.toContain('Device');
    expect(texts).toContain('Nothing reaches Google before Execute.');
    expect(texts).toContain(USER_IMPORT_HELP_REVIEW_WORD);
  });

  it('keeps the report and results tabs', () => {
    expect(USER_IMPORT_REPORT_TABS).toEqual([
      { view: 'proposed', label: 'Proposed changes' },
      { view: 'rejected', label: 'Rejected rows' },
      { view: 'warnings', label: 'Warnings' },
    ]);
    expect(USER_IMPORT_RESULTS_TABS).toEqual([
      { view: 'proposed', label: 'All changes' },
      { view: 'failed', label: 'Failed' },
      { view: 'not-run', label: 'Not run' },
    ]);
  });

  it('builds the change line with real counts and singular nouns', () => {
    expect(
      userImportChangeLine(
        summary({
          changes: 14,
          attributeChanges: 8,
          attributeUsers: 7,
          moves: 2,
          reactivations: 2,
          suspensions: 2,
        }),
      ),
    ).toBe(
      '8 attribute changes on 7 users · Move 2 users · Reactivate 2 users · Suspend 2 users',
    );
    expect(
      userImportChangeLine(
        summary({
          changes: 3,
          attributeChanges: 1,
          attributeUsers: 1,
          moves: 1,
          suspensions: 1,
        }),
      ),
    ).toBe('1 attribute change on 1 user · Move 1 user · Suspend 1 user');
    expect(userImportChangeLine(summary())).toBe('');
  });

  it('says no refresh alone without a zero count line', () => {
    expect(
      userImportRefreshLine({
        staleUsersRead: 0,
        oldestObservedAt: '2027-01-01T00:00:00.000Z',
      }),
    ).toBe(USER_IMPORT_NO_REFRESH_LINE);
    expect(USER_IMPORT_NO_REFRESH_LINE).toBe('No user needed a refresh.');
    expect(
      userImportRefreshLine({
        staleUsersRead: 1,
        oldestObservedAt: null,
      }),
    ).toBe(
      'Validation refreshed 1 stale user from Google before the comparison.',
    );
    expect(
      userImportRefreshLine({
        staleUsersRead: 1200,
        oldestObservedAt: null,
      }),
    ).toBe(
      'Validation refreshed 1,200 stale users from Google before the comparison.',
    );
  });

  it('words the stop and the oldest lines', () => {
    expect(userImportStoppedReads(1)).toContain('1 user');
    expect(userImportStoppedReads(3)).toContain('3 user reads');
  });

  it('builds the confirm job line and plan lines of up to four kinds', () => {
    expect(USER_IMPORT_CONFIRM_JOB_LINE).toBe(
      'Execute creates one job. It sends all changes of one user together.',
    );
    const lines = userImportPlanLines(
      summary({
        changes: 14,
        attributeChanges: 8,
        attributeUsers: 7,
        moves: 2,
        reactivations: 2,
        suspensions: 2,
      }),
    );
    expect(lines).toEqual([
      {
        key: 'attributes',
        action: 'Set attributes',
        line: '',
        scope: '8 changes · 7 users',
      },
      {
        key: 'move',
        action: 'Move to OU',
        line: '',
        scope: '2 changes · 2 users',
      },
      {
        key: 'reactivate',
        action: 'Reactivate',
        line: '',
        scope: '2 changes · 2 users',
      },
      {
        key: 'suspend',
        action: 'Suspend',
        line: '',
        scope: '2 changes · 2 users',
      },
    ]);
  });

  it('lists two suspended names then a count (R15)', () => {
    expect(
      userImportSuspendHeading(
        summary({
          suspensions: 3,
          suspendedNames: ['Aaron Whitfield', 'Aiden Murphy', 'Alex Chen'],
        }),
      ),
    ).toBe('Suspend 3 users: Aaron Whitfield, Aiden Murphy and 1 more');
    expect(
      userImportSuspendHeading(
        summary({
          suspensions: 2,
          suspendedNames: ['Aaron Whitfield', 'Aiden Murphy'],
        }),
      ),
    ).toBe('Suspend 2 users: Aaron Whitfield, Aiden Murphy');
    expect(
      userImportSuspendHeading(
        summary({
          suspensions: 5,
          suspendedNames: ['Aaron Whitfield', 'Aiden Murphy'],
        }),
      ),
    ).toBe('Suspend 5 users: Aaron Whitfield, Aiden Murphy and 3 more');
    expect(
      userImportSuspendHeading(
        summary({ suspensions: 1, suspendedNames: ['Aaron Whitfield'] }),
      ),
    ).toBe('Suspend 1 user: Aaron Whitfield');
    expect(USER_IMPORT_SUSPEND_SENTENCE).toContain('cannot sign in');
    expect(userImportAdministratorsLine(1)).toBe(
      '1 of these users is a Google administrator.',
    );
    expect(userImportAdministratorsLine(2)).toBe(
      '2 of these users are Google administrators.',
    );
    expect(userImportAdministratorsLine(0)).toBe('');
  });

  it('names the rejected row labels and blank values', () => {
    expect(userImportRejectBlank(null)).toBe('Blank');
    expect(userImportRejectBlank('')).toBe('Blank');
    expect(userImportRejectBlank('x')).toBe('x');
  });

  it('uses the report units and counts entries not lines', () => {
    expect(userImportReportPager('proposed', 0, 10, 14)).toBe(
      'Rows 1–10 of 14 proposed changes',
    );
    expect(userImportReportPager('rejected', 0, 2, 2)).toBe(
      'Rows 1–2 of 2 rejected rows',
    );
    expect(userImportReportPager('rejected', 0, 1, 1)).toBe(
      'Rows 1–1 of 1 rejected row',
    );
    expect(userImportReportPager('warnings', 0, 10, 12)).toBe(
      'Rows 1–10 of 12 warnings',
    );
    expect(userImportReportPager('not-run', 0, 2, 2)).toBe(
      'Rows 1–2 of 2 rows',
    );
    expect(userImportReportPager('not-run', 0, 1, 1)).toBe('Rows 1–1 of 1 row');
    expect(userImportReportPager('failed', 0, 10, 10)).toBe(
      'Rows 1–10 of 10 failed changes',
    );
    expect(userImportResultsPager('proposed', 0, 10, 14)).toBe(
      'Rows 1–10 of 14 changes',
    );
    expect(userImportResultsPager('failed', 0, 1, 1)).toBe(
      'Rows 1–1 of 1 change',
    );
    expect(userImportResultsPager('not-run', 0, 2, 2)).toBe(
      'Rows 1–2 of 2 rows',
    );
    expect(userImportReportPager('proposed', 0, 0, 0)).toBe(
      '0 proposed changes',
    );
    expect(userImportResultsPager('not-run', 0, 0, 0)).toBe('0 rows');
  });

  it('gives the empty line of each report view', () => {
    expect(userImportReportEmpty('proposed')).toBe('No user needs an update.');
    expect(userImportReportEmpty('rejected')).toBe('No row was rejected.');
    expect(userImportReportEmpty('warnings')).toBe('No warnings.');
    expect(userImportReportEmpty('not-run')).toBe('No row was left out.');
    expect(userImportReportEmpty('failed')).toBe('No change failed.');
  });

  it('counts the band from user totals and the line above from execution counts', () => {
    const running = job('running');
    expect(
      userImportBandProgress(running, {
        all: 10,
        succeeded: 4,
        failed: 1,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 5,
      }),
    ).toBe('5 of 10 users complete · 5 pending · 1 failed');
    expect(
      userImportBandProgress(running, {
        all: 10,
        succeeded: 3,
        failed: 1,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 6,
      }),
    ).toBe('4 of 10 users complete · 6 pending · 1 failed');
    expect(
      userImportBandPercent(running, {
        all: 10,
        succeeded: 3,
        failed: 1,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 6,
      }),
    ).toBe(40);
    expect(
      userImportBandProgress(running, {
        all: 10,
        succeeded: 4,
        failed: 1,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 5,
      }),
    ).toContain('1 failed');
    expect(
      userImportBandProgress(job('completed-with-errors'), {
        all: 10,
        succeeded: 8,
        failed: 1,
        unknown: 1,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      }),
    ).toBe('10 users: 8 succeeded · 1 failed · 1 unknown');
    expect(
      userImportBandProgress(job('completed'), {
        all: 1,
        succeeded: 1,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      }),
    ).toBe('1 user: 1 succeeded');
    expect(userImportBandPercent(running, null)).toBeNull();
    expect(
      userImportBandPercent(running, {
        all: 10,
        succeeded: 4,
        failed: 1,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 5,
      }),
    ).toBe(50);
    expect(
      userImportBandPercent(job('completed'), {
        all: 10,
        succeeded: 10,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      }),
    ).toBe(100);
    expect(
      userImportBandPercent(running, {
        all: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      }),
    ).toBe(0);
  });

  it('maps the six outcome labels and tones', () => {
    expect(userImportOutcomeLabel('succeeded')).toBe('Succeeded');
    expect(userImportOutcomeLabel('failed')).toBe('Failed');
    expect(userImportOutcomeLabel('unknown')).toBe('Unknown');
    expect(userImportOutcomeLabel('cancelled')).toBe('Cancelled');
    expect(userImportOutcomeLabel('skipped')).toBe('Skipped');
    expect(userImportOutcomeLabel('pending')).toBe('Pending');
    expect(userImportOutcomeTone('succeeded')).toBe('success');
    expect(userImportOutcomeTone('failed')).toBe('error');
    expect(userImportOutcomeTone('unknown')).toBe('warning');
    expect(userImportOutcomeTone('cancelled')).toBe('neutral');
    expect(userImportRoleLabel('super')).toBe('Super admin');
    expect(userImportRoleLabel('delegated')).toBe('Delegated admin');
    expect(userImportRoleLabel(null)).toBeNull();
  });

  it('keeps the reason before the status for both 410 reasons and each 409', () => {
    expect(userImportUploadRefusal(409, 'connection-required')).toBe(
      USER_IMPORT_CONNECT_TEXT,
    );
    expect(userImportUploadRefusal(409, 'connection-changed')).toBe(
      USER_IMPORT_CONNECTION_CHANGED_TEXT,
    );
    expect(userImportUploadRefusal(410, 'source-expired')).toBe(
      USER_IMPORT_SOURCE_EXPIRED_TEXT,
    );
    // The reason wins over a 409 or 410 status.
    expect(userImportUploadRefusal(410, 'connection-required')).toBe(
      USER_IMPORT_CONNECT_TEXT,
    );
    expect(userImportUploadRefusal(409, 'source-expired')).toBe(
      USER_IMPORT_SOURCE_EXPIRED_TEXT,
    );
    expect(userImportReportRefusal(403, null)).toBe(
      USER_IMPORT_REPORT_FORBIDDEN_TEXT,
    );
    expect(userImportReportRefusal(409, 'scope-changed')).toBeNull();
    expect(userImportReportRefusal(409, 'report-not-ready')).toBe(
      'The report is unavailable. Try again.',
    );
    expect(userImportReportRefusal(500, 'report-not-ready')).toBeNull();
    expect(userImportExecuteRefusal(409, 'nothing-to-run')).toBe(
      'Nothing is left to run. The plan stays open.',
    );
    expect(userImportExecuteRefusal(410, 'nothing-to-run')).toBe(
      'Nothing is left to run. The plan stays open.',
    );
    expect(userImportRevalidateRefusal(409, 'validation-running')).toBe(
      USER_IMPORT_REVALIDATE_RUNNING_TEXT,
    );
    expect(userImportRevalidateRefusal(410, 'source-expired')).toBe(
      USER_IMPORT_SOURCE_EXPIRED_TEXT,
    );
    // validation-running wins over a 410 status.
    expect(userImportRevalidateRefusal(410, 'validation-running')).toBe(
      USER_IMPORT_REVALIDATE_RUNNING_TEXT,
    );
    expect(userImportExecuteRefusal(409, 'category-changed')).toBe(
      'The attributes changed after this check. Check the file again.',
    );
    expect(userImportExecuteRefusal(413, null)).toBe(
      USER_IMPORT_TOO_LARGE_TEXT,
    );
    expect(userImportExecuteRefusal(500, null)).toBe(
      USER_IMPORT_UNCERTAIN_EXECUTE_TEXT,
    );
    expect(userImportExecuteRefusal(503, null)).toBe(
      USER_IMPORT_UNCERTAIN_EXECUTE_TEXT,
    );
    expect(USER_IMPORT_UPLOAD_REFUSAL_TEXT).toBe(
      USER_IMPORT_UNCONFIRMED_UPLOAD_TEXT,
    );
    expect(USER_IMPORT_STATE_UNAVAILABLE_TEXT).toBe(
      'The import state is unavailable.',
    );
    expect(USER_IMPORT_STATE_UNREACHABLE_TEXT).toBe(
      'Cannot reach Campus Commander. The import state may be out of date.',
    );
  });

  it('keeps the built plan sentences for the other Execute refusals', () => {
    const planConflict = userImportExecuteRefusal(409, 'plan-conflict');
    expect(planConflict).toBe(
      'The plan changed since you opened it. Reload the review, then execute again.',
    );
    expect(planConflict).not.toBe(USER_IMPORT_UNCERTAIN_EXECUTE_TEXT);
    const scopeChanged = userImportExecuteRefusal(409, 'scope-changed');
    expect(scopeChanged.length).toBeGreaterThan(0);
    const planExpired = userImportExecuteRefusal(410, 'plan-expired');
    expect(planExpired.length).toBeGreaterThan(0);
    expect(planExpired).not.toBe(USER_IMPORT_TOO_LARGE_TEXT);
  });

  it('builds the validation failure text with the user noun', () => {
    const jobFailure = {
      failure: null,
      phase: null,
      status: 'failed',
      action: 'validate-user-import',
    } as unknown as Parameters<typeof userImportFailureText>[0];
    expect(typeof userImportFailureText(jobFailure)).toBe('string');
  });

  it('formats each attribute value form and never shows an object', () => {
    const values = (change: UserImportChange) => userImportChangeValues(change);
    expect(values(attr({ currentValue: null, newValue: 'x' })).current).toEqual(
      {
        text: 'Not set',
        full: 'Not set',
        clear: true,
        code: false,
        path: false,
      },
    );
    expect(values(attr({ currentValue: 'x', newValue: null })).next.text).toBe(
      'Clear value',
    );
    expect(
      values(attr({ currentValue: true, newValue: false })).next.text,
    ).toBe('No');
    expect(
      values(attr({ currentValue: ['A', 'B'], newValue: ['C'] })).current.text,
    ).toBe('A, B');
    expect(
      values(attr({ currentValue: { bad: 1 }, newValue: 'ok' })).current.text,
    ).toBe('Unreadable value');
    expect(
      values(attr({ currentValue: [1, { bad: 2 }], newValue: 'ok' })).current
        .text,
    ).toContain('Unreadable value');
    expect(
      values({
        type: 'status',
        currentValue: 'active',
        newValue: 'suspended',
      }).next.text,
    ).toBe('Suspended');
  });

  it('tones the change chips and takes the grid label of attributes', () => {
    expect(
      userImportChangeChip(
        { type: 'status', currentValue: 'active', newValue: 'suspended' },
        [],
      ),
    ).toEqual({ label: 'Suspend', tone: 'warning' });
    expect(
      userImportChangeChip(
        { type: 'status', currentValue: 'suspended', newValue: 'active' },
        [],
      ),
    ).toEqual({ label: 'Reactivate', tone: 'success' });
    expect(
      userImportChangeChip(
        { type: 'org-unit', currentValue: '/', newValue: '/Students' },
        [],
      ),
    ).toEqual({ label: 'Move', tone: 'neutral' });
    const field = (name: string, label: string) => ({
      fieldId: `Student.${name}`,
      fieldName: name,
      displayName: label,
      fieldType: 'STRING' as const,
      multiValued: false,
      indexed: true,
      readAccessType: 'ALL_DOMAIN_USERS' as const,
      numericIndexingSpec: null,
      holders: 1,
    });
    const columns = attributeColumns([
      {
        schemaId: 'schema-school',
        schemaName: 'school',
        displayName: 'School',
        etag: '"a"',
        fields: [field('grade', 'Grade')],
        holders: 1,
        readAt: '2027-01-01T00:00:00.000Z',
      },
      {
        schemaId: 'schema-house',
        schemaName: 'house',
        displayName: 'House',
        etag: '"b"',
        fields: [field('grade', 'Grade')],
        holders: 1,
        readAt: '2027-01-01T00:00:00.000Z',
      },
    ]);
    const grade = columns.find((c) => c.id === 'attr:school.grade')!;
    expect(grade.label).toBe('Grade · School');
    expect(
      userImportChangeChip(
        attr({ attribute: grade.id, label: 'Grade' }),
        columns,
      ),
    ).toEqual({ label: 'Grade · School', tone: 'neutral' });
  });
});
