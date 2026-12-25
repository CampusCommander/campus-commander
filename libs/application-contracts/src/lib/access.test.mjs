import assert from 'node:assert/strict';
import test from 'node:test';
import { actionSchema, actionScopeKinds } from './authorization.ts';
import {
  ASSET_ACTIONS,
  ACCESS_LIMITS,
  accessAssignmentPageSchema,
  accessAssignmentQuerySchema,
  accessAssignmentRecordSchema,
  accessCollectionDetailSchema,
  accessCollectionListSchema,
  accessCollectionRecordSchema,
  accessDeleteResultSchema,
  accessMeSchema,
  accessOrgUnitsSchema,
  accessRejectionSchema,
  accessRoleDetailSchema,
  accessRoleListSchema,
  accessRoleRecordSchema,
  accessSaveResultSchema,
  assetActionIncludes,
  assetActionLabels,
  assetCoverageEntrySchema,
  assetCoverageSchema,
  assetPermissionCatalogSchema,
  builtinRoleSchema,
  collectionEntryInputSchema,
  collectionEntryRecordSchema,
  createAccessAssignmentSchema,
  createAccessRoleSchema,
  createOrgUnitCollectionSchema,
  deleteAccessAssignmentSchema,
  deleteAccessDefinitionSchema,
  orgUnitHierarchySchema,
  orgUnitHierarchyStateSchema,
  orgUnitIdSchema,
  orgUnitRefreshSchema,
  saveAccessRoleSchema,
  saveOrgUnitCollectionSchema,
  wholeDomainActions,
} from './access.ts';

/** OU design 7.2: the 16 asset actions with their Includes column. */
const CATALOG = {
  'devices:read': [],
  'devices:write': ['devices:read'],
  'devices:deprovision': ['devices:read'],
  'devices:bulk-actions': ['devices:read'],
  'devices:commands': ['devices:read'],
  'devices:wipe': ['devices:read'],
  'devices:status': ['devices:read'],
  'devices:export': ['devices:read'],
  'users:read': [],
  'users:schema-manage': [],
  'users:write': ['users:read'],
  'users:bulk-actions': ['users:read'],
  'users:reset-password': ['users:read'],
  'users:export': ['users:read'],
  'jobs:read': [],
  'jobs:manage': ['jobs:read'],
};
const NON_ASSET_ACTIONS = [
  'customer:read',
  'customer:write',
  'connection:read',
  'connection:diagnose',
  'connection:manage',
  'platform-users:read',
  'platform-users:invite',
  'platform-users:manage',
  'schools:read',
  'schools:manage',
  'security-events:read',
  'audit:read',
  'job-settings:read',
  'job-settings:manage',
];

test('the asset catalog is the 16 actions of OU design 7.2', () => {
  assert.deepEqual([...ASSET_ACTIONS].sort(), Object.keys(CATALOG).sort());
  assert.equal(new Set(ASSET_ACTIONS).size, ASSET_ACTIONS.length);
  for (const action of ASSET_ACTIONS)
    assert.ok(
      actionSchema.options.includes(action),
      `${action} is not an application action`,
    );
  for (const action of NON_ASSET_ACTIONS) {
    assert.ok(
      !ASSET_ACTIONS.includes(action),
      `${action} is not an asset action`,
    );
    assert.ok(actionSchema.options.includes(action), `${action} is unknown`);
  }
});

test('each action includes the actions of its Includes column', () => {
  assert.deepEqual(
    Object.keys(assetActionIncludes).sort(),
    [...ASSET_ACTIONS].sort(),
  );
  for (const action of ASSET_ACTIONS)
    assert.deepEqual(
      [...assetActionIncludes[action]].sort(),
      [...CATALOG[action]].sort(),
      `${action} includes`,
    );
});

test('only User Schema Manage covers the whole domain (B5)', () => {
  assert.deepEqual([...wholeDomainActions], ['users:schema-manage']);
});

