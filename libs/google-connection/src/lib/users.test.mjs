import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { JWT, OAuth2Client } from 'google-auth-library';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import { GoogleBatchService } from './batch.ts';
import {
  CATEGORY_PART_ID,
  GoogleCategoryWriter,
  GoogleUserReader,
  GoogleUserWriter,
  USER_VALUES_PART_ID,
  userAccountWriteBodySchema,
  userImportWriteBodySchema,
  userObservation,
  userValueWriteBodySchema,
} from './users.ts';
import { fakeGoogle, testClock } from './batch-fake.mjs';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const credential = {
  subject: 'fixture@example.invalid',
  serviceAccount: {
    client_email: 'fixture@project.iam.gserviceaccount.com',
    private_key: privateKey,
    private_key_id: 'fixture',
  },
};
const userScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-inventory',
).scope;
const schemaScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-schemas',
).scope;
const schemaWriteScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-schema-changes',
).scope;
const userWriteScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-changes',
).scope;
const signOutScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-sign-out',
).scope;
const roleScope = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'user-role-read',
).scope;

/** Record the token and API requests of a direct read. */
function stub(t, pages) {
  const calls = [];
  const scopes = [];
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    scopes.push(...this.scopes);
    return { token: 'private-fixture-token' };
  });
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return { scopes: [...this.scopes], expiry_date: Date.now() + 3_500_000 };
  });
  t.mock.method(OAuth2Client.prototype, 'request', async (options) => {
    calls.push(options);
    const next = pages.shift();
    if (next instanceof Error || (next && next.response)) throw next;
    return { data: next };
  });
  return { calls, scopes };
}

async function collect(iterable) {
  const pages = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

const fastBatch = () =>
  new GoogleBatchService({ sleep: async () => undefined, random: () => 0 });
const signal = () => AbortSignal.timeout(5000);

function stubBatch(t, answer, options) {
  const google = fakeGoogle(answer, options);
  const scopes = [];
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    scopes.push(...this.scopes);
    return { token: 'private-fixture-token' };
  });
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return { scopes: [...this.scopes], expiry_date: Date.now() + 3_500_000 };
  });
  t.mock.method(OAuth2Client.prototype, 'request', (options) =>
    google.client.request(options),
  );
  return { google, scopes };
}

const resource = (id, extra = {}) => ({
  id,
  primaryEmail: `${id}@example.org`,
  orgUnitPath: '/Students',
  suspended: false,
  archived: false,
  lastLoginTime: '2026-03-01T10:00:00.000Z',
  creationTime: '2025-08-20T09:00:00.000Z',
  isEnrolledIn2Sv: false,
  ...extra,
});

test('user pages follow page tokens and map each Google field', async (t) => {
  const { calls, scopes } = stub(t, [
    {
      nextPageToken: 'page-2',
      users: [
        resource('u1', {
          name: {
            givenName: 'Ada',
            familyName: 'Lovelace',
            fullName: 'Ada Lovelace',
          },
          suspended: true,
          suspensionReason: 'ADMIN',
          archived: true,
          isEnrolledIn2Sv: true,
          isAdmin: true,
          isDelegatedAdmin: true,
          aliases: ['a.lovelace@example.org'],
          organizations: [
            { department: 'Office', title: 'Clerk' },
            { primary: true, department: 'Science', title: 'Teacher' },
          ],
          customSchemas: {
            StudentInfo: {
              GradeLevel: 7,
              Programs: [{ value: 'Robotics', type: 'work' }],
            },
          },
        }),
        resource('u2', {
          // Google reports a user that never signed in at the Unix epoch.
          lastLoginTime: '1970-01-01T00:00:00.000Z',
        }),
      ],
    },
    { users: [resource('u3', { orgUnitPath: '/' })] },
  ]);
  const pages = await collect(
    new GoogleUserReader().userPages(credential, 'C0123456', signal()),
  );
  assert.deepEqual(scopes, [userScope]);
  assert.deepEqual(
    pages.map((page) => page.map((user) => user.userId)),
    [['u1', 'u2'], ['u3']],
  );
  const [first, second, third] = [...pages[0], ...pages[1]];
  assert.deepEqual(
    {
      userId: first.userId,
      primaryEmail: first.primaryEmail,
      orgUnitPath: first.orgUnitPath,
      givenName: first.givenName,
      familyName: first.familyName,
      fullName: first.fullName,
      suspended: first.suspended,
      suspensionReason: first.suspensionReason,
      archived: first.archived,
      twoStepEnrolled: first.twoStepEnrolled,
      isAdmin: first.isAdmin,
      isDelegatedAdmin: first.isDelegatedAdmin,
      department: first.department,
      title: first.title,
      aliases: first.aliases,
    },
    {
      userId: 'u1',
      primaryEmail: 'u1@example.org',
      orgUnitPath: '/Students',
      givenName: 'Ada',
      familyName: 'Lovelace',
      fullName: 'Ada Lovelace',
      suspended: true,
      suspensionReason: 'ADMIN',
      archived: true,
      twoStepEnrolled: true,
      isAdmin: true,
      isDelegatedAdmin: true,
      department: 'Science',
      title: 'Teacher',
      aliases: ['a.lovelace@example.org'],
    },
  );
  assert.deepEqual(first.customSchemas, {
    StudentInfo: {
      GradeLevel: 7,
      Programs: [{ value: 'Robotics', type: 'work' }],
    },
  });
  assert.equal(first.lastLoginTime, '2026-03-01T10:00:00.000Z');
  assert.equal(second.lastLoginTime, null, 'the epoch is no sign-in');
  assert.equal(second.givenName, null);
  assert.equal(second.department, null);
  assert.equal(second.title, null);
  assert.deepEqual(second.customSchemas, {});
  assert.equal(third.orgUnitPath, '/');
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    'https://admin.googleapis.com/admin/directory/v1/users',
  );
  assert.deepEqual(calls[0].params, {
    customer: 'C0123456',
    projection: 'full',
    maxResults: 500,
    fields:
      'nextPageToken,users(id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,suspensionReason,archived,lastLoginTime,creationTime,isEnrolledIn2Sv,isAdmin,isDelegatedAdmin,organizations(primary,department,title),aliases,customSchemas)',
  });
  assert.equal(calls[1].params.pageToken, 'page-2');
});

test('a missing admin flag reads false and a user with both flags reads both', () => {
  // The mask asks for both flags, and Google omits a false flag from the resource.
  const plain = userObservation(resource('u4'));
  assert.equal(plain.isAdmin, false);
  assert.equal(plain.isDelegatedAdmin, false);
  const delegated = userObservation(resource('u5', { isDelegatedAdmin: true }));
  assert.equal(delegated.isAdmin, false);
  assert.equal(delegated.isDelegatedAdmin, true);
  const superAdmin = userObservation(resource('u6', { isAdmin: true }));
  assert.equal(superAdmin.isAdmin, true);
  assert.equal(superAdmin.isDelegatedAdmin, false);
  // A user that holds both flags keeps both, so the role expression reads it as a super admin.
  const both = userObservation(
    resource('u7', { isAdmin: true, isDelegatedAdmin: true }),
  );
  assert.equal(both.isAdmin, true);
  assert.equal(both.isDelegatedAdmin, true);
});

test('user pages keep legal own __proto__ category and field keys', async (t) => {
  const raw = JSON.parse(
    '{"__proto__":{"__proto__":"alpha","Grade":7},"StudentInfo":{"__proto__":"beta","Grade":8}}',
  );
  stub(t, [{ users: [resource('u1', { customSchemas: raw })] }]);
  const pages = await collect(
    new GoogleUserReader().userPages(credential, 'C0123456', signal()),
  );
  const user = pages[0][0];
  // The raw object, its reserved category, and its reserved field stay own keys.
  assert.deepEqual(user.customSchemas, raw);
  assert.deepEqual(Object.keys(user.customSchemas).sort(), [
    'StudentInfo',
    '__proto__',
  ]);
  const reserved = user.customSchemas['__proto__'];
  assert.deepEqual(Object.keys(reserved).sort(), ['Grade', '__proto__']);
  assert.equal(reserved['__proto__'], 'alpha');
  // Neither parse changes an object prototype.
  assert.equal(Object.getPrototypeOf(user.customSchemas), Object.prototype);
  assert.equal(Object.getPrototypeOf(reserved), Object.prototype);
  assert.equal(Object.getPrototypeOf(raw), Object.prototype);
  assert.equal(Object.getPrototypeOf(raw['__proto__']), Object.prototype);
});

test('user pages fail a resource without a user ID or org unit path', async (t) => {
  for (const broken of [
    { ...resource('u1'), id: undefined },
    { ...resource('u1'), orgUnitPath: 'Students' },
  ]) {
    stub(t, [{ users: [broken] }]);
    await assert.rejects(
      collect(
        new GoogleUserReader().userPages(credential, 'C0123456', signal()),
      ),
      { name: 'GoogleConnectionError', code: 'invalid-response' },
    );
    t.mock.restoreAll();
  }
});

test('user pages reject a customer ID that Google cannot hold', () => {
  assert.throws(
    () => new GoogleUserReader().userPages(credential, 'C01', signal()),
    (error) => error.name === 'ZodError',
  );
});

test('users reads each requested user once and reports a missing user', async (t) => {
  const { google, scopes } = stubBatch(t, (part) =>
    part.key === 'u/missing'
      ? {
          status: 404,
          body: { error: { code: 404, message: 'Resource Not Found' } },
        }
      : { status: 200, body: resource(part.key) },
  );
  const result = await new GoogleUserReader({
    batch: fastBatch(),
  }).users(credential, 'C0123456', ['u1', 'u/missing', 'u1'], signal());
  assert.deepEqual(scopes, [userScope]);
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path, part.query]),
    [
      [
        'GET',
        '/admin/directory/v1/users/u1',
        { projection: 'full', fields: expectFields() },
      ],
      [
        'GET',
        '/admin/directory/v1/users/u%2Fmissing',
        { projection: 'full', fields: expectFields() },
      ],
    ],
  );
  assert.deepEqual(
    result.users.map((user) => user.userId),
    ['u1'],
  );
  assert.deepEqual(result.missing, ['u/missing']);
});

test('a batched user read keeps legal own __proto__ category and field keys', async (t) => {
  const raw = JSON.parse(
    '{"__proto__":{"__proto__":"alpha","Grade":7},"StudentInfo":{"__proto__":"beta","Grade":8}}',
  );
  stubBatch(t, () => ({
    status: 200,
    body: resource('u1', { customSchemas: raw }),
  }));
  const result = await new GoogleUserReader({
    batch: fastBatch(),
  }).users(credential, 'C0123456', ['u1'], signal());
  const user = result.users[0];
  assert.deepEqual(user.customSchemas, raw);
  const reserved = user.customSchemas['__proto__'];
  assert.equal(Object.keys(reserved).length, 2);
  assert.equal(reserved['__proto__'], 'alpha');
  assert.equal(Object.getPrototypeOf(user.customSchemas), Object.prototype);
  assert.equal(Object.getPrototypeOf(reserved), Object.prototype);
  assert.equal(Object.getPrototypeOf(raw), Object.prototype);
});

test('users reads at most 100 users in one batch envelope', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key),
  }));
  const ids = Array.from({ length: 101 }, (_, index) => `u${index + 1}`);
  const result = await new GoogleUserReader({
    batch: fastBatch(),
  }).users(credential, 'C0123456', ids, signal());
  assert.deepEqual(
    google.sent.map((envelope) => envelope.length),
    [100, 1],
  );
  assert.deepEqual(
    result.users.map((user) => user.userId),
    ids,
  );
});

