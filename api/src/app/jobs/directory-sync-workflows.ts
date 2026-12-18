/**
 * The workflow registry entry of the directory sync family (design 6.4 and 7.2 row `orgUnitSync`,
 * slice 7c1 Scope item 8: one family module and one import line in `job-workflows.ts`).
 *
 * The OrgUnit sync type runs the generic job execution flow with an empty batch list: `begin`,
 * `head`, `split`, `tail`, and `finalize`. `cc.create_job` refuses a type that has no
 * `cc.job_type_kinds` row, and migration 047 inserts the `orgUnitSync` row.
 */
export const directorySyncWorkflows: readonly (readonly [string, string])[] = [
  ['orgUnitSync', 'job_execution'],
  ['userSchemaSync', 'job_execution'],
];
