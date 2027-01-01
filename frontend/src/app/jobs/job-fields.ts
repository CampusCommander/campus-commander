import {
  JOB_ACTION_LABELS,
  jobDisplayIdSchema,
  type EntityType,
  type JobAction,
  type JobFailure,
  type JobImportSummary,
  type JobPerson,
  type JobPhase,
  type JobProgress,
  type JobRefreshOf,
  type JobStatus,
  type JobSummary,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';

/** The seven server filters of the Jobs grid (design 2.5). */
export type JobFilter =
  | { field: 'jobId'; value: string }
  | { field: 'status'; values: JobStatus[] }
  | { field: 'action'; values: JobAction[] }
  | { field: 'entityType'; values: EntityType[] }
  | { field: 'requestedBy'; id: string; displayName: string }
  | {
      field: 'createdAt' | 'finishedAt';
      from: string | null;
      to: string | null;
      /** The frame shortcut. The stored bounds are absolute. */
      preset?: 'last-7-days';
    };

export type JobFilterFieldId = JobFilter['field'];
export type JobFilterKind =
  | 'text'
  | 'status'
  | 'action'
  | 'entityType'
  | 'person'
  | 'range';

export interface JobFilterField {
  id: JobFilterFieldId;
  label: string;
  kind: JobFilterKind;
}

export const JOB_FILTER_FIELDS: readonly JobFilterField[] = [
  { id: 'jobId', label: 'Job ID', kind: 'text' },
  { id: 'status', label: 'Status', kind: 'status' },
  { id: 'action', label: 'Action', kind: 'action' },
  { id: 'entityType', label: 'Entity type', kind: 'entityType' },
  { id: 'requestedBy', label: 'Requested by', kind: 'person' },
  { id: 'createdAt', label: 'Created', kind: 'range' },
  { id: 'finishedAt', label: 'Finished', kind: 'range' },
];

export const JOB_STATUS_LABELS: Readonly<Record<JobStatus, string>> = {
  accepted: 'Accepted',
  queued: 'Queued',
  held: 'Held',
  running: 'Running',
  'awaiting-devices': 'Awaiting devices',
  completed: 'Completed',
  'completed-with-errors': 'Completed with errors',
  failed: 'Failed',
  'needs-review': 'Needs review',
  cancelled: 'Cancelled',
};

export const JOB_STATUSES: readonly JobStatus[] = Object.keys(
  JOB_STATUS_LABELS,
) as JobStatus[];

/** The six account actions, in the table order of S4 design section 1. */
export const ACCOUNT_JOB_ACTIONS: readonly JobAction[] = [
  'suspend-users',
  'reactivate-users',
  'move-users',
  'sign-out-users',
  'require-password-change',
  'reset-password',
];

/**
 * The Actions filter lists every job action (record D1, D3).
 * Wipe user data and Powerwash follow Reboot. Deprovision follows Re-enable.
 * Import changes follows Validate device import (G13 A).
 * The three category actions follow the two user jobs. Set attributes and the six account
 * actions follow. The user export and the two user import actions close the list.
 */
export const JOB_ACTIONS: readonly JobAction[] = [
  'update-device-annotations',
  'refresh-inventory',
  'reboot-devices',
  'wipe-user-data',
  'powerwash-devices',
  'disable-devices',
  'reenable-devices',
  'deprovision-devices',
  'export-devices',
  'validate-device-import',
  'apply-device-import',
  'create-category',
  'edit-category',
  'delete-category',
  'set-attributes',
  ...ACCOUNT_JOB_ACTIONS,
  'export-users',
  'validate-user-import',
  'apply-user-import',
];

/** One tone per status for the chip dot and label (UI-04). */
export type JobStatusTone =
  | 'neutral'
  | 'info'
  | 'warning'
  | 'error'
  | 'success';

export function statusTone(status: JobStatus): JobStatusTone {
  switch (status) {
    case 'running':
    case 'awaiting-devices':
      return 'info';
    case 'held':
    case 'needs-review':
      return 'warning';
    case 'completed-with-errors':
    case 'failed':
      return 'error';
    case 'completed':
      return 'success';
    default:
      return 'neutral';
  }
}

export function actionLabel(action: JobAction): string {
  return JOB_ACTION_LABELS[action];
}

/**
 * The label of one action in the Actions filter and its chip (R39 f). Two actions import
 * changes, so the filter names the entity type. The row, the page title, and the bell keep
 * the contract label `Import changes`.
 */
export function actionFilterLabel(action: JobAction): string {
  if (action === 'apply-device-import') return 'Import device changes';
  if (action === 'apply-user-import') return 'Import user changes';
  return actionLabel(action);
}

/**
 * The scope of a job: the category display name of a category job, an entity count,
 * every entity, or the rows of an export or an import. The S2 sign-off names the
 * category, and the owner names the user count of a value job (UM state 10).
 */
export function scopeLabel(
  job: Pick<JobSummary, 'scope' | 'entityType' | 'category' | 'refreshOf'>,
): string {
  const { scope, entityType } = job;
  // A category job covers every user, and its scope line names the category.
  if (job.category) return job.category.scopeName;
  if (scope.kind === 'rows')
    return scope.deviceCount === null
      ? 'Rows'
      : `${scope.deviceCount.toLocaleString('en-US')} ${
          scope.deviceCount === 1 ? 'row' : 'rows'
        }`;
  if (scope.kind === 'all-devices' || scope.deviceCount === null)
    return `All ${jobNouns(job).many}`;
  return entityCountText(entityType, scope.deviceCount);
}

const count = (value: number) => value.toLocaleString('en-US');

/** The first letter in upper case. A sentence of the copy starts with the entity noun. */
export function capitalized(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** The two entity types of the Entity type filter (document A section 5). */
export const JOB_ENTITY_TYPES: readonly EntityType[] = ['device', 'user'];

/** The option label of each entity type. */
export const ENTITY_TYPE_LABELS: Readonly<Record<EntityType, string>> = {
  device: 'Device',
  user: 'User',
};

/**
 * The nouns of one job entity type. A user job names users where a device job names devices
 * (document A section 5).
 */
export function entityNouns(entityType: EntityType): {
  one: string;
  many: string;
} {
  return entityType === 'user'
    ? { one: 'user', many: 'users' }
    : { one: 'device', many: 'devices' };
}

/** The nouns of a refresh that reads neither devices nor users. */
const REFRESH_NOUNS: Readonly<
  Record<JobRefreshOf, { one: string; many: string }>
> = {
  'organization-units': {
    one: 'organization unit',
    many: 'organization units',
  },
  'custom-attribute-categories': {
    one: 'custom attribute category',
    many: 'custom attribute categories',
  },
};

/** The nouns of what one job covers: the items that `refreshOf` names, else its entities. */
export function jobNouns(job: Pick<JobSummary, 'entityType' | 'refreshOf'>): {
  one: string;
  many: string;
} {
  return job.refreshOf
    ? REFRESH_NOUNS[job.refreshOf]
    : entityNouns(job.entityType);
}

/** The noun that a count selects. */
export function entityNoun(entityType: EntityType, value: number): string {
  const nouns = entityNouns(entityType);
  return value === 1 ? nouns.one : nouns.many;
}

/** "1 device", "4 devices", "1 user", or "4 users". */
export function entityCountText(entityType: EntityType, value: number): string {
  return `${count(value)} ${entityNoun(entityType, value)}`;
}

/**
 * A cancelled Refresh all saves none of the devices that it read.
 * A refresh of selected devices keeps the devices that it read.
 */
export function cancelledRefreshAll(
  job: Pick<JobSummary, 'action' | 'status' | 'scope'>,
): boolean {
  return (
    job.action === 'refresh-inventory' &&
    job.status === 'cancelled' &&
    job.scope.kind === 'all-devices'
  );
}

/**
 * The counts of the items that neither succeeded nor failed, each only above 0. The Jobs list, the
 * activity panel, and Audit print them after the failed count, in this order.
 */
export function otherCounts(
  counts: Pick<JobProgress, 'unknown' | 'skipped' | 'expired' | 'cancelled'>,
): string[] {
  return (['unknown', 'skipped', 'expired', 'cancelled'] as const)
    .filter((outcome) => counts[outcome] > 0)
    .map((outcome) => `${count(counts[outcome])} ${outcome}`);
}

/** The counter line of a progress cell. Pending leads, then the exceptions. */
function counterLine(progress: JobProgress): string {
  return [
    progress.pending ? `${count(progress.pending)} pending` : '',
    progress.failed ? `${count(progress.failed)} failed` : '',
    ...otherCounts(progress),
  ]
    .filter(Boolean)
    .join(' · ');
}

function updateProgress(job: JobSummary): [string, string] {
  const { status, progress } = job;
  const total = progress.total ?? progress.succeeded;
  switch (status) {
    case 'accepted':
      return ['Not started', 'Accepted'];
    case 'queued':
      return [
        `${count(progress.succeeded)} of ${count(total)} complete`,
        'Waiting for dispatch',
      ];
    case 'running':
      return [
        `${count(progress.succeeded)} of ${count(total)} complete`,
        counterLine(progress) || 'In progress',
      ];
    case 'awaiting-devices':
      return [
        `${count(progress.succeeded)} of ${count(total)} complete`,
        counterLine(progress) || 'Waiting for each device',
      ];
    case 'completed':
      return [
        `${count(total)} of ${count(total)} complete`,
        'All updates confirmed',
      ];
    case 'completed-with-errors':
      return [
        `${count(progress.succeeded)} succeeded`,
        counterLine(progress) || 'Completed with errors',
      ];
    case 'failed':
      return [
        `${count(progress.succeeded)} succeeded`,
        counterLine(progress) || 'Job failed',
      ];
    case 'needs-review':
      return [
        `${count(progress.succeeded)} succeeded`,
        counterLine(progress) || 'Needs review',
      ];
    case 'cancelled':
      return [
        `${count(progress.succeeded)} succeeded`,
        counterLine(progress) || 'Cancelled',
      ];
    default:
      return ['Not started', 'In progress'];
  }
}

/**
 * What a refresh read. A job with `refreshOf` counts its changed items, and a run that did not
 * complete stores one entry for the whole read. Its line holds no count, and only a completed
 * refresh says "read".
 */
export function refreshReadText(
  job: Pick<JobSummary, 'entityType' | 'refreshOf' | 'progress' | 'status'>,
): string {
  if (!job.refreshOf)
    return `${entityCountText(job.entityType, job.progress.succeeded)} read`;
  const many = capitalized(jobNouns(job).many);
  return job.status === 'completed' ? `${many} read` : many;
}

/** Refresh jobs hold no operations. Their progress lines follow the frame style. */
function refreshProgress(job: JobSummary): [string, string] {
  const { status, progress } = job;
  const read = refreshReadText(job);
  // A cancelled refresh of all devices or all users stores one entry for the whole read, so its
  // line holds no count.
  const exceptions =
    job.refreshOf || cancelledRefreshAll(job) ? '' : counterLine(progress);
  switch (status) {
    case 'accepted':
      return ['Not started', 'Accepted'];
    case 'queued':
      return ['Not started', 'Waiting for dispatch'];
    case 'held':
      return ['Waiting to start', 'Google backoff'];
    case 'running':
      return [read, 'Refresh in progress'];
    case 'completed':
      return [read, 'Refresh complete'];
    case 'completed-with-errors':
      return [read, exceptions || 'Refresh completed with errors'];
    case 'failed':
      return [read, exceptions || 'Refresh failed'];
    case 'needs-review':
      return [read, 'Refresh needs review'];
    case 'cancelled':
      return [
        cancelledRefreshAll(job) ? `${read} · none saved` : read,
        exceptions || 'Refresh cancelled',
      ];
    default:
      return ['Not started', 'In progress'];
  }
}

/** The two lines of a Progress cell. The first line is the primary state. */
export function progressLines(job: JobSummary): [string, string] {
  if (job.action === 'refresh-inventory') return refreshProgress(job);
  // An export counts the rows that it wrote (design section 9, state 26).
  if (job.action === 'export-devices' || job.action === 'export-users')
    return exportProgress(job);
  // A validation names its phase, its refusal, or its plan (state 26, behavior 7). The user
  // validation counts rows and stale users; a user change job keeps the built update counts.
  if (job.action === 'validate-device-import') return importProgress(job);
  if (job.action === 'validate-user-import') return userImportProgress(job);
  return updateProgress(job);
}

/** The five phase labels of a validation job (states 12, 23, 24, and 26). */
export const IMPORT_PHASE_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    upload: 'Upload',
    'header-check': 'Header check',
    refresh: 'Refresh stale devices',
    compare: 'Compare',
    report: 'Report',
  });

