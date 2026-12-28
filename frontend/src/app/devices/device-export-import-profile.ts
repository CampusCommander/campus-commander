import {
  DEPROVISION_REASON_LABELS,
  DEVICE_REPORT_FIELD_LABELS,
  deviceExportReceiptSchema,
  deviceImportExecuteAnswerSchema,
  deviceImportPlanCancelAnswerSchema,
  deviceImportReceiptSchema,
  deviceImportReportSchema,
  matchDeviceEditHeaders,
  type DeviceExportRequest,
  type DeviceImportChangeSummary,
  type DeviceImportRefresh,
  type DeviceImportReportLine,
  type DeviceReportFieldId,
} from '@campus/application-contracts';
import { IMPORT_PHASE_LABELS } from '../jobs/job-fields';
import {
  DEPROVISION_LOCAL_DATA,
  DEPROVISION_MANAGEMENT,
  phraseError,
  phraseLabel,
  phraseMatches,
} from './device-action-messages';
import {
  DEVICE_NOUN,
  EXPORT_HELP_COLUMNS,
  EXPORT_HELP_COLUMNS_HEAD,
  EXPORT_HELP_INTRO,
  EXPORT_HELP_LIMITS,
  EXPORT_HELP_LIMITS_HEAD,
  EXPORT_HELP_RULES,
  EXPORT_HELP_RULES_HEAD,
  EXPORT_HELP_TOPIC_LABELS,
  EXPORT_HELP_TOPICS,
  EXPORT_TITLE,
  IMPORT_TITLE,
  REPORT_HELP_INTRO,
  REPORT_HELP_LIMITS,
  REPORT_TITLE,
  exportFailureText,
  exportLimitText,
  exportOmittedText,
  exportRefusalTextFor,
  type ExportHelpTopic,
} from './device-export-messages';
import {
  DEVICE_IMPORTS_PATH,
  IMPORT_DRIVE_HELP_ACCESS,
  IMPORT_DRIVE_HELP_ACCESS_HEAD,
  IMPORT_DRIVE_HELP_EXPORT,
  IMPORT_DRIVE_HELP_EXPORT_HEAD,
  IMPORT_DRIVE_HELP_IMPORT,
  IMPORT_DRIVE_HELP_IMPORT_HEAD,
  IMPORT_DRIVE_HELP_INTRO,
  IMPORT_HELP_CODES_LINE,
  IMPORT_HELP_LIMITS,
  IMPORT_HELP_LIMITS_HEAD,
  IMPORT_HELP_MODES,
  IMPORT_HELP_MODES_HEAD,
  IMPORT_HELP_REASON_CODES,
  IMPORT_HELP_REASON_HEAD,
  IMPORT_HELP_RULES,
  IMPORT_HELP_RULES_HEAD,
  IMPORT_HELP_STATUS_CODES,
  IMPORT_HELP_STATUS_HEAD,
  NOT_IN_INVENTORY_LABEL,
  REVIEW_HELP_EXECUTE,
  REVIEW_HELP_EXECUTE_HEAD,
  REVIEW_HELP_INTRO,
  REVIEW_HELP_PLAN,
  REVIEW_HELP_PLAN_HEAD,
  REVIEW_HELP_REJECTED,
  REVIEW_HELP_REJECTED_HEAD,
  deviceCountText,
  executeFailureText,
  executeJobsLine,
  importFailureView,
  importReportPath,
  importStoppedReadsLine,
  importUploadFailureText,
  reportChangeChip,
  reportChangeLine,
  reportChangeValues,
  reportOldestLine,
  reportRefreshLine,
} from './device-import-messages';
import { resultCell } from './device-import-results';
import { cutDevicePath } from './device-path-cut';
import type {
  ExportImportProfile,
  ExportImportTypes,
  HelpBlock,
  OneWayWarning,
  PlanLine,
} from './export-import-profile';

/** The types of the Devices grid. */
export interface DeviceExportImportTypes extends ExportImportTypes {
  readonly source: Pick<DeviceExportRequest, 'gridId' | 'tabId' | 'sort'>;
  readonly request: DeviceExportRequest;
  readonly column: DeviceReportFieldId;
  readonly changes: DeviceImportChangeSummary;
  readonly refresh: DeviceImportRefresh;
  readonly line: DeviceImportReportLine;
}

/**
 * The lines of the one numbered step of state 16 (G4 A): the field change line and one line for
 * each action or reason group, all inside the one import job that Execute creates.
 */
