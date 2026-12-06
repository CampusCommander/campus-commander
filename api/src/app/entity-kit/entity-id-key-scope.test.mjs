/**
 * The row key builder of the statement kit (design section 6, rule 3, card EK-B2 rework R1).
 *
 * The row key reads the descriptor ID, and the builder requires the scope like every other
 * kit builder. A missing scope throws, so a forgotten argument fails closed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FULL_ACCESS } from './entity-scope.ts';
import { idKeyOf } from './entity-sql.ts';
import { testEntity } from './test-entity.mjs';

test('idKeyOf requires a scope and reads the row key of the descriptor ID', () => {
  assert.throws(() => idKeyOf(testEntity), TypeError);
  assert.throws(() => idKeyOf(testEntity, undefined), TypeError);
  assert.throws(() => idKeyOf(testEntity, null), TypeError);
  assert.equal(idKeyOf(testEntity, FULL_ACCESS), 'item_id');
  assert.equal(idKeyOf({ idColumn: 'd.device_id' }, FULL_ACCESS), 'device_id');
});