/** The rows of a validation job: the row scope when it exists, else its progress. */
function importRows(job: JobSummary): number {
  const scoped = job.scope.kind === 'rows' ? job.scope.deviceCount : null;
  return scoped ?? job.progress.total ?? job.progress.succeeded;
}

/**
 * The Progress cell of a validation job (design section 9, state 26). The first line counts the
 * rows that the job read or checked, and the second names the phase, the refusal, or the plan.
 */
export function importProgress(job: JobSummary): [string, string] {
  const rows = countLabel(importRows(job), 'row', 'rows');
  const phase = job.phase;
  if (job.status === 'running' || job.status === 'awaiting-devices') {
    if (phase?.name === 'refresh' && phase.total !== null)
      return [
        `${count(phase.done)} of ${countLabel(
          phase.total,
          'stale device',
          'stale devices',
        )} read`,
        IMPORT_PHASE_LABELS['refresh'],
      ];
    if (phase?.name === 'compare' && phase.total !== null)
      return [
        `${count(phase.done)} of ${countLabel(
          phase.total,
          'row',
          'rows',
        )} checked`,
        IMPORT_PHASE_LABELS['compare'],
      ];
    if (phase?.name === 'report')
      return [`${rows} checked`, IMPORT_PHASE_LABELS['report']];
    return [`${rows} read`, IMPORT_PHASE_LABELS['header-check']];
  }
  if (job.status === 'failed' || job.status === 'needs-review')
    return [`${rows} checked`, importRefusalLabel(job.importSummary)];
  if (job.status === 'cancelled')
    return [
      phase?.name === 'refresh' && phase.total !== null
        ? `${count(phase.done)} of ${countLabel(
            phase.total,
            'stale device',
            'stale devices',
          )} read`
        : `${rows} read`,
      'No report',
    ];
  return [`${rows} checked`, importPlanLine(job.importSummary)];
}

