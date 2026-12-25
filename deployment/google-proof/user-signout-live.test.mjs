/**
 * Unit tests of the live sign-out check.
 * The guard comes first: which requests leave the process. Each test runs without network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JWT, OAuth2Client } from 'google-auth-library';
import {
  ACCOUNT,
  FIRST_UNIT,
  FORBIDDEN_FIELDS,
  OTHER_UNIT,
  REFUSED_ACCOUNTS,
  SUBJECT,
  TEST_USER,
  mockGoogle,
} from './user-account-fixture.mjs';

const { GoogleUserReader, GoogleUserWriter } = await import(
  '@campus/google-connection'
);
const { buildMultipartBody } = await import(
  '../../libs/google-connection/src/lib/batch.ts'
);
const { CATEGORY, DIRECTORY, halt, requireRequest } = await import(
  './user-account-live.mjs'
);
const { UNKNOWN_USER, allowsSignOutRequest, openApp, sentRequest } =
  await import('./user-signout-live.mjs');

const BATCH_URL = 'https://www.googleapis.com/batch/admin/directory_v1';
const BOUNDARY = 'batch_00000000-0000-4000-8000-000000000000';
const SIGN_OUT_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.user.security';
/** The immutable ID and an alias of the delegated subject. The script never learns them. */
const SUBJECT_ID = 'real-owner-id';
const SUBJECT_ALIAS = 'real-alias@real-tenant.test';
const users = `${DIRECTORY}/users`;
const own = `${users}/${ACCOUNT.id}`;
const byAddress = `${users}/${encodeURIComponent(TEST_USER)}`;
const roles = `${DIRECTORY}/customer/${ACCOUNT.customerId}/roleassignments`;
const rolesOf = (userKey) => ({
  userKey,
  includeIndirectRoleAssignments: true,
});
const targetOf = (state = {}, more = {}) => ({
  baseUrl: DIRECTORY,
  testUser: TEST_USER,
  subject: SUBJECT,
  allows: allowsSignOutRequest,
  state: { first: ACCOUNT, unknownIsFree: true, ...state },
  ...more,
});

/** The batch options that the app builds for these parts. */
const batchOf = (parts, boundary = BOUNDARY) => ({
  url: BATCH_URL,
  method: 'POST',
  headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
  body: buildMultipartBody(
    parts.map(({ contentId = 'cc-1', ...request }) => ({ contentId, request })),
    boundary,
  ),
  responseType: 'text',
});
/** A request as the script sends it, and as a part of a batch of the app. */
const bothForms = ({ method, url, data }) => [
  { method, url, data },
  batchOf([
    { method, path: url.slice(new URL(url).origin.length), body: data },
  ]),
];
const refuses = (options, label, target = targetOf()) =>
  assert.throws(
    () => requireRequest(sentRequest(options), target),
    { code: 'request-refused' },
    label,
  );

test('the guard opens the requests of the check for the test user', () => {
  for (const request of [
    { method: 'POST', url: `${own}/signOut` },
    { method: 'PATCH', url: own, data: { suspended: true } },
    { method: 'PATCH', url: own, data: { suspended: false } },
    { method: 'PATCH', url: own, data: { changePasswordAtNextLogin: true } },
  ])
    for (const options of bothForms(request))
      requireRequest(sentRequest(options), targetOf());
  for (const request of [
    { method: 'GET', url: byAddress },
    { method: 'PATCH', url: byAddress, data: { suspended: false } },
    { method: 'PATCH', url: byAddress, data: { orgUnitPath: FIRST_UNIT } },
    {
      method: 'PATCH',
      url: byAddress,
      data: { changePasswordAtNextLogin: false },
    },
    { method: 'GET', url: roles, params: { maxResults: 1 } },
    ...[ACCOUNT.id, SUBJECT, UNKNOWN_USER].flatMap((userKey) => [
      { method: 'GET', url: roles, params: rolesOf(userKey) },
      {
        method: 'GET',
        url: roles,
        params: { ...rolesOf(userKey), pageToken: 'page-2' },
      },
    ]),
  ])
    requireRequest(sentRequest(request), targetOf());
});

