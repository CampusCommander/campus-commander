/**
 * The workflow registry entry of the export family (design 6.4, slice 9a scope item 6, eng-lead
 * ruling 2026-12-12 family item 2: one family module and one import line in the list).
 *
 * The export type runs the generic job execution flow. `cc.create_job` refuses a type that has no
 * `cc.job_type_kinds` row, and migration 045 inserts the `deviceExport` row.
 */
export const deviceExportWorkflows = [
  ['deviceExport', 'job_execution'],
] as const;
