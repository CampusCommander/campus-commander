/**
 * The shared statement builders of the entity read path (design section 5, first Query row).
 *
 * Every builder takes the descriptor first and the scope as a required argument. A missing
 * scope throws, so a forgotten argument fails closed (section 6, rule 3).
 */
import type { Action } from '@campus/application-contracts';
import type { EntityType } from '@campus/application-contracts';
import type {
  Add,
  EntityDescriptor,
  EntityEntryRef,
  EntityGrouping,
  EntityInventory,
  EntityQuery,
  EntitySelection,
} from './entity-descriptor';
import { coverageTestClause, requireScope, scopeClause } from './entity-scope';
import type { ReadScope, ScopeSession } from './entity-scope';

export interface SqlStatement {
  text: string;
  values: unknown[];
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** The value adder of one statement: it appends a value and answers its placeholder. */
export function adder(values: unknown[]): Add {
  return (value) => {
    values.push(value);
    return `$${values.length}`;
  };
}

/**
 * The descriptor fields that the WHERE builder reads (S1 design 3.6, item 7). Every descriptor
 * holds them, so a builder can take the fields of its statement alone and the scope rules stay
 * in one place.
 */
export interface EntityWhereDescriptor<P, S> {
  readonly from: string;
  readonly customerColumn: string;
  readonly idColumn: string;
  readonly predicateClauses: (predicates: readonly P[], add: Add) => string[];
  readonly grouping?: EntityDescriptor<P, S>['grouping'];
  readonly scopeColumn?: string;
  readonly readAction?: Action;
}

/** The table alias of the descriptor, taken from its ID column. */
function aliasOf(descriptor: { readonly idColumn: string }): string {
  const [alias] = descriptor.idColumn.split('.');
  return alias;
}

/** The row key of the descriptor ID, taken from its ID column. */
export function idKeyOf(
  descriptor: { readonly idColumn: string },
  scope: ReadScope,
): string {
  requireScope(scope);
  const [, column] = descriptor.idColumn.split('.');
  return column;
}

/** The grouping of a grouped entity. Any other entity refuses a grouped read. */
function groupingOf<P, S>(
  descriptor: EntityWhereDescriptor<P, S>,
): NonNullable<EntityDescriptor<P, S>['grouping']> {
  const grouping = descriptor.grouping;
  if (!grouping) throw new TypeError('This entity has no grouping.');
  return grouping;
}

/**
 * The selection clause of the page, count, and group statements. Terms, groups, and
 * additions select rows. Exceptions remove them. An empty selection selects none.
 */
export function selectionClause<P, S>(
  descriptor: EntityWhereDescriptor<P, S>,
  selection: EntitySelection<P>,
  add: Add,
): string {
  const all = (clauses: string[]) =>
    clauses.length ? `(${clauses.join(' AND ')})` : 'TRUE';
  const parts = [
    ...selection.terms.map((term) =>
      all(descriptor.predicateClauses(term, add)),
    ),
    ...(selection.groups ?? []).map((group) =>
      all([
        ...descriptor.predicateClauses(group.predicates, add),
        ...groupingOf(descriptor).clauses(group.by, group.route, add),
      ]),
    ),
  ];
  if (selection.additions.length)
    parts.push(
      `${descriptor.idColumn}=ANY(${add(selection.additions)}::text[])`,
    );
  if (!parts.length) return 'FALSE';
  const chosen = `(${parts.join(' OR ')})`;
  return selection.exceptions.length
    ? `(${chosen} AND NOT ${descriptor.idColumn}=ANY(${add(selection.exceptions)}::text[]))`
    : chosen;
}

/**
 * The selection clause of the selection IDs statement. The statement names the base table,
 * so the predicate and group clauses carry it here. The exceptions stay a trailing clause,
 * because the statement appends them after the chosen rows.
 */
export function selectionRowsClause<P, S>(
  descriptor: EntityWhereDescriptor<P, S>,
  selection: EntitySelection<P>,
  add: Add,
): string {
  const all = (clauses: string[]) =>
    clauses.length ? `(${clauses.join(' AND ')})` : 'TRUE';
  const alias = aliasOf(descriptor);
  const base = [`${alias}.removed_at IS NULL`];
  const parts = [
    ...selection.terms.map((term) =>
      all([...base, ...descriptor.predicateClauses(term, add)]),
    ),
    ...(selection.groups ?? []).map((group) =>
      all([
        ...base,
        ...descriptor.predicateClauses(group.predicates, add),
        ...groupingOf(descriptor).clauses(group.by, group.route, add),
      ]),
    ),
  ];
  if (selection.additions.length)
    parts.push(
      `${descriptor.idColumn}=ANY(${add(selection.additions)}::text[])`,
    );
  const chosen = parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
  const exceptions = selection.exceptions.length
    ? ` AND NOT ${descriptor.idColumn}=ANY(${add(selection.exceptions)}::text[])`
    : '';
  return `${chosen}${exceptions}`;
}

/**
 * The WHERE body of one query. It calls scopeClause once (design N1). FULL_ACCESS adds no
 * clause and no parameter, so the text and the values equal the pre-kit statement.
 */
export function entityWhere<P, S>(
  descriptor: EntityWhereDescriptor<P, S>,
  scope: ReadScope,
  predicates: readonly P[],
  values: unknown[],
  selection: EntitySelection<P> | null = null,
  group: EntityGrouping | null = null,
): string {
  requireScope(scope);
  const add = adder(values);
  const alias = aliasOf(descriptor);
  const clauses = [
    `${descriptor.customerColumn}=$1`,
    `${alias}.removed_at IS NULL`,
    ...descriptor.predicateClauses(predicates, add),
    ...(group ? groupingOf(descriptor).clauses(group.by, group.keys, add) : []),
  ];
  const scoped = scopeClause(descriptor, scope, values);
  if (scoped) clauses.push(scoped);
  if (selection) clauses.push(selectionClause(descriptor, selection, add));
  return clauses.join(' AND ');
}

/** The page of rows and the matching count: the two statements of one grid read. */
export function entityPageSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  query: EntityQuery<P, S>,
  selection: EntitySelection<P> | null = null,
): { rows: SqlStatement; count: SqlStatement } {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    query.predicates,
    values,
    selection,
    query.group ?? null,
  );
  return {
    rows: {
      text: `SELECT ${descriptor.selectColumns} ${descriptor.from} WHERE ${where} ${descriptor.orderBy(query.sort)} OFFSET $${values.length + 1} LIMIT $${values.length + 2}`,
      values: [...values, query.offset, query.limit],
    },
    count: {
      text: `SELECT count(*)::integer AS matching ${descriptor.from} WHERE ${where}`,
      values: [...values],
    },
  };
}