/** The short label of each user validation refusal code. The full sentence stays in the dialog. */
const USER_IMPORT_REFUSAL_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    'unreadable-file': 'File is not UTF-8',
    'ragged-record': 'A row has too many columns',
    'unterminated-quote': 'An open quote',
    'malformed-quote': 'A misplaced quote',
    'cell-too-long': 'A cell is too long',
    'record-too-long': 'A row is too long',
    'too-many-rows': 'Too many rows',
    'header-refused': 'Header check failed',
    'drive-file-unavailable': 'Drive file unavailable',
    // A Drive source that Google refused, or that is over a limit (Drive slice design section 1).
    'drive-source-unavailable': 'Drive file unavailable',
    'source-too-large': 'File too large',
    'rows-too-large': 'Rows too large',
    'source-expired': 'File no longer available',
  });

/** The validation failure labels that apply to a validation. Export-only copy is absent. */
const VALIDATION_FAILURE_LABELS: Readonly<Partial<Record<JobFailure, string>>> =
  Object.freeze({
    'storage-unavailable': 'Storage unavailable',
    'inventory-unavailable': 'Inventory unavailable',
    'permission-changed': 'Permission changed',
    'connection-changed': 'Connection changed',
    'drive-unavailable': 'Drive unavailable',
  });

/**
 * The Progress cell of a user validation job (S5-F3b scope 3). The checked rows are the
 * succeeded and failed rows of the job. A user change job keeps `updateProgress`.
 */
