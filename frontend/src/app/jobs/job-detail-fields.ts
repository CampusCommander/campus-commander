import {
  DEPROVISION_REASON_LABELS,
  DEVICE_UPDATE_FIELD_LABELS,
  EDIT_IMPORT_MODE_LABELS,
  jobOperationFieldSchema,
  type JobAccountRowsPage,
  type JobCommandState,
  type JobDetail,
  type JobFailedActivityOperation,
  type JobOperation,
  type JobOutcome,
  type JobStatus,
  type JobUnknownActivityOperation,
  type AssetAction,
} from '@campus/application-contracts';
import { covered } from '../access-scope/asset-coverage';
import type { AuthStore } from '../auth.store';
import { countLabel } from '../count-label';
import { statusText } from '../devices/device-fields';
import {
  ACCOUNT_JOB_ACTIONS,
  cancelledRefreshAll,
  capitalized,
  entityCountText,
  entityNoun,
  entityNouns,
  exportFailureLabel,
  exportRows,
  formatDuration,
  formatTimestamp,
  importPlanLine as importSummaryPlanLine,
  jobNouns,
  refreshReadText,
  scopeLabel,
  userImportProgress,
} from './job-fields';

/** The outcome tones of the shared status chip (UI-04). */
export type OutcomeTone = 'neutral' | 'info' | 'warning' | 'error' | 'success';

export const OUTCOME_LABELS: Readonly<Record<JobOutcome, string>> = {
  pending: 'Pending',
  succeeded: 'Succeeded',
  failed: 'Failed',
  unknown: 'Unknown',
  skipped: 'Skipped',
  expired: 'Expired',
  cancelled: 'Cancelled',
};

export function outcomeTone(outcome: JobOutcome): OutcomeTone {
  switch (outcome) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'error';
    case 'unknown':
    case 'expired':
      return 'warning';
    default:
      return 'neutral';
  }
}

/**
 * The chip of one issued command state (step 5 mockup, note 12).
 * Pending delivery is neutral. Acknowledged is info. Google reports `sent`
 * between them, so the plain state name carries the same neutral tone.
 */
const COMMAND_STATE_CHIPS: Readonly<
  Record<JobCommandState, { label: string; tone: OutcomeTone }>
> = {
  'pending-delivery': { label: 'Pending delivery', tone: 'neutral' },
  sent: { label: 'Sent', tone: 'neutral' },
  acknowledged: { label: 'Acknowledged', tone: 'info' },
};

/** The chip of one operation. A command in flight shows its stored command state. */
export function operationChip(operation: JobOperation): {
  label: string;
  tone: OutcomeTone;
} {
  if (operation.outcome === 'pending' && operation.commandState)
    return COMMAND_STATE_CHIPS[operation.commandState];
  return {
    label: OUTCOME_LABELS[operation.outcome],
    tone: outcomeTone(operation.outcome),
  };
}

/** The note of an operation that never left the worker (choice 12). */
export const NOT_SENT_NOTE = 'Not sent to Google';

/**
 * The notes under an outcome chip (mockup state 09, DEVICE-02).
 * A cancelled operation never left the worker, so it says so (choice 12).
 * A command that still waits, or settled unknown, keeps Google's expiry, because the
 * command stays armed at Google. An unknown Wipe user data or Powerwash row names the
 * 30-day watch window (record ruling 2). Reboot keeps its own window, so it names none.
 */
export function outcomeNotes(
  job: Pick<JobDetail, 'action'>,
  operation: JobOperation,
  now = new Date(),
): readonly string[] {
  if (operation.outcome === 'cancelled') return [NOT_SENT_NOTE];
  if (!isCommandOperation(operation)) return [];
  const notes: string[] = [];
  if (
    operation.outcome === 'unknown' &&
    operation.outcomeReason === 'not-observed' &&
    job.action !== 'reboot-devices'
  )
    notes.push('No result in 30 days');
  if (
    operation.commandExpiresAt &&
    (operation.outcome === 'pending' || operation.outcome === 'unknown')
  )
    notes.push(`Expires ${formatTimestamp(operation.commandExpiresAt, now)}`);
  return notes;
}

/** One counter of the outcome row. Order follows the frame. */
export interface JobCounter {
  key: string;
  label: string;
  value: number | null;
  tone: OutcomeTone;
}

/**
 * The seven counters of the job detail (step 5 mockup, note 11).
 * A cancelled Refresh all reads its succeeded count as devices read and saved none.
 * Expired follows Unknown. Pending counts Pending delivery and Acknowledged.
 * Cancelled reads the stored count (design section 6, choice 13).
 */
export function jobCounters(
  job: Pick<
    JobDetail,
    'progress' | 'action' | 'status' | 'scope' | 'refreshOf'
  >,
): readonly JobCounter[] {
  const { progress } = job;
  return [
    {
      key: 'succeeded',
      label:
        cancelledRefreshAll(job) && !job.refreshOf
          ? 'Read · none saved'
          : 'Succeeded',
      value: progress.succeeded,
      tone: 'success',
    },
    { key: 'failed', label: 'Failed', value: progress.failed, tone: 'error' },
    {
      key: 'unknown',
      label: 'Unknown',
      value: progress.unknown,
      tone: 'warning',
    },
    {
      key: 'expired',
      label: 'Expired',
      value: progress.expired,
      tone: 'warning',
    },
    {
      key: 'pending',
      label: 'Pending',
      value: progress.pending,
      tone: 'neutral',
    },
    {
      key: 'skipped',
      label: 'Skipped',
      value: progress.skipped,
      tone: 'neutral',
    },
    {
      key: 'cancelled',
      label: 'Cancelled',
      value: progress.cancelled,
      tone: 'neutral',
    },
  ];
}

/** The server totals of the account rows. They count each outcome of the whole job. */
export type AccountTotals = JobAccountRowsPage['totals'];

