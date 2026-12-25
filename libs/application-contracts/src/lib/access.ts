import * as z from 'zod';
import type { Action } from './authorization';
import { entityTypeSchema } from './entity-types';
import { jobDisplayIdSchema } from './job-identifiers';

/**
 * The asset actions of OU design 7.2. A role holds these actions, and coverage answers for them
 * (docs/research/ou-scoped-access-technical-design.md:199-205).
 */
export const ASSET_ACTIONS = [
  'devices:read',
  'devices:write',
  'devices:deprovision',
  'devices:bulk-actions',
  'devices:commands',
  'devices:wipe',
  'devices:status',
  'devices:export',
  'users:read',
  'users:schema-manage',
  'users:write',
  'users:bulk-actions',
  'users:reset-password',
  'users:export',
  'jobs:read',
  'jobs:manage',
] as const satisfies readonly Action[];
export type AssetAction = (typeof ASSET_ACTIONS)[number];

/**
 * The action that each asset action includes (OU design 7.2, B3). An included action applies in the
 * same scope as the action that holds it.
 */
export const assetActionIncludes: Readonly<
  Record<AssetAction, readonly AssetAction[]>
> = {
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

/** The actions that cover the whole domain without a collection (B5). */
export const wholeDomainActions = [
  'users:schema-manage',
] as const satisfies readonly AssetAction[];

/** The coverage answer of one person and one action (OU design :113). */
export const assetCoverageSchema = z.enum(['all', 'scoped']);
export type AssetCoverage = z.infer<typeof assetCoverageSchema>;

/** The two built-in roles of default 18. Their names come from approved state 01. */
export const builtinRoleSchema = z.enum([
  'platform-admin',
  'asset-super-admin',
]);
export type BuiltinRole = z.infer<typeof builtinRoleSchema>;

/** A Google OrgUnit ID: 1 to 128 letters, digits, colons, hyphens, or underscores (EC6). */
export const orgUnitIdSchema = z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/);

/** The E4 limits of the access definitions. The role count includes the two built-in roles. */
export const ACCESS_LIMITS = {
  roles: 200,
  collections: 500,
  entries: 500,
  assignmentsPerPrincipal: 50,
} as const;

/** The 16 catalog labels of OU design 7.2. */
export const assetActionLabels: Readonly<Record<AssetAction, string>> = {
  'devices:read': 'Device Read',
  'devices:write': 'Device Write',
  'devices:deprovision': 'Device Deprovision',
  'devices:bulk-actions': 'Device Bulk Actions',
  'devices:commands': 'Device Commands',
  'devices:wipe': 'Device Wipe',
  'devices:status': 'Device Status',
  'devices:export': 'Device Export',
  'users:read': 'User Read',
  'users:schema-manage': 'User Schema Manage',
  'users:write': 'User Write',
  'users:bulk-actions': 'User Bulk Actions',
  'users:reset-password': 'User Password Reset',
  'users:export': 'User Export',
  'jobs:read': 'Job Read',
  'jobs:manage': 'Job Manage',
};

/** The asset action of one permission or one coverage entry (OU design 7.2). */
export const assetActionSchema = z.enum(ASSET_ACTIONS);

/** A role or collection name holds 1 to 100 code points, not UTF-16 units (N2). */
const accessNameSchema = z.string().refine(
  (name) => {
    const length = [...name].length;
    return length >= 1 && length <= 100;
  },
  { message: 'The name holds 1 to 100 code points.' },
);

/** One action and its coverage (OU design :250). S1-B6 reuses it in identitySchema. */
export const assetCoverageEntrySchema = z.strictObject({
  action: assetActionSchema,
  coverage: assetCoverageSchema,
});

/** GET /api/access/me (OU design :255). */
export const accessMeSchema = z.strictObject({
  assetCoverage: z.array(assetCoverageEntrySchema).max(ASSET_ACTIONS.length),
  scopeRevision: z.number().int().positive(),
  assignments: z.array(
    z.strictObject({
      roleName: accessNameSchema,
      collectionName: accessNameSchema.nullable(),
    }),
  ),
});

/** GET /api/access/permissions (OU design :256). */
export const assetPermissionCatalogSchema = z.strictObject({
  areas: z.array(
    z.strictObject({
      area: z.enum(['devices', 'users', 'jobs']),
      permissions: z.array(
        z.strictObject({
          action: assetActionSchema,
          label: z.string().min(1).max(80),
          includes: z.array(assetActionSchema),
          wholeDomain: z.boolean(),
        }),
      ),
    }),
  ),
});