export function userImportProgress(job: JobSummary): [string, string] {
  const rows = countLabel(
    job.progress.succeeded + job.progress.failed,
    'row',
    'rows',
  );
  const phase = job.phase;
  const staleUsers = (total: number) =>
    `${count(phase?.done ?? 0)} of ${countLabel(total, 'stale user', 'stale users')} read`;
  switch (job.status) {
    case 'accepted':
    case 'queued':
      return ['Not started', 'Waiting to start'];
    case 'held':
      return ['Not started', 'Waiting for Google'];
    case 'running':
    case 'awaiting-devices':
      if (phase?.name === 'refresh')
        return [
          phase.total === null ? 'In progress' : staleUsers(phase.total),
          'Refresh stale users',
        ];
      if (phase?.name === 'compare')
        return [
          phase.total === null
            ? 'In progress'
            : `${count(phase.done)} of ${countLabel(phase.total, 'row', 'rows')} checked`,
          'Compare',
        ];
      if (phase?.name === 'report') return [`${rows} checked`, 'Report'];
      return ['In progress', 'Header check'];
    case 'failed':
    case 'needs-review':
      return [`${rows} checked`, userImportFailureLine(job)];
    case 'cancelled':
      return [
        phase?.name === 'refresh' && phase.total !== null
          ? staleUsers(phase.total)
          : `${rows} checked`,
        'No report',
      ];
    default:
      return [`${rows} checked`, importPlanLine(job.importSummary)];
  }
}

