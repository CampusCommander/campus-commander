/**
 * The shared statement builders (design sections 5 and 6, rules 3 and 4).
 *
 * The test entity proves the builders on a third entity. Every builder refuses a missing
 * scope, and FULL_ACCESS adds no text and no parameter.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adder,
  entityDetailSql,
  entityGroupSelectionSql,
  entityGroupsSql,
  entityIdsSql,
  entityMatchingAmongSql,
  entityOrgUnitsSql,
  entityPageSql,
  entityRefreshingSql,
  entityRowsByIdSql,
  entityScopeTestSql,
  entitySelectionCountSql,
  entitySelectionIdsSql,
  entitySelectionOrderedIdsSql,
  entitySelectedAmongSql,
  entitySelectedInSql,
  entityStaleCountSql,
  entityStaleIdsSql,
  entityWhere,
  escapeLike,
  selectionClause,
  selectionRowsClause,
} from './entity-sql.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { testEntity } from './test-entity.mjs';

const query = {
  predicates: [],
  sort: { field: 'name', direction: 'asc' },
  offset: 0,
  limit: 100,
};
const selection = {
  terms: [],
  additions: [],
  exceptions: [],
};
const emptySelection = { ...selection, terms: [[]] };
const group = { by: ['name', 'label'], keys: ['a'] };
const scopedEntity = {
  ...testEntity,
  scopeColumn: 'i.org_unit_path',
  grouping: {
    keys: { name: 'i.name', label: 'i.label' },
    order: { name: 'i.name,nulls last', label: 'i.label' },
    clauses: (by, keys, add) =>
      keys.map((key, level) => `i.${by[level]}=${add(key)}`),
  },
};

test('entityPageSql builds the page and the count from one WHERE body', () => {
  const built = entityPageSql(testEntity, FULL_ACCESS, 'C1', query);
  assert.equal(
    built.rows.text,
    'SELECT i.item_id,i.name,i.label FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL ORDER BY i.name ASC,i.item_id OFFSET $2 LIMIT $3',
  );
  assert.deepEqual(built.rows.values, ['C1', 0, 100]);
  assert.equal(
    built.count.text,
    'SELECT count(*)::integer AS matching FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL',
  );
  assert.deepEqual(built.count.values, ['C1']);
});

test('every statement takes the customer column from the descriptor', () => {
  const aliased = { ...testEntity, customerColumn: 'i.customer_ref' };
  const detail = entityDetailSql(aliased, FULL_ACCESS, 'C1', 'i1');
  assert.equal(
    detail.text,
    'SELECT i.item_id,i.name,i.label FROM cc.test_items i WHERE i.customer_ref=$1 AND i.item_id=$2',
  );
  const page = entityPageSql(aliased, FULL_ACCESS, 'C1', query);
  assert.match(page.rows.text, /WHERE i\.customer_ref=\$1/);
  assert.match(page.count.text, /WHERE i\.customer_ref=\$1/);
});

test('entityPageSql adds the open group clauses and the selection clause', () => {
  const built = entityPageSql(
    scopedEntity,
    FULL_ACCESS,
    'C1',
    {
      ...query,
      predicates: [{ field: 'name', operator: 'equals', value: 'a' }],
      group,
    },
    { terms: [], additions: ['i9'], exceptions: ['i1'] },
  );
  assert.match(built.rows.text, / AND i\.name=\$2 AND i\.name=\$3 AND /);
  assert.match(
    built.rows.text,
    /AND \(\(i\.item_id=ANY\(\$4::text\[\]\)\) AND NOT i\.item_id=ANY\(\$5::text\[\]\)\)/,
  );
  assert.match(built.rows.text, /OFFSET \$6 LIMIT \$7$/);
  assert.deepEqual(built.rows.values, ['C1', 'a', 'a', ['i9'], ['i1'], 0, 100]);
});

test('entityStaleIdsSql and entityStaleCountSql compare the fixed cutoff', () => {
  const cutoff = new Date('2026-12-01T00:00:00.000Z');
  const ids = entityStaleIdsSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    query,
    null,
    cutoff,
  );
  assert.equal(
    ids.text,
    'SELECT i.item_id FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND i.last_entity_sync<$2::timestamptz ORDER BY i.item_id LIMIT 100000',
  );
  assert.deepEqual(ids.values, ['C1', '2026-12-01T00:00:00.000Z']);
  const count = entityStaleCountSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    query,
    null,
    cutoff,
  );
  assert.match(count.text, /count\(\*\)::integer AS stale /);
  assert.deepEqual(count.values, ['C1', '2026-12-01T00:00:00.000Z']);
});

test('entityIdsSql bounds the read with the caller limit', () => {
  const built = entityIdsSql(testEntity, FULL_ACCESS, 'C1', query, 7);
  assert.match(built.text, /ORDER BY i\.name ASC,i\.item_id LIMIT \$2$/);
  assert.deepEqual(built.values, ['C1', 7]);
});

test('entityRowsByIdSql joins the requested IDs and their versions', () => {
  const built = entityRowsByIdSql(testEntity, FULL_ACCESS, 'C1', [
    { id: 'i1', version: null },
    { id: 'i2', version: 4 },
  ]);
  assert.equal(
    built.text,
    'SELECT i.item_id AS item_id,i.record_version AS entry_version,CASE WHEN requested.version IS NULL OR requested.version IS DISTINCT FROM i.record_version THEN i.name END AS name FROM cc.test_items i JOIN unnest($2::text[],$3::bigint[]) AS requested(item_id,version) ON requested.item_id=i.item_id WHERE i.customer_id=$1',
  );
  assert.deepEqual(built.values, ['C1', ['i1', 'i2'], [null, 4]]);
});

test('entityRefreshingSql reads the running sync job of the entity type', () => {
  const statement = entityRefreshingSql(testEntity, FULL_ACCESS, 'C1');
  assert.equal(
    statement.text,
    'SELECT cc.sync_jobs_running($1,$2) AS refreshing',
  );
  assert.deepEqual(statement.values, ['C1', testEntity.type]);
});

test('entityDetailSql and entityOrgUnitsSql carry the customer and the path', () => {
  const detail = entityDetailSql(testEntity, FULL_ACCESS, 'C1', 'i1');
  assert.equal(
    detail.text,
    'SELECT i.item_id,i.name,i.label FROM cc.test_items i WHERE i.customer_id=$1 AND i.item_id=$2',
  );
  assert.deepEqual(detail.values, ['C1', 'i1']);
  const ous = entityOrgUnitsSql(scopedEntity, FULL_ACCESS, 'C1');
  assert.equal(
    ous.text,
    'SELECT i.org_unit_path,count(*)::integer AS items FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL GROUP BY i.org_unit_path ORDER BY i.org_unit_path LIMIT 10000',
  );
  assert.deepEqual(ous.values, ['C1']);
});

test('entityGroupsSql walks one grouping level and counts groups and rows', () => {
  const built = entityGroupsSql(scopedEntity, FULL_ACCESS, 'C1', {
    ...query,
    group,
  });
  assert.equal(
    built.groups.text,
    'SELECT i.label AS key,count(*)::integer AS items FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND i.name=$2 GROUP BY 1 ORDER BY i.label OFFSET $3 LIMIT $4',
  );
  assert.deepEqual(built.groups.values, ['C1', 'a', 0, 100]);
  assert.equal(
    built.count.text,
    'SELECT count(DISTINCT i.label)::integer AS groups,count(*)::integer AS matching FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND i.name=$2',
  );
});

test('entityGroupsSql refuses an entity without grouping', () => {
  assert.throws(
    () => entityGroupsSql(testEntity, FULL_ACCESS, 'C1', { ...query, group }),
    /no grouping/,
  );
});

test('the selection statements carry the selection predicate', () => {
  const count = entitySelectionCountSql(testEntity, FULL_ACCESS, 'C1', {
    terms: [],
    additions: ['i9'],
    exceptions: [],
  });
  assert.equal(
    count.text,
    'SELECT count(*)::integer AS selected FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND (i.item_id=ANY($2::text[]))',
  );
  assert.deepEqual(count.values, ['C1', ['i9']]);

  const empty = entitySelectionCountSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    selection,
  );
  assert.match(empty.text, /AND FALSE$/);

  const ids = entitySelectionIdsSql(testEntity, FULL_ACCESS, 'C1', selection);
  assert.equal(
    ids.text,
    'SELECT i.item_id FROM cc.test_items i WHERE i.customer_id=$1 AND FALSE ORDER BY i.item_id LIMIT $2',
  );
  assert.deepEqual(ids.values, ['C1', 100001]);
});

test('selectionRowsClause repeats the base table and the group clauses', () => {
  const values = [];
  const clause = selectionRowsClause(
    scopedEntity,
    {
      terms: [[]],
      groups: [{ predicates: [], by: ['name'], route: ['a'] }],
      additions: [],
      exceptions: [],
    },
    adder(values),
  );
  assert.equal(
    clause,
    '((i.removed_at IS NULL) OR (i.removed_at IS NULL AND i.name=$1))',
  );
  assert.deepEqual(values, ['a']);
});

test('the among, group, and ordered reads keep their value order', () => {
  const ordered = entitySelectionOrderedIdsSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    selection,
    { field: 'name', direction: 'desc' },
    5,
  );
  assert.match(ordered.text, /ORDER BY i\.name DESC,i\.item_id LIMIT \$2$/);
  assert.deepEqual(ordered.values, ['C1', 5]);

  const among = entitySelectedAmongSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    { terms: [], additions: ['i9'], exceptions: [] },
    ['i1', 'i9'],
  );
  assert.equal(
    among.text,
    'SELECT i.item_id FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND (i.item_id=ANY($3::text[])) AND i.item_id=ANY($2::text[])',
  );
  assert.deepEqual(among.values, ['C1', ['i1', 'i9'], ['i9']]);

  const matching = entityMatchingAmongSql(
    testEntity,
    FULL_ACCESS,
    'C1',
    [{ field: 'name', operator: 'equals', value: 'a' }],
    ['i1'],
  );
  assert.equal(
    matching.text,
    'SELECT i.item_id FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND i.name=$3 AND i.item_id=ANY($2::text[])',
  );
  assert.deepEqual(matching.values, ['C1', ['i1'], 'a']);

  const selectedIn = entitySelectedInSql(
    scopedEntity,
    FULL_ACCESS,
    'C1',
    { terms: [], additions: ['i9'], exceptions: [] },
    [],
    group,
  );
  assert.equal(
    selectedIn.text,
    'SELECT i.item_id FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL AND i.name=$2 AND (i.item_id=ANY($3::text[]))',
  );
  assert.deepEqual(selectedIn.values, ['C1', 'a', ['i9']]);
});

test('entityGroupSelectionSql groups by the route of each visible key', () => {
  const built = entityGroupSelectionSql(
    scopedEntity,
    FULL_ACCESS,
    'C1',
    { terms: [], additions: ['i9'], exceptions: [] },
    [],
    ['name'],
    ['a'],
  );
  assert.equal(
    built.text,
    "SELECT concat_ws('|',i.name) AS route,bool_and((i.item_id=ANY($3::text[]))) AS selected FROM cc.test_items i WHERE i.customer_id=$1 AND i.removed_at IS NULL GROUP BY i.name HAVING concat_ws('|',i.name)=ANY($2::text[])",
  );
  assert.deepEqual(built.values, ['C1', ['a'], ['i9']]);
});

test('entityWhere keeps customer, removal, predicates, group, and selection in order', () => {
  const values = ['C1'];
  const where = entityWhere(
    scopedEntity,
    FULL_ACCESS,
    [{ field: 'name', operator: 'equals', value: 'a' }],
    values,
    { terms: [], additions: ['i9'], exceptions: [] },
    group,
  );
  assert.equal(
    where,
    'i.customer_id=$1 AND i.removed_at IS NULL AND i.name=$2 AND i.name=$3 AND (i.item_id=ANY($4::text[]))',
  );
  assert.deepEqual(values, ['C1', 'a', 'a', ['i9']]);
});

test('every builder refuses a missing scope before it builds', () => {
  const builders = {
    page: () => entityPageSql(testEntity, undefined, 'C1', query),
    staleIds: () =>
      entityStaleIdsSql(testEntity, undefined, 'C1', query, null, new Date()),
    ids: () => entityIdsSql(testEntity, undefined, 'C1', query, 1),
    rowsById: () => entityRowsByIdSql(testEntity, undefined, 'C1', []),
    staleCount: () =>
      entityStaleCountSql(testEntity, undefined, 'C1', query, null, new Date()),
    refreshing: () => entityRefreshingSql(testEntity, undefined, 'C1'),
    detail: () => entityDetailSql(testEntity, undefined, 'C1', 'i1'),
    orgUnits: () => entityOrgUnitsSql(testEntity, undefined, 'C1'),
    groups: () =>
      entityGroupsSql(scopedEntity, undefined, 'C1', { ...query, group }),
    selectionCount: () =>
      entitySelectionCountSql(testEntity, undefined, 'C1', selection),
    selectionOrderedIds: () =>
      entitySelectionOrderedIdsSql(
        testEntity,
        undefined,
        'C1',
        selection,
        query.sort,
        1,
      ),
    selectionIds: () =>
      entitySelectionIdsSql(testEntity, undefined, 'C1', selection),
    selectedAmong: () =>
      entitySelectedAmongSql(testEntity, undefined, 'C1', selection, []),
    matchingAmong: () =>
      entityMatchingAmongSql(testEntity, undefined, 'C1', [], []),
    selectedIn: () =>
      entitySelectedInSql(testEntity, undefined, 'C1', selection, [], group),
    groupSelection: () =>
      entityGroupSelectionSql(
        scopedEntity,
        undefined,
        'C1',
        selection,
        [],
        ['name'],
        ['a'],
      ),
  };
  for (const [name, build] of Object.entries(builders))
    assert.throws(build, TypeError, name);
});

test('an entity without grouping and without a scope column builds its statements', () => {
  const page = entityPageSql(testEntity, FULL_ACCESS, 'C1', query);
  assert.doesNotMatch(page.rows.text, /GROUP BY/);
  assert.doesNotMatch(page.rows.text, /i\.label=/);
  const built = [
    page,
    entityStaleIdsSql(
      testEntity,
      FULL_ACCESS,
      'C1',
      query,
      null,
      new Date('2026-12-01T00:00:00.000Z'),
    ),
    entityIdsSql(testEntity, FULL_ACCESS, 'C1', query, 1),
    entityRowsByIdSql(testEntity, FULL_ACCESS, 'C1', [
      { id: 'i1', version: null },
    ]),
    entityStaleCountSql(
      testEntity,
      FULL_ACCESS,
      'C1',
      query,
      null,
      new Date('2026-12-01T00:00:00.000Z'),
    ),
    entityRefreshingSql(testEntity, FULL_ACCESS, 'C1'),
    entityDetailSql(testEntity, FULL_ACCESS, 'C1', 'i1'),
    entityOrgUnitsSql(testEntity, FULL_ACCESS, 'C1'),
    entitySelectionCountSql(testEntity, FULL_ACCESS, 'C1', selection),
    entitySelectionOrderedIdsSql(
      testEntity,
      FULL_ACCESS,
      'C1',
      selection,
      query.sort,
      1,
    ),
    entitySelectionIdsSql(testEntity, FULL_ACCESS, 'C1', selection),
    entitySelectedAmongSql(testEntity, FULL_ACCESS, 'C1', selection, []),
    entityMatchingAmongSql(testEntity, FULL_ACCESS, 'C1', [], []),
  ];
  for (const statement of built)
    for (const part of [
      ...(statement.text ? [statement] : []),
      statement.rows,
      statement.count,
    ].filter(Boolean))
      assert.ok(part.text.startsWith('SELECT '), part.text);
});

test('escapeLike and adder keep the value order', () => {
  assert.equal(escapeLike('a_b%c\\d'), 'a\\_b\\%c\\\\d');
  const values = [];
  const add = adder(values);
  assert.equal(add('a'), '$1');
  assert.equal(add(2), '$2');
  assert.deepEqual(values, ['a', 2]);
});

test('selectionClause refuses groups on an entity without grouping', () => {
  assert.throws(
    () =>
      selectionClause(
        testEntity,
        {
          terms: [],
          groups: [{ predicates: [], by: [], route: [] }],
          additions: [],
          exceptions: [],
        },
        adder([]),
      ),
    /no grouping/,
  );
  assert.equal(selectionClause(testEntity, selection, adder([])), 'FALSE');
  assert.equal(
    selectionClause(
      testEntity,
      { terms: [], additions: ['i9'], exceptions: [] },
      adder([]),
    ),
    '(i.item_id=ANY($1::text[]))',
  );
  assert.equal(emptySelection.terms.length, 1);
});

test('entityScopeTestSql joins one scope clause per scoped action and skips all coverage', () => {
  const scopeSession = {
    principalId: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    assetCoverage: [
      { action: 'devices:read', coverage: 'scoped' },
      { action: 'devices:write', coverage: 'all' },
    ],
  };
  const values = ['C0123456'];
  const onlyAll = entityScopeTestSql(
    scopedEntity,
    scopeSession,
    ['devices:write'],
    values,
  );
  assert.equal(onlyAll, 'TRUE');
  assert.deepEqual(values, ['C0123456']);
  const mixed = entityScopeTestSql(
    scopedEntity,
    scopeSession,
    ['devices:write', 'devices:read', 'devices:read'],
    values,
  );
  assert.match(mixed, /s\.principal_id=\$2/);
  assert.match(mixed, /s\.action=\$3/);
  assert.equal(values.length, 3);
  assert.deepEqual(values.slice(1), [scopeSession.principalId, 'devices:read']);
  assert.equal(mixed.includes('devices:write'), false);
});

test('entityScopeTestSql fails closed on a missing coverage or empty action list', () => {
  const scopeSession = {
    principalId: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    assetCoverage: [
      { action: 'devices:read', coverage: 'scoped' },
      { action: 'devices:bulk-actions', coverage: 'all' },
    ],
  };
  const values = ['C0123456'];
  assert.equal(
    entityScopeTestSql(
      scopedEntity,
      scopeSession,
      ['devices:bulk-actions', 'devices:write'],
      values,
    ),
    'FALSE',
  );
  assert.deepEqual(values, ['C0123456'], 'A missing entry pushes no value.');
  assert.throws(
    () => entityScopeTestSql(scopedEntity, scopeSession, [], values),
    TypeError,
  );
});

test('entitySelectionIdsSql appends the extra select after the limit parameter', () => {
  const scopeSession = {
    principalId: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    assetCoverage: [{ action: 'devices:write', coverage: 'scoped' }],
  };
  const ids = entitySelectionIdsSql(
    scopedEntity,
    FULL_ACCESS,
    'C1',
    { terms: [], additions: ['i9'], exceptions: [] },
    5,
    (values) => {
      const test = entityScopeTestSql(
        scopedEntity,
        scopeSession,
        ['devices:write'],
        values,
      );
      return `NOT (${test}) AS outside_write_scope`;
    },
  );
  assert.equal(
    ids.text,
    'SELECT i.item_id,NOT (EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=$4 AND s.action=$5 AND s.org_unit_path=i.org_unit_path)) AS outside_write_scope FROM cc.test_items i WHERE i.customer_id=$1 AND (i.item_id=ANY($2::text[])) ORDER BY i.item_id LIMIT $3',
  );
  assert.deepEqual(ids.values, [
    'C1',
    ['i9'],
    5,
    scopeSession.principalId,
    'devices:write',
  ]);
});