test('User Export follows User Password Reset in each list, and no action includes it', () => {
  for (const [name, list] of Object.entries({
    actionSchema: actionSchema.options,
    actionScopeKinds: Object.keys(actionScopeKinds),
    ASSET_ACTIONS,
    assetActionIncludes: Object.keys(assetActionIncludes),
    assetActionLabels: Object.keys(assetActionLabels),
  }))
    assert.equal(
      list.indexOf('users:export'),
      list.indexOf('users:reset-password') + 1,
      `${name} holds the action beside User Password Reset`,
    );
  assert.equal(assetActionLabels['users:export'], 'User Export');
  assert.deepEqual(actionScopeKinds['users:export'], ['platform']);
  assert.deepEqual(
    ASSET_ACTIONS.filter((action) =>
      assetActionIncludes[action].includes('users:export'),
    ),
    [],
  );
});

test('the coverage answers are all and scoped', () => {
  assert.deepEqual(assetCoverageSchema.options, ['all', 'scoped']);
  assert.equal(assetCoverageSchema.parse('all'), 'all');
  assert.equal(assetCoverageSchema.parse('scoped'), 'scoped');
  assert.throws(() => assetCoverageSchema.parse('none'));
  assert.throws(() => assetCoverageSchema.parse(''));
});

test('the two built-in roles are Platform Admin and Asset Super Admin', () => {
  assert.deepEqual(builtinRoleSchema.options, [
    'platform-admin',
    'asset-super-admin',
  ]);
  assert.throws(() => builtinRoleSchema.parse('platform-admin '));
});

test('an OrgUnit ID holds 1 to 128 letters, digits, colons, hyphens, or underscores (EC6)', () => {
  for (const value of ['id:03ph8a2z1smith', '03ph8a2z1smith', 'a', 'a_b-c'])
    assert.equal(orgUnitIdSchema.parse(value), value);
  for (const value of ['a'.repeat(129), '/', ' ', '', 'a b', 'a/b', 'é'])
    assert.throws(() => orgUnitIdSchema.parse(value), `${value} is accepted`);
  assert.equal(orgUnitIdSchema.parse('a'.repeat(128)), 'a'.repeat(128));
});

/** The example IDs of the X1 and X2 checks. */
const IDS = {
  principal: '00000000-0000-4000-8000-000000000011',
  role: '00000000-0000-4000-8000-000000000012',
  collection: '00000000-0000-4000-8000-000000000013',
  assignment: '00000000-0000-4000-8000-000000000014',
  receipt: '00000000-0000-4000-8000-000000000015',
  correlation: '00000000-0000-4000-8000-000000000016',
};
const ROLE_EXAMPLE = {
  roleId: IDS.role,
  name: 'Smith Reader',
  builtin: null,
  revision: 1,
  permissions: ['devices:read'],
};
const COLLECTION_EXAMPLE = {
  collectionId: IDS.collection,
  name: 'Smith Elementary',
  revision: 1,
  entries: [
    {
      orgUnitId: '03ph8a2z1smith',
      includeDescendants: true,
      lastKnownPath: '/Schools/Smith',
    },
  ],
};
const ASSIGNMENT_EXAMPLE = {
  assignmentId: IDS.assignment,
  principalId: IDS.principal,
  roleId: IDS.role,
  collectionId: null,
};
const HIERARCHY_EXAMPLE = {
  revision: 1,
  refreshedAt: '2026-12-08T12:00:00+00:00',
  unitCount: 11,
  failure: null,
};
const ORG_UNIT_EXAMPLE = {
  orgUnitId: '03ph8a2z1smith',
  orgUnitPath: '/Schools/Smith',
  name: 'Smith',
  parentOrgUnitId: '03ph8a2z1schools',
};
const ENTRY_EXAMPLE = {
  orgUnitId: '03ph8a2z1smith',
  includeDescendants: true,
};