/**
 * An account job with the counts of its row totals, so the counters and the rows of the page come
 * from one read.
 */
export function withAccountTotals(
  job: JobDetail,
  totals: AccountTotals,
): JobDetail {
  const { all, ...outcomes } = totals;
  const { failed, unknown } = job.latestActivity;
  return {
    ...job,
    progress: { ...outcomes, total: all, expired: 0 },
    latestActivity: {
      ...job.latestActivity,
      failed: { ...failed, count: totals.failed },
      unknown: { ...unknown, count: totals.unknown },
    },
  };
}

/**
 * The counters of an account job without row totals. The failed, unknown, and cancelled counts
 * show a dash until the first totals arrive.
 */
export function openAccountCounters(
  job: Parameters<typeof jobCounters>[0],
): readonly JobCounter[] {
  const mixed = ['failed', 'unknown', 'cancelled'];
  return jobCounters(job).map((counter) =>
    mixed.includes(counter.key) ? { ...counter, value: null } : counter,
  );
}

/** The counters of a user change job before its first row totals: each count reads the dash. */
export function openUserImportCounters(
  job: Parameters<typeof jobCounters>[0],
): readonly JobCounter[] {
  return jobCounters(job).map((counter) => ({ ...counter, value: null }));
}

/** The failed, unknown, and expired operations that the attention filter reads. */
export function attentionCount(job: JobDetail): number {
  return job.progress.failed + job.progress.unknown + job.progress.expired;
}

/** The operations that the job records. A running full sync holds null. */
export function operationTotal(job: JobDetail): number {
  return job.progress.total ?? job.scope.deviceCount ?? 0;
}

/** The second line of the identity card of frame 104:209. */
export function identityLine(job: JobDetail, now = new Date()): string {
  const duration = job.startedAt
    ? `Duration: ${formatDuration(job.startedAt, job.finishedAt ?? now.toISOString())}`
    : 'Duration: not started';
  return `Requested by ${job.requestedBy.displayName} · ${formatTimestamp(
    job.createdAt,
    now,
  )} · ${duration}`;
}

/** The card heading of frame 104:209: "UPD-006 · 6 devices". A category job names its category. */
export function scopeHeading(job: JobDetail): string {
  const scopeName = job.category?.scopeName;
  if (scopeName) return `${job.displayId} · ${scopeName}`;
  if (job.refreshOf) return `${job.displayId} · ${scopeLabel(job)}`;
  const count = job.scope.deviceCount;
  return count === null
    ? job.displayId
    : `${job.displayId} · ${entityCountText(job.entityType, count)}`;
}

/** "Annotated location". The label of each writable field, or a dash without one. */
export function fieldLabel(field: JobOperation['field']): string {
  return field === null ? '—' : DEVICE_UPDATE_FIELD_LABELS[field];
}

/** The Operation cell of one row. A command or status row names its action. */
export function operationLabel(operation: JobOperation): string {
  switch (operation.operation) {
    case 'reboot':
      return 'Reboot';
    case 'wipe-users':
      return 'Wipe user data';
    case 'powerwash':
      return 'Powerwash';
    case 'disable':
      return 'Disable';
    case 'reenable':
      return 'Re-enable';
    case 'deprovision':
      return 'Deprovision';
    default:
      return fieldLabel(operation.field);
  }
}

/** A command row has no Reconcile action (record default 4). */
export function isCommandOperation(
  operation: Pick<JobOperation, 'operation'>,
): boolean {
  return (
    operation.operation === 'reboot' ||
    operation.operation === 'wipe-users' ||
    operation.operation === 'powerwash'
  );
}

/** A command job offers no Reconcile for any operation (record default 4, D13). */
export function isCommandJob(job: Pick<JobDetail, 'action'>): boolean {
  return (
    job.action === 'reboot-devices' ||
    job.action === 'wipe-user-data' ||
    job.action === 'powerwash-devices'
  );
}

/** An account job of S4 design section 1. One operation changes one user. */
export function isAccountJob(job: Pick<JobDetail, 'action'>): boolean {
  return ACCOUNT_JOB_ACTIONS.includes(job.action);
}

/** A before value. A command reads "—", as in Figma 99:73. */
export function beforeText(operation: JobOperation): string {
  switch (operation.operation) {
    case 'reboot':
    case 'wipe-users':
    case 'powerwash':
      return '—';
    case 'disable':
    case 'reenable':
    case 'deprovision':
      return operation.baselineValue
        ? statusText(operation.baselineValue)
        : '—';
    default:
      return operation.baselineValue ?? 'Not set';
  }
}

/** A requested value. A command repeats its action; a status change names the status. */
export function requestedText(operation: JobOperation): string {
  switch (operation.operation) {
    case 'reboot':
      return 'Reboot';
    case 'wipe-users':
      return 'Wipe user data';
    case 'powerwash':
      return 'Powerwash';
    case 'disable':
      return operation.requestedValue
        ? statusText(operation.requestedValue)
        : 'Disabled';
    case 'reenable':
      return operation.requestedValue
        ? statusText(operation.requestedValue)
        : 'Active';
    case 'deprovision':
      return operation.requestedValue
        ? statusText(operation.requestedValue)
        : 'Deprovisioned';
    case 'move':
      // A Move always carries its destination path (addendum section 1).
      return operation.requestedValue ?? '—';
    default:
      return operation.requestedValue ?? 'Clear value';
  }
}

/**
 * The value that Google returned for one row, or null when Requested already states it.
 * A command row holds no field value. A status row names its status. An update row names the
 * observed value only when it differs from the request, because a read-back can settle
 * `value-differs` with a third value (design addendum section 1, mockup note 17).
 */