test('users retries a quota answer on its own part', async (t) => {
  let throttled = false;
  const { google } = stubBatch(t, (part) => {
    if (part.key === 'u1' && !throttled) {
      throttled = true;
      return {
        status: 403,
        body: {
          error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] },
        },
      };
    }
    return { status: 200, body: resource(part.key) };
  });
  const result = await new GoogleUserReader({
    batch: fastBatch(),
  }).users(credential, 'C0123456', ['u1', 'u2'], signal());
  assert.deepEqual(google.keys(), [['u1', 'u2'], ['u1']]);
  assert.deepEqual(
    result.users.map((user) => user.userId),
    ['u1', 'u2'],
  );
});

test('users surfaces a final denied part as the Google failure', async (t) => {
  stubBatch(t, () => ({
    status: 403,
    body: { error: { code: 403, errors: [{ reason: 'forbidden' }] } },
  }));
  await assert.rejects(
    new GoogleUserReader({ batch: fastBatch() }).users(
      credential,
      'C0123456',
      ['u1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
});

const expectFields = () =>
  'id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,suspensionReason,archived,lastLoginTime,creationTime,isEnrolledIn2Sv,isAdmin,isDelegatedAdmin,organizations(primary,department,title),aliases,customSchemas';

const category = (schemaName, extra = {}) => ({
  kind: 'admin#directory#schema',
  etag: `"${schemaName}-1"`,
  schemaId: `${schemaName}Id==`,
  schemaName,
  displayName: `${schemaName} display`,
  fields: [
    {
      fieldId: `${schemaName}-field`,
      fieldName: 'GradeLevel',
      displayName: 'Grade level',
      fieldType: 'INT64',
      numericIndexingSpec: { minValue: 0 },
    },
  ],
  ...extra,
});

test('categories reads the list with the schema scope and applies the field defaults', async (t) => {
  const { calls, scopes } = stub(t, [
    { schemas: [category('StudentInfo'), category('StaffInfo')] },
  ]);
  const categories = await new GoogleUserReader().categories(
    credential,
    'C0123456',
    signal(),
  );
  assert.deepEqual(scopes, [schemaScope]);
  assert.equal(
    calls[0].url,
    'https://admin.googleapis.com/admin/directory/v1/customer/C0123456/schemas',
  );
  assert.deepEqual(calls[0].params, {
    fields:
      'schemas(schemaId,schemaName,displayName,etag,fields(fieldId,fieldName,displayName,fieldType,multiValued,indexed,readAccessType,numericIndexingSpec(minValue,maxValue)))',
  });
  assert.deepEqual(
    categories.map((entry) => entry.schemaName),
    ['StudentInfo', 'StaffInfo'],
  );
  assert.deepEqual(categories[0], {
    schemaId: 'StudentInfoId==',
    schemaName: 'StudentInfo',
    displayName: 'StudentInfo display',
    etag: '"StudentInfo-1"',
    fields: [
      {
        fieldId: 'StudentInfo-field',
        fieldName: 'GradeLevel',
        displayName: 'Grade level',
        fieldType: 'INT64',
        multiValued: false,
        indexed: true,
        readAccessType: 'ALL_DOMAIN_USERS',
        numericIndexingSpec: { minValue: 0, maxValue: null },
      },
    ],
  });
});

test('categories accepts an account without a category', async (t) => {
  stub(t, [{ schemas: [] }]);
  assert.deepEqual(
    await new GoogleUserReader().categories(credential, 'C0123456', signal()),
    [],
  );
});

test('categories fails a category without an attribute', async (t) => {
  stub(t, [{ schemas: [{ ...category('StudentInfo'), fields: [] }] }]);
  await assert.rejects(
    new GoogleUserReader().categories(credential, 'C0123456', signal()),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
});

test('a category read encodes the opaque schema ID as one path segment', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo', {
      schemaId: 'ab/c+d==',
      schemaName: 'StudentInfo',
    }),
  }));
  const entry = await new GoogleUserReader({
    batch: fastBatch(),
  }).category(credential, 'C0123456', 'ab/c+d==', signal());
  assert.deepEqual(scopes, [schemaScope]);
  // The allowlist admits the encoded segment as one segment, and the part keeps
  // the percent escapes on the wire.
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path, part.query]),
    [
      [
        'GET',
        '/admin/directory/v1/customer/C0123456/schemas/ab%2Fc%2Bd%3D%3D',
        {},
      ],
    ],
  );
  assert.equal(entry.schemaId, 'ab/c+d==');
  assert.equal(entry.schemaName, 'StudentInfo');
});

test('a category read reports a missing category as null', async (t) => {
  stubBatch(t, () => ({
    status: 404,
    body: { error: { code: 404, message: 'Resource Not Found: schemaKey' } },
  }));
  assert.equal(
    await new GoogleUserReader({
      batch: fastBatch(),
    }).category(credential, 'C0123456', 'missing==', signal()),
    null,
  );
});

test('a category read retries a quota answer and then answers the category', async (t) => {
  let throttled = false;
  const { google } = stubBatch(t, () => {
    if (!throttled) {
      throttled = true;
      return {
        status: 403,
        body: {
          error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] },
        },
      };
    }
    return { status: 200, body: category('StudentInfo') };
  });
  const entry = await new GoogleUserReader({
    batch: fastBatch(),
  }).category(credential, 'C0123456', 'StudentInfoId==', signal());
  assert.deepEqual(google.sent.length, 2);
  assert.equal(entry.schemaName, 'StudentInfo');
});

/** The complete write body of B section 6.1, as a plan builds it. */
const writeBody = (extra = {}) => ({
  schemaName: 'StudentInfo',
  displayName: 'Student information',
  fields: [
    {
      fieldName: 'GradeLevel',
      displayName: 'Grade level',
      fieldType: 'INT64',
      multiValued: false,
      indexed: true,
      readAccessType: 'ALL_DOMAIN_USERS',
      numericIndexingSpec: { minValue: 0, maxValue: 12 },
    },
  ],
  ...extra,
});

test('a category insert leaves as one POST part with the write scope and no If-Match', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo', { schemaId: 'newSchemaId==' }),
  }));
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).insertCategory(credential, 'C0123456', writeBody(), signal());
  assert.deepEqual(scopes, [schemaWriteScope]);
  assert.equal(google.sent.length, 1, 'the insert sends one batch');
  assert.equal(google.sent[0].length, 1, 'one operation is one part');
  const [part] = google.sent[0];
  assert.equal(part.method, 'POST');
  assert.equal(part.path, '/admin/directory/v1/customer/C0123456/schemas');
  assert.equal(
    part.headers['if-match'],
    undefined,
    'an insert carries no If-Match',
  );
  assert.deepEqual(part.body, writeBody());
  const created = result.succeeded.get(CATEGORY_PART_ID)?.[0];
  assert.equal(created.schemaId, 'newSchemaId==');
  assert.equal(created.schemaName, 'StudentInfo');
  assert.deepEqual([...result.failed.keys()], []);
});

test('a refused send gate stops the category request after the token mint (R4)', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo'),
  }));
  let gates = 0;
  await assert.rejects(
    new GoogleCategoryWriter({ batch: fastBatch() }).insertCategory(
      credential,
      'C0123456',
      writeBody(),
      signal(),
      async () => {
        gates += 1;
        return false;
      },
    ),
    { name: 'CategorySendRefused' },
  );
  assert.equal(gates, 1, 'the gate runs once');
  // The token minted before the gate, and the refused gate sent no batch.
  assert.deepEqual(scopes, [schemaWriteScope]);
  assert.equal(google.sent.length, 0, 'a refused gate sends no request');
});

test('a passing send gate leaves the category insert as the one POST part (control)', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo'),
  }));
  let gates = 0;
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).insertCategory(credential, 'C0123456', writeBody(), signal(), async () => {
    gates += 1;
    return true;
  });
  assert.equal(gates, 1);
  assert.equal(google.sent.length, 1);
  assert.equal(
    result.succeeded.get(CATEGORY_PART_ID)?.[0].schemaName,
    'StudentInfo',
  );
});

test('a category update leaves as one PUT part with the plan etag in If-Match', async (t) => {
  const body = writeBody({
    displayName: 'Student records',
    fields: [{ ...writeBody().fields[0], fieldId: 'StudentInfo-field' }],
  });
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo', {
      etag: '"StudentInfo-2"',
      schemaId: 'StudentInfoId==',
    }),
  }));
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).updateCategory(
    credential,
    'C0123456',
    'StudentInfoId==',
    '"StudentInfo-1"',
    body,
    signal(),
  );
  assert.deepEqual(scopes, [schemaWriteScope]);
  assert.equal(google.sent[0].length, 1);
  const [part] = google.sent[0];
  assert.equal(part.method, 'PUT');
  assert.equal(
    part.path,
    '/admin/directory/v1/customer/C0123456/schemas/StudentInfoId%3D%3D',
  );
  assert.equal(part.headers['if-match'], '"StudentInfo-1"');
  assert.deepEqual(part.body, body);
  const updated = result.succeeded.get(CATEGORY_PART_ID)?.[0];
  assert.equal(updated.etag, '"StudentInfo-2"');
});

test('a category delete leaves as one DELETE part with the plan etag in If-Match', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({ status: 204 }));
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).deleteCategory(
    credential,
    'C0123456',
    'StudentInfoId==',
    '"StudentInfo-1"',
    signal(),
  );
  assert.deepEqual(scopes, [schemaWriteScope]);
  assert.equal(google.sent[0].length, 1);
  const [part] = google.sent[0];
  assert.equal(part.method, 'DELETE');
  assert.equal(
    part.path,
    '/admin/directory/v1/customer/C0123456/schemas/StudentInfoId%3D%3D',
  );
  assert.equal(part.headers['if-match'], '"StudentInfo-1"');
  assert.deepEqual(result.succeeded.get(CATEGORY_PART_ID), [null]);
});

test('a schema ID with /, +, and = stays one percent-encoded path segment', async (t) => {
  const { google } = stubBatch(t, (part) =>
    part.method === 'DELETE'
      ? { status: 204 }
      : {
          status: 200,
          body: category('StudentInfo', { schemaId: 'ab/c+d==' }),
        },
  );
  const writer = new GoogleCategoryWriter({ batch: fastBatch() });
  await writer.updateCategory(
    credential,
    'C0123456',
    'ab/c+d==',
    '"etag"',
    writeBody(),
    signal(),
  );
  await writer.deleteCategory(
    credential,
    'C0123456',
    'ab/c+d==',
    '"etag"',
    signal(),
  );
  const paths = google.sent.map((round) => round.map((part) => part.path));
  assert.deepEqual(paths, [
    ['/admin/directory/v1/customer/C0123456/schemas/ab%2Fc%2Bd%3D%3D'],
    ['/admin/directory/v1/customer/C0123456/schemas/ab%2Fc%2Bd%3D%3D'],
  ]);
  assert.ok(
    paths.flat().every((path) => !path.includes('+') && !path.includes('=')),
    'no raw delimiter leaves the process',
  );
});

test('a transient answer to a category insert ends without a retry', async (t) => {
  const { google } = stubBatch(t, () => ({ status: 503 }));
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).insertCategory(credential, 'C0123456', writeBody(), signal());
  assert.equal(google.sent.length, 1, 'an unsafe POST never repeats');
  const failed = result.failed.get(CATEGORY_PART_ID);
  assert.equal(failed.kind, 'transient');
  assert.equal(failed.status, 503);
  assert.equal(failed.attempts.transient, 0);
});

