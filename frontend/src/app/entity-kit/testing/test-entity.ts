import { z } from 'zod';
import type {
  EntityQueryDescriptor,
  EntityQueryParts,
  EntitySelectionSpec,
  EntitySelectionKey,
  EntitySort,
} from '../entity-descriptor';
import type { EntityPendingDatasource } from '../entity-datasource';

/**
 * The test entity (D8). It has no table, route, page, or Google reader. Kit tests use it for
 * the options that neither real entity covers. Only spec files import this module.
 */

/** One row of the test entity. */
export interface TestEntityRow {
  itemId: string;
  label: string;
  revision: number;
}

export const testEntityRowsSchema = z
  .array(
    z.strictObject({
      itemId: z.string().min(1),
      label: z.string(),
      revision: z.number().int().min(0),
    }),
  )
  .max(50);

/** The stream frames of the test entity. It adds no frame of its own. */
export const testEntityEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('entity-batch'),
    entityType: z.string().min(1),
    ids: z.array(z.string().min(1)).max(1000),
    removedIds: z.array(z.string().min(1)).max(1000),
  }),
  z.strictObject({
    type: z.literal('job-finished'),
    entityType: z.string().min(1),
    failure: z.string().nullable(),
  }),
  z.strictObject({
    type: z.literal('full-sync'),
    entityType: z.string().min(1),
    sync: z.strictObject({ status: z.string().min(1) }),
  }),
]);

export type TestEntityEvent = z.infer<typeof testEntityEventSchema>;

/** The one text predicate of the test entity. */
export interface TestEntityPredicate {
  field: 'label';
  operator: 'contains';
  value: string;
}

/** The sort field of the test entity: its one text column and its revision. */
export interface TestEntitySort extends EntitySort {
  field: 'label' | 'revision';
}

/** The selection key of the test entity's grid. */
export interface TestEntitySelectionKey extends EntitySelectionKey {
  gridId: 'items';
}

/** A selection as the test entity reports it. It has no group terms. */
export type TestEntitySelectionSpec = EntitySelectionSpec<TestEntityPredicate>;

/** The query behind the test entity's grid. */
export interface TestEntityView {
  predicates: TestEntityPredicate[];
  sort: TestEntitySort;
  selection: TestEntitySelectionKey | null;
}

/** The filters that the test entity's selection provider reads. */
export interface TestEntitySelectionContext {
  predicates: TestEntityPredicate[];
}

/** The pending view's datasource of the test entity. */
export type TestEntityPendingDatasource =
  EntityPendingDatasource<TestEntityRow>;

export const TEST_ENTITY_GRID_ID = 'items' as const;

export const testEntitySelectionSpecSchema = z.strictObject({
  terms: z.array(
    z.strictObject({
      type: z.literal('all'),
      predicates: z.array(
        z.strictObject({
          field: z.literal('label'),
          operator: z.literal('contains'),
          value: z.string(),
        }),
      ),
    }),
  ),
  added: z.number().int().min(0).optional(),
  excluded: z.number().int().min(0).optional(),
  selectedCount: z.number().int().min(0),
  expiredAt: z.string().nullable(),
});

/** The test entity types that the datasource and the selection provider read. */
interface TestQueryParts extends EntityQueryParts {
  predicate: TestEntityPredicate;
  sort: TestEntitySort;
  groupField: string;
  selectionKey: TestEntitySelectionKey;
  selectionSpec: TestEntitySelectionSpec;
  selectionContext: TestEntitySelectionContext;
  view: TestEntityView;
  column: never;
}

const defaultSort: TestEntitySort = { field: 'label', direction: 'asc' };

/** The model of one text filter, as the grid reports it. */
const textModel = z.object({
  filterType: z.literal('text'),
  type: z.literal('contains'),
  filter: z.string().nullish(),
});

/** The test entity as the browser data layer reads it. */
export const testEntityDescriptor: EntityQueryDescriptor<
  TestEntityRow,
  TestEntityEvent,
  TestQueryParts
> = {
  type: 'item',
  route: '/api/items',
  rowId: 'itemId',
  byIdsField: 'itemIds',
  byIdsLimit: 50,
  rowsSchema: testEntityRowsSchema,
  streamEventSchema: testEntityEventSchema,
  events: ['entity-batch', 'job-finished', 'full-sync'],
  bannerTitle: 'Test observation is stale',
  nouns: { one: 'item', many: 'items' },
  refreshButton: 'Refresh Items',
  sort: {
    initial: defaultSort,
    model: (model) => {
      const first = model?.[0];
      if (first && (first.colId === 'label' || first.colId === 'revision'))
        return { field: first.colId, direction: first.sort };
      return defaultSort;
    },
    pendingValue: (row, field) =>
      field === 'label' ? row.label : row.revision,
  },
  filter: {
    predicates: (model) => {
      const entries = (model ?? {}) as Record<string, unknown>;
      const keys = Object.keys(entries);
      if (keys.some((key) => key !== 'label'))
        throw new Error(`The test query has no filter for ${keys[0]}.`);
      const raw = entries['label'];
      if (raw === undefined) return [];
      const parsed = textModel.safeParse(raw);
      if (!parsed.success)
        throw new Error('The test query cannot read the label filter.');
      if (!parsed.data.filter) return [];
      return [
        { field: 'label', operator: 'contains', value: parsed.data.filter },
      ];
    },
    model: (predicates) => ({
      label: {
        filterType: 'text',
        type: 'contains',
        filter: predicates[0]?.value ?? '',
      },
    }),
    chip: (predicate) => `Label contains: ${predicate.value}`,
  },
  view: ({ predicates, sort, selection }) => ({
    predicates,
    sort,
    selection,
  }),
  selection: {
    gridId: TEST_ENTITY_GRID_ID,
    tabKey: 'cc.items.selection-tab',
    key: (params) => ({
      gridId: TEST_ENTITY_GRID_ID,
      tabId: params.tabId,
    }),
    spec: (value) => {
      const result = testEntitySelectionSpecSchema.safeParse(value);
      return result.success ? result.data : null;
    },
    empty: (at) => ({
      terms: [],
      added: 0,
      excluded: 0,
      selectedCount: 0,
      expiredAt: at,
    }),
    unavailableText: 'The item selection is unavailable.',
    fence: false,
    pending: { batches: true, resolve: false },
    terms: (spec) => spec.terms,
    contextPredicates: (context) => context.predicates,
    contextColumns: () => [],
  },
};
