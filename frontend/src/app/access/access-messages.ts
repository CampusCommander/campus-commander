/**
 * The user-visible strings of the Roles and Access assignments pages (S1-F1 Scope items 3 to 9).
 *
 * Every string of the approved mockup keeps its text. A refusal text of Scope item 9 is
 * marked `card`. The note, the use line, and the hint carry a count at run time.
 */
import { ACCESS_LIMITS, type AssetAction } from '@campus/application-contracts';

/** The subtitle of the two settings pages (notes :172). */
export const SETTINGS_SUBTITLE = 'Settings';

/** The page titles of Scope item 1 (the route titles repeat them). */
export const ROLES_TITLE = 'Roles';
export const ASSIGNMENTS_TITLE = 'Access assignments';

/** The loading lines of Scope item 9. */
export const ROLES_LOADING_TEXT = 'Loading roles';
export const ASSIGNMENTS_LOADING_TEXT = 'Loading access assignments';

/** The error cards of Scope item 9. */
export const ROLES_ERROR_TITLE = 'Roles are unavailable';
export const ASSIGNMENTS_ERROR_TITLE = 'Access assignments are unavailable';
export const ACCESS_UNAVAILABLE_TEXT =
  'Access settings are unavailable. Try again.';
export const TRY_AGAIN_LABEL = 'Try again';

/** The toolbar labels of Scope items 3, 6, and 8. */
export const CREATE_ROLE_LABEL = 'Create role';
export const CREATE_ASSIGNMENT_LABEL = 'Create access assignment';
export const ROLES_HELP_LABEL = 'Roles help';
export const ASSIGNMENTS_HELP_LABEL = 'Access assignments help';

/** The column labels of Scope items 3 and 6 (mockup :3287 and :3303). */
export const COLUMN_ROLE = 'Role';
export const COLUMN_TYPE = 'Type';
export const COLUMN_PERMISSIONS = 'Permissions';
export const COLUMN_ACCESS_ASSIGNMENTS = 'Access assignments';
export const COLUMN_PLATFORM_USER = 'Platform user';
export const COLUMN_ORG_UNIT_COLLECTION = 'OrgUnit collection';

/** The role table labels of Scope item 3. */
export const TABLE_ROLES = 'Roles';
export const TABLE_ASSIGNMENTS = 'Access assignments';
export const TYPE_BUILT_IN = 'Built-in';
export const TYPE_CUSTOM = 'Custom';
export const PLATFORM_ADMIN_COUNT = 'All';
export const ALL_ASSETS_LABEL = 'All assets';

/** The empty card of state 12 (choice 13). */
export const ROLES_EMPTY_TITLE = 'No custom roles yet';
export const ROLES_EMPTY_BODY = 'Only the built-in roles exist.';

/** The editor titles and fields of states 02 and 06. */
export const EDIT_ROLE_TITLE = 'Edit role';
export const CREATE_ROLE_TITLE = 'Create role';
export const ROLE_NAME_LABEL = 'Role name';
export const PERMISSIONS_LABEL = 'Permissions';
export const INCLUDE_LABEL = 'Included';
export const WHOLE_DOMAIN_LABEL = 'Applies to the whole domain';
export const DELETE_ROLE_LABEL = 'Delete role';
export const SAVE_ROLE_LABEL = 'Save role';
export const CANCEL_LABEL = 'Cancel';
export const CLOSE_LABEL = 'Close';

/** The assignment editor labels of state 06. */
export const PLATFORM_USER_LABEL = 'Platform user';
export const ROLE_LABEL = 'Role';
export const ORG_UNIT_COLLECTION_LABEL = 'OrgUnit collection';

/** The split actions of Scope item 4 (mockup :3172-3176). */
export const SPLIT_ACTIONS: Readonly<Partial<Record<AssetAction, string>>> = {
  'devices:commands': 'Reboot',
  'devices:wipe': 'Wipe user data, Powerwash',
  'devices:status': 'Disable, Re-enable',
  'devices:export': 'Export, Reports',
  'jobs:manage': 'Cancel',
};

/** The three forms of the editor use line (Scope item 4, mockup :3317). */
export function roleUseLine(count: number): string {
  if (count === 0) return 'No access assignment uses this role';
  if (count === 1) return '1 access assignment uses this role';
  return `${count} access assignments use this role`;
}

/** The one line of the saved note (Scope item 5). */
export function savedNoteLine(name: string, count: number): string {
  if (count === 0) return `${name} saved · No access assignment uses it`;
  if (count === 1) return `${name} saved · 1 access assignment uses it`;
  return `${name} saved · ${count} access assignments use it`;
}

/** The accessible name of a custom role link (Scope item 3). */
export function openRoleLabel(name: string): string {
  return `Open role ${name}`;
}

/** The accessible name of one delete button (Scope item 6). */
export function removeAssignmentLabel(name: string): string {
  return `Remove access assignment of ${name}`;
}

/** The hint under the collection select (Scope item 7, notes :187). */
export function collectionHintText(
  paths: readonly string[],
  deviceCount: number,
): string {
  return `${paths.join(', ')} · ${deviceCount} devices`;
}

/** The refusal texts of Scope item 9, by reason. */
export const REFUSAL_TEXTS = {
  'name-taken': 'Another role has this name.',
  'name-invalid': 'Enter a name of 1 to 100 characters.',
  'permission-invalid': 'Choose at least one permission.',
  'revision-changed':
    'Someone changed this role after you opened it. Close it and open it again.',
  'builtin-fixed': 'Built-in roles stay fixed.',
  'collection-empty': ACCESS_UNAVAILABLE_TEXT,
  'entry-unknown': ACCESS_UNAVAILABLE_TEXT,
  'collection-required': 'Choose an OrgUnit collection.',
  'assignment-exists':
    'This platform user already holds this role with this collection.',
  'access-reloaded': ACCESS_UNAVAILABLE_TEXT,
  forbidden: 'You need the platform-users:manage permission to change access.',
  'not-found-role': 'This role no longer exists.',
  'not-found-assignment': 'This access assignment no longer exists.',
  unavailable: ACCESS_UNAVAILABLE_TEXT,
} as const;

/** The role limit refusal (Scope item 9). */
export const ROLE_LIMIT_TEXT = `Campus Commander holds ${ACCESS_LIMITS.roles} roles, the maximum.`;

/** The assignment limit refusal (Scope item 9). */
export const ASSIGNMENT_LIMIT_TEXT = `This platform user holds ${ACCESS_LIMITS.assignmentsPerPrincipal} access assignments, the maximum.`;

/** The help aside of Scope item 8. */
export const ROLES_HELP = {
  title: 'Roles',
  intro: 'A role holds the permissions that one access assignment grants.',
  rules: [
    'A permission that includes Device Read or User Read also grants that Read.',
    'The built-in roles stay fixed.',
    'Delete a role only while no access assignment uses it.',
    'Platform Admin stays on Platform access.',
  ],
} as const;

export const ASSIGNMENTS_HELP = {
  title: 'Access assignments',
  intro: 'An access assignment grants one role to one platform user.',
  rules: [
    'Choose an existing platform user. An invitee waits for the invitation.',
    'Choose a collection for each custom role.',
    'Asset Super Admin covers all assets.',
    'Platform Admin stays on Platform access.',
  ],
} as const;
