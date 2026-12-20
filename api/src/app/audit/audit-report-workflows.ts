/**
 * The workflow registry entries of the two change report job types (audit technical design
 * section 8). Both types run the generic job execution workflow, as every other type does.
 */
export const auditReportWorkflows = [
  ['deviceChangeReport', 'job_execution'],
  ['userChangeReport', 'job_execution'],
] as const;
