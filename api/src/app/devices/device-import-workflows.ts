/**
 * The workflow registry entry of the import family (slice 9b scope item 6 and slice 9c scope
 * item 4, the family pattern of design 6.4: one family module and one import line in
 * `job-workflows.ts`).
 *
 * The validation type and the apply type run the generic job execution flow. `cc.create_job`
 * refuses a type that has no `cc.job_type_kinds` row; migrations 053 and 058 insert the
 * `deviceImportValidate` and `deviceImportApply` rows.
 */
export const deviceImportWorkflows = [
  ['deviceImportValidate', 'job_execution'],
  ['deviceImportApply', 'job_execution'],
] as const;
