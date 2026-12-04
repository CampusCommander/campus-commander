import { describe, expect, it } from 'vitest';

import { executeJobsLine } from './device-import-messages';

/**
 * State 16 names the one job that Execute creates (IMP-2 addendum G3 A). Each sentence fills the
 * slot of the old five-job line, so the dialog, its unit spec, and the browser spec read one
 * function.
 */
describe('executeJobsLine', () => {
  it('names one job with the field changes and the status changes', () => {
    expect(executeJobsLine(true, true)).toBe(
      'Execute creates one job. It runs the field changes and the status changes side by side.',
    );
  });

  it('names one job with the field changes of a field-only plan', () => {
    expect(executeJobsLine(true, false)).toBe(
      'Execute creates one job. It runs the field changes.',
    );
  });

  it('names one job with the status changes of a status-only plan', () => {
    expect(executeJobsLine(false, true)).toBe(
      'Execute creates one job. It runs the status changes.',
    );
  });

  it('answers no line when the plan changes nothing', () => {
    // G3 A approves a sentence for each plan shape that has a change. A plan with no change has
    // no job, so it has no approved line.
    expect(executeJobsLine(false, false)).toBe('');
  });
});