/** X1: one valid example per section 8 schema (scope item 11). */
test('X1: each section 8 schema accepts one valid example', () => {
  const examples = [
    [assetCoverageEntrySchema, { action: 'devices:read', coverage: 'scoped' }],
    [
      accessMeSchema,
      {
        assetCoverage: [{ action: 'devices:read', coverage: 'all' }],
        scopeRevision: 3,
        assignments: [{ roleName: 'Smith Reader', collectionName: null }],
      },
    ],
    [
      assetPermissionCatalogSchema,
      {
        areas: [
          {
            area: 'devices',
            permissions: [
              {
                action: 'devices:read',
                label: 'Device Read',
                includes: [],
                wholeDomain: false,
              },
            ],
          },
        ],
      },
    ],
    [accessRoleRecordSchema, ROLE_EXAMPLE],
    [
      accessRoleDetailSchema,
      { ...ROLE_EXAMPLE, coverage: ['devices:read', 'devices:write'] },
    ],
    [
      accessRoleListSchema,
      {
        items: [
          {
            roleId: IDS.role,
            name: 'Smith Reader',
            builtin: 'asset-super-admin',
            permissionCount: 1,
            assignmentCount: 0,
            revision: 1,
          },
        ],
      },
    ],
    [
      createAccessRoleSchema,
      { name: 'Smith Reader', permissions: ['devices:read'] },
    ],
    [
      saveAccessRoleSchema,
      {
        expectedRevision: 1,
        name: 'Smith Reader',
        permissions: ['devices:read'],
      },
    ],
    [deleteAccessDefinitionSchema, { expectedRevision: 1 }],
    [orgUnitHierarchyStateSchema, 'granted'],
    [orgUnitHierarchySchema, HIERARCHY_EXAMPLE],
    [
      accessOrgUnitsSchema,
      { hierarchy: HIERARCHY_EXAMPLE, units: [ORG_UNIT_EXAMPLE] },
    ],
    [
      orgUnitRefreshSchema,
      {
        hierarchy: HIERARCHY_EXAMPLE,
        units: [ORG_UNIT_EXAMPLE],
        state: 'denied',
      },
    ],
    [collectionEntryInputSchema, ENTRY_EXAMPLE],
    [
      createOrgUnitCollectionSchema,
      { name: 'Smith Elementary', entries: [ENTRY_EXAMPLE] },
    ],
    [
      saveOrgUnitCollectionSchema,
      {
        expectedRevision: 2,
        name: 'Smith Elementary',
        entries: [ENTRY_EXAMPLE],
      },
    ],
    [
      collectionEntryRecordSchema,
      { ...ENTRY_EXAMPLE, lastKnownPath: '/Schools/Smith' },
    ],
    [accessCollectionRecordSchema, COLLECTION_EXAMPLE],
    [
      accessCollectionDetailSchema,
      {
        collectionId: IDS.collection,
        name: 'Smith Elementary',
        revision: 2,
        entries: [
          {
            orgUnitId: '03ph8a2z1smith',
            orgUnitPath: '/Schools/Smith',
            lastKnownPath: '/Schools/Smith',
            includeDescendants: true,
            missing: false,
            coveredUnitCount: 4,
          },
        ],
      },
    ],
    [
      accessCollectionListSchema,
      {
        items: [
          {
            collectionId: IDS.collection,
            name: 'Smith Elementary',
            entryCount: 1,
            missingCount: 0,
            paths: ['/Schools/Smith'],
            deviceCount: 4,
            assignmentCount: 0,
            revision: 1,
          },
        ],
      },
    ],
    [accessAssignmentRecordSchema, ASSIGNMENT_EXAMPLE],
    [
      createAccessAssignmentSchema,
      {
        principalId: IDS.principal,
        roleId: IDS.role,
        collectionId: null,
      },
    ],
    [deleteAccessAssignmentSchema, {}],
    [
      accessAssignmentQuerySchema,
      { offset: '0', limit: '100', principalId: IDS.principal },
    ],
    [
      accessAssignmentPageSchema,
      {
        total: 1,
        items: [
          {
            assignmentId: null,
            principal: {
              id: IDS.principal,
              displayName: 'Ana Diaz',
              enabled: true,
            },
            role: {
              roleId: IDS.role,
              name: 'Smith Reader',
              builtin: null,
            },
            collection: {
              collectionId: IDS.collection,
              name: 'Smith Elementary',
            },
            source: 'platform-users',
          },
        ],
      },
    ],
    [
      accessSaveResultSchema,
      {
        receiptId: IDS.receipt,
        correlationId: IDS.correlation,
        role: ROLE_EXAMPLE,
        affectedPrincipals: 2,
        runningJobs: [],
      },
    ],
    [
      accessSaveResultSchema,
      {
        receiptId: IDS.receipt,
        correlationId: IDS.correlation,
        collection: COLLECTION_EXAMPLE,
        affectedPrincipals: 0,
      },
    ],
    [
      accessSaveResultSchema,
      {
        receiptId: IDS.receipt,
        correlationId: IDS.correlation,
        assignment: ASSIGNMENT_EXAMPLE,
        affectedPrincipals: 1,
      },
    ],
    [
      accessDeleteResultSchema,
      {
        receiptId: IDS.receipt,
        correlationId: IDS.correlation,
        affectedPrincipals: 0,
      },
    ],
    [accessRejectionSchema, { reason: 'in-use', assignmentCount: 2 }],
  ];
  for (const [index, [schema, example]] of examples.entries())
    assert.doesNotThrow(() => schema.parse(example), `example ${index}`);
  assert.deepEqual(accessAssignmentQuerySchema.parse({}), {
    offset: 0,
    limit: 50,
  });
  for (const action of ASSET_ACTIONS)
    assert.equal(typeof assetActionLabels[action], 'string', action);
  assert.equal(Object.keys(assetActionLabels).length, ASSET_ACTIONS.length);
});

