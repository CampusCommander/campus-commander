import { describe, expect, it } from 'vitest';

import { fileSizeText } from './device-export-messages';

/**
 * The export file facts read the size beside its unit. A file of one byte takes the singular,
 * and a byte count that stays under one kilobyte groups its digits.
 */
describe('fileSizeText', () => {
  it('writes one byte in the singular', () => {
    expect(fileSizeText(1)).toBe('1 byte');
  });

  it('writes zero and two bytes with the plural noun', () => {
    expect(fileSizeText(0)).toBe('0 bytes');
    expect(fileSizeText(2)).toBe('2 bytes');
  });

  it('groups the digits of a byte count below one kilobyte', () => {
    expect(fileSizeText(1000)).toBe('1,000 bytes');
  });

  it('writes kilobytes and megabytes with one decimal', () => {
    expect(fileSizeText(1024)).toBe('1.0 KB');
    expect(fileSizeText(1024 * 1024)).toBe('1.0 MB');
  });
});
