/**
 * The gated read (design section 4, review finding R4).
 *
 * The descriptor comes first and the read takes its gate statement from it. The gate receives
 * the actor values, the read receives the generation and FULL_ACCESS, and a gate without a row
 * answers empty without a read.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { entityRead } from './entity-read.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { testEntity } from './test-entity.mjs';

/** A read client that records every statement and answers the given rows. */
function readClient(rows) {
  const calls = [];
  return {
    calls,
    query: async (text, values) => {
      calls.push({ text, values });
      return { rows };
    },
  };
}

test('entityRead runs the descriptor gate with the actor values', async () => {
  const reader = readClient([
    {
      customer_id: 'C1',
      generation: 7,
      coverage: 'all',
      scope_revision: 1,
      covers_domain: true,
    },
  ]);
  const answer = await entityRead(
    testEntity,
    reader,
    ['user-1', 42],
    async () => 'read',
    'empty',
  );
  assert.equal(answer, 'read');
  assert.deepEqual(reader.calls, [
    {
      text: 'SELECT customer_id,generation FROM cc.item_reader($1,$2)',
      values: ['user-1', 42],
    },
  ]);
});

test('entityRead hands the read the customer, the generation, and FULL_ACCESS', async () => {
  const reader = readClient([
    {
      customer_id: 'C9',
      generation: '3',
      coverage: 'all',
      scope_revision: 1,
      covers_domain: true,
    },
  ]);
  let seen;
  const answer = await entityRead(
    testEntity,
    reader,
    [],
    async (client, customerId, generation, scope) => {
      seen = { client, customerId, generation, scope };
      return 'answer';
    },
    'empty',
  );
  assert.equal(answer, 'answer');
  assert.equal(seen.client, reader);
  assert.equal(seen.customerId, 'C9');
  assert.equal(seen.generation, 3);
  assert.equal(seen.scope, FULL_ACCESS);
});

test('entityRead answers empty and runs no read when the gate holds no row', async () => {
  const reader = readClient([]);
  let ran = false;
  const answer = await entityRead(
    testEntity,
    reader,
    ['user-1', 1],
    async () => {
      ran = true;
      return 'read';
    },
    'empty',
  );
  assert.equal(answer, 'empty');
  assert.equal(ran, false);
  assert.equal(reader.calls.length, 1);
});