export function observedText(operation: JobOperation): string | null {
  const observed = operation.observedValue;
  if (observed === null) return null;
  switch (operation.operation) {
    case 'reboot':
    case 'wipe-users':
    case 'powerwash':
      return null;
    case 'disable':
    case 'reenable':
    case 'deprovision': {
      // A status is an enum, and Google can return it in another case. Compare the labels.
      const status = statusText(observed);
      return status === requestedText(operation) ? null : status;
    }
    default:
      // A field value is arbitrary text, and the Requested cell can show a label that is
      // also valid content ("Clear value"). Compare the stored strings, then display.
      return observed === operation.requestedValue ? null : observed;
  }
}

/** The time of one operation, as in the frame. The full time stays on the element. */
export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * The operation number of an update, status, or import operation ID (`STS-002-12` gives `12`,
 * `UPD-001-2-notes` gives `2`, `CHG-004-3` gives `3`). An update row names its field, and the
 * field never changes the number.
 */
export function operationNumber(operationId: string): string | null {
  // Commands offer no reconciliation (record default 4), so a CMD- ID stays invalid.
  const match = /^(?:UPD|STS|CHG)-\d{3,}-(\d+)(?:-(.+))?$/.exec(operationId);
  if (!match) return null;
  const field = match[2];
  if (field !== undefined && !jobOperationFieldSchema.safeParse(field).success)
    return null;
  return match[1] ?? null;
}

/**
 * Reconcile of an update operation needs `covered` for `jobs:read` or `jobs:manage`, and coverage
 * of `devices:write`. The requester of the job needs no job permission (owner, 2026-12-24).
 * Reconcile of a status operation needs coverage of `devices:status`. A
 * Deprovision operation needs coverage of `devices:deprovision`. A value row and an account row
 * offer none, because `Jobs.reconcile` refuses every such job with 404. A command row offers none,
 * because the operations grid excludes it (record default 4, D13). An import job holds both row
 * types, so the action follows the row: a status row needs the action of the row and a field row
 * needs devices:write (IMP-2 addendum section 9). The server applies this rule in
 * `requireReconcileActions` (`api/src/app/devices/device-updates-actions.ts`).
 */
export function canReconcile(
  auth: InstanceType<typeof AuthStore>,
  job: Pick<JobDetail, 'action' | 'statusAction' | 'requestedBy'>,
  operation: Pick<JobOperation, 'operation'> | null = null,
): boolean {
  if (auth.metadata()?.phase !== 3) return false;
  if (isCommandJob(job)) return false;
  // A value row, an account row, and a user import job offer none, because Jobs.reconcile
  // refuses every such job with 404.
  if (
    isAccountJob(job) ||
    job.action === 'set-attributes' ||
    job.action === 'create-category' ||
    job.action === 'edit-category' ||
    job.action === 'delete-category' ||
    job.action === 'validate-user-import' ||
    job.action === 'apply-user-import'
  )
    return false;
  const own = job.requestedBy.id === auth.session()?.identity.id;
  if (!own && !covered(auth, 'jobs:read') && !covered(auth, 'jobs:manage'))
    return false;
  return covered(auth, reconcileGrant(job, operation));
}

/** The one asset action that Reconcile of a row needs. An import row names its own action. */
function reconcileGrant(
  job: Pick<JobDetail, 'action' | 'statusAction'>,
  operation: Pick<JobOperation, 'operation'> | null,
): AssetAction {
  // A status row of an import job answers its own operation, and a field row answers none.
  const statusAction =
    job.action === 'apply-device-import'
      ? importStatusAction(operation)
      : job.statusAction;
  if (statusAction === 'deprovision') return 'devices:deprovision';
  if (statusAction) return 'devices:status';
  return 'devices:write';
}

/** The status action of one import row, or null for a field row. */
function importStatusAction(
  operation: Pick<JobOperation, 'operation'> | null,
): 'disable' | 'reenable' | 'deprovision' | null {
  const action = operation?.operation;
  return action === 'disable' ||
    action === 'reenable' ||
    action === 'deprovision'
    ? action
    : null;
}

/** The Deprovision reason of the identity card (record D12, Figma 106:203). */
export function reasonLine(
  job: Pick<JobDetail, 'deprovisionReason'>,
): string | null {
  return job.deprovisionReason
    ? `Deprovision reason: ${DEPROVISION_REASON_LABELS[job.deprovisionReason]}`
    : null;
}

/** A finished job offers no cancel, because no work remains (design section 6). */
export function isFinishedJob(status: JobStatus): boolean {
  return (
    status === 'completed' ||
    status === 'completed-with-errors' ||
    status === 'failed' ||
    status === 'needs-review' ||
    status === 'cancelled'
  );
}

/** The three states of the toolbar control (design section 6, choices 1, 2, and 8). */
export type CancelState = 'none' | 'request' | 'requested';

/**
 * The control shows while the server permits Cancel and work remains that has not reached Google.
 * Awaiting devices, a finished job, and a job without pending work hide it (record:73).
 * A stored request shows the disabled control until the job ends.
 */
export function cancelState(job: JobDetail): CancelState {
  if (!job.canCancel) return 'none';
  if (job.cancelRequest)
    return isFinishedJob(job.status) ? 'none' : 'requested';
  if (isFinishedJob(job.status) || job.status === 'awaiting-devices')
    return 'none';
  // A refresh has no operations, and no waiting status exists (design O1 ruling).
  if (job.action === 'refresh-inventory') return 'request';
  // An export or a validation has no per-device operations either. Cancel stops its worker
  // (design section 9, built behavior 8).
  // A Sheet export offers no Cancel pending work once its Sheet write starts: the partial Sheet
  // stays in My Drive and the job records no link (Drive slice design section 6, behavior 6).
  if (job.action === 'export-devices' && job.phase?.name === 'create-sheet')
    return 'none';
  if (
    job.action === 'export-devices' ||
    job.action === 'export-users' ||
    job.action === 'validate-device-import' ||
    job.action === 'validate-user-import'
  )
    return 'request';
  return (job.progress.pending ?? 0) > 0 ? 'request' : 'none';
}

