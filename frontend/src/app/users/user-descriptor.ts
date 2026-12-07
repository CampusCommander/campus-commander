import {
  USER_BY_IDS_LIMIT,
  userRowSchema,
  userSelectionKeySchema,
  userSelectionSpecSchema,
  userStreamEventSchema,
  type UserPage,
  type UserPredicate,
  type UserQuery,
  type UserRow,
  type UserSelectionKey,
  type UserSelectionSpec,
  type UserStreamEvent,
} from '@campus/application-contracts';
import type { FilterModel } from 'ag-grid-community';
import { z } from 'zod';
import type {
  EntityQueryDescriptor,
  EntityQueryParts,
} from '../entity-kit/entity-descriptor';
import type {
  EntityPendingDatasource,
  EntityPendingSelection,
} from '../entity-kit/entity-datasource';
import {
  USER_FIELDS,
  chipLabel,
  type UserAttributeColumn,
} from './user-fields';
import {
  EmptySetFilterError,
  filterModelFromPredicates,
  gridExpresses,
  mergeGridPredicates,
  predicatesFromFilterModel,
} from './user-filter-model';

/** The sort of the user query. */
export type UserSort = UserQuery['sort'];

/** The query behind the grid. */
export interface UserView {
  predicates: UserPredicate[];
  sort: UserSort;
  selection: UserSelectionKey | null;
}

/** Reads one page of the user query. */
export type UserLoader = (
  offset: number,
  limit: number,
  view: UserView,
) => Promise<UserPage | null>;

/** The pending view's datasource. */
export type UserPendingDatasource = EntityPendingDatasource<UserRow>;

/** The selection of the tab, so Show All Selected narrows the pending rows (R1-A). */
export type UserPendingSelection = EntityPendingSelection<UserSelectionKey>;

export const USER_GRID_ID = 'users' as const;

/** The filters and attribute columns that the selection provider reads. */
export interface UserSelectionContext {
  predicates: UserPredicate[];
  attributes: readonly UserAttributeColumn[];
}

/** The user types that the datasource and the selection provider read. */
interface UserQueryParts extends EntityQueryParts {
  predicate: UserPredicate;
  sort: UserSort;
  groupField: string;
  selectionKey: UserSelectionKey;
  selectionSpec: UserSelectionSpec;
  selectionContext: UserSelectionContext;
  view: UserView;
  column: UserAttributeColumn;
}

const defaultSort: UserSort = { field: 'fullName', direction: 'asc' };

/** The sort value of one static field, or null. A null sorts last in both directions. */
function pendingSortValue(
  row: UserRow,
  field: UserSort['field'],
): string | null {
  switch (field) {
    case 'fullName':
      return row.fullName;
    case 'primaryEmail':
      return row.primaryEmail;
    case 'orgUnitPath':
      return row.orgUnitPath;
    case 'status':
      return row.archived ? 'archived' : row.suspended ? 'suspended' : 'active';
    case 'lastLoginTime':
      return row.lastLoginTime;
    case 'creationTime':
      return row.creationTime;
    case 'department':
      return row.department;
    case 'title':
      return row.title;
  }
}

/** The browser descriptor of the user entity (design section 4). */
export const userDescriptor: EntityQueryDescriptor<
  UserRow,
  UserStreamEvent,
  UserQueryParts
> = {
  type: 'user',
  route: '/api/users',
  rowId: 'userId',
  byIdsField: 'userIds',
  byIdsLimit: USER_BY_IDS_LIMIT,
  rowsSchema: z.array(userRowSchema),
  streamEventSchema: userStreamEventSchema,
  events: ['entity-batch', 'job-finished', 'full-sync', 'schema-change'],
  bannerTitle: 'Directory observation is stale',
  nouns: { one: 'user', many: 'users' },
  refreshButton: 'Refresh Users',
  rowVersion: (row) => row.recordVersion,
  sort: {
    initial: defaultSort,
    model: (model) => {
      const first = model?.[0];
      const field = USER_FIELDS.find(
        (candidate) => candidate.id === first?.colId,
      ) as { id: UserSort['field'] } | undefined;
      return field && first
        ? { field: field.id, direction: first.sort }
        : defaultSort;
    },
    pendingValue: pendingSortValue,
  },
  filter: {
    predicates: (model, columns) =>
      predicatesFromFilterModel(model as FilterModel | null, columns),
    model: (predicates, columns) =>
      filterModelFromPredicates(predicates, columns),
    chip: (predicate, columns) => chipLabel(predicate, columns),
    emptySet: (error) => error instanceof EmptySetFilterError,
    keep: (modeled, kept) => mergeGridPredicates(modeled, kept),
    unshown: (predicates) =>
      predicates.filter((predicate) => !gridExpresses(predicate)),
    ignoreOpError: () => true,
  },
  view: ({ predicates, sort, selection }) => ({
    predicates,
    sort,
    selection,
  }),
  selection: {
    gridId: USER_GRID_ID,
    tabKey: 'cc.users.selection-tab',
    key: (params) => userSelectionKeySchema.parse(params),
    spec: (value) => {
      const result = userSelectionSpecSchema.safeParse(value);
      return result.success ? result.data : null;
    },
    empty: (at) => ({
      terms: [],
      added: 0,
      excluded: 0,
      selectedCount: 0,
      expiredAt: at,
    }),
    unavailableText: 'The user selection is unavailable.',
    fence: true,
    pending: { batches: false, resolve: true },
    terms: (spec) => spec.terms,
    contextPredicates: (context) => context.predicates,
    contextColumns: (context) => context.attributes,
  },
};