test('no path signs out or writes the delegated subject or a second user', () => {
  const people = [
    SUBJECT,
    SUBJECT.toUpperCase(),
    'Real-Owner@Real-Tenant.test',
    SUBJECT_ID,
    SUBJECT_ID.toUpperCase(),
    SUBJECT_ALIAS,
    SUBJECT_ALIAS.toUpperCase(),
    'second-user-id',
    'second@real-tenant.test',
    // A path that Google can read as another user.
    ACCOUNT.id.toUpperCase(),
    `${ACCOUNT.id}/../${SUBJECT_ID}`,
    `../users/${SUBJECT_ID}`,
    `${ACCOUNT.id}%2F..%2F${SUBJECT_ID}`,
    `${ACCOUNT.id},${SUBJECT_ID}`,
    `${ACCOUNT.id};${SUBJECT_ID}`,
    '%72eal-owner-id',
    'me',
    '',
  ];
  for (const person of people)
    for (const key of new Set([person, encodeURIComponent(person)]))
      for (const [method, end, data] of [
        ['POST', '/signOut'],
        ['PATCH', '', { suspended: true }],
        ['PATCH', '', { suspended: false }],
        ['PATCH', '', { changePasswordAtNextLogin: true }],
        ['PATCH', '', { changePasswordAtNextLogin: false }],
        ['PATCH', '', { orgUnitPath: FIRST_UNIT }],
        ['PUT', '', { suspended: true }],
        ['DELETE', ''],
      ])
        for (const options of bothForms({
          method,
          url: `${users}/${key}${end}`,
          data,
        }))
          refuses(options, `${method} ${key}${end}`);
  // The one request about the subject is the read of its roles.
  for (const person of people.filter((name) => name !== SUBJECT)) {
    refuses({ method: 'GET', url: roles, params: rolesOf(person) }, person);
    refuses({ method: 'GET', url: `${users}/${person}` }, person);
  }
  refuses({ method: 'GET', url: `${users}/${encodeURIComponent(SUBJECT)}` });
});

test('the account of the first read decides, and each protected account opens nothing', () => {
  const signOut = { method: 'POST', url: `${own}/signOut` };
  const refused = [null, {}, ...REFUSED_ACCOUNTS.map(([, change]) => change)];
  for (const change of refused)
    for (const options of [
      ...bothForms(signOut),
      ...bothForms({ method: 'PATCH', url: own, data: { suspended: true } }),
      { method: 'GET', url: roles, params: rolesOf(SUBJECT) },
    ])
      refuses(
        options,
        JSON.stringify(change),
        targetOf({
          first:
            change === null || Object.keys(change).length === 0
              ? change
              : { ...ACCOUNT, ...change },
        }),
      );
  // The subject as the test user, by its own ID and in other letter case.
  for (const testUser of [SUBJECT, SUBJECT.toUpperCase()])
    for (const options of bothForms({
      method: 'POST',
      url: `${users}/${SUBJECT_ID}/signOut`,
    }))
      refuses(
        options,
        testUser,
        targetOf(
          { first: { ...ACCOUNT, id: SUBJECT_ID, primaryEmail: testUser } },
          { testUser },
        ),
      );
});

test('the unknown ID opens after its 404 only', () => {
  for (const options of bothForms({
    method: 'POST',
    url: `${users}/${UNKNOWN_USER}/signOut`,
  })) {
    requireRequest(sentRequest(options), targetOf());
    for (const unknownIsFree of [false, undefined, 'yes'])
      refuses(options, String(unknownIsFree), targetOf({ unknownIsFree }));
  }
  for (const options of bothForms({
    method: 'PATCH',
    url: `${users}/${UNKNOWN_USER}`,
    data: { suspended: true },
  }))
    refuses(options, 'a write on the unknown ID');
});

test('each neighbor of signOut is refused', () => {
  for (const [method, end, data] of [
    ...[
      '/signout',
      '/SignOut',
      '/signOut/',
      '/signOut/1',
      '/signOut?alt=json',
      '/signOut#1',
      ':signOut',
      '/%73ignOut',
      '/signOut%2F',
      '//signOut',
      '/./signOut',
      '/makeAdmin',
      '/undelete',
      '/aliases',
      '/tokens',
      '/tokens/client',
      '/asps',
      '/asps/1',
      '/verificationCodes',
      '/verificationCodes/generate',
      '/verificationCodes/invalidate',
      '/twoStepVerification/turnOff',
      '/photos/thumbnail',
      '',
    ].flatMap((end) => [
      ['POST', end],
      ['PUT', end, {}],
      ['PATCH', end, {}],
      ['DELETE', end],
      ['GET', end],
    ]),
    // The path of the sign-out itself with another method or with a body.
    ['GET', '/signOut'],
    ['PUT', '/signOut'],
    ['PATCH', '/signOut'],
    ['DELETE', '/signOut'],
    ['POST', '/signOut', {}],
    ['POST', '/signOut', { suspended: true }],
  ])
    for (const options of bothForms({ method, url: `${own}${end}`, data }))
      refuses(options, `${method} ${end}`);
  for (const request of [
    { method: 'POST', url: `${own}/signOut`, params: { userKey: SUBJECT } },
    // Only a role read has pages.
    {
      method: 'GET',
      url: `${users}/${UNKNOWN_USER}`,
      params: { fields: 'id', pageToken: 'page-2' },
    },
    // A user, a role, and a category stay closed too.
    { method: 'POST', url: users, data: {} },
    { method: 'POST', url: roles, data: { assignedTo: ACCOUNT.id } },
    { method: 'DELETE', url: `${roles}/1` },
    {
      method: 'POST',
      url: `${DIRECTORY}/customer/my_customer/schemas`,
      data: { schemaName: CATEGORY },
    },
    {
      method: 'DELETE',
      url: `${DIRECTORY}/customer/my_customer/schemas/${CATEGORY}`,
    },
    { method: 'GET', url: roles },
    { method: 'GET', url: roles, params: { maxResults: 2 } },
    { method: 'GET', url: roles, params: { userKey: ACCOUNT.id } },
    // Google reads another method from a header, and gaxios sends a raw body.
    {
      method: 'POST',
      url: `${own}/signOut`,
      headers: { 'x-http-method-override': 'DELETE' },
    },
    { method: 'POST', url: `${own}/signOut`, body: '{}' },
  ])
    refuses(request, JSON.stringify(request));
});

