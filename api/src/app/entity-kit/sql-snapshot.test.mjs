/**
 * The SQL text snapshot (design section 9.1, default D7).
 *
 * Every exported statement builder of the two slice query files runs with fixed literal
 * inputs. Each entry holds the statement text and the value list. The first commit of the
 * card records the output of the builders at that commit. Later commits call the kit
 * builders with FULL_ACCESS, and this file may change its calls. The snapshot never changes.
 *
 * The supplemental JSON holds the two base inputs that the first commit omitted. A second
 * test builds them through the kit and asserts the same text and value lists.
 *
 * No builder reads the clock. Every cutoff is a fixed literal.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  deviceGroupQuerySchema,
  deviceQuerySchema,
  userQuerySchema,
} from '@campus/application-contracts';
import {
  deviceDescriptor,
  deviceFleetStatusSql,
} from '../devices/device-query.ts';
import {
  selectionTargetsSql,
  userDescriptor,
  userFleetStatusSql,
} from '../users/user-query.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import {
  entityDetailSql,
  entityGroupSelectionSql,
  entityGroupsSql,
  entityIdsSql,
  entityMatchingAmongSql,
  entityOrgUnitsSql,
  entityPageSql,
  entityRefreshingSql,
  entityRowsByIdSql,
  entitySelectedAmongSql,
  entitySelectedInSql,
  entitySelectionCountSql,
  entitySelectionIdsSql,
  entitySelectionOrderedIdsSql,
  entityStaleCountSql,
  entityStaleIdsSql,
} from './entity-sql.ts';

/** The slice builders under their call shapes at the first commit of the card. */
const device = {
  page: (customerId, query, selection) =>
    entityPageSql(deviceDescriptor, FULL_ACCESS, customerId, query, selection),
  staleIds: (customerId, query, selection, cutoff) =>
    entityStaleIdsSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      query,
      selection,
      cutoff,
    ),
  ids: (customerId, query, limit) =>
    entityIdsSql(deviceDescriptor, FULL_ACCESS, customerId, query, limit),
  rowsById: (customerId, entries) =>
    entityRowsByIdSql(deviceDescriptor, FULL_ACCESS, customerId, entries),
  staleCount: (customerId, query, selection, cutoff) =>
    entityStaleCountSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      query,
      selection,
      cutoff,
    ),
  refreshing: (customerId) =>
    entityRefreshingSql(deviceDescriptor, FULL_ACCESS, customerId),
  detail: (customerId, id) =>
    entityDetailSql(deviceDescriptor, FULL_ACCESS, customerId, id),
  orgUnits: (customerId) =>
    entityOrgUnitsSql(deviceDescriptor, FULL_ACCESS, customerId),
  fleetStatus: (customerId, cutoffs) =>
    deviceFleetStatusSql(FULL_ACCESS, customerId, cutoffs),
  selectionCount: (customerId, selection) =>
    entitySelectionCountSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
    ),
  selectionOrderedIds: (customerId, selection, sort, limit) =>
    entitySelectionOrderedIdsSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      sort,
      limit,
    ),
  selectionIds: (customerId, selection, limit) =>
    entitySelectionIdsSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      limit,
    ),
  selectedAmong: (customerId, selection, ids) =>
    entitySelectedAmongSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      ids,
    ),
  matchingAmong: (customerId, predicates, ids, group) =>
    entityMatchingAmongSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      predicates,
      ids,
      group,
    ),
  groups: (customerId, query, selection) =>
    entityGroupsSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      query,
      selection,
    ),
  selectedIn: (customerId, selection, predicates, group) =>
    entitySelectedInSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      predicates,
      group,
    ),
  groupSelection: (customerId, selection, predicates, by, routes) =>
    entityGroupSelectionSql(
      deviceDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      predicates,
      by,
      routes,
    ),
};

const FULL_SESSION = {
  principalId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  assetCoverage: [
    { action: 'users:write', coverage: 'all' },
    { action: 'users:bulk-actions', coverage: 'all' },
  ],
};