/** The IDs of the rows that have a stale cache entry, for a refresh of one query. */
export function entityStaleIdsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  query: EntityQuery<P, S>,
  selection: EntitySelection<P> | null,
  cutoff: Date,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    query.predicates,
    values,
    selection,
    query.group ?? null,
  );
  values.push(cutoff.toISOString());
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where} AND ${aliasOf(descriptor)}.last_entity_sync<$${values.length}::timestamptz ORDER BY ${descriptor.idColumn} LIMIT 100000`,
    values,
  };
}

/** Every ID of one query, up to a caller limit. The export and selection reads use it. */
export function entityIdsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  query: EntityQuery<P, S>,
  limit: number,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    query.predicates,
    values,
    null,
    query.group ?? null,
  );
  values.push(limit);
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where} ${descriptor.orderBy(query.sort)} LIMIT $${values.length}`,
    values,
  };
}

/** The rows of the requested IDs, with a whole entry where its version still matches. */
export function entityRowsByIdSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  entries: readonly EntityEntryRef[],
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [
    customerId,
    entries.map((entry) => entry.id),
    entries.map((entry) => entry.version),
  ];
  const joinId = idKeyOf(descriptor, scope);
  const rowsById = descriptor.rowsById;
  const changed = `requested.version IS NULL OR requested.version IS DISTINCT FROM ${rowsById.entryVersion}`;
  const conditional = (expression: string, alias: string) =>
    `CASE WHEN ${changed} THEN ${expression} END AS ${alias}`;
  const columns = rowsById.columns
    .map(([expression, alias]) => conditional(expression, alias))
    .join(',');
  const record = rowsById.recordVersion
    ? `${rowsById.recordVersion} AS record_version,`
    : '';
  const extra = rowsById.extraSelect ? `,${rowsById.extraSelect}` : '';
  const scoped = scopeClause(descriptor, scope, values);
  return {
    text: `SELECT ${descriptor.idColumn} AS ${joinId},${rowsById.entryVersion} AS entry_version,${record}${columns}${extra} ${descriptor.from} JOIN unnest($2::text[],$3::bigint[]) AS requested(${joinId},version) ON requested.${joinId}=${descriptor.idColumn} WHERE ${descriptor.customerColumn}=$1${scoped ? ` AND ${scoped}` : ''}`,
    values,
  };
}

