/**
 * The selection methods of the shared browse class (design section 5, the third Refresh row,
 * and section 9.4).
 *
 * Each method takes the scope first and throws without it. The group parts run only when the
 * descriptor holds group terms, and each guard keeps its own regression (G10).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConflictException } from '@nestjs/common';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityBrowse } from './entity-browse.ts';
import { emptySelection, selectionStorageKey } from './entity-selection.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { testEntity } from './test-entity.mjs';

const customer = 'C0123456';
const identity = '11111111-1111-4111-8111-111111111111';
const key = { gridId: 'grid', tabId: 'tab' };
const devicePredicate = {
  field: 'model',
  operator: 'contains',
  value: 'Latitude',
};

/** A client that answers each statement by its shape and records every call. */
function client({ selected = [], groups = [], count = 0 } = {}) {
  const statements = [];
  return {
    statements,
    async query(text, values) {
      statements.push({ text, values });
      if (text.startsWith('SELECT count(*)::integer AS selected'))
        return { rows: [{ selected: count }] };
      if (text.includes('AS route,bool_and('))
        return { rows: groups.map((route) => ({ route, selected: true })) };
      return { rows: selected.map((id) => ({ [idKey(text)]: id })) };
    },
  };
}

/** The ID column of a statement, read from its select list. */
function idKey(text) {
  const match = /^SELECT ([\w.]+)/.exec(text);
  return match[1].split('.').at(-1);
}

/** A cache that stores one value. */
function cache({ busy = false, stored = null } = {}) {
  const values = new Map(stored === null ? [] : [[stored.key, stored.raw]]);
  return {
    values,
    async get(name) {
      return values.get(name) ?? null;
    },
    async swap(name, expected, value) {
      if (busy) return false;
      if ((values.get(name) ?? null) !== expected) return false;
      values.set(name, value);
      return true;
    },
  };
}

