/**
 * The user entity: its columns, its predicates, its sort, its rows, and the attribute filters.
 * Its statements come from the entity kit (design section 5, ruling EC3).
 */
import {
  freshnessCutoff,
  isStale,
  userAttributeKey,
  userDetailSchema,
  userEntrySchema,
  userPredicateSchema,
  userRowSchema,
  userStreamEventSchema,
  type UserDetail,
  type UserPredicate,
  type UserQuery,
  type UserRecord,
  type UserRow,
} from '@campus/application-contracts';
import type { Add, EntityDescriptor } from '../entity-kit/entity-descriptor';
import { scopeClause } from '../entity-kit/entity-scope';
import type { ReadScope, ScopeSession } from '../entity-kit/entity-scope';
import {
  adder,
  entityScopeTestSql,
  entityWhere,
  escapeLike,
  selectionRowsClause,
  type SqlStatement,
} from '../entity-kit/entity-sql';
import type { EntitySelectionState } from '../entity-kit/entity-selection';

/** The status precedence of A section 15.4: Archived over Suspended over Active. */
const status =
  "CASE WHEN u.archived THEN 'archived' WHEN u.suspended THEN 'suspended' ELSE 'active' END";
const twoStep =
  "CASE WHEN u.two_step_enrolled THEN 'enrolled' ELSE 'not-enrolled' END";
/** Ruling 4: a user with both flags reads `super`, a delegated admin reads `delegated`. */
const adminRole =
  "CASE WHEN u.is_admin THEN 'super' WHEN u.is_delegated_admin THEN 'delegated' ELSE 'none' END";

const columns = {
  fullName: 'u.full_name',
  primaryEmail: 'u.primary_email',
  orgUnitPath: 'u.org_unit_path',
  status,
  lastLoginTime: 'u.last_login_time',
  creationTime: 'u.creation_time',
  department: 'u.department',
  title: 'u.title',
} as const;

/** The text fields, whose filters compare letter case without regard (A section 15.4). */
const textColumns = {
  fullName: columns.fullName,
  primaryEmail: columns.primaryEmail,
  department: columns.department,
  title: columns.title,
} as const;

const from =
  'FROM cc.user_sync_state s JOIN cc.users u ON u.customer_id=s.customer_id';

export const userColumns = `u.user_id,u.primary_email,u.org_unit_path,u.given_name,u.family_name,u.full_name,u.suspended,u.suspension_reason,u.archived,u.last_login_time,u.creation_time,u.two_step_enrolled,u.is_admin,u.is_delegated_admin,u.department,u.title,u.aliases,u.custom_schemas,u.last_entity_sync,u.removed_at,u.record_version`;

/**
 * The JSON path of one attribute predicate. C1 gives one ID for one attribute, and the one
 * builder names it (design section 1). A schema name and a field name hold no dot, so the key
 * splits without ambiguity.
 */
function attributePath(predicate: { schemaName: string; fieldName: string }) {
  return userAttributeKey(predicate.schemaName, predicate.fieldName)
    .slice('attr:'.length)
    .split('.');
}

/**
 * One attribute predicate. A multi-value attribute matches when any entry matches (A section
 * 15.4). The operators follow the info type (baseline default 4).
 */
function attributeClause(
  predicate: Extract<UserPredicate, { field: 'attribute' }>,
  add: Add,
): string {
  const value = `u.custom_schemas #> ${add(attributePath(predicate))}::text[]`;
  if (predicate.operator === 'contains')
    return `EXISTS(SELECT 1 FROM unnest(cc.user_attribute_values(${value})) v WHERE v ILIKE ${add(`%${escapeLike(predicate.value)}%`)})`;
  if (predicate.operator === 'numberRange')
    return `EXISTS(SELECT 1 FROM unnest(cc.user_attribute_numbers(${value})) n WHERE n BETWEEN cc.user_attribute_number(${add(String(predicate.from))}) AND cc.user_attribute_number(${add(String(predicate.to))}))`;
  if (predicate.operator === 'dateRange')
    return `EXISTS(SELECT 1 FROM unnest(cc.user_attribute_values(${value})) v WHERE v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND v BETWEEN ${add(predicate.from)} AND ${add(predicate.to)})`;
  if (predicate.operator === 'is')
    return `EXISTS(SELECT 1 FROM unnest(cc.user_attribute_values(${value})) v WHERE lower(v)=${add(String(predicate.value))})`;
  return `cc.user_attribute_has_value(${value})`;
}