/** The count of the rows that have a stale cache entry. */
export function entityStaleCountSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  query: EntityQuery<P, S>,
  selection: EntitySelection<P> | null,
  cutoff: Date,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    query.predicates,
    values,
    selection,
    query.group ?? null,
  );
  values.push(cutoff.toISOString());
  return {
    text: `SELECT count(*)::integer AS stale ${descriptor.from} WHERE ${where} AND ${aliasOf(descriptor)}.last_entity_sync<$${values.length}::timestamptz`,
    values,
  };
}

/** The refresh state of the entity, for the banner of the grid. */
export function entityRefreshingSql(
  descriptor: { readonly type: EntityType },
  scope: ReadScope,
  customerId: string,
): SqlStatement {
  requireScope(scope);
  // The banner reads a running sync job of the type (design 7.2, cc.sync_jobs_running).
  return {
    text: 'SELECT cc.sync_jobs_running($1,$2) AS refreshing',
    values: [customerId, descriptor.type],
  };
}

/** One row for the detail drawer, with the columns that the grid does not carry. */
export function entityDetailSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  id: string,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId, id];
  const scoped = scopeClause(descriptor, scope, values);
  const extra = descriptor.detailColumns ? `,${descriptor.detailColumns}` : '';
  return {
    text: `SELECT ${descriptor.selectColumns}${extra} ${descriptor.from} WHERE ${descriptor.customerColumn}=$1 AND ${descriptor.idColumn}=$2${scoped ? ` AND ${scoped}` : ''}`,
    values,
  };
}

/** The OrgUnit paths of the customer, with the row count of each path. */
export function entityOrgUnitsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
): SqlStatement {
  requireScope(scope);
  const alias = aliasOf(descriptor);
  const path = `${alias}.org_unit_path`;
  const values: unknown[] = [customerId];
  const scoped = scopeClause(descriptor, scope, values);
  return {
    text: `SELECT ${path},count(*)::integer AS ${descriptor.countAlias} ${descriptor.from} WHERE ${descriptor.customerColumn}=$1 AND ${alias}.removed_at IS NULL${scoped ? ` AND ${scoped}` : ''} GROUP BY ${path} ORDER BY ${path} LIMIT 10000`,
    values,
  };
}

/**
 * The sync state row of the entity: its published count and the time of the observation
 * (design section 6.2, N2). FULL_ACCESS keeps its statement byte for byte, so it equals the
 * statement of the service at the base commit. The scoped member counts the live in-scope rows
 * with the grid WHERE builder, so the page total and the grid `matching` read one predicate
 * (S1 design 3.6, item 7).
 */
export function entityInventorySql<P, S>(
  descriptor: EntityWhereDescriptor<P, S> & {
    readonly inventory: EntityInventory;
  },
  scope: ReadScope,
  customerId: string,
): SqlStatement {
  requireScope(scope);
  // The slot reads coverage in `entity-scope.ts` only (kit design rule 2 of the slot). A null
  // clause is the FULL_ACCESS answer, so the branch reads the reader, never the member.
  if (scopeClause(descriptor, scope, []) === null)
    return {
      text: `SELECT ${descriptor.inventory.countColumn},observed_at FROM ${descriptor.inventory.table} WHERE customer_id=$1`,
      values: [customerId],
    };
  const values: unknown[] = [customerId];
  // The scoped count reads the scope clause through the WHERE builder, so an unknown coverage
  // throws there and no caller serves the FULL_ACCESS count as a scoped count.
  const where = entityWhere(descriptor, scope, [], values);
  return {
    text: `SELECT (SELECT count(*)::integer ${descriptor.from} WHERE ${where}) AS ${descriptor.inventory.countColumn},observed_at FROM ${descriptor.inventory.table} WHERE customer_id=$1`,
    values,
  };
}

/** The group list of one grouped query, and the count of its groups and rows. */
export function entityGroupsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  query: EntityQuery<P, S> & { readonly group: EntityGrouping },
  selection: EntitySelection<P> | null = null,
): { groups: SqlStatement; count: SqlStatement } {
  requireScope(scope);
  const grouping = groupingOf(descriptor);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    query.predicates,
    values,
    selection,
    query.group,
  );
  const field = query.group.by[query.group.keys.length];
  const key = grouping.keys[field];
  return {
    groups: {
      text: `SELECT ${key} AS key,count(*)::integer AS ${descriptor.countAlias} ${descriptor.from} WHERE ${where} GROUP BY 1 ORDER BY ${grouping.order[field]} OFFSET $${values.length + 1} LIMIT $${values.length + 2}`,
      values: [...values, query.offset, query.limit],
    },
    count: {
      text: `SELECT count(DISTINCT ${key})::integer AS groups,count(*)::integer AS matching ${descriptor.from} WHERE ${where}`,
      values: [...values],
    },
  };
}

