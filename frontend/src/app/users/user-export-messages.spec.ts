import { describe, expect, it } from 'vitest';
import {
  USER_EXPORT_ENTRY_LABEL,
  USER_EXPORT_HELP_TOPICS,
  USER_EXPORT_NOTHING_SELECTED_TEXT,
  USER_EXPORT_OFFLINE_EXPORT_TEXT,
  USER_EXPORT_OFFLINE_REPORT_TEXT,
  USER_EXPORT_PERMISSION_TEXT,
  USER_EXPORT_PERSONAL_DATA_NOTE,
  USER_EXPORT_TITLE,
  USER_EXPORT_TOO_LARGE_TEXT,
  USER_REPORT_ENTRY_LABEL,
  USER_REPORT_TITLE,
  userExportEntryNote,
  userExportFailureText,
  userExportLimitText,
  userExportOmittedText,
  userExportRefusalText,
  userReportColumnLabel,
} from './user-export-messages';
import type { UserAttributeColumn } from './user-fields';

const entry = (
  overrides: Partial<Parameters<typeof userExportEntryNote>[0]> = {},
) =>
  userExportEntryNote({
    entry: 'export',
    offline: false,
    canRead: true,
    canBulk: true,
    canExport: true,
    selectionCount: 48,
    ...overrides,
  });

