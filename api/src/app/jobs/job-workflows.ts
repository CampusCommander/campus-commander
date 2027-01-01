/**
 * The workflow registry of the API start path (design 6.4, slice 5 scope item 6).
 *
 * A family card owns its own family module and adds exactly one import line below. Each family
 * module exports its own list, and this module registers every list once at import time, so two
 * family cards touch different files (eng-lead ruling 2026-12-12 04:40).
 *
 * `cc.create_job` refuses a type that has no `cc.job_type_kinds` row.
 */
import { auditReportWorkflows } from '../audit/audit-report-workflows';
import { deviceExportWorkflows } from '../devices/device-export-workflows';
import { deviceImportWorkflows } from '../devices/device-import-workflows';
import { directorySyncWorkflows } from './directory-sync-workflows';
import { deviceSyncWorkflows } from '../devices/device-sync-workflows';
import { deviceWriteWorkflows } from '../devices/device-write-workflows';
import { userExportWorkflows } from '../users/user-export-workflows';
import { userImportWorkflows } from '../users/user-import-workflows';
import { userSyncWorkflows } from '../users/user-sync-workflows';
import { userWriteWorkflows } from '../users/user-write-workflows';

/** The registered workflow of each job type. */
const registeredWorkflows = new Map<string, string>();

/**
 * The workflow of each job type. The list stays empty until a family module extends it. The map
 * is live: a family module that registers at import time is visible to every later start.
 */
export const JOB_WORKFLOWS: ReadonlyMap<string, string> = registeredWorkflows;

/** The extension point of one family module. */
export function defineJobWorkflows(
  entries: readonly (readonly [string, string])[],
): void {
  for (const [type, workflow] of entries) {
    if (registeredWorkflows.has(type))
      throw new Error(`The job type ${type} is registered twice.`);
    registeredWorkflows.set(type, workflow);
  }
}

defineJobWorkflows([
  ...deviceSyncWorkflows,
  ...deviceExportWorkflows,
  ...deviceImportWorkflows,
  ...userSyncWorkflows,
  ...directorySyncWorkflows,
  ...userWriteWorkflows,
  ...userExportWorkflows,
  ...userImportWorkflows,
  ...deviceWriteWorkflows,
  ...auditReportWorkflows,
  // The two full syncs ride the same generic execution flow (slice 7b, ruling 2).
  ['deviceFullSync', 'job_execution'],
  ['userFullSync', 'job_execution'],
]);
