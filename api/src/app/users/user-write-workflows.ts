/**
 * The workflow of the user write job types (design 7.2 row `userSchemaChange`). The slice 5
 * generic execution flow serves the type unchanged: `begin`, `split`, the batch subflow, and
 * `finalize`. `job-workflows.ts` imports this list and registers it (one import line per family).
 */
export const userWriteWorkflows: readonly (readonly [string, string])[] = [
  ['userSchemaChange', 'job_execution'],
  ['userAttributeUpdate', 'job_execution'],
  ['userAccountAction', 'job_execution'],
];