test('a quota answer to a category insert keeps its retries', async (t) => {
  let throttled = false;
  const { google } = stubBatch(t, () => {
    if (!throttled) {
      throttled = true;
      return {
        status: 403,
        body: {
          error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] },
        },
      };
    }
    return { status: 200, body: category('StudentInfo') };
  });
  const result = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).insertCategory(credential, 'C0123456', writeBody(), signal());
  assert.equal(google.sent.length, 2, 'the quota answer retries the part');
  assert.equal(
    result.succeeded.get(CATEGORY_PART_ID)?.[0].schemaName,
    'StudentInfo',
  );
});

test('a category read through the writer keeps its read scope and one GET part', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo', { schemaId: 'ab/c+d==' }),
  }));
  const entry = await new GoogleCategoryWriter({
    batch: fastBatch(),
  }).category(credential, 'C0123456', 'ab/c+d==', signal());
  assert.deepEqual(scopes, [schemaScope]);
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path]),
    [['GET', '/admin/directory/v1/customer/C0123456/schemas/ab%2Fc%2Bd%3D%3D']],
  );
  assert.equal(entry.schemaId, 'ab/c+d==');
});

test('a write body that Google cannot accept never leaves the process', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 200,
    body: category('StudentInfo'),
  }));
  const writer = new GoogleCategoryWriter({ batch: fastBatch() });
  for (const body of [
    writeBody({ fields: [] }),
    writeBody({ schemaName: '' }),
    writeBody({
      fields: [{ ...writeBody().fields[0], fieldType: 'TEXT' }],
    }),
    writeBody({
      fields: [{ ...writeBody().fields[0], unknownKey: true }],
    }),
  ])
    await assert.rejects(
      writer.insertCategory(credential, 'C0123456', body, signal()),
      { name: 'ZodError' },
    );
  assert.equal(google.sent.length, 0, 'a refused body sends no batch');
});

/** One value write of the value job, as the worker builds it. */
const valueWrite = (userId, customSchemas) => ({ userId, customSchemas });

test('a masked custom read leaves as one GET part with the read scope and the mask', async (t) => {
  const values = { StudentInfo: { Homeroom: 'B12', Programs: null } };
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1', { customSchemas: values }),
  }));
  const read = await new GoogleUserWriter({ batch: fastBatch() }).userValues(
    credential,
    'u1',
    ['StudentInfo', 'StudentInfo'],
    signal(),
  );
  assert.deepEqual(scopes, [userScope]);
  assert.equal(google.sent.length, 1, 'one read is one batch');
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path, part.query]),
    [
      [
        'GET',
        '/admin/directory/v1/users/u1',
        { projection: 'custom', customFieldMask: 'StudentInfo' },
      ],
    ],
  );
  assert.deepEqual(read, values);
});

test('a masked custom read without values answers an empty object on a 200', async (t) => {
  stubBatch(t, () => ({ status: 200, body: resource('u1') }));
  assert.deepEqual(
    await new GoogleUserReader({ batch: fastBatch() }).userValues(
      credential,
      'u1',
      ['DeviceProgram'],
      signal(),
    ),
    {},
  );
});

test('a custom read that answers 400 invalid fails instead of an empty value set (C10)', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 400,
    body: { error: { code: 400, errors: [{ reason: 'invalid' }] } },
  }));
  await assert.rejects(
    new GoogleUserWriter({ batch: fastBatch() }).userValues(
      credential,
      'u1',
      ['NoSuchCategory'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'request-failed' },
  );
  assert.equal(google.sent.length, 1, 'the read left as one part');
});

test('a masked custom read of a missing user answers null', async (t) => {
  stubBatch(t, () => ({
    status: 404,
    body: { error: { code: 404, errors: [{ reason: 'notFound' }] } },
  }));
  assert.equal(
    await new GoogleUserReader({ batch: fastBatch() }).userValues(
      credential,
      'missing',
      ['StudentInfo'],
      signal(),
    ),
    null,
  );
});

test('a body without a null leaves as one PATCH part with the write scope', async (t) => {
  const values = { StudentInfo: { Homeroom: 'B12' } };
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1', { customSchemas: values }),
  }));
  const result = await new GoogleUserWriter({
    batch: fastBatch(),
  }).writeValues(credential, [valueWrite('u1', values)], signal());
  assert.deepEqual(scopes, [userWriteScope]);
  assert.equal(google.sent.length, 1, 'one operation is one part');
  const [part] = google.sent[0];
  assert.equal(part.method, 'PATCH');
  assert.equal(part.path, '/admin/directory/v1/users/u1');
  assert.deepEqual(part.query, {}, 'a write names no projection');
  assert.deepEqual(part.body, { customSchemas: values });
  assert.equal(part.headers['if-match'], undefined);
  assert.deepEqual(result.succeeded.get('u1')?.[0].customSchemas, values);
  assert.deepEqual([...result.failed.keys()], []);
});

test('a body with a null leaves as users.update with the same body (C9)', async (t) => {
  const values = { StudentInfo: { Homeroom: null } };
  const { google } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1', { customSchemas: {} }),
  }));
  await new GoogleUserWriter({ batch: fastBatch() }).writeValues(
    credential,
    [valueWrite('u1', values)],
    signal(),
  );
  const [part] = google.sent[0];
  assert.equal(part.method, 'PUT');
  assert.equal(part.path, '/admin/directory/v1/users/u1');
  assert.deepEqual(part.body, { customSchemas: values });
});

test('one batch holds a PATCH for a set body and a PUT for a clear body', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key, {
      customSchemas: part.body.customSchemas,
    }),
  }));
  const result = await new GoogleUserWriter({
    batch: fastBatch(),
  }).writeValues(
    credential,
    [
      valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } }),
      valueWrite('u2', { StudentInfo: { Programs: null } }),
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0].map((part) => [part.key, part.method]),
    [
      ['u1', 'PATCH'],
      ['u2', 'PUT'],
    ],
  );
  assert.deepEqual([...result.succeeded.keys()].sort(), ['u1', 'u2']);
});

test('a missing user fails only its part (batch decisions 91-93)', async (t) => {
  const { google } = stubBatch(t, (part) =>
    part.key === 'missing'
      ? {
          status: 404,
          body: { error: { code: 404, errors: [{ reason: 'notFound' }] } },
        }
      : {
          status: 200,
          body: resource(part.key, { customSchemas: part.body.customSchemas }),
        },
  );
  const result = await new GoogleUserWriter({
    batch: fastBatch(),
  }).writeValues(
    credential,
    [
      valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } }),
      valueWrite('missing', { StudentInfo: { Homeroom: 'B13' } }),
    ],
    signal(),
  );
  assert.deepEqual([...result.succeeded.keys()], ['u1']);
  const failed = result.failed.get('missing');
  assert.equal(failed.kind, 'not-found');
  assert.equal(failed.status, 404);
  assert.equal(google.sent.length, 1, 'both parts left in one batch');
});

test('a user ID with / stays one percent-encoded path segment', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1', { id: 'u/1' }),
  }));
  await new GoogleUserWriter({ batch: fastBatch() }).writeValues(
    credential,
    [valueWrite('u/1', { StudentInfo: { Homeroom: 'B12' } })],
    signal(),
  );
  assert.equal(google.sent[0][0].path, '/admin/directory/v1/users/u%2F1');
});

test('a value write outside the shape never leaves the process', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1'),
  }));
  const writer = new GoogleUserWriter({ batch: fastBatch() });
  for (const write of [
    valueWrite('', { StudentInfo: { Homeroom: 'B12' } }),
    valueWrite('u1', { StudentInfo: null }),
    { ...valueWrite('u1', {}), extra: true },
  ])
    await assert.rejects(writer.writeValues(credential, [write], signal()), {
      name: 'ZodError',
    });
  // One operation for each user: a repeated user never drops a write here.
  await assert.rejects(
    writer.writeValues(
      credential,
      [
        valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } }),
        valueWrite('u1', { StudentInfo: { Homeroom: 'B13' } }),
      ],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0, 'a refused write sends no batch');
});

test('the value write body schema admits a null value and refuses another key', () => {
  assert.deepEqual(
    userValueWriteBodySchema.parse({
      customSchemas: { StudentInfo: { Homeroom: null } },
    }),
    { customSchemas: { StudentInfo: { Homeroom: null } } },
  );
  assert.equal(
    userValueWriteBodySchema.safeParse({
      customSchemas: { StudentInfo: { Homeroom: 'B12' } },
      fields: 'x',
    }).success,
    false,
  );
});

test('a user value read keeps its part ID', () => {
  assert.equal(USER_VALUES_PART_ID, 'values');
});

/** The four bodies of an account write (S4 design sections 1 and 9). */
const accountBodies = [
  { suspended: true },
  { suspended: false },
  { orgUnitPath: '/Schools/B' },
  { changePasswordAtNextLogin: true },
];
const statusMask = ['suspended', 'suspensionReason', 'orgUnitPath'];

/** Write one account body for each user and answer the batch result. */
const writeAccounts = (writes, ...gate) =>
  new GoogleUserWriter({ batch: fastBatch() }).writeAccounts(
    credential,
    writes,
    signal(),
    ...gate,
  );
/** Read the masked account fields of each user. */
const accountReads = (userIds, fields) =>
  new GoogleUserWriter({ batch: fastBatch() }).accountReads(
    credential,
    userIds,
    fields,
    signal(),
  );

test('each account body leaves as one PATCH part with the write scope and no query', async (t) => {
  const { google, scopes } = stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key),
  }));
  for (const body of accountBodies)
    await writeAccounts([{ userId: 'u1', body }]);
  assert.deepEqual(
    google.sent.map((parts) =>
      parts.map(({ method, path, query, body }) => ({
        method,
        path,
        query,
        body,
      })),
    ),
    accountBodies.map((body) => [
      {
        method: 'PATCH',
        path: '/admin/directory/v1/users/u1',
        query: {},
        body,
      },
    ]),
  );
  assert.deepEqual(
    scopes,
    accountBodies.map(() => userWriteScope),
  );
});

test('one account write sends one part for each user behind one gate call', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key, { suspended: true }),
  }));
  const gates = [];
  const events = [];
  const result = await writeAccounts(
    ['u1', 'u2'].map((userId) => ({ userId, body: { suspended: true } })),
    async (ids) => {
      gates.push([[...ids], google.sent.length]);
      return true;
    },
    (event) => {
      events.push([event.id, event.outcome.kind]);
    },
  );
  assert.deepEqual(gates, [[['u1', 'u2'], 0]], 'the gate precedes the request');
  assert.deepEqual(google.keys(), [['u1', 'u2']]);
  assert.deepEqual([...result.succeeded.keys()].sort(), ['u1', 'u2']);
  assert.deepEqual(events.sort(), [
    ['u1', 'success'],
    ['u2', 'success'],
  ]);
  // A refused gate sends no part.
  await assert.rejects(
    writeAccounts([{ userId: 'u1', body: { suspended: true } }], async () => {
      return false;
    }),
    { name: 'ValueSendRefused' },
  );
  assert.equal(google.sent.length, 1);
});