function browse(descriptor, options) {
  return new EntityBrowse(descriptor, {}, cache(options));
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  Promise.resolve(call).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('the three selection methods refuse a missing, undefined, or null scope', async () => {
  const store = cache();
  const browsed = new EntityBrowse(testEntity, {}, store);
  const input = {
    client: client(),
    customerId: customer,
    identityId: identity,
    key,
    ops: [{ op: 'select', ids: ['i1'] }],
    selection: { state: emptySelection(testEntity), expiredAt: null },
    rowIds: ['i1'],
  };
  for (const scope of [undefined, null]) {
    await assert.rejects(browsed.selection(scope, input), TypeError);
    await assert.rejects(browsed.changeSelection(scope, input), TypeError);
    await assert.rejects(browsed.resolveSelection(scope, input), TypeError);
  }
  await assert.rejects(browsed.selection(), TypeError);
  assert.deepEqual(
    input.client.statements,
    [],
    'A refused scope runs no statement.',
  );
});

test('the selection methods fail closed without a selection cache', async () => {
  const browsed = new EntityBrowse(testEntity, {});
  const input = {
    client: client(),
    customerId: customer,
    identityId: identity,
    key,
    ops: [],
    selection: { state: emptySelection(testEntity), expiredAt: null },
    rowIds: ['i1'],
  };
  assert.equal(
    (await settle(browsed.changeSelection(FULL_ACCESS, input))).error.message,
    'The selection methods need a selection cache.',
  );
  assert.equal(
    (await settle(browsed.resolveSelection(FULL_ACCESS, input))).error.message,
    'The selection methods need a selection cache.',
  );
});

test('a selection read counts its rows and answers the spec of its entity', async () => {
  const rows = client({ count: 4 });
  const browsed = browse(testEntity);
  const spec = await browsed.selection(FULL_ACCESS, {
    client: rows,
    customerId: customer,
    selection: {
      state: { terms: [], additions: ['i1'], exceptions: ['i2'] },
      expiredAt: '2026-12-06T12:00:00.000Z',
    },
  });
  assert.deepEqual(spec, {
    terms: [],
    added: 1,
    excluded: 1,
    selectedCount: 4,
    expiredAt: '2026-12-06T12:00:00.000Z',
  });
  assert.equal('groups' in spec, false);
  assert.equal(rows.statements.length, 1);
});

test('a user change stores the state and answers its counts', async () => {
  const store = cache();
  const rows = client({ count: 2 });
  const browsed = new EntityBrowse(userDescriptor, {}, store);
  const spec = await browsed.changeSelection(FULL_ACCESS, {
    client: rows,
    customerId: customer,
    identityId: identity,
    key,
    ops: [{ op: 'select', ids: ['u1', 'u2'] }],
  });
  assert.deepEqual(spec, {
    terms: [],
    added: 2,
    excluded: 0,
    selectedCount: 2,
    expiredAt: null,
  });
  assert.equal('groups' in spec, false);
  const stored = JSON.parse(
    store.values.get(selectionStorageKey(userDescriptor, identity, key)),
  );
  assert.deepEqual(stored.additions, ['u1', 'u2']);
  assert.equal(Number.isFinite(Date.parse(stored.changedAt)), true);
});

test('a selection over the term bound answers 409 selection-too-large', async () => {
  const state = {
    ...emptySelection(deviceDescriptor),
    terms: Array.from({ length: 50 }, (_, index) => [
      { ...devicePredicate, value: `model-${index}` },
    ]),
  };
  const crowded = new EntityBrowse(
    deviceDescriptor,
    {},
    cache({
      stored: {
        key: selectionStorageKey(deviceDescriptor, identity, key),
        raw: JSON.stringify(state),
      },
    }),
  );
  const refused = await settle(
    crowded.changeSelection(FULL_ACCESS, {
      client: client(),
      customerId: customer,
      identityId: identity,
      key,
      ops: [{ op: 'selectAll', predicates: [devicePredicate] }],
    }),
  );
  assert.equal(refused.error instanceof ConflictException, true);
  assert.deepEqual(refused.error.getResponse(), {
    reason: 'selection-too-large',
  });
});

test('a change that never wins the swap answers 409 selection-busy', async () => {
  const browsed = new EntityBrowse(deviceDescriptor, {}, cache({ busy: true }));
  const answer = await settle(
    browsed.changeSelection(FULL_ACCESS, {
      client: client(),
      customerId: customer,
      identityId: identity,
      key,
      ops: [{ op: 'select', ids: ['d1'] }],
    }),
  );
  assert.equal(answer.error instanceof ConflictException, true);
  assert.deepEqual(answer.error.getResponse(), { reason: 'selection-busy' });
});

test('a device resolve runs one group statement per depth', async () => {
  const rows = client({ selected: ['d1'], groups: ['/A|Pixel', '/A'] });
  const browsed = browse(deviceDescriptor);
  const answer = await browsed.resolveSelection(FULL_ACCESS, {
    client: rows,
    customerId: customer,
    identityId: identity,
    key,
    rowIds: ['d1', 'd2'],
    groupRoutes: ['/A', '/A|Pixel'],
    predicates: [devicePredicate],
    by: ['orgUnitPath', 'model'],
  });
  assert.deepEqual(answer, {
    d1: true,
    d2: false,
    '/A': true,
    '/A|Pixel': true,
  });
  assert.deepEqual(
    rows.statements.map((statement) =>
      statement.text.includes('AS route,bool_and('),
    ),
    [false, true, true],
    'One ID statement and one group statement for each of the two depths.',
  );
});

test('a user resolve answers the row IDs after one statement', async () => {
  const rows = client({ selected: ['u1'] });
  const browsed = new EntityBrowse(userDescriptor, {}, cache());
  const answer = await browsed.resolveSelection(FULL_ACCESS, {
    client: rows,
    customerId: customer,
    identityId: identity,
    key,
    rowIds: ['u1', 'u2'],
    groupRoutes: ['/A'],
    predicates: [{ field: 'department', operator: 'equals', value: 'Science' }],
    by: ['department'],
  });
  // A route still answers false, so the grid shows it unselected. No group statement runs.
  assert.deepEqual(answer, { u1: true, u2: false, '/A': false });
  assert.equal(rows.statements.length, 1);
});

test('an empty stored selection resolves every row as unselected', async () => {
  const rows = client({ selected: [] });
  const browsed = browse(testEntity);
  const answer = await browsed.resolveSelection(FULL_ACCESS, {
    client: rows,
    customerId: customer,
    identityId: identity,
    key,
    rowIds: ['i1', 'i2'],
  });
  assert.deepEqual(answer, { i1: false, i2: false });
  assert.equal(rows.statements.length, 1);
});