/** The second line of a failed user validation. No refusal code ever shows raw. */
function userImportFailureLine(
  job: Pick<JobSummary, 'importSummary' | 'failure'>,
): string {
  const refusal = job.importSummary?.refusal ?? null;
  if (refusal)
    return Object.hasOwn(USER_IMPORT_REFUSAL_LABELS, refusal)
      ? USER_IMPORT_REFUSAL_LABELS[refusal]!
      : 'Validation failed';
  if (job.failure !== null)
    return Object.hasOwn(VALIDATION_FAILURE_LABELS, job.failure)
      ? VALIDATION_FAILURE_LABELS[job.failure]!
      : 'Validation failed';
  return 'Validation failed';
}

/** The grid line of the plan state of a finished validation (state 26, behavior 7). */
export function importPlanLine(summary: JobImportSummary | null): string {
  if (!summary) return 'Validated';
  switch (summary.planState) {
    case 'executed':
      return 'Plan executed';
    case 'cancelled':
      return 'Plan cancelled';
    case 'expired':
      return 'Plan expired';
    case 'open':
      return 'Plan open';
    default:
      break;
  }
  if (summary.proposed === 0 && summary.rejected > 0)
    return `${count(summary.rejected)} rejected · no changes`;
  if (summary.proposed === 0 && summary.rejected === 0)
    return 'No update needed';
  return 'Validated';
}

/** The short grid line of a refused device validation (state 26, behavior 7). */
export function importRefusalLabel(summary: JobImportSummary | null): string {
  switch (summary?.refusal) {
    case 'unreadable-file':
      return 'File is not UTF-8';
    case 'ragged-record':
      return 'A row has too many columns';
    case 'unterminated-quote':
      return 'An open quote';
    case 'malformed-quote':
      return 'A misplaced quote';
    case 'cell-too-long':
      return 'A cell is too long';
    case 'record-too-long':
      return 'A row is too long';
    case 'too-many-rows':
      return 'Too many rows';
    case 'header-refused':
      return 'Header check failed';
    // A Drive source that Google refused, or that is over a limit (Drive slice design section 1).
    case 'drive-file-unavailable':
    case 'drive-source-unavailable':
      return 'Drive file unavailable';
    case 'source-too-large':
      return 'File too large';
    case 'rows-too-large':
      return 'Rows too large';
    default:
      // The summary may carry the short reason of the stored refusal instead of a code.
      return summary?.refusal ?? 'Validation failed';
  }
}

/** The short failure of an export row (design section 9, state 26). */
export function exportFailureLabel(failure: JobFailure | null): string {
  switch (failure) {
    case 'export-too-large':
      return 'Export too large';
    case 'storage-unavailable':
      return 'Storage unavailable';
    case 'inventory-unavailable':
      return 'Inventory unavailable';
    case 'interrupted':
      return 'The export stopped';
    case 'permission-changed':
      return 'Permission changed';
    case 'connection-changed':
      return 'Connection changed';
    // A Sheet export that Google refused or that Sheets stopped (Drive slice design section 6).
    case 'drive-unavailable':
      return 'Drive unavailable';
    case 'sheet-write-failed':
      return 'Sheet write failed';
    default:
      return 'Export failed';
  }
}

/** The second line of a running export: the phase that holds the file (design section 2). */
function exportPhaseLine(phase: JobPhase | null, userExport: boolean): string {
  // A user export writes one CSV file and never runs a Sheet phase (S5-F2 F6).
  if (!userExport && phase?.name === 'create-sheet')
    return 'Creating Google Sheet';
  return phase?.name === 'prepare-download'
    ? 'Preparing the download'
    : 'Writing rows';
}

/**
 * The rows written by an export, from the observed phase (design section 2).
 *
 * The worker writes `phase_done` and `phase_total` while it writes rows, and it leaves
 * `progress.succeeded` at zero until the finish. The write phase ends before the download
 * phase starts, and the worker resets the download phase to `{done: 0, total: null}`. A Sheet
 * export stages every row before it creates the Sheet, so `create-sheet` holds the same fact
 * (Drive slice design section 6). The scope holds the row count of the completed write phase.
 */