/** The identity line of a stored cancel request (choice 10). */
export function cancelLine(
  job: Pick<JobDetail, 'cancelRequest'>,
  now = new Date(),
): string | null {
  const request = job.cancelRequest;
  if (!request) return null;
  return `Cancellation requested by ${request.by.displayName} · ${formatTimestamp(
    request.at,
    now,
  )}`;
}

/** The banner copy of a stored cancel request. */
export interface CancelBannerCopy {
  /** The clause after "Cancellation requested ·". */
  title: string;
  body: string;
}

/**
 * The banner copy of a cancel request.
 * A command job warns that each sent command still runs on its device.
 * An update or status job keeps the built copy, because its sent work is a Google request.
 */
export function cancelBanner(job: Pick<JobDetail, 'action'>): CancelBannerCopy {
  if (isCommandJob(job))
    return {
      title: 'Sent commands still run on their devices',
      body: 'Campus Commander sends no new command. Each sent command runs when its device connects, or it expires. Nothing rolls back.',
    };
  if (job.action === 'validate-user-import')
    return {
      title: 'The job stops within 30 seconds',
      body: 'The validation writes no report and no plan. No user changes.',
    };
  return {
    title: 'The job stops within 30 seconds',
    body: 'Requests already sent to Google finish and keep their results. Pending operations that have not reached Google end Cancelled. Nothing rolls back.',
  };
}

export interface CancelQuestion {
  title: string;
  /** The paragraphs of the question, named by aria-describedby (state 25 adds a third). */
  paragraphs: readonly string[];
  dismissLabel: string;
  confirmLabel: string;
}

const countText = (value: number) => value.toLocaleString('en-US');

/** The confirmed noun of the running question (choice 5, G12 A). */
function confirmedNoun(job: JobDetail): { one: string; many: string } {
  if (
    job.action === 'disable-devices' ||
    job.action === 'reenable-devices' ||
    job.action === 'deprovision-devices'
  )
    return { one: 'status change', many: 'status changes' };
  if (
    job.action === 'reboot-devices' ||
    job.action === 'wipe-user-data' ||
    job.action === 'powerwash-devices'
  )
    return { one: 'command', many: 'commands' };
  // An import job counts changes: a field change and a status change are one each. An account
  // job counts one change for each user. A user change job counts its users as an account job.
  if (
    job.action === 'apply-device-import' ||
    job.action === 'apply-user-import' ||
    isAccountJob(job)
  )
    return { one: 'change', many: 'changes' };
  return { one: 'update', many: 'updates' };
}

/**
 * The identity line of a plan job: its import (behavior 10, G7 A). A job of another kind has no
 * import and reads no line.
 */
export function importPlanLine(
  job: Pick<JobDetail, 'importDisplayId'>,
): string | null {
  const importId = job.importDisplayId;
  return importId ? `Import ${importId}` : null;
}

/** The mode and file name line of a user validation identity card. */
export function userImportSourceLine(
  job: Pick<JobDetail, 'action' | 'importSummary' | 'importSource'>,
): string | null {
  if (job.action !== 'validate-user-import' || !job.importSummary) return null;
  const mode = EDIT_IMPORT_MODE_LABELS[job.importSummary.mode];
  const name = job.importSource?.name;
  return name ? `${mode} · ${name}` : mode;
}

/**
 * The plan line of a user validation identity card. An open plan whose deadline passed
 * reads Plan expired, as the list row does.
 */
export function userImportPlanLine(
  job: Pick<JobDetail, 'action' | 'status' | 'importSummary' | 'plan'>,
  now: number = Date.now(),
): string | null {
  if (job.action !== 'validate-user-import' || !job.importSummary) return null;
  if (job.plan?.state === 'open' && Date.parse(job.plan.expiresAt) <= now)
    return 'Plan expired';
  // A run that has not finished with a report and holds no plan state shows no plan line.
  if (!job.importSummary.planState) {
    const finishedWithReport =
      job.status === 'completed' || job.status === 'completed-with-errors';
    if (!finishedWithReport || job.importSummary.refusal) return null;
  }
  return importSummaryPlanLine(job.importSummary);
}

/**
 * The question of one cancel (choices 3 to 7, the O1 refresh ruling, and state 25).
 * A running job names the pending count and the work already sent.
 * A job that has not started names every operation and the untouched devices.
 */
