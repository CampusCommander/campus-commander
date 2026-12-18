import type {
  JobExecution,
  JobProgress,
  JobSchedule,
  JobScheduleBody,
  JobScheduleJob,
  JobScheduleStatus,
  JobStatus,
} from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';
import {
  JOB_STATUS_LABELS,
  actionLabel,
  entityCountText,
  entityNouns,
  formatTimestamp,
  statusTone,
  type JobStatusTone,
} from './job-fields';
import {
  civilDateInZone,
  formatDateText,
  formatRunLine,
  formStateFromBody,
  scheduleNextRunDate,
  scheduleNextRuns,
  scheduleRepeatsText,
  scheduleShortDate,
  scheduleStartText,
  scheduleSummaryCore,
  scheduleTimestamp,
  scheduleZoneTime,
  type ScheduleFormState,
  type ScheduleTextRule,
} from './schedule-text';

/** The three states of one schedule (slice 11c Ruling 5). */
export const SCHEDULE_STATUSES: readonly JobScheduleStatus[] = [
  'active',
  'paused',
  'ended',
];
export const SCHEDULE_STATUS_LABELS: Readonly<
  Record<JobScheduleStatus, string>
> = {
  active: 'Active',
  paused: 'Paused',
  ended: 'Ended',
};
export function scheduleStatusTone(status: JobScheduleStatus): JobStatusTone {
  return status === 'active' ? 'success' : 'neutral';
}

/** The mockup uses the warning tone for a run that finished with errors. */
function scheduleRunTone(status: JobStatus): JobStatusTone {
  return status === 'completed-with-errors' ? 'warning' : statusTone(status);
}

/** The two server filters of the Schedules grid (owner answer D4). */
export type ScheduleFilter =
  | { field: 'status'; values: JobScheduleStatus[] }
  | { field: 'createdBy'; id: string; displayName: string };
export interface ScheduleFilterField {
  id: ScheduleFilter['field'];
  label: string;
  kind: 'status' | 'person';
}
export const SCHEDULE_FILTER_FIELDS: readonly ScheduleFilterField[] =
  Object.freeze([
    { id: 'status', label: 'Status', kind: 'status' },
    { id: 'createdBy', label: 'Created by', kind: 'person' },
  ]);
