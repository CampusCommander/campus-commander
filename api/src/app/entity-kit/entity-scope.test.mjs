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
  coverageTestClause,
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

test('FULL_ACCESS returns its IDs and its sync state unchanged', async () => {
  const ids = ['a', 'b'];
  const refused = async () => assert.fail('FULL_ACCESS reads no scope.');
  assert.equal(await scopeIds(FULL_ACCESS, ids, refused), ids);
  const sync = { sequence: 3, items: [] };
  assert.equal(await scopeSync(FULL_ACCESS, sync, refused), sync);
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

test('every reader fails closed on an unknown coverage', async () => {
  const unknown = { coverage: 'ou' };
  assert.throws(
    () => scopeClause({ scopeColumn: 'i.org_unit_path' }, unknown, []),
    TypeError,
  );
  assert.throws(() => scopeKeyParts(unknown), TypeError);
  assert.throws(() => scopeIds(unknown, ['a'], async () => ['a']), TypeError);
  assert.throws(
    () => scopeSync(unknown, null, async (sync) => sync),
    TypeError,
  );
  assert.equal(scopeCoversDomain(unknown), false);
});

/** One scoped member with the two fields that the SQL names (S1 design 3.2). */
const scoped = {
  coverage: 'scoped',
  principalId: '11111111-1111-4111-8111-111111111111',
  actions: ['devices:read'],
  revision: 4,
  coversDomain: false,
};

test('the scoped clause binds the principal and the read action', () => {
  const values = ['C0123456'];
  const clause = scopeClause(
    { scopeColumn: 'd.org_unit_path', readAction: 'devices:read' },
    scoped,
    values,
  );
  assert.deepEqual(values, ['C0123456', scoped.principalId, 'devices:read']);
  assert.ok(clause.includes('s.principal_id=$2'));
  assert.ok(clause.includes('s.action=$3'));
  assert.ok(clause.includes('s.org_unit_path=d.org_unit_path'));
  assert.ok(
    !clause.includes(scoped.principalId),
    'The text holds no principal.',
  );
  assert.ok(!clause.includes('devices:read'), 'The text holds no action.');
});

test('the scoped clause refuses a missing column, action, or in-scope action', () => {
  for (const descriptor of [
    { readAction: 'devices:read' },
    { scopeColumn: 'd.org_unit_path' },
    { scopeColumn: 'd.org_unit_path', readAction: 'users:read' },
  ]) {
    const values = [];
    assert.throws(() => scopeClause(descriptor, scoped, values), TypeError);
    assert.deepEqual(values, [], 'A refused clause pushes no value.');
  }
});

test('the scoped key parts hold the principal, the revision, and the actions', () => {
  assert.deepEqual(scopeKeyParts(scoped), [
    'scope',
    scoped.principalId,
    '4',
    'devices:read',
  ]);
  assert.notDeepEqual(
    scopeKeyParts({ ...scoped, revision: 5 }),
    scopeKeyParts(scoped),
  );
});

test('the scoped ID filter keeps the input order and drops an added ID', async () => {
  const calls = [];
  const inScope = async (ids) => {
    calls.push(ids);
    return ['b', 'c', 'a'];
  };
  assert.deepEqual(await scopeIds(scoped, ['a', 'b'], inScope), ['a', 'b']);
  assert.deepEqual(calls, [['a', 'b']], 'One read per batch.');
  assert.deepEqual(
    await scopeIds(scoped, ['c', 'a'], async (ids) => ids.slice(0, 1)),
    ['c'],
    'An input ID that the read leaves out is dropped.',
  );
  const emptyCalls = [];
  assert.deepEqual(
    await scopeIds(scoped, [], async (ids) => {
      emptyCalls.push(ids);
      return [];
    }),
    [],
  );
  assert.deepEqual(emptyCalls, [], 'An empty input reads nothing.');
});

test('the scoped sync counts once and passes a null sync without a read', async () => {
  const calls = [];
  const count = async (sync) => {
    calls.push(sync);
    return { ...sync, total: 2 };
  };
  assert.deepEqual(await scopeSync(scoped, { sequence: 3 }, count), {
    sequence: 3,
    total: 2,
  });
  assert.deepEqual(calls, [{ sequence: 3 }], 'One count per sync.');
  assert.equal(await scopeSync(scoped, null, count), null);
  assert.equal(await scopeSync(scoped, undefined, count), undefined);
  assert.equal(calls.length, 1, 'A null sync reads nothing.');
});

test('the scoped domain answer follows the member and fails closed', () => {
  assert.equal(scopeCoversDomain(scoped), false);
  assert.equal(scopeCoversDomain({ ...scoped, coversDomain: true }), true);
  assert.equal(
    scopeCoversDomain({ ...scoped, coversDomain: undefined }),
    false,
  );
});

const scopeSession = {
  principalId: '11111111-1111-4111-8111-111111111111',
  revision: 4,
  assetCoverage: [
    { action: 'devices:read', coverage: 'scoped' },
    { action: 'devices:write', coverage: 'all' },
  ],
};

test('coverageTestClause passes all coverage and fails a missing action', () => {
  const values = ['C0123456'];
  assert.equal(
    coverageTestClause(
      { scopeColumn: 'd.org_unit_path' },
      scopeSession,
      'devices:write',
      values,
    ),
    'TRUE',
  );
  assert.deepEqual(values, ['C0123456']);
  assert.equal(
    coverageTestClause(
      { scopeColumn: 'd.org_unit_path' },
      scopeSession,
      'devices:bulk-actions',
      values,
    ),
    'FALSE',
  );
  assert.deepEqual(values, ['C0123456']);
  assert.equal(
    coverageTestClause(
      { scopeColumn: 'd.org_unit_path' },
      { ...scopeSession, assetCoverage: [] },
      'devices:read',
      values,
    ),
    'FALSE',
  );
});

test('coverageTestClause scopes through scopeClause and refuses invalid input', () => {
  const values = ['C0123456'];
  const clause = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    scopeSession,
    'devices:read',
    values,
  );
  assert.deepEqual(values, [
    'C0123456',
    scopeSession.principalId,
    'devices:read',
  ]);
  assert.ok(clause.includes('s.org_unit_path=d.org_unit_path'));
  assert.throws(
    () =>
      coverageTestClause(
        { scopeColumn: 'd.org_unit_path' },
        {
          ...scopeSession,
          assetCoverage: [{ action: 'devices:read', coverage: 'weird' }],
        },
        'devices:read',
        [],
      ),
    TypeError,
  );
  assert.throws(
    () =>
      coverageTestClause(
        { scopeColumn: 'd.org_unit_path' },
        { ...scopeSession, revision: 0 },
        'devices:read',
        [],
      ),
    TypeError,
  );
  assert.throws(
    () => coverageTestClause({}, scopeSession, 'devices:read', []),
    TypeError,
  );
});
