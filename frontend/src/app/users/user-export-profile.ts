import {
  userExportReceiptSchema,
  type UserAttributeCategories,
  type UserExportRequest,
  type UserImportSummary,
  type UserReportColumn,
} from '@campus/application-contracts';
import type {
  ExportImportProfile,
  ExportImportTypes,
  ImportProfile,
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
import { userImportProfile, type UserImportLine } from './user-import-profile';
import type { UserAttributeColumn } from './user-fields';

/** The types that the user export gives the shared export store and dialog. */
export interface UserExportTypes extends ExportImportTypes {
  readonly source: Pick<UserExportRequest, 'gridId' | 'tabId' | 'sort'>;
  readonly request: UserExportRequest;
  readonly column: UserReportColumn;
  /** The proposed changes of the user import plan. */
  readonly changes: UserImportSummary;
  readonly refresh: {
    readonly staleUsersRead: number;
    readonly oldestObservedAt: string | null;
  };
  readonly line: UserImportLine;
}

/** The noun of the Users grid. */
export const USER_NOUN = Object.freeze({ one: 'user', many: 'users' });

/**
 * The profile of the Users grid export and import. It turns the Sheet, schedule and Drive
 * controls off (S5-F2 scope item 2, R24).
 */
export function userExportProfile(
  attributes: () => readonly UserAttributeColumn[],
  categories: () => UserAttributeCategories | null = () => null,
): ExportImportProfile<UserExportTypes> {
  const imports: ImportProfile<UserExportTypes> = userImportProfile(
    attributes,
    categories,
  );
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
    imports,
  };
}

/** The omitted-users function, exported for tests of both purposes. */
export { userExportOmittedText };