const user = {
  page: (customerId, query, selection) =>
    entityPageSql(userDescriptor, FULL_ACCESS, customerId, query, selection),
  staleIds: (customerId, query, selection, cutoff) =>
    entityStaleIdsSql(
      userDescriptor,
      FULL_ACCESS,
      customerId,
      query,
      selection,
      cutoff,
    ),
  ids: (customerId, query, limit) =>
    entityIdsSql(userDescriptor, FULL_ACCESS, customerId, query, limit),
  rowsById: (customerId, entries) =>
    entityRowsByIdSql(userDescriptor, FULL_ACCESS, customerId, entries),
  staleCount: (customerId, query, selection, cutoff) =>
    entityStaleCountSql(
      userDescriptor,
      FULL_ACCESS,
      customerId,
      query,
      selection,
      cutoff,
    ),
  refreshing: (customerId) =>
    entityRefreshingSql(userDescriptor, FULL_ACCESS, customerId),
  detail: (customerId, id) =>
    entityDetailSql(userDescriptor, FULL_ACCESS, customerId, id),
  orgUnits: (customerId) =>
    entityOrgUnitsSql(userDescriptor, FULL_ACCESS, customerId),
  fleetStatus: (customerId) => userFleetStatusSql(FULL_ACCESS, customerId),
  selectionCount: (customerId, selection) =>
    entitySelectionCountSql(userDescriptor, FULL_ACCESS, customerId, selection),
  selectionIds: (customerId, selection, limit) =>
    entitySelectionIdsSql(
      userDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      limit,
    ),
  selectionTargets: (customerId, selection, limit = 100_001) =>
    selectionTargetsSql(
      FULL_ACCESS,
      customerId,
      selection,
      limit,
      FULL_SESSION,
    ),
  selectedAmong: (customerId, selection, ids) =>
    entitySelectedAmongSql(
      userDescriptor,
      FULL_ACCESS,
      customerId,
      selection,
      ids,
    ),
  matchingAmong: (customerId, predicates, ids) =>
    entityMatchingAmongSql(
      userDescriptor,
      FULL_ACCESS,
      customerId,
      predicates,
      ids,
    ),
};

const customer = 'C0123456';
const hostile = "x'; DROP TABLE cc.devices; --";
const hostileUser = "x'; DROP TABLE cc.users; --";
const deviceCutoff = new Date('2026-10-05T12:00:00.000Z');
const userCutoff = new Date('2026-11-16T00:00:00.000Z');
const deviceCutoffs = {
  contact7: '2026-11-29T12:00:00.000Z',
  contact28: '2026-10-08T12:00:00.000Z',
  contact90: '2026-08-07T12:00:00.000Z',
  today: '2026-12-06',
  expirationLater: '2027-12-06',
};

const hs04 = [{ field: 'assetTag', operator: 'startsWith', value: 'HS-04' }];
const deviceSelection = {
  terms: [hs04],
  groups: [],
  additions: ['d9'],
  exceptions: ['d1'],
};
const deviceEmptySelection = {
  terms: [],
  groups: [],
  additions: [],
  exceptions: [],
};
const deviceTermEmptySelection = { ...deviceEmptySelection, terms: [[]] };
const deviceGroupSelection = {
  terms: [],
  groups: [{ predicates: hs04, by: ['battery'], route: ['replace-soon'] }],
  additions: [],
  exceptions: [],
};

const userSelection = {
  terms: [[{ field: 'status', operator: 'is', values: ['active'] }]],
  additions: ['u2'],
  exceptions: ['u3'],
};
const userEmptySelection = { terms: [], additions: [], exceptions: [] };
const userAdditionSelection = {
  terms: [],
  additions: ['u1'],
  exceptions: [],
};

