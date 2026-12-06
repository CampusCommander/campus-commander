/**
 * The test entity (design section 4, default D8).
 *
 * Type `item` over `cc.test_items i`, with two text columns and one text predicate. It has
 * no grouping, no scope column, no overlay, and no extra stream event. Only tests import it,
 * which the ESLint file pattern in api/eslint.config.mjs allows.
 */

export const testColumns = 'i.item_id,i.name,i.label';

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
  row: (row) => ({ id: row['item_id'], name: row['name'] }),
  detail: (row) => ({ id: row['item_id'], label: row['label'] }),
  gateSql: 'SELECT customer_id,generation FROM cc.item_reader($1,$2)',
  selectionSelect: 'i.item_id',
  countAlias: 'items',
};
