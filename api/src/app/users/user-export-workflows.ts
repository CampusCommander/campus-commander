/**
 * The workflow registry entry of the user export type (design 6.4, user export and import design
 * section 4, card S5-B5).
 *
 * The export type runs the generic job execution flow. `cc.create_job` refuses a type that has no
 * `cc.job_type_kinds` row, and migration 091 inserts the `userExport` row.
 */
export const userExportWorkflows = [['userExport', 'job_execution']] as const;