export function cancelQuestion(job: JobDetail): CancelQuestion {
  const title = `Cancel pending work on ${job.displayId}?`;
  const confirmLabel = 'Cancel pending work';
  const succeeded = job.progress.succeeded;
  if (job.action === 'validate-user-import') {
    const stopsBeforeWork =
      job.status === 'accepted' ||
      job.status === 'queued' ||
      job.status === 'held' ||
      job.status === 'awaiting-devices';
    return {
      title,
      paragraphs: [
        'The validation stops at its next batch.',
        'No plan is written. No user changes.',
      ],
      dismissLabel: stopsBeforeWork
        ? 'Keep validation waiting'
        : 'Keep validation running',
      confirmLabel: 'Stop validation',
    };
  }
  if (job.action === 'export-devices' || job.action === 'export-users') {
    const rows = exportRows(job);
    const written = countText(rows.written);
    const scopeTotal =
      rows.total ?? job.scope.deviceCount ?? job.progress.pending ?? 0;
    const noChanges =
      job.action === 'export-users' ? 'No user changes.' : 'No device changes.';
    const stopsBeforeWork =
      job.status === 'accepted' ||
      job.status === 'queued' ||
      job.status === 'awaiting-devices' ||
      job.status === 'held';
    if (stopsBeforeWork)
      return {
        title,
        paragraphs: [
          'No row is written. The export ends Cancelled.',
          `No file is written. ${noChanges}`,
        ],
        dismissLabel: 'Keep export waiting',
        confirmLabel: 'Stop the export',
      };
    return {
      title,
      paragraphs: [
        `${written} of ${countText(scopeTotal)} ${
          scopeTotal === 1 ? 'row is' : 'rows are'
        } written. The export stops at its next batch.`,
        `No file is written. ${noChanges}`,
      ],
      dismissLabel: 'Keep export running',
      confirmLabel: 'Stop the export',
    };
  }
  if (job.action === 'refresh-inventory') {
    const read = countText(job.progress.succeeded);
    const nouns = jobNouns(job);
    if (job.scope.kind === 'devices') {
      const total = job.scope.deviceCount ?? job.progress.total ?? 0;
      return {
        title,
        paragraphs: [
          `${read} of ${countText(total)} ${
            total === 1 ? `${nouns.one} is` : `${nouns.many} are`
          } read. The refresh stops at its next batch.`,
          `${capitalized(nouns.many)} already read keep their new data. The other ${nouns.many} keep their earlier data.`,
        ],
        dismissLabel: 'Keep job running',
        confirmLabel,
      };
    }
    return {
      title,
      paragraphs: [
        job.refreshOf
          ? `The refresh reads all ${nouns.many}. It stops at its next step.`
          : `The refresh has read ${read} ${entityNoun(job.entityType, succeeded)}. It stops at its next page.`,
        `It saves none of this refresh and marks no ${nouns.one} removed. The inventory keeps its earlier data.`,
      ],
      dismissLabel: 'Keep job running',
      confirmLabel,
    };
  }
  const total =
    job.progress.total ?? job.scope.deviceCount ?? job.progress.pending ?? 0;
  // A user job that still waits in its write slot has started nothing.
  const waiting = job.status === 'accepted' || job.status === 'queued';
  if (waiting) {
    // An import job holds one or more operations per device. Its second paragraph counts
    // devices (D1 eng-lead ruling), so 24 operations on 22 devices read "22 devices".
    const devices =
      job.action === 'apply-device-import'
        ? (job.scope.deviceCount ?? total)
        : total;
    return {
      title,
      paragraphs: [
        total === 1
          ? `No operation has started. The ${countText(total)} operation ends Cancelled.`
          : `No operation has started. All ${countText(total)} operations end Cancelled.`,
        isAccountJob(job) || job.action === 'apply-user-import'
          ? 'No request reaches Google. No user changes.'
          : `No request reaches Google. The ${countText(devices)} ${
              devices === 1 ? 'device keeps its' : 'devices keep their'
            } current status.`,
      ],
      dismissLabel: 'Keep job waiting',
      confirmLabel,
    };
  }
  const pending = job.progress.pending ?? 0;
  const noun = confirmedNoun(job);
  return {
    title,
    paragraphs: [
      `${countText(pending)} of ${countText(total)} ${
        total === 1 ? 'operation is' : 'operations are'
      } pending. Those that have not reached Google end Cancelled and never run.`,
      `Requests already sent to Google finish and keep their results. The ${countText(
        succeeded,
      )} confirmed ${succeeded === 1 ? noun.one : noun.many} ${
        succeeded === 1 ? 'stays' : 'stay'
      }. Nothing rolls back.`,
    ],
    dismissLabel: 'Keep job running',
    confirmLabel,
  };
}

/**
 * The sentence that leads Latest activity of a cancelled job (choice 14).
 * A refresh names the inventory; a write job names the operations it stopped.
 */
export function cancelActivitySentence(job: JobDetail): string {
  if (job.action === 'refresh-inventory') {
    const nouns = jobNouns(job);
    return job.scope.kind === 'all-devices'
      ? `Cancellation ended the refresh. It saved none of the ${nouns.many} that it read, and it marked no ${nouns.one} removed.`
      : `Cancellation ended the refresh. ${capitalized(nouns.many)} already read keep their data.`;
  }
  if (!job.startedAt)
    return 'Cancellation ended the job before it started. No request reached Google.';
  const stopped = job.progress.cancelled;
  if (stopped > 0)
    return `Cancellation stopped ${countText(stopped)} ${
      stopped === 1 ? 'operation' : 'operations'
    } before ${stopped === 1 ? 'it' : 'they'} reached Google.`;
  return 'Cancellation ended the job before it started. No request reached Google.';
}

const NUMBER_WORDS = [
  'Zero',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
  'Twenty',
] as const;

/** The frame spells "Twelve operations". Larger counts keep digits. */
function spellCount(value: number): string {
  return value >= 0 && value < NUMBER_WORDS.length
    ? NUMBER_WORDS[value]
    : value.toLocaleString('en-US');
}

/** The subject of a failure sentence. A command names its own reason. */
export type FailureSubject = 'update' | 'status change' | 'command';

/** The noun that a value-differs sentence reads after "requested". */
function requestedNoun(subject: FailureSubject): string {
  switch (subject) {
    case 'update':
      return 'value';
    case 'status change':
      return 'status';
    case 'command':
      return 'state';
  }
}

/**
 * One failure sentence of the Latest activity line (design 2.5, OQ9).
 * A 401 or 403 that is not a quota refusal reads as a permission failure.
 * A status job names its status change; the default subject keeps the update copy.
 * A command names its issue refusal. Only commandFailureSentence claims execution.
 * A row that passed the quota wait limit names the limit, not the reason code (J14, G10 A).
 */
