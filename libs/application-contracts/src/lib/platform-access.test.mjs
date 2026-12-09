import assert from 'node:assert/strict';
import test from 'node:test';
import { platformAccessRejectionSchema } from './platform-access.ts';

/** S1 design 3.7: the refusal reason of the direct asset grant refusal (S1 design 3.7). */
test('the rejection schema parses asset-grant-refused', () => {
  assert.deepEqual(
    platformAccessRejectionSchema.parse({ reason: 'asset-grant-refused' }),
    { reason: 'asset-grant-refused' },
  );
});

test('the rejection schema refuses a reason outside its list', () => {
  assert.equal(
    platformAccessRejectionSchema.safeParse({ reason: 'asset-grant' }).success,
    false,
  );
});
