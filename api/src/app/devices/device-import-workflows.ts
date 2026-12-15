/**
 * The workflow registry entry of the import family (slice 9b scope item 6, the family pattern of
 * design 6.4: one family module and one import line in `job-workflows.ts`).
 *
 * The validation type runs the generic job execution flow. `cc.create_job` refuses a type that has
 * no `cc.job_type_kinds` row, and migration 047 inserts the `deviceImportValidate` row.
 */
export const deviceImportWorkflows = [
  ['deviceImportValidate', 'job_execution'],
] as const;
