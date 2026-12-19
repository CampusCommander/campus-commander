/**
 * The workflow registry entries of the device write family (design 6.4, slice 6a scope item 9,
 * eng-lead ruling 2026-12-12 04:40: one family module and one import line in `job-workflows.ts`).
 *
 * The update and status types run the generic job execution flow. Card 6b moves a command type
 * to the poll flow, because its steps end in the poll loop.
 */
export const deviceWriteWorkflows: readonly (readonly [string, string])[] = [
  ['deviceUpdate', 'job_execution'],
  ['deviceStatus', 'job_execution'],
  // Card 6b: a command type ends in the poll loop, so it runs the poll flow.
  ['deviceCommand', 'job_execution_poll'],
];
