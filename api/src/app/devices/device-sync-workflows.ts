/**
 * The workflow of the device sync job type (design 7.2 row `deviceSync`). The slice 5 generic
 * execution flow serves the type unchanged: `begin`, `split`, the batch subflow, and `finalize`.
 * `job-workflows.ts` imports this list and registers it (one import line per family).
 */
export const deviceSyncWorkflows: readonly (readonly [string, string])[] = [
  ['deviceSync', 'job_execution'],
];