export function failureSentence(
  operation: JobFailedActivityOperation,
  subject: FailureSubject = 'update',
): string {
  const serial = operation.serialNumber || operation.deviceId;
  if (
    (operation.googleStatus === 401 || operation.googleStatus === 403) &&
    operation.outcomeReason !== 'quota'
  )
    return `Permission failure on ${serial}.`;
  switch (operation.outcomeReason) {
    case 'not-found':
      return `${serial} was not found in Google Workspace.`;
    case 'quota':
      return `Google quota stopped the ${subject} for ${serial}.`;
    case 'quota-time-limit':
      return `The ${subject} for ${serial} passed the quota wait limit. Try again later.`;
    case 'value-differs':
      return `${serial} does not hold the requested ${requestedNoun(subject)}.`;
    case 'invalid-response':
      return `Google returned an invalid response for ${serial}.`;
    case 'ambiguous':
      return `The outcome for ${serial} is uncertain.`;
    default:
      return operation.outcomeReason
        ? `Google rejected the ${subject} for ${serial} (${operation.outcomeReason}).`
        : `The ${subject} failed for ${serial}.`;
  }
}

/**
 * One failure sentence of a command job. It names no retry and no reconciliation.
 * A `command-failed` settlement is the only evidence that a device executed the
 * command and failed. A `command-cancelled` settlement names Google's cancellation.
 * An issue refusal keeps its own reason.
 */
export function commandFailureSentence(
  operation: JobFailedActivityOperation,
): string {
  if (operation.outcomeReason === 'command-failed')
    return `${operation.serialNumber || operation.deviceId} reported an execution failure.`;
  if (operation.outcomeReason === 'command-cancelled')
    return `Google cancelled the command for ${operation.serialNumber || operation.deviceId}.`;
  return failureSentence(operation, 'command');
}

/**
 * The sentence under a failed row (mockup note 22). An update row names the app outcome, because a
 * read-back failure has no Google reason. A command or status row keeps the step 5 line, which
 * names the Google reason. A cancelled command carries no Google reason of its own.
 * The job action decides the row kind: an edit-list update job answers `changes: null`.
 * An import job holds both row kinds, so its field rows take the update sentence and its status
 * rows keep the Google reason (G11 A). A quota wait limit names its own sentence on every row.
 */
export function rowFailureText(
  job: Pick<JobDetail, 'action'>,
  operation: JobOperation,
): string | null {
  if (
    operation.outcome === 'skipped' &&
    operation.outcomeReason === 'permission-changed'
  )
    return 'The permission for this device changed before the request was sent.';
  if (operation.outcome !== 'failed') return null;
  if (
    isCommandOperation(operation) &&
    operation.outcomeReason === 'command-cancelled'
  )
    return 'Google cancelled the command.';
  if (operation.outcomeReason === 'quota-time-limit')
    return failureSentence(operation, failureSubject(job, operation));
  if (job.action === 'apply-device-import')
    return importStatusAction(operation) === null
      ? failureSentence(operation, 'update')
      : operation.googleReason;
  if (job.action !== 'update-device-annotations') return operation.googleReason;
  return failureSentence(operation, 'update');
}

/** The subject of one failed row: its command, its status change, or its update. */
function failureSubject(
  job: Pick<JobDetail, 'action'>,
  operation: Pick<JobOperation, 'operation'>,
): FailureSubject {
  if (isCommandOperation(operation)) return 'command';
  if (
    job.action === 'disable-devices' ||
    job.action === 'reenable-devices' ||
    job.action === 'deprovision-devices'
  )
    return 'status change';
  if (job.action === 'apply-device-import' && importStatusAction(operation))
    return 'status change';
  return 'update';
}

/**
 * The parts of a value in the Before and Requested cells. An OU path breaks after each slash
 * (mockup note 17), so the cell renders a word break between the parts. A value without a leading
 * slash is one part.
 */
export function pathParts(value: string): string[] {
  if (!value.startsWith('/')) return [value];
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '/' || index === start) continue;
    parts.push(value.slice(start, index + 1));
    start = index + 1;
  }
  if (start < value.length) parts.push(value.slice(start));
  return parts;
}

/** One uncertain command sentence. A command has no reconciliation (record default 4). */
export function commandUncertainSentence(
  operation: JobUnknownActivityOperation,
): string {
  return `The outcome for ${
    operation.serialNumber || operation.deviceId
  } is uncertain.`;
}

/** One reconciliation sentence of the Latest activity line. */
export function reconciliationSentence(
  operation: JobUnknownActivityOperation,
): string {
  return `${operation.serialNumber || operation.deviceId} requires reconciliation before any retry.`;
}

/** The unknown count of Latest activity. An account job has no reconcile action to name. */
function unknownCountSentence(job: JobDetail): string {
  const { count } = job.latestActivity.unknown;
  const operations = countLabel(count, 'operation', 'operations');
  return isAccountJob(job) || job.action === 'apply-user-import'
    ? `${operations} ${count === 1 ? 'has' : 'have'} an unknown outcome.`
    : `${operations} ${count === 1 ? 'requires' : 'require'} reconciliation before any retry.`;
}

/** The newest sample time of a sample line. */
function sampleTime(
  failed: readonly JobFailedActivityOperation[],
  unknown: readonly JobUnknownActivityOperation[],
): string {
  const samples = [...failed, ...unknown];
  return samples.reduce((newest, sample) =>
    Date.parse(sample.updatedAt) > Date.parse(newest.updatedAt)
      ? sample
      : newest,
  ).updatedAt;
}

/**
 * The first sample of each device. An update job answers one row per device and field, so one
 * device can supply several samples. Latest activity names each device once (mockup note 23).
 * An import job names one sample per operation, because one device can hold a field row and a
 * status row (G9 A).
 */