export function exportRows(
  job: Pick<JobSummary, 'scope' | 'progress' | 'phase' | 'action'>,
): { written: number; total: number | null } {
  const target = job.scope.deviceCount ?? job.progress.total ?? null;
  const userExport = job.action === 'export-users';
  if (job.phase?.name === 'write-rows')
    return { written: job.phase.done, total: job.phase.total ?? target };
  if (
    job.phase?.name === 'prepare-download' ||
    (!userExport && job.phase?.name === 'create-sheet')
  ) {
    const total = target ?? job.progress.succeeded;
    // Every row was written before the file phase began.
    return { written: total, total };
  }
  const written = job.progress.succeeded;
  return { written, total: target ?? (written > 0 ? written : null) };
}

/**
 * The Progress cell of an export job (design section 9, state 26). The first line counts the
 * rows that the job wrote; the second line names the phase, the file, or the failure.
 */
function exportProgress(job: JobSummary): [string, string] {
  const { written, total } = exportRows(job);
  const rows = (value: number) => countLabel(value, 'row', 'rows');
  const userExport = job.action === 'export-users';
  const ready =
    job.exportSummary?.purpose === 'report'
      ? 'Report ready'
      : !userExport && job.phase?.name === 'create-sheet'
        ? 'Google Sheet ready'
        : 'Edit file ready';
  switch (job.status) {
    case 'running':
      return [
        total === null
          ? `${rows(written)} written`
          : `${count(written)} of ${countLabel(total, 'row', 'rows')} written`,
        exportPhaseLine(job.phase, userExport),
      ];
    case 'completed':
      return [`${rows(written)} written`, ready];
    case 'completed-with-errors':
      return [`${rows(written)} written`, 'Export completed with errors'];
    case 'failed':
    case 'needs-review':
      return [`${rows(written)} written`, exportFailureLabel(job.failure)];
    case 'cancelled':
      return [`${rows(written)} written`, 'Export stopped'];
    case 'held':
      return ['Not started', 'Waiting for Google'];
    case 'accepted':
    case 'queued':
    case 'awaiting-devices':
      return ['Not started', 'Waiting to start'];
    default:
      return ['Not started', 'In progress'];
  }
}

/** "10:40 AM". A Recent row carries its exact timestamp on the time element. */
export function formatClockTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** The Waiting row of a running pipeline job before its first batch claim (G15 A). */
export const QUEUED_WAITING_LINE =
  'Queued — Will start automatically as soon as resources free up.';

/**
 * The one line of a Waiting row. The server lists the waiting jobs in its own order. A device job
 * that has not claimed its first batch reads as `queued`, and a user job that waits for its write
 * slot keeps its dispatch line (design section 10.3, F1-2 B, SO-2 A).
 */
export function waitingLine(job: JobSummary): string {
  if (job.status === 'queued' && job.entityType === 'device')
    return QUEUED_WAITING_LINE;
  return `${JOB_STATUS_LABELS[job.status]} · Waiting for dispatch`;
}

/**
 * A job with an error status that only skipped or cancelled its items. No item needs a review, so
 * its Recent row is neutral. A failed job without any count is not such a job.
 */
function onlySkippedOrCancelled(job: JobSummary): boolean {
  const { succeeded, failed, unknown, skipped, expired, cancelled } =
    job.progress;
  return (
    (job.status === 'failed' || job.status === 'completed-with-errors') &&
    succeeded + failed + unknown + expired === 0 &&
    skipped + cancelled > 0
  );
}

/** The tone of a Recent row. The status chip of the same job keeps the tone of its status. */
export function recentTone(job: JobSummary): JobStatusTone {
  return onlySkippedOrCancelled(job) ? 'neutral' : statusTone(job.status);
}

/**
 * The status label with its counts for a Recent row. An unknown outcome keeps its label. A job
 * that only skipped or cancelled its items shows its counts without the label.
 */
export function recentLine(job: JobSummary): string {
  const label = JOB_STATUS_LABELS[job.status];
  const [primary, exceptions] = progressLines(job);
  if (onlySkippedOrCancelled(job)) return `${primary} · ${exceptions}`;
  switch (job.status) {
    case 'cancelled':
    case 'completed-with-errors':
    case 'failed':
    case 'needs-review':
      return `${label} · ${primary} · ${exceptions}`;
    default:
      return `${label} · ${primary}`;
  }
}