test('an account write refuses each other body before a request', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1'),
  }));
  const refused = [
    {},
    null,
    { suspended: true, orgUnitPath: '/Schools/B' },
    { suspended: false, changePasswordAtNextLogin: true },
    // Each other property of a user, alone and beside each admitted field.
    ...[
      ['password', 'example-only'],
      ['primaryEmail', 'other@example.org'],
      ['customSchemas', {}],
      ['archived', true],
    ].flatMap(([key, value]) =>
      [
        {},
        { suspended: true },
        { orgUnitPath: '/Schools/B' },
        { changePasswordAtNextLogin: true },
      ].map((admitted) => ({ ...admitted, [key]: value })),
    ),
    { suspended: 'true' },
    { suspended: null },
    { orgUnitPath: '' },
    { orgUnitPath: 'Schools/B' },
    { orgUnitPath: null },
    { changePasswordAtNextLogin: false },
  ];
  for (const body of refused) {
    assert.equal(
      userAccountWriteBodySchema.safeParse(body).success,
      false,
      JSON.stringify(body),
    );
    await assert.rejects(
      writeAccounts([{ userId: 'u1', body }]),
      { name: 'ZodError' },
      JSON.stringify(body),
    );
  }
  for (const write of [
    { userId: '', body: { suspended: true } },
    { userId: 'u1', body: { suspended: true }, primaryEmail: 'u1@example.org' },
  ])
    await assert.rejects(writeAccounts([write]), { name: 'ZodError' });
  // One write for each user: a second body for one user never drops the first one.
  await assert.rejects(
    writeAccounts([
      { userId: 'u1', body: { suspended: true } },
      { userId: 'u1', body: { suspended: false } },
    ]),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0, 'a refused write sends no batch');
  assert.deepEqual(scopes, [], 'a refused write takes no token');
});

test('an account answer holds the ID and the account state, and a missing reason is null', async (t) => {
  const answers = {
    u1: { suspended: true, suspensionReason: 'ADMIN' },
    u2: { suspended: false, changePasswordAtNextLogin: true },
  };
  stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key, answers[part.key]),
  }));
  const result = await writeAccounts(
    ['u1', 'u2'].map((userId) => ({ userId, body: { suspended: true } })),
  );
  assert.deepEqual(result.succeeded.get('u1'), [
    {
      userId: 'u1',
      suspended: true,
      suspensionReason: 'ADMIN',
      orgUnitPath: '/Students',
      changePasswordAtNextLogin: null,
    },
  ]);
  assert.deepEqual(result.succeeded.get('u2'), [
    {
      userId: 'u2',
      suspended: false,
      suspensionReason: null,
      orgUnitPath: '/Students',
      changePasswordAtNextLogin: true,
    },
  ]);
});

test('an account answer without the ID, suspended, or orgUnitPath is an invalid response', async (t) => {
  const whole = { id: 'u1', suspended: false, orgUnitPath: '/Students' };
  const bodies = [
    ...Object.keys(whole).map((field) => ({ ...whole, [field]: undefined })),
    // A body that is not a user, and a body that is not JSON.
    { kind: 'admin#directory#other' },
    'not a user',
  ];
  let body;
  const { google } = stubBatch(t, () => ({ status: 200, body }));
  for (body of bodies) {
    const before = google.sent.length;
    const result = await writeAccounts([
      { userId: 'u1', body: { suspended: false } },
    ]);
    assert.deepEqual([...result.succeeded.keys()], [], JSON.stringify(body));
    assert.equal(result.failed.get('u1').kind, 'invalid-response');
    assert.equal(google.sent.length, before + 1, 'one request');
  }
});

/** Sign each user out and answer the batch result. */
const signOuts = (userIds, ...gate) =>
  new GoogleUserWriter({ batch: fastBatch() }).signOutUsers(
    credential,
    userIds,
    signal(),
    ...gate,
  );

/** Send one import body for each user and answer the batch result. */
const writeImports = (writes, ...gate) =>
  new GoogleUserWriter({ batch: fastBatch() }).writeImports(
    credential,
    writes,
    signal(),
    ...gate,
  );

/** Each write that Google must never get twice, with its answer and its parsed success. */
const unrepeatedWrites = {
  'an account write': {
    send: () => writeAccounts([{ userId: 'u1', body: { suspended: true } }]),
    done: { status: 200, body: resource('u1', { suspended: true }) },
    success: {
      userId: 'u1',
      suspended: true,
      suspensionReason: null,
      orgUnitPath: '/Students',
      changePasswordAtNextLogin: null,
    },
  },
  'a sign-out': {
    send: () => signOuts(['u1']),
    done: { status: 204 },
    success: true,
  },
  'S5-G1: an import write': {
    send: () => writeImports([{ userId: 'u1', body: { suspended: true } }]),
    done: { status: 200, body: resource('u1', { suspended: true }) },
    success: 'u1',
  },
};

for (const [write, { send, done, success }] of Object.entries(unrepeatedWrites))
  test(`${write} without an answer never goes out twice, and a quota answer repeats`, async (t) => {
    const lost = () => Object.assign(new Error('lost'), { code: 'ECONNRESET' });
    const quota = {
      status: 429,
      body: {
        error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] },
      },
    };
    const fault = {
      status: 503,
      body: { error: { code: 503, errors: [{ reason: 'backendError' }] } },
    };
    /** Each case names the answer of every request, in order. A later request would succeed. */
    const cases = {
      'a lost answer': { outer: [lost()], status: 0 },
      'a missing part': { parts: [null], status: 0 },
      'a 503 of the part': { parts: [fault], status: 503 },
      'a 503 of the batch': { outer: [{ status: 503 }], status: 503 },
      // The quota answer refused the first request, so only the second one can have landed.
      'a lost answer after a quota answer': {
        parts: [quota],
        outer: [undefined, lost()],
        status: 0,
        sends: 2,
        quota: 1,
      },
    };
    for (const [name, one] of Object.entries(cases)) {
      const { google } = stubBatch(
        t,
        (_part, round) =>
          round < (one.parts?.length ?? 0) ? one.parts[round] : done,
        { outer: (round) => one.outer?.[round] },
      );
      const result = await send();
      assert.equal(google.sent.length, one.sends ?? 1, name);
      assert.deepEqual([...result.succeeded.keys()], [], name);
      const failed = result.failed.get('u1');
      assert.equal(failed.kind, 'transient', name);
      assert.equal(failed.status, one.status, name);
      assert.deepEqual(
        failed.attempts,
        { quota: one.quota ?? 0, transient: 0 },
        name,
      );
      t.mock.restoreAll();
    }
    // Google refused the request of a quota answer, so the present repeats stay.
    const { google } = stubBatch(t, (_part, round) =>
      round < 2 ? quota : done,
    );
    const result = await send();
    assert.equal(google.sent.length, 3);
    assert.deepEqual(result.succeeded.get('u1'), [success]);
  });

test('a sign-out leaves as one POST part for each user without a query and without a body', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({ status: 204 }));
  const result = await signOuts(['u1', 'u/2']);
  assert.deepEqual(scopes, [signOutScope]);
  assert.equal(google.requests.length, 1);
  const [{ headers, body }] = google.requests;
  const boundary = /boundary=(\S+)$/.exec(headers['content-type'])[1];
  assert.equal(
    body,
    [
      ...['u1', 'u%2F2'].flatMap((segment, index) => [
        `--${boundary}`,
        'Content-Type: application/http',
        `Content-ID: <cc-${index + 1}>`,
        '',
        `POST /admin/directory/v1/users/${segment}/signOut`,
        '',
      ]),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  );
  assert.deepEqual([...result.succeeded.keys()].sort(), ['u/2', 'u1']);
  assert.deepEqual([...result.failed.keys()], []);
});

test('each 2xx answer of a sign-out counts, and no answer asks for a second one', async (t) => {
  let answer;
  const { google } = stubBatch(t, () => answer);
  for (answer of [
    { status: 204 },
    { status: 200 },
    { status: 200, body: {} },
    { status: 200, body: { kind: 'admin#directory#other' } },
    { status: 200, raw: 'signed out' },
  ]) {
    const result = await signOuts(['u1']);
    assert.deepEqual(
      [...result.succeeded],
      [['u1', [true]]],
      JSON.stringify(answer),
    );
  }
  assert.equal(google.sent.length, 5);
  // The batch client follows a page token with the same part, which would sign the user out again.
  answer = { status: 200, body: { nextPageToken: 'again' } };
  const paged = await signOuts(['u1']);
  assert.equal(google.sent.length, 6);
  assert.equal(paged.failed.get('u1').kind, 'invalid-response');
});

test('a sign-out goes behind one gate call and refuses a repeated user before a request', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({ status: 204 }));
  const gates = [];
  const events = [];
  await signOuts(
    ['u1', 'u2'],
    async (ids) => {
      gates.push([[...ids], google.sent.length]);
      return true;
    },
    (event) => {
      events.push([event.id, event.outcome.kind]);
    },
  );
  assert.deepEqual(gates, [[['u1', 'u2'], 0]], 'the gate precedes the request');
  assert.deepEqual(events.sort(), [
    ['u1', 'success'],
    ['u2', 'success'],
  ]);
  assert.equal(google.sent.length, 1);
  await assert.rejects(
    signOuts(['u1'], async () => false),
    { name: 'ValueSendRefused' },
  );
  const tokens = scopes.length;
  await assert.rejects(signOuts(['u1', 'u1']), {
    name: 'GoogleConnectionError',
    code: 'invalid-response',
  });
  await assert.rejects(signOuts(['']), { name: 'ZodError' });
  assert.equal(google.sent.length, 1, 'a refused sign-out sends no batch');
  assert.equal(scopes.length, tokens, 'a refused user list takes no token');
});

test('S5-G1: each mix of an import leaves as one part with its method and body', async (t) => {
  const { google, scopes } = stubBatch(t, (part) => ({
    status: 200,
    body: resource(part.key),
  }));
  const status = { suspended: false };
  const unit = { orgUnitPath: '/Schools/B' };
  /** The attributes of one category. The clear stands first, last, and alone. */
  const attributes = {
    attribute: { Student_ID: '00123' },
    list: {
      Programs: [
        { value: 'Band', type: 'custom', customType: 'club' },
        { value: 'Robotics' },
      ],
    },
    clear: { Locker: null },
  };
  const writes = [];
  const methods = [];
  for (const names of [
    [],
    ['attribute'],
    ['list'],
    ['clear'],
    ['attribute', 'list'],
    ['attribute', 'clear'],
    ['clear', 'list'],
    ['attribute', 'clear', 'list'],
  ])
    for (const account of [{}, status, unit, { ...status, ...unit }]) {
      const Student = Object.assign(
        {},
        ...names.map((name) => attributes[name]),
      );
      const body = {
        ...account,
        ...(names.length > 0 ? { customSchemas: { Student } } : {}),
      };
      if (Object.keys(body).length === 0) continue;
      writes.push({ userId: `u/${writes.length + 1}`, body });
      methods.push(names.includes('clear') ? 'PUT' : 'PATCH');
    }
  // Both names are legal in Google. The one clear stands in the last attribute of all.
  const reserved =
    '{"__proto__":{"constructor":"a"},"constructor":{"__proto__":null}}';
  writes.push({
    userId: 'reserved',
    body: { customSchemas: JSON.parse(reserved) },
  });
  methods.push('PUT');
  const { succeeded, failed } = await writeImports(writes);
  assert.deepEqual(scopes, [userWriteScope]);
  assert.equal(google.sent.length, 1);
  assert.equal(google.sent[0].length, 32, 'each of the 31 mixes, and one more');
  for (const [index, part] of google.sent[0].entries()) {
    const { userId, body } = writes[index];
    assert.deepEqual(
      [part.method, part.path, part.query, part.body],
      [
        methods[index],
        `/admin/directory/v1/users/${encodeURIComponent(userId)}`,
        {},
        body,
      ],
      JSON.stringify(body),
    );
    // No answer proves a change, so the write answers the user ID alone.
    assert.deepEqual(succeeded.get(userId), [userId]);
  }
  assert.ok(google.requests[0].body.includes(reserved));
  assert.equal(failed.size, 0);
});

