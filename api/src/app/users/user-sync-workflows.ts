/**
 * The workflow of the user sync job type (design 7.2 row `userSync`). The slice 5 generic
 * execution flow serves the type unchanged: `begin`, `split`, the batch subflow, and `finalize`.
 * `job-workflows.ts` imports this list and registers it (one import line per family).
 */
export const userSyncWorkflows: readonly (readonly [string, string])[] = [
  ['userSync', 'job_execution'],
];