/** X1: the operator note of 2026-12-08, before the first hierarchy refresh. */
test('X1: accessOrgUnitsSchema accepts a customer without a hierarchy row', () => {
  assert.deepEqual(accessOrgUnitsSchema.parse({ hierarchy: null, units: [] }), {
    hierarchy: null,
    units: [],
  });
});

/** X1: the refused examples of scope item 11. */
test('X1: the section 8 schemas refuse the invalid examples of scope item 11', () => {
  const entries = (count) =>
    Array.from({ length: count }, (_, index) => ({
      orgUnitId: `03sav${String(index).padStart(4, '0')}`,
      includeDescendants: false,
    }));
  const refuse = (schema, example) =>
    assert.throws(() => schema.parse(example));
  refuse(createOrgUnitCollectionSchema, {
    name: 'Big',
    entries: entries(ACCESS_LIMITS.entries + 1),
  });
  const [first] = entries(1);
  refuse(createOrgUnitCollectionSchema, {
    name: 'Twice',
    entries: [first, { ...first }],
  });
  refuse(createAccessRoleSchema, {
    name: '😀'.repeat(101),
    permissions: ['devices:read'],
  });
  assert.equal(
    createAccessRoleSchema.parse({
      name: '😀'.repeat(100),
      permissions: ['devices:read'],
    }).name,
    '😀'.repeat(100),
  );
  refuse(createAccessRoleSchema, { name: 'Empty', permissions: [] });
  refuse(createAccessRoleSchema, {
    name: 'Non-asset',
    permissions: ['platform-users:manage'],
  });
  refuse(deleteAccessDefinitionSchema, { expectedRevision: 0 });
  refuse(saveAccessRoleSchema, {
    expectedRevision: 0,
    name: 'Zero',
    permissions: ['devices:read'],
  });
  refuse(createAccessRoleSchema, {
    name: 'Extra',
    permissions: ['devices:read'],
    extra: true,
  });
  refuse(deleteAccessAssignmentSchema, { assignmentId: IDS.assignment });
  refuse(accessAssignmentQuerySchema, { limit: '101' });
});

/**
 * K1: the collection list item is strict and requires `paths` and `deviceCount` within their
 * limits (S1-B5a Scope items 1 and 6).
 */