test('S5-G1: an import write refuses each other body before a request', async (t) => {
  const { google, scopes } = stubBatch(t, () => ({
    status: 200,
    body: resource('u1'),
  }));
  const customSchemas = { Student: { Student_ID: '00123' } };
  const admitted = [
    {},
    { suspended: true },
    { orgUnitPath: '/Schools/B' },
    { customSchemas },
  ];
  const refused = [
    // Each other property of a user, alone and beside each admitted key.
    ...[
      { password: 'example-only' },
      { primaryEmail: 'other@example.org' },
      { aliases: ['other@example.org'] },
      { archived: true },
      { changePasswordAtNextLogin: true },
      JSON.parse('{"__proto__":{"suspended":true}}'),
    ].flatMap((other) => admitted.map((body) => ({ ...body, ...other }))),
    Object.create({ password: 'example-only' }),
    // The four forms of a body that writes nothing, and an empty part beside a value.
    {},
    { suspended: undefined, orgUnitPath: undefined, customSchemas: undefined },
    { customSchemas: {} },
    { customSchemas: { Student: {} } },
    { suspended: true, customSchemas: {} },
    { customSchemas: { ...customSchemas, Staff: {} } },
    // Another type of an admitted key.
    null,
    { suspended: 'true' },
    { suspended: null },
    { orgUnitPath: '' },
    { orgUnitPath: 'Schools/B' },
    { orgUnitPath: null },
    { customSchemas: null },
    { customSchemas: { Student: null } },
    { customSchemas: { Student: 'text' } },
    { customSchemas: { Student: { Student_ID: undefined } } },
  ];
  for (const [index, body] of refused.entries()) {
    const name = `${index} ${JSON.stringify(body)}`;
    assert.equal(
      userImportWriteBodySchema.safeParse(body).success,
      false,
      name,
    );
    await assert.rejects(
      writeImports([{ userId: 'u1', body }]),
      { name: 'ZodError' },
      name,
    );
  }
  for (const write of [
    { userId: '', body: { suspended: true } },
    { userId: 'u1', body: { suspended: true }, primaryEmail: 'u1@example.org' },
  ])
    await assert.rejects(writeImports([write]), { name: 'ZodError' });
  await assert.rejects(
    writeImports([
      { userId: 'u1', body: { suspended: true } },
      { userId: 'u1', body: { orgUnitPath: '/Schools/B' } },
    ]),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0, 'a refused write sends no batch');
  assert.deepEqual(scopes, [], 'a refused write takes no token');
});

test('S5-G1: an answer with a page token asks for no second write', async (t) => {
  const { google } = stubBatch(t, (part, round) => ({
    status: 200,
    body: resource(part.key, round === 0 ? { nextPageToken: 'again' } : {}),
  }));
  const { succeeded, failed } = await writeImports([
    { userId: 'u1', body: { suspended: true } },
  ]);
  assert.equal(google.sent.length, 1);
  assert.equal(succeeded.size, 0);
  assert.equal(failed.get('u1').kind, 'invalid-response');
});

test('S5-G1: an import write goes behind one gate call and gives one event for each user', async (t) => {
  // The answer of the third user holds no user ID.
  const { google, scopes } = stubBatch(t, (part) => ({
    status: 200,
    body: part.key === 'u3' ? { suspended: true } : resource(part.key),
  }));
  const writes = ['u1', 'u2', 'u3'].map((userId) => ({
    userId,
    body: { suspended: true },
  }));
  const gates = [];
  const events = [];
  const { succeeded, failed } = await writeImports(
    writes,
    async (ids) => {
      gates.push([[...ids], google.sent.length]);
      return true;
    },
    (event) => {
      events.push([event.id, event.outcome.kind]);
    },
  );
  assert.deepEqual(
    gates,
    [[['u1', 'u2', 'u3'], 0]],
    'the gate precedes the request',
  );
  assert.deepEqual(google.keys(), [['u1', 'u2', 'u3']]);
  assert.deepEqual(events.sort(), [
    ['u1', 'success'],
    ['u2', 'success'],
    ['u3', 'failed'],
  ]);
  assert.deepEqual([...succeeded.keys()].sort(), ['u1', 'u2']);
  const { kind, status } = failed.get('u3');
  assert.deepEqual([kind, status], ['invalid-response', 200]);
  await assert.rejects(
    writeImports(writes, async () => false),
    { name: 'ValueSendRefused' },
  );
  assert.equal(google.sent.length, 1, 'a refused gate sends no part');
  assert.equal(scopes.length, 2);
});

test('a value write keeps its repeats after a 503', async (t) => {
  const { google } = stubBatch(t, (part, round) =>
    round < 2
      ? { status: 503, body: { error: { code: 503 } } }
      : {
          status: 200,
          body: resource(part.key, { customSchemas: part.body.customSchemas }),
        },
  );
  const result = await new GoogleUserWriter({
    batch: fastBatch(),
  }).writeValues(
    credential,
    [valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } })],
    signal(),
  );
  assert.equal(google.sent.length, 3);
  assert.deepEqual([...result.succeeded.keys()], ['u1']);
});

test('S4-W5: a quota answer that stays ends each user write after 40 seconds', async (t) => {
  const { google } = stubBatch(t, () => ({
    status: 429,
    headers: { 'Retry-After': '10' },
    body: { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } },
  }));
  const writes = {
    writeValues: [valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } })],
    writeAccounts: [{ userId: 'u1', body: { suspended: true } }],
    signOutUsers: ['u1'],
    writeImports: [{ userId: 'u1', body: { suspended: true } }],
  };
  for (const [name, users] of Object.entries(writes)) {
    const { now, sleep, random, ...clock } = testClock(() => 0);
    const batch = new GoogleBatchService({ now, sleep, random });
    const before = google.sent.length;
    const { failed } = await new GoogleUserWriter({ batch })[name](
      credential,
      users,
      signal(),
    );
    // The answers arrive at seconds 0, 10, 20, 30, and 40, and no repeat leaves after the limit.
    assert.deepEqual(clock.waits, Array(4).fill(10_000), name);
    assert.equal(google.sent.length - before, 5, name);
    const { kind, status, attempts } = failed.get('u1');
    assert.deepEqual([kind, status], ['quota', 0], name);
    assert.deepEqual(attempts, { quota: 4, transient: 0 }, name);
  }
});

test('a masked account read leaves as one GET part for each user with the read scope', async (t) => {
  const { google, scopes } = stubBatch(t, (part) => {
    if (part.key === 'missing')
      return {
        status: 404,
        body: { error: { code: 404, errors: [{ reason: 'notFound' }] } },
      };
    // Google answers the masked fields alone.
    return {
      status: 200,
      body: Object.fromEntries(
        part.query.fields
          .split(',')
          .filter((field) => field !== 'suspensionReason' || part.key === 'u1')
          .map((field) => [
            field,
            {
              suspended: part.key === 'u1',
              suspensionReason: 'ADMIN',
              orgUnitPath: '/Schools/B',
              changePasswordAtNextLogin: true,
            }[field],
          ]),
      ),
    };
  });
  const read = await accountReads(['u1', 'u2', 'missing'], statusMask);
  assert.deepEqual(scopes, [userScope]);
  assert.deepEqual(
    google.sent.map((parts) =>
      parts.map(({ method, path, query, body }) => ({
        method,
        path,
        query,
        body,
      })),
    ),
    [
      ['u1', 'u2', 'missing'].map((userId) => ({
        method: 'GET',
        path: `/admin/directory/v1/users/${userId}`,
        query: { fields: 'suspended,suspensionReason,orgUnitPath' },
        body: undefined,
      })),
    ],
  );
  assert.deepEqual(read.values.get('u1'), {
    suspended: true,
    suspensionReason: 'ADMIN',
    orgUnitPath: '/Schools/B',
  });
  // Google omits the reason of an active user.
  assert.deepEqual(read.values.get('u2'), {
    suspended: false,
    suspensionReason: null,
    orgUnitPath: '/Schools/B',
  });
  assert.deepEqual(read.missing, ['missing']);
  assert.deepEqual([...read.failed.keys()], []);

  const flag = await accountReads(['u1'], ['changePasswordAtNextLogin']);
  assert.deepEqual(google.sent[1][0].query, {
    fields: 'changePasswordAtNextLogin',
  });
  assert.deepEqual(flag.values.get('u1'), { changePasswordAtNextLogin: true });
});

test('a masked account field that the answer omits proves nothing', async (t) => {
  const cases = [
    [statusMask, { suspensionReason: 'ADMIN', orgUnitPath: '/Schools/B' }],
    [statusMask, { suspended: true }],
    [['changePasswordAtNextLogin'], {}],
  ];
  let body;
  stubBatch(t, () => ({ status: 200, body }));
  for (const [fields, answer] of cases) {
    body = answer;
    const read = await accountReads(['u1'], fields);
    assert.deepEqual([...read.values.keys()], [], JSON.stringify(answer));
    assert.deepEqual(read.missing, []);
    assert.equal(read.failed.get('u1').kind, 'invalid-response');
  }
});

test('an account read refuses another mask and a repeated user before a request', async (t) => {
  const { google } = stubBatch(t, () => ({ status: 200, body: {} }));
  for (const fields of [[], ['password'], ['suspended', 'primaryEmail']])
    await assert.rejects(accountReads(['u1'], fields), { name: 'ZodError' });
  await assert.rejects(accountReads(['u1', 'u1'], statusMask), {
    name: 'GoogleConnectionError',
    code: 'invalid-response',
  });
  assert.deepEqual(await accountReads([], statusMask), {
    values: new Map(),
    missing: [],
    failed: new Map(),
  });
  assert.equal(google.sent.length, 0);
});

/** The state of one user, as Google answers it to the mask of an import read. */
const importState = (extra = {}) => ({
  suspended: false,
  orgUnitPath: '/Students',
  ...extra,
});
const importUsers = (count) =>
  Array.from({ length: count }, (_, index) => `u${index + 1}`);
/** Read the state of each user. A long list needs more time than `signal` gives. */
const importReads = (
  userIds,
  abort = AbortSignal.timeout(60_000),
  batch = fastBatch(),
) => new GoogleUserWriter({ batch }).importReads(credential, userIds, abort);
/** Compare a long list. A full difference of it takes minutes to print. */
const same = (actual, expected, message) =>
  assert.ok(isDeepStrictEqual(actual, expected), message);
/** The kind and the status of each failed user, in order. */
const failures = ({ failed }) =>
  [...failed].map(([userId, { kind, status }]) => [userId, kind, status]);

/**
 * Answer as `stubBatch` does, from a local server. So the client itself ends an answer above its
 * limit. The server declares the length of its answer, or it sends chunks or gzip.
 */