/** One page query per input that the device twin unit test exercises. */
const devicePageInputs = {
  default: {},
  'asset-tag-prefix': {
    predicates: [
      { field: 'assetTag', operator: 'startsWith', value: 'HS_04%' },
    ],
  },
  contains: {
    predicates: [{ field: 'notes', operator: 'contains', value: 'a_b' }],
  },
  hostile: {
    predicates: [
      { field: 'serialNumber', operator: 'equals', value: hostile },
      { field: 'orgUnitPath', operator: 'in', values: [`/${hostile}`] },
    ],
  },
  'org-unit': {
    predicates: [
      { field: 'orgUnitPath', operator: 'in', values: ['/School A', '/'] },
    ],
  },
  'org-unit-empty': {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: [] }],
  },
  'battery-empty': {
    predicates: [{ field: 'battery', operator: 'is', values: [] }],
  },
  'battery-mixed': {
    predicates: [
      {
        field: 'battery',
        operator: 'is',
        values: ['replace-soon', 'no-report'],
      },
    ],
  },
  'telemetry-unavailable': {
    predicates: [
      {
        field: 'battery',
        operator: 'is',
        values: ['replace-soon', 'unavailable'],
      },
    ],
  },
  'text-empty': { predicates: [{ field: 'assetTag', operator: 'isEmpty' }] },
  'last-contact-before': {
    predicates: [
      {
        field: 'lastContact',
        operator: 'before',
        value: '2026-10-01T00:00:00Z',
      },
    ],
  },
  'last-contact-between': {
    predicates: [
      {
        field: 'lastContact',
        operator: 'between',
        after: '2026-11-02T05:00:00.000Z',
        before: '2026-11-09T05:00:00.000Z',
      },
    ],
  },
  'last-contact-empty': {
    predicates: [{ field: 'lastContact', operator: 'isEmpty' }],
  },
  'last-contact-before-or-empty': {
    predicates: [
      {
        field: 'lastContact',
        operator: 'beforeOrEmpty',
        value: '2026-11-02T05:00:00.000Z',
      },
    ],
  },
  'auto-update-before': {
    predicates: [
      { field: 'autoUpdateThrough', operator: 'before', value: '2026-11-30' },
    ],
  },
  'auto-update-after': {
    predicates: [
      { field: 'autoUpdateThrough', operator: 'after', value: '2028-02-29' },
    ],
  },
  'auto-update-between': {
    predicates: [
      {
        field: 'autoUpdateThrough',
        operator: 'between',
        after: '2026-11-30',
        before: '2028-02-29',
      },
    ],
  },
  'auto-update-empty': {
    predicates: [{ field: 'autoUpdateThrough', operator: 'isEmpty' }],
  },
  'annotated-user': {
    predicates: [
      { field: 'annotatedUser', operator: 'contains', value: 'avery' },
    ],
    sort: { field: 'annotatedUser', direction: 'desc' },
  },
  status: {
    predicates: [{ field: 'status', operator: 'is', values: ['DISABLED'] }],
  },
  paging: {
    sort: { field: 'status', direction: 'desc' },
    offset: 200,
    limit: 250,
  },
  'group-battery-model': {
    group: { by: ['battery', 'model'], keys: ['replace-soon', ''] },
  },
  'group-model': { group: { by: ['model'], keys: ['Lenovo 100e'] } },
};

