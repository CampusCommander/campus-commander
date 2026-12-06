/**
 * The scope slot of the kit (design section 6, rule 4).
 *
 * FULL_ACCESS adds no SQL text, no parameter, no cache key part, and no ID filter. The five
 * readers are the only code that reads `coverage`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FULL_ACCESS,
  requireScope,
  scopeClause,
  scopeCoversDomain,
  scopeIds,
  scopeKeyParts,
  scopeSync,
} from './entity-scope.ts';

test('FULL_ACCESS adds no scope clause, with or without a scope column', () => {
  assert.equal(scopeClause({}, FULL_ACCESS), null);
  assert.equal(
    scopeClause({ scopeColumn: 'i.org_unit_path' }, FULL_ACCESS),
    null,
  );
});

test('FULL_ACCESS adds no key part', () => {
  assert.deepEqual(scopeKeyParts(FULL_ACCESS), []);
});

test('FULL_ACCESS returns its IDs and its sync state unchanged', () => {
  const ids = ['a', 'b'];
  assert.equal(scopeIds(FULL_ACCESS, ids), ids);
  const sync = { sequence: 3, items: [] };
  assert.equal(scopeSync(FULL_ACCESS, sync), sync);
});

test('FULL_ACCESS covers every domain', () => {
  assert.equal(scopeCoversDomain(FULL_ACCESS), true);
});

test('every reader refuses a missing scope', () => {
  const readers = [
    () => requireScope(undefined),
    () => scopeClause({}, undefined),
    () => scopeKeyParts(undefined),
    () => scopeIds(undefined, []),
    () => scopeSync(undefined, null),
    () => scopeCoversDomain(undefined),
  ];
  for (const read of readers) assert.throws(read, TypeError);
});

test('the scoped form fails closed until OU slice S1 adds it', () => {
  assert.throws(
    () => scopeClause({ scopeColumn: 'i.org_unit_path' }, { coverage: 'ou' }),
    /OU slice S1/,
  );
  assert.throws(() => scopeClause({}, { coverage: 'ou' }), /scope column/);
  assert.equal(scopeCoversDomain({ coverage: 'ou' }), false);
});
