/**
 * Unit tests of the scale domain script.
 * The fake Directory answers every request, so each test runs without network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BASE_URL } from './user-account-fixture.mjs';

const { CATEGORY, fingerprint, personOf, requireRequest } = await import(
  './scale-domain.mjs'
);

const DOMAIN = 'district.example.org';
const ROOT = '/campus-commander-root';
const SUBJECT = `real-owner@${DOMAIN}`;

const users = `${BASE_URL}/users`;
const units = `${BASE_URL}/customer/my_customer/orgunits`;
const schemas = `${BASE_URL}/customer/my_customer/schemas`;
const scope = {
  baseUrl: BASE_URL,
  domain: DOMAIN,
  root: ROOT,
  subject: SUBJECT,
  outside: new Set(['real-7', 'id:real-unit'].map(fingerprint)),
};
const encoded = (path) =>
  String(path).split('/').map(encodeURIComponent).join('/');

/** Each request below is a good one. A test changes the one value that its guard decides on. */
const createUser = (change) => ({
  method: 'POST',
  url: users,
  data: { ...personOf(7, scope), ...change },
});
const deleteUser = (change) => {
  const fresh = {
    id: 'test-7',
    primaryEmail: `cc-test-7@${DOMAIN}`,
    orgUnitPath: `${ROOT}/CC School 1`,
    isAdmin: false,
    isDelegatedAdmin: false,
    suspended: false,
    archived: false,
    ...change,
  };
  const url = `${users}/${encodeURIComponent(fresh.id)}`;
  return { method: 'DELETE', url, fresh };
};
const createUnit = (parentOrgUnitPath, name) => ({
  method: 'POST',
  url: units,
  data: { name, parentOrgUnitPath },
});
const deleteUnit = (orgUnitPath, orgUnitId = 'id:test-unit') => ({
  method: 'DELETE',
  url: `${units}${encoded(orgUnitPath)}`,
  fresh: { orgUnitId, orgUnitPath },
});
const fields = [
  { fieldName: 'House', fieldType: 'STRING' },
  { fieldName: 'Locker', fieldType: 'INT64' },
  { fieldName: 'Joined', fieldType: 'DATE' },
  { fieldName: 'Bus', fieldType: 'BOOL' },
  { fieldName: 'Clubs', fieldType: 'STRING', multiValued: true },
];
const createCategory = (change) => ({
  method: 'POST',
  url: schemas,
  data: { schemaName: CATEGORY, fields, ...change },
});
const deleteCategory = (change) => ({
  method: 'DELETE',
  url: `${schemas}/${CATEGORY}`,
  fresh: { schemaName: CATEGORY, fields, ...change },
});

const admits = (request, change) =>
  assert.doesNotThrow(
    () => requireRequest(request, { ...scope, ...change }),
    JSON.stringify(request),
  );
const refuses = (request, reason, change) =>
  assert.throws(
    () => requireRequest(request, { ...scope, ...change }),
    { code: `refused-${reason}` },
    JSON.stringify(request),
  );

test('guard: a test user, a test unit, and the category take their writes', () => {
  admits(createUser());
  admits(deleteUser());
  admits(deleteUser({ suspended: true }));
  admits(createUnit(ROOT, 'CC School 1'));
  admits(deleteUnit(`${ROOT}/CC School 1`));
  admits(createCategory());
  admits(deleteCategory());
  for (const url of [users, units, schemas]) admits({ method: 'GET', url });
  admits({ method: 'GET', url: `${users}/test-7` });
  admits({ method: 'GET', url: `${users}/cc-test-7%40${DOMAIN}` });
});

test('guard: an outside ID is refused always, also with a test address inside the root', () => {
  refuses(deleteUser({ id: 'real-7' }), 'outside-id');
  refuses(deleteUnit(`${ROOT}/CC School 1`, 'id:real-unit'), 'outside-id');
  refuses({ method: 'GET', url: `${users}/real-7` }, 'read');
});

test('guard: an address or an alias in place of an ID takes no delete', () => {
  // Google also finds a user by an address and by an alias.
  for (const id of [SUBJECT, `real-alias@${DOMAIN}`, 'a/b', '..', ''])
    refuses(deleteUser({ id }), 'id');
  for (const key of [SUBJECT, `real-alias@${DOMAIN}`, 'test-7/aliases'])
    refuses(
      { method: 'GET', url: `${users}/${encodeURIComponent(key)}` },
      'read',
    );
});

