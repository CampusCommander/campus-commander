import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GOOGLE_CAPABILITIES,
  GOOGLE_CUSTOMER_SCOPES,
  GOOGLE_SETUP_SCOPES,
} from './google-capabilities.ts';

const CUSTOMER =
  'https://www.googleapis.com/auth/admin.directory.customer.readonly';
const DOMAIN =
  'https://www.googleapis.com/auth/admin.directory.domain.readonly';
const INVENTORY =
  'https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly';
const TELEMETRY =
  'https://www.googleapis.com/auth/chrome.management.telemetry.readonly';
const WRITE = 'https://www.googleapis.com/auth/admin.directory.device.chromeos';
const SCHOOL_OU =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const USER = 'https://www.googleapis.com/auth/admin.directory.user.readonly';
const SCHEMA =
  'https://www.googleapis.com/auth/admin.directory.userschema.readonly';
const SCHEMA_WRITE =
  'https://www.googleapis.com/auth/admin.directory.userschema';
const USER_WRITE = 'https://www.googleapis.com/auth/admin.directory.user';
const SIGN_OUT =
  'https://www.googleapis.com/auth/admin.directory.user.security';
const ROLE_READ =
  'https://www.googleapis.com/auth/admin.directory.rolemanagement.readonly';

test('the setup scope list holds the connection scopes and the device scopes in order', () => {
  assert.deepEqual(GOOGLE_SETUP_SCOPES, [
    CUSTOMER,
    DOMAIN,
    INVENTORY,
    TELEMETRY,
    WRITE,
    SCHOOL_OU,
    DRIVE,
    USER,
    SCHEMA,
    SCHEMA_WRITE,
    USER_WRITE,
    SIGN_OUT,
    ROLE_READ,
  ]);
  assert.equal(
    new Set(GOOGLE_SETUP_SCOPES).size,
    GOOGLE_SETUP_SCOPES.length,
    'the setup scope list repeats a scope',
  );
});

test('the connection check still requests exactly the two connection scopes', () => {
  assert.deepEqual(GOOGLE_CUSTOMER_SCOPES, [CUSTOMER, DOMAIN]);
});

test('the write capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find(
      (capability) => capability.id === 'device-changes',
    ),
    {
      id: 'device-changes',
      requiredForConnection: false,
      label: 'ChromeOS device changes',
      enabled: true,
      qualified: false,
      scope: WRITE,
      method: 'chromeosdevices.patch',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/chromeosdevices/patch',
      evidence:
        'admin-sdk-mock v0.2.0 only. Methods: chromeosdevices.patch, customer.devices.chromeos.issueCommand, customer.devices.chromeos.commands.get, customer.devices.chromeos.batchChangeStatus',
    },
  );
});

test('the device-changes evidence names the four Google methods', () => {
  const evidence = GOOGLE_CAPABILITIES.find(
    (capability) => capability.id === 'device-changes',
  ).evidence;
  for (const method of [
    'chromeosdevices.patch',
    'customer.devices.chromeos.issueCommand',
    'customer.devices.chromeos.commands.get',
    'customer.devices.chromeos.batchChangeStatus',
  ])
    assert.ok(evidence.includes(method), `The evidence names ${method}.`);
  assert.match(evidence, /admin-sdk-mock v0\.2\.0 only/);
});

test('the drive-files capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find((capability) => capability.id === 'drive-files'),
    {
      id: 'drive-files',
      requiredForConnection: false,
      label: 'Google Drive files',
      enabled: true,
      qualified: false,
      scope: DRIVE,
      method: 'files.list',
      source:
        'https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list',
      evidence:
        'Not verified on a live domain. The Drive slice demonstration verifies it',
    },
  );
  assert.ok(GOOGLE_SETUP_SCOPES.includes(DRIVE));
});

test('the user-inventory capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find(
      (capability) => capability.id === 'user-inventory',
    ),
    {
      id: 'user-inventory',
      requiredForConnection: false,
      label: 'User inventory',
      enabled: true,
      qualified: false,
      scope: USER,
      method: 'users.list',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/list',
      evidence: 'admin-sdk-mock 0.4.0 only. No live read-only check yet',
    },
  );
});

test('the user-schemas capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find((capability) => capability.id === 'user-schemas'),
    {
      id: 'user-schemas',
      requiredForConnection: false,
      label: 'User attributes',
      enabled: true,
      qualified: false,
      scope: SCHEMA,
      method: 'schemas.list',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/schemas/list',
      evidence: 'admin-sdk-mock 0.4.0 only. No live read-only check yet',
    },
  );
  assert.ok(GOOGLE_SETUP_SCOPES.includes(SCHEMA));
});

test('the user-schema-changes capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find(
      (capability) => capability.id === 'user-schema-changes',
    ),
    {
      id: 'user-schema-changes',
      requiredForConnection: false,
      label: 'User attribute changes',
      enabled: true,
      qualified: false,
      scope: SCHEMA_WRITE,
      method: 'schemas.update',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/schemas/update',
      evidence:
        'admin-sdk-mock 0.4.0 and live check L2, which called the schema writes directly. No live category job',
    },
  );
  assert.ok(GOOGLE_SETUP_SCOPES.includes(SCHEMA_WRITE));
});

test('the user-changes capability names its label, scope, method, flags, and evidence', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.find((capability) => capability.id === 'user-changes'),
    {
      id: 'user-changes',
      requiredForConnection: false,
      label: 'User changes',
      enabled: true,
      qualified: false,
      scope: USER_WRITE,
      method: 'users.patch',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/patch',
      evidence:
        'admin-sdk-mock 0.4.0 and live checks L3 and L4, which sent the value writes directly. No live value job',
    },
  );
  assert.ok(GOOGLE_SETUP_SCOPES.includes(USER_WRITE));
});

test('the two account capabilities name their label, scope, method, flags, and evidence', () => {
  assert.deepEqual(GOOGLE_CAPABILITIES.slice(-2), [
    {
      id: 'user-sign-out',
      requiredForConnection: false,
      label: 'User sign-out',
      enabled: true,
      qualified: false,
      scope: SIGN_OUT,
      method: 'users.signOut',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/signOut',
      evidence:
        'admin-sdk-mock 0.7.0 and live check 2026-12-25 (deployment/evidence/user-signout-live-2026-12-25.json): HTTP 204 for an active and a suspended user. No live sign-out job',
    },
    {
      id: 'user-role-read',
      requiredForConnection: false,
      label: 'User admin roles',
      enabled: true,
      qualified: false,
      scope: ROLE_READ,
      method: 'roleAssignments.list',
      source:
        'https://developers.google.com/workspace/admin/directory/reference/rest/v1/roleAssignments/list',
      evidence:
        'admin-sdk-mock 0.7.0 and live check 2026-12-25 (deployment/evidence/user-signout-live-2026-12-25.json): HTTP 200 for a user with a role and a user without one. No live role through a group',
    },
  ]);
  assert.deepEqual(GOOGLE_SETUP_SCOPES.slice(-2), [SIGN_OUT, ROLE_READ]);
});

test('no capability evidence ends with a period', () => {
  assert.deepEqual(
    GOOGLE_CAPABILITIES.filter((capability) =>
      capability.evidence.endsWith('.'),
    ).map((capability) => capability.id),
    [],
    'the diagnostics page appends its own period',
  );
});