async function stubConnection(t, answer, form = 'declared') {
  const stubbed = stubBatch(t, answer);
  OAuth2Client.prototype.request.mock.restore();
  const server = createServer(async (request, response) => {
    const { headers, data } = await stubbed.google.client.request({
      headers: request.headers,
      body: Buffer.concat(await request.toArray()).toString(),
    });
    response.setHeader('content-type', headers.get('content-type'));
    if (form === 'declared')
      response.setHeader('content-length', Buffer.byteLength(data));
    // Headers without a length, sent before the body, make a chunked answer.
    if (form === 'gzip') response.setHeader('content-encoding', 'gzip');
    response.flushHeaders();
    response.end(form === 'gzip' ? gzipSync(data) : data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const transport = Object.getPrototypeOf(new OAuth2Client().transporter);
  const { request } = transport;
  t.mock.method(transport, 'request', function (options) {
    return request.call(this, { ...options, url });
  });
  return stubbed;
}

/** Read as the worker does. The test clock ends the read after 25 seconds. */
function workerReads(userIds, clock = testClock()) {
  const deadline = new AbortController();
  const batch = new GoogleBatchService({
    now: clock.now,
    random: clock.random,
    sleep: async (milliseconds, abort) => {
      await clock.sleep(milliseconds, abort);
      if (clock.time >= 25_000) deadline.abort();
    },
  });
  return importReads(userIds, deadline.signal, batch);
}

/** Read values as the worker does. The test clock ends the read after 25 seconds. */
function workerValueReads(userIds, clock = testClock()) {
  const deadline = new AbortController();
  const batch = new GoogleBatchService({
    now: clock.now,
    random: clock.random,
    sleep: async (milliseconds, abort) => {
      await clock.sleep(milliseconds, abort);
      if (clock.time >= 25_000) deadline.abort();
    },
  });
  return new GoogleUserWriter({ batch }).valueReads(
    credential,
    userIds,
    ['Student'],
    deadline.signal,
  );
}

test('S5-G1: an import read answers the state of each user', async (t) => {
  const Student = { Student_ID: '00123', Programs: [{ value: 'Band' }] };
  const answers = {
    whole: importState({
      suspended: true,
      suspensionReason: 'ADMIN',
      customSchemas: { Student },
    }),
    plain: importState(),
    'no-status': { orgUnitPath: '/Students' },
    'no-unit': { suspended: false },
    'text-status': importState({ suspended: 'false' }),
    'other-category': importState({ customSchemas: { Student: 'text' } }),
  };
  const refusals = { gone: [404, 'notFound'], denied: [403, 'forbidden'] };
  const { google, scopes } = stubBatch(t, ({ key, query }) => {
    if (key === 'unreadable') return { status: 200, raw: '{"suspended":' };
    if (key in refusals) {
      const [status, reason] = refusals[key];
      return {
        status,
        body: { error: { code: status, errors: [{ reason }] } },
      };
    }
    // Google answers the attributes to the full projection alone.
    const body = { ...answers[key] };
    if (query.projection !== 'full') delete body.customSchemas;
    return { status: 200, body };
  });
  const users = [
    ...Object.keys(answers),
    ...Object.keys(refusals),
    'unreadable',
  ];
  const read = await importReads(users);
  assert.deepEqual(scopes, [userScope]);
  assert.deepEqual(
    google.sent.map((parts) =>
      parts.map(({ method, path, query, body }) => ({
        method,
        path,
        query,
        body,
      })),
    ),
    [
      users.map((userId) => ({
        method: 'GET',
        path: `/admin/directory/v1/users/${userId}`,
        query: {
          projection: 'full',
          fields: 'suspended,suspensionReason,orgUnitPath,customSchemas',
        },
        body: undefined,
      })),
    ],
  );
  assert.deepEqual(Object.fromEntries(read.values), {
    whole: {
      suspended: true,
      suspensionReason: 'ADMIN',
      orgUnitPath: '/Students',
      customSchemas: { Student },
    },
    // Google omits the reason of an active user, and the attributes of a user without a value.
    plain: {
      suspended: false,
      suspensionReason: null,
      orgUnitPath: '/Students',
      customSchemas: {},
    },
  });
  assert.deepEqual(read.missing, ['gone']);
  assert.deepEqual(failures(read), [
    ['no-status', 'invalid-response', 200],
    ['no-unit', 'invalid-response', 200],
    ['text-status', 'invalid-response', 200],
    ['other-category', 'invalid-response', 200],
    ['denied', 'auth', 403],
    ['unreadable', 'invalid-response', 200],
  ]);
});

test('S5-G1: an import read asks for 50 users at a time', async (t) => {
  // One answer holds 50 such users. All 120 in one answer pass the limit of the client.
  const text = 'x'.repeat(500);
  const list = { Notes: Array.from({ length: 150 }, () => ({ value: text })) };
  const attributes = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`Field_${index}`, text]),
  );
  const users = importUsers(120);
  const customSchemas = (userId) => ({
    Student: users.indexOf(userId) < 50 ? list : attributes,
  });
  const { google, scopes } = await stubConnection(t, ({ key }) => ({
    status: 200,
    body: importState({ customSchemas: customSchemas(key) }),
  }));
  const read = await importReads(users);
  assert.deepEqual(
    google.sent.map((parts) => parts.length),
    [50, 50, 20],
  );
  assert.deepEqual(scopes, [userScope, userScope, userScope]);
  same(
    [...read.values],
    users.map((userId) => [
      userId,
      {
        suspended: false,
        suspensionReason: null,
        orgUnitPath: '/Students',
        customSchemas: customSchemas(userId),
      },
    ]),
    'each user holds its own state, in the order of the list',
  );
  assert.deepEqual(read.missing, []);
  assert.deepEqual(failures(read), []);
  // The first user again, in the second 50, and one user more than one call admits.
  for (const refused of [[...users.slice(0, 60), 'u1'], importUsers(1001)])
    await assert.rejects(importReads(refused), {
      name: 'GoogleConnectionError',
      code: 'invalid-response',
    });
  assert.deepEqual(await importReads([]), {
    values: new Map(),
    missing: [],
    failed: new Map(),
  });
  assert.equal(google.sent.length, 3, 'a refused list sends no batch');
  assert.equal(scopes.length, 3, 'a refused list takes no token');
});

test('S5-G1: an import read asks for each user once before it repeats one', async (t) => {
  // u1 never answers, u4, u60, and u120 answer late, and Google refuses u5.
  const users = importUsers(120);
  const late = ['u4', 'u60', 'u120'];
  const { google } = stubBatch(t, ({ key }, round) => {
    if (key === 'u1') return null;
    if (key === 'u5' || (late.includes(key) && round < 3)) {
      const status = key === 'u5' ? 403 : key === 'u60' ? 429 : 503;
      return { status, body: { error: { code: status, errors: [] } } };
    }
    return { status: 200, body: importState() };
  });
  const read = await importReads(users);
  same(
    google.keys().slice(0, 7),
    [
      users.slice(0, 50),
      users.slice(50, 100),
      users.slice(100),
      ['u1', 'u4'],
      ['u1'],
      ['u60'],
      ['u120'],
    ],
    'each request has its first turn before a repeat, and a repeat mixes no two requests',
  );
  assert.deepEqual(failures(read), [
    ['u5', 'auth', 403],
    ['u1', 'transient', 0],
  ]);
  same(
    [...read.values.keys()].sort(),
    users.filter((userId) => !['u1', 'u5'].includes(userId)).sort(),
    'each other user is read',
  );
});

test('S5-G1: one user with a lasting fault leaves 249 of 250 users read', async (t) => {
  const users = importUsers(250);
  const fault = (code) => ({ status: code, body: { error: { code } } });
  const lasting = { 'a 429': fault(429), 'a 503': fault(503), nothing: null };
  for (const [name, reply] of Object.entries(lasting)) {
    const { google } = stubBatch(t, ({ key }) =>
      key === 'u1' ? reply : { status: 200, body: importState() },
    );
    const read = await workerReads(users);
    same([...read.values.keys()], users.slice(1), `${name} hides no user`);
    assert.deepEqual(failures(read), [['u1', 'aborted', 0]], name);
    assert.deepEqual(
      google.keys().slice(5),
      Array(6).fill(['u1']),
      `${name}: after the five first requests, only this user repeats`,
    );
    t.mock.restoreAll();
  }
});

test('batch-size-limit: a read of 99 users with one lasting fault reads the other 98', async (t) => {
  const users = importUsers(99);
  const fault = { status: 503, body: { error: { code: 503 } } };
  const { google } = stubBatch(t, ({ key }) =>
    key === 'u1'
      ? fault
      : {
          status: 200,
          body: { customSchemas: { Student: { Notes: 'ok' } } },
        },
  );
  const read = await workerValueReads(users);
  same([...read.values.keys()], users.slice(1), 'each other user is read');
  assert.deepEqual(failures(read), [['u1', 'aborted', 0]]);
  assert.deepEqual(
    google.keys().slice(2),
    Array(6).fill(['u1']),
    'after the two first requests, only the faulty user repeats',
  );
});

test('batch-size-limit: each write with an answer above the limit leaves once and answers invalid-response', async (t) => {
  const large = { Student: { Notes: 'x'.repeat(4 * 1024 * 1024) } };
  const writes = {
    writeValues: () =>
      new GoogleUserWriter({ batch: fastBatch() }).writeValues(
        credential,
        [valueWrite('u1', { StudentInfo: { Homeroom: 'B12' } })],
        signal(),
      ),
    writeAccounts: () =>
      writeAccounts([{ userId: 'u1', body: { suspended: true } }]),
    writeImports: () =>
      writeImports([{ userId: 'u1', body: { suspended: true } }]),
  };
  for (const [name, write] of Object.entries(writes))
    for (const form of ['declared', 'chunked', 'gzip']) {
      const { google } = await stubConnection(
        t,
        () => ({ status: 200, body: { customSchemas: large } }),
        form,
      );
      await assert.rejects(
        write(),
        { name: 'GoogleConnectionError', code: 'invalid-response' },
        `${name} ${form}`,
      );
      assert.equal(google.sent.length, 1, `${name} ${form}: one request`);
      t.mock.restoreAll();
    }
});

test('batch-size-limit: valueReads leaves 200 users with values when one answer is above the limit', async (t) => {
  const users = importUsers(250);
  const large = { Student: { Notes: 'x'.repeat(4 * 1024 * 1024) } };
  const value = { Student: { Notes: 'ok' } };
  for (const form of ['declared', 'chunked', 'gzip']) {
    const { google } = await stubConnection(
      t,
      ({ key }) => ({
        status: 200,
        body: { customSchemas: key === 'u60' ? large : value },
      }),
      form,
    );
    const read = await new GoogleUserWriter({
      batch: fastBatch(),
    }).valueReads(credential, users, ['Student'], signal());
    same(
      [...read.values.keys()],
      [...users.slice(0, 50), ...users.slice(100)],
      `${form}: each user of the other requests keeps its values`,
    );
    same(
      [...read.values.values()],
      Array(200).fill(value),
      `${form}: each other user holds its values`,
    );
    same(
      failures(read),
      users.slice(50, 100).map((userId) => [userId, 'invalid-response', 200]),
      `${form}: each user of the large answer fails`,
    );
    assert.deepEqual(
      google.sent.map((parts) => parts.length),
      [50, 50, 50, 50, 50],
      `${form}: 5 requests leave`,
    );
    t.mock.restoreAll();
  }
});

test('S5-G1: an answer above the limit fails its own 50 users', async (t) => {
  const users = importUsers(120);
  const large = { Student: { Notes: 'x'.repeat(4 * 1024 * 1024) } };
  const { google } = await stubConnection(t, ({ key }) => ({
    status: 200,
    body: importState(key === 'u60' ? { customSchemas: large } : {}),
  }));
  const read = await importReads(users);
  assert.deepEqual(
    google.sent.map((parts) => parts.length),
    [50, 50, 20],
  );
  same(
    [...read.values.keys()],
    [...users.slice(0, 50), ...users.slice(100)],
    'the first and the third request keep their answers',
  );
  same(
    [...read.failed],
    users.slice(50, 100).map((userId) => [
      userId,
      {
        kind: 'invalid-response',
        status: 200,
        reason: null,
        attempts: { quota: 0, transient: 0 },
        body: null,
      },
    ]),
    'each user of the second request fails',
  );
  assert.deepEqual(read.missing, []);
  t.mock.restoreAll();
  // Each other fault of a request ends the read.
  const refused = stubBatch(t, () => ({ status: 200, body: importState() }), {
    outer: (round) => (round === 1 ? { status: 400 } : undefined),
  });
  await assert.rejects(importReads(users), {
    name: 'GoogleConnectionError',
    code: 'request-failed',
  });
  assert.equal(refused.google.sent.length, 2);
});

