import * as z from 'zod';
import type { Action } from './authorization';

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
