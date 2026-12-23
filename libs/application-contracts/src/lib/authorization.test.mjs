import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionResponseSchema } from './application-contracts.ts';
import { ASSET_ACTIONS } from './access.ts';
import {
  actionSchema,
  actionScopeKinds,
  grantsForPreset,
  grantSchema,
  isAuthorized,
} from './authorization.ts';

const platform = { kind: 'platform' };
const district = { kind: 'district', customerId: 'C012345' };
const school = {
  kind: 'school',
  customerId: district.customerId,
  schoolId: '00000000-0000-4000-8000-000000000001',
};

test('existing users and unknown actions receive no implicit Phase 3 access', () => {
  for (const action of actionSchema.options)
    assert.equal(isAuthorized([], action, platform), false);
  const grants = grantsForPreset('platform-administrator', platform);
  assert.equal(isAuthorized(grants, 'inventory:write', platform), false);
  assert.equal(
    isAuthorized(grants, 'customer:read', { kind: 'district' }),
    false,
  );
  assert.equal(
    isAuthorized([{ action: '*', scope: platform }], 'customer:read', district),
    false,
  );
});

test('platform grants cover supported resources without wildcard actions', () => {
  const grants = grantsForPreset('platform-administrator', platform);
  for (const action of actionSchema.options)
    assert.equal(isAuthorized(grants, action, platform), true);
  assert.equal(isAuthorized(grants, 'schools:read', school), true);
  assert.equal(isAuthorized(grants, 'connection:manage', district), false);
});

test('district grants cannot cross customer or platform boundaries', () => {
  const grants = grantsForPreset('district-administrator', district);
  assert.equal(isAuthorized(grants, 'customer:write', district), true);
  assert.equal(isAuthorized(grants, 'schools:read', school), true);
  assert.equal(
    isAuthorized(grants, 'schools:read', { ...school, customerId: 'Cother' }),
    false,
  );
  for (const action of [
    'connection:manage',
    'platform-users:invite',
    'platform-users:manage',
  ])
    assert.equal(isAuthorized(grants, action, platform), false);
  assert.equal(
    grantSchema.safeParse({ action: 'connection:manage', scope: district })
      .success,
    false,
  );
});

test('school grants require the exact school and customer without path inference', () => {
  const grants = grantsForPreset('school-administrator', school);
  assert.equal(isAuthorized(grants, 'schools:read', school), true);
  assert.equal(isAuthorized(grants, 'schools:read', district), false);
  assert.equal(
    isAuthorized(grants, 'schools:read', {
      ...school,
      schoolId: '00000000-0000-4000-8000-000000000002',
    }),
    false,
  );
  assert.equal(
    isAuthorized(grants, 'schools:read', { ...school, customerId: 'Cother' }),
    false,
  );
  assert.equal(isAuthorized(grants, 'schools:manage', school), false);
});

test('asset actions take only the platform scope and refuse the district resource', () => {
  for (const action of ASSET_ACTIONS) {
    assert.ok(
      actionSchema.options.includes(action),
      `${action} is a declared action`,
    );
    assert.deepEqual(actionScopeKinds[action], ['platform']);
    assert.equal(
      grantSchema.safeParse({ action, scope: platform }).success,
      true,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: district }).success,
      false,
      `${action} refuses the district grant`,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: school }).success,
      false,
    );
    assert.equal(
      isAuthorized([{ action, scope: platform }], action, platform),
      true,
    );
    assert.equal(
      isAuthorized([{ action, scope: platform }], action, district),
      false,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        district,
      ),
      false,
      `The platform administrator preset refuses ${action} at a district resource.`,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('district-administrator', district),
        action,
        district,
      ),
      false,
      `The district preset holds no ${action}.`,
    );
    assert.equal(isAuthorized([], action, platform), false);
  }
});

test('users:schema-manage takes only the platform scope, and the platform administrator holds it', () => {
  assert.ok(
    actionSchema.options.includes('users:schema-manage'),
    'users:schema-manage is a declared action',
  );
  assert.deepEqual(actionScopeKinds['users:schema-manage'], ['platform']);
  assert.equal(
    grantSchema.safeParse({ action: 'users:schema-manage', scope: platform })
      .success,
    true,
  );
  assert.equal(
    grantSchema.safeParse({
      action: 'users:schema-manage',
      scope: district,
    }).success,
    false,
    'User Schema Manage refuses the district grant.',
  );
  assert.equal(
    grantSchema.safeParse({ action: 'users:schema-manage', scope: school })
      .success,
    false,
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('platform-administrator', platform),
      'users:schema-manage',
      platform,
    ),
    true,
    'The platform administrator preset holds User Schema Manage.',
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('platform-administrator', platform),
      'users:schema-manage',
      district,
    ),
    false,
    'The platform administrator preset refuses User Schema Manage at a district resource.',
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('district-administrator', district),
      'users:schema-manage',
      district,
    ),
    false,
    'The district preset holds no users:schema-manage.',
  );
  // User Schema Manage opens no user read, and User Read opens no category write.
  const schemaManager = [{ action: 'users:schema-manage', scope: platform }];
  assert.equal(isAuthorized(schemaManager, 'users:read', platform), false);
  assert.equal(
    isAuthorized(
      [{ action: 'users:read', scope: platform }],
      'users:schema-manage',
      platform,
    ),
    false,
  );
});

