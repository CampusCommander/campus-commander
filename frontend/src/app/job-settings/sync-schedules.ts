import type {
  JobSchedule,
  JobScheduleJob,
} from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';
import { wholeDomain } from '../access-scope/asset-coverage';
import { actionLabel } from '../jobs/job-fields';
import { scheduleGridRow, type ScheduleGridRow } from '../jobs/schedule-fields';

type Auth = InstanceType<typeof AuthStore>;

/** Build ruling 5: a full device or user sync keeps this name in the Sync schedules grid. */
export function syncScheduleName(
  job: Pick<JobScheduleJob, 'entityType'>,
): string {
  return job.entityType === 'user' ? 'Full user sync' : 'Full device sync';
}

/** Build ruling 5: the second line of the Sync cell, "<SCH-NNN> · Refresh inventory". */
export function syncScheduleLine(
  schedule: Pick<JobSchedule, 'displayId' | 'job'>,
): string {
  return `${schedule.displayId} · ${actionLabel(schedule.job.action)}`;
}

export interface SyncScheduleGridRow extends ScheduleGridRow {
  readonly name: string;
  readonly line: string;
}

/** Scope item 4: the Sync schedules footer reads "2 sync schedules". */
export function syncSchedulesFooter(matching: number): string {
  const count = matching.toLocaleString('en-US');
  return `${count} sync ${matching === 1 ? 'schedule' : 'schedules'}`;
}

/** The Schedules grid cells of slice 12b, under the two names of Build ruling 5. */
export function syncScheduleGridRow(
  schedule: JobSchedule,
  now: Date,
): SyncScheduleGridRow {
  return {
    ...scheduleGridRow(schedule, now),
    name: syncScheduleName(schedule.job),
    line: syncScheduleLine(schedule),
  };
}

/** Build ruling 4: the tab belongs to a whole-domain holder of `jobs:read` or `jobs:manage`. */
export function syncSchedulesVisible(auth: Auth): boolean {
  return wholeDomain(auth, 'jobs:read') || wholeDomain(auth, 'jobs:manage');
}