test('S5-G1: a chunked or a gzip answer above the limit leaves the 200 other users read', async (t) => {
  // The client counts the bytes of these answers and ends them as max-size. The batch service
  // sees a malformed answer, as in the declared form.
  const users = importUsers(250);
  const large = { Student: { Notes: 'x'.repeat(4 * 1024 * 1024) } };
  for (const form of ['chunked', 'gzip']) {
    const { google } = await stubConnection(
      t,
      ({ key }) => ({
        status: 200,
        body: importState(key === 'u60' ? { customSchemas: large } : {}),
      }),
      form,
    );
    const read = await workerReads(users);
    same(
      [...read.values.keys()],
      [...users.slice(0, 50), ...users.slice(100)],
      `${form}: each user of the other requests is read`,
    );
    same(
      failures(read),
      users.slice(50, 100).map((userId) => [userId, 'invalid-response', 200]),
      `${form}: each user of the large answer fails`,
    );
    assert.equal(google.sent.length, 5, `${form}: 5 requests`);
    t.mock.restoreAll();
  }
});

test('S5-G1: a quota stall lets no user hide the users of another request', async (t) => {
  // After the stall, u1 keeps its fault, and the answer of u60 is above the limit of the client.
  const users = importUsers(250);
  const large = { Student: { Notes: 'x'.repeat(4 * 1024 * 1024) } };
  const fault = (code, headers) => ({
    status: code,
    headers,
    body: { error: { code } },
  });
  const cases = {
    'a stall of 15 seconds': [15_000, fault(503)],
    'a long Retry-After': [1, fault(429, { 'Retry-After': '30' })],
  };
  for (const [name, [stall, lasting]] of Object.entries(cases)) {
    const clock = testClock();
    await stubConnection(
      t,
      ({ key }) => {
        if (key === 'u1') return lasting;
        if (clock.time < stall) return fault(429);
        return {
          status: 200,
          body: importState(key === 'u60' ? { customSchemas: large } : {}),
        };
      },
      'chunked',
    );
    const read = await workerReads(users, clock);
    same(
      [...read.values.keys()].sort(),
      [...users.slice(1, 50), ...users.slice(100)].sort(),
      `${name}: each user beside u1 and each user of the other requests is read`,
    );
    same(
      [...read.failed.keys()].sort(),
      ['u1', ...users.slice(50, 100)].sort(),
      `${name}: each other user fails`,
    );
    t.mock.restoreAll();
  }
});

test('S5-G1: an abort between two calls keeps the finished answers', async (t) => {
  const users = importUsers(120);
  const answer = () => ({ status: 200, body: importState() });
  /** The first call keeps its answers, and no later user gets a request. */
  const stopped = (read) => {
    same([...read.values.keys()], users.slice(0, 50), 'the first 50 users');
    same(
      failures(read),
      users.slice(50).map((userId) => [userId, 'aborted', 0]),
      'each later user',
    );
    assert.deepEqual(read.missing, []);
  };
  const between = new AbortController();
  const batch = fastBatch();
  const execute = batch.execute.bind(batch);
  t.mock.method(batch, 'execute', async (call) => {
    const result = await execute(call);
    between.abort();
    return result;
  });
  const { google, scopes } = stubBatch(t, answer);
  stopped(await importReads(users, between.signal, batch));
  assert.equal(google.sent.length, 1, 'no request leaves after the abort');
  assert.equal(scopes.length, 1, 'no token is taken after the abort');
  t.mock.restoreAll();
  // The abort ends the open request of the second call.
  const inside = new AbortController();
  const open = stubBatch(t, answer, {
    outer: (round) => {
      if (round === 0) return undefined;
      inside.abort();
      return inside.signal.reason;
    },
  });
  stopped(await importReads(users, inside.signal));
  assert.equal(open.google.sent.length, 2);
});

/** One page of the role list, as Google answers it. A page without a role omits `items`. */
const rolePage = (extra = {}) => ({
  kind: 'admin#directory#roleAssignments',
  etag: '"roles"',
  ...extra,
});
const oneRole = rolePage({
  items: [{ roleAssignmentId: '1', roleId: '1002', assignedTo: 'g1' }],
});
const emptyRolePage = rolePage({ nextPageToken: 'page-2' });

/** Ask whether the user `u1` holds a Google administrator role. */
const holdsAdminRole = (abort = signal(), options = {}) =>
  new GoogleUserReader(options).holdsAdminRole(
    credential,
    'C0123456',
    'u1',
    abort,
  );

test('a role on any page answers true, and only a complete read without a role answers false', async (t) => {
  for (const [answer, ...pages] of [
    [true, oneRole],
    [true, { ...oneRole, nextPageToken: 'page-2' }],
    // Google can answer an empty page before the page of a group role.
    [true, emptyRolePage, oneRole],
    [
      true,
      rolePage({ items: [], nextPageToken: 'page-2' }),
      rolePage({ nextPageToken: 'page-3' }),
      oneRole,
    ],
    [false, rolePage()],
    [false, rolePage({ items: [] })],
    [false, emptyRolePage, rolePage()],
  ]) {
    const name = JSON.stringify(pages);
    const expected = pages.length;
    const { calls } = stub(t, pages);
    assert.equal(await holdsAdminRole(), answer, name);
    assert.equal(calls.length, expected, name);
    t.mock.restoreAll();
  }
});

test('each page of the role read names the user, the indirect roles, and one scope', async (t) => {
  const { calls, scopes } = stub(t, [emptyRolePage, rolePage()]);
  assert.equal(await holdsAdminRole(), false);
  assert.deepEqual(scopes, [roleScope]);
  const page = (params) => ({
    url: 'https://admin.googleapis.com/admin/directory/v1/customer/C0123456/roleassignments',
    method: 'GET',
    params: {
      userKey: 'u1',
      includeIndirectRoleAssignments: true,
      ...params,
    },
  });
  assert.deepEqual(calls, [page({}), page({ pageToken: 'page-2' })]);
});

test('a failed or an invalid role page throws, and it never answers false', async (t) => {
  const refusal = (status, reason) => ({
    response: { status, data: { error: { errors: [{ reason }] } } },
  });
  const failures = [
    [refusal(403, 'forbidden'), 'permission-denied'],
    [refusal(401, 'authError'), 'credential-rejected'],
    // Google answers an unknown user key with a refusal.
    [refusal(400, 'invalid'), 'request-failed'],
    [refusal(404, 'notFound'), 'request-failed'],
    [refusal(503, 'backendError'), 'provider-unavailable'],
    [
      Object.assign(new Error('lost'), { code: 'ECONNRESET' }),
      'network-failure',
    ],
    ...[
      {},
      { items: [] },
      { ...rolePage(), kind: 'admin#directory#roleAssignment' },
      rolePage({ items: {} }),
      rolePage({ items: 'none' }),
      rolePage({ items: null }),
      rolePage({ nextPageToken: '' }),
      rolePage({ nextPageToken: 2 }),
      '<html></html>',
      null,
      undefined,
    ].map((page) => [page, 'invalid-response']),
  ];
  // The failure takes the first page, and then the page after an empty page. A read that goes on
  // after it finds no role.
  for (const [answer, code] of failures)
    for (const before of [[], [emptyRolePage]]) {
      stub(t, [...before, answer, rolePage()]);
      await assert.rejects(
        holdsAdminRole(),
        { name: 'GoogleConnectionError', code },
        `${before.length} ${JSON.stringify(answer)}`,
      );
      t.mock.restoreAll();
    }
});

test('a role read without its scope or without a last page throws', async (t) => {
  const { calls } = stub(t, [rolePage()]);
  t.mock.method(JWT.prototype, 'getAccessToken', async () => {
    throw { response: { status: 401, data: { error: 'unauthorized_client' } } };
  });
  await assert.rejects(holdsAdminRole(), {
    name: 'GoogleConnectionError',
    code: 'delegation-not-authorized',
  });
  assert.equal(calls.length, 0);
  t.mock.restoreAll();
  // The same page token arrives with each page.
  stub(t, { shift: () => emptyRolePage });
  await assert.rejects(holdsAdminRole(), {
    name: 'GoogleConnectionError',
    code: 'invalid-response',
  });
});

test('an abort between two role pages throws, and it never answers false', async (t) => {
  // These doubles ignore the signal, so only the reader can see the abort.
  for (const pages of [[emptyRolePage, rolePage()], [rolePage()]]) {
    const stopping = new AbortController();
    const { calls } = stub(t, {
      shift: () => {
        stopping.abort();
        return pages.shift();
      },
    });
    await assert.rejects(holdsAdminRole(stopping.signal), {
      name: 'GoogleConnectionError',
      code: 'network-failure',
    });
    assert.equal(calls.length, 1, 'no page leaves after the abort');
    t.mock.restoreAll();
  }
  // A quota wait that reaches the deadline of the caller ends the read.
  const deadline = new AbortController();
  stub(t, [emptyRolePage, userQuotaAnswer(), rolePage()]);
  await assert.rejects(
    holdsAdminRole(deadline.signal, { sleep: async () => deadline.abort() }),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
});

/** A quota answer that carries a Retry-After header as gaxios 7 answers it. */
const userQuotaHintAnswer = (retryAfter) =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      headers: new Headers({ 'retry-after': String(retryAfter) }),
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

/** A quota answer that carries a Retry-After header as a plain object. */
const userQuotaPlainHintAnswer = (retryAfter) =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

const userQuotaAnswer = () =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

/** The injected clock, sleep, and jitter of a quota wait test. */
function userQuotaClock({ start = 1_800_000_000_000, random = () => 0 } = {}) {
  const waits = [];
  let time = start;
  return {
    waits,
    now: () => time,
    random,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      time += milliseconds;
    },
    elapsed: () => time - start,
  };
}

/** The user reader of a quota test, driven by the injected clock. */
const userQuotaReader = (clock) =>
  new GoogleUserReader({
    sleep: clock.sleep,
    now: clock.now,
    random: clock.random,
  });

const userQuotaPage = (id) => ({ users: [resource(id)] });
const userQuotaOptions = (overrides = {}) => ({
  quotaTimeLimitMs: 120_000,
  maxDelayMs: 60_000,
  ...overrides,
});

test('a hinted user quota answer waits the Retry-After hint plus the jitter', async (t) => {
  const { calls } = stub(t, [userQuotaHintAnswer(7), userQuotaPage('u1')]);
  const clock = userQuotaClock({ random: () => 0.5 });
  const pages = await collect(
    userQuotaReader(clock).userPages(
      credential,
      'C0123456',
      signal(),
      userQuotaOptions(),
    ),
  );
  assert.deepEqual(
    pages.map((page) => page.map((user) => user.userId)),
    [['u1']],
  );
  assert.deepEqual(
    clock.waits,
    [7_350],
    'The hint is 7,000 ms plus half of its 10 percent jitter.',
  );
  assert.equal(calls.length, 2);
});

test('a hinted user quota answer reads a plain object header too', async (t) => {
  stub(t, [userQuotaPlainHintAnswer(7), userQuotaPage('u1')]);
  const clock = userQuotaClock({ random: () => 0.5 });
  await collect(
    userQuotaReader(clock).userPages(
      credential,
      'C0123456',
      signal(),
      userQuotaOptions(),
    ),
  );
  assert.deepEqual(clock.waits, [7_350]);
});