export function scheduleFilterLabel(filter: ScheduleFilter): string {
  const field = SCHEDULE_FILTER_FIELDS.find((item) => item.id === filter.field);
  const label = field?.label ?? filter.field;
  if (filter.field === 'status')
    return `${label}: ${filter.values
      .map((value) => SCHEDULE_STATUS_LABELS[value])
      .join(', ')}`;
  return `${label}: ${filter.displayName}`;
}
export function scheduleFilterQuery(
  filters: readonly ScheduleFilter[],
  cursor: string | null,
  system = false,
): string {
  const params = new URLSearchParams();
  if (system) params.set('system', 'true');
  for (const filter of filters) {
    if (filter.field === 'status') {
      if (filter.values.length) params.set('status', filter.values.join(','));
    } else params.set('createdBy', filter.id);
  }
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}
export function sameScheduleFilters(
  left: readonly ScheduleFilter[],
  right: readonly ScheduleFilter[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type Auth = InstanceType<typeof AuthStore>;
type Grant = { action: string; scope?: { kind?: string } };

function currentGrants(auth: Auth): Grant[] {
  if (auth.metadata()?.phase !== 3) return [];
  return (auth.session()?.identity.grants ?? []) as Grant[];
}

/** Platform and district grants cover the whole customer; a missing scope in a fixture counts. */
function coversCustomer(grant: Grant): boolean {
  const kind = grant.scope?.kind;
  return kind === undefined || kind === 'platform' || kind === 'district';
}

function isPlatformAdmin(auth: Auth): boolean {
  return currentGrants(auth).some(
    (grant) =>
      grant.action === 'platform-users:manage' &&
      grant.scope?.kind === 'platform',
  );
}

/**
 * Build ruling 3: the full view needs jobs:read or jobs:manage at platform or district
 * scope, as `cc.job_visible` reads it. Every other viewer reads the own view; the server
 * filters the rows.
 */
export function scheduleFullView(auth: Auth): boolean {
  return currentGrants(auth).some(
    (grant) =>
      (grant.action === 'jobs:read' || grant.action === 'jobs:manage') &&
      coversCustomer(grant),
  );
}

function managesJobs(auth: Auth): boolean {
  return currentGrants(auth).some(
    (grant) => grant.action === 'jobs:manage' && coversCustomer(grant),
  );
}

/**
 * Build ruling 4: the creator, a platform administrator, and a jobs:manage holder at
 * platform or district scope manage a schedule. A system schedule admits only the last two.
 */
export function canManageSchedule(
  auth: Auth,
  schedule: Pick<JobSchedule, 'system' | 'createdBy'>,
): boolean {
  if (auth.metadata()?.phase !== 3) return false;
  if (isPlatformAdmin(auth) || managesJobs(auth)) return true;
  if (schedule.system) return false;
  return auth.session()?.identity.id === schedule.createdBy.id;
}

/** A system schedule never shows Delete. */
export function canDeleteSchedule(
  auth: Auth,
  schedule: Pick<JobSchedule, 'system' | 'createdBy'>,
): boolean {
  return !schedule.system && canManageSchedule(auth, schedule);
}

export function scheduleRuleOf(
  schedule: Pick<
    JobSchedule,
    | 'frequency'
    | 'weekdays'
    | 'weekInterval'
    | 'monthEdge'
    | 'monthWeekday'
    | 'monthWeekdayPosition'
    | 'runTime'
    | 'timeZone'
    | 'startDate'
    | 'endDate'
  >,
): ScheduleTextRule {
  return {
    frequency: schedule.frequency,
    weekdays: schedule.weekdays,
    weekInterval: schedule.weekInterval,
    monthEdge: schedule.monthEdge,
    monthWeekday: schedule.monthWeekday,
    monthWeekdayPosition: schedule.monthWeekdayPosition,
    runTime: schedule.runTime,
    timeZone: schedule.timeZone,
    startDate: schedule.startDate,
    endDate: schedule.endDate,
  };
}

/** The 11a body that the edit sheet starts from, with raw dates unchanged. */
export function scheduleEditBody(schedule: JobSchedule): JobScheduleBody {
  const rule = scheduleRuleOf(schedule);
  const body: JobScheduleBody = {
    frequency: rule.frequency,
    runTime: rule.runTime,
    timeZone: rule.timeZone,
    startDate: rule.startDate,
  };
  if (rule.endDate) body.endDate = rule.endDate;
  if (rule.frequency === 'weekly') {
    body.weekdays = [...(rule.weekdays ?? [])].sort((a, b) => a - b);
    body.weekInterval = rule.weekInterval ?? 1;
  } else if (rule.frequency === 'monthly-day') {
    body.monthEdge = rule.monthEdge ?? 'first';
  } else if (rule.frequency === 'monthly-weekday') {
    body.monthWeekday = rule.monthWeekday ?? 1;
    body.monthWeekdayPosition = rule.monthWeekdayPosition ?? '1';
  }
  return body;
}

export function scheduleEditState(schedule: JobSchedule): ScheduleFormState {
  return formStateFromBody(scheduleEditBody(schedule));
}

/** Full sync schedules hold no target list (build ruling 6). */
export function isFullSyncSchedule(job: JobScheduleJob): boolean {
  return job.action === 'refresh-inventory' && job.targetCount === null;
}

/** "<action label> · <N> devices" or "· All devices" / "· All users". */
export function scheduleJobLine(job: JobScheduleJob): string {
  const targets = isFullSyncSchedule(job)
    ? `All ${entityNouns(job.entityType).many}`
    : entityCountText(job.entityType, job.targetCount ?? 0);
  return `${actionLabel(job.action)} · ${targets}`;
}

/** Build ruling 6: the Devices in each run card reads this instead of a table. */
export function scheduleScopeCardText(job: JobScheduleJob): string {
  return isFullSyncSchedule(job)
    ? `Every ${entityNouns(job.entityType).one} in Google`
    : '';
}

/** Delete line 1 middle: "Reboot 42 devices" (the action label less its plural noun). */
export function scheduleDeleteAction(job: JobScheduleJob): string {
  const nouns = entityNouns(job.entityType);
  const label = actionLabel(job.action);
  const suffix = ` ${nouns.many}`;
  const verb = label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
  const targets = isFullSyncSchedule(job)
    ? `all ${nouns.many}`
    : entityCountText(job.entityType, job.targetCount ?? 0);
  return `${verb} ${targets}`;
}

export interface ScheduleDeleteLines {
  title: string;
  summary: string;
  stays: string;
}
export function scheduleDeleteLines(
  schedule: JobSchedule,
): ScheduleDeleteLines {
  const count = schedule.lastRun?.number ?? 0;
  const runs = count.toLocaleString('en-US');
  const job = schedule.job.displayId;
  const stays =
    count === 0
      ? `Future runs stop. The job ${job} has no runs yet.`
      : `Future runs stop. The job ${job} and its ${runs} ${
          count === 1 ? 'run' : 'runs'
        } stay on the Jobs page.`;
  return {
    title: `Delete schedule ${schedule.displayId}?`,
    summary: `${scheduleSummaryCore(scheduleRuleOf(schedule))} · ${scheduleDeleteAction(schedule.job)}.`,
    stays,
  };
}

export function scheduleStatusLine(schedule: JobSchedule, now: Date): string {
  if (schedule.status === 'ended')
    return schedule.endDate
      ? `End date ${formatDateText(schedule.endDate)}`
      : '';
  if (schedule.pausedReason === 'permission-changed')
    return `${schedule.createdBy.displayName} no longer has permission`;
  if (schedule.status !== 'paused') return '';
  const at = schedule.pausedAt ?? schedule.changedAt;
  const who = schedule.pausedBy?.displayName ?? schedule.createdBy.displayName;
  return `Paused by ${who}, ${scheduleShortDate(at, schedule.timeZone, now)}`;
}

export function scheduleCreatedBy(schedule: JobSchedule): {
  name: string;
  line: string;
} {
  if (schedule.system)
    return { name: 'Campus Commander', line: 'Job settings' };
  return { name: schedule.createdBy.displayName, line: '' };
}

export interface ScheduleGridRow {
  schedule: JobSchedule;
  jobLine: string;
  repeats: string;
  starts: string;
  nextDate: string | null;
  nextTime: string | null;
  lastRun: {
    label: string;
    tone: JobStatusTone;
    jobId: string;
    linkText: string;
  } | null;
  statusLabel: string;
  statusTone: JobStatusTone;
  statusLine: string;
  createdBy: string;
  createdByLine: string;
}
export function scheduleGridRow(
  schedule: JobSchedule,
  now: Date,
): ScheduleGridRow {
  const rule = scheduleRuleOf(schedule);
  const next =
    schedule.status === 'active' && schedule.nextRunAt
      ? {
          nextDate: scheduleNextRunDate(
            schedule.nextRunAt,
            schedule.timeZone,
            now,
          ),
          nextTime: scheduleZoneTime(schedule.nextRunAt, schedule.timeZone),
        }
      : { nextDate: null, nextTime: null };
  const last = schedule.lastRun;
  const creator = scheduleCreatedBy(schedule);
  return {
    schedule,
    jobLine: scheduleJobLine(schedule.job),
    repeats: scheduleRepeatsText(rule),
    starts: scheduleStartText(rule),
    ...next,
    lastRun: last
      ? {
          label: JOB_STATUS_LABELS[last.status as JobStatus],
          tone: scheduleRunTone(last.status as JobStatus),
          jobId: schedule.job.displayId,
          linkText: `${schedule.job.displayId} · ${scheduleShortDate(
            last.createdAt,
            schedule.timeZone,
            now,
          )}`,
        }
      : null,
    statusLabel: SCHEDULE_STATUS_LABELS[schedule.status],
    statusTone: scheduleStatusTone(schedule.status),
    statusLine: scheduleStatusLine(schedule, now),
    createdBy: creator.name,
    createdByLine: creator.line,
  };
}

export function scheduleFooterCount(matching: number): string {
  return `${matching.toLocaleString('en-US')} ${
    matching === 1 ? 'schedule' : 'schedules'
  }`;
}

export function scheduleRangeText(
  shownIndex: number,
  shownCount: number,
  matching: number,
  pageSize: number,
): string {
  if (shownCount === 0) return '0 of 0';
  const start = shownIndex * pageSize + 1;
  const end = start + shownCount - 1;
  return `${start.toLocaleString('en-US')}–${end.toLocaleString(
    'en-US',
  )} of ${matching.toLocaleString('en-US')}`;
}

export function scheduleRunsFooter(matching: number): string {
  return `${matching.toLocaleString('en-US')} ${
    matching === 1 ? 'run' : 'runs'
  }`;
}

/** The message of one refused schedule write (G6 keeps the schedule and controls). */
export type ScheduleWriteKind = 'toggle' | 'change' | 'delete';
export function scheduleWriteMessage(
  status: number,
  reason: string | null,
  kind: ScheduleWriteKind,
): string {
  if (status === 403) return 'You can no longer change this schedule.';
  if (status === 404) return 'This schedule no longer exists.';
  if (status === 409 && reason === 'schedule-protected')
    return 'This schedule cannot be deleted.';
  if (status === 400) {
    if (kind === 'change')
      return 'The schedule did not save. Check the dates and times.';
    if (kind === 'toggle')
      return 'The schedule did not change. Check its timing and try again.';
  }
  if (kind === 'change') return 'The schedule did not save. Try again.';
  if (kind === 'delete') return 'The schedule was not deleted. Try again.';
  return 'The schedule did not change. Try again.';
}

/** An accepted answer whose schedule could not be validated leaves the outcome unconfirmed. */
export function scheduleUnconfirmedMessage(kind: ScheduleWriteKind): string {
  if (kind === 'change')
    return 'We have not received a save confirmation. The save may have finished. Your draft is still here. Refresh the schedule to check it.';
  if (kind === 'toggle')
    return 'We have not received a change confirmation. The change may have finished. Refresh the schedule to check it.';
  return 'We have not received a delete confirmation. Refresh the schedule to check it.';
}

/** The summary card meta: "Created by ..., Nov 20, 2026 · No end date · Runs as ...". */
export function scheduleSummaryMeta(schedule: JobSchedule, now: Date): string {
  const name = scheduleCreatedBy(schedule).name;
  const created = formatDateText(
    civilDateInZone(schedule.createdAt, schedule.timeZone),
  );
  const end = schedule.endDate
    ? `Ends ${formatDateText(schedule.endDate)}`
    : 'No end date';
  return `Created by ${name}, ${created} · ${end} · Runs as ${name}`;
}

export function scheduleNextRunLines(
  schedule: JobSchedule,
  now: Date,
): string[] {
  return scheduleNextRuns(scheduleRuleOf(schedule), now, 3).map((iso) =>
    formatRunLine(iso, schedule.timeZone),
  );
}

export function schedulePermissionNote(schedule: JobSchedule): string {
  return `Each run checks these devices and the permissions of ${
    scheduleCreatedBy(schedule).name
  } again before it starts.`;
}

function counterText(progress: JobProgress): string {
  return [
    progress.pending
      ? `${progress.pending.toLocaleString('en-US')} pending`
      : '',
    progress.failed ? `${progress.failed.toLocaleString('en-US')} failed` : '',
    progress.unknown
      ? `${progress.unknown.toLocaleString('en-US')} unknown`
      : '',
    progress.skipped
      ? `${progress.skipped.toLocaleString('en-US')} skipped`
      : '',
    progress.expired
      ? `${progress.expired.toLocaleString('en-US')} expired`
      : '',
    progress.cancelled
      ? `${progress.cancelled.toLocaleString('en-US')} cancelled`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The two lines of one run row's Progress cell. */
export function scheduleRunProgressLines(
  status: JobStatus,
  progress: JobProgress,
  entityType: JobScheduleJob['entityType'],
): [string, string] {
  const total = progress.total ?? progress.succeeded;
  const done = `${progress.succeeded.toLocaleString(
    'en-US',
  )} of ${total.toLocaleString('en-US')} complete`;
  const read = `${entityCountText(entityType, progress.succeeded)} read`;
  const first = progress.total === null ? read : done;
  switch (status) {
    case 'accepted':
      return ['Not started', 'Accepted'];
    case 'queued':
      return [first, 'Waiting for dispatch'];
    case 'held':
      return ['Waiting to start', 'Google backoff'];
    case 'running':
      return [first, counterText(progress) || 'In progress'];
    case 'awaiting-devices':
      return [first, counterText(progress) || 'Waiting for each device'];
    case 'completed':
      return [first, 'No exceptions'];
    case 'completed-with-errors':
      return [first, counterText(progress) || 'Completed with errors'];
    case 'failed':
      return [first, counterText(progress) || 'Failed'];
    case 'needs-review':
      return [first, counterText(progress) || 'Needs review'];
    case 'cancelled':
      return [first, counterText(progress) || 'Cancelled'];
    default:
      return ['Not started', 'In progress'];
  }
}

/** The duration line of one run: "9 min", "2h 05m", or "Not started". */
export function scheduleRunDuration(
  execution: Pick<JobExecution, 'startedAt' | 'finishedAt'>,
  now: Date,
): string {
  if (!execution.startedAt) return 'Not started';
  const end = execution.finishedAt
    ? Date.parse(execution.finishedAt)
    : now.getTime();
  const minutes = Math.max(
    0,
    Math.floor((end - Date.parse(execution.startedAt)) / 60000),
  );
  const text =
    minutes >= 60
      ? `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
      : minutes > 0
        ? `${minutes} min`
        : 'Less than 1 min';
  return execution.finishedAt ? text : `Elapsed ${text}`;
}

export interface ScheduleRunRow {
  number: number;
  jobId: string;
  actionText: string;
  statusLabel: string;
  tone: JobStatusTone;
  progress: [string, string];
  created: string;
  duration: string;
}
export function scheduleRunRow(
  execution: JobExecution,
  job: JobScheduleJob,
  timeZone: string,
  now: Date,
): ScheduleRunRow {
  return {
    number: execution.number,
    jobId: job.displayId,
    actionText: actionLabel(job.action),
    statusLabel: JOB_STATUS_LABELS[execution.status],
    tone: scheduleRunTone(execution.status),
    progress: scheduleRunProgressLines(
      execution.status,
      execution.progress,
      job.entityType,
    ),
    created: scheduleTimestamp(execution.createdAt, timeZone, now),
    duration: scheduleRunDuration(execution, now),
  };
}

/** The job detail time format used by the Jobs grid (kept for the schedule page's meta). */
export { formatTimestamp };