function planLines(changes: DeviceImportChangeSummary): readonly PlanLine[] {
  const lines: PlanLine[] = [];
  if (changes.fieldChanges > 0)
    lines.push({
      key: 'field-changes',
      action: 'Update device annotations',
      line: `${changes.fieldChanges.toLocaleString('en-US')} field ${
        changes.fieldChanges === 1 ? 'change' : 'changes'
      }`,
      scope: deviceCountText(changes.fieldChangeDevices),
    });
  if (changes.disable > 0)
    lines.push({
      key: 'disable',
      action: 'Disable devices',
      line: '',
      scope: deviceCountText(changes.disable),
    });
  if (changes.reenable > 0)
    lines.push({
      key: 'reenable',
      action: 'Re-enable devices',
      line: '',
      scope: deviceCountText(changes.reenable),
    });
  for (const entry of changes.deprovision)
    lines.push({
      key: `deprovision-${entry.reason}`,
      action: 'Deprovision devices',
      line: `(${DEPROVISION_REASON_LABELS[entry.reason]})`,
      scope: deviceCountText(entry.devices),
    });
  return lines;
}

/** The one-way warning of each Deprovision reason (state 16). */
function oneWayWarnings(
  changes: DeviceImportChangeSummary,
  lines: readonly DeviceImportReportLine[],
): readonly OneWayWarning[] {
  return changes.deprovision.map((entry) => {
    // The plan names its devices when the page holds them (state 16 shows 04A9BVS).
    const ids = lines
      .filter(
        (line) =>
          line.change?.type === 'status' &&
          line.change.action === 'deprovision' &&
          line.change.reason === entry.reason,
      )
      .map((line) => line.serialNumber ?? line.deviceId)
      .filter((id): id is string => id !== null);
    return {
      key: entry.reason,
      action: 'Deprovision',
      scope:
        ids.length === entry.devices && ids.length <= 3
          ? ids.join(', ')
          : deviceCountText(entry.devices),
      reason: `(${DEPROVISION_REASON_LABELS[entry.reason]})`,
      paragraphs: [DEPROVISION_MANAGEMENT, DEPROVISION_LOCAL_DATA],
    };
  });
}

/** The help topics of states 06, 07, 09, 11, and 13 to 15, in reading order. */
const HELP_BLOCKS: Readonly<Record<ExportHelpTopic, readonly HelpBlock[]>> = {
  export: [
    { kind: 'paragraph', text: EXPORT_HELP_INTRO },
    { kind: 'heading', text: EXPORT_HELP_COLUMNS_HEAD },
    {
      kind: 'table',
      head: ['Column', 'Use'],
      rows: EXPORT_HELP_COLUMNS.map(({ column, use }) => [column, use]),
    },
    { kind: 'heading', text: EXPORT_HELP_RULES_HEAD },
    { kind: 'list', items: EXPORT_HELP_RULES },
    { kind: 'heading', text: EXPORT_HELP_LIMITS_HEAD },
    { kind: 'list', items: EXPORT_HELP_LIMITS },
  ],
  report: [
    { kind: 'paragraph', text: REPORT_HELP_INTRO },
    { kind: 'heading', text: EXPORT_HELP_LIMITS_HEAD },
    { kind: 'list', items: REPORT_HELP_LIMITS },
  ],
  import: [
    { kind: 'heading', text: IMPORT_HELP_MODES_HEAD },
    {
      kind: 'terms',
      rows: IMPORT_HELP_MODES.map(({ mode, text }) => [mode, text]),
    },
    { kind: 'heading', text: IMPORT_HELP_RULES_HEAD },
    { kind: 'list', items: IMPORT_HELP_RULES },
    { kind: 'heading', text: IMPORT_HELP_LIMITS_HEAD },
    {
      kind: 'table',
      head: ['Field', 'Limit'],
      rows: IMPORT_HELP_LIMITS.map(({ field, limit }) => [field, limit]),
    },
    { kind: 'heading', text: IMPORT_HELP_STATUS_HEAD },
    {
      kind: 'table',
      head: ['Status cell', 'Effect'],
      rows: IMPORT_HELP_STATUS_CODES,
      code: true,
    },
    { kind: 'heading', text: IMPORT_HELP_REASON_HEAD },
    {
      kind: 'table',
      head: ['Reason code', 'Label'],
      rows: IMPORT_HELP_REASON_CODES,
      code: true,
    },
    { kind: 'paragraph', text: IMPORT_HELP_CODES_LINE },
  ],
  review: [
    { kind: 'paragraph', text: REVIEW_HELP_INTRO },
    { kind: 'heading', text: REVIEW_HELP_PLAN_HEAD },
    { kind: 'list', items: REVIEW_HELP_PLAN },
    { kind: 'heading', text: REVIEW_HELP_EXECUTE_HEAD },
    { kind: 'list', items: REVIEW_HELP_EXECUTE },
    { kind: 'heading', text: REVIEW_HELP_REJECTED_HEAD },
    { kind: 'list', items: REVIEW_HELP_REJECTED },
  ],
  drive: [
    { kind: 'paragraph', text: IMPORT_DRIVE_HELP_INTRO },
    { kind: 'heading', text: IMPORT_DRIVE_HELP_EXPORT_HEAD },
    { kind: 'list', items: IMPORT_DRIVE_HELP_EXPORT },
    { kind: 'heading', text: IMPORT_DRIVE_HELP_IMPORT_HEAD },
    { kind: 'list', items: IMPORT_DRIVE_HELP_IMPORT },
    { kind: 'heading', text: IMPORT_DRIVE_HELP_ACCESS_HEAD },
    { kind: 'list', items: IMPORT_DRIVE_HELP_ACCESS },
  ],
};

