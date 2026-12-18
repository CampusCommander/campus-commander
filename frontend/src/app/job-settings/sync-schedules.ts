import type {
  JobSchedule,
  JobScheduleJob,
} from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';
import { actionLabel } from '../jobs/job-fields';
import {
  scheduleFullView,
  scheduleGridRow,
  type ScheduleGridRow,
} from '../jobs/schedule-fields';
import { isPlatformAdministrator } from '../platform-administrator';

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

/** Build ruling 4: the tab belongs to a `cc.job_visible` holder, as slice 12b reads it. */
export function syncSchedulesVisible(auth: Auth): boolean {
  return scheduleFullView(auth);
}

/**
 * Build ruling 6: Edit schedule shows for a platform administrator or a `jobs:manage` holder at
 * platform or district scope. The server stays the authority on the write.
 */
export function canEditSyncSchedules(auth: Auth): boolean {
  const grants = currentGrants(auth);
  if (isPlatformAdministrator(grants)) return true;
  return grants.some(
    (grant) =>
      grant.action === 'jobs:manage' &&
      (grant.scope.kind === 'platform' || grant.scope.kind === 'district'),
  );
}

function currentGrants(auth: Auth) {
  if (auth.metadata()?.phase !== 3) return [];
  return auth.session()?.identity.grants ?? [];
}
