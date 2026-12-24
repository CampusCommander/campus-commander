import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkUserAttributeListLength,
  checkUserAttributeValue,
  checkUserAttributeValues,
  refuseUserAttributeType,
  sameUserAttributeValues,
  userAttributeEntries,
  userAttributeGoogleForm,
  userAttributeWireValue,
  UserAttributeValueError,
} from './user-attribute-values.ts';
import { userAttributeFieldTypeSchema } from './users.ts';

const field = (fieldType, overrides) => ({
  fieldId: 'fld-1',
  fieldName: 'Level',
  displayName: 'Level',
  fieldType,
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 3,
  ...overrides,
});
const refuses = (rule, message, reason = 'invalid-value') =>
  assert.throws(rule, { name: 'UserAttributeValueError', reason, message });

test('each info type takes its own value and refuses another with the label and the rule', () => {
  const cases = [
    ['STRING', 'B12', ' ', 'holds 1 to 500 characters'],
    ['INT64', 7, '07', 'holds a whole number'],
    ['DOUBLE', 1.5, '1e5', 'holds a decimal number'],
    ['BOOL', false, 'false', 'holds Yes or No'],
    ['DATE', '2024-02-29', '2023-02-29', 'holds a date as YYYY-MM-DD'],
    ['EMAIL', 'robin@example.org', 'robin', 'holds an email address'],
    ['PHONE', '+1 555 0100', 'x'.repeat(501), 'holds 1 to 500 characters'],
  ];
  assert.deepEqual(
    cases.map(([type]) => type),
    userAttributeFieldTypeSchema.options,
  );
  for (const [type, accepted, refused, rule] of cases) {
    assert.equal(checkUserAttributeValue(accepted, field(type)), accepted);
    refuses(
      () => checkUserAttributeValue(refused, field(type)),
      `Level ${rule}.`,
    );
    refuses(() => refuseUserAttributeType(field(type)), `Level ${rule}.`);
  }
});

test('a number outside its range names the bounds that the range holds', () => {
  const cases = [
    [0, null, 0, -1, 'holds a value of at least 0'],
    [null, 12, 12, 13, 'holds a value of at most 12'],
    [0, 12, 0, -1, 'holds a value from 0 to 12'],
    [0, 12, 12, 13, 'holds a value from 0 to 12'],
  ];
  for (const [minValue, maxValue, accepted, refused, rule] of cases) {
    const level = field('INT64', {
      numericIndexingSpec: { minValue, maxValue },
    });
    assert.equal(checkUserAttributeValue(accepted, level), accepted);
    refuses(() => checkUserAttributeValue(refused, level), `Level ${rule}.`);
  }
});

test('a list holds each value once', () => {
  const levels = field('INT64', { multiValued: true });
  assert.deepEqual(checkUserAttributeValues([1, '2'], levels), [1, 2]);
  for (const repeat of [5, '5'])
    refuses(
      () => checkUserAttributeValues([5, repeat], levels),
      'Level holds each value once.',
      'duplicate-value',
    );
});

test('a list holds at most 150 values', () => {
  const list = field('STRING', { multiValued: true });
  const values = Array.from({ length: 151 }, (_, index) => `P${index}`);
  checkUserAttributeListLength(list, values.slice(0, 150));
  refuses(
    () => checkUserAttributeListLength(list, values),
    'Level holds at most 150 values.',
  );
});

test('a refusal is an error with its reason and its message', () => {
  const error = new UserAttributeValueError('duplicate-value', 'The sentence.');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'UserAttributeValueError');
  assert.equal(error.reason, 'duplicate-value');
  assert.equal(error.message, 'The sentence.');
});

test('a stored value reads as entries, as its Google form, and as its wire form', () => {
  const list = field('STRING', { multiValued: true });
  const kept = { value: 'ELL', customType: 'x' };
  assert.deepEqual(
    userAttributeEntries([kept, { customType: 'x' }, 'Band'], list),
    [
      { canonical: 'ELL', raw: kept },
      { canonical: 'Band', raw: 'Band' },
    ],
  );
  assert.equal(sameUserAttributeValues(['ELL', 'B'], ['ELL', 'B']), true);
  assert.equal(sameUserAttributeValues(['ELL', 'B'], ['B', 'ELL']), false);
  assert.deepEqual(userAttributeGoogleForm(['ELL'], list), ['ELL']);
  assert.equal(userAttributeGoogleForm(['ELL'], field('STRING')), 'ELL');
  assert.equal(userAttributeGoogleForm([], list), null);
  assert.deepEqual(userAttributeWireValue([kept]), ['ELL']);
  assert.equal(userAttributeWireValue(undefined), null);
  // A stored value outside the wire contract is no refusal of an entered value.
  assert.throws(() => userAttributeWireValue(' '), { name: 'ZodError' });
});
