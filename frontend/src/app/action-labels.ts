import {
  ASSET_ACTIONS,
  actionSchema,
  assetActionLabels,
  type Action,
} from '@campus/application-contracts';

/** The action names of the contract catalog (S1 design 3.7, notes point 8). */
export const actionLabels: Record<Action, string> = {
  'customer:read': 'View customer settings',
  'customer:write': 'Change customer settings',
  'connection:read': 'View Google connection status',
  'connection:diagnose': 'Check Google connection',
  'connection:manage': 'Manage Google credentials',
  'platform-users:read': 'View platform access',
  'platform-users:invite': 'Invite platform users',
  'platform-users:manage': 'Manage platform access',
  'schools:read': 'View schools',
  'schools:manage': 'Manage schools',
  'security-events:read': 'View security events',
  'audit:read': 'View audit records',
  ...assetActionLabels,
  'job-settings:read': 'View job settings',
  'job-settings:manage': 'Manage job settings',
};

/**
 * The actions of the grant editors (S1-Q3 option 1, S1 design 3.7).
 *
 * An asset action comes from an access assignment, so the Platform access list, the district and
 * school list, and the invitation list offer no asset action.
 */
export const grantEditorActions: Action[] = actionSchema.options.filter(
  (action: Action) => !(ASSET_ACTIONS as readonly Action[]).includes(action),
);