test('a body with another field or another value leaves no request', () => {
  for (const url of [own, byAddress])
    for (const data of [
      ...FORBIDDEN_FIELDS.filter(
        (name) => name !== 'changePasswordAtNextLogin',
      ).flatMap((name) => [
        { [name]: 'x' },
        { suspended: false, [name]: 'x' },
        { changePasswordAtNextLogin: true, [name]: 'x' },
      ]),
      { changePasswordAtNextLogin: 'true' },
      { suspended: true, changePasswordAtNextLogin: true },
      { orgUnitPath: OTHER_UNIT },
      { primaryEmail: SUBJECT },
      { isAdmin: true },
      { customSchemas: { [CATEGORY]: { One: 'x' } } },
      {},
      undefined,
    ])
      for (const method of ['PATCH', 'PUT', 'POST'])
        for (const options of bothForms({ method, url, data }))
          refuses(options, `${method} ${JSON.stringify(data)}`);
});

test('a batch passes with one part in the form of the app only', () => {
  const part = {
    method: 'POST',
    path: `/admin/directory/v1/users/${ACCOUNT.id}/signOut`,
  };
  const second = {
    ...part,
    contentId: 'cc-2',
    path: part.path.replace(ACCOUNT.id, SUBJECT_ID),
  };
  const good = batchOf([part]);
  requireRequest(sentRequest(good), targetOf());
  for (const [label, options] of [
    ['a second part', batchOf([part, second])],
    ['a second part before it', batchOf([second, part])],
    ['a repeat of the part', batchOf([{ ...part, contentId: 'cc-2' }])],
    ['a query', batchOf([{ ...part, query: { userKey: SUBJECT } }])],
    ['a header', batchOf([{ ...part, headers: { 'If-Match': '*' } }])],
    ['no part', batchOf([])],
    ['text after the end', { ...good, body: `${good.body}${good.body}` }],
    ['another line end', { ...good, body: good.body.replaceAll('\r\n', '\n') }],
    ['no body', { ...good, body: undefined }],
    [
      'another boundary in the header',
      { ...good, headers: { 'content-type': 'multipart/mixed; boundary=x' } },
    ],
  ])
    refuses(options, label);
});

const credential = { subject: SUBJECT, serviceAccount: {} };
const reply = (status, body) => ({
  status: 200,
  headers: new Headers({ 'content-type': 'multipart/mixed; boundary=reply' }),
  data: [
    '--reply',
    'Content-Type: application/http',
    'Content-ID: <response-cc-1>',
    '',
    `HTTP/1.1 ${status} Fixture`,
    'X-Fixture: value',
    '',
    body === undefined ? '' : JSON.stringify(body),
    '--reply--',
    '',
  ].join('\r\n'),
});
const googleError = (reason) => ({ error: { errors: [{ reason }] } });
const signOut =
  (...userIds) =>
  (signal) =>
    new GoogleUserWriter().signOutUsers(credential, userIds, signal);
const suspend = (userId) => (signal) =>
  new GoogleUserWriter().writeAccounts(
    credential,
    [{ userId, body: { suspended: true } }],
    signal,
  );
const readRole = (userKey) => (signal) =>
  new GoogleUserReader().holdsAdminRole(
    credential,
    ACCOUNT.customerId,
    userKey,
    signal,
  );

/** Open the app on a double that counts the requests. `answer` replaces the answer of each one. */
function openOn(t, answer, stopIfAsked = () => undefined, limitMs = 60_000) {
  const sent = [];
  const end = mockGoogle(t, async (scope, options) => {
    sent.push({ scope, ...sentRequest(options) });
    return await answer(options);
  });
  t.after(end);
  const double = OAuth2Client.prototype.request;
  const app = openApp(targetOf(), stopIfAsked, limitMs);
  return { app, sent, double };
}

