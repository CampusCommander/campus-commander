import { describe, expect, it } from 'vitest';

import {
  VALIDATE_AGAIN_LABEL,
  executeFailureText,
  executeJobsLine,
  formatBytes,
} from './device-import-messages';

/**
 * A byte count reads beside its noun. One byte takes the singular, and a count below one
 * kilobyte groups its digits.
 */
describe('formatBytes', () => {
  it('writes one byte in the singular', () => {
    expect(formatBytes(1)).toBe('1 byte');
  });

  it('writes zero and two bytes with the plural noun', () => {
    expect(formatBytes(0)).toBe('0 bytes');
    expect(formatBytes(2)).toBe('2 bytes');
  });

  it('groups the digits of a byte count below one kilobyte', () => {
    expect(formatBytes(1000)).toBe('1,000 bytes');
  });

  it('writes kilobytes and megabytes with one decimal', () => {
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
  });
});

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

/** State 19 and the execute failure texts of an import (S2-F2). */
describe('executeFailureText', () => {
  it('gives text 4 for scope-changed at the execute', () => {
    expect(executeFailureText(409, 'scope-changed')).toBe(
      'Your access changed after this check. Check the file again.',
    );
  });

  it('keeps the plan-conflict text for a 409 without a scope change', () => {
    expect(executeFailureText(409, null)).toBe(
      'The plan changed since you opened it. Reload the review, then execute again.',
    );
  });

  it('names the state 19 validation button Validate again', () => {
    expect(VALIDATE_AGAIN_LABEL).toBe('Validate again');
  });
});