/** One page query per input that the user twin unit test exercises. */
const userPageInputs = {
  default: {},
  paging: {
    sort: { field: 'status', direction: 'desc' },
    offset: 200,
    limit: 250,
  },
  'escape-like': {
    predicates: [{ field: 'fullName', operator: 'contains', value: 'a_b' }],
  },
  hostile: {
    predicates: [
      { field: 'primaryEmail', operator: 'equals', value: hostileUser },
      { field: 'orgUnitPath', operator: 'in', values: [`/${hostileUser}`] },
      {
        field: 'attribute',
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        operator: 'contains',
        value: hostileUser,
      },
    ],
  },
  'text-contains': {
    predicates: [{ field: 'department', operator: 'contains', value: 'Math' }],
  },
  'text-starts-with': {
    predicates: [{ field: 'title', operator: 'startsWith', value: 'Coun' }],
  },
  'text-equals': {
    predicates: [
      { field: 'primaryEmail', operator: 'equals', value: 'a@example.org' },
    ],
  },
  'text-empty': { predicates: [{ field: 'title', operator: 'isEmpty' }] },
  'alias-contains': {
    predicates: [{ field: 'aliases', operator: 'contains', value: 'avery' }],
  },
  'alias-equals': {
    predicates: [
      { field: 'aliases', operator: 'equals', value: 'a@example.org' },
    ],
  },
  'alias-empty': { predicates: [{ field: 'aliases', operator: 'isEmpty' }] },
  'org-unit': {
    predicates: [
      { field: 'orgUnitPath', operator: 'in', values: ['/Students', '/'] },
    ],
  },
  status: {
    predicates: [
      { field: 'status', operator: 'is', values: ['active', 'archived'] },
    ],
  },
  'two-step': {
    predicates: [
      { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
    ],
  },
  'admin-role': {
    predicates: [
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
    ],
  },
  'last-login-before': {
    predicates: [
      {
        field: 'lastLoginTime',
        operator: 'before',
        value: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
  'creation-after': {
    predicates: [
      {
        field: 'creationTime',
        operator: 'after',
        value: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
  'attribute-contains': {
    predicates: [
      {
        field: 'attribute',
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        operator: 'contains',
        value: 'B12',
      },
    ],
  },
  'attribute-number-range': {
    predicates: [
      {
        field: 'attribute',
        schemaName: 'StudentInfo',
        fieldName: 'GradeLevel',
        operator: 'numberRange',
        from: 6,
        to: 8,
      },
    ],
  },
  'attribute-date-range': {
    predicates: [
      {
        field: 'attribute',
        schemaName: 'StaffInfo',
        fieldName: 'HireDate',
        operator: 'dateRange',
        from: '2024-01-01',
        to: '2024-12-31',
      },
    ],
  },
  'attribute-is': {
    predicates: [
      {
        field: 'attribute',
        schemaName: 'DeviceProgram',
        fieldName: 'TakeHomeApproved',
        operator: 'is',
        value: false,
      },
    ],
  },
  'attribute-has-value': {
    predicates: [
      {
        field: 'attribute',
        schemaName: 'StudentInfo',
        fieldName: 'Programs',
        operator: 'hasValue',
      },
    ],
  },
};

const deviceSortFields = [
  'serialNumber',
  'model',
  'assetTag',
  'orgUnitPath',
  'status',
  'battery',
  'lastContact',
  'annotatedLocation',
  'annotatedUser',
  'notes',
  'autoUpdateThrough',
];
const userSortFields = [
  'fullName',
  'primaryEmail',
  'orgUnitPath',
  'status',
  'lastLoginTime',
  'creationTime',
  'department',
  'title',
];

/** The grouped queries: each field at depth one, then each deeper level. */
const deviceGroupInputs = {
  'by-org-unit': { group: { by: ['orgUnitPath'], keys: [] } },
  'by-model': { group: { by: ['model'], keys: [] } },
  'by-battery': { group: { by: ['battery'], keys: [] } },
  'depth-2': {
    predicates: [{ field: 'notes', operator: 'isEmpty' }],
    group: { by: ['orgUnitPath', 'model'], keys: ['/School A'] },
    limit: 1000,
  },
  'depth-3': {
    group: {
      by: ['battery', 'model', 'orgUnitPath'],
      keys: ['replace-soon', ''],
    },
  },
};

/** Every statement of the snapshot, under a stable key. */
function statements() {
  /** @type {Record<string, { text: string, values: unknown[] }>} */
  const entries = {};
  const put = (key, statement) => {
    entries[key] = { text: statement.text, values: statement.values };
  };
  const putPage = (key, built) => {
    put(`${key}.rows`, built.rows);
    put(`${key}.count`, built.count);
  };

  const deviceQuery = (value) => deviceQuerySchema.parse(value);
  const deviceGroupQuery = (value) => deviceGroupQuerySchema.parse(value);
  const userQuery = (value) => userQuerySchema.parse(value);

  for (const [key, value] of Object.entries(devicePageInputs))
    putPage(`device.page.${key}`, device.page(customer, deviceQuery(value)));
  putPage(
    'device.page.selection',
    device.page(
      customer,
      deviceQuery({
        predicates: [{ field: 'model', operator: 'contains', value: 'Lenovo' }],
      }),
      deviceSelection,
    ),
  );
  for (const field of deviceSortFields)
    for (const direction of ['asc', 'desc'])
      putPage(
        `device.page.sort.${field}.${direction}`,
        device.page(customer, deviceQuery({ sort: { field, direction } })),
      );

  put(
    'device.stale-ids',
    device.staleIds(
      customer,
      deviceQuery({ predicates: hs04, offset: 300, limit: 100 }),
      null,
      deviceCutoff,
    ),
  );
  put(
    'device.stale-ids.selection',
    device.staleIds(customer, deviceQuery({}), deviceSelection, deviceCutoff),
  );
  put(
    'device.ids',
    device.ids(
      customer,
      deviceQuery({
        predicates: hs04,
        sort: { field: 'battery', direction: 'desc' },
        offset: 300,
        limit: 100,
      }),
      100000,
    ),
  );
  put(
    'device.ids.group',
    device.ids(
      customer,
      deviceQuery({ group: { by: ['model'], keys: ['Lenovo 100e'] } }),
      10,
    ),
  );
  put(
    'device.rows-by-id',
    device.rowsById(customer, [
      { id: 'd2', version: null },
      { id: 'd1', version: 9 },
    ]),
  );
  put(
    'device.stale-count',
    device.staleCount(
      customer,
      deviceQuery({ predicates: hs04, offset: 300 }),
      null,
      deviceCutoff,
    ),
  );
  put('device.refreshing', device.refreshing(customer));
  put('device.detail', device.detail(customer, 'd1'));
  put('device.org-units', device.orgUnits(customer));
  put('device.fleet-status', device.fleetStatus(customer, deviceCutoffs));
  put(
    'device.selection-count',
    device.selectionCount(customer, deviceSelection),
  );
  put(
    'device.selection-count.empty',
    device.selectionCount(customer, deviceEmptySelection),
  );
  put(
    'device.selection-count.term-empty',
    device.selectionCount(customer, deviceTermEmptySelection),
  );
  put(
    'device.selection-count.group',
    device.selectionCount(customer, deviceGroupSelection),
  );
  put(
    'device.selection-ordered-ids',
    device.selectionOrderedIds(
      customer,
      deviceSelection,
      { field: 'serialNumber', direction: 'asc' },
      100001,
    ),
  );
  put('device.selection-ids', device.selectionIds(customer, deviceSelection));
  put(
    'device.selection-ids.additions',
    device.selectionIds(customer, {
      terms: [],
      groups: [],
      additions: ['d9'],
      exceptions: [],
    }),
  );
  put(
    'device.selection-ids.empty',
    device.selectionIds(customer, deviceEmptySelection),
  );
  put(
    'device.selection-ids.group',
    device.selectionIds(customer, deviceGroupSelection),
  );
  put(
    'device.selected-among',
    device.selectedAmong(customer, deviceSelection, ['d1', 'd2']),
  );
  put(
    'device.matching-among',
    device.matchingAmong(
      customer,
      [{ field: 'model', operator: 'contains', value: 'Lenovo' }],
      ['d1'],
    ),
  );
  put(
    'device.matching-among.group',
    device.matchingAmong(customer, [], ['d1'], {
      by: ['orgUnitPath'],
      keys: ['/School A'],
    }),
  );
  for (const [key, value] of Object.entries(deviceGroupInputs)) {
    const built = device.groups(customer, deviceGroupQuery(value));
    put(`device.groups.${key}.groups`, built.groups);
    put(`device.groups.${key}.count`, built.count);
  }
  put(
    'device.selected-in',
    device.selectedIn(customer, deviceTermEmptySelection, [], {
      by: ['orgUnitPath'],
      keys: ['/School A'],
    }),
  );
  put(
    'device.group-selection',
    device.groupSelection(
      customer,
      { terms: [], groups: [], additions: ['d9'], exceptions: [] },
      [],
      ['battery', 'model'],
      ['replace-soon|Lenovo | 100e'],
    ),
  );
  put(
    'device.group-selection.selection',
    device.groupSelection(
      customer,
      deviceSelection,
      [{ field: 'notes', operator: 'isEmpty' }],
      ['orgUnitPath', 'model'],
      ['/School A|'],
    ),
  );

  for (const [key, value] of Object.entries(userPageInputs))
    putPage(`user.page.${key}`, user.page(customer, userQuery(value)));
  putPage(
    'user.page.selection',
    user.page(customer, userQuery({}), userSelection),
  );
  for (const field of userSortFields)
    for (const direction of ['asc', 'desc'])
      putPage(
        `user.page.sort.${field}.${direction}`,
        user.page(customer, userQuery({ sort: { field, direction } })),
      );

  put(
    'user.stale-ids',
    user.staleIds(customer, userQuery({}), null, userCutoff),
  );
  put(
    'user.stale-ids.selection',
    user.staleIds(customer, userQuery({}), userSelection, userCutoff),
  );
  put('user.ids', user.ids(customer, userQuery({}), 100000));
  put(
    'user.rows-by-id',
    user.rowsById(customer, [
      { id: 'u1', version: 3 },
      { id: 'u2', version: null },
    ]),
  );
  put(
    'user.stale-count',
    user.staleCount(customer, userQuery({}), null, userCutoff),
  );
  put('user.refreshing', user.refreshing(customer));
  put('user.detail', user.detail(customer, 'u1'));
  put('user.org-units', user.orgUnits(customer));
  put('user.fleet-status', user.fleetStatus(customer));
  put('user.selection-count', user.selectionCount(customer, userSelection));
  put(
    'user.selection-count.empty',
    user.selectionCount(customer, userEmptySelection),
  );
  put('user.selection-ids', user.selectionIds(customer, userSelection));
  put(
    'user.selection-ids.additions',
    user.selectionIds(customer, userAdditionSelection),
  );
  put(
    'user.selection-ids.empty',
    user.selectionIds(customer, userEmptySelection),
  );
  put('user.selection-targets', user.selectionTargets(customer, userSelection));
  put(
    'user.selection-targets.bounded',
    user.selectionTargets(customer, userSelection, 1),
  );
  put(
    'user.selection-targets.empty',
    user.selectionTargets(customer, userEmptySelection),
  );
  put(
    'user.matching-among',
    user.matchingAmong(
      customer,
      [{ field: 'title', operator: 'equals', value: 'Teacher' }],
      ['u1', 'u2'],
    ),
  );
  put(
    'user.selected-among',
    user.selectedAmong(customer, userSelection, ['u1', 'u2']),
  );

  return entries;
}

const file = new URL('./sql-snapshot.json', import.meta.url);
const snapshot = JSON.parse(readFileSync(file, 'utf8'));
const supplementFile = new URL(
  './sql-snapshot-supplement.json',
  import.meta.url,
);
const supplement = JSON.parse(readFileSync(supplementFile, 'utf8'));

test('every query builder emits its snapshotted text and values', () => {
  const built = statements();
  if (process.env.CC_SQL_SNAPSHOT_WRITE === '1') {
    writeFileSync(file, `${JSON.stringify(built, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(built).sort(), Object.keys(snapshot).sort());
  for (const [key, expected] of Object.entries(snapshot))
    assert.deepEqual(built[key], expected, key);
});

test('the kit builders reproduce the supplemental base snapshot', () => {
  const built = {
    'device.rows-by-id.singleton': device.rowsById(customer, [
      { id: 'd1', version: null },
    ]),
    'device.selected-in.exception': device.selectedIn(
      customer,
      { terms: [[]], groups: [], additions: [], exceptions: ['d1'] },
      [],
      { by: ['orgUnitPath'], keys: ['/School A'] },
    ),
  };
  assert.deepEqual(Object.keys(built).sort(), Object.keys(supplement).sort());
  for (const [key, expected] of Object.entries(supplement))
    assert.deepEqual(built[key], expected, key);
});