test('the user write actions take only the platform scope, and the platform administrator holds both', () => {
  // B section 11 and E14: users:write and users:bulk-actions take the platform scope.
  for (const action of ['users:write', 'users:bulk-actions']) {
    assert.ok(
      actionSchema.options.includes(action),
      `${action} is a declared action`,
    );
    assert.deepEqual(actionScopeKinds[action], ['platform']);
    assert.equal(
      grantSchema.safeParse({ action, scope: platform }).success,
      true,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: district }).success,
      false,
      `${action} refuses the district grant`,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: school }).success,
      false,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        platform,
      ),
      true,
      `The platform administrator preset holds ${action}.`,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        district,
      ),
      false,
      `The platform administrator preset refuses ${action} at a district resource.`,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('district-administrator', district),
        action,
        district,
      ),
      false,
      `The district preset holds no ${action}.`,
    );
    assert.equal(isAuthorized([], action, platform), false);
  }
  // Bulk Set attributes needs both actions, and neither action implies the other (B section 11).
  const bulk = [{ action: 'users:bulk-actions', scope: platform }];
  const writer = [{ action: 'users:write', scope: platform }];
  assert.equal(isAuthorized(bulk, 'users:write', platform), false);
  assert.equal(isAuthorized(writer, 'users:bulk-actions', platform), false);
});

test('a session with a jobs:manage grant parses', () => {
  const session = sessionResponseSchema.parse({
    identity: {
      id: '00000000-0000-4000-8000-000000000010',
      displayName: 'Alex Rivera',
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants: [{ action: 'jobs:manage', scope: platform }],
      preferences: { theme: 'system', navigationCollapsed: false },
    },
    expiresAt: '2026-10-17T12:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  assert.deepEqual(session.identity.grants, [
    { action: 'jobs:manage', scope: platform },
  ]);
});

test('a session with a devices:export grant parses', () => {
  const session = sessionResponseSchema.parse({
    identity: {
      id: '00000000-0000-4000-8000-000000000010',
      displayName: 'Alex Rivera',
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants: [{ action: 'devices:export', scope: platform }],
      preferences: { theme: 'system', navigationCollapsed: false },
    },
    expiresAt: '2026-10-17T12:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  assert.deepEqual(session.identity.grants, [
    { action: 'devices:export', scope: platform },
  ]);
  assert.equal(
    isAuthorized(session.identity.grants, 'devices:export', platform),
    true,
  );
  // An asset action refuses the district resource, even with a platform grant.
  assert.equal(
    isAuthorized(session.identity.grants, 'devices:export', district),
    false,
  );
  assert.equal(
    grantSchema.safeParse({ action: 'devices:export', scope: school }).success,
    false,
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('district-administrator', district),
      'devices:export',
      district,
    ),
    false,
    'The district preset holds no devices:export.',
  );
});

test('wipe and deprovision take the platform scope only and not the district preset', () => {
  for (const action of ['devices:wipe', 'devices:deprovision']) {
    assert.ok(
      actionSchema.options.includes(action),
      `${action} is a declared action`,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: platform }).success,
      true,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: district }).success,
      false,
      `${action} refuses the district grant`,
    );
    assert.equal(
      grantSchema.safeParse({ action, scope: school }).success,
      false,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        platform,
      ),
      true,
      `The platform preset holds ${action}.`,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        district,
      ),
      false,
      `The platform preset refuses ${action} at a district resource.`,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('district-administrator', district),
        action,
        district,
      ),
      false,
      `The district preset holds no ${action}.`,
    );
  }
});

test('viewers have only explicit read grants and presets reject broader scopes', () => {
  for (const scope of [district, school]) {
    const grants = grantsForPreset('viewer', scope);
    assert.equal(isAuthorized(grants, 'schools:read', scope), true);
    for (const action of [
      'customer:write',
      'schools:manage',
      'connection:diagnose',
      'security-events:read',
    ])
      assert.equal(isAuthorized(grants, action, scope), false);
  }
  assert.throws(() => grantsForPreset('viewer', platform));
  assert.throws(() => grantsForPreset('district-administrator', platform));
  assert.throws(() => grantsForPreset('platform-administrator', district));
  assert.throws(() => grantsForPreset('school-administrator', district));
});