test('guard: an outside address inside the root takes no create and no delete', () => {
  for (const primaryEmail of [
    `real-7@${DOMAIN}`,
    'cc-test-7@other.example.org',
    `cc-test-7@${DOMAIN}.other.example.org`,
    `cc-test-7x@${DOMAIN}`,
    `xcc-test-7@${DOMAIN}`,
    `cc-test-@${DOMAIN}`,
    `cc-test-7@${DOMAIN}@${DOMAIN}`,
    'cc-test-7',
  ]) {
    refuses(createUser({ primaryEmail }), 'address');
    refuses(deleteUser({ primaryEmail }), 'address');
  }
});

test('guard: a test address outside the root takes no create and no delete', () => {
  for (const orgUnitPath of ['/Real Staff', `/Real Staff${ROOT}/x`]) {
    refuses(createUser({ orgUnitPath }), 'unit');
    refuses(deleteUser({ orgUnitPath }), 'unit');
  }
  // Google puts a user without a unit into the top unit of the domain.
  refuses(createUser({ orgUnitPath: undefined }), 'unit');
});

test('guard: the root itself takes no unit write', () => {
  refuses(deleteUnit(ROOT), 'unit');
  refuses(deleteUnit(ROOT.toUpperCase()), 'unit');
  refuses(createUnit('', 'campus-commander-root'), 'unit');
  for (const method of ['PATCH', 'PUT'])
    for (const path of [ROOT, `${ROOT}/CC School 1`])
      refuses({ ...deleteUnit(path), method, data: { name: 'x' } }, 'kind');
});

test('guard: the unit /campus-commander-root-2 is outside the root', () => {
  for (const near of [`${ROOT}-2`, `${ROOT}-2/CC School 1`]) {
    refuses(createUser({ orgUnitPath: near }), 'unit');
    refuses(deleteUser({ orgUnitPath: near }), 'unit');
    refuses(createUnit(near, 'x'), 'unit');
    refuses(deleteUnit(near), 'unit');
  }
});

test('guard: other letter case changes no decision', () => {
  const path = '/Campus-Commander-ROOT/cc school 1';
  const primaryEmail = `CC-Test-7@${DOMAIN.toUpperCase()}`;
  admits(createUser({ orgUnitPath: path, primaryEmail }));
  admits(deleteUser({ orgUnitPath: path, primaryEmail }));
  admits(createUnit('/CAMPUS-commander-root', 'x'));
  admits(deleteUnit(path));
  admits(deleteUnit(`${ROOT}/x`), { root: ROOT.toUpperCase() });
  refuses(deleteUser({ orgUnitPath: '/REAL STAFF' }), 'unit');
});

test('guard: an encoded path takes no write', () => {
  for (const path of [
    `${ROOT}%2FCC School 1`,
    `${ROOT}/%2e%2e/Real Staff`,
    `${ROOT}/..%2FReal Staff`,
    `${ROOT}/../Real Staff`,
    `${ROOT}/./x`,
    `${ROOT}/..\\Real Staff`,
  ]) {
    refuses(createUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUser({ orgUnitPath: path }), 'unit');
    refuses(createUnit(path, 'x'), 'unit');
    refuses(deleteUnit(path), 'unit');
  }
  for (const name of ['..', '%2e%2e', '../../Real Staff', 'a/b'])
    refuses(createUnit(ROOT, name), 'unit');
  // The URL names another path than the read.
  for (const path of [
    '/Real%20Staff',
    '/campus-commander-root%2F..%2FReal%20Staff',
    '/campus-commander-root/%2e%2e/Real%20Staff',
    '',
  ])
    refuses(
      { ...deleteUnit(`${ROOT}/CC School 1`), url: `${units}${path}` },
      'kind',
    );
});

