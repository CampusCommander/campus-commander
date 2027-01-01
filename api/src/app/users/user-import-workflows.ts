/**
 * The workflow registry entry of the user import validation type (user export and import design
 * section 4, card S5-B7).
 *
 * The validation type runs the generic job execution flow. `cc.create_job` refuses a type that
 * has no `cc.job_type_kinds` row, and migration 091 inserts the `userImportValidate` row.
 */
export const userImportWorkflows = [
  ['userImportValidate', 'job_execution'],
] as const;
