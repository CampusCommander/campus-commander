/**
 * The device entity: its columns, its predicates, its sort, its groups, and its rows.
 * Its statements come from the entity kit (design section 5, ruling EC3).
 */
import {
  deviceDetailSchema,
  deviceGroupScopeSchema,
  devicePredicateSchema,
  deviceRowSchema,
  deviceStreamEventSchema,
  entityEntrySchema,
  freshnessCutoff,
  isStale,
  type DeviceDetail,
  type DeviceFleetCutoffs,
  type DevicePredicate,
  type DeviceQuery,
  type DeviceRecord,
  type DeviceRow,
} from '@campus/application-contracts';
import type { Add, EntityDescriptor } from '../entity-kit/entity-descriptor';
import type { ReadScope } from '../entity-kit/entity-scope';
import {
  adder,
  entityWhere,
  escapeLike,
  type SqlStatement,
} from '../entity-kit/entity-sql';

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
const groupKeys: Record<string, string> = {
  orgUnitPath: 'd.org_unit_path',
  model: "coalesce(d.model,'')",
  battery:
    "CASE WHEN s.telemetry_failure IS NOT NULL THEN 'unavailable' WHEN d.battery_status='reported' THEN d.battery_health ELSE d.battery_status END",
};
const groupOrder: Record<string, string> = {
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
  by: readonly string[],
  keys: readonly string[],
  add: Add,
): string[] {
  return keys.map((key, level) => `${groupKeys[by[level]]}=${add(key)}`);
}

/** The grid order: the sort column with nulls last, then the device ID in the same direction. */
function orderBy(sort: DeviceQuery['sort']): string {
  const order = sort.field === 'battery' ? batteryOrder : columns[sort.field];
  const direction = sort.direction === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${order} ${direction} NULLS LAST,d.device_id ${direction}`;
}

export const deviceDescriptor: EntityDescriptor<
  DevicePredicate,
  DeviceQuery['sort'],
  DeviceRow,
  DeviceDetail
> = {
  type: 'device',
  from,
  customerColumn: 's.customer_id',
  idColumn: 'd.device_id',
  selectColumns: deviceColumns,
  predicateClauses,
  orderBy,
  grouping: { keys: groupKeys, order: groupOrder, clauses: groupClauses },
  scopeColumn: 'd.org_unit_path',
  rowsById: {
    entryVersion: 'd.record_version+COALESCE(s.telemetry_version,1)',
    columns: [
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
    ],
    extraSelect:
      "to_char(d.auto_update_through,'YYYY-MM-DD') AS auto_update_through",
  },
  row: deviceRow,
  detail: deviceDetail,
  gateSql:
    "SELECT r.customer_id,r.generation,r.coverage,r.scope_revision,r.covers_domain FROM cc.entity_read_scope($1,$2,'device') r",
  selectionSelect:
    'd.device_id,d.serial_number,d.org_unit_path,d.annotated_location,d.annotated_user,d.notes,d.status,d.status_observed_at,d.last_entity_sync,d.removed_at',
  detailColumns:
    "CASE WHEN s.telemetry_failure IS NOT NULL THEN '[]'::jsonb ELSE d.battery_reports END AS battery_reports,d.removed_at",
  countAlias: 'devices',
  inventory: { table: 'cc.device_sync_state', countColumn: 'device_count' },
  entry: {
    schema: entityEntrySchema,
    overlay: (entry, row, now) => {
      const record = entry.record as DeviceRecord;
      // A cached record cannot hold the support date, so the row supplies it (FS2).
      const supportDate = row['auto_update_through'];
      return {
        ...record,
        ...(typeof supportDate === 'string'
          ? { autoUpdateThrough: supportDate }
          : {}),
        stale: isStale('device', record.lastEntitySync, now),
      };
    },
  },
  freshness: (now) => freshnessCutoff('device', now).getTime(),
  cacheKeyParts: (query) => [query.predicates, query.sort, query.group],
  recordIdField: 'deviceId',
  notFound: 'device-not-found',
  storeUnavailable: 'device-store-unavailable',
  refreshLog: 'DeviceRefresh',
  selection: {
    prefix: 'cc:device-selection:',
    predicate: devicePredicateSchema,
    group: deviceGroupScopeSchema,
    removedColumn: 'removed_at',
  },
  readAction: 'devices:read',
  stream: {
    schema: deviceStreamEventSchema,
    jobFinishedType: false,
    extraEvents: [],
    hiddenFailures: ['failure', 'telemetryFailure'],
  },
};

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

/**
 * One row per organization unit path, with every device count of design section 7.2 (E2).
 * The WHERE base is the grid's, so an OU scope clause covers the counts and the grid together.
 * The statement has no row limit. The API sums the groups for every section total.
 */
export function deviceFleetStatusSql(
  scope: ReadScope,
  customerId: string,
  cutoffs: Pick<
    DeviceFleetCutoffs,
    'contact7' | 'contact28' | 'contact90' | 'today' | 'expirationLater'
  >,
): SqlStatement {
  const values: unknown[] = [customerId];
  const where = entityWhere(deviceDescriptor, scope, [], values);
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