/** The share of a job that is complete. A job without a total has no determinate bar. */
export function progressPercent(job: JobSummary): number | null {
  const rows =
    job.action === 'export-devices' || job.action === 'export-users'
      ? exportRows(job)
      : { written: job.progress.succeeded, total: job.progress.total };
  if (rows.total === null || rows.total === 0) return null;
  return Math.min(100, Math.round((rows.written / rows.total) * 100));
}

/** The progress and requester line of a Running row. */
export function runningLine(job: JobSummary): string {
  return `${progressLines(job)[0]} · ${job.requestedBy.displayName}`;
}

/** "Sep 5, 10:40 AM". A different year carries its year to stay unambiguous. */
export function formatTimestamp(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  return date.toLocaleString('en-US', options);
}

/** A short local date and time for a filter chip. */
export function formatFilterTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function durationSeconds(startIso: string, endIso: string): number {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    return 0;
  return Math.floor((end - start) / 1000);
}

/** "18s", "2m 08s", or "1h 04m". */
export function formatDuration(startIso: string, endIso: string): string {
  const total = durationSeconds(startIso, endIso);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** The second line of a Created cell: the job duration. */
export function durationLine(job: JobSummary, now = new Date()): string {
  if (!job.startedAt) return 'Not started';
  if (job.finishedAt) return formatDuration(job.startedAt, job.finishedAt);
  return `Elapsed ${formatDuration(job.startedAt, now.toISOString())}`;
}

export function filterField(id: JobFilterFieldId): JobFilterField {
  const field = JOB_FILTER_FIELDS.find((candidate) => candidate.id === id);
  if (!field) throw new Error(`Unknown job filter field ${id}`);
  return field;
}

/** The chip text of one applied filter. */
export function jobFilterLabel(filter: JobFilter): string {
  const label = filterField(filter.field).label;
  switch (filter.field) {
    case 'jobId':
      return `${label}: ${filter.value}`;
    case 'status':
      return `${label}: ${filter.values
        .map((value) => JOB_STATUS_LABELS[value])
        .join(', ')}`;
    case 'action':
      return `${label}: ${filter.values.map(actionFilterLabel).join(', ')}`;
    case 'entityType':
      return `${label}: ${filter.values
        .map((value) => ENTITY_TYPE_LABELS[value])
        .join(', ')}`;
    case 'requestedBy':
      return `${label}: ${filter.displayName}`;
    default: {
      if (filter.preset === 'last-7-days') return `${label}: Last 7 days`;
      if (filter.from && filter.to)
        return `${label}: ${formatFilterTime(filter.from)} – ${formatFilterTime(filter.to)}`;
      if (filter.from)
        return `${label}: after ${formatFilterTime(filter.from)}`;
      if (filter.to) return `${label}: before ${formatFilterTime(filter.to)}`;
      return label;
    }
  }
}

/** A job ID filter accepts the display ID shapes of this slice. */
export function validJobId(value: string): boolean {
  return jobDisplayIdSchema.safeParse(value.trim()).success;
}

/** The query string of the list route. Only the seven server filters appear. */
export function jobFilterQuery(
  filters: readonly JobFilter[],
  cursor: string | null,
): string {
  const params = new URLSearchParams();
  for (const filter of filters) {
    switch (filter.field) {
      case 'jobId':
        params.set('jobId', filter.value);
        break;
      case 'status':
        if (filter.values.length) params.set('status', filter.values.join(','));
        break;
      case 'action':
        if (filter.values.length) params.set('action', filter.values.join(','));
        break;
      case 'entityType':
        if (filter.values.length)
          params.set('entityType', filter.values.join(','));
        break;
      case 'requestedBy':
        params.set('requestedBy', filter.id);
        break;
      case 'createdAt':
        if (filter.from) params.set('createdFrom', filter.from);
        if (filter.to) params.set('createdTo', filter.to);
        break;
      case 'finishedAt':
        if (filter.from) params.set('finishedFrom', filter.from);
        if (filter.to) params.set('finishedTo', filter.to);
        break;
    }
  }
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export function sameFilters(
  left: readonly JobFilter[],
  right: readonly JobFilter[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A `datetime-local` value in the browser's time zone. */
export function dateTimeInputValue(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function dateTimeInputToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The frame's example window, as absolute bounds. */
export function lastSevenDays(now = new Date()): { from: string; to: string } {
  return {
    from: new Date(now.getTime() - 7 * 86_400_000).toISOString(),
    to: now.toISOString(),
  };
}

export function personLabel(person: JobPerson): string {
  return person.displayName;
}