/** The role record of scope item 8 (OU design :263). */
export const accessRoleRecordSchema = z.strictObject({
  roleId: z.uuid(),
  name: accessNameSchema,
  builtin: builtinRoleSchema.nullable(),
  revision: z.number().int().positive(),
  permissions: z.array(assetActionSchema),
});

/** The role detail adds the selected and included actions (OU design :263). */
export const accessRoleDetailSchema = z.strictObject({
  ...accessRoleRecordSchema.shape,
  coverage: z.array(assetActionSchema),
});

/** GET /api/access/roles (OU design :262). */
export const accessRoleListSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        roleId: z.uuid(),
        name: accessNameSchema,
        builtin: builtinRoleSchema.nullable(),
        permissionCount: z.number().int().nonnegative(),
        assignmentCount: z.number().int().nonnegative(),
        revision: z.number().int().positive(),
      }),
    )
    .max(ACCESS_LIMITS.roles),
});

/** POST /api/access/roles and POST /api/access/roles/:roleId (S1 design :195-198). */
export const createAccessRoleSchema = z.strictObject({
  name: accessNameSchema,
  permissions: z.array(assetActionSchema).min(1).max(ASSET_ACTIONS.length),
});
export const saveAccessRoleSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  name: accessNameSchema,
  permissions: z.array(assetActionSchema).min(1).max(ASSET_ACTIONS.length),
});
export const deleteAccessDefinitionSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
});

/** The hierarchy state of the manual refresh answer (OU design :273). */
export const orgUnitHierarchyStateSchema = z.enum([
  'granted',
  'denied',
  'unavailable',
]);

/** The hierarchy row of GET /api/access/org-units (OU design :272). */
export const orgUnitHierarchySchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  refreshedAt: z.string().nullable(),
  unitCount: z.number().int().nonnegative(),
  failure: z.string().nullable(),
});

/** One OrgUnit row of GET /api/access/org-units (OU design :272). */
export const accessOrgUnitSchema = z.strictObject({
  orgUnitId: orgUnitIdSchema,
  orgUnitPath: z.string().min(1).max(4096),
  name: z.string().min(1).max(256),
  parentOrgUnitId: orgUnitIdSchema.nullable(),
});

/**
 * GET /api/access/org-units. A customer without a hierarchy row answers a null hierarchy, before
 * its first refresh.
 */
export const accessOrgUnitsSchema = z.strictObject({
  hierarchy: orgUnitHierarchySchema.nullable(),
  units: z.array(accessOrgUnitSchema).max(10000),
});

/** POST /api/access/org-units/refresh (OU design :273). */
export const orgUnitRefreshSchema = z.strictObject({
  hierarchy: orgUnitHierarchySchema,
  units: z.array(accessOrgUnitSchema).max(10000),
  state: orgUnitHierarchyStateSchema,
});

/** One entry of a collection body (OU design :276). */
export const collectionEntryInputSchema = z.strictObject({
  orgUnitId: orgUnitIdSchema,
  includeDescendants: z.boolean(),
});

const collectionEntriesSchema = z
  .array(collectionEntryInputSchema)
  .min(1)
  .max(ACCESS_LIMITS.entries)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.orgUnitId)).size === entries.length,
    { message: 'Each OrgUnit appears once.' },
  );

/** POST /api/access/collections and POST /api/access/collections/:collectionId (OU design :276). */
export const createOrgUnitCollectionSchema = z.strictObject({
  name: accessNameSchema,
  entries: collectionEntriesSchema,
});
export const saveOrgUnitCollectionSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  name: accessNameSchema,
  entries: collectionEntriesSchema,
});

/** One entry of the collection record of scope item 8. */
export const collectionEntryRecordSchema = z.strictObject({
  orgUnitId: orgUnitIdSchema,
  includeDescendants: z.boolean(),
  lastKnownPath: z.string().min(1).max(4096).nullable(),
});

/** The collection record of scope item 8. */
export const accessCollectionRecordSchema = z.strictObject({
  collectionId: z.uuid(),
  name: accessNameSchema,
  revision: z.number().int().positive(),
  entries: z.array(collectionEntryRecordSchema).max(ACCESS_LIMITS.entries),
});

