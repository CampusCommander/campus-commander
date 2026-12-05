import {
  deviceDetailSchema,
  deviceRowSchema,
  type DeviceDetail,
  type DeviceFleetCutoffs,
  type DeviceGroupField,
  type DeviceGrouping,
  type DevicePredicate,
  type DeviceQuery,
  type DeviceRow,
} from '@campus/application-contracts';
import type { SelectionState } from './device-selection';

const columns = {
  serialNumber: 'd.serial_number',
  model: 'd.model',
  assetTag: 'd.asset_tag',
  orgUnitPath: 'd.org_unit_path',
  status: 'd.status',
  lastContact: 'd.last_contact',
  annotatedLocation: 'd.annotated_location',
  annotatedUser: 'd.annotated_user',
  notes: 'd.notes',
  autoUpdateThrough: 'd.auto_update_through',
} as const;
/** A failed telemetry read in the published sync makes every battery unavailable. */
const batteryStatus =
  "CASE WHEN s.telemetry_failure IS NOT NULL THEN 'unavailable' ELSE d.battery_status END";
const batteryOrder =
  "CASE WHEN s.telemetry_failure IS NOT NULL THEN 4 WHEN d.battery_status='reported' THEN CASE d.battery_health WHEN 'replace-now' THEN 0 WHEN 'replace-soon' THEN 1 ELSE 2 END WHEN d.battery_status='no-report' THEN 3 ELSE 4 END";
const healthValues = new Set(['normal', 'replace-soon', 'replace-now']);
/** Group keys equal the filter values, so a group converts to filters exactly. */
const groupKeys: Record<DeviceGroupField, string> = {
  orgUnitPath: 'd.org_unit_path',
  model: "coalesce(d.model,'')",
  battery:
    "CASE WHEN s.telemetry_failure IS NOT NULL THEN 'unavailable' WHEN d.battery_status='reported' THEN d.battery_health ELSE d.battery_status END",
};
const groupOrder: Record<DeviceGroupField, string> = {
  orgUnitPath: 'key ASC',
  model: 'key ASC',
  // PostgreSQL rejects an output alias inside an ORDER BY expression.
  battery: `array_position(ARRAY['normal','replace-soon','replace-now','no-report','unavailable']::text[],${groupKeys.battery})`,
};
const from =
  'FROM cc.device_sync_state s JOIN cc.devices d ON d.customer_id=s.customer_id';

/**
 * The grid select list. A support date travels as its `YYYY-MM-DD` text, because the `pg` driver
 * parses a `date` column into a local-midnight `Date` and that instant shifts the day in a zone
 * east of UTC.
 */
export const deviceColumns = `d.device_id,d.serial_number,d.model,d.asset_tag,d.org_unit_path,d.last_contact,to_char(d.auto_update_through,'YYYY-MM-DD') AS auto_update_through,d.annotated_location,d.annotated_user,d.notes,d.status,${batteryStatus} AS battery_status,d.battery_health,d.battery_capacity_percent,d.battery_reported_at,d.last_entity_sync`;