/** The count of the selected rows. */
export function entitySelectionCountSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(descriptor, scope, [], values, selection);
  return {
    text: `SELECT count(*)::integer AS selected ${descriptor.from} WHERE ${where}`,
    values,
  };
}

/** The selected IDs in query order, for the export of a selection. */
export function entitySelectionOrderedIdsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
  sort: S,
  limit: number,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(descriptor, scope, [], values, selection);
  values.push(limit);
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where} ${descriptor.orderBy(sort)} LIMIT $${values.length}`,
    values,
  };
}

/**
 * The SQL boolean test of one row path against every required action (S2 design 3.2 items 3 and
 * 4). Each action takes the clause of `coverageTestClause`, coverage `all` adds no clause, and an
 * action without a coverage entry answers FALSE before any value is pushed.
 */
export function entityScopeTestSql(
  descriptor: { readonly scopeColumn?: string },
  session: ScopeSession,
  actions: readonly Action[],
  values: unknown[],
): string {
  if (actions.length === 0)
    throw new TypeError('A write test needs at least one action.');
  const unique = [...new Set(actions)];
  const entries = unique.map((action) => ({
    action,
    entry: session.assetCoverage.find((item) => item.action === action),
  }));
  if (entries.some((item) => item.entry === undefined)) return 'FALSE';
  const clauses: string[] = [];
  for (const { action, entry } of entries) {
    if (entry!.coverage === 'all') continue;
    clauses.push(coverageTestClause(descriptor, session, action, values));
  }
  return clauses.length ? clauses.join(' AND ') : 'TRUE';
}

/**
 * The IDs of the selected rows, bounded one above the selection cap. An optional extra select
 * expression runs after the limit parameter, so its placeholders keep their numbers.
 */
export function entitySelectionIdsSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
  limit = 100_001,
  extraSelect?: (values: unknown[]) => string,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const add = adder(values);
  const chosen = selectionRowsClause(descriptor, selection, add);
  const scoped = scopeClause(descriptor, scope, values);
  values.push(limit);
  const limitParameter = `$${values.length}`;
  const extra = extraSelect ? `,${extraSelect(values)}` : '';
  return {
    text: `SELECT ${descriptor.selectionSelect}${extra} ${descriptor.from} WHERE ${descriptor.customerColumn}=$1${scoped ? ` AND ${scoped}` : ''} AND ${chosen} ORDER BY ${descriptor.idColumn} LIMIT ${limitParameter}`,
    values,
  };
}

/** The rows of the requested IDs that the selection holds. */
export function entitySelectedAmongSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
  ids: readonly string[],
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId, ids];
  const where = entityWhere(descriptor, scope, [], values, selection);
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where} AND ${descriptor.idColumn}=ANY($2::text[])`,
    values,
  };
}

/** The rows of the requested IDs that match the predicates and the open group. */
export function entityMatchingAmongSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  predicates: readonly P[],
  ids: readonly string[],
  group: EntityGrouping | null = null,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId, ids];
  const where = entityWhere(descriptor, scope, predicates, values, null, group);
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where} AND ${descriptor.idColumn}=ANY($2::text[])`,
    values,
  };
}

/** The selected rows of one open group, for the group checkbox of the grid. */
export function entitySelectedInSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
  predicates: readonly P[],
  group: EntityGrouping,
): SqlStatement {
  requireScope(scope);
  const values: unknown[] = [customerId];
  const where = entityWhere(
    descriptor,
    scope,
    predicates,
    values,
    selection,
    group,
  );
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${where}`,
    values,
  };
}

/** The selection state of each visible group key. */
export function entityGroupSelectionSql<P, S>(
  descriptor: EntityDescriptor<P, S>,
  scope: ReadScope,
  customerId: string,
  selection: EntitySelection<P>,
  predicates: readonly P[],
  by: readonly string[],
  routes: readonly string[],
): SqlStatement {
  requireScope(scope);
  const grouping = groupingOf(descriptor);
  const values: unknown[] = [customerId, routes];
  const where = entityWhere(descriptor, scope, predicates, values);
  const add = adder(values);
  const selected = selectionClause(descriptor, selection, add);
  const keys = by.map((field) => grouping.keys[field]).join(',');
  const route = `concat_ws('|',${keys})`;
  return {
    text: `SELECT ${route} AS route,bool_and(${selected}) AS selected ${descriptor.from} WHERE ${where} GROUP BY ${keys} HAVING ${route}=ANY($2::text[])`,
    values,
  };
}