/** GET /api/access/collections/:collectionId (OU design :275). */
export const accessCollectionDetailSchema = z.strictObject({
  collectionId: z.uuid(),
  name: accessNameSchema,
  revision: z.number().int().positive(),
  entries: z
    .array(
      z.strictObject({
        orgUnitId: orgUnitIdSchema,
        orgUnitPath: z.string().min(1).max(4096).nullable(),
        lastKnownPath: z.string().min(1).max(4096).nullable(),
        includeDescendants: z.boolean(),
        missing: z.boolean(),
        coveredUnitCount: z.number().int().nonnegative(),
      }),
    )
    .max(ACCESS_LIMITS.entries),
});

/** GET /api/access/collections (OU design :274). */
export const accessCollectionListSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        collectionId: z.uuid(),
        name: accessNameSchema,
        entryCount: z.number().int().nonnegative(),
        missingCount: z.number().int().nonnegative(),
        paths: z.array(z.string().min(1).max(4096)).max(ACCESS_LIMITS.entries),
        deviceCount: z.number().int().nonnegative(),
        assignmentCount: z.number().int().nonnegative(),
        revision: z.number().int().positive(),
      }),
    )
    .max(ACCESS_LIMITS.collections),
});

/** The assignment record of scope item 8 (OU design :285). */
export const accessAssignmentRecordSchema = z.strictObject({
  assignmentId: z.uuid(),
  principalId: z.uuid(),
  roleId: z.uuid(),
  collectionId: z.uuid().nullable(),
});

/** POST /api/access/assignments (S1 design :199). */
export const createAccessAssignmentSchema = z.strictObject({
  principalId: z.uuid(),
  roleId: z.uuid(),
  collectionId: z.uuid().nullable(),
});

/** POST /api/access/assignments/:assignmentId/delete (S1 design :199). */
export const deleteAccessAssignmentSchema = z.strictObject({});

/** The page query of GET /api/access/assignments (OU design :284, :288). */
export const accessAssignmentQuerySchema = z.strictObject({
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  principalId: z.uuid().optional(),
});

/** One row of GET /api/access/assignments (OU design :284, :288). */
export const accessAssignmentRowSchema = z.strictObject({
  assignmentId: z.uuid().nullable(),
  principal: z.strictObject({
    id: z.uuid(),
    displayName: z.string().min(1).max(200),
    enabled: z.boolean(),
  }),
  role: z.strictObject({
    roleId: z.uuid(),
    name: accessNameSchema,
    builtin: builtinRoleSchema.nullable(),
  }),
  collection: z
    .strictObject({
      collectionId: z.uuid(),
      name: accessNameSchema,
    })
    .nullable(),
  source: z.enum(['assignment', 'platform-users']),
});

/** GET /api/access/assignments (OU design :284, :288). */
export const accessAssignmentPageSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  items: z.array(accessAssignmentRowSchema).max(100),
});

/**
 * One running job that the saved role affects (OU access S2-B8, design section 3.13). The count
 * is the number of unfinished items of the job that its run subject no longer covers.
 */
export const accessRunningJobSchema = z.strictObject({
  displayId: jobDisplayIdSchema,
  entity: entityTypeSchema,
  skippedCount: z.number().int().min(1),
});
export type AccessRunningJob = z.infer<typeof accessRunningJobSchema>;

/** The answer of a create or a save (scope item 8). */
export const accessSaveResultSchema = z.union([
  z.strictObject({
    receiptId: z.uuid(),
    correlationId: z.uuid(),
    role: accessRoleRecordSchema,
    affectedPrincipals: z.number().int().nonnegative(),
    runningJobs: z.array(accessRunningJobSchema).max(20),
  }),
  z.strictObject({
    receiptId: z.uuid(),
    correlationId: z.uuid(),
    collection: accessCollectionRecordSchema,
    affectedPrincipals: z.number().int().nonnegative(),
  }),
  z.strictObject({
    receiptId: z.uuid(),
    correlationId: z.uuid(),
    assignment: accessAssignmentRecordSchema,
    affectedPrincipals: z.number().int().nonnegative(),
  }),
]);

/** The answer of a delete (scope item 8). */
export const accessDeleteResultSchema = z.strictObject({
  receiptId: z.uuid(),
  correlationId: z.uuid(),
  affectedPrincipals: z.number().int().nonnegative(),
});

/** The reasons of OU design 8.5 plus the E4 limit (scope item 10). */
export const accessRejectionSchema = z.strictObject({
  reason: z.enum([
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
  ]),
  assignmentCount: z.number().int().nonnegative().optional(),
});