test('K1: a list item requires paths and deviceCount and refuses the out-of-range values', () => {
  const item = {
    collectionId: IDS.collection,
    name: 'Smith Elementary',
    entryCount: 1,
    missingCount: 0,
    paths: ['/Schools/Smith'],
    deviceCount: 4,
    assignmentCount: 0,
    revision: 1,
  };
  const parse = (value) => accessCollectionListSchema.parse({ items: [value] });
  assert.equal(parse(item).items[0].deviceCount, 4);
  // The empty answer and the entry maximum are both valid.
  assert.doesNotThrow(() => parse({ ...item, paths: [], deviceCount: 0 }));
  assert.doesNotThrow(() =>
    parse({
      ...item,
      paths: Array.from(
        { length: ACCESS_LIMITS.entries },
        (_, index) => `/Schools/Unit ${index}`,
      ),
    }),
  );
  // Each of the two keys is required.
  const { paths, ...withoutPaths } = item;
  assert.throws(() => parse(withoutPaths), 'a missing paths key is accepted');
  const { deviceCount, ...withoutCount } = item;
  assert.throws(
    () => parse(withoutCount),
    'a missing deviceCount key is accepted',
  );
  // The count is a whole number of zero or more, and each path is text.
  assert.throws(() => parse({ ...item, deviceCount: -1 }));
  assert.throws(() => parse({ ...item, deviceCount: 1.5 }));
  assert.throws(() => parse({ ...item, deviceCount: '4' }));
  assert.throws(() => parse({ ...item, paths: [''] }));
  assert.throws(() => parse({ ...item, paths: [`/${'a'.repeat(4096)}`] }));
  assert.throws(() =>
    parse({
      ...item,
      paths: Array.from(
        { length: ACCESS_LIMITS.entries + 1 },
        (_, index) => `/Schools/Unit ${index}`,
      ),
    }),
  );
});

/** X2: the reason list of the suite (scope item 11). */
test('X2: accessRejectionSchema lists exactly the 8.5 reasons plus limit-reached', () => {
  assert.deepEqual(accessRejectionSchema.shape.reason.options, [
    'name-invalid',
    'collection-empty',
    'entry-unknown',
    'permission-invalid',
    'collection-required',
    'name-taken',
    'revision-changed',
    'in-use',
    'builtin-fixed',
    'assignment-exists',
    'access-reloaded',
    'limit-reached',
  ]);
  assert.throws(() =>
    accessRejectionSchema.parse({
      reason: 'limit-reached',
      assignmentCount: -1,
    }),
  );
  assert.throws(() => accessRejectionSchema.parse({ reason: 'unchanged' }));
});

/** S2-B8: the role save answer carries at most 20 running job counts of at least one. */
test('S2-B8: a role save requires runningJobs, at most 20 entries, and no zero count', () => {
  const answer = {
    receiptId: IDS.receipt,
    correlationId: IDS.correlation,
    role: ROLE_EXAMPLE,
    affectedPrincipals: 2,
    runningJobs: [
      { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
      { displayId: 'UAT-007', entity: 'user', skippedCount: 1 },
    ],
  };
  assert.deepEqual(accessSaveResultSchema.parse(answer), answer);
  const { runningJobs: _runningJobs, ...withoutRunningJobs } = answer;
  assert.throws(() => accessSaveResultSchema.parse(withoutRunningJobs));
  const one = { displayId: 'UPD-041', entity: 'device', skippedCount: 1 };
  assert.throws(() =>
    accessSaveResultSchema.parse({
      ...answer,
      runningJobs: Array.from({ length: 21 }, (_, index) => ({
        ...one,
        displayId: `UPD-${String(index + 1).padStart(3, '0')}`,
      })),
    }),
  );
  assert.throws(() =>
    accessSaveResultSchema.parse({
      ...answer,
      runningJobs: [{ ...one, skippedCount: 0 }],
    }),
  );
  assert.throws(() =>
    accessSaveResultSchema.parse({
      ...answer,
      runningJobs: [{ ...one, entity: 'category' }],
    }),
  );
  assert.throws(() =>
    accessSaveResultSchema.parse({
      ...answer,
      runningJobs: [{ ...one, displayId: 'BAD-1' }],
    }),
  );
  assert.throws(() =>
    accessSaveResultSchema.parse({
      ...answer,
      runningJobs: [{ ...one, extra: true }],
    }),
  );
  // The other two save members keep their shape and hold no runningJobs field.
  assert.throws(() =>
    accessSaveResultSchema.parse({
      receiptId: IDS.receipt,
      correlationId: IDS.correlation,
      collection: COLLECTION_EXAMPLE,
      affectedPrincipals: 0,
      runningJobs: [],
    }),
  );
  assert.doesNotThrow(() =>
    accessSaveResultSchema.parse({
      receiptId: IDS.receipt,
      correlationId: IDS.correlation,
      collection: COLLECTION_EXAMPLE,
      affectedPrincipals: 0,
    }),
  );
});