function sampleDevices<T extends { deviceId: string; operationId: string }>(
  samples: readonly T[],
  action: JobDetail['action'],
): T[] {
  const seen = new Set<string>();
  return samples.filter((sample) => {
    const key =
      action === 'apply-device-import' ? sample.operationId : sample.deviceId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The noun of the confirmed operations in a write job (G12 A, string 11). */
function writeSubject(job: JobDetail): { one: string; many: string } {
  if (
    job.action === 'apply-device-import' ||
    job.action === 'apply-user-import' ||
    isAccountJob(job)
  )
    return { one: 'change', many: 'changes' };
  return job.action === 'disable-devices' ||
    job.action === 'reenable-devices' ||
    job.action === 'deprovision-devices'
    ? { one: 'status change', many: 'status changes' }
    : { one: 'update', many: 'updates' };
}

/** The action name of a command job. The expiry sentence names its command. */
function commandName(action: JobDetail['action']): string {
  switch (action) {
    case 'wipe-user-data':
      return 'Wipe user data';
    case 'powerwash-devices':
      return 'Powerwash';
    default:
      return 'Reboot';
  }
}

/** The counter line of a write job of frame 228:4524. */
function updateCounterLine(job: JobDetail): string {
  const { succeeded, pending } = job.progress;
  const subject = writeSubject(job);
  const time = formatTime(job.latestActivity.at);
  const confirmed = `${succeeded.toLocaleString('en-US')} ${
    succeeded === 1 ? subject.one : subject.many
  } confirmed.`;
  if (pending !== null && pending > 0)
    return `${time} · ${confirmed} ${spellCount(pending)} ${
      pending === 1 ? 'operation remains' : 'operations remain'
    } pending.`;
  return `${time} · ${confirmed} No operations remain pending.`;
}

/**
 * The sentences of a command job's Latest activity line (step 5 mockup, note 12).
 * The line names expired commands, the failed and uncertain samples, and the
 * commands that wait for their device. It never offers reconciliation.
 */
function commandParts(job: JobDetail): string[] {
  const { expired, pending, succeeded } = job.progress;
  const { failed, unknown } = job.latestActivity;
  const parts: string[] = [];
  if (expired > 0)
    parts.push(
      `${expired.toLocaleString('en-US')} ${commandName(job.action)} ${
        expired === 1 ? 'command' : 'commands'
      } expired before execution.`,
    );
  parts.push(...failed.operations.map(commandFailureSentence));
  const unshownFailed = failed.count - failed.operations.length;
  if (unshownFailed > 0)
    parts.push(
      `${unshownFailed.toLocaleString('en-US')} ${
        unshownFailed === 1 ? 'command failed.' : 'commands failed.'
      }`,
    );
  parts.push(...unknown.operations.map(commandUncertainSentence));
  const unshownUnknown = unknown.count - unknown.operations.length;
  if (unshownUnknown > 0)
    parts.push(
      `${unshownUnknown.toLocaleString('en-US')} ${
        unshownUnknown === 1 ? 'command outcome is' : 'command outcomes are'
      } uncertain.`,
    );
  if (pending !== null && pending > 0)
    parts.push(
      `${pending.toLocaleString('en-US')} ${
        pending === 1 ? 'command waits' : 'commands wait'
      } for device execution.`,
    );
  if (!parts.length)
    parts.push(
      `${succeeded.toLocaleString('en-US')} ${
        succeeded === 1 ? 'command confirmed.' : 'commands confirmed.'
      }`,
    );
  return parts;
}

/** The Latest activity line of a command job. A cancelled job leads with its cancel. */
function commandCounterLine(job: JobDetail): string {
  const time = formatTime(job.latestActivity.at);
  const parts = commandParts(job);
  if (job.status === 'cancelled') parts.unshift(cancelActivitySentence(job));
  return `${time} · ${parts.join(' ')}`;
}

/** The read counts of a refresh job. Its latest activity has no samples. */
function refreshParts(job: JobDetail): string[] {
  // A job with `refreshOf` counts no read item, so only its completed read has a sentence.
  if (job.refreshOf)
    return job.status === 'completed' ? [`${refreshReadText(job)}.`] : [];
  const { succeeded, failed } = job.progress;
  const parts = [
    `${succeeded.toLocaleString('en-US')} ${entityNoun(job.entityType, succeeded)} read.`,
  ];
  // A refresh reports failed entity counts without operation samples (section 2.5).
  if (failed > 0)
    parts.push(
      `${failed.toLocaleString('en-US')} ${entityNoun(job.entityType, failed)} could not be read.`,
    );
  return parts;
}

/** The drafted counter line of a refresh job. */
function refreshCounterLine(job: JobDetail): string {
  const { pending } = job.progress;
  const time = formatTime(job.latestActivity.at);
  if (job.status === 'cancelled')
    return `${time} · ${[cancelActivitySentence(job), ...refreshParts(job)].join(' ')}`;
  const parts = refreshParts(job);
  switch (job.status) {
    case 'completed':
      parts.push('The refresh completed.');
      break;
    case 'completed-with-errors':
      parts.push('The refresh completed with errors.');
      break;
    case 'failed':
      parts.push('The refresh failed.');
      break;
    case 'needs-review':
      parts.push('The refresh needs review.');
      break;
    default: {
      const nouns = entityNouns(job.entityType);
      parts.push(
        pending !== null && pending > 0
          ? `${spellCount(pending)} ${
              pending === 1 ? `${nouns.one} remains` : `${nouns.many} remain`
            } to read.`
          : 'The refresh continues.',
      );
    }
  }
  return `${time} · ${parts.join(' ')}`;
}

/**
 * The Latest activity line of an export job (design section 9, state 26). An export counts
 * rows, not operations, so the update counters do not apply.
 */
function exportActivityLine(job: JobDetail): string {
  const time = formatTime(job.latestActivity.at);
  const { written, total } = exportRows(job);
  const writtenText =
    total === null
      ? `${countLabel(written, 'row', 'rows')} written`
      : `${countText(written)} of ${countLabel(total, 'row', 'rows')} written`;
  switch (job.status) {
    case 'accepted':
    case 'queued':
    case 'awaiting-devices':
      return `${time} · Not started.`;
    case 'held':
      return `${time} · Waiting for Google.`;
    case 'completed':
    case 'completed-with-errors':
      return `${time} · ${writtenText}. The export file is ready.`;
    case 'failed':
    case 'needs-review':
      return `${time} · ${writtenText}. The export failed: ${exportFailureLabel(job.failure)}.`;
    case 'cancelled':
      return `${time} · ${writtenText}. The export stopped.`;
    default:
      return `${time} · ${writtenText}.`;
  }
}

/** The Latest activity line of a user validation: the time and both list lines as sentences. */
function userImportActivityLine(job: JobDetail): string {
  const time = formatTime(job.latestActivity.at);
  const [first, second] = userImportProgress(job);
  return `${time} · ${first}. ${second}.`;
}

/**
 * The Latest activity line of section 2.5. Sample lines name each failed and unknown
 * operation of the whole job. Counters supply the time and totals when no sample exists.
 * A refresh job has no operations, so its counters always supply the line.
 * A cancelled job leads with its cancel sentence (choice 14).
 * An import job names the subject of each sample: a status row is a status change (G9 A).
 */
export function latestActivityLine(job: JobDetail): string {
  if (job.action === 'refresh-inventory') return refreshCounterLine(job);
  if (job.action === 'export-devices' || job.action === 'export-users')
    return exportActivityLine(job);
  if (job.action === 'validate-user-import') return userImportActivityLine(job);
  if (isCommandJob(job)) return commandCounterLine(job);
  const cancelled = job.status === 'cancelled';
  const jobSubject: FailureSubject =
    job.action === 'disable-devices' ||
    job.action === 'reenable-devices' ||
    job.action === 'deprovision-devices'
      ? 'status change'
      : 'update';
  const subject = (operation: JobFailedActivityOperation): FailureSubject =>
    job.action === 'apply-device-import' && operation.statusAction
      ? 'status change'
      : jobSubject;
  const { failed, unknown } = job.latestActivity;
  // Every row of one device carries the result of its one PATCH, so its samples repeat.
  // An import device can hold a field row and a status row, so its two samples both stay.
  const failedSamples = sampleDevices(failed.operations, job.action);
  const unknownSamples = sampleDevices(unknown.operations, job.action);
  if (failedSamples.length || unknownSamples.length) {
    const sentences = [
      ...failedSamples.map((operation: JobFailedActivityOperation) =>
        failureSentence(operation, subject(operation)),
      ),
      ...unknownSamples.map(reconciliationSentence),
    ];
    if (cancelled) sentences.unshift(cancelActivitySentence(job));
    return `${formatTime(sampleTime(failedSamples, unknownSamples))} · ${sentences.join(' ')}`;
  }
  if (failed.count || unknown.count) {
    const sentences = [
      ...(failed.count
        ? [
            `${failed.count.toLocaleString('en-US')} ${
              failed.count === 1 ? 'operation failed.' : 'operations failed.'
            }`,
          ]
        : []),
      ...(unknown.count ? [unknownCountSentence(job)] : []),
    ];
    if (cancelled) sentences.unshift(cancelActivitySentence(job));
    return `${formatTime(job.latestActivity.at)} · ${sentences.join(' ')}`;
  }
  if (cancelled)
    return `${formatTime(job.latestActivity.at)} · ${cancelActivitySentence(job)}`;
  return updateCounterLine(job);
}

/**
 * The row total of a job, or null when the client cannot know it. The job action names the row
 * shape. A selection update job with one frozen change answers one row per device, so its device
 * total is exact. Every other update job answers one row per device and field: an edit list holds
 * its own fields per device, so the header counts devices and the row count stays unknown.
 * An import job counts items: a field item holds one row per changed field, so the item count is
 * not the row count (G8 A, patterns JOB-04).
 */
function rowTotal(job: JobDetail): string | null {
  if (job.action === 'apply-device-import') return null;
  if (job.action === 'update-device-annotations' && job.changes?.length !== 1)
    return null;
  return operationTotal(job).toLocaleString('en-US');
}

/** The footer of the operations grid for the current filter and page. */
export function operationsFooter(
  job: JobDetail,
  options: {
    attention: boolean;
    pageIndex: number;
    pageSize: number;
    shown: number;
    hasNext: boolean;
  },
): string {
  const total = rowTotal(job);
  if (!options.shown)
    return options.attention
      ? total === null
        ? '0 matching operations'
        : `0 matching operations · ${total} total`
      : total === null
        ? '0 operations'
        : `0 of ${countLabel(operationTotal(job), 'operation', 'operations')}`;
  const start = options.pageIndex * options.pageSize + 1;
  const end = start + options.shown - 1;
  const range = `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}`;
  if (options.attention) {
    // The row range prints each row number, so these lines take the noun of the shown rows.
    const matchingLabel = countLabel(
      options.shown,
      'matching operation',
      'matching operations',
    );
    const matchingNoun = matchingLabel.slice(matchingLabel.indexOf(' ') + 1);
    // A multi-field job has no row total, so the range names the shown matching rows alone.
    if (total === null) return `${range} ${matchingNoun}`;
    // The single-page frame 231:4707 reads "2 matching operations · 6 total".
    // A later page keeps its row range, so the range never collapses to a page length.
    if (options.pageIndex === 0 && !options.hasNext) {
      const matching = attentionCount(job);
      return `${matching.toLocaleString('en-US')} matching ${
        matching === 1 ? 'operation' : 'operations'
      } · ${total} total`;
    }
    return `${range} ${matchingNoun} · ${total} total`;
  }
  return total === null
    ? range
    : `${range} of ${countLabel(
        operationTotal(job),
        'operation',
        'operations',
      )}`;
}
