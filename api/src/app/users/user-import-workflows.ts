/**
 * The workflow registry entries of the user import job types (user export and import design
 * section 4, cards S5-B7 and S5-B8).
 *
 * Both types run the generic job execution flow. `cc.create_job` refuses a type that has no
 * `cc.job_type_kinds` row, and migration 091 inserts the `userImportValidate` and
 * `userImportApply` rows. The change type uses the poll loop because its read-back waits there;
 * the dry run proves its absence.
 */
export const userImportWorkflows = [
  ['userImportValidate', 'job_execution'],
  ['userImportApply', 'job_execution_poll'],
] as const;