test('guard: an empty path takes no write', () => {
  for (const path of ['/', '//', `${ROOT}/`, `${ROOT}//x`, `/${ROOT}/x`]) {
    refuses(createUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUnit(path), 'unit');
  }
  for (const path of ['', null, undefined])
    refuses(createUser({ orgUnitPath: path }), 'unit');
  refuses(createUnit(ROOT, ''), 'unit');
  // An empty root admits nothing. It never admits the whole domain.
  for (const root of ['', '/', undefined]) {
    refuses(createUser(), 'unit', { root });
    refuses(deleteUser(), 'unit', { root });
    refuses(deleteUnit(`${ROOT}/CC School 1`), 'unit', { root });
  }
});

test('guard: a delete needs a fresh read of the same user', () => {
  refuses({ ...deleteUser(), fresh: undefined }, 'kind');
  refuses({ ...deleteUser(), url: `${users}/test-8` }, 'kind');
  refuses({ ...deleteUnit(`${ROOT}/x`), fresh: undefined }, 'kind');
  refuses({ ...deleteCategory(), fresh: undefined }, 'category');
});

test('guard: an administrator, the subject, and an incomplete read take no delete', () => {
  refuses(deleteUser({ isAdmin: true }), 'user-is-administrator');
  refuses(deleteUser({ isDelegatedAdmin: true }), 'user-is-administrator');
  refuses(deleteUser({ aliases: [SUBJECT] }), 'user-is-delegated-subject');
  for (const name of ['primaryEmail', 'orgUnitPath', 'isAdmin', 'suspended'])
    refuses(deleteUser({ [name]: undefined }), 'account-read-incomplete');
});

test('guard: no administrator, alias, group, role, domain, or change request leaves', () => {
  const user = `${users}/test-7`;
  const customer = `${BASE_URL}/customer/my_customer`;
  const { fresh } = deleteUser();
  for (const [method, url] of [
    ['PATCH', user],
    ['PUT', user],
    ['POST', `${user}/makeAdmin`],
    ['POST', `${user}/undelete`],
    ['POST', `${user}/signOut`],
    ['POST', `${user}/aliases`],
    ['DELETE', `${user}/aliases/x`],
    ['PUT', `${user}/photos/thumbnail`],
    ['DELETE', users],
    ['POST', `${BASE_URL}/groups`],
    ['POST', `${BASE_URL}/groups/x/members`],
    ['POST', `${customer}/roleassignments`],
    ['POST', `${customer}/roles`],
    ['POST', `${customer}/domains`],
    ['PUT', `${schemas}/${CATEGORY}`],
    ['DELETE', schemas],
  ])
    refuses({ method, url, fresh, data: { suspended: true } }, 'kind');
  for (const url of [`${BASE_URL}/groups`, `${user}/aliases`, `${units}/x`])
    refuses({ method: 'GET', url }, 'read');
});

test('guard: a create holds only the fields of a made-up person', () => {
  const values = personOf(7, scope).customSchemas[CATEGORY];
  for (const change of [
    { recoveryEmail: 'x@example.org' },
    { recoveryPhone: '+15550100' },
    { phones: [] },
    { emails: [] },
    { isAdmin: true },
    { name: { givenName: 'x', familyName: 'x', displayName: 'x' } },
    { customSchemas: { RealCategory: { x: 1 } } },
    { customSchemas: { [CATEGORY]: values, RealCategory: { x: 1 } } },
    { customSchemas: { [CATEGORY]: { ...values, Other: 'x' } } },
  ])
    refuses(createUser(change), 'body');
  refuses({ ...createUnit(ROOT, 'x'), data: { parentOrgUnitId: 'x' } }, 'body');
  // This parameter lets Google replace an account that exists.
  const params = { resolveConflictAccount: true };
  refuses({ ...createUser(), params }, 'parameter');
});

test('guard: only the category CcScale with its own five fields takes a write', () => {
  assert.equal(CATEGORY, 'CcScale');
  for (const change of [
    { schemaName: 'RealCategory' },
    { fields: fields.slice(1) },
    { fields: [...fields, { fieldName: 'Real', fieldType: 'STRING' }] },
    { fields: fields.map((field) => ({ ...field, fieldType: 'STRING' })) },
  ]) {
    refuses(createCategory(change), 'category');
    refuses(deleteCategory(change), 'category');
  }
  const url = `${schemas}/RealCategory`;
  refuses({ ...deleteCategory(), url }, 'kind');
  // The order of the fields in an answer decides nothing.
  admits(deleteCategory({ fields: [...fields].reverse() }));
});
