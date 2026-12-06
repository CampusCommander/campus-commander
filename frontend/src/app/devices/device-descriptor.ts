import {
  DEVICE_BY_IDS_LIMIT,
  deviceGroupFieldSchema,
  deviceRowsSchema,
  deviceSelectionKeySchema,
  deviceSelectionSpecSchema,
  deviceStreamEventSchema,
  type DeviceGroupField,
  type DeviceGroupPage,
  type DeviceGrouping,
  type DevicePage,
  type DevicePredicate,
  type DeviceQuery,
  type DeviceRow,
  type DeviceSelectionKey,
  type DeviceSelectionSpec,
  type DeviceStreamEvent,
} from '@campus/application-contracts';
import type { FilterModel } from 'ag-grid-community';
import type {
  EntityQueryDescriptor,
  EntityQueryParts,
} from '../entity-kit/entity-descriptor';
import type { EntityPendingDatasource } from '../entity-kit/entity-datasource';
import {
  DEVICE_FIELDS,
  chipLabel,
  groupLabel,
  type DeviceSortField,
} from './device-fields';
import {
  filterModelFromPredicates,
  predicatesFromFilterModel,
} from './device-filter-model';

/** The sort of the device query. */
export type DeviceSort = DeviceQuery['sort'];

/** The query behind the grid. Next device follows the same query. */
export interface DeviceView {
  predicates: DevicePredicate[];
  sort: DeviceSort;
  selection: DeviceSelectionKey | null;
  /** Grouped fields and the keys of the open group. Absent while the grid is flat. */
  group?: DeviceGrouping;
}

/** Reads one page of the device query. */
export type DeviceLoader = (
  offset: number,
  limit: number,
  view: DeviceView,
) => Promise<DevicePage | null>;

/** LibreGrid loads an open group in one request, so each request lists at most this many groups or devices. */
export const GROUP_LIMIT = 1000;

/** Reads one grouped level of the device query. */
export type DeviceGroupLoader = (
  view: DeviceView,
) => Promise<DeviceGroupPage | null>;

/** Reads the pending view's rows: the device IDs of the grid draft. */
export type DevicePendingLoader = (
  ids: readonly string[],
) => Promise<DeviceRow[] | null>;

/** The pending view's datasource. */
export type DevicePendingDatasource = EntityPendingDatasource<DeviceRow>;

export const DEVICE_GRID_ID = 'devices' as const;

/** The filters and grouped fields that the selection provider reads. */
export interface DeviceSelectionContext {
  predicates: DevicePredicate[];
  by: DeviceGroupField[];
}

/** The device types that the datasource and the selection provider read. */
interface DeviceQueryParts extends EntityQueryParts {
  predicate: DevicePredicate;
  sort: DeviceSort;
  groupField: DeviceGroupField;
  group: DeviceGrouping;
  selectionKey: DeviceSelectionKey;
  selectionSpec: DeviceSelectionSpec;
  selectionContext: DeviceSelectionContext;
  view: DeviceView;
  column: never;
}

const defaultSort: DeviceSort = { field: 'serialNumber', direction: 'asc' };

/** The battery classes in the order of the device query (`device-query.ts`). */
const batteryOrder: Readonly<Record<string, number>> = {
  'replace-now': 0,
  'replace-soon': 1,
  normal: 2,
  'no-report': 3,
  unavailable: 4,
};

/** The value that the device query orders by, or null for a missing value. */
function pendingSortValue(
  row: DeviceRow,
  field: DeviceSortField,
): string | number | null {
  switch (field) {
    case 'serialNumber':
      return row.serialNumber;
    case 'model':
      return row.model;
    case 'assetTag':
      return row.assetTag;
    case 'orgUnitPath':
      return row.orgUnitPath;
    case 'status':
      return row.status;
    case 'lastContact':
      return row.lastContact;
    case 'autoUpdateThrough':
      return row.autoUpdateThrough ?? null;
    case 'annotatedLocation':
      return row.annotatedLocation;
    case 'annotatedUser':
      return row.annotatedUser;
    case 'notes':
      return row.notes;
    case 'battery':
      return row.battery.status === 'reported'
        ? (batteryOrder[row.battery.health] ?? 2)
        : (batteryOrder[row.battery.status] ?? 4);
  }
}

/** The browser descriptor of the device entity (design section 4). */
export const deviceDescriptor: EntityQueryDescriptor<
  DeviceRow,
  DeviceStreamEvent,
  DeviceQueryParts
> = {
  type: 'device',
  route: '/api/devices',
  rowId: 'deviceId',
  byIdsField: 'deviceIds',
  byIdsLimit: DEVICE_BY_IDS_LIMIT,
  rowsSchema: deviceRowsSchema,
  streamEventSchema: deviceStreamEventSchema,
  events: ['entity-batch', 'job-finished', 'full-sync'],
  bannerTitle: 'Inventory observation is stale',
  nouns: { one: 'device', many: 'devices' },
  refreshButton: 'Refresh Devices',
  rowPatch: true,
  sort: {
    initial: defaultSort,
    model: (model) => {
      const first = model?.[0];
      const field = DEVICE_FIELDS.find(
        (candidate) => candidate.id === first?.colId,
      );
      return field && first
        ? { field: field.id, direction: first.sort }
        : defaultSort;
    },
    pendingValue: pendingSortValue,
  },
  filter: {
    predicates: (model) =>
      predicatesFromFilterModel(model as FilterModel | null),
    model: (predicates) => filterModelFromPredicates(predicates),
    chip: (predicate) => chipLabel(predicate),
  },
  grouping: {
    field: (columnId) => deviceGroupFieldSchema.parse(columnId),
    limit: GROUP_LIMIT,
    label: (field, key) => groupLabel(field, key),
  },
  view: ({ predicates, sort, selection, group }) => ({
    predicates,
    sort,
    selection,
    ...(group ? { group } : {}),
  }),
  selection: {
    gridId: DEVICE_GRID_ID,
    tabKey: 'cc.devices.selection-tab',
    key: (params) => deviceSelectionKeySchema.parse(params),
    spec: (value) => deviceSelectionSpecSchema.parse(value),
    empty: (at) => ({
      terms: [],
      groups: [],
      added: 0,
      excluded: 0,
      selectedCount: 0,
      expiredAt: at,
    }),
    unavailableText: 'The device selection is unavailable.',
    fence: false,
    pending: { batches: true, resolve: false },
    terms: (spec) => spec.terms,
    groups: (spec) => spec.groups,
    contextPredicates: (context) => context.predicates,
    contextColumns: () => [],
    contextGroups: (context) => context.by,
  },
};