export interface SqlStatement {
  text: string;
  values: unknown[];
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

type Add = (value: unknown) => string;

function adder(values: unknown[]): Add {
  return (value) => {
    values.push(value);
    return `$${values.length}`;
  };
}

/** Field names map to fixed columns. Values travel only as parameters. */
function predicateClauses(
  predicates: readonly DevicePredicate[],
  add: Add,
): string[] {
  const clauses: string[] = [];
  for (const predicate of predicates) {
    if (predicate.field === 'orgUnitPath') {
      clauses.push(`d.org_unit_path=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'battery') {
      const health = predicate.values.filter((value) =>
        healthValues.has(value),
      );
      const missing = predicate.values.filter(
        (value) => !healthValues.has(value),
      );
      const parts: string[] = [];
      if (health.length)
        parts.push(
          `(s.telemetry_failure IS NULL AND d.battery_status='reported' AND d.battery_health=ANY(${add(health)}::text[]))`,
        );
      if (missing.length)
        parts.push(`${batteryStatus}=ANY(${add(missing)}::text[])`);
      clauses.push(parts.length ? `(${parts.join(' OR ')})` : 'FALSE');
    } else if (predicate.field === 'status') {
      clauses.push(`d.status=ANY(${add(predicate.values)}::text[])`);
    } else if (predicate.field === 'lastContact') {
      if (predicate.operator === 'between')
        clauses.push(
          `(d.last_contact >= ${add(predicate.after)}::timestamptz AND d.last_contact < ${add(predicate.before)}::timestamptz)`,
        );
      else if (predicate.operator === 'isEmpty')
        clauses.push('d.last_contact IS NULL');
      else if (predicate.operator === 'beforeOrEmpty')
        clauses.push(
          `(d.last_contact < ${add(predicate.value)}::timestamptz OR d.last_contact IS NULL)`,
        );
      else
        clauses.push(
          `d.last_contact ${predicate.operator === 'before' ? '<' : '>='} ${add(predicate.value)}::timestamptz`,
        );
    } else if (predicate.field === 'autoUpdateThrough') {
      if (predicate.operator === 'between')
        clauses.push(
          `(d.auto_update_through >= ${add(predicate.after)}::date AND d.auto_update_through < ${add(predicate.before)}::date)`,
        );
      else if (predicate.operator === 'isEmpty')
        clauses.push('d.auto_update_through IS NULL');
      else
        clauses.push(
          `d.auto_update_through ${predicate.operator === 'before' ? '<' : '>='} ${add(predicate.value)}::date`,
        );
    } else {
      const column = columns[predicate.field];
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

/** Devices inside an open group: each grouped level equals its key. */
function groupClauses(
  by: readonly DeviceGroupField[],
  keys: readonly string[],
  add: Add,
): string[] {
  return keys.map((key, level) => `${groupKeys[by[level]]}=${add(key)}`);
}

/** Selected devices: any filter term, group term, or explicit addition, minus exceptions. */
function selectedClause(state: SelectionState, add: Add): string {
  const all = (clauses: string[]) =>
    clauses.length ? `(${clauses.join(' AND ')})` : 'TRUE';
  const parts = [
    ...state.terms.map((term) => all(predicateClauses(term, add))),
    ...state.groups.map((group) =>
      all([
        ...predicateClauses(group.predicates, add),
        ...groupClauses(group.by, group.route, add),
      ]),
    ),
  ];
  if (state.additions.length)
    parts.push(`d.device_id=ANY(${add(state.additions)}::text[])`);
  if (!parts.length) return 'FALSE';
  const chosen = `(${parts.join(' OR ')})`;
  return state.exceptions.length
    ? `(${chosen} AND NOT d.device_id=ANY(${add(state.exceptions)}::text[]))`
    : chosen;
}

function deviceWhere(
  predicates: readonly DevicePredicate[],
  values: unknown[],
  selection: SelectionState | null = null,
  group: DeviceGrouping | null = null,
): string {
  const add = adder(values);
  const clauses = [
    's.customer_id=$1',
    'd.removed_at IS NULL',
    ...predicateClauses(predicates, add),
    ...(group ? groupClauses(group.by, group.keys, add) : []),
  ];
  if (selection) clauses.push(selectedClause(selection, add));
  return clauses.join(' AND ');
}

/** The grid order: the sort column with nulls last, then the device ID in the same direction. */
function orderBy(sort: DeviceQuery['sort']): string {
  const order = sort.field === 'battery' ? batteryOrder : columns[sort.field];
  const direction = sort.direction === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${order} ${direction} NULLS LAST,d.device_id ${direction}`;
}

export function devicePageSql(
  customerId: string,
  query: DeviceQuery,
  selection: SelectionState | null = null,
): { rows: SqlStatement; count: SqlStatement } {
  const values: unknown[] = [customerId];
  const where = deviceWhere(query.predicates, values, selection, query.group);
  return {
    rows: {
      text: `SELECT ${deviceColumns} ${from} WHERE ${where} ${orderBy(query.sort)} OFFSET $${values.length + 1} LIMIT $${values.length + 2}`,
      values: [...values, query.offset, query.limit],
    },
    count: {
      text: `SELECT count(*)::integer AS matching ${from} WHERE ${where}`,
      values: [...values],
    },
  };
}

/** Every stale device in the result set, not only the page. The API refreshes them all. */
export function staleIdsSql(
  customerId: string,
  query: DeviceQuery,
  selection: SelectionState | null,
  cutoff: Date,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere(query.predicates, values, selection, query.group);
  values.push(cutoff.toISOString());
  return {
    text: `SELECT d.device_id ${from} WHERE ${where} AND d.last_entity_sync<$${values.length}::timestamptz ORDER BY d.device_id LIMIT 100000`,
    values,
  };
}

/** Every device ID of a result set in grid order. The query cache stores this list (D2). */
export function deviceIdsSql(
  customerId: string,
  query: DeviceQuery,
  limit: number,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere(query.predicates, values, null, query.group);
  values.push(limit);
  return {
    text: `SELECT d.device_id ${from} WHERE ${where} ${orderBy(query.sort)} LIMIT $${values.length}`,
    values,
  };
}

/** The current entry version of one device: its record version plus the customer telemetry version. */
const entryVersionSql = 'd.record_version+COALESCE(s.telemetry_version,1)';

export interface DeviceEntryRef {
  deviceId: string;
  version: number | null;
}

/**
 * One row for every known device. Each row carries the current entry version.
 * The record columns stay null when the supplied entry version is current.
 * A removed device stays in the result, because a cached list holds it until it expires.
 * The support date is always read, because a cached record cannot hold it (016 `cc.device_record`).
 */
export function deviceRowsByIdSql(
  customerId: string,
  entries: readonly DeviceEntryRef[],
): SqlStatement {
  const changed = `requested.version IS NULL OR requested.version IS DISTINCT FROM ${entryVersionSql}`;
  const conditional = (expression: string, alias: string) =>
    `CASE WHEN ${changed} THEN ${expression} END AS ${alias}`;
  const columns = [
    ['d.serial_number', 'serial_number'],
    ['d.model', 'model'],
    ['d.asset_tag', 'asset_tag'],
    ['d.org_unit_path', 'org_unit_path'],
    ['d.last_contact', 'last_contact'],
    ['d.annotated_location', 'annotated_location'],
    ['d.annotated_user', 'annotated_user'],
    ['d.notes', 'notes'],
    ['d.status', 'status'],
    [batteryStatus, 'battery_status'],
    ['d.battery_health', 'battery_health'],
    ['d.battery_capacity_percent', 'battery_capacity_percent'],
    ['d.battery_reported_at', 'battery_reported_at'],
    ['d.last_entity_sync', 'last_entity_sync'],
    ['d.removed_at', 'removed_at'],
  ]
    .map(([expression, alias]) => conditional(expression, alias))
    .join(',');
  return {
    text: `SELECT d.device_id AS device_id,${entryVersionSql} AS entry_version,${columns},to_char(d.auto_update_through,'YYYY-MM-DD') AS auto_update_through ${from} JOIN unnest($2::text[],$3::bigint[]) AS requested(device_id,version) ON requested.device_id=d.device_id WHERE s.customer_id=$1`,
    values: [
      customerId,
      entries.map((entry) => entry.deviceId),
      entries.map((entry) => entry.version),
    ],
  };
}

/** The number of stale devices in a result set. The banner reports it (D11). */
export function staleCountSql(
  customerId: string,
  query: DeviceQuery,
  selection: SelectionState | null,
  cutoff: Date,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere(query.predicates, values, selection, query.group);
  values.push(cutoff.toISOString());
  return {
    text: `SELECT count(*)::integer AS stale ${from} WHERE ${where} AND d.last_entity_sync<$${values.length}::timestamptz`,
    values,
  };
}

/** Whether a refresh job runs for the customer. The job reaper interrupts jobs after two hours. */
export function refreshingSql(customerId: string): SqlStatement {
  return {
    text: "SELECT EXISTS(SELECT 1 FROM cc.entity_sync_jobs WHERE customer_id=$1 AND finished_at IS NULL AND created_at>clock_timestamp()-interval '2 hours') AS refreshing",
    values: [customerId],
  };
}

export function deviceDetailSql(
  customerId: string,
  deviceId: string,
): SqlStatement {
  return {
    text: `SELECT ${deviceColumns},CASE WHEN s.telemetry_failure IS NOT NULL THEN '[]'::jsonb ELSE d.battery_reports END AS battery_reports,d.removed_at ${from} WHERE s.customer_id=$1 AND d.device_id=$2`,
    values: [customerId, deviceId],
  };
}

const iso = (value: unknown) =>
  value instanceof Date ? value.toISOString() : (value ?? null);

export function deviceRow(
  row: Record<string, unknown>,
  cutoff: number,
): DeviceRow {
  const lastEntitySync = iso(row['last_entity_sync']);
  return deviceRowSchema.parse({
    deviceId: row['device_id'],
    serialNumber: row['serial_number'],
    model: row['model'],
    assetTag: row['asset_tag'],
    orgUnitPath: row['org_unit_path'],
    lastContact: iso(row['last_contact']),
    autoUpdateThrough: row['auto_update_through'],
    annotatedLocation: row['annotated_location'],
    annotatedUser: row['annotated_user'],
    notes: row['notes'],
    status: row['status'],
    battery:
      row['battery_status'] === 'reported'
        ? {
            status: 'reported',
            health: row['battery_health'],
            capacityPercent: row['battery_capacity_percent'],
            reportedAt: iso(row['battery_reported_at']),
          }
        : { status: row['battery_status'] },
    lastEntitySync,
    stale:
      !row['removed_at'] &&
      typeof lastEntitySync === 'string' &&
      Date.parse(lastEntitySync) < cutoff,
  });
}

export function deviceDetail(
  row: Record<string, unknown>,
  cutoff: number,
): DeviceDetail {
  return deviceDetailSchema.parse({
    ...deviceRow(row, cutoff),
    removedAt: iso(row['removed_at']),
    batteryReports: row['battery_reports'],
  });
}

export function deviceOrgUnitsSql(customerId: string): SqlStatement {
  return {
    text: `SELECT d.org_unit_path,count(*)::integer AS devices ${from} WHERE s.customer_id=$1 AND d.removed_at IS NULL GROUP BY d.org_unit_path ORDER BY d.org_unit_path LIMIT 10000`,
    values: [customerId],
  };
}

/**
 * One row per organization unit path, with every device count of design section 7.2 (E2).
 * The WHERE base is the grid's, so an OU scope clause covers the counts and the grid together.
 * The statement has no row limit. The API sums the groups for every section total.
 */
export function deviceFleetStatusSql(
  customerId: string,
  cutoffs: Pick<
    DeviceFleetCutoffs,
    'contact7' | 'contact28' | 'contact90' | 'today' | 'expirationLater'
  >,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere([], values);
  const add = adder(values);
  const contact7 = add(cutoffs.contact7);
  const contact28 = add(cutoffs.contact28);
  const contact90 = add(cutoffs.contact90);
  const today = add(cutoffs.today);
  const expirationLater = add(cutoffs.expirationLater);
  const population = "d.status IN ('ACTIVE','DISABLED')";
  const count = (clause: string) =>
    `count(*) FILTER (WHERE ${clause})::integer`;
  const counted = (clause: string) => count(`${population} AND (${clause})`);
  const contact7Param = `${contact7}::timestamptz`;
  const contact28Param = `${contact28}::timestamptz`;
  const contact90Param = `${contact90}::timestamptz`;
  const todayParam = `${today}::date`;
  const expirationLaterParam = `${expirationLater}::date`;
  const reported =
    "s.telemetry_failure IS NULL AND d.battery_status='reported'";
  return {
    text: `SELECT d.org_unit_path,
      count(*)::integer AS total,
      ${count("d.status='ACTIVE'")} AS active,
      ${count("d.status='DISABLED'")} AS disabled,
      ${count(population)} AS population,
      ${count("d.status='DEPROVISIONED'")} AS deprovisioned,
      ${count("d.status IS NULL OR d.status NOT IN ('ACTIVE','DISABLED','DEPROVISIONED')")} AS other_status,
      ${counted(`d.last_contact>=${contact7Param}`)} AS days_0_7,
      ${counted(`d.last_contact>=${contact28Param} AND d.last_contact<${contact7Param}`)} AS days_8_28,
      ${counted(`d.last_contact>=${contact90Param} AND d.last_contact<${contact28Param}`)} AS days_29_90,
      ${counted(`d.last_contact<${contact90Param}`)} AS over_90,
      ${counted('d.last_contact IS NULL')} AS never,
      ${counted(`d.last_contact<${contact28Param} OR d.last_contact IS NULL`)} AS no_recent_contact,
      ${counted(`${reported} AND d.battery_health='normal'`)} AS battery_normal,
      ${counted(`${reported} AND d.battery_health='replace-soon'`)} AS battery_replace_soon,
      ${counted(`${reported} AND d.battery_health='replace-now'`)} AS battery_replace_now,
      ${counted(`${batteryStatus}='no-report'`)} AS battery_no_report,
      ${counted(`${batteryStatus}='unavailable'`)} AS battery_unavailable,
      ${counted(`d.auto_update_through<${todayParam}`)} AS expired,
      ${counted(`d.auto_update_through>=${todayParam} AND d.auto_update_through<${expirationLaterParam}`)} AS within_12_months,
      ${counted(`d.auto_update_through>=${expirationLaterParam}`)} AS later,
      ${counted('d.auto_update_through IS NULL')} AS no_data
      ${from} WHERE ${where} GROUP BY d.org_unit_path`,
    values,
  };
}

export function selectionCountSql(
  customerId: string,
  selection: SelectionState,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere([], values, selection);
  return {
    text: `SELECT count(*)::integer AS selected ${from} WHERE ${where}`,
    values,
  };
}

/**
 * Every selected device in grid order, with the device ID as the tie (design section 5). The export
 * freezes this list, so the caller asks for one row above its limit and refuses the scope without a
 * second query.
 */
export function selectionOrderedIdsSql(
  customerId: string,
  selection: SelectionState,
  sort: DeviceQuery['sort'],
  limit: number,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere([], values, selection);
  values.push(limit);
  return {
    text: `SELECT d.device_id ${from} WHERE ${where} ${orderBy(sort)} LIMIT $${values.length}`,
    values,
  };
}

/**
 * Every selected device with the value and stamp of a preview. Filter and group terms skip removed
 * devices. An explicit addition keeps a removed device, so the preview can exclude it with a reason.
 */
export function selectionIdsSql(
  customerId: string,
  selection: SelectionState,
  limit = 100_001,
): SqlStatement {
  const values: unknown[] = [customerId];
  const add = adder(values);
  const all = (clauses: string[]) =>
    clauses.length ? `(${clauses.join(' AND ')})` : 'TRUE';
  const parts = [
    ...selection.terms.map((term) =>
      all(['d.removed_at IS NULL', ...predicateClauses(term, add)]),
    ),
    ...selection.groups.map((group) =>
      all([
        'd.removed_at IS NULL',
        ...predicateClauses(group.predicates, add),
        ...groupClauses(group.by, group.route, add),
      ]),
    ),
  ];
  if (selection.additions.length)
    parts.push(`d.device_id=ANY(${add(selection.additions)}::text[])`);
  const chosen = parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
  const exceptions = selection.exceptions.length
    ? ` AND NOT d.device_id=ANY(${add(selection.exceptions)}::text[])`
    : '';
  values.push(limit);
  return {
    text: `SELECT d.device_id,d.serial_number,d.org_unit_path,d.annotated_location,d.annotated_user,d.notes,d.status,d.status_observed_at,d.last_entity_sync,d.removed_at ${from} WHERE s.customer_id=$1 AND ${chosen}${exceptions} ORDER BY d.device_id LIMIT $${values.length}`,
    values,
  };
}

/** Which of the given devices the selection holds. */
export function selectedAmongSql(
  customerId: string,
  selection: SelectionState,
  ids: readonly string[],
): SqlStatement {
  const values: unknown[] = [customerId, ids];
  const where = deviceWhere([], values, selection);
  return {
    text: `SELECT d.device_id ${from} WHERE ${where} AND d.device_id=ANY($2::text[])`,
    values,
  };
}

/** Which of the given devices match a filter, inside a group when one is given. */
export function matchingAmongSql(
  customerId: string,
  predicates: readonly DevicePredicate[],
  ids: readonly string[],
  group: DeviceGrouping | null = null,
): SqlStatement {
  const values: unknown[] = [customerId, ids];
  const where = deviceWhere(predicates, values, null, group);
  return {
    text: `SELECT d.device_id ${from} WHERE ${where} AND d.device_id=ANY($2::text[])`,
    values,
  };
}

/** One grouped level: each key with its device count, plus the number of keys and devices. */
export function deviceGroupsSql(
  customerId: string,
  query: DeviceQuery,
  selection: SelectionState | null = null,
): { groups: SqlStatement; count: SqlStatement } {
  const values: unknown[] = [customerId];
  const where = deviceWhere(query.predicates, values, selection, query.group);
  const field = query.group.by[query.group.keys.length];
  const key = groupKeys[field];
  return {
    groups: {
      text: `SELECT ${key} AS key,count(*)::integer AS devices ${from} WHERE ${where} GROUP BY 1 ORDER BY ${groupOrder[field]} OFFSET $${values.length + 1} LIMIT $${values.length + 2}`,
      values: [...values, query.offset, query.limit],
    },
    count: {
      text: `SELECT count(DISTINCT ${key})::integer AS groups,count(*)::integer AS matching ${from} WHERE ${where}`,
      values: [...values],
    },
  };
}

/** The selected devices inside a filtered group. Deselecting the group excepts them. */
export function selectedInSql(
  customerId: string,
  selection: SelectionState,
  predicates: readonly DevicePredicate[],
  group: DeviceGrouping,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = deviceWhere(predicates, values, selection, group);
  return { text: `SELECT d.device_id ${from} WHERE ${where}`, values };
}

/**
 * Whether each listed group is fully selected. LibreGrid joins routes with `|`,
 * so the statement compares the joined keys instead of splitting the text.
 */
export function groupSelectionSql(
  customerId: string,
  selection: SelectionState,
  predicates: readonly DevicePredicate[],
  by: readonly DeviceGroupField[],
  routes: readonly string[],
): SqlStatement {
  const values: unknown[] = [customerId, routes];
  const where = deviceWhere(predicates, values);
  const selected = selectedClause(selection, adder(values));
  const keys = by.map((field) => groupKeys[field]).join(',');
  const route = `concat_ws('|',${keys})`;
  return {
    text: `SELECT ${route} AS route,bool_and(${selected}) AS selected ${from} WHERE ${where} GROUP BY ${keys} HAVING ${route}=ANY($2::text[])`,
    values,
  };
}