describe('user export texts (S5-F2 section 5)', () => {
  it('uses the approved titles, labels and personal data line', () => {
    expect(USER_EXPORT_TITLE).toBe('Export users');
    expect(USER_REPORT_TITLE).toBe('Create a report');
    expect(USER_EXPORT_ENTRY_LABEL).toBe('Export');
    expect(USER_REPORT_ENTRY_LABEL).toBe('Reports');
    expect(USER_EXPORT_PERSONAL_DATA_NOTE).toBe(
      'The file holds personal data: names, email addresses, and attribute values.',
    );
  });

  it('gives each disabled entry its own reason in the built order', () => {
    expect(entry()).toBeNull();
    expect(entry({ selectionCount: 0 })).toEqual({
      text: '',
      actions: [],
      error: false,
    });
    expect(entry({ offline: true, canExport: false })?.text).toBe(
      USER_EXPORT_OFFLINE_EXPORT_TEXT,
    );
    expect(entry({ entry: 'report', offline: true })?.text).toBe(
      USER_EXPORT_OFFLINE_REPORT_TEXT,
    );
    expect(entry({ canExport: false })?.text).toBe(USER_EXPORT_PERMISSION_TEXT);
    expect(entry({ canExport: false })?.text).toBe('Requires User Export');
    expect(entry({ canRead: false, canBulk: false })?.text).toBe(
      'Requires User Export',
    );
    expect(entry({ canBulk: false })?.text).toBe('Requires User Export');
  });

  it('writes the over-limit line for both purposes with the real count', () => {
    expect(userExportLimitText(62480, 'edit')).toBe(
      'An edit export holds at most 50,000 users. This selection holds 62,480. Filter the grid to 50,000 users or fewer, then select them again.',
    );
    expect(userExportLimitText(50001, 'report')).toBe(
      'A report holds at most 50,000 users. This selection holds 50,001. Filter the grid to 50,000 users or fewer, then select them again.',
    );
  });

  it('writes the omitted line for zero, one, two and more users and both purposes', () => {
    expect(userExportOmittedText(0)).toBe('');
    expect(userExportOmittedText(1, 'edit')).toBe(
      '1 selected user is outside your access and is left out of the export.',
    );
    expect(userExportOmittedText(2, 'edit')).toBe(
      '2 selected users are outside your access and are left out of the export.',
    );
    expect(userExportOmittedText(1, 'report')).toBe(
      '1 selected user is outside your access and is left out of the report.',
    );
    expect(userExportOmittedText(62480, 'report')).toBe(
      '62,480 selected users are outside your access and are left out of the report.',
    );
  });

  it('maps every refused start status and reason to a safe sentence', () => {
    expect(userExportRefusalText(401, 'x')).toBe(
      'Your session ended. Sign in again, then export.',
    );
    expect(userExportRefusalText(403, 'x')).toBe(
      'You do not have permission to export these users.',
    );
    expect(userExportRefusalText(409, 'selection-expired')).toBe(
      'Your selection expired. Select the users again.',
    );
    expect(userExportRefusalText(409, 'category-changed')).toBe(
      'The attribute columns changed. Reload the grid, then create the report again.',
    );
    expect(userExportRefusalText(409, 'connection-changed')).toBe(
      'The Google connection changed. Reload the grid, then select the users again.',
    );
    expect(userExportRefusalText(409, 'connection-required')).toBe(
      'Connect Google Workspace before you export users.',
    );
    expect(userExportRefusalText(422, 'nothing-selected')).toBe(
      USER_EXPORT_NOTHING_SELECTED_TEXT,
    );
    expect(
      userExportRefusalText(422, 'selection-too-large', {
        purpose: 'edit',
        count: 62480,
      }),
    ).toBe(userExportLimitText(62480, 'edit'));
    expect(
      userExportRefusalText(422, 'selection-too-large', {
        purpose: 'report',
        count: 50001,
      }),
    ).toBe(userExportLimitText(50001, 'report'));
    expect(userExportRefusalText(422, 'nothing-to-export')).toBe(
      'None of the selected users are in your export access.',
    );
    expect(userExportRefusalText(422, 'export-too-large')).toBe(
      USER_EXPORT_TOO_LARGE_TEXT,
    );
    expect(USER_EXPORT_TOO_LARGE_TEXT).not.toContain('1 GiB');
    expect(userExportRefusalText(503, 'storage-unavailable')).toBe(
      'Campus Commander could not store the file. Export again.',
    );
    expect(userExportRefusalText(503, 'inventory-unavailable')).toBe(
      'Campus Commander could not read the users. Export again.',
    );
    expect(userExportRefusalText(503, 'interrupted')).toBe(
      'The export stopped before it finished. Export again.',
    );
    expect(userExportRefusalText(500, 'raw-secret-cell')).toBe(
      'Campus Commander could not start the export. Try again.',
    );
  });

  it('maps every job failure without echoing raw values', () => {
    expect(userExportFailureText('export-too-large')).toBe(
      USER_EXPORT_TOO_LARGE_TEXT,
    );
    expect(userExportFailureText('storage-unavailable')).toBe(
      'Campus Commander could not store the file. Export again.',
    );
    expect(userExportFailureText('inventory-unavailable')).toBe(
      'Campus Commander could not read the users. Export again.',
    );
    expect(userExportFailureText('interrupted')).toBe(
      'The export stopped before it finished. Export again.',
    );
    expect(userExportFailureText('permission-changed')).toBe(
      'Your permissions changed while the export ran. Reload the page, then export again.',
    );
    expect(userExportFailureText('connection-changed')).toBe(
      'The Google connection changed while the export ran. Export again.',
    );
    expect(userExportFailureText(null)).toBe(
      'The export failed before it wrote a file. Export again.',
    );
    expect(userExportFailureText(null)).not.toContain('example.org');
  });

  it('offers the Export, Reports, Import and Review help topics with the approved text', () => {
    expect(USER_EXPORT_HELP_TOPICS.map((topic) => topic.id)).toEqual([
      'export',
      'report',
      'import',
      'review',
    ]);
    expect(USER_EXPORT_HELP_TOPICS.map((topic) => topic.label)).toEqual([
      'Export',
      'Reports',
      'Import',
      'Review',
    ]);
    const text = JSON.stringify(USER_EXPORT_HELP_TOPICS);
    expect(text).toContain('Export writes one row per selected user.');
    expect(text).toContain('Edit the file, then import it.');
    expect(text).toContain(
      'The Import topic lists the status codes and the forms of the attribute cells.',
    );
    expect(text).toContain('Import changes existing users only.');
    expect(text).toContain(
      'A plan that suspends a user needs the typed word SUSPEND.',
    );
    expect(text).toContain('Nothing reaches Google before Execute.');
    expect(text).not.toContain('Drive');
    expect(text).not.toContain('Sheet');
    expect(text).not.toContain('schedule');
    expect(text).toContain('User ID');
    expect(text).toContain('Identifies the user. Keep it.');
    expect(text).toContain('Marks the rows that you edit. Keep it.');
    expect(text).toContain('A report cannot be imported.');
    expect(text).toContain('A report holds at most 50,000 users.');
  });

  it('labels a report column with its grid label and attribute category', () => {
    const attributes: UserAttributeColumn[] = [
      {
        id: 'attr:Student.grade_level',
        schemaName: 'Student',
        fieldName: 'grade_level',
        schemaDisplayName: 'Student information',
        label: 'Grade level',
        field: {
          fieldId: 'Student.grade_level',
          fieldName: 'grade_level',
          displayName: 'Grade level',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 1,
        },
      },
    ];
    expect(userReportColumnLabel('primaryEmail', attributes)).toBe(
      'Primary email',
    );
    expect(userReportColumnLabel('attr:Student.grade_level', attributes)).toBe(
      'Grade level',
    );
    expect(userReportColumnLabel('attr:Missing.value', attributes)).toBe(
      'attr:Missing.value',
    );
  });
});
