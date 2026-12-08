import assert from 'node:assert/strict';
import test from 'node:test';
import { actionSchema } from './authorization.ts';
import {
  ASSET_ACTIONS,
  assetActionIncludes,
  assetCoverageSchema,
  builtinRoleSchema,
  orgUnitIdSchema,
  wholeDomainActions,
} from './access.ts';

/** OU design 7.2: the 14 asset actions with their Includes column. */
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
  'job-settings:read',
  'job-settings:manage',
];

test('the asset catalog is the 14 actions of OU design 7.2', () => {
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