test('users:read takes only the platform scope, and the platform administrator holds it', () => {
  assert.ok(
    actionSchema.options.includes('users:read'),
    'users:read is a declared action',
  );
  assert.deepEqual(actionScopeKinds['users:read'], ['platform']);
  assert.equal(
    grantSchema.safeParse({ action: 'users:read', scope: platform }).success,
    true,
  );
  assert.equal(
    grantSchema.safeParse({
      action: 'users:read',
      scope: district,
    }).success,
    false,
    'User Read refuses the district grant.',
  );
  assert.equal(
    grantSchema.safeParse({ action: 'users:read', scope: school }).success,
    false,
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('platform-administrator', platform),
      'users:read',
      platform,
    ),
    true,
    'The platform administrator preset holds User Read.',
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('platform-administrator', platform),
      'users:read',
      district,
    ),
    false,
    'The platform administrator preset refuses User Read at a district resource.',
  );
  assert.equal(
    isAuthorized(
      grantsForPreset('district-administrator', district),
      'users:read',
      district,
    ),
    false,
    'The district preset holds no users:read.',
  );
  // User Read opens no device route, and Device Read opens no user route.
  const userReader = [{ action: 'users:read', scope: platform }];
  assert.equal(isAuthorized(userReader, 'devices:read', platform), false);
  assert.equal(
    isAuthorized(
      [{ action: 'devices:read', scope: platform }],
      'users:read',
      platform,
    ),
    false,
  );
});

test('job settings actions take platform and district scopes, and only the platform administrator holds them', () => {
  for (const action of ['job-settings:read', 'job-settings:manage']) {
    assert.ok(
      actionSchema.options.includes(action),
      `${action} is a declared action`,
    );
    assert.deepEqual(actionScopeKinds[action], ['platform', 'district']);
    for (const scope of [platform, district])
      assert.equal(
        grantSchema.safeParse({ action, scope }).success,
        true,
        `${action} takes the ${scope.kind} scope`,
      );
    assert.equal(
      grantSchema.safeParse({ action, scope: school }).success,
      false,
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('platform-administrator', platform),
        action,
        district,
      ),
      true,
      'The platform administrator preset holds both job settings actions.',
    );
    assert.equal(
      isAuthorized(
        grantsForPreset('district-administrator', district),
        action,
        district,
      ),
      false,
      'The district administrator preset holds no job settings action.',
    );
    assert.equal(
      isAuthorized(grantsForPreset('viewer', district), action, district),
      false,
      'The viewer preset holds no job settings action.',
    );
  }
  // Job settings read opens no other job route.
  const reader = [{ action: 'job-settings:read', scope: district }];
  assert.equal(isAuthorized(reader, 'jobs:read', platform), false);
  assert.equal(isAuthorized(reader, 'job-settings:manage', district), false);
});

test('audit:read takes the platform scope only and only the platform administrator preset holds it', () => {
  assert.ok(
    actionSchema.options.includes('audit:read'),
    'audit:read is a declared action',
  );
  assert.equal(
    actionSchema.options.indexOf('audit:read'),
    actionSchema.options.indexOf('security-events:read') + 1,
    'audit:read sits directly after security-events:read.',
  );
  assert.deepEqual(actionScopeKinds['audit:read'], ['platform']);
  assert.equal(
    grantSchema.safeParse({ action: 'audit:read', scope: platform }).success,
    true,
  );
  for (const scope of [district, school])
    assert.equal(
      grantSchema.safeParse({ action: 'audit:read', scope }).success,
      false,
      `audit:read refuses the ${scope.kind} scope`,
    );
  // A district resource check of the platform-only action answers false.
  assert.equal(
    isAuthorized(
      [{ action: 'audit:read', scope: platform }],
      'audit:read',
      district,
    ),
    false,
  );
  // The platform administrator preset holds it through actionSchema.options.
  assert.equal(
    isAuthorized(
      grantsForPreset('platform-administrator', platform),
      'audit:read',
      platform,
    ),
    true,
  );
  for (const [preset, scope] of [
    ['district-administrator', district],
    ['school-administrator', school],
    ['viewer', district],
    ['viewer', school],
  ]) {
    const grants = grantsForPreset(preset, scope);
    assert.equal(
      grants.some((grant) => grant.action === 'audit:read'),
      false,
      `The ${preset} preset lists no audit:read.`,
    );
    assert.equal(
      isAuthorized(grants, 'audit:read', platform),
      false,
      `The ${preset} preset holds no audit:read.`,
    );
  }
});
