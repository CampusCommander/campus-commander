import { describe, expect, it } from 'vitest';

import {
  deletesAttributeValuesText,
  deletesValuesText,
  removesValuesText,
  removingValuesText,
} from './user-category-messages';

/**
 * The one-way notes of the category editor count the people who hold the values. The noun
 * follows the count beside it.
 */
describe('category value notes', () => {
  it('writes one holder in the singular', () => {
    expect(removesValuesText(1)).toBe('Removes values from 1 user');
    expect(removingValuesText('Grade level', 1)).toBe(
      'Removing Grade level deletes its values on 1 user. Nothing restores them.',
    );
    expect(deletesValuesText('Grade level', 1)).toBe(
      'Deletes Grade level values on 1 user.',
    );
    expect(deletesAttributeValuesText(1)).toBe('Deletes its values on 1 user');
  });

  it('writes two holders and no holder with the plural noun', () => {
    expect(removesValuesText(2)).toBe('Removes values from 2 users');
    expect(removingValuesText('Grade level', 2)).toBe(
      'Removing Grade level deletes its values on 2 users. Nothing restores them.',
    );
    expect(deletesValuesText('Grade level', 2)).toBe(
      'Deletes Grade level values on 2 users.',
    );
    expect(deletesAttributeValuesText(2)).toBe('Deletes its values on 2 users');
    expect(removesValuesText(0)).toBe('Removes values from 0 users');
  });

  it('groups the digits of a large holder count', () => {
    expect(removesValuesText(1000)).toBe('Removes values from 1,000 users');
  });
});
