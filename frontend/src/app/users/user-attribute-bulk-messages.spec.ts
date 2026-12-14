import { describe, expect, it } from 'vitest';

import {
  BULK_CHANGE_TERM,
  BULK_CHANGES_TERM,
  bulkPagerText,
} from './user-attribute-bulk-messages';

/**
 * The pager line counts the pages of the review and the results. The noun follows the total,
 * so a total of one reads "1 change" where a total of two reads "2 changes".
 */
describe('bulkPagerText', () => {
  it('writes the singular noun for a total of one', () => {
    expect(bulkPagerText(1, 1, 1, BULK_CHANGE_TERM, BULK_CHANGES_TERM)).toBe(
      '1–1 of 1 change',
    );
    expect(bulkPagerText(1, 1, 1, 'proposed change', 'proposed changes')).toBe(
      '1–1 of 1 proposed change',
    );
  });

  it('writes the plural noun for a total of two and above', () => {
    expect(bulkPagerText(1, 1, 2, BULK_CHANGE_TERM, BULK_CHANGES_TERM)).toBe(
      '1–1 of 2 changes',
    );
    expect(bulkPagerText(1, 2, 18, 'proposed change', 'proposed changes')).toBe(
      '1–2 of 18 proposed changes',
    );
  });

  it('writes the plural noun for a total of zero', () => {
    expect(bulkPagerText(1, 0, 0, BULK_CHANGE_TERM, BULK_CHANGES_TERM)).toBe(
      '0 of 0 changes',
    );
  });

  it('groups the digits of a large total', () => {
    expect(
      bulkPagerText(1, 10, 1000, BULK_CHANGE_TERM, BULK_CHANGES_TERM),
    ).toBe('1–10 of 1,000 changes');
  });
});