test('a long user hint is capped at the largest single wait before its jitter', async (t) => {
  stub(t, [userQuotaHintAnswer(120), userQuotaPage('u1')]);
  const clock = userQuotaClock({ random: () => 0.999999 });
  await collect(
    userQuotaReader(clock).userPages(
      credential,
      'C0123456',
      signal(),
      userQuotaOptions(),
    ),
  );
  const [wait] = clock.waits;
  assert.ok(
    wait >= 60_000 && wait <= 66_000,
    `The wait ${wait} stays within the cap and its 10 percent jitter.`,
  );
});

test('a user quota answer without a hint waits the full-jitter backoff', async (t) => {
  stub(t, [
    userQuotaAnswer(),
    userQuotaAnswer(),
    userQuotaAnswer(),
    userQuotaPage('u1'),
  ]);
  const clock = userQuotaClock({ random: () => 0.5 });
  await collect(
    userQuotaReader(clock).userPages(
      credential,
      'C0123456',
      signal(),
      userQuotaOptions({ maxDelayMs: 1_500 }),
    ),
  );
  assert.deepEqual(
    clock.waits,
    [500, 750, 750],
    'The ceiling is 1,000, then the 1,500 cap. Full jitter halves each one.',
  );
});

test('a persistent user quota answer ends at the wait limit the settings hold', async (t) => {
  const { calls } = stub(
    t,
    Array.from({ length: 130 }, () => userQuotaHintAnswer(1)),
  );
  const clock = userQuotaClock();
  await assert.rejects(
    collect(
      userQuotaReader(clock).userPages(
        credential,
        'C0123456',
        signal(),
        userQuotaOptions(),
      ),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
  const waited = clock.waits.reduce((sum, wait) => sum + wait, 0);
  assert.equal(waited, 120_000, 'Every wait fits inside the limit.');
  assert.equal(clock.waits.length, 120);
  assert.ok(
    clock.elapsed() + 1_000 > 120_000,
    'The next wait would fall after the limit.',
  );
  assert.ok(calls.length > 26, 'The 25-retry bound does not apply here.');
});

test('a loaded user page restarts the quota stall clock', async (t) => {
  const { calls } = stub(t, [
    userQuotaHintAnswer(100),
    { nextPageToken: 'page-2', ...userQuotaPage('u1') },
    userQuotaHintAnswer(100),
    userQuotaPage('u2'),
  ]);
  const clock = userQuotaClock();
  const pages = await collect(
    userQuotaReader(clock).userPages(
      credential,
      'C0123456',
      signal(),
      userQuotaOptions({ maxDelayMs: 100_000 }),
    ),
  );
  assert.deepEqual(
    pages.map((page) => page.map((user) => user.userId)),
    [['u1'], ['u2']],
  );
  assert.deepEqual(
    clock.waits,
    [100_000, 100_000],
    'Each stall lasts 100 seconds of the 120-second limit.',
  );
  assert.equal(calls.length, 4);
});

test('a non-quota failure during a user stall throws at once', async (t) => {
  const forbidden = Object.assign(new Error('forbidden'), {
    response: {
      status: 403,
      data: { error: { errors: [{ reason: 'forbidden' }] } },
    },
  });
  const { calls } = stub(t, [userQuotaHintAnswer(1), forbidden]);
  const clock = userQuotaClock();
  await assert.rejects(
    collect(
      userQuotaReader(clock).userPages(
        credential,
        'C0123456',
        signal(),
        userQuotaOptions(),
      ),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(clock.waits, [1_000], 'The hint is honored once.');
});

test('an abort during a hinted user quota wait rejects with quota', async (t) => {
  stub(t, [userQuotaHintAnswer(7)]);
  const stopping = new AbortController();
  await assert.rejects(
    collect(
      new GoogleUserReader({
        now: () => 1_800_000_000_000,
        random: () => 0,
        sleep: async () => stopping.abort(),
      }).userPages(credential, 'C0123456', stopping.signal, userQuotaOptions()),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
});

/* ---- S5-W2a: the refresh read of a user import ---- */

/** One user, as the Directory API answers a full projection. */
const userState = (id, extra = {}) => ({
  id,
  primaryEmail: `${id}@example.org`,
  orgUnitPath: '/Students',
  suspended: false,
  ...extra,
});
/** The fields query of a user state read: every field that the cache holds. */
const userStateFields =
  'id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,suspensionReason,archived,lastLoginTime,creationTime,isEnrolledIn2Sv,isAdmin,isDelegatedAdmin,organizations(primary,department,title),aliases,customSchemas';
/** Read the state of each user as the worker does. A long list needs more time than the signal. */
const userStateReads = (
  userIds,
  abort = AbortSignal.timeout(60_000),
  batch = fastBatch(),
) => new GoogleUserReader({ batch }).userStates(credential, userIds, abort);

/** Read as the worker does. The test clock ends the read after 25 seconds. */
function workerStateReads(userIds, clock = testClock()) {
  const deadline = new AbortController();
  const batch = new GoogleBatchService({
    now: clock.now,
    random: clock.random,
    sleep: async (milliseconds, abort) => {
      await clock.sleep(milliseconds, abort);
      if (clock.time >= 25_000) deadline.abort();
    },
  });
  return userStateReads(userIds, deadline.signal, batch);
}

test('S5-W2a userStates answers the state, the removal, and the refusal of each user', async (t) => {
  const Student = { Student_ID: '00123', Programs: [{ value: 'Band' }] };
  const refusals = { gone: [404, 'notFound'], denied: [403, 'forbidden'] };
  const { google, scopes } = stubBatch(t, ({ key, query }) => {
    if (key === 'unreadable') return { status: 200, raw: '{"id":' };
    if (key === 'no-unit')
      return {
        status: 200,
        body: { id: key, primaryEmail: `${key}@example.org` },
      };
    if (key === 'plain') return { status: 200, body: userState(key) };
    if (key in refusals) {
      const [status, reason] = refusals[key];
      return {
        status,
        body: { error: { code: status, errors: [{ reason }] } },
      };
    }
    const body = userState(key, {
      name: {
        givenName: 'Ada',
        familyName: 'Lovelace',
        fullName: 'Ada Lovelace',
      },
      suspended: true,
      suspensionReason: 'ADMIN',
      isAdmin: true,
      organizations: [
        { primary: true, department: 'Science', title: 'Teacher' },
      ],
      aliases: [`${key}.alias@example.org`],
      customSchemas: { Student },
    });
    // The attributes come to the full projection alone.
    if (query.fields !== userStateFields) delete body.customSchemas;
    return { status: 200, body };
  });
  const users = ['whole', 'plain', 'gone', 'denied', 'unreadable', 'no-unit'];
  const read = await userStateReads(users);
  assert.deepEqual(scopes, [userScope]);
  assert.deepEqual(
    google.sent.map((parts) =>
      parts.map(({ method, path, query, body }) => ({
        method,
        path,
        query,
        body,
      })),
    ),
    [
      users.map((userId) => ({
        method: 'GET',
        path: `/admin/directory/v1/users/${userId}`,
        query: { projection: 'full', fields: userStateFields },
        body: undefined,
      })),
    ],
  );
  assert.deepEqual(read.values.get('whole'), {
    userId: 'whole',
    primaryEmail: 'whole@example.org',
    orgUnitPath: '/Students',
    givenName: 'Ada',
    familyName: 'Lovelace',
    fullName: 'Ada Lovelace',
    suspended: true,
    suspensionReason: 'ADMIN',
    archived: false,
    lastLoginTime: null,
    creationTime: null,
    twoStepEnrolled: false,
    isAdmin: true,
    isDelegatedAdmin: false,
    department: 'Science',
    title: 'Teacher',
    aliases: ['whole.alias@example.org'],
    customSchemas: { Student },
  });
  assert.deepEqual(Object.fromEntries(read.values), {
    whole: read.values.get('whole'),
    plain: {
      userId: 'plain',
      primaryEmail: 'plain@example.org',
      orgUnitPath: '/Students',
      givenName: null,
      familyName: null,
      fullName: null,
      suspended: false,
      suspensionReason: null,
      archived: false,
      lastLoginTime: null,
      creationTime: null,
      twoStepEnrolled: false,
      isAdmin: false,
      isDelegatedAdmin: false,
      department: null,
      title: null,
      aliases: [],
      customSchemas: {},
    },
  });
  assert.deepEqual(read.missing, ['gone']);
  assert.deepEqual(failures(read), [
    ['denied', 'auth', 403],
    ['unreadable', 'invalid-response', 200],
    ['no-unit', 'invalid-response', 200],
  ]);
});

test('S5-W2a userStates reads 100 users with 100 attributes of 500 characters in two requests', async (t) => {
  const text = 'x'.repeat(500);
  const attributes = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`Field_${index}`, text]),
  );
  const users = importUsers(100);
  const { google, scopes } = await stubConnection(t, ({ key }) => ({
    status: 200,
    body: userState(key, { customSchemas: { Student: attributes } }),
  }));
  const read = await userStateReads(users);
  assert.deepEqual(
    google.sent.map((parts) => parts.length),
    [50, 50],
  );
  assert.deepEqual(scopes, [userScope, userScope]);
  same(
    [...read.values.keys()],
    users,
    'each user of both requests is read, in order',
  );
  same(
    [...read.values.values()].map((state) => state.customSchemas),
    users.map(() => ({ Student: attributes })),
    'each user holds its 100 attributes',
  );
  assert.deepEqual(read.missing, []);
  assert.deepEqual(failures(read), []);
  // The first user again, and one user more than one read admits.
  for (const refused of [[...users.slice(0, 60), 'u1'], importUsers(1001)])
    await assert.rejects(userStateReads(refused), {
      name: 'GoogleConnectionError',
      code: 'invalid-response',
    });
  assert.deepEqual(await userStateReads([]), {
    values: new Map(),
    missing: [],
    failed: new Map(),
  });
  assert.equal(google.sent.length, 2, 'a refused list sends no batch');
  assert.equal(scopes.length, 2, 'a refused list takes no token');
});

test('S5-W2a userStates repeats a faulty user in turns and hides no user of a later part', async (t) => {
  const fault = (code, headers) => ({
    status: code,
    headers,
    body: { error: { code } },
  });
  // A lasting 429, a lasting 503, and a user that never answers.
  const lasting = { 'a 429': fault(429), 'a 503': fault(503), nothing: null };
  for (const [name, reply] of Object.entries(lasting)) {
    const users = importUsers(250);
    const { google } = stubBatch(t, ({ key }) =>
      key === 'u1' ? reply : { status: 200, body: userState(key) },
    );
    const read = await workerStateReads(users);
    same([...read.values.keys()], users.slice(1), `${name} hides no user`);
    assert.deepEqual(failures(read), [['u1', 'aborted', 0]], name);
    assert.deepEqual(
      google.keys().slice(5),
      Array(6).fill(['u1']),
      `${name}: after the five first requests, only this user repeats`,
    );
    t.mock.restoreAll();
  }
  // Two requests: a lasting fault in the first request hides no user of the second.
  const users = importUsers(99);
  stubBatch(t, ({ key }) =>
    key === 'u1' ? fault(503) : { status: 200, body: userState(key) },
  );
  const read = await workerStateReads(users);
  same(
    [...read.values.keys()],
    users.slice(1),
    'each other user of both requests is read',
  );
  assert.deepEqual(failures(read), [['u1', 'aborted', 0]]);
  t.mock.restoreAll();
});