/** The export and import of the Devices grid, as the owner approved it on 2026-10-28. */
export const DEVICE_EXPORT_IMPORT_PROFILE: ExportImportProfile<DeviceExportImportTypes> =
  {
    drive: true,
    sheet: true,
    schedule: true,
    plainFormat: false,
    fileExpires: true,
    routes: { exports: '/api/devices/exports' },
    actions: { export: 'export-devices' },
    answers: { exportReceipt: deviceExportReceiptSchema },
    exportRequest: (
      { gridId, tabId, sort },
      { purpose, format, columns, schedule },
    ) => ({
      gridId,
      tabId,
      purpose,
      format,
      sort,
      columns: purpose === 'report' ? [...columns] : [],
      ...(schedule ? { schedule } : {}),
    }),
    texts: {
      noun: DEVICE_NOUN,
      exportTitle: EXPORT_TITLE,
      reportTitle: REPORT_TITLE,
      limit: exportLimitText,
      leftOut: exportOmittedText,
      exportRefusal: (status, reason) =>
        exportRefusalTextFor(DEVICE_NOUN, status, reason),
      exportFailure: exportFailureText,
      exportReceiptUnexpected:
        'Campus Commander answered an unexpected export receipt. Try again.',
      exportUnreachable:
        'Cannot reach Campus Commander. The export did not start.',
    },
    columnLabel: (column) => DEVICE_REPORT_FIELD_LABELS[column],
    help: EXPORT_HELP_TOPICS.map((id) => ({
      id,
      label: EXPORT_HELP_TOPIC_LABELS[id],
      blocks: HELP_BLOCKS[id],
    })),
    imports: {
      routes: { imports: DEVICE_IMPORTS_PATH },
      actions: { validate: 'validate-device-import' },
      answers: {
        importReceipt: deviceImportReceiptSchema,
        report: deviceImportReportSchema,
        cancel: deviceImportPlanCancelAnswerSchema,
        execute: deviceImportExecuteAnswerSchema,
      },
      matchHeaders: matchDeviceEditHeaders,
      texts: {
        importTitle: IMPORT_TITLE,
        refreshPhase: IMPORT_PHASE_LABELS['refresh'],
        refresh: reportRefreshLine,
        oldest: reportOldestLine,
        stoppedReads: importStoppedReadsLine,
        uploadRefusal: importUploadFailureText,
        validationFailure: importFailureView,
        executeRefusal: executeFailureText,
      },
      identity: {
        column: 'Device',
        route: '/devices',
        id: (line) => line.deviceId,
        linkLabel: (line) => `Open device ${line.deviceId}`,
        name: (line) => line.serialNumber ?? line.deviceId ?? '',
        missing: () => NOT_IN_INVENTORY_LABEL,
      },
      change: {
        chip: reportChangeChip,
        values: reportChangeValues,
        // A path cuts at a `/` boundary and keeps whole trailing segments, and the tooltip of the
        // cell holds the whole path (design section 9, ruling 3).
        cellText: (value) =>
          value.path ? cutDevicePath(value.text, 32) : value.text,
      },
      plan: {
        // One line for each field change and each status change. A status action counts its changes,
        // never the devices of an overlapping field change (R2).
        changes: (changes) =>
          changes.fieldChanges +
          changes.disable +
          changes.reenable +
          changes.deprovision.reduce((sum, entry) => sum + entry.devices, 0),
        // The proposed source rows of the report, one row per device (state 16).
        records: (counts) => counts.proposed,
        summary: reportChangeLine,
        // A Disable, a Re-enable, or any Deprovision reason group is a status change (G3 A).
        job: (changes) =>
          executeJobsLine(
            changes.fieldChanges > 0,
            changes.disable > 0 ||
              changes.reenable > 0 ||
              changes.deprovision.length > 0,
          ),
        lines: planLines,
        oneWay: oneWayWarnings,
      },
      typedWord: {
        needed: (changes) => changes.deprovision.length > 0,
        label: phraseLabel('deprovision'),
        error: phraseError('deprovision'),
        matches: (typed) => phraseMatches('deprovision', typed),
      },
      results: {
        path: ({ displayId, view, page }) =>
          importReportPath(DEVICE_IMPORTS_PATH, displayId, view, page),
        answer: deviceImportReportSchema,
        operation: (line) =>
          line.jobDisplayId && line.operationNumber !== null
            ? { job: line.jobDisplayId, number: line.operationNumber }
            : null,
        cell: resultCell,
      },
    },
  };