test('a function of the app sends nothing that the guard refuses', async (t) => {
  const { app, sent, double } = openOn(t, () => reply(204));
  for (const work of [
    signOut(SUBJECT_ID),
    signOut(SUBJECT),
    signOut(ACCOUNT.id, SUBJECT_ID),
    signOut(SUBJECT_ID, ACCOUNT.id),
    suspend(SUBJECT_ID),
    suspend(SUBJECT),
    readRole(SUBJECT_ID),
    readRole('second-user-id'),
  ])
    await assert.rejects(app.call(work), { code: 'request-refused' });
  assert.deepEqual(sent, []);

  const { value, error, answers } = await app.call(signOut(ACCOUNT.id));
  assert.equal(error, undefined);
  assert.deepEqual(value.succeeded.get(ACCOUNT.id), [true]);
  assert.deepEqual(answers, [
    {
      httpStatus: 204,
      errorReason: null,
      body: null,
      partHeaders: ['x-fixture'],
    },
  ]);
  assert.deepEqual(sent, [
    {
      scope: SIGN_OUT_SCOPE,
      method: 'POST',
      url: `${own}/signOut`,
      data: undefined,
    },
  ]);

  // The guard also stands before a client of the script.
  const client = new OAuth2Client();
  client.setCredentials({ access_token: 'fixture' });
  const other = { method: 'POST', url: `${users}/${SUBJECT_ID}/signOut` };
  await assert.rejects(client.request(other), { code: 'request-refused' });
  assert.equal(sent.length, 1);
  app.close();
  assert.equal(OAuth2Client.prototype.request, double);
});

test('the first 403, 412, or 429 ends a function of the app, and nothing repeats', async (t) => {
  for (const status of [403, 412, 429])
    for (const [label, work, answer] of [
      [
        'the part of a sign-out',
        signOut(ACCOUNT.id),
        () => reply(status, googleError('rateLimitExceeded')),
      ],
      [
        'the part of a write',
        suspend(ACCOUNT.id),
        () => reply(status, googleError('rateLimitExceeded')),
      ],
      ...[signOut(ACCOUNT.id), readRole(SUBJECT)].map((one) => [
        'a whole request',
        one,
        () => {
          const data = googleError('rateLimitExceeded');
          throw Object.assign(new Error('refused'), {
            response: { status, headers: new Headers(), data },
          });
        },
      ]),
    ]) {
      const { app, sent } = openOn(t, answer);
      const { answers } = await app.call(work);
      app.close();
      assert.equal(sent.length, 1, `${label} ${status}`);
      assert.deepEqual(
        answers.map(({ httpStatus, errorReason }) => [httpStatus, errorReason]),
        [[status, 'rateLimitExceeded']],
        `${label} ${status}`,
      );
      t.mock.restoreAll();
    }
});

test('a stop signal between the token and the request sends nothing', async (t) => {
  let checks = 0;
  const { app, sent } = openOn(
    t,
    () => reply(204),
    () => {
      // The first check comes before the token.
      if ((checks += 1) > 1) throw halt('stop-SIGTERM');
    },
  );
  await assert.rejects(app.call(signOut(ACCOUNT.id)), { code: 'stop-SIGTERM' });
  app.close();
  assert.deepEqual(sent, []);
});

test(
  'a lost answer and a function without an end give a result without a status',
  {
    timeout: 10_000,
  },
  async (t) => {
    const lost = openOn(t, () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    const { value, answers } = await lost.app.call(signOut(ACCOUNT.id));
    lost.app.close();
    assert.equal(value.failed.get(ACCOUNT.id).kind, 'transient');
    assert.deepEqual(answers, [
      { httpStatus: null, errorReason: 'ECONNRESET' },
    ]);
    assert.equal(
      lost.sent.length,
      1,
      'a sign-out without an answer never repeats',
    );

    const silent = openOn(t, () => new Promise(() => undefined), undefined, 50);
    const hung = await silent.app.call(signOut(ACCOUNT.id));
    silent.app.close();
    assert.equal(hung.error.code, 'timeout');
    assert.equal(hung.value, undefined);
  },
);

test(
  'a function that ended at its limit sends nothing later',
  {
    timeout: 10_000,
  },
  async (t) => {
    const { app, sent } = openOn(t, () => reply(204), undefined, 20);
    const token = Promise.withResolvers();
    t.mock.method(JWT.prototype, 'getAccessToken', () => token.promise);
    const { error } = await app.call(signOut(ACCOUNT.id));
    assert.equal(error.code, 'timeout');
    // The token arrives after the limit, so the function goes on to its request.
    token.resolve({ token: SIGN_OUT_SCOPE });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent, []);
    // A request of the script belongs to no call, so it still leaves.
    const client = new OAuth2Client();
    client.setCredentials({ access_token: 'fixture' });
    await client.request({ method: 'GET', url: byAddress });
    assert.equal(sent.length, 1);
    app.close();
  },
);
