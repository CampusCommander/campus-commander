import {
  userExportReceiptSchema,
  type UserExportRequest,
  type UserReportColumn,
} from '@campus/application-contracts';
import type {
  ExportImportProfile,
  ExportImportTypes,
  ImportLine,
} from '../devices/export-import-profile';
import {
  USER_EXPORT_HELP_TOPICS,
  USER_EXPORT_PERSONAL_DATA_NOTE,
  USER_EXPORT_TITLE,
  USER_EXPORT_UNCONFIRMED_TEXT,
  USER_REPORT_TITLE,
  userExportFailureText,
  userExportLeftOutText,
  userExportLimitText,
  userExportRefusalText,
  userExportOmittedText,
  userReportColumnLabel,
} from './user-export-messages';
import type { UserAttributeColumn } from './user-fields';

/** The types that the user export gives the shared export store and dialog. */
export interface UserExportTypes extends ExportImportTypes {
  readonly source: Pick<UserExportRequest, 'gridId' | 'tabId' | 'sort'>;
  readonly request: UserExportRequest;
  readonly column: UserReportColumn;
  /** The user export has no import, so these members are never read. */
  readonly changes: never;
  readonly refresh: { readonly oldestObservedAt: string | null };
  readonly line: ImportLine;
}

/** The noun of the Users grid. */
export const USER_NOUN = Object.freeze({ one: 'user', many: 'users' });

/**
 * The profile of the Users grid export. It has no import member, and turns the Sheet,
 * schedule and Drive controls off (S5-F2 scope item 2).
 */
export function userExportProfile(
  attributes: () => readonly UserAttributeColumn[],
): ExportImportProfile<UserExportTypes> {
  return {
    drive: false,
    sheet: false,
    schedule: false,
    plainFormat: true,
    fileExpires: false,
    routes: { exports: '/api/users/exports' },
    actions: { export: 'export-users' },
    answers: { exportReceipt: userExportReceiptSchema },
    exportRequest: (source, { purpose, columns }) => ({
      gridId: source.gridId,
      tabId: source.tabId,
      purpose,
      sort: { field: source.sort.field, direction: source.sort.direction },
      columns: purpose === 'report' ? [...columns] : [],
    }),
    texts: {
      noun: USER_NOUN,
      exportTitle: USER_EXPORT_TITLE,
      reportTitle: USER_REPORT_TITLE,
      limit: (count, purpose) => userExportLimitText(count, purpose),
      leftOut: userExportLeftOutText,
      exportRefusal: (status, reason, context) =>
        userExportRefusalText(status, reason, context),
      exportFailure: userExportFailureText,
      exportReceiptUnexpected: USER_EXPORT_UNCONFIRMED_TEXT,
      exportUnreachable: USER_EXPORT_UNCONFIRMED_TEXT,
      personalDataNote: USER_EXPORT_PERSONAL_DATA_NOTE,
    },
    columnLabel: (column) => userReportColumnLabel(column, attributes()),
    help: USER_EXPORT_HELP_TOPICS,
  };
}

/** The omitted-users function, exported for tests of both purposes. */
export { userExportOmittedText };
