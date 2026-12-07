/**
 * The test entity (design section 4, default D8).
 *
 * Type `item` over `cc.test_items i`, with two text columns and one text predicate. It has
 * no grouping, no scope column, no overlay, and no freshness window, so it proves the kit
 * branches that neither real entity covers. Only tests import it, which the ESLint file
 * pattern in api/eslint.config.mjs allows.
 */
import { z } from 'zod';

export const testColumns = 'i.item_id,i.name,i.label';

/** The one text predicate of the test entity. */
const testPredicateSchema = z.strictObject({
  field: z.enum(['name', 'label']),
  operator: z.enum(['equals', 'contains']),
  value: z.string().min(1).max(256),
});

/** The entry schema of the test entity. A value holds a version and a record. */
const testEntrySchema = {
  parse(value) {
    if (typeof value !== 'object' || value === null)
      throw new TypeError('An item entry is an object.');
    const { version, record } = value;
    if (!Number.isInteger(version) || version < 1)
      throw new TypeError('An item entry names a version.');
    if (typeof record !== 'object' || record === null)
      throw new TypeError('An item entry names a record.');
    return { version, record };
  },
};

/** The keys of each stream event of the test entity, sorted. The schema is strict. */
const testStreamShapes = {
  'entity-batch': ['entityType', 'ids', 'removedIds', 'type'],
  'job-finished': ['failure', 'type'],
  'full-sync': ['entityType', 'sync', 'type'],
};

/** The strict stream schema of the test entity. A key outside its event shape throws. */
const testStreamEventSchema = {
  parse(value) {
    if (typeof value !== 'object' || value === null)
      throw new TypeError('An item stream event is an object.');
    const shape = testStreamShapes[value.type];
    if (!shape) throw new TypeError('The item stream event type is invalid.');
    if (Object.keys(value).sort().join(',') !== shape.join(','))
      throw new TypeError('The item stream event keys are invalid.');
    if ('entityType' in value && !['item'].includes(value.entityType))
      throw new TypeError('The item stream event names another entity type.');
    if (
      value.type === 'entity-batch' &&
      (!Array.isArray(value.ids) || !Array.isArray(value.removedIds))
    )
      throw new TypeError('An item batch names both ID lists.');
    return value;
  },
};

export const testEntity = {
  type: 'item',
  from: 'FROM cc.test_items i',
  customerColumn: 'i.customer_id',
  idColumn: 'i.item_id',
  selectColumns: testColumns,
  predicateClauses: (predicates, add) =>
    predicates.map((predicate) => {
      const column = `i.${predicate.field}`;
      if (predicate.operator === 'contains')
        return `${column} ILIKE '%'||${add(predicate.value)}||'%'`;
      return `${column}=${add(predicate.value)}`;
    }),
  orderBy: (sort) =>
    `ORDER BY i.${sort.field} ${sort.direction === 'desc' ? 'DESC' : 'ASC'},i.item_id`,
  rowsById: {
    entryVersion: 'i.record_version',
    columns: [['i.name', 'name']],
  },
  row: (row) => ({ id: row['item_id'], name: row['name'], stale: false }),
  detail: (row) => ({ id: row['item_id'], label: row['label'] }),
  gateSql: 'SELECT customer_id,generation FROM cc.item_reader($1,$2)',
  selectionSelect: 'i.item_id',
  countAlias: 'items',
  inventory: { table: 'cc.test_sync_state', countColumn: 'item_count' },
  entry: { schema: testEntrySchema },
  freshness: () => 0,
  cacheKeyParts: (query) => [query.predicates, query.sort],
  recordIdField: 'id',
  notFound: 'item-not-found',
  storeUnavailable: 'item-store-unavailable',
  refreshLog: 'ItemRefresh',
  selection: {
    prefix: 'cc:item-selection:',
    predicate: testPredicateSchema,
    // No group terms: the test entity stores no groups and answers no group route.
    // Its rows carry no removed marker, so the removal rule of a selection refresh keeps each.
    removedColumn: 'removed_at',
  },
  readAction: 'items:read',
  stream: {
    schema: testStreamEventSchema,
    jobFinishedType: false,
    extraEvents: [],
    hiddenFailures: ['failure'],
  },
};
