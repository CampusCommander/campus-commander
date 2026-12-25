/**
 * The workflow of each user write job type (design 7.2). `job-workflows.ts` imports this list and
 * registers it (one import line per family).
 *
 * The value job and the account job read each change back 40 seconds or more after the write. That
 * wait runs in the poll loop of `job_execution_poll`, outside the pool of parallel batches, so it
 * delays no other job (Users S4-W5). A category change keeps the generic flow of slice 5.
 */
export const userWriteWorkflows: readonly (readonly [string, string])[] = [
  ['userSchemaChange', 'job_execution'],
  ['userAttributeUpdate', 'job_execution_poll'],
  ['userAccountAction', 'job_execution_poll'],
];