/** Field names map to fixed columns. Values travel only as parameters. */
function predicateClauses(
  predicates: readonly UserPredicate[],
  add: Add,
): string[] {
  const clauses: string[] = [];
  for (const predicate of predicates) {
    if (predicate.field === 'attribute') {
      clauses.push(attributeClause(predicate, add));
    } else if (predicate.field === 'orgUnitPath') {
      clauses.push(`u.org_unit_path=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'status') {
      clauses.push(`${status}=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'twoStep') {
      clauses.push(`${twoStep}=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'adminRole') {
      clauses.push(`${adminRole}=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'aliases') {
      if (predicate.operator === 'isEmpty')
        clauses.push('jsonb_array_length(u.aliases)=0');
      else if (predicate.operator === 'equals')
        clauses.push(
          `EXISTS(SELECT 1 FROM jsonb_array_elements_text(u.aliases) a WHERE lower(a)=lower(${add(predicate.value)}))`,
        );
      else
        clauses.push(
          `EXISTS(SELECT 1 FROM jsonb_array_elements_text(u.aliases) a WHERE a ILIKE ${add(`%${escapeLike(predicate.value)}%`)})`,
        );
    } else if (
      predicate.field === 'lastLoginTime' ||
      predicate.field === 'creationTime'
    ) {
      clauses.push(
        `u.${predicate.field === 'lastLoginTime' ? 'last_login_time' : 'creation_time'} ${predicate.operator === 'before' ? '<' : '>='} ${add(predicate.value)}::timestamptz`,
      );
    } else {
      const column = textColumns[predicate.field];
      if (predicate.operator === 'isEmpty')
        clauses.push(`(${column} IS NULL OR ${column}='')`);
      else if (predicate.operator === 'equals')
        clauses.push(`lower(${column})=lower(${add(predicate.value)})`);
      else
        clauses.push(
          `${column} ILIKE ${add(
            predicate.operator === 'contains'
              ? `%${escapeLike(predicate.value)}%`
              : `${escapeLike(predicate.value)}%`,
          )}`,
        );
    }
  }
  return clauses;
}

/** The grid order: the sort column with nulls last, then the user ID in the same direction. */
function orderBy(sort: UserQuery['sort']): string {
  const direction = sort.direction === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${columns[sort.field]} ${direction} NULLS LAST,u.user_id ${direction}`;
}

export const userDescriptor: EntityDescriptor<
  UserPredicate,
  UserQuery['sort'],
  UserRow,
  UserDetail
> = {
  type: 'user',
  from,
  customerColumn: 's.customer_id',
  idColumn: 'u.user_id',
  selectColumns: userColumns,
  predicateClauses,
  orderBy,
  scopeColumn: 'u.org_unit_path',
  rowsById: {
    entryVersion: 'u.record_version',
    recordVersion: 'u.record_version',
    columns: [
      ['u.primary_email', 'primary_email'],
      ['u.org_unit_path', 'org_unit_path'],
      ['u.given_name', 'given_name'],
      ['u.family_name', 'family_name'],
      ['u.full_name', 'full_name'],
      ['u.suspended', 'suspended'],
      ['u.suspension_reason', 'suspension_reason'],
      ['u.archived', 'archived'],
      ['u.last_login_time', 'last_login_time'],
      ['u.creation_time', 'creation_time'],
      ['u.two_step_enrolled', 'two_step_enrolled'],
      ['u.is_admin', 'is_admin'],
      ['u.is_delegated_admin', 'is_delegated_admin'],
      ['u.department', 'department'],
      ['u.title', 'title'],
      ['u.aliases', 'aliases'],
      ['u.custom_schemas', 'custom_schemas'],
      ['u.last_entity_sync', 'last_entity_sync'],
      ['u.removed_at', 'removed_at'],
    ],
  },
  row: userRow,
  detail: userDetail,
  gateSql:
    "SELECT r.customer_id,r.generation,r.coverage,r.scope_revision,r.covers_domain FROM cc.entity_read_scope($1,$2,'user') r",
  selectionSelect: 'u.user_id,u.removed_at',
  countAlias: 'users',
  inventory: { table: 'cc.user_sync_state', countColumn: 'user_count' },
  entry: {
    schema: userEntrySchema,
    overlay: (entry, _row, now) => {
      const record = entry.record as UserRecord;
      return {
        ...record,
        stale: isStale('user', record.lastEntitySync, now),
        recordVersion: entry.version,
      };
    },
  },
  freshness: (now) => freshnessCutoff('user', now).getTime(),
  cacheKeyParts: (query) => [query.predicates, query.sort],
  recordIdField: 'userId',
  notFound: 'user-not-found',
  storeUnavailable: 'user-store-unavailable',
  refreshLog: 'UserRefresh',
  selection: {
    prefix: 'cc:user-selection:',
    predicate: userPredicateSchema,
    removedColumn: 'removed_at',
  },
  readAction: 'users:read',
  stream: {
    schema: userStreamEventSchema,
    jobFinishedType: true,
    extraEvents: ['schema-change'],
    hiddenFailures: ['failure'],
  },
};

const iso = (value: unknown) =>
  value instanceof Date ? value.toISOString() : (value ?? null);

export function userRow(row: Record<string, unknown>, cutoff: number): UserRow {
  const lastEntitySync = iso(row['last_entity_sync']);
  return userRowSchema.parse({
    userId: row['user_id'],
    primaryEmail: row['primary_email'],
    orgUnitPath: row['org_unit_path'],
    givenName: row['given_name'],
    familyName: row['family_name'],
    fullName: row['full_name'],
    suspended: row['suspended'],
    suspensionReason: row['suspension_reason'],
    archived: row['archived'],
    lastLoginTime: iso(row['last_login_time']),
    creationTime: iso(row['creation_time']),
    twoStepEnrolled: row['two_step_enrolled'],
    isAdmin: row['is_admin'],
    isDelegatedAdmin: row['is_delegated_admin'],
    department: row['department'],
    title: row['title'],
    aliases: row['aliases'] ?? [],
    customSchemas: row['custom_schemas'] ?? {},
    lastEntitySync,
    stale:
      !row['removed_at'] &&
      typeof lastEntitySync === 'string' &&
      Date.parse(lastEntitySync) < cutoff,
    recordVersion: Number(row['record_version']),
  });
}

export function userDetail(
  row: Record<string, unknown>,
  cutoff: number,
): UserDetail {
  return userDetailSchema.parse({
    ...userRow(row, cutoff),
    removedAt: iso(row['removed_at']),
  });
}

/**
 * The one statement of the Fleet Status user counts (design sections 7.2 and 7.3, Decision 1). It
 * groups the rows of the grid base by `org_unit_path` and counts each group's users, its status
 * rows, and its active admins. Each count filters on the same `status`, `adminRole`, and `twoStep`
 * expressions that the grid clauses use, so a link count equals the grid `matching`. The built
 * status expression keeps the precedence: an archived and suspended user counts as archived. The
 * statement has no row limit, so the API sums the groups for the section totals.
 */
export function userFleetStatusSql(
  scope: ReadScope,
  customerId: string,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = entityWhere(userDescriptor, scope, [], values);
  const count = (clause: string) =>
    `count(*) FILTER (WHERE ${clause})::integer`;
  return {
    text: `SELECT u.org_unit_path,count(*)::integer AS users,
      ${count(`${status}='active'`)} AS active_users,
      ${count(`${status}='suspended'`)} AS suspended_users,
      ${count(`${status}='archived'`)} AS archived_users,
      ${count(`${status}='active' AND ${adminRole} IN ('super','delegated')`)} AS admin_users,
      ${count(`${status}='active' AND ${adminRole} IN ('super','delegated') AND ${twoStep}='not-enrolled'`)} AS admins_without_two_step
      ${from} WHERE ${where} GROUP BY u.org_unit_path`,
    values,
  };
}

/**
 * The selected users with the cached values that a selection preview freezes. A removed user never
 * enters the preview: Google refuses a write to it, and the preview counts only the rows that its
 * confirm writes. An explicit addition of a removed user is therefore left out.
 */
export function selectionTargetsSql(
  scope: ReadScope,
  customerId: string,
  selection: EntitySelectionState<UserPredicate>,
  limit: number,
  session: ScopeSession,
): SqlStatement {
  const values: unknown[] = [customerId];
  const add = adder(values);
  const chosen = selectionRowsClause(userDescriptor, selection, add);
  const scoped = scopeClause(userDescriptor, scope, values);
  // The S2-B4 write clause: a selection row needs its path in `users:write` and in
  // `users:bulk-actions`. A whole-domain session adds no column, so the SQL snapshot stays fixed.
  const writeTest = entityScopeTestSql(
    userDescriptor,
    session,
    ['users:write', 'users:bulk-actions'],
    values,
  );
  const outside =
    writeTest === 'TRUE' ? '' : `,NOT (${writeTest}) AS outside_write_scope`;
  values.push(limit);
  return {
    text: `SELECT u.user_id,u.primary_email,u.custom_schemas,u.last_entity_sync${outside} ${from}
      WHERE s.customer_id=$1${scoped ? ` AND ${scoped}` : ''} AND ${chosen} AND u.removed_at IS NULL
      ORDER BY u.user_id LIMIT $${values.length}`,
    values,
  };
}
